import { types } from "node:util";
import { hasExactFields, isBoundedIdentityString, isCanonicalUuid } from "../eventIdentity";
import type { ActivationBinding, ActivationRevision, ActivationState, Checkpoint, SourceBinding } from "../eventLedger";
import { copySourceBinding, isSourceBinding, sameSourceBinding } from "../protectedDelivery";
import { MAX_CHECKPOINT_BYTES, readInlineCheckpoint, type InlineCheckpoint } from "./inlineRecords";
import { decodeRecord, encodeRecord, inlineRecordByteLimit } from "./recordBytes";

const REGISTRATION_FIELDS = ["kind", "source", "evidenceRef"] as const;
const RECORD_FIELDS = ["version", "registrationEvidenceRef", "state"] as const;
export const ACTIVATION_STATE_FIELDS = [
  "source", "revision", "lifecycle", "ownership", "checkpoint", "progress", "oldestUnresolved", "recoveryBlock",
] as const;
const MAX_RECORD_BYTES = inlineRecordByteLimit(MAX_CHECKPOINT_BYTES);
const INITIAL_REVISION = "1" as ActivationRevision;
const decodedBootstrap = Symbol("decodedActivationBootstrap");

type BootstrapRegistrationEvidence = Readonly<{
  source: SourceBinding;
  evidenceRef: string;
}>;

/** The future authority must verify newness independently of Redis key absence. */
export type NewActivationRegistration = BootstrapRegistrationEvidence & Readonly<{ kind: "new_scope" }>;

type InitialActivationState = ActivationState & Readonly<{
  lifecycle: "ready";
  ownership: null;
  checkpoint: InlineCheckpoint & Readonly<{ appliedThrough: null }>;
  progress: Readonly<{ admittedOrDisposedThrough: null; appliedThrough: null }>;
  oldestUnresolved: null;
  recoveryBlock: null;
}>;

type ActivationBootstrapRecord = Readonly<{
  version: 1;
  registrationEvidenceRef: string;
  state: InitialActivationState;
}>;

export type DecodedActivationBootstrap = ActivationBootstrapRecord & Readonly<{ [decodedBootstrap]: true }>;

export function isDecodedActivationBootstrap(value: unknown): value is DecodedActivationBootstrap {
  return value !== null && typeof value === "object" && !types.isProxy(value) && Object.isFrozen(value)
    && Object.getOwnPropertyDescriptor(value, decodedBootstrap)?.value === true;
}

type ActivationScope = Pick<ActivationBinding, "tenantId" | "workflowId" | "reportingActivationId">;

export function activationRootKey(scope: ActivationScope): string | null {
  if (!scope) return null;
  const { tenantId, workflowId, reportingActivationId } = scope;
  // The three components are canonical UUIDs, so delimiters cannot change the partitioning.
  if (!isCanonicalUuid(tenantId) || !isCanonicalUuid(workflowId) || !isCanonicalUuid(reportingActivationId)) return null;
  return `coreza:live:v1:activation:${tenantId}:${workflowId}:${reportingActivationId}`;
}

function initialRecord(
  source: SourceBinding,
  registrationEvidenceRef: unknown,
  checkpoint: unknown,
): ActivationBootstrapRecord | null {
  if (!isBoundedIdentityString(registrationEvidenceRef)) return null;
  const snapshot = readInlineCheckpoint(checkpoint);
  if (!snapshot || snapshot.appliedThrough !== null) return null;
  return {
    version: 1,
    registrationEvidenceRef,
    state: {
      source: copySourceBinding(source),
      revision: INITIAL_REVISION,
      lifecycle: "ready",
      ownership: null,
      checkpoint: { ...snapshot, appliedThrough: null },
      progress: { admittedOrDisposedThrough: null, appliedThrough: null },
      oldestUnresolved: null,
      recoveryBlock: null,
    },
  };
}

/** Formats a fresh-scope proposal. It grants no ownership and proves no storage continuity. */
export function prepareActivationBootstrap(
  registration: NewActivationRegistration,
  checkpoint: Checkpoint,
): Readonly<{ key: string; record: Buffer }> | null {
  if (!hasExactFields(registration, REGISTRATION_FIELDS) || registration.kind !== "new_scope"
    || !isSourceBinding(registration.source)) return null;
  const record = initialRecord(registration.source, registration.evidenceRef, checkpoint);
  if (!record) return null;
  const key = activationRootKey(record.state.source.provenance.activation);
  return key ? { key, record: encodeRecord(record) } : null;
}

/** Checks the original bytes against independently supplied registration evidence. */
export function decodeActivationBootstrap(
  expected: BootstrapRegistrationEvidence,
  bytes: Uint8Array,
): DecodedActivationBootstrap | null {
  if (!isSourceBinding(expected?.source) || !isBoundedIdentityString(expected.evidenceRef)) return null;
  const decoded = decodeRecord(bytes, MAX_RECORD_BYTES);
  if (!decoded) return null;
  const { value: record } = decoded;
  if (!hasExactFields(record, RECORD_FIELDS) || record.version !== 1 || record.registrationEvidenceRef !== expected.evidenceRef
    || !hasExactFields(record.state, ACTIVATION_STATE_FIELDS) || !isSourceBinding(record.state.source)
    || !sameSourceBinding(expected.source, record.state.source)) return null;

  const canonical = initialRecord(expected.source, expected.evidenceRef, record.state.checkpoint);
  if (!canonical || !encodeRecord(canonical).equals(decoded.bytes)) return null;

  const { state } = canonical;
  const { source, checkpoint } = state;
  for (const value of [
    source.provenance.activation, source.provenance, source.authority, source,
    checkpoint.state, checkpoint, state.progress, state,
  ]) Object.freeze(value);
  Object.defineProperty(canonical, decodedBootstrap, { value: true });
  return Object.freeze(canonical) as DecodedActivationBootstrap;
}
