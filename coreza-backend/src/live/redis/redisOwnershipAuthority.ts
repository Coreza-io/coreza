import { createHash, randomUUID } from "node:crypto";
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
import { DurableOwnershipWriter, OwnershipUncertain, type IsolatedRedisTarget, type TimedSnapshot } from "./durableWriter";
import { IsolatedOwnershipJournal, type IsolatedOwnershipManifest, type RegisteredScope } from "./isolatedOwnershipJournal";
import { readInlineCheckpoint } from "./inlineRecords";
import { CLOCK_TOLERANCE_MS, fitsBootstrapQuota, LEASE_MS, readAuthorityTime, RENEW_MS,
  type OwnershipOperation } from "./ownershipTransitions";

type ActivationTarget = Extract<RecoveryDurabilityTarget, { kind: "activation" }>;
type OwnershipMethods = Pick<LiveEventAuthority, "readActivation" | "acquire" | "renew" | "beginDrain" | "release" | "markRecoveryRequired">;
type Rejection = Extract<TransitionResult<never>, { kind: "rejected" }>;
type Snapshot = { state: ActivationState; prior: TimedSnapshot; bootstrap: NonNullable<ReturnType<typeof decodeActivationBootstrap>> };
type Change<T> = { state: ActivationState; value: () => T; marker?: string; block?: PersistedRecoveryBlock };
type RunnerBinding = Readonly<{ scope: RegisteredScope; consumerId: string }>;
const uncertain = { kind: "uncertain" } as const;
const INITIAL_FENCE = "1" as Fence;
const confirmationSession = Symbol("isolated ownership confirmation");
const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

export interface IsolatedRedisOwnershipAuthority extends OwnershipMethods {
  readonly ownerId: string;
  readonly status: DurableOwnershipWriter["status"];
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
  return new RedisOwnershipAuthority(writer, journal, allowed, identity.ownerId, sessionMode);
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

    return this.execute("acquire", scope, ({ state, prior }) => {
      if (state.revision !== revision || !isDeepStrictEqual(state.ownership, ownership)) return rejected("revision_conflict");
      const previous = held(state);
      if (previous && previous.expiresAtMs > prior.now) return rejected("stale_owner");
      if (this.mode === "recovery" && !state.recoveryBlock) return rejected();
      const fence = state.ownership
        ? incrementOwnershipCounter(state.ownership.kind === "released" ? state.ownership.fence : state.ownership.lease.fence)
        : INITIAL_FENCE;
      const nextRevision = incrementOwnershipCounter(state.revision);
      if (!fence || !nextRevision) return rejected();
      const lease: OwnerLease = {
        source: state.source, ownerId, fence: fence as Fence,
        status: state.recoveryBlock ? "draining" : "active",
        expiresAtMs: prior.now + LEASE_MS,
      };
      const base = { ...state, revision: nextRevision as ActivationRevision, ownership: { kind: "held" as const, lease } };
      return state.recoveryBlock
        ? { state: { ...base, lifecycle: "recovery_required", recoveryBlock: state.recoveryBlock },
            value: () => lease, block: state.recoveryBlock }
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
      if (state.lifecycle !== "running") return rejected();
      const next = { ...lease, status: "draining" as const };
      return { state: { ...state, revision, ownership: { kind: "held", lease: next }, lifecycle: "draining" }, value: () => next };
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
