import { expect, test } from "bun:test";
import { CameraDeclined, cameraController, clockText, startCamera } from "./camera.ts";

test("timer does not roll over after a day", () => {
  expect(clockText(999)).toBe("00:00:00");
  expect(clockText(45_296_000)).toBe("12:34:56");
  expect(clockText(360_001_000)).toBe("100:00:01");
});

test.skipIf(!Bun.which("ffmpeg"))("camera delivers decodable H.264 frames and a changing clock", async () => {
  const frames: Buffer[] = [];
  const ready = Promise.withResolvers<void>();
  const stop = startCamera(() => frames.length * 1000, (picture) => {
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

const clock = () => 12_000;
const send = () => {};

for (const end of ["disable", "leave"]) {
  test(`${end} during a camera offer cannot start the encoder`, async () => {
    const pending = Promise.withResolvers<typeof send>();
    const offers: boolean[] = [];
    let starts = 0;
    const camera = cameraController(async (enabled) => {
      offers.push(enabled);
      return enabled ? pending.promise : undefined;
    }, () => {}, () => { starts++; return () => {}; });
    camera.setCamera(clock);
    if (end === "leave") camera.close();
    else camera.setCamera(undefined);
    pending.resolve(send);
    await Bun.sleep(1);
    expect(starts).toBe(0);
    expect(offers).toEqual(end === "leave" ? [true] : [true, false]);
    camera.close();
  });
}

test("a new target cancels an encoder retry and turns off the advertised stream immediately", async () => {
  let fail: (error: Error) => void;
  let stopped = 0;
  const offers: boolean[] = [];
  const camera = cameraController(async (enabled) => {
    offers.push(enabled);
    return enabled ? send : undefined;
  }, () => {}, (_timer, _send, onError) => {
    fail = onError;
    return () => { stopped++; };
  });
  camera.setCamera(clock);
  await Bun.sleep(1);
  fail!(new Error("encoder failed"));
  camera.setCamera(clock);
  expect(offers).toEqual([true]);
  camera.setCamera(undefined);
  expect(offers).toEqual([true, false]);
  expect(stopped).toBe(1);
  camera.close();
});

test("a failed feed retries with a fresh offer and recovers", async () => {
  let offers = 0;
  let starts = 0;
  const recovered = Promise.withResolvers<void>();
  const camera = cameraController(async () => { offers++; return send; }, () => {}, (_timer, _send, fail) => {
    if (++starts === 1) queueMicrotask(() => fail(new Error("lost feed")));
    else recovered.resolve();
    return () => {};
  }, 5);
  camera.setCamera(clock);
  await recovered.promise;
  camera.close();
  expect(offers).toBe(2);
});

test("a view-only answer prevents repeated offers until the target changes", async () => {
  let offers = 0;
  const camera = cameraController(async () => {
    offers++;
    throw new CameraDeclined();
  }, () => {}, undefined, 1);
  camera.setCamera(clock);
  await Bun.sleep(5);
  camera.setCamera(clock);
  expect(offers).toBe(1);
  camera.setCamera(undefined);
  camera.setCamera(clock);
  expect(offers).toBe(2);
  camera.close();
});
