import { createHash } from "node:crypto";
import { deriveActionIdentity } from "../../src/live/actionIdentity";
import {
  compareRedisEntryIds, deriveEventIdentity, encodeEventIdentity, encodeIdentity, isStreamProvenance, parseRedisEntryId,
} from "../../src/live/eventIdentity";
import { decodeProtectedDelivery, digestSemanticPayload } from "../../src/live/protectedDelivery";

// Known answers from independent Python struct, hashlib and uuid implementations.
const provenance = {
  activation: {
    tenantId: "11111111-1111-4111-8111-111111111111",
    workflowId: "22222222-2222-4222-8222-222222222222",
    reportingActivationId: "33333333-3333-4333-8333-333333333333",
    workflowVersionId: "44444444-4444-4444-8444-444444444444",
    graphRevision: "0007:revision",
  },
  generation: "55555555-5555-4555-8555-555555555555",
  streamKey: "strategy:日|🚀",
  consumerGroup: "strategy-group:fixture",
};
const streamId = "9007199254740993-18446744073709551615";
const expectedIdentity = {
  version: 1,
  eventId: "e5f2527c20547997250b4d6a357497d4ff2bb094047c559327d8283b94c34226",
  runId: "1648750e-2a1a-57f9-ac2c-56cbd0843a31",
};
const expectedPreimage = [
  "0100000011636f72657a612e6c6976652e6576656e74020000000131",
  "010000002431313131313131312d313131312d343131312d383131312d313131313131313131313131",
  "010000002432323232323232322d323232322d343232322d383232322d323232323232323232323232",
  "010000002433333333333333332d333333332d343333332d383333332d333333333333333333333333",
  "010000002435353535353535352d353535352d343535352d383535352d353535353535353535353535",
  "010000001173747261746567793ae697a57cf09f9a80",
  "0100000025393030373139393235343734303939332d3138343436373434303733373039353531363135",
].join("");
const payload = {
  data: {
    price: 1.25, t: 1720000000000, orderId: "18446744073709551615", nested: { _timing: [2, 1] }, _seq: 7,
  },
};

function envelope(value: unknown = payload, assertion = provenance): Buffer {
  return Buffer.from(JSON.stringify({ version: 1, provenance: assertion, payload: value }));
}

function envelopeWithData(json: string): Buffer {
  return Buffer.from(`{"version":1,"provenance":${JSON.stringify(provenance)},"payload":{"data":${json}}}`);
}

const invalidData = [
  '{"key":1,"\\u006bey":2}',
  '{"value":"\\ud800"}',
  '{"value":9007199254740992}',
  '{"value":9.007199254740992e15}',
  '{"_seq":1.00000000000000001}',
  '{"_seq":0.5}',
  '{"value":1e-500}',
  '{"value":1e500}',
  '{"orderId":123}',
  '[]',
];

function requireEntryId(value: string) {
  const entryId = parseRedisEntryId(value);
  if (!entryId) throw new Error("Invalid fixture entry ID");
  return entryId;
}

function requireProvenance(value: unknown) {
  if (!isStreamProvenance(value)) throw new Error("Invalid fixture provenance");
  return value;
}

test("matches the independent v1 framing, event hash and UUIDv5 known answers", () => {
  const source = requireProvenance(provenance);
  const entryId = requireEntryId(streamId);
  expect(encodeEventIdentity(source, entryId).toString("hex")).toBe(expectedPreimage);
  expect(deriveEventIdentity(source, entryId)).toEqual(expectedIdentity);
});

test("compares both Redis entry components without Number rounding", () => {
  const id = requireEntryId(streamId);
  expect(compareRedisEntryIds(requireEntryId("9007199254740992-18446744073709551615"), id)).toBe(-1);
  expect(compareRedisEntryIds(requireEntryId("9007199254740993-18446744073709551614"), id)).toBe(-1);
  expect(compareRedisEntryIds(id, id)).toBe(0);
});

test.each(["0-0", "01-1", "1-00", "1--1", "+1-0", "1-0\n", "1-*", "18446744073709551616-0", "1-18446744073709551616"])(
  "rejects non-deliverable Redis ID %j", (id) => expect(parseRedisEntryId(id)).toBeNull(),
);

test("keeps graph and group as guards while separating different sources and entries", () => {
  const entryId = requireEntryId(streamId);
  const withRevision = requireProvenance({
    ...provenance, activation: { ...provenance.activation, graphRevision: "changed" }, consumerGroup: "other",
  });
  expect(deriveEventIdentity(withRevision, entryId)).toEqual(expectedIdentity);
  const newKeys = [
    { ...provenance, generation: "66666666-6666-4666-8666-666666666666" },
    { ...provenance, streamKey: "strategy:日🚀|" },
    { ...provenance, activation: { ...provenance.activation, tenantId: provenance.activation.workflowId } },
    { ...provenance, activation: { ...provenance.activation, workflowId: provenance.activation.tenantId } },
    { ...provenance, activation: { ...provenance.activation, reportingActivationId: provenance.generation } },
  ];
  for (const key of newKeys) {
    expect(deriveEventIdentity(requireProvenance(key), entryId).eventId).not.toBe(expectedIdentity.eventId);
  }
  expect(deriveEventIdentity(requireProvenance(provenance), requireEntryId("9007199254740993-0")).eventId)
    .not.toBe(expectedIdentity.eventId);
  expect(isStreamProvenance({ ...provenance, streamKey: "\ud800" })).toBe(false);
});

test("revalidates provenance at encoding and rejects lossy field representations", () => {
  const source = { ...provenance, activation: { ...provenance.activation } };
  const validated = requireProvenance(source);
  source.activation.workflowVersionId = "invalid";
  expect(() => encodeEventIdentity(validated, requireEntryId(streamId))).toThrow(TypeError);
  expect(() => encodeIdentity("coreza.live.event", ["\ud800"])).toThrow(TypeError);
  expect(() => encodeIdentity("coreza.live.event", [1.5])).toThrow(TypeError);
});

test("bounds identity lists, frame counts and total bytes", () => {
  type Field = string | number | readonly Field[];
  const cyclic: Field[] = [];
  cyclic.push(cyclic);
  const oversized = Array.from({ length: 64 }, () => ["x".repeat(1024), "y".repeat(1024)]);
  const tooManyFrames = Array.from({ length: 64 }, () => [0, 1, 2, 3]);
  for (const field of [cyclic, [[["x"]]], Array(65).fill("x"), oversized, tooManyFrames]) {
    expect(() => encodeIdentity("coreza.live.fixture", [field])).toThrow();
  }
  expect(() => encodeIdentity("coreza.live.fixture", Array(65).fill("x"))).toThrow();

  const fullPath = Array.from({ length: 64 }, () => ["x".repeat(1024), Number.MAX_SAFE_INTEGER]);
  expect(encodeIdentity("coreza.live.action", [
    expectedIdentity.eventId, "x".repeat(1024), fullPath, Number.MAX_SAFE_INTEGER,
  ])).toHaveLength(68673);
});

test("rejects sparse arrays, extra fields and accessors without invoking them", () => {
  const getter = jest.fn(() => "x");
  const accessor = Object.defineProperty(["x"], "0", { get: getter });
  const trap = jest.fn(() => Array.prototype);
  const proxy = new Proxy(["x"], { getPrototypeOf: trap });
  for (const list of [Array<string>(1), Object.assign(["x"], { extra: true }), accessor, proxy]) {
    expect(() => encodeIdentity("coreza.live.fixture", [list])).toThrow(TypeError);
  }
  expect(getter).not.toHaveBeenCalled();
  expect(trap).not.toHaveBeenCalled();
});

const authority = { epoch: "storage:1", database: 2 };
const expected = { authority, provenance };
const actual = { authority, entryId: streamId, streamKey: provenance.streamKey, consumerGroup: provenance.consumerGroup };
const expectedDigest = "da37e662d4a6a5490a930f032b2e5ed9e9506801f9e9f04f861096a7d0d33153";

test("returns exact defensive bytes and separate semantic digest from a trusted delivery", () => {
  const raw = envelope();
  const exact = Buffer.from(raw);
  const result = decodeProtectedDelivery(expected, actual, raw);
  if (result.kind !== "valid") throw new Error("Expected valid delivery fixture");
  raw.fill(0);
  expect(result.delivery).toEqual({ source: expected, entryId: streamId });
  expect(result.identity).toEqual(expectedIdentity);
  expect(result.input).toEqual({
    bytes: exact, byteLength: exact.length, digest: createHash("sha256").update(exact).digest("hex"),
  });
  expect(result.payloadDigest).toBe(expectedDigest);

  const reordered = envelopeWithData(
    '{"_seq":7,"nested":{"_timing":[2,1]},"orderId":"18446744073709551615","t":1720000000000,"price":12.5e-1}',
  );
  const variant = decodeProtectedDelivery(expected, actual, reordered);
  expect(variant).toMatchObject({ kind: "valid", identity: expectedIdentity, payloadDigest: expectedDigest });
  if (variant.kind === "valid") expect(variant.input.digest).not.toBe(result.input.digest);
  expect(decodeProtectedDelivery(expected, actual, envelope({ ...payload, _timing: { clock: 9 } })))
    .toMatchObject({ kind: "valid", payloadDigest: expectedDigest });
});

test("takes the exact typed-array view and enforces its real byte limit", () => {
  const original = envelope();
  const wrapped = Buffer.concat([Buffer.from([1]), original, Buffer.from([2])]);
  const raw = new Uint8Array(wrapped.buffer, wrapped.byteOffset + 1, original.length);
  const valueOf = jest.fn(() => Buffer.from("substitute"));
  Object.defineProperties(raw, { byteLength: { value: 1 }, length: { value: 1 }, valueOf: { value: valueOf } });
  expect(decodeProtectedDelivery(expected, actual, raw, { maxBytes: original.length - 1 }))
    .toMatchObject({ kind: "invalid", reason: "malformed_payload" });
  expect(decodeProtectedDelivery(expected, actual, raw))
    .toMatchObject({ kind: "valid", input: { bytes: original, byteLength: original.length } });
  expect(valueOf).not.toHaveBeenCalled();
});

test("preserves sequence, timestamp, number types and nested timing as semantic fields", () => {
  expect(digestSemanticPayload(payload)).toBe(expectedDigest);
  const variants = [
    { ...payload.data, _seq: 8 },
    { ...payload.data, t: 1720000000001 },
    { ...payload.data, price: "1.25" },
    { ...payload.data, nested: { _timing: [1, 2] } },
  ];
  for (const data of variants) expect(digestSemanticPayload({ data })).not.toBe(expectedDigest);
  expect(digestSemanticPayload({ data: { n: -0 } })).toBe(digestSemanticPayload({ data: { n: 0 } }));
});

test("validates the trusted context before classifying missing and untrusted input", () => {
  const wrongContext = [
    { ...actual, authority: { ...authority, database: 3 } },
    { ...actual, authority: { ...authority, epoch: "storage:2" } },
    { ...actual, streamKey: "other" },
    { ...actual, consumerGroup: "other" },
    { ...actual, entryId: "0-0" },
  ];
  for (const context of wrongContext) {
    expect(decodeProtectedDelivery(expected, context, null)).toEqual({ kind: "invalid_context" });
  }
  expect(decodeProtectedDelivery(expected, actual, null))
    .toMatchObject({ kind: "invalid", delivery: { entryId: streamId }, reason: "missing_payload" });
  for (const assertion of [
    { ...provenance, generation: "66666666-6666-4666-8666-666666666666" },
    { ...provenance, activation: { ...provenance.activation, graphRevision: "different" } },
    { ...provenance, activation: { ...provenance.activation, tenantId: provenance.activation.workflowId } },
  ]) {
    expect(decodeProtectedDelivery(expected, actual, envelope(payload, assertion)))
      .toMatchObject({ kind: "invalid", reason: "provenance_mismatch" });
  }
  for (const raw of [
    Buffer.from(JSON.stringify(payload)),
    Buffer.from(JSON.stringify({ version: 2, provenance, payload })),
    Buffer.from(JSON.stringify({ version: 1, provenance, payload, extra: true })),
  ]) {
    expect(decodeProtectedDelivery(expected, actual, raw))
      .toMatchObject({ kind: "invalid", reason: "unsupported_envelope" });
  }
});

test.each(invalidData)("rejects malformed payload data %s", (json) => {
  expect(decodeProtectedDelivery(expected, actual, envelopeWithData(json)))
    .toMatchObject({ kind: "invalid", reason: "malformed_payload" });
});

test("requires exact identifier strings throughout the semantic payload", () => {
  for (const value of [{ data: {}, orderId: 42 }, { data: {}, metadata: { brokerAccountHash: 42 } }]) {
    expect(decodeProtectedDelivery(expected, actual, envelope(value)))
      .toMatchObject({ kind: "invalid", reason: "malformed_payload" });
    expect(digestSemanticPayload(value)).toBeNull();
  }
});

test("rejects UTF-8, BOM and resource violations, including in excluded timing", () => {
  const raw = envelope();
  for (const value of [Buffer.from([0xc0, 0xaf]), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), raw])]) {
    expect(decodeProtectedDelivery(expected, actual, value)).toMatchObject({ kind: "invalid" });
  }
  expect(decodeProtectedDelivery(expected, actual, raw, { maxBytes: raw.length - 1 }))
    .toMatchObject({ kind: "invalid" });
  const deepTiming = envelope({ data: {}, _timing: { events: [{ a: { b: 1 } }] } });
  expect(decodeProtectedDelivery(expected, actual, deepTiming, { maxDepth: 5 }))
    .toMatchObject({ kind: "invalid" });
});

test("rejects unsafe object input without invoking getters", () => {
  const read = jest.fn(() => 1);
  const accessor = Object.defineProperty({}, "secret", { get: read, enumerable: true });
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  for (const data of [accessor, cyclic, { values: Array(2) }, { date: new Date(0) }, { number: Infinity }]) {
    expect(digestSemanticPayload({ data })).toBeNull();
  }
  expect(digestSemanticPayload({ data: {}, _timing: accessor })).toBeNull();
  expect(read).not.toHaveBeenCalled();
});

test("matches the action vector and separates intentional invocation paths and effect slots", () => {
  const { eventId } = deriveEventIdentity(requireProvenance(provenance), requireEntryId(streamId));
  const action = { eventId, nodeId: "trade|🚀", invocationPath: [{ nodeId: "loop", ordinal: 0 }, { nodeId: "loop", ordinal: 3 }], effectSlot: 2 };
  const knownId = "ef7e082beaf91eee2d4dc33d22866473cc98b10407a0fa523f2d459216cae31a";
  expect(deriveActionIdentity(action).actionId).toBe(knownId);
  expect(deriveActionIdentity({ ...action, effectSlot: 3 }).actionId).not.toBe(knownId);
  expect(deriveActionIdentity({ ...action, invocationPath: [...action.invocationPath].reverse() }).actionId).not.toBe(knownId);
  expect(() => deriveActionIdentity({ ...action, effectSlot: Number.MAX_SAFE_INTEGER + 1 })).toThrow(TypeError);
  const fullPath = Array.from({ length: 64 }, () => ({ nodeId: "x".repeat(1024), ordinal: Number.MAX_SAFE_INTEGER }));
  expect(deriveActionIdentity({ ...action, invocationPath: fullPath }).invocationPath).toHaveLength(64);
  expect(() => deriveActionIdentity({ ...action, invocationPath: [...fullPath, fullPath[0]] })).toThrow(TypeError);
});
