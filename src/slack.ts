import { errorMessage, log, logSlackEvent } from "./log.ts";

export class SlackError extends Error {
  constructor(
    readonly method: string,
    readonly code: string,
  ) {
    super(`${method} failed: ${code}`);
  }
}

type Fields = Record<string, string>;
export type SlackResponse = Record<string, any>;

/**
 * Talks to Slack as the bot account's browser session, the way the desktop
 * client does: an xoxc- token plus its `d` cookie. Huddles have no public API,
 * so this is the only way to reach them.
 */
export class Slack {
  /** The workspace's own URL, from auth.test; API calls go there. */
  private baseUrl = "https://slack.com/";
  userId = "";
  teamId = "";

  constructor(
    private token: string,
    private cookie: string,
  ) {}

  async signIn() {
    const auth = await this.call("auth.test");
    this.userId = String(auth.user_id);
    this.teamId = String(auth.team_id);
    if (typeof auth.url === "string" && auth.url) this.baseUrl = auth.url;
    return auth;
  }

  /** Calls a method; throws SlackError unless Slack answers ok. */
  async call(method: string, fields: Fields = {}): Promise<SlackResponse> {
    const response = await fetch(new URL(`/api/${method}`, this.baseUrl), {
      method: "POST",
      headers: { cookie: `d=${this.cookie}` },
      body: new URLSearchParams({ token: this.token, ...fields }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new SlackError(method, `http_${response.status}`);
    const body = (await response.json()) as SlackResponse;
    if (body.ok !== true) throw new SlackError(method, String(body.error ?? "unknown_error"));
    return body;
  }

  /** The realtime gateway URL, as the desktop client opens it. */
  realtimeUrl() {
    const url = new URL("wss://wss-primary.slack.com/");
    const params: Fields = {
      token: this.token,
      sync_desync: "1",
      slack_client: "desktop",
      start_args:
        "?agent=client&org_wide_aware=true&eac_cache_ts=true&cache_ts=0&name_tagging=true&only_self_subteams=true&connect_only=true&ms_latest=true",
      no_query_on_subscribe: "1",
      flannel: "3",
      lazy_channels: "1",
      gateway_server: `${this.teamId}-1`,
      batch_presence_aware: "1",
    };
    if (this.teamId.startsWith("E")) {
      params.enterprise_id = this.teamId;
      params.gateway_server = `T${this.teamId.slice(1)}-1`;
    }
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    return url;
  }

  get cookieHeader() {
    return `d=${this.cookie}`;
  }
}

/**
 * Keeps the realtime socket open and hands every event to `onEvent`.
 * Reconnects with backoff, and treats a socket that stops answering pings as
 * dead. `onConnected` runs after every (re)connect, so callers can catch up on
 * anything missed while it was down.
 */
export class Realtime {
  private socket?: WebSocket;
  private reconnectUrl?: string;
  private attempts = 0;
  private stopped = false;
  private timer?: ReturnType<typeof setInterval>;
  private lastInboundAt = 0;

  constructor(
    private slack: Slack,
    private onEvent: (event: SlackResponse) => void,
    private onConnected: () => void,
  ) {}

  start() {
    this.stopped = false;
    this.open();
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    this.socket?.close();
  }

  private open() {
    // A reconnect_url is only good for one try; after that, back to the gateway.
    const url = this.reconnectUrl ?? this.slack.realtimeUrl().toString();
    this.reconnectUrl = undefined;
    const socket = new WebSocket(url, {
      headers: { cookie: this.slack.cookieHeader },
    } as never);
    this.socket = socket;
    this.lastInboundAt = Date.now();
    let closed = false;
    const close = (reason: string) => {
      if (closed) return;
      closed = true;
      clearInterval(this.timer);
      try {
        socket.close();
      } catch {}
      if (this.stopped) return;
      const delay = Math.min(30_000, 1_000 * 2 ** this.attempts++);
      log("realtime.closed", { reason, retryInMs: delay });
      setTimeout(() => this.open(), delay);
    };

    socket.addEventListener("message", (message) => {
      this.lastInboundAt = Date.now();
      let event: SlackResponse;
      try {
        event = JSON.parse(String(message.data));
      } catch {
        return;
      }
      if (event.type === "pong") return;
      // The reconnect URL carries a session credential, so it stays out of the log.
      if (event.type !== "reconnect_url") logSlackEvent(event);
      if (event.type === "hello") {
        this.attempts = 0;
        clearInterval(this.timer);
        this.timer = setInterval(() => {
          if (Date.now() - this.lastInboundAt > 30_000) return close("no response for 30s");
          try {
            socket.send(JSON.stringify({ type: "ping", id: Date.now() }));
          } catch {}
        }, 5_000);
        log("realtime.connected");
        this.onConnected();
        return;
      }
      if (event.type === "reconnect_url" && typeof event.url === "string") {
        this.reconnectUrl = event.url;
        return;
      }
      if (event.type === "goodbye") return close("goodbye");
      try {
        this.onEvent(event);
      } catch (error) {
        log("realtime.handler_failed", { type: event.type, error: errorMessage(error) });
      }
    });
    socket.addEventListener("close", (event) => close(`closed ${event.code} ${event.reason}`.trim()));
    socket.addEventListener("error", () => close("error"));
  }
}
