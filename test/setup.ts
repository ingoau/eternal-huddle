// The keeper uses a fake Slack client. Tests never need a browser session.
process.env.SLACK_TEAM_XOXC = "test";
process.env.SLACK_XOXD = "test";
process.env.CHANNEL_ID = "Ctest";
