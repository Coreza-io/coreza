// Keep this codec in sync with market-stream-service/src/live/eventIdentity.ts.
import { createHash } from "node:crypto";
import { types } from "node:util";
import type { EventId, EventIdentity, RedisEntryId, RunId, StreamProvenance } from "./eventLedger";

const VERSION = 1;
const EVENT_DOMAIN = "coreza.live.event";
const RUN_NAMESPACE = Buffer.from("f9b5d34196175a43a4f94f2efc96b8e5", "hex");
const RUN_NAME_PREFIX = "coreza.live.run.v1/";
const MAX_FIELD_BYTES = 1024;
const MAX_LIST_ELEMENTS = 64;
const MAX_LIST_DEPTH = 2;
const MAX_IDENTITY_FRAMES = 256;
const MAX_IDENTITY_BYTES = 80 * 1024;
const UINT64_MAX = "18446744073709551615";
const ENTRY_ID = /^(0|[1-9]\d{0,19})-(0|[1-9]\d{0,19})$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ACTIVATION_UUID_FIELDS = ["tenantId", "workflowId", "reportingActivationId", "workflowVersionId"] as const;
const ACTIVATION_FIELDS = [...ACTIVATION_UUID_FIELDS, "graphRevision"] as const;
const PROVENANCE_FIELDS = ["activation", "streamKey", "generation", "consumerGroup"] as const;

export function isWellFormedUnicode(value: string): boolean {
  return !/[\uD800-\uDFFF]/u.test(value);
}

export function isBoundedIdentityString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_FIELD_BYTES
    && isWellFormedUnicode(value) && Buffer.byteLength(value, "utf8") <= MAX_FIELD_BYTES;
}

export function isIdentityOrdinal(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
}

export function isCanonicalUuid(value: unknown): value is string {
  return typeof value === "string" && value.length === 36 && UUID.test(value);
}

export function hasExactFields<Key extends string>(
  value: unknown,
  fields: readonly Key[],
): value is Record<Key, unknown> {
  return value !== null && typeof value === "object" && !types.isProxy(value) && Object.getPrototypeOf(value) === Object.prototype
    && Reflect.ownKeys(value).length === fields.length
    && fields.every((field) => {
      const descriptor = Object.getOwnPropertyDescriptor(value, field);
      return descriptor?.enumerable === true && "value" in descriptor;
    });
}

/** Validates the wire shape only. The caller still has to establish trusted registration. */
export function isStreamProvenance(provenance: unknown): provenance is StreamProvenance {
  if (!hasExactFields(provenance, PROVENANCE_FIELDS)) return false;
  const activation = provenance.activation;
  return hasExactFields(activation, ACTIVATION_FIELDS)
    && ACTIVATION_UUID_FIELDS.every((field) => isCanonicalUuid(activation[field]))
    && isBoundedIdentityString(activation.graphRevision)
    && isBoundedIdentityString(provenance.streamKey)
    && isCanonicalUuid(provenance.generation)
    && isBoundedIdentityString(provenance.consumerGroup);
}

export function sameStreamProvenance(left: StreamProvenance, right: StreamProvenance): boolean {
  return left.streamKey === right.streamKey && left.consumerGroup === right.consumerGroup
    && left.generation === right.generation && left.activation.graphRevision === right.activation.graphRevision
    && ACTIVATION_UUID_FIELDS.every((field) => left.activation[field] === right.activation[field]);
}

export function parseRedisEntryId(value: unknown): RedisEntryId | null {
  if (typeof value !== "string" || value.length > 41) return null;
  const parts = ENTRY_ID.exec(value);
  if (!parts || parts[0] !== value || value === "0-0") return null;
  const [, milliseconds, sequence] = parts;
  if ((milliseconds.length === 20 && milliseconds > UINT64_MAX)
    || (sequence.length === 20 && sequence > UINT64_MAX)) return null;
  return value as RedisEntryId;
}

function compareDecimal(left: string, right: string): number {
  if (left.length !== right.length) return left.length < right.length ? -1 : 1;
  return left === right ? 0 : left < right ? -1 : 1;
}

export function compareRedisEntryIds(left: RedisEntryId, right: RedisEntryId): number {
  const leftDash = left.indexOf("-");
  const rightDash = right.indexOf("-");
  return compareDecimal(left.slice(0, leftDash), right.slice(0, rightDash))
    || compareDecimal(left.slice(leftDash + 1), right.slice(rightDash + 1));
}

type IdentityField = string | number | readonly IdentityField[];

/** Reads a dense, bounded array without invoking element accessors or iterators. */
export function readIdentityList(value: unknown): unknown[] {
  if (types.isProxy(value) || !Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype
    || value.length > MAX_LIST_ELEMENTS || Reflect.ownKeys(value).length !== value.length + 1) {
    throw new TypeError("Invalid live identity list");
  }
  const fields: unknown[] = [];
  for (let index = 0; index < value.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, index);
    if (!descriptor?.enumerable || !("value" in descriptor)) throw new TypeError("Invalid live identity list element");
    fields.push(descriptor.value);
  }
  return fields;
}

/** Arrays encode a count followed by framed elements. */
export function encodeIdentity(domain: string, fields: readonly IdentityField[]): Buffer {
  if (typeof domain !== "string") throw new TypeError("Invalid live identity domain");
  const chunks: Buffer[] = [];
  let frameCount = 0;
  let byteLength = 0;

  function writeFrame(tag: number, length: number, payload?: Buffer): void {
    byteLength += 5 + (payload?.length ?? 0);
    if (++frameCount > MAX_IDENTITY_FRAMES || byteLength > MAX_IDENTITY_BYTES) {
      throw new RangeError("Live identity exceeds codec limits");
    }
    const header = Buffer.allocUnsafe(5);
    header[0] = tag;
    header.writeUInt32BE(length, 1);
    chunks.push(header);
    if (payload) chunks.push(payload);
  }

  function append(field: unknown, depth: number): void {
    if (typeof field === "string" || typeof field === "number") {
      if (typeof field === "string" ? !isBoundedIdentityString(field) : !isIdentityOrdinal(field)) {
        throw new TypeError("Invalid live identity field");
      }
      const bytes = Buffer.from(String(field), "utf8");
      writeFrame(typeof field === "string" ? 0x01 : 0x02, bytes.length, bytes);
      return;
    }
    if (depth >= MAX_LIST_DEPTH) throw new RangeError("Live identity exceeds list depth limit");
    const entries = readIdentityList(field);
    writeFrame(0x03, entries.length);
    for (const item of entries) append(item, depth + 1);
  }
  append(domain, 0);
  append(VERSION, 0);
  for (const field of readIdentityList(fields)) append(field, 0);
  return Buffer.concat(chunks, byteLength);
}

/** Use the validated provenance from trusted registration and the actual Redis entry ID. */
export function encodeEventIdentity(provenance: StreamProvenance, entryId: RedisEntryId): Buffer {
  if (!isStreamProvenance(provenance) || !parseRedisEntryId(entryId)) {
    throw new TypeError("Invalid live event identity");
  }
  const { activation, generation, streamKey } = provenance;
  return encodeIdentity(EVENT_DOMAIN, [
    activation.tenantId, activation.workflowId, activation.reportingActivationId, generation, streamKey, entryId,
  ]);
}

export function deriveEventIdentity(provenance: StreamProvenance, entryId: RedisEntryId): EventIdentity {
  const eventId = createHash("sha256").update(encodeEventIdentity(provenance, entryId)).digest("hex") as EventId;
  const uuid = createHash("sha1").update(RUN_NAMESPACE).update(RUN_NAME_PREFIX + eventId, "utf8").digest();
  uuid[6] = (uuid[6] & 0x0f) | 0x50;
  uuid[8] = (uuid[8] & 0x3f) | 0x80;
  const hex = uuid.toString("hex", 0, 16);
  const runId = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-") as RunId;
  return { version: VERSION, eventId, runId };
}
