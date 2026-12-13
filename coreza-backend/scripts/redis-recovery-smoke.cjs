// Opt-in, standalone Redis process only. Never opens a TCP port or reads service configuration.
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { createHash, randomUUID } = require("node:crypto");
const { once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { inspectRedis, requireLocalFsync } = require("../market-stream-service/redis-market.cjs");
const { loadApproval, verifyArtifact } = require("./redis-smoke-artifact.cjs");

function inspectFileSystem(dir) {
  const { bavail, bsize } = fs.statfsSync(dir, { bigint: true });
  if (bavail <= 0n || bsize <= 0n) throw new Error("Disposable storage has no verifiable free space.");
  return (bavail * bsize).toString();
}

async function smoke() {
  if (!["linux", "darwin"].includes(process.platform)) throw new Error("Unsupported Redis smoke platform.");
  const dir = fs.mkdtempSync("/tmp/coreza-smoke-");
  const dataDirectory = fs.realpathSync(dir);
  const directoryIdentity = fs.statSync(dataDirectory);
  const socket = path.join(dir, "redis.sock");
  const nonce = randomUUID();
  const stream = "source:" + nonce;
  const records = ["fence", "intent", "checkpoint", "history"].map(key => key + ":" + nonce);
  const values = ["9007199254740993", "reserved", "state", "full"].map(value => nonce + ":" + value);
  const digest = data => createHash("sha256").update(JSON.stringify(data)).digest("hex");
  const evidence = { nonce, status: "failed", step: "read-approval" };
  let child, exited, client, artifact;
  async function waitForExit() {
    let timer;
    try {
      return await Promise.race([exited, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Child exit unverified")), 5000);
      })]);
    } finally { clearTimeout(timer); }
  }
  function assertChildExecutable() {
    if (process.platform !== "linux") return;
    const proc = "/proc/" + child.pid + "/exe";
    const executable = fs.statSync(proc);
    assert.equal(fs.realpathSync(proc), artifact.resolved);
    assert.equal(executable.dev, artifact.device);
    assert.equal(executable.ino, artifact.inode);
  }
  async function start(Redis, approval) {
    evidence.step = "verify-artifact";
    artifact = verifyArtifact(approval);
    evidence.step = "spawn";
    child = spawn(artifact.invocation, ["--port", "0", "--unixsocket", socket, "--unixsocketperm", "700",
      "--dir", dir, "--daemonize", "no", "--save", "", "--appendonly", "yes", "--appendfsync", "always",
      "--aof-load-truncated", "no", "--no-appendfsync-on-rewrite", "no", "--maxmemory-policy", "noeviction"],
      { cwd: dir, env: artifact.env, stdio: "ignore" });
    exited = new Promise(resolve => {
      child.once("error", () => resolve("error"));
      child.once("exit", (_, signal) => resolve(signal));
    });
    for (let i = 0; i < 100 && !fs.existsSync(socket); i++) {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) throw new Error();
      await delay(50);
    }
    if (!fs.lstatSync(socket).isSocket()) throw new Error("Expected the disposable Unix socket.");
    evidence.step = "verify-server";
    client = new Redis({ path: socket, lazyConnect: true, connectTimeout: 2000, commandTimeout: 4000,
      retryStrategy: () => null, enableOfflineQueue: false, autoResendUnfulfilledCommands: false, maxRetriesPerRequest: 0 });
    client.on("error", () => {});
    await client.connect();
    const report = await inspectRedis(client);
    assert.equal(Number(report.processId), child.pid);
    assert.equal((await client.config("GET", "dir"))[1], dataDirectory);
    const currentDirectory = fs.statSync(dataDirectory);
    assert.equal(currentDirectory.dev, directoryIdentity.dev);
    assert.equal(currentDirectory.ino, directoryIdentity.ino);
    assertChildExecutable();
    report.childExecutableVerification = process.platform === "linux" ? "proc-device-inode" : "prelaunch-path-and-connected-pid";
    fs.accessSync(dataDirectory, fs.constants.W_OK);
    report.diskFree = inspectFileSystem(dir);
    assert.equal(report.version, approval.version, "Redis must report the exact approved version.");
    assert.equal(report.candidate, true, "Redis must report the required AOF settings and capabilities.");
    return report;
  }
  try {
    const { approval, fault, manifestSha256 } = loadApproval(process.argv.slice(2));
    Object.assign(evidence, { provider: approval.provider, platform: process.platform,
      wsl2: /microsoft.*wsl2/i.test(os.release()), expectedVersion: approval.version,
      executableSha256: approval.executableSha256, manifestSha256, libraryTreeDigests: approval.libraryTrees.map(tree => tree.sha256),
      method: fault?.slice(2) ?? "SIGKILL" });
    evidence.step = "load-client";
    const Redis = require("ioredis");
    evidence.before = await start(Redis, approval);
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
        assert.equal(client.status, "end");
        await assert.rejects(confirmFsync, { message: "Connection is closed." });
        evidence.rejection = "closed_connection";
      } else {
        await assert.rejects(confirmFsync, { code: "REDIS_LOCAL_FSYNC_UNCONFIRMED" });
        assert.deepEqual(evidence.barrier, [0, 0]);
        evidence.rejection = "simulated_insufficient_local_fsync";
      }
      evidence.status = "expected-rejection";
      evidence.step = "rejected-confirmation";
      return;
    }
    await confirmFsync();
    evidence.step = "crash";
    assertChildExecutable();
    assert.equal(child.kill("SIGKILL"), true);
    assert.equal(await waitForExit(), "SIGKILL");
    client.disconnect();
    fs.unlinkSync(socket); // socket left by this child on abrupt exit
    evidence.step = "restore";
    evidence.after = await start(Redis, approval);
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
    evidence.storage = { scope: "private-temporary-directory", sameDirectory: true, writtenAndRestored: true };
    evidence.step = "complete";
    evidence.status = "passed";
  } finally {
    client?.disconnect();
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      try {
        assertChildExecutable();
        child.kill("SIGKILL");
      } catch {
        evidence.cleanup = "child_identity_unverified";
        evidence.status = "failed";
      }
    }
    try { if (exited) await waitForExit(); }
    catch { evidence.status = "failed"; child?.unref(); }
    if (evidence.status !== "failed") fs.rmSync(dir, { recursive: true });
    else {
      process.exitCode = 1;
      fs.writeFileSync(path.join(dir, "failure.json"), JSON.stringify(evidence), { mode: 0o600 });
    }
    console.log(JSON.stringify(evidence));
  }
}

smoke().catch(() => {
  console.error("Recovery unverified. Check the approved artifact arguments and private /tmp/coreza-smoke-* evidence.");
  process.exitCode = 1;
});
