import { createCanvas } from "@napi-rs/canvas";
import { spawn } from "node:child_process";

// A square camera tile, with all the text in the middle for clients that crop it.
export const cameraFormat = { width: 640, height: 640, fps: 5, maxKbps: 480 };

export function clockText(ms: number) {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map((n) => String(n).padStart(2, "0")).join(":");
}

export function createTile() {
  const { width, height } = cameraFormat;
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, width, height);
  ctx.textAlign = "center";
  ctx.fillStyle = "#ffc26b";
  ctx.font = "700 44px Inter, sans-serif";
  ctx.fillText("You're the last one here!", 320, 220, 560);
  ctx.font = "500 34px Inter, sans-serif";
  ctx.fillStyle = "#f5f5f5";
  ctx.fillText("If you leave and nobody joins", 320, 284, 570);
  ctx.fillText("within 1 minute, the timer resets.", 320, 325, 570);

  return (elapsed: number) => {
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 348, width, 145);
    const time = clockText(elapsed);
    // Fixed digit columns keep the clock still when a narrow 1 changes to a 2.
    const size = Math.min(116, Math.floor(568 / ((time.length - 2) * 0.69 + 0.6)));
    ctx.font = `600 ${size}px Inter, sans-serif`;
    ctx.fillStyle = "#fff";
    let x = (width - size * ((time.length - 2) * 0.69 + 0.6)) / 2;
    for (const char of time) {
      const advance = size * (char === ":" ? 0.3 : 0.69);
      ctx.fillText(char, x + advance / 2, 456);
      x += advance;
    }
    return canvas;
  };
}

// FFmpeg emits an access unit delimiter before every picture. A pipe read
// can split a delimiter or contain several pictures, so retain the last one.
const delimiter = Buffer.from([0, 0, 0, 1, 9]);

/** Run one small encoder only while somebody can see the warning. */
export function startCamera(
  elapsed: () => number,
  send: (picture: Buffer) => void,
  onError: (error: Error) => void,
) {
  const draw = createTile();
  const { width, height, fps, maxKbps } = cameraFormat;
  const encoder = spawn("ffmpeg", [
    "-loglevel", "error", "-filter_threads", "1", "-f", "rawvideo", "-pix_fmt", "rgba",
    "-s", `${width}x${height}`, "-framerate", String(fps), "-i", "pipe:0",
    "-c:v", "libx264", "-threads", "1", "-pix_fmt", "yuv420p", "-profile:v", "baseline",
    "-level", "3.1", "-preset", "veryfast", "-tune", "zerolatency",
    "-maxrate", maxKbps + "k", "-bufsize", maxKbps + "k", "-g", String(fps * 2),
    "-x264-params", "aud=1:repeat-headers=1:scenecut=0", "-f", "h264", "pipe:1",
  ], { stdio: ["pipe", "pipe", "inherit"] });
  let pending = Buffer.alloc(0);
  let stopped = false;
  let lastFrame = Date.now();
  let lastSecond = -1;
  let pixels: Buffer;
  const tick = () => {
    if (stopped) return;
    try {
      if (Date.now() - lastFrame > 10_000) throw new Error("Camera encoder stalled");
      if (encoder.stdin.writableNeedDrain) return;
      const ms = elapsed();
      const second = Math.floor(ms / 1000);
      if (lastSecond !== second) {
        pixels = draw(ms).data();
        lastSecond = second;
      }
      encoder.stdin.write(pixels);
    } catch (error) {
      fail(error);
    }
  };
  const timer = setInterval(tick, 1000 / fps);
  function stop() {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    encoder.stdin.destroy();
    encoder.kill("SIGKILL");
  }
  function fail(error: unknown) {
    if (stopped) return;
    stop();
    onError(error instanceof Error ? error : new Error(String(error)));
  }
  encoder.on("error", fail);
  encoder.stdin.on("error", fail);
  encoder.stdout.on("error", fail);
  encoder.on("close", (code) => fail(new Error(`Camera encoder exited (${code})`)));
  encoder.stdout.on("data", (data: Buffer) => {
    if (stopped) return;
    pending = Buffer.concat([pending, data]);
    for (;;) {
      const end = pending.indexOf(delimiter, delimiter.length);
      if (end === -1) break;
      try {
        send(pending.subarray(delimiter.length + 1, end));
      } catch (error) {
        return fail(error);
      }
      lastFrame = Date.now();
      pending = pending.subarray(end);
    }
  });
  tick();
  return stop;
}

export class CameraDeclined extends Error {}

type SendPicture = (picture: Buffer) => void;

/** Keep a single negotiation in flight. Camera failures never take down audio. */
export function cameraController(
  negotiate: (enabled: boolean) => Promise<SendPicture | undefined>,
  report: (error: unknown) => void,
  open = startCamera,
  baseDelay = 15_000,
) {
  let elapsed: (() => number) | undefined;
  let stopFeed: (() => void) | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let changing = false;
  let closed = false;
  let enabled = false;
  let blocked = false;
  let failures = 0;

  function stop() {
    stopFeed?.();
    stopFeed = undefined;
  }

  function failed(error: unknown) {
    if (closed) return;
    stop();
    report(error);
    // A view-only answer is definitive for this request. Bound retries for
    // other failures because each new offer needs a native track wrapper.
    if (error instanceof CameraDeclined || failures >= 6) {
      blocked = true;
      return;
    }
    const delay = Math.min(300_000, baseDelay * 2 ** failures++);
    retry = setTimeout(() => {
      retry = undefined;
      void sync();
    }, delay);
  }

  async function sync() {
    if (changing || closed || blocked || retry) return;
    changing = true;
    try {
      while (!closed && !retry && !blocked && (enabled !== Boolean(elapsed) || (elapsed && !stopFeed))) {
        const target = Boolean(elapsed);
        try {
          const write = await negotiate(target);
          if (closed) return;
          enabled = target;
          if (!target || !elapsed) continue;
          if (!write) throw new Error("No camera sender");
          const started = Date.now();
          const stopEncoder = open(() => elapsed!(), write, (error) => {
            if (Date.now() - started > 60_000) failures = 0;
            failed(error);
          });
          if (retry || blocked || closed) stopEncoder();
          else stopFeed = stopEncoder;
        } catch (error) {
          if (error instanceof CameraDeclined) enabled = false;
          if (target === Boolean(elapsed)) failed(error);
        }
      }
    } finally {
      changing = false;
    }
  }

  return {
    setCamera(timer: (() => number) | undefined) {
      if (closed) return;
      if (Boolean(timer) !== Boolean(elapsed)) {
        clearTimeout(retry);
        retry = undefined;
        failures = 0;
        blocked = false;
      }
      elapsed = timer;
      if (!timer) stop();
      void sync();
    },
    close() {
      closed = true;
      clearTimeout(retry);
      stop();
    },
  };
}
