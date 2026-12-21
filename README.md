<img src="assets/icon.svg" width="64" height="64" alt="">

# eternal-huddle

A Slack user bot that keeps a huddle running in one channel around the clock.

Slack ends every huddle after about a day. When that happens, the bot starts the next one straight away in the same thread, and rings the people who were still in the old one, if they opted in. It keeps using that thread across weeks by default.

- **Keeper:** stays silently connected when the huddle is empty or has one person. With two or more people it leaves and keeps watching Slack's realtime events. It checks the room every 5 seconds while outside and every 30 seconds while connected, plus on membership changes.
- **Camera:** when just one person is there, the bot shows a live timer and a warning on its camera tile. The tile stops when the person leaves or somebody else joins. It uses generated video, with no microphone or screen share.
- **Running time:** counts time with at least one person present, excluding the keeper. Empty periods pause it. It resets after 60 continuous seconds empty, including between Slack huddles. The timer uses the saved sessions, so restarting the bot doesn't clear it. The all-time stats and per-room join count are separate.
- **Same thread:** set `WEEKLY_FRESH_THREAD=true` to start the first new huddle after Monday midnight in a new thread (local time, set by `TZ`). Otherwise the bot reuses the saved thread until Slack deletes it. Slack may delete empty threads, and the bot won't post a placeholder reply.
- **Restarts:** after 10 human joins, an empty huddle restarts once the bot has been alone for 10 minutes. The same idle rule applies at 240 total joins including the bot's reconnects, to leave room before Slack's 250-join limit.
- **Opt-in by DM:** `in`, `out` and `me`.
- **Logging:** every event goes to `data/logs/events.jsonl`. Every join and leave, the bot's own included, goes to SQLite (`data/eternal-huddle.sqlite`).
- **Leaderboard:** a pinned message in the channel, updated on participant changes, timer resets and every 5 minutes. Each new huddle gets it posted again (and the old one deleted), so it stays at the bottom of the channel, right under the huddle.

It signs in as a normal Slack account using that account's browser session: an `xoxc-` token and its `d` cookie (`xoxd-`). The account must be allowed to post in the channel. See [.env.example](.env.example) for the settings.

## Running

```sh
mkdir -p data          # must be writable by uid 1000
cp .env.example .env   # and fill it in
docker compose up -d
```

The image is built by GitHub Actions on every push to `main` and published as `ghcr.io/ingoau/eternal-huddle:latest`.

For development, install FFmpeg with libx264 and the Inter font as in the Dockerfile. Run `bun install`, then `bun run check` and `bun test`. Tests use a fake Slack client and need no credentials. Use `bun run start` with real credentials to run the keeper.
