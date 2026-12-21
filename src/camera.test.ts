import { expect, test } from "bun:test";
import { clockText, startCamera } from "./camera.ts";

test("timer does not roll over after a day", () => {
  expect(clockText(999)).toBe("00:00:00");
  expect(clockText(45_296_000)).toBe("12:34:56");
  expect(clockText(360_001_000)).toBe("100:00:01");
});

test.skipIf(!Bun.which("ffmpeg"))("camera delivers decodable H.264 frames and a changing clock", async () => {
  const frames: Buffer[] = [];
  const ready = Promise.withResolvers<void>();
  const stop = startCamera(() => Date.now(), (picture) => {
    frames.push(picture);
    if (frames.length === 3) ready.resolve();
  }, ready.reject);
  try {
    await ready.promise;
  } finally {
    stop();
  }
  const decoded = Bun.spawnSync([
    "ffmpeg", "-loglevel", "error", "-threads", "1", "-f", "h264", "-i", "pipe:0",
    "-f", "framemd5", "pipe:1",
  ], { stdin: Buffer.concat(frames) });
  expect(decoded.exitCode).toBe(0);
  const sums = decoded.stdout.toString().split("\n").filter((line) => line.startsWith("0,")).map((line) => line.split(",").at(-1));
  expect(sums).toHaveLength(3);
  expect(sums[0]).not.toEqual(sums[2]);
}, 10_000);
