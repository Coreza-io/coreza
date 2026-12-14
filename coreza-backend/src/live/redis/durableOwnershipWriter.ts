import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { access, realpath, stat, statfs } from "node:fs/promises";
import type { Socket } from "node:net";
import type { TLSSocket } from "node:tls";
import Redis from "ioredis";
import type { RedisEntryId } from "../eventLedger";
import { MAX_ADMISSION_BYTES, type AdmissionClaim } from "./admissionClaim";
import {
  CLOCK_TOLERANCE_MS, decodeOwnershipSnapshot, FSYNC_MS, OWNERSHIP_QUEUE_MS, OWNERSHIP_SAMPLE_MS,
  ownershipScripts, readAdmissionStreamScript, readAuthorityTime, readConfirmedAdmissionScript,
  readOwnershipScript, type OwnershipOperation, type OwnershipSnapshot,
} from "./ownershipTransitions";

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

const { inspectRedis, requireLocalFsync, verifyAuthenticationRequired } =
  require("../../../market-stream-service/redis-market.cjs") as {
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

export type StreamDelivery = Readonly<{ stream: string; group: string; consumer: string; entry: RedisEntryId }>;
type StreamProof = StreamDelivery & Readonly<{ raw: Buffer }>;

type Arg = string | Buffer | number;
export type Uncertainty = "session" | "snapshot" | "mutation" | "fsync" | "revalidation" | "journal";
export type TimedSnapshot = OwnershipSnapshot & { started: number; ended: number };
type ClockSample = Pick<TimedSnapshot, "now" | "started" | "ended">;
type MutationReply = "stale" | "conflict" | "rejected" | TimedSnapshot;
type Job = { run: () => Promise<void>; cancel: () => void; timer: ReturnType<typeof setTimeout> };
const MAX_QUEUED = 16;
const MAX_ARGUMENT_BYTES = 5 * 1024 * 1024;

export class OwnershipUncertain extends Error {
  constructor(readonly reason: Uncertainty) {
    super("Isolated Redis ownership is uncertain");
  }
}

export function sameSnapshotFields(expected: TimedSnapshot, current: TimedSnapshot): boolean {
  const fields = current.fields;
  const prior = expected.fields;
  return !!fields && !!prior && prior.length === fields.length && prior.every((field, i) => field.equals(fields[i]));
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

class DurableOwnershipWriter {
  private readonly jobs: Job[] = [];
  private inFlight = false;
  private failure: Uncertainty | null = null;
  private firstClock?: ClockSample;
  private lastClock?: ClockSample;
  onQuarantine?: () => void;

  private constructor(private readonly writer: Redis, private readonly reader: Redis,
    private readonly writerSocket: Socket, private readonly readerSocket: Socket,
    private readonly target: IsolatedRedisTarget) {
    for (const client of [writer, reader]) {
      client.on("close", () => this.latch("session"));
      client.on("end", () => this.latch("session"));
    }
  }

  static async open(url: string, approved: IsolatedRedisTarget,
    createClient: () => Redis): Promise<DurableOwnershipWriter> {
    const target = { ...approved };
    try {
      const endpoint = new URL(url);
      if (endpoint.hostname !== "127.0.0.1" || Number(endpoint.port) < 1024 || endpoint.port === "6379" ||
          !endpoint.password || !Number.isSafeInteger(target.memoryBudgetBytes) || target.memoryBudgetBytes < 1 ||
          !Number.isSafeInteger(target.diskReserveBytes) || target.diskReserveBytes < target.memoryBudgetBytes ||
          !target.principal.length || target.principal.length > 128) {
        throw new OwnershipUncertain("session");
      }
      await verifyLocalTarget(target);
      const writer = createClient();
      let reader: Redis | undefined;
      writer.on("error", () => {});
      try {
        reader = createClient();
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
    this.onQuarantine?.();
    for (const job of this.jobs.splice(0)) job.cancel();
    this.writer.disconnect();
    this.reader.disconnect();
  }

  run<T>(work: () => Promise<T>, rejected: T, uncertain: T, workMs?: number): Promise<T> {
    if (this.failure) return Promise.resolve(uncertain);
    if (this.jobs.length >= MAX_QUEUED) return Promise.resolve(rejected);
    return new Promise((resolve) => {
      const expiresAt = performance.now() + OWNERSHIP_QUEUE_MS;
      const job: Job = {
        timer: setTimeout(() => {
          const index = this.jobs.indexOf(job);
          if (index >= 0) {
            this.jobs.splice(index, 1);
            resolve(rejected);
          }
        }, OWNERSHIP_QUEUE_MS),
        cancel: () => { clearTimeout(job.timer); resolve(uncertain); },
        run: async () => {
          clearTimeout(job.timer);
          if (performance.now() >= expiresAt) {
            resolve(rejected);
            return;
          }
          const deadline = workMs === undefined ? undefined : performance.now() + workMs;
          const timeout = workMs === undefined ? undefined : setTimeout(() => {
            this.latch("session");
            resolve(uncertain);
          }, workMs);
          try {
            const result = await work();
            if (deadline !== undefined && performance.now() >= deadline) throw new OwnershipUncertain("session");
            this.checkSockets();
            resolve(result);
          } catch (error) {
            this.latch(error instanceof OwnershipUncertain ? error.reason : "session");
            resolve(uncertain);
          } finally {
            clearTimeout(timeout);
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

  async checkPermissions(root: string, proof?: StreamDelivery): Promise<void> {
    this.checkSockets();
    const operations: Arg[][] = [["TYPE", root], ["PTTL", root], ["HLEN", root], ["HSTRLEN", root, "state"],
      ["HMGET", root, "state"], ["TIME"], ["EVAL", "return 1", 1, root]];
    if (proof) operations.push(
      ["EVAL", "return 1", 2, root, proof.stream], ["TYPE", proof.stream], ["PTTL", proof.stream],
      ["XINFO", "STREAM", proof.stream], ["XINFO", "GROUPS", proof.stream],
      ["XPENDING", proof.stream, proof.group], ["XPENDING", proof.stream, proof.group, proof.entry, proof.entry, 1],
      ["XRANGE", proof.stream, "-", "+", "COUNT", 1],
    );
    const checks = this.writer.pipeline();
    operations.push(["HSET", root, "state", "fixture"], ["WAITAOF", 1, 0, FSYNC_MS]);
    for (const args of operations) {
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

  async readStream(root: string, quota: number, source: StreamDelivery): Promise<Buffer | null> {
    await this.checkPermissions(root, source);
    const reply: unknown = await this.reader.callBuffer("EVAL", readAdmissionStreamScript, 2, root, source.stream,
      quota, source.group, source.consumer, source.entry);
    this.checkSockets();
    if (Buffer.isBuffer(reply) && reply.equals(Buffer.from("ineligible"))) return null;
    if (!Array.isArray(reply) || reply.length !== 1 || !Buffer.isBuffer(reply[0]) || !reply[0].length
        || reply[0].length > MAX_ADMISSION_BYTES) throw new OwnershipUncertain("snapshot");
    return reply[0];
  }

  async read(root: string, quota: number, writingConnection = false, proof?: StreamProof): Promise<TimedSnapshot> {
    this.checkSockets();
    const started = performance.now();
    const client = writingConnection ? this.writer : this.reader;
    let snapshot: OwnershipSnapshot;
    try {
      const reply: unknown = proof
        ? await client.callBuffer("EVAL", readConfirmedAdmissionScript, 2, root, proof.stream,
          quota, proof.group, proof.consumer, proof.entry, proof.raw)
        : await client.callBuffer("EVAL", readOwnershipScript, 1, root, quota);
      snapshot = decodeOwnershipSnapshot(reply);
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
    if (!sameSnapshotFields(expected, current)) {
      throw new OwnershipUncertain("revalidation");
    }
  }

  async mutate(op: OwnershipOperation, root: string, quota: number, prior: TimedSnapshot,
    bootstrap: Buffer, state: Buffer, marker: string, owner: string,
    proof?: StreamProof, claim?: AdmissionClaim): Promise<MutationReply> {
    if ((op === "admit") !== !!claim || (op === "admit" || op === "admissionBlock") !== !!proof) {
      throw new OwnershipUncertain("mutation");
    }
    await this.verify();
    await this.checkPermissions(root, proof);
    const keys = proof ? [root, proof.stream] : [root];
    const priorSlots = Array.from({ length: 9 }, (_, index) => prior.fields?.[index] ?? "");
    const args: Arg[] = [quota, prior.now, ...priorSlots, bootstrap, state, marker, owner,
      claim?.ref ?? "", claim?.bytes ?? ""];
    if (proof) args.push(proof.group, proof.consumer, proof.entry, proof.raw);
    if ([...keys, ...args].reduce<number>((sum, arg) => sum + (Buffer.isBuffer(arg) ? arg.length : Buffer.byteLength(String(arg))), 0)
        > MAX_ARGUMENT_BYTES) return "rejected";
    if (performance.now() - prior.started >= OWNERSHIP_SAMPLE_MS) return "rejected";

    this.checkSockets();
    const started = performance.now();
    let reply: unknown;
    try {
      reply = await this.writer.call("EVAL", ownershipScripts[op], keys.length, ...keys, ...args);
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
    const current = await this.read(root, quota, true, proof);
    const fields = current.fields;
    const extra = claim ? [claim.ref, claim.bytes, claim.index] : prior.fields?.slice(6) ?? [];
    if (!fields || fields.length !== 6 + extra.length || !fields[1].equals(prior.fields?.[1] ?? bootstrap)
        || !fields[2].equals(state) || !fields[3].equals(Buffer.from(marker)) || readAuthorityTime(fields[4]) !== changedAt
        || !extra.every((field, index) => field.equals(fields[index + 6]))) {
      throw new OwnershipUncertain("revalidation");
    }
    return current;
  }
}

export type { DurableOwnershipWriter };

/** Internal entry point. The authority supplies the credentialed client factory after approval. */
export function openDurableOwnershipWriter(url: string, target: IsolatedRedisTarget,
  createClient: () => Redis): Promise<DurableOwnershipWriter> {
  return DurableOwnershipWriter.open(url, target, createClient);
}
