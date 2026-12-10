import { connectMedia, type MediaConnection, type MediaEnd } from "./chime.ts";
import { config } from "./config.ts";
import type { Source, Store } from "./db.ts";
import { errorMessage, log } from "./log.ts";
import { SlackError, type Slack, type SlackResponse } from "./slack.ts";

/** How often Slack is asked who is in the huddle, to catch what realtime missed. */
const checkEveryMs = 30_000;
/** How long after connecting Slack may take to list the bot as a participant. */
const listGraceMs = 60_000;
/** People who left this soon before a huddle ended count as still in it. */
const endSlackMs = 30_000;
const maxBackoffMs = 60_000;

type Outcome =
  | { kind: "ended"; reason: string; endedAt?: number }
  | { kind: "dropped"; reason: string; final: boolean }
  | { kind: "restart"; reason: string };

type Current = {
  callId: string;
  media?: MediaConnection;
  connectedAt: number;
  /** When the last person other than the bot left, or undefined while someone is in. */
  aloneSince?: number;
  missedChecks: number;
  over: PromiseWithResolvers<Outcome>;
};

function userIds(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  return list.flatMap((entry) => {
    if (typeof entry === "string") return [entry];
    const id = (entry as { user_id?: unknown } | null)?.user_id;
    return typeof id === "string" ? [id] : [];
  });
}

function roomEnded(room: SlackResponse) {
  return room.has_ended === true || Number(room.date_end) > 0;
}

/** The call a realtime huddle event is about. */
function eventCallId(event: SlackResponse): string | undefined {
  const id = event.call_id ?? event.room?.call_id ?? event.room?.id ?? event.huddle?.id;
  return typeof id === "string" && id ? id : undefined;
}

/**
 * Keeps the bot in the channel's huddle around the clock, always in the same
 * thread. When a huddle ends, it starts the next one straight away and rings
 * the opted-in people who were still in the old one.
 */
export class Keeper {
  private current?: Current;
  /** Opted-in people to ring once the bot is in the next huddle. */
  private toInvite = new Set<string>();
  private stopped = false;

  constructor(
    private slack: Slack,
    private store: Store,
  ) {}

  get botId() {
    return this.slack.userId;
  }

  /** The huddle the bot is in now, if any. */
  get callId() {
    return this.current?.media ? this.current.callId : undefined;
  }

  get threadTs() {
    return config.threadTs ?? this.store.getState("thread_ts");
  }

  async run() {
    let failures = 0;
    while (!this.stopped) {
      let waitMs: number;
      try {
        waitMs = await this.keepOne();
        failures = 0;
      } catch (error) {
        failures++;
        waitMs = Math.min(maxBackoffMs, 1_000 * 2 ** failures);
        log("huddle.failed", { error: errorMessage(error), retryInMs: waitMs });
        if (this.current) {
          const { callId } = this.current;
          this.current.media?.close();
          if (this.current.media) this.markLeave(callId, this.botId, "self");
          this.current = undefined;
        }
      }
      if (!this.stopped) await Bun.sleep(waitMs);
    }
  }

  /** Stops without leaving the huddle, so a restart drops straight back in. */
  stop() {
    this.stopped = true;
    const current = this.current;
    if (!current) return;
    current.media?.close();
    if (current.media) this.markLeave(current.callId, this.botId, "self");
    current.over.resolve({ kind: "dropped", reason: "stopping", final: false });
  }

  /** Joins (or starts) the huddle, stays until it is over, and says how long to wait before the next. */
  private async keepOne(): Promise<number> {
    const threadTs = this.threadTs;
    const joined = await this.slack.call("rooms.join", {
      channel_id: config.channelId,
      ...(threadTs ? { thread_ts: threadTs } : {}),
      regions: config.region,
      multidevice: "false",
      _x_reason: "calls-api/joinRoom",
      _x_mode: "online",
      _x_app_name: "client",
      _x_sonic: "true",
    });
    const callId = String(joined.call?.call_id ?? "");
    const freeWilly = joined.call?.free_willy;
    if (!callId || !freeWilly?.meeting || !freeWilly?.attendee)
      throw new Error("rooms.join answered without a call");
    const huddleThreadTs =
      joined.canvas?.root_thread_ts ?? joined.huddle?.thread_root_ts ?? threadTs;
    if (!config.threadTs && !this.store.getState("thread_ts") && typeof huddleThreadTs === "string") {
      this.store.setState("thread_ts", huddleThreadTs);
      log("thread.chosen", { threadTs: huddleThreadTs });
    }

    // Huddles the bot was in that it never saw end are settled first, so
    // their people are invited into this one.
    await this.settleOldHuddles(callId);

    const startedAt = Number(joined.huddle?.date_start) > 0 ? Number(joined.huddle.date_start) * 1000 : Date.now();
    this.store.addHuddle(callId, config.channelId, typeof huddleThreadTs === "string" ? huddleThreadTs : undefined, startedAt);

    const over = Promise.withResolvers<Outcome>();
    const current: Current = { callId, connectedAt: Date.now(), missedChecks: 0, over };
    this.current = current;
    log("huddle.joining", { callId, threadTs: huddleThreadTs });

    current.media = await connectMedia(freeWilly.meeting, freeWilly.attendee, (end: MediaEnd) =>
      over.resolve(
        end.meetingEnded
          ? { kind: "ended", reason: end.reason }
          : { kind: "dropped", reason: end.reason, final: end.final },
      ),
    );
    current.connectedAt = Date.now();
    this.markJoin(callId, this.botId, "self");
    log("huddle.joined", { callId });

    if (this.others(callId).length === 0) current.aloneSince = Date.now();
    await this.check().catch((error) => log("huddle.check_failed", { callId, error: errorMessage(error) }));
    await this.invite(callId);

    const timer = setInterval(
      () => void this.check().catch((error) => log("huddle.check_failed", { callId, error: errorMessage(error) })),
      checkEveryMs,
    );
    const outcome = await over.promise;
    clearInterval(timer);
    this.current = undefined;
    log("huddle.over", { callId, ...outcome });
    if (this.stopped) return 0;

    switch (outcome.kind) {
      case "ended":
        current.media?.close();
        this.markLeave(callId, this.botId, "end");
        await this.settle(callId, outcome.endedAt ?? Date.now(), outcome.reason);
        return 1_000;
      case "restart":
        // Slack ends a huddle once its last person leaves. Joining again before
        // then would land back in the old one.
        current.media?.leave();
        this.markLeave(callId, this.botId, "self");
        await this.waitForEnd(callId);
        return 1_000;
      case "dropped":
        current.media?.close();
        this.markLeave(callId, this.botId, "self");
        // Removed by someone: give it a while rather than bouncing straight back.
        return outcome.reason.includes("removed") ? 5 * 60_000 : 1_000;
    }
  }

  /** Everyone but the bot the database has in the huddle now. */
  private others(callId: string) {
    return this.store.openParticipants(callId).filter((id) => id !== this.botId);
  }

  private markJoin(callId: string, userId: string, source: Source, at = Date.now()) {
    if (this.store.openParticipants(callId).includes(userId)) return;
    this.store.join(callId, userId, at, source);
    log("presence.join", { callId, userId, source });
    if (userId !== this.botId && this.current?.callId === callId) this.current.aloneSince = undefined;
  }

  private markLeave(callId: string, userId: string, source: Source, at = Date.now()) {
    if (!this.store.openParticipants(callId).includes(userId)) return;
    this.store.leave(callId, userId, at, source);
    log("presence.leave", { callId, userId, source });
    const current = this.current;
    if (userId !== this.botId && current?.callId === callId && this.others(callId).length === 0)
      current.aloneSince = at;
  }

  /** Realtime events about the huddle. */
  onEvent(event: SlackResponse) {
    const current = this.current;
    if (!current) return;
    const type = event.type;
    if (type !== "sh_room_join" && type !== "sh_room_leave" && type !== "sh_room_update") return;
    if (eventCallId(event) !== current.callId) return;

    if (type === "sh_room_update") {
      const room = event.huddle ?? event.room ?? {};
      if (roomEnded(room)) {
        const endedAt = Number(room.date_end) > 0 ? Number(room.date_end) * 1000 : undefined;
        current.over.resolve({ kind: "ended", reason: "huddle ended (realtime)", endedAt });
      }
      return;
    }
    const userId = event.user;
    if (typeof userId !== "string" || userId === this.botId) return;
    if (type === "sh_room_join") this.markJoin(current.callId, userId, "realtime");
    else this.markLeave(current.callId, userId, "realtime");
  }

  /** Asks Slack who is in the huddle and whether it still runs, then applies the restart rule. */
  async check() {
    const current = this.current;
    if (!current?.media) return;
    const { callId } = current;
    const room = await this.roomInfo(callId);
    if (this.current !== current) return;
    if (!room || roomEnded(room)) {
      const endedAt = room && Number(room.date_end) > 0 ? Number(room.date_end) * 1000 : undefined;
      current.over.resolve({ kind: "ended", reason: "huddle ended (check)", endedAt });
      return;
    }

    const listed = new Set(userIds(room.participants));
    for (const userId of listed) if (userId !== this.botId) this.markJoin(callId, userId, "poll");
    for (const userId of this.others(callId)) if (!listed.has(userId)) this.markLeave(callId, userId, "poll");

    // Slack only counts the bot once its audio is connected. Not being listed
    // twice in a row, well after connecting, means the connection quietly died.
    if (!listed.has(this.botId) && Date.now() - current.connectedAt > listGraceMs) {
      if (++current.missedChecks >= 2)
        current.over.resolve({ kind: "dropped", reason: "not listed as a participant", final: false });
    } else current.missedChecks = 0;

    const joins = this.store.joinCount(callId, this.botId);
    if (
      joins >= config.restartMinJoins &&
      current.aloneSince !== undefined &&
      Date.now() - current.aloneSince >= config.restartIdleMs
    )
      current.over.resolve({
        kind: "restart",
        reason: `restarting after ${joins} joins and ${Math.round((Date.now() - current.aloneSince) / 60_000)} minutes alone`,
      });
  }

  /** The huddle as Slack sees it, or undefined once Slack no longer knows it. */
  private async roomInfo(callId: string): Promise<SlackResponse | undefined> {
    try {
      const body = await this.slack.call("screenhero.rooms.info", {
        room: callId,
        _x_reason: "all-calls-store/conditional-fetch",
      });
      return body.room;
    } catch (error) {
      if (error instanceof SlackError && error.code.startsWith("rooms_")) return undefined;
      throw error;
    }
  }

  private async waitForEnd(callId: string) {
    for (let i = 0; i < 12; i++) {
      await Bun.sleep(5_000);
      const room = await this.roomInfo(callId).catch(() => null);
      if (room === null) continue;
      if (!room || roomEnded(room)) {
        const endedAt = room && Number(room.date_end) > 0 ? Number(room.date_end) * 1000 : Date.now();
        await this.settle(callId, endedAt, "restarted");
        return;
      }
    }
    log("huddle.still_running", { callId });
  }

  /** Settles huddles in the database that are not `exceptCallId` and Slack says are over. */
  private async settleOldHuddles(exceptCallId: string) {
    for (const callId of this.store.unfinishedHuddles()) {
      if (callId === exceptCallId) continue;
      const room = await this.roomInfo(callId);
      if (room && !roomEnded(room)) continue;
      const endedAt = room && Number(room.date_end) > 0 ? Number(room.date_end) * 1000 : Date.now();
      for (const userId of this.store.openParticipants(callId))
        if (userId === this.botId) this.markLeave(callId, userId, "end", endedAt);
      await this.settle(callId, endedAt, "ended while the bot was away");
    }
  }

  /**
   * Records a huddle as over and queues invites for the opted-in people who
   * were still in it when it ended, or left just before.
   */
  private async settle(callId: string, endedAt: number, reason: string) {
    const stillIn = this.others(callId);
    const leftJustBefore = this.store.db
      .query<{ user_id: string }, [string, string, number]>(
        "SELECT DISTINCT user_id FROM presence WHERE call_id = ? AND kind = 'leave' AND user_id != ? AND at >= ?",
      )
      .all(callId, this.botId, endedAt - endSlackMs)
      .map((row) => row.user_id);
    for (const userId of stillIn) this.markLeave(callId, userId, "end", endedAt);
    this.store.endHuddle(callId, endedAt, reason);
    const invite = [...new Set([...stillIn, ...leftJustBefore])].filter((id) => this.store.isOptedIn(id));
    for (const id of invite) this.toInvite.add(id);
    log("huddle.ended", { callId, reason, endedAt: new Date(endedAt).toISOString(), stillIn, invite });
  }

  /** Rings the queued people into the huddle the bot is now in. */
  private async invite(callId: string) {
    const here = new Set(this.store.openParticipants(callId));
    for (const userId of [...this.toInvite]) {
      this.toInvite.delete(userId);
      if (here.has(userId) || !this.store.isOptedIn(userId)) continue;
      try {
        await this.slack.call("rooms.notifyMember", {
          channel_id: config.channelId,
          user_id: userId,
          _x_reason: "huddle-notify-member",
        });
        log("invite.sent", { callId, userId });
      } catch (error) {
        log("invite.failed", { callId, userId, error: errorMessage(error) });
      }
    }
  }
}
