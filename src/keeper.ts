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
/** Invites are only worth sending for a huddle that ended this recently. */
const inviteWithinMs = 10 * 60_000;
/** A stay shorter than this counts as a failure, so a flapping connection backs off. */
const healthyStayMs = 60_000;
const maxBackoffMs = 60_000;
/** What Slack answers for a huddle it no longer knows. */
const goneErrors = ["room_not_found", "invalid_room", "missing_room"];
/** What conversations.replies answers for a thread that is gone. */
const missingThreadErrors = ["thread_not_found", "message_not_found"];
/** Slack's placeholder for a huddle with no thread. */
const noThread = "0000000000.000000";

const threadNote =
  "Every huddle in this channel happens in this thread. DM me `in` and I'll ring you into the next one when a huddle ends while you're in it.";

type Outcome =
  | { kind: "ended"; reason: string; endedAt?: number }
  | { kind: "dropped"; reason: string; final: boolean }
  | { kind: "restart"; reason: string };

type Current = {
  callId: string;
  media?: MediaConnection;
  connectedAt: number;
  /** Set once the outcome is known; nothing more should happen in this huddle. */
  done: boolean;
  missedChecks: number;
  goneChecks: number;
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

function endedAtOf(room: SlackResponse | undefined) {
  return room && Number(room.date_end) > 0 ? Number(room.date_end) * 1000 : undefined;
}

/** The call a realtime huddle event is about. */
function eventCallId(event: SlackResponse): string | undefined {
  const id = event.call_id ?? event.room?.call_id ?? event.room?.id ?? event.huddle?.id;
  return typeof id === "string" && id ? id : undefined;
}

/** Midnight at the start of the Monday of the week `ms` falls in, in local time (TZ). */
export function weekStart(ms: number) {
  const date = new Date(ms);
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() - ((date.getDay() + 6) % 7));
  return date.getTime();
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
  /** When each person last showed up in a realtime event, so an older poll cannot undo it. */
  private realtimeAt = new Map<string, number>();
  private checking?: Promise<void>;
  private stopped = false;
  /** Called each time the bot is in a huddle, new or rejoined. */
  onJoined?: (callId: string) => void;

  constructor(
    private slack: Slack,
    private store: Store,
  ) {}

  get botId() {
    return this.slack.userId;
  }

  /** The huddle the bot is in now, if any. */
  get callId() {
    return this.current?.media && !this.current.done ? this.current.callId : undefined;
  }

  async run() {
    this.closeStaleBotSessions();
    let failures = 0;
    while (!this.stopped) {
      let waitMs: number;
      try {
        const stay = await this.keepOne();
        failures = stay.healthy ? 0 : failures + 1;
        waitMs = stay.healthy ? stay.waitMs : Math.max(stay.waitMs, Math.min(maxBackoffMs, 1_000 * 2 ** failures));
      } catch (error) {
        failures++;
        waitMs = Math.min(maxBackoffMs, 1_000 * 2 ** failures);
        log("huddle.failed", { error: errorMessage(error), retryInMs: waitMs });
        const current = this.current;
        this.current = undefined;
        if (current) {
          current.done = true;
          current.media?.close();
          if (current.media) this.markLeave(current.callId, this.botId, "self");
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
    this.finish(current, { kind: "dropped", reason: "stopping", final: false });
  }

  /** Settles what happens to the huddle; the first outcome wins. */
  private finish(current: Current, outcome: Outcome) {
    if (current.done) return;
    current.done = true;
    current.over.resolve(outcome);
  }

  /**
   * A bot session left open means the process died without stopping. It is
   * closed at the last time the bot is known to have been there.
   */
  private closeStaleBotSessions() {
    const lastCheckAt = Number(this.store.getState("last_check_at")) || Date.now();
    for (const callId of this.store.unfinishedHuddles())
      if (this.store.openParticipants(callId).includes(this.botId))
        this.markLeave(callId, this.botId, "self", lastCheckAt);
  }

  /** The thread the next huddle should start in, or undefined to start a new one in the channel. */
  private async chooseThread(running: boolean) {
    const threadTs = this.store.getState("thread_ts");
    if (!threadTs) return undefined;
    const startedAt = Number(this.store.getState("thread_started_at")) || 0;
    if (!running && startedAt < weekStart(Date.now())) {
      log("thread.rotating", { threadTs, reason: "new week" });
      return undefined;
    }
    try {
      await this.slack.call("conversations.replies", { channel: config.channelId, ts: threadTs, limit: "1" });
      return threadTs;
    } catch (error) {
      if (error instanceof SlackError && missingThreadErrors.includes(error.code)) {
        log("thread.missing", { threadTs, error: error.code });
        return undefined;
      }
      throw error;
    }
  }

  /** Remembers the thread a new huddle started, and keeps Slack from deleting it. */
  private async adoptThread(threadTs: string) {
    this.store.setState("thread_ts", threadTs);
    this.store.setState("thread_started_at", String(Date.now()));
    log("thread.chosen", { threadTs });
    // Slack deletes a huddle's thread when the huddle ends with nothing in it.
    try {
      await this.slack.call("chat.postMessage", { channel: config.channelId, thread_ts: threadTs, text: threadNote });
    } catch (error) {
      log("thread.note_failed", { threadTs, error: errorMessage(error) });
    }
  }

  /** Joins (or starts) the huddle and stays until it is over. */
  private async keepOne(): Promise<{ waitMs: number; healthy: boolean }> {
    // Huddles the bot was in that it never saw end are settled first, so
    // their people are invited into this one.
    await this.settleOldHuddles();
    const running = this.store.unfinishedHuddles().length > 0;
    const threadTs = await this.chooseThread(running);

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
    if (!callId || !freeWilly?.meeting || !freeWilly?.attendee) throw new Error("rooms.join answered without a call");
    const rootTs = joined.huddle?.thread_root_ts ?? joined.canvas?.root_thread_ts;
    const huddleThreadTs = typeof rootTs === "string" && rootTs && rootTs !== noThread ? rootTs : undefined;
    if (!huddleThreadTs) {
      // Should not happen now that the thread is checked first; start the next one afresh.
      log("thread.none", { callId, asked: threadTs });
      this.store.setState("thread_ts", "");
    } else if (huddleThreadTs !== this.store.getState("thread_ts")) await this.adoptThread(huddleThreadTs);

    const startedAt = Number(joined.huddle?.date_start) > 0 ? Number(joined.huddle.date_start) * 1000 : Date.now();
    this.store.addHuddle(callId, config.channelId, huddleThreadTs, startedAt);
    // Settled by mistake earlier (e.g. Slack briefly did not know it): it is running after all.
    if (this.store.isEnded(callId)) {
      log("huddle.reopened", { callId });
      this.store.reopenHuddle(callId);
    }

    const over = Promise.withResolvers<Outcome>();
    const current: Current = { callId, connectedAt: Date.now(), done: false, missedChecks: 0, goneChecks: 0, over };
    this.current = current;
    this.realtimeAt.clear();
    log("huddle.joining", { callId, threadTs: huddleThreadTs });

    current.media = await connectMedia(freeWilly.meeting, freeWilly.attendee, (end: MediaEnd) =>
      this.finish(
        current,
        end.meetingEnded ? { kind: "ended", reason: end.reason } : { kind: "dropped", reason: end.reason, final: end.final },
      ),
    );
    current.connectedAt = Date.now();
    this.markJoin(callId, this.botId, "self");
    log("huddle.joined", { callId });
    this.onJoined?.(callId);

    await this.check().catch((error) => log("huddle.check_failed", { callId, error: errorMessage(error) }));
    if (!current.done) await this.invite(callId);

    const timer = setInterval(
      () => void this.check().catch((error) => log("huddle.check_failed", { callId, error: errorMessage(error) })),
      checkEveryMs,
    );
    const outcome = await over.promise;
    clearInterval(timer);
    const stayedMs = Date.now() - current.connectedAt;
    log("huddle.over", { callId, stayedMs, ...outcome });
    if (this.stopped) return { waitMs: 0, healthy: true };
    // Slow down a connection that keeps dropping straight after joining,
    // rather than spending the huddle's joins on rejoins.
    const healthy = outcome.kind !== "dropped" || stayedMs >= healthyStayMs;

    try {
      switch (outcome.kind) {
        case "ended":
          current.media?.close();
          this.markLeave(callId, this.botId, "end");
          this.settle(callId, outcome.endedAt ?? Date.now(), outcome.reason);
          return { waitMs: 1_000, healthy };
        case "restart":
          // Slack ends a huddle once its last person leaves. Joining again
          // before then would land back in the old one.
          await current.media?.leave();
          this.markLeave(callId, this.botId, "self");
          await this.waitForEnd(callId);
          return { waitMs: 1_000, healthy };
        case "dropped":
          current.media?.close();
          this.markLeave(callId, this.botId, "self");
          // Removed by someone, or Chime will not take the bot back: give it a while.
          return { waitMs: outcome.reason.includes("removed") ? 5 * 60_000 : outcome.final ? 30_000 : 1_000, healthy };
        default:
          return outcome satisfies never;
      }
    } finally {
      if (this.current === current) this.current = undefined;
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
  }

  private markLeave(callId: string, userId: string, source: Source, at = Date.now()) {
    if (!this.store.openParticipants(callId).includes(userId)) return;
    this.store.leave(callId, userId, at, source);
    log("presence.leave", { callId, userId, source });
  }

  /** Realtime events about the huddle. */
  onEvent(event: SlackResponse) {
    const current = this.current;
    if (!current || current.done) return;
    const type = event.type;
    if (type !== "sh_room_join" && type !== "sh_room_leave" && type !== "sh_room_update") return;
    if (eventCallId(event) !== current.callId) return;

    if (type === "sh_room_update") {
      const room = event.huddle ?? event.room ?? {};
      if (roomEnded(room)) this.finish(current, { kind: "ended", reason: "huddle ended (realtime)", endedAt: endedAtOf(room) });
      return;
    }
    const userId = event.user;
    if (typeof userId !== "string" || userId === this.botId) return;
    this.realtimeAt.set(userId, Date.now());
    if (type === "sh_room_join") this.markJoin(current.callId, userId, "realtime");
    else this.markLeave(current.callId, userId, "realtime");
  }

  /** Asks Slack who is in the huddle and whether it still runs; one at a time. */
  check() {
    this.checking ??= this.runCheck().finally(() => {
      this.checking = undefined;
    });
    return this.checking;
  }

  private async runCheck() {
    const current = this.current;
    if (!current?.media || current.done) return;
    const { callId } = current;
    const askedAt = Date.now();
    const lastCheckAt = Number(this.store.getState("last_check_at")) || askedAt;
    const room = await this.roomInfo(callId);
    if (this.current !== current || current.done) return;
    this.store.setState("last_check_at", String(askedAt));

    if (!room) {
      // Slack no longer knows the huddle. Twice in a row, in case it is a blip.
      if (++current.goneChecks >= 2) this.finish(current, { kind: "ended", reason: "huddle gone (check)" });
      return;
    }
    current.goneChecks = 0;
    if (roomEnded(room)) {
      this.finish(current, { kind: "ended", reason: "huddle ended (check)", endedAt: endedAtOf(room) });
      return;
    }
    // A shape this cannot read must not pass for an empty huddle.
    if (!Array.isArray(room.participants)) {
      log("huddle.check_unreadable", { callId });
      return;
    }

    // People who left while the bot was away left some time after it last
    // looked, not now; the same goes for anyone the poll is the first to notice.
    const leaveAt = askedAt - lastCheckAt > 2 * checkEveryMs ? lastCheckAt : askedAt;
    const listed = new Set(userIds(room.participants));
    const fresh = (userId: string) => (this.realtimeAt.get(userId) ?? 0) < askedAt;
    for (const userId of listed) if (userId !== this.botId && fresh(userId)) this.markJoin(callId, userId, "poll");
    for (const userId of this.others(callId))
      if (!listed.has(userId) && fresh(userId)) this.markLeave(callId, userId, "poll", leaveAt);

    // Slack only counts the bot once its audio is connected. Not being listed
    // twice in a row, well after connecting, means the connection quietly died.
    if (!listed.has(this.botId) && Date.now() - current.connectedAt > listGraceMs) {
      if (++current.missedChecks >= 2)
        this.finish(current, { kind: "dropped", reason: "not listed as a participant", final: false });
      return;
    }
    current.missedChecks = 0;

    // The restart rule: enough joins, and nobody but the bot for a while.
    const joins = this.store.joinCount(callId, this.botId);
    if (joins < config.restartMinJoins || this.others(callId).length) return;
    const aloneSince = this.store.lastLeaveAt(callId, this.botId);
    if (aloneSince !== undefined && Date.now() - aloneSince >= config.restartIdleMs)
      this.finish(current, {
        kind: "restart",
        reason: `restarting after ${joins} joins and ${Math.round((Date.now() - aloneSince) / 60_000)} minutes alone`,
      });
  }

  /** The huddle as Slack sees it, or undefined once Slack no longer knows it. */
  private async roomInfo(callId: string): Promise<SlackResponse | undefined> {
    try {
      const body = await this.slack.call("screenhero.rooms.info", {
        room: callId,
        _x_reason: "all-calls-store/conditional-fetch",
      });
      return body.room ?? undefined;
    } catch (error) {
      if (error instanceof SlackError && (error.code.startsWith("rooms_") || goneErrors.includes(error.code)))
        return undefined;
      throw error;
    }
  }

  private async waitForEnd(callId: string) {
    for (let i = 0; i < 12; i++) {
      await Bun.sleep(5_000);
      let room: SlackResponse | undefined;
      try {
        room = await this.roomInfo(callId);
      } catch {
        continue;
      }
      if (!room || roomEnded(room)) {
        this.settle(callId, endedAtOf(room) ?? Date.now(), "restarted");
        return;
      }
    }
    log("huddle.still_running", { callId });
  }

  /** Settles huddles in the database that Slack says are over. */
  private async settleOldHuddles() {
    for (const callId of this.store.unfinishedHuddles()) {
      try {
        const room = await this.roomInfo(callId);
        if (room && !roomEnded(room)) continue;
        // Without Slack's end time, the last time the bot looked is the best guess.
        const lastCheckAt = Number(this.store.getState("last_check_at")) || Date.now();
        this.settle(callId, endedAtOf(room) ?? lastCheckAt, "ended while the bot was away");
      } catch (error) {
        log("huddle.settle_failed", { callId, error: errorMessage(error) });
      }
    }
  }

  /**
   * Records a huddle as over and queues invites for the opted-in people who
   * were still in it when it ended, or left just before.
   */
  private settle(callId: string, endedAt: number, reason: string) {
    const stillIn = this.others(callId);
    const leftJustBefore = this.store.leftSince(callId, this.botId, endedAt - endSlackMs);
    for (const userId of this.store.openParticipants(callId)) this.markLeave(callId, userId, "end", endedAt);
    this.store.endHuddle(callId, endedAt, reason);
    const recent = Date.now() - endedAt <= inviteWithinMs;
    const invite = recent
      ? [...new Set([...stillIn, ...leftJustBefore])].filter((id) => this.store.isOptedIn(id))
      : [];
    for (const id of invite) this.toInvite.add(id);
    log("huddle.ended", { callId, reason, endedAt: new Date(endedAt).toISOString(), stillIn, invite });
  }

  /** Rings the queued people into the huddle the bot is now in. */
  private async invite(callId: string) {
    const here = new Set(this.store.openParticipants(callId));
    for (const userId of [...this.toInvite]) {
      if (this.current?.callId !== callId || this.current.done) return;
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
