import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { access, realpath, stat, statfs } from "node:fs/promises";
import type { Socket } from "node:net";
import type { TLSSocket } from "node:tls";
import Redis from "ioredis";
import {
  CLOCK_TOLERANCE_MS, decodeOwnershipSnapshot, FSYNC_MS, ownershipScripts,
  readAuthorityTime, readOwnershipScript, type OwnershipOperation, type OwnershipSnapshot,
} from "./ownershipTransitions";

type FixtureRoute = Readonly<{ REDIS_MARKET_STREAM_URL: string }>;
type TargetReport = {
  version: string | null;
  runId: string | null;
  processId: string | null;
  selectedDb: number | null;
  durabilityCandidate: boolean;
  credentialsConfigured: boolean;
  maxmemory: string | null;
  usedMemory: string | null;
  capabilities: Record<string, boolean | null>;
};

const { openRedis, inspectRedis, requireLocalFsync, verifyAuthenticationRequired } =
  require("../../../market-stream-service/redis-market.cjs") as {
    openRedis(redis: typeof Redis, route: FixtureRoute, usage: "market_stream"): Redis;
    inspectRedis(redis: Redis): Promise<TargetReport>;
    requireLocalFsync(reply: unknown): void;
    verifyAuthenticationRequired(redis: typeof Redis, peer: { address: string; port: number; socket: Socket },
      tls: Redis["options"]["tls"]): Promise<string>;
  };

export type IsolatedRedisTarget = Readonly<{
  runId: string;
  processId: number;
  version: string;
  database: number;
  principal: string;
  executable: string;
  executableSha256: string;
  dataDirectory: string;
  memoryBudgetBytes: number;
  diskReserveBytes: number;
}>;

type Arg = string | Buffer | number;
type Uncertainty = "session" | "snapshot" | "mutation" | "fsync" | "revalidation" | "journal";
export type TimedSnapshot = OwnershipSnapshot & { started: number; ended: number };
type ClockSample = Pick<TimedSnapshot, "now" | "started" | "ended">;
type MutationReply = "stale" | "conflict" | "rejected" | TimedSnapshot;
type Job = { run: () => Promise<void>; cancel: () => void; timer: ReturnType<typeof setTimeout> };
const MAX_QUEUED = 16;
const QUEUE_MS = 1_000;
const MAX_ARGUMENT_BYTES = 5 * 1024 * 1024;

export class OwnershipUncertain extends Error {
  constructor(readonly reason: Uncertainty) {
    super("Isolated Redis ownership is uncertain");
  }
}

function physicalSocket(client: Redis): Socket {
  const socket = (client as unknown as { connector?: { stream?: Socket } }).connector?.stream;
  if (client.status !== "ready" || !socket || socket.destroyed ||
      socket.remoteAddress !== "127.0.0.1" || socket.remotePort !== client.options.port ||
      (client.options.tls && (socket as TLSSocket).authorized !== true)) {
    throw new OwnershipUncertain("session");
  }
  return socket;
}

async function verifyLocalTarget(target: IsolatedRedisTarget): Promise<void> {
  const uid = process.getuid?.();
  const proc = "/proc/" + target.processId;
  if (process.platform !== "linux" || !Number.isSafeInteger(target.processId) ||
      target.processId <= 1 || (await stat(proc)).uid !== uid ||
      await realpath(proc + "/exe") !== target.executable ||
      await realpath(proc + "/cwd") !== target.dataDirectory ||
      await realpath(target.dataDirectory) !== target.dataDirectory) {
    throw new OwnershipUncertain("session");
  }
  const digest = createHash("sha256");
  const executable = await stat(proc + "/exe");
  if (!executable.isFile() || executable.size < 1 || executable.size > 256 * 1024 * 1024) {
    throw new OwnershipUncertain("session");
  }
  for await (const chunk of createReadStream(proc + "/exe", { end: executable.size - 1 })) digest.update(chunk);
  if (digest.digest("hex") !== target.executableSha256) throw new OwnershipUncertain("session");
}

export class DurableOwnershipWriter {
  private readonly jobs: Job[] = [];
  private inFlight = false;
  private failure: Uncertainty | null = null;
  private firstClock?: ClockSample;
  private lastClock?: ClockSample;

  private constructor(private readonly writer: Redis, private readonly reader: Redis,
    private readonly writerSocket: Socket, private readonly readerSocket: Socket,
    private readonly target: IsolatedRedisTarget) {
    for (const client of [writer, reader]) {
      client.on("close", () => this.latch("session"));
      client.on("end", () => this.latch("session"));
    }
  }

  static async open(url: string, approved: IsolatedRedisTarget): Promise<DurableOwnershipWriter> {
    const target = { ...approved };
    const route = { REDIS_MARKET_STREAM_URL: url };
    try {
      const endpoint = new URL(url);
      if (endpoint.hostname !== "127.0.0.1" || Number(endpoint.port) < 1024 || endpoint.port === "6379" ||
          !endpoint.password || !Number.isSafeInteger(target.memoryBudgetBytes) || target.memoryBudgetBytes < 1 ||
          !Number.isSafeInteger(target.diskReserveBytes) || target.diskReserveBytes < target.memoryBudgetBytes ||
          !target.principal.length || target.principal.length > 128) {
        throw new OwnershipUncertain("session");
      }
      await verifyLocalTarget(target);
      const writer = openRedis(Redis, route, "market_stream");
      let reader: Redis | undefined;
      writer.on("error", () => {});
      try {
        reader = openRedis(Redis, route, "market_stream");
        reader.on("error", () => {});
        await Promise.all([writer.connect(), reader.connect()]);
        const writerSocket = physicalSocket(writer);
        const readerSocket = physicalSocket(reader);
        const session = new DurableOwnershipWriter(writer, reader, writerSocket, readerSocket, target);
        await session.verify();
        if (await verifyAuthenticationRequired(Redis, {
          address: "127.0.0.1", port: Number(endpoint.port), socket: writerSocket,
        }, writer.options.tls) !== "verified") throw new OwnershipUncertain("session");
        session.checkSockets();
        return session;
      } catch {
        writer.disconnect();
        reader?.disconnect();
        throw new OwnershipUncertain("session");
      }
    } catch {
      throw new OwnershipUncertain("session");
    }
  }

  get status(): "ready" | Uncertainty {
    return this.failure ?? "ready";
  }

  close(): void {
    this.latch("session");
  }

  latch(reason: Uncertainty): void {
    if (this.failure) return;
    this.failure = reason;
    for (const job of this.jobs.splice(0)) job.cancel();
    this.writer.disconnect();
    this.reader.disconnect();
  }

  run<T>(work: () => Promise<T>, rejected: T, uncertain: T): Promise<T> {
    if (this.failure) return Promise.resolve(uncertain);
    if (this.jobs.length >= MAX_QUEUED) return Promise.resolve(rejected);
    return new Promise((resolve) => {
      const expiresAt = performance.now() + QUEUE_MS;
      const job: Job = {
        timer: setTimeout(() => {
          const index = this.jobs.indexOf(job);
          if (index >= 0) {
            this.jobs.splice(index, 1);
            resolve(rejected);
          }
        }, QUEUE_MS),
        cancel: () => { clearTimeout(job.timer); resolve(uncertain); },
        run: async () => {
          clearTimeout(job.timer);
          if (performance.now() >= expiresAt) {
            resolve(rejected);
            return;
          }
          try {
            const result = await work();
            this.checkSockets();
            resolve(result);
          } catch (error) {
            this.latch(error instanceof OwnershipUncertain ? error.reason : "session");
            resolve(uncertain);
          }
        },
      };
      this.jobs.push(job);
      this.advance();
    });
  }

  private advance(): void {
    if (this.inFlight || this.failure) return;
    const job = this.jobs.shift();
    if (!job) return;
    this.inFlight = true;
    void job.run().finally(() => {
      this.inFlight = false;
      this.advance();
    });
  }

  private checkSockets(): void {
    if (this.failure || physicalSocket(this.writer) !== this.writerSocket ||
        physicalSocket(this.reader) !== this.readerSocket) throw new OwnershipUncertain("session");
  }

  async verify(): Promise<void> {
    this.checkSockets();
    const { target } = this;
    const serverDirectory = "/proc/" + target.processId + "/cwd";
    const [directory, space, ...sessions] = await Promise.all([
      stat(target.dataDirectory),
      statfs(target.dataDirectory, { bigint: true }),
      ...[this.writer, this.reader].map(async (client) => ({
        audit: await inspectRedis(client),
        directory: await client.config("GET", "dir"),
        principal: await client.call("ACL", "WHOAMI"),
      })),
    ] as const);
    await access(target.dataDirectory, constants.W_OK);
    const processDirectory = await stat(serverDirectory);
    if (!directory.isDirectory() || directory.uid !== process.getuid?.() || (directory.mode & 0o077) ||
        processDirectory.dev !== directory.dev || processDirectory.ino !== directory.ino ||
        space.bavail * space.bsize < BigInt(target.diskReserveBytes)) throw new OwnershipUncertain("session");
    for (const { audit, directory: config, principal } of sessions) {
      if (!audit.durabilityCandidate || !audit.credentialsConfigured || audit.runId !== target.runId ||
          audit.processId !== String(target.processId) || audit.version !== target.version ||
          audit.selectedDb !== target.database || !Array.isArray(config) || config.length !== 2 ||
          config[0] !== "dir" || config[1] !== target.dataDirectory ||
          principal !== target.principal || audit.capabilities.eval !== true || audit.capabilities.waitaof !== true ||
          !/^[1-9]\d{0,20}$/.test(audit.maxmemory ?? "") || !/^\d{1,21}$/.test(audit.usedMemory ?? "") ||
          BigInt(audit.maxmemory!) - BigInt(audit.usedMemory!) < BigInt(target.memoryBudgetBytes)) {
        throw new OwnershipUncertain("session");
      }
    }
    this.checkSockets();
  }

  async checkPermissions(root: string): Promise<void> {
    this.checkSockets();
    const operations = [["TYPE", root], ["PTTL", root], ["HLEN", root], ["HSTRLEN", root, "state"],
      ["HMGET", root, "state"], ["TIME"], ["EVAL", "return 1", 1, root]] satisfies Arg[][];
    const checks = this.writer.pipeline();
    for (const args of [...operations, ["HSET", root, "state", "fixture"], ["WAITAOF", 1, 0, FSYNC_MS]] as Arg[][]) {
      checks.call("ACL", "DRYRUN", this.target.principal, ...args);
    }
    this.checkSockets();
    const permissions = await checks.exec();
    if (!permissions || permissions.length !== checks.length || permissions.some(([error, reply]) => error || reply !== "OK")) {
      throw new OwnershipUncertain("session");
    }
    this.checkSockets();
  }

  private checkClock(sample: ClockSample, previous = this.lastClock): void {
    // Keep the session baseline so repeated samples cannot each spend the tolerance.
    for (const anchor of [previous, this.firstClock]) {
      if (!anchor) continue;
      const elapsed = sample.now - anchor.now;
      if (elapsed < 0 || elapsed < sample.started - anchor.ended - CLOCK_TOLERANCE_MS ||
          elapsed > sample.ended - anchor.started + CLOCK_TOLERANCE_MS) {
        throw new OwnershipUncertain("revalidation");
      }
    }
    this.firstClock ??= sample;
    this.lastClock = sample;
  }

  async read(root: string, quota: number, writingConnection = false): Promise<TimedSnapshot> {
    this.checkSockets();
    const started = performance.now();
    const client = writingConnection ? this.writer : this.reader;
    let snapshot: OwnershipSnapshot;
    try {
      snapshot = decodeOwnershipSnapshot(await client.callBuffer("EVAL", readOwnershipScript, 1, root, quota));
    } catch {
      throw new OwnershipUncertain("snapshot");
    }
    const sample = { ...snapshot, started, ended: performance.now() };
    this.checkSockets();
    this.checkClock(sample);
    return sample;
  }

  async checkCurrent(root: string, quota: number, expected: TimedSnapshot): Promise<void> {
    await this.verify();
    const current = await this.read(root, quota, true);
    if (!current.fields || !expected.fields?.every((field, i) => field.equals(current.fields![i]))) {
      throw new OwnershipUncertain("revalidation");
    }
  }

  async mutate(op: OwnershipOperation, root: string, quota: number, prior: TimedSnapshot,
    bootstrap: Buffer, state: Buffer, marker: string, owner: string): Promise<MutationReply> {
    await this.verify();
    await this.checkPermissions(root);
    const args: Arg[] = [quota, prior.now, ...(prior.fields ?? ["", "", "", "", "", ""]),
      bootstrap, state, marker, owner];
    if (args.reduce<number>((sum, arg) => sum + (Buffer.isBuffer(arg) ? arg.length : Buffer.byteLength(String(arg))), 0)
        > MAX_ARGUMENT_BYTES) return "rejected";
    if (performance.now() - prior.started >= 1000) return "rejected";

    this.checkSockets();
    const started = performance.now();
    let reply: unknown;
    try {
      reply = await this.writer.call("EVAL", ownershipScripts[op], 1, root, ...args);
    } catch {
      throw new OwnershipUncertain("mutation");
    }
    const ended = performance.now();
    this.checkSockets();
    if (reply === "stale" || reply === "conflict" || reply === "rejected") return reply;
    if (!Array.isArray(reply) || reply.length !== 2 || reply[0] !== "changed" ||
        typeof reply[1] !== "string" || reply[1].length > 16) throw new OwnershipUncertain("mutation");
    const changedAt = readAuthorityTime(Buffer.from(reply[1]));
    this.checkClock({ now: changedAt, started, ended }, prior);

    try {
      requireLocalFsync(await this.writer.call("WAITAOF", 1, 0, FSYNC_MS));
    } catch {
      throw new OwnershipUncertain("fsync");
    }
    this.checkSockets();
    await this.verify();
    const current = await this.read(root, quota, true);
    const fields = current.fields;
    if (!fields || !fields[1].equals(prior.fields?.[1] ?? bootstrap) || !fields[2].equals(state) ||
        !fields[3].equals(Buffer.from(marker)) || readAuthorityTime(fields[4]) !== changedAt) {
      throw new OwnershipUncertain("revalidation");
    }
    return current;
  }
}
