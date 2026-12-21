import { afterEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "./config.ts";
import { Store } from "./db.ts";
import { Keeper } from "./keeper.ts";
import { SlackError, type SlackResponse } from "./slack.ts";

const bot = "UBOT";
const weekly = config.weeklyFreshThread;
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  config.weeklyFreshThread = weekly;
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function until(ready: () => boolean) {
  for (let i = 0; i < 600 && !ready(); i++) await Bun.sleep(5);
  expect(ready()).toBe(true);
}

function fixture() {
  const store = new Store(mkdtempSync(join(tmpdir(), "eternal-huddle-")));
  const joins: (string | undefined)[] = [];
  const invites: string[] = [];
  const state = {
    call: "R1",
    people: [] as unknown[],
    missingThread: false,
    missingRoom: false,
    camera: undefined as (() => number) | undefined,
    connected: false,
    checks: 0,
    leaves: 0,
    nextCheck: undefined as Promise<SlackResponse> | undefined,
    nextConnect: undefined as Promise<void> | undefined,
  };
  const slack = {
    userId: bot,
    async call(method: string, fields: Record<string, string> = {}) {
      switch (method) {
        case "conversations.replies":
          if (state.missingThread) throw new SlackError(method, "thread_not_found");
          return {};
        case "rooms.join":
          joins.push(fields.thread_ts);
          return {
            call: { call_id: state.call, free_willy: { meeting: {}, attendee: {} } },
            huddle: { thread_root_ts: fields.thread_ts ?? "2.0" },
          };
        case "screenhero.rooms.info": {
          state.checks++;
          if (state.missingRoom) throw new SlackError(method, "rooms_not_found");
          const next = state.nextCheck;
          state.nextCheck = undefined;
          return next ?? { room: { participants: [...state.people, ...(state.connected ? [bot] : [])] } };
        }
        case "rooms.notifyMember":
          invites.push(fields.user_id!);
          return {};
        default:
          throw new Error(method);
      }
    },
  };
  const keeper = new Keeper(slack, store, async (_meeting, _attendee, onEnd) => {
    await state.nextConnect;
    state.connected = true;
    return {
      setCamera(timer) { state.camera = timer; },
      close() { state.connected = false; state.camera = undefined; },
      async leave() {
        state.leaves++;
        state.connected = false;
        // An intentional leave must never trigger drop recovery.
        onEnd({ reason: "left", final: false, meetingEnded: false });
      },
    };
  });
  function start() {
    const running = keeper.run();
    cleanups.push(async () => {
      keeper.stop();
      await running;
      store.db.close();
    });
  }
  const event = (type: string, user: string) => keeper.onEvent({ type, call_id: "R1", user });
  return { state, keeper, store, joins, invites, start, event };
}

for (const missing of [true, false]) {
  test(`restart closes a ${missing ? "missing" : "finished"} room at the last observation, not boot time`, async () => {
    const { state, store, keeper, start, invites } = fixture();
    const last = Date.now() - 3 * 60 * 60_000;
    store.addHuddle("R1", config.channelId, "1.0", last - 30_000);
    store.join("R1", "A", last - 10_000, "poll");
    store.setOptIn("A", true);
    store.setState("last_check_at", String(last));
    state.call = "R2";
    state.missingRoom = missing;
    if (!missing) state.nextCheck = Promise.resolve({ room: { has_ended: true } });
    start();
    await until(() => state.checks > 0);
    if (missing) {
      expect(keeper.callId).toBeUndefined();
      expect(store.isEnded("R1")).toBe(false);
      await keeper.check();
    }
    await until(() => store.isEnded("R1"));
    state.missingRoom = false;
    expect(store.totals(bot).ms).toBe(10_000);
    expect(store.runningTime("R2", bot).elapsed).toBe(0);
    await until(() => keeper.callId === "R2");
    expect(invites).toEqual([]);
  });
}

test("stays at zero, shows the clock at one, watches at two and rejoins the same room at one", async () => {
  const { state, keeper, joins, store, start, event } = fixture();
  start();
  await until(() => state.checks > 0);
  expect(state.connected).toBe(true);
  expect(state.camera).toBeUndefined();
  state.people = ["A", { user_id: "A" }];
  event("sh_room_join", "A");
  await until(() => !!state.camera);
  expect(state.camera!()).toBeGreaterThanOrEqual(0);
  state.people = ["A"];
  event("sh_room_leave", "A");
  await keeper.check();
  expect(store.joinCount("R1", bot)).toBe(1);
  expect(state.camera).toBeDefined();
  state.people = ["A", "B"];
  event("sh_room_join", "B");
  await until(() => state.leaves === 1);
  expect(keeper.callId).toBe("R1");
  expect(state.camera).toBeUndefined();
  expect(store.openParticipants("R1").sort()).toEqual(["A", "B"]);
  await keeper.check();
  expect(joins).toHaveLength(1);
  state.people = ["B"];
  event("sh_room_leave", "A");
  await until(() => state.connected && !!state.camera);
  expect(joins).toEqual([undefined, "2.0"]);
  state.people = [];
  event("sh_room_leave", "B");
  await until(() => !state.camera);
  expect(state.connected).toBe(true);
  expect(store.runningTime("R1", bot).resetsAt).toBeDefined();
});

test("startup watches a saved room without spending a join and ignores stale or malformed polls", async () => {
  const { state, store, joins, start, keeper, event } = fixture();
  store.addHuddle("R1", config.channelId, "1.0", Date.now() - 100_000);
  state.people = ["A", "B"];
  start();
  await until(() => state.checks > 0);
  state.people = [{ unexpected: "A" }];
  await keeper.check();
  expect(store.openParticipants("R1").sort()).toEqual(["A", "B"]);
  const pending = Promise.withResolvers<SlackResponse>();
  state.nextCheck = pending.promise;
  const check = keeper.check();
  state.people = ["A", "B", "C"];
  event("sh_room_join", "C");
  pending.resolve({ room: { participants: [] } });
  await check;
  await until(() => state.checks >= 4);
  expect(joins).toEqual([]);
  expect(store.openParticipants("R1").sort()).toEqual(["A", "B", "C"]);
});

test("a join event during media setup cannot start another connection", async () => {
  const { state, joins, start, event } = fixture();
  const connecting = Promise.withResolvers<void>();
  state.nextConnect = connecting.promise;
  start();
  await until(() => joins.length > 0);
  state.people = ["A"];
  event("sh_room_join", "A");
  connecting.resolve();
  await until(() => !!state.camera);
  expect(joins).toHaveLength(1);
});

test("rejoining after a room change preserves time, transfers invites and uses the join already received", async () => {
  const { state, keeper, joins, store, invites, start, event } = fixture();
  store.addHuddle("R1", config.channelId, "1.0", Date.now() - 120_000);
  store.join("R1", "A", Date.now() - 90_000, "poll");
  store.setOptIn("A", true);
  state.people = ["A", "B"];
  start();
  await until(() => state.checks > 0);
  state.people = [];
  state.call = "R2";
  event("sh_room_leave", "A");
  event("sh_room_leave", "B");
  await until(() => state.connected && invites.length > 0);
  expect(keeper.callId).toBe("R2");
  expect(store.isEnded("R1")).toBe(true);
  expect(joins).toHaveLength(1);
  expect(invites).toEqual(["A"]);
  expect(store.runningTime("R2", bot).elapsed).toBeGreaterThanOrEqual(90_000);
});

for (const [mode, rotate, missing] of [
  ["preserves the thread across weeks", false, false],
  ["rotates the thread when opted in", true, false],
  ["replaces an empty thread Slack deleted", false, true],
] as const) {
  test(mode, async () => {
    const { state, store, joins, start } = fixture();
    config.weeklyFreshThread = rotate;
    store.setState("thread_ts", "1.0");
    store.setState("thread_started_at", "1");
    state.missingThread = missing;
    start();
    await until(() => state.connected);
    expect(joins).toEqual([rotate || missing ? undefined : "1.0"]);
    expect(store.getState("thread_ts")).toBe(rotate || missing ? "2.0" : "1.0");
  });
}
