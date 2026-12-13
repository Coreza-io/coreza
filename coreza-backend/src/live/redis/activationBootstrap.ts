import { TextDecoder, types } from "node:util";
import { hasExactFields, isBoundedIdentityString, isCanonicalUuid } from "../eventIdentity";
import type { ActivationBinding, ActivationRevision, ActivationState, Checkpoint, SourceBinding } from "../eventLedger";
import { isSourceBinding, sameSourceBinding } from "../protectedDelivery";
import { MAX_CHECKPOINT_BYTES, readInlineCheckpoint, type InlineCheckpoint } from "./inlineRecords";

const REGISTRATION_FIELDS = ["kind", "source", "evidenceRef"] as const;
const RECORD_FIELDS = ["version", "registrationEvidenceRef", "state"] as const;
const STATE_FIELDS = [
  "source", "revision", "lifecycle", "ownership", "checkpoint", "progress", "oldestUnresolved", "recoveryBlock",
] as const;
const MAX_RECORD_BYTES = 4 * Math.ceil(MAX_CHECKPOINT_BYTES / 3) + 64 * 1024;
const INITIAL_REVISION = "1" as ActivationRevision;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const getByteLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), "byteLength")!.get!;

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

type ActivationScope = Pick<ActivationBinding, "tenantId" | "workflowId" | "reportingActivationId">;

export function activationRootKey(scope: ActivationScope): string | null {
  if (!scope) return null;
  const { tenantId, workflowId, reportingActivationId } = scope;
  // The three components are canonical UUIDs, so delimiters cannot change the partitioning.
  if (!isCanonicalUuid(tenantId) || !isCanonicalUuid(workflowId) || !isCanonicalUuid(reportingActivationId)) return null;
  return `coreza:live:v1:activation:${tenantId}:${workflowId}:${reportingActivationId}`;
}

function canonicalSource({ provenance, authority }: SourceBinding): SourceBinding {
  const { tenantId, workflowId, reportingActivationId, workflowVersionId, graphRevision } = provenance.activation;
  return {
    provenance: {
      activation: { tenantId, workflowId, reportingActivationId, workflowVersionId, graphRevision },
      streamKey: provenance.streamKey,
      generation: provenance.generation,
      consumerGroup: provenance.consumerGroup,
    },
    authority: { epoch: authority.epoch, database: authority.database },
  };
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
      source: canonicalSource(source),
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
  return key ? { key, record: Buffer.from(JSON.stringify(record), "utf8") } : null;
}

/** Checks the original bytes against independently supplied registration evidence. */
export function decodeActivationBootstrap(
  expected: BootstrapRegistrationEvidence,
  bytes: Uint8Array,
): ActivationBootstrapRecord | null {
  if (!isSourceBinding(expected?.source) || !isBoundedIdentityString(expected.evidenceRef)
    || !types.isUint8Array(bytes)) return null;
  const byteLength: number = getByteLength.call(bytes);
  if (byteLength === 0 || byteLength > MAX_RECORD_BYTES) return null;
  let serialized: string;
  let record: unknown;
  try {
    const snapshot = Buffer.alloc(byteLength);
    snapshot.set(bytes);
    serialized = decoder.decode(snapshot);
    record = JSON.parse(serialized);
  } catch {
    return null;
  }
  if (!hasExactFields(record, RECORD_FIELDS) || record.version !== 1 || record.registrationEvidenceRef !== expected.evidenceRef
    || !hasExactFields(record.state, STATE_FIELDS) || !isSourceBinding(record.state.source)
    || !sameSourceBinding(expected.source, record.state.source)) return null;

  const canonical = initialRecord(expected.source, expected.evidenceRef, record.state.checkpoint);
  return canonical && JSON.stringify(canonical) === serialized ? canonical : null;
}
