import { createHash } from "node:crypto";
import { hasExactFields, isBoundedIdentityString, parseRedisEntryId } from "../eventIdentity";
import type { Checkpoint, DurableArtifact, EventInput, SourceBinding } from "../eventLedger";
import { decodeProtectedDelivery, isSourceBinding, type ActualDeliveryContext, type ProtectedDelivery } from "../protectedDelivery";
import { resolveJsonLimits } from "../protectedJson";
import { decodeRecord, encodeRecord, inlineRecordByteLimit } from "./recordBytes";

export const MAX_CHECKPOINT_BYTES = 1024 * 1024;
export const CHECKPOINT_ARTIFACT_VERSION = "live-checkpoint/v1";
const INPUT_ARTIFACT_VERSION = "live-envelope/v1";
const CHECKPOINT_FIELDS = ["stateRevision", "variableRevision", "appliedThrough", "state"] as const;
const ARTIFACT_FIELDS = ["kind", "version", "byteLength", "digest", "base64"] as const;
const CHECKPOINT_BINDING_ARTIFACT_FIELDS = ["version", "byteLength", "digest"] as const;
const EVENT_INPUT_FIELDS = ["delivery", "identity", "payloadDigest", "input"] as const;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const EVENT_INDEX_FIELD = /^event:[0-9a-f]{64}$/;
const MAX_EVENT_BYTES = resolveJsonLimits().maxBytes;
const MAX_EVENT_RECORD_BYTES = inlineRecordByteLimit(MAX_EVENT_BYTES);

type InlineArtifact = Extract<DurableArtifact, { kind: "inline" }>;
export type InlineCheckpoint = Checkpoint & Readonly<{ state: InlineArtifact }>;
export type InitialCheckpointBinding = Readonly<{
  stateRevision: string;
  variableRevision: string;
  appliedThrough: null;
  state: Readonly<{
    version: typeof CHECKPOINT_ARTIFACT_VERSION;
    byteLength: number;
    digest: InlineArtifact["digest"];
  }>;
}>;

function isArtifactByteLength(value: unknown, maxBytes: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= maxBytes;
}

function isArtifactDigest(value: unknown): value is InlineArtifact["digest"] {
  return typeof value === "string" && value.length === 64 && SHA256_HEX.test(value);
}

function readInlineArtifact(value: unknown, expectedVersion: string, maxBytes: number) {
  if (!hasExactFields(value, ARTIFACT_FIELDS)) return null;
  const { kind, version, byteLength, digest, base64 } = value;
  if (kind !== "inline" || version !== expectedVersion
    || !isArtifactByteLength(byteLength, maxBytes) || !isArtifactDigest(digest)
    || typeof base64 !== "string" || base64.length !== 4 * Math.ceil(byteLength / 3)) return null;

  const bytes = Buffer.from(base64, "base64");
  return bytes.length === byteLength ? { artifact: { kind, version, byteLength, digest, base64 }, bytes } : null;
}

export function readVerifiedInlineArtifact(value: unknown, version: string, maxBytes: number) {
  const decoded = readInlineArtifact(value, version, maxBytes);
  if (!decoded || decoded.bytes.toString("base64") !== decoded.artifact.base64
    || createHash("sha256").update(decoded.bytes).digest("hex") !== decoded.artifact.digest) return null;
  return decoded;
}

/** Snapshots independently supplied metadata for the initial inline checkpoint. */
export function readInitialCheckpointBinding(value: unknown): InitialCheckpointBinding | null {
  if (!hasExactFields(value, CHECKPOINT_FIELDS)) return null;
  const { stateRevision, variableRevision, appliedThrough, state } = value;
  if (!isBoundedIdentityString(stateRevision) || !isBoundedIdentityString(variableRevision)
    || appliedThrough !== null || !hasExactFields(state, CHECKPOINT_BINDING_ARTIFACT_FIELDS)) return null;
  const { version, byteLength, digest } = state;
  if (version !== CHECKPOINT_ARTIFACT_VERSION || !isArtifactByteLength(byteLength, MAX_CHECKPOINT_BYTES)
    || !isArtifactDigest(digest)) return null;
  return { stateRevision, variableRevision, appliedThrough, state: { version, byteLength, digest } };
}

/** Checks an inline snapshot and its position. Engine recovery still has to verify the snapshot's meaning. */
export function readInlineCheckpoint(value: unknown): InlineCheckpoint | null {
  if (!hasExactFields(value, CHECKPOINT_FIELDS)) return null;
  const { stateRevision, variableRevision, appliedThrough, state } = value;
  if (!isBoundedIdentityString(stateRevision) || !isBoundedIdentityString(variableRevision)) return null;
  const entryId = appliedThrough === null ? null : parseRedisEntryId(appliedThrough);
  if (entryId === null && appliedThrough !== null) return null;
  const decoded = readVerifiedInlineArtifact(state, CHECKPOINT_ARTIFACT_VERSION, MAX_CHECKPOINT_BYTES);
  if (!decoded) return null;
  const { artifact } = decoded;
  return {
    stateRevision,
    variableRevision,
    appliedThrough: entryId,
    state: { ...artifact, kind: "inline" },
  };
}

/** Compares against an already verified checkpoint, including its exact retained bytes. */
export function matchesInlineCheckpoint(expected: InlineCheckpoint, value: unknown): boolean {
  if (!hasExactFields(value, CHECKPOINT_FIELDS) || value.stateRevision !== expected.stateRevision
    || value.variableRevision !== expected.variableRevision || value.appliedThrough !== expected.appliedThrough) return false;
  const { state } = value;
  return hasExactFields(state, ARTIFACT_FIELDS) && ARTIFACT_FIELDS.every((field) => state[field] === expected.state[field]);
}

type InlineEventInput = EventInput & Readonly<{ input: InlineArtifact }>;
type PreparedEventInput =
  | Exclude<ProtectedDelivery, { kind: "valid" }>
  | Readonly<{ kind: "valid"; input: InlineEventInput; claimField: string; eventIndexField: string; record: Buffer }>;

type EventInputFields = Readonly<{ entryId: string; claimField: string; eventIndexField: string }>;

/** Prepares record bytes and index fields only. Source ordering and financial validation belong to admission. */
export function prepareEventInput(
  expected: SourceBinding,
  actual: ActualDeliveryContext,
  raw: Uint8Array | null,
): PreparedEventInput {
  const decoded = decodeProtectedDelivery(expected, actual, raw);
  if (decoded.kind !== "valid") return decoded;
  const { delivery, identity, payloadDigest, input: original } = decoded;
  const input: InlineEventInput = {
    delivery,
    identity,
    payloadDigest,
    input: {
      kind: "inline",
      version: INPUT_ARTIFACT_VERSION,
      byteLength: original.byteLength,
      digest: original.digest,
      base64: original.bytes.toString("base64"),
    },
  };
  return {
    kind: "valid",
    input,
    claimField: `claim:${delivery.entryId}`,
    eventIndexField: `event:${identity.eventId}`,
    record: encodeRecord(input),
  };
}

/** Checks a present stored input against independently supplied source, delivery and index fields. */
export function readInlineEventInput(
  expected: SourceBinding,
  fields: EventInputFields,
  record: Uint8Array,
): InlineEventInput | null {
  const entryId = parseRedisEntryId(fields?.entryId);
  if (!entryId || fields.claimField !== `claim:${entryId}` || typeof fields.eventIndexField !== "string"
    || fields.eventIndexField.length !== 70 || !EVENT_INDEX_FIELD.test(fields.eventIndexField)
    || !isSourceBinding(expected)) return null;
  const decoded = decodeRecord(record, MAX_EVENT_RECORD_BYTES);
  if (!decoded || !hasExactFields(decoded.value, EVENT_INPUT_FIELDS)) return null;
  const original = readInlineArtifact(decoded.value.input, INPUT_ARTIFACT_VERSION, MAX_EVENT_BYTES);
  if (!original) return null;

  // Rebuild from retained bytes using trusted context, then verify every stored field and its encoding.
  const { streamKey, consumerGroup } = expected.provenance;
  const prepared = prepareEventInput(expected, { entryId, streamKey, consumerGroup, authority: expected.authority }, original.bytes);
  return prepared.kind === "valid" && prepared.eventIndexField === fields.eventIndexField
    && prepared.record.equals(decoded.bytes) ? prepared.input : null;
}
