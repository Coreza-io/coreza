import { createHash } from "node:crypto";
import { types } from "node:util";
import { orderedProvenanceDigest } from "../../market-stream-service/ordered-source.cjs";
import {
  deriveEventIdentity,
  encodeIdentity,
  hasExactFields,
  isBoundedIdentityString,
  isStreamProvenance,
  isWellFormedUnicode,
  parseRedisEntryId,
  sameStreamProvenance,
} from "./eventIdentity";
import type { DeliveryLocator, EventIdentity, InvalidDelivery, Sha256Digest, SourceBinding } from "./eventLedger";
import {
  isJsonObject,
  isProtectedPayload,
  readProtectedEnvelope,
  resolveJsonLimits,
  type JsonValue,
  type ProtectedJsonLimits,
  type ProtectedPayload,
} from "./protectedJson";

export type ActualDeliveryContext = Readonly<{
  streamKey: string;
  consumerGroup: string;
  entryId: string;
  authority: SourceBinding["authority"];
}>;

export type ProtectedDelivery =
  | Readonly<{
      kind: "valid";
      delivery: DeliveryLocator;
      identity: EventIdentity;
      payload: ProtectedPayload;
      payloadDigest: Sha256Digest;
      input: Readonly<{ bytes: Buffer; byteLength: number; digest: Sha256Digest }>;
    }>
  | Readonly<{ kind: "invalid"; delivery: DeliveryLocator; reason: InvalidDelivery }>
  | Readonly<{ kind: "invalid_context" }>;

function sha256(bytes: Buffer | string): Sha256Digest {
  return createHash("sha256").update(bytes).digest("hex") as Sha256Digest;
}

function digestValidatedPayload(payload: ProtectedPayload): Sha256Digest {
  const chunks: string[] = [];
  function write(value: JsonValue, topLevel = false): void {
    if (Array.isArray(value)) {
      chunks.push("[");
      value.forEach((element, index) => {
        if (index > 0) chunks.push(",");
        write(element);
      });
      chunks.push("]");
    } else if (isJsonObject(value)) {
      chunks.push("{");
      const keys = Object.keys(value).filter((key) => !topLevel || key !== "_timing").sort();
      keys.forEach((key, index) => {
        if (index > 0) chunks.push(",");
        chunks.push(JSON.stringify(key), ":");
        write(value[key]);
      });
      chunks.push("}");
    } else {
      chunks.push(JSON.stringify(value));
    }
  }
  write(payload, true);
  return sha256(chunks.join(""));
}

/** Validate object input without invoking getters, toJSON hooks or proxy traps. */
function isBoundedJsonObjectInput(value: unknown, limits: ReturnType<typeof resolveJsonLimits>): value is JsonValue {
  const ancestors = new Set<object>();
  let remainingBytes = limits.maxBytes;
  let nodes = 0;

  function spend(bytes: number): boolean {
    remainingBytes -= bytes;
    return remainingBytes >= 0;
  }

  function checkString(text: string): boolean {
    return text.length <= limits.maxStringBytes && isWellFormedUnicode(text)
      && Buffer.byteLength(text, "utf8") <= limits.maxStringBytes
      && spend(Buffer.byteLength(JSON.stringify(text), "utf8"));
  }

  function checkMember(object: object, key: string, depth: number): boolean {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    return descriptor?.enumerable === true && "value" in descriptor && check(descriptor.value, depth);
  }

  function checkArray(array: unknown[], depth: number): boolean {
    const { length } = array;
    if (Object.getPrototypeOf(array) !== Array.prototype || length > limits.maxNodes
      || Reflect.ownKeys(array).length !== length + 1 || !spend(2 + Math.max(0, length - 1))) return false;
    for (let index = 0; index < length; index++) {
      if (!checkMember(array, String(index), depth)) return false;
    }
    return true;
  }

  function checkObject(object: object, depth: number): boolean {
    const prototype: unknown = Object.getPrototypeOf(object);
    if (prototype !== Object.prototype && prototype !== null) return false;
    const keys = Reflect.ownKeys(object);
    return keys.length <= limits.maxNodes && spend(2 + Math.max(0, keys.length - 1))
      && keys.every((key) => typeof key === "string" && checkString(key) && spend(1) && checkMember(object, key, depth));
  }

  function check(candidate: unknown, depth: number): boolean {
    if (depth > limits.maxDepth || ++nodes > limits.maxNodes) return false;
    if (candidate === null) return spend(4);
    if (typeof candidate === "boolean") return spend(candidate ? 4 : 5);
    if (typeof candidate === "string") return checkString(candidate);
    if (typeof candidate === "number") {
      return Number.isFinite(candidate) && (!Number.isInteger(candidate) || Number.isSafeInteger(candidate))
        && spend(JSON.stringify(candidate).length);
    }
    if (typeof candidate !== "object" || types.isProxy(candidate) || ancestors.has(candidate)) return false;
    ancestors.add(candidate);
    const valid = Array.isArray(candidate) ? checkArray(candidate, depth + 1) : checkObject(candidate, depth + 1);
    ancestors.delete(candidate);
    return valid;
  }

  return check(value, 1);
}

export function digestSemanticPayload(payload: unknown, overrides?: ProtectedJsonLimits): Sha256Digest | null {
  if (!isBoundedJsonObjectInput(payload, resolveJsonLimits(overrides)) || !isProtectedPayload(payload)) return null;
  return digestValidatedPayload(payload);
}

const AUTHORITY_FIELDS = ["epoch", "database"] as const;
const SOURCE_FIELDS = ["provenance", "authority"] as const;

function isAuthority(value: unknown): value is SourceBinding["authority"] {
  return hasExactFields(value, AUTHORITY_FIELDS) && isBoundedIdentityString(value.epoch)
    && typeof value.database === "number" && Number.isSafeInteger(value.database)
    && value.database >= 0 && !Object.is(value.database, -0);
}

export function isSourceBinding(value: unknown): value is SourceBinding {
  return hasExactFields(value, SOURCE_FIELDS) && isStreamProvenance(value.provenance) && isAuthority(value.authority);
}

export function sameSourceBinding(left: SourceBinding, right: SourceBinding): boolean {
  return left.authority.epoch === right.authority.epoch && left.authority.database === right.authority.database
    && sameStreamProvenance(left.provenance, right.provenance);
}

/** The reporting marker and immutable FULL artifact bind the same exact authority. */
export function protectedHistorySourceDigest({ provenance, authority }: SourceBinding): string {
  const binding = encodeIdentity("coreza.live.history-source", [orderedProvenanceDigest(provenance), authority.epoch, authority.database]);
  return sha256(binding);
}

/** Canonical SQL claim arguments and the corresponding independent journal evidence. */
export function protectedHistoryClaimArguments(source: SourceBinding) {
  const { tenantId, workflowId, reportingActivationId, workflowVersionId, graphRevision } = source.provenance.activation;
  return { p_user_id: tenantId, p_workflow_id: workflowId, p_activation_id: reportingActivationId,
    p_version_id: workflowVersionId, p_source_digest: protectedHistorySourceDigest(source), p_expected_revision: Number(graphRevision) };
}

export function copySourceBinding({ provenance, authority }: SourceBinding): SourceBinding {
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

/** The caller supplies trusted registration and actual read context, separately from the event field. */
export function decodeProtectedDelivery(
  expected: SourceBinding,
  actual: ActualDeliveryContext,
  raw: Uint8Array | null,
  overrides?: ProtectedJsonLimits,
): ProtectedDelivery {
  const entryId = parseRedisEntryId(actual?.entryId);
  if (!isSourceBinding(expected) || !entryId
    || !isAuthority(actual.authority) || actual.authority.epoch !== expected.authority.epoch
    || actual.authority.database !== expected.authority.database || actual.streamKey !== expected.provenance.streamKey
    || actual.consumerGroup !== expected.provenance.consumerGroup) return { kind: "invalid_context" };

  const delivery: DeliveryLocator = { source: copySourceBinding(expected), entryId };
  const invalid = (reason: InvalidDelivery): ProtectedDelivery => ({ kind: "invalid", delivery, reason });
  if (raw === null) return invalid("missing_payload");
  const result = readProtectedEnvelope(raw, overrides);
  if (result.kind === "malformed") return invalid("malformed_payload");
  if (result.kind === "unsupported") return invalid("unsupported_envelope");
  if (result.kind !== "valid" || !sameStreamProvenance(delivery.source.provenance, result.envelope.provenance)) {
    return invalid("provenance_mismatch");
  }
  const { payload } = result.envelope;
  const { bytes } = result;
  return {
    kind: "valid",
    delivery,
    identity: deriveEventIdentity(delivery.source.provenance, entryId),
    payload,
    payloadDigest: digestValidatedPayload(payload),
    input: { bytes, byteLength: bytes.length, digest: sha256(bytes) },
  };
}
