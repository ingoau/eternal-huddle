import { expect, test } from "bun:test";

test("weeks start at midnight on Monday, local time", async () => {
  process.env.TZ = "Australia/Sydney";
  const { weekStart } = await import("./keeper.ts");
  // Sunday 13 Dec 2026, 23:30 in Sydney (UTC+11) belongs to the week of Monday 7 Dec.
  expect(new Date(weekStart(Date.UTC(2026, 11, 13, 12, 30))).toISOString()).toBe("2026-12-06T13:00:00.000Z");
  // Monday 14 Dec 2026, 00:30 in Sydney starts a new week.
  expect(new Date(weekStart(Date.UTC(2026, 11, 13, 13, 30))).toISOString()).toBe("2026-12-13T13:00:00.000Z");
});
