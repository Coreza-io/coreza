import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { hasExactFields, isBoundedIdentityString, isCanonicalUuid, parseRedisEntryId } from "../eventIdentity";
import type { ActivationRevision, ActivationState, EventClaim, EventInput, Fence, RedisEntryId, SourceBinding } from "../eventLedger";
import { readProtectedEnvelope } from "../protectedJson";
import { copySourceBinding, isSourceBinding, sameSourceBinding } from "../protectedDelivery";
import type { DecodedActivationBootstrap } from "./activationBootstrap";
import { incrementOwnershipCounter } from "./activationState";
import { prepareEventInput, readInlineEventInput } from "./inlineRecords";
import { decodeRecord, encodeRecord } from "./recordBytes";

export const ADMISSION_FIELD = "data";
export const MAX_ADMISSION_BYTES = 8 * 1024;
export const MAX_CLAIM_BYTES = 32 * 1024;
// Canonical Redis entry ID, colon, and 64 hex digits.
export const MIN_CLAIM_REF_BYTES = 3 + 1 + 64;
export const MAX_CLAIM_REF_BYTES = 41 + 1 + 64;
const CLAIM_FIELDS = ["version", "input", "anchor", "ownerId", "fence", "revision", "admittedAtMs"] as const;
const INPUT_FIELDS = ["delivery", "identity", "payloadDigest", "input"] as const;

export type AdmissionClaim = Readonly<{
  claim: EventClaim;
  revision: ActivationRevision;
  ref: Buffer;
  bytes: Buffer;
  index: Buffer;
  digest: string;
}>;

export function claimDigest(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function synthetic(raw: Buffer): boolean {
  if (!raw.length || raw.length > MAX_ADMISSION_BYTES) return false;
  const decoded = readProtectedEnvelope(raw);
  if (decoded.kind !== "valid") return false;
  const { payload } = decoded.envelope;
  return (hasExactFields(payload, ["data"]) || hasExactFields(payload, ["data", "_timing"]))
    && hasExactFields(payload.data, ["kind", "id"]) && payload.data.kind === "synthetic_admission"
    && typeof payload.data.id === "string" && payload.data.id.length <= 64 && isBoundedIdentityString(payload.data.id);
}

export function actualEventInput(source: SourceBinding, entryId: RedisEntryId, raw: Buffer) {
  if (!synthetic(raw)) return null;
  const { streamKey, consumerGroup } = source.provenance;
  const prepared = prepareEventInput(source, { entryId, streamKey, consumerGroup, authority: source.authority }, raw);
  return prepared.kind === "valid" ? prepared.input : null;
}

/** Validate and detach the candidate before waiting for the writer. */
export function snapshotEventInput(source: SourceBinding, entryId: RedisEntryId, candidate: unknown) {
  if (!hasExactFields(candidate, INPUT_FIELDS) || !hasExactFields(candidate.delivery, ["source", "entryId"])
      || !isSourceBinding(candidate.delivery.source) || !sameSourceBinding(candidate.delivery.source, source)
      || candidate.delivery.entryId !== entryId || !hasExactFields(candidate.identity, ["version", "eventId", "runId"])
      || candidate.identity.version !== 1 || typeof candidate.identity.eventId !== "string"
      || typeof candidate.identity.runId !== "string" || typeof candidate.payloadDigest !== "string"
      || !hasExactFields(candidate.input, ["kind", "version", "byteLength", "digest", "base64"])
      || candidate.input.kind !== "inline" || typeof candidate.input.version !== "string"
      || typeof candidate.input.byteLength !== "number" || typeof candidate.input.digest !== "string"
      || typeof candidate.input.base64 !== "string" || candidate.input.base64.length > 4 * Math.ceil(MAX_ADMISSION_BYTES / 3)) {
    return null;
  }
  const raw = Buffer.from(candidate.input.base64, "base64");
  const input = actualEventInput(source, entryId, raw);
  return input && isDeepStrictEqual(input, candidate) ? input : null;
}

export function claimIndex(ref: Buffer) {
  if (ref.length < MIN_CLAIM_REF_BYTES || ref.length > MAX_CLAIM_REF_BYTES) return null;
  const text = ref.toString("utf8");
  const [entry, event, extra] = text.split(":");
  const entryId = parseRedisEntryId(entry);
  return entryId && extra === undefined && event?.length === 64 && /^[a-f0-9]+$/.test(event)
    && ref.equals(Buffer.from(text)) ? { entryId, claimField: "claim:" + entryId, eventIndexField: "event:" + event } : null;
}

export function encodeAdmissionClaim(input: EventInput, bootstrap: DecodedActivationBootstrap, anchor: string,
  ownerId: string, fence: Fence, revision: ActivationRevision, admittedAtMs: number): AdmissionClaim | null {
  const bytes = encodeRecord({ version: 1, input, anchor, ownerId, fence, revision, admittedAtMs });
  if (bytes.length > MAX_CLAIM_BYTES) return null;
  return {
    claim: {
      ...input, predecessor: bootstrap.state.checkpoint,
      admittedBy: { source: copySourceBinding(bootstrap.state.source), ownerId, fence }, admittedAtMs,
    },
    revision, ref: Buffer.from(input.delivery.entryId + ":" + input.identity.eventId), bytes,
    index: Buffer.from("claim:" + input.delivery.entryId), digest: claimDigest(bytes),
  };
}

function positiveCounter(value: unknown): value is string {
  return typeof value === "string" && /^[1-9][0-9]{0,31}$/.test(value) && !/\s/.test(value);
}

function compareCounter(a: string, b: string): number {
  return a.length - b.length || (a === b ? 0 : a < b ? -1 : 1);
}

export function decodeAdmissionClaim(bootstrap: DecodedActivationBootstrap, anchor: string,
  ref: Buffer, bytes: Buffer, index: Buffer, writtenAt: number): AdmissionClaim | null {
  const fields = claimIndex(ref);
  if (!fields || !index.equals(Buffer.from(fields.claimField))) return null;
  const decoded = decodeRecord(bytes, MAX_CLAIM_BYTES);
  if (!decoded || !hasExactFields(decoded.value, CLAIM_FIELDS)) return null;
  const { value } = decoded;
  if (value.version !== 1 || value.anchor !== anchor || !isCanonicalUuid(value.ownerId)
      || !positiveCounter(value.fence) || !positiveCounter(value.revision)
      || typeof value.admittedAtMs !== "number" || !Number.isSafeInteger(value.admittedAtMs)
      || value.admittedAtMs < 1 || value.admittedAtMs > writtenAt || !hasExactFields(value.input, INPUT_FIELDS)
      || !hasExactFields(value.input.input, ["kind", "version", "byteLength", "digest", "base64"])
      || typeof value.input.input.base64 !== "string"
      || value.input.input.base64.length > 4 * Math.ceil(MAX_ADMISSION_BYTES / 3)) return null;
  const grantRevision = incrementOwnershipCounter(value.fence);
  if (!grantRevision || compareCounter(grantRevision, value.revision) >= 0) return null;
  const source = bootstrap.state.source;
  const input = readInlineEventInput(source, fields, encodeRecord(value.input));
  if (!input || !synthetic(Buffer.from(input.input.base64, "base64"))) return null;
  const claim = encodeAdmissionClaim(input, bootstrap, anchor, value.ownerId, value.fence as Fence,
    value.revision as ActivationRevision, value.admittedAtMs);
  return claim && claim.bytes.equals(decoded.bytes) && claim.ref.equals(ref) ? claim : null;
}

export function matchesClaimOwnership(claim: AdmissionClaim, state: ActivationState): boolean {
  const owner = state.ownership;
  if (!owner) return false;
  const admitted = claim.claim.admittedBy;
  const fence = owner.kind === "held" ? owner.lease.fence : owner.fence;
  // A different fence can inherit an unresolved claim only after a durable block.
  if (!state.recoveryBlock && fence !== admitted.fence) return false;
  return compareCounter(claim.revision, state.revision) <= 0 && compareCounter(admitted.fence, fence) <= 0
    && (!state.recoveryBlock || state.recoveryBlock.recordedAtMs >= claim.claim.admittedAtMs)
    && (admitted.fence !== fence || owner.kind === "released" || owner.lease.ownerId === admitted.ownerId)
    && (claim.revision !== state.revision || (state.lifecycle === "running" && owner.kind === "held"
      && fence === admitted.fence && claim.claim.admittedAtMs < owner.lease.expiresAtMs));
}
