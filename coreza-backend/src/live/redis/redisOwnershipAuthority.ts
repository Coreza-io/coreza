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
  ActivationRead, ActivationRevision, ActivationState, AdmissionResult, Checkpoint, CheckpointPosition, DeliveryLocator,
  DeliveryRecord, DurabilityConfirmation, EventInput, ExecutionPermit, Fence, LiveEventAuthority, RedisEntryId,
  OwnerFence, OwnerLease, PersistedRecoveryBlock, RecoveryBlock, RecoveryDurabilityTarget,
  SourceBinding, TransitionResult,
} from "../eventLedger";
import { copySourceBinding, isSourceBinding, sameSourceBinding } from "../protectedDelivery";
import {
  actualEventInput, decodeAdmissionClaim, encodeAdmissionClaim, matchesClaimOwnership, MAX_ADMISSION_BYTES,
  snapshotEventInput, type AdmissionClaim,
} from "./admissionClaim";
import { decodeActivationBootstrap, prepareActivationBootstrap } from "./activationBootstrap";
import { decodeActivationState, encodeActivationState, incrementOwnershipCounter, isRecoveryReason } from "./activationState";
import { IsolatedOwnershipJournal, type IsolatedOwnershipManifest, type RegisteredScope } from "./isolatedOwnershipJournal";
import { readInlineCheckpoint } from "./inlineRecords";
import {
  ADMISSION_LEASE_BUDGET_MS, ADMISSION_RENEW_MS, ADMISSION_WORK_MS, CLOCK_TOLERANCE_MS, CONSUMPTION_MARGIN_MS,
  CONSUMPTION_WORK_MS, decodeOwnershipSnapshot, fitsBootstrapQuota, FSYNC_MS, LEASE_MS, OWNERSHIP_QUEUE_MS,
  OWNERSHIP_SAMPLE_MS, ownershipScripts, readAdmissionStreamScript, readAuthorityTime, readConfirmedAdmissionScript,
  readOwnershipScript, RENEW_MS, type OwnershipOperation, type OwnershipSnapshot,
} from "./ownershipTransitions";

type ActivationTarget = Extract<RecoveryDurabilityTarget, { kind: "activation" }>;
type OwnershipMethods = Pick<LiveEventAuthority, "readActivation" | "acquire" | "renew" | "beginDrain" | "release" | "markRecoveryRequired" | "admit" | "readDelivery">;
type Rejection = Extract<TransitionResult<never>, { kind: "rejected" }>;
type Snapshot = {
  state: ActivationState;
  prior: TimedSnapshot;
  bootstrap: NonNullable<ReturnType<typeof decodeActivationBootstrap>>;
  claim?: AdmissionClaim;
};
type Change<T> = { state: ActivationState; value: () => T; marker?: string; block?: PersistedRecoveryBlock };
type RunnerBinding = Readonly<{ scope: RegisteredScope; consumerId: string; admission: boolean }>;
type StreamDelivery = Readonly<{ stream: string; group: string; consumer: string; entry: RedisEntryId }>;
type StreamProof = StreamDelivery & Readonly<{ raw: Buffer }>;
type Issuance = { permit: ExecutionPermit; revision: ActivationRevision; digest: string; consuming: boolean };
type PermitConsumption = Exclude<TransitionResult<never>, { kind: "applied" }>
  | Readonly<{ kind: "synthetic_consumed"; revision: ActivationRevision }>;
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
  consumeExecutionPermit(permit: ExecutionPermit): Promise<PermitConsumption>;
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
    // Independent approval of initial 0-0 enrollment, exclusive bounded producer/reader,
    // and uninterrupted stream/group history for this exact source and consumer.
    admission?: Readonly<{ registrationRef: string; continuity: "fresh_0_0_exclusive_unchanged" }>;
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

/** Only called with the bounded, detached output of the claim codec. */
function freezeClaim<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freezeClaim(child);
    Object.freeze(value);
  }
  return value;
}

function sameSnapshotFields(expected: TimedSnapshot, current: TimedSnapshot): boolean {
  const fields = current.fields;
  const prior = expected.fields;
  return !!fields && !!prior && prior.length === fields.length && prior.every((field, i) => field.equals(fields[i]));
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
    const proof = entry.admission;
    if (proof !== undefined && (!hasExactFields(proof, ["registrationRef", "continuity"])
      || !scope.admission || proof.registrationRef !== scope.admission.registrationRef
      || proof.continuity !== "fresh_0_0_exclusive_unchanged")) throw new Error("Unapproved isolated stream continuity");
    allowed.set(scope.root, { scope, consumerId: entry.consumerId, admission: proof !== undefined });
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
    admit: authority.admit.bind(authority),
    readDelivery: authority.readDelivery.bind(authority),
    consumeExecutionPermit: authority.consumeExecutionPermit.bind(authority),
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
  private readonly permits = new Map<string, Issuance>();

  constructor(private readonly writer: DurableOwnershipWriter, private readonly journal: IsolatedOwnershipJournal,
    private readonly scopes: ReadonlyMap<string, RunnerBinding>, readonly ownerId: string,
    private readonly mode: RunnerApproval["session"]) {
    writer.onQuarantine = () => this.permits.clear();
  }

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
    const writtenAt = readAuthorityTime(prior.fields[4]);
    const row = prior.fields;
    const claim = row.length === 9 && bootstrap
      ? decodeAdmissionClaim(bootstrap, entry.attempt.bootstrapSha256, row[6], row[7], row[8], writtenAt) : null;
    if (row.length === 9 && (!scope.admission || !claim)) throw new OwnershipUncertain("snapshot");
    const state = bootstrap && decodeActivationState(bootstrap, prior.fields[2], claim ?? undefined);
    const marker = prior.fields[3].toString("utf8");
    if (!bootstrap || !state || (claim && !matchesClaimOwnership(claim, state)) || !prior.fields[3].equals(Buffer.from(marker)) ||
        !validMarker(marker, state, prior.fields[2]) ||
        (held(state)?.expiresAtMs ?? 0) - writtenAt > LEASE_MS ||
        (state.recoveryBlock?.recordedAtMs ?? 0) > writtenAt) {
      throw new OwnershipUncertain("snapshot");
    }
    const issued = this.permits.get(scope.root);
    if (issued && (issued.revision !== state.revision || issued.digest !== claim?.digest)) this.permits.delete(scope.root);
    return { prior, bootstrap, state, claim: claim ?? undefined };
  }

  async readActivation(source: SourceBinding): Promise<ActivationRead> {
    const scope = this.scope(source);
    if (!scope) return uncertain;
    return this.writer.run<ActivationRead>(async () => {
      const snap = await this.snapshot(scope);
      return snap ? { kind: "present", state: snap.state } : { kind: "absent" };
    }, uncertain, uncertain);
  }

  async readDelivery(delivery: DeliveryLocator): Promise<DeliveryRecord | null> {
    if (!hasExactFields(delivery, ["source", "entryId"])) throw new OwnershipUncertain("snapshot");
    const scope = this.scope(delivery.source);
    const entry = parseRedisEntryId(delivery.entryId);
    if (!scope || !entry) throw new OwnershipUncertain("snapshot");
    const result = await this.writer.run<DeliveryRecord | null | typeof uncertain>(async () => {
      const snap = await this.snapshot(scope);
      if (!snap) throw new OwnershipUncertain("snapshot");
      const claim = snap.claim?.claim;
      return claim?.delivery.entryId === entry ? { kind: "executing", claim } : null;
    }, uncertain, uncertain);
    if (result?.kind === "uncertain") throw new OwnershipUncertain("snapshot");
    return result;
  }

  private streamDelivery(binding: RunnerBinding, entry: RedisEntryId): StreamDelivery {
    const { streamKey, consumerGroup } = binding.scope.evidence.source.provenance;
    return { stream: streamKey, group: consumerGroup, consumer: binding.consumerId, entry };
  }

  admit(owner: OwnerFence, revision: ActivationRevision, input: EventInput,
    predecessor: CheckpointPosition): Promise<AdmissionResult> {
    if (!hasExactFields(owner, ["source", "ownerId", "fence"]) || owner.ownerId !== this.ownerId ||
        !counter(owner.fence) || !counter(revision)) return Promise.resolve(rejected("stale_owner"));
    const scope = this.scope(owner.source);
    if (!scope) return Promise.resolve(rejected("source_mismatch"));
    const binding = this.scopes.get(scope.root);
    if (!binding?.admission || this.mode !== "normal") return Promise.resolve(rejected());
    if (!hasExactFields(input, ["delivery", "identity", "payloadDigest", "input"])
        || !hasExactFields(input.delivery, ["source", "entryId"]) || !isSourceBinding(input.delivery.source)
        || !sameSourceBinding(input.delivery.source, scope.evidence.source)) return Promise.resolve(rejected("source_mismatch"));
    const entry = parseRedisEntryId(input.delivery.entryId);
    const candidate = entry && snapshotEventInput(scope.evidence.source, entry, input);
    if (!candidate || !hasExactFields(predecessor, ["stateRevision", "variableRevision", "appliedThrough"])
        || !isBoundedIdentityString(predecessor.stateRevision) || !isBoundedIdentityString(predecessor.variableRevision)
        || (predecessor.appliedThrough !== null && !parseRedisEntryId(predecessor.appliedThrough))) {
      return Promise.resolve(rejected());
    }
    const position = { ...predecessor };
    const fence = owner.fence;
    return this.writer.run<AdmissionResult>(async () => {
      const snap = await this.snapshot(scope);
      if (!snap) return rejected();
      const { state, prior } = snap;
      if (state.revision !== revision) return rejected("revision_conflict");
      const lease = held(state);
      if (!lease || lease.ownerId !== this.ownerId || lease.fence !== fence || lease.expiresAtMs <= prior.now) {
        return rejected("stale_owner");
      }
      if (state.recoveryBlock) throw new OwnershipUncertain("revalidation");
      if (state.lifecycle !== "running" || lease.status !== "active") return rejected();
      if (snap.claim) return this.redelivery(binding, snap, snap.claim, candidate);
      if (lease.expiresAtMs - prior.now < ADMISSION_LEASE_BUDGET_MS) return rejected();
      const checkpoint = snap.bootstrap.state.checkpoint;
      if (position.stateRevision !== checkpoint.stateRevision || position.variableRevision !== checkpoint.variableRevision
          || position.appliedThrough !== checkpoint.appliedThrough) return rejected();

      const delivery = this.streamDelivery(binding, candidate.delivery.entryId);
      const raw = await this.writer.readStream(scope.root, scope.quotaBytes, delivery);
      if (!raw) return rejected();
      const actual = actualEventInput(state.source, delivery.entry, raw);
      if (!actual) throw new OwnershipUncertain("snapshot");
      if (!isDeepStrictEqual(actual, candidate)) return rejected();
      const next = incrementOwnershipCounter(revision) as ActivationRevision | null;
      if (!next) return rejected();
      const claim = encodeAdmissionClaim(actual, snap.bootstrap, sha256(prior.fields![1]),
        this.ownerId, fence, next, prior.now);
      if (!claim) return rejected();
      const nextState: ActivationState = { ...state, revision: next, oldestUnresolved: actual.delivery,
        progress: { admittedOrDisposedThrough: actual.delivery.entryId, appliedThrough: null } };
      const encoded = encodeActivationState(snap.bootstrap, nextState, claim);
      if (!encoded) throw new OwnershipUncertain("snapshot");
      const current = await this.writer.mutate("admit", scope.root, scope.quotaBytes, prior, Buffer.alloc(0), encoded,
        prior.fields![3].toString("utf8"), this.ownerId, { ...delivery, raw }, claim);
      if (current === "stale") return rejected("stale_owner");
      if (current === "conflict") return rejected("revision_conflict");
      if (current === "rejected") return rejected();
      if (!leaseStillUsable(nextState, prior, current) || lease.expiresAtMs -
          Math.max(current.now, prior.now + performance.now() - prior.started + CLOCK_TOLERANCE_MS) < CONSUMPTION_MARGIN_MS) {
        throw new OwnershipUncertain("revalidation");
      }
      const permit: ExecutionPermit = Object.freeze({
        claim: freezeClaim(claim.claim),
        token: randomUUID() as ExecutionPermit["token"],
      });
      this.permits.set(scope.root, { permit, revision: next, digest: claim.digest, consuming: false });
      return { kind: "execute", permit, revision: next };
    }, rejected(), uncertain, ADMISSION_WORK_MS);
  }

  private async redelivery(binding: RunnerBinding, snap: Snapshot, retained: AdmissionClaim,
    candidate: EventInput): Promise<AdmissionResult> {
    const { scope } = binding;
    const { state, prior } = snap;
    const claim = retained.claim;
    // Both locators have already been validated against this enrolled source.
    if (candidate.delivery.entryId !== claim.delivery.entryId) return rejected();
    if (claim.input.kind !== "inline") throw new OwnershipUncertain("snapshot");
    const sameIdentityAndPayload = isDeepStrictEqual(candidate.identity, claim.identity)
      && candidate.payloadDigest === claim.payloadDigest;
    const originalInput = sameIdentityAndPayload && candidate.input.kind === "inline" && isDeepStrictEqual(candidate.input, claim.input)
      ? candidate.input : claim.input;
    const delivery = this.streamDelivery(binding, claim.delivery.entryId);
    const raw = await this.writer.readStream(scope.root, scope.quotaBytes, delivery);
    if (!raw) throw new OwnershipUncertain("snapshot");
    // Exact duplicates can supply the same canonical bytes. Timing variants and conflicting
    // candidates use the retained bytes. Only changed stream bytes establish a conflict.
    const conflict = !raw.equals(Buffer.from(originalInput.base64, "base64"));
    const issued = this.permits.get(scope.root);
    if (!conflict && issued?.revision === state.revision && issued.digest === retained.digest &&
        leaseStillUsable(state, prior, prior)) return rejected();

    const revision = incrementOwnershipCounter(state.revision) as ActivationRevision | null;
    if (!revision) throw new OwnershipUncertain("mutation");
    const block: PersistedRecoveryBlock = { reason: conflict ? "identity_conflict" : "interrupted_execution",
      blockingDelivery: claim.delivery, blockId: randomUUID(), recordedAtMs: prior.now };
    const nextState: ActivationState = { ...state, revision, lifecycle: "recovery_required", recoveryBlock: block };
    const encoded = encodeActivationState(snap.bootstrap, nextState, retained);
    if (!encoded) throw new OwnershipUncertain("snapshot");
    const current = await this.writer.mutate("admissionBlock", scope.root, scope.quotaBytes, prior, Buffer.alloc(0), encoded,
      prior.fields![3].toString("utf8"), this.ownerId, { ...delivery, raw });
    if (typeof current === "string" || !leaseStillUsable(nextState, prior, current)) throw new OwnershipUncertain("revalidation");
    this.permits.delete(scope.root);
    return { kind: "recovery_required", block, revision };
  }

  async consumeExecutionPermit(permit: ExecutionPermit): Promise<PermitConsumption> {
    // Exact object identity is required. Burn this handle before entering the asynchronous queue.
    const found = [...this.permits.entries()].find(([, issued]) => issued.permit === permit);
    if (!found || found[1].consuming) return rejected();
    const [root, issued] = found;
    issued.consuming = true;
    const binding = this.scopes.get(root)!;
    const { scope } = binding;
    try {
      return await this.writer.run<PermitConsumption>(async () => {
        if (this.permits.get(root) !== issued) return rejected();
        const snap = await this.snapshot(scope);
        if (!snap) throw new OwnershipUncertain("snapshot");
        const { state, prior, claim } = snap;
        const lease = held(state);
        if (state.revision !== issued.revision || state.lifecycle !== "running" || state.recoveryBlock
            || lease?.status !== "active" || lease.ownerId !== this.ownerId
            || lease.fence !== permit.claim.admittedBy.fence || !leaseStillUsable(state, prior, prior)) return rejected();
        if (!claim || claim.digest !== issued.digest || claim.claim.input.kind !== "inline") {
          throw new OwnershipUncertain("revalidation");
        }
        const delivery = this.streamDelivery(binding, claim.claim.delivery.entryId);
        await this.writer.checkPermissions(root, delivery);
        const current = await this.writer.read(root, scope.quotaBytes, true,
          { ...delivery, raw: Buffer.from(claim.claim.input.base64, "base64") });
        if (!sameSnapshotFields(prior, current)) throw new OwnershipUncertain("revalidation");
        if (!leaseStillUsable(state, prior, current)) return rejected("stale_owner");
        return { kind: "synthetic_consumed", revision: issued.revision };
      }, rejected(), uncertain, CONSUMPTION_WORK_MS);
    } finally {
      if (this.permits.get(root) === issued) this.permits.delete(root);
    }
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
      const encoded = encodeActivationState(snap.bootstrap, next.state, snap.claim);
      if (!encoded) throw new OwnershipUncertain("snapshot");
      const reply = await this.writer.mutate(op, scope.root, scope.quotaBytes, snap.prior, Buffer.alloc(0),
        encoded, next.marker ?? snap.prior.fields![3].toString("utf8"), this.ownerId);
      if (reply === "stale") return rejected("stale_owner");
      if (reply === "conflict") return rejected("revision_conflict");
      if (reply === "rejected") return rejected();
      if (!leaseStillUsable(next.state, snap.prior, reply)) throw new OwnershipUncertain("revalidation");
      if (next.state.revision !== snap.state.revision) this.permits.delete(scope.root);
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
    return this.execute(recoverySession ? "recoverAcquire" : "acquire", scope, ({ state, prior, claim }) => {
      if (state.revision !== revision || !isDeepStrictEqual(state.ownership, ownership)) return rejected("revision_conflict");
      const previous = held(state);
      if (previous && previous.expiresAtMs > prior.now) return rejected("stale_owner");
      let block = state.recoveryBlock;
      if ((recoverySession || claim) && !block) {
        if (!previous || (state.lifecycle !== "running" && state.lifecycle !== "draining")) return rejected();
        block = {
          reason: claim ? "interrupted_execution" : "unverified_authority",
          blockingDelivery: claim ? claim.claim.delivery : null,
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
    decide: (snapshot: Snapshot, lease: OwnerLease, nextRevision: ActivationRevision, operation: OwnershipOperation) =>
      Change<T> | Rejection):
    Promise<TransitionResult<T>> {
    if (!hasExactFields(owner, ["source", "ownerId", "fence"]) ||
        owner.ownerId !== this.ownerId || !counter(owner.fence) || !counter(revision)) {
      return Promise.resolve(rejected("stale_owner"));
    }
    const scope = this.scope(owner.source);
    if (!scope) return Promise.resolve(rejected("source_mismatch"));
    const fence = owner.fence;
    const operation = op === "renew" && this.mode === "normal" && this.scopes.get(scope.root)?.admission
      ? "renewAdmission" : op;
    return this.execute(operation, scope, (snap) => {
      const { state, prior } = snap;
      if (state.revision !== revision) return rejected("revision_conflict");
      const lease = held(state);
      if (!lease || lease.ownerId !== this.ownerId || lease.fence !== fence || lease.expiresAtMs <= prior.now) {
        return rejected("stale_owner");
      }
      if (this.mode === "recovery" && !state.recoveryBlock) return rejected();
      const next = operation === "reaffirm" ? state.revision : incrementOwnershipCounter(state.revision);
      return next ? decide(snap, lease, next as ActivationRevision, operation) : rejected();
    });
  }

  renew(owner: OwnerFence, expectedRevision: ActivationRevision): Promise<TransitionResult<OwnerLease>> {
    return this.withOwner("renew", owner, expectedRevision, ({ state, prior, claim }, lease, revision, operation) => {
      const window = operation === "renewAdmission" && state.lifecycle === "running" && lease.status === "active"
        && !state.recoveryBlock && !claim ? ADMISSION_RENEW_MS : RENEW_MS;
      const expiresAtMs = prior.now + LEASE_MS;
      if (lease.expiresAtMs - prior.now > window || expiresAtMs <= lease.expiresAtMs) return rejected();
      const next = { ...lease, expiresAtMs };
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
    return this.withOwner("release", owner, expectedRevision, ({ state, claim }, lease, revision) => {
      if (claim && !state.recoveryBlock) return rejected();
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
  onQuarantine?: () => void;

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
