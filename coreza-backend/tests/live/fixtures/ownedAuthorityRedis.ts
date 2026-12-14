import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { lstat, readFile, realpath, stat, statfs, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { freemem } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import Redis from "ioredis";
import type { IsolatedRedisTarget } from "../../../src/live/redis/redisOwnershipAuthority";

type Approval = { version: string; executableSha256: string };
type Artifact = { invocation: string; resolved: string; device: number; inode: number; env: NodeJS.ProcessEnv };
const { loadApproval, verifyArtifact } = require("../../../scripts/redis-smoke-artifact.cjs") as {
  loadApproval(args: string[]): { approval: Approval; fault?: string };
  verifyArtifact(approval: Approval): Artifact;
};
const { inspectRedis, verifyAuthenticationRequired } = require("../../../market-stream-service/redis-market.cjs") as {
  inspectRedis(client: Redis): Promise<{
    runId: string | null; processId: string | null; version: string | null; selectedDb: number | null;
    durabilityCandidate: boolean; maxmemory: string | null; usedMemory: string | null;
  }>;
  verifyAuthenticationRequired(redis: typeof Redis, peer: { address: string; port: number }): Promise<string>;
};

const MAX_MEMORY = 64 * 1024 * 1024;
const DISK_RESERVE = 32 * 1024 * 1024;
const FIXTURE_MEMORY_HEADROOM = 3 * MAX_MEMORY;
const commandOptions = { lazyConnect: true, connectTimeout: 1_000, commandTimeout: 3_000,
  enableOfflineQueue: false, retryStrategy: () => null, autoResendUnfulfilledCommands: false, maxRetriesPerRequest: 0 };

async function connectFixtureClient(client: Redis) {
  // The TCP timeout stops at connect. Bound ioredis's subsequent readiness polling too.
  const timeout = setTimeout(() => client.disconnect(), 5_000);
  try {
    await client.connect();
  } finally {
    clearTimeout(timeout);
  }
}

export function readAuthorityFixtureArgs(args: string[]) {
  const [flag, text, ...artifactArgs] = args;
  if (process.platform !== "linux" || flag !== "--run" || !text || !/^[1-9]\d{3,4}$/.test(text)) {
    throw new Error("Opt in with --run, an explicit loopback port and approved Redis artifact arguments");
  }
  const port = Number(text);
  if (port < 1024 || port > 65535 || port === 6379) throw new Error("Use a non-default fixture port");
  const { approval, fault } = loadApproval(artifactArgs);
  if (fault) throw new Error("Smoke fault flags are unavailable in the authority fixture");
  return { port, approval };
}

async function requireUnoccupiedPort(port: number) {
  const probe = createServer();
  probe.listen({ host: "127.0.0.1", port, exclusive: true });
  await once(probe, "listening");
  await new Promise<void>((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));
}

async function processIdentity(child: ChildProcess, artifact: Artifact, dataDirectory: string): Promise<string> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) throw new Error("Redis fixture child exited");
  const proc = "/proc/" + child.pid;
  const executable = await stat(proc + "/exe");
  if (executable.dev !== artifact.device || executable.ino !== artifact.inode ||
      await realpath(proc + "/exe") !== artifact.resolved || await realpath(proc + "/cwd") !== dataDirectory ||
      (await stat(proc)).uid !== process.getuid?.()) throw new Error("Redis fixture child identity mismatch");
  const row = await readFile(proc + "/stat", "utf8");
  const start = row.slice(row.lastIndexOf(")") + 1).trim().split(/\s+/)[19];
  if (!start || !/^\d+$/.test(start)) throw new Error("Redis fixture start identity missing");
  return start;
}

async function checkMemoryHeadroom() {
  if (freemem() < FIXTURE_MEMORY_HEADROOM) throw new Error("Insufficient host memory for fixture");
  const membership = await readFile("/proc/self/cgroup", "utf8");
  const path = /^0::(\/[^\n]*)$/m.exec(membership)?.[1];
  if (!path) throw new Error("Fixture requires a readable cgroup v2 memory controller");
  const root = "/sys/fs/cgroup";
  const leaf = join(root, path);
  if (leaf !== root && !leaf.startsWith(root + "/")) throw new Error("Invalid fixture cgroup path");
  for (let directory = leaf; ; directory = dirname(directory)) {
    const limit = await readFile(join(directory, "memory.max"), "utf8").catch((error: NodeJS.ErrnoException) => {
      // A host hierarchy root may omit the controller files exposed by its children.
      if (directory === root && directory !== leaf && error.code === "ENOENT") return "max";
      throw error;
    });
    if (limit.trim() !== "max") {
      const used = await readFile(join(directory, "memory.current"), "utf8");
      if (!/^\d+$/.test(limit.trim()) || !/^\d+$/.test(used.trim()) ||
          BigInt(limit.trim()) - BigInt(used.trim()) < BigInt(FIXTURE_MEMORY_HEADROOM)) {
        throw new Error("Insufficient cgroup memory for fixture");
      }
    }
    if (directory === root) break;
  }
}

export async function startOwnedAuthorityRedis(
  directory: string, dataDirectory: string, port: number, approval: Approval, roots: readonly string[],
  stream: string, budget: number,
) {
  if (![...roots, stream].every((key) => /^[a-z0-9:-]+$/.test(key))) throw new Error("Invalid fixture ACL keys");
  await checkMemoryHeadroom();
  const artifact = verifyArtifact(approval);
  const dataIdentity = await stat(dataDirectory);
  const space = await statfs(dataDirectory, { bigint: true });
  if (!dataIdentity.isDirectory() || dataIdentity.uid !== process.getuid?.() || (dataIdentity.mode & 0o077) ||
      space.bavail * space.bsize < BigInt(DISK_RESERVE)) throw new Error("Insufficient private fixture storage");
  await requireUnoccupiedPort(port);

  const socket = join(directory, "redis.sock");
  const config = join(directory, "redis.conf");
  const password = randomBytes(24).toString("hex");
  const runnerPassword = randomBytes(24).toString("hex");
  const principal = "fixture_runner";
  const commands = ["ping", "info", "time", "type", "pttl", "hlen", "hstrlen", "hmget", "hset", "eval",
    "waitaof", "xrange", "xpending", "xinfo|stream", "xinfo|groups", "config|get", "client|info",
    "command|info", "acl|whoami", "acl|dryrun"];
  await writeFile(config, [
    "bind 127.0.0.1", "protected-mode yes", "daemonize no", "port " + port,
    "unixsocket " + JSON.stringify(socket), "unixsocketperm 700", "dir " + JSON.stringify(dataDirectory),
    'save ""', "appendonly yes", "appendfsync always", "aof-load-truncated no", "no-appendfsync-on-rewrite no",
    "maxmemory " + MAX_MEMORY, "maxmemory-policy noeviction", "requirepass " + password,
    ["user", principal, "reset", "on", ">" + runnerPassword, ...[...roots, stream].map((key) => "~" + key),
      ...commands.map((command) => "+" + command)].join(" "),
  ].join("\n") + "\n", { mode: 0o600, flag: "wx" });

  const child = spawn(artifact.invocation, [config], { cwd: dataDirectory, env: artifact.env, stdio: "ignore" });
  let finished = false;
  const exited = new Promise<NodeJS.Signals | null>((resolve) => {
    child.once("exit", (_code, signal) => { finished = true; resolve(signal); });
    child.once("error", () => { finished = true; resolve(null); });
  });
  let start: string | undefined;
  let oracle: Redis | undefined;

  const assertOwned = async () => {
    const current = await stat(dataDirectory);
    if (current.dev !== dataIdentity.dev || current.ino !== dataIdentity.ino ||
        !start || await processIdentity(child, artifact, dataDirectory) !== start) {
      throw new Error("Redis fixture ownership changed");
    }
  };
  const stop = async (signal: "SIGTERM" | "SIGKILL" = "SIGTERM") => {
    oracle?.disconnect();
    if (!finished) {
      // If identity cannot be established, preserve the directory and leave the process alone.
      await assertOwned();
      if (!child.kill(signal) && !finished) throw new Error("Redis fixture exit could not be requested");
    }
    const stopped = await Promise.race([exited, delay(5_000, undefined, { ref: false })]);
    if (stopped === undefined || (signal === "SIGKILL" && stopped !== signal)) {
      throw new Error("Redis fixture exit was not confirmed");
    }
  };
  try {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (finished) throw new Error("Redis fixture exited before startup");
      try {
        start ??= await processIdentity(child, artifact, dataDirectory);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      const info = await lstat(socket).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      if (start && info?.isSocket() && info.uid === process.getuid?.() && !(info.mode & 0o077)) break;
      if (attempt === 99) throw new Error("Private Redis fixture socket unavailable");
      await delay(50);
    }
    await assertOwned();
    oracle = new Redis({ ...commandOptions, path: socket, password });
    oracle.on("error", () => {});
    await connectFixtureClient(oracle);
    const report = await inspectRedis(oracle);
    const dir = await oracle.config("GET", "dir");
    if (!report.durabilityCandidate || !report.runId || report.version !== approval.version ||
        report.processId !== String(child.pid) || report.selectedDb !== 0 || dir[1] !== dataDirectory ||
        report.maxmemory !== String(MAX_MEMORY) || !report.usedMemory || MAX_MEMORY - Number(report.usedMemory) < budget ||
        await verifyAuthenticationRequired(Redis, { address: "127.0.0.1", port }) !== "verified") {
      throw new Error("Redis fixture target failed qualification");
    }
    const target: IsolatedRedisTarget = Object.freeze({ runId: report.runId, processId: Number(report.processId),
      version: approval.version, database: 0, principal, executable: artifact.resolved,
      executableSha256: approval.executableSha256, dataDirectory, memoryBudgetBytes: budget, diskReserveBytes: DISK_RESERVE });
    const scoped = new Redis({ ...commandOptions, host: "127.0.0.1", port, username: principal, password: runnerPassword });
    scoped.on("error", () => {});
    try {
      await connectFixtureClient(scoped);
      const scopedReport = await inspectRedis(scoped);
      if (scopedReport.runId !== target.runId || scopedReport.processId !== String(target.processId) ||
          scopedReport.selectedDb !== target.database || !scopedReport.durabilityCandidate ||
          await scoped.call("ACL", "WHOAMI") !== principal) throw new Error("Redis TCP fixture identity mismatch");
      await assert.rejects(scoped.hmget("fixture:unenrolled", "state"), /NOPERM/);
    } finally { scoped.disconnect(); }
    await assertOwned();
    const configuration = { transport: "authenticated_ipv4_loopback", topology: "standalone", database: target.database,
      appendOnly: true, appendFsync: "always", evictionPolicy: "noeviction", maxMemoryBytes: MAX_MEMORY,
      memoryBudgetBytes: budget, diskReserveBytes: DISK_RESERVE };
    return { oracle, target, configuration, marketUrl: "redis://" + principal + ":" + runnerPassword + "@127.0.0.1:" + port + "/0",
      assertOwned, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
