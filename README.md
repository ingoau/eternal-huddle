<img src="assets/icon.svg" width="64" height="64" alt="">

# eternal-huddle

A Slack user bot that keeps a huddle running in one channel around the clock.

Slack ends every huddle after about a day. When that happens, the bot starts the next one straight away in the same thread, and rings the people who were still in the old one, if they opted in. At the start of each week the next huddle starts a new thread.

- **Keeper:** joins the huddle's audio (silently), watches realtime events for the huddle ending, and checks `screenhero.rooms.info` every 30 seconds for anything realtime missed.
- **Same thread:** the first huddle's thread is saved and every later huddle starts in it. If the thread is gone, the bot starts a new huddle in the channel and uses that thread instead. It posts a note in each new thread, because Slack deletes a huddle's thread when the huddle ends with nothing in it.
- **Restarts:** a huddle that has had at least 10 joins and nobody but the bot in it for 10 minutes is restarted, so it starts fresh. Slack caps a huddle at 250 joins.
- **Opt-in by DM:** `in`, `out` and `me`.
- **Logging:** every event goes to `data/logs/events.jsonl`. Every join and leave, the bot's own included, goes to SQLite (`data/eternal-huddle.sqlite`).
- **Leaderboard canvas:** rebuilt every 5 minutes.

It signs in as a normal Slack account using that account's browser session: an `xoxc-` token and its `d` cookie (`xoxd-`). The account must be allowed to post in the channel. The leaderboard canvas also needs a user OAuth token (`xoxp-`) for the same account, from a Slack app with the `canvases:write` user scope, because `canvases.edit` refuses browser-session tokens. See [.env.example](.env.example) for the settings.

## Running

```sh
mkdir -p data          # must be writable by uid 1000
cp .env.example .env   # and fill it in
docker compose up -d
```

The image is built by GitHub Actions on every push to `main` and published as `ghcr.io/ingoau/eternal-huddle:latest`.

For development, `bun install`, then `bun test` and `bun run start`.
