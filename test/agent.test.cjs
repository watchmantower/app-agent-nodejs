// End to end: a real Express app with the agent, a local ingest server, and a
// flush through AppAgent.shutdown(). AppAgent is a singleton, so this file
// owns it for its whole process (node --test runs each file separately).
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { startIngest, serve } = require("./helpers.cjs");

let ingest;
let app;
let AppAgent;

before(async () => {
  ingest = await startIngest();
  process.env.NODE_ENV = "test";
  process.env.WT_APP_AGENT_DEV_ENDPOINT = ingest.url;
  ({ AppAgent } = require("../dist"));

  assert.throws(() => AppAgent.express(), /init\(\) must be called/);
  AppAgent.init({ token: "tok_test", service: "checkout-api", env: "staging", scannerTraffic: { report: true }, runtimeTelemetry: { enabled: true } });

  const server = express();
  server.use(AppAgent.express());
  server.get("/users/:id", (req, res) => res.json({ id: req.params.id }));
  server.get("/boom", () => {
    throw Object.assign(new Error("db down"), { status: 503 });
  });
  server.get("/bad", (req, res, next) => next(Object.assign(new Error("nope"), { status: 400 })));
  server.get("/favicon.ico", (req, res) => res.status(204).end());
  server.get("/slow", (req, res) => setTimeout(() => res.end("late"), 400));
  server.get("/leak", () => {
    throw new Error('E11000 duplicate key error dup key: { email: "jane@example.com" }');
  });
  server.use(AppAgent.errorHandler());
  server.use((err, req, res, next) => res.status(err.status || 500).json({ error: err.message }));
  app = await serve(server);
});

after(async () => {
  await app.close();
  await ingest.close();
});

test("init validates its config", () => {
  // Already initialised: a second init is ignored, so validate through a fresh copy.
  delete require.cache[require.resolve("../dist/agent")];
  const { AppAgent: fresh } = require("../dist/agent");
  assert.throws(() => fresh.init({ service: "x" }), /token is required/);
  assert.throws(() => fresh.init({ token: "t" }), /service is required/);
  assert.throws(() => fresh.init({ token: "t", service: "x", flushInterval: 5 }), /Unknown config option\(s\): flushInterval/);
  assert.throws(() => fresh.init({ token: "t", service: "x", flushIntervalSec: 5 }), /between 10 and 3600/);
  assert.throws(() => fresh.init({ token: "t", service: "x", runtimeTelemetry: { intervalSec: 1.5 } }), /must be an integer/);
});

test("requests, errors and scanner probes reach ingest as separate payloads", async () => {
  await app.get("/users/1");
  await app.get("/users/2");
  await app.get("/boom");
  await app.get("/bad");
  await app.get("/favicon.ico");
  await app.get("/wp-login.php");
  await app.get("/.env");
  await new Promise((r) => setTimeout(r, 50)); // let 'finish' handlers run

  await AppAgent.shutdown();
  const byType = Object.fromEntries(ingest.received.map((r) => [r.body.type, r]));
  for (const r of ingest.received) {
    assert.equal(r.headers.authorization, "Bearer tok_test");
    assert.ok(!JSON.stringify(r.body).includes("tok_test"), "token never in a payload");
    assert.deepEqual(r.body.application, { service: "checkout-api", env: "staging", runtime: "nodejs" });
    assert.equal(r.body.agent.name, "app-agent-nodejs");
    assert.equal(r.body.agent.version, require("../package.json").version);
  }

  const routes = byType.http.body.metrics.map((m) => `${m.method} ${m.route} ${m.status} x${m.count}`).sort();
  assert.deepEqual(routes, ["GET /bad 400 x1", "GET /boom 503 x1", "GET /users/:id 200 x2"]);

  // Only 5xx by default; message kept, no stack unless asked.
  const [error] = byType.error.body.errors;
  assert.equal(byType.error.body.errors.length, 1);
  assert.equal(error.route, "/boom");
  assert.equal(error.status, 503);
  assert.equal(error.message, "db down");
  assert.equal(error.stack, null);

  const scanner = byType.security.body.security.scannerTraffic.map((s) => s.category).sort();
  assert.deepEqual(scanner, ["secret_file_probe", "wordpress_probe"]);

  assert.ok(byType.runtime.body.runtime.memory.rssMB > 0);
});

test("a flush with nothing recorded sends no http/error payloads", async () => {
  ingest.received.length = 0;
  await AppAgent.shutdown();
  assert.deepEqual(ingest.received.map((r) => r.body.type).filter((t) => t !== "runtime"), []);
});

test("unmatched paths cannot push real routes out of the route budget", async () => {
  ingest.received.length = 0;
  for (let i = 0; i < 600; i++) await app.get(`/random-${i}/page`);
  await app.get("/users/9");
  await new Promise((r) => setTimeout(r, 50));

  await AppAgent.shutdown();
  const { metrics, dropped_count } = ingest.received.find((r) => r.body.type === "http").body;
  assert.equal(dropped_count, 0);
  assert.ok(metrics.some((m) => m.route === "/users/:id" && m.status === 200), "real route kept");
  const perPath = metrics.filter((m) => m.route.startsWith("/random-"));
  assert.equal(perPath.length, 50, "unmatched paths get their own small budget");
  const rest = metrics.find((m) => m.route === "<unmatched>");
  assert.equal(rest.status, 404);
  assert.equal(rest.count, 550);
});

test("requests the client abandons are recorded as 499 instead of vanishing", async () => {
  ingest.received.length = 0;
  const controller = new AbortController();
  const pending = app.get("/slow", { signal: controller.signal }).catch(() => {});
  await new Promise((r) => setTimeout(r, 100));
  controller.abort();
  await pending;
  await new Promise((r) => setTimeout(r, 50));

  await AppAgent.shutdown();
  const { metrics } = ingest.received.find((r) => r.body.type === "http").body;
  const slow = metrics.filter((m) => m.route === "/slow");
  assert.deepEqual(slow.map((m) => m.status), [499]);
  assert.equal(slow[0].errCount, 0, "a client giving up is not a server error");
  assert.ok(slow[0].buckets.some((b) => b.le === 100 || b.le === 250), JSON.stringify(slow[0].buckets));
});

test("error messages are scrubbed before they leave the process", async () => {
  ingest.received.length = 0;
  await app.get("/leak");
  await AppAgent.shutdown();
  const [error] = ingest.received.find((r) => r.body.type === "error").body.errors;
  assert.equal(error.message, 'E11000 duplicate key error dup key: { email: "<email>" }');
});
