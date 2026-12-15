// Keep this wire validation in sync with market-stream-service/src/live/protectedJson.ts.
import { TextDecoder, types } from "node:util";
import { hasExactFields, isStreamProvenance, isWellFormedUnicode } from "./eventIdentity";
import type { LiveSourceEnvelope } from "./eventLedger";

export type JsonValue = null | boolean | number | string | JsonObject | readonly JsonValue[];
export interface JsonObject {
  readonly [key: string]: JsonValue;
}

export type ProtectedPayload = JsonObject & Readonly<{ data: JsonObject; _timing?: JsonObject }>;

type JsonLimits = Readonly<{
  maxBytes: number;
  maxDepth: number;
  maxNodes: number;
  maxStringBytes: number;
}>;
export type ProtectedJsonLimits = Partial<JsonLimits>;

const DEFAULT_LIMITS: JsonLimits = Object.freeze({
  maxBytes: 1024 * 1024,
  maxDepth: 32,
  maxNodes: 20_000,
  maxStringBytes: 64 * 1024,
});

const EXACT_ID_FIELDS = new Set([
  "accountId", "brokerAccountHash", "securityId", "orderId", "clientOrderId", "executionId", "algoId", "clientAlgoId",
  "engineOrderId", "aggregateTradeId", "firstTradeId", "lastTradeId",
]);
const HEX_QUAD = /^[0-9a-fA-F]{4}$/;
const MAX_NUMBER_LENGTH = 128;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const getByteLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), "byteLength")!.get!;

export function resolveJsonLimits(overrides?: ProtectedJsonLimits): JsonLimits {
  if (!overrides) return DEFAULT_LIMITS;
  const limits = { ...DEFAULT_LIMITS, ...overrides };
  for (const key of Object.keys(DEFAULT_LIMITS) as (keyof JsonLimits)[]) {
    const value = limits[key];
    if (!Number.isSafeInteger(value) || value < 1 || value > DEFAULT_LIMITS[key]) {
      throw new RangeError("Invalid protected JSON limits");
    }
  }
  return limits;
}

export function isJsonObject(value: JsonValue): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validSemanticField(key: string, value: JsonValue): boolean {
  if (EXACT_ID_FIELDS.has(key)) return typeof value === "string" && value.length > 0;
  if (key === "_seq") return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  return validSemanticValues(value);
}

function validSemanticValues(value: JsonValue): boolean {
  if (Array.isArray(value)) return value.every(validSemanticValues);
  if (!isJsonObject(value)) return true;
  return Object.entries(value).every(([key, child]) => validSemanticField(key, child));
}

/** Applies payload-specific shape rules after validating the JSON tree. */
export function isProtectedPayload(value: JsonValue): value is ProtectedPayload {
  return isJsonObject(value) && Object.prototype.hasOwnProperty.call(value, "data") && isJsonObject(value.data)
    && (!Object.prototype.hasOwnProperty.call(value, "_timing") || isJsonObject(value._timing))
    && Object.entries(value).every(([key, child]) => key === "_timing" || validSemanticField(key, child));
}

function isSupportedNumber(match: RegExpExecArray): boolean {
  const [token, whole, fraction = "", exponent = "0"] = match;
  if (token.length > MAX_NUMBER_LENGTH) return false;
  const number = Number(token);
  if (!Number.isFinite(number)) return false;

  const digits = whole + fraction;
  if (number === 0) return !/[1-9]/.test(digits); // Includes -0, which canonicalizes to 0.
  if (!Number.isInteger(number)) return true;
  if (!Number.isSafeInteger(number)) return false;

  // A token that rounded onto an integer must have been that exact integer.
  const trailingZeros = digits.length - digits.replace(/0+$/, "").length;
  return fraction.length - Number(exponent) <= trailingZeros;
}

/**
 * Check resource use, numeric tokens and decoded keys before handing the text to JSON.parse.
 * No objects are constructed during this pass.
 */
function checkJson(text: string, limits: JsonLimits): void {
  const numberToken = /-?(0|[1-9][0-9]*)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?/y;
  let offset = 0;
  let nodes = 0;

  function invalid(): never {
    throw new SyntaxError("Invalid protected JSON");
  }

  function skipWhitespace(): void {
    while (true) {
      const code = text.charCodeAt(offset);
      if (code !== 0x20 && code !== 0x0a && code !== 0x0d && code !== 0x09) return;
      offset++;
    }
  }

  function consume(token: string): boolean {
    if (!text.startsWith(token, offset)) return false;
    offset += token.length;
    return true;
  }

  function readString(): string {
    const start = offset++;
    let escaped = false;
    while (offset < text.length && offset - start <= limits.maxStringBytes * 6 + 1) {
      const char = text[offset++];
      if (char === '"') {
        const value: string = escaped ? JSON.parse(text.slice(start, offset)) : text.slice(start + 1, offset - 1);
        if (!isWellFormedUnicode(value) || Buffer.byteLength(value, "utf8") > limits.maxStringBytes) return invalid();
        return value;
      }
      if (char < " ") return invalid();
      if (char === "\\") {
        escaped = true;
        const escape = text[offset++];
        if (escape === "u") {
          if (!HEX_QUAD.test(text.slice(offset, offset + 4))) return invalid();
          offset += 4;
        } else if (escape === undefined || !'"\\/bfnrt'.includes(escape)) {
          return invalid();
        }
      }
    }
    return invalid();
  }

  function readContainer(depth: number, object: boolean): void {
    const close = object ? "}" : "]";
    const keys = object ? new Set<string>() : null;
    skipWhitespace();
    if (consume(close)) return;
    do {
      skipWhitespace();
      if (keys) {
        if (text[offset] !== '"') return invalid();
        const key = readString();
        if (keys.has(key)) return invalid();
        keys.add(key);
        skipWhitespace();
        if (!consume(":")) return invalid();
      }
      readValue(depth + 1);
      skipWhitespace();
      if (consume(close)) return;
    } while (consume(","));
    return invalid();
  }

  function readValue(depth: number): void {
    if (depth > limits.maxDepth || ++nodes > limits.maxNodes) return invalid();
    skipWhitespace();
    if (consume("{")) return readContainer(depth, true);
    if (consume("[")) return readContainer(depth, false);
    if (text[offset] === '"') {
      readString();
      return;
    }
    if (consume("null") || consume("true") || consume("false")) return;
    numberToken.lastIndex = offset;
    const number = numberToken.exec(text);
    if (!number || !isSupportedNumber(number)) return invalid();
    offset = numberToken.lastIndex;
  }

  readValue(1);
  skipWhitespace();
  if (offset !== text.length) invalid();
}

type EnvelopeRead =
  | Readonly<{ kind: "valid"; envelope: LiveSourceEnvelope<ProtectedPayload>; bytes: Buffer }>
  | Readonly<{ kind: "malformed" | "unsupported" | "invalid_provenance" }>;

const ENVELOPE_FIELDS = ["version", "provenance", "payload"] as const;

export function readProtectedJson(raw: Uint8Array, overrides?: ProtectedJsonLimits): { value: JsonValue; bytes: Buffer } | null {
  const limits = resolveJsonLimits(overrides);
  if (!types.isUint8Array(raw)) return null;
  const length: number = getByteLength.call(raw);
  if (length === 0 || length > limits.maxBytes) return null;
  try {
    // Native typed-array length and copying use the actual bytes of the supplied view.
    const bytes = Buffer.alloc(length);
    bytes.set(raw);
    if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return null;
    const text = decoder.decode(bytes);
    checkJson(text, limits);
    const value: JsonValue = JSON.parse(text);
    return { value, bytes };
  } catch {
    return null;
  }
}

export function readProtectedEnvelope(raw: Uint8Array, overrides?: ProtectedJsonLimits): EnvelopeRead {
  const record = readProtectedJson(raw, overrides);
  if (!record) return { kind: "malformed" };
  const { value, bytes } = record;
  if (!isJsonObject(value)) return { kind: "unsupported" };
  const { version, provenance, payload } = value;
  if (!hasExactFields(value, ENVELOPE_FIELDS) || version !== 1) return { kind: "unsupported" };
  if (!isStreamProvenance(provenance)) return { kind: "invalid_provenance" };
  if (!isProtectedPayload(payload)) return { kind: "malformed" };
  return { kind: "valid", envelope: { version, provenance, payload }, bytes };
}
