import { hasExactFields, isBoundedIdentityString } from "../eventIdentity";
import type { ActivationRevision, ActivationState, Checkpoint, SourceBinding } from "../eventLedger";
import { isSourceBinding, sameSourceBinding } from "../protectedDelivery";
import { MAX_CHECKPOINT_BYTES, readInlineCheckpoint, type InlineCheckpoint } from "./inlineRecords";

const REGISTRATION_FIELDS = ["kind", "source", "evidenceRef"] as const;
const RECORD_FIELDS = ["version", "registrationEvidenceRef", "state"] as const;
const STATE_FIELDS = [
  "source", "revision", "lifecycle", "ownership", "checkpoint", "progress", "oldestUnresolved", "recoveryBlock",
] as const;
const MAX_RECORD_BYTES = 4 * Math.ceil(MAX_CHECKPOINT_BYTES / 3) + 64 * 1024;
const INITIAL_REVISION = "1" as ActivationRevision;

/** The future authority must verify newness independently of Redis key absence. */
export type NewActivationRegistration = Readonly<{
  kind: "new_scope";
  source: SourceBinding;
  evidenceRef: string;
}>;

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

function rootKey({ provenance: { activation } }: SourceBinding): string {
  // The three components are canonical UUIDs, so delimiters cannot change the partitioning.
  return `coreza:live:v1:activation:${activation.tenantId}:${activation.workflowId}:${activation.reportingActivationId}`;
}

export function activationRootKey(source: SourceBinding): string | null {
  return isSourceBinding(source) ? rootKey(source) : null;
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
): Readonly<{ key: string; record: string }> | null {
  if (!hasExactFields(registration, REGISTRATION_FIELDS) || registration.kind !== "new_scope"
    || !isSourceBinding(registration.source)) return null;
  const record = initialRecord(registration.source, registration.evidenceRef, checkpoint);
  return record ? { key: rootKey(record.state.source), record: JSON.stringify(record) } : null;
}

/** Decodes only the initial record under the exact expected binding. Never use a failed decode to recreate state. */
export function decodeActivationBootstrap(
  expected: SourceBinding,
  serialized: string,
): ActivationBootstrapRecord | null {
  if (!isSourceBinding(expected) || typeof serialized !== "string" || serialized.length > MAX_RECORD_BYTES
    || Buffer.byteLength(serialized, "utf8") > MAX_RECORD_BYTES) return null;
  let record: unknown;
  try {
    record = JSON.parse(serialized);
  } catch {
    return null;
  }
  if (!hasExactFields(record, RECORD_FIELDS) || record.version !== 1
    || !hasExactFields(record.state, STATE_FIELDS) || !isSourceBinding(record.state.source)
    || !sameSourceBinding(expected, record.state.source)) return null;

  const canonical = initialRecord(expected, record.registrationEvidenceRef, record.state.checkpoint);
  return canonical && JSON.stringify(canonical) === serialized ? canonical : null;
}
