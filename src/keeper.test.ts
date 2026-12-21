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
    replyChecks: 0,
    threadError: false,
    returnedThread: undefined as string | undefined,
    joinGate: undefined as Promise<void> | undefined,
    inviteGate: undefined as Promise<void> | undefined,
    inviteFailures: 0,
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
          state.replyChecks++;
          if (state.threadError) throw new SlackError(method, "ratelimited");
          if (state.missingThread) throw new SlackError(method, "thread_not_found");
          return {};
        case "rooms.join":
          joins.push(fields.thread_ts);
          await state.joinGate;
          return {
            call: { call_id: state.call, free_willy: { meeting: {}, attendee: {} } },
            huddle: { thread_root_ts: state.returnedThread ?? fields.thread_ts ?? "2.0" },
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
          await state.inviteGate;
          if (state.inviteFailures-- > 0) throw new SlackError(method, "ratelimited");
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

test("overlapping checks never double-ring a queued invite and retry a failed request", async () => {
  const { state, store, keeper, start, invites } = fixture();
  const gate = Promise.withResolvers<void>();
  state.inviteGate = gate.promise;
  state.inviteFailures = 1;
  state.call = "R2";
  store.addHuddle("R1", config.channelId, "1.0", Date.now() - 30_000);
  for (const id of ["A", "B"]) {
    store.join("R1", id, Date.now() - 15_000, "poll");
    store.setOptIn(id, true);
  }
  state.nextCheck = Promise.resolve({ room: { has_ended: true, date_end: Date.now() / 1000 } });
  start();
  await until(() => invites.length === 1);
  await keeper.check();
  expect(invites).toHaveLength(1);
  gate.resolve();
  await until(() => invites.length === 2);
  await keeper.check();
  await keeper.check();
  expect(invites).toHaveLength(3);
  expect(new Set(invites).size).toBe(2);
  expect(invites[2]).toBe(invites[0]);
});

test("thread lookup errors keep the saved root and running rejoins use Slack's actual room thread", async () => {
  const { state, store, keeper, start, joins } = fixture();
  store.setState("thread_ts", "1.0");
  state.threadError = true;
  state.returnedThread = "3.0";
  start();
  await until(() => state.connected);
  expect(joins).toEqual(["1.0"]);
  expect(store.threadFor("R1")).toBe("3.0");
  state.people = ["A", "B"];
  await keeper.check();
  config.weeklyFreshThread = true;
  store.setState("thread_started_at", "1");
  state.people = ["A"];
  await keeper.check();
  expect(joins).toEqual(["1.0", "3.0"]);
  expect(state.replyChecks).toBe(1);
});

test("an end event racing a rejoin does not discard the replacement credentials", async () => {
  const { state, store, keeper, start, joins } = fixture();
  store.addHuddle("R1", config.channelId, "1.0", Date.now() - 100_000);
  state.people = ["A", "B"];
  start();
  await until(() => keeper.callId === "R1");
  const gate = Promise.withResolvers<void>();
  state.joinGate = gate.promise;
  state.people = [];
  state.call = "R2";
  const checking = keeper.check();
  await until(() => joins.length > 0);
  keeper.onEvent({ type: "sh_room_update", call_id: "R1", room: { has_ended: true } });
  gate.resolve();
  await checking;
  await until(() => keeper.callId === "R2");
  expect(joins).toEqual(["1.0"]);
  expect(state.connected).toBe(true);
});

test("a late join event cannot create a phantom session or hide the warning", async () => {
  const { state, store, keeper, start, event } = fixture();
  state.people = ["A"];
  start();
  await until(() => !!state.camera);
  const camera = state.camera;
  event("sh_room_join", "B");
  expect(state.camera).toBe(camera);
  await keeper.check();
  expect(store.joinCount("R1", bot)).toBe(1);
  expect(store.joinCount("R1")).toBe(2);
  expect(state.camera).toBeDefined();
});

test("a transient roster failure outside the call preserves the room until a successful check", async () => {
  const { state, store, keeper, joins, start } = fixture();
  store.addHuddle("R1", config.channelId, "1.0", Date.now());
  state.people = ["A", "B"];
  start();
  await until(() => keeper.callId === "R1");
  state.nextCheck = Promise.reject(new SlackError("screenhero.rooms.info", "rooms_unavailable"));
  await expect(keeper.check()).rejects.toThrow("rooms_unavailable");
  expect(store.openParticipants("R1").sort()).toEqual(["A", "B"]);
  expect(joins).toHaveLength(0);
  state.people = ["B"];
  await keeper.check();
  expect(joins).toEqual(["1.0"]);
  expect(state.camera).toBeDefined();
});

test("the idle restart safety margin includes the keeper's reconnects", async () => {
  const { state, store, start } = fixture();
  const past = Date.now() - config.restartIdleMs - 60_000;
  store.addHuddle("R1", config.channelId, "1.0", past);
  store.join("R1", "A", past, "poll");
  store.leave("R1", "A", past + 1_000, "poll");
  store.db.transaction(() => {
    for (let i = 0; i < 238; i++) {
      store.join("R1", bot, past + i, "self");
      store.leave("R1", bot, past + i + 1, "self");
    }
  })();
  start();
  await until(() => state.leaves === 1);
  expect(store.joinCount("R1", bot)).toBe(1);
  expect(store.joinCount("R1")).toBe(240);
});
