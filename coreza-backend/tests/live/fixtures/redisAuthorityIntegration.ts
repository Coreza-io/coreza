import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ActivationState, Checkpoint, EventInput, ExecutionPermit, OwnerFence, OwnerLease, Sha256Digest, SourceBinding, TransitionResult } from "../../../src/live/eventLedger";
import { isCanonicalUuid } from "../../../src/live/eventIdentity";
import { activationRootKey } from "../../../src/live/redis/activationBootstrap";
import { CHECKPOINT_ARTIFACT_VERSION, prepareEventInput, readInitialCheckpointBinding } from "../../../src/live/redis/inlineRecords";
import { enrollIsolatedOwnershipJournal, IsolatedOwnershipJournal, type IsolatedOwnershipManifest } from "../../../src/live/redis/isolatedOwnershipJournal";
import { openIsolatedRedisOwnershipAuthority, type IsolatedOwnershipOptions } from "../../../src/live/redis/redisOwnershipAuthority";
import { readAuthorityFixtureArgs, startOwnedAuthorityRedis } from "./ownedAuthorityRedis";
import type { ContenderApproval, ContenderStart } from "./redisAuthorityContender";

const QUOTA = 256 * 1024;
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex") as Sha256Digest;
type Authorize = IsolatedOwnershipOptions["authorize"];
type RedisFixture = Awaited<ReturnType<typeof startOwnedAuthorityRedis>>;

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

async function assertGroupPosition(oracle: RedisFixture["oracle"], stream: string, group: string, entryId: string) {
  const groups: unknown = await oracle.call("XINFO", "GROUPS", stream);
  assert.ok(Array.isArray(groups) && groups.length === 1 && Array.isArray(groups[0]));
  const groupName = groups[0].indexOf("name");
  const cursor = groups[0].indexOf("last-delivered-id");
  assert.ok(groupName >= 0 && groups[0][groupName + 1] === group);
  assert.ok(cursor >= 0 && groups[0][cursor + 1] === entryId);
}

async function assertPending(oracle: RedisFixture["oracle"], stream: string, group: string, consumer: string, entryId: string) {
  await assertGroupPosition(oracle, stream, group, entryId);
  const pending: unknown = await oracle.xpending(stream, group);
  assert.ok(Array.isArray(pending) && pending[0] === 1 && pending[1] === entryId && pending[2] === entryId);
  const row: unknown = await oracle.xpending(stream, group, entryId, entryId, 1);
  assert.ok(Array.isArray(row) && row.length === 1 && Array.isArray(row[0]) &&
    row[0][0] === entryId && row[0][1] === consumer);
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

async function run() {
  const { port, approval } = readAuthorityFixtureArgs(process.argv.slice(2));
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
  const manifestSha256 = await enrollIsolatedOwnershipJournal(journalDirectory, manifest);
  const journal = await IsolatedOwnershipJournal.open(journalDirectory, manifest, manifestSha256);
  const approvedOwners = new Set<string>();
  let sourceRegistered = false;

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
          identity.port !== port || identity.principal !== target.principal || (scope.admission && !sourceRegistered)) return null;
      const status = await journal.status(scope);
      if (approvedOwners.has(identity.ownerId) || status.kind === "attempted" ||
          (session === "recovery" && status.kind !== "known")) return null;
      approvedOwners.add(identity.ownerId);
      return { identity, session, scopes: [{ source, consumerId: consumer, journal: status.kind,
        reservationId: status.kind === "known" ? status.attempt.id : null,
        ...(scope.admission && { admission: { registrationRef, continuity: "fresh_0_0_exclusive_unchanged" as const } }),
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
  try {
    server = await startOwnedAuthorityRedis(sessionDir, dataDirectory, port, approval, [root, contentionRoot],
      streamKey, manifest.authorityBudgetBytes);
    const { oracle } = server;
    assert.equal(await oracle.xgroup("CREATE", streamKey, consumerGroup, "0-0", "MKSTREAM"), "OK");
    await assertGroupPosition(oracle, streamKey, consumerGroup, "0-0");
    assert.equal(await oracle.xlen(streamKey), 0);
    sourceRegistered = true;

    const contender = await open(server, contention, "fixture:contender:parent");
    try {
      const initialized = applied(await contender.authority.bootstrap(contention, checkpoint));
      await race(contender.options, contention, { revision: initialized.revision, ownership: initialized.value.ownership },
        contender.authority,
        authorizer(server, contention, "fixture:contender:child", "normal"));
    } finally { contender.authority.close(); }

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
      const owner: OwnerFence = { source: admission, ownerId: authority.ownerId, fence: acquired.value.fence };
      const envelope = (id: string, timing?: { attempt: number }) => Buffer.from(JSON.stringify({
        version: 1, provenance: admission.provenance,
        payload: { data: { kind: "synthetic_admission", id }, ...(timing && { _timing: timing }) },
      }));
      const raw = envelope("first");
      assert.ok(raw.length <= 8 * 1024);
      const entryId = await oracle.xadd(streamKey, "*", "data", raw);
      assert.ok(entryId);
      assert.deepEqual(await oracle.xreadgroup("GROUP", consumerGroup, consumerId, "COUNT", 1, "STREAMS", streamKey, ">"),
        [[streamKey, [[entryId, ["data", raw.toString("utf8")]]]]]);
      const prepared = prepareEventInput(admission, { streamKey, consumerGroup, entryId, authority: admission.authority }, raw);
      if (prepared.kind !== "valid") throw new Error("Fixture input did not match its stream record");
      input = prepared.input;
      const position = { stateRevision: checkpoint.stateRevision, variableRevision: checkpoint.variableRevision, appliedThrough: null };
      const admitted = await authority.admit(owner, acquired.revision, input, position);
      if (admitted.kind !== "execute") throw new Error("Expected a confirmed first admission: " + admitted.kind);
      originalPermit = admitted.permit;
      rootFields = ["schema", "bootstrap", "state", "reaffirm", "clockMs", "usedBytes", "claimRef",
        prepared.claimField, prepared.eventIndexField];
      const afterAdmission = await oracle.hmgetBuffer(root, ...rootFields);
      assert.ok(afterAdmission.every(Buffer.isBuffer));
      assert.ok(afterAdmission[0]?.equals(Buffer.from("2")));
      assert.ok(afterAdmission[8]?.equals(Buffer.from(prepared.claimField)));
      const stored = await authority.readDelivery(input.delivery);
      assert.ok(stored && stored.kind === "executing");
      assert.deepEqual(stored.claim.predecessor, checkpoint);
      assert.deepEqual(stored.claim.input, input.input);
      assert.deepEqual(await authority.admit(owner, admitted.revision, input, position),
        { kind: "rejected", reason: "precondition_failed" });
      assert.deepEqual(await authority.admit(owner, acquired.revision, input, position),
        { kind: "rejected", reason: "revision_conflict" });
      const later = envelope("later");
      assert.ok(later.length <= 8 * 1024);
      const laterId = await oracle.xadd(streamKey, "*", "data", later);
      assert.ok(laterId);
      for (const [candidateId, candidateRaw] of [[entryId, envelope("first", { attempt: 2 })],
        [entryId, envelope("conflicting")], [laterId, later]] as const) {
        const candidate = prepareEventInput(admission, { streamKey, consumerGroup, entryId: candidateId,
          authority: admission.authority }, candidateRaw);
        if (candidate.kind !== "valid") throw new Error("Fixture candidate failed validation");
        assert.deepEqual(await authority.admit(owner, admitted.revision, candidate.input, position),
          { kind: "rejected", reason: "precondition_failed" });
      }
      assert.deepEqual(await authority.consumeExecutionPermit({ ...admitted.permit }), { kind: "rejected", reason: "precondition_failed" });
      assert.deepEqual(await authority.consumeExecutionPermit(admitted.permit), { kind: "synthetic_consumed", revision: admitted.revision });
      assert.deepEqual(await authority.consumeExecutionPermit(admitted.permit), { kind: "rejected", reason: "precondition_failed" });
      assert.deepEqual(await oracle.hmgetBuffer(root, ...rootFields), afterAdmission);
      const recovery = await authority.admit(owner, admitted.revision, input, position);
      if (recovery.kind !== "recovery_required") throw new Error("Expected a confirmed interruption: " + recovery.kind);
      assert.equal(recovery.block.reason, "interrupted_execution");
      assert.deepEqual(recovery.block.blockingDelivery, input.delivery);
      const drained = await authority.beginDrain(owner, recovery.revision);
      if (drained.kind !== "recovery_required") throw new Error("Expected a blocked draining fixture lease");
      const released = await authority.release(owner, drained.revision);
      if (released.kind !== "recovery_required") throw new Error("Expected a blocked fixture release");
      assert.deepEqual(released.block, recovery.block);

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
      await assertPending(oracle, streamKey, consumerGroup, consumerId, entryId);
      priorRun = server.target.runId;
    } finally { authority.close(); }

    sourceRegistered = false;
    await server.stop("SIGKILL");
    server = undefined;
    server = await startOwnedAuthorityRedis(restartDir, dataDirectory, port, approval, [root, contentionRoot],
      streamKey, manifest.authorityBudgetBytes);
    assert.notEqual(server.target.runId, priorRun);
    const scope = journal.lookup(admission);
    assert.ok(scope);
    const known = await journal.status(scope);
    if (known.kind !== "known") throw new Error("Independent enrollment missing after restart");
    const afterRestart = await server.oracle.hmgetBuffer(root, ...rootFields);
    const bootstrap = afterRestart[1];
    assert.ok(bootstrap && sha(bootstrap) === known.attempt.bootstrapSha256);
    assert.deepEqual(afterRestart, beforeRestart);
    await assertPending(server.oracle, streamKey, consumerGroup, consumerId, input.delivery.entryId);
    sourceRegistered = true;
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
      assert.equal(current.state.ownership.lease.fence, "2");
      assert.equal(current.state.ownership.lease.status, "draining");
    } finally { retry.authority.close(); }
    complete = true;
  } finally {
    let removed = false;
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
    } finally {
      if (!removed) console.error("Inspect private fixture evidence at " + directory);
    }
  }
  console.log("Owned Redis authority fixture completed for contender, admission, permit and restart cases.");
}

void run().catch(() => {
  console.error("Owned Redis authority fixture failed. Inspect the retained private fixture evidence.");
  process.exitCode = 1;
});
