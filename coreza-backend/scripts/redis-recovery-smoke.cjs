// Opt-in, standalone Redis process only. Never opens a TCP port or reads service configuration.
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { createHash, randomUUID } = require("node:crypto");
const { once } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const Redis = require("ioredis");
const { inspectRedis, requireLocalFsync, VERSION } = require("../market-stream-service/redis-market.cjs");

async function verifyExecutable(executable, expectedSha256) {
  fs.accessSync(executable, fs.constants.X_OK);
  const stat = fs.statSync(executable);
  if (!stat.isFile() || (stat.mode & 0o022) !== 0) throw new Error("Redis executable is not a trusted regular file.");
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(executable)) hash.update(chunk);
  assert.equal(hash.digest("hex"), expectedSha256);
}

function inspectFileSystem(dir) {
  const { bavail, bsize } = fs.statfsSync(dir, { bigint: true });
  if (bavail <= 0n || bsize <= 0n) throw new Error("Disposable storage has no verifiable free space.");
  return (bavail * bsize).toString();
}

async function smoke() {
  const [binary, sha256, fault, ...extra] = process.argv.slice(2);
  if (process.platform === "win32" || !binary || !path.isAbsolute(binary) ||
      !/^[a-f0-9]{64}$/.test(sha256 ?? "") || extra.length ||
      (fault !== undefined && fault !== "--simulate-insufficient-fsync" && fault !== "--disconnect-before-fsync")) {
    throw new Error("Use a verified absolute redis-server path and approved SHA-256 on Linux, WSL2 or macOS.");
  }
  const executable = fs.realpathSync(binary);
  const dir = fs.mkdtempSync("/tmp/coreza-smoke-");
  const socket = path.join(dir, "redis.sock");
  const nonce = randomUUID();
  const stream = "source:" + nonce;
  const records = ["fence", "intent", "checkpoint", "history"].map(key => key + ":" + nonce);
  const values = ["9007199254740993", "reserved", "state", "full"].map(value => nonce + ":" + value);
  const digest = data => createHash("sha256").update(JSON.stringify(data)).digest("hex");
  const evidence = { nonce, expectedVersion: VERSION, executableSha256: sha256,
    method: fault?.slice(2) ?? "SIGKILL", status: "failed", step: "verify-executable" };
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
    await verifyExecutable(executable, sha256);
    child = spawn(executable, ["--port", "0", "--unixsocket", socket, "--unixsocketperm", "700",
      "--dir", dir, "--daemonize", "no", "--save", "", "--appendonly", "yes", "--appendfsync", "always",
      "--aof-load-truncated", "no", "--no-appendfsync-on-rewrite", "no", "--maxmemory-policy", "noeviction"],
      { cwd: dir, env: {}, stdio: "ignore" });
    exited = new Promise(resolve => {
      child.once("error", () => resolve("error"));
      child.once("exit", (_, signal) => resolve(signal));
    });
    for (let i = 0; i < 100 && !fs.existsSync(socket); i++) {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) throw new Error();
      await delay(50);
    }
    if (!fs.lstatSync(socket).isSocket()) throw new Error("Expected the disposable Unix socket.");
    client = new Redis({ path: socket, lazyConnect: true, connectTimeout: 2000, commandTimeout: 4000,
      retryStrategy: () => null, enableOfflineQueue: false, autoResendUnfulfilledCommands: false, maxRetriesPerRequest: 0 });
    client.on("error", () => {});
    await client.connect();
    const report = await inspectRedis(client);
    assert.equal(Number(report.processId), child.pid);
    assert.equal((await client.config("GET", "dir"))[1], fs.realpathSync(dir));
    if (process.platform === "linux") assert.equal(fs.realpathSync("/proc/" + child.pid + "/exe"), executable);
    report.diskFree = inspectFileSystem(dir);
    assert.equal(report.pinned, true, "Redis must report the pinned version.");
    assert.equal(report.candidate, true, "Redis must report the required AOF settings and capabilities.");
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
    const confirmFsync = async () => {
      // The simulated reply exercises the same confirmation path as WAITAOF.
      evidence.barrier = fault === "--simulate-insufficient-fsync" ? [0, 0] : await client.call("WAITAOF", 1, 0, 2000);
      requireLocalFsync(evidence.barrier);
    };
    if (fault) {
      if (fault === "--disconnect-before-fsync") {
        const closed = once(client, "end", { signal: AbortSignal.timeout(4000) });
        client.disconnect();
        await closed;
      }
      await assert.rejects(confirmFsync);
      evidence.status = "expected-rejection";
      evidence.step = "rejected-confirmation";
      return;
    }
    await confirmFsync();
    evidence.step = "crash";
    assert.equal(child.kill("SIGKILL"), true);
    assert.equal(await waitForExit(), "SIGKILL");
    client.disconnect();
    fs.unlinkSync(socket); // socket left by this child on abrupt exit
    evidence.step = "restore";
    evidence.after = await start();
    assert.notEqual(evidence.after.runId, evidence.before.runId);
    const restored = await client.mget(...records);
    const rows = await client.xrange(stream, "-", "+", "COUNT", 2);
    evidence.restored = digest([records, restored, rows]);
    assert.deepEqual(restored, values);
    assert.deepEqual(rows, expected);
    assert.deepEqual(await client.xpending(stream, nonce), [1, entry, entry, [[nonce, "1"]]]);
    assert.deepEqual(await client.call("XAUTOCLAIM", stream, nonce, nonce, 0, "0-0", "COUNT", 1), ["0-0", expected, []]);
    assert.equal(await client.xack(stream, nonce, entry), 1);
    assert.deepEqual(await client.xpending(stream, nonce), [0, null, null, null]);
    evidence.storage = { sameDirectory: true, writtenAndRestored: true };
    evidence.step = "complete";
    evidence.status = "passed";
  } finally {
    client?.disconnect();
    if (child?.pid && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    try { if (exited) await waitForExit(); }
    catch { evidence.status = "failed"; child?.unref(); process.exitCode = 1; }
    if (evidence.status !== "failed") fs.rmSync(dir, { recursive: true });
    else fs.writeFileSync(path.join(dir, "failure.json"), JSON.stringify(evidence), { mode: 0o600 });
    console.log(JSON.stringify(evidence));
  }
}

smoke().catch(() => {
  console.error("Recovery unverified. Check usage, the approved pinned executable and private /tmp/coreza-smoke-* evidence.");
  process.exitCode = 1;
});
