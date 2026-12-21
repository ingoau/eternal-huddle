import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "./db.ts";

const bot = "UBOT";
const store = () => new Store(mkdtempSync(join(tmpdir(), "eternal-huddle-")));

test("sessions, joins and the leaderboard", () => {
  const db = store();
  db.addHuddle("R1", "C1", "1.0", 0);
  db.join("R1", bot, 0, "self");
  db.join("R1", "UA", 1_000, "realtime");
  db.join("R1", "UB", 2_000, "poll");
  db.leave("R1", "UA", 61_000, "realtime");
  db.join("R1", "UA", 70_000, "realtime");
  expect(db.openParticipants("R1").sort()).toEqual([bot, "UA", "UB"].sort());
  expect(db.joinCount("R1", bot)).toBe(3);
  expect(db.lastLeaveAt("R1", bot)).toBe(61_000);
  db.endHuddle("R1", 100_000, "test");
  expect(db.openParticipants("R1")).toEqual([]);
  expect(db.isEnded("R1")).toBe(true);
  const board = db.leaderboard(bot, 200_000);
  expect(board.map((row) => [row.user_id, row.ms, row.joins])).toEqual([
    ["UB", 98_000, 1],
    ["UA", 90_000, 2],
  ]);
  expect(db.totals(bot, 200_000)).toEqual({ huddles: 1, since: 0, people: 2, ms: 188_000, joins: 3 });
  db.reopenHuddle("R1");
  expect(db.isEnded("R1")).toBe(false);
});

test("rejoin gaps run from a huddle's end to the bot's next join", () => {
  const db = store();
  db.addHuddle("R1", "C1", "1.0", 0);
  db.join("R1", bot, 0, "self");
  db.leave("R1", bot, 10_000, "end");
  db.endHuddle("R1", 9_000, "ended");
  db.addHuddle("R2", "C1", "1.0", 12_000);
  db.join("R2", bot, 12_500, "self");
  db.endHuddle("R2", 50_000, "ended");
  expect(db.rejoinGaps(bot)).toEqual([{ ended_at: 9_000, ms: 3_500 }]);
});

test("opt-ins and state", () => {
  const db = store();
  expect(db.isOptedIn("UA")).toBe(false);
  db.setOptIn("UA", true);
  expect(db.isOptedIn("UA")).toBe(true);
  db.setOptIn("UA", false);
  expect(db.isOptedIn("UA")).toBe(false);
  expect(db.getState("thread_ts")).toBeUndefined();
  db.setState("thread_ts", "1.0");
  db.setState("thread_ts", "2.0");
  expect(db.getState("thread_ts")).toBe("2.0");
});

test("running time is the union of human stays, even when one spans several shorter stays", () => {
  const db = store();
  db.join("R1", bot, 0, "self");
  expect(db.runningTime("R1", bot, 100_000)).toEqual({ elapsed: 0, resetsAt: undefined });
  db.join("R1", "A", 100_000, "poll");
  db.join("R1", "B", 110_000, "poll");
  db.leave("R1", "B", 130_000, "poll");
  db.join("R1", "B", 210_000, "poll");
  db.leave("R1", "A", 215_000, "poll");
  expect(db.runningTime("R1", bot, 250_000).elapsed).toBe(150_000);
  db.leave("R1", "B", 260_000, "poll");
  expect(db.runningTime("R1", bot, 319_999)).toEqual({ elapsed: 160_000, resetsAt: 320_000 });
  expect(db.runningTime("R1", bot, 320_000)).toEqual({ elapsed: 0, resetsAt: undefined });
  db.join("R1", "A", 320_000, "poll");
  expect(db.runningTime("R1", bot, 321_000).elapsed).toBe(1_000);
});

test("short empty gaps pause across new rooms and process restarts, a full minute resets", () => {
  const dir = mkdtempSync(join(tmpdir(), "eternal-huddle-"));
  let db = new Store(dir);
  db.addHuddle("R1", "C", "1.0", 0);
  db.join("R1", "A", 2_000, "realtime");
  db.endHuddle("R1", 92_000, "restarted");
  db.addHuddle("R2", "C", "1.0", 95_000);
  db.join("R2", bot, 95_000, "self");
  db.db.close();
  db = new Store(dir);
  expect(db.runningTime("R2", bot, 151_999).elapsed).toBe(90_000);
  db.join("R2", "B", 151_999, "poll");
  db.leave("R2", "B", 161_999, "poll");
  db.join("R2", "A", 170_000, "poll");
  expect(db.runningTime("R2", bot, 172_000).elapsed).toBe(102_000);
  db.endHuddle("R2", 180_000, "ended");
  db.join("R3", "A", 240_000, "poll");
  expect(db.runningTime("R3", bot, 241_000).elapsed).toBe(1_000);
  db.db.close();
});
