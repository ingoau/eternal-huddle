import { config } from "./config.ts";
import type { Store } from "./db.ts";
import { duration } from "./format.ts";
import { errorMessage, log } from "./log.ts";
import type { Slack, SlackResponse } from "./slack.ts";

const help = (channelId: string) =>
  [
    `Hey! I keep a huddle running in <#${channelId}> all the time. Slack ends huddles after a day, so I start a new one right away.`,
    "• `in`: get invited when a huddle you're in ends",
    "• `out`: stop getting invited",
    "• `me`: see your stats",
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
      text = "Done! I'll invite you to the new huddle whenever one you're in ends.";
    } else if (command === "out") {
      this.store.setOptIn(userId, false);
      text = "Done, I won't invite you anymore.";
    } else if (command === "me") {
      text = this.stats(userId);
    } else {
      const now = Date.now();
      if (now - (this.helpedAt.get(userId) ?? 0) < helpEveryMs) return;
      this.helpedAt.set(userId, now);
      text = help(config.channelId);
    }
    await this.slack.call("chat.postMessage", { channel, text });
    log("dm.answered", { userId, command });
  }

  private stats(userId: string) {
    const board = this.store.leaderboard(this.slack.userId);
    const rank = board.findIndex((row) => row.user_id === userId);
    const invites = this.store.isOptedIn(userId)
      ? "You'll get invited when a huddle you're in ends."
      : "Send `in` to get invited when a huddle you're in ends.";
    if (rank < 0) return `You haven't been in the huddle yet.\n${invites}`;
    const row = board[rank]!;
    return [
      `You've been in the huddle for *${duration(row.ms)}* (${row.joins} ${row.joins === 1 ? "join" : "joins"}). You're #${rank + 1} out of ${board.length}.`,
      invites,
    ].join("\n");
  }
}
