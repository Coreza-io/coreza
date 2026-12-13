import {
  compareRedisEntryIds, deriveEventIdentity, encodeEventIdentity, encodeIdentity, isStreamProvenance, parseRedisEntryId,
} from "../src/live/eventIdentity";
import { validateProtectedEnvelope } from "../src/live/eventWire";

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

test("validates its exact encoded payload against its own registration", () => {
  expect(validateProtectedEnvelope(provenance, envelope())).toBe(true);
  expect(validateProtectedEnvelope(provenance, envelope({ ...payload, _timing: { clock: 9 } }))).toBe(true);
  expect(validateProtectedEnvelope({ ...provenance, consumerGroup: "other" }, envelope())).toBe(false);
  expect(validateProtectedEnvelope({ ...provenance, streamKey: "\ud800" }, envelope())).toBe(false);
});

test.each(invalidData)("rejects malformed encoded data %s", (json) => {
  expect(validateProtectedEnvelope(provenance, envelopeWithData(json))).toBe(false);
});

test("requires exact identifier strings throughout the semantic payload", () => {
  expect(validateProtectedEnvelope(provenance, envelope({ data: {}, orderId: 42 }))).toBe(false);
  expect(validateProtectedEnvelope(provenance, envelope({ data: {}, metadata: { brokerAccountHash: 42 } }))).toBe(false);
});

test("uses the exact typed-array view and its real byte length", () => {
  const original = envelope();
  const wrapped = Buffer.concat([Buffer.from([1]), original, Buffer.from([2])]);
  const raw = new Uint8Array(wrapped.buffer, wrapped.byteOffset + 1, original.length);
  const valueOf = jest.fn(() => Buffer.from("substitute"));
  Object.defineProperties(raw, { byteLength: { value: 1 }, length: { value: 1 }, valueOf: { value: valueOf } });
  expect(validateProtectedEnvelope(provenance, raw, { maxBytes: original.length - 1 })).toBe(false);
  expect(validateProtectedEnvelope(provenance, raw)).toBe(true);
  expect(valueOf).not.toHaveBeenCalled();
});

test("rejects BOM, malformed UTF-8 and an oversized or over-deep event field", () => {
  const raw = envelope();
  expect(validateProtectedEnvelope(provenance, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), raw]))).toBe(false);
  expect(validateProtectedEnvelope(provenance, Buffer.from([0xc0, 0xaf]))).toBe(false);
  expect(validateProtectedEnvelope(provenance, raw, { maxBytes: raw.length - 1 })).toBe(false);
  expect(validateProtectedEnvelope(provenance, envelope({ data: {}, _timing: { a: { b: 1 } } }), { maxDepth: 4 }))
    .toBe(false);
});
