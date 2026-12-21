import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

export type Source = "realtime" | "poll" | "self" | "end";
const resetAfterMs = 60_000;

/**
 * Everything the bot remembers, in SQLite. Times are Unix milliseconds.
 *
 * - `huddles`: every huddle the bot has been in.
 * - `presence`: every join and leave, the bot's own included, so the gap
 *   between a huddle ending and the bot rejoining shows up.
 * - `sessions`: each stretch someone spent in a huddle, for the leaderboard.
 * - `optins`: who wants to be invited back into a new huddle.
 * - `state`: odds and ends, such as the thread huddles run in.
 */
export class Store {
  readonly db: Database;
  // An open streak grows at exactly one second per second between roster changes.
  private running?: { callId: string; botId: string; at: number; elapsed: number };

  constructor(dir: string) {
    mkdirSync(dir, { recursive: true });
    this.db = new Database(join(dir, "eternal-huddle.sqlite"), { create: true, strict: true });
    this.db.run("PRAGMA journal_mode = WAL");
    this.db.run("PRAGMA busy_timeout = 5000");
    this.db.run(`CREATE TABLE IF NOT EXISTS huddles (
      call_id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL,
      thread_ts TEXT,
      started_at INTEGER NOT NULL,
      ended_at INTEGER,
      end_reason TEXT
    )`);
    this.db.run(`CREATE TABLE IF NOT EXISTS presence (
      id INTEGER PRIMARY KEY,
      call_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('join', 'leave')),
      at INTEGER NOT NULL,
      source TEXT NOT NULL
    )`);
    this.db.run("CREATE INDEX IF NOT EXISTS presence_call ON presence (call_id, kind)");
    this.db.run(`CREATE TABLE IF NOT EXISTS sessions (
      id INTEGER PRIMARY KEY,
      call_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      joined_at INTEGER NOT NULL,
      left_at INTEGER
    )`);
    this.db.run("CREATE INDEX IF NOT EXISTS sessions_user ON sessions (user_id)");
    this.db.run("CREATE INDEX IF NOT EXISTS sessions_open ON sessions (call_id, user_id, left_at)");
    this.db.run("CREATE INDEX IF NOT EXISTS sessions_recent ON sessions (coalesce(left_at, 9223372036854775807) DESC)");
    this.db.run(`CREATE TABLE IF NOT EXISTS optins (
      user_id TEXT PRIMARY KEY,
      opted_in INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`);
    this.db.run("CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  }

  getState(key: string) {
    return this.db.query<{ value: string }, [string]>("SELECT value FROM state WHERE key = ?").get(key)
      ?.value;
  }

  setState(key: string, value: string) {
    this.db
      .query("INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
      .run(key, value);
  }

  /** Records a huddle the first time the bot is in it. */
  addHuddle(callId: string, channelId: string, threadTs: string | undefined, startedAt: number) {
    this.db
      .query(
        `INSERT INTO huddles (call_id, channel_id, thread_ts, started_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (call_id) DO UPDATE SET thread_ts = coalesce(excluded.thread_ts, huddles.thread_ts)`,
      )
      .run(callId, channelId, threadTs ?? null, startedAt);
  }

  threadFor(callId: string) {
    return this.db.query<{ thread_ts: string | null }, [string]>(
      "SELECT thread_ts FROM huddles WHERE call_id = ?",
    ).get(callId)?.thread_ts ?? undefined;
  }

  /** Marks a huddle over and closes everyone's open sessions in it. */
  endHuddle(callId: string, at: number, reason: string) {
    this.running = undefined;
    this.db.transaction(() => {
      this.db
        .query("UPDATE huddles SET ended_at = ?, end_reason = ? WHERE call_id = ? AND ended_at IS NULL")
        .run(at, reason, callId);
      this.db.query("UPDATE sessions SET left_at = ? WHERE call_id = ? AND left_at IS NULL").run(at, callId);
    })();
  }

  /** Undoes endHuddle for a huddle Slack turned out to still be running. */
  reopenHuddle(callId: string) {
    this.db.query("UPDATE huddles SET ended_at = NULL, end_reason = NULL WHERE call_id = ?").run(callId);
  }

  isEnded(callId: string) {
    return (
      this.db
        .query<{ ended_at: number | null }, [string]>("SELECT ended_at FROM huddles WHERE call_id = ?")
        .get(callId)?.ended_at != null
    );
  }

  /** When someone other than `botId` last left a huddle. */
  lastLeaveAt(callId: string, botId: string) {
    return (
      this.db
        .query<{ at: number | null }, [string, string]>(
          "SELECT max(at) AS at FROM presence WHERE call_id = ? AND kind = 'leave' AND user_id != ?",
        )
        .get(callId, botId)?.at ?? undefined
    );
  }

  /** People other than `botId` who left a huddle at or after `since`. */
  leftSince(callId: string, botId: string, since: number) {
    return this.db
      .query<{ user_id: string }, [string, string, number]>(
        "SELECT DISTINCT user_id FROM presence WHERE call_id = ? AND kind = 'leave' AND user_id != ? AND at >= ?",
      )
      .all(callId, botId, since)
      .map((row) => row.user_id);
  }

  /** Huddles the bot never saw end, e.g. because it was stopped. */
  unfinishedHuddles() {
    return this.db
      .query<{ call_id: string }, []>("SELECT call_id FROM huddles WHERE ended_at IS NULL ORDER BY started_at DESC, rowid DESC")
      .all()
      .map((row) => row.call_id);
  }

  join(callId: string, userId: string, at: number, source: Source) {
    this.running = undefined;
    this.db.transaction(() => {
      this.db
        .query("INSERT INTO presence (call_id, user_id, kind, at, source) VALUES (?, ?, 'join', ?, ?)")
        .run(callId, userId, at, source);
      this.db
        .query("INSERT INTO sessions (call_id, user_id, joined_at) VALUES (?, ?, ?)")
        .run(callId, userId, at);
    })();
  }

  leave(callId: string, userId: string, at: number, source: Source) {
    this.running = undefined;
    this.db.transaction(() => {
      this.db
        .query("INSERT INTO presence (call_id, user_id, kind, at, source) VALUES (?, ?, 'leave', ?, ?)")
        .run(callId, userId, at, source);
      this.db
        .query("UPDATE sessions SET left_at = max(joined_at, ?) WHERE call_id = ? AND user_id = ? AND left_at IS NULL")
        .run(at, callId, userId);
    })();
  }

  /** Who the database has in a huddle right now: open sessions. */
  openParticipants(callId: string) {
    return this.db
      .query<{ user_id: string }, [string]>(
        "SELECT DISTINCT user_id FROM sessions WHERE call_id = ? AND left_at IS NULL",
      )
      .all(callId)
      .map((row) => row.user_id);
  }

  /**
   * Walk backwards from the present, merging overlapping stays across room
   * changes. Sorting by end time means even a long stay that began much earlier
   * is counted before we decide a gap broke the streak. Only the current room
   * can contribute open sessions (an old room may still need settling).
   */
  runningTime(callId: string, botId: string, now = Date.now()) {
    const cached = this.running;
    if (cached && cached.callId === callId && cached.botId === botId && now >= cached.at)
      return { elapsed: cached.elapsed + now - cached.at, resetsAt: undefined };
    const stays = this.db.query<{ joined_at: number; left_at: number | null }, [string, string]>(
      `SELECT joined_at, left_at FROM sessions
       WHERE user_id != ? AND (left_at IS NOT NULL OR call_id = ?)
       ORDER BY coalesce(left_at, 9223372036854775807) DESC`,
    );
    let start = now;
    let elapsed = 0;
    let resetsAt: number | undefined;
    let first = true;
    for (const { joined_at, left_at } of stays.iterate(botId, callId)) {
      const end = left_at ?? now;
      if (start - end >= resetAfterMs) break;
      if (first && left_at !== null) resetsAt = end + resetAfterMs;
      first = false;
      elapsed += Math.max(0, Math.min(start, end) - joined_at);
      start = Math.min(start, joined_at);
    }
    if (!first && resetsAt === undefined) this.running = { callId, botId, at: now, elapsed };
    return { elapsed, resetsAt };
  }

  /** Exclude the bot from displayed counts, but include it for Slack's join limit. */
  joinCount(callId: string, botId?: string) {
    return (
      this.db
        .query<{ n: number }, [string, string | null]>(
          "SELECT count(*) AS n FROM presence WHERE call_id = ? AND kind = 'join' AND user_id IS NOT ?",
        )
        .get(callId, botId ?? null)?.n ?? 0
    );
  }

  setOptIn(userId: string, optedIn: boolean) {
    this.db
      .query(
        "INSERT INTO optins (user_id, opted_in, updated_at) VALUES (?, ?, ?) ON CONFLICT (user_id) DO UPDATE SET opted_in = excluded.opted_in, updated_at = excluded.updated_at",
      )
      .run(userId, optedIn ? 1 : 0, Date.now());
  }

  isOptedIn(userId: string) {
    return (
      this.db.query<{ opted_in: number }, [string]>("SELECT opted_in FROM optins WHERE user_id = ?").get(userId)
        ?.opted_in === 1
    );
  }

  /** Total time and joins per person, most time first. */
  leaderboard(botId: string, now = Date.now()) {
    return this.db
      .query<{ user_id: string; ms: number; joins: number }, [number, string]>(
        `SELECT user_id, sum(coalesce(left_at, ?) - joined_at) AS ms, count(*) AS joins
         FROM sessions WHERE user_id != ? GROUP BY user_id ORDER BY ms DESC`,
      )
      .all(now, botId);
  }

  /** Overall numbers for the leaderboard. */
  totals(botId: string, now = Date.now()) {
    const huddles = this.db
      .query<{ n: number; first: number | null }, []>("SELECT count(*) AS n, min(started_at) AS first FROM huddles")
      .get()!;
    const people = this.db
      .query<{ n: number; ms: number | null; joins: number }, [number, string]>(
        "SELECT count(DISTINCT user_id) AS n, sum(coalesce(left_at, ?) - joined_at) AS ms, count(*) AS joins FROM sessions WHERE user_id != ?",
      )
      .get(now, botId)!;
    return {
      huddles: huddles.n,
      since: huddles.first,
      people: people.n,
      ms: people.ms ?? 0,
      joins: people.joins,
    };
  }

  /**
   * How long each huddle that ended went before the bot joined the next one,
   * newest first.
   */
  rejoinGaps(botId: string, limit = 20) {
    return this.db
      .query<{ ended_at: number; ms: number }, [string, number]>(
        `SELECT ended_at, ms FROM (
           SELECT h.ended_at,
             (SELECT min(p.at) FROM presence p WHERE p.user_id = ?1 AND p.kind = 'join' AND p.at >= h.ended_at) - h.ended_at AS ms
           FROM huddles h WHERE h.ended_at IS NOT NULL
         ) WHERE ms IS NOT NULL ORDER BY ended_at DESC LIMIT ?2`,
      )
      .all(botId, limit);
  }
}
