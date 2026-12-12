// Opt-in, standalone Redis process only. Never opens a TCP port or reads service configuration.
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { createHash, randomUUID } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const Redis = require("ioredis");
const { inspectRedis } = require("../market-stream-service/redis-market.cjs");

async function smoke() {
  if (process.platform === "win32" || process.argv.length !== 3 || !path.isAbsolute(process.argv[2])) {
    throw new Error("Use a verified absolute redis-server path on Linux, WSL2 or macOS.");
  }
  const dir = fs.mkdtempSync("/tmp/coreza-smoke-");
  const socket = path.join(dir, "redis.sock");
  const nonce = randomUUID();
  const stream = "source:" + nonce;
  const records = ["fence", "intent", "checkpoint", "history"].map(key => key + ":" + nonce);
  const values = ["9007199254740993", "reserved", "state", "full"].map(value => nonce + ":" + value);
  const digest = data => createHash("sha256").update(JSON.stringify(data)).digest("hex");
  const evidence = { nonce, method: "SIGKILL", status: "failed", step: "start" };
  let child, exited, client;
  async function waitForExit() {
    let timer;
    try {
      return await Promise.race([exited, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Child exit unverified")), 5000);
      })]);
    } finally { clearTimeout(timer); }
  }
  async function start() {
    child = spawn(process.argv[2], ["--port", "0", "--unixsocket", socket, "--unixsocketperm", "700",
      "--dir", dir, "--daemonize", "no", "--save", "", "--appendonly", "yes", "--appendfsync", "always",
      "--aof-load-truncated", "no", "--maxmemory-policy", "noeviction"], { cwd: dir, env: {}, stdio: "ignore" });
    exited = new Promise(resolve => {
      child.once("error", () => resolve("error"));
      child.once("exit", (_, signal) => resolve(signal));
    });
    for (let i = 0; i < 100 && !fs.existsSync(socket); i++) {
      if (!child.pid || child.exitCode !== null) throw new Error();
      await delay(50);
    }
    client = new Redis({ path: socket, lazyConnect: true, connectTimeout: 2000, commandTimeout: 4000,
      retryStrategy: () => null, enableOfflineQueue: false, autoResendUnfulfilledCommands: false, maxRetriesPerRequest: 0 });
    client.on("error", () => {});
    await client.connect();
    const pid = (await client.info("server")).match(/^process_id:(\d+)/m)?.[1];
    assert.equal(Number(pid), child.pid);
    assert.equal((await client.config("GET", "dir"))[1], fs.realpathSync(dir));
    const report = await inspectRedis(client);
    const space = fs.statfsSync(dir);
    report.diskFree = space.bavail * space.bsize;
    assert.equal(report.pinned, true);
    assert.equal(report.candidate, true);
    return report;
  }
  try {
    evidence.before = await start();
    evidence.step = "write";
    assert.equal(await client.eval("return ARGV[1]", 0, nonce), nonce);
    assert.equal(await client.mset(...records.flatMap((key, i) => [key, values[i]])), "OK");
    const entry = await client.xadd(stream, "*", "nonce", nonce);
    const expected = [[entry, ["nonce", nonce]]];
    assert.equal(await client.xgroup("CREATE", stream, nonce, "0"), "OK");
    assert.deepEqual(await client.xreadgroup("GROUP", nonce, nonce, "STREAMS", stream, ">"), [[stream, expected]]);
    evidence.expected = digest([records, values, expected]);
    evidence.step = "local-fsync";
    evidence.barrier = await client.call("WAITAOF", 1, 0, 2000);
    assert.deepEqual(evidence.barrier, [1, 0]);
    evidence.step = "crash";
    assert.equal(child.kill("SIGKILL"), true);
    assert.equal(await waitForExit(), "SIGKILL");
    client.disconnect();
    fs.unlinkSync(socket); // socket left by this child on abrupt exit
    evidence.step = "restore";
    evidence.after = await start();
    assert.notEqual(evidence.after.runId, evidence.before.runId);
    const restored = await client.mget(...records);
    const rows = await client.xrange(stream, "-", "+");
    evidence.restored = digest([records, restored, rows]);
    assert.deepEqual(restored, values);
    assert.deepEqual(rows, expected);
    assert.deepEqual(await client.xpending(stream, nonce), [1, entry, entry, [[nonce, "1"]]]);
    assert.deepEqual(await client.call("XAUTOCLAIM", stream, nonce, nonce, 0, "0-0"), ["0-0", expected, []]);
    assert.equal(await client.xack(stream, nonce, entry), 1);
    evidence.status = "passed";
  } finally {
    client?.disconnect();
    if (child?.pid && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    try { await waitForExit(); }
    catch { evidence.status = "failed"; child?.unref(); process.exitCode = 1; }
    if (evidence.status === "passed") fs.rmSync(dir, { recursive: true });
    else fs.writeFileSync(path.join(dir, "failure.json"), JSON.stringify(evidence), { mode: 0o600 });
    console.log(JSON.stringify(evidence));
  }
}

smoke().catch(() => {
  console.error("Recovery unverified. Check the pinned executable and private /tmp/coreza-smoke-* evidence.");
  process.exitCode = 1;
});
