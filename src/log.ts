import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";

const maxBytes = 50 * 1024 * 1024;
const keepFiles = 10;

let file: string | undefined;
let size = 0;

/** Starts writing every event to `<dir>/events.jsonl`, rotated at 50 MB. */
export function openLog(dir: string) {
  mkdirSync(dir, { recursive: true });
  file = join(dir, "events.jsonl");
  try {
    size = statSync(file).size;
  } catch {
    size = 0;
  }
}

function rotate(path: string) {
  for (let i = keepFiles - 1; i >= 1; i--) {
    try {
      renameSync(i === 1 ? path : `${path}.${i - 1}`, `${path}.${i}`);
    } catch {}
  }
  size = 0;
}

function write(line: string) {
  if (!file) return;
  try {
    if (size + line.length > maxBytes) rotate(file);
    appendFileSync(file, line);
    size += Buffer.byteLength(line);
  } catch (error) {
    console.error("Could not write the event log", error);
  }
}

/** Logs one of the bot's own events to the file and the console. */
export function log(event: string, fields: Record<string, unknown> = {}) {
  const line = JSON.stringify({ at: new Date().toISOString(), event, ...fields });
  console.log(line);
  write(`${line}\n`);
}

/** Logs a raw Slack realtime event to the file only; there are a lot of them. */
export function logSlackEvent(raw: unknown) {
  write(`${JSON.stringify({ at: new Date().toISOString(), event: "slack", raw })}\n`);
}

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
