// Process-level behaviour: signals and token rejection. Each case runs a real
// host process (test/fixtures/host.cjs) against a local ingest server.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { startIngest } = require("./helpers.cjs");

function runHost(scenario, ingestUrl, { signal } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(__dirname, "fixtures/host.cjs")], {
      env: { ...process.env, NODE_ENV: "test", WT_APP_AGENT_DEV_ENDPOINT: ingestUrl, HOST_SCENARIO: scenario },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => {
      stdout += c;
      if (signal && stdout.includes("ready")) child.kill(signal);
    });
    child.stderr.on("data", (c) => (stderr += c));
    const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
    child.on("exit", (code, sig) => {
      clearTimeout(timer);
      resolve({ code, signal: sig, stdout, stderr });
    });
  });
}

test("SIGTERM with no host handler: flushes, then terminates as SIGTERM would", async () => {
  const ingest = await startIngest();
  try {
    const result = await runHost("default", ingest.url, { signal: "SIGTERM" });
    assert.equal(result.signal, "SIGTERM", JSON.stringify(result));
    assert.deepEqual(ingest.received.map((r) => r.body.type), ["http"]);
  } finally {
    await ingest.close();
  }
});

test("SIGTERM with a host handler: the agent never cuts the host's shutdown short", async () => {
  const ingest = await startIngest();
  try {
    const result = await runHost("own-handler", ingest.url, { signal: "SIGTERM" });
    assert.match(result.stdout, /host cleanup done/);
    assert.equal(result.code, 7, "the host's exit code wins");
    assert.ok(ingest.received.some((r) => r.body.type === "http"));
  } finally {
    await ingest.close();
  }
});

test("handleSignals: false leaves signals entirely to the host", async () => {
  const ingest = await startIngest();
  try {
    const result = await runHost("signals-off", ingest.url, { signal: "SIGTERM" });
    assert.equal(result.signal, "SIGTERM");
    assert.equal(ingest.received.length, 0, "no flush on signal");
  } finally {
    await ingest.close();
  }
});

test("a rejected token is reported once, even without debug", async () => {
  const ingest = await startIngest({ status: 401 });
  try {
    const result = await runHost("rejected-token", ingest.url);
    assert.equal(result.code, 0);
    const warnings = result.stderr.match(/rejected the App Agent token \(HTTP 401\)/g) || [];
    assert.equal(warnings.length, 1, result.stderr);
    assert.ok(!result.stderr.includes("tok_test"), "token never logged");
  } finally {
    await ingest.close();
  }
});
