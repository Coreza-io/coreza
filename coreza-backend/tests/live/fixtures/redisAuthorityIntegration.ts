import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ActivationState, Checkpoint, EventInput, ExecutionPermit, OwnerFence, OwnerLease, RedisEntryId, Sha256Digest, SourceBinding, TransitionResult } from "../../../src/live/eventLedger";
import { isCanonicalUuid, parseRedisEntryId } from "../../../src/live/eventIdentity";
import { sameSourceBinding } from "../../../src/live/protectedDelivery";
import { activationRootKey } from "../../../src/live/redis/activationBootstrap";
import { CHECKPOINT_ARTIFACT_VERSION, prepareEventInput, readInitialCheckpointBinding } from "../../../src/live/redis/inlineRecords";
import { enrollIsolatedOwnershipJournal, IsolatedOwnershipJournal, type IsolatedOwnershipManifest } from "../../../src/live/redis/isolatedOwnershipJournal";
import { openIsolatedRedisOwnershipAuthority, type IsolatedOwnershipOptions } from "../../../src/live/redis/redisOwnershipAuthority";
import { readAuthorityFixtureArgs, startOwnedAuthorityRedis } from "./ownedAuthorityRedis";
import type { ContenderApproval, ContenderStart } from "./redisAuthorityContender";

const QUOTA = 256 * 1024;
const MAX_STREAM_ENTRIES = 2;
const MAX_ENTRY_BYTES = 8 * 1024;
const DATA_FIELD = Buffer.from("data");
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex") as Sha256Digest;
type Authorize = IsolatedOwnershipOptions["authorize"];
type RedisFixture = Awaited<ReturnType<typeof startOwnedAuthorityRedis>>;
type ExpectedSource = {
  source: SourceBinding;
  registrationRef: string;
  consumerId: string;
  entries: { id: RedisEntryId; bytes: Buffer }[];
  pendingId: RedisEntryId | null;
};

const stages = ["qualification", "enrollment", "contention", "admission_redelivery", "permit",
  "blocked_drain_release", "restart_continuity", "recovery_takeover", "teardown"] as const;
type Stage = typeof stages[number];
type StageEvidence = { status: "not_run" | "completed" | "failed"; reason?: string };
type Outcome = { kind: string; revision?: string; fence?: string; reason?: string };
type FixtureReport = {
  schemaVersion: 1;
  fixtureRunId: string;
  startedAt: string;
  endedAt: string | null;
  stage: Stage;
  status: "completed" | "failed";
  reviewedRevision: null;
  approvedRedis: { version: string; executableSha256: string } | null;
  configuration: RedisFixture["configuration"] | null;
  redisRunIds: { original: string | null; restored: string | null };
  stages: Record<Stage, StageEvidence>;
  outcomes: Record<string, Outcome>;
  digests: Partial<Record<"emptyStream" | "originalRoot" | "restoredRoot" | "originalClaim" | "restoredClaim"
    | "originalStream" | "restoredStream", Sha256Digest>>;
  directBarrierTrace: "unavailable";
  commandTimings: "unavailable";
};

function failStage(report: FixtureReport) {
  report.stages[report.stage] = { status: "failed", reason: report.stage + "_failed" };
}

function rootDigest(fields: readonly (Buffer | null)[]): Sha256Digest {
  assert.equal(fields.length, 9);
  const hash = createHash("sha256");
  let bytes = 0;
  for (const field of fields) {
    assert.ok(field && field.length > 0);
    bytes += field.length;
    assert.ok(bytes <= QUOTA);
    hash.update(String(field.length)).update(":").update(field);
  }
  return hash.digest("hex") as Sha256Digest;
}

function sourceBinding(epoch: string): SourceBinding {
  return { authority: { epoch, database: 0 }, provenance: {
    activation: { tenantId: randomUUID(), workflowId: randomUUID(), reportingActivationId: randomUUID(),
      workflowVersionId: randomUUID(), graphRevision: "fixture-v1" },
    streamKey: "fixture:source:" + randomUUID(), consumerGroup: "fixture:group:" + randomUUID(), generation: randomUUID(),
  } };
}

function applied<T>(result: TransitionResult<T>) {
  if (result.kind !== "applied") throw new Error("Expected confirmed fixture mutation: " + result.kind);
  return result;
}

function metadata(value: unknown, maxFields: number): ReadonlyMap<string, unknown> {
  assert.ok(Array.isArray(value) && value.length % 2 === 0 && value.length <= 2 * maxFields);
  const fields = new Map<string, unknown>();
  for (let index = 0; index < value.length; index += 2) {
    const name: unknown = value[index];
    assert.ok(typeof name === "string" && !fields.has(name));
    fields.set(name, value[index + 1]);
  }
  return fields;
}

async function verifySource(server: RedisFixture, expected: ExpectedSource): Promise<Sha256Digest> {
  const { streamKey, consumerGroup } = expected.source.provenance;
  const { oracle } = server;
  const { entries, pendingId } = expected;
  assert.ok(entries.length <= MAX_STREAM_ENTRIES && (pendingId ? entries[0]?.id === pendingId : entries.length === 0));
  await server.assertOwned();
  assert.equal(await oracle.type(streamKey), "stream");
  assert.equal(await oracle.pttl(streamKey), -1);
  const stream = metadata(await oracle.call("XINFO", "STREAM", streamKey), 16);
  assert.equal(stream.get("length"), entries.length);
  assert.equal(stream.get("entries-added"), entries.length);
  assert.equal(stream.get("max-deleted-entry-id"), "0-0");
  assert.equal(stream.get("recorded-first-entry-id"), entries[0]?.id ?? "0-0");
  assert.equal(stream.get("last-generated-id"), entries.at(-1)?.id ?? "0-0");
  assert.equal(stream.get("groups"), 1);

  const groups: unknown = await oracle.call("XINFO", "GROUPS", streamKey);
  assert.ok(Array.isArray(groups) && groups.length === 1);
  const group = metadata(groups[0], 12);
  assert.equal(group.get("name"), consumerGroup);
  assert.equal(group.get("last-delivered-id"), pendingId ?? "0-0");
  assert.equal(group.get("consumers"), pendingId ? 1 : 0);
  assert.equal(group.get("pending"), pendingId ? 1 : 0);
  const entriesRead = group.get("entries-read");
  assert.ok(pendingId ? entriesRead === 1 : entriesRead === null || entriesRead === 0);
  // The group counts above bound the pending summary and detailed read.
  const pending: unknown = await oracle.xpending(streamKey, consumerGroup);
  assert.deepEqual(pending, pendingId ? [1, pendingId, pendingId, [[expected.consumerId, "1"]]] : [0, null, null, null]);
  if (pendingId) {
    const rows: unknown = await oracle.xpending(streamKey, consumerGroup, pendingId, pendingId, 1);
    assert.ok(Array.isArray(rows) && rows.length === 1 && Array.isArray(rows[0]) && rows[0].length === 4 &&
      rows[0][0] === pendingId && rows[0][1] === expected.consumerId && rows[0][3] === 1);
  }

  const actual = await oracle.xrangeBuffer(streamKey, "-", "+", "COUNT", entries.length + 1);
  assert.equal(actual.length, entries.length);
  const observed = actual.map(([id, fields], index) => {
    const original = entries[index];
    assert.ok(Buffer.isBuffer(id) && id.equals(Buffer.from(original.id)) && fields.length === 2 &&
      Buffer.isBuffer(fields[0]) && fields[0].equals(DATA_FIELD) &&
      Buffer.isBuffer(fields[1]) && fields[1].equals(original.bytes));
    return [id.toString("ascii"), fields[1].length, sha(fields[1])];
  });
  await server.assertOwned();
  return sha(Buffer.from(JSON.stringify([observed, pendingId])));
}

async function appendExpectedEntry(oracle: RedisFixture["oracle"], expected: ExpectedSource, envelope: Buffer) {
  assert.ok(expected.entries.length < MAX_STREAM_ENTRIES && envelope.length > 0 && envelope.length <= MAX_ENTRY_BYTES);
  const bytes = Buffer.from(envelope);
  const id = parseRedisEntryId(await oracle.xadd(expected.source.provenance.streamKey, "*", DATA_FIELD, bytes));
  assert.ok(id);
  expected.entries.push({ id, bytes });
  return id;
}

async function message(child: ChildProcess, expected: string): Promise<Record<string, unknown>> {
  const controller = new AbortController();
  const exited = () => controller.abort();
  const timer = setTimeout(exited, 10_000);
  child.once("exit", exited);
  try {
    const [value] = await once(child, "message", { signal: controller.signal });
    if (!value || typeof value !== "object" || value.kind !== expected) throw new Error("Unexpected fixture IPC response");
    return value;
  } finally {
    clearTimeout(timer);
    child.off("exit", exited);
  }
}

function send(child: ChildProcess, request: ContenderStart | ContenderApproval | { kind: "acquire" }): void {
  if (!child.connected) throw new Error("Fixture contender disconnected before its barrier");
  child.send(request, (error) => { if (error && child.connected) child.disconnect(); });
}

async function race(
  options: IsolatedOwnershipOptions, source: SourceBinding, expected: ContenderStart["expected"],
  authority: Awaited<ReturnType<typeof openIsolatedRedisOwnershipAuthority>>, authorizeChild: Authorize,
) {
  const child = fork(join(__dirname, "redisAuthorityContender.ts"), [], {
    execArgv: process.execArgv, env: {}, stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    child.once("error", () => resolve());
  });
  try {
    const { authorize: _authorize, ...connection } = options;
    const requested = message(child, "authorize");
    send(child, { kind: "start", options: connection, source, expected });
    const { identity } = await requested;
    const approval = await authorizeChild(identity as Parameters<Authorize>[0]);
    assert.ok(approval, "Independent contender approval required");
    const ready = message(child, "ready");
    send(child, { kind: "approval", value: approval });
    const { ownerId } = await ready;
    assert.equal(ownerId, approval.identity.ownerId);
    assert.notEqual(ownerId, authority.ownerId);
    const outcome = message(child, "result");
    send(child, { kind: "acquire" });
    const [local, remote] = await Promise.all([authority.acquire(source, authority.ownerId, expected), outcome]);
    const other = remote.result as TransitionResult<OwnerLease>;
    assert.ok(other?.kind === "applied" || other?.kind === "rejected");
    assert.ok(local.kind === "applied" || local.kind === "rejected");
    assert.equal(Number(local.kind === "applied") + Number(other.kind === "applied"), 1);
    assert.deepEqual(local.kind === "rejected" ? local : other, { kind: "rejected", reason: "revision_conflict" });
    const winner = applied(local.kind === "applied" ? local : other);
    assert.equal(winner.revision, "2");
    assert.equal(winner.value.fence, "1");
    const observed = await authority.readActivation(source);
    assert.equal(observed.kind, "present");
    if (observed.kind === "present") {
      assert.deepEqual(observed.state.ownership, { kind: "held", lease: winner.value });
      assert.equal(observed.state.revision, winner.revision);
    }
    return { kind: winner.kind, revision: winner.revision, fence: winner.value.fence };
  } finally {
    if (child.connected) child.disconnect();
    if (!await Promise.race([exited.then(() => true), delay(2_000, false, { ref: false })])) {
      child.kill();
      if (!await Promise.race([exited.then(() => true), delay(2_000, false, { ref: false })])) {
        throw new Error("Fixture contender exit was not confirmed");
      }
    }
  }
}

async function run(report: FixtureReport) {
  const { port, approval } = readAuthorityFixtureArgs(process.argv.slice(2));
  report.approvedRedis = { version: approval.version, executableSha256: approval.executableSha256 };
  const directory = await mkdtemp(join(await realpath(tmpdir()), "coreza-authority-"));
  const directoryIdentity = await stat(directory);
  const journalDirectory = join(directory, "journal");
  const dataDirectory = join(directory, "data");
  const sessionDir = join(directory, "first");
  const restartDir = join(directory, "restart");
  await Promise.all([dataDirectory, sessionDir, restartDir].map((dir) => mkdir(dir, { mode: 0o700 })));

  const epoch = randomUUID();
  const admission = sourceBinding(epoch);
  const contention = sourceBinding(epoch);
  const root = activationRootKey(admission.provenance.activation);
  const contentionRoot = activationRootKey(contention.provenance.activation);
  assert.ok(root && contentionRoot);
  const { streamKey, consumerGroup } = admission.provenance;
  const consumerId = "fixture:reader:" + randomUUID();
  const registrationRef = randomUUID();
  const data = Buffer.from('{"fixture":"checkpoint"}');
  const checkpoint: Checkpoint = { stateRevision: "fixture-state", variableRevision: "fixture-vars", appliedThrough: null,
    state: { kind: "inline", version: CHECKPOINT_ARTIFACT_VERSION, digest: sha(data), byteLength: data.length, base64: data.toString("base64") } };
  const initialCheckpoint = readInitialCheckpointBinding({ stateRevision: checkpoint.stateRevision,
    variableRevision: checkpoint.variableRevision, appliedThrough: null,
    state: { version: checkpoint.state.version, byteLength: checkpoint.state.byteLength, digest: checkpoint.state.digest } });
  assert.ok(initialCheckpoint);
  const manifest: IsolatedOwnershipManifest = {
    journalId: randomUUID(), authorityEpoch: epoch, database: 0,
    authorityBudgetBytes: 2 * QUOTA, tenantBudgetBytes: QUOTA,
    scopes: [
      { quotaBytes: QUOTA, evidence: { source: admission, evidenceRef: randomUUID(), initialCheckpoint },
        admission: { kind: "exclusive_synthetic_v1", registrationRef, groupStart: "0-0" } },
      { quotaBytes: QUOTA, evidence: { source: contention, evidenceRef: randomUUID(), initialCheckpoint } },
    ],
  };
  let manifestSha256: string;
  let journal: IsolatedOwnershipJournal;
  const approvedOwners = new Set<string>();
  const expectedSource: ExpectedSource = { source: admission, registrationRef, consumerId, entries: [], pendingId: null };
  let verifiedSource: { runId: string; session: "normal" | "recovery" } | null = null;

  function authorizer(server: RedisFixture, source: SourceBinding, consumer: string, session: "normal" | "recovery"): Authorize {
    const scope = journal.lookup(source);
    assert.ok(scope);
    return async (identity) => {
      await server.assertOwned();
      const { target } = server;
      if (!isCanonicalUuid(identity?.ownerId) || approvedOwners.has(identity.ownerId) ||
          identity.manifestSha256 !== manifestSha256 || identity.journalIdentity !== journal.identity ||
          identity.journalId !== manifest.journalId || identity.authorityEpoch !== epoch ||
          identity.runId !== target.runId || identity.processId !== target.processId || identity.database !== target.database ||
          identity.port !== port || identity.principal !== target.principal) return null;
      const status = await journal.status(scope);
      if (approvedOwners.has(identity.ownerId) || status.kind === "attempted" ||
          (session === "recovery" && status.kind !== "known")) return null;
      if (scope.admission && (!verifiedSource || verifiedSource.runId !== target.runId || verifiedSource.session !== session ||
          !sameSourceBinding(source, expectedSource.source) || consumer !== expectedSource.consumerId ||
          scope.admission.registrationRef !== expectedSource.registrationRef)) return null;
      approvedOwners.add(identity.ownerId);
      return { identity, session, scopes: [{ source, consumerId: consumer, journal: status.kind,
        reservationId: status.kind === "known" ? status.attempt.id : null,
        ...(scope.admission && { admission: { registrationRef: expectedSource.registrationRef,
          continuity: "fresh_0_0_exclusive_unchanged" as const } }),
      }] };
    };
  }

  const open = async (server: RedisFixture, source: SourceBinding, consumer: string, mode: "normal" | "recovery" = "normal") => {
    const options = { target: server.target, marketUrl: server.marketUrl, manifest, manifestSha256, journalDirectory,
      authorize: authorizer(server, source, consumer, mode) };
    return { options, authority: await openIsolatedRedisOwnershipAuthority(options) };
  };

  let server: RedisFixture | undefined;
  let complete = false;
  let failedStage: Stage | undefined;
  function advance(next: Stage) {
    report.stages[report.stage] = { status: "completed" };
    report.stage = next;
  }
  try {
    server = await startOwnedAuthorityRedis(sessionDir, dataDirectory, port, approval, [root, contentionRoot],
      streamKey, manifest.authorityBudgetBytes);
    report.configuration = server.configuration;
    report.redisRunIds.original = server.target.runId;
    advance("enrollment");
    manifestSha256 = await enrollIsolatedOwnershipJournal(journalDirectory, manifest);
    journal = await IsolatedOwnershipJournal.open(journalDirectory, manifest, manifestSha256);
    const { oracle } = server;
    assert.equal(await oracle.xgroup("CREATE", streamKey, consumerGroup, "0-0", "MKSTREAM"), "OK");

    advance("contention");
    const contender = await open(server, contention, "fixture:contender:parent");
    try {
      const initialized = applied(await contender.authority.bootstrap(contention, checkpoint));
      report.outcomes.contenderBootstrap = { kind: initialized.kind, revision: initialized.revision };
      report.outcomes.contenderGrant = await race(contender.options, contention,
        { revision: initialized.revision, ownership: initialized.value.ownership },
        contender.authority,
        authorizer(server, contention, "fixture:contender:child", "normal"));
      report.outcomes.contenderRejection = { kind: "rejected", reason: "revision_conflict" };
    } finally { contender.authority.close(); }

    advance("admission_redelivery");
    report.digests.emptyStream = await verifySource(server, expectedSource);
    verifiedSource = { runId: server.target.runId, session: "normal" };
    const { authority } = await open(server, admission, consumerId);
    let rootFields: string[];
    let beforeRestart: (Buffer | null)[];
    let originalPermit: ExecutionPermit;
    let input: EventInput;
    let priorRun: string;
    try {
      const initialized = applied(await authority.bootstrap(admission, checkpoint));
      const acquired = applied(await authority.acquire(admission, authority.ownerId,
        { revision: initialized.revision, ownership: initialized.value.ownership }));
      report.outcomes.admissionGrant = { kind: acquired.kind, revision: acquired.revision, fence: acquired.value.fence };
      const owner: OwnerFence = { source: admission, ownerId: authority.ownerId, fence: acquired.value.fence };
      const envelope = (id: string, timing?: { attempt: number }) => Buffer.from(JSON.stringify({
        version: 1, provenance: admission.provenance,
        payload: { data: { kind: "synthetic_admission", id }, ...(timing && { _timing: timing }) },
      }));
      const raw = envelope("first");
      verifiedSource = null;
      const entryId = await appendExpectedEntry(oracle, expectedSource, raw);
      assert.deepEqual(await oracle.callBuffer("XREADGROUP", "GROUP", consumerGroup, consumerId, "COUNT", 1, "STREAMS", streamKey, ">"),
        [[Buffer.from(streamKey), [[Buffer.from(entryId), [DATA_FIELD, raw]]]]]);
      expectedSource.pendingId = entryId;
      const prepared = prepareEventInput(admission, { streamKey, consumerGroup, entryId, authority: admission.authority }, raw);
      if (prepared.kind !== "valid") throw new Error("Fixture input did not match its stream record");
      input = prepared.input;
      const position = { stateRevision: checkpoint.stateRevision, variableRevision: checkpoint.variableRevision, appliedThrough: null };
      const admitted = await authority.admit(owner, acquired.revision, input, position);
      if (admitted.kind !== "execute") throw new Error("Expected a confirmed first admission: " + admitted.kind);
      report.outcomes.admission = { kind: admitted.kind, revision: admitted.revision, fence: owner.fence };
      originalPermit = admitted.permit;
      rootFields = ["schema", "bootstrap", "state", "reaffirm", "clockMs", "usedBytes", "claimRef",
        prepared.claimField, prepared.eventIndexField];
      const afterAdmission = await oracle.hmgetBuffer(root, ...rootFields);
      assert.ok(afterAdmission.every(Buffer.isBuffer));
      assert.ok(afterAdmission[0]?.equals(Buffer.from("2")));
      assert.ok(afterAdmission[8]?.equals(Buffer.from(prepared.claimField)));
      const originalClaim = afterAdmission[7];
      assert.ok(originalClaim && originalClaim.length <= QUOTA);
      report.digests.originalClaim = sha(originalClaim);
      const stored = await authority.readDelivery(input.delivery);
      assert.ok(stored && stored.kind === "executing");
      assert.deepEqual(stored.claim.predecessor, checkpoint);
      assert.deepEqual(stored.claim.input, input.input);
      assert.deepEqual(await authority.admit(owner, admitted.revision, input, position),
        { kind: "rejected", reason: "precondition_failed" });
      assert.deepEqual(await authority.admit(owner, acquired.revision, input, position),
        { kind: "rejected", reason: "revision_conflict" });
      const later = envelope("later");
      const laterId = await appendExpectedEntry(oracle, expectedSource, later);
      for (const [candidateId, candidateRaw] of [[entryId, envelope("first", { attempt: 2 })],
        [entryId, envelope("conflicting")], [laterId, later]] as const) {
        const candidate = prepareEventInput(admission, { streamKey, consumerGroup, entryId: candidateId,
          authority: admission.authority }, candidateRaw);
        if (candidate.kind !== "valid") throw new Error("Fixture candidate failed validation");
        assert.deepEqual(await authority.admit(owner, admitted.revision, candidate.input, position),
          { kind: "rejected", reason: "precondition_failed" });
      }
      assert.deepEqual(await oracle.hmgetBuffer(root, ...rootFields), afterAdmission);
      report.outcomes.redelivery = { kind: "rejected", reason: "precondition_failed" };
      advance("permit");
      assert.deepEqual(await authority.consumeExecutionPermit({ ...admitted.permit }), { kind: "rejected", reason: "precondition_failed" });
      assert.deepEqual(await authority.consumeExecutionPermit(admitted.permit), { kind: "synthetic_consumed", revision: admitted.revision });
      report.outcomes.permit = { kind: "synthetic_consumed", revision: admitted.revision };
      assert.deepEqual(await authority.consumeExecutionPermit(admitted.permit), { kind: "rejected", reason: "precondition_failed" });
      assert.deepEqual(await oracle.hmgetBuffer(root, ...rootFields), afterAdmission);
      advance("blocked_drain_release");
      const recovery = await authority.admit(owner, admitted.revision, input, position);
      if (recovery.kind !== "recovery_required") throw new Error("Expected a confirmed interruption: " + recovery.kind);
      assert.equal(recovery.block.reason, "interrupted_execution");
      assert.deepEqual(recovery.block.blockingDelivery, input.delivery);
      report.outcomes.interruption = { kind: recovery.kind, revision: recovery.revision, reason: "interrupted_execution" };
      const drained = await authority.beginDrain(owner, recovery.revision);
      if (drained.kind !== "recovery_required") throw new Error("Expected a blocked draining fixture lease");
      report.outcomes.drain = { kind: drained.kind, revision: drained.revision, fence: owner.fence };
      const released = await authority.release(owner, drained.revision);
      if (released.kind !== "recovery_required") throw new Error("Expected a blocked fixture release");
      assert.deepEqual(released.block, recovery.block);
      report.outcomes.release = { kind: released.kind, revision: released.revision, fence: owner.fence };

      const snapshot = await authority.readActivation(admission);
      if (snapshot.kind !== "present") throw new Error("Admitted fixture activation missing");
      assert.deepEqual(snapshot.state.progress, { admittedOrDisposedThrough: entryId, appliedThrough: null });
      assert.equal(snapshot.state.revision, released.revision);
      assert.deepEqual(snapshot.state.ownership, { kind: "released", fence: owner.fence });
      assert.equal(await oracle.hlen(root), 9);
      beforeRestart = await oracle.hmgetBuffer(root, ...rootFields);
      assert.ok(beforeRestart.every(Buffer.isBuffer));
      assert.deepEqual(beforeRestart.slice(6), afterAdmission.slice(6));
      assert.deepEqual(beforeRestart[1], afterAdmission[1]);
      assert.equal(expectedSource.entries.length, MAX_STREAM_ENTRIES);
      report.digests.originalRoot = rootDigest(beforeRestart);
      report.digests.originalStream = await verifySource(server, expectedSource);
      priorRun = server.target.runId;
    } finally { authority.close(); }

    advance("restart_continuity");
    verifiedSource = null;
    await server.stop("SIGKILL");
    server = undefined;
    server = await startOwnedAuthorityRedis(restartDir, dataDirectory, port, approval, [root, contentionRoot],
      streamKey, manifest.authorityBudgetBytes);
    assert.notEqual(server.target.runId, priorRun);
    report.redisRunIds.restored = server.target.runId;
    const scope = journal.lookup(admission);
    assert.ok(scope);
    const known = await journal.status(scope);
    if (known.kind !== "known") throw new Error("Independent enrollment missing after restart");
    assert.equal(await server.oracle.hlen(root), rootFields.length);
    const afterRestart = await server.oracle.hmgetBuffer(root, ...rootFields);
    const bootstrap = afterRestart[1];
    const restoredClaim = afterRestart[7];
    assert.ok(bootstrap && sha(bootstrap) === known.attempt.bootstrapSha256);
    assert.deepEqual(afterRestart, beforeRestart);
    assert.ok(restoredClaim);
    report.digests.restoredRoot = rootDigest(afterRestart);
    report.digests.restoredClaim = sha(restoredClaim);
    report.digests.restoredStream = await verifySource(server, expectedSource);
    assert.equal(report.digests.restoredStream, report.digests.originalStream);
    verifiedSource = { runId: server.target.runId, session: "recovery" };
    advance("recovery_takeover");
    const retry = await open(server, admission, consumerId, "recovery");
    try {
      const stored = await retry.authority.readDelivery(input.delivery);
      assert.ok(stored?.kind === "executing");
      assert.deepEqual(stored.claim.input, input.input);
      assert.deepEqual(await retry.authority.consumeExecutionPermit(originalPermit), { kind: "rejected", reason: "precondition_failed" });
      const stopped = await retry.authority.readActivation(admission);
      if (stopped.kind !== "present" || !stopped.state.recoveryBlock) throw new Error("Recovery evidence missing after restart");
      const takeover = await retry.authority.acquire(admission, retry.authority.ownerId,
        { revision: stopped.state.revision, ownership: stopped.state.ownership });
      if (takeover.kind !== "recovery_required") throw new Error("Expected recovery-only fixture takeover");
      assert.deepEqual(takeover.block, stopped.state.recoveryBlock);
      const current = await retry.authority.readActivation(admission);
      if (current.kind !== "present" || current.state.ownership?.kind !== "held") throw new Error("Recovery ownership missing");
      assert.equal(current.state.revision, takeover.revision);
      assert.equal(current.state.ownership.lease.fence, "2");
      assert.equal(current.state.ownership.lease.status, "draining");
      report.outcomes.takeover = { kind: takeover.kind, revision: takeover.revision, fence: current.state.ownership.lease.fence };
    } finally { retry.authority.close(); }
    complete = true;
    advance("teardown");
  } catch (error) {
    failedStage = report.stage;
    failStage(report);
    throw error;
  } finally {
    let removed = false;
    report.stage = "teardown";
    try {
      await server?.stop();
      if (complete) {
        const current = await stat(directory);
        if (current.dev !== directoryIdentity.dev || current.ino !== directoryIdentity.ino) {
          throw new Error("Fixture directory identity changed before cleanup");
        }
        await rm(directory, { recursive: true });
        removed = true;
      }
      report.stages.teardown = { status: "completed" };
    } catch (error) {
      failStage(report);
      if (!failedStage) throw error;
    } finally {
      if (failedStage) report.stage = failedStage;
      if (!removed) console.error("Inspect private fixture evidence at " + directory);
    }
  }
}

async function main() {
  const report: FixtureReport = {
    schemaVersion: 1, fixtureRunId: randomUUID(), startedAt: new Date().toISOString(), endedAt: null,
    stage: "qualification", status: "failed", reviewedRevision: null, approvedRedis: null, configuration: null,
    redisRunIds: { original: null, restored: null },
    stages: Object.fromEntries(stages.map((stage) => [stage, { status: "not_run" }])) as Record<Stage, StageEvidence>,
    outcomes: {}, digests: {}, directBarrierTrace: "unavailable", commandTimings: "unavailable",
  };
  try {
    await run(report);
    report.status = "completed";
  } catch {
    failStage(report);
    process.exitCode = 1;
  }
  report.endedAt = new Date().toISOString();
  try {
    await new Promise<void>((resolve, reject) => {
      const output = process.stdout;
      output.once("error", reject);
      output.write(JSON.stringify(report) + "\n", (error) => {
        if (error) return reject(error);
        output.off("error", reject);
        resolve();
      });
    });
  } catch {
    process.exitCode = 1;
    console.error("Fixture evidence output failed");
  }
}

void main();
