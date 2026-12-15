import { hasExactFields, isBoundedIdentityString, isCanonicalUuid } from "../eventIdentity";
import type { ActivationBinding, ActivationRevision, ActivationState, Checkpoint, SourceBinding } from "../eventLedger";
import { copySourceBinding, isSourceBinding, sameSourceBinding } from "../protectedDelivery";
import {
  MAX_CHECKPOINT_BYTES, readInitialCheckpointBinding, readInlineCheckpoint,
  type InitialCheckpointBinding, type InlineCheckpoint,
} from "./inlineRecords";
import { decodeRecord, encodeRecord, inlineRecordByteLimit } from "./recordBytes";

const EVIDENCE_FIELDS = ["source", "evidenceRef", "initialCheckpoint"] as const;
const REGISTRATION_FIELDS = ["kind", ...EVIDENCE_FIELDS] as const;
const RECORD_FIELDS = ["version", "registrationEvidenceRef", "state"] as const;
export const ACTIVATION_STATE_FIELDS = [
  "source", "revision", "lifecycle", "ownership", "checkpoint", "progress", "oldestUnresolved", "recoveryBlock",
] as const;
const MAX_RECORD_BYTES = inlineRecordByteLimit(MAX_CHECKPOINT_BYTES);
const INITIAL_REVISION = "1" as ActivationRevision;
declare const decodedBootstrapBrand: unique symbol;
const decodedBootstraps = new WeakSet<object>();

export type BootstrapRegistrationEvidence = Readonly<{
  source: SourceBinding;
  evidenceRef: string;
  initialCheckpoint: InitialCheckpointBinding;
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

export type DecodedActivationBootstrap = ActivationBootstrapRecord & Readonly<{ [decodedBootstrapBrand]: true }>;

export function isDecodedActivationBootstrap(value: unknown): value is DecodedActivationBootstrap {
  return value !== null && typeof value === "object" && decodedBootstraps.has(value);
}

type ActivationScope = Pick<ActivationBinding, "tenantId" | "workflowId" | "reportingActivationId">;

export function activationRootKey(scope: ActivationScope): string | null {
  if (!scope) return null;
  const { tenantId, workflowId, reportingActivationId } = scope;
  // The three components are canonical UUIDs, so delimiters cannot change the partitioning.
  if (!isCanonicalUuid(tenantId) || !isCanonicalUuid(workflowId) || !isCanonicalUuid(reportingActivationId)) return null;
  return `coreza:live:v1:activation:${tenantId}:${workflowId}:${reportingActivationId}`;
}

function snapshotEvidence(value: Record<typeof EVIDENCE_FIELDS[number], unknown>): BootstrapRegistrationEvidence | null {
  const { source, evidenceRef } = value;
  if (!isSourceBinding(source) || !isBoundedIdentityString(evidenceRef)) return null;
  const initialCheckpoint = readInitialCheckpointBinding(value.initialCheckpoint);
  return initialCheckpoint ? { source: copySourceBinding(source), evidenceRef, initialCheckpoint } : null;
}

function initialRecord(evidence: BootstrapRegistrationEvidence, checkpoint: unknown): ActivationBootstrapRecord | null {
  const { initialCheckpoint } = evidence;
  const snapshot = readInlineCheckpoint(checkpoint);
  if (!snapshot || snapshot.appliedThrough !== initialCheckpoint.appliedThrough
    || snapshot.stateRevision !== initialCheckpoint.stateRevision || snapshot.variableRevision !== initialCheckpoint.variableRevision
    || snapshot.state.version !== initialCheckpoint.state.version || snapshot.state.byteLength !== initialCheckpoint.state.byteLength
    || snapshot.state.digest !== initialCheckpoint.state.digest) return null;
  return formatInitialRecord(evidence, { ...snapshot, appliedThrough: null });
}

function formatInitialRecord({ source, evidenceRef }: BootstrapRegistrationEvidence,
  checkpoint: InitialActivationState["checkpoint"]): ActivationBootstrapRecord {
  return {
    version: 1,
    registrationEvidenceRef: evidenceRef,
    state: {
      source,
      revision: INITIAL_REVISION,
      lifecycle: "ready",
      ownership: null,
      checkpoint,
      progress: { admittedOrDisposedThrough: null, appliedThrough: null },
      oldestUnresolved: null,
      recoveryBlock: null,
    },
  };
}

/** Base64 adds a predictable number of ASCII bytes to the empty encoded checkpoint. */
export function initialBootstrapByteLength(evidence: BootstrapRegistrationEvidence): number {
  const { initialCheckpoint } = evidence;
  const checkpoint = { ...initialCheckpoint, state: { ...initialCheckpoint.state, kind: "inline" as const, base64: "" } };
  return encodeRecord(formatInitialRecord(evidence, checkpoint)).length + 4 * Math.ceil(checkpoint.state.byteLength / 3);
}

/** Formats a fresh-scope proposal. It grants no ownership and proves no storage continuity. */
export function prepareActivationBootstrap(
  registration: NewActivationRegistration,
  checkpoint: Checkpoint,
): Readonly<{ key: string; record: Buffer }> | null {
  if (!hasExactFields(registration, REGISTRATION_FIELDS) || registration.kind !== "new_scope") return null;
  const evidence = snapshotEvidence(registration);
  const record = evidence && initialRecord(evidence, checkpoint);
  if (!record) return null;
  const key = activationRootKey(record.state.source.provenance.activation);
  return key ? { key, record: encodeRecord(record) } : null;
}

/** Checks the original bytes against independently supplied registration evidence. */
export function decodeActivationBootstrap(
  expected: BootstrapRegistrationEvidence,
  bytes: Uint8Array,
): DecodedActivationBootstrap | null {
  if (!hasExactFields(expected, EVIDENCE_FIELDS)) return null;
  const evidence = snapshotEvidence(expected);
  if (!evidence) return null;
  const decoded = decodeRecord(bytes, MAX_RECORD_BYTES);
  if (!decoded) return null;
  const { value: record } = decoded;
  if (!hasExactFields(record, RECORD_FIELDS) || record.version !== 1 || record.registrationEvidenceRef !== evidence.evidenceRef
    || !hasExactFields(record.state, ACTIVATION_STATE_FIELDS) || !isSourceBinding(record.state.source)
    || !sameSourceBinding(evidence.source, record.state.source)) return null;

  const canonical = initialRecord(evidence, record.state.checkpoint);
  if (!canonical || !encodeRecord(canonical).equals(decoded.bytes)) return null;

  const { state } = canonical;
  const { source, checkpoint } = state;
  for (const value of [
    source.provenance.activation, source.provenance, source.authority, source,
    checkpoint.state, checkpoint, state.progress, state,
  ]) Object.freeze(value);
  Object.freeze(canonical);
  decodedBootstraps.add(canonical);
  return canonical as DecodedActivationBootstrap;
}
