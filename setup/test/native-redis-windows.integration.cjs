const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const net = require("node:net");
const { once } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");
const install = require("../redis-install");
const managed = require("../managed-redis");
const { inspectRedis, openRedis } = require("../../coreza-backend/market-stream-service/redis-market.cjs");

test("Windows fresh install, automatic start, authenticated streams and crash recovery", {
  skip: process.platform !== "win32" || process.env.COREZA_NATIVE_REDIS_CI !== "1",
  timeout: 540000,
}, async () => {
  const Redis = require("ioredis");
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "Coreza Redis test ")));
  const root = path.join(base, "project");
  const local = path.join(base, "local");
  fs.mkdirSync(root);
  fs.mkdirSync(local);
  const originalLocal = process.env.LOCALAPPDATA;
  const children = [];
  let client;
  // This is an isolated runner only. Do not probe or alter a user instance.
  const port = 6379;
  const listener = net.createServer();
  await new Promise((resolve, reject) => {
    listener.once("error", reject);
    listener.listen({ host: "127.0.0.1", port, exclusive: true }, () => listener.close(resolve));
  });
  const setup = {
    projectRoot: root, options: {},
    startRedisInstances: managed.startRedisInstances,
    async startRedis(endpoint, signal) {
      const child = await managed.startRedis.call(this, endpoint, signal);
      children.push(child);
      return child;
    },
  };
  async function stopOwned(child) {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    child.ref();
    const exited = once(child, "exit");
    assert.equal(child.kill("SIGKILL"), true);
    await Promise.race([exited, delay(10000).then(() => { throw new Error("Owned test process did not exit."); })]);
  }
  try {
    process.env.LOCALAPPDATA = local;
    const [backend, stream] = await install.prepareRedis(root, {}, {}, { approveInstall: async () => true, findBinary: async () => null });
    assert.deepEqual(backend, stream);
    assert.equal(new URL(backend.REDIS_URL).port, String(port));
    const profile = JSON.parse(install.privateText(path.join(install.profileDirectory(port), "profile.json")));
    assert.equal(profile.version, install.RELEASE.version);
    assert.ok(profile.bundleDigest);
    const backendDir = path.join(root, "coreza-backend");
    const streamDir = path.join(backendDir, "market-stream-service");
    fs.mkdirSync(streamDir, { recursive: true });
    const dotenv = values => Object.entries(values).map(([key, value]) => key + "=" + value).join("\n");
    fs.writeFileSync(path.join(backendDir, ".env"), dotenv(backend));
    fs.writeFileSync(path.join(streamDir, ".env"), dotenv(stream));
    console.log("Private profile written; starting native Redis");
    const result = await managed.checkAndStartRedis.call(setup);
    assert.equal(result.started, 1);
    assert.equal(children.length, 1);
    client = openRedis(Redis, backend, "market_stream");
    await client.connect();
    const report = await inspectRedis(client);
    assert.equal(report.candidate, true);
    assert.equal(report.credentialsConfigured, true);
    const owner = await require("../windows-redis-identity").windowsConnectionOwner(port, client.connector.stream);
    assert.equal(owner.pid, children[0].pid);
    assert.equal(report.fsync, "always");
    assert.equal(report.eviction, "noeviction");
    assert.equal(report.capabilities.xautoclaim, true);
    assert.equal(report.capabilities.waitaof, true);
    const unauthenticated = openRedis(Redis, { REDIS_MARKET_STREAM_URL: "redis://127.0.0.1:6379/0" }, "market_stream");
    try {
      await unauthenticated.connect();
      await assert.rejects(unauthenticated.ping(), /NOAUTH/);
    } finally { unauthenticated.disconnect(); }
    const key = "coreza:ci:stream";
    await client.set("coreza:ci:checkpoint", "durable");
    const id = await client.xadd(key, "*", "event", "synthetic");
    await client.xgroup("CREATE", key, "test-group", "0");
    await client.xreadgroup("GROUP", "test-group", "old", "COUNT", 1, "STREAMS", key, ">");
    const synced = await client.call("WAITAOF", 1, 0, 2000);
    assert.equal(Number(synced[0]), 1);
    assert.deepEqual(await install.prepareRedis(root, backend, stream), [backend, stream]);
    const conflicting = Object.fromEntries(Object.keys(backend).map(key => [key, "redis://default:wrong@127.0.0.1:6379/0"]));
    await assert.rejects(install.prepareRedis(root, conflicting, conflicting, { method: "auto" }), /credentials differ/);
    for (const method of ["auto", "docker", "wsl"]) {
      assert.deepEqual(await install.prepareRedis(root, backend, stream, {
        method, approveInstall: () => assert.fail("existing Redis must not be provisioned"),
      }), [backend, stream]);
    }
    assert.equal((await managed.checkAndStartRedis.call(setup)).started, 0);
    client.disconnect();
    client = undefined;
    console.log("Durable stream verified; restarting owned Redis");
    await stopOwned(children[0]);
    console.log("Owned Windows process terminated; verifying restart and AOF recovery");
    assert.deepEqual(await install.prepareRedis(root, backend, stream, { method: "auto" }), [backend, stream]);
    const endpoint = { Redis, values: backend, usage: "market_stream",
      options: openRedis(Redis, backend, "market_stream").options };
    const deferred = await managed.startRedisInstances.call(setup, [endpoint], { allowStart: false });
    assert.equal(deferred.deferred, 1);
    assert.equal(deferred.started, 0);
    assert.equal(children.length, 1);
    assert.equal((await managed.checkAndStartRedis.call(setup)).started, 1);
    assert.equal(children.length, 2);
    client = openRedis(Redis, backend, "market_stream");
    await client.connect();
    assert.equal(await client.get("coreza:ci:checkpoint"), "durable");
    const pending = await client.xpending(key, "test-group");
    assert.equal(Number(pending[0]), 1);
    const reclaimed = await client.call("XAUTOCLAIM", key, "test-group", "new", 0, "0-0", "COUNT", 1);
    assert.equal(reclaimed[1][0][0], id);
  } finally {
    client?.disconnect();
    for (const child of children.reverse()) await stopOwned(child);
    process.env.LOCALAPPDATA = originalLocal;
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  }
});
