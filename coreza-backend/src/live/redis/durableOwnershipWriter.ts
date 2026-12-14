import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { access, realpath, stat, statfs } from "node:fs/promises";
import type { Socket } from "node:net";
import type { TLSSocket } from "node:tls";
import Redis from "ioredis";
import { compareRedisEntryIds, parseRedisEntryId } from "../eventIdentity";
import type { RedisEntryId } from "../eventLedger";
import { FIELD } from "../../../market-stream-service/ordered-source.cjs";
import { sourceScripts, type OrderedProof } from "./orderedSourceRecovery";
import { MAX_ADMISSION_BYTES, type AdmissionClaim } from "./admissionClaim";
import {
  CLOCK_TOLERANCE_MS, decodeOwnershipSnapshot, FSYNC_MS, OWNERSHIP_QUEUE_MS, OWNERSHIP_SAMPLE_MS,
  ownershipScripts, orderedReaderScripts, readAdmissionStreamScript, readAuthorityTime, readConfirmedAdmissionScript,
  readOrderedAdmissionScript, readConfirmedOrderedAdmissionScript,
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

export type StreamDelivery = Readonly<{ stream: string; group: string; consumer: string; entry: RedisEntryId; ordered?: OrderedProof }>;
type SourceKeys = readonly [root: string, stream: string, control: string];
type SourceMutation = "reserve" | "initialize" | "ready" | "grant" | "pause" | "retire";
type OrderedRow = Readonly<{ id: RedisEntryId; raw: Buffer | null }>;
type ReaderResult = "conflict" | "inactive" | "waiting" | "gap" | "age" |
  { kind: "oldest"; row: OrderedRow } | { kind: "scanned"; cursor: RedisEntryId | "0-0" } |
  { kind: "delivered"; row: OrderedRow };

function orderedRow(value: unknown): OrderedRow {
  if (!Array.isArray(value) || value.length !== 2 || !Buffer.isBuffer(value[0]) || value[0].length > 41 ||
      !Array.isArray(value[1])) throw new OwnershipUncertain("mutation");
  const id = parseRedisEntryId(value[0].toString("ascii"));
  if (!id || !value[0].equals(Buffer.from(id))) throw new OwnershipUncertain("mutation");
  const fields = value[1];
  const raw = fields.length === 2 && Buffer.isBuffer(fields[0]) && fields[0].equals(Buffer.from(FIELD)) &&
    Buffer.isBuffer(fields[1]) && fields[1].length > 0 && fields[1].length <= MAX_ADMISSION_BYTES ? fields[1] : null;
  return { id, raw };
}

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
  private deletedPending: readonly RedisEntryId[] = [];

  get uncertainPendingIds(): readonly RedisEntryId[] {
    return [...this.deletedPending];
  }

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
    if (proof?.ordered) operations.push(
      ["EVAL", "return 1", 3, root, proof.stream, proof.ordered.control], ["GET", proof.ordered.control],
      ["STRLEN", proof.ordered.control], ["PTTL", proof.ordered.control], ["TYPE", proof.ordered.control],
      ["XINFO", "CONSUMERS", proof.stream, proof.group],
    );
    operations.push(["HSET", root, "state", "fixture"], ["WAITAOF", 1, 0, FSYNC_MS]);
    await this.permissions(operations);
  }

  private async permissions(operations: Arg[][]): Promise<void> {
    const checks = this.writer.pipeline();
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

  async checkOrderedRole(role: "initialization" | "control" | "runner", keys: SourceKeys, group: string): Promise<void> {
    const [root, stream, control] = keys;
    const denied: Arg[][] = [
      ["XADD", stream, "*", "data", "fixture"], ["XTRIM", stream, "MINID", "1-0"],
      ["XDEL", stream, "1-0"], ["XACK", stream, group, "1-0"], ["XSETID", stream, "1-0"],
      ["XGROUP", "SETID", stream, group, "0-0"], ["XGROUP", "DESTROY", stream, group],
      ["XGROUP", "DELCONSUMER", stream, group, "fixture"], ["DEL", root], ["DEL", stream], ["DEL", control],
      ["PEXPIRE", root, 1], ["PEXPIRE", stream, 1], ["PEXPIRE", control, 1],
    ];
    if (role !== "initialization") denied.push(["XGROUP", "CREATE", stream, group, "0-0", "MKSTREAM"]);
    if (role === "runner") denied.push(["SET", control, "fixture"]);
    if (role === "control") denied.push(["HSET", root, "state", "fixture"]);
    if (role !== "runner") denied.push(["XREADGROUP", "GROUP", group, "fixture", "STREAMS", stream, ">"],
      ["XAUTOCLAIM", stream, group, "fixture", 1000, "0-0"]);
    await this.permissions([["EVAL", "return 1", 3, ...keys], ["GET", control], ["XINFO", "GROUPS", stream]]);
    const checks = this.writer.pipeline();
    for (const args of denied) checks.call("ACL", "DRYRUN", this.target.principal, ...args);
    const replies = await checks.exec();
    if (!replies || replies.length !== denied.length ||
        replies.some(([error]) => !error || !/^ERR (?:This user|User)/.test(error.message))) throw new OwnershipUncertain("session");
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
    const { ordered } = source;
    this.checkOrdered(ordered);
    const keys = ordered ? [root, source.stream, ordered.control] : [root, source.stream];
    const reply: unknown = await this.reader.callBuffer("EVAL", ordered ? readOrderedAdmissionScript : readAdmissionStreamScript,
      keys.length, ...keys, quota, source.group, source.consumer, source.entry, ...(ordered ? [ordered.bytes] : []));
    this.checkSockets();
    this.checkOrdered(ordered);
    if (Buffer.isBuffer(reply) && reply.equals(Buffer.from("ineligible"))) return null;
    if (!Array.isArray(reply) || reply.length !== 1 || !Buffer.isBuffer(reply[0]) || !reply[0].length
        || reply[0].length > MAX_ADMISSION_BYTES) throw new OwnershipUncertain("snapshot");
    return reply[0];
  }

  async read(root: string, quota: number, writingConnection = false, proof?: StreamProof): Promise<TimedSnapshot> {
    this.checkSockets();
    const started = performance.now();
    const client = writingConnection ? this.writer : this.reader;
    this.checkOrdered(proof?.ordered);
    let snapshot: OwnershipSnapshot;
    try {
      const ordered = proof?.ordered;
      const keys = proof ? [root, proof.stream, ...(ordered ? [ordered.control] : [])] : [root];
      const script = proof ? (ordered ? readConfirmedOrderedAdmissionScript : readConfirmedAdmissionScript) : readOwnershipScript;
      const reply: unknown = await client.callBuffer("EVAL", script, keys.length, ...keys, quota,
        ...(proof ? [proof.group, proof.consumer, proof.entry, proof.raw] : []), ...(ordered ? [ordered.bytes] : []));
      snapshot = decodeOwnershipSnapshot(reply);
    } catch {
      throw new OwnershipUncertain("snapshot");
    }
    const sample = { ...snapshot, started, ended: performance.now() };
    this.checkSockets();
    this.checkClock(sample);
    this.checkOrdered(proof?.ordered);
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
    proof?: StreamProof, claim?: AdmissionClaim, acquire?: { stream: string; proof: OrderedProof }): Promise<MutationReply> {
    if ((op === "admit") !== !!claim || (op === "admit" || op === "admissionBlock" || op === "quarantine") !== !!proof ||
        (op === "acquireOrdered" || op === "recoverAcquireOrdered") !== !!acquire) {
      throw new OwnershipUncertain("mutation");
    }
    await this.verify();
    await this.checkPermissions(root, proof);
    const keys = proof ? [root, proof.stream, ...(proof.ordered ? [proof.ordered.control] : [])] :
      acquire ? [root, acquire.stream, acquire.proof.control] : [root];
    const priorSlots = Array.from({ length: 9 }, (_, index) => prior.fields?.[index] ?? "");
    const args: Arg[] = [quota, prior.now, ...priorSlots, bootstrap, state, marker, owner,
      claim?.ref ?? "", claim?.bytes ?? ""];
    if (proof) args.push(proof.group, proof.consumer, proof.entry, proof.raw);
    if (proof?.ordered) args.push(proof.ordered.bytes);
    if (acquire) args.push(acquire.proof.bytes);
    if ([...keys, ...args].reduce<number>((sum, arg) => sum + (Buffer.isBuffer(arg) ? arg.length : Buffer.byteLength(String(arg))), 0)
        > MAX_ARGUMENT_BYTES) return "rejected";
    if (performance.now() - prior.started >= OWNERSHIP_SAMPLE_MS) return "rejected";

    this.checkSockets();
    this.checkOrdered(proof?.ordered ?? acquire?.proof);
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

    await this.confirmWrite();
    await this.verify();
    const current = await this.read(root, quota, true, op === "quarantine" ? undefined : proof);
    if (acquire) {
      this.checkOrdered(acquire.proof);
      const confirmed = op === "acquireOrdered" ? await this.writingSourceMatches(keys, acquire.proof.bytes) :
        await this.writer.call("EVAL", sourceScripts.control, keys.length, ...keys) === acquire.proof.bytes;
      if (!confirmed) throw new OwnershipUncertain("revalidation");
      this.checkOrdered(acquire.proof);
    }
    if (op === "quarantine" && proof?.ordered) {
      const retained = await this.writer.callBuffer("EVAL", sourceScripts.blockedRaw, keys.length, ...keys, proof.ordered.bytes, proof.entry);
      if (!Array.isArray(retained) || retained.length !== 1 || !Buffer.isBuffer(retained[0]) ||
          !retained[0].equals(proof.raw)) throw new OwnershipUncertain("revalidation");
    }
    const fields = current.fields;
    const extra = claim ? [claim.ref, claim.bytes, claim.index] : prior.fields?.slice(6) ?? [];
    if (!fields || (op === "quarantine" && !fields[0].equals(Buffer.from("3"))) || fields.length !== 6 + extra.length || !fields[1].equals(prior.fields?.[1] ?? bootstrap)
        || !fields[2].equals(state) || !fields[3].equals(Buffer.from(marker)) || readAuthorityTime(fields[4]) !== changedAt
        || !extra.every((field, index) => field.equals(fields[index + 6]))) {
      throw new OwnershipUncertain("revalidation");
    }
    return current;
  }
  private checkOrdered(proof?: OrderedProof): void {
    if (proof?.live && !proof.live()) throw new OwnershipUncertain("session");
  }

  private async confirmWrite(): Promise<void> {
    this.checkSockets();
    try {
      requireLocalFsync(await this.writer.call("WAITAOF", 1, 0, FSYNC_MS));
    } catch {
      throw new OwnershipUncertain("fsync");
    }
    this.checkSockets();
  }

  private async writingSourceMatches(keys: readonly string[], expected: string): Promise<boolean> {
    const current: unknown = await this.writer.call("EVAL", sourceScripts.eligible, keys.length, ...keys, expected);
    this.checkSockets();
    return current === 1;
  }

  async blockedRaw(keys: SourceKeys, expected: string, entry: RedisEntryId): Promise<Buffer> {
    this.checkSockets();
    const reply: unknown = await this.reader.callBuffer("EVAL", sourceScripts.blockedRaw, keys.length, ...keys, expected, entry);
    this.checkSockets();
    if (!Array.isArray(reply) || reply.length !== 1 || !Buffer.isBuffer(reply[0]) || reply[0].length > MAX_ADMISSION_BYTES) {
      throw new OwnershipUncertain("snapshot");
    }
    return reply[0];
  }

  async readSource(operation: "absent" | "control" | "inspect" | "time", keys: SourceKeys, expected = ""): Promise<unknown> {
    this.checkSockets();
    const reply: unknown = await this.reader.call("EVAL", sourceScripts[operation], keys.length, ...keys, expected);
    this.checkSockets();
    return reply;
  }

  async changeSource(operation: SourceMutation, keys: SourceKeys, expected: string, next: string,
    group: string, bootstrap: Buffer = Buffer.alloc(0), state: Buffer = Buffer.alloc(0)): Promise<boolean> {
    await this.verify();
    const [, stream, control] = keys;
    const mutation: Arg[] = operation === "initialize"
      ? ["XGROUP", "CREATE", stream, group, "0-0", "MKSTREAM"]
      : ["SET", control, next, operation === "reserve" ? "NX" : "XX"];
    await this.permissions([mutation, ["EVAL", "return 1", 3, ...keys], ["WAITAOF", 1, 0, FSYNC_MS]]);
    this.checkSockets();
    const result: unknown = await this.writer.call("EVAL", sourceScripts[operation], keys.length, ...keys,
      expected, next, bootstrap, state);
    this.checkSockets();
    if (result === "conflict") return false;
    if (result !== "OK") throw new OwnershipUncertain("mutation");
    await this.confirmWrite();
    await this.verify();
    const current = operation === "initialize" ? expected : next;
    const readback: unknown = await this.writer.call("EVAL", sourceScripts.control, keys.length, ...keys);
    if (readback !== current) throw new OwnershipUncertain("revalidation");
    if (operation === "initialize" || operation === "ready" || operation === "grant") {
      const inspection: unknown = await this.writer.call("EVAL", sourceScripts.inspect, keys.length, ...keys, current);
      // The producer cannot be handed this grant before the empty group is confirmed.
      if (!Array.isArray(inspection) || inspection.length !== 5 ||
          inspection[4] !== 0 || inspection.slice(0, 4).some((value) => value !== "")) {
        throw new OwnershipUncertain("revalidation");
      }
    }
    this.checkSockets();
    return true;
  }

  async orderedStep(operation: "oldest" | "fresh" | "reclaim" | "recoverPending", keys: SourceKeys, quota: number, prior: TimedSnapshot,
    proof: OrderedProof, group: string, consumer: string, cursor: RedisEntryId | "0-0"): Promise<ReaderResult> {
    if (!prior.fields) throw new OwnershipUncertain("snapshot");
    const [, stream] = keys;
    if (operation !== "oldest") {
      const mutation: Arg[] = operation === "fresh"
        ? ["XREADGROUP", "GROUP", group, consumer, "COUNT", 1, "STREAMS", stream, ">"]
        : ["XAUTOCLAIM", stream, group, consumer, 1000, cursor, "COUNT", 10];
      await this.permissions([mutation, ["EVAL", "return 1", 3, ...keys], ["WAITAOF", 1, 0, FSYNC_MS]]);
    }
    this.checkSockets();
    this.checkOrdered(proof);
    const args: Arg[] = [quota, prior.fields[2], proof.bytes, consumer];
    const reply: unknown = await this.writer.callBuffer("EVAL", orderedReaderScripts[operation],
      keys.length, ...keys, ...args, cursor);
    this.checkSockets();
    if (Buffer.isBuffer(reply)) {
      const status = reply.toString("utf8");
      if (status === "conflict" || status === "inactive" || status === "waiting" || status === "gap" || status === "age") return status;
      throw new OwnershipUncertain("mutation");
    }
    if (!Array.isArray(reply) || !Buffer.isBuffer(reply[0])) throw new OwnershipUncertain("mutation");
    const tag = reply[0].toString("utf8");
    if (operation === "oldest" && tag === "oldest" && reply.length === 3 && Buffer.isBuffer(reply[1])) {
      const id = parseRedisEntryId(reply[1].toString("ascii"));
      if (!id || !reply[1].equals(Buffer.from(id)) ||
          (reply[2] !== null && (!Buffer.isBuffer(reply[2]) || reply[2].length < 1 || reply[2].length > MAX_ADMISSION_BYTES))) {
        throw new OwnershipUncertain("snapshot");
      }
      return { kind: "oldest", row: { id, raw: reply[2] } };
    }

    let rows: OrderedRow[];
    let nextCursor: RedisEntryId | "0-0" = "0-0";
    if (operation === "fresh" && tag === "read" && reply.length === 3 && Buffer.isBuffer(reply[2])) {
      const delivery: unknown = reply[1];
      if (!Array.isArray(delivery) || delivery.length !== 1 || !Array.isArray(delivery[0]) ||
          delivery[0].length !== 2 || !Buffer.isBuffer(delivery[0][0]) || !delivery[0][0].equals(Buffer.from(stream)) ||
          !Array.isArray(delivery[0][1]) || delivery[0][1].length !== 1) throw new OwnershipUncertain("mutation");
      const row = orderedRow(delivery[0][1][0]);
      if (!reply[2].equals(Buffer.from(row.id))) throw new OwnershipUncertain("mutation");
      rows = [row];
    } else if ((operation === "reclaim" || operation === "recoverPending") && tag === "reclaimed" && reply.length === 2) {
      const scan: unknown = reply[1];
      if (!Array.isArray(scan) || scan.length !== 3 || !Buffer.isBuffer(scan[0]) || scan[0].length > 41 ||
          !Array.isArray(scan[1]) || scan[1].length > 10 || !Array.isArray(scan[2]) || scan[2].length > 100) {
        throw new OwnershipUncertain("mutation");
      }
      if (scan[2].length) {
        const ids: RedisEntryId[] = [];
        for (const bytes of scan[2]) {
          const id = Buffer.isBuffer(bytes) && bytes.length <= 41 && parseRedisEntryId(bytes.toString("ascii"));
          if (id && bytes.equals(Buffer.from(id))) ids.push(id);
        }
        this.deletedPending = Object.freeze(ids);
        throw new OwnershipUncertain("mutation");
      }
      const text = scan[0].toString("ascii");
      const next = text === "0-0" ? text : parseRedisEntryId(text);
      if (!next || !scan[0].equals(Buffer.from(next)) ||
          (next !== "0-0" && cursor !== "0-0" && compareRedisEntryIds(next, cursor) <= 0)) {
        throw new OwnershipUncertain("mutation");
      }
      nextCursor = next;
      rows = scan[1].map(orderedRow);
      if (rows.some(({ id }, index) => (index > 0 && compareRedisEntryIds(rows[index - 1].id, id) >= 0) ||
          (cursor !== "0-0" && compareRedisEntryIds(id, cursor) < 0) ||
          (nextCursor !== "0-0" && compareRedisEntryIds(id, nextCursor) >= 0))) {
        throw new OwnershipUncertain("mutation");
      }
    } else {
      throw new OwnershipUncertain("mutation");
    }
    await this.confirmWrite();
    await this.verify();
    const confirmed = await this.writer.call("EVAL", operation === "recoverPending" ? orderedReaderScripts.confirmRecovery : orderedReaderScripts.confirm, keys.length, ...keys,
      ...args, rows.length, ...rows.flatMap(({ id, raw }) => [id, raw ?? ""]));
    this.checkSockets();
    if (confirmed !== 1) throw new OwnershipUncertain("revalidation");
    this.checkOrdered(proof);
    return operation === "fresh" ? { kind: "delivered", row: rows[0] } : { kind: "scanned", cursor: nextCursor };
  }

}

export type { DurableOwnershipWriter };

/** Internal entry point. The authority supplies the credentialed client factory after approval. */
export function openDurableOwnershipWriter(url: string, target: IsolatedRedisTarget,
  createClient: () => Redis): Promise<DurableOwnershipWriter> {
  return DurableOwnershipWriter.open(url, target, createClient);
}
