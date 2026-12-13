import { createHash } from "node:crypto";
import { hasExactFields, isBoundedIdentityString, parseRedisEntryId } from "../eventIdentity";
import type { Checkpoint, DurableArtifact, EventInput, SourceBinding } from "../eventLedger";
import { decodeProtectedDelivery, type ActualDeliveryContext, type ProtectedDelivery } from "../protectedDelivery";

export const MAX_CHECKPOINT_BYTES = 1024 * 1024;
export const CHECKPOINT_ARTIFACT_VERSION = "live-checkpoint/v1";
const INPUT_ARTIFACT_VERSION = "live-envelope/v1";
const CHECKPOINT_FIELDS = ["stateRevision", "variableRevision", "appliedThrough", "state"] as const;
const ARTIFACT_FIELDS = ["kind", "version", "byteLength", "digest", "base64"] as const;
const SHA256_HEX = /^[0-9a-f]{64}$/;

type InlineArtifact = Extract<DurableArtifact, { kind: "inline" }>;
export type InlineCheckpoint = Checkpoint & Readonly<{ state: InlineArtifact }>;

function readCheckpointArtifact(value: unknown): InlineArtifact | null {
  if (!hasExactFields(value, ARTIFACT_FIELDS)) return null;
  const { kind, version, byteLength, digest, base64 } = value;
  if (kind !== "inline" || version !== CHECKPOINT_ARTIFACT_VERSION
    || typeof byteLength !== "number" || !Number.isSafeInteger(byteLength)
    || byteLength < 1 || byteLength > MAX_CHECKPOINT_BYTES
    || typeof digest !== "string" || digest.length !== 64 || !SHA256_HEX.test(digest)
    || typeof base64 !== "string" || base64.length !== 4 * Math.ceil(byteLength / 3)) return null;

  const bytes = Buffer.from(base64, "base64");
  if (bytes.length !== byteLength || bytes.toString("base64") !== base64
    || createHash("sha256").update(bytes).digest("hex") !== digest) return null;
  return { kind, version, byteLength, digest: digest as InlineArtifact["digest"], base64 };
}

/** Checks an inline snapshot and its position. Engine recovery still has to verify the snapshot's meaning. */
export function readInlineCheckpoint(value: unknown): InlineCheckpoint | null {
  if (!hasExactFields(value, CHECKPOINT_FIELDS)) return null;
  const { stateRevision, variableRevision, appliedThrough, state } = value;
  if (!isBoundedIdentityString(stateRevision) || !isBoundedIdentityString(variableRevision)) return null;
  const entryId = appliedThrough === null ? null : parseRedisEntryId(appliedThrough);
  if (entryId === null && appliedThrough !== null) return null;
  const artifact = readCheckpointArtifact(state);
  return artifact ? { stateRevision, variableRevision, appliedThrough: entryId, state: artifact } : null;
}

type InlineEventInput = EventInput & Readonly<{ input: InlineArtifact }>;
type PreparedEventInput =
  | Exclude<ProtectedDelivery, { kind: "valid" }>
  | Readonly<{ kind: "valid"; input: InlineEventInput; claimField: string; eventIndexField: string }>;

/** Prepares record bytes and index fields only. Source ordering and financial validation belong to admission. */
export function prepareEventInput(
  expected: SourceBinding,
  actual: ActualDeliveryContext,
  raw: Uint8Array | null,
): PreparedEventInput {
  const decoded = decodeProtectedDelivery(expected, actual, raw);
  if (decoded.kind !== "valid") return decoded;
  const { delivery, identity, payloadDigest, input } = decoded;
  return {
    kind: "valid",
    input: {
      delivery,
      identity,
      payloadDigest,
      input: {
        kind: "inline",
        version: INPUT_ARTIFACT_VERSION,
        byteLength: input.byteLength,
        digest: input.digest,
        base64: input.bytes.toString("base64"),
      },
    },
    claimField: `claim:${delivery.entryId}`,
    eventIndexField: `event:${identity.eventId}`,
  };
}
