import { setTimeout as delay } from "node:timers/promises";
import { connectMedia, type MediaConnection, type MediaEnd } from "./chime.ts";
import { config } from "./config.ts";
import type { Source, Store } from "./db.ts";
import { errorMessage, log } from "./log.ts";
import { SlackError, type Slack, type SlackResponse } from "./slack.ts";

/** How often Slack is asked who is in the huddle, to catch what realtime missed. */
const checkEveryMs = 30_000;
const watchEveryMs = 5_000;
/** Allow for a few more reconnects before Slack's 250-join cap. */
const nearJoinLimit = 240;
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
const goneErrors = ["room_not_found", "rooms_not_found", "rooms_unauthorized_room", "invalid_room", "missing_room"];
/** What conversations.replies answers for a thread that is gone. */
const missingThreadErrors = ["thread_not_found", "message_not_found"];
/** Slack's placeholder for a huddle with no thread. */
const noThread = "0000000000.000000";

type Outcome =
  | { kind: "ended"; reason: string; endedAt?: number }
  | { kind: "replaced"; reason: string; joined: SlackResponse }
  | { kind: "dropped"; reason: string; final: boolean }
  | { kind: "restart"; reason: string };

type Current = {
  callId: string;
  media?: Pick<MediaConnection, "leave" | "close" | "setCamera">;
  connectedAt: number;
  /** Set once the outcome is known; nothing more should happen in this huddle. */
  done: boolean;
  missedChecks: number;
  goneChecks: number;
  checking?: Promise<void>;
  checkAgain: boolean;
  checkedAt: number;
  lastSeenAt: number;
  revision: number;
  ready: boolean;
  synced: boolean;
  pendingLeaves: Map<string, number>;
  pendingJoins: Map<string, number>;
  joining?: Promise<SlackResponse>;
  inviting?: boolean;
  over: PromiseWithResolvers<Outcome>;
};

function userIds(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  return list.flatMap((entry) => {
    if (typeof entry === "string") return entry ? [entry] : [];
    const id = (entry as { user_id?: unknown } | null)?.user_id;
    return typeof id === "string" && id ? [id] : [];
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
 * Watches the channel's huddle even when the bot has left the call.
 * When a huddle ends, it starts the next one straight away and rings
 * the opted-in people who were still in the old one.
 */
export class Keeper {
  private current?: Current;
  /** Opted-in people to ring once the bot is in the next huddle. */
  private toInvite = new Map<string, { expires: number; attempts: number }>();
  /** The room ended between an outside check and rooms.join. Reuse that join. */
  private pendingJoin?: SlackResponse;
  private shutdown = new AbortController();

  private get stopped() {
    return this.shutdown.signal.aborted;
  }

  private async pause(ms: number) {
    try {
      await delay(ms, undefined, { signal: this.shutdown.signal });
    } catch (error) {
      if (!this.stopped) throw error;
    }
  }
  onChange?: () => void;

  constructor(
    private slack: Pick<Slack, "userId" | "call">,
    private store: Store,
    private connect: (...args: Parameters<typeof connectMedia>) => Promise<NonNullable<Current["media"]>> = connectMedia,
  ) {}

  get botId() {
    return this.slack.userId;
  }

  /** The live huddle, including when the bot is watching from outside. */
  get callId() {
    return this.current?.synced && !this.current.done ? this.current.callId : undefined;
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
      if (!this.stopped) await this.pause(waitMs);
    }
  }

  /** Stops without leaving the huddle, so a restart drops straight back in. */
  stop() {
    this.shutdown.abort();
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
  private async chooseThread() {
    const threadTs = this.store.getState("thread_ts");
    if (!threadTs) return undefined;
    const startedAt = Number(this.store.getState("thread_started_at")) || 0;
    if (config.weeklyFreshThread && startedAt < weekStart(Date.now())) {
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
      log("thread.check_failed", { threadTs, error: errorMessage(error) });
      return threadTs;
    }
  }

  /**
   * Remembers the thread a new huddle started. Slack deletes a huddle's thread
   * when the huddle ends with nothing posted in it; the next huddle then finds
   * it gone and starts a new thread, until one has messages and sticks.
   */
  private adoptThread(threadTs: string) {
    this.store.setState("thread_ts", threadTs);
    this.store.setState("thread_started_at", String(Date.now()));
    log("thread.chosen", { threadTs });
  }

  private async joinRoom(runningCallId?: string) {
    const threadTs = runningCallId
      ? this.store.threadFor(runningCallId) ?? this.store.getState("thread_ts")
      : await this.chooseThread();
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
      log("thread.none", { callId, asked: threadTs });
    } else if (huddleThreadTs !== this.store.getState("thread_ts")) this.adoptThread(huddleThreadTs);

    const startedAt = Number(joined.huddle?.date_start) > 0 ? Number(joined.huddle.date_start) * 1000 : Date.now();
    this.store.addHuddle(callId, config.channelId, huddleThreadTs, startedAt);
    // Settled by mistake earlier (e.g. Slack briefly did not know it): it is running after all.
    if (callId !== runningCallId && this.store.isEnded(callId)) {
      log("huddle.reopened", { callId });
      this.store.reopenHuddle(callId);
    }

    return joined;
  }

  private async attach(current: Current, joined: SlackResponse) {
    const { callId } = current;
    const { meeting, attendee } = joined.call.free_willy;
    log("huddle.joining", { callId });
    const media = await this.connect(meeting, attendee, (end: MediaEnd) => {
      if (!current.media || current.media !== media) return;
      this.finish(
        current,
        end.meetingEnded ? { kind: "ended", reason: end.reason } : { kind: "dropped", reason: end.reason, final: end.final },
      );
    });
    if (current.done) return media.close();
    current.media = media;
    current.connectedAt = Date.now();
    current.missedChecks = 0;
    this.markJoin(callId, this.botId, "self");
    log("huddle.joined", { callId });
  }

  /** Watch a known room first. Joining it just to count people would spend a join on every restart. */
  private async keepOne(): Promise<{ waitMs: number; healthy: boolean }> {
    const known = this.pendingJoin ? undefined : await this.settleOldHuddles();
    if (this.stopped) return { waitMs: 0, healthy: true };
    const joined = this.pendingJoin ?? (known ? undefined : await this.joinRoom());
    this.pendingJoin = undefined;
    const callId = known ?? String(joined!.call.call_id);
    const current: Current = {
      callId, connectedAt: Date.now(), done: false, missedChecks: 0, goneChecks: 0,
      checkAgain: false, checkedAt: 0, revision: 0, ready: false, synced: false, pendingLeaves: new Map(),
      pendingJoins: new Map(),
      lastSeenAt: (known && Number(this.store.getState("last_check_at"))) || Date.now(),
      over: Promise.withResolvers<Outcome>(),
    };
    this.current = current;
    if (joined) {
      const participants = new Set(userIds(joined.huddle?.participants));
      participants.delete(this.botId);
      if (participants.size < 2) await this.attach(current, joined);
    }
    if (this.stopped) return { waitMs: 0, healthy: true };
    current.ready = true;
    this.requestCheck();
    const timer = setInterval(() => {
      const stable = current.media && !current.pendingLeaves.size && !current.pendingJoins.size && !current.goneChecks;
      const interval = stable ? checkEveryMs : watchEveryMs;
      if (!current.checking && Date.now() - current.checkedAt >= interval) this.requestCheck();
    }, watchEveryMs);
    const outcome = await current.over.promise;
    clearInterval(timer);
    const stayedMs = Date.now() - current.connectedAt;
    log("huddle.over", { callId, stayedMs, kind: outcome.kind, reason: outcome.reason });
    if (this.stopped) return { waitMs: 0, healthy: true };
    // Slow down a connection that keeps dropping straight after joining,
    // rather than spending the huddle's joins on rejoins.
    const healthy = outcome.kind !== "dropped" || stayedMs >= healthyStayMs;

    try {
      switch (outcome.kind) {
        case "replaced":
          this.pendingJoin = outcome.joined;
          this.settle(callId, Date.now(), outcome.reason, current.pendingLeaves);
          return { waitMs: 0, healthy };
        case "ended": {
          current.media?.close();
          this.markLeave(callId, this.botId, "end");
          this.settle(callId, outcome.endedAt ?? Date.now(), outcome.reason, current.pendingLeaves);
          // A concurrent rejoin may have already started the replacement.
          const next = await current.joining?.catch(() => undefined);
          if (next && next.call.call_id !== callId) this.pendingJoin = next;
          return { waitMs: 1_000, healthy };
        }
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
    current.revision++;
    current.lastSeenAt = Date.now();
    if (type === "sh_room_join") {
      current.pendingLeaves.delete(userId);
      // Late events and a second device must not create phantom sessions.
      if (!current.pendingJoins.has(userId)) current.pendingJoins.set(userId, current.lastSeenAt);
    } else {
      // Slack sends a leave per connection. Wait for the roster before
      // closing a session, but keep the event time for the 60-second cutoff.
      current.pendingJoins.delete(userId);
      current.pendingLeaves.set(userId, current.lastSeenAt);
    }
    this.requestCheck();
  }

  private requestCheck() {
    void this.check().catch((error) => log("huddle.check_failed", { error: errorMessage(error) }));
  }

  /** Serialize room checks and connection changes. Recheck events that arrived in flight. */
  check() {
    const current = this.current;
    if (!current?.ready || current.done) return Promise.resolve();
    if (current.checking) {
      current.checkAgain = true;
      return current.checking;
    }
    current.checking = this.runCheck(current).finally(() => {
      current.checking = undefined;
      if (current.checkAgain && !current.done) {
        current.checkAgain = false;
        this.requestCheck();
      }
    });
    return current.checking;
  }

  private async runCheck(current: Current) {
    const { callId, revision } = current;
    const askedAt = Date.now();
    current.checkedAt = askedAt;
    const lastCheckAt = Number(this.store.getState("last_check_at")) || askedAt;
    const room = await this.roomInfo(callId);
    if (current.done || current.revision !== revision) return;
    if (!room) {
      // Slack no longer knows the huddle. Twice in a row, in case it is a blip.
      if (++current.goneChecks >= 2)
        this.finish(current, { kind: "ended", reason: "huddle gone (check)", endedAt: current.lastSeenAt });
      return;
    }
    current.goneChecks = 0;
    if (roomEnded(room)) {
      this.finish(current, {
        kind: "ended", reason: "huddle ended (check)", endedAt: endedAtOf(room) ?? current.lastSeenAt,
      });
      return;
    }
    // A shape this cannot read must not pass for an empty huddle.
    const ids = userIds(room.participants);
    if (!Array.isArray(room.participants) || ids.length !== room.participants.length) {
      log("huddle.check_unreadable", { callId });
      return;
    }

    current.lastSeenAt = askedAt;
    this.store.setState("last_check_at", String(askedAt));
    const leaveAt = askedAt - lastCheckAt > 2 * checkEveryMs ? lastCheckAt : askedAt;
    const listed = new Set(ids);
    listed.delete(this.botId);
    const previous = this.others(callId);
    const changed = previous.length !== listed.size || previous.some((id) => !listed.has(id));
    for (const userId of listed) {
      const joinedAt = current.pendingJoins.get(userId);
      this.markJoin(callId, userId, joinedAt === undefined ? "poll" : "realtime", joinedAt ?? askedAt);
    }
    for (const [id, at] of current.pendingJoins)
      if (listed.has(id) || askedAt - at >= watchEveryMs) current.pendingJoins.delete(id);
    for (const userId of previous) {
      if (listed.has(userId)) continue;
      const leftAt = current.pendingLeaves.get(userId);
      this.markLeave(callId, userId, leftAt === undefined ? "poll" : "realtime", leftAt ?? leaveAt);
    }
    for (const [id, at] of current.pendingLeaves)
      if (!listed.has(id) || askedAt - at >= watchEveryMs) current.pendingLeaves.delete(id);
    const firstRoster = !current.synced;
    current.synced = true;
    if (firstRoster || changed) this.onChange?.();

    if (listed.size >= 2) {
      if (this.toInvite.size) void this.invite(current);
      const media = current.media;
      if (media) {
        current.media = undefined; // Ignore disconnect callbacks caused by this intentional leave.
        media.setCamera(undefined);
        this.markLeave(callId, this.botId, "self");
        try {
          await media.leave();
        } finally {
          media.close();
        }
        log("huddle.watching", { callId });
      }
      return;
    }
    if (!current.media) {
      try {
        current.joining = this.joinRoom(callId);
        const joined = await current.joining;
        if (current.done) return;
        current.joining = undefined;
        if (joined.call.call_id !== callId) {
          this.finish(current, { kind: "replaced", reason: "room changed while rejoining", joined });
          return;
        }
        await this.attach(current, joined);
        if (current.done) return;
        current.checkAgain = true;
      } catch (error) {
        this.finish(current, { kind: "dropped", reason: errorMessage(error), final: false });
        return;
      }
    }
    if (revision !== current.revision) return;
    if (this.toInvite.size) void this.invite(current);
    // Only consult the database on roster changes and checks, never per video frame.
    if (listed.size === 1) {
      const now = Date.now();
      const start = now - this.store.runningTime(callId, this.botId, now).elapsed;
      current.media?.setCamera(() => Date.now() - start);
    } else current.media?.setCamera(undefined);

    // Slack only counts the bot once its audio is connected. Not being listed
    // twice in a row, well after connecting, means the connection quietly died.
    if (!ids.includes(this.botId) && Date.now() - current.connectedAt > listGraceMs) {
      if (++current.missedChecks >= 2)
        this.finish(current, { kind: "dropped", reason: "not listed as a participant", final: false });
      return;
    }
    current.missedChecks = 0;

    // The restart rule: enough joins, and nobody but the bot for a while.
    if (listed.size) return;
    const joins = this.store.joinCount(callId);
    if (joins < nearJoinLimit && this.store.joinCount(callId, this.botId) < config.restartMinJoins) return;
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
      if (!body.room) throw new Error("screenhero.rooms.info answered without a room");
      return body.room;
    } catch (error) {
      if (error instanceof SlackError && goneErrors.includes(error.code))
        return undefined;
      throw error;
    }
  }

  private async waitForEnd(callId: string) {
    for (let i = 0; i < 12 && !this.stopped; i++) {
      await this.pause(5_000);
      if (this.stopped) return;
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
    const [latest, ...older] = this.store.unfinishedHuddles();
    // The regular check handles the newest room, including the two-miss
    // safeguard and the decision whether to connect audio at all.
    for (const callId of older) {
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
    return latest;
  }

  /**
   * Records a huddle as over and queues invites for the opted-in people who
   * were still in it when it ended, or left just before.
   */
  private settle(callId: string, endedAt: number, reason: string, pendingLeaves?: Map<string, number>) {
    const stillIn = this.others(callId);
    const leftJustBefore = this.store.leftSince(callId, this.botId, endedAt - endSlackMs);
    for (const userId of this.store.openParticipants(callId)) {
      const leftAt = pendingLeaves?.get(userId);
      this.markLeave(callId, userId, leftAt === undefined ? "end" : "realtime", Math.min(leftAt ?? endedAt, endedAt));
    }
    this.store.endHuddle(callId, endedAt, reason);
    const recent = Date.now() - endedAt <= inviteWithinMs;
    const invite = recent
      ? [...new Set([...stillIn, ...leftJustBefore])].filter((id) => this.store.isOptedIn(id))
      : [];
    for (const id of invite) this.toInvite.set(id, { attempts: 0, expires: endedAt + inviteWithinMs });
    log("huddle.ended", { callId, reason, endedAt: new Date(endedAt).toISOString(), stillIn, invite });
  }

  /** Rings the queued people into the huddle the bot is now in. */
  private async invite(current: Current) {
    if (current.inviting) return;
    current.inviting = true;
    const { callId } = current;
    try {
      for (const [userId, invitation] of [...this.toInvite]) {
        if (current.done) return;
        this.toInvite.delete(userId);
        if (invitation.expires <= Date.now() || this.store.openParticipants(callId).includes(userId)
          || !this.store.isOptedIn(userId)) continue;
        try {
          await this.slack.call("rooms.notifyMember", {
            channel_id: config.channelId,
            user_id: userId,
            _x_reason: "huddle-notify-member",
          });
          log("invite.sent", { callId, userId });
        } catch (error) {
          // A later check retries, unless the person joined, opted out or the room ended.
          if (!current.done && ++invitation.attempts < 3) this.toInvite.set(userId, invitation);
          log("invite.failed", { callId, userId, error: errorMessage(error) });
        }
      }
    } finally {
      current.inviting = false;
    }
  }
}
