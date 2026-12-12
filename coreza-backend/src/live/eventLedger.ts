/** L1A-0 contract only. See docs/plans/live-market-l1a-storage-decision.md. */
import type { LiveTimingEnvelope } from "../utils/liveTiming";

type EntryId = `${bigint}-${bigint}`;
type Fence = `${bigint}`; // Lossless PostgreSQL bigint on the wire.

// Established once at source creation. The producer copies this into every delivery.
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
  readonly data: unknown;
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
  decode(expected: SourceBinding, raw: string | undefined):
    | { kind: "valid"; envelope: LiveSourceEnvelope; payloadDigest: string }
    | { kind: "quarantine"; reason: InvalidDelivery };
}

export interface Checkpoint {
  readonly ref: string;
  readonly revision: string;
  readonly variableRevision: string | null;
  readonly lastApplied: EntryId | null;
}

export interface EventClaim extends EventIdentity, GraphVersion {
  readonly payloadDigest: string;
  readonly inputRef: string;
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
  readonly fullHistoryRef: string;
  readonly intentRefs: readonly string[];
}

type RecoveryReason =
  | "identity_conflict" | "revision_conflict" | "source_gap" | "stale_signal"
  | "missing_input" | "missing_checkpoint" | "possible_effect" | "capacity"
  | "variable_state_lost" | "invalid_delivery";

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
type ClaimResult =
  | FreshClaim
  | { kind: "ack_only"; outcome: Outcome }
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
  claimEvent(owner: Owner, event: EventClaim): Mutation<ClaimResult>;
  markExecuting(owner: Owner, claim: FreshClaim): Mutation;
  recordDecision(owner: Owner, event: EventIdentity, decisionRef: string): Mutation;
  commitOutcome(owner: Owner, event: EventIdentity, outcome: Outcome): Mutation;
  markAcknowledged(owner: Owner, event: EventIdentity, proof: AckProof): Mutation;
  markReconciliationRequired(owner: Owner, entryId: EntryId, reason: RecoveryReason): Mutation;
}
