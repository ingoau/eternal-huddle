import { config } from "./config.ts";
import type { Store } from "./db.ts";
import { duration, when } from "./format.ts";
import type { Keeper } from "./keeper.ts";
import { errorMessage, log } from "./log.ts";
import type { Slack } from "./slack.ts";

const everyMs = 5 * 60_000;
const leaderboardSize = 25;

const mention = (userId: string) => `![](@${userId})`;

/** The leaderboard canvas, as markdown. */
export function leaderboardMarkdown(store: Store, keeper: Keeper, botId: string, now = Date.now()) {
  const lines: string[] = [];
  const callId = keeper.callId;
  lines.push("## Right now");
  if (callId) {
    const huddle = store.db
      .query<{ started_at: number }, [string]>("SELECT started_at FROM huddles WHERE call_id = ?")
      .get(callId);
    const here = store.openParticipants(callId).filter((id) => id !== botId);
    if (huddle) lines.push(`The huddle has been running for ${duration(now - huddle.started_at)}.`);
    lines.push(`${store.joinCount(callId, botId)} joins so far.`);
    lines.push(here.length ? `In it: ${here.map(mention).join(" ")}` : "Nobody else is in it. Come say hi!");
  } else {
    lines.push("The bot is starting the next huddle.");
  }

  lines.push("", "## Leaderboard");
  const board = store.leaderboard(botId, now).slice(0, leaderboardSize);
  if (!board.length) lines.push("Nobody yet.");
  board.forEach((row, i) =>
    lines.push(`${i + 1}. ${mention(row.user_id)}: ${duration(row.ms)} (${row.joins} ${row.joins === 1 ? "join" : "joins"})`),
  );

  const totals = store.totals(botId, now);
  lines.push("", "## All time");
  lines.push(`- ${totals.huddles} ${totals.huddles === 1 ? "huddle" : "huddles"}${totals.since ? ` since ${when(totals.since)}` : ""}`);
  lines.push(`- ${totals.people} ${totals.people === 1 ? "person" : "people"}, ${totals.joins} joins, ${duration(totals.ms)} together`);
  const gaps = store.rejoinGaps(botId, 10);
  if (gaps.length) {
    const average = gaps.reduce((sum, gap) => sum + gap.ms, 0) / gaps.length;
    lines.push(`- The bot rejoined in ${duration(average)} on average over its last ${gaps.length} ${gaps.length === 1 ? "gap" : "gaps"}`);
  }

  lines.push("", `DM ${mention(botId)} \`in\` to be rung into the next huddle when one ends while you're in it, \`out\` to stop, or \`me\` for your stats.`);
  lines.push("", `_Updated ${when(now)}_`);
  return lines.join("\n");
}

/** Rewrites the leaderboard canvas every few minutes. */
export function startCanvas(slack: Slack, store: Store, keeper: Keeper) {
  const canvasId = config.canvasId;
  if (!canvasId) return;
  const update = async () => {
    try {
      const markdown = leaderboardMarkdown(store, keeper, slack.userId);
      await slack.call("canvases.edit", {
        canvas_id: canvasId,
        changes: JSON.stringify([
          { operation: "replace", document_content: { type: "markdown", markdown } },
        ]),
      });
      log("canvas.updated", { canvasId });
    } catch (error) {
      log("canvas.failed", { canvasId, error: errorMessage(error) });
    }
  };
  setTimeout(update, 15_000);
  setInterval(update, everyMs);
}
