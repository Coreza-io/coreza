import { decimal } from "../../portfolio/decimal";
import { CONTROL_BYTES, MAX_RENEWALS, MAX_CONTINUOUS_COUNT, decodeRetentionProjection, orderedProvenanceDigest, ISOLATED_FINANCIAL_TIMING, ISOLATED_FINANCIAL_RUNWAY_MS, isolatedFinancialHasRunway, isolatedFinancialCandidateCutoff, isolatedFinancialDemandDeadline, ORDERED_TIMING, OUTCOME_ACK_BUDGET_MS, orderedLeaseCeiling, type PublisherIdentity, type PublisherTarget, type SourceControl } from "../../../market-stream-service/ordered-source.cjs";
import { createHash, randomUUID } from "node:crypto";
import Redis from "ioredis";
import { sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { compareRedisEntryIds, hasExactFields, isBoundedIdentityString, isCanonicalUuid, parseRedisEntryId, sameStreamProvenance } from "../eventIdentity";
import type {
  ActionId, ActionIdentity, ActivationRead, ActivationRevision, ActivationState, AdmissionResult, Checkpoint, CheckpointPosition, DeliveryLocator,
  DeliveryRecord, DurabilityConfirmation, EventInput, ExecutionPermit, Fence, LiveEventAuthority, RedisEntryId,
  InvalidDelivery, OwnerFence, OwnerLease, PersistedRecoveryBlock, RecoveryBlock, RecoveryDurabilityTarget, DispatchPermit,
  DispatchResult, EventClaim, EventId, Sha256Digest, SourceBinding, TransitionResult,
} from "../eventLedger";
import { readProtectedEnvelope } from "../protectedJson";
import { bindProtectedPortfolioRead, type ProtectedPortfolioEventRead } from "../protectedPortfolioRead";
import { copySourceBinding, isSourceBinding, protectedHistoryClaimArguments, sameSourceBinding } from "../protectedDelivery";
import {
  actualEventInput, decodeAdmissionClaim, encodeAdmissionClaim, matchesClaimOwnership,
  snapshotEventInput, type AdmissionClaim,
} from "./admissionClaim";
import { decodeActivationBootstrap, prepareActivationBootstrap } from "./activationBootstrap";
import { decodeActivationState, encodeActivationState, incrementOwnershipCounter, isRecoveryReason } from "./activationState";
import {
  conservativeAuthorityTime, financialSnapshotDigest, openDurableOwnershipWriter, OwnershipUncertain, sameSnapshotFields,
  type DurableOwnershipWriter, type FinancialChange, type FinancialProof, type OutcomeFinancialProof, type FinancialRecoveryScope, type FinancialRoot,
  type FinancialSnapshot, type IsolatedRedisTarget,
  type StreamDelivery, type TimedSnapshot, type Uncertainty, type SourceKeys, type RetentionRows,
} from "./durableOwnershipWriter";
import { IsolatedOwnershipJournal, type IsolatedOwnershipManifest, type RegisteredScope } from "./isolatedOwnershipJournal";
import { controlRecord, decodeControl, decodeCoverage, orderedScope, retention, sourceKeys,
  type OrderedProof, type OrderedScope, type SourceGap } from "./orderedSourceRecovery";
import { readInlineCheckpoint } from "./inlineRecords";
import { encodeRecord } from "./recordBytes";
import { compactOutcomePrefix, candidateOutcomeAnchor, completeOutcome, completeSyntheticEvent, encodeOutcomeLedger, encodeOutcomeState, outcomeDisposed, outcomeInput,
  OUTCOME_RECORD_LIMIT, readOutcomeLedger, readStatefulOutcomeCheckpoint, outcomeOrdinalBase, outcomeBootstrapCheckpoint, blockedCommittedOutcome,
  supportsOutcomeBootstrap, type OutcomeLedger, type OutcomeRecord, type OutcomeState } from "./outcomeLedger";
import { inventoryDigest, readActiveRetentionIntent, retentionProjections, type ActiveRetentionIntent } from "./activeRetention";
import { outcomeWorkflowPredecessor, prepareOutcomeWorkflow, runOutcomeWorkflow, supportsOutcomeWorkflowInput,
  type ProtectedOutcomeWorkflow } from "../protectedOutcomeWorkflow";
import { isOrderDigest, orderAccountKey, orderDigest, readOrderAccount, readOrderSlot, resolveOrderRequest,
  type FinancialNoEffect, type FinancialOutcomeEffect, type FinancialRejectionReason, type IsolatedOrderResult, type OrderSlot, type ResolvedOrder } from "../orderIdentity";
import {
  accountHasAttempt, approvedOrderAction, attemptId, decodeFinancialState, financialAllocation, fitsReservation, fitsSequentialReservation, hasRecoveryCapacity,
  INITIAL_FINANCIAL_STATE, INITIAL_RECOVERY_STATE, MAX_FINANCIAL_ACTIONS, nextFinancialState, orderIntent, recoveryTerms, scopedOrderEvidence, settledOrderPredecessors,
  type FinancialState, type OrderEvidence, type RetainedOrder,
} from "./orderIntentState";
import { appendRecovery, MAX_RECOVERY_GRANTS, preflightRecoveryGrant, readRecoveryApproval, readRecoveryObservation,
  RECOVERY_LEASE_MS, RecoveryCapacity, recoveryApprovalDigest, recoveryCompletionReceipt, preparedAbortEvidence, preparedAbortOutcomeBinding, isPreparedAbort, recoveryProjectionHead, RecoveryWaiting,
  type RecoveryApproval, type RecoveryBook, type RecoveryGrant } from "./orderRecovery";
import { PortfolioManager, type ProtectedPortfolioScope, type ProtectedPortfolioView } from "../../simulation/PortfolioManager";
import { createLogger } from "../../utils/logger";
import { projectProtectedPortfolio } from "./protectedPortfolioProjection";
import { financialAuthorityAnchor, ProtectedPortfolioContinuity } from "./protectedPortfolioContinuity";
import {
  ADMISSION_LEASE_BUDGET_MS, ADMISSION_RENEW_MS, ADMISSION_WORK_MS, CLOCK_TOLERANCE_MS, CONSUMPTION_MARGIN_MS,
  CONSUMPTION_WORK_MS, fitsBootstrapQuota, LEASE_MS, readAuthorityTime, RENEW_MS, type OwnershipOperation,
  EMPTY_OUTCOME_STATE, FINANCIAL_OUTCOME_TIMING, fitsOutcomeBootstrapQuota, FSYNC_MS, OUTCOME_WORKFLOW_MS, OWNERSHIP_QUEUE_MS,
} from "./ownershipTransitions";

export type { IsolatedRedisTarget } from "./durableOwnershipWriter";

const { openRedis } = require("../../../market-stream-service/redis-market.cjs") as {
  openRedis(redis: typeof Redis, route: Readonly<{ REDIS_MARKET_STREAM_URL: string }>, usage: "market_stream"): Redis;
};

const portfolioLogger = createLogger("ProtectedPortfolio");

type ActivationTarget = Extract<RecoveryDurabilityTarget, { kind: "activation" }>;
type OwnershipMethods = Pick<LiveEventAuthority, "readActivation" | "acquire" | "renew" | "beginDrain" | "release" | "markRecoveryRequired" | "admit" | "readDelivery">;
type Rejection = Extract<TransitionResult<never>, { kind: "rejected" }>;
type Snapshot = {
  state: ActivationState;
  prior: TimedSnapshot;
  bootstrap: NonNullable<ReturnType<typeof decodeActivationBootstrap>>;
  claim?: AdmissionClaim;
  outcome?: OutcomeLedger;
};
type Change<T> = { state: ActivationState; value: () => T; marker?: string; block?: PersistedRecoveryBlock };
type RenewalApproval = Readonly<{ kind: "renew"; reservationId: string;
  control: string; activationRevision: ActivationRevision; publisher: PublisherIdentity; readerOwner: string;
  continuity: () => PublisherIdentity | null }>;
type RenewalResult = SourceChangeResult | Readonly<{ kind: "deferred" }> |
  Readonly<{ kind: "no_write"; reason: "pre_send" | "script_conflict" }> | typeof uncertain;
type RenewalInspection = Readonly<{ kind: "predecessor" | "successor"; control: string;
  activationRevision: ActivationRevision; notBeforeMs: number; confirmed: boolean }> | typeof uncertain;
type OrderedApproval =
  | Readonly<{ kind: "initialize"; reservationId: null }>
  | Readonly<{ kind: "resumeInitialization"; reservationId: string }>
  | Readonly<{ kind: "reader"; reservationId: string; control: string; publisher: PublisherIdentity;
      continuity: () => PublisherIdentity | null }>
  | Readonly<{ kind: "inspect"; reservationId: string;
      recovery?: Readonly<{ control: string; activationStateSha256: string; reclaim?: "verified_pel_only" }> }>
  | RenewalApproval
  | Readonly<{ kind: "activeTrim"; reservationId: string; control: string; publisher: PublisherIdentity;
      readerOwner: string; continuity: () => PublisherIdentity | null }>
  | Readonly<{ kind: "recoverTrim"; reservationId: string; control: string; operation: string; intentSha256: string }>
  | Readonly<{ kind: "inspectTrim"; reservationId: string; control: string }>
  | Readonly<{ kind: "inspectRenewal"; reservationId: string; control: string }>
  | Readonly<{ kind: "openPublisher"; reservationId: string; control: string; publisher: PublisherIdentity }>
  | Readonly<{ kind: "terminal"; reservationId: string; control: string; activationStateSha256: string;
      disposition: "cancelled" | "failed" }>
  | Readonly<{ kind: "grant"; reservationId: string; control: string; activationRevision: ActivationRevision }>
  | Readonly<{ kind: "retire"; reservationId: string; control: string; activationRevision: ActivationRevision;
      clean?: Readonly<{ publisher: PublisherIdentity; lastEntryId: RedisEntryId | null }> }>
  | Readonly<{ kind: "pause"; reservationId: string; control: string; activationRevision: ActivationRevision;
      evidence: Readonly<{ reason: SourceGap; entryId: string | null; publisher?: PublisherIdentity; openingControl?: string }> }>;
type RunnerBinding = Readonly<{ scope: RegisteredScope; consumerId: string; admission: boolean; ordered?: OrderedApproval;
  producerExpiresAtMs?: number }>;
type Issuance = { permit: ExecutionPermit; revision: ActivationRevision; digest: string; consuming: boolean; ordered?: OrderedProof; consumerId?: string };
type PermitConsumption = Exclude<TransitionResult<never>, { kind: "applied" }>
  | Readonly<{ kind: "synthetic_consumed"; revision: ActivationRevision }>;
type Failure = Exclude<TransitionResult<never>, { kind: "applied" }>;
const uncertain = Object.freeze({ kind: "uncertain" } as const);
const INITIAL_FENCE = "1" as Fence;
const OUTCOME_REDUCER_MS = 1_000;
const OUTCOME_COMPLETION_MS = 8_000;
const OUTCOME_JOB_MS = OWNERSHIP_QUEUE_MS + ADMISSION_WORK_MS + OUTCOME_REDUCER_MS + OUTCOME_COMPLETION_MS;
const OUTCOME_FOLLOWUP_MS = ORDERED_TIMING.outcomeFollowupMs;

function outcomeLeaseCeiling(scope: RegisteredScope): number {
  return orderedScope(scope) ? orderedLeaseCeiling(scope.admission.timingProfile, scope.admission.maxAgeMs) : LEASE_MS;
}

function outcomeExecutionBudget(workflow?: ProtectedOutcomeWorkflow): number {
  return workflow?.financialSlot ? FINANCIAL_OUTCOME_TIMING.totalMs :
    OUTCOME_JOB_MS - OUTCOME_REDUCER_MS + (workflow ? OUTCOME_WORKFLOW_MS : OUTCOME_REDUCER_MS);
}

function financialStageDeadline(end: number, stageMs: number, downstreamMs = 0): number {
  const deadline = performance.now() + stageMs;
  if (deadline + downstreamMs >= end) throw new OwnershipUncertain("revalidation");
  return deadline;
}

const confirmationSession = Symbol("isolated ownership confirmation");
const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

const effectSession = Symbol("isolated synthetic order effects");
const isolatedOrderAuthorities = new WeakSet<IsolatedRedisOwnershipAuthority>();
export type SyntheticOrderEffects = Readonly<{ eventId: EventId; [effectSession]: true }>;
type FinancialNoEffectDecision = Pick<FinancialNoEffect, "nodeId" | "actionId" | "reason" | "fingerprint"> &
  Readonly<{ decisionRootDigest?: Sha256Digest }>;
type OrderEffectsStart = Readonly<{ kind: "effects"; context: SyntheticOrderEffects }>;
type Effect = {
  handle: SyntheticOrderEffects;
  binding: RunnerBinding;
  claim: EventClaim;
  revision: ActivationRevision;
  prior: TimedSnapshot;
  expiresAtMs: number;
  prepareRetries: Map<ActionId, ResolvedOrder>;
} & ({ claimDigest: string; outcome?: undefined } |
  { outcome: Readonly<{ slot: OrderSlot; proof: OutcomeFinancialProof; decisionDeadline: number; decisionOpen: () => boolean }> });
type FinancialApproval = Readonly<{
  domainId: string;
  isolation: "exclusive_synthetic_storage_continuity";
  journal: "fresh" | "known";
  reservationId: string | null;
  rootDigest: Sha256Digest | null;
  uncertainty?: Readonly<{ actionId: ActionId; evidence: Sha256Digest }>;
}>;
type FinancialSession = Readonly<{ approval: FinancialApproval; root: FinancialRoot;
  recovery?: Readonly<{ approval: RecoveryApproval; scope: FinancialRecoveryScope }> }>;
type FinancialReceipt = Readonly<{ financialRevision: string; rootDigest: Sha256Digest }>;
type PortfolioEventSnapshot = Pick<ProtectedPortfolioView, "revision" | "digest">;
type PortfolioEventAccess = Readonly<{ claim: EventClaim; reader: ProtectedPortfolioEventRead }>;
type FinancialInventory = FinancialReceipt & Readonly<{
  generation: string;
  orders: readonly Readonly<{ order: OrderEvidence; observed: readonly Sha256Digest[]; pendingAbortRelease?: true }>[];
}>;
type FinancialResult = Failure | Readonly<{
  kind: "prepared" | "existing" | "reconcile";
  order: OrderEvidence;
}> | Readonly<{ kind: "ineligible"; reason: Exclude<FinancialRejectionReason, "invalid_request">;
  order?: OrderEvidence; decisionRootDigest?: Sha256Digest }>;
type FinancialBlockResult = Readonly<{
  kind: "blocked";
  reason: "identity_conflict" | "unknown_effect";
  eventBlock: "confirmed" | "uncertain";
}>;
type PendingFinancialBlock = Omit<FinancialBlockResult, "eventBlock">;
type DispatchAuthorization = DispatchResult | FinancialBlockResult | Extract<FinancialResult, { kind: "ineligible" }>;
type FinancialInitialization = Failure | (FinancialReceipt & Readonly<{ kind: "initialized"; reservationId: string }>);
type FinancialRead = Failure | Readonly<{ kind: "absent" }> | Readonly<{ kind: "present"; order: OrderEvidence }>;
type DispatchConsumption = Failure | Readonly<{ kind: "synthetic_consumed"; attemptId: string }>;
type DispatchHandle = { permit: DispatchPermit; effect: Effect; receipt: FinancialReceipt };
type VerifiedFinancial = { root: FinancialSnapshot; state: FinancialState; receipt: FinancialReceipt; pendingAbortReleases?: readonly string[] };
type RecoverySlot = `financial_recovery_${1 | 2 | 3 | 4}`;
type LocalRecovery = Readonly<{ grant: RecoveryGrant }>;
type ReconciliationResult = Failure | Readonly<{ kind: "ineligible"; reason: "evidence" | "capacity" | "projection" }> |
  Readonly<{ kind: "waiting"; reason: "execution_evidence"; order: OrderEvidence }> |
  (FinancialReceipt & Readonly<{ kind: "granted" | "reconciled" | "observed"; fence: number; order: OrderEvidence }>);

function outcomeAttemptEvidence(claim: EventClaim,
  attempt: Pick<DispatchPermit["attempt"], "actionId" | "fingerprint" | "attemptId">, receipt: FinancialReceipt) {
  // The financial digest commits the exact attempt bytes. Bind the outcome fields
  // separately so a read-only recovery or reporting session can verify them.
  return encodeRecord(["coreza.live.financial-outcome-attempt.v1", claim.identity.eventId, claim.delivery.entryId,
    claim.input.digest, claim.admittedBy, attempt.actionId, attempt.fingerprint, attempt.attemptId,
    receipt.financialRevision, receipt.rootDigest]);
}

function financialReceipt(root: FinancialSnapshot): FinancialReceipt {
  if (!root.fields) throw new OwnershipUncertain("snapshot");
  return { financialRevision: root.fields[3].toString("ascii"), rootDigest: financialSnapshotDigest(root) };
}

function recoverySlot(fence: number): RecoverySlot {
  return ("financial_recovery_" + fence) as RecoverySlot;
}

type SourceChangeResult = Readonly<{ kind: "confirmed"; control: string }>;
type OutcomeInitializationResult = SourceChangeResult | Rejection | typeof uncertain | Readonly<{ kind: "claim_absent" }>;
export type ActiveRetentionInspection = Readonly<{ kind: "interrupted"; control: string; operation: string; intentSha256: string;
  sequence: number; physical: "pre" | "post"; confirmed: boolean; notBeforeMs: number }> | typeof uncertain;
export type ActiveRetentionResult = Readonly<{ kind: "reclaimed"; projection: string }> | Readonly<{ kind: "deferred" }> | typeof uncertain;
export type OutcomeLifecycleInspection = Readonly<{
  kind: "waiting" | "renewal_pending" | "trim_pending" | "recover" | "recover_blocked" | "idle" | "blocked" | "retired";
  control: string;
  revision: ActivationRevision;
  stateSha256: string;
}> | Readonly<{ kind: "repair_required" }> | typeof uncertain;
// An unread row is not an admitted delivery. The caller must await adoption
// and explicitly request another step; this result never authorizes replay.
/** Opt-in barrier for the independently provisioned isolated financial fixture. */
export type IsolatedPortfolioFixtureBarrier = Readonly<{
  entryId: RedisEntryId;
  admitted: (boundary: Readonly<{ deadline: number; signal: AbortSignal }>) => void;
  decisionStarted?: () => void;
  released: Promise<void>;
}>;

export type OutcomeStepResult = TransitionResult<DeliveryRecord> | Readonly<{
  kind: "renewal_deferred"; entryId: RedisEntryId; completion: Promise<"adopted" | "unavailable">;
}>;
type OutcomeHistoryWork = Readonly<{ kind: "publish" | "clean"; delivery: DeliveryLocator }>;
type OutcomeHistorySync = "published" | "deferred" | "uncertain" | "conflict" | "ineligible";
type OutcomeRecovery = TransitionResult<DeliveryRecord> |
  Readonly<{ kind: "retained"; value: DeliveryRecord; revision: ActivationRevision }>;
type OrderedStepResult = Readonly<{ kind: "candidate"; input: EventInput } |
  { kind: "waiting"; cursor: RedisEntryId | "0-0" } | { kind: "blocked"; block: PersistedRecoveryBlock } |
  { kind: "unresolved"; entryId: RedisEntryId } | { kind: "inactive" }> | typeof uncertain;
type SourceInspection = ReturnType<typeof retention> & Readonly<{
  kind: "verified";
  lifecycle: SourceControl["lifecycle"];
  registration: "attempted" | "confirmed";
  producer: "authorized" | "inactive";
  reader: "approved" | "inspection_only";
  pauseReason: SourceGap | null;
  possibleGapEntryId: RedisEntryId | null;
  block: PersistedRecoveryBlock | null;
  oldestUnresolved: RedisEntryId | null;
  scanStatus: "idle" | "scanning" | "backoff";
  cursor: RedisEntryId | "0-0";
}>;

function snapshotPublisher(identity: PublisherIdentity): PublisherIdentity {
  return Object.freeze({ ...identity, target: Object.freeze({ ...identity.target }) });
}

function leaseSlot(record: SourceControl): "producer" | `lease_${number}` {
  return record.lease ? `lease_${record.lease.revision}` : "producer";
}

function leaseBinding(opening: PublisherIdentity, owner: string, consumer: string) {
  return sha256(encodeRecord([sha256(publisherEvidence(opening)), owner, consumer]));
}

function publisherEvidence(identity: PublisherIdentity): Buffer {
  const { connectionId, provenanceSha256, manifest, journalIdentity, journalId, control, target, principal } = identity;
  const { host, port, version, runId, processId, database, executable, executableSha256,
    dataDirectory, memoryBudgetBytes, diskReserveBytes } = target;
  return Buffer.from(JSON.stringify({
    connectionId, provenanceSha256, manifest, journalIdentity, journalId, control, principal,
    target: { host, port, version, runId, processId, database, executable, executableSha256,
      dataDirectory, memoryBudgetBytes, diskReserveBytes },
  }));
}

export type OutcomeStopBoundary = Readonly<{ publisher: PublisherIdentity; control: string; lastEntryId: string | null }>;
export type OutcomeDrainBoundary = OutcomeStopBoundary & Readonly<{ deadline: number }>;
export type OutcomeDrainAck = Readonly<{ control: string; stateSha256: string; entryId: RedisEntryId; deadline: number }>;

function stopEvidence(reservationId: string, boundary: OutcomeStopBoundary, stateSha256: string): Buffer {
  return encodeRecord({ version: 1, reservationId, control: boundary.control,
    publisher: JSON.parse(publisherEvidence(boundary.publisher).toString("utf8")), lastEntryId: boundary.lastEntryId,
    stateSha256 });
}

export function matchesOutcomeStop(encoded: string | undefined, reservationId: string, control: string,
  clean: Readonly<{ publisher: PublisherIdentity; lastEntryId: RedisEntryId | null }> | undefined): boolean {
  if (!encoded || encoded.length > 4 * Math.ceil(32 * 1024 / 3) || !clean) return false;
  try {
    const raw = Buffer.from(encoded, "base64");
    if (raw.toString("base64") !== encoded) return false;
    const value: unknown = JSON.parse(raw.toString("utf8"));
    return hasExactFields(value, ["version", "reservationId", "control", "publisher", "lastEntryId", "stateSha256"]) &&
      value.version === 1 && value.reservationId === reservationId && value.control === control &&
      value.lastEntryId === clean.lastEntryId && (value.lastEntryId === null || !!parseRedisEntryId(value.lastEntryId)) &&
      typeof value.stateSha256 === "string" && /^[a-f0-9]{64}$/.test(value.stateSha256) &&
      isDeepStrictEqual(value.publisher, JSON.parse(publisherEvidence(clean.publisher).toString("utf8")));
  } catch { return false; }
}

export interface IsolatedRedisOwnershipAuthority extends OwnershipMethods {
  readonly ownerId: string;
  readonly status: "ready" | Uncertainty;
  readonly uncertainPendingIds: readonly RedisEntryId[];
  initializeOutcomeRuntime(source: SourceBinding, checkpoint: Checkpoint): Promise<SourceChangeResult | Rejection | typeof uncertain>;
  initializeOrderedSource(source: SourceBinding, checkpoint: Checkpoint): Promise<SourceChangeResult | Rejection | typeof uncertain>;
  authorizeOrderedPublisher(source: SourceBinding, identity: PublisherIdentity): Promise<Readonly<{ connectionId: string }> | null>;
  renewProducerGrant(source: SourceBinding, deadline: number, financialDemand?: boolean): Promise<RenewalResult>;
  inspectInterruptedRenewal(source: SourceBinding): Promise<RenewalInspection>;
  changeOrderedSource(source: SourceBinding, reason?: SourceGap, possibleEntryId?: string | null): Promise<SourceChangeResult | Rejection | typeof uncertain>;
  /**
   * Caller runs one step at a time with the independently current owner/fence/revision.
   * On waiting, schedule the next step after 250 ms, including nonterminal empty pages.
   * Stop on any other result, abort, or close. Cancellation stops future steps only.
   * Settle the outstanding step before release. Renewal and candidate handling are explicit.
   */
  stepOrderedSource(owner: OwnerFence, revision: ActivationRevision): Promise<OrderedStepResult>;
  inspectOrderedSource(source: SourceBinding): Promise<SourceInspection | Readonly<{ kind: "gap" | "uninitialized" }> | typeof uncertain>;
  inspectOutcomeLifecycle(source: SourceBinding): Promise<OutcomeLifecycleInspection>;
  resumeOutcomeInitialization(source: SourceBinding): Promise<OutcomeInitializationResult>;
  executeOutcomeEvent(source: SourceBinding, fixture?: IsolatedPortfolioFixtureBarrier): Promise<OutcomeStepResult>;
  bindFinancialRenewal(source: SourceBinding, request: (deadline: number) => Promise<string | null> | null): boolean;
  withOutcomeMaintenance(source: SourceBinding, work: () => Promise<string | null>): Promise<string | null>;
  drainOutcome(source: SourceBinding, begin: () => Promise<OutcomeDrainBoundary | null> | OutcomeDrainBoundary | null,
    stop: () => OutcomeStopBoundary | null, ack: (expected: OutcomeDrainAck) => Promise<boolean>): Promise<OutcomeStopBoundary | null>;
  recoverOutcome(source: SourceBinding, drain?: Readonly<{ entryId: RedisEntryId; deadline: number }>): Promise<OutcomeRecovery>;
  confirmTerminal(source: SourceBinding): Promise<Readonly<{ digest: string; status: "failed" | "cancelled" }> | null>;
  readReportableDelivery(delivery: DeliveryLocator): Promise<Extract<DeliveryRecord, { kind: "committed" }> | null>;
  pendingOutcomeHistory(): Promise<readonly OutcomeHistoryWork[]>;
  syncOutcomeHistory(delivery: DeliveryLocator, signal?: AbortSignal): Promise<OutcomeHistorySync>;
  cleanOutcomeHistory(delivery: DeliveryLocator): Promise<"cleaned" | "deferred" | "uncertain">;
  compactOutcomeHistory(source: SourceBinding): Promise<"compacted" | "deferred" | "uncertain">;
  trimSealedOutcome(source: SourceBinding): Promise<"trimmed" | "retained" | "deferred" | "uncertain">;
  reclaimActiveOutcome(source: SourceBinding, deadline: number): Promise<ActiveRetentionResult>;
  inspectInterruptedRetention(source: SourceBinding): Promise<ActiveRetentionInspection>;
  bootstrap(source: SourceBinding, checkpoint: Checkpoint): Promise<TransitionResult<ActivationState>>;
  reaffirmDurability(owner: OwnerFence, expected: ActivationRevision, target: ActivationTarget):
    Promise<TransitionResult<DurabilityConfirmation<ActivationTarget>>>;
  consumeExecutionPermit(permit: ExecutionPermit): Promise<PermitConsumption>;
  initializeFinancialDomain(): Promise<FinancialInitialization>;
  beginSyntheticOrderEffects(permit: ExecutionPermit): Promise<Failure | OrderEffectsStart>;
  prepareOrderIntent(context: SyntheticOrderEffects, slot: OrderSlot, request: unknown): Promise<FinancialResult | FinancialBlockResult>;
  authorizeOrderDispatch(context: SyntheticOrderEffects, slot: OrderSlot, request: unknown): Promise<DispatchAuthorization>;
  consumeDispatchPermit(permit: DispatchPermit): Promise<DispatchConsumption>;
  recordUnknownOrder(context: SyntheticOrderEffects, actionId: ActionId, attempt: string): Promise<Failure | FinancialBlockResult>;
  readFinancialInventory(source: SourceBinding): Promise<FinancialInventory | null>;
  readProtectedPortfolio(source: SourceBinding): Promise<ProtectedPortfolioView | null>;
  openProtectedPortfolioEvent(delivery: DeliveryLocator, view: ProtectedPortfolioView | null,
    expected: PortfolioEventSnapshot): PortfolioEventAccess | null;
  readOrderIntent(source: SourceBinding, lookup: unknown): Promise<FinancialRead>;
  beginFinancialRecovery(): Promise<ReconciliationResult>;
  reconcileOrderObservation(observation: unknown): Promise<ReconciliationResult>;
  projectRecoveredOrder(): Promise<ReconciliationResult>;
  completeFinancialRecovery(): Promise<ReconciliationResult>;
  close(): void;
  closeAndDrain(): Promise<void>;
}

/** The BrokerExecutor seam accepts only a façade issued by this authority. */
export function consumeIsolatedBrokerDispatch(authority: IsolatedRedisOwnershipAuthority, permit: DispatchPermit):
  Promise<DispatchConsumption> {
  return isolatedOrderAuthorities.has(authority) ? authority.consumeDispatchPermit(permit) : Promise.resolve(rejected());
}

/** Both financial paths bind a permit to one in-memory handle. Losing the
 * handle never permits retrying the retained potentially sent attempt. */
export function issueBrokerDispatchPermit(attempt: DispatchPermit["attempt"]): DispatchPermit {
  return freezeClaim({ attempt, token: randomUUID() as DispatchPermit["token"] });
}

export function burnBrokerDispatchPermit<T extends { permit: DispatchPermit }>(
  issued: T | undefined, permit: DispatchPermit, clear: () => void,
): T | undefined {
  if (!issued || issued.permit !== permit) return undefined;
  clear();
  return issued;
}

export function executeIsolatedOutcomeEvent(authority: IsolatedRedisOwnershipAuthority, source: SourceBinding,
  fixture?: IsolatedPortfolioFixtureBarrier): Promise<OutcomeStepResult> {
  return isolatedOrderAuthorities.has(authority) ? authority.executeOutcomeEvent(source, fixture) : Promise.resolve(rejected());
}

export function initializeIsolatedOutcome(authority: IsolatedRedisOwnershipAuthority, source: SourceBinding, checkpoint: Checkpoint):
  Promise<SourceChangeResult | Rejection | typeof uncertain> {
  return isolatedOrderAuthorities.has(authority) ? authority.initializeOutcomeRuntime(source, checkpoint) : Promise.resolve(rejected());
}

export async function confirmIsolatedTerminal(authority: IsolatedRedisOwnershipAuthority, source: SourceBinding) {
  return isolatedOrderAuthorities.has(authority) ? authority.confirmTerminal(source) : null;
}

/** Only a retained committed record from this authority can feed protected SQL publication. */
export async function readIsolatedCommittedDelivery(authority: IsolatedRedisOwnershipAuthority, delivery: DeliveryLocator):
  Promise<Extract<DeliveryRecord, { kind: "committed" }> | null> {
  if (!isolatedOrderAuthorities.has(authority)) return null;
  return authority.readReportableDelivery(delivery);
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

export type RunnerApproval = Readonly<{
  identity: ContinuityIdentity;
  session: "normal" | "recovery" | "initialization" | "control" | "financialRecovery" | "financialInspection" |
    "outcomeControl" | "outcomeExecution" | "outcomeAck" | "outcomeReporting" | "outcomeRetention";
  /** Independent attestation of exclusive synthetic enrollment and retained storage history. */
  financial?: FinancialApproval;
  reconciliation?: RecoveryApproval;
  scopes: readonly Readonly<{
    source: SourceBinding;
    consumerId: string;
    journal: "fresh" | "attempted" | "known";
    reservationId: string | null;
    // Independent approval of initial 0-0 enrollment, exclusive bounded producer/reader,
    // and uninterrupted stream/group history for this exact source and consumer.
    ordered?: OrderedApproval;
    admission?: Readonly<{ registrationRef: string; continuity: "fresh_0_0_exclusive_unchanged" }>;
  }>[];
}>;

type ApprovalPurpose = "renew" | "activeTrim" | "recoverTrim" | "inspectTrim" |
  "inspectRenewal" | "compact" | "report" | "resumeInitialization" | "recoverOutcome" | "sealOutcome" | "confirmTerminal" | "inspectFinancial" | "reconcileFinancial";

export type IsolatedOwnershipOptions = Readonly<{
  marketUrl: string;
  target: IsolatedRedisTarget;
  manifest: IsolatedOwnershipManifest;
  manifestSha256: string;
  journalDirectory: string;
  /** An independent fixture owner verifies enrollment, storage history and old-writer isolation on restart. */
  authorize: (identity: ContinuityIdentity, signal?: AbortSignal, source?: SourceBinding,
    purpose?: ApprovalPurpose, evidence?: Readonly<{ stop: string }> | Readonly<{ financial: Pick<RecoveryApproval,
      "actionId" | "attemptId" | "generation" | "observations"> & { rootDigest: Sha256Digest } }>) => Promise<RunnerApproval | null>;
  /** Cancels construction and work on an opened protected outcome session. */
  signal?: AbortSignal;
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
  const { authorize, marketUrl, manifestSha256, journalDirectory, signal } = options;
  signal?.throwIfAborted();
  const target = Object.freeze({ ...options.target });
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

  const publisherTarget: PublisherTarget = Object.freeze({ host: "127.0.0.1", port, version: target.version,
    runId: target.runId, processId: target.processId, database: target.database, executable: target.executable,
    executableSha256: target.executableSha256, dataDirectory: target.dataDirectory,
    memoryBudgetBytes: target.memoryBudgetBytes, diskReserveBytes: target.diskReserveBytes });
  const journal = await IsolatedOwnershipJournal.open(journalDirectory, manifest, manifestSha256);
  signal?.throwIfAborted();
  const identity = Object.freeze({
    ownerId: randomUUID(), manifestSha256, journalIdentity: journal.identity, journalId: manifest.journalId,
    authorityEpoch: manifest.authorityEpoch, runId: target.runId, processId: target.processId, database: target.database,
    port, principal: target.principal,
  });
  const approval = await authorize(identity, signal);
  signal?.throwIfAborted();
  if (!approval || !isDeepStrictEqual(approval.identity, identity) ||
      !["normal", "recovery", "initialization", "control", "financialRecovery", "financialInspection", "outcomeControl", "outcomeExecution", "outcomeAck", "outcomeReporting", "outcomeRetention"].includes(approval.session) ||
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
      || scope.admission?.kind !== "exclusive_synthetic_v1" || proof.registrationRef !== scope.admission.registrationRef
      || proof.continuity !== "fresh_0_0_exclusive_unchanged")) throw new Error("Unapproved isolated stream continuity");
    const approved = entry.ordered;
    const outcomeSession = sessionMode === "outcomeControl" || sessionMode === "outcomeExecution" || sessionMode === "outcomeAck" ||
      sessionMode === "outcomeReporting" || sessionMode === "outcomeRetention";
    if (outcomeSession && scope.admission?.kind !== "ordered_synthetic_v2") throw new Error("Protected outcome scope required");
    if (scope.admission?.kind === "ordered_synthetic_v2" &&
        (!((sessionMode === "initialization" && (approved?.kind === "initialize" || approved?.kind === "resumeInitialization")) ||
          (sessionMode === "control" && approved?.kind === "retire") ||
          (sessionMode === "outcomeControl" && (approved?.kind === "grant" || approved?.kind === "renew" || approved?.kind === "openPublisher" ||
            approved?.kind === "pause" || approved?.kind === "terminal" || approved?.kind === "retire")) ||
          (sessionMode === "recovery" && ((approved?.kind === "inspect" && !approved.recovery) || approved?.kind === "inspectRenewal" ||
            (scope.admission.profile === "continuous_v1" && approved?.kind === "inspectTrim"))) ||
          ((sessionMode === "financialRecovery" || sessionMode === "financialInspection") && approved?.kind === "inspect" && !approved.recovery) ||
          (sessionMode === "outcomeExecution" && approved?.kind === "reader" &&
            !!approval.financial === !!(journal.financial && financialAllocation(journal.financial, scope))) ||
          (sessionMode === "outcomeAck" && approved?.kind === "inspect" && approved.recovery && !approved.recovery.reclaim) ||
          (sessionMode === "outcomeRetention" && ((approved?.kind === "inspect" && approved.recovery && !approved.recovery.reclaim) ||
             (scope.admission.profile === "continuous_v1" && (approved?.kind === "activeTrim" || approved?.kind === "recoverTrim")))) ||
          (sessionMode === "outcomeReporting" && approved?.kind === "inspect" && !approved.recovery)))) {
      throw new Error("Protected outcome mode requires independent isolated approval");
    }
    const ordered = approved && (approved.kind === "openPublisher" || approved.kind === "renew" ||
       approved.kind === "reader" || approved.kind === "activeTrim"
      ? { ...approved, publisher: snapshotPublisher(approved.publisher) }
      : approved.kind === "inspect" ? { ...approved, recovery: approved.recovery && { ...approved.recovery } }
      : approved.kind === "retire" && approved.clean ? { ...approved, clean: {
        ...approved.clean, publisher: snapshotPublisher(approved.clean.publisher),
      } }
      : approved.kind === "pause" ? { ...approved, evidence: { ...approved.evidence,
        publisher: approved.evidence.publisher && snapshotPublisher(approved.evidence.publisher) } } : { ...approved });
    let producerExpiresAtMs: number | undefined;
    if (orderedScope(scope)) {
      if (!ordered || proof || !scope.admission.consumers.includes(entry.consumerId) ||
          (ordered.kind === "initialize" ? ordered.reservationId !== null : !isCanonicalUuid(ordered.reservationId)) ||
          (sessionMode === "normal" && ordered.kind !== "reader") ||
          ((sessionMode === "recovery" || sessionMode === "financialRecovery" || sessionMode === "financialInspection") && ordered.kind !== "inspect" &&
            !(sessionMode === "recovery" && (ordered.kind === "inspectRenewal" || (ordered.kind === "inspectTrim" && scope.admission.profile === "continuous_v1")) && scope.admission.kind === "ordered_synthetic_v2")) ||
          (sessionMode === "initialization" && ordered.kind !== "initialize" &&
            (ordered.kind !== "resumeInitialization" || scope.admission.kind !== "ordered_synthetic_v2")) ||
          (sessionMode === "control" && ordered.kind !== "grant" && ordered.kind !== "pause" && ordered.kind !== "retire" &&
           ordered.kind !== "openPublisher")) {
        throw new Error("Independent ordered source approval required");
      }
      if (ordered.kind === "reader") {
        const control = decodeControl(ordered.control, controlRecord(scope, manifestSha256, ordered.reservationId));
        if (control?.lifecycle !== "publishing" || !isDeepStrictEqual(ordered.publisher.target, publisherTarget)) {
          throw new Error("Unapproved ordered source producer");
        }
        producerExpiresAtMs = control.expiresAtMs;
      }
    } else if (ordered || sessionMode === "initialization" || sessionMode === "control" || sessionMode === "financialRecovery" || sessionMode === "financialInspection") {
      throw new Error("Unapproved ordered source");
    }
    const binding = { scope, consumerId: entry.consumerId, admission: proof !== undefined || ordered?.kind === "reader", ordered, producerExpiresAtMs };
    allowed.set(scope.root, binding);
    consumers.add(entry.consumerId);
    return { ...binding, journal: entry.journal, reservationId: entry.reservationId };
  });
  let financial: FinancialSession | undefined;
  if (approval.financial !== undefined) {
    const grant = approval.financial;
    const enrollment = journal.financial;
    const required = ["domainId", "isolation", "journal", "reservationId", "rootDigest"] as const;
    const outcomeFinancial = bindings[0].scope.admission?.kind === "ordered_synthetic_v2";
    if (outcomeFinancial && (enrollment?.version !== 2 ||
        !["initialization", "financialRecovery", "financialInspection", "outcomeExecution"].includes(sessionMode))) {
      throw new Error("Schema 4 financial authority requires the isolated financial profile");
    }
    if ((!hasExactFields(grant, required) && !hasExactFields(grant, [...required, "uncertainty"])) ||
        !enrollment || enrollment.domainId !== grant.domainId || grant.isolation !== "exclusive_synthetic_storage_continuity" ||
        bindings.length !== 1 || !financialAllocation(enrollment, bindings[0].scope) ||
        (grant.journal === "fresh"
          ? sessionMode !== "initialization" || grant.reservationId !== null || grant.rootDigest !== null
          : grant.journal !== "known" || (sessionMode !== "normal" && sessionMode !== "recovery" && sessionMode !== "financialRecovery" && sessionMode !== "financialInspection" && sessionMode !== "outcomeExecution") ||
            !isCanonicalUuid(grant.reservationId) || !isOrderDigest(grant.rootDigest)) ||
        (grant.uncertainty !== undefined && (sessionMode !== "normal" ||
          !hasExactFields(grant.uncertainty, ["actionId", "evidence"]) ||
          !isOrderDigest(grant.uncertainty.actionId) || !isOrderDigest(grant.uncertainty.evidence)))) {
      throw new Error("Independent isolated financial approval required");
    }
    const recovery = approval.reconciliation === undefined ? undefined : readRecoveryApproval(approval.reconciliation);
    const { scope, consumerId } = bindings[0];
    if (sessionMode === "financialRecovery" ? !recovery || enrollment.version !== 2 ||
        recovery.generation !== enrollment.reconciliationGeneration || bindings[0].journal !== "known" || !orderedScope(scope) : !!recovery) {
      throw new Error("Independent isolated reconciliation approval required");
    }
    const orderedKeys = recovery && orderedScope(scope) ? sourceKeys(scope) : undefined;
    financial = {
      approval: { ...grant, uncertainty: grant.uncertainty && { ...grant.uncertainty } },
      root: { anchor: financialAuthorityAnchor(manifestSha256, enrollment.domainId, target),
        quota: enrollment.quotaBytes, schema: enrollment.version },
      ...(recovery && orderedKeys && { recovery: { approval: recovery, scope: {
        keys: orderedKeys.projection ? [scope.root, orderedKeys.stream, orderedKeys.control, orderedKeys.projection] :
          [scope.root, orderedKeys.stream, orderedKeys.control],
        group: scope.evidence.source.provenance.consumerGroup, consumer: consumerId,
      } } }),
    };
  }
  if (sessionMode === "financialRecovery" && !financial?.recovery)
    throw new Error("Missing independent financial recovery approval");
  if (sessionMode === "financialInspection" && (!financial || bindings[0].journal !== "known" ||
      bindings[0].scope.admission?.kind !== "ordered_synthetic_v2")) throw new Error("Missing independent financial inspection approval");
  for (const binding of bindings) {
    const recorded = await journal.status(binding.scope);
    if (recorded.kind !== binding.journal ||
        (recorded.kind === "fresh" ? binding.reservationId !== null : recorded.attempt.id !== binding.reservationId)) {
      throw new Error("Independent ownership journal evidence mismatch");
    }
  }

  if (sessionMode === "initialization" || sessionMode === "control" || bindings.some(({ ordered }) => ordered)) {
    if (bindings.length !== 1) throw new Error("Expected one isolated ordered source per session");
    const { scope, ordered } = bindings[0];
    if (!ordered || !orderedScope(scope)) throw new Error("Unapproved ordered source");
    const recorded = await journal.status(scope, "source");
    if (ordered.kind === "initialize" ? recorded.kind !== "fresh" || bindings[0].journal !== "fresh" :
        recorded.kind === "fresh" || recorded.attempt.id !== ordered.reservationId ||
        (ordered.kind !== "inspect" && ordered.kind !== "retire" && ordered.kind !== "resumeInitialization" &&
          recorded.kind !== "known")) throw new Error("Ordered source journal evidence mismatch");
    if ("control" in ordered) {
      const base = controlRecord(scope, manifestSha256, ordered.reservationId);
      if (!decodeControl(ordered.control, base)) throw new Error("Invalid approved source control");
    }
  }

  // Keep the credentialed client factory behind the journal and independent approval checks.
  signal?.throwIfAborted();
  const route = { REDIS_MARKET_STREAM_URL: marketUrl };
  const writer = await openDurableOwnershipWriter(marketUrl, target, () => openRedis(Redis, route, "market_stream"), signal);
  const sessionSignal = bindings[0]?.scope.admission?.kind === "ordered_synthetic_v2" ? signal : undefined;
  const authority = new RedisOwnershipAuthority(writer, journal, allowed, identity, sessionMode, publisherTarget,
    manifest.authorityBudgetBytes, financial, sessionSignal);
  const cancelOpening = () => authority.close();
  signal?.addEventListener("abort", cancelOpening, { once: true });
  try {
    signal?.throwIfAborted();
    const ordered = bindings[0];
    if (ordered && orderedScope(ordered.scope) && sessionMode !== "financialRecovery" && sessionMode !== "financialInspection") {
      const { stream, control, projection } = sourceKeys(ordered.scope);
      const role = sessionMode === "initialization" || sessionMode === "control" || sessionMode === "outcomeAck" ||
        sessionMode === "outcomeReporting" || sessionMode === "outcomeRetention" ? sessionMode :
        sessionMode === "outcomeControl" ? "control" : sessionMode === "outcomeExecution" ? "outcomeRunner" :
        ordered.scope.admission.kind === "ordered_synthetic_v2" ? "inspection" : "runner";
      await writer.checkOrderedRole(role,
        projection ? [ordered.scope.root, stream, control, projection] : [ordered.scope.root, stream, control],
        ordered.scope.evidence.source.provenance.consumerGroup, ordered.consumerId);
    }
    if (financial) await authority.approveFinancialSession(bindings[0].scope);
    if (sessionMode === "outcomeExecution" && bindings[0].scope.history) {
      const { protectedLiveJournal } = await import("../history/LiveJournal");
      await protectedLiveJournal().bindProtected({ ...bindings[0].scope.history, source: bindings[0].scope.evidence.source });
    }
    if (sessionMode === "outcomeExecution") {
      await authority.approveOutcomeGraph(bindings[0].scope.evidence.source);
    }
    if ((sessionMode === "normal" || sessionMode === "outcomeExecution") && bindings[0]?.ordered?.kind === "reader") {
      await authority.approveOrderedReader(bindings[0]);
    }
    signal?.throwIfAborted();
  } catch {
    authority.close();
    throw new Error("Isolated authority role or continuity could not be established");
  } finally {
    signal?.removeEventListener("abort", cancelOpening);
  }
  // Keep the implementation instance and its raw writer out of the returned object.
  const facade: IsolatedRedisOwnershipAuthority = Object.freeze({
    ownerId: authority.ownerId,
    get status() { return authority.status; },
    get uncertainPendingIds() { return authority.uncertainPendingIds; },
    readActivation: authority.readActivation.bind(authority),
    admit: authority.admit.bind(authority),
    readDelivery: authority.readDelivery.bind(authority),
    consumeExecutionPermit: authority.consumeExecutionPermit.bind(authority),
    initializeFinancialDomain: authority.initializeFinancialDomain.bind(authority),
    beginSyntheticOrderEffects: authority.beginSyntheticOrderEffects.bind(authority),
    prepareOrderIntent: authority.prepareOrderIntent.bind(authority),
    authorizeOrderDispatch: authority.authorizeOrderDispatch.bind(authority),
    consumeDispatchPermit: authority.consumeDispatchPermit.bind(authority),
    recordUnknownOrder: authority.recordUnknownOrder.bind(authority),
    readFinancialInventory: authority.readFinancialInventory.bind(authority),
    readProtectedPortfolio: authority.readProtectedPortfolio.bind(authority),
    openProtectedPortfolioEvent: authority.openProtectedPortfolioEvent.bind(authority),
    readOrderIntent: authority.readOrderIntent.bind(authority),
    beginFinancialRecovery: authority.beginFinancialRecovery.bind(authority),
    reconcileOrderObservation: authority.reconcileOrderObservation.bind(authority),
    projectRecoveredOrder: authority.projectRecoveredOrder.bind(authority),
    completeFinancialRecovery: authority.completeFinancialRecovery.bind(authority),
    bootstrap: authority.bootstrap.bind(authority),
    initializeOutcomeRuntime: authority.initializeOutcomeRuntime.bind(authority),
    initializeOrderedSource: authority.initializeOrderedSource.bind(authority),
    changeOrderedSource: authority.changeOrderedSource.bind(authority),
    authorizeOrderedPublisher: authority.authorizeOrderedPublisher.bind(authority),
    renewProducerGrant: authority.renewProducerGrant.bind(authority),
    inspectInterruptedRenewal: authority.inspectInterruptedRenewal.bind(authority),
    stepOrderedSource: authority.stepOrderedSource.bind(authority),
    inspectOrderedSource: authority.inspectOrderedSource.bind(authority),
    inspectOutcomeLifecycle: authority.inspectOutcomeLifecycle.bind(authority),
    resumeOutcomeInitialization: authority.resumeOutcomeInitialization.bind(authority),
    executeOutcomeEvent: authority.executeOutcomeEvent.bind(authority),
    bindFinancialRenewal: authority.bindFinancialRenewal.bind(authority),
    drainOutcome: authority.drainOutcome.bind(authority),
    withOutcomeMaintenance: authority.withOutcomeMaintenance.bind(authority),
    recoverOutcome: authority.recoverOutcome.bind(authority),
    confirmTerminal: authority.confirmTerminal.bind(authority),
    readReportableDelivery: authority.readReportableDelivery.bind(authority),
    pendingOutcomeHistory: authority.pendingOutcomeHistory.bind(authority),
    syncOutcomeHistory: (delivery, signal) => authority.syncOutcomeHistory(facade, delivery, signal),
    cleanOutcomeHistory: authority.cleanOutcomeHistory.bind(authority),
    compactOutcomeHistory: authority.compactOutcomeHistory.bind(authority),
    trimSealedOutcome: authority.trimSealedOutcome.bind(authority),
    reclaimActiveOutcome: authority.reclaimActiveOutcome.bind(authority),
    inspectInterruptedRetention: authority.inspectInterruptedRetention.bind(authority),
    acquire: authority.acquire.bind(authority),
    renew: authority.renew.bind(authority),
    beginDrain: authority.beginDrain.bind(authority),
    release: authority.release.bind(authority),
    markRecoveryRequired: authority.markRecoveryRequired.bind(authority),
    reaffirmDurability: authority.reaffirmDurability.bind(authority),
    close: authority.close.bind(authority),
    closeAndDrain: authority.closeAndDrain.bind(authority),
  });
  isolatedOrderAuthorities.add(facade);
  return facade;
}

class RedisOwnershipAuthority {
  private readonly closed = new AbortController();
  private workflow: ProtectedOutcomeWorkflow | undefined;
  private outcomeBusy = false;
  private financialRenewalRequest?: (deadline: number) => Promise<string | null> | null;
  private financialRenewalRequestedFor?: RedisEntryId;
  private financialRenewalWait?: {
    root: string; entryId: RedisEntryId; control?: string | null;
    result: Extract<OutcomeStepResult, { kind: "renewal_deferred" }>;
  };
  private outcomeStopRequested = false;
  private outcomeWork?: Promise<unknown>;
  private liveVariables?: { checkpoint: Sha256Digest; restore: NonNullable<Parameters<typeof runOutcomeWorkflow>[3]> };

  async approveOutcomeGraph(source: SourceBinding): Promise<void> {
    const { LiveStrategiesRepository } = await import("../../repositories/LiveStrategiesRepository");
    const signal = this.closed.signal;
    signal.throwIfAborted();
    const graph = await LiveStrategiesRepository.readOutcomeGraph(source, true, signal);
    signal.throwIfAborted();
    if (!graph) throw new Error("Protected graph unavailable");
    const scope = this.scope(source);
    const allocation = scope && this.journal.financial && financialAllocation(this.journal.financial, scope);
    const slot = allocation?.slots[0];
    if (allocation && allocation.account.routes.length !== 1) throw new Error("Unsupported protected financial route profile");
    if (!slot && !graph.nodes.length && !graph.edges.length && !graph.nodeClusters.length) return;
    const workflow = prepareOutcomeWorkflow(graph, slot);
    if (!workflow) throw new Error("Unsupported protected workflow graph");
    this.workflow = workflow;
  }
  get uncertainPendingIds(): readonly RedisEntryId[] {
    return this.writer.uncertainPendingIds;
  }
  private scan: { revision: ActivationRevision; cursor: RedisEntryId | "0-0"; pages: number; nextAt: number } | undefined;
  private orderedStepPending = false;
  private readonly permits = new Map<string, Issuance>();
  private effect?: Effect;
  private dispatch?: DispatchHandle;
  private observedFinancial?: FinancialReceipt;
  private recovery?: LocalRecovery;
  private portfolioContinuity?: ProtectedPortfolioContinuity;
  private recoveryPortfolio?: ReturnType<RedisOwnershipAuthority["protectedPortfolio"]>;

  constructor(private readonly writer: DurableOwnershipWriter, private readonly journal: IsolatedOwnershipJournal,
    private readonly scopes: ReadonlyMap<string, RunnerBinding>, private readonly identity: ContinuityIdentity,
    private readonly mode: RunnerApproval["session"], private readonly publisherTarget: PublisherTarget,
    private readonly authorityBudgetBytes: number, private readonly financial?: FinancialSession,
    signal?: AbortSignal) {
    const cancel = () => this.close();
    writer.onQuarantine = () => {
      signal?.removeEventListener("abort", cancel);
      this.closed.abort();
      this.liveVariables = undefined;
      this.financialRenewalRequest = undefined;
      this.financialRenewalRequestedFor = undefined;
      this.financialRenewalWait = undefined;
      this.permits.clear();
      this.scan = undefined;
      this.clearOrderEffects();
      this.recovery = undefined;
    };
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
  }

  get ownerId(): string {
    return this.identity.ownerId;
  }

  get status(): DurableOwnershipWriter["status"] {
    return this.writer.status;
  }

  close(): void {
    this.writer.close();
  }

  async closeAndDrain(): Promise<void> {
    this.close();
    await this.writer.closeAndDrain();
    await this.outcomeWork?.catch(() => undefined);
  }

  private clearOrderEffects(root?: string): void {
    if (root === undefined || this.effect?.binding.scope.root === root) {
      this.effect = undefined;
      this.dispatch = undefined;
    }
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

  private async history(scope: RegisteredScope) {
    if (!scope.history) return null;
    const { protectedLiveJournal } = await import("../history/LiveJournal");
    const history = protectedLiveJournal();
    history.validateProtectedBinding(scope.evidence.source, scope.history);
    return history;
  }

  private async confirmJournalReceipt(scope: RegisteredScope, record: OutcomeRecord) {
    if (!scope.history) {
      if (record.journalReservation || record.journalReceipt) throw new OwnershipUncertain("journal");
      return;
    }
    const history = await this.history(scope);
    if (!history || !record.journalReservation || !record.journalReceipt ||
        record.journalReservation.generation !== scope.history.generation || record.journalReservation.fence !== scope.history.fence) {
      throw new OwnershipUncertain("journal");
    }
    const full = record.completion?.full;
    if (!full || !await history.verifyProtected(scope.evidence.source, record.journalReceipt, false, full)) throw new OwnershipUncertain("journal");
    await history.confirmProtected(scope.evidence.source, record.journalReceipt);
  }

  private async hasOutcomeReportingClaim(scope: RegisteredScope): Promise<boolean> {
    const reporting = await this.journal.status(scope, "reporting");
    const evidence = encodeRecord(protectedHistoryClaimArguments(scope.evidence.source));
    return reporting.kind === "known" && reporting.attempt.bootstrapSha256 === sha256(evidence);
  }

  private async snapshot(scope: RegisteredScope, allowMaintenance = false): Promise<Snapshot | null> {
    await this.writer.verify();
    const outcome = scope.admission?.kind === "ordered_synthetic_v2";
    const prior = await this.writer.read(scope.root, scope.quotaBytes, false, undefined, outcome);
    const entry = await this.journalState(scope);
    if (!prior.fields && entry.kind === "fresh" && this.mode === "normal") return null;
    if (!prior.fields || entry.kind !== "known" || sha256(prior.fields[1]) !== entry.attempt.bootstrapSha256) {
      throw new OwnershipUncertain("journal");
    }
    const bootstrap = decodeActivationBootstrap(scope.evidence, prior.fields[1]);
    if (outcome) {
      if (prior.fields.length !== 7 || !bootstrap || bootstrap.state.checkpoint.variableRevision !== "0") {
        throw new OwnershipUncertain("snapshot");
      }
      if (!await this.hasOutcomeReportingClaim(scope)) throw new OwnershipUncertain("journal");
      const ledger = readOutcomeLedger(bootstrap, prior.fields[2], prior.fields[6], readAuthorityTime(prior.fields[4]), scope.admission?.kind === "ordered_synthetic_v2" && scope.admission.profile === "continuous_v1" ? "continuous" : "finite", outcomeLeaseCeiling(scope));
      if (!ledger) throw new OwnershipUncertain("snapshot");
      const enrollment = this.journal.financial;
      const slot = enrollment && financialAllocation(enrollment, scope)?.slots[0];
      if (ledger.records.some(record => record.financialNode !== slot?.nodeId ||
          (scope.history ? record.journalReservation?.generation !== scope.history.generation ||
            record.journalReservation.fence !== scope.history.fence : Boolean(record.journalReservation)))) {
        throw new OwnershipUncertain("snapshot");
      }
      if (slot) {
        const registration = this.journal.financialJournalScope;
        if (!registration) throw new OwnershipUncertain("journal");
        for (const [index, delivery] of ledger.deliveries.entries()) {
          if (delivery.kind !== "committed") continue;
          const completion = ledger.records[index].completion;
          if (completion?.noEffect) {
            // A prepared abort is not an ordinary no-intent failure. Its
            // stable link is published only after independent durable release.
            if (!await this.preparedAbortClosureReleased(completion.noEffect))
              throw new OwnershipUncertain("journal");
            continue; // Uses the exact independently witnessed FULL.
          }
          const effect = completion?.effect;
          if (!effect) throw new OwnershipUncertain("journal");
          const digest = sha256(outcomeAttemptEvidence(delivery.claim, effect,
            { financialRevision: effect.financialRevision, rootDigest: effect.financialRootDigest }));
          const witness = await this.journal.status(registration, `financial_attempt_${effect.actionId}`);
          if (effect.attemptWitness !== digest || witness.kind !== "known" || witness.attempt.bootstrapSha256 !== digest)
            throw new OwnershipUncertain("journal");
        }
      }
      if (scope.admission?.kind === "ordered_synthetic_v2" && scope.admission.profile === "continuous_v1" && !allowMaintenance) {
        if (!orderedScope(scope) || !await this.confirmedRetention(scope, ledger)) throw new OwnershipUncertain("journal");
      }
      const last = ledger.deliveries[ledger.deliveries.length - 1];
      const owner = ledger.state.owner;
      const source = scope.evidence.source;
      const first = ledger.deliveries[0];
      const graph = ledger.records[0]?.graph;
      if (ledger.prefix && graph && readStatefulOutcomeCheckpoint(ledger.prefix.checkpoint, source, graph) &&
          (first?.kind !== "committed" ||
            !await this.verifiedOutcomeWitness(scope, outcomeOrdinalBase(ledger) + 1, first))) {
        throw new OwnershipUncertain("journal");
      }
      const block = ledger.state.block;
      if (!last && !block) return { prior, bootstrap, state: bootstrap.state, outcome: ledger };
      const lease: OwnerLease | null = owner ? { source, ownerId: owner.id, fence: owner.fence,
        expiresAtMs: owner.expiresAtMs, status: block ? "draining" : "active" } : null;
      const checkpoint = last?.kind === "committed" ? last.outcome.checkpoint : last?.claim.predecessor ?? bootstrap.state.checkpoint;
      const current = { ...bootstrap.state, revision: ledger.state.revision, ownership: lease ? { kind: "held" as const, lease } : null,
        checkpoint, progress: { admittedOrDisposedThrough: last?.claim.delivery.entryId ?? null, appliedThrough: checkpoint.appliedThrough },
        oldestUnresolved: block ? { source, entryId: block.entry } : last?.kind === "committed" && last.receipt ? null : last?.claim.delivery ?? null };
      const state: ActivationState = block ? { ...current, lifecycle: "recovery_required", recoveryBlock: {
        reason: block.reason, blockingDelivery: { source, entryId: block.entry }, blockId: sha256(encodeRecord(block)), recordedAtMs: block.at,
      } } : { ...current, lifecycle: "running", recoveryBlock: null };
      return { prior, bootstrap, state, outcome: ledger };
    }
    const writtenAt = readAuthorityTime(prior.fields[4]);
    const row = prior.fields;
    const claim = row.length === 9 && bootstrap
      ? decodeAdmissionClaim(bootstrap, entry.attempt.bootstrapSha256, row[6], row[7], row[8], writtenAt) : null;
    if (row.length === 9 && (!scope.admission || !claim)) throw new OwnershipUncertain("snapshot");
    const state = bootstrap && decodeActivationState(bootstrap, prior.fields[2], claim ?? undefined);
    const marker = prior.fields[3].toString("utf8");
    if (!bootstrap || !state || (row[0].equals(Buffer.from("3")) !== !!state.recoveryBlock?.quarantine) ||
        (state.recoveryBlock?.quarantine && !orderedScope(scope)) || (claim && !matchesClaimOwnership(claim, state)) || !prior.fields[3].equals(Buffer.from(marker)) ||
        !validMarker(marker, state, prior.fields[2]) ||
        (held(state)?.expiresAtMs ?? 0) - writtenAt > LEASE_MS ||
        (state.recoveryBlock?.recordedAtMs ?? 0) > writtenAt) {
      throw new OwnershipUncertain("snapshot");
    }
    const issued = this.permits.get(scope.root);
    if (issued && (issued.revision !== state.revision || issued.digest !== claim?.digest)) this.permits.delete(scope.root);
    if (this.effect?.binding.scope === scope && (!sameSnapshotFields(this.effect.prior, prior) ||
        conservativeAuthorityTime(this.effect.prior, prior) >= this.effect.expiresAtMs)) this.clearOrderEffects(scope.root);
    return { prior, bootstrap, state, claim: claim ?? undefined };
  }

  async readActivation(source: SourceBinding): Promise<ActivationRead> {
    if (this.mode === "financialRecovery" || this.mode === "financialInspection") return uncertain;
    const scope = this.scope(source);
    if (!scope) return uncertain;
    return this.writer.run<ActivationRead>(async () => {
      const snap = await this.snapshot(scope);
      return snap ? { kind: "present", state: snap.state } : { kind: "absent" };
    }, uncertain, uncertain, scope.admission?.kind === "ordered_synthetic_v2" ? OUTCOME_FOLLOWUP_MS : undefined);
  }

  async readDelivery(delivery: DeliveryLocator): Promise<DeliveryRecord | null> {
    if (this.mode === "financialRecovery" || this.mode === "financialInspection") throw new OwnershipUncertain("session");
    if (!hasExactFields(delivery, ["source", "entryId"])) throw new OwnershipUncertain("snapshot");
    const scope = this.scope(delivery.source);
    const entry = parseRedisEntryId(delivery.entryId);
    if (!scope || !entry) throw new OwnershipUncertain("snapshot");
    const result = await this.writer.run<DeliveryRecord | null | typeof uncertain>(async () => {
      const snap = await this.snapshot(scope);
      if (!snap) throw new OwnershipUncertain("snapshot");
      if (snap.outcome) {
        if (snap.outcome.prefix?.entries.some(item => item.entry === entry)) return uncertain;
        return snap.outcome.deliveries.find(item => item.claim.delivery.entryId === entry) ?? null;
      }
      const claim = snap.claim?.claim;
      if (claim?.delivery.entryId === entry) return { kind: "executing", claim };
      const block = snap.state.recoveryBlock;
      const approval = this.scopes.get(scope.root)?.ordered;
      if (!block?.quarantine || block.blockingDelivery?.entryId !== entry || !orderedScope(scope) ||
          !approval || approval.kind === "initialize") return null;
      const source = await this.sourceControl(scope, approval.reservationId);
      if (!source) throw new OwnershipUncertain("snapshot");
      const raw = await this.writer.blockedRaw(source.keys, source.raw, entry);
      if (block.quarantine.raw ? (raw.length !== block.quarantine.raw.byteLength || sha256(raw) !== block.quarantine.raw.sha256)
          : raw.length !== 0) throw new OwnershipUncertain("snapshot");
      await this.writer.checkCurrent(scope.root, scope.quotaBytes, snap.prior);
      return { kind: "quarantined", receipt: null, disposition: { delivery: block.blockingDelivery,
        dispositionRef: block.blockId, dispositionVersion: "1", reason: block.quarantine.reason,
        gap: "recovery_required", recordedAtMs: block.recordedAtMs } };
    }, uncertain, uncertain, scope.admission?.kind === "ordered_synthetic_v2" ? OUTCOME_FOLLOWUP_MS : undefined);
    if (result?.kind === "uncertain") throw new OwnershipUncertain("snapshot");
    return result;
  }

  private publisherLive(approval: Extract<OrderedApproval, { kind: "reader" }>): boolean {
    try {
      return isDeepStrictEqual(approval.continuity(), approval.publisher);
    } catch {
      return false;
    }
  }

  private readerProof(binding: RunnerBinding): OrderedProof | undefined {
    const { scope, ordered, producerExpiresAtMs } = binding;
    if (ordered?.kind !== "reader") return undefined;
    if (!orderedScope(scope) || producerExpiresAtMs === undefined) throw new OwnershipUncertain("journal");
    return { control: sourceKeys(scope).control, bytes: ordered.control, expiresAtMs: producerExpiresAtMs,
      live: () => this.publisherLive(ordered) };
  }

  private streamDelivery(binding: RunnerBinding, entry: RedisEntryId): StreamDelivery {
    const { scope, consumerId } = binding;
    const { streamKey, consumerGroup } = scope.evidence.source.provenance;
    return { stream: streamKey, group: consumerGroup, consumer: consumerId, entry, ordered: this.readerProof(binding) };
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
      const producer = delivery.ordered;
      if (producer?.expiresAtMs !== undefined && (!producer.live() ||
          Math.min(lease.expiresAtMs, producer.expiresAtMs) - conservativeAuthorityTime(prior, prior) < ADMISSION_LEASE_BUDGET_MS)) {
        return rejected();
      }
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
        prior.fields![3].toString("utf8"), this.ownerId, { ...delivery, raw, leaseExpiry: lease.expiresAtMs }, claim);
      if (current === "stale") return rejected("stale_owner");
      if (current === "conflict") return rejected("revision_conflict");
      if (current === "rejected") return rejected();
      if (!leaseStillUsable(nextState, prior, current) || lease.expiresAtMs -
          Math.max(current.now, prior.now + performance.now() - prior.started + CLOCK_TOLERANCE_MS) < CONSUMPTION_MARGIN_MS) {
        throw new OwnershipUncertain("revalidation");
      }
      const frozenClaim = freezeClaim(claim.claim);
      const token = randomUUID() as ExecutionPermit["token"];
      if (producer?.expiresAtMs !== undefined && (!producer.live() ||
          Math.min(lease.expiresAtMs, producer.expiresAtMs) - conservativeAuthorityTime(prior, current) < CONSUMPTION_MARGIN_MS)) {
        throw new OwnershipUncertain("revalidation");
      }
      const permit: ExecutionPermit = Object.freeze({ claim: frozenClaim, token });
      this.permits.set(scope.root, { permit, revision: next, digest: claim.digest, consuming: false,
        ordered: producer, consumerId: producer && delivery.consumer });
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
    const delivery = this.streamDelivery(binding, claim.delivery.entryId);
    const raw = await this.writer.readStream(scope.root, scope.quotaBytes, delivery);
    if (!raw) throw new OwnershipUncertain("snapshot");
    // Only trusted stream bytes can establish an identity conflict. A candidate cannot replace the claim.
    const conflict = !raw.equals(Buffer.from(claim.input.base64, "base64"));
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
    this.clearOrderEffects(scope.root);
    return { kind: "recovery_required", block, revision };
  }

  async consumeExecutionPermit(permit: ExecutionPermit): Promise<PermitConsumption> {
    return this.consumeClaim<Extract<PermitConsumption, { kind: "synthetic_consumed" }>>(
      permit, (_binding, _claim, revision) => ({ kind: "synthetic_consumed", revision }));
  }

  async beginSyntheticOrderEffects(permit: ExecutionPermit): Promise<Failure | OrderEffectsStart> {
    if (this.mode !== "normal" || this.financial?.approval.journal !== "known" || !this.journal.financial) return rejected();
    const enrollment = this.journal.financial;
    return this.consumeClaim<OrderEffectsStart>(permit, (binding, claim, revision, prior, expiresAtMs) => {
      if (this.effect || !financialAllocation(enrollment, binding.scope) ||
          !orderedScope(binding.scope) || binding.ordered?.kind !== "reader" ||
          binding.producerExpiresAtMs === undefined) return rejected();
      // The Redis entry ID uses the enrolled producer's authority time. Its age
      // can expire before the producer grant or execution lease does.
      const entryMs = Number(claim.claim.delivery.entryId.split("-", 1)[0]);
      const ageExpiry = entryMs + binding.scope.admission.maxAgeMs;
      const deadline = Math.min(expiresAtMs, ageExpiry);
      if (!Number.isSafeInteger(ageExpiry) || entryMs > prior.now ||
          conservativeAuthorityTime(prior, prior) >= deadline) return rejected("stale_owner");
      const context: SyntheticOrderEffects = Object.freeze({ eventId: claim.claim.identity.eventId, [effectSession]: true });
      this.effect = { handle: context, binding, claim: claim.claim, claimDigest: claim.digest, revision, prior, expiresAtMs: deadline, prepareRetries: new Map() };
      return { kind: "effects", context };
    });
  }

  private async consumeClaim<T>(permit: ExecutionPermit, accept: (binding: RunnerBinding, claim: AdmissionClaim,
    revision: ActivationRevision, prior: TimedSnapshot, expiresAtMs: number) => T | Failure): Promise<T | Failure> {
    // Exact object identity is required. Burn this handle before entering the asynchronous queue.
    const found = [...this.permits.entries()].find(([, issued]) => issued.permit === permit);
    if (!found || found[1].consuming) return rejected();
    const [root, issued] = found;
    issued.consuming = true;
    const binding = this.scopes.get(root)!;
    const { scope } = binding;
    try {
      return await this.writer.run<T | Failure>(async () => {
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
        const producer = delivery.ordered;
        if (producer?.control !== issued.ordered?.control || producer?.bytes !== issued.ordered?.bytes ||
            producer?.expiresAtMs !== issued.ordered?.expiresAtMs || (producer && delivery.consumer !== issued.consumerId)) return rejected();
        await this.writer.checkPermissions(root, delivery);
        if (producer?.expiresAtMs !== undefined && (!producer.live() ||
            conservativeAuthorityTime(prior, prior) >= Math.min(lease.expiresAtMs, producer.expiresAtMs))) return rejected();
        const current = await this.writer.read(root, scope.quotaBytes, true,
          { ...delivery, raw: Buffer.from(claim.claim.input.base64, "base64") });
        if (!sameSnapshotFields(prior, current)) throw new OwnershipUncertain("revalidation");
        if (!leaseStillUsable(state, prior, current)) return rejected("stale_owner");
        if (producer?.expiresAtMs !== undefined && (!producer.live() ||
            conservativeAuthorityTime(prior, current) >= Math.min(lease.expiresAtMs, producer.expiresAtMs))) return rejected();
        return accept(binding, claim, issued.revision, current, Math.min(lease.expiresAtMs, producer?.expiresAtMs ?? Infinity));
      }, rejected(), uncertain, CONSUMPTION_WORK_MS);
    } finally {
      if (this.permits.get(root) === issued) this.permits.delete(root);
    }
  }

  async approveFinancialSession(scope: RegisteredScope): Promise<void> {
    const { root } = this.financial!;
    if (!orderedScope(scope)) throw new OwnershipUncertain("journal");
    const enrollment = this.journal.financial;
    if (enrollment && scope.admission.kind === "ordered_synthetic_v2") {
      this.portfolioContinuity = ProtectedPortfolioContinuity.forEnrollment(root.anchor, enrollment.reconciliationGeneration,
        enrollment.allocations.map(item => item.accountKey));
    }
    const { approval, recovery } = this.financial!;
    const inspection = this.mode === "financialInspection";
    const binding = this.scopes.get(scope.root);
    const keys = this.orderedKeys(scope);
    if (inspection && !binding) throw new OwnershipUncertain("session");
    const invalidate = this.captureFinancialInvalidation(scope);
    try {
      await this.writer.checkFinancialRole(root, keys, this.mode !== "recovery" && !inspection,
        recovery?.scope ?? (inspection && binding ? { keys, group: scope.evidence.source.provenance.consumerGroup,
          consumer: binding.consumerId } : undefined));
    } catch (error) {
      invalidate?.();
      throw error;
    }
    if (approval.journal === "fresh") {
      const recorded = await this.financialJournal();
      if (recorded.kind !== "fresh" || (await this.writer.readFinancial(root)).fields) throw new OwnershipUncertain("journal");
      return;
    }
    const retained = await this.readFinancialState(inspection ? "inspect" : this.mode === "financialRecovery" ? "repair" : undefined);
    if (retained.receipt.rootDigest !== approval.rootDigest) {
      invalidate?.();
      throw new OwnershipUncertain("journal");
    }
    if (this.mode === "financialRecovery" && !await this.protectedPortfolioStopped(scope).catch(() => true) &&
        !this.closed.signal.aborted) this.recoveryPortfolio = this.protectedPortfolio(scope);
  }

  private async financialJournal() {
    const { root, approval } = this.financial!;
    const scope = this.journal.financialJournalScope;
    if (!scope) throw new OwnershipUncertain("journal");
    try {
      const recorded = await this.journal.status(scope, "financial");
      if (approval.journal === "known" && (recorded.kind !== "known" ||
          recorded.attempt.id !== approval.reservationId ||
          recorded.attempt.bootstrapSha256 !== sha256(Buffer.from(root.anchor)))) throw new OwnershipUncertain("journal");
      return recorded;
    } catch {
      throw new OwnershipUncertain("journal");
    }
  }

  private observeFinancial(root: FinancialSnapshot): VerifiedFinancial {
    const fields = root.fields;
    if (!fields) throw new OwnershipUncertain("journal");
    const receipt = financialReceipt(root);
    const previous = this.observedFinancial;
    if (previous?.financialRevision === receipt.financialRevision && previous.rootDigest !== receipt.rootDigest) {
      this.portfolioContinuity?.markConflict();
      throw new OwnershipUncertain("journal");
    }
    if (previous && !atMostCounter(previous.financialRevision, receipt.financialRevision))
      throw new OwnershipUncertain("journal");
    const state = decodeFinancialState(fields[2], receipt.financialRevision, readAuthorityTime(fields[4]),
      this.journal.financial!, (key) => this.journal.scopeByRoot(key));
    this.observedFinancial = receipt;
    this.portfolioContinuity?.inspectSafety(receipt, state);
    return { root, state, receipt };
  }

  private async verifyPreparedAbortWitnesses({ state, receipt }: VerifiedFinancial, pendingMode?: "inspect" | "repair"): Promise<string[]> {
    const pending: string[] = [];
    const registration = this.journal.financialJournalScope;
    const generation = this.journal.financial?.reconciliationGeneration;
    for (const order of Object.values(state.actions)) {
      if (!order.settledBefore) continue;
      const actionId = order.intent.action.actionId;
      const view = state.recovery?.orders[actionId];
      if (!registration || !generation) throw new OwnershipUncertain("journal");
      // A restored pre-release root must not resurrect the authority to
      // authorize a previously aborted action.
      try {
        const witness = await this.journal.status(registration, `financial_abort_${actionId}`, !!view?.released);
        if (order.attempt || !view?.released) {
          const release = await this.journal.status(registration, `financial_abort_release_${actionId}`);
          const link = await this.journal.status(registration, `financial_abort_link_${actionId}`);
          if (release.kind !== "fresh" || link.kind !== "fresh") throw new OwnershipUncertain("journal");
          if (witness.kind !== "fresh") {
            const staged = view && preparedAbortEvidence(order, view, generation);
            if (!staged || witness.attempt.bootstrapSha256 !== orderDigest(staged)) throw new OwnershipUncertain("journal");
          }
          continue;
        }
        const evidence = preparedAbortEvidence(order, view, generation);
        if (!evidence || view.completion?.abortWitness !== orderDigest(evidence))
          throw new OwnershipUncertain("journal");
        if (witness.kind !== "known" || witness.attempt.bootstrapSha256 !== view.completion.abortWitness)
          throw new OwnershipUncertain("journal");
        // A visible complete mutation is not spendable until independently
        // witnessed AFTER its own durability barrier and exact readback.
        const release = await this.journal.status(registration, `financial_abort_release_${actionId}`, true);
        const releaseEvidence = encodeRecord(["coreza.live.prepared-abort-release.v1", generation, actionId, view.completion]);
        const digest = sha256(releaseEvidence);
        if (release.kind !== "fresh" && release.attempt.bootstrapSha256 !== digest)
          throw new OwnershipUncertain("journal");
        const binding = preparedAbortOutcomeBinding(order, generation);
        if (!binding) throw new OwnershipUncertain("journal");
        const link = await this.journal.status(registration, `financial_abort_link_${actionId}`, true);
        if (link.kind !== "fresh" && link.attempt.bootstrapSha256 !== sha256(binding))
          throw new OwnershipUncertain("journal");
        if (release.kind !== "known" || link.kind !== "known") {
          // Only an explicitly approved inspection or a recovery session for
          // this exact action may see staged evidence. Never admit/authorize
          // or project spendable balances from this state.
          if ((pendingMode === "inspect" && this.mode === "financialInspection") ||
              (pendingMode === "repair" && this.mode === "financialRecovery" &&
                this.financial?.recovery?.approval.actionId === actionId)) {
            this.portfolioContinuity?.markAccountUnsafe(receipt, order.accountKey);
            pending.push(actionId);
          } else throw new OwnershipUncertain("journal");
        }
      } catch (error) {
        this.portfolioContinuity?.markAccountUnsafe(receipt, order.accountKey);
        throw error;
      }
    }
    return pending;
  }

  private async readFinancialState(pendingMode?: "inspect" | "repair"): Promise<VerifiedFinancial> {
    let verified: VerifiedFinancial;
    const invalidate = this.portfolioContinuity?.captureInvalidation();
    try {
      await this.financialJournal();
      if (this.financial?.root.schema === 2 && !this.portfolioContinuity)
        ProtectedPortfolioContinuity.noteUntrackedObservation();
      verified = this.observeFinancial(await this.writer.readFinancial(this.financial!.root));
    } catch (error) {
      invalidate?.();
      throw error;
    }
    const pending = await this.verifyPreparedAbortWitnesses(verified, pendingMode);
    return pending.length ? { ...verified, pendingAbortReleases: pending } : verified;
  }

  async initializeFinancialDomain(): Promise<FinancialInitialization> {
    const financial = this.financial;
    const scope = this.journal.financialJournalScope;
    if (this.mode !== "initialization" || financial?.approval.journal !== "fresh" || !scope) return rejected();
    return this.writer.run<FinancialInitialization>(async (deadline) => {
      await this.writer.verify();
      const { root } = financial;
      if ((await this.financialJournal()).kind !== "fresh" || (await this.writer.readFinancial(root)).fields) {
        throw new OwnershipUncertain("journal");
      }
      const reserved = await this.journal.reserve(scope, Buffer.from(root.anchor), "financial");
      if (!reserved) return rejected("revision_conflict");
      const prior = await this.writer.readFinancial(root, true);
      if (prior.fields) throw new OwnershipUncertain("journal");
      const initial = root.schema === 2 ? INITIAL_RECOVERY_STATE : INITIAL_FINANCIAL_STATE;
      const written = await this.writer.initializeFinancial(root, prior, initial, deadline);
      if (typeof written === "string") throw new OwnershipUncertain("journal");
      await this.journal.confirm(scope, reserved, "financial");
      const confirmed = await this.financialJournal();
      await this.writer.verify();
      const final = this.observeFinancial(await this.writer.readFinancial(root, true)).receipt;
      if (confirmed.kind !== "known" || confirmed.attempt.id !== reserved.id ||
          final.rootDigest !== financialReceipt(written).rootDigest) throw new OwnershipUncertain("journal");
      return { kind: "initialized", reservationId: reserved.id, ...final };
    }, rejected(), uncertain, ADMISSION_WORK_MS);
  }

  private reconciliationScope(): RegisteredScope | undefined {
    if (this.mode !== "financialRecovery" || !this.financial?.recovery) return undefined;
    return this.scopes.values().next().value?.scope;
  }

  private recoveryResult(kind: "granted" | "reconciled" | "observed", verified: VerifiedFinancial,
    scope: RegisteredScope, order: RetainedOrder): ReconciliationResult {
    const evidence = scopedOrderEvidence(verified.state, scope, order);
    const grant = verified.state.recovery?.grant;
    if (!grant || !evidence) throw new OwnershipUncertain("snapshot");
    return { kind, fence: grant.fence, order: freezeClaim(evidence), ...verified.receipt };
  }

  private async verifyRecoveryJournal(book: RecoveryBook,
    pending?: Readonly<{ fence: number; id: string; bootstrapSha256: string }>): Promise<void> {
    const registration = this.journal.financialJournalScope;
    const financial = this.financial;
    const grants = book.events.flatMap((event) => event.kind === "grant" ? [event.grant] : []);
    const invalidate = this.portfolioContinuity?.captureInvalidation();
    let accountKey: string | undefined;
    try {
      if (!registration || !financial || grants.length > MAX_RECOVERY_GRANTS ||
          !isDeepStrictEqual(book.grant, grants.at(-1) ?? null) ||
          (pending && (pending.fence !== grants.length + 1 || pending.fence > MAX_RECOVERY_GRANTS)))
        throw new OwnershipUncertain("journal");
      for (let fence = 1; fence <= MAX_RECOVERY_GRANTS; fence++) {
        const grant = grants[fence - 1];
        accountKey = grant?.accountKey;
        const recorded = await this.journal.status(registration, recoverySlot(fence));
        if (grant) {
          if (grant.fence !== fence || recorded.kind !== "known" || recorded.attempt.id !== grant.journalId ||
              recorded.attempt.bootstrapSha256 !== sha256(encodeRecord([financial.root.anchor, grant.approval, fence, grant.ownerId]))) {
            throw new OwnershipUncertain("journal");
          }
        } else if (pending?.fence === fence) {
          if (recorded.kind !== "attempted" || recorded.attempt.id !== pending.id ||
              recorded.attempt.bootstrapSha256 !== pending.bootstrapSha256) throw new OwnershipUncertain("journal");
        } else if (recorded.kind !== "fresh") throw new OwnershipUncertain("journal");
      }
    } catch {
      invalidate?.(accountKey);
      throw new OwnershipUncertain("journal");
    }
  }

  private async refreshRecoverySample(verified: VerifiedFinancial): Promise<VerifiedFinancial | null> {
    const invalidate = this.portfolioContinuity?.captureInvalidation();
    try {
      const root = await this.writer.readFinancial(this.financial!.root, true);
      if (financialSnapshotDigest(root) === verified.receipt.rootDigest) {
        this.noteVerifiedPortfolio(verified);
        return { ...verified, root };
      }
      this.observeFinancial(root);
      return null;
    } catch (error) {
      invalidate?.();
      throw error;
    }
  }

  private noteVerifiedPortfolio({ receipt, state, pendingAbortReleases }: VerifiedFinancial): void {
    this.portfolioContinuity?.observe(receipt, state, pendingAbortReleases);
  }

  async beginFinancialRecovery(): Promise<ReconciliationResult> {
    const scope = this.reconciliationScope();
    const registration = this.journal.financialJournalScope;
    const enrollment = this.journal.financial;
    const session = this.financial;
    const approval = session?.recovery?.approval;
    if (!scope || !registration || !enrollment || !session || !approval || this.recovery) return rejected();
    return this.runRecoveryWrite(async (deadline) => {
      const before = await this.readFinancialState("repair");
      const book = before.state.recovery;
      const order = before.state.actions[approval.actionId];
      const terms = order && recoveryTerms(enrollment, scope, order, before.state);
      if (before.receipt.rootDigest !== session.approval.rootDigest) return rejected("revision_conflict");
      if (this.recovery || !book || !order || !terms || (order.attempt?.attemptId ?? null) !== approval.attemptId) return rejected();
      if (order.settledBefore && !order.attempt) {
        const view = book.orders[approval.actionId];
        if (order.unknown || before.state.blocks[order.accountKey] || view?.block || approval.observations.length !== 1)
          return { kind: "ineligible", reason: "evidence" };
        if (view?.released) {
          if (!view.terminal) return { kind: "ineligible", reason: "evidence" };
          // A completed abort is final in this isolated profile. Only an
          // interrupted release/link witness may be reaffirmed.
          if (!before.pendingAbortReleases?.includes(approval.actionId) ||
              approval.observations[0] !== orderDigest(encodeRecord(view.terminal)))
            return { kind: "ineligible", reason: "evidence" };
        }
      }
      if (book.grant && !book.grant.proof) return { kind: "ineligible", reason: "evidence" };
      if (book.grant && before.root.now < book.grant.expiresAtMs) return rejected();
      await this.verifyRecoveryJournal(book);
      const fence = (book.grant?.fence ?? 0) + 1;
      if (fence > MAX_RECOVERY_GRANTS || !hasRecoveryCapacity(before.state, approval.actionId))
        return { kind: "ineligible", reason: "capacity" };
      const slot = recoverySlot(fence);
      const priorRootDigest = before.receipt.rootDigest;
      const digest = recoveryApprovalDigest(priorRootDigest, scope.root, order.accountKey, approval);
      const bootstrap = encodeRecord([session.root.anchor, digest, fence, this.ownerId]);
      const grantAt = (now: number, journalId: string): RecoveryGrant =>
        ({ fence, ownerId: this.ownerId, actionId: approval.actionId, accountKey: order.accountKey,
          activationRoot: scope.root, attemptId: approval.attemptId, generation: approval.generation, approval: digest,
          journalId, openedAtMs: now, expiresAtMs: now + RECOVERY_LEASE_MS,
          proof: { version: 1, priorRootDigest, approval } });
      try {
        preflightRecoveryGrant(book, grantAt(Number.MAX_SAFE_INTEGER - RECOVERY_LEASE_MS, this.ownerId), terms);
      } catch (error) {
        if (error instanceof RecoveryCapacity) return { kind: "ineligible", reason: "capacity" };
        throw error;
      }
      const reserved = await this.journal.reserve(registration, bootstrap, slot);
      if (!reserved) return rejected("revision_conflict");
      const current = await this.readFinancialState("repair");
      if (current.receipt.rootDigest !== before.receipt.rootDigest) throw new OwnershipUncertain("journal");
      await this.verifyRecoveryJournal(book, { fence, ...reserved });
      const fresh = await this.refreshRecoverySample(current);
      if (!fresh) throw new OwnershipUncertain("journal");
      const grant = grantAt(fresh.root.now, reserved.id);
      const recovery = appendRecovery(book, { kind: "grant", grant }, terms);
      const written = await this.writeRecovery(fresh, recovery, "grant", grant, deadline);
      if ("kind" in written) throw new OwnershipUncertain("journal");
      await this.journal.confirm(registration, reserved, slot);
      const local: LocalRecovery = { grant };
      const confirmed = await this.currentRecovery(local);
      if (!confirmed || confirmed.verified.receipt.rootDigest !== written.receipt.rootDigest) throw new OwnershipUncertain("journal");
      this.recovery = local;
      return { result: this.recoveryResult("granted", confirmed.verified, scope, order), verified: confirmed.verified };
    });
  }

  private async writeRecovery(verified: VerifiedFinancial, recovery: NonNullable<FinancialState["recovery"]>,
    operation: "grant" | "observe" | "capacity" | "project" | "complete", grant: RecoveryGrant, deadline: number) {
    const revision = incrementOwnershipCounter(verified.state.revision);
    if (!revision) return rejected();
    const state: FinancialState = { ...verified.state, revision, recovery };
    const { root, recovery: session } = this.financial!;
    if (!session) throw new OwnershipUncertain("journal");
    const scope = this.reconciliationScope();
    const invalidate = scope && this.captureFinancialInvalidation(scope);
    const written = await this.writer.recoverFinancial(root, verified.root, state, operation, grant, session.scope, deadline);
    if (typeof written === "string") {
      invalidate?.();
      return rejected(written === "conflict" ? "revision_conflict" : "precondition_failed");
    }
    const confirmed = this.observeFinancial(written);
    if (operation === "grant") return confirmed; // The independent journal is confirmed by the grant caller.
    await this.verifyRecoveryJournal(recovery);
    if (operation === "complete" || (operation === "observe" && verified.pendingAbortReleases?.includes(grant.actionId))) {
      const order = confirmed.state.actions[grant.actionId];
      const view = recovery.orders[grant.actionId];
      if (order?.settledBefore && !order.attempt) {
        const registration = this.journal.financialJournalScope;
        if (!registration || !isPreparedAbort(view) || !view.completion || performance.now() >= deadline)
          throw new OwnershipUncertain("journal");
        const releaseEvidence = encodeRecord(["coreza.live.prepared-abort-release.v1", grant.generation, grant.actionId, view.completion]);
        await this.journal.confirmPreparedAbort(registration, `financial_abort_release_${grant.actionId}`, releaseEvidence);
        const binding = preparedAbortOutcomeBinding(order, grant.generation);
        if (!binding || performance.now() >= deadline) throw new OwnershipUncertain("journal");
        await this.journal.confirmPreparedAbort(registration, `financial_abort_link_${grant.actionId}`, binding);
      }
    }
    await this.verifyPreparedAbortWitnesses(confirmed);
    const fresh = await this.refreshRecoverySample(confirmed);
    if (!fresh || conservativeAuthorityTime(verified.root, fresh.root) >= grant.expiresAtMs)
      throw new OwnershipUncertain("revalidation");
    return fresh;
  }

  private async runRecoveryWrite(work: (deadline: number) =>
    Promise<ReconciliationResult | { result: ReconciliationResult; verified: VerifiedFinancial }>): Promise<ReconciliationResult> {
    const publication = this.recoveryPortfolio && this.protectedPublication(this.recoveryPortfolio);
    const scope = this.reconciliationScope();
    const enrollment = this.journal.financial;
    const allocation = scope && enrollment && financialAllocation(enrollment, scope);
    const account = allocation && this.portfolioContinuity?.account(allocation.accountKey);
    const validity = account?.validity;
    const outcome = await this.writer.run(work, rejected(), uncertain, ADMISSION_WORK_MS);
    if ("verified" in outcome) {
      publication?.publish(outcome.verified);
      return outcome.result;
    }
    if (outcome.kind === "uncertain" || (outcome.kind === "rejected" &&
        (outcome.reason === "stale_owner" || outcome.reason === "revision_conflict"))) account?.invalidate(validity);
    return outcome;
  }

  private async currentRecovery(local: LocalRecovery) {
    const scope = this.reconciliationScope();
    const enrollment = this.journal.financial;
    if (!scope || !enrollment) return null;
    const verified = await this.readFinancialState("repair");
    const book = verified.state.recovery;
    const { grant } = local;
    const order = verified.state.actions[grant.actionId];
    const terms = order && recoveryTerms(enrollment, scope, order, verified.state);
    if (!book || !order || !terms || !grant.proof || !isDeepStrictEqual(book.grant, grant)) {
      if (this.recovery === local) this.recovery = undefined;
      return null;
    }
    await this.verifyRecoveryJournal(book);
    const fresh = await this.refreshRecoverySample(verified);
    if (!fresh || conservativeAuthorityTime(fresh.root, fresh.root) >= grant.expiresAtMs) return null;
    return { scope, order, terms, verified: fresh, book };
  }

  async reconcileOrderObservation(input: unknown): Promise<ReconciliationResult> {
    const local = this.recovery;
    const approval = local?.grant.proof?.approval;
    if (!local || !approval) return rejected();
    let observation;
    try {
      observation = readRecoveryObservation(input);
    } catch {
      return { kind: "ineligible", reason: "evidence" };
    }
    const digest = orderDigest(encodeRecord(observation));
    if (!approval.observations.includes(digest)) return rejected();
    return this.runRecoveryWrite(async (deadline) => {
      const current = await this.currentRecovery(local);
      if (!current) return rejected("stale_owner");
      const { verified, book, terms, scope, order } = current;
      const preparedOnly = !!order.settledBefore && !order.attempt;
      const released = book.orders[order.intent.action.actionId]?.released;
      if (preparedOnly && (order.unknown || verified.state.blocks[order.accountKey] ||
          (released && !verified.pendingAbortReleases?.includes(order.intent.action.actionId)) ||
          observation.kind !== "terminal" || observation.status !== "not_submitted" ||
          observation.nativeOrderId !== null || observation.clientOrderId !== order.intent.clientOrderId ||
          observation.quantity !== "0" || observation.notional !== "0" || observation.fee !== "0"))
        return { kind: "ineligible", reason: "evidence" };
      let next;
      let operation: "observe" | "capacity" = "observe";
      const { actionId } = local.grant;
      try {
        next = appendRecovery(book, { kind: "observe", actionId, at: verified.root.now, observation, digest,
          ...(terms.settlement && observation.kind === "fill" && { positionRealized: 1 as const }) }, terms);
      } catch (error) {
        if (error instanceof RecoveryWaiting) {
          const evidence = scopedOrderEvidence(verified.state, scope, order);
          if (!evidence) throw new OwnershipUncertain("snapshot");
          return { kind: "waiting", reason: "execution_evidence", order: freezeClaim(evidence) };
        }
        if (!(error instanceof RecoveryCapacity)) return { kind: "ineligible", reason: "evidence" };
        if (preparedOnly && released) return { kind: "ineligible", reason: "capacity" };
        operation = "capacity";
        next = appendRecovery(book, { kind: operation, actionId, at: verified.root.now, evidence: digest }, terms);
      }
      if (next === book) {
        if (verified.pendingAbortReleases?.includes(actionId)) return { kind: "ineligible", reason: "evidence" };
        return this.recoveryResult("observed", verified, scope, order);
      }
      const written = await this.writeRecovery(verified, next, operation, local.grant, deadline);
      if ("kind" in written) return written;
      if (preparedOnly && operation === "observe") {
        const registration = this.journal.financialJournalScope;
        const view = written.state.recovery?.orders[actionId];
        const evidence = view && preparedAbortEvidence(order, view, local.grant.generation);
        if (!registration || !evidence || performance.now() >= deadline)
          throw new OwnershipUncertain("journal");
        // Only a confirmed durable observation may create/repair this witness.
        // An exact later grant can re-observe after an interrupted confirmation.
        await this.journal.confirmPreparedAbort(registration, `financial_abort_${actionId}`, evidence);
        if (performance.now() >= deadline) throw new OwnershipUncertain("journal");
      }
      return { result: this.recoveryResult("reconciled", written, scope, order), verified: written };
    });
  }

  async projectRecoveredOrder(): Promise<ReconciliationResult> {
    const local = this.recovery;
    const scope = this.reconciliationScope();
    if (!local || !scope) return rejected();
    const invalidate = this.captureFinancialInvalidation(scope);
    const snapshot = await this.writer.run<Awaited<ReturnType<RedisOwnershipAuthority["currentRecovery"]>> | Failure>(
      () => this.currentRecovery(local), rejected(), uncertain, CONSUMPTION_WORK_MS);
    if (!snapshot || "kind" in snapshot) {
      invalidate?.();
      return snapshot ?? rejected("stale_owner");
    }
    const { terms, order, book } = snapshot;
    const evidence = book.orders[local.grant.actionId];
    if (!evidence || evidence.block || !evidence.fills.length || !evidence.nativeOrderId || !order.intent.clientOrderId ||
        (terms.settlement ? !evidence.allocation : !terms.emptyOpening || terms.request.side !== "buy" ||
          terms.base.includes("/") || terms.quote.includes("/"))) {
      return { kind: "ineligible", reason: "projection" };
    }
    const head = recoveryProjectionHead(evidence);
    let digest: Sha256Digest;
    if (evidence.allocation) {
      digest = orderDigest(encodeRecord([head, evidence.allocation]));
    } else try {
      const fills = evidence.fills.map(({ id, fill }) => ({ id, at: fill.executedAtMs, ...fill.economics }));
      if (new Set(fills.map(({ at }) => at)).size !== fills.length) return { kind: "ineligible", reason: "projection" };
      fills.sort((a, b) => a.at - b.at);
      const projection = PortfolioManager.projectIsolatedOrder({
        tenantId: order.intent.reservation.allocation.tenantId, actionId: local.grant.actionId, accountScope: order.accountKey,
        orderId: evidence.nativeOrderId, clientOrderId: order.intent.clientOrderId, base: terms.base, quote: terms.quote,
        openingCash: terms.ownedQuote, side: terms.request.side, fills,
        terminal: evidence.terminal && { status: evidence.terminal.status, at: evidence.terminal.observedAtMs },
      });
      if (projection.cash !== decimal(terms.ownedQuote).add(evidence.risk.quote).toString() ||
          (projection.position?.quantity ?? "0") !== decimal(terms.ownedBase).add(evidence.risk.base).toString() ||
          projection.position?.cost !== evidence.totals.notional || projection.position.entryFees !== evidence.totals.fee ||
          projection.progress?.quantity !== evidence.totals.quantity || projection.progress.notional !== evidence.totals.notional ||
          projection.progress.fees !== evidence.totals.fee || projection.fees !== evidence.totals.fee ||
          projection.realized !== "0" || projection.trades.length !== 0) {
        return { kind: "ineligible", reason: "projection" };
      }
      digest = orderDigest(encodeRecord([head, projection]));
    } catch {
      return { kind: "ineligible", reason: "projection" };
    }
    return this.runRecoveryWrite(async (deadline) => {
      const current = await this.currentRecovery(local);
      if (!current || current.verified.receipt.rootDigest !== snapshot.verified.receipt.rootDigest) return rejected("revision_conflict");
      const { verified, scope } = current;
      let next;
      try {
        next = appendRecovery(book, { kind: "project", actionId: local.grant.actionId, at: verified.root.now, digest, head }, terms);
      } catch (error) {
        if (error instanceof RecoveryCapacity) return { kind: "ineligible", reason: "capacity" };
        throw error;
      }
      if (next === book) return this.recoveryResult("observed", verified, scope, order);
      const written = await this.writeRecovery(verified, next, "project", local.grant, deadline);
      return "kind" in written ? written : { result: this.recoveryResult("reconciled", written, scope, order), verified: written };
    });
  }

  async completeFinancialRecovery(): Promise<ReconciliationResult> {
    const local = this.recovery;
    if (!local) return rejected();
    return this.runRecoveryWrite(async (deadline) => {
      const current = await this.currentRecovery(local);
      if (!current) return rejected("stale_owner");
      const { order, terms, book, scope, verified } = current;
      const actionId = local.grant.actionId;
      const preparedOnly = !!order.settledBefore && !order.attempt;
      if (verified.pendingAbortReleases?.length) return { kind: "ineligible", reason: "evidence" };
      if (preparedOnly) {
        const registration = this.journal.financialJournalScope;
        const view = book.orders[actionId];
        const evidence = view && preparedAbortEvidence(order, view, local.grant.generation);
        if (!registration || !evidence || verified.state.blocks[order.accountKey])
          return { kind: "ineligible", reason: "evidence" };
        const witness = await this.journal.status(registration, `financial_abort_${actionId}`, true);
        if (witness.kind !== "known" || witness.attempt.bootstrapSha256 !== orderDigest(evidence))
          return { kind: "ineligible", reason: "evidence" };
      }
      // A disputed predecessor blocks a new release while recovery can still record evidence.
      if (order.settledBefore && !book.orders[actionId]?.released &&
          !isDeepStrictEqual(order.settledBefore, settledOrderPredecessors(verified.state, order.accountKey, actionId))) {
        return { kind: "ineligible", reason: "evidence" };
      }
      const receipt = recoveryCompletionReceipt(book, actionId, verified.root.now, preparedOnly ? order : undefined);
      if (!receipt) return { kind: "ineligible", reason: "evidence" };
      let next;
      try {
        next = appendRecovery(book, { kind: "complete", actionId, at: verified.root.now, receipt }, terms);
      } catch (error) {
        return { kind: "ineligible", reason: error instanceof RecoveryCapacity ? "capacity" : "evidence" };
      }
      if (next === book) return this.recoveryResult("observed", verified, scope, order);
      const written = await this.writeRecovery(verified, next, "complete", local.grant, deadline);
      return "kind" in written ? written : { result: this.recoveryResult("reconciled", written, scope, order), verified: written };
    });
  }

  private retireProtectedPortfolio(scope: RegisteredScope): void {
    const source = scope.evidence.source;
    const enrollment = this.journal.financial;
    if (!enrollment) return;
    const anchor = financialAuthorityAnchor(this.journal.manifestSha256, enrollment.domainId, this.publisherTarget);
    if (PortfolioManager.existingProtectedInstance(source, enrollment.reconciliationGeneration, anchor)) {
      const { tenantId, reportingActivationId } = source.provenance.activation;
      PortfolioManager.retireInstance(tenantId, reportingActivationId);
    }
  }

  private protectedPortfolio(scope: RegisteredScope) {
    const enrollment = this.journal.financial;
    const authorityAnchor = this.financial?.root.anchor;
    const allocation = enrollment && financialAllocation(enrollment, scope);
    if (!enrollment || !authorityAnchor || !allocation || scope.admission?.kind !== "ordered_synthetic_v2") return undefined;
    const { tenantId, workflowId, reportingActivationId } = scope.evidence.source.provenance.activation;
    const identity: ProtectedPortfolioScope = { tenantId, workflowId, activationId: reportingActivationId,
      activationRoot: scope.root, source: scope.evidence.source, accountKey: allocation.accountKey,
      authorityAnchor, generation: enrollment.reconciliationGeneration };
    const account = this.portfolioContinuity?.account(allocation.accountKey);
    const portfolio = account && PortfolioManager.protectedInstance(identity, account);
    return portfolio && { scope, identity, portfolio, enrollment, accountKey: allocation.accountKey };
  }

  private protectedPublication(registration: NonNullable<ReturnType<RedisOwnershipAuthority["protectedPortfolio"]>>) {
    const { scope, identity, portfolio, enrollment, accountKey } = registration;
    const validity = portfolio.protectedReadValidity();
    return {
      invalidate: () => portfolio.invalidateProtectedSettlement(validity),
      retire: () => {
        if (PortfolioManager.existingInstance(identity.tenantId, identity.activationId) === portfolio) {
          PortfolioManager.retireInstance(identity.tenantId, identity.activationId);
        }
      },
      publish: (verified: VerifiedFinancial): ProtectedPortfolioView | null => {
        const started = performance.now();
        let view: ProtectedPortfolioView | null = null;
        try {
          const incompleteAbort = Object.values(verified.state.actions).some(order => {
            const recovery = verified.state.recovery?.orders[order.intent.action.actionId];
            return order.accountKey === accountKey && order.settledBefore && !order.attempt &&
              recovery?.terminal && !recovery.released;
          });
          const pendingRelease = verified.pendingAbortReleases?.some(id => verified.state.actions[id].accountKey === accountKey);
          if (!this.closed.signal.aborted && !pendingRelease && !incompleteAbort) {
            const economics = projectProtectedPortfolio(enrollment, scope, verified.state);
            if (economics) {
              view = portfolio.applyProtectedSettlement({ ...identity, ...economics,
                revision: verified.receipt.financialRevision, digest: verified.receipt.rootDigest }, validity);
            }
          }
        } catch {
          // A verified revision still advances the floor when its RAM projection fails.
        }
        portfolioLogger.debug({ status: view ? "verified" : "unavailable", durationMs: performance.now() - started },
          "Protected portfolio publication");
        return view;
      },
    };
  }

  private async protectedPortfolioStopped(scope: RegisteredScope): Promise<boolean> {
    const [stop, terminal] = await Promise.all([this.journal.status(scope, "stop"), this.journal.status(scope, "terminal")]);
    return stop.kind !== "fresh" || terminal.kind !== "fresh";
  }

  private async verifiedInspection(scope: RegisteredScope) {
    await this.writer.verify();
    const verified = await this.readFinancialState("inspect");
    const book = verified.state.recovery;
    if (!book || verified.receipt.rootDigest !== this.financial?.approval.rootDigest) return null;
    await this.verifyRecoveryJournal(book);
    const [stopped, fresh] = await Promise.all([
      this.protectedPortfolioStopped(scope), this.refreshRecoverySample(verified),
    ]);
    return fresh && { verified: fresh, book, stopped };
  }

  async readFinancialInventory(source: SourceBinding): Promise<FinancialInventory | null> {
    const scope = this.scope(source);
    const enrollment = this.journal.financial;
    if (this.mode !== "financialInspection" || !scope || !enrollment || !this.financial) return null;
    const registration = this.protectedPortfolio(scope);
    const publication = registration && this.protectedPublication(registration);
    const sample = await this.writer.run(() => this.verifiedInspection(scope), null, null, CONSUMPTION_WORK_MS);
    if (!sample) {
      publication?.invalidate();
      return null;
    }
    const { verified, book, stopped } = sample;
    const { state, receipt } = verified;
    if (stopped) publication?.retire();
    else publication?.publish(verified);
    const orders = Object.values(state.actions).flatMap(retained => {
      const order = scopedOrderEvidence(state, scope, retained);
      if (!order || order.recovery?.block) return [];
      const observed = book.events.flatMap(event => event.kind === "observe" &&
        event.actionId === order.intent.action.actionId && event.digest ? [event.digest] : []);
      const pendingAbortRelease = verified.pendingAbortReleases?.includes(order.intent.action.actionId);
      return [{ order, observed, ...(pendingAbortRelease && { pendingAbortRelease: true as const }) }];
    });
    const inventory = freezeClaim({ ...receipt, generation: enrollment.reconciliationGeneration, orders });
    return inventory;
  }

  /** An approved as-of snapshot for internal protected reads. Ordinary graph getters stay gated. */
  async readProtectedPortfolio(source: SourceBinding): Promise<ProtectedPortfolioView | null> {
    const scope = this.scope(source);
    if (this.mode !== "financialInspection" || !scope || !this.financial) return null;
    const registration = this.protectedPortfolio(scope);
    const publication = registration && this.protectedPublication(registration);
    if (!publication) return null;
    const sample = await this.writer.run(() => this.verifiedInspection(scope), null, null, CONSUMPTION_WORK_MS);
    if (sample && !sample.stopped) return publication.publish(sample.verified);
    if (sample?.stopped) publication.retire();
    else publication.invalidate();
    portfolioLogger.debug({ reason: sample ? "stopped" : "revalidation" }, "Protected portfolio unavailable");
    return null;
  }

  /** Read-only fixture seam for the exact claim currently owned by the isolated runner. */
  openProtectedPortfolioEvent(delivery: DeliveryLocator, view: ProtectedPortfolioView | null,
    expected: PortfolioEventSnapshot): PortfolioEventAccess | null {
    const effect = this.effect;
    const outcome = effect?.outcome;
    const proof = outcome?.proof;
    const scope = effect?.binding.scope;
    const enrollment = this.journal.financial;
    const anchor = this.financial?.root.anchor;
    if (this.mode !== "outcomeExecution" || !hasExactFields(delivery, ["source", "entryId"]) || !effect || !outcome || !proof ||
        !scope || !orderedScope(scope) || scope.admission.timingProfile !== ISOLATED_FINANCIAL_TIMING ||
        scope !== this.scope(delivery.source) || delivery.entryId !== proof.entry || !view || !enrollment || !anchor ||
        view.accountKey !== financialAllocation(enrollment, scope)?.accountKey || !this.portfolioContinuity?.account(view.accountKey) ||
        view.generation !== enrollment.reconciliationGeneration) return null;
    const live = () => this.effect === effect && !this.outcomeStopRequested && outcome.decisionOpen() && proof.live();
    const claim = freezeClaim(effect.claim);
    const reader = bindProtectedPortfolioRead(view, { ...expected, authorityAnchor: anchor }, claim,
      { deadline: outcome.decisionDeadline, signal: this.closed.signal, live });
    return reader && { claim, reader };
  }

  async readOrderIntent(source: SourceBinding, lookup: unknown): Promise<FinancialRead> {
    const scope = this.scope(source);
    const enrollment = this.journal.financial;
    const allocation = scope && enrollment && financialAllocation(enrollment, scope);
    if (!scope || !allocation || this.financial?.approval.journal !== "known") return rejected("source_mismatch");
    let actionId: string | undefined, clientId: string | undefined;
    if (hasExactFields(lookup, ["actionId"]) && isOrderDigest(lookup.actionId)) {
      actionId = lookup.actionId;
    } else if (hasExactFields(lookup, ["account", "clientOrderId"]) && typeof lookup.clientOrderId === "string" &&
        lookup.clientOrderId.length === 74 && /^synthetic-[a-f0-9]{64}$/.test(lookup.clientOrderId)) {
      try {
        if (orderAccountKey(readOrderAccount(lookup.account)) !== allocation.accountKey) return rejected("source_mismatch");
      } catch {
        return rejected();
      }
      clientId = lookup.clientOrderId;
    } else return rejected();

    return this.writer.run<FinancialRead>(async () => {
      await this.writer.verify();
      const { state } = await this.readFinancialState();
      const order = actionId ? state.actions[actionId] : Object.values(state.actions).find((item) =>
        item.accountKey === allocation.accountKey && item.intent.clientOrderId === clientId);
      if (this.mode === "financialRecovery" && order?.intent.action.actionId !== this.financial?.recovery?.approval.actionId) {
        return { kind: "absent" };
      }
      const evidence = order && scopedOrderEvidence(state, scope, order);
      return evidence ? { kind: "present", order: freezeClaim(evidence) } : { kind: "absent" };
    }, rejected(), uncertain, CONSUMPTION_WORK_MS);
  }

  private async currentEffect(effect: Effect): Promise<FinancialProof | null> {
    const { binding, claim, revision } = effect;
    const { scope } = binding;
    if (this.effect !== effect) return null;
    if (effect.outcome) {
      const { proof } = effect.outcome;
      const snap = await this.snapshot(scope);
      if (this.effect !== effect || !snap?.outcome || snap.prior.fields?.length !== 7 || !sameSnapshotFields(proof.prior, snap.prior) ||
          !proof.live() || conservativeAuthorityTime(proof.prior, snap.prior) >= proof.expiresAtMs) return null;
      return { ...proof, prior: { ...snap.prior, fields: snap.prior.fields } };
    }
    const snap = await this.snapshot(scope);
    const lease = snap && held(snap.state);
    const delivery = this.streamDelivery(binding, claim.delivery.entryId);
    const ordered = delivery.ordered;
    if (this.effect !== effect || !snap || !lease || lease.ownerId !== this.ownerId || lease.status !== "active" ||
        lease.fence !== claim.admittedBy.fence || snap.state.revision !== revision || snap.state.lifecycle !== "running" ||
        snap.state.recoveryBlock || snap.claim?.digest !== effect.claimDigest || !sameSnapshotFields(effect.prior, snap.prior) ||
        !ordered?.live || ordered.expiresAtMs === undefined || !ordered.live() ||
        conservativeAuthorityTime(effect.prior, snap.prior) >= effect.expiresAtMs || claim.input.kind !== "inline") {
      this.clearOrderEffects(scope.root);
      return null;
    }
    return { kind: "ordered", ...delivery, ordered: { ...ordered, live: ordered.live, expiresAtMs: ordered.expiresAtMs },
      raw: Buffer.from(claim.input.base64, "base64"), root: scope.root, quota: scope.quotaBytes,
      prior: snap.prior, ownerId: lease.ownerId, fence: lease.fence, revision,
      eventId: claim.identity.eventId, expiresAtMs: effect.expiresAtMs };
  }

  private orderRequest(context: SyntheticOrderEffects, slot: OrderSlot, request: unknown) {
    const effect = this.effect;
    const enrollment = this.journal.financial;
    if (!effect || effect.handle !== context || !enrollment) return null;
    const allocation = financialAllocation(enrollment, effect.binding.scope);
    if (!allocation) return null;
    let resolved: ResolvedOrder;
    let action: ActionIdentity | null;
    try {
      if (effect.outcome && slot !== effect.outcome.slot) return null;
      action = approvedOrderAction(allocation, effect.handle.eventId, readOrderSlot(slot));
      if (!action) return null;
      resolved = resolveOrderRequest(request);
    } catch {
      return null;
    }
    return { effect, allocation, action, resolved };
  }

  private sameOrder(order: RetainedOrder, resolved: ResolvedOrder): boolean {
    return order.intent.fingerprint === resolved.fingerprint && isDeepStrictEqual(order.intent.request, resolved.artifact);
  }

  private captureFinancialInvalidation(scope: RegisteredScope) {
    const enrollment = this.journal.financial;
    const allocation = enrollment && financialAllocation(enrollment, scope);
    if (!allocation) return this.portfolioContinuity?.captureInvalidation();
    const account = this.portfolioContinuity?.account(allocation.accountKey);
    const validity = account?.validity;
    return () => account?.invalidate(validity);
  }

  private async changeOrder(verified: VerifiedFinancial, proof: FinancialProof, operation: FinancialChange["operation"],
    order: RetainedOrder, deadline: number, block?: Parameters<typeof nextFinancialState>[2]) {
    const state = nextFinancialState(verified.state, order, block);
    const account = this.portfolioContinuity?.account(order.accountKey);
    const validity = account?.validity;
    const current = await this.writer.changeFinancial(this.financial!.root, verified.root, proof,
      { operation, state, actionId: order.intent.action.actionId, accountKey: order.accountKey }, deadline);
    if (typeof current === "string") {
      account?.invalidate(validity);
      return rejected(current === "conflict" ? "revision_conflict" : "precondition_failed");
    }
    const confirmed = this.observeFinancial(current);
    await this.financialJournal();
    if (operation === "prepare") this.noteVerifiedPortfolio(confirmed);
    if (conservativeAuthorityTime(proof.prior, current) + (operation === "authorize" ? CONSUMPTION_MARGIN_MS : 0) >=
        proof.expiresAtMs || !(proof.kind === "outcome" ? proof.live() : proof.ordered.live())) throw new OwnershipUncertain("revalidation");
    return confirmed;
  }

  private async finishFinancialBlock(effect: Effect, block: PendingFinancialBlock): Promise<FinancialBlockResult> {
    this.clearOrderEffects(effect.binding.scope.root);
    // An executing schema-4 record remains unresolved for the independent recovery lane.
    if (effect.outcome) return { ...block, eventBlock: "uncertain" };
    const event = await this.markRecoveryRequired(effect.claim.admittedBy, effect.revision,
      { reason: block.reason, blockingDelivery: effect.claim.delivery });
    if (event.kind !== "recovery_required") this.writer.latch("revalidation");
    return { ...block, eventBlock: event.kind === "recovery_required" ? "confirmed" : "uncertain" };
  }

  private async conflictOrder(verified: VerifiedFinancial, proof: FinancialProof, order: RetainedOrder,
    resolved: ResolvedOrder, deadline: number): Promise<Rejection | PendingFinancialBlock |
      Extract<FinancialResult, { kind: "ineligible" }>> {
    if (verified.state.blocks[order.accountKey]) {
      const current = await this.writer.checkFinancial(this.financial!.root, verified.root, proof);
      if (typeof current === "string") return rejected(current === "conflict" ? "revision_conflict" : "stale_owner");
      const scope = this.scopes.get(proof.root)!.scope;
      return { kind: "ineligible", reason: "account_blocked", order: freezeClaim(scopedOrderEvidence(verified.state, scope, order)!) };
    }
    const changed = await this.changeOrder(verified, proof, "conflict", order, deadline,
      { actionId: order.intent.action.actionId, reason: "identity_conflict", evidence: resolved.fingerprint, recordedAtMs: proof.prior.now });
    if ("kind" in changed) return changed;
    this.clearOrderEffects(proof.root);
    return { kind: "blocked", reason: "identity_conflict" };
  }

  async prepareOrderIntent(context: SyntheticOrderEffects, slot: OrderSlot, request: unknown, phaseDeadline?: number):
    Promise<FinancialResult | FinancialBlockResult> {
    const proposal = this.orderRequest(context, slot, request);
    if (!proposal) return rejected();
    const { effect, allocation, action, resolved } = proposal;
    const scope = effect.binding.scope;
    const invalidate = this.captureFinancialInvalidation(scope);
    const result = await this.writer.run<FinancialResult | PendingFinancialBlock>(async (deadline) => {
      const verified = await this.readFinancialState();
      const { state } = verified;
      const proof = await this.currentEffect(effect);
      if (!proof) return rejected("stale_owner");
      const ineligible = (reason: Exclude<FinancialRejectionReason, "invalid_request">) => ({
        kind: "ineligible" as const, reason, ...(proof.kind === "outcome" && { decisionRootDigest: verified.receipt.rootDigest }),
      });
      const retained = state.actions[action.actionId];
      if (retained) {
        if (retained.activationRoot !== scope.root) throw new OwnershipUncertain("snapshot");
        if (!this.sameOrder(retained, resolved)) {
          return this.conflictOrder(verified, proof, retained, resolved, deadline);
        }
        const current = await this.writer.checkFinancial(this.financial!.root, verified.root, proof, 0,
          proof.kind === "outcome" ? deadline : undefined);
        if (typeof current === "string") return rejected(current === "conflict" ? "revision_conflict" : "stale_owner");
        const order = freezeClaim(scopedOrderEvidence(state, scope, retained)!);
        return { kind: retained.attempt ? "reconcile" : "existing", order };
      }
      const retry = effect.prepareRetries.get(action.actionId);
      if (retry && (retry.fingerprint !== resolved.fingerprint ||
          !isDeepStrictEqual(retry.artifact, resolved.artifact))) return rejected();
      const intent = orderIntent(allocation, action, resolved);
      if (!intent) return ineligible("unsupported_order");
      const settledBefore = proof.kind === "outcome" ? settledOrderPredecessors(state, allocation.accountKey) : undefined;
      if (state.blocks[allocation.accountKey] || (proof.kind === "outcome" ? !settledBefore : accountHasAttempt(state, allocation.accountKey)))
        return ineligible("account_blocked");
      if (Object.keys(state.actions).length >= MAX_FINANCIAL_ACTIONS ||
          (proof.kind === "outcome" && !hasRecoveryCapacity(state, action.actionId))) return ineligible("capacity");
      const order: RetainedOrder = { activationRoot: scope.root, accountKey: allocation.accountKey, entryId: proof.entry,
        preparedAtMs: proof.prior.now, ...(settledBefore && { settledBefore }), intent, attempt: null, unknown: null };
      if (settledBefore) {
        if (!state.recovery || !this.journal.financial) throw new OwnershipUncertain("journal");
        await this.verifyRecoveryJournal(state.recovery);
        const terms = recoveryTerms(this.journal.financial, scope, order, state);
        if (!terms) return ineligible("unsupported_order");
        if (!fitsSequentialReservation(terms)) return ineligible("insufficient_reservation");
      } else if (!fitsReservation(state, allocation, intent)) return ineligible("insufficient_reservation");
      const changed = await this.changeOrder(verified, proof, "prepare", order, deadline);
      if ("kind" in changed) {
        if (changed.reason === "revision_conflict") effect.prepareRetries.set(action.actionId, resolved);
        return changed;
      }
      effect.prepareRetries.delete(action.actionId);
      return { kind: "prepared", order: freezeClaim(scopedOrderEvidence(changed.state, scope, order)!) };
    }, rejected(), uncertain, ADMISSION_WORK_MS, phaseDeadline);
    if (result.kind === "uncertain" || (result.kind === "rejected" &&
        (result.reason === "revision_conflict" || result.reason === "stale_owner"))) invalidate?.();
    return result.kind === "blocked" ? this.finishFinancialBlock(effect, result) : result;
  }

  async authorizeOrderDispatch(context: SyntheticOrderEffects, slot: OrderSlot, request: unknown,
    phaseDeadline?: number): Promise<DispatchAuthorization> {
    const proposal = this.orderRequest(context, slot, request);
    if (!proposal) return rejected();
    const { effect, action, resolved } = proposal;
    const invalidate = this.captureFinancialInvalidation(effect.binding.scope);
    const result = await this.writer.run<Exclude<DispatchAuthorization, FinancialBlockResult> | PendingFinancialBlock>(async (deadline) => {
      const verified = await this.readFinancialState();
      const proof = await this.currentEffect(effect);
      if (!proof) return rejected("stale_owner");
      const retained = verified.state.actions[action.actionId];
      if (!retained || retained.activationRoot !== proof.root) return rejected();
      if (!this.sameOrder(retained, resolved)) return this.conflictOrder(verified, proof, retained, resolved, deadline);
      if (retained.attempt) {
        const current = await this.writer.checkFinancial(this.financial!.root, verified.root, proof, 0,
          proof.kind === "outcome" ? deadline : undefined);
        if (typeof current === "string") return rejected(current === "conflict" ? "revision_conflict" : "stale_owner");
        return { kind: "reconcile", attempt: freezeClaim(retained.attempt) };
      }
      if (verified.state.blocks[retained.accountKey] || (proof.kind === "outcome"
        ? !!verified.state.recovery?.orders[action.actionId] ||
          !isDeepStrictEqual(retained.settledBefore, settledOrderPredecessors(verified.state, retained.accountKey, action.actionId))
        : accountHasAttempt(verified.state, retained.accountKey))) {
        return { kind: "ineligible", reason: "account_blocked" };
      }
      if (!hasRecoveryCapacity(verified.state, action.actionId)) return { kind: "ineligible", reason: "capacity" };
      if (proof.kind === "outcome") {
        if (!verified.state.recovery) throw new OwnershipUncertain("journal");
        await this.verifyRecoveryJournal(verified.state.recovery);
      }
      if (this.dispatch) return rejected();
      const attempt = { attemptId: attemptId(action.actionId), owner: effect.claim.admittedBy,
        actionId: action.actionId, fingerprint: retained.intent.fingerprint, revision: effect.revision,
        authorizedAtMs: proof.prior.now };
      const changed = await this.changeOrder(verified, proof, "authorize", { ...retained, attempt }, deadline);
      if ("kind" in changed) return changed;
      if (proof.kind === "outcome") {
        const registration = this.journal.financialJournalScope;
        if (!registration) throw new OwnershipUncertain("journal");
        const slot = `financial_attempt_${action.actionId}` as const;
        const evidence = outcomeAttemptEvidence(effect.claim, attempt, changed.receipt);
        const witness = await this.journal.reserve(registration, evidence, slot);
        if (!witness) throw new OwnershipUncertain("journal");
        await this.journal.confirm(registration, witness, slot);
        const witnessReadback = await this.journal.status(registration, slot);
        if (witnessReadback.kind !== "known" || witnessReadback.attempt.bootstrapSha256 !== sha256(evidence) ||
            this.effect !== effect || !proof.live() || performance.now() >= Math.min(proof.deadline, deadline))
          throw new OwnershipUncertain("journal");
      }
      if (proof.kind === "outcome") this.noteVerifiedPortfolio(changed);
      const permit = issueBrokerDispatchPermit(attempt);
      this.dispatch = { permit, effect, receipt: changed.receipt };
      return { kind: "dispatch", permit };
    }, rejected(), uncertain, ADMISSION_WORK_MS, phaseDeadline);
    if (result.kind === "uncertain" || (result.kind === "rejected" &&
        (result.reason === "revision_conflict" || result.reason === "stale_owner"))) invalidate?.();
    return result.kind === "blocked" ? this.finishFinancialBlock(effect, result) : result;
  }

  async consumeDispatchPermit(permit: DispatchPermit, phaseDeadline?: number): Promise<DispatchConsumption> {
    const issued = burnBrokerDispatchPermit(this.dispatch, permit, () => { this.dispatch = undefined; });
    if (!issued) return rejected();
    const invalidate = this.captureFinancialInvalidation(issued.effect.binding.scope);
    // Burn before the queue can yield. No retained record can recreate this object.
    const result = await this.writer.run<DispatchConsumption>(async deadline => {
      const verified = await this.readFinancialState();
      const proof = await this.currentEffect(issued.effect);
      const order = verified.state.actions[issued.permit.attempt.actionId];
      if (!proof || verified.receipt.rootDigest !== issued.receipt.rootDigest || !order ||
          order.activationRoot !== proof.root || !isDeepStrictEqual(order.attempt, issued.permit.attempt) ||
          order.unknown || verified.state.blocks[order.accountKey]) throw new OwnershipUncertain("revalidation");
      if (proof.kind === "outcome") {
        const registration = this.journal.financialJournalScope;
        if (!registration) throw new OwnershipUncertain("journal");
        const witness = await this.journal.status(registration, `financial_attempt_${order.intent.action.actionId}`);
        const evidence = outcomeAttemptEvidence(issued.effect.claim, issued.permit.attempt, issued.receipt);
        if (witness.kind !== "known" || witness.attempt.bootstrapSha256 !== sha256(evidence))
          throw new OwnershipUncertain("journal");
      }
      const current = await this.writer.checkFinancial(this.financial!.root, verified.root, proof, 0,
        proof.kind === "outcome" ? deadline : undefined);
      if (typeof current === "string") throw new OwnershipUncertain("revalidation");
      return { kind: "synthetic_consumed", attemptId: issued.permit.attempt.attemptId };
    }, rejected(), uncertain, CONSUMPTION_WORK_MS, phaseDeadline);
    if (result.kind !== "synthetic_consumed") invalidate?.();
    if (result.kind === "rejected") {
      this.writer.latch("revalidation");
      return uncertain;
    }
    return result;
  }

  async recordUnknownOrder(context: SyntheticOrderEffects, actionId: ActionId, attempt: string):
    Promise<Failure | FinancialBlockResult> {
    const effect = this.effect;
    const approval = this.financial?.approval.uncertainty;
    if (!effect || effect.handle !== context || !approval || approval.actionId !== actionId ||
        attempt !== attemptId(actionId)) return rejected();
    const invalidate = this.captureFinancialInvalidation(effect.binding.scope);
    const result = await this.writer.run<Failure | PendingFinancialBlock>(async (deadline) => {
      const verified = await this.readFinancialState();
      const proof = await this.currentEffect(effect);
      const order = verified.state.actions[actionId];
      if (!proof || !order || order.activationRoot !== proof.root || order.attempt?.attemptId !== attempt ||
          order.attempt.owner.ownerId !== proof.ownerId || order.attempt.owner.fence !== proof.fence ||
          order.attempt.revision !== proof.revision || order.unknown) return rejected();
      const unknown = { evidence: approval.evidence, recordedAtMs: proof.prior.now };
      const changed = await this.changeOrder(verified, proof, "unknown", { ...order, unknown }, deadline,
        { actionId, reason: "unknown_effect", ...unknown });
      if ("kind" in changed) return changed;
      this.clearOrderEffects(proof.root);
      return { kind: "blocked", reason: "unknown_effect" };
    }, rejected(), uncertain, ADMISSION_WORK_MS);
    if (result.kind === "uncertain" || (result.kind === "rejected" &&
        (result.reason === "revision_conflict" || result.reason === "stale_owner"))) invalidate?.();
    return result.kind === "blocked" ? this.finishFinancialBlock(effect, result) : result;
  }

  async bootstrap(source: SourceBinding, checkpoint: Checkpoint): Promise<TransitionResult<ActivationState>> {
    const scope = this.scope(source);
    if (!scope) return rejected("source_mismatch");
    if (this.mode !== "normal" || orderedScope(scope)) return rejected();
    return this.bootstrapScope(scope, checkpoint);
  }

  private async bootstrapScope(scope: RegisteredScope, checkpoint: Checkpoint): Promise<TransitionResult<ActivationState>> {
    const exact = readInlineCheckpoint(checkpoint);
    const proposed = exact && prepareActivationBootstrap({ kind: "new_scope", ...scope.evidence }, exact);
    const bootstrap = proposed && decodeActivationBootstrap(scope.evidence, proposed.record);
    const state = bootstrap && encodeActivationState(bootstrap, bootstrap.state);
    if (!proposed || !state || !bootstrap) return rejected();
    if (!fitsBootstrapQuota(scope.root, scope.quotaBytes, proposed.record, state)) return rejected();

    return this.writer.run<TransitionResult<ActivationState>>(async () => {
      if (await this.snapshot(scope)) return rejected();
      return this.writeBootstrap(scope, proposed.record, state, bootstrap.state);
    }, rejected(), uncertain);
  }

  private async writeBootstrap(scope: RegisteredScope, record: Buffer, state: Buffer, initial: ActivationState):
    Promise<TransitionResult<ActivationState>> {
    await this.writer.checkPermissions(scope.root);
    let attempt;
    try {
      attempt = await this.journal.reserve(scope, record);
    } catch {
      throw new OwnershipUncertain("journal");
    }
    if (!attempt) return rejected("revision_conflict");
    // Take a fresh sample after the journal's fsync. The Lua script still requires atomic absence.
    const reserved = await this.writer.read(scope.root, scope.quotaBytes);
    if (reserved.fields) throw new OwnershipUncertain("journal");
    const current = await this.writer.mutate("bootstrap", scope.root, scope.quotaBytes, reserved, record, state, "-", this.ownerId);
    if (typeof current === "string") throw new OwnershipUncertain("journal");
    try {
      await this.journal.confirm(scope, attempt);
    } catch {
      throw new OwnershipUncertain("journal");
    }
    await this.writer.checkCurrent(scope.root, scope.quotaBytes, current);
    return { kind: "applied", value: initial, revision: initial.revision };
  }

  private orderedKeys(scope: OrderedScope): SourceKeys {
    const { stream, control, projection } = sourceKeys(scope);
    return projection ? [scope.root, stream, control, projection] : [scope.root, stream, control];
  }

  private async sourceControl(scope: OrderedScope, reservationId: string) {
    const keys = this.orderedKeys(scope);
    const raw = await this.writer.readSource("control", keys);
    if (raw === "") return null;
    const record = typeof raw === "string"
      ? decodeControl(raw, controlRecord(scope, this.journal.manifestSha256, reservationId)) : null;
    if (!record || typeof raw !== "string") throw new OwnershipUncertain("snapshot");
    return { record, raw, keys };
  }

  async approveOrderedReader(binding: RunnerBinding): Promise<void> {
    const { ordered, scope, consumerId } = binding;
    if (ordered?.kind !== "reader" || !orderedScope(scope)) throw new OwnershipUncertain("journal");
    const result = await this.writer.run(async () => {
      const snap = await this.snapshot(scope);
      const current = await this.sourceControl(scope, ordered.reservationId);
      const producer = await this.journal.status(scope, "producer");
      const publisher = await this.journal.status(scope, "publisher");
      if (!this.publisherLive(ordered) || ordered.publisher.control !== ordered.control ||
          publisher.kind !== "known" || publisher.attempt.bootstrapSha256 !== sha256(publisherEvidence(ordered.publisher)) ||
          !snap || snap.state.lifecycle !== "ready" || !current || current.raw !== ordered.control ||
          current.record.lifecycle !== "publishing" || current.record.expiresAtMs <= snap.prior.now ||
          producer.kind !== "known" || producer.attempt.bootstrapSha256 !== sha256(Buffer.from(current.raw)) ||
          !decodeCoverage(await this.writer.readSource("inspect", current.keys, current.raw))) return false;
      const evidence = Buffer.from(JSON.stringify({ control: current.raw, owner: this.ownerId, consumer: consumerId }));
      // The first normal reader is single-use. An unclean or uncertain reader has no automatic successor.
      const attempt = await this.journal.reserve(scope, evidence, "reader");
      if (!attempt) return false;
      await this.journal.confirm(scope, attempt, "reader");
      return (await this.sourceControl(scope, ordered.reservationId))?.raw === current.raw && this.publisherLive(ordered) &&
        conservativeAuthorityTime(snap.prior, snap.prior) < current.record.expiresAtMs;
    }, false, false, ADMISSION_WORK_MS);
    if (!result) throw new OwnershipUncertain("journal");
  }

  async resumeOutcomeInitialization(source: SourceBinding) {
    const scope = this.scope(source);
    if (!scope || this.scopes.get(scope.root)?.ordered?.kind !== "resumeInitialization") return rejected();
    return this.initializeOutcomeRuntimeWithStatus(source, outcomeBootstrapCheckpoint());
  }

  async initializeOutcomeRuntime(source: SourceBinding, checkpoint: Checkpoint):
    Promise<SourceChangeResult | Rejection | typeof uncertain> {
    const result = await this.initializeOutcomeRuntimeWithStatus(source, checkpoint);
    return result.kind === "claim_absent" ? uncertain : result;
  }

  private async initializeOutcomeRuntimeWithStatus(source: SourceBinding, checkpoint: Checkpoint):
    Promise<OutcomeInitializationResult> {
    const scope = this.scope(source);
    if (this.mode !== "initialization" || !scope || !orderedScope(scope) ||
        scope.admission.kind !== "ordered_synthetic_v2") return rejected();
    const exact = readInlineCheckpoint(checkpoint);
    const proposal = exact && prepareActivationBootstrap({ kind: "new_scope", ...scope.evidence }, exact);
    const bootstrap = proposal && decodeActivationBootstrap(scope.evidence, proposal.record);
    if (!exact || !proposal || !bootstrap || !supportsOutcomeBootstrap(bootstrap) ||
        !fitsOutcomeBootstrapQuota(scope.root, scope.quotaBytes, proposal.record.length)) return rejected();
    const signal = this.closed.signal;
    try {
      signal.throwIfAborted();
      const { LiveStrategiesRepository } = await import("../../repositories/LiveStrategiesRepository");
      const trustedSource = scope.evidence.source;
      const graph = await LiveStrategiesRepository.readOutcomeGraph(trustedSource, false, signal);
      signal.throwIfAborted();
      const allocation = this.journal.financial && financialAllocation(this.journal.financial, scope);
      if (allocation && allocation.account.routes.length !== 1) return rejected();
      const slot = allocation?.slots[0];
      if (!graph || ((slot || graph.nodes.length || graph.edges.length || graph.nodeClusters.length) &&
          !prepareOutcomeWorkflow(graph, slot))) return rejected();
      const intent = await this.journal.status(scope, "source");
      const verifyOnly = this.scopes.get(scope.root)?.ordered?.kind === "resumeInitialization";
      if (verifyOnly && intent.kind === "fresh") return rejected("revision_conflict");
      const reportingConfirmed = await this.hasOutcomeReportingClaim(scope);
      // Redis initialization requires a confirmed SQL witness. With no witness,
      // an existing root or stream is incompatible with this startup sequence.
      if ((intent.kind === "fresh" || !reportingConfirmed) &&
          (await this.writer.readSource("absent", this.orderedKeys(scope)) !== 0 || (await this.journal.status(scope)).kind !== "fresh"))
        return rejected("revision_conflict");
      signal.throwIfAborted();
      const enrollment = intent.kind === "fresh" ? await this.journal.reserve(scope, proposal.record, "source") : intent.attempt;
      if (!enrollment || enrollment.bootstrapSha256 !== sha256(proposal.record)) return uncertain;
      const reporting = await LiveStrategiesRepository.claimProtected(this.journal, trustedSource, signal, verifyOnly);
      signal.throwIfAborted();
      if (reporting === "absent") return { kind: "claim_absent" };
      if (reporting !== "confirmed") return reporting === "unconfirmed" ? uncertain :
        rejected(reporting === "conflict" ? "revision_conflict" : "precondition_failed");
      if (scope.history) {
        const { protectedLiveJournal } = await import("../history/LiveJournal");
        await protectedLiveJournal().bindProtected({ ...scope.history, source: trustedSource }, true);
      }
      return this.initializeOrderedSource(trustedSource, exact);
    } catch {
      return uncertain;
    }
  }

  async initializeOrderedSource(source: SourceBinding, checkpoint: Checkpoint):
    Promise<SourceChangeResult | Rejection | typeof uncertain> {
    const scope = this.scope(source);
    if (!scope || !orderedScope(scope) || this.mode !== "initialization") return rejected();
    const exact = readInlineCheckpoint(checkpoint);
    const proposed = exact && prepareActivationBootstrap({ kind: "new_scope", ...scope.evidence }, exact);
    const bootstrap = proposed && decodeActivationBootstrap(scope.evidence, proposed.record);
    const outcome = scope.admission.kind === "ordered_synthetic_v2";
    const state = outcome ? Buffer.from(EMPTY_OUTCOME_STATE) : bootstrap && encodeActivationState(bootstrap, bootstrap.state);
    if (!proposed || !bootstrap || !state || !(outcome
      ? fitsOutcomeBootstrapQuota(scope.root, scope.quotaBytes, proposed.record.length)
      : fitsBootstrapQuota(scope.root, scope.quotaBytes, proposed.record, state))) {
      return rejected();
    }
    if (outcome) {
      await (await this.history(scope))?.verifyProtectedOpening(source);
      return this.resumeOutcomeSource(scope, proposed.record);
    }
    const keys = this.orderedKeys(scope);
    return this.writer.run<SourceChangeResult | Rejection | typeof uncertain>(async () => {
      await this.writer.verify();
      if (await this.writer.readSource("absent", keys) !== 0 || (await this.journal.status(scope)).kind !== "fresh") {
        return rejected("revision_conflict");
      }
      const attempt = await this.journal.reserve(scope, proposed.record, "source");
      if (!attempt) return rejected("revision_conflict");
      const written = await this.writeBootstrap(scope, proposed.record, state, bootstrap.state);
      if (written.kind !== "applied") throw new OwnershipUncertain("journal");
      const record = controlRecord(scope, this.journal.manifestSha256, attempt.id);
      const reserved = JSON.stringify(record);
      const ready = JSON.stringify({ ...record, revision: "2", lifecycle: "ready" });
      for (const [operation, expected, next] of [
        ["reserve", "", reserved], ["initialize", reserved, ""], ["ready", reserved, ready],
      ] as const) {
        if (!await this.writer.changeSource(operation, keys, expected, next, record.group, proposed.record, state)) {
          throw new OwnershipUncertain("journal");
        }
      }
      await this.journal.confirm(scope, attempt, "source");
      const final = await this.snapshot(scope);
      if (final?.state.revision !== "1" || (await this.sourceControl(scope, attempt.id))?.raw !== ready) {
        throw new OwnershipUncertain("revalidation");
      }
      return { kind: "confirmed", control: ready };
    }, rejected(), uncertain, 30_000);
  }

  private async resumeOutcomeSource(scope: OrderedScope, bootstrap: Buffer) {
    const keys = this.orderedKeys(scope);
    const state = Buffer.from(EMPTY_OUTCOME_STATE);
    const approval = this.scopes.get(scope.root)?.ordered;
    return this.writer.run<SourceChangeResult | Rejection | typeof uncertain>(async deadline => {
      if (!await this.hasOutcomeReportingClaim(scope)) return rejected();
      const source = await this.journal.status(scope, "source");
      if (source.kind === "fresh" || source.attempt.bootstrapSha256 !== sha256(bootstrap) ||
          (approval?.kind === "resumeInitialization" && approval.reservationId !== source.attempt.id)) return rejected();
      for (const slot of ["producer", "publisher", "reader", "terminal"] as const) {
        if ((await this.journal.status(scope, slot)).kind !== "fresh") return rejected();
      }
      const record = controlRecord(scope, this.journal.manifestSha256, source.attempt.id);
      const reserved = JSON.stringify(record);
      const ready = JSON.stringify({ ...record, revision: "2", lifecycle: "ready" });
      const before = await this.sourceControl(scope, source.attempt.id);
      if (before && before.raw !== reserved && before.raw !== ready) return rejected("revision_conflict");
      const root = await this.journal.status(scope);
      const initial = await this.writer.read(scope.root, scope.quotaBytes, false, undefined, true);
      const keyCount = await this.writer.readSource("absent", keys);
      if ((root.kind === "fresh" && (initial.fields || keyCount !== 0)) ||
          (root.kind !== "fresh" && root.attempt.bootstrapSha256 !== sha256(bootstrap)) ||
          (!initial.fields && (root.kind === "known" || keyCount !== 0)) ||
          (source.kind === "known" && before?.raw !== ready) ||
          (initial.fields && (!initial.fields[1].equals(bootstrap) || !initial.fields[2].equals(state) ||
            !initial.fields[6].equals(Buffer.from("[]"))))) return rejected("revision_conflict");
      let prior = initial;
      if (root.kind !== "known") {
        const attempt = root.kind === "fresh" ? await this.journal.reserve(scope, bootstrap) : root.attempt;
        if (!attempt) return rejected("revision_conflict");
        const confirmed = await this.writer.bootstrapOutcome(scope.root, scope.quotaBytes, bootstrap, deadline, !!initial.fields);
        if (typeof confirmed === "string") throw new OwnershipUncertain("journal");
        await this.journal.confirm(scope, attempt);
        prior = confirmed;
      }
      const exactRoot = { prior, quota: scope.quotaBytes, deadline };
      const change = (operation: "reserve" | "projection" | "initialize" | "ready", expected: string, next: string) =>
        this.writer.changeSource(operation, keys, expected, next, record.group, bootstrap, state, exactRoot);
      if (!before && !await change("reserve", "", reserved)) throw new OwnershipUncertain("mutation");
      const current = before?.raw ?? reserved;
      // Only create the group when the stream itself is absent. A retained group
      // is accepted by the exact empty coverage check in the ready transition.
      const streamExists = await this.writer.readSource("streamExists", keys);
      if (record.version === 3) {
        const projection = JSON.stringify({ version: 1, binding: record.retentionBinding, sequence: 0,
          phase: "ready", removed: 0, lastRemoved: "0-0", maxDeletedEntryId: "0-0",
          prefixDigest: record.retentionBinding, operation: null });
        if (current === reserved && streamExists === 0 && source.kind !== "known") {
          if (!await change("projection", reserved, projection)) throw new OwnershipUncertain("mutation");
        } else if (await this.writer.readSource("projectionRead", keys) !== projection) throw new OwnershipUncertain("journal");
      }
      if (current === reserved && streamExists === 0 && !await change("initialize", reserved, ""))
        throw new OwnershipUncertain("mutation");
      if (!await change("ready", current, ready)) throw new OwnershipUncertain("mutation");
      if (source.kind !== "known") await this.journal.confirm(scope, source.attempt, "source");
      return { kind: "confirmed", control: ready };
    }, rejected(), uncertain, 30_000);
  }

  async authorizeOrderedPublisher(source: SourceBinding, request: PublisherIdentity): Promise<Readonly<{ connectionId: string }> | null> {
    const scope = this.scope(source);
    const approval = scope && this.scopes.get(scope.root)?.ordered;
    if (!scope || !orderedScope(scope) || (this.mode !== "control" && this.mode !== "outcomeControl") || approval?.kind !== "openPublisher" ||
        !isDeepStrictEqual(request, approval.publisher) || !isCanonicalUuid(request.connectionId)) return null;
    const { connectionId } = request;
    const identity = this.identity;
    const { memoryBudgetBytes, diskReserveBytes } = this.publisherTarget;
    if (!isDeepStrictEqual(request.target, this.publisherTarget) ||
        !Number.isSafeInteger(this.authorityBudgetBytes) || this.authorityBudgetBytes < 1 ||
        !Number.isSafeInteger(memoryBudgetBytes) || memoryBudgetBytes < this.authorityBudgetBytes ||
        !Number.isSafeInteger(diskReserveBytes) || Math.floor(diskReserveBytes / 3) < this.authorityBudgetBytes ||
        !isBoundedIdentityString(request.principal) || request.principal.length > 128 ||
        request.principal === identity.principal || request.control !== approval.control ||
        request.manifest !== identity.manifestSha256 || request.journalId !== identity.journalId ||
        request.journalIdentity !== identity.journalIdentity ||
        request.provenanceSha256 !== orderedProvenanceDigest(scope.evidence.source.provenance)) return null;
    return this.writer.run<Readonly<{ connectionId: string }> | null>(async () => {
      const current = await this.sourceControl(scope, approval.reservationId);
      if (!current || current.raw !== approval.control || current.record.lifecycle !== "publishing") return null;
      const outcome = scope.admission.kind === "ordered_synthetic_v2";
      if (outcome) {
        const context = await this.outcomeContext(scope, approval.reservationId);
        const coverage = decodeCoverage(await this.writer.readSource("inspect", current.keys, current.raw));
        if (!context || context.source.raw !== current.raw || context.snap.state.lifecycle !== "ready" || coverage?.count !== 0) return null;
      }
      const grant = await this.journal.status(scope, "producer");
      const before = await this.writer.readProducerClock(current.keys, current.raw, true, outcome);
      if (grant.kind !== "known" || grant.attempt.bootstrapSha256 !== sha256(Buffer.from(current.raw)) ||
          !before || conservativeAuthorityTime(before, before) >= current.record.expiresAtMs) return null;
      const attempt = await this.journal.reserve(scope, publisherEvidence(approval.publisher), "publisher");
      if (!attempt) return null;
      await this.journal.confirm(scope, attempt, "publisher");
      const after = await this.writer.readProducerClock(current.keys, current.raw, true, outcome);
      if (!after || conservativeAuthorityTime(before, after) >= current.record.expiresAtMs) return null;
      return { connectionId };
    }, null, null, ADMISSION_WORK_MS);
  }

  async inspectInterruptedRenewal(source: SourceBinding): Promise<RenewalInspection> {
    const scope = this.scope(source);
    const approval = scope && this.scopes.get(scope.root)?.ordered;
    if (this.mode !== "recovery" || !scope || !orderedScope(scope) ||
        scope.admission.kind !== "ordered_synthetic_v2" || approval?.kind !== "inspectRenewal") return uncertain;
    return this.writer.run<RenewalInspection>(async () => {
      const base = controlRecord(scope, this.journal.manifestSha256, approval.reservationId);
      const old = decodeControl(approval.control, base);
      const context = await this.outcomeContext(scope, approval.reservationId);
      if (!old || old.lifecycle !== "publishing" || !context) return uncertain;
      const revision = (old.lease?.revision ?? 0) + 1;
      if (revision > (old.version === 3 ? MAX_CONTINUOUS_COUNT : MAX_RENEWALS)) return uncertain;
      const prior = await this.journal.status(scope, leaseSlot(old));
      const pending = await this.journal.status(scope, `lease_${revision}`);
      if (prior.kind !== "known" || prior.attempt.bootstrapSha256 !== sha256(Buffer.from(approval.control)) ||
          pending.kind === "fresh" || !pending.attempt.renewal ||
          pending.attempt.renewal.previous !== Buffer.from(approval.control).toString("base64")) return uncertain;
      const bytes = Buffer.from(pending.attempt.renewal.candidate, "base64").toString("utf8");
      const next = decodeControl(bytes, base);
      if (!next || next.lifecycle !== "publishing" || next.lease?.revision !== revision ||
          next.expiresAtMs <= old.expiresAtMs ||
          JSON.stringify({ ...old, expiresAtMs: next.expiresAtMs, lease: next.lease }) !== bytes ||
          (old.lease && old.lease.binding !== next.lease.binding)) return uncertain;
      const { snap, source: current } = context;
      const kind = current.raw === bytes ? "successor" : current.raw === approval.control && pending.kind === "attempted"
        ? "predecessor" : null;
      if (!kind) return uncertain;
      await this.writer.checkCurrent(scope.root, scope.quotaBytes, snap.prior);
      if ((await this.sourceControl(scope, approval.reservationId))?.raw !== current.raw) return uncertain;
      // Diagnostic evidence only. A separate retire approval must revalidate
      // exact observed control, all coverage and exclusion at the mutation.
      return { kind, control: current.raw, activationRevision: snap.state.revision,
        notBeforeMs: Math.max(old.expiresAtMs, next.expiresAtMs, snap.outcome?.state.owner?.expiresAtMs ?? 0),
        confirmed: kind === "successor" && pending.kind === "known" };
    }, uncertain, uncertain, ADMISSION_WORK_MS);
  }

  async renewProducerGrant(source: SourceBinding, outerDeadline: number, financialDemand = false): Promise<RenewalResult> {
    const scope = this.scope(source);
    const approval = scope && this.scopes.get(scope.root)?.ordered;
    if (!scope || !orderedScope(scope) || !approval ||
        approval.kind !== "renew" ||
        !Number.isFinite(outerDeadline) ||
        (financialDemand && scope.admission.timingProfile !== ISOLATED_FINANCIAL_TIMING)) return uncertain;
    return this.renewProducer(scope, approval, outerDeadline, financialDemand);
  }

  private async renewProducer(scope: OrderedScope, approval: RenewalApproval, outerDeadline: number,
    financialDemand = false): Promise<RenewalResult> {
    const consumer = this.scopes.get(scope.root)?.consumerId;
    if (!consumer || this.mode !== "outcomeControl" ||
        !isCanonicalUuid(approval.readerOwner)) return uncertain;
    const { publisher, readerOwner, control, continuity } = approval;
    const live = () => performance.now() < outerDeadline && isDeepStrictEqual(continuity(), { ...publisher, control });
    return this.writer.run<RenewalResult>(async deadline => {
      const old = decodeControl(control, controlRecord(scope, this.journal.manifestSha256, approval.reservationId));
      const context = await this.outcomeContext(scope, approval.reservationId);
      if (!old || old.version === 1 || old.lifecycle !== "publishing" || !context || !live()) return uncertain;
      const { snap, ledger, source: current } = context;
      const binding = leaseBinding(publisher, readerOwner, consumer);
      const revision = (old.lease?.revision ?? 0) + 1;
      if (old.version === 3) {
        const head = await this.journal.leaseHead(scope);
        if (head.pending || head.revision !== revision - 1) return uncertain;
      }
      if (revision > (old.version === 3 ? MAX_CONTINUOUS_COUNT : MAX_RENEWALS) || conservativeAuthorityTime(snap.prior, snap.prior) >= old.expiresAtMs ||
          (old.lease ? old.lease.binding !== binding : control !== publisher.control)) return uncertain;
      const grant = await this.journal.status(scope, leaseSlot(old));
      const opening = await this.journal.status(scope, "publisher");
      const reader = await this.journal.status(scope, "reader");
      const evidence = Buffer.from(JSON.stringify({ control: publisher.control, owner: readerOwner, consumer }));
      if (grant.kind !== "known" || grant.attempt.bootstrapSha256 !== sha256(Buffer.from(control)) ||
          opening.kind !== "known" || opening.attempt.bootstrapSha256 !== sha256(publisherEvidence(publisher)) ||
          reader.kind !== "known" || reader.attempt.bootstrapSha256 !== sha256(evidence)) return uncertain;
      const slot = `lease_${revision}` as const;
      // An existing reservation may have reached Redis. Never retry or adopt
      // it to continue the old strategy; retain it for independent inspection.
      if ((await this.journal.status(scope, slot)).kind !== "fresh" || current.raw !== control) return uncertain;
      const defer: RenewalResult = live() ? { kind: "deferred" } : uncertain;
      if (ledger.state.block || ledger.state.trim || (ledger.state.owner && ledger.state.owner.id !== readerOwner) ||
          ledger.deliveries.some(item => item.kind !== "committed" || !item.receipt)) return defer;
      const disposed = outcomeDisposed(ledger);
      const coverage = await this.writer.sourceRows(current.keys, current.raw, snap.prior.fields![2], consumer, "renew");
      // Renewal does not append. At finite capacity a marked financial
      // source may renew only to dispose an existing unread suffix.
      if (!coverage || coverage.pending || coverage.disposed !== disposed.length ||
          (old.version !== 3 && coverage.rows.length >= old.maxEntries &&
            !(old.timingProfile === ISOLATED_FINANCIAL_TIMING && financialDemand && coverage.disposed < coverage.rows.length)) ||
          disposed.some((item, i) => coverage.rows[i]?.id !== item.entry || coverage.rows[i].raw.toString("base64") !== item.raw))
        return defer;
      const frontier = sha256(encodeRecord([approval.reservationId, sha256(snap.prior.fields![1]), binding,
        ledger.state.checkpoint, snap.state.checkpoint.state.digest, ledger.state.owner ?? null, coverage.disposed,
        coverage.evidence.map(item => item.toString("base64")), opening.attempt.bootstrapSha256, reader.attempt.bootstrapSha256,
        ...(old.version === 3 ? [ledger.prefix?.anchor ?? null] : [])]));
      const isolated = old.timingProfile === ISOLATED_FINANCIAL_TIMING;
      if (isolated && old.version === 3 && (old.lease?.revision ?? 0) > 2)
        await this.journal.pruneContinuous(scope, "lease", old.lease!.revision - 2);
      // Sample the isolated successor only after the frontier and journal
      // status checks. Once reserved, its exact bytes and expiry are immutable.
      const sample = isolated ? await this.writer.readProducerClock(current.keys, control, false, true) : snap.prior;
      if (!sample || !live() || performance.now() >= deadline) return uncertain;
      const next = { ...old, expiresAtMs: sample.now + outcomeLeaseCeiling(scope), lease: { revision, binding } };
      const bytes = JSON.stringify(next);
      if (next.expiresAtMs <= old.expiresAtMs || Buffer.byteLength(bytes) > CONTROL_BYTES || !live()) return defer;
      if (financialDemand) {
        const now = performance.now();
        deadline = Math.min(deadline, isolatedFinancialCandidateCutoff(now,
          next.expiresAtMs - conservativeAuthorityTime(snap.prior, sample)));
        if (now + FSYNC_MS + CLOCK_TOLERANCE_MS >= deadline) return defer;
      }
      if (!isolated && old.version === 3 && (old.lease?.revision ?? 0) > 2)
        await this.journal.pruneContinuous(scope, "lease", old.lease!.revision - 2);
      const attempt = await this.journal.reserveRenewal(scope, slot, control, bytes, frontier);
      if (!attempt || !live() || performance.now() >= deadline ||
          conservativeAuthorityTime(snap.prior, snap.prior) >= old.expiresAtMs) return uncertain;
      const fields = snap.prior.fields!;
      const changed = await this.writer.changeRenewal(current.keys, control, bytes, old.group, fields[1], fields[2],
        { prior: snap.prior, quota: scope.quotaBytes, deadline, coverage: coverage.evidence, live });
      if (changed !== "confirmed") return { kind: "no_write", reason: changed };
      if (!live() || performance.now() >= deadline) return uncertain;
      await this.journal.confirmRenewal(scope, slot, attempt);
      const clock = await this.writer.readProducerClock(current.keys, bytes, true, true);
      if (!clock || !live() || performance.now() >= deadline ||
          conservativeAuthorityTime(snap.prior, clock) >= old.expiresAtMs) return uncertain;
      return { kind: "confirmed", control: bytes };
    }, uncertain, uncertain, ADMISSION_WORK_MS, outerDeadline);
  }

  async changeOrderedSource(source: SourceBinding, reason?: SourceGap, possibleEntryId?: string | null):
    Promise<SourceChangeResult | Rejection | typeof uncertain> {
    const scope = this.scope(source);
    const approval = scope && this.scopes.get(scope.root)?.ordered;
    if (!scope || !orderedScope(scope) || (this.mode !== "control" && this.mode !== "outcomeControl") ||
        !approval) return rejected();
    if (approval.kind === "renew") {
      const result = await this.renewProducer(scope, approval, performance.now() + ADMISSION_WORK_MS);
      return result.kind === "confirmed" ? result : result.kind === "deferred" ? rejected() : uncertain;
    }
    if (approval.kind !== "grant" && approval.kind !== "pause" && approval.kind !== "retire") return rejected();
    const op = approval.kind;
    const outcome = scope.admission.kind === "ordered_synthetic_v2";
    if (outcome && this.mode !== "outcomeControl" && op !== "retire") return rejected();
    const gapReason = reason ?? "uncertain";
    const entryId = parseRedisEntryId(possibleEntryId);
    if (op === "pause" && (!["capacity", "age", "gap", "uncertain"].includes(gapReason) ||
        (possibleEntryId != null && !entryId) || approval.evidence.reason !== gapReason ||
        approval.evidence.entryId !== entryId)) return rejected();
    if (op === "grant") await (await this.history(scope))?.verifyProtectedOpening(source);
    return this.writer.run<SourceChangeResult | Rejection | typeof uncertain>(async (deadline) => {
      const snap = await this.snapshot(scope);
      const current = await this.sourceControl(scope, approval.reservationId);
      if (!snap || !current || current.raw !== approval.control || snap.state.revision !== approval.activationRevision) {
        return rejected("revision_conflict");
      }
      if (outcome) {
        const registration = await this.journal.status(scope, "source");
        if (registration.kind === "fresh" || registration.attempt.id !== approval.reservationId ||
            (op !== "retire" && registration.kind !== "known") ||
            registration.attempt.bootstrapSha256 !== sha256(snap.prior.fields![1])) throw new OwnershipUncertain("journal");
      }
      const { record, raw, keys } = current;
      const { lifecycle } = record;
      const sealOutcome = op === "retire" && scope.admission.kind === "ordered_synthetic_v2" &&
        (lifecycle === "publishing" || lifecycle === "paused");
      const clean = approval.kind === "retire" ? approval.clean : undefined;
      if (sealOutcome) {
        const last = snap.outcome?.records.at(-1);
        if (last?.completion?.noEffect && !last.ack) return rejected();
        // Do not inspect the stop journal before exclusion and then wait into
        // an expired grant: a clean-stop intent may still be captured.
        if (Math.max(record.expiresAtMs, snap.outcome?.state.owner?.expiresAtMs ?? 0) > snap.prior.now) return rejected();
        const stop = await this.journal.status(scope, "stop", true);
        if (stop.kind !== "fresh" && (stop.kind !== "known" ||
            !matchesOutcomeStop(stop.attempt.stop, approval.reservationId, raw, clean))) return rejected();
      }
      let coverage: Buffer[] | undefined;
      if (sealOutcome && !await this.settledOutcomeRenewal(scope, record, raw)) return uncertain;
      if (clean) {
        const ledger = snap.outcome;
        if (!sealOutcome || lifecycle !== "publishing" || !ledger || ledger.state.block || ledger.state.trim ||
            ledger.deliveries.some(delivery => delivery.kind !== "committed" || !delivery.receipt)) return rejected();
        await (await this.history(scope))?.verifyProtectedTip(source, ledger.records.at(-1)?.journalReceipt);
        const opening = await this.journal.status(scope, "publisher");
        const grant = await this.journal.status(scope, leaseSlot(record));
        if (opening.kind !== "known" || opening.attempt.bootstrapSha256 !== sha256(publisherEvidence(clean.publisher)) ||
            grant.kind !== "known" || grant.attempt.bootstrapSha256 !== sha256(Buffer.from(raw))) return rejected();
        const disposed = outcomeDisposed(ledger);
        if ((disposed.at(-1)?.entry ?? null) !== clean.lastEntryId) return rejected();
      }
      let next: SourceControl;
      if (sealOutcome) {
        next = { ...record, revision: "5", lifecycle: "retired", expiresAtMs: 0,
          gap: clean ? null : record.gap ?? {
            reason: "uncertain", recordedAtMs: snap.prior.now, entryId: snap.state.oldestUnresolved?.entryId ?? null,
          } };
      } else if (op === "grant" && lifecycle === "ready" && snap.state.lifecycle === "ready") {
        next = { ...record, revision: "3", lifecycle: "publishing", producerFence: "1", expiresAtMs: snap.prior.now + outcomeLeaseCeiling(scope) };
      } else if (op === "pause" && lifecycle === "publishing") {
        const publisher = approval.evidence.publisher;
        if (publisher) {
          const opening = await this.journal.status(scope, "publisher");
          // A renewed grant retains the opening connection and its immutable journal evidence.
          const initial = record.lease ? approval.evidence.openingControl : raw;
          if (!initial || publisher.control !== raw || opening.kind === "fresh" ||
              sha256(publisherEvidence({ ...publisher, control: initial })) !== opening.attempt.bootstrapSha256) return rejected();
        } else if (gapReason !== "uncertain" || entryId) {
          return rejected();
        }
        next = { ...record, revision: "4", lifecycle: "paused", expiresAtMs: 0,
          gap: { reason: gapReason, recordedAtMs: snap.prior.now, entryId } };
      } else if (op === "retire" && (lifecycle === "paused" || lifecycle === "ready" || lifecycle === "reserved")) {
        const revision = lifecycle === "paused" ? "5" : lifecycle === "ready" ? "3" : "2";
        next = { ...record, revision, lifecycle: "retired" };
      } else {
        return rejected();
      }
      if (sealOutcome) {
        const ledger = snap.outcome;
        const binding = this.scopes.get(scope.root);
        if (!ledger || !binding) return rejected();
        const proof = await this.writer.sourceRows(keys, raw, snap.prior.fields![2], binding.consumerId, "seal");
        const terminal = proof && this.terminalOutcomeEvidence(ledger, proof, next.gap);
        if (!proof || !terminal || terminal.status !== (clean ? "cancelled" : "failed")) return rejected();
        coverage = proof.evidence;
      }
      const bytes = JSON.stringify(next);
      const attempt = op === "grant" ? await this.journal.reserve(scope, Buffer.from(bytes), "producer") : null;
      if (op === "grant" && !attempt) return rejected("revision_conflict");
      const fields = snap.prior.fields!;
      if (!await this.writer.changeSource(sealOutcome ? "sealOutcome" : op, keys, raw, bytes, record.group, fields[1], fields[2],
        fields.length === 7 ? { prior: snap.prior, quota: scope.quotaBytes, deadline, coverage } : undefined)) {
        if (attempt) throw new OwnershipUncertain("journal");
        return rejected("revision_conflict");
      }
      if (op === "retire" && outcome) {
        this.retireProtectedPortfolio(scope);
        if (clean && scope.history && snap.outcome) {
          const history = await this.history(scope);
          await history!.closeProtected(source, snap.outcome.records.map(row => row.entry));
        }
      }
      if (attempt) {
        await this.journal.confirm(scope, attempt, "producer");
        const clock = await this.writer.readProducerClock(keys, bytes, true, outcome);
        if (!clock || conservativeAuthorityTime(snap.prior, clock) >= next.expiresAtMs) throw new OwnershipUncertain("revalidation");
      }
      return { kind: "confirmed", control: bytes };
    }, rejected(), uncertain, ADMISSION_WORK_MS);
  }

  private async confirmedRetention(scope: OrderedScope, ledger: OutcomeLedger): Promise<boolean> {
    if (ledger.state.maintenance || ledger.state.trim) return false;
    const enrolled = await this.journal.status(scope, "source");
    if (enrolled.kind !== "known") return false;
    const record = controlRecord(scope, this.journal.manifestSha256, enrolled.attempt.id);
    if (!record.retentionBinding) return false;
    const raw = await this.writer.readSource("projectionRead", this.orderedKeys(scope));
    const projection = typeof raw === "string" ? decodeRetentionProjection(raw, record.retentionBinding) : null;
    if (!projection || projection.phase !== "ready") return false;
    const head = await this.journal.trimHead(scope);
    const anchor = ledger.prefix?.anchor;
    if (!head.released || head.pending || head.sequence !== projection.sequence || (anchor?.sequence ?? 0) !== projection.sequence ||
        (anchor?.count ?? 0) !== projection.removed || (anchor?.lastRemoved ?? "0-0") !== projection.lastRemoved ||
        (anchor?.digest ?? record.retentionBinding) !== projection.prefixDigest) return false;
    if (!head.head) return head.sequence === 0;
    const intent = head.head.reclamation && readActiveRetentionIntent(Buffer.from(head.head.reclamation, "base64"), record.retentionBinding);
    if (!intent || intent.sequence !== head.sequence || intent.nextProjection !== raw) return false;
    const graph = ledger.records[0]?.graph;
    const stateful = anchor && graph && readStatefulOutcomeCheckpoint(anchor.checkpoint, scope.evidence.source, graph);
    if ((stateful ? anchor?.checkpoint.state.digest : undefined) !== intent.anchorCheckpoint) return false;
    this.journal.forgetContinuous(scope, "outcome", projection.removed);
    this.journal.forgetContinuous(scope, "trim", projection.sequence - 1);
    return true;
  }

  /** Read-only diagnosis, never creates a grant or alters Redis/journal evidence. */
  async inspectInterruptedRetention(source: SourceBinding): Promise<ActiveRetentionInspection> {
    const scope = this.scope(source);
    const approval = scope && this.scopes.get(scope.root)?.ordered;
    if (this.mode !== "recovery" || !scope || !orderedScope(scope) ||
        scope.admission.profile !== "continuous_v1" || approval?.kind !== "inspectTrim") return uncertain;
    return this.writer.run<ActiveRetentionInspection>(async () => {
      const context = await this.outcomeContext(scope, approval.reservationId, true);
      if (!context || context.source.raw !== approval.control || !context.source.record.retentionBinding) return uncertain;
      const { snap, ledger, source: control } = context;
      const head = await this.journal.trimHead(scope, true);
      const stored = head.pending ?? (!head.released ? head.head : null);
      const intent = stored?.reclamation && readActiveRetentionIntent(Buffer.from(stored.reclamation, "base64"), control.record.retentionBinding!);
      if (!stored || !intent || intent.control !== control.raw || intent.bootstrap !== sha256(snap.prior.fields![1])) return uncertain;
      const inventory = await this.writer.readActiveRetention(control.keys, scope.quotaBytes, control.raw, retentionProjections(intent));
      if (!inventory || inventoryDigest(inventory.disposed, inventory.rows) !== (inventory.phase === "pre" ? intent.preInventory : intent.postInventory)) return uncertain;
      const state = snap.prior.fields![2].toString("utf8"), digest = sha256(snap.prior.fields![6]);
      if (!((digest === intent.oldLedger && (state === intent.oldState || state === intent.preparedState)) ||
          (digest === intent.newLedger && (state === intent.appliedState || state === intent.finalState)))) return uncertain;
      await this.writer.checkCurrent(scope.root, scope.quotaBytes, snap.prior);
      if ((await this.sourceControl(scope, approval.reservationId))?.raw !== control.raw) return uncertain;
      return { kind: "interrupted", control: control.raw, operation: intent.operation,
        intentSha256: stored.bootstrapSha256, sequence: intent.sequence, physical: inventory.phase,
        confirmed: !head.pending, notBeforeMs: Math.max(control.record.expiresAtMs, ledger.state.owner?.expiresAtMs ?? 0) };
    }, uncertain, uncertain, OUTCOME_FOLLOWUP_MS);
  }

  /** F2: actual bounded active reclamation or exact interrupted-operation recovery.
   * The live caller holds both original participant gates throughout this method. */
  async reclaimActiveOutcome(source: SourceBinding, outerDeadline: number): Promise<ActiveRetentionResult> {
    const scope = this.scope(source);
    if (scope && this.journal.financial && financialAllocation(this.journal.financial, scope)) return { kind: "deferred" };
    const binding = scope && this.scopes.get(scope.root);
    const approval = binding?.ordered;
    if (!scope || !binding || !orderedScope(scope) || scope.admission.profile !== "continuous_v1" ||
        this.mode !== "outcomeRetention" || !approval || (approval.kind !== "activeTrim" && approval.kind !== "recoverTrim") ||
        !Number.isFinite(outerDeadline)) return { kind: "deferred" };
    const recovering = approval.kind === "recoverTrim";
    const live = () => performance.now() < outerDeadline && this.status === "ready" &&
      (recovering || isDeepStrictEqual(approval.continuity(), { ...approval.publisher, control: approval.control }));
    return this.writer.run<ActiveRetentionResult>(async deadline => {
      if (!live()) return uncertain;
      const context = await this.outcomeContext(scope, approval.reservationId, true);
      if (!context || context.source.raw !== approval.control || context.source.record.version !== 3 ||
          !context.source.record.retentionBinding) return uncertain;
      const { snap, ledger } = context;
      const control = context.source;
      const retentionBinding = control.record.retentionBinding;
      const initialProjection = await this.writer.readSource("projectionRead", control.keys);
      if (typeof initialProjection !== "string") return uncertain;
      const projection = decodeRetentionProjection(initialProjection, retentionBinding);
      if (!projection) return uncertain;
      const head = await this.journal.trimHead(scope, true);
      const last = head.head?.reclamation && readActiveRetentionIntent(Buffer.from(head.head.reclamation, "base64"), retentionBinding);
      const finalImage = !!last && initialProjection === last.nextProjection &&
        snap.prior.fields![2].toString("utf8") === last.finalState && sha256(snap.prior.fields![6]) === last.newLedger;
      const stored = head.pending ?? (!head.released ? head.head : null);
      const known = !!stored && !head.pending;
      let intent: ActiveRetentionIntent;
      let attempt: NonNullable<Awaited<ReturnType<IsolatedOwnershipJournal["reserveTrim"]>>>;
      let candidate: Buffer;
      // No new operation is authorized after original participants are gone.
      if (recovering) {
        if (!stored && finalImage && last && head.head?.bootstrapSha256 === approval.intentSha256 &&
            last.operation === approval.operation && last.control === control.raw && head.released &&
            conservativeAuthorityTime(snap.prior, snap.prior) >= Math.max(control.record.expiresAtMs, ledger.state.owner?.expiresAtMs ?? 0) &&
            await this.confirmedRetention(scope, ledger)) return { kind: "reclaimed", projection: initialProjection };
        if (!stored || stored.bootstrapSha256 !== approval.intentSha256 ||
            conservativeAuthorityTime(snap.prior, snap.prior) < control.record.expiresAtMs ||
            (ledger.state.owner && conservativeAuthorityTime(snap.prior, snap.prior) < ledger.state.owner.expiresAtMs))
          return uncertain;
      } else {
        const opening = await this.journal.status(scope, "publisher");
        const reader = await this.journal.status(scope, "reader");
        const grant = await this.journal.status(scope, leaseSlot(control.record));
        const readerEvidence = encodeRecord({ control: approval.publisher.control, owner: approval.readerOwner, consumer: binding.consumerId });
        const nextLease = (control.record.lease?.revision ?? 0) + 1;
        const pendingLease = nextLease <= MAX_CONTINUOUS_COUNT ? await this.journal.status(scope, `lease_${nextLease}`) : null;
        if (!live() || control.record.lifecycle !== "publishing" || opening.kind !== "known" ||
            opening.attempt.bootstrapSha256 !== sha256(publisherEvidence(approval.publisher)) ||
            reader.kind !== "known" || reader.attempt.bootstrapSha256 !== sha256(readerEvidence) ||
            grant.kind !== "known" || grant.attempt.bootstrapSha256 !== sha256(Buffer.from(control.raw)) ||
            (control.record.lease && control.record.lease.binding !== leaseBinding(approval.publisher, approval.readerOwner, binding.consumerId)) ||
            !pendingLease || pendingLease.kind !== "fresh" || (ledger.state.owner && ledger.state.owner.id !== approval.readerOwner) ||
            conservativeAuthorityTime(snap.prior, snap.prior) >= control.record.expiresAtMs) return uncertain;
      }
      if (stored) {
        if (!ledger.state.owner) return uncertain;
        const prepared = stored.reclamation && readActiveRetentionIntent(Buffer.from(stored.reclamation, "base64"), retentionBinding);
        if (!prepared || prepared.control !== control.raw || prepared.bootstrap !== sha256(snap.prior.fields![1]) ||
            (recovering && approval.operation !== prepared.operation) ||
            prepared.sequence !== (known ? head.sequence : head.sequence + 1)) return uncertain;
        intent = prepared;
        attempt = stored;
        if (known && initialProjection === intent.oldProjection) return uncertain; // journal ahead is not a retry
        const digest = sha256(snap.prior.fields![6]);
        if (digest === intent.oldLedger) {
          const clean = { ...ledger, state: { ...ledger.state, maintenance: undefined } };
          const anchor = candidateOutcomeAnchor(clean, scope.evidence.source);
          if (!anchor || anchor.count !== intent.removed || anchor.sequence !== intent.sequence) return uncertain;
          candidate = encodeOutcomeLedger(ledger.records, { entries: [], checkpoint: anchor.checkpoint, anchor });
        } else if (digest === intent.newLedger) candidate = snap.prior.fields![6];
        else return uncertain;
        if (sha256(candidate) !== intent.newLedger) return uncertain;
      } else {
        if (recovering || projection.phase !== "ready" || !await this.confirmedRetention(scope, ledger))
          return uncertain;
        // Reclaim a previously confirmed cleanup backlog before allocating a
        // new operation. This is safe only in the exact ready state above.
        if (projection.sequence > 0) {
          await this.journal.pruneContinuous(scope, "outcome", projection.removed);
          await this.journal.pruneContinuous(scope, "trim", projection.sequence - 1);
        }
        const anchor = candidateOutcomeAnchor(ledger, scope.evidence.source);
        const prefix = ledger.prefix?.entries;
        const survivor = ledger.records[0];
        if (!anchor || !prefix?.length || !survivor || !ledger.state.owner) {
          return finalImage && last && last.control === control.raw && head.released && live()
            ? { kind: "reclaimed", projection: initialProjection } : { kind: "deferred" };
        }
        // Three barriers plus the existing clock reserve must fit before intent.
        if (performance.now() + 3 * (FSYNC_MS + CLOCK_TOLERANCE_MS) >= deadline) return { kind: "deferred" };
        const coverage = await this.writer.sourceRows(control.keys, control.raw, snap.prior.fields![2], binding.consumerId, "renew");
        const disposed = outcomeDisposed(ledger);
        if (!coverage || coverage.pending || coverage.disposed !== disposed.length ||
            disposed.some((record, i) => coverage.rows[i]?.id !== record.entry ||
              coverage.rows[i].raw.toString("base64") !== record.raw)) return { kind: "deferred" };
        const removedBefore = ledger.prefix?.anchor?.count ?? 0;
        for (const [index, record] of prefix.entries()) {
          const witness = await this.journal.status(scope, `outcome_${removedBefore + index + 1}`);
          if (!record.witness || witness.kind !== "known" || witness.attempt.bootstrapSha256 !== record.witness)
            return uncertain;
        }
        for (const [index, delivery] of ledger.deliveries.entries()) {
          if (delivery.kind !== "committed" || !delivery.receipt) return uncertain;
          const witness = await this.journal.status(scope, `outcome_${outcomeOrdinalBase(ledger) + index + 1}`);
          if (witness.kind !== "known" || witness.attempt.bootstrapSha256 !== sha256(this.outcomeWitness(delivery))) return uncertain;
        }
        const operation = randomUUID();
        const preparedRevision = incrementOwnershipCounter(ledger.state.revision) as ActivationRevision | null;
        const appliedRevision = preparedRevision && incrementOwnershipCounter(preparedRevision) as ActivationRevision | null;
        const finalRevision = appliedRevision && incrementOwnershipCounter(appliedRevision) as ActivationRevision | null;
        if (!preparedRevision || !appliedRevision || !finalRevision) return { kind: "deferred" };
        const marker = { operation, sequence: anchor.sequence };
        const nextProjection = JSON.stringify({ ...projection, sequence: anchor.sequence, removed: anchor.count,
          lastRemoved: anchor.lastRemoved, prefixDigest: anchor.digest });
        const maintenanceProjection = JSON.stringify({ ...projection, phase: "maintenance", operation });
        candidate = encodeOutcomeLedger(ledger.records, { entries: [], checkpoint: anchor.checkpoint, anchor });
        const version = survivor.graph && readStatefulOutcomeCheckpoint(anchor.checkpoint, scope.evidence.source, survivor.graph)
          ? { version: 2 as const, anchorCheckpoint: anchor.checkpoint.state.digest } : { version: 1 as const };
        intent = { ...version, operation, control: control.raw, bootstrap: sha256(snap.prior.fields![1]),
          oldProjection: initialProjection, maintenanceProjection, nextProjection, removed: anchor.count, sequence: anchor.sequence,
          batch: prefix.length, boundary: survivor.entry,
          cutoffMs: Math.min(control.record.expiresAtMs, Math.floor(snap.prior.now + deadline - snap.prior.ended - CLOCK_TOLERANCE_MS)),
          preDisposed: coverage.disposed, preInventory: inventoryDigest(coverage.disposed, coverage.rows),
          postInventory: inventoryDigest(coverage.disposed - prefix.length, coverage.rows.slice(prefix.length)),
          oldState: snap.prior.fields![2].toString("utf8"),
          preparedState: encodeOutcomeState({ ...ledger.state, revision: preparedRevision, maintenance: marker }).toString("utf8"),
          appliedState: encodeOutcomeState({ ...ledger.state, revision: appliedRevision, maintenance: marker }).toString("utf8"),
          finalState: encodeOutcomeState({ ...ledger.state, revision: finalRevision }).toString("utf8"),
          oldLedger: sha256(snap.prior.fields![6]), newLedger: sha256(candidate) };
        const evidence = encodeRecord(intent);
        if (!readActiveRetentionIntent(evidence, retentionBinding) || !live() ||
            performance.now() + 3 * (FSYNC_MS + CLOCK_TOLERANCE_MS) >= deadline) return { kind: "deferred" };
        const reserved = await this.journal.reserveTrim(scope, intent.sequence, evidence);
        if (!reserved) return uncertain;
        attempt = reserved;
      }
      const cutoff = recovering ? deadline : Math.min(deadline,
        performance.now() + intent.cutoffMs - conservativeAuthorityTime(snap.prior, snap.prior));
      const currentLive = () => live() && performance.now() < cutoff;
      const projections = retentionProjections(intent);
      let prior = snap.prior;
      let currentProjection = initialProjection;
      let rows = await this.writer.readActiveRetention(control.keys, scope.quotaBytes, control.raw, projections);
      const exactInventory = (value: RetentionRows | null) => !!value &&
        inventoryDigest(value.disposed, value.rows) === (value.phase === "pre" ? intent.preInventory : intent.postInventory) &&
        value.disposed === intent.preDisposed - (value.phase === "post" ? intent.batch : 0);
      if (!rows || !exactInventory(rows) || !currentLive()) return uncertain;
      const state = prior.fields![2].toString("utf8"), oldLedger = sha256(prior.fields![6]) === intent.oldLedger;
      if (known && (oldLedger || rows.phase !== "post" || (state !== intent.appliedState && state !== intent.finalState))) return uncertain;
      if (!known) {
        if (oldLedger) {
          if (state !== intent.oldState && state !== intent.preparedState) return uncertain;
          if (rows.phase === "pre") {
            const prepared = await this.writer.changeActiveRetention(control.keys, scope.quotaBytes, prior, "prepare",
              control.raw, projections, Buffer.from(intent.preparedState), prior.fields![6], intent.batch,
              intent.boundary, rows, cutoff, currentLive, recovering);
            if (!prepared) return uncertain;
            prior = prepared;
            currentProjection = intent.maintenanceProjection;
          } else if (state !== intent.preparedState || currentProjection !== intent.maintenanceProjection) return uncertain;
        } else if (state !== intent.appliedState || rows.phase !== "post" || currentProjection !== intent.maintenanceProjection) return uncertain;
        // Applies exact MINID only for a verified pre-image; post-image recovery
        // performs a fresh root-clock write and barrier without deleting again.
        const applied = await this.writer.changeActiveRetention(control.keys, scope.quotaBytes, prior, "apply",
          control.raw, projections, Buffer.from(intent.appliedState), candidate, intent.batch,
          intent.boundary, rows, cutoff, currentLive, recovering);
        if (!applied) return uncertain;
        prior = applied;
        rows = await this.writer.readActiveRetention(control.keys, scope.quotaBytes, control.raw, projections);
        if (!rows || rows.phase !== "post" || !exactInventory(rows) || !currentLive()) return uncertain;
        await this.journal.confirmTrim(scope, intent.sequence, attempt);
      }
      if (!currentLive()) return uncertain;
      const released = await this.writer.changeActiveRetention(control.keys, scope.quotaBytes, prior, "release",
        control.raw, projections, Buffer.from(intent.finalState), candidate, intent.batch, intent.boundary, rows,
        cutoff, currentLive, recovering);
      if (!released || !currentLive()) return uncertain;
      await this.journal.confirmTrimRelease(scope, intent.sequence, attempt);
      const verified = readOutcomeLedger(snap.bootstrap, released.fields![2], released.fields![6], released.now, "continuous", outcomeLeaseCeiling(scope));
      if (!verified || !await this.confirmedRetention(scope, verified)) return uncertain;
      // A lost cleanup response is safe: the confirmed head still excludes old
      // slots, and a later maintenance pass can repeat bounded pruning.
      await this.journal.pruneContinuous(scope, "outcome", intent.removed);
      await this.journal.pruneContinuous(scope, "trim", intent.sequence - 1);
      if (!currentLive()) return uncertain;
      return { kind: "reclaimed", projection: intent.nextProjection };
    }, { kind: "deferred" }, uncertain, OUTCOME_FOLLOWUP_MS, outerDeadline);
  }

  private async outcomeContext(scope: OrderedScope, reservationId: string, allowMaintenance = false) {
    const snap = await this.snapshot(scope, allowMaintenance);
    const source = await this.sourceControl(scope, reservationId);
    if (!snap?.outcome || !snap.prior.fields || !source) return null;
    const registered = await this.journal.status(scope, "source");
    if (registered.kind !== "known" || registered.attempt.id !== reservationId ||
        registered.attempt.bootstrapSha256 !== sha256(snap.prior.fields[1])) throw new OwnershipUncertain("journal");
    return { snap, ledger: snap.outcome, source };
  }

  private async settledOutcomeRenewal(scope: OrderedScope, control: SourceControl, raw: string): Promise<boolean> {
    if (control.producerFence === "0" || control.lifecycle === "retired") return true;
    const revision = control.lease?.revision ?? 0;
    if (control.version === 3) {
      const head = await this.journal.leaseHead(scope);
      if (head.pending || head.revision !== revision) return false;
    } else if (revision < MAX_RENEWALS && (await this.journal.status(scope, `lease_${revision + 1}`)).kind !== "fresh") {
      return false;
    }
    const grant = await this.journal.status(scope, leaseSlot(control));
    return grant.kind === "known" && (control.lifecycle === "paused" || grant.attempt.bootstrapSha256 === sha256(Buffer.from(raw)));
  }

  async inspectOutcomeLifecycle(source: SourceBinding): Promise<OutcomeLifecycleInspection> {
    const scope = this.scope(source);
    const approval = scope && this.scopes.get(scope.root)?.ordered;
    if (!scope || !orderedScope(scope) || this.mode !== "outcomeReporting" || approval?.kind !== "inspect") return uncertain;
    return this.writer.run<OutcomeLifecycleInspection>(async () => {
      const context = await this.outcomeContext(scope, approval.reservationId);
      if (!context) return { kind: "repair_required" };
      const { snap, ledger, source: control } = context;
      const exact = { control: control.raw, revision: ledger.state.revision, stateSha256: sha256(snap.prior.fields![2]) };
      if (control.record.lifecycle === "retired")
        return { ...exact, kind: ledger.state.trim?.phase === "intent" ? "trim_pending" : "retired" };
      if (!await this.settledOutcomeRenewal(scope, control.record, control.raw)) return { ...exact, kind: "renewal_pending" };
      if (Math.max(control.record.expiresAtMs, ledger.state.owner?.expiresAtMs ?? 0) > snap.prior.now)
        return { ...exact, kind: "waiting" };
      if (ledger.state.block) {
        const committed = blockedCommittedOutcome(ledger);
        if (committed && !await this.verifiedOutcomeWitness(scope,
            outcomeOrdinalBase(ledger) + ledger.records.length, committed))
          return { ...exact, kind: "recover_blocked" };
        return { ...exact, kind: "blocked" };
      }
      const observed = await this.writer.readOutcomeSource(control.keys, scope.quotaBytes, control.raw);
      if (!observed || (observed.row && !observed.row.raw) || (observed.pending && !observed.row))
        return { kind: "repair_required" };
      const last = ledger.deliveries.at(-1);
      const missingWitness = last?.kind === "committed" && !await this.verifiedOutcomeWitness(scope,
        outcomeOrdinalBase(ledger) + ledger.records.length, last);
      return { ...exact, kind: observed.pending || missingWitness || (last && (last.kind !== "committed" || !last.receipt))
        ? "recover" : "idle" };
    }, uncertain, uncertain, OUTCOME_FOLLOWUP_MS);
  }

  private outcomeWitness(delivery: Extract<DeliveryRecord, { kind: "committed" }>) {
    const obligation = delivery.outcome.fullHistory;
    const history = obligation.kind === "pending" ? obligation.history : obligation.receipt.history;
    return encodeRecord({ delivery: delivery.claim.delivery, identity: delivery.claim.identity, input: delivery.claim.input.digest,
      predecessor: delivery.claim.predecessor.state.digest, owner: delivery.claim.admittedBy,
      checkpoint: delivery.outcome.checkpoint, status: delivery.outcome.status, version: delivery.outcome.version, history,
      ...(delivery.outcome.actionIds.length && { actionIds: delivery.outcome.actionIds }) });
  }

  /** ACK/reporting principals cannot read the financial root. They instead
   * check this immutable release link, plus the exact existing FULL witness.
   * Missing evidence is a deferral, not a reason to block or replay the row.
   */
  private async preparedAbortClosureReleased(evidence: FinancialNoEffect): Promise<boolean> {
    if (evidence.reason !== "prepared_aborted") return evidence.preparedAbort === undefined;
    if (!evidence.preparedAbort) throw new OwnershipUncertain("journal");
    return this.journal.verifiedPreparedAbortLink(evidence.actionId, evidence.preparedAbort);
  }

  /** Requires an exact committed root or staged no-effect closure confirmed on its writing socket. */
  private async confirmOutcomeWitness(scope: RegisteredScope, ordinal: number, delivery: Extract<DeliveryRecord, { kind: "committed" }>) {
    const slot = `outcome_${ordinal}` as const;
    const bytes = this.outcomeWitness(delivery);
    const current = await this.journal.status(scope, slot);
    const attempt = current.kind === "fresh" ? await this.journal.reserve(scope, bytes, slot) : current.attempt;
    if (!attempt || attempt.bootstrapSha256 !== sha256(bytes)) throw new OwnershipUncertain("journal");
    if (current.kind !== "known") await this.journal.confirm(scope, attempt, slot);
  }

  private async verifiedOutcomeWitness(scope: RegisteredScope, ordinal: number,
    delivery: Extract<DeliveryRecord, { kind: "committed" }>): Promise<Sha256Digest | null> {
    const witness = await this.journal.status(scope, `outcome_${ordinal}`);
    if (witness.kind !== "known") return null;
    const digest = sha256(this.outcomeWitness(delivery)) as Sha256Digest;
    if (witness.attempt.bootstrapSha256 !== digest) throw new OwnershipUncertain("journal");
    return digest;
  }

  private async verifiedDisposedOutcomes(scope: RegisteredScope, ledger: OutcomeLedger): Promise<Sha256Digest[] | null> {
    const witnesses: Sha256Digest[] = [];
    const base = outcomeOrdinalBase(ledger);
    for (const [index, delivery] of ledger.deliveries.entries()) {
      if (delivery.kind !== "committed" || !delivery.receipt) return null;
      const digest = await this.verifiedOutcomeWitness(scope, base + index + 1, delivery);
      if (!digest) return null;
      witnesses.push(digest);
    }
    return witnesses;
  }

  async readReportableDelivery(delivery: DeliveryLocator): Promise<Extract<DeliveryRecord, { kind: "committed" }> | null> {
    const scope = this.scope(delivery.source);
    const id = parseRedisEntryId(delivery.entryId);
    if (!scope || !id || this.mode !== "outcomeReporting" || this.scopes.get(scope.root)?.ordered?.kind !== "inspect") return null;
    const result = await this.writer.run<Extract<DeliveryRecord, { kind: "committed" }> | null | typeof uncertain>(async () => {
      const ledger = (await this.snapshot(scope))?.outcome;
      if (!ledger) return null;
      const index = ledger.records.findIndex(record => record.entry === id);
      const record = ledger.deliveries[index];
      if (record?.kind !== "committed") return null;
      return await this.verifiedOutcomeWitness(scope, outcomeOrdinalBase(ledger) + index + 1, record) ? record : null;
    }, uncertain, uncertain, OUTCOME_FOLLOWUP_MS);
    if (result?.kind === "uncertain") throw new OwnershipUncertain("journal");
    return result;
  }

  private async currentReader(scope: OrderedScope, opening: Extract<OrderedApproval, { kind: "reader" }>,
    consumer: string, current: { record: SourceControl; raw: string }) {
    const { record, raw } = current;
    if (record.version === 3) {
      const head = await this.journal.leaseHead(scope);
      if (head.pending || head.revision !== (record.lease?.revision ?? 0)) return null;
      this.journal.forgetContinuous(scope, "lease", head.revision - 2);
    }
    if (!record.lease) return raw === opening.control ? opening : null;
    if (record.lease.binding !== leaseBinding(opening.publisher, this.ownerId, consumer)) return null;
    const grant = await this.journal.status(scope, leaseSlot(record));
    if (grant.kind !== "known" || grant.attempt.bootstrapSha256 !== sha256(Buffer.from(raw))) return null;
    return { ...opening, control: raw, publisher: snapshotPublisher({ ...opening.publisher, control: raw }) };
  }

  async withOutcomeMaintenance(source: SourceBinding, work: () => Promise<string | null>): Promise<string | null> {
    if (this.mode !== "outcomeExecution" || !this.scope(source) || this.status !== "ready" ||
        this.outcomeBusy || this.outcomeStopRequested) return null;
    this.outcomeBusy = true;
    try {
      const pending = Promise.resolve().then(work);
      this.outcomeWork = pending;
      return await pending;
    } finally {
      this.outcomeWork = undefined;
      this.outcomeBusy = false;
    }
  }

  bindFinancialRenewal(source: SourceBinding, request: (deadline: number) => Promise<string | null> | null): boolean {
    const scope = this.scope(source);
    if (!scope || !orderedScope(scope) || scope.admission.timingProfile !== ISOLATED_FINANCIAL_TIMING ||
        this.mode !== "outcomeExecution" || this.status !== "ready" || this.financialRenewalRequest ||
        this.outcomeStopRequested) return false;
    this.financialRenewalRequest = request;
    return true;
  }

  async executeOutcomeEvent(source: SourceBinding, fixture?: IsolatedPortfolioFixtureBarrier): Promise<OutcomeStepResult> {
    const scope = fixture && this.scope(source);
    if (fixture && (!parseRedisEntryId(fixture.entryId) || scope?.admission?.kind !== "ordered_synthetic_v2" ||
        scope.admission.timingProfile !== ISOLATED_FINANCIAL_TIMING || !this.workflow?.financialSlot)) return rejected();
    if (this.outcomeStopRequested || this.status !== "ready") return rejected();
    const wait = this.financialRenewalWait;
    if (wait && this.scope(source)?.root !== wait.root) return rejected("source_mismatch");
    if (wait && wait.control === undefined) return wait.result;
    if (this.outcomeBusy) return rejected();
    // No automatic retry. Only the caller's next explicit step may admit
    // the exact unread row using the independently verified adopted control.
    if (wait && !wait.control) return rejected();
    this.outcomeBusy = true;
    try {
      if (wait && fixture && wait.entryId !== fixture.entryId) return rejected();
      const pending = this.runOutcomeEvent(source, wait?.entryId ?? fixture?.entryId, wait?.control ?? undefined, fixture);
      this.outcomeWork = pending;
      const result = await pending;
      // A failed exact-row continuation remains terminal for this reader.
      // A later call must not silently discard the adopted-control binding.
      if (wait && this.financialRenewalWait === wait) {
        if (result.kind === "applied") this.financialRenewalWait = undefined;
        else wait.control = null;
      }
      return result;
    } finally {
      this.outcomeWork = undefined;
      this.outcomeBusy = false;
    }
  }

  /** Finish admitted work and existing ACKs only; unread rows remain for terminal disposition. */
  async drainOutcome(source: SourceBinding, begin: () => Promise<OutcomeDrainBoundary | null> | OutcomeDrainBoundary | null,
    stop: () => OutcomeStopBoundary | null, ack: (expected: OutcomeDrainAck) => Promise<boolean>): Promise<OutcomeStopBoundary | null> {
    const scope = this.scope(source);
    const binding = scope && this.scopes.get(scope.root);
    const opening = binding?.ordered;
    if (!scope || !binding || !orderedScope(scope) || this.mode !== "outcomeExecution" ||
        opening?.kind !== "reader" || this.outcomeStopRequested || this.status !== "ready") return null;
    this.outcomeStopRequested = true;
    try {
      const boundary = await begin();
      if (!boundary || !Number.isFinite(boundary.deadline) || performance.now() >= boundary.deadline) return null;
      const frontier = boundary.lastEntryId === null ? null : parseRedisEntryId(boundary.lastEntryId);
      if (boundary.lastEntryId !== null && !frontier) return null;
      // An in-flight event may finish under its original budget; no new external
      // step or maintenance can enter after the stop request.
      await this.outcomeWork;
      if (this.outcomeBusy || this.status !== "ready" || performance.now() >= boundary.deadline) return null;
      this.outcomeBusy = true;
      const inspect = () => this.writer.run(async () => {
        const context = await this.outcomeContext(scope, opening.reservationId);
        if (!context || context.source.raw !== boundary.control || context.source.record.lifecycle !== "publishing" ||
            context.source.record.gap || context.ledger.state.block || context.ledger.state.trim ||
            context.ledger.state.maintenance) return null;
        const reader = await this.currentReader(scope, opening, binding.consumerId, context.source);
        const publisher = await this.journal.status(scope, "publisher");
        if (!reader || !this.publisherLive(reader) || publisher.kind !== "known" ||
            publisher.attempt.bootstrapSha256 !== sha256(publisherEvidence(boundary.publisher))) return null;
        const observed = await this.writer.readOutcomeSource(context.source.keys, scope.quotaBytes, context.source.raw);
        if (!observed || !this.publisherLive(reader) ||
            (observed.row && (!observed.row.raw || !frontier || compareRedisEntryIds(observed.row.id, frontier) > 0))) return null;
        const last = context.ledger.deliveries.at(-1);
        const stateSha256 = sha256(context.snap.prior.fields![2]);
        if (observed.pending) {
          if (last?.kind !== "committed" || last.receipt || last.claim.delivery.entryId !== observed.row?.id) return null;
          return { kind: "ack" as const, entryId: last.claim.delivery.entryId, stateSha256 };
        }
        if (!await this.verifiedDisposedOutcomes(scope, context.ledger)) return null;
        const disposed = outcomeDisposed(context.ledger);
        // An unread row cannot earn a strategy claim after Stop. Preserve it for
        // independently approved failed retirement rather than fabricating an outcome.
        if (observed.row) return null;
        if (observed.count !== disposed.length || (disposed.at(-1)?.entry ?? null) !== frontier) return null;
        return { kind: "drained" as const, stateSha256, reader };
      }, null, null, OUTCOME_FOLLOWUP_MS, boundary.deadline);
      // The ordered source has at most one pending delivery. Reinspect once
      // after its independent ACK; no new admission can occur in this lane.
      for (let i = 0; i < 2; i++) {
        if (performance.now() >= boundary.deadline || this.closed.signal.aborted) return null;
        const next = await inspect();
        if (!next) return null;
        if (next.kind === "drained") {
          const evidence = stopEvidence(opening.reservationId, boundary, next.stateSha256);
          // A reserved stop is not a confirmed witness. It prevents an ordinary
          // retirement decision from replacing this clean-stop attempt.
          const attempt = await this.journal.reserveStop(scope, evidence);
          if (!attempt || this.closed.signal.aborted || performance.now() >= boundary.deadline ||
              !this.publisherLive(next.reader)) return null;
          const captured = stop();
          if (!captured || this.publisherLive(next.reader) ||
              !stopEvidence(opening.reservationId, captured, next.stateSha256).equals(evidence)) return null;
          await this.journal.confirm(scope, attempt, "stop");
          const retained = await this.journal.status(scope, "stop", true);
          if (retained.kind !== "known" || retained.attempt.bootstrapSha256 !== sha256(evidence) ||
              performance.now() >= boundary.deadline) return null;
          this.retireProtectedPortfolio(scope);
          return captured;
        }
        if (performance.now() + OUTCOME_ACK_BUDGET_MS > boundary.deadline ||
            !await ack({ control: boundary.control, stateSha256: next.stateSha256, entryId: next.entryId,
              deadline: boundary.deadline })) return null;
      }
      return null;
    } catch {
      return null;
    } finally {
      this.close();
      this.outcomeBusy = false;
    }
  }

  private async runOutcomeEvent(source: SourceBinding,
    expectedEntry?: RedisEntryId, adoptedControl?: string, fixture?: IsolatedPortfolioFixtureBarrier): Promise<OutcomeStepResult> {
    const started = performance.now();
    const scope = this.scope(source);
    const binding = scope && this.scopes.get(scope.root);
    const opening = binding?.ordered;
    if (!scope || !binding || !orderedScope(scope) || this.mode !== "outcomeExecution" ||
        opening?.kind !== "reader") return rejected();
    const workflow = this.workflow;
    const slot = workflow?.financialSlot;
    const timing = FINANCIAL_OUTCOME_TIMING;
    // The remaining work after admission alone must fit the approved ceiling.
    // The admission check below also charges the unfinished admission work.
    const leaseCeiling = outcomeLeaseCeiling(scope);
    const isolatedFinancial = scope.admission.timingProfile === ISOLATED_FINANCIAL_TIMING;
    if (isolatedFinancial && (!slot || !this.financial || ISOLATED_FINANCIAL_RUNWAY_MS >= leaseCeiling)) return rejected();
    if (slot && timing.afterAdmissionMs >= Math.min(leaseCeiling, scope.admission.maxAgeMs)) return rejected();
    const reducerMs = workflow ? OUTCOME_WORKFLOW_MS : OUTCOME_REDUCER_MS;
    const outerDeadline = started + outcomeExecutionBudget(workflow);
    const admissionDeadline = slot ? started + timing.admissionMs : outerDeadline - reducerMs - OUTCOME_COMPLETION_MS;
    const admit = async (deadline: number) => {
      if (this.outcomeStopRequested) return rejected();
      const context = await this.outcomeContext(scope, opening.reservationId);
      if (!context) throw new OwnershipUncertain("revalidation");
      if (!supportsOutcomeBootstrap(context.snap.bootstrap)) return rejected();
      const { snap, ledger, source: control } = context;
      if (adoptedControl && control.raw !== adoptedControl) return rejected("revision_conflict");
      if (workflow && !outcomeWorkflowPredecessor(workflow, snap.state.checkpoint, scope.evidence.source)) return rejected();
      if (snap.state.checkpoint.variableRevision !== "0" && this.liveVariables?.checkpoint !== snap.state.checkpoint.state.digest)
        throw new OwnershipUncertain("revalidation");
      const reader = await this.currentReader(scope, opening, binding.consumerId, control);
      if (!reader || control.record.lifecycle !== "publishing" || !this.publisherLive(reader))
        throw new OwnershipUncertain("revalidation");
      if (ledger.state.block || ledger.records.length >= OUTCOME_RECORD_LIMIT || ledger.records.some(record => record.graph !== workflow?.digest) ||
          ledger.deliveries.some(record => record.kind !== "committed" || !record.receipt)) {
        return rejected();
      }
      if (!await this.verifiedDisposedOutcomes(scope, ledger)) throw new OwnershipUncertain("journal");
      const observed = await this.writer.readOutcomeSource(control.keys, scope.quotaBytes, control.raw);
      const row = observed?.row;
      if (!this.publisherLive(reader)) throw new OwnershipUncertain("revalidation");
      if (this.outcomeStopRequested || !observed || observed.pending || !row?.raw ||
          (expectedEntry && row.id !== expectedEntry)) return rejected();
      const input = outcomeInput(scope.evidence.source, row.id, row.raw, !!workflow);
      const nextFence = incrementOwnershipCounter(ledger.state.revision);
      const entryMs = Number(row.id.split("-", 1)[0]);
      const previous = workflow?.sourceSeries && ledger.records.at(-1);
      if (!input || !nextFence || !Number.isSafeInteger(entryMs) || entryMs > observed.sample.now ||
          (workflow && !supportsOutcomeWorkflowInput(workflow, row.raw, previous ? Buffer.from(previous.raw, "base64") : undefined))) return rejected();
      const revision = nextFence as ActivationRevision;
      const ageDeadline = entryMs + control.record.maxAgeMs;
      if (!Number.isSafeInteger(ageDeadline)) return rejected();
      const expiry = Math.min(observed.sample.now + leaseCeiling, control.record.expiresAtMs, ageDeadline);
      const sampledAt = performance.now();
      const authorityNow = conservativeAuthorityTime(snap.prior, observed.sample);
      const remaining = expiry - authorityNow;
      // Renewal cannot overlap an executing outcome or an unacknowledged row.
      // Preserve producer runway independently of the original event-age bound.
      // Only a real unread, still eligible event requests early renewal.
      // The timer otherwise maintains idle continuity at a much lower cadence.
      if (isolatedFinancial &&
          !isolatedFinancialHasRunway(control.record.expiresAtMs - authorityNow,
            Math.max(0, outerDeadline - sampledAt))) {
        // The original deadline charges elapsed admission work once. A new
        // attempt must fit the original event-age window, and this exact row
        // may request at most one early renewal. No revision-spending loop
        // when a successor proves too late for the next admission attempt.
        const requestDeadline = isolatedFinancialDemandDeadline(sampledAt, ageDeadline - authorityNow);
        if (requestDeadline !== null && this.financialRenewalRequest &&
            this.financialRenewalRequestedFor !== row.id) {
          const pending = this.financialRenewalRequest(requestDeadline);
          if (pending) {
            this.financialRenewalRequestedFor = row.id;
            const completion = pending.then(control => {
              const current = this.financialRenewalWait;
              if (!current || current.result.entryId !== row.id || this.status !== "ready" ||
                  this.outcomeStopRequested || performance.now() >= requestDeadline) {
                if (current?.result.entryId === row.id) current.control = null;
                return "unavailable" as const;
              }
              current.control = control;
              return control ? "adopted" as const : "unavailable" as const;
            }, () => {
              if (this.financialRenewalWait?.result.entryId === row.id) this.financialRenewalWait.control = null;
              return "unavailable" as const;
            });
            const result = { kind: "renewal_deferred" as const, entryId: row.id, completion };
            this.financialRenewalWait = { root: scope.root, entryId: row.id, result };
            return result;
          }
        }
        return rejected();
      }
      const executionDeadline = slot ? Math.min(outerDeadline, sampledAt + remaining) : outerDeadline;
      // The current writer job already has an admission deadline. Reserve its
      // remaining time plus the longest reachable suffix from admission.
      if (slot ? deadline + timing.afterAdmissionMs >= executionDeadline : performance.now() + remaining < outerDeadline)
        return rejected();
      if (performance.now() + FSYNC_MS + CLOCK_TOLERANCE_MS >= deadline) return rejected();
      const owner = { id: this.ownerId, fence: nextFence as Fence, expiresAtMs: expiry };
      const history = await this.history(scope);
      const admission = history && await history.reserve(scope.history!.generation, row.id, ledger.records.at(-1)?.journalReceipt).catch(async error => {
        const { JournalAdmissionUnavailable } = await import("../history/LiveJournal");
        if (error instanceof JournalAdmissionUnavailable) return null;
        throw error;
      });
      if (history && !admission) return rejected();
      if (admission && admission.kind !== "reserved") throw new OwnershipUncertain("journal");
      if (performance.now() + FSYNC_MS + CLOCK_TOLERANCE_MS >= deadline) return rejected();
      const record: OutcomeRecord = { ...(admission && admission.kind === "reserved" && { journalReservation: admission.reservation }), entry: row.id, raw: row.raw.toString("base64"), owner: owner.id,
        fence: owner.fence, admittedAt: observed.sample.now, status: "executing", ...(workflow && { graph: workflow.digest }),
        ...(slot && { financialNode: slot.nodeId }) };
      const state: OutcomeState = { ...ledger.state, revision, owner };
      const records = [...ledger.records, record];
      const disposed = outcomeDisposed(ledger).map(item => Buffer.from(item.raw, "base64"));
      const proof = { control: control.raw, row, consumer: binding.consumerId, group: control.record.group,
        owner: this.ownerId, disposed, live: () => this.publisherLive(reader) };
      const acquired = await this.writer.changeOutcome(control.keys, scope.quotaBytes, { ...proof, operation: "admit",
        // Recheck at the writer's last pre-send boundary. If Stop races a sent
        // CAS, uncertainty retains the claim for recovery, not a new strategy.
        live: () => !this.outcomeStopRequested && proof.live(),
        prior: snap.prior, state: encodeOutcomeState(state), ledger: encodeOutcomeLedger(records, ledger.prefix) }, deadline);
      if (typeof acquired === "string") {
        if (!this.publisherLive(reader)) throw new OwnershipUncertain("revalidation");
        return rejected(acquired === "conflict" ? "revision_conflict" : "precondition_failed");
      }

      // Only the confirmed admission returns this one-use execution capability.
      const current = acquired.fields && readOutcomeLedger(snap.bootstrap, acquired.fields[2], acquired.fields[6], acquired.now, scope.admission.profile === "continuous_v1" ? "continuous" : "finite", outcomeLeaseCeiling(scope));
      const delivery = current ? current.deliveries[current.deliveries.length - 1] : null;
      if (delivery?.kind !== "executing") throw new OwnershipUncertain("revalidation");
      return { kind: "claimed" as const, reader, snap, ledger, control, acquired, proof, row, record, state, revision, expiry,
        executionDeadline, claim: delivery.claim };
    };
    const admission = await this.writer.run<Awaited<ReturnType<typeof admit>> | typeof uncertain>(
      admit, rejected(), uncertain, ADMISSION_WORK_MS, admissionDeadline);
    if (admission.kind !== "claimed") return admission;

    const { reader, snap, ledger, control, acquired, proof, row, record, state, revision, expiry, executionDeadline, claim } = admission;
    const count = ledger.records.length + 1;
    const ordinal = outcomeOrdinalBase(ledger) + count;
    const completionMs = slot ? timing.completionMs : OUTCOME_COMPLETION_MS;
    const completionStartDeadline = executionDeadline - completionMs;
    const engineDeadline = slot ? completionStartDeadline : Math.min(completionStartDeadline, performance.now() + reducerMs);
    const controller = new AbortController();
    const abortExecution = () => controller.abort();
    this.closed.signal.addEventListener("abort", abortExecution, { once: true });
    if (this.closed.signal.aborted) abortExecution();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Abort requests cooperative cancellation; the race also bounds our wait for a
    // non-cooperating async node. Late results have no path to the commit below.
    const expired = new Promise<null>(resolve => {
      timer = setTimeout(() => {
        controller.abort();
        resolve(null);
      }, Math.max(0, engineDeadline - performance.now()));
    });
    let effectEvidence: FinancialOutcomeEffect | undefined;
    let noEffectDecision: FinancialNoEffectDecision | undefined;
    try {
      if (controller.signal.aborted || !this.publisherLive(reader) || performance.now() >= engineDeadline) throw new OwnershipUncertain("revalidation");
      const submit = slot && workflow && await this.outcomeSubmission(binding, slot, claim, acquired, control, row, workflow.digest,
        proof.disposed, revision, expiry, engineDeadline, () => !controller.signal.aborted && this.publisherLive(reader),
        evidence => {
          if ("reason" in evidence) noEffectDecision = evidence;
          else effectEvidence = evidence;
        }, fixture?.decisionStarted);
      if (slot && !submit) throw new OwnershipUncertain("revalidation");
      if (fixture) {
        const decisionDeadline = this.effect?.outcome?.decisionDeadline;
        if (!decisionDeadline || controller.signal.aborted || performance.now() >= decisionDeadline)
          throw new OwnershipUncertain("revalidation");
        const cutoff = AbortSignal.timeout(Math.max(0, Math.floor(decisionDeadline - performance.now())));
        const signal = AbortSignal.any([controller.signal, cutoff]);
        let releaseWait!: () => void;
        const abort = new Promise<void>(resolve => { releaseWait = resolve; });
        signal.addEventListener("abort", releaseWait, { once: true });
        try {
          fixture.admitted({ deadline: decisionDeadline, signal });
          await Promise.race([fixture.released, abort]);
        } finally {
          signal.removeEventListener("abort", releaseWait);
        }
        if (signal.aborted || performance.now() >= decisionDeadline) throw new OwnershipUncertain("revalidation");
      }
      const result = workflow && await Promise.race([
        runOutcomeWorkflow(workflow, claim, controller.signal, this.liveVariables?.restore, engineDeadline, submit || undefined), expired,
      ]);
      const completedAt = acquired.now + Math.max(0, Math.floor(performance.now() - acquired.ended));
      if (slot && !effectEvidence && !noEffectDecision) throw new OwnershipUncertain("revalidation");
      const decision = noEffectDecision;
      const effect = this.effect;
      let prior = acquired;
      let outcomeState = state;
      let noEffect: FinancialNoEffect | undefined;
      if (decision && workflow && result && effect && this.financial) {
        const financialRoot = this.financial.root;
        const staged = await this.writer.run(async deadline => {
          const financial = await this.readFinancialState();
          const current = await this.currentEffect(effect);
          const closedRevision = incrementOwnershipCounter(revision) as ActivationRevision | null;
          const { decisionRootDigest, ...disposition } = decision;
          if (current?.kind !== "outcome" || !closedRevision ||
              (decisionRootDigest && decisionRootDigest !== financial.receipt.rootDigest)) return null;
          const retained = financial.state.actions[disposition.actionId];
          const prepared = disposition.reason === "prepared_aborted";
          let preparedAbort: Sha256Digest | undefined;
          if (prepared) {
            const generation = this.journal.financial?.reconciliationGeneration;
            const binding = retained && generation && preparedAbortOutcomeBinding(retained, generation);
            if (!retained || !binding || retained.activationRoot !== scope.root || retained.entryId !== row.id ||
                retained.intent.action.eventId !== claim.identity.eventId || retained.intent.action.nodeId !== disposition.nodeId ||
                retained.intent.fingerprint !== disposition.fingerprint || financial.state.blocks[retained.accountKey]) return null;
            preparedAbort = orderDigest(binding);
          } else if (retained) return null;
          // The local callback has finished. An earlier remote mutation can still win the Redis CAS.
          this.clearOrderEffects(scope.root);
          const evidence: FinancialNoEffect = { ...disposition, financialRevision: financial.receipt.financialRevision,
            financialRootDigest: financial.receipt.rootDigest, ...(preparedAbort && { preparedAbort }) };
          const completed = completeOutcome(claim, ordinal, completedAt, result.result, result.graph,
            result.variableRevision, result.sections, undefined, evidence);
          if (!completed) return null;
          const stagedState = { ...state, revision: closedRevision };
          const history = await this.history(scope);
          const journalReceipt = history && record.journalReservation &&
            await history.commitProtected(source, record.journalReservation, completed.payload);
          const stagedRecord: OutcomeRecord = { ...record, ...(journalReceipt && { journalReceipt }), completion: { at: completedAt,
            checkpoint: completed.checkpoint.state, full: completed.payload, failed: true, noEffect: evidence } };
          const written = await this.writer.closeOutcomeWithoutOrder(financialRoot, financial.root, current,
            { state: encodeOutcomeState(stagedState), ledger: encodeOutcomeLedger([...ledger.records, stagedRecord], ledger.prefix),
              actionId: decision.actionId, ...(prepared && { preparedAbort: true as const }) }, deadline);
          if (typeof written === "string") return null;
          await this.confirmOutcomeWitness(scope, ordinal, { kind: "committed", claim, outcome: completed.outcome, receipt: null });
          return { written, stagedState, evidence };
        }, null, null, ADMISSION_WORK_MS, financialStageDeadline(engineDeadline, timing.closureMs));
        if (!staged) throw new OwnershipUncertain("revalidation");
        prior = staged.written;
        outcomeState = staged.stagedState;
        noEffect = staged.evidence;
        // The failed FULL is durable and dispatch is fenced. Do not expose
        // a committed result/ACK while the independent abort release is pending.
        if (!await this.preparedAbortClosureReleased(noEffect)) throw new OwnershipUncertain("journal");
      }
      if (decision && !noEffect) throw new OwnershipUncertain("revalidation");
      const complete = workflow ? result && completeOutcome(claim, ordinal, completedAt, result.result, result.graph,
        result.variableRevision, result.sections, effectEvidence, noEffect) :
        completeSyntheticEvent(claim, ordinal, completedAt);
      const nextRevision = incrementOwnershipCounter(outcomeState.revision) as ActivationRevision | null;
      if (!complete || !nextRevision || controller.signal.aborted || performance.now() >= engineDeadline)
        throw new OwnershipUncertain("revalidation");
      const history = await this.history(scope);
      const journalReceipt = history && record.journalReservation &&
        await history.commitProtected(source, record.journalReservation, complete.payload);
      const finalRecord: OutcomeRecord = { ...record, ...(journalReceipt && { journalReceipt }), status: "committed", completion: { at: completedAt,
        checkpoint: complete.checkpoint.state, full: complete.payload,
        ...(workflow && { failed: complete.outcome.status === "failed" }),
        ...(effectEvidence && { effect: effectEvidence }), ...(noEffect && { noEffect }) } };
      const candidate = { ...proof, operation: "commit" as const, prior,
        live: () => !controller.signal.aborted && this.publisherLive(reader),
        state: encodeOutcomeState({ ...outcomeState, revision: nextRevision, checkpoint: row.id }),
        ledger: encodeOutcomeLedger([...ledger.records, finalRecord], ledger.prefix) };
      if (performance.now() >= engineDeadline) throw new OwnershipUncertain("revalidation");
      clearTimeout(timer);
      const completion = await this.writer.run<TransitionResult<DeliveryRecord>>(async deadline => {
        // Reacquire current evidence in the new job. The admitted bytes can only describe this claim.
        const snapNow = await this.snapshot(scope);
        if (!candidate.live() || !snapNow?.outcome || !sameSnapshotFields(candidate.prior, snapNow.prior)) throw new OwnershipUncertain("revalidation");
        const committed = await this.writer.changeOutcome(control.keys, scope.quotaBytes, candidate, deadline);
        if (typeof committed === "string" || !candidate.live()) throw new OwnershipUncertain("revalidation");
        const durable = committed.fields && readOutcomeLedger(snap.bootstrap, committed.fields[2], committed.fields[6], committed.now, scope.admission.profile === "continuous_v1" ? "continuous" : "finite", outcomeLeaseCeiling(scope));
        const value = durable?.deliveries[count - 1];
        if (value?.kind !== "committed") throw new OwnershipUncertain("revalidation");
        await this.confirmOutcomeWitness(scope, ordinal, value);
        await this.confirmJournalReceipt(scope, durable!.records[count - 1]);
        return { kind: "applied", value, revision: nextRevision };
      }, uncertain, uncertain, completionMs - OWNERSHIP_QUEUE_MS, executionDeadline);
      // A queue timeout after durable admission is not an unused permit.
      if (completion.kind === "applied") {
        if (this.status !== "ready" || performance.now() >= executionDeadline || !candidate.live()) {
          this.writer.close();
          return uncertain;
        }
        if (result?.restore) this.liveVariables = { checkpoint: complete.checkpoint.state.digest, restore: result.restore };
      }
      if (completion.kind === "uncertain") this.writer.close();
      return completion;
    } catch {
      this.writer.close();
      return uncertain;
    } finally {
      clearTimeout(timer);
      this.closed.signal.removeEventListener("abort", abortExecution);
      if (slot) this.clearOrderEffects(scope.root);
      controller.abort();
    }
  }

  /** Only the confirmed admission path can bind the pinned executor to this capability. */
  private async outcomeSubmission(binding: RunnerBinding, slot: OrderSlot, claim: EventClaim,
    admitted: TimedSnapshot, control: NonNullable<Awaited<ReturnType<RedisOwnershipAuthority["sourceControl"]>>>,
    row: { id: RedisEntryId; raw: Buffer | null }, graph: Sha256Digest, disposed: readonly Buffer[],
    revision: ActivationRevision, expiry: number,
    deadline: number, live: () => boolean, recordEffect: (effect: FinancialOutcomeEffect | FinancialNoEffectDecision) => void,
    decisionStarted?: () => void) {
    const timing = FINANCIAL_OUTCOME_TIMING;
    const decisionDeadline = Math.min(deadline - timing.beforePrepareMs, performance.now() + OUTCOME_WORKFLOW_MS);
    const enrollment = this.journal.financial;
    const allocation = enrollment && financialAllocation(enrollment, binding.scope);
    if (!this.financial || !allocation || allocation.account.routes.length !== 1 ||
        this.effect || admitted.fields?.length !== 7 || !row.raw || !live()) return null;
    const keys = control.keys;
    const projection = keys[3] ? await this.writer.readSource("projectionRead", keys) : "";
    if (typeof projection !== "string" || (!!keys[3] && !projection) || !live() || performance.now() >= decisionDeadline) return null;
    const proof: OutcomeFinancialProof = { kind: "outcome", root: binding.scope.root, quota: binding.scope.quotaBytes,
      keys, prior: { ...admitted, fields: admitted.fields }, control: control.raw, projection, group: control.record.group,
      consumer: binding.consumerId, entry: row.id, raw: row.raw, disposed, ownerId: this.ownerId, fence: claim.admittedBy.fence,
      revision, eventId: claim.identity.eventId, graph, expiresAtMs: expiry, deadline, live };
    const handle: SyntheticOrderEffects = Object.freeze({ eventId: claim.identity.eventId, [effectSession]: true });
    let spent = false;
    const effect: Effect = { handle, binding, claim, revision, prior: admitted, expiresAtMs: expiry,
      prepareRetries: new Map(), outcome: { slot, proof, decisionDeadline, decisionOpen: () => !spent } };
    this.effect = effect;
    const action = approvedOrderAction(allocation, claim.identity.eventId, slot);
    if (!action) return null;
    return async (nodeId: string, params: unknown): Promise<IsolatedOrderResult> => {
      if (spent || this.effect !== effect || nodeId !== slot.nodeId || !live() || performance.now() >= decisionDeadline)
        throw new OwnershipUncertain("revalidation");
      spent = true;
      decisionStarted?.();
      const rejectOrder = (reason: FinancialRejectionReason, fingerprint: Sha256Digest | null = null,
        decisionRootDigest?: Sha256Digest) => {
        if (reason === "invalid_request" && performance.now() >= decisionDeadline) throw new OwnershipUncertain("revalidation");
        recordEffect({ nodeId, actionId: action.actionId, reason, fingerprint, decisionRootDigest });
        return { status: "no_effect" as const, reason };
      };
      if (!hasExactFields(params, ["operation", "instrument", "venue", "side", "quantity", "limit_price"]) ||
          params.operation !== "place_order") return rejectOrder("invalid_request");
      const instrument = allocation.account.instruments.find(item => item.instrument === params.instrument && item.venue === params.venue);
      const route = allocation.account.routes[0];
      if (!instrument) return rejectOrder("invalid_request");
      const request = {
        account: allocation.account.account, route: route.route, routeVersion: route.version, operation: "submit", targetOrderId: null,
        instrument: instrument.instrument, venue: instrument.venue, side: params.side, segment: "spot", orderType: "limit",
        quantityKind: "absolute", timeInForce: "gtc", requestedQuantity: params.quantity, quantity: params.quantity,
        limitPrice: params.limit_price, feeCap: instrument.quoteFeeCap,
      };
      let resolved: ResolvedOrder;
      try {
        resolved = resolveOrderRequest(request);
      } catch {
        return rejectOrder("invalid_request");
      }
      if (performance.now() >= decisionDeadline) throw new OwnershipUncertain("revalidation");
      const prepared = await this.prepareOrderIntent(handle, slot, resolved.request,
        financialStageDeadline(deadline, timing.prepareMs, timing.afterPrepareMs));
      if (prepared.kind === "ineligible" && prepared.decisionRootDigest)
        return rejectOrder(prepared.reason, resolved.fingerprint, prepared.decisionRootDigest);
      if (prepared.kind !== "prepared" && prepared.kind !== "existing") throw new OwnershipUncertain("revalidation");
      const authorized = await this.authorizeOrderDispatch(handle, slot, resolved.request,
        financialStageDeadline(deadline, timing.authorizeMs, timing.consumeMs));
      const receipt = this.dispatch?.receipt;
      if (authorized.kind === "rejected" || authorized.kind === "ineligible") {
        // Only definitive non-dispatch results reach the failed FULL stage.
        // The joint CAS independently checks the exact retained prepared
        // action and absence of authorization; an uncertain write never
        // becomes a definitive abort based on this local result.
        return rejectOrder("prepared_aborted", resolved.fingerprint);
      }
      if (authorized.kind !== "dispatch" || !receipt) throw new OwnershipUncertain("revalidation");
      const consumed = await this.consumeDispatchPermit(authorized.permit, financialStageDeadline(deadline, timing.consumeMs));
      const { actionId, fingerprint } = authorized.permit.attempt;
      if (prepared.order.intent.action.actionId !== actionId) throw new OwnershipUncertain("revalidation");
      const clientOrderId = prepared.order.intent.clientOrderId;
      if (consumed.kind !== "synthetic_consumed" || !clientOrderId || !live() || performance.now() >= deadline)
        throw new OwnershipUncertain("revalidation");
      recordEffect({ nodeId, actionId, fingerprint, attemptId: consumed.attemptId,
        attemptWitness: orderDigest(outcomeAttemptEvidence(claim, authorized.permit.attempt, receipt)),
        financialRevision: receipt.financialRevision, financialRootDigest: receipt.rootDigest });
      return { status: "simulated_submission", actionId, clientOrderId, attemptId: consumed.attemptId };
    };
  }

  private terminalOutcomeEvidence(ledger: OutcomeLedger,
    proof: NonNullable<Awaited<ReturnType<DurableOwnershipWriter["sourceRows"]>>>, gap: SourceControl["gap"]) {
    const { block, trim } = ledger.state;
    const retained = [...(ledger.prefix?.entries ?? []), ...ledger.records];
    const rows = [...retained.slice(0, trim?.count ?? 0).map(item => ({ id: item.entry, raw: Buffer.from(item.raw, "base64") })),
      ...proof.rows];
    const disposed = proof.disposed + (trim?.count ?? 0);
    const acknowledged = outcomeDisposed(ledger).length;
    if (retained.some((record, i) => rows[i]?.id !== record.entry || rows[i].raw.toString("base64") !== record.raw)) return null;
    if (block?.reason === "source_gap") {
      const orphan = rows[disposed];
      if (!proof.pending || orphan?.id !== block.entry || orphan.raw.length !== block.byteLength ||
          sha256(orphan.raw) !== block.rawDigest || disposed !== retained.length) return null;
    } else if (block?.reason === "ack_unverified") {
      if (ledger.records.at(-1)?.status !== "committed" || proof.pending || disposed !== acknowledged + 1 || disposed !== retained.length ||
          !ledger.records.at(-1)?.ackIntent) return null;
    } else if (block?.reason === "interrupted_execution") {
      if (!proof.pending || disposed !== acknowledged || rows[disposed]?.id !== block.entry ||
          ledger.records.at(-1)?.status !== "executing") return null;
    } else if (proof.pending || disposed !== acknowledged || acknowledged !== retained.length) return null;
    const status: "failed" | "cancelled" = block || rows.length > retained.length || gap ? "failed" : "cancelled";
    return { block, rows, disposed, status };
  }

  /** Independent retirement approval is restricted to nonfinancial schema 4 sources. */
  async confirmTerminal(source: SourceBinding) {
    const scope = this.scope(source);
    const binding = scope && this.scopes.get(scope.root);
    const approval = binding?.ordered;
    if (!scope || !binding || !orderedScope(scope) || scope.admission.kind !== "ordered_synthetic_v2" ||
        this.mode !== "outcomeControl" || approval?.kind !== "terminal" ||
        (this.journal.financial && financialAllocation(this.journal.financial, scope))) return null;
    const terminal = await this.writer.run<{ digest: string; status: "failed" | "cancelled" } | null>(async deadline => {
      const context = await this.outcomeContext(scope, approval.reservationId);
      if (!context || context.source.raw !== approval.control || context.source.record.lifecycle !== "retired" ||
          sha256(context.snap.prior.fields![2]) !== approval.activationStateSha256) return null;
      const { snap, ledger, source: control } = context;
      const fields = snap.prior.fields!;
      const proof = await this.writer.sourceRows(control.keys, control.raw, fields[2], binding.consumerId, "terminal");
      if (!proof) return null;
      const terminal = this.terminalOutcomeEvidence(ledger, proof, control.record.gap);
      if (!terminal || approval.disposition !== terminal.status) return null;
      const { block, rows, disposed, status } = terminal;
      // Publication and compaction may advance independently. Bind stable evidence
      // so an ambiguous SQL response can still be verified after those transitions.
      const evidence = encodeRecord({ control: control.raw, status, checkpoint: snap.state.checkpoint.state.digest,
        block, disposed, pending: proof.pending ? binding.consumerId : null,
        ...(control.record.version === 3 && { anchor: ledger.prefix?.anchor ?? null }),
        rows: rows.map(row => [row.id, row.raw.length, sha256(row.raw)]) });
      const digest = sha256(evidence);
      const journal = await this.journal.status(scope, "terminal");
      const attempt = journal.kind === "fresh" ? await this.journal.reserve(scope, evidence, "terminal") : journal.attempt;
      if (!attempt || attempt.bootstrapSha256 !== digest || !await this.writer.changeSource("terminal", control.keys,
          control.raw, control.raw, control.record.group, fields[1], fields[2],
          { prior: snap.prior, quota: scope.quotaBytes, deadline, coverage: proof.evidence })) return null;
      // The barrier also confirms retained FULL obligations. No ACK is inferred.
      for (const [index, delivery] of ledger.deliveries.entries()) {
        if (delivery.kind === "committed") {
          await this.confirmOutcomeWitness(scope, outcomeOrdinalBase(ledger) + index + 1, delivery);
          await this.confirmJournalReceipt(scope, ledger.records[index]);
        }
      }
      if (scope.history) {
        // SQL retirement permits clear. Keep the catalog visible until the
        // independent reporting pass has witnessed each retained publication.
        if (ledger.records.some(row => !row.publication)) return null;
        const history = await this.history(scope);
        await history!.verifyProtectedTip(source, ledger.records.at(-1)?.journalReceipt);
        await history!.releaseUnadmitted(source, ledger.records.map(row => row.entry));
      }
      if (journal.kind !== "known") await this.journal.confirm(scope, attempt, "terminal");
      return { digest, status };
    }, null, null, OUTCOME_FOLLOWUP_MS);
    if (terminal && scope.history) await (await this.history(scope))!.finish(scope.history.generation);
    return terminal;
  }

  async recoverOutcome(source: SourceBinding, drain?: Readonly<{ entryId: RedisEntryId; deadline: number }>): Promise<OutcomeRecovery> {
    const scope = this.scope(source);
    const binding = scope && this.scopes.get(scope.root);
    const approval = binding?.ordered;
    if (!scope || !binding || !orderedScope(scope) || this.mode !== "outcomeAck" ||
        approval?.kind !== "inspect" || !approval.recovery) return rejected();
    const recovery = approval.recovery;
    return this.writer.run<OutcomeRecovery>(async deadline => {
      const context = await this.outcomeContext(scope, approval.reservationId);
      if (!context || context.source.raw !== recovery.control ||
          sha256(context.snap.prior.fields![2]) !== recovery.activationStateSha256) return rejected("revision_conflict");
      const { snap, ledger, source: control } = context;
      if (control.record.lifecycle === "retired" || !await this.settledOutcomeRenewal(scope, control.record, control.raw))
        return rejected();
      const last = ledger.records[ledger.records.length - 1];
      const delivery = ledger.deliveries[ledger.deliveries.length - 1];
      const ordinal = outcomeOrdinalBase(ledger) + ledger.records.length;
      const recoveryBlock = snap.state.recoveryBlock;
      if (drain && (recoveryBlock || delivery?.kind !== "committed" || delivery.receipt ||
          last?.entry !== drain.entryId || control.record.lifecycle !== "publishing" ||
          !Number.isFinite(drain.deadline) || performance.now() >= drain.deadline)) return rejected();
      if (recoveryBlock) {
        let revision = ledger.state.revision;
        const block = ledger.state.block;
        if (last && delivery?.kind === "committed" && block && blockedCommittedOutcome(ledger)) {
          const witness = await this.journal.status(scope, `outcome_${ordinal}`);
          if (witness.kind === "known") {
            if (witness.attempt.bootstrapSha256 !== sha256(this.outcomeWitness(delivery))) throw new OwnershipUncertain("journal");
          } else {
            const nextRevision = incrementOwnershipCounter(revision) as ActivationRevision | null;
            if (!nextRevision) return rejected();
            let row = { id: last.entry, raw: Buffer.from(last.raw, "base64") };
            if (block.reason === "source_gap") {
              const observed = await this.writer.readOutcomeSource(control.keys, scope.quotaBytes, control.raw);
              const orphan = observed?.row;
              if (!observed?.pending || orphan?.id !== block.entry || !orphan.raw ||
                  orphan.raw.length !== block.byteLength || sha256(orphan.raw) !== block.rawDigest) return rejected();
              row = { id: orphan.id, raw: orphan.raw };
            }
            const confirmed = await this.writer.changeOutcome(control.keys, scope.quotaBytes, {
              operation: block.reason === "source_gap" ? "confirmOrphanOutcome" : "confirmBlockedOutcome",
              prior: snap.prior, control: control.raw,
              consumer: binding.consumerId, group: control.record.group,
              row, owner: this.ownerId,
              state: encodeOutcomeState({ ...ledger.state, revision: nextRevision }),
              ledger: encodeOutcomeLedger(ledger.records, ledger.prefix),
              disposed: outcomeDisposed(ledger).map(item => Buffer.from(item.raw, "base64")),
            }, deadline);
            if (typeof confirmed === "string") return rejected(confirmed === "conflict" ? "revision_conflict" : "precondition_failed");
            await this.confirmOutcomeWitness(scope, ordinal, delivery);
            revision = nextRevision;
          }
          await this.confirmJournalReceipt(scope, last);
        }
        return { kind: "recovery_required", block: recoveryBlock, revision };
      }
      const observed = await this.writer.readOutcomeSource(control.keys, scope.quotaBytes, control.raw);
      if (!observed || (drain && (!observed.pending || observed.row?.id !== drain.entryId ||
          !observed.row.raw || !last || !observed.row.raw.equals(Buffer.from(last.raw, "base64"))))) return rejected();
      if (!last || (delivery?.kind === "committed" && delivery.receipt)) {
        const row = observed.pending && observed.row ? observed.row : last && { id: last.entry, raw: Buffer.from(last.raw, "base64") };
        if (!row || !row.raw) return rejected();
        const revision = incrementOwnershipCounter(ledger.state.revision) as ActivationRevision | null;
        if (!revision) return rejected();
        const block = observed.pending ? { entry: row.id, reason: "source_gap" as const,
          at: observed.sample.now, rawDigest: sha256(row.raw) as Sha256Digest, byteLength: row.raw.length } : undefined;
        const result = await this.writer.changeOutcome(control.keys, scope.quotaBytes, {
          operation: block ? "orphan" : "confirmReceipt", prior: snap.prior, control: control.raw,
          consumer: binding.consumerId, group: control.record.group, row, owner: this.ownerId,
          state: encodeOutcomeState({ ...ledger.state, revision, ...(block && { block }) }), ledger: encodeOutcomeLedger(ledger.records, ledger.prefix),
          disposed: outcomeDisposed(ledger).map(item => Buffer.from(item.raw, "base64")),
        }, deadline);
        if (typeof result === "string") return rejected(result === "conflict" ? "revision_conflict" : "precondition_failed");
        if (block) {
          // The exact prior disposed prefix was reaffirmed together with the orphan block.
          if (delivery?.kind === "committed" && delivery.receipt) {
            await this.confirmOutcomeWitness(scope, ordinal, delivery);
            await this.confirmJournalReceipt(scope, last);
          }
          return { kind: "recovery_required", revision, block: { reason: block.reason, recordedAtMs: block.at,
            blockingDelivery: { source: scope.evidence.source, entryId: block.entry }, blockId: sha256(encodeRecord(block)) } };
        }
        if (delivery?.kind !== "committed" || !delivery.receipt) throw new OwnershipUncertain("snapshot");
        await this.confirmOutcomeWitness(scope, ordinal, delivery);
        await this.confirmJournalReceipt(scope, last);
        return { kind: "retained", value: delivery, revision };
      }
      if (!delivery) throw new OwnershipUncertain("snapshot");
      const ack = delivery.kind === "committed" && observed.pending && observed.row?.id === last.entry;
      const priorRecords = ledger.records.slice(0, -1);
      const proof = { control: control.raw, consumer: binding.consumerId,
        group: control.record.group, row: { id: last.entry, raw: Buffer.from(last.raw, "base64") }, owner: this.ownerId,
        disposed: outcomeDisposed(ledger).map(item => Buffer.from(item.raw, "base64")),
      };
      if (!drain && delivery.kind === "executing" && last.completion?.noEffect) {
        if (!await this.preparedAbortClosureReleased(last.completion.noEffect)) return rejected();
        const revision = incrementOwnershipCounter(ledger.state.revision) as ActivationRevision | null;
        if (!revision) return rejected();
        const records = [...priorRecords, { ...last, status: "committed" as const }];
        const finalLedger = encodeOutcomeLedger(records, ledger.prefix);
        const state = encodeOutcomeState({ ...ledger.state, revision, checkpoint: last.entry });
        const profile = scope.admission.profile === "continuous_v1" ? "continuous" : "finite";
        const candidate = readOutcomeLedger(snap.bootstrap, state, finalLedger, observed.sample.now, profile, outcomeLeaseCeiling(scope))?.deliveries.at(-1);
        if (candidate?.kind !== "committed") throw new OwnershipUncertain("snapshot");
        const prior = snap.prior;
        if (!await this.verifiedOutcomeWitness(scope, ordinal, candidate)) {
          const reaffirmed = await this.writer.changeOutcome(control.keys, scope.quotaBytes, {
            ...proof, operation: "reaffirmClosed", prior, state: encodeOutcomeState({ ...ledger.state, revision }),
            ledger: encodeOutcomeLedger(ledger.records, ledger.prefix),
          }, deadline);
          if (typeof reaffirmed === "string") return rejected(reaffirmed === "conflict" ? "revision_conflict" : "precondition_failed");
          await this.confirmOutcomeWitness(scope, ordinal, candidate);
          // A fresh approval must cover the reaffirmed activation revision.
          return rejected("revision_conflict");
        }
        const committed = await this.writer.changeOutcome(control.keys, scope.quotaBytes, {
          ...proof, operation: "commitClosed", prior, state, ledger: finalLedger,
        }, deadline);
        if (typeof committed === "string") return rejected(committed === "conflict" ? "revision_conflict" : "precondition_failed");
        await this.confirmJournalReceipt(scope, records[records.length - 1]);
        return { kind: "retained", value: candidate, revision };
      }
      let prior = snap.prior;
      let state = ledger.state;
      let finalRecord = last;
      if (ack) {
        const history = await this.history(scope);
        if (history && (!last.journalReceipt || !await history.verifyProtected(source, last.journalReceipt))) throw new OwnershipUncertain("journal");
        const revision = incrementOwnershipCounter(state.revision) as ActivationRevision | null;
        if (!revision) return rejected();
        state = { ...state, revision };
        finalRecord = { ...last, ackIntent: { owner: this.ownerId, at: observed.sample.now } };
        const reaffirmed = await this.writer.changeOutcome(control.keys, scope.quotaBytes, { ...proof, operation: "reaffirm",
          prior, state: encodeOutcomeState(state), ledger: encodeOutcomeLedger([...priorRecords, finalRecord], ledger.prefix) }, deadline, FSYNC_MS);
        if (typeof reaffirmed === "string") return rejected(reaffirmed === "conflict" ? "revision_conflict" : "precondition_failed");
        if (delivery.kind !== "committed") throw new OwnershipUncertain("snapshot");
        await this.confirmOutcomeWitness(scope, ordinal, delivery);
        await this.confirmJournalReceipt(scope, last);
        prior = reaffirmed;
      }
      const revision = incrementOwnershipCounter(state.revision) as ActivationRevision | null;
      if (!revision) return rejected();
      const block = ack ? null : {
        entry: last.entry, reason: delivery.kind === "executing" ? "interrupted_execution" as const : "ack_unverified" as const,
        at: observed.sample.now,
      };
      state = { ...state, revision, ...(block && { block }) };
      if (ack) finalRecord = { ...finalRecord, ack: { owner: this.ownerId, at: prior.now } };
      const measureAck = ack && scope.history ? (await import("../history/LiveJournal")).observeJournalAck() : undefined;
      const result = await this.writer.changeOutcome(control.keys, scope.quotaBytes, { ...proof,
        operation: ack ? "ack" : "block", prior, state: encodeOutcomeState(state),
        ledger: encodeOutcomeLedger([...priorRecords, finalRecord], ledger.prefix) }, deadline)
        .finally(() => { measureAck?.(); });
      if (typeof result === "string") return rejected(result === "conflict" ? "revision_conflict" : "precondition_failed");
      const durable = result.fields && readOutcomeLedger(snap.bootstrap, result.fields[2], result.fields[6], result.now, scope.admission.profile === "continuous_v1" ? "continuous" : "finite", outcomeLeaseCeiling(scope));
      if (!durable) throw new OwnershipUncertain("revalidation");
      if (durable.state.block) {
        if (delivery.kind === "committed") {
          await this.confirmOutcomeWitness(scope, ordinal, delivery);
          await this.confirmJournalReceipt(scope, last);
        }
        return { kind: "recovery_required", revision, block: {
          reason: durable.state.block.reason, blockingDelivery: delivery.claim.delivery,
          blockId: sha256(encodeRecord(durable.state.block)), recordedAtMs: durable.state.block.at,
        } };
      }
      const value = durable.deliveries[priorRecords.length];
      if (value?.kind !== "committed" || !value.receipt) throw new OwnershipUncertain("revalidation");
      return { kind: "applied", value, revision };
    }, rejected(), uncertain, OUTCOME_FOLLOWUP_MS, drain?.deadline);
  }

  async pendingOutcomeHistory(): Promise<readonly OutcomeHistoryWork[]> {
    if (this.mode !== "outcomeReporting") return [];
    const [binding] = this.scopes.values();
    if (!binding || binding.ordered?.kind !== "inspect") return [];
    const pending = await this.writer.run<OutcomeHistoryWork[] | null>(async () => {
      const snap = await this.snapshot(binding.scope);
      return snap?.outcome?.records.flatMap<OutcomeHistoryWork>(record => {
        if (!record.completion || typeof record.completion.full === "string" || (record.publication && record.financialNode)) return [];
        return [{ kind: record.publication ? "clean" : "publish",
          delivery: { source: binding.scope.evidence.source, entryId: record.entry } }];
      }) ?? [];
    }, null, null, OUTCOME_FOLLOWUP_MS);
    if (!pending) throw new OwnershipUncertain("snapshot");
    return pending;
  }

  async syncOutcomeHistory(facade: IsolatedRedisOwnershipAuthority, delivery: DeliveryLocator, signal?: AbortSignal): Promise<OutcomeHistorySync> {
    if (this.mode !== "outcomeReporting" || signal?.aborted) return "deferred";
    const entry = parseRedisEntryId(delivery.entryId);
    const scope = this.scope(delivery.source);
    if (!entry || !scope || !orderedScope(scope)) return "deferred";
    const retained = await facade.readReportableDelivery({ source: scope.evidence.source, entryId: entry });
    if (retained?.kind !== "committed" || retained.outcome.fullHistory.kind !== "pending") return "deferred";
    if (signal?.aborted) return "uncertain";
    const digest = retained.outcome.fullHistory.history.digest;
    if (scope.history) {
      const history = await this.history(scope);
      const ledger = await this.writer.run(async () => (await this.snapshot(scope))?.outcome, null, null, OUTCOME_FOLLOWUP_MS);
      const record = ledger?.records.find(row => row.entry === entry);
      const full = record?.completion?.full;
      if (!history || !record?.journalReceipt || !full || typeof full === "string" || full.digest !== digest ||
          !await history.verifyProtected(delivery.source, record.journalReceipt, true, full)) return "deferred";
      const receipt = await this.updateOutcomeHistory(scope, entry, digest, "publish");
      return receipt === "confirmed" ? "published" : receipt;
    }
    const { WorkflowRunRepository } = await import("../../workflow/WorkflowRunRepository");
    // SQL runs outside the Redis writer queue. Repeated inserts use the immutable deterministic SQL identity.
    const repository = new WorkflowRunRepository();
    let status = await repository.publishProtectedLiveHistory(facade, retained.claim.delivery, "verify", signal);
    if (status === "absent" && !signal?.aborted) status = await repository.publishProtectedLiveHistory(facade, retained.claim.delivery, "publish", signal);
    if (signal?.aborted) return "uncertain";
    if (status !== "verified") return status === "unconfirmed" ? "uncertain" : status === "absent" ? "deferred" : status;
    const receipt = await this.updateOutcomeHistory(scope, entry, digest, "publish");
    return receipt === "confirmed" ? "published" : receipt;
  }

  async cleanOutcomeHistory(delivery: DeliveryLocator): Promise<"cleaned" | "deferred" | "uncertain"> {
    const entry = parseRedisEntryId(delivery.entryId);
    const scope = this.scope(delivery.source);
    if (!entry || !scope || !orderedScope(scope)) return "deferred";
    if (this.journal.financial && financialAllocation(this.journal.financial, scope)) return "deferred";
    const proof = await this.updateOutcomeHistory(scope, entry, null, "confirmHistory");
    if (proof !== "confirmed") return proof;
    const result = await this.updateOutcomeHistory(scope, entry, null, "clean");
    return result === "confirmed" ? "cleaned" : result;
  }

  private async updateOutcomeHistory(scope: OrderedScope, entry: RedisEntryId, digest: Sha256Digest | null,
    operation: "confirmHistory" | "publish" | "clean"):
    Promise<"confirmed" | "deferred" | "uncertain"> {
    const binding = this.scopes.get(scope.root);
    const approval = binding?.ordered;
    if (this.mode !== "outcomeReporting" || !binding || approval?.kind !== "inspect") return "deferred";
    return this.writer.run<"confirmed" | "deferred" | "uncertain">(async deadline => {
      const context = await this.outcomeContext(scope, approval.reservationId);
      if (!context) return "deferred";
      const { snap, ledger, source } = context;
      if (!await this.settledOutcomeRenewal(scope, source.record, source.raw)) return "deferred";
      const index = ledger.records.findIndex(item => item.entry === entry);
      const record = ledger.records[index];
      const complete = record?.completion;
      const full = complete?.full;
      const clean = operation === "clean";
      if (!complete || !full || typeof full === "string" || ledger.state.block ||
          (digest === null ? record.publication !== full.digest : record.publication || digest !== full.digest)) return "deferred";
      const delivery = ledger.deliveries[index];
      if (delivery?.kind !== "committed" || !delivery.receipt ||
          !await this.verifiedOutcomeWitness(scope, outcomeOrdinalBase(ledger) + index + 1, delivery)) return "deferred";
      const revision = incrementOwnershipCounter(ledger.state.revision) as ActivationRevision | null;
      if (!revision) return "deferred";
      const records = [...ledger.records];
      if (operation !== "confirmHistory") {
        records[index] = { ...record, publication: full.digest, ...(clean && { completion: { ...complete, full: full.digest } }) };
      }
      const result = await this.writer.changeOutcome(source.keys, scope.quotaBytes, {
        operation, prior: snap.prior, control: source.raw,
        consumer: binding.consumerId, group: source.record.group, row: { id: entry, raw: Buffer.from(record.raw, "base64") },
        owner: this.ownerId, state: encodeOutcomeState({ ...ledger.state, revision }), ledger: encodeOutcomeLedger(records, ledger.prefix),
        publicationIndex: index + 1, disposed: outcomeDisposed(ledger).map(item => Buffer.from(item.raw, "base64")),
      }, deadline);
      return typeof result === "string" ? "deferred" : "confirmed";
    }, "deferred", "uncertain", OUTCOME_FOLLOWUP_MS);
  }

  async compactOutcomeHistory(source: SourceBinding): Promise<"compacted" | "deferred" | "uncertain"> {
    const scope = this.scope(source);
    if (scope && this.journal.financial && financialAllocation(this.journal.financial, scope)) return "deferred";
    const binding = scope && this.scopes.get(scope.root);
    const approval = binding?.ordered;
    if (!scope || !binding || !orderedScope(scope) || this.mode !== "outcomeRetention" ||
        approval?.kind !== "inspect" || !approval.recovery) return "deferred";
    const recovery = approval.recovery;
    return this.writer.run<"compacted" | "deferred" | "uncertain">(async deadline => {
      const context = await this.outcomeContext(scope, approval.reservationId);
      if (!context || context.source.raw !== recovery.control ||
        sha256(context.snap.prior.fields![2]) !== recovery.activationStateSha256) return "deferred";
      const { snap, ledger, source: control } = context;
      if (!await this.settledOutcomeRenewal(scope, control.record, control.raw)) return "deferred";
      if (ledger.records.length < 2) return "deferred";
      const witnesses = await this.verifiedDisposedOutcomes(scope, ledger);
      if (!witnesses) return "deferred";
      const prefix = compactOutcomePrefix(ledger, control.record.version === 3 ? witnesses.slice(0, -1) : undefined);
      const last = ledger.records[ledger.records.length - 1];
      const revision = incrementOwnershipCounter(ledger.state.revision) as ActivationRevision | null;
      if (!prefix || !last || !revision) return "deferred";
      const result = await this.writer.changeOutcome(control.keys, scope.quotaBytes, {
        operation: "compact", prior: snap.prior, control: control.raw, consumer: binding.consumerId, group: control.record.group,
        row: { id: last.entry, raw: Buffer.from(last.raw, "base64") }, owner: this.ownerId,
        state: encodeOutcomeState({ ...ledger.state, revision }), ledger: encodeOutcomeLedger([last], prefix),
        disposed: outcomeDisposed(ledger).map(item => Buffer.from(item.raw, "base64")),
      }, deadline);
      return typeof result === "string" ? "deferred" : "compacted";
    }, "deferred", "uncertain", OUTCOME_FOLLOWUP_MS);
  }

  async trimSealedOutcome(source: SourceBinding): Promise<"trimmed" | "retained" | "deferred" | "uncertain"> {
    const scope = this.scope(source);
    if (scope && this.journal.financial && financialAllocation(this.journal.financial, scope)) return "deferred";
    const binding = scope && this.scopes.get(scope.root);
    const approval = binding?.ordered;
    if (!scope || !binding || !orderedScope(scope) || this.mode !== "outcomeRetention" ||
        approval?.kind !== "inspect" || !approval.recovery) return "deferred";
    const recovery = approval.recovery;
    return this.writer.run<"trimmed" | "retained" | "deferred" | "uncertain">(async deadline => {
      const context = await this.outcomeContext(scope, approval.reservationId);
      if (!context || context.source.record.version === 3 || context.source.record.lifecycle !== "retired" || context.source.raw !== recovery.control ||
          sha256(context.snap.prior.fields![2]) !== recovery.activationStateSha256) return "deferred";
      const { snap, ledger, source: control } = context;
      const prefix = ledger.prefix?.entries;
      const survivor = ledger.records[0];
      if (!prefix?.length || !survivor || ledger.state.block || !await this.verifiedDisposedOutcomes(scope, ledger)) return "deferred";
      const proof = { control: control.raw, consumer: binding.consumerId, group: control.record.group,
        row: { id: survivor.entry, raw: Buffer.from(survivor.raw, "base64") }, owner: this.ownerId,
        ledger: encodeOutcomeLedger(ledger.records, ledger.prefix), disposed: outcomeDisposed(ledger).map(item => Buffer.from(item.raw, "base64")) };
      const trim = ledger.state.trim ?? { phase: "intent" as const, count: prefix.length,
        before: prefix.length + ledger.records.length, boundary: survivor.entry, lastRemoved: prefix[prefix.length - 1].entry };
      const nextRevision = incrementOwnershipCounter(ledger.state.revision) as ActivationRevision | null;
      if (!nextRevision) return "deferred";
      const state = { ...ledger.state, revision: nextRevision, trim };
      if (trim.phase === "confirmed") {
        const retained = await this.writer.changeOutcome(control.keys, scope.quotaBytes, {
          ...proof, operation: "trim", prior: snap.prior, state: encodeOutcomeState(state),
        }, deadline);
        return typeof retained === "string" ? "deferred" : "retained";
      }
      const revision = incrementOwnershipCounter(nextRevision) as ActivationRevision | null;
      if (!revision) return "deferred";
      // A retained intent can follow a lost barrier reply. Confirm it on this writer before deleting rows.
      const intent = await this.writer.changeOutcome(control.keys, scope.quotaBytes, {
        ...proof, operation: "trimIntent", prior: snap.prior, state: encodeOutcomeState(state),
      }, deadline, FSYNC_MS);
      if (typeof intent === "string") return "deferred";
      const result = await this.writer.changeOutcome(control.keys, scope.quotaBytes, { ...proof, operation: "trim", prior: intent,
        state: encodeOutcomeState({ ...state, revision, trim: { ...trim, phase: "confirmed" } }) }, deadline);
      return typeof result === "string" ? "deferred" : "trimmed";
    }, "deferred", "uncertain", OUTCOME_FOLLOWUP_MS);
  }

  async inspectOrderedSource(source: SourceBinding):
    Promise<SourceInspection | Readonly<{ kind: "gap" | "uninitialized" }> | typeof uncertain> {
    if (this.mode === "financialRecovery" || this.mode === "financialInspection") return uncertain;
    const scope = this.scope(source);
    const approval = scope && this.scopes.get(scope.root)?.ordered;
    if (!scope || !orderedScope(scope) || !approval || approval.kind === "initialize") return { kind: "uninitialized" };
    return this.writer.run<SourceInspection | Readonly<{ kind: "gap" | "uninitialized" }> | typeof uncertain>(async () => {
      const current = await this.sourceControl(scope, approval.reservationId);
      if (!current) return { kind: "uninitialized" };
      const snap = await this.snapshot(scope);
      if (!snap) return { kind: "uninitialized" };
      const disposed = snap.outcome && outcomeDisposed(snap.outcome);
      const trim = snap.outcome?.state.trim;
      const trimmed = trim && await this.writer.readOutcomeSource(current.keys, scope.quotaBytes, current.raw,
        false, disposed?.map(record => Buffer.from(record.raw, "base64")));
      const coverage = trim ? (trimmed && !trimmed.row && !trimmed.pending
        ? { oldestPending: null, oldestUnread: null, pendingConsumer: null, count: trimmed.count, oldest: null } : null) :
        decodeCoverage(await this.writer.readSource("inspect", current.keys, current.raw,
          disposed?.flatMap(record => [record.entry, Buffer.from(record.raw, "base64")])));
      if (!coverage) return { kind: "gap" };
      await this.writer.checkCurrent(scope.root, scope.quotaBytes, snap.prior);
      if ((await this.sourceControl(scope, approval.reservationId))?.raw !== current.raw) return uncertain;
      const registration = await this.journal.status(scope, "source");
      if (scope.admission.kind === "ordered_synthetic_v2" && (registration.kind === "fresh" ||
          registration.attempt.id !== approval.reservationId ||
          registration.attempt.bootstrapSha256 !== sha256(snap.prior.fields![1]))) throw new OwnershipUncertain("journal");
      const producer = await this.journal.status(scope, leaseSlot(current.record));
      const publisher = await this.journal.status(scope, "publisher");
      const reader = approval.kind === "reader" ?
        await this.currentReader(scope, approval, this.scopes.get(scope.root)!.consumerId, current) : null;
      const now = await this.writer.readSource("time", current.keys);
      const live = current.record.lifecycle === "publishing" && typeof now === "number" && now >= snap.prior.now &&
        now < current.record.expiresAtMs && registration.kind === "known" && publisher?.kind === "known" && producer?.kind === "known" && producer.attempt.bootstrapSha256 === sha256(Buffer.from(current.raw));
      const possibleGapEntryId = parseRedisEntryId(current.record.gap?.entryId);
      return { ...retention(snap.state, coverage, current.record.maxEntries, possibleGapEntryId),
        kind: "verified", lifecycle: current.record.lifecycle,
        registration: registration.kind === "known" ? "confirmed" : "attempted",
        producer: live ? "authorized" : "inactive",
        reader: reader && live && this.publisherLive(reader) ? "approved" : "inspection_only",
        pauseReason: current.record.gap?.reason ?? null, possibleGapEntryId,
        block: snap.state.recoveryBlock, oldestUnresolved: snap.state.oldestUnresolved?.entryId ?? null,
        scanStatus: !this.scan ? "idle" : performance.now() < this.scan.nextAt ? "backoff" : "scanning",
        cursor: this.scan?.cursor ?? "0-0" };
    }, uncertain, uncertain, ADMISSION_WORK_MS);
  }

  async stepOrderedSource(owner: OwnerFence, revision: ActivationRevision): Promise<OrderedStepResult> {
    if (this.orderedStepPending || (this.mode !== "normal" && this.mode !== "recovery") || !hasExactFields(owner, ["source", "ownerId", "fence"]) ||
        owner.ownerId !== this.ownerId || !counter(owner.fence) || !counter(revision)) return { kind: "inactive" };
    const scope = this.scope(owner.source);
    const binding = scope && this.scopes.get(scope.root);
    const approval = binding?.ordered;
    const recovery = approval?.kind === "inspect" && approval.recovery?.reclaim === "verified_pel_only" ? approval.recovery : null;
    if (!scope || !binding || scope.admission?.kind !== "ordered_synthetic_v1" || !orderedScope(scope) ||
        (approval?.kind !== "reader" && !recovery)) return { kind: "inactive" };
    const { fence } = owner;
    this.orderedStepPending = true;
    try {
      return await this.writer.run<OrderedStepResult>(async (deadline) => {
        const snap = await this.snapshot(scope);
        const lease = snap && held(snap.state);
        if (!snap || snap.state.revision !== revision || !lease || lease.ownerId !== this.ownerId ||
            lease.fence !== fence || !leaseStillUsable(snap.state, snap.prior, snap.prior)) {
          this.scan = undefined;
          return { kind: "inactive" };
        }
        if (snap.state.recoveryBlock && !recovery) return { kind: "blocked", block: snap.state.recoveryBlock };
        const keys = this.orderedKeys(scope);
        const publisher = approval?.kind === "reader" ? approval : null;
        const proof: OrderedProof | null = this.readerProof(binding) ?? (recovery && { control: keys[2], bytes: recovery.control });
        if (!proof) return { kind: "inactive" };
        if (publisher && !this.publisherLive(publisher)) {
          return this.blockSourceInterruption(scope, snap, publisher.reservationId);
        }
        if (snap.claim) {
          if (publisher && (await this.writer.readSource("eligible", keys, proof.bytes) !== 1 || !this.publisherLive(publisher))) {
            return this.blockSourceInterruption(scope, snap, publisher.reservationId);
          }
          return { kind: "unresolved", entryId: snap.claim.claim.delivery.entryId };
        }
        const group = scope.evidence.source.provenance.consumerGroup;
        const coverage = await this.writer.readSource("inspect", keys, proof.bytes);
        if (coverage === "conflict") {
          this.scan = undefined;
          return publisher ? this.blockSourceInterruption(scope, snap, publisher.reservationId) : { kind: "inactive" };
        }
        const observed = decodeCoverage(coverage);
        if (!observed) return snap.state.recoveryBlock ? { kind: "blocked", block: snap.state.recoveryBlock } :
          this.blockOrderedStep(scope, snap, "source_gap", null);
        if (this.scan?.revision !== revision) this.scan = undefined;
        const reclaim = observed.oldestPending && observed.pendingConsumer !== binding.consumerId;
        const cursor = this.scan?.cursor ?? "0-0";
        if (reclaim && this.scan && performance.now() < this.scan.nextAt) return { kind: "waiting", cursor };
        if (recovery && !reclaim) return { kind: "waiting", cursor };
        const operation = recovery ? "recoverPending" : reclaim ? "reclaim" : observed.oldestPending ? "oldest" : "fresh";
        const result = await this.writer.orderedStep(operation, keys, scope.quotaBytes, snap.prior, proof, group,
          binding.consumerId, cursor, lease.expiresAtMs, deadline);
        if (result === "gap" || result === "age") return snap.state.recoveryBlock ? { kind: "blocked", block: snap.state.recoveryBlock } :
          this.blockOrderedStep(scope, snap, "source_gap", observed.oldest);
        if (result === "source_inactive" && publisher) return this.blockSourceInterruption(scope, snap, publisher.reservationId);
        if (result === "source_inactive" || result === "inactive" || result === "conflict") {
          this.scan = undefined;
          return { kind: "inactive" };
        }
        if (result === "waiting") return { kind: "waiting", cursor };
        const usable = () => performance.now() < deadline && (!proof.live || proof.live()) &&
          conservativeAuthorityTime(snap.prior, result.sample) < Math.min(lease.expiresAtMs, proof.expiresAtMs ?? Infinity);
        if (result.kind === "scanned") {
          if (!usable()) throw new OwnershipUncertain("revalidation");
          const pages = (this.scan?.pages ?? 0) + 1;
          const end = result.cursor === "0-0";
          const pause = end || pages === 4;
          this.scan = { revision, cursor: result.cursor, pages: pause ? 0 : pages,
            nextAt: performance.now() + (pause ? 150 + Math.random() * 100 : 0) };
          return { kind: "waiting", cursor: result.cursor };
        }
        this.scan = undefined;
        const { row } = result;
        const input = row.raw && actualEventInput(snap.state.source, row.id, row.raw);
        if (recovery || !usable()) throw new OwnershipUncertain("revalidation");
        if (!input) {
          const envelope = row.raw && readProtectedEnvelope(row.raw);
          let reason: InvalidDelivery = "missing_payload";
          if (envelope) {
            if (envelope.kind === "malformed") reason = "malformed_payload";
            else if (envelope.kind === "invalid_provenance" || (envelope.kind === "valid" &&
                !sameStreamProvenance(envelope.envelope.provenance, scope.evidence.source.provenance))) reason = "provenance_mismatch";
            else reason = "unsupported_envelope";
          }
          return this.blockOrderedStep(scope, snap, "source_gap", row.id, {
            delivery: this.streamDelivery(binding, row.id), raw: row.raw ?? Buffer.alloc(0), reason,
          });
        }
        return { kind: "candidate", input };
      }, { kind: "inactive" }, uncertain, ADMISSION_WORK_MS);
    } finally {
      if (this.status !== "ready") this.scan = undefined;
      this.orderedStepPending = false;
    }
  }

  private async blockSourceInterruption(scope: OrderedScope, snap: Snapshot, reservationId: string): Promise<OrderedStepResult> {
    this.scan = undefined;
    const source = await this.sourceControl(scope, reservationId);
    const gap = source?.record.gap;
    const reason = gap?.reason === "capacity" ? "capacity_exhausted" :
      gap?.reason === "age" || gap?.reason === "gap" || !source ? "source_gap" : "unverified_authority";
    return this.blockOrderedStep(scope, snap, reason, snap.claim?.claim.delivery.entryId ?? parseRedisEntryId(gap?.entryId));
  }

  private async blockOrderedStep(scope: OrderedScope, snap: Snapshot, reason: RecoveryBlock["reason"],
    entry: RedisEntryId | null, invalid?: { delivery: StreamDelivery; raw: Buffer; reason: InvalidDelivery }): Promise<OrderedStepResult> {
    const { state, prior } = snap;
    const revision = incrementOwnershipCounter(state.revision) as ActivationRevision | null;
    if (!revision) throw new OwnershipUncertain("mutation");
    const block: PersistedRecoveryBlock = { reason, blockingDelivery: entry ? { entryId: entry, source: state.source } : null,
      blockId: randomUUID(), recordedAtMs: prior.now,
      ...(invalid && { quarantine: { version: 1 as const, reason: invalid.reason,
        raw: invalid.raw.length ? { byteLength: invalid.raw.length, sha256: sha256(invalid.raw) } : null } }) };
    const next: ActivationState = { ...state, revision, lifecycle: "recovery_required", recoveryBlock: block };
    const encoded = encodeActivationState(snap.bootstrap, next, snap.claim);
    if (!encoded) throw new OwnershipUncertain("snapshot");
    const current = await this.writer.mutate(invalid ? "quarantine" : "mark", scope.root, scope.quotaBytes, prior, Buffer.alloc(0), encoded,
      prior.fields![3].toString("utf8"), this.ownerId, invalid && { ...invalid.delivery, raw: invalid.raw });
    if (typeof current === "string" || !leaseStillUsable(next, prior, current)) throw new OwnershipUncertain("revalidation");
    this.permits.delete(scope.root);
    this.clearOrderEffects(scope.root);
    this.scan = undefined;
    return { kind: "blocked", block };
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
      const runner = this.scopes.get(scope.root);
      const binding = runner?.ordered;
      let acquire;
      if (op === "acquireOrdered" || op === "recoverAcquireOrdered" ||
          (orderedScope(scope) && (op === "drain" || op === "release"))) {
        if (!orderedScope(scope) || !binding || binding.kind === "initialize") return rejected();
        const control = await this.sourceControl(scope, binding.reservationId);
        if (op === "acquireOrdered") {
          const producer = runner && this.readerProof(runner);
          if (!producer || !control || control.raw !== producer.bytes) return rejected();
          acquire = { stream: control.keys[1], proof: producer };
        } else if (op === "recoverAcquireOrdered") {
          if (binding.kind !== "inspect" || !binding.recovery || !control || control.raw !== binding.recovery.control ||
              sha256(snap.prior.fields![2]) !== binding.recovery.activationStateSha256) return rejected();
          acquire = { stream: control.keys[1], proof: { control: control.keys[2], bytes: control.raw } };
        } else if (control?.record.lifecycle !== "paused" && control?.record.lifecycle !== "retired") {
          return rejected();
        }
      }
      const reply = await this.writer.mutate(op, scope.root, scope.quotaBytes, snap.prior, Buffer.alloc(0),
        encoded, next.marker ?? snap.prior.fields![3].toString("utf8"), this.ownerId, undefined, undefined, acquire);
      if (reply === "stale") return rejected("stale_owner");
      if (reply === "conflict") return rejected("revision_conflict");
      if (reply === "rejected") return rejected();
      if (!leaseStillUsable(next.state, snap.prior, reply)) throw new OwnershipUncertain("revalidation");
      const producer = acquire?.proof;
      if (producer?.expiresAtMs !== undefined && (!producer.live() ||
          conservativeAuthorityTime(snap.prior, reply) >= Math.min(held(next.state)?.expiresAtMs ?? 0, producer.expiresAtMs))) {
        throw new OwnershipUncertain("revalidation");
      }
      if (next.state.revision !== snap.state.revision) {
        this.permits.delete(scope.root);
        this.clearOrderEffects(scope.root);
      }
      return next.block
        ? { kind: "recovery_required", block: next.block, revision: next.state.revision }
        : { kind: "applied", value: next.value(), revision: next.state.revision };
    }, rejected(), uncertain);
  }

  async acquire(source: SourceBinding, ownerId: string,
    expected: Pick<ActivationState, "revision" | "ownership"> | null): Promise<TransitionResult<OwnerLease>> {
    const scope = this.scope(source);
    if (!scope) return rejected("source_mismatch");
    if (scope.admission?.kind === "ordered_synthetic_v2") return rejected();
    if (ownerId !== this.ownerId || !hasExactFields(expected, ["revision", "ownership"]) || !counter(expected.revision)) {
      return rejected();
    }
    const revision = expected.revision;
    const ownership = observedOwnership(expected.ownership);
    if (ownership === undefined) return rejected();

    if (this.mode !== "normal" && this.mode !== "recovery") return rejected();
    const recoverySession = this.mode === "recovery";
    const operation = recoverySession ? (orderedScope(scope) ? "recoverAcquireOrdered" : "recoverAcquire") :
      orderedScope(scope) ? "acquireOrdered" : "acquire";
    return this.execute(operation, scope, ({ state, prior, claim }) => {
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
    if (scope.admission?.kind === "ordered_synthetic_v2") return Promise.resolve(rejected());
    const fence = owner.fence;
    if (this.mode !== "normal" && this.mode !== "recovery") return Promise.resolve(rejected());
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
