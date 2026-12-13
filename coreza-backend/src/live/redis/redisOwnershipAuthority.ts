import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { access, realpath, stat, statfs } from "node:fs/promises";
import type { Socket } from "node:net";
import type { TLSSocket } from "node:tls";
import Redis from "ioredis";
import { sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { hasExactFields, isBoundedIdentityString, isCanonicalUuid, parseRedisEntryId } from "../eventIdentity";
import type {
  ActivationRead, ActivationRevision, ActivationState, Checkpoint, DurabilityConfirmation, Fence, LiveEventAuthority,
  OwnerFence, OwnerLease, PersistedRecoveryBlock, RecoveryBlock, RecoveryDurabilityTarget,
  SourceBinding, TransitionResult,
} from "../eventLedger";
import { copySourceBinding, isSourceBinding, sameSourceBinding } from "../protectedDelivery";
import { decodeActivationBootstrap, prepareActivationBootstrap } from "./activationBootstrap";
import { decodeActivationState, encodeActivationState, incrementOwnershipCounter, isRecoveryReason } from "./activationState";
import { IsolatedOwnershipJournal, type IsolatedOwnershipManifest, type RegisteredScope } from "./isolatedOwnershipJournal";
import { readInlineCheckpoint } from "./inlineRecords";
import {
  CLOCK_TOLERANCE_MS, decodeOwnershipSnapshot, fitsBootstrapQuota, FSYNC_MS, LEASE_MS, ownershipScripts,
  readAuthorityTime, readOwnershipScript, RENEW_MS, type OwnershipOperation, type OwnershipSnapshot,
} from "./ownershipTransitions";

type ActivationTarget = Extract<RecoveryDurabilityTarget, { kind: "activation" }>;
type OwnershipMethods = Pick<LiveEventAuthority, "readActivation" | "acquire" | "renew" | "beginDrain" | "release" | "markRecoveryRequired">;
type Rejection = Extract<TransitionResult<never>, { kind: "rejected" }>;
type Snapshot = { state: ActivationState; prior: TimedSnapshot; bootstrap: NonNullable<ReturnType<typeof decodeActivationBootstrap>> };
type Change<T> = { state: ActivationState; value: () => T; marker?: string; block?: PersistedRecoveryBlock };
type RunnerBinding = Readonly<{ scope: RegisteredScope; consumerId: string }>;
const uncertain = Object.freeze({ kind: "uncertain" } as const);
const INITIAL_FENCE = "1" as Fence;
const confirmationSession = Symbol("isolated ownership confirmation");
const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

export interface IsolatedRedisOwnershipAuthority extends OwnershipMethods {
  readonly ownerId: string;
  readonly status: "ready" | Uncertainty;
  bootstrap(source: SourceBinding, checkpoint: Checkpoint): Promise<TransitionResult<ActivationState>>;
  reaffirmDurability(owner: OwnerFence, expected: ActivationRevision, target: ActivationTarget):
    Promise<TransitionResult<DurabilityConfirmation<ActivationTarget>>>;
  close(): void;
}

type ContinuityIdentity = Readonly<{
  ownerId: string;
  manifestSha256: string;
  journalIdentity: string;
  journalId: string;
  authorityEpoch: string;
  runId: string;
  processId: number;
  database: number;
  port: number;
  principal: string;
}>;

type RunnerApproval = Readonly<{
  identity: ContinuityIdentity;
  session: "normal" | "recovery";
  scopes: readonly Readonly<{
    source: SourceBinding;
    consumerId: string;
    journal: "fresh" | "attempted" | "known";
    reservationId: string | null;
  }>[];
}>;

export type IsolatedOwnershipOptions = Readonly<{
  marketUrl: string;
  target: IsolatedRedisTarget;
  manifest: IsolatedOwnershipManifest;
  manifestSha256: string;
  journalDirectory: string;
  /** An independent fixture owner verifies enrollment, storage history and old-writer isolation on restart. */
  authorize: (identity: ContinuityIdentity) => Promise<RunnerApproval | null>;
}>;

function rejected(reason: Rejection["reason"] = "precondition_failed"): Rejection {
  return { kind: "rejected", reason };
}

function counter(value: unknown): value is string {
  return typeof value === "string" && value.length <= 32 && /^[1-9]\d*$/.test(value) && !/\s/.test(value);
}

function atMostCounter(left: string, right: string): boolean {
  return left.length < right.length || (left.length === right.length && left <= right);
}

function validMarker(marker: string, state: ActivationState, bytes: Buffer): boolean {
  if (marker === "-") return true;
  const [attempt, revision, fence, digest, extra] = marker.split(":");
  const currentFence = state.ownership?.kind === "released" ? state.ownership.fence : held(state)?.fence;
  return extra === undefined && isCanonicalUuid(attempt) && counter(revision) && counter(fence) &&
    digest?.length === 64 && /^[a-f0-9]+$/.test(digest) && !/\s/.test(digest) &&
    !!currentFence && atMostCounter(fence, currentFence) && atMostCounter(revision, state.revision) &&
    (revision !== state.revision || (fence === currentFence && digest === sha256(bytes)));
}

function held(state: ActivationState): OwnerLease | null {
  return state.ownership?.kind === "held" ? state.ownership.lease : null;
}

function observedOwnership(value: unknown): ActivationState["ownership"] | undefined {
  if (value === null) return null;
  if (hasExactFields(value, ["kind", "fence"]) && value.kind === "released" && counter(value.fence)) {
    return { kind: "released", fence: value.fence as Fence };
  }
  if (!hasExactFields(value, ["kind", "lease"]) || value.kind !== "held" ||
      !hasExactFields(value.lease, ["source", "ownerId", "fence", "status", "expiresAtMs"])) return undefined;
  const { source, ownerId, fence, status, expiresAtMs } = value.lease;
  if (!isSourceBinding(source) || !isBoundedIdentityString(ownerId) || !counter(fence) ||
      (status !== "active" && status !== "draining") || typeof expiresAtMs !== "number" ||
      !Number.isSafeInteger(expiresAtMs) || expiresAtMs <= 0) return undefined;
  return { kind: "held", lease: { source: copySourceBinding(source), ownerId, fence: fence as Fence, status, expiresAtMs } };
}

function leaseStillUsable(state: ActivationState, prior: TimedSnapshot, current: TimedSnapshot): boolean {
  const lease = held(state);
  return !lease || Math.max(current.now, prior.now + performance.now() - prior.started + CLOCK_TOLERANCE_MS) < lease.expiresAtMs;
}

/** The only public construction path is the independently approved isolated harness. */
export async function openIsolatedRedisOwnershipAuthority(options: IsolatedOwnershipOptions): Promise<IsolatedRedisOwnershipAuthority> {
  const { authorize, marketUrl, manifestSha256, journalDirectory } = options;
  const target = { ...options.target };
  const manifest = { ...options.manifest };
  if (target.database !== manifest.database || target.memoryBudgetBytes < manifest.authorityBudgetBytes ||
      target.diskReserveBytes < 3 * manifest.authorityBudgetBytes ||
      journalDirectory === target.dataDirectory || journalDirectory.startsWith(target.dataDirectory + sep) ||
      target.dataDirectory.startsWith(journalDirectory + sep)) throw new Error("Unsafe isolated ownership target");
  let port: number;
  try {
    port = Number(new URL(marketUrl).port);
  } catch {
    throw new Error("Invalid isolated market route");
  }

  const journal = await IsolatedOwnershipJournal.open(journalDirectory, manifest, manifestSha256);
  const identity = Object.freeze({
    ownerId: randomUUID(), manifestSha256, journalIdentity: journal.identity, journalId: manifest.journalId,
    authorityEpoch: manifest.authorityEpoch, runId: target.runId, processId: target.processId, database: target.database,
    port, principal: target.principal,
  });
  const approval = await authorize(identity);
  if (!approval || !isDeepStrictEqual(approval.identity, identity) ||
      (approval.session !== "normal" && approval.session !== "recovery") ||
      !Array.isArray(approval.scopes) || !approval.scopes.length || approval.scopes.length > journal.roots.length) {
    throw new Error("Independent isolated ownership approval required");
  }
  const sessionMode = approval.session;
  const allowed = new Map<string, RunnerBinding>();
  const consumers = new Set<string>();
  // Snapshot approvals before filesystem awaits. The consumer binding is attached to this owner for the session.
  const bindings = approval.scopes.map((entry) => {
    if (!isSourceBinding(entry.source) || !isBoundedIdentityString(entry.consumerId)) {
      throw new Error("Invalid isolated runner binding");
    }
    const scope = journal.lookup(entry.source);
    if (!scope || allowed.has(scope.root) || consumers.has(entry.consumerId)) {
      throw new Error("Invalid scope for isolated runner");
    }
    allowed.set(scope.root, { scope, consumerId: entry.consumerId });
    consumers.add(entry.consumerId);
    return { scope, journal: entry.journal, reservationId: entry.reservationId };
  });
  for (const binding of bindings) {
    const recorded = await journal.status(binding.scope);
    if (recorded.kind !== binding.journal ||
        (recorded.kind === "fresh" ? binding.reservationId !== null : recorded.attempt.id !== binding.reservationId)) {
      throw new Error("Independent ownership journal evidence mismatch");
    }
  }

  const writer = await DurableOwnershipWriter.open(marketUrl, target);
  const authority = new RedisOwnershipAuthority(writer, journal, allowed, identity.ownerId, sessionMode);
  // Keep the implementation instance and its raw writer out of the returned object.
  return Object.freeze({
    ownerId: authority.ownerId,
    get status() { return authority.status; },
    readActivation: authority.readActivation.bind(authority),
    bootstrap: authority.bootstrap.bind(authority),
    acquire: authority.acquire.bind(authority),
    renew: authority.renew.bind(authority),
    beginDrain: authority.beginDrain.bind(authority),
    release: authority.release.bind(authority),
    markRecoveryRequired: authority.markRecoveryRequired.bind(authority),
    reaffirmDurability: authority.reaffirmDurability.bind(authority),
    close: authority.close.bind(authority),
  });
}

class RedisOwnershipAuthority implements IsolatedRedisOwnershipAuthority {
  constructor(private readonly writer: DurableOwnershipWriter, private readonly journal: IsolatedOwnershipJournal,
    private readonly scopes: ReadonlyMap<string, RunnerBinding>, readonly ownerId: string,
    private readonly mode: RunnerApproval["session"]) {}

  get status(): DurableOwnershipWriter["status"] {
    return this.writer.status;
  }

  close(): void {
    this.writer.close();
  }

  private scope(source: unknown): RegisteredScope | undefined {
    if (!isSourceBinding(source)) return undefined;
    const scope = this.journal.lookup(source);
    return scope && this.scopes.get(scope.root)?.scope === scope ? scope : undefined;
  }

  private async journalState(scope: RegisteredScope) {
    try {
      return await this.journal.status(scope);
    } catch {
      throw new OwnershipUncertain("journal");
    }
  }

  private async snapshot(scope: RegisteredScope): Promise<Snapshot | null> {
    await this.writer.verify();
    const prior = await this.writer.read(scope.root, scope.quotaBytes);
    const entry = await this.journalState(scope);
    if (!prior.fields && entry.kind === "fresh" && this.mode === "normal") return null;
    if (!prior.fields || entry.kind !== "known" || sha256(prior.fields[1]) !== entry.attempt.bootstrapSha256) {
      throw new OwnershipUncertain("journal");
    }
    const bootstrap = decodeActivationBootstrap(scope.evidence, prior.fields[1]);
    const state = bootstrap && decodeActivationState(bootstrap, prior.fields[2]);
    const marker = prior.fields[3].toString("utf8");
    const writtenAt = readAuthorityTime(prior.fields[4]);
    if (!bootstrap || !state || !prior.fields[3].equals(Buffer.from(marker)) ||
        !validMarker(marker, state, prior.fields[2]) ||
        (held(state)?.expiresAtMs ?? 0) - writtenAt > LEASE_MS ||
        (state.recoveryBlock?.recordedAtMs ?? 0) > writtenAt) {
      throw new OwnershipUncertain("snapshot");
    }
    return { prior, bootstrap, state };
  }

  async readActivation(source: SourceBinding): Promise<ActivationRead> {
    const scope = this.scope(source);
    if (!scope) return uncertain;
    return this.writer.run<ActivationRead>(async () => {
      const snap = await this.snapshot(scope);
      return snap ? { kind: "present", state: snap.state } : { kind: "absent" };
    }, uncertain, uncertain);
  }

  async bootstrap(source: SourceBinding, checkpoint: Checkpoint): Promise<TransitionResult<ActivationState>> {
    const scope = this.scope(source);
    if (!scope) return rejected("source_mismatch");
    if (this.mode !== "normal") return rejected();
    const exact = readInlineCheckpoint(checkpoint);
    const proposed = exact && prepareActivationBootstrap({ kind: "new_scope", ...scope.evidence }, exact);
    const bootstrap = proposed && decodeActivationBootstrap(scope.evidence, proposed.record);
    const state = bootstrap && encodeActivationState(bootstrap, bootstrap.state);
    if (!proposed || !state || !bootstrap) return rejected();
    if (!fitsBootstrapQuota(scope.root, scope.quotaBytes, proposed.record, state)) return rejected();

    return this.writer.run<TransitionResult<ActivationState>>(async () => {
      if (await this.snapshot(scope)) return rejected();
      await this.writer.checkPermissions(scope.root);
      let attempt;
      try {
        attempt = await this.journal.reserve(scope, proposed.record);
      } catch {
        throw new OwnershipUncertain("journal");
      }
      if (!attempt) return rejected("revision_conflict");
      // Take a fresh sample after the journal's fsync. The Lua script still requires atomic absence.
      const reserved = await this.writer.read(scope.root, scope.quotaBytes);
      if (reserved.fields) throw new OwnershipUncertain("journal");
      const current = await this.writer.mutate("bootstrap", scope.root, scope.quotaBytes,
        reserved, proposed.record, state, "-", this.ownerId);
      if (typeof current === "string") throw new OwnershipUncertain("journal");
      try {
        await this.journal.confirm(scope, attempt);
      } catch {
        throw new OwnershipUncertain("journal");
      }
      await this.writer.checkCurrent(scope.root, scope.quotaBytes, current);
      return { kind: "applied", value: bootstrap.state, revision: bootstrap.state.revision };
    }, rejected(), uncertain);
  }

  private execute<T>(op: OwnershipOperation, scope: RegisteredScope,
    decide: (snapshot: Snapshot) => Change<T> | Rejection): Promise<TransitionResult<T>> {
    return this.writer.run<TransitionResult<T>>(async () => {
      const snap = await this.snapshot(scope);
      if (!snap) return rejected();
      const next = decide(snap);
      if ("kind" in next) return next;
      const encoded = encodeActivationState(snap.bootstrap, next.state);
      if (!encoded) throw new OwnershipUncertain("snapshot");
      const reply = await this.writer.mutate(op, scope.root, scope.quotaBytes, snap.prior, Buffer.alloc(0),
        encoded, next.marker ?? snap.prior.fields![3].toString("utf8"), this.ownerId);
      if (reply === "stale") return rejected("stale_owner");
      if (reply === "conflict") return rejected("revision_conflict");
      if (reply === "rejected") return rejected();
      if (!leaseStillUsable(next.state, snap.prior, reply)) throw new OwnershipUncertain("revalidation");
      return next.block
        ? { kind: "recovery_required", block: next.block, revision: next.state.revision }
        : { kind: "applied", value: next.value(), revision: next.state.revision };
    }, rejected(), uncertain);
  }

  async acquire(source: SourceBinding, ownerId: string,
    expected: Pick<ActivationState, "revision" | "ownership"> | null): Promise<TransitionResult<OwnerLease>> {
    const scope = this.scope(source);
    if (!scope) return rejected("source_mismatch");
    if (ownerId !== this.ownerId || !hasExactFields(expected, ["revision", "ownership"]) || !counter(expected.revision)) {
      return rejected();
    }
    const revision = expected.revision;
    const ownership = observedOwnership(expected.ownership);
    if (ownership === undefined) return rejected();

    const recoverySession = this.mode === "recovery";
    return this.execute(recoverySession ? "recoverAcquire" : "acquire", scope, ({ state, prior }) => {
      if (state.revision !== revision || !isDeepStrictEqual(state.ownership, ownership)) return rejected("revision_conflict");
      const previous = held(state);
      if (previous && previous.expiresAtMs > prior.now) return rejected("stale_owner");
      let block = state.recoveryBlock;
      if (recoverySession && !block) {
        if (!previous || (state.lifecycle !== "running" && state.lifecycle !== "draining")) return rejected();
        block = {
          reason: "unverified_authority", blockingDelivery: null,
          blockId: randomUUID(), recordedAtMs: prior.now,
        };
      }
      const fence = state.ownership
        ? incrementOwnershipCounter(state.ownership.kind === "released" ? state.ownership.fence : state.ownership.lease.fence)
        : INITIAL_FENCE;
      const nextRevision = incrementOwnershipCounter(state.revision);
      if (!fence || !nextRevision) return rejected();
      const lease: OwnerLease = {
        source: state.source, ownerId, fence: fence as Fence,
        status: block ? "draining" : "active",
        expiresAtMs: prior.now + LEASE_MS,
      };
      const base = { ...state, revision: nextRevision as ActivationRevision, ownership: { kind: "held" as const, lease } };
      return block
        ? { state: { ...base, lifecycle: "recovery_required", recoveryBlock: block }, value: () => lease, block }
        : { state: { ...base, lifecycle: "running", recoveryBlock: null }, value: () => lease };
    });
  }

  private withOwner<T>(op: OwnershipOperation, owner: OwnerFence, revision: ActivationRevision,
    decide: (snapshot: Snapshot, lease: OwnerLease, nextRevision: ActivationRevision) => Change<T> | Rejection):
    Promise<TransitionResult<T>> {
    if (!hasExactFields(owner, ["source", "ownerId", "fence"]) ||
        owner.ownerId !== this.ownerId || !counter(owner.fence) || !counter(revision)) {
      return Promise.resolve(rejected("stale_owner"));
    }
    const scope = this.scope(owner.source);
    if (!scope) return Promise.resolve(rejected("source_mismatch"));
    const fence = owner.fence;
    return this.execute(op, scope, (snap) => {
      const { state, prior } = snap;
      if (state.revision !== revision) return rejected("revision_conflict");
      const lease = held(state);
      if (!lease || lease.ownerId !== this.ownerId || lease.fence !== fence || lease.expiresAtMs <= prior.now) {
        return rejected("stale_owner");
      }
      if (this.mode === "recovery" && !state.recoveryBlock) return rejected();
      const next = op === "reaffirm" ? state.revision : incrementOwnershipCounter(state.revision);
      return next ? decide(snap, lease, next as ActivationRevision) : rejected();
    });
  }

  renew(owner: OwnerFence, expectedRevision: ActivationRevision): Promise<TransitionResult<OwnerLease>> {
    return this.withOwner("renew", owner, expectedRevision, ({ state, prior }, lease, revision) => {
      if (lease.expiresAtMs - prior.now > RENEW_MS) return rejected();
      const next = { ...lease, expiresAtMs: prior.now + LEASE_MS };
      return { state: { ...state, revision, ownership: { kind: "held", lease: next } },
        value: () => next, block: state.recoveryBlock ?? undefined };
    });
  }

  beginDrain(owner: OwnerFence, expectedRevision: ActivationRevision): Promise<TransitionResult<OwnerLease>> {
    return this.withOwner("drain", owner, expectedRevision, ({ state }, lease, revision) => {
      if (lease.status !== "active" || (state.lifecycle !== "running" && state.lifecycle !== "recovery_required")) {
        return rejected();
      }
      const next = { ...lease, status: "draining" as const };
      const base = { ...state, revision, ownership: { kind: "held" as const, lease: next } };
      return state.recoveryBlock
        ? { state: { ...base, lifecycle: "recovery_required", recoveryBlock: state.recoveryBlock },
            value: () => next, block: state.recoveryBlock }
        : { state: { ...base, lifecycle: "draining", recoveryBlock: null }, value: () => next };
    });
  }

  release(owner: OwnerFence, expectedRevision: ActivationRevision): Promise<TransitionResult<void>> {
    return this.withOwner("release", owner, expectedRevision, ({ state }, lease, revision) => {
      if (state.lifecycle !== "draining" && !(state.lifecycle === "recovery_required" && lease.status === "draining")) {
        return rejected();
      }
      return { state: { ...state, revision, ownership: { kind: "released", fence: lease.fence }, lifecycle: "stopped" },
        value: () => undefined, block: state.recoveryBlock ?? undefined };
    });
  }

  markRecoveryRequired(owner: OwnerFence, revision: ActivationRevision,
    block: RecoveryBlock): Promise<TransitionResult<PersistedRecoveryBlock>> {
    if (!hasExactFields(block, ["reason", "blockingDelivery"]) ||
        !isRecoveryReason(block.reason)) return Promise.resolve(rejected());
    const requested = block.blockingDelivery;
    const reason = block.reason;
    let delivery: RecoveryBlock["blockingDelivery"] = null;
    if (requested !== null) {
      if (!hasExactFields(requested, ["source", "entryId"]) || !isSourceBinding(requested.source)) {
        return Promise.resolve(rejected());
      }
      const source = copySourceBinding(requested.source);
      const entryId = parseRedisEntryId(requested.entryId);
      if (!entryId) return Promise.resolve(rejected());
      delivery = { source, entryId };
    }

    return this.withOwner("mark", owner, revision, ({ state, prior }, _lease, next) => {
      if (state.recoveryBlock || (delivery && !sameSourceBinding(delivery.source, state.source))) return rejected();
      const persisted = { reason, blockingDelivery: delivery, blockId: randomUUID(), recordedAtMs: prior.now };
      return { state: { ...state, revision: next, lifecycle: "recovery_required", recoveryBlock: persisted },
        value: () => persisted, block: persisted };
    });
  }

  reaffirmDurability(owner: OwnerFence, revision: ActivationRevision, target: ActivationTarget):
    Promise<TransitionResult<DurabilityConfirmation<ActivationTarget>>> {
    if (!hasExactFields(target, ["kind", "revision"]) || target.kind !== "activation" || target.revision !== revision) {
      return Promise.resolve(rejected());
    }
    return this.withOwner("reaffirm", owner, revision, ({ state, prior }, lease) => {
      if (!state.recoveryBlock) return rejected();
      const marker = [randomUUID(), revision, lease.fence, sha256(prior.fields![2])].join(":");
      // Only execute this constructor after the dedicated writer confirms this exact marker.
      const issue = () => {
        const source = copySourceBinding(lease.source);
        Object.freeze(source.provenance.activation);
        Object.freeze(source.provenance);
        Object.freeze(source.authority);
        return Object.freeze({
          owner: Object.freeze({ source: Object.freeze(source), ownerId: this.ownerId, fence: lease.fence }),
          target: Object.freeze({ kind: "activation" as const, revision }),
          revision,
          [confirmationSession]: Object.freeze({ ownerId: this.ownerId, marker }),
        }) as unknown as DurabilityConfirmation<ActivationTarget>;
      };
      return { state, value: issue, marker };
    });
  }
}

// The writer is private to the approved ownership factory and its queued operations.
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
type TimedSnapshot = OwnershipSnapshot & { started: number; ended: number };
type ClockSample = Pick<TimedSnapshot, "now" | "started" | "ended">;
type MutationReply = "stale" | "conflict" | "rejected" | TimedSnapshot;
type Job = { run: () => Promise<void>; cancel: () => void; timer: ReturnType<typeof setTimeout> };
const MAX_QUEUED = 16;
const QUEUE_MS = 1_000;
const MAX_ARGUMENT_BYTES = 5 * 1024 * 1024;

class OwnershipUncertain extends Error {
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

class DurableOwnershipWriter {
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
