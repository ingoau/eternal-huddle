function required(name: string) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

function optional(name: string) {
  return process.env[name]?.trim() || undefined;
}

function number(name: string, fallback: number) {
  const raw = optional(name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0)
    throw new Error(`${name} must be a positive number`);
  return value;
}

const token = optional("SLACK_ENTERPRISE_XOXC") ?? optional("SLACK_TEAM_XOXC");
if (!token) throw new Error("Missing SLACK_ENTERPRISE_XOXC or SLACK_TEAM_XOXC");

export const config = {
  /** The bot account's browser session token (xoxc-). */
  token,
  /** The `d` cookie that goes with the token. */
  cookie: required("SLACK_XOXD"),
  /** The channel the huddle lives in. */
  channelId: required("CHANNEL_ID"),
  /** The canvas the leaderboard is written to; no leaderboard without it. */
  canvasId: optional("CANVAS_ID"),
  /**
   * A user OAuth token (xoxp-) for the same account, from a Slack app with the
   * canvases:write user scope. canvases.edit refuses browser-session tokens.
   */
  xoxp: optional("SLACK_XOXP"),
  /** Where Slack hosts the huddle's media. Nothing is streamed, so it hardly matters. */
  region: optional("SLACK_HUDDLE_REGION") ?? "us-east-1",
  /**
   * Slack lets a huddle take 250 joins, rejoins included. A huddle that has
   * had at least this many joins (the bot's own not counted) and nobody but
   * the bot in it for `restartIdleMs` is restarted, so it starts fresh.
   */
  restartMinJoins: number("RESTART_MIN_JOINS", 10),
  restartIdleMs: number("RESTART_IDLE_MINUTES", 10) * 60_000,
  dataDir: optional("DATA_DIR") ?? "data",
};
