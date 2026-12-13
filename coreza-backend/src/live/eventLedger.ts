declare const ledgerToken: unique symbol;
type LedgerToken<Name extends string> = string & { readonly [ledgerToken]: Name };

/** Canonical unsigned decimal string. Compare and increment without JS Number conversion. */
export type Fence = LedgerToken<"fence">;
/** Actual stream entry ID, with both unsigned decimal components preserved losslessly. */
export type RedisEntryId = LedgerToken<"redis-entry-id">;
export type Sha256Digest = LedgerToken<"sha256">;
export type EventId = LedgerToken<"event-id">;
export type RunId = LedgerToken<"run-uuid-v5">;
export type ActionId = LedgerToken<"action-id">;

export type ActivationBinding = Readonly<{
  tenantId: string;
  workflowId: string;
  reportingActivationId: string;
  workflowVersionId: string;
  graphRevision: string;
}>;

export type StreamProvenance = Readonly<{
  activation: ActivationBinding;
  streamKey: string;
  generation: string;
  consumerGroup: string;
}>;

/** Registration assertion supplied by the producer. Validate it against trusted registration. */
export type LiveSourceEnvelope<Payload = unknown> = Readonly<{
  version: 1;
  provenance: StreamProvenance;
  payload: Payload;
}>;

export type SourceBinding = Readonly<{
  provenance: StreamProvenance;
  authority: Readonly<{ epoch: string; database: number }>;
}>;

/** Constructed from trusted registration, the actual Redis entry ID and the verified group. */
export type DeliveryLocator = Readonly<{ source: SourceBinding; entryId: RedisEntryId }>;

export type EventIdentity = Readonly<{ version: 1; eventId: EventId; runId: RunId }>;

export type OwnerFence = Readonly<{ source: SourceBinding; ownerId: string; fence: Fence }>;

export type OwnerLease = OwnerFence & Readonly<{
  status: "active" | "draining";
  expiresAtMs: number; // Authority clock.
}>;

export type OwnershipRecord =
  | Readonly<{ kind: "held"; lease: OwnerLease }>
  | Readonly<{ kind: "released"; fence: Fence }>;

/** Logical content contract. References must keep exact immutable bytes available in verified durable storage. */
export type DurableArtifact = Readonly<{
  version: string;
  digest: Sha256Digest;
  byteLength: number;
}> & (Readonly<{ kind: "inline"; base64: string }>
  | Readonly<{ kind: "reference"; ref: string }>);

export type CheckpointPosition = Readonly<{
  stateRevision: string;
  variableRevision: string;
  appliedThrough: RedisEntryId | null;
}>;

export type Checkpoint = CheckpointPosition & Readonly<{ state: DurableArtifact }>;

export type EventInput = Readonly<{
  delivery: DeliveryLocator;
  identity: EventIdentity;
  payloadDigest: Sha256Digest;
  input: DurableArtifact;
}>;

export type EventClaim = EventInput & Readonly<{
  predecessor: Checkpoint;
  admittedBy: OwnerFence;
  admittedAtMs: number;
}>;

export type OrderedProgress = Readonly<{
  admittedOrDisposedThrough: RedisEntryId | null;
  appliedThrough: RedisEntryId | null;
}>;

export type SourceRetention = Readonly<{
  source: SourceBinding;
  oldestUnread: RedisEntryId | null;
  oldestPending: RedisEntryId | null;
  oldestRecoveryReference: RedisEntryId | null;
  /** Exclusive bound for this snapshot. Reverify it atomically before trimming. */
  trimBefore: RedisEntryId | null;
}>;

export type FullHistoryVersion = Readonly<{
  tenantId: string;
  runId: RunId;
  version: string;
  digest: Sha256Digest;
}>;

export type HistoryPublicationReceipt = Readonly<{
  history: FullHistoryVersion;
  evidenceRef: string;
}>;

export type FullHistoryObligation =
  | Readonly<{ kind: "pending"; history: FullHistoryVersion; payload: DurableArtifact }>
  | Readonly<{ kind: "published"; receipt: HistoryPublicationReceipt }>;

export type EventOutcome = Readonly<{
  version: string;
  status: "succeeded" | "failed";
  checkpoint: Checkpoint;
  progress: OrderedProgress;
  actionIds: readonly ActionId[];
  fullHistory: FullHistoryObligation;
}>;

export type InvalidDelivery =
  | "missing_payload"
  | "malformed_payload"
  | "unsupported_envelope"
  | "provenance_mismatch";

export type Quarantine = Readonly<{
  delivery: DeliveryLocator;
  dispositionRef: string;
  dispositionVersion: string;
  reason: InvalidDelivery;
  recordedAtMs: number;
  gap: "disposed" | "recovery_required";
}>;

export type AckTarget =
  | Readonly<{
      kind: "committed";
      delivery: DeliveryLocator;
      identity: EventIdentity;
      outcomeVersion: string;
      history: FullHistoryVersion;
    }>
  | (Pick<Quarantine, "delivery" | "dispositionRef" | "dispositionVersion" | "reason">
    & Readonly<{ kind: "quarantined" }>);

export type AckAuthorization = Readonly<{
  owner: OwnerFence;
  target: AckTarget;
  [ledgerToken]: "ack-authorization";
}>;

/** Prior ACK evidence must prove acknowledgement of the exact target under continuous group identity. */
export type AckEvidence =
  | Readonly<{ kind: "xack"; acknowledged: 1 }>
  | Readonly<{ kind: "verified_prior_ack"; evidenceRef: string }>;

export type AckReceipt = Readonly<{
  owner: OwnerFence;
  target: AckTarget;
  evidence: AckEvidence;
  recordedAtMs: number;
}>;

/** Readback exposes evidence only. An interrupted claim always requires reconciliation. */
export type DeliveryRecord =
  | Readonly<{ kind: "executing"; claim: EventClaim }>
  | Readonly<{ kind: "committed"; claim: EventClaim; outcome: EventOutcome; receipt: AckReceipt | null }>
  | Readonly<{ kind: "quarantined"; disposition: Quarantine; receipt: AckReceipt | null }>;

export type RecoveryBlock = Readonly<{
  reason:
    | "interrupted_execution"
    | "identity_conflict"
    | "source_gap"
    | "missing_artifact"
    | "unverified_authority"
    | "ack_unverified"
    | "capacity_exhausted"
    | "unknown_effect";
  blockingDelivery: DeliveryLocator | null;
}>;

type TransitionFailure =
  | Readonly<{ kind: "rejected"; reason: "stale_owner" | "source_mismatch" | "precondition_failed" }>
  | Readonly<{ kind: "recovery_required"; block: RecoveryBlock }>
  | Readonly<{ kind: "uncertain" }>;

export type TransitionResult<Value> = Readonly<{ kind: "applied"; value: Value }> | TransitionFailure;

export type ExecutionPermit = Readonly<{
  claim: EventClaim;
  token: LedgerToken<"one-use-execution-permit">;
}>;

export type AdmissionResult =
  | Readonly<{ kind: "execute"; permit: ExecutionPermit }>
  | Readonly<{ kind: "ack_only"; target: AckTarget }>
  | TransitionFailure;

/** Logical transitions. Fresh permits require an acknowledged, durable transition on the writing connection. */
export interface LiveEventAuthority {
  /** Returns ownership evidence, including the retained fence after release. Null means verified absence. */
  readOwnership(source: SourceBinding): Promise<OwnershipRecord | null>;
  /** Atomically compare the observed ownership and check eligibility using authority time. */
  acquire(
    source: SourceBinding,
    ownerId: string,
    expected: OwnershipRecord | null,
  ): Promise<TransitionResult<OwnerLease>>;
  renew(owner: OwnerFence): Promise<TransitionResult<OwnerLease>>;
  beginDrain(owner: OwnerFence): Promise<TransitionResult<OwnerLease>>;
  release(owner: OwnerFence): Promise<TransitionResult<void>>;
  admit(owner: OwnerFence, input: EventInput, expectedPredecessor: CheckpointPosition): Promise<AdmissionResult>;
  /** Null is verified absence. An unavailable or ambiguous read must fail. */
  readDelivery(delivery: DeliveryLocator): Promise<DeliveryRecord | null>;
  quarantine(
    owner: OwnerFence,
    delivery: DeliveryLocator,
    reason: InvalidDelivery,
  ): Promise<TransitionResult<Readonly<{ disposition: Quarantine; ack: AckAuthorization }>>>;
  commitOutcome(
    permit: ExecutionPermit,
    outcome: EventOutcome,
  ): Promise<TransitionResult<AckAuthorization>>;
  authorizeAck(owner: OwnerFence, target: AckTarget): Promise<TransitionResult<AckAuthorization>>;
  /** Checks the live fence, group continuity and exact disposition inside the XACK transition. */
  acknowledge(authorization: AckAuthorization): Promise<TransitionResult<AckReceipt>>;
}

/** The logical effect is independent of its resolved account, operation and order parameters. */
export type ActionIdentity = Readonly<{
  version: 1;
  actionId: ActionId;
  eventId: EventId;
  nodeId: string;
  invocationPath: readonly Readonly<{ nodeId: string; ordinal: number }>[];
  effectSlot: number;
}>;

export type PhysicalBrokerAccount = Readonly<{
  broker: string;
  environment: string;
  accountId: string;
}>;

export type OrderReservation = Readonly<{
  reservationId: string;
  allocation: Pick<ActivationBinding, "tenantId" | "workflowId">;
  debits: readonly Readonly<{ asset: string; quantity: LedgerToken<"exact-decimal"> }>[];
}>;

export type OrderIntent = Readonly<{
  action: ActionIdentity;
  account: PhysicalBrokerAccount;
  operation: "submit" | "cancel" | "replace";
  fingerprint: Sha256Digest;
  request: DurableArtifact;
  clientOrderId: string | null;
  reservation: OrderReservation;
}>;

/** Retained as potentially sent, including after lease expiry. */
export type DispatchAttempt = Readonly<{
  attemptId: string;
  owner: OwnerFence;
  actionId: ActionId;
  fingerprint: Sha256Digest;
}>;

export type DispatchPermit = Readonly<{
  attempt: DispatchAttempt;
  token: LedgerToken<"one-use-dispatch-permit">;
}>;

export type DispatchResult =
  | Readonly<{ kind: "dispatch"; permit: DispatchPermit }>
  | Readonly<{ kind: "reconcile"; attempt: DispatchAttempt }>
  | TransitionFailure;

export type FillIdentity = Readonly<{
  account: PhysicalBrokerAccount;
  executionId: string;
}>;
