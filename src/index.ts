import { config } from "./config.ts";
import { Store } from "./db.ts";
import { DirectMessages } from "./dm.ts";
import { Keeper } from "./keeper.ts";
import { Leaderboard } from "./leaderboard.ts";
import { errorMessage, log, openLog } from "./log.ts";
import { Realtime, Slack } from "./slack.ts";

openLog(`${config.dataDir}/logs`);
const store = new Store(config.dataDir);
const slack = new Slack(config.token, config.cookie);
const auth = await slack.signIn();
log("started", { userId: slack.userId, teamId: slack.teamId, url: auth.url, channelId: config.channelId });

const keeper = new Keeper(slack, store);
const dms = new DirectMessages(slack, store);
const realtime = new Realtime(
  slack,
  (event) => {
    keeper.onEvent(event);
    dms.onEvent(event);
  },
  // Catch up on whatever happened while the socket was down.
  () => void keeper.check().catch((error) => log("huddle.check_failed", { error: errorMessage(error) })),
);
realtime.start();
const leaderboard = new Leaderboard(slack, store, keeper);
// A new huddle gets the leaderboard posted again right under it.
keeper.onJoined = () => leaderboard.refresh();
leaderboard.start();

let stopping = false;
const stop = (signal: string) => {
  if (stopping) return;
  stopping = true;
  log("stopping", { signal });
  keeper.stop();
  realtime.stop();
  store.db.close();
  process.exit(0);
};
process.on("SIGTERM", () => stop("SIGTERM"));
process.on("SIGINT", () => stop("SIGINT"));

await keeper.run();
