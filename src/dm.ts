import type { Store } from "./db.ts";
import { duration } from "./format.ts";
import { errorMessage, log } from "./log.ts";
import type { Slack, SlackResponse } from "./slack.ts";

const help = [
  "I keep the huddle running around the clock. Slack ends every huddle after a day, and I start the next one straight away in the same thread (a new thread each week).",
  "• `in`: ring you into the new huddle when one ends while you're in it",
  "• `out`: stop doing that",
  "• `me`: your huddle stats",
].join("\n");

/** How long before the help text is sent to the same person again. */
const helpEveryMs = 10 * 60_000;

/** Answers direct messages: `in`, `out` and `me`. */
export class DirectMessages {
  private helpedAt = new Map<string, number>();

  constructor(
    private slack: Slack,
    private store: Store,
  ) {}

  onEvent(event: SlackResponse) {
    if (event.type !== "message" || event.subtype || event.thread_ts || event.bot_id) return;
    const channel = event.channel;
    if (typeof channel !== "string" || !(event.channel_type === "im" || channel.startsWith("D"))) return;
    const userId = event.user;
    // Not the bot itself, Slackbot or an app, any of which could answer back.
    if (typeof userId !== "string" || userId === this.slack.userId || userId === "USLACKBOT" || userId.startsWith("B"))
      return;
    const command = String(event.text ?? "").trim().toLowerCase().replace(/^`|`$/g, "");
    void this.answer(channel, userId, command).catch((error) =>
      log("dm.failed", { userId, command, error: errorMessage(error) }),
    );
  }

  private async answer(channel: string, userId: string, command: string) {
    let text: string;
    if (command === "in") {
      this.store.setOptIn(userId, true);
      text = "You're in. When a huddle ends while you're in it, I'll ring you into the next one.";
    } else if (command === "out") {
      this.store.setOptIn(userId, false);
      text = "You're out. I won't ring you into new huddles.";
    } else if (command === "me") {
      text = this.stats(userId);
    } else {
      const now = Date.now();
      if (now - (this.helpedAt.get(userId) ?? 0) < helpEveryMs) return;
      this.helpedAt.set(userId, now);
      text = help;
    }
    await this.slack.call("chat.postMessage", { channel, text });
    log("dm.answered", { userId, command });
  }

  private stats(userId: string) {
    const board = this.store.leaderboard(this.slack.userId);
    const rank = board.findIndex((row) => row.user_id === userId);
    const optedIn = this.store.isOptedIn(userId) ? "You're opted in to invites." : "You're not opted in to invites; send `in` to opt in.";
    if (rank < 0) return `You haven't been in the huddle yet. ${optedIn}`;
    const row = board[rank]!;
    return [
      `You've spent *${duration(row.ms)}* in the huddle over ${row.joins} ${row.joins === 1 ? "join" : "joins"}.`,
      `That's #${rank + 1} of ${board.length} on the leaderboard.`,
      optedIn,
    ].join("\n");
  }
}
