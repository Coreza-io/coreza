import { MAX_BYTES } from "../../../market-stream-service/ordered-source.cjs";
import { hasExactFields, isBoundedIdentityString, parseRedisEntryId } from "../eventIdentity";
import type {
  ActivationRevision, ActivationState, Fence, OwnershipRecord, PersistedRecoveryBlock, RecoveryBlock, SourceBinding,
} from "../eventLedger";
import { copySourceBinding, isSourceBinding, sameSourceBinding } from "../protectedDelivery";
import type { AdmissionClaim } from "./admissionClaim";
import { ACTIVATION_STATE_FIELDS, isDecodedActivationBootstrap, type DecodedActivationBootstrap } from "./activationBootstrap";
import { MAX_CHECKPOINT_BYTES, matchesInlineCheckpoint } from "./inlineRecords";
import { decodeRecord, encodeRecord, inlineRecordByteLimit } from "./recordBytes";

const COUNTER_DIGITS = 32;
const DECIMAL_DIGITS = "0123456789";
const MAX_STATE_RECORD_BYTES = inlineRecordByteLimit(MAX_CHECKPOINT_BYTES) + 64 * 1024;
const RECORD_FIELDS = ["version", "bootstrapEvidenceRef", "state"] as const;
const CLAIM_STATE_FIELDS = [...RECORD_FIELDS, "claimDigest"] as const;
const PROGRESS_FIELDS = ["admittedOrDisposedThrough", "appliedThrough"] as const;
const HELD_FIELDS = ["kind", "lease"] as const;
const RELEASED_FIELDS = ["kind", "fence"] as const;
const LEASE_FIELDS = ["source", "ownerId", "fence", "status", "expiresAtMs"] as const;
const BLOCK_FIELDS = ["reason", "blockingDelivery", "blockId", "recordedAtMs"] as const;
const DELIVERY_FIELDS = ["source", "entryId"] as const;
const RECOVERY_REASONS = [
  "interrupted_execution", "identity_conflict", "source_gap", "missing_artifact",
  "unverified_authority", "ack_unverified", "capacity_exhausted", "unknown_effect",
] as const satisfies readonly RecoveryBlock["reason"][];

export function isRecoveryReason(value: unknown): value is RecoveryBlock["reason"] {
  return RECOVERY_REASONS.some((reason) => reason === value);
}

function isCounter(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= COUNTER_DIGITS
    && value[0] !== "0" && !/[^0-9]/.test(value);
}

/** Canonical positive decimal counters never wrap or pass through Number. */
export function incrementOwnershipCounter(value: string): string | null {
  if (!isCounter(value)) return null;
  let index = value.length - 1;
  while (index >= 0 && value[index] === "9") index--;
  if (index < 0) return value.length < COUNTER_DIGITS ? `1${"0".repeat(value.length)}` : null;
  const nextDigit = DECIMAL_DIGITS[DECIMAL_DIGITS.indexOf(value[index]) + 1];
  return value.slice(0, index) + nextDigit + "0".repeat(value.length - index - 1);
}

function isPriorFence(value: unknown, revision: string): value is Fence {
  return isCounter(value) && (value.length < revision.length || (value.length === revision.length && value < revision));
}

function hasRevisionAfterGrant(fence: Fence, revision: ActivationRevision): boolean {
  // The grant itself requires at least fence + 1. Drain and release each require a later mutation.
  return incrementOwnershipCounter(fence) !== revision;
}

function isAuthorityTime(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function hasExpectedSource(value: unknown, expected: SourceBinding): boolean {
  return isSourceBinding(value) && sameSourceBinding(value, expected);
}

function readOwnership(value: unknown, expected: SourceBinding, revision: string): OwnershipRecord | null {
  if (hasExactFields(value, RELEASED_FIELDS) && value.kind === "released" && isPriorFence(value.fence, revision)) {
    return { kind: "released", fence: value.fence };
  }
  if (!hasExactFields(value, HELD_FIELDS) || value.kind !== "held" || !hasExactFields(value.lease, LEASE_FIELDS)) return null;
  const { source, ownerId, fence, status, expiresAtMs } = value.lease;
  if (!hasExpectedSource(source, expected) || !isBoundedIdentityString(ownerId) || !isPriorFence(fence, revision)
    || (status !== "active" && status !== "draining") || !isAuthorityTime(expiresAtMs)) return null;
  return { kind: "held", lease: { source: copySourceBinding(expected), ownerId, fence, status, expiresAtMs } };
}

function readRecoveryBlock(value: unknown, expected: SourceBinding): PersistedRecoveryBlock | null {
  const hasQuarantine = hasExactFields(value, [...BLOCK_FIELDS, "quarantine"]);
  if (!hasExactFields(value, BLOCK_FIELDS) && !hasQuarantine) return null;
  const { reason, blockingDelivery, blockId, recordedAtMs } = value;
  let quarantine: PersistedRecoveryBlock["quarantine"];
  if (hasQuarantine) {
    const evidence = value.quarantine;
    if (reason !== "source_gap" || blockingDelivery === null ||
        !hasExactFields(evidence, ["version", "reason", "raw"]) || evidence.version !== 1 ||
        (evidence.reason !== "missing_payload" && evidence.reason !== "malformed_payload" &&
         evidence.reason !== "unsupported_envelope" && evidence.reason !== "provenance_mismatch")) return null;
    const raw = evidence.raw;
    if (raw !== null && (!hasExactFields(raw, ["byteLength", "sha256"]) ||
        typeof raw.byteLength !== "number" || !Number.isSafeInteger(raw.byteLength) || raw.byteLength < 1 || raw.byteLength > MAX_BYTES ||
        typeof raw.sha256 !== "string" || raw.sha256.length !== 64 || !/^[0-9a-f]+$/.test(raw.sha256))) return null;
    quarantine = { version: 1, reason: evidence.reason, raw: raw === null ? null : { byteLength: raw.byteLength, sha256: raw.sha256 } };
  }
  if (!isRecoveryReason(reason) || !isBoundedIdentityString(blockId) || !isAuthorityTime(recordedAtMs)) return null;
  if (blockingDelivery === null) return { reason, blockingDelivery, blockId, recordedAtMs };
  if (!hasExactFields(blockingDelivery, DELIVERY_FIELDS) || !hasExpectedSource(blockingDelivery.source, expected)) return null;
  const entryId = parseRedisEntryId(blockingDelivery.entryId);
  return entryId ? { reason, blockingDelivery: { source: copySourceBinding(expected), entryId }, blockId, recordedAtMs, ...(quarantine && { quarantine }) } : null;
}

function canonicalState(bootstrap: DecodedActivationBootstrap, value: unknown, claim?: AdmissionClaim): ActivationState | null {
  const expected = bootstrap.state.source;
  const entryId = claim?.claim.delivery.entryId ?? null;
  if (!hasExactFields(value, ACTIVATION_STATE_FIELDS) || !hasExpectedSource(value.source, expected) || !isCounter(value.revision)
    || !matchesInlineCheckpoint(bootstrap.state.checkpoint, value.checkpoint)
    || !hasExactFields(value.progress, PROGRESS_FIELDS) || value.progress.admittedOrDisposedThrough !== entryId
    || value.progress.appliedThrough !== null) return null;

  if (entryId === null ? value.oldestUnresolved !== null :
      (!hasExactFields(value.oldestUnresolved, DELIVERY_FIELDS) || value.oldestUnresolved.entryId !== entryId
        || !hasExpectedSource(value.oldestUnresolved.source, expected))) return null;

  const ownership = readOwnership(value.ownership, expected, value.revision);
  const recoveryBlock = readRecoveryBlock(value.recoveryBlock, expected);
  if ((claim && recoveryBlock?.quarantine) || (value.ownership !== null && !ownership) || (value.recoveryBlock !== null && !recoveryBlock)) return null;

  const checkpoint = bootstrap.state.checkpoint;
  const state = {
    source: copySourceBinding(expected),
    revision: value.revision as ActivationRevision,
    lifecycle: value.lifecycle,
    ownership,
    checkpoint: { ...checkpoint, state: { ...checkpoint.state } },
    progress: { admittedOrDisposedThrough: entryId, appliedThrough: null },
    oldestUnresolved: entryId === null ? null : { source: copySourceBinding(expected), entryId },
    recoveryBlock,
  };
  switch (value.lifecycle) {
    case "ready":
      return !claim && state.revision === "1" && ownership === null && recoveryBlock === null
        ? { ...state, lifecycle: "ready", recoveryBlock: null } : null;
    case "running":
      return ownership?.kind === "held" && ownership.lease.status === "active" && recoveryBlock === null
        ? { ...state, lifecycle: "running", recoveryBlock: null } : null;
    case "draining":
      return ownership?.kind === "held" && ownership.lease.status === "draining"
        && hasRevisionAfterGrant(ownership.lease.fence, state.revision)
        ? { ...state, lifecycle: "draining" } : null;
    case "stopped":
      return (!claim || recoveryBlock) && ownership?.kind === "released" && hasRevisionAfterGrant(ownership.fence, state.revision)
        ? { ...state, lifecycle: "stopped" } : null;
    case "recovery_required":
      return ownership?.kind === "held" && recoveryBlock
        ? { ...state, lifecycle: "recovery_required", recoveryBlock } : null;
    default:
      return null;
  }
}

function encodeStateRecord(bootstrap: DecodedActivationBootstrap, state: ActivationState, claim?: AdmissionClaim): Buffer {
  const header = { version: claim ? 2 : state.recoveryBlock?.quarantine ? 3 : 1, bootstrapEvidenceRef: bootstrap.registrationEvidenceRef, state };
  return encodeRecord(claim ? { ...header, claimDigest: claim.digest } : header);
}

/** Uses a decoded immutable bootstrap and, for version 2, the exact retained claim. */
export function encodeActivationState(bootstrap: DecodedActivationBootstrap, value: ActivationState, claim?: AdmissionClaim): Buffer | null {
  if (!isDecodedActivationBootstrap(bootstrap)) return null;
  const state = canonicalState(bootstrap, value, claim);
  if (!state) return null;
  const bytes = encodeStateRecord(bootstrap, state, claim);
  return bytes.length <= MAX_STATE_RECORD_BYTES ? bytes : null;
}

/** Returns matching snapshot evidence only. Lease eligibility is checked separately by the authority. */
export function decodeActivationState(bootstrap: DecodedActivationBootstrap, bytes: Uint8Array, claim?: AdmissionClaim): ActivationState | null {
  if (!isDecodedActivationBootstrap(bootstrap)) return null;
  const decoded = decodeRecord(bytes, MAX_STATE_RECORD_BYTES);
  if (!decoded) return null;
  const { value } = decoded;
  if (claim) {
    if (!hasExactFields(value, CLAIM_STATE_FIELDS) || value.version !== 2 || value.claimDigest !== claim.digest) return null;
  } else if (!hasExactFields(value, RECORD_FIELDS) || (value.version !== 1 && value.version !== 3)) return null;
  if (value.bootstrapEvidenceRef !== bootstrap.registrationEvidenceRef) return null;
  const state = canonicalState(bootstrap, value.state, claim);
  return state && encodeStateRecord(bootstrap, state, claim).equals(decoded.bytes) ? state : null;
}
