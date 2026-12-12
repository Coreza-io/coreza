/** L1A-0 contract only. See docs/plans/live-market-l1a-storage-decision.md. */
import type { LiveTimingEnvelope } from "../utils/liveTiming";

type EntryId = `${bigint}-${bigint}`;
type Fence = `${bigint}`; // Lossless PostgreSQL bigint on the wire.

// Wire contract mirrored in market-stream-service/src/types/marketEvent.ts.
export interface SourceBinding {
  readonly version: 1;
  readonly userId: string;
  readonly workflowId: string;
  readonly activationId: string;
  readonly generation: string;
  readonly streamKey: string;
}

export interface LiveSourceEnvelope {
  readonly provenance: SourceBinding;
  readonly data: Readonly<Record<string, unknown>>;
  readonly _timing?: LiveTimingEnvelope;
}

interface GraphVersion {
  readonly workflowVersionId: string;
  readonly sourceWorkflowRevision: string;
}

export type LiveActivation = SourceBinding & GraphVersion;

export interface EventIdentity {
  readonly source: SourceBinding;
  readonly entryId: EntryId;
  readonly eventId: string; // Full SHA-256
  readonly runId: string; // Deterministic UUID for workflow_runs.id
}

type InvalidDelivery = "invalid_payload" | "invalid_provenance" | "stale_source";

export interface LiveIdentityCodec {
  identify(source: SourceBinding, entryId: EntryId): EventIdentity;
  decode(expected: SourceBinding, streamKey: string, raw: string | undefined):
    | { kind: "valid"; envelope: LiveSourceEnvelope; payloadDigest: string }
    | { kind: "quarantine"; reason: InvalidDelivery };
}

export interface Checkpoint {
  readonly ref: string;
  readonly revision: string;
  readonly variableRevision: string | null;
  readonly lastApplied: { readonly generation: string; readonly entryId: EntryId } | null;
}

export interface EventDelivery extends EventIdentity {
  readonly payloadDigest: string;
  readonly inputRef: string;
}

export interface EventClaim extends EventDelivery, GraphVersion {
  readonly predecessor: Checkpoint;
}

export interface Owner {
  readonly activation: LiveActivation;
  readonly instanceId: string;
  readonly fence: Fence;
  readonly leaseExpiresAt: string;
}

export interface Outcome {
  readonly status: "success" | "failed" | "cancelled" | "unknown";
  readonly checkpoint: Checkpoint;
  readonly fullHistory: {
    readonly ref: string;
    readonly version: string;
    readonly digest: string;
  };
  readonly intentRefs: readonly string[];
}

type RecoveryReason =
  | "identity_conflict" | "revision_conflict" | "source_gap" | "stale_signal"
  | "missing_input" | "missing_checkpoint" | "possible_effect" | "capacity"
  | "variable_state_lost" | "invalid_delivery" | "missing_history" | "uncertain_ack";

type Progress =
  | { state: "claimed" }
  | { state: "executing" }
  | { state: "decided"; decisionRef: string }
  | { state: "committed" | "acknowledged"; decisionRef: string; outcome: Outcome };

export type EventRecord = EventClaim & Readonly<Progress> & {
  readonly fence: Fence;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly recoveryRequired: RecoveryReason | null;
};

// Readback and redelivery never return a fresh execution permit.
type FreshClaim = { kind: "claimed"; event: EventClaim; fence: Fence };
// Issued only after the authority verifies the exact committed obligations.
type AckTarget = { readonly event: EventIdentity; readonly history: Outcome["fullHistory"] };
type ClaimResult =
  | FreshClaim
  | { kind: "ack_only"; target: AckTarget }
  | { kind: "pending" }
  | { kind: "recovery_required"; reason: RecoveryReason };

type Mutation<T = { kind: "applied" }> = Promise<
  | T
  | { kind: "rejected"; reason: "stale_owner" | "inactive" | "conflict" }
  | { kind: "uncertain" }
>;

type LeaseResult = Mutation<{ kind: "owned"; owner: Owner }>;
type AckProof = "xack" | "verified_prior_ack";

export interface ActivationState {
  readonly lifecycle: "ready" | "running" | "draining" | "recovery_required" | "stopped";
  readonly owner: Owner | null;
  readonly fence: Fence; // Survives release.
  readonly checkpoint: Checkpoint;
  readonly lastAdmitted: EntryId | null;
  readonly unresolved: EntryId | null;
  readonly recoveryRequired: RecoveryReason | null;
}

// Each mutation is a single conditional transaction against the current reporting
// activation and authority clock. An uncertain write requires authoritative readback.
export interface LiveEventLedger {
  readActivation(activation: LiveActivation): Promise<ActivationState>;
  readEvent(source: SourceBinding, entryId: EntryId): Promise<
    EventRecord | { state: "quarantined"; reason: InvalidDelivery } | null
  >;
  acquireOwner(
    activation: LiveActivation,
    instanceId: string,
    expected: Pick<ActivationState, "owner" | "fence">,
  ): LeaseResult;
  renewOwner(owner: Owner): LeaseResult;
  beginDrain(owner: Owner): Mutation;
  releaseOwner(owner: Owner): Mutation;

  quarantine(owner: Owner, entryId: EntryId, reason: InvalidDelivery): Mutation;
  // Resolve duplicates from their stored claim before checking the current
  // engine checkpoint. Only a new entry can pin expected as its predecessor.
  claimEvent(owner: Owner, delivery: EventDelivery, expected: Checkpoint): Mutation<ClaimResult>;
  markExecuting(owner: Owner, claim: FreshClaim): Mutation;
  recordDecision(owner: Owner, event: EventIdentity, decisionRef: string): Mutation;
  commitOutcome(owner: Owner, event: EventIdentity, outcome: Outcome): Mutation<{
    kind: "committed";
    target: AckTarget;
  }>;
  markAcknowledged(owner: Owner, target: AckTarget, proof: AckProof): Mutation;
  markReconciliationRequired(owner: Owner, entryId: EntryId, reason: RecoveryReason): Mutation;
}
