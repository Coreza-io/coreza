import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { access, realpath, stat, statfs } from "node:fs/promises";
import type { Socket } from "node:net";
import type { TLSSocket } from "node:tls";
import Redis from "ioredis";
import { compareRedisEntryIds, parseRedisEntryId } from "../eventIdentity";
import type { RedisEntryId } from "../eventLedger";
import { orderDigest } from "../orderIdentity";
import { sourceScripts, type OrderedProof } from "./orderedSourceRecovery";
import { MAX_ADMISSION_BYTES, type AdmissionClaim } from "./admissionClaim";
import { FINANCIAL_ROOT, isFinancialCounter, type FinancialState } from "./orderIntentState";
import type { RecoveryGrant } from "./orderRecovery";
import {
  ADMISSION_LEASE_BUDGET_MS, ADMISSION_WORK_MS, CLOCK_TOLERANCE_MS, CONSUMPTION_MARGIN_MS, decodeOwnershipSnapshot, FSYNC_MS,
  changeOutcomeScript, decodeOutcomeSnapshot, outcomeBootstrapScript, readOutcomeOwnershipScript, readOutcomeSourceScript, reaffirmRenewalScript, readActiveRetentionScript, changeActiveRetentionScript,
  OWNERSHIP_QUEUE_MS, OWNERSHIP_SAMPLE_MS, type OutcomeOperation,
  ownershipScripts, orderedReaderScripts, readAdmissionStreamScript, readAuthorityTime, readConfirmedAdmissionScript,
  readOrderedAdmissionScript, readConfirmedOrderedAdmissionScript,
  readOwnershipScript, readFinancialScript, financialOrderScript, outcomeFinancialOrderScript, financialRecoveryScript, type OwnershipOperation, type OwnershipSnapshot,
} from "./ownershipTransitions";
import { encodeRecord } from "./recordBytes";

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
    inspectRedis(redis: Redis, expectedTarget: Pick<IsolatedRedisTarget, "dataDirectory" | "principal">): Promise<TargetReport>;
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
export type SourceKeys = readonly [root: string, stream: string, control: string] |
  readonly [root: string, stream: string, control: string, projection: string];
type OutcomeMutation = Readonly<{
  operation: OutcomeOperation; prior: TimedSnapshot; control: string; row: OrderedRow; consumer: string;
  group: string; owner: string; state: Buffer; ledger: Buffer; disposed: readonly Buffer[]; publicationIndex?: number;
  live?: () => boolean;
}>;
export type FinancialRecoveryScope = Readonly<{ keys: SourceKeys; group: string; consumer: string }>;
type SourceMutation = "reserve" | "projection" | "initialize" | "ready" | "grant" | "pause" | "retire" | "sealOutcome" | "renew" | "terminal";
type OrderedRow = Readonly<{ id: RedisEntryId; raw: Buffer | null }>;
export type RetentionRows = Readonly<{ phase: "pre" | "post"; disposed: number; rows: readonly Readonly<{ id: RedisEntryId; raw: Buffer }>[] }>;
type ReaderResult = "conflict" | "inactive" | "source_inactive" | "waiting" | "gap" | "age" |
  { kind: "oldest"; row: OrderedRow; sample: ClockSample } | { kind: "scanned"; cursor: RedisEntryId | "0-0"; sample: ClockSample } |
  { kind: "delivered"; row: OrderedRow; sample: ClockSample };

function orderedRow(value: unknown): OrderedRow {
  if (!Array.isArray(value) || value.length !== 2 || !Buffer.isBuffer(value[0]) || value[0].length > 41) {
    throw new OwnershipUncertain("mutation");
  }
  const id = parseRedisEntryId(value[0].toString("ascii"));
  const raw: unknown = value[1];
  if (!id || !value[0].equals(Buffer.from(id)) ||
      (raw !== null && (!Buffer.isBuffer(raw) || raw.length === 0 || raw.length > MAX_ADMISSION_BYTES))) {
    throw new OwnershipUncertain("mutation");
  }
  return { id, raw };
}

type StreamProof = StreamDelivery & Readonly<{ raw: Buffer; leaseExpiry?: number }>;

type Arg = string | Buffer | number;
export type Uncertainty = "session" | "snapshot" | "mutation" | "fsync" | "revalidation" | "journal";
export type TimedSnapshot = OwnershipSnapshot & { started: number; ended: number };
type ClockSample = Pick<TimedSnapshot, "now" | "started" | "ended">;
type FinancialFields = readonly [Buffer, Buffer, Buffer, Buffer, Buffer, Buffer];
export type FinancialSnapshot = ClockSample & { fields: FinancialFields | null };
export type FinancialRoot = Readonly<{ quota: number; anchor: string; schema: 1 | 2 }>;
type FinancialProofBase = Pick<StreamProof, "entry" | "raw" | "group" | "consumer"> & Readonly<{
  root: string;
  quota: number;
  prior: TimedSnapshot;
  ownerId: string;
  fence: string;
  revision: string;
  eventId: string;
  expiresAtMs: number;
}>;
export type OutcomeFinancialProof = FinancialProofBase & Readonly<{
  kind: "outcome";
  keys: SourceKeys;
  prior: TimedSnapshot & { fields: [Buffer, Buffer, Buffer, Buffer, Buffer, Buffer, Buffer] };
  control: string;
  projection: string;
  disposed: readonly Buffer[];
  graph: string;
  live: () => boolean;
  deadline: number;
}>;
export type FinancialProof = OutcomeFinancialProof | (FinancialProofBase & StreamProof & Readonly<{
  kind: "ordered";
  ordered: OrderedProof & Readonly<{ expiresAtMs: number; live: () => boolean }>;
}>);
export type FinancialChange = Readonly<{
  operation: "prepare" | "authorize" | "conflict" | "unknown";
  state: FinancialState;
  actionId: string;
  accountKey: string;
}>;
type FinancialReply = FinancialSnapshot | "conflict" | "rejected";
type MutationReply = "stale" | "conflict" | "rejected" | TimedSnapshot;
type Job = { run: () => Promise<void>; cancel: () => void; timer: ReturnType<typeof setTimeout> };
const MAX_QUEUED = 16;
const MAX_ARGUMENT_BYTES = 5 * 1024 * 1024;

function argumentsFit(keys: readonly string[], args: readonly Arg[], extraBytes = 0): boolean {
  return [...keys, ...args].reduce<number>((sum, arg) =>
    sum + (Buffer.isBuffer(arg) ? arg.length : Buffer.byteLength(String(arg))), extraBytes) <= MAX_ARGUMENT_BYTES;
}

export function financialSnapshotDigest(snapshot: FinancialSnapshot) {
  if (!snapshot.fields) throw new OwnershipUncertain("snapshot");
  return orderDigest(encodeRecord(snapshot.fields.map((field) => field.toString("base64"))));
}

function destructiveKeyCommands(key: string): Arg[][] {
  return [["DEL", key], ["UNLINK", key], ["EXPIRE", key, 1], ["PEXPIRE", key, 1], ["EXPIREAT", key, 1],
    ["PEXPIREAT", key, 1], ["PERSIST", key], ["RESTORE", key, 0, "probe", "REPLACE"], ["RENAME", key, key],
    ["RENAMENX", key, key], ["COPY", key, key, "REPLACE"], ["MOVE", key, 0]];
}

function hashExpiryCommands(key: string): Arg[][] {
  return [["HPERSIST", key, "FIELDS", 1, "state"], ["HEXPIRE", key, 1, "FIELDS", 1, "state"],
    ["HPEXPIRE", key, 1, "FIELDS", 1, "state"], ["HEXPIREAT", key, 1, "FIELDS", 1, "state"],
    ["HPEXPIREAT", key, 1, "FIELDS", 1, "state"]];
}

function hashWriteCommands(key: string): Arg[][] {
  return [["HSET", key, "state", "probe"], ["HMSET", key, "state", "probe"], ["HSETNX", key, "state", "probe"],
    ["HINCRBY", key, "revision", 1], ["HINCRBYFLOAT", key, "revision", 1]];
}

function sourceWriteDenials(scope: FinancialRecoveryScope): Arg[][] {
  const { keys, group, consumer } = scope;
  const [activation, stream, control] = keys;
  return [...keys.flatMap(destructiveKeyCommands), ...hashExpiryCommands(activation), ...hashWriteCommands(activation),
    ["HDEL", activation, "state"],
    ["SET", control, "probe"], ["MSET", control, "probe"], ["MSETNX", control, "probe"], ["SETNX", control, "probe"],
    ["SETEX", control, 1, "probe"], ["PSETEX", control, 1, "probe"], ["GETSET", control, "probe"], ["GETDEL", control],
    ["GETEX", control, "PERSIST"], ["APPEND", control, "probe"], ["SETRANGE", control, 0, "probe"],
    ["XADD", stream, "*", "data", "probe"], ["XTRIM", stream, "MINID", "1-0"], ["XDEL", stream, "1-0"],
    ["XACK", stream, group, "1-0"], ["XSETID", stream, "1-0"], ["XGROUP", "CREATE", stream, group, "0-0", "MKSTREAM"],
    ["XGROUP", "SETID", stream, group, "0-0"], ["XGROUP", "DESTROY", stream, group],
    ["XGROUP", "DELCONSUMER", stream, group, consumer], ["XGROUP", "CREATECONSUMER", stream, group, consumer],
    ["XREADGROUP", "GROUP", group, consumer, "STREAMS", stream, ">"],
    ["XAUTOCLAIM", stream, group, consumer, 1000, "0-0"], ["XCLAIM", stream, group, consumer, 1000, "1-0"]];
}

function financialSourceDenials(scope: FinancialRecoveryScope): Arg[][] {
  const { keys: [activation, stream, control, projection], group } = scope;
  return [...sourceWriteDenials(scope),
    ["HGET", activation, "state"], ["HMGET", activation, "state"], ["HGETALL", activation],
    ["HSCAN", activation, "0"], ["HLEN", activation], ["HSTRLEN", activation, "state"],
    ["GET", control], ["MGET", control], ["STRLEN", control],
    ...(projection ? [["GET", projection], ["MGET", projection], ["STRLEN", projection], ["SET", projection, "probe"],
      ["MSET", projection, "probe"], ["MSETNX", projection, "probe"], ["SETNX", projection, "probe"],
      ["SETEX", projection, 1, "probe"], ["PSETEX", projection, 1, "probe"], ["GETSET", projection, "probe"],
      ["GETDEL", projection], ["GETEX", projection, "PERSIST"], ["APPEND", projection, "probe"], ["SETRANGE", projection, 0, "probe"]] : []), ["XREAD", "STREAMS", stream, "0-0"],
    ["XRANGE", stream, "-", "+", "COUNT", 1], ["XREVRANGE", stream, "+", "-", "COUNT", 1], ["XLEN", stream],
    ["XPENDING", stream, group], ["XINFO", "STREAM", stream], ["XINFO", "GROUPS", stream], ["XINFO", "CONSUMERS", stream, group]];
}

export function conservativeAuthorityTime(prior: ClockSample, current: ClockSample): number {
  const elapsed = performance.now() + CLOCK_TOLERANCE_MS;
  return Math.max(prior.now + elapsed - prior.started, current.now + elapsed - current.started);
}

function outcomeWriteCutoff(sample: ClockSample, deadline: number): number {
  return Math.floor(sample.now + deadline - sample.ended - CLOCK_TOLERANCE_MS);
}

export class OwnershipUncertain extends Error {
  constructor(readonly reason: Uncertainty) {
    super("Isolated Redis ownership is uncertain");
  }
}

function orderedAuthorityTime(bytes: Buffer): number {
  try {
    return readAuthorityTime(bytes);
  } catch {
    throw new OwnershipUncertain("revalidation");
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
  private inFlight: Promise<void> | undefined;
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
    createClient: () => Redis, signal?: AbortSignal): Promise<DurableOwnershipWriter> {
    const target = { ...approved };
    try {
      const endpoint = new URL(url);
      if (endpoint.hostname !== "127.0.0.1" || Number(endpoint.port) < 1024 || endpoint.port === "6379" ||
          !endpoint.password || !Number.isSafeInteger(target.memoryBudgetBytes) || target.memoryBudgetBytes < 1 ||
          !Number.isSafeInteger(target.diskReserveBytes) || target.diskReserveBytes < target.memoryBudgetBytes ||
          !target.principal.length || target.principal.length > 128) {
        throw new OwnershipUncertain("session");
      }
      signal?.throwIfAborted();
      await verifyLocalTarget(target);
      signal?.throwIfAborted();
      const writer = createClient();
      let reader: Redis | undefined;
      const cancel = () => {
        writer.disconnect();
        reader?.disconnect();
      };
      signal?.addEventListener("abort", cancel, { once: true });
      writer.on("error", () => {});
      try {
        reader = createClient();
        reader.on("error", () => {});
        await Promise.all([writer.connect(), reader.connect()]);
        const writerSocket = physicalSocket(writer);
        const readerSocket = physicalSocket(reader);
        const session = new DurableOwnershipWriter(writer, reader, writerSocket, readerSocket, target);
        await session.verify();
        signal?.throwIfAborted();
        if (await verifyAuthenticationRequired(Redis, {
          address: "127.0.0.1", port: Number(endpoint.port), socket: writerSocket,
        }, writer.options.tls) !== "verified") throw new OwnershipUncertain("session");
        signal?.throwIfAborted();
        session.checkSockets();
        return session;
      } catch {
        cancel();
        throw new OwnershipUncertain("session");
      } finally {
        signal?.removeEventListener("abort", cancel);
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

  run<T>(work: (deadline: number) => Promise<T>, rejected: T, uncertain: T, workMs?: number,
    outerDeadline = Infinity): Promise<T> {
    if (this.failure) return Promise.resolve(uncertain);
    if (this.jobs.length >= MAX_QUEUED) return Promise.resolve(rejected);
    return new Promise((resolve) => {
      const expiresAt = Math.min(outerDeadline, performance.now() + OWNERSHIP_QUEUE_MS);
      const job: Job = {
        timer: setTimeout(() => {
          const index = this.jobs.indexOf(job);
          if (index >= 0) {
            this.jobs.splice(index, 1);
            resolve(rejected);
          }
        }, Math.max(0, expiresAt - performance.now())),
        cancel: () => { clearTimeout(job.timer); resolve(uncertain); },
        run: async () => {
          clearTimeout(job.timer);
          if (performance.now() >= expiresAt) {
            resolve(rejected);
            return;
          }
          const deadline = Math.min(outerDeadline, workMs === undefined ? Infinity : performance.now() + workMs);
          const timeout = deadline === Infinity ? undefined : setTimeout(() => {
            this.latch("session");
            resolve(uncertain);
          }, Math.max(0, deadline - performance.now()));
          try {
            const result = await work(deadline);
            if (performance.now() >= deadline) throw new OwnershipUncertain("session");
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
    this.inFlight = job.run().finally(() => {
      this.inFlight = undefined;
      this.advance();
    });
  }

  async closeAndDrain(): Promise<void> {
    this.close();
    await this.inFlight;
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
      inspectRedis(this.writer, target),
      inspectRedis(this.reader, target),
    ] as const);
    await access(target.dataDirectory, constants.W_OK);
    const processDirectory = await stat(serverDirectory);
    if (!directory.isDirectory() || directory.uid !== process.getuid?.() || (directory.mode & 0o077) ||
        processDirectory.dev !== directory.dev || processDirectory.ino !== directory.ino ||
        space.bavail * space.bsize < BigInt(target.diskReserveBytes)) throw new OwnershipUncertain("session");
    for (const audit of sessions) {
      if (!audit.durabilityCandidate || !audit.credentialsConfigured || audit.runId !== target.runId ||
          audit.processId !== String(target.processId) || audit.version !== target.version ||
          audit.selectedDb !== target.database || audit.capabilities.eval !== true || audit.capabilities.waitaof !== true ||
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

  async checkOrderedRole(role: "initialization" | "control" | "runner" | "inspection" | "outcomeRunner" | "outcomeAck" | "outcomeReporting" | "outcomeRetention", keys: SourceKeys, group: string,
    consumer = "fixture"): Promise<void> {
    const [root, stream, control, projection] = keys;
    const required: Arg[][] = [["EVAL", "return 1", keys.length, ...keys], ["GET", control], ["XINFO", "GROUPS", stream]];
    const projectionDenied: Arg[][] = projection ? [
      ...destructiveKeyCommands(projection), ["MSET", projection, "probe"], ["MSETNX", projection, "probe"],
      ["SETNX", projection, "probe"], ["SETEX", projection, 1, "probe"], ["PSETEX", projection, 1, "probe"],
      ["GETSET", projection, "probe"], ["GETDEL", projection], ["GETEX", projection, "PERSIST"],
      ["APPEND", projection, "probe"], ["SETRANGE", projection, 0, "probe"],
      ...(role === "initialization" || role === "outcomeRetention" ? [] : [["SET", projection, "probe"]]),
    ] : [];
    if (projection) {
      required.push(["GET", projection], ["TYPE", projection], ["PTTL", projection], ["STRLEN", projection],
        ["TYPE", stream], ["PTTL", stream], ["XINFO", "STREAM", stream], ["XINFO", "CONSUMERS", stream, group],
        ["XPENDING", stream, group], ["XPENDING", stream, group, "-", "+", 1], ["XRANGE", stream, "-", "+", "COUNT", 1],
        ["HMGET", root, "ledger"], ["HSTRLEN", root, "ledger"], ["HLEN", root], ["TIME"]);
      if (role === "initialization" || role === "outcomeRetention") required.push(["SET", projection, "probe"]);
    }
    if (role === "inspection" || role === "outcomeAck" || role === "outcomeReporting" || role === "outcomeRunner" || role === "outcomeRetention") {
      if (role !== "inspection") required.push(["HSET", root, "state", "probe"], ["WAITAOF", 1, 0, FSYNC_MS]);
      if (role === "outcomeAck") required.push(["XACK", stream, group, "1-0"]);
      if (role === "outcomeRetention") required.push(["XTRIM", stream, "MINID", "=", "1-0"]);
      if (role === "outcomeRunner") required.push(["XREADGROUP", "GROUP", group, consumer, "COUNT", 1, "STREAMS", stream, ">"]);
      await this.permissions([...required, ...keys.flatMap(key => [["TYPE", key], ["PTTL", key]]), ["STRLEN", control],
        ["HPTTL", root, "FIELDS", 1, "ledger"], ["HMGET", root, "ledger"],
        ["HSTRLEN", root, "ledger"], ["HLEN", root], ["TIME"], ["XINFO", "STREAM", stream],
        ["XINFO", "CONSUMERS", stream, group], ["XPENDING", stream, group], ["XRANGE", stream, "-", "+", "COUNT", 1]]);
      const denied = sourceWriteDenials({ keys, group, consumer }).filter(([command]) =>
        (command !== "HSET" || role === "inspection") && (command !== "XACK" || role !== "outcomeAck") &&
        (command !== "XREADGROUP" || role !== "outcomeRunner") && (command !== "XTRIM" || role !== "outcomeRetention"));
      await this.deniedPermissions([...denied, ...projectionDenied, ["FLUSHDB"], ["FLUSHALL"], ["SWAPDB", 0, 1]]);
      return;
    }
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
    await this.permissions(required);
    await this.deniedPermissions([...denied, ...projectionDenied]);
  }

  private async deniedPermissions(denied: Arg[][]): Promise<void> {
    const checks = this.writer.pipeline();
    for (const args of denied) checks.call("ACL", "DRYRUN", this.target.principal, ...args);
    const replies = await checks.exec();
    // Redis ACL DRYRUN returns the verbose permission denial as a bulk string.
    // Errors such as a missing principal or unknown command are failed probes.
    const prefix = `User ${this.target.principal} has no permissions to `;
    if (!replies || replies.length !== denied.length || replies.some(([error, reply]) =>
      error || typeof reply !== "string" || !reply.startsWith(prefix) ||
      !/^(?:run the '[^\r\n]+' command|access the '[^\r\n]+' key)$/.test(reply.slice(prefix.length)))) {
      throw new OwnershipUncertain("session");
    }
    this.checkSockets();
  }

  async checkFinancialRole(financial: FinancialRoot, sourceKeys?: SourceKeys, writing = false,
    recoveryScope?: FinancialRecoveryScope): Promise<void> {
    const keys = [...(recoveryScope ? [] : sourceKeys ?? []), FINANCIAL_ROOT];
    const operations: Arg[][] = [["EVAL", "return 1", keys.length, ...keys], ["TYPE", FINANCIAL_ROOT], ["PTTL", FINANCIAL_ROOT],
      ["HLEN", FINANCIAL_ROOT], ["HSTRLEN", FINANCIAL_ROOT, "state"], ["HMGET", FINANCIAL_ROOT, "state"],
      ["HPTTL", FINANCIAL_ROOT, "FIELDS", 1, "state"], ["TIME"]];
    if (writing) operations.push(["HSET", FINANCIAL_ROOT, "anchor", financial.anchor], ["WAITAOF", 1, 0, FSYNC_MS]);
    await this.permissions(operations);
    const denied: Arg[][] = [...destructiveKeyCommands(FINANCIAL_ROOT), ...hashExpiryCommands(FINANCIAL_ROOT),
      ["SET", FINANCIAL_ROOT, "probe"], ["MSET", FINANCIAL_ROOT, "probe"], ["HDEL", FINANCIAL_ROOT, "state"],
      ["FLUSHDB"], ["FLUSHALL"], ["SWAPDB", 0, 1]];
    if (!writing) denied.push(...hashWriteCommands(FINANCIAL_ROOT));
    if (recoveryScope) denied.push(...financialSourceDenials(recoveryScope));
    await this.deniedPermissions(denied);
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

  async read(root: string, quota: number, writingConnection = false, proof?: StreamProof, outcome = false): Promise<TimedSnapshot> {
    this.checkSockets();
    const started = performance.now();
    const client = writingConnection ? this.writer : this.reader;
    this.checkOrdered(proof?.ordered);
    let snapshot: OwnershipSnapshot;
    try {
      const ordered = proof?.ordered;
      const keys = proof ? [root, proof.stream, ...(ordered ? [ordered.control] : [])] : [root];
      if (outcome && proof) throw new OwnershipUncertain("snapshot");
      const script = outcome ? readOutcomeOwnershipScript :
        proof ? (ordered ? readConfirmedOrderedAdmissionScript : readConfirmedAdmissionScript) : readOwnershipScript;
      const reply: unknown = await client.callBuffer("EVAL", script, keys.length, ...keys, quota,
        ...(proof ? [proof.group, proof.consumer, proof.entry, proof.raw] : []), ...(ordered ? [ordered.bytes] : []));
      snapshot = outcome ? decodeOutcomeSnapshot(reply, root, quota) : decodeOwnershipSnapshot(reply);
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
    const current = await this.read(root, quota, true, undefined, expected.fields?.length === 7);
    if (!sameSnapshotFields(expected, current)) {
      throw new OwnershipUncertain("revalidation");
    }
  }

  async bootstrapOutcome(root: string, quota: number, bootstrap: Buffer, deadline: number, reaffirm = false): Promise<MutationReply> {
    await this.verify();
    await this.checkPermissions(root);
    await this.permissions([["HPTTL", root, "FIELDS", 1, "ledger"]]);
    const prior = await this.read(root, quota, true, undefined, true);
    if (reaffirm ? !prior.fields : !!prior.fields) return "conflict";
    const cutoff = outcomeWriteCutoff(prior, deadline);
    const args = [quota, prior.now, cutoff, bootstrap, ...(prior.fields ?? [])];
    if (!Number.isSafeInteger(cutoff) || cutoff <= prior.now || performance.now() >= deadline ||
        !argumentsFit([root], args) || performance.now() - prior.started >= OWNERSHIP_SAMPLE_MS) {
      return "rejected";
    }
    this.checkSockets();
    const started = performance.now();
    const reply: unknown = await this.writer.call("EVAL", outcomeBootstrapScript, 1, root, ...args);
    const ended = performance.now();
    this.checkSockets();
    if (reply === "rejected") return reply;
    if (typeof reply !== "string" || reply.length > 16) throw new OwnershipUncertain("mutation");
    const now = readAuthorityTime(Buffer.from(reply));
    this.checkClock({ now, started, ended }, prior);
    await this.confirmWrite();
    await this.verify();
    const current = await this.read(root, quota, true, undefined, true);
    if (!current.fields?.[1].equals(bootstrap) || readAuthorityTime(current.fields[4]) !== now) {
      throw new OwnershipUncertain("revalidation");
    }
    return current;
  }

  async readOutcomeSource(keys: SourceKeys, quota: number, control: string, writingConnection = false,
    trimRows?: readonly Buffer[]) {
    const args = [quota, control, ...(trimRows ?? [])];
    if (!argumentsFit(keys, args)) return null;
    this.checkSockets();
    const started = performance.now();
    const client = writingConnection ? this.writer : this.reader;
    const reply: unknown = await client.callBuffer("EVAL", readOutcomeSourceScript, keys.length, ...keys, ...args);
    this.checkSockets();
    if (reply === null) return null;
    if (!Array.isArray(reply) || reply.length !== 5 || !reply.every(Buffer.isBuffer)) throw new OwnershipUncertain("snapshot");
    const [clock, id, raw, count, rows] = reply as Buffer[];
    if (count.length !== 1 || !/^[01]$/.test(count.toString("ascii")) || rows.length > 3 ||
        !/^\d{1,3}$/.test(rows.toString("ascii"))) return null;
    const sample = { now: orderedAuthorityTime(clock), started, ended: performance.now() };
    this.checkClock(sample);
    return { sample, pending: count[0] === 49, row: id.length ? orderedRow([id, raw.length ? raw : null]) : null, count: Number(rows.toString("ascii")) };
  }

  async readActiveRetention(keys: SourceKeys, quota: number, control: string, projections: readonly [string, string, string],
    writingConnection = false): Promise<RetentionRows | null> {
    if (keys.length !== 4 || !argumentsFit(keys, [quota, control, ...projections])) return null;
    this.checkSockets();
    const client = writingConnection ? this.writer : this.reader;
    const reply: unknown = await client.callBuffer("EVAL", readActiveRetentionScript, keys.length, ...keys, quota, control, ...projections);
    this.checkSockets();
    if (!Array.isArray(reply) || reply.length < 4 || reply.length > 258 || reply.length % 2 || !reply.every(Buffer.isBuffer)) return null;
    const phase = reply[0].toString(), count = reply[1].toString();
    if ((phase !== "pre" && phase !== "post") || !/^(0|[1-9][0-9]{0,2})$/.test(count)) return null;
    const rows = [];
    for (let i = 2; i < reply.length; i += 2) {
      const row = orderedRow([reply[i], reply[i+1]]);
      if (!row.raw || (rows.length && compareRedisEntryIds(rows[rows.length - 1].id, row.id) >= 0)) return null;
      rows.push({ id: row.id, raw: row.raw });
    }
    const disposed = Number(count);
    return disposed <= rows.length ? { phase, disposed, rows } : null;
  }

  async changeActiveRetention(keys: SourceKeys, quota: number, prior: TimedSnapshot, operation: "prepare" | "apply" | "release",
    control: string, projections: readonly [string, string, string], state: Buffer, ledger: Buffer,
    batch: number, boundary: RedisEntryId, inventory: RetentionRows, deadline: number, live: () => boolean,
    recovery = false): Promise<TimedSnapshot | null> {
    if (keys.length !== 4 || prior.fields?.length !== 7) return null;
    await this.verify();
    const cutoff = outcomeWriteCutoff(prior, deadline);
    const args: Arg[] = [quota, ...prior.fields, operation, control, ...projections, state, ledger, cutoff, prior.now,
      batch, boundary, inventory.phase, inventory.disposed, recovery ? "recovery" : "live",
      ...inventory.rows.flatMap(row => [row.id, row.raw])];
    if (cutoff <= prior.now || !argumentsFit(keys, args)) return null;
    await this.permissions([["EVAL", "return 1", keys.length, ...keys],
      ["HSET", keys[0], "state", "probe", "ledger", "probe", "clockMs", "1", "usedBytes", "1"],
      ["SET", keys[3], operation === "release" ? projections[2] : projections[1], "XX"],
      ["XTRIM", keys[1], "MINID", "=", boundary], ["WAITAOF", 1, 0, FSYNC_MS]]);
    if (!live() || performance.now() + FSYNC_MS + CLOCK_TOLERANCE_MS >= deadline) return null;
    this.checkSockets();
    const reply: unknown = await this.writer.call("EVAL", changeActiveRetentionScript, keys.length, ...keys, ...args);
    this.checkSockets();
    if (reply === "conflict") return null;
    if (typeof reply !== "string" || !/^[1-9][0-9]{0,15}$/.test(reply) || Number(reply) <= Number(prior.fields[4].toString()))
      throw new OwnershipUncertain("mutation");
    await this.confirmWrite();
    await this.verify();
    const current = await this.read(keys[0], quota, true, undefined, true);
    const actual = await this.writer.call("EVAL", sourceScripts.projectionRead, keys.length, ...keys);
    const rows = await this.readActiveRetention(keys, quota, control, projections, true);
    const drop = operation === "apply" && inventory.phase === "pre" ? batch : 0;
    const expected = inventory.rows.slice(drop);
    if (!current.fields || current.fields[4].toString() !== reply || !current.fields[1].equals(prior.fields[1]) ||
        !current.fields[2].equals(state) || !current.fields[6].equals(ledger) ||
        actual !== (operation === "release" ? projections[2] : projections[1]) || !rows ||
        rows.phase !== (operation === "prepare" ? "pre" : "post") || rows.disposed !== inventory.disposed - drop ||
        rows.rows.length !== expected.length || rows.rows.some((row, i) => row.id !== expected[i].id || !row.raw.equals(expected[i].raw)) ||
        !live() || performance.now() >= deadline) throw new OwnershipUncertain("revalidation");
    this.checkSockets();
    return current;
  }

  async changeOutcome(keys: SourceKeys, quota: number, change: OutcomeMutation, deadline: number,
    downstreamMs = 0): Promise<MutationReply> {
    if (change.prior.fields?.length !== 7 || !change.row.raw) return "rejected";
    const [root, stream, control] = keys;
    const { operation, consumer, group } = change;
    await this.verify();
    const commands: Arg[][] = [["EVAL", "return 1", keys.length, ...keys], ["HMGET", root, "state"], ["HLEN", root],
      ["HSTRLEN", root, "ledger"], ["HPTTL", root, "FIELDS", 1, "ledger"], ["HSET", root, "state", "probe"],
      ["WAITAOF", 1, 0, FSYNC_MS], ["TIME"], ["GET", control], ["STRLEN", control],
      ...keys.flatMap(key => [["TYPE", key], ["PTTL", key]]), ["XRANGE", stream, "-", "+", "COUNT", 1],
      ["XINFO", "STREAM", stream], ["XINFO", "GROUPS", stream], ["XINFO", "CONSUMERS", stream, group],
      ["XPENDING", stream, group], ["XPENDING", stream, group, "-", "+", 1]];
    if (operation === "admit") commands.push(["XREADGROUP", "GROUP", group, consumer, "COUNT", 1, "STREAMS", stream, ">"]);
    if (operation === "ack") commands.push(["XACK", stream, group, change.row.id]);
    if (operation === "trim") commands.push(["XTRIM", stream, "MINID", "=", change.row.id]);
    await this.permissions(commands);
    if (performance.now() + FSYNC_MS + CLOCK_TOLERANCE_MS + downstreamMs >= deadline) return "rejected";
    // Read TIME on the qualified writer after preverification; the earlier root is CAS evidence only.
    this.checkSockets();
    const started = performance.now();
    const time: unknown = await this.writer.callBuffer("TIME");
    if (!Array.isArray(time) || time.length !== 2 || !time.every(Buffer.isBuffer)) throw new OwnershipUncertain("snapshot");
    const [seconds, micros] = (time as Buffer[]).map(bytes => bytes.toString("ascii"));
    if (!/^[1-9][0-9]{0,12}$/.test(seconds) || !/^[0-9]{1,6}$/.test(micros)) throw new OwnershipUncertain("snapshot");
    const now = Number(seconds) * 1000 + Math.floor(Number(micros) / 1000);
    const sample = { now, started, ended: performance.now() };
    if (!Number.isSafeInteger(now) || now < 1) throw new OwnershipUncertain("snapshot");
    this.checkClock(sample, change.prior);
    const cutoff = outcomeWriteCutoff(sample, deadline);
    const margin = FSYNC_MS + CLOCK_TOLERANCE_MS + downstreamMs;
    const args: Arg[] = [quota, ...change.prior.fields, operation, change.control, change.row.id, change.row.raw,
      consumer, change.owner, change.state, change.ledger, cutoff, now, margin,
      change.publicationIndex ?? "", ...change.disposed];
    if (!argumentsFit(keys, args) || (change.live && !change.live()) ||
        performance.now() + margin >= deadline || cutoff <= now + margin) return "rejected";
    this.checkSockets();
    const sentAt = performance.now();
    const changed: unknown = await this.writer.call("EVAL", changeOutcomeScript, keys.length, ...keys, ...args);
    this.checkSockets();
    if (changed === "conflict" || changed === "rejected") return changed;
    if (typeof changed !== "string" || changed.length > 16) throw new OwnershipUncertain("mutation");
    const changedAt = readAuthorityTime(Buffer.from(changed));
    this.checkClock({ now: changedAt, started: sentAt, ended: performance.now() }, sample);
    await this.confirmWrite();
    await this.verify();
    const current = await this.read(root, quota, true, undefined, true);
    const coverage = await this.readOutcomeSource(keys, quota, change.control, true,
      operation === "trimIntent" || operation === "trim" ? change.disposed : undefined);
    if (!current.fields || !current.fields[1].equals(change.prior.fields[1]) || !current.fields[2].equals(change.state) ||
        !current.fields[6].equals(change.ledger) || readAuthorityTime(current.fields[4]) !== changedAt || !coverage ||
        ((operation === "admit" || operation === "commit" || operation === "commitClosed" || operation === "reaffirmClosed" || operation === "reaffirm" ||
          operation === "orphan" || operation === "confirmOrphanOutcome") && (!coverage.pending ||
          coverage.row?.id !== change.row.id || !coverage.row.raw?.equals(change.row.raw))) ||
        (operation === "ack" && (coverage.pending || coverage.row?.id === change.row.id)) ||
        (change.live && !change.live()) || performance.now() + downstreamMs >= deadline ||
        conservativeAuthorityTime(change.prior, coverage.sample) >= cutoff - downstreamMs)
      throw new OwnershipUncertain("revalidation");
    return current;
  }

  private decodeFinancialReply(reply: unknown, root: FinancialRoot, started: number, ended: number): FinancialSnapshot {
    if (!Array.isArray(reply) || (reply.length !== 1 && reply.length !== 7) || !reply.every(Buffer.isBuffer)) {
      throw new OwnershipUncertain("snapshot");
    }
    const [time, schema, anchor, state, revision, writtenAt, usedBytes] = reply as Buffer[];
    const now = readAuthorityTime(time);
    const sample = { now, started, ended };
    this.checkClock(sample);
    if (reply.length === 1) return { ...sample, fields: null };
    if (!schema.equals(Buffer.from(String(root.schema))) || !anchor.equals(Buffer.from(root.anchor)) || state.length > root.quota ||
        !isFinancialCounter(revision.toString("ascii")) || !revision.equals(Buffer.from(revision.toString("ascii"))) ||
        readAuthorityTime(writtenAt) > now || usedBytes.length > 6 ||
        !usedBytes.equals(Buffer.from(String(Buffer.byteLength(FINANCIAL_ROOT) + 47 +
          schema.length + anchor.length + state.length + revision.length + writtenAt.length)))) {
      throw new OwnershipUncertain("snapshot");
    }
    return { ...sample, fields: [schema, anchor, state, revision, writtenAt, usedBytes] };
  }

  async readFinancial(root: FinancialRoot, writingConnection = false): Promise<FinancialSnapshot> {
    this.checkSockets();
    const started = performance.now();
    const client = writingConnection ? this.writer : this.reader;
    const reply: unknown = await client.callBuffer("EVAL", readFinancialScript, 1, FINANCIAL_ROOT, 0, root.quota, root.anchor, root.schema);
    const ended = performance.now();
    this.checkSockets();
    return this.decodeFinancialReply(reply, root, started, ended);
  }

  private financialArguments(root: FinancialRoot, prior: FinancialSnapshot, proof: FinancialProof | undefined,
    margin: number, state?: Buffer, change?: FinancialChange, deadline = Infinity, closure?: Readonly<{ state: Buffer; ledger: Buffer; actionId: string; preparedAbort?: true }>) {
    const sample = proof?.prior ?? prior;
    const financialFields = prior.fields?.slice(2) ?? ["", "", "", ""];
    const prefix: Arg[] = [proof?.quota ?? 0, root.quota, root.anchor, sample.now];
    const operation = change?.operation ?? (state ? "initialize" : "check");
    const candidate = closure ? [closure.preparedAbort ? "closePreparedAbort" : "closeNoEffect", closure.ledger, closure.state, closure.actionId, ""] :
      [operation, state ?? "", change?.state.revision ?? (state ? "1" : ""), change?.actionId ?? "", change?.accountKey ?? ""];
    if (proof?.kind === "outcome") {
      const [activation, stream, control, projection] = proof.keys;
      // The phase deadline stops the current write. Only the wider effect deadline
      // must leave the full work and permit-consumption allowance available.
      const cutoff = Math.min(outcomeWriteCutoff(sample, deadline), outcomeWriteCutoff(sample, proof.deadline) - margin);
      return { keys: [activation, stream, control, FINANCIAL_ROOT, ...(projection ? [projection] : [])],
        script: outcomeFinancialOrderScript, sample,
        args: [...prefix, ...proof.prior.fields, proof.control, proof.group, proof.consumer, proof.entry,
          proof.raw, proof.raw.toString("base64"), proof.ownerId, proof.fence, proof.revision, proof.eventId, proof.graph,
          ...financialFields, proof.projection, cutoff, ...candidate, margin, ...proof.disposed, root.schema] };
    }
    return { keys: proof ? [proof.root, proof.stream, proof.ordered.control, FINANCIAL_ROOT] : [FINANCIAL_ROOT],
      script: financialOrderScript, sample,
      args: [...prefix, ...Array.from({ length: 9 }, (_, index) => proof?.prior.fields?.[index] ?? ""),
        proof?.group ?? "", proof?.consumer ?? "", proof?.entry ?? "", proof?.raw ?? "", proof?.ordered.bytes ?? "",
        proof?.ownerId ?? "", proof?.fence ?? "", proof?.revision ?? "", proof?.eventId ?? "", ...financialFields,
        ...candidate, change && proof ? proof.root : "", change ? sample.now : "", margin, root.schema] };
  }

  private financialLive(proof: FinancialProof, now: ClockSample, margin = 0): boolean {
    const live = proof.kind === "outcome" ? proof.live() && performance.now() + margin < proof.deadline : proof.ordered.live();
    return live && conservativeAuthorityTime(proof.prior, now) + margin < proof.expiresAtMs;
  }

  async checkFinancial(root: FinancialRoot, expected: FinancialSnapshot, proof: FinancialProof,
    margin = 0, deadline = Infinity): Promise<FinancialReply> {
    const { keys, args, script } = this.financialArguments(root, expected, proof, margin, undefined, undefined, deadline);
    if (!argumentsFit(keys, args) || performance.now() >= deadline ||
        !this.financialLive(proof, proof.prior, margin)) return "rejected";
    this.checkSockets();
    const started = performance.now();
    const reply: unknown = await this.writer.callBuffer("EVAL", script, keys.length, ...keys, ...args);
    const ended = performance.now();
    this.checkSockets();
    if (Buffer.isBuffer(reply) && reply.equals(Buffer.from("conflict"))) return "conflict";
    if (Buffer.isBuffer(reply) && reply.equals(Buffer.from("rejected"))) return "rejected";
    const current = this.decodeFinancialReply(reply, root, started, ended);
    if (!expected.fields || !current.fields?.every((field, i) => field.equals(expected.fields![i]))) {
      throw new OwnershipUncertain("revalidation");
    }
    return performance.now() < deadline && this.financialLive(proof, current, margin) ? current : "rejected";
  }

  async closeOutcomeWithoutOrder(root: FinancialRoot, expected: FinancialSnapshot, proof: OutcomeFinancialProof,
    closure: Readonly<{ state: Buffer; ledger: Buffer; actionId: string; preparedAbort?: true }>, deadline: number): Promise<MutationReply> {
    if (!expected.fields) throw new OwnershipUncertain("snapshot");
    const margin = FSYNC_MS + CLOCK_TOLERANCE_MS;
    const { keys, args, script, sample } = this.financialArguments(root, expected, proof, margin, undefined, undefined, deadline, closure);
    if (!argumentsFit(keys, args)) return "rejected";
    await this.verify();
    await this.checkFinancialRole(root, proof.keys, true);
    if (performance.now() >= deadline || !this.financialLive(proof, sample, margin)) return "rejected";
    this.checkSockets();
    const reply: unknown = await this.writer.call("EVAL", script, keys.length, ...keys, ...args);
    this.checkSockets();
    if (reply === "conflict" || reply === "rejected") return reply;
    if (typeof reply !== "string" || reply.length > 16) throw new OwnershipUncertain("mutation");
    await this.confirmWrite();
    await this.verify();
    const current = await this.read(proof.root, proof.quota, true, undefined, true);
    if (current.fields?.length !== 7 || !current.fields[1].equals(proof.prior.fields[1]) ||
        !current.fields[2].equals(closure.state) || !current.fields[6].equals(closure.ledger) ||
        current.fields[4].toString("ascii") !== reply || performance.now() >= deadline || !this.financialLive(proof, current))
      throw new OwnershipUncertain("revalidation");
    if (closure.preparedAbort) {
      // The CAS did not mutate the financial root. Confirm its exact bytes
      // on the same writing connection too. If independent recovery has
      // already advanced it, retain the staged FULL for independent repair.
      const retained = await this.readFinancial(root, true);
      if (!retained.fields?.every((field, i) => field.equals(expected.fields![i])) ||
          performance.now() >= deadline || !this.financialLive(proof, retained))
        throw new OwnershipUncertain("revalidation");
    }
    return current;
  }

  async initializeFinancial(root: FinancialRoot, prior: FinancialSnapshot, initial: FinancialState, deadline: number): Promise<FinancialReply> {
    return this.writeFinancial(root, prior, initial, deadline);
  }

  async changeFinancial(root: FinancialRoot, prior: FinancialSnapshot, proof: FinancialProof,
    change: FinancialChange, deadline: number): Promise<FinancialReply> {
    return this.writeFinancial(root, prior, change.state, deadline, { proof, change });
  }

  private async writeFinancial(root: FinancialRoot, prior: FinancialSnapshot, next: FinancialState, deadline: number,
    effect?: { proof: FinancialProof; change: FinancialChange }): Promise<FinancialReply> {
    const { proof, change } = effect ?? {};
    if (effect ? !prior.fields || !proof?.prior.fields : !!prior.fields) throw new OwnershipUncertain("snapshot");
    const state = encodeRecord(next);
    const reserve = change?.operation === "authorize" ? CONSUMPTION_MARGIN_MS : 0;
    const margin = proof ? ADMISSION_WORK_MS + reserve : 0;
    const { keys, args, sample, script } = this.financialArguments(root, prior, proof, margin, state, change, deadline);
    if (!argumentsFit(keys, args) || (proof && !argumentsFit(keys, args.slice(0, 22), state.length + 160))) return "rejected";
    await this.verify();
    await this.checkFinancialRole(root, proof?.kind === "outcome" ? proof.keys : proof && [proof.root, proof.stream, proof.ordered.control], true);
    this.checkSockets();
    if (performance.now() >= deadline || performance.now() - sample.started >= OWNERSHIP_SAMPLE_MS ||
        (proof && !this.financialLive(proof, sample, ADMISSION_WORK_MS + reserve))) return "rejected";
    const started = performance.now();
    const reply: unknown = await this.writer.call("EVAL", script, keys.length, ...keys, ...args);
    return this.confirmFinancialWrite(root, reply, sample, started, state, next.revision, deadline, proof, reserve);
  }

  async recoverFinancial(root: FinancialRoot, prior: FinancialSnapshot, next: FinancialState,
    operation: "grant" | "observe" | "capacity" | "project" | "complete",
    grant: RecoveryGrant, scope: FinancialRecoveryScope, deadline: number): Promise<FinancialReply> {
    if (!prior.fields || root.schema !== 2 || !grant.proof || scope.keys[0] !== grant.activationRoot)
      throw new OwnershipUncertain("snapshot");
    const priorDigest = financialSnapshotDigest(prior);
    if (operation === "grant" && grant.proof.priorRootDigest !== priorDigest) throw new OwnershipUncertain("journal");
    const keys = [FINANCIAL_ROOT];
    const state = encodeRecord(next);
    const args: Arg[] = [0, root.quota, root.anchor, prior.now, ...prior.fields.slice(2), operation, state, next.revision,
      grant.ownerId, grant.fence, grant.actionId, grant.approval, grant.journalId, priorDigest, root.schema];
    if (!argumentsFit(keys, args)) return "rejected";
    await this.verify();
    await this.checkFinancialRole(root, undefined, true, scope);
    this.checkSockets();
    if (performance.now() >= deadline || performance.now() - prior.started >= OWNERSHIP_SAMPLE_MS ||
        conservativeAuthorityTime(prior, prior) >= grant.expiresAtMs) return "rejected";
    const started = performance.now();
    const reply: unknown = await this.writer.call("EVAL", financialRecoveryScript, keys.length, ...keys, ...args);
    const result = await this.confirmFinancialWrite(root, reply, prior, started, state, next.revision, deadline);
    if (typeof result !== "string" && conservativeAuthorityTime(prior, result) >= grant.expiresAtMs)
      throw new OwnershipUncertain("revalidation");
    return result;
  }

  private async confirmFinancialWrite(root: FinancialRoot, reply: unknown, sample: ClockSample, started: number,
    state: Buffer, revision: string, deadline: number, proof?: FinancialProof, reserve = 0): Promise<FinancialReply> {
    const ended = performance.now();
    this.checkSockets();
    if (reply === "conflict" || reply === "rejected") return reply;
    if (!Array.isArray(reply) || reply.length !== 3 || reply[0] !== "changed" ||
        typeof reply[1] !== "string" || reply[1].length > 16 || typeof reply[2] !== "string" || !/^[1-9][0-9]{0,5}$/.test(reply[2])) {
      throw new OwnershipUncertain("mutation");
    }
    const changed = { now: readAuthorityTime(Buffer.from(reply[1])), started, ended };
    this.checkClock(changed, sample);
    const expected: FinancialSnapshot = { ...changed, fields: [Buffer.from(String(root.schema)), Buffer.from(root.anchor),
      state, Buffer.from(revision), Buffer.from(reply[1]), Buffer.from(reply[2])] };
    await this.confirmWrite();
    await this.verify();
    const current = proof ? await this.checkFinancial(root, expected, proof, reserve) : await this.readFinancial(root, true);
    if (typeof current === "string" || performance.now() >= deadline ||
        !current.fields?.every((field, i) => field.equals(expected.fields![i]))) throw new OwnershipUncertain("revalidation");
    return current;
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
    if (!argumentsFit(keys, args)) return "rejected";
    if (performance.now() - prior.started >= OWNERSHIP_SAMPLE_MS) return "rejected";

    this.checkSockets();
    const ordered = proof?.ordered ?? acquire?.proof;
    this.checkOrdered(ordered);
    if (ordered?.expiresAtMs !== undefined) {
      const now = conservativeAuthorityTime(prior, prior);
      if (now >= ordered.expiresAtMs || (op === "admit" &&
          Math.min(ordered.expiresAtMs, proof?.leaseExpiry ?? 0) - now < ADMISSION_LEASE_BUDGET_MS)) return "rejected";
    }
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
    let current = await this.read(root, quota, true, op === "quarantine" ? undefined : proof);
    if (acquire) {
      this.checkOrdered(acquire.proof);
      if (op === "acquireOrdered") {
        const sample = await this.readProducerClock(keys, acquire.proof.bytes, true);
        if (!sample || acquire.proof.expiresAtMs === undefined ||
            conservativeAuthorityTime(prior, sample) >= acquire.proof.expiresAtMs) throw new OwnershipUncertain("revalidation");
        current = { ...current, ...sample };
      } else if (await this.writer.call("EVAL", sourceScripts.control, keys.length, ...keys) !== acquire.proof.bytes) {
        throw new OwnershipUncertain("revalidation");
      }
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

  async readProducerClock(keys: readonly string[], expected: string, writingConnection = false, outcome = false): Promise<ClockSample | null> {
    this.checkSockets();
    const client = writingConnection ? this.writer : this.reader;
    const started = performance.now();
    const reply: unknown = await client.callBuffer("EVAL", sourceScripts.eligibleTime, keys.length, ...keys, expected, outcome ? "4" : "");
    const ended = performance.now();
    this.checkSockets();
    if (reply === null) return null;
    if (!Buffer.isBuffer(reply) || reply.length > 16) throw new OwnershipUncertain("revalidation");
    const sample = { now: orderedAuthorityTime(reply), started, ended };
    this.checkClock(sample);
    return sample;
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

  async readSource(operation: "absent" | "streamExists" | "projectionRead" | "control" | "eligible" | "inspect" | "time", keys: SourceKeys, expected = "",
    disposed: readonly (string | Buffer)[] = []): Promise<unknown> {
    this.checkSockets();
    const reply: unknown = await this.reader.call("EVAL", sourceScripts[operation], keys.length, ...keys, expected, ...disposed);
    this.checkSockets();
    return reply;
  }

  async sourceRows(keys: SourceKeys, control: string, state: Buffer, consumer: string, operation: "renew" | "seal" | "terminal") {
    this.checkSockets();
    const reply: unknown = await this.reader.callBuffer("EVAL", sourceScripts.sourceRows, keys.length, ...keys, control, state, operation);
    this.checkSockets();
    if (!Array.isArray(reply) || reply.length < 2 || reply.length % 2 || !reply.every(Buffer.isBuffer)) return null;
    const [count, owner, ...values] = reply as Buffer[];
    if (!/^(0|[1-9][0-9]{0,2})$/.test(count.toString()) || (owner.length && !owner.equals(Buffer.from(consumer)))) return null;
    const rows = [];
    for (let i = 0; i < values.length; i += 2) {
      const row = orderedRow([values[i], values[i+1]]);
      if (!row.raw) return null;
      rows.push({ id: row.id, raw: row.raw });
    }
    return { rows, disposed: Number(count.toString()), pending: !!owner.length, evidence: [count, owner, ...values] };
  }

  async reaffirmRenewal(keys: SourceKeys, quota: number, prior: TimedSnapshot, control: string,
    oldExpiry: number, coverage: readonly Buffer[], deadline: number, live: () => boolean): Promise<boolean> {
    if (prior.fields?.length !== 7) return false;
    await this.verify();
    const cutoff = Math.min(outcomeWriteCutoff(prior, deadline), oldExpiry);
    const args = [quota, prior.now, cutoff, control, oldExpiry, ...prior.fields, ...coverage];
    if (cutoff <= prior.now || !argumentsFit(keys, args)) return false;
    await this.permissions([["EVAL", "return 1", keys.length, ...keys], ["HSET", keys[0], "clockMs", "1", "usedBytes", "1"],
      ["WAITAOF", 1, 0, FSYNC_MS]]);
    if (!live() || performance.now() + FSYNC_MS + CLOCK_TOLERANCE_MS >= deadline) return false;
    this.checkSockets();
    const reply: unknown = await this.writer.call("EVAL", reaffirmRenewalScript, keys.length, ...keys, ...args);
    this.checkSockets();
    if (reply === "conflict") return false;
    if (typeof reply !== "string" || !/^[1-9][0-9]{0,15}$/.test(reply) ||
        Number(reply) <= Number(prior.fields[4].toString()) || Number(reply) >= cutoff)
      throw new OwnershipUncertain("mutation");
    await this.confirmWrite();
    await this.verify();
    const current = await this.read(keys[0], quota, true, undefined, true);
    if (!current.fields || current.fields[4].toString() !== reply ||
        prior.fields.some((field, i) => i !== 4 && i !== 5 && !current.fields![i].equals(field)))
      throw new OwnershipUncertain("revalidation");
    const rows: unknown = await this.writer.callBuffer("EVAL", sourceScripts.sourceRows, keys.length, ...keys, control, current.fields[2], "renew");
    if (!Array.isArray(rows) || rows.length !== coverage.length ||
        rows.some((value, i) => !Buffer.isBuffer(value) || !value.equals(coverage[i])) ||
        !live() || performance.now() >= deadline) throw new OwnershipUncertain("revalidation");
    this.checkSockets();
    return true;
  }

  async changeSource(operation: SourceMutation, keys: SourceKeys, expected: string, next: string,
    group: string, bootstrap: Buffer = Buffer.alloc(0), state: Buffer = Buffer.alloc(0),
    outcome?: Readonly<{
      prior: TimedSnapshot; quota: number; deadline: number; coverage?: readonly Buffer[]; live?: () => boolean;
    }>): Promise<boolean> {
    return await this.mutateSource(operation, keys, expected, next, group, bootstrap, state, outcome) === "confirmed";
  }

  async changeRenewal(keys: SourceKeys, expected: string, next: string, group: string, bootstrap: Buffer,
    state: Buffer, outcome: Readonly<{
      prior: TimedSnapshot; quota: number; deadline: number; coverage: readonly Buffer[]; live: () => boolean;
    }>) {
    return this.mutateSource("renew", keys, expected, next, group, bootstrap, state, outcome);
  }

  private async mutateSource(operation: SourceMutation, keys: SourceKeys, expected: string, next: string,
    group: string, bootstrap: Buffer = Buffer.alloc(0), state: Buffer = Buffer.alloc(0),
    outcome?: Readonly<{
      prior: TimedSnapshot; quota: number; deadline: number; coverage?: readonly Buffer[]; live?: () => boolean;
    }>): Promise<"confirmed" | "pre_send" | "script_conflict"> {
    await this.verify();
    const [, stream, control] = keys;
    const mutation: Arg[] = operation === "initialize"
      ? ["XGROUP", "CREATE", stream, group, "0-0", "MKSTREAM"]
      : operation === "projection" && keys[3] ? ["SET", keys[3], next, "NX"]
      : ["SET", control, next, operation === "reserve" ? "NX" : "XX"];
    const args: Arg[] = [expected, next, bootstrap, state];
    if (outcome) {
      const cutoff = outcomeWriteCutoff(outcome.prior, outcome.deadline);
      if (outcome.prior.fields?.length !== 7 || !Number.isSafeInteger(cutoff) || cutoff <= outcome.prior.now) return "pre_send";
      args.push(...outcome.prior.fields, outcome.prior.now, cutoff, ...(outcome.coverage ?? []));
      if (!argumentsFit(keys, args)) return "pre_send";
    }
    await this.permissions([mutation, ["EVAL", "return 1", keys.length, ...keys], ["WAITAOF", 1, 0, FSYNC_MS],
      ...(outcome ? [["HPTTL", keys[0], "FIELDS", 1, "ledger"]] : [])]);
    if (outcome && (performance.now() + FSYNC_MS + CLOCK_TOLERANCE_MS >= outcome.deadline ||
        (outcome.live && !outcome.live()))) return "pre_send";
    this.checkSockets();
    const result: unknown = await this.writer.call("EVAL", sourceScripts[operation], keys.length, ...keys, ...args);
    this.checkSockets();
    if (result === "conflict") return "script_conflict";
    if (result !== "OK") throw new OwnershipUncertain("mutation");
    await this.confirmWrite();
    await this.verify();
    const current = operation === "initialize" || operation === "projection" ? expected : next;
    if (operation === "projection" && await this.writer.call("EVAL", sourceScripts.projectionRead, keys.length, ...keys) !== next)
      throw new OwnershipUncertain("revalidation");
    const readback: unknown = await this.writer.call("EVAL", sourceScripts.control, keys.length, ...keys);
    if (readback !== current) throw new OwnershipUncertain("revalidation");
    if (operation === "initialize" || operation === "ready" || operation === "grant" || (operation === "retire" && outcome)) {
      const inspection: unknown = await this.writer.call("EVAL", sourceScripts.inspect, keys.length, ...keys, current);
      // Source initialization, grant and unused retirement require confirmed empty source coverage.
      if (!Array.isArray(inspection) || inspection.length !== 5 ||
          inspection[4] !== 0 || inspection.slice(0, 4).some((value) => value !== "")) {
        throw new OwnershipUncertain("revalidation");
      }
    }
    if (outcome) {
      const root = await this.read(keys[0], outcome.quota, true, undefined, true);
      // Report receipts may advance the root revision during a renewal. The
      // script independently checked the immutable bootstrap and frontiers.
      if (operation === "renew" ? !root.fields?.[1].equals(bootstrap) : !sameSnapshotFields(outcome.prior, root))
        throw new OwnershipUncertain("revalidation");
    }
    if ((operation === "terminal" || operation === "sealOutcome") &&
        await this.writer.call("EVAL", sourceScripts.verifyTerminal, keys.length, ...keys, current, ...args.slice(1)) !== "OK") {
      throw new OwnershipUncertain("revalidation");
    }
    if (operation === "renew") {
      const expectedRows = outcome?.coverage;
      const coverage: unknown = await this.writer.callBuffer("EVAL", sourceScripts.sourceRows, keys.length, ...keys, current, state, operation);
      if (!expectedRows || !Array.isArray(coverage) || coverage.length !== expectedRows.length ||
          coverage.some((raw, i) => !Buffer.isBuffer(raw) || !raw.equals(expectedRows[i]))) throw new OwnershipUncertain("revalidation");
    }
    if (outcome && (performance.now() >= outcome.deadline || (outcome.live && !outcome.live())))
      throw new OwnershipUncertain("revalidation");
    this.checkSockets();
    return "confirmed";
  }

  async orderedStep(operation: "oldest" | "fresh" | "reclaim" | "recoverPending", keys: SourceKeys, quota: number, prior: TimedSnapshot,
    proof: OrderedProof, group: string, consumer: string, cursor: RedisEntryId | "0-0", leaseExpiry: number,
    deadline: number): Promise<ReaderResult> {
    if (!prior.fields) throw new OwnershipUncertain("snapshot");
    decodeOwnershipSnapshot([Buffer.from(String(prior.now)), ...prior.fields]);
    const slots = Array.from({ length: 9 }, (_, index) => prior.fields?.[index] ?? "");
    const args: Arg[] = [quota, prior.now, ...slots, proof.bytes, consumer];
    // Preflight the biggest confirmation before issuing any possible PEL mutation.
    const confirmationPayloadBytes = (operation === "fresh" ? 1 : 10) * (41 + MAX_ADMISSION_BYTES);
    if (!argumentsFit(keys, [...args, cursor]) || !argumentsFit(keys, args, confirmationPayloadBytes + 2)) {
      return "inactive";
    }
    const [, stream] = keys;
    if (operation !== "oldest") {
      const mutation: Arg[] = operation === "fresh"
        ? ["XREADGROUP", "GROUP", group, consumer, "COUNT", 1, "STREAMS", stream, ">"]
        : ["XAUTOCLAIM", stream, group, consumer, 1000, cursor, "COUNT", 10];
      await this.permissions([mutation, ["EVAL", "return 1", keys.length, ...keys], ["WAITAOF", 1, 0, FSYNC_MS]]);
    }
    this.checkSockets();
    if (proof.live && !proof.live()) return "source_inactive";
    if (performance.now() >= deadline || performance.now() - prior.started >= OWNERSHIP_SAMPLE_MS) return "inactive";
    const before = conservativeAuthorityTime(prior, prior);
    if (before >= leaseExpiry) return "inactive";
    if (proof.expiresAtMs !== undefined && before >= proof.expiresAtMs) return "source_inactive";

    const started = performance.now();
    const reply: unknown = await this.writer.callBuffer("EVAL", orderedReaderScripts[operation],
      keys.length, ...keys, ...args, cursor);
    const ended = performance.now();
    this.checkSockets();
    if (!Array.isArray(reply) || !Buffer.isBuffer(reply[0]) || !Buffer.isBuffer(reply[1]) ||
        reply[0].length > 16 || reply[1].length > 16) throw new OwnershipUncertain("mutation");
    const sample = { now: orderedAuthorityTime(reply[1]), started, ended };
    this.checkClock(sample, prior);
    const tag = reply[0].toString("utf8");
    if (tag === "conflict" || tag === "inactive" || tag === "source_inactive" || tag === "waiting" || tag === "gap" || tag === "age") {
      if (reply.length !== 2) throw new OwnershipUncertain("mutation");
      return tag;
    }
    if (operation === "oldest" && tag === "oldest" && reply.length === 3) {
      const row = orderedRow(reply[2]);
      if (proof.live && !proof.live()) return "source_inactive";
      const now = conservativeAuthorityTime(prior, sample);
      if (performance.now() >= deadline || now >= leaseExpiry) return "inactive";
      if (proof.expiresAtMs !== undefined && now >= proof.expiresAtMs) return "source_inactive";
      return { kind: "oldest", row, sample };
    }

    let rows: OrderedRow[];
    let nextCursor: RedisEntryId | "0-0" = "0-0";
    if (operation === "fresh" && tag === "read" && reply.length === 4 && Buffer.isBuffer(reply[3])) {
      const row = orderedRow(reply[2]);
      if (!reply[3].equals(Buffer.from(row.id))) throw new OwnershipUncertain("mutation");
      rows = [row];
    } else if ((operation === "reclaim" || operation === "recoverPending") && tag === "reclaimed" && reply.length === 3) {
      const scan: unknown = reply[2];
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
    const confirmation = operation === "recoverPending" ? orderedReaderScripts.confirmRecovery : orderedReaderScripts.confirm;
    const confirmationArgs = [...args, rows.length, ...rows.flatMap(({ id, raw }) => [id, raw ?? ""])];
    if (!argumentsFit(keys, confirmationArgs)) throw new OwnershipUncertain("revalidation");
    const beforeConfirm = performance.now();
    const confirmed: unknown = await this.writer.callBuffer("EVAL", confirmation, keys.length, ...keys, ...confirmationArgs);
    const afterConfirm = performance.now();
    this.checkSockets();
    if (!Array.isArray(confirmed) || confirmed.length !== 2 || !Buffer.isBuffer(confirmed[0]) ||
        !confirmed[0].equals(Buffer.from("confirmed")) || !Buffer.isBuffer(confirmed[1]) || confirmed[1].length > 16) {
      throw new OwnershipUncertain("revalidation");
    }
    const finalSample = { now: orderedAuthorityTime(confirmed[1]), started: beforeConfirm, ended: afterConfirm };
    this.checkClock(finalSample, sample);
    this.checkOrdered(proof);
    const finalTime = conservativeAuthorityTime(prior, finalSample);
    if (performance.now() >= deadline || finalTime >= leaseExpiry ||
        (proof.expiresAtMs !== undefined && finalTime >= proof.expiresAtMs)) throw new OwnershipUncertain("revalidation");
    return operation === "fresh" ? { kind: "delivered", row: rows[0], sample: finalSample } :
      { kind: "scanned", cursor: nextCursor, sample: finalSample };
  }
}

export type { DurableOwnershipWriter };

/** Internal entry point. The authority supplies the credentialed client factory after approval. */
export function openDurableOwnershipWriter(url: string, target: IsolatedRedisTarget,
  createClient: () => Redis, signal?: AbortSignal): Promise<DurableOwnershipWriter> {
  return DurableOwnershipWriter.open(url, target, createClient, signal);
}
