// A host process for lifecycle tests. Scenario comes from HOST_SCENARIO.
const http = require("node:http");
const express = require("express");
const { AppAgent } = require("../../dist");

const scenario = process.env.HOST_SCENARIO;
AppAgent.init({
  token: "tok_test",
  service: "host",
  handleSignals: scenario !== "signals-off",
});

if (scenario === "own-handler") {
  // The host's graceful shutdown: slow cleanup, then its own exit code.
  process.on("SIGTERM", async () => {
    await AppAgent.shutdown();
    await new Promise((r) => setTimeout(r, 300));
    console.log("host cleanup done");
    process.exit(7);
  });
}

const app = express();
app.use(AppAgent.express());
app.get("/ping", (req, res) => res.send("pong"));
const server = app.listen(0, "127.0.0.1", async () => {
  await fetch(`http://127.0.0.1:${server.address().port}/ping`);
  await new Promise((r) => setTimeout(r, 20));
  if (scenario === "rejected-token") {
    await AppAgent.shutdown();
    await AppAgent.shutdown(); // second rejection must not warn again
    process.exit(0);
  }
  console.log("ready");
});
