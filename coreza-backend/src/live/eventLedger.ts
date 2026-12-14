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
export type ActivationRevision = LedgerToken<"activation-revision">;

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

/** Decoded length and digest must match the retained bytes, including for immutable references. */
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

/** Within an activation, a state or variable revision always identifies the same content. */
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

/** Match the claim's tenant/run and the exact FULL version and digest in its payload or verified receipt. */
export type FullHistoryObligation =
  | Readonly<{ kind: "pending"; history: FullHistoryVersion; payload: DurableArtifact }>
  | Readonly<{ kind: "published"; receipt: HistoryPublicationReceipt }>;

export type EventOutcome = Readonly<{
  version: string;
  status: "succeeded" | "failed";
  /** Bound to the original claim/predecessor. Its applied watermark must match progress.appliedThrough. */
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
  revision: ActivationRevision;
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

export type PersistedRecoveryBlock = RecoveryBlock & Readonly<{
  blockId: string;
  recordedAtMs: number;
  quarantine?: Readonly<{
    version: 1;
    reason: InvalidDelivery;
    raw: Readonly<{ byteLength: number; sha256: string }> | null;
  }>;
}>;

export type ActivationState = Readonly<{
  source: SourceBinding;
  revision: ActivationRevision;
  /** Null before the first ownership grant. Release retains the last fence. */
  ownership: OwnershipRecord | null;
  /** Null before the initial checkpoint is established. Admission requires an exact checkpoint. */
  checkpoint: Checkpoint | null;
  progress: OrderedProgress;
  oldestUnresolved: DeliveryLocator | null;
}> & (
  | Readonly<{ lifecycle: "ready" | "running"; recoveryBlock: null }>
  | Readonly<{ lifecycle: "draining" | "stopped"; recoveryBlock: PersistedRecoveryBlock | null }>
  | Readonly<{ lifecycle: "recovery_required"; recoveryBlock: PersistedRecoveryBlock }>
);

/** Reads supply evidence. Absence must be verified under the requested source binding. */
export type ActivationRead =
  | Readonly<{ kind: "present"; state: ActivationState }>
  | Readonly<{ kind: "absent" }>
  | Readonly<{ kind: "uncertain" }>;

export type RecoveryResolution = Readonly<{
  blockId: string;
  disposition: "resume_verified_checkpoint" | "retire_reconciled_activation";
  evidence: DurableArtifact;
  approval: Readonly<{
    operatorId: string;
    approvalRef: string;
    [ledgerToken]: "operator-recovery-approval";
  }>;
}>;

export type RecoveryDurabilityTarget =
  | AckTarget
  | Readonly<{ kind: "ack_receipt"; receipt: AckReceipt }>
  | Readonly<{ kind: "activation"; revision: ActivationRevision }>
  | Readonly<{
      kind: "order_intent";
      actionId: ActionId;
      fingerprint: Sha256Digest;
      request: Pick<DurableArtifact, "version" | "digest">;
      attemptId: string | null;
    }>;

/** Issued after fsync on the reaffirmation writer. A readback cannot produce this confirmation. */
export type DurabilityConfirmation<Target extends RecoveryDurabilityTarget> = Readonly<{
  owner: OwnerFence;
  revision: ActivationRevision;
  target: Target;
  [ledgerToken]: "reaffirmed-durability";
}>;

/** Recovery-required describes confirmed durable state. Uncertainty requires a local pause. */
type TransitionFailure =
  | Readonly<{
      kind: "rejected";
      reason: "stale_owner" | "source_mismatch" | "revision_conflict" | "precondition_failed";
    }>
  | Readonly<{ kind: "recovery_required"; block: PersistedRecoveryBlock; revision: ActivationRevision }>
  | Readonly<{ kind: "uncertain" }>;

/** A reported mutation or recovery block has passed durability confirmation. */
export type TransitionResult<Value> =
  | Readonly<{ kind: "applied"; value: Value; revision: ActivationRevision }>
  | TransitionFailure;

export type ExecutionPermit = Readonly<{
  claim: EventClaim;
  token: LedgerToken<"one-use-execution-permit">;
}>;

export type AdmissionResult =
  | Readonly<{ kind: "execute"; permit: ExecutionPermit; revision: ActivationRevision }>
  | Readonly<{ kind: "ack_only"; target: AckTarget }>
  | TransitionFailure;

/** Logical transitions. Fresh permits require an acknowledged, durable transition on the writing connection. */
export interface LiveEventAuthority {
  readActivation(source: SourceBinding): Promise<ActivationRead>;
  /** Atomically compare the observed ownership and check eligibility using authority time. */
  acquire(
    source: SourceBinding,
    ownerId: string,
    expected: Pick<ActivationState, "revision" | "ownership"> | null,
  ): Promise<TransitionResult<OwnerLease>>;
  renew(owner: OwnerFence, expectedRevision: ActivationRevision): Promise<TransitionResult<OwnerLease>>;
  beginDrain(owner: OwnerFence, expectedRevision: ActivationRevision): Promise<TransitionResult<OwnerLease>>;
  release(owner: OwnerFence, expectedRevision: ActivationRevision): Promise<TransitionResult<void>>;
  markRecoveryRequired(
    owner: OwnerFence,
    expectedRevision: ActivationRevision,
    block: RecoveryBlock,
  ): Promise<TransitionResult<PersistedRecoveryBlock>>;
  /** A null owner requires verified unowned state. Resolution grants no execution or dispatch permit. */
  resolveRecovery(
    source: SourceBinding,
    expectedOwner: OwnerFence | null,
    expectedRevision: ActivationRevision,
    resolution: RecoveryResolution,
  ): Promise<TransitionResult<ActivationState>>;
  admit(
    owner: OwnerFence,
    expectedRevision: ActivationRevision,
    input: EventInput,
    expectedPredecessor: CheckpointPosition,
  ): Promise<AdmissionResult>;
  /** Null is verified absence. An unavailable or ambiguous read must fail. */
  readDelivery(delivery: DeliveryLocator): Promise<DeliveryRecord | null>;
  quarantine(
    owner: OwnerFence,
    expectedRevision: ActivationRevision,
    delivery: DeliveryLocator,
    reason: InvalidDelivery,
  ): Promise<TransitionResult<Readonly<{ disposition: Quarantine; ack: AckAuthorization }>>>;
  commitOutcome(
    permit: ExecutionPermit,
    expectedRevision: ActivationRevision,
    outcome: EventOutcome,
  ): Promise<TransitionResult<AckAuthorization>>;
  /** Confirm a conditional reaffirmation on its writing connection. This grants no permits. */
  reaffirmDurability<Target extends RecoveryDurabilityTarget>(
    owner: OwnerFence,
    expectedRevision: ActivationRevision,
    target: Target,
  ): Promise<TransitionResult<DurabilityConfirmation<Target>>>;
  /** Recheck current ownership and revision against the exact confirmed disposition. */
  authorizeAck(
    confirmation: DurabilityConfirmation<AckTarget>,
  ): Promise<TransitionResult<AckAuthorization>>;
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

export type FillScopeComponent =
  | Readonly<{ kind: "instrument"; instrumentId: string }>
  | Readonly<{ kind: "order"; orderId: string }>
  | Readonly<{ kind: "trading_segment"; segmentId: string }>;

export type FillIdentityScope =
  | Readonly<{ kind: "account" }>
  | FillScopeComponent
  | Readonly<{
      kind: "composite";
      components: readonly [FillScopeComponent, FillScopeComponent, ...FillScopeComponent[]];
    }>;

/** The broker adapter must establish scope and execution ID stability before deduplication. */
export type FillIdentity = Readonly<{
  version: 1;
  account: PhysicalBrokerAccount;
  scope: FillIdentityScope;
  executionId: string;
}>;
