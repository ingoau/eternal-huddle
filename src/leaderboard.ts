import { config } from "./config.ts";
import type { Store } from "./db.ts";
import { duration } from "./format.ts";
import type { Keeper } from "./keeper.ts";
import { errorMessage, log } from "./log.ts";
import { SlackError, type Slack } from "./slack.ts";

const everyMs = 5 * 60_000;
const leaderboardSize = 25;
const nameMaxAgeMs = 24 * 60 * 60_000;

/** Slack mrkdwn treats these as markup. */
const escape = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * The leaderboard, as a message at the bottom of the channel. It is edited
 * every few minutes, and posted again (and pinned, with the old one deleted)
 * whenever a new huddle starts, so it sits right under the huddle.
 *
 * People are shown by name rather than @-mention: a new message with
 * mentions would notify everyone on it every time it is posted again.
 */
export class Leaderboard {
  private names = new Map<string, { name: string; at: number }>();
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private slack: Slack,
    private store: Store,
    private keeper: Keeper,
  ) {}

  start() {
    this.refresh();
    setInterval(() => this.refresh(), everyMs);
  }

  /** Brings the message up to date, one refresh at a time. */
  refresh() {
    this.queue = this.queue.then(() =>
      this.update().catch((error) => log("leaderboard.failed", { error: errorMessage(error) })),
    );
  }

  private async update() {
    const callId = this.keeper.callId;
    const ts = this.store.getState("leaderboard_ts");
    const postedFor = this.store.getState("leaderboard_call_id");
    // A new message only ever goes right under a huddle the bot is in.
    if (!ts && !callId) return;
    const text = await this.text(callId);
    if (callId && (!ts || callId !== postedFor)) return this.repost(text, callId, ts);
    try {
      await this.slack.call("chat.update", { channel: config.channelId, ts: ts!, text });
    } catch (error) {
      // Someone deleted it: post it again. Any other failure waits for the next try.
      if (error instanceof SlackError && error.code === "message_not_found") {
        this.store.setState("leaderboard_ts", "");
        if (callId) return this.repost(text, callId, undefined);
        return;
      }
      throw error;
    }
  }

  private async repost(text: string, callId: string, oldTs: string | undefined) {
    const posted = await this.slack.call("chat.postMessage", { channel: config.channelId, text });
    const ts = String(posted.ts);
    this.store.setState("leaderboard_ts", ts);
    this.store.setState("leaderboard_call_id", callId);
    log("leaderboard.posted", { ts, callId });
    try {
      await this.slack.call("pins.add", { channel: config.channelId, timestamp: ts });
    } catch (error) {
      if (!(error instanceof SlackError && error.code === "already_pinned"))
        log("leaderboard.pin_failed", { ts, error: errorMessage(error) });
    }
    if (oldTs && oldTs !== ts) {
      try {
        await this.slack.call("chat.delete", { channel: config.channelId, ts: oldTs });
      } catch (error) {
        if (!(error instanceof SlackError && error.code === "message_not_found"))
          log("leaderboard.delete_failed", { ts: oldTs, error: errorMessage(error) });
      }
    }
  }

  /** Someone's display name, looked up once a day. */
  private async name(userId: string) {
    const cached = this.names.get(userId);
    if (cached && Date.now() - cached.at < nameMaxAgeMs) return cached.name;
    try {
      const { user } = await this.slack.call("users.info", { user: userId });
      const name = String(user?.profile?.display_name || user?.profile?.real_name || user?.name || userId);
      this.names.set(userId, { name, at: Date.now() });
      return name;
    } catch (error) {
      log("leaderboard.name_failed", { userId, error: errorMessage(error) });
      return cached?.name ?? userId;
    }
  }

  private async text(callId: string | undefined, now = Date.now()) {
    const botId = this.slack.userId;
    const lines = [":headphones: *Eternal huddle*"];

    if (callId) {
      const huddle = this.store.db
        .query<{ started_at: number }, [string]>("SELECT started_at FROM huddles WHERE call_id = ?")
        .get(callId);
      const here = this.store.openParticipants(callId).filter((id) => id !== botId);
      const names = await Promise.all(here.map((id) => this.name(id)));
      const running = huddle ? `Running for ${duration(now - huddle.started_at)}, ` : "";
      lines.push(`${running}${plural(this.store.joinCount(callId, botId), "join", "joins")} so far.`);
      lines.push(names.length ? `In it now: ${names.map(escape).join(", ")}` : "Nobody else is in it. Come say hi!");
    } else {
      lines.push("Starting the next huddle…");
    }

    lines.push("", "*Leaderboard*");
    const board = this.store.leaderboard(botId, now).slice(0, leaderboardSize);
    if (!board.length) lines.push("Nobody yet.");
    for (const [i, row] of board.entries())
      lines.push(`${i + 1}. ${escape(await this.name(row.user_id))}: ${duration(row.ms)} (${plural(row.joins, "join", "joins")})`);

    const totals = this.store.totals(botId, now);
    lines.push("", "*All time*");
    lines.push(
      `${plural(totals.huddles, "huddle", "huddles")}${totals.since ? ` since <!date^${Math.floor(totals.since / 1000)}^{date_short}|${new Date(totals.since).toISOString().slice(0, 10)}>` : ""}, ${plural(totals.people, "person", "people")}, ${plural(totals.joins, "join", "joins")}, ${duration(totals.ms)} together.`,
    );
    const gaps = this.store.rejoinGaps(botId, 10);
    if (gaps.length) {
      const average = gaps.reduce((sum, gap) => sum + gap.ms, 0) / gaps.length;
      lines.push(`When a huddle ends, the next one starts in ${duration(average)} on average (last ${plural(gaps.length, "time", "times")}).`);
    }

    lines.push(
      "",
      `DM <@${botId}> \`in\` to be rung into the next huddle when one ends while you're in it, \`out\` to stop, or \`me\` for your stats.`,
      `_Updated <!date^${Math.floor(now / 1000)}^{time}|${new Date(now).toISOString().slice(11, 16)} UTC>_`,
    );
    return lines.join("\n");
  }
}
