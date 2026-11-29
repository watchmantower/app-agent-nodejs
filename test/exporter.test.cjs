const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { sendIngest } = require("../dist/exporter/httpExporter");
const { startIngest } = require("./helpers.cjs");

test("sends JSON with the bearer token in the header only", async () => {
  const ingest = await startIngest();
  try {
    const result = await sendIngest(`${ingest.url}?x=1`, "tok_secret", { v: 1, metrics: [] }, 2000, "app-agent-nodejs/9.9.9");
    assert.deepEqual(result, { status: 202 });
    const [got] = ingest.received;
    assert.equal(got.headers["user-agent"], "app-agent-nodejs/9.9.9");
    assert.equal(got.method, "POST");
    assert.equal(got.url, "/app-agent/ingest?x=1");
    assert.equal(got.headers.authorization, "Bearer tok_secret");
    assert.deepEqual(got.body, { v: 1, metrics: [] });
  } finally {
    await ingest.close();
  }
});

test("never throws or hangs the host app: unreachable, slow, bad URL", async () => {
  // Nothing listens on port 1.
  assert.deepEqual(await sendIngest("http://127.0.0.1:1/x", "t", {}), { status: null, error: "network" });

  const slow = http.createServer(() => {}); // never answers
  await new Promise((r) => slow.listen(0, "127.0.0.1", r));
  const started = Date.now();
  const timedOut = await sendIngest(`http://127.0.0.1:${slow.address().port}/x`, "t", {}, 150);
  assert.deepEqual(timedOut, { status: null, error: "timeout" });
  assert.ok(Date.now() - started < 2000, "timeout respected");
  slow.closeAllConnections();
  await new Promise((r) => slow.close(r));

  assert.deepEqual(await sendIngest("not a url", "t", {}), { status: null, error: "invalid_endpoint" });
  assert.deepEqual(await sendIngest("ftp://example.test/x", "t", {}), { status: null, error: "invalid_endpoint" });
});
