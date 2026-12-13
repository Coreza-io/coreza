import { createHash } from "node:crypto";
import type {
  ActivationRevision, ActivationState, Checkpoint, Fence, PersistedRecoveryBlock, RedisEntryId, Sha256Digest,
} from "../../src/live/eventLedger";
import { isCanonicalUuid } from "../../src/live/eventIdentity";
import { isSourceBinding, sameSourceBinding } from "../../src/live/protectedDelivery";
import {
  activationRootKey, decodeActivationBootstrap, isDecodedActivationBootstrap, prepareActivationBootstrap,
  type BootstrapRegistrationEvidence, type NewActivationRegistration,
} from "../../src/live/redis/activationBootstrap";
import { decodeActivationState, encodeActivationState, incrementOwnershipCounter } from "../../src/live/redis/activationState";
import {
  MAX_CHECKPOINT_BYTES, prepareEventInput, readInlineCheckpoint, readInlineEventInput,
} from "../../src/live/redis/inlineRecords";

const activation = {
  tenantId: "11111111-1111-4111-8111-111111111111",
  workflowId: "22222222-2222-4222-8222-222222222222",
  reportingActivationId: "33333333-3333-4333-8333-333333333333",
  workflowVersionId: "44444444-4444-4444-8444-444444444444",
  graphRevision: "0007:revision",
};
const provenance = {
  activation, generation: "55555555-5555-4555-8555-555555555555", streamKey: "strategy:日|🚀", consumerGroup: "strategy-group:fixture",
};
const authority = { epoch: "storage:1", database: 2 };
const source = { provenance, authority };
const entryId = "9007199254740993-18446744073709551615";
const delivery = { entryId, streamKey: provenance.streamKey, consumerGroup: provenance.consumerGroup, authority };
const eventId = "e5f2527c20547997250b4d6a357497d4ff2bb094047c559327d8283b94c34226";
const runId = "1648750e-2a1a-57f9-ac2c-56cbd0843a31";

function digest(bytes: Buffer): Sha256Digest {
  return createHash("sha256").update(bytes).digest("hex") as Sha256Digest;
}

function checkpoint(bytes = Buffer.from("state")) {
  return {
    stateRevision: "state:1",
    variableRevision: "variables:1",
    appliedThrough: null,
    state: {
      kind: "inline" as const, version: "live-checkpoint/v1" as const,
      byteLength: bytes.length, digest: digest(bytes), base64: bytes.toString("base64"),
    },
  };
}

function checkpointBinding({ stateRevision, variableRevision, appliedThrough, state }: ReturnType<typeof checkpoint>) {
  const { version, byteLength, digest } = state;
  return { stateRevision, variableRevision, appliedThrough, state: { version, byteLength, digest } };
}

const evidence = { source, evidenceRef: "registration:fixture", initialCheckpoint: checkpointBinding(checkpoint()) };
const registration = { ...evidence, kind: "new_scope" as const };

function json(value: object): Buffer {
  return Buffer.from(JSON.stringify(value), "utf8");
}

function event(extra: object = {}, price = 1.25): Buffer {
  // Whitespace and insertion order are deliberately part of the retained raw input.
  return Buffer.from(JSON.stringify({ version: 1, provenance, payload: { ...extra, data: { price, _seq: 7 } } }, null, 1), "utf8");
}

function requireBootstrap(initial: Checkpoint = checkpoint(), binding = registration) {
  const prepared = prepareActivationBootstrap(binding, initial);
  if (!prepared) throw new Error("Expected valid bootstrap fixture");
  return prepared;
}

function requireEvent(raw: Buffer = event(), binding = source, context = delivery) {
  const prepared = prepareEventInput(binding, context, raw);
  if (prepared.kind !== "valid") throw new Error("Expected valid event fixture");
  return prepared;
}

const alternateUuid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const changedSources = [
  { ...source, authority: { ...authority, epoch: "storage:2" } },
  { ...source, authority: { ...authority, database: 3 } },
  { ...source, provenance: { ...provenance, consumerGroup: "other" } },
  { ...source, provenance: { ...provenance, generation: alternateUuid } },
  { ...source, provenance: { ...provenance, streamKey: "other" } },
  { ...source, provenance: { ...provenance, activation: { ...activation, graphRevision: "8" } } },
  { ...source, provenance: { ...provenance, activation: { ...activation, workflowVersionId: alternateUuid } } },
];

test("keys the activation by canonical tenant, workflow and reporting activation IDs", () => {
  const { tenantId, workflowId, reportingActivationId } = activation;
  const key = activationRootKey({ tenantId, workflowId, reportingActivationId });
  expect(key).toBe(`coreza:live:v1:activation:${tenantId}:${workflowId}:${reportingActivationId}`);
  for (const candidate of changedSources) {
    expect(isSourceBinding(candidate)).toBe(true);
    expect(sameSourceBinding(source, candidate)).toBe(false);
    expect(activationRootKey(candidate.provenance.activation)).toBe(key);
  }
  expect(sameSourceBinding(source, { provenance: { ...provenance, activation: { ...activation } }, authority: { ...authority } })).toBe(true);
  for (const field of ["tenantId", "workflowId", "reportingActivationId"] as const) {
    const changed = { ...activation, [field]: alternateUuid };
    expect(activationRootKey(changed)).not.toBe(key);
    expect(activationRootKey({ ...changed, [field]: alternateUuid.toUpperCase() })).toBeNull();
  }
  expect(isCanonicalUuid(`${alternateUuid}\n`)).toBe(false);
  expect(isSourceBinding({ ...source, authority: { ...authority, database: -0 } })).toBe(false);
});

test("round-trips an exact initial checkpoint without retaining caller object aliases", () => {
  const initial = checkpoint();
  const input = {
    ...registration, source: { authority: { ...authority }, provenance: { ...provenance, activation: { ...activation } } },
    initialCheckpoint: checkpointBinding(initial),
  };
  const prepared = requireBootstrap(initial, input);
  initial.state.base64 = "";
  input.source.provenance.activation.graphRevision = "changed";
  input.initialCheckpoint.state.digest = digest(Buffer.from("changed"));
  const expectedState = {
    source: {
      provenance: { activation, streamKey: provenance.streamKey, generation: provenance.generation, consumerGroup: provenance.consumerGroup },
      authority,
    },
    revision: "1", lifecycle: "ready", ownership: null, checkpoint: checkpoint(),
    progress: { admittedOrDisposedThrough: null, appliedThrough: null },
    oldestUnresolved: null, recoveryBlock: null,
  };
  const expectedRecord = { version: 1, registrationEvidenceRef: evidence.evidenceRef, state: expectedState };
  expect(prepared.record).toEqual(json(expectedRecord));
  const read = decodeActivationBootstrap(evidence, prepared.record);
  expect(read).toEqual(expectedRecord);
  expect(prepareActivationBootstrap({ ...registration, evidenceRef: "" }, checkpoint())).toBeNull();
  if (!read) throw new Error("Expected an immutable bootstrap");
  expect(encodeActivationState(read, read.state)).toEqual(json({
    version: 1, bootstrapEvidenceRef: evidence.evidenceRef, state: expectedState,
  }));
  expect(Reflect.set(read.state.checkpoint, "stateRevision", "changed")).toBe(false);
  expect(Reflect.set(read.state.checkpoint.state, "base64", "changed")).toBe(false);
  expect(Reflect.set(read.state.source.provenance.activation, "graphRevision", "changed")).toBe(false);
  expect(Reflect.set(read.state.source.authority, "epoch", "changed")).toBe(false);
  expect(Reflect.set(read.state.progress, "appliedThrough", entryId)).toBe(false);
});

test("rejects bootstrap binding, evidence and state substitutions", () => {
  const { record } = requireBootstrap();
  expect(decodeActivationBootstrap({ ...evidence, evidenceRef: "other" }, record)).toBeNull();
  for (const candidate of changedSources) {
    expect(decodeActivationBootstrap({ ...evidence, source: candidate }, record)).toBeNull();
  }
  const stored = decodeActivationBootstrap(evidence, record);
  if (!stored) throw new Error("Expected decoded bootstrap fixture");
  const initial = stored.state.checkpoint;
  const invalidStates = [
    { lifecycle: "running" }, { revision: "2" }, { ownership: { kind: "released", fence: "1" } },
    { progress: { admittedOrDisposedThrough: entryId, appliedThrough: null } },
    { oldestUnresolved: entryId }, { recoveryBlock: { reason: "source_gap" } },
    { checkpoint: { ...initial, state: { ...initial.state, base64: Buffer.from("other").toString("base64") } } },
  ];
  for (const state of invalidStates) {
    expect(decodeActivationBootstrap(evidence, json({ ...stored, state: { ...stored.state, ...state } }))).toBeNull();
  }
  const { registrationEvidenceRef, ...missing } = stored;
  expect(decodeActivationBootstrap(evidence, json(missing))).toBeNull();
  expect(decodeActivationBootstrap(evidence, json({ ...stored, registrationEvidenceRef: "" }))).toBeNull();
});

test("requires valid independent checkpoint metadata at both bootstrap boundaries", () => {
  const { record } = requireBootstrap();
  const binding = evidence.initialCheckpoint;
  const { source, evidenceRef } = evidence;
  const legacyEvidence = { source, evidenceRef };
  const legacyRegistration = { ...legacyEvidence, kind: "new_scope" };
  expect(decodeActivationBootstrap(legacyEvidence as BootstrapRegistrationEvidence, record)).toBeNull();
  expect(prepareActivationBootstrap(legacyRegistration as NewActivationRegistration, checkpoint())).toBeNull();
  const differentDigest = checkpointBinding(checkpoint(Buffer.from("other"))).state.digest;
  const invalid = [
    undefined,
    null,
    { ...binding, state: undefined },
    { ...binding, stateRevision: "" },
    { ...binding, stateRevision: "state:2" },
    { ...binding, variableRevision: "x".repeat(1025) },
    { ...binding, variableRevision: "variables:2" },
    { ...binding, appliedThrough: entryId },
    { ...binding, state: { ...binding.state, version: "live-checkpoint/v2" } },
    { ...binding, state: { ...binding.state, byteLength: 0 } },
    { ...binding, state: { ...binding.state, byteLength: 1.5 } },
    { ...binding, state: { ...binding.state, byteLength: MAX_CHECKPOINT_BYTES + 1 } },
    { ...binding, state: { ...binding.state, byteLength: binding.state.byteLength + 1 } },
    { ...binding, state: { ...binding.state, digest: binding.state.digest.toUpperCase() } },
    { ...binding, state: { ...binding.state, digest: differentDigest } },
  ];
  for (const initialCheckpoint of invalid) {
    expect(prepareActivationBootstrap({ ...registration, initialCheckpoint } as NewActivationRegistration, checkpoint())).toBeNull();
    expect(decodeActivationBootstrap({ ...evidence, initialCheckpoint } as BootstrapRegistrationEvidence, record)).toBeNull();
  }
});

test("rejects bootstrap evidence with unexpected fields, accessors, inherited fields or proxies", () => {
  const { record } = requireBootstrap();
  const binding = evidence.initialCheckpoint;
  const getter = jest.fn(() => binding.state.digest);
  const withGetter = { ...binding, state: Object.defineProperty({ ...binding.state }, "digest", { get: getter }) };
  const proxyTrap = jest.fn(() => Reflect.ownKeys(binding));
  const invalid = [
    { ...evidence, initialCheckpoint: { ...binding, extra: true } },
    { ...evidence, initialCheckpoint: { ...binding, state: { ...binding.state, base64: checkpoint().state.base64 } } },
    { ...evidence, initialCheckpoint: withGetter },
    { ...evidence, initialCheckpoint: Object.create(binding) },
    { ...evidence, initialCheckpoint: new Proxy(binding, { ownKeys: proxyTrap }) },
    { ...evidence, source: new Proxy(source, { ownKeys: proxyTrap }) },
  ];
  for (const candidate of invalid) {
    expect(prepareActivationBootstrap({ ...candidate, kind: "new_scope" }, checkpoint())).toBeNull();
    expect(decodeActivationBootstrap(candidate, record)).toBeNull();
  }
  expect(prepareActivationBootstrap(evidence as NewActivationRegistration, checkpoint())).toBeNull();
  expect(prepareActivationBootstrap({ ...registration, kind: "existing" } as unknown as NewActivationRegistration, checkpoint())).toBeNull();
  expect(decodeActivationBootstrap(registration, record)).toBeNull();
  expect(decodeActivationBootstrap(Object.create(evidence), record)).toBeNull();
  expect(decodeActivationBootstrap(new Proxy(evidence, { ownKeys: proxyTrap }), record)).toBeNull();
  expect(prepareActivationBootstrap(new Proxy(registration, { ownKeys: proxyTrap }), checkpoint())).toBeNull();
  expect(decodeActivationBootstrap(Object.defineProperty({ ...evidence }, "initialCheckpoint", { get: getter }), record)).toBeNull();
  const extra = { ...registration, extra: true };
  expect(prepareActivationBootstrap(extra, checkpoint())).toBeNull();
  expect(getter).not.toHaveBeenCalled();
  expect(proxyTrap).not.toHaveBeenCalled();
});

test("rejects valid substitute checkpoints approved under different evidence", () => {
  const initial = checkpoint();
  const substitutes = [
    checkpoint(Buffer.from("other")),
    { ...initial, stateRevision: "state:2" },
    { ...initial, variableRevision: "variables:2" },
  ];
  for (const substitute of substitutes) {
    const alternative = { ...evidence, initialCheckpoint: checkpointBinding(substitute) };
    const { record } = requireBootstrap(substitute, { ...alternative, kind: "new_scope" });
    expect(decodeActivationBootstrap(alternative, record)?.state.checkpoint).toEqual(substitute);
    expect(prepareActivationBootstrap(registration, substitute)).toBeNull();
    expect(decodeActivationBootstrap(evidence, record)).toBeNull();
  }
});

test("rejects bootstrap encoding changes and allows bounded JSON escapes at the byte limit", () => {
  const { record } = requireBootstrap();
  const invalidBytes = [
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), record]),
    Buffer.concat([Buffer.from([0xff]), record.subarray(1)]),
    Buffer.concat([record, Buffer.from(" ")]),
    Buffer.from(record.toString().replace('{"version":1,', '{"version":1,"version":1,')),
    Buffer.from(record.toString().replace('{"version":1,', '{ "version":1,')),
  ];
  for (const bytes of invalidBytes) expect(decodeActivationBootstrap(evidence, bytes)).toBeNull();

  const escaped = "\u0001".repeat(1024);
  const largeBinding = {
    ...evidence, evidenceRef: escaped,
    source: {
      authority: { ...authority, epoch: escaped },
      provenance: { ...provenance, streamKey: escaped, consumerGroup: escaped, activation: { ...activation, graphRevision: escaped } },
    },
  };
  const initial = { ...checkpoint(Buffer.alloc(MAX_CHECKPOINT_BYTES)), stateRevision: escaped, variableRevision: escaped };
  const largeEvidence = { ...largeBinding, initialCheckpoint: checkpointBinding(initial) };
  const large = requireBootstrap(initial, { ...largeEvidence, kind: "new_scope" });
  const limit = 4 * Math.ceil(MAX_CHECKPOINT_BYTES / 3) + 64 * 1024;
  expect(large.record.length).toBeGreaterThan(initial.state.base64.length + 7 * escaped.length);
  expect(large.record.length).toBeLessThanOrEqual(limit);
  expect(decodeActivationBootstrap(largeEvidence, large.record)?.state.checkpoint).toEqual(initial);
  expect(decodeActivationBootstrap(largeEvidence, Buffer.alloc(limit + 1))).toBeNull();
});

test("checks inline checkpoint versions, canonical bytes, digests, revisions and bounds", () => {
  const initial = checkpoint(Buffer.from("f"));
  expect(readInlineCheckpoint(initial)).toEqual(initial);
  expect(readInlineCheckpoint({ ...initial, appliedThrough: entryId })?.appliedThrough).toBe(entryId);
  const invalid = [
    { ...initial, state: { ...initial.state, version: "live-checkpoint/v2" } },
    { ...initial, state: { kind: "reference", ref: "other" } },
    { ...initial, state: { ...initial.state, byteLength: 2 } },
    { ...initial, state: { ...initial.state, digest: "0".repeat(64) } },
    { ...initial, state: { ...initial.state, base64: "Zh==" } },
    { ...initial, stateRevision: "" },
    { ...initial, variableRevision: "\ud800" },
    { ...initial, appliedThrough: "0-0" },
    checkpoint(Buffer.alloc(0)),
    checkpoint(Buffer.alloc(MAX_CHECKPOINT_BYTES + 1)),
  ];
  for (const value of invalid) expect(readInlineCheckpoint(value)).toBeNull();
  const applied = readInlineCheckpoint({ ...initial, appliedThrough: entryId });
  if (!applied) throw new Error("Expected valid checkpoint position");
  expect(prepareActivationBootstrap(registration, applied)).toBeNull();
});

test("retains exact input bytes and deterministic identity with independent index fields", () => {
  const raw = event();
  const original = Buffer.from(raw);
  const prepared = requireEvent(raw);
  raw.fill(0);
  expect(prepared.input.delivery).toEqual({ source, entryId });
  expect(prepared.input.identity).toEqual({ version: 1, eventId, runId });
  expect(prepared.input.input).toEqual({
    kind: "inline", version: "live-envelope/v1", byteLength: original.length, digest: digest(original),
    base64: original.toString("base64"),
  });
  expect(prepared.input.payloadDigest).toBe(digest(Buffer.from('{"data":{"_seq":7,"price":1.25}}')));
  expect(prepared.claimField).toBe(`claim:${entryId}`);
  expect(prepared.eventIndexField).toBe(`event:${eventId}`);
  expect(readInlineEventInput(source, { ...prepared, entryId }, prepared.record)).toEqual(prepared.input);
});

test("keeps each timing variant's original bytes and classifies invalid inputs", () => {
  const prepared = requireEvent();
  const withTiming = requireEvent(event({ _timing: { lag: 3 } }));
  const changed = requireEvent(event({}, 2));
  expect(withTiming.input.identity).toEqual(prepared.input.identity);
  expect(withTiming.input.payloadDigest).toBe(prepared.input.payloadDigest);
  expect(withTiming.input.input.digest).not.toBe(prepared.input.input.digest);
  expect(readInlineEventInput(source, { ...withTiming, entryId }, withTiming.record)).toEqual(withTiming.input);
  expect(changed.input.identity).toEqual(prepared.input.identity);
  expect(changed.input.payloadDigest).not.toBe(prepared.input.payloadDigest);
  expect(prepareEventInput(source, { ...delivery, consumerGroup: "wrong" }, Buffer.from("{}")))
    .toEqual({ kind: "invalid_context" });
  expect(prepareEventInput(source, delivery, Buffer.from("{"))).toEqual({
    kind: "invalid", delivery: { source, entryId }, reason: "malformed_payload",
  });
});

test("rejects source, delivery and index mismatches on readback", () => {
  const prepared = requireEvent();
  const fields = { ...prepared, entryId };
  const copiedSources = ["tenantId", "reportingActivationId"].map((field) => ({
    ...source, provenance: { ...provenance, activation: { ...activation, [field]: alternateUuid } },
  }));
  for (const candidate of [...changedSources, ...copiedSources]) {
    expect(readInlineEventInput(candidate, fields, prepared.record)).toBeNull();
  }
  expect(readInlineEventInput(source, { ...fields, claimField: "claim:wrong" }, prepared.record)).toBeNull();
  expect(readInlineEventInput(source, { ...fields, eventIndexField: "event:wrong" }, prepared.record)).toBeNull();
  expect(readInlineEventInput(source, { ...fields, entryId: "1-1", claimField: "claim:1-1" }, prepared.record)).toBeNull();
});

test("rejects corrupted retained evidence and noncanonical record bytes", () => {
  const { input, record, claimField, eventIndexField } = requireEvent();
  const fields = { entryId, claimField, eventIndexField };
  const changedRaw = event({}, 2);
  const invalidArtifacts = [
    { ...input.input, digest: "0".repeat(64) },
    { ...input.input, byteLength: input.input.byteLength + 1 },
    { ...input.input, base64: `!${input.input.base64.slice(1)}` },
    { ...input.input, version: "live-envelope/v2" },
    { ...input.input, base64: changedRaw.toString("base64"), digest: digest(changedRaw), byteLength: changedRaw.length },
  ];
  const invalidRecords = [
    ...invalidArtifacts.map((artifact) => json({ ...input, input: artifact })),
    json({ ...input, identity: { ...input.identity, eventId: "0".repeat(64) } }),
    json({ ...input, identity: { ...input.identity, runId: alternateUuid } }),
    json({ ...input, payloadDigest: "0".repeat(64) }),
    json({ ...input, extra: true }),
    json({ ...input, input: undefined }),
    Buffer.from(record.toString().replace('{"delivery":', '{ "delivery":')),
    Buffer.from(record.toString().replace('"version":1', '"version":1,"version":1')),
    Buffer.concat([record, Buffer.from(" ")]),
    Buffer.alloc(0),
    Buffer.alloc(4 * Math.ceil(MAX_CHECKPOINT_BYTES / 3) + 64 * 1024 + 1),
  ];
  for (const bytes of invalidRecords) expect(readInlineEventInput(source, fields, bytes)).toBeNull();
});

function ownershipStateFixture() {
  const bootstrap = decodeActivationBootstrap(evidence, requireBootstrap().record);
  if (!bootstrap) throw new Error("Expected matching bootstrap");
  const fence = "9007199254740993" as Fence;
  const revision = "9007199254740994" as ActivationRevision;
  const lease = { source, ownerId: "runner:fixture", fence, status: "active" as const, expiresAtMs: 1800000000000 };
  const ownership = { kind: "held" as const, lease };
  const running = { ...bootstrap.state, lifecycle: "running" as const, revision, ownership };
  const block: PersistedRecoveryBlock = {
    reason: "source_gap",
    blockingDelivery: { source, entryId: entryId as RedisEntryId },
    blockId: "recovery:fixture",
    recordedAtMs: 1799999999999,
  };
  return { bootstrap, running, block };
}

test("increments canonical decimal counters without unsafe integer rounding or wrap", () => {
  expect(incrementOwnershipCounter("9007199254740993")).toBe("9007199254740994");
  expect(incrementOwnershipCounter("999")).toBe("1000");
  expect(incrementOwnershipCounter("9".repeat(31))).toBe(`1${"0".repeat(31)}`);
  for (const invalid of ["0", "01", "1\n", "1e1", "+1", "9".repeat(32), "1".repeat(33)]) {
    expect(incrementOwnershipCounter(invalid)).toBeNull();
  }
});

test("round-trips ownership states and keeps the checkpoint, fence and recovery evidence", () => {
  const { bootstrap, running, block } = ownershipStateFixture();
  const laterRevision = "9007199254740995" as ActivationRevision;
  const states: ActivationState[] = [
    bootstrap.state,
    running,
    {
      ...running, lifecycle: "draining", revision: laterRevision,
      ownership: { ...running.ownership, lease: { ...running.ownership.lease, status: "draining" } },
      recoveryBlock: block,
    },
    { ...running, lifecycle: "recovery_required", revision: laterRevision, recoveryBlock: block },
    {
      ...running, lifecycle: "stopped", revision: laterRevision,
      ownership: { kind: "released", fence: running.ownership.lease.fence }, recoveryBlock: block,
    },
  ];
  for (const state of states) {
    const encoded = encodeActivationState(bootstrap, state);
    if (!encoded) throw new Error("Expected a valid ownership snapshot");
    expect(decodeActivationState(bootstrap, encoded)).toEqual(state);
  }
});

test("rejects inconsistent lifecycle, lease, source and recovery block combinations", () => {
  const { bootstrap, running, block } = ownershipStateFixture();
  const other = { ...source, authority: { ...authority, epoch: "other" } };
  const badStates: ActivationState[] = [
    { ...running, lifecycle: "stopped", recoveryBlock: null },
    { ...running, lifecycle: "draining", recoveryBlock: null },
    { ...running, lifecycle: "stopped", ownership: { kind: "released", fence: running.ownership.lease.fence } },
    {
      ...running, lifecycle: "draining",
      ownership: { ...running.ownership, lease: { ...running.ownership.lease, status: "draining" } },
    },
    { ...running, revision: "9007199254740993" as ActivationRevision },
    { ...running, ownership: { ...running.ownership, lease: { ...running.ownership.lease, expiresAtMs: -1 } } },
    { ...running, ownership: { ...running.ownership, lease: { ...running.ownership.lease, source: other } } },
    {
      ...running, lifecycle: "recovery_required",
      recoveryBlock: { ...block, blockingDelivery: { source: other, entryId: entryId as RedisEntryId } },
    },
  ];
  for (const state of badStates) expect(encodeActivationState(bootstrap, state)).toBeNull();
});

test("rejects mutable state that changes the bootstrap checkpoint or invents event progress", () => {
  const { bootstrap, running } = ownershipStateFixture();
  const badStates: ActivationState[] = [
    { ...running, checkpoint: { ...running.checkpoint, variableRevision: "other" } },
    { ...running, checkpoint: checkpoint(Buffer.from("other")) },
    { ...running, progress: { ...running.progress, admittedOrDisposedThrough: entryId as RedisEntryId } },
    { ...running, oldestUnresolved: { source, entryId: entryId as RedisEntryId } },
  ];
  for (const state of badStates) expect(encodeActivationState(bootstrap, state)).toBeNull();
});

test("keeps bootstrap and mutable state formats distinct and rejects noncanonical state bytes", () => {
  const { bootstrap, running } = ownershipStateFixture();
  const encoded = encodeActivationState(bootstrap, running);
  if (!encoded) throw new Error("Expected valid state encoding");
  expect(decodeActivationState(bootstrap, requireBootstrap().record)).toBeNull();
  expect(decodeActivationBootstrap(evidence, encoded)).toBeNull();
  expect(decodeActivationState(bootstrap, Buffer.concat([encoded, Buffer.from(" ")]))).toBeNull();
  expect(decodeActivationState(bootstrap, json({
    version: 2, bootstrapEvidenceRef: bootstrap.registrationEvidenceRef, state: running,
  }))).toBeNull();
});

test("binds the mutable snapshot to the independently decoded bootstrap evidence", () => {
  const { bootstrap, running } = ownershipStateFixture();
  const encoded = encodeActivationState(bootstrap, running);
  if (!encoded) throw new Error("Expected valid state encoding");
  const otherEvidence = { ...evidence, evidenceRef: "registration:other" };
  const other = decodeActivationBootstrap(otherEvidence, requireBootstrap(checkpoint(), { ...otherEvidence, kind: "new_scope" }).record);
  if (!other) throw new Error("Expected valid alternate bootstrap");
  expect(decodeActivationState(other, encoded)).toBeNull();
});

test("accepts only the exact decoded bootstrap object, including a separate successful decode", () => {
  const { bootstrap, running } = ownershipStateFixture();
  const encoded = encodeActivationState(bootstrap, running);
  if (!encoded) throw new Error("Expected valid state encoding");
  const proposal = requireBootstrap();
  const separate = decodeActivationBootstrap(evidence, proposal.record);
  if (!separate) throw new Error("Expected independent decode to succeed");
  expect(separate).not.toBe(bootstrap);
  for (const decoded of [bootstrap, separate]) {
    expect(isDecodedActivationBootstrap(decoded)).toBe(true);
    expect(encodeActivationState(decoded, running)).toEqual(encoded);
    expect(decodeActivationState(decoded, encoded)).toEqual(running);
  }

  const modifiedCopy = { ...bootstrap, state: { ...bootstrap.state, revision: "2" } };
  for (const key of Object.getOwnPropertySymbols(bootstrap)) {
    Object.defineProperty(modifiedCopy, key, Object.getOwnPropertyDescriptor(bootstrap, key)!);
  }
  const revoked = Proxy.revocable(bootstrap, {});
  revoked.revoke();
  const candidates: unknown[] = [
    Object.freeze({ ...bootstrap }),
    Object.freeze(modifiedCopy),
    Object.freeze(Object.create(bootstrap)),
    new Proxy(bootstrap, {}),
    revoked.proxy,
    Object.freeze({ version: 1 }),
    proposal,
    JSON.parse(proposal.record.toString()),
    decodeActivationBootstrap(evidence, Buffer.from("{}")),
    undefined,
    "bootstrap",
  ];
  for (const candidate of candidates) {
    expect(isDecodedActivationBootstrap(candidate)).toBe(false);
    expect(encodeActivationState(candidate as typeof bootstrap, running)).toBeNull();
    expect(decodeActivationState(candidate as typeof bootstrap, encoded)).toBeNull();
  }
});

test("rejects coordinated replacement of bootstrap and mutable state under the original evidence", () => {
  const { bootstrap, running } = ownershipStateFixture();
  const substitute = checkpoint(Buffer.from("other"));
  const alternative = { ...evidence, initialCheckpoint: checkpointBinding(substitute) };
  const { record } = requireBootstrap(substitute, { ...alternative, kind: "new_scope" });
  const replacement = decodeActivationBootstrap(alternative, record);
  if (!replacement) throw new Error("Expected valid bootstrap under the alternative checkpoint binding");
  const substitutedState = { ...running, checkpoint: substitute };
  const encoded = encodeActivationState(replacement, substitutedState);
  if (!encoded) throw new Error("Expected state bytes under the alternative checkpoint binding");
  expect(decodeActivationState(replacement, encoded)).toEqual(substitutedState);
  expect(decodeActivationBootstrap(evidence, record)).toBeNull();
  expect(decodeActivationState(bootstrap, encoded)).toBeNull();
});
