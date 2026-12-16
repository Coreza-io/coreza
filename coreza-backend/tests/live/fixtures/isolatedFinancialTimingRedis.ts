// Explicit, owned Redis integration fixture for the actual schema-4 timing
// transitions. This checks durable admission/renewal boundaries, not the
// independently approved SQL graph, Broker dispatch or outcome witness path.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { appendScript, ISOLATED_FINANCIAL_LEASE_MS, ORDERED_LEASE_MS,
  publisherTimeScript, type SourceControl } from "../../../market-stream-service/ordered-source.cjs";
import type { ActivationRevision, Fence } from "../../../src/live/eventLedger";
import { parseRedisEntryId } from "../../../src/live/eventIdentity";
import { orderDigest } from "../../../src/live/orderIdentity";
import { decodeActivationBootstrap } from "../../../src/live/redis/activationBootstrap";
import { enrollIsolatedOwnershipJournal, IsolatedOwnershipJournal } from "../../../src/live/redis/isolatedOwnershipJournal";
import { controlRecord, decodeControl, orderedScope, sourceScripts } from "../../../src/live/redis/orderedSourceRecovery";
import { changeOutcomeScript, outcomeBootstrapScript, FSYNC_MS, CLOCK_TOLERANCE_MS } from "../../../src/live/redis/ownershipTransitions";
import { encodeOutcomeState, encodeOutcomeLedger, readOutcomeLedger } from "../../../src/live/redis/outcomeLedger";
import { financialTimingEnrollment } from "./isolatedFinancialTimingEnrollment";
import { readAuthorityFixtureArgs, startOwnedAuthorityRedis } from "./ownedAuthorityRedis";

type RedisFixture = Awaited<ReturnType<typeof startOwnedAuthorityRedis>>;
const rootFields = ["schema", "bootstrap", "state", "reaffirm", "clockMs", "usedBytes", "ledger"] as const;
const text = (value: number) => String(value);
async function clock(server: RedisFixture) {
  const value = await server.oracle.time();
  const now = Number(value[0]) * 1000 + Math.floor(Number(value[1]) / 1000);
  assert.ok(Number.isSafeInteger(now) && now > 0);
  return now;
}
async function root(server: RedisFixture, key: string) {
  const fields = await server.oracle.hmgetBuffer(key, ...rootFields);
  if (!fields.every(Buffer.isBuffer)) throw new Error("Missing schema-4 fixture root");
  return fields;
}
async function durable(server: RedisFixture) {
  const result = await server.oracle.call("WAITAOF", 1, 0, FSYNC_MS);
  assert.ok(Array.isArray(result) && result.length === 2 && result[0] === 1);
}

async function grant(server: RedisFixture, directory: string, fixture: ReturnType<typeof financialTimingEnrollment>, ceiling: number) {
  const { manifest, source, keys, quota, bootstrap } = fixture;
  const { oracle } = server;
  const digest = await enrollIsolatedOwnershipJournal(directory, manifest);
  const journal = await IsolatedOwnershipJournal.open(directory, manifest, digest);
  const scope = journal.lookup(source);
  assert.ok(scope && orderedScope(scope));
  const base = controlRecord(scope, digest, randomUUID());
  const redisKeys = [fixture.root, keys.stream, keys.control];
  const now = await clock(server);
  const initialized = await oracle.eval(outcomeBootstrapScript, 1, fixture.root, quota, text(now), text(now + 10_000), bootstrap);
  assert.ok(typeof initialized === "string" && /^\d+$/.test(initialized));
  await durable(server);

  const mutateSource = async (operation: "reserve" | "initialize" | "ready" | "grant" | "renew",
    prior: string, next: string, coverage: string[] = []) => {
    const fields = await root(server, fixture.root);
    const sampled = await clock(server);
    return oracle.eval(sourceScripts[operation], redisKeys.length, ...redisKeys,
      prior, next, fields[1], fields[2], ...fields, text(sampled), text(sampled + 10_000), ...coverage);
  };
  const reserved = JSON.stringify(base);
  assert.equal(await mutateSource("reserve", "", reserved), "OK");
  await durable(server);
  assert.equal(await mutateSource("initialize", reserved, reserved), "OK");
  await durable(server);
  const ready: SourceControl = { ...base, lifecycle: "ready", revision: "2" };
  const readyBytes = JSON.stringify(ready);
  assert.equal(await mutateSource("ready", reserved, readyBytes), "OK");
  await durable(server);

  const publishing = (expiresAtMs: number): SourceControl => ({ ...ready, lifecycle: "publishing", revision: "3",
    producerFence: "1", expiresAtMs });
  const beyondCeiling = JSON.stringify(publishing(await clock(server) + ceiling + 5_000));
  assert.equal(await mutateSource("grant", readyBytes, beyondCeiling), "conflict");
  assert.equal(await oracle.get(keys.control), readyBytes);
  const changedAge = JSON.stringify({ ...publishing(await clock(server) + ceiling), maxAgeMs: ready.maxAgeMs + 1 });
  assert.equal(await mutateSource("grant", readyBytes, changedAge), "conflict");
  assert.equal(await oracle.get(keys.control), readyBytes);
  let record = publishing(await clock(server) + ceiling);
  let bytes = JSON.stringify(record);
  assert.equal(await mutateSource("grant", readyBytes, bytes), "OK");
  await durable(server);
  assert.equal(await oracle.get(keys.control), bytes);
  assert.ok(decodeControl(bytes, base));

  // Renew exactly the witnessed empty frontier before the first admission.
  // The script uses real Redis time and immutable control bytes; no fake clock.
  const fields = await root(server, fixture.root);
  const proof: unknown = await oracle.eval(sourceScripts.sourceRows, redisKeys.length, ...redisKeys, bytes, fields[2], "renew");
  assert.ok(Array.isArray(proof) && proof.every((item): item is string => typeof item === "string"));
  assert.deepEqual(proof, ["0", ""]);
  await delay(20);
  const lease = { revision: 1, binding: orderDigest("isolated-timing-renewal") };
  const invalid = JSON.stringify({ ...record, expiresAtMs: await clock(server) + ceiling + 5_000, lease });
  assert.equal(await mutateSource("renew", bytes, invalid, proof), "conflict");
  assert.equal(await oracle.get(keys.control), bytes);
  const next = { ...record, expiresAtMs: await clock(server) + ceiling, lease };
  const successor = JSON.stringify(next);
  assert.equal(await mutateSource("renew", bytes, successor, proof), "OK");
  await durable(server);
  record = next;
  bytes = successor;
  const adopted = await oracle.eval(publisherTimeScript, 2, keys.control, keys.stream, bytes);
  assert.ok(typeof adopted === "string" && /^\d+$/.test(adopted));
  assert.ok(decodeControl(bytes, base));
  return { record, bytes, mutateSource, redisKeys };
}

async function run() {
  const { port, approval } = readAuthorityFixtureArgs(process.argv.slice(2));
  const parent = await mkdtemp(join(await realpath(tmpdir()), "coreza-financial-timing-"));
  const parentIdentity = await stat(parent);
  let server: RedisFixture | undefined;
  let complete = false;
  try {
    const data = join(parent, "data"), first = join(parent, "first"), restart = join(parent, "restart");
    await Promise.all([data, first, restart].map(dir => mkdir(dir, { mode: 0o700 })));
    const fixture = financialTimingEnrollment();
    const ordinary = financialTimingEnrollment(false);
    const aclKeys = [fixture.root, fixture.keys.control, ordinary.root, ordinary.keys.control, ordinary.keys.stream];
    const budget = fixture.manifest.authorityBudgetBytes + ordinary.manifest.authorityBudgetBytes;
    server = await startOwnedAuthorityRedis(first, data, port, approval, aclKeys, fixture.keys.stream, budget);
    await server.assertOwned();
    await grant(server, join(parent, "ordinary-journal"), ordinary, ORDERED_LEASE_MS);
    const marked = await grant(server, join(parent, "financial-journal"), fixture, ISOLATED_FINANCIAL_LEASE_MS);

    const time = await clock(server);
    const raw = Buffer.from(JSON.stringify({ version: 1, provenance: fixture.source.provenance, payload: { data: {
      type: "bar", BarSeries: [{ symbol: "TEST", interval: "1Min", bars: [{ time, open: 100, high: 101, low: 99, close: 100, volume: 10 }] }],
    } } }));
    const appended = await server.oracle.eval(appendScript, 2, fixture.keys.control, fixture.keys.stream, marked.bytes, raw);
    assert.ok(Array.isArray(appended) && appended[0] === "appended");
    const entry = parseRedisEntryId(appended[1]);
    assert.ok(entry);
    await durable(server);
    const ownerId = randomUUID();
    const revision = "2" as ActivationRevision;
    const fence = "2" as Fence;
    const prior = await root(server, fixture.root);
    const admit = async (overlong: boolean, expiredDeadline = false) => {
      assert.ok(server);
      const observed = await clock(server);
      const expiry = Math.min(observed + ISOLATED_FINANCIAL_LEASE_MS, marked.record.expiresAtMs,
        Number(entry.split("-", 1)[0]) + marked.record.maxAgeMs);
      const state = encodeOutcomeState({ revision, checkpoint: "bootstrap",
        owner: { id: ownerId, fence, expiresAtMs: expiry + (overlong ? 5_000 : 0) } });
      const ledger = encodeOutcomeLedger([{ entry, raw: raw.toString("base64"), owner: ownerId, fence,
        admittedAt: observed, status: "executing", graph: orderDigest("timing-fixture-graph"), financialNode: "broker" }]);
      return server.oracle.eval(changeOutcomeScript, marked.redisKeys.length, ...marked.redisKeys,
        fixture.quota, ...prior, "admit", marked.bytes, entry, raw, fixture.consumer, ownerId, state, ledger,
        text(expiredDeadline ? observed : observed + 10_000), text(observed), FSYNC_MS + CLOCK_TOLERANCE_MS, "");
    };
    assert.equal(await admit(false, true), "rejected");
    assert.deepEqual(await root(server, fixture.root), prior);
    assert.equal((await server.oracle.xpending(fixture.keys.stream, fixture.source.provenance.consumerGroup) as unknown[])[0], 0);
    assert.equal(await admit(true), "conflict");
    assert.deepEqual(await root(server, fixture.root), prior);
    assert.equal((await server.oracle.xpending(fixture.keys.stream, fixture.source.provenance.consumerGroup) as unknown[])[0], 0);
    const admitted = await admit(false);
    assert.ok(typeof admitted === "string" && /^\d+$/.test(admitted));
    await durable(server);

    const retained = await root(server, fixture.root);
    const bootstrap = decodeActivationBootstrap(fixture.evidence, retained[1]);
    assert.ok(bootstrap);
    const writtenAt = Number(retained[4].toString());
    const ledger = readOutcomeLedger(bootstrap, retained[2], retained[6], writtenAt, "finite", ISOLATED_FINANCIAL_LEASE_MS);
    assert.equal(ledger?.deliveries[0]?.kind, "executing");
    assert.equal(readOutcomeLedger(bootstrap, retained[2], retained[6], writtenAt, "finite", ORDERED_LEASE_MS), null);
    // Pending delivery prevents renewal, even with an otherwise valid successor.
    const premature = JSON.stringify({ ...marked.record, expiresAtMs: await clock(server) + ISOLATED_FINANCIAL_LEASE_MS,
      lease: { revision: 2, binding: marked.record.lease!.binding } });
    assert.equal(await marked.mutateSource("renew", marked.bytes, premature, ["0", ""]), "conflict");
    assert.equal(await server.oracle.get(fixture.keys.control), marked.bytes);

    // Crash the explicitly owned process, then compare exact retained root and PEL.
    // This does not claim that an unresolved financial effect can be replayed.
    const oldRun = server.target.runId;
    await server.stop("SIGKILL");
    server = undefined;
    server = await startOwnedAuthorityRedis(restart, data, port, approval, aclKeys, fixture.keys.stream, budget);
    assert.notEqual(server.target.runId, oldRun);
    assert.deepEqual(await root(server, fixture.root), retained);
    assert.equal(await server.oracle.get(fixture.keys.control), marked.bytes);
    const pending = await server.oracle.xpending(fixture.keys.stream, fixture.source.provenance.consumerGroup) as unknown[];
    assert.equal(pending[0], 1);
    assert.equal(pending[1], entry);
    assert.equal(pending[2], entry);
    complete = true;
  } finally {
    // Match the owned authority harness: preserve evidence on failure, and
    // never remove a directory if startup/teardown ownership was uncertain.
    await server?.stop();
    if (complete) {
      const current = await stat(parent);
      if (current.dev !== parentIdentity.dev || current.ino !== parentIdentity.ino)
        throw new Error("Timing fixture directory identity changed");
      await rm(parent, { recursive: true });
    } else {
      console.error("Inspect private timing fixture evidence at " + parent);
    }
  }
  console.log(JSON.stringify({ status: "completed", scope: "schema4_source_grant_renew_admit_restart",
    financialDispatch: "not_run", outcomeCommitAndAck: "not_run" }));
}

void run().catch(() => {
  console.error("Isolated financial timing Redis fixture failed");
  process.exitCode = 1;
});
