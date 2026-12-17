// Opt-in scenario driver for independently provisioned schema-4 financial
// participants. It deliberately does not manufacture a SQL graph claim,
// journal witness, Redis ACL grant or financial storage continuity approval.
// The caller must own the disposable Redis + SQL environment and enroll the
// terminal Broker graph and independent principals before invoking this.
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { ISOLATED_FINANCIAL_TIMING, ISOLATED_FINANCIAL_LEASE_MS, ISOLATED_FINANCIAL_RUNWAY_MS,
  OUTCOME_ACK_BUDGET_MS } from "../../../market-stream-service/ordered-source.cjs";
import type { openOrderedSourcePublisher } from "../../../market-stream-service/src/live/orderedSourcePublisher";
import type { DeliveryLocator, DeliveryRecord, Sha256Digest, SourceBinding } from "../../../src/live/eventLedger";
import { parseRedisEntryId } from "../../../src/live/eventIdentity";
import { sameSourceBinding } from "../../../src/live/protectedDelivery";
import { openIsolatedRedisOwnershipAuthority, type IsolatedOwnershipOptions,
  type IsolatedPortfolioFixtureBarrier, type IsolatedRedisOwnershipAuthority } from "../../../src/live/redis/redisOwnershipAuthority";
import { WorkflowRunnerManager } from "../../../src/services/workflowRunnerManager";

type Publisher = Awaited<ReturnType<typeof openOrderedSourcePublisher>>;
type Committed = Extract<DeliveryRecord, { kind: "committed" }>;
type PortfolioExercise = Readonly<{
  inspection: IsolatedOwnershipOptions;
  revision: string;
  cash: Readonly<Record<string, number>>;
}>;
type Scenario = Readonly<{
  source: SourceBinding;
  publisher: Publisher;
  reader: IsolatedRedisOwnershipAuthority;
  renewal: IsolatedOwnershipOptions;
  ack: IsolatedOwnershipOptions;
  // Two actual protected input envelopes for one pinned graph. The first must
  // produce ordinary no-effect failure, the second a synthetic submission.
  noEffect: Uint8Array;
  submission: Uint8Array;
  portfolio?: PortfolioExercise;
  signal?: AbortSignal;
}>;

export async function exerciseIsolatedFinancialLifecycle(scenario: Scenario) {
  const { source, publisher, reader, renewal, ack, signal } = scenario;
  signal?.throwIfAborted();
  const opening = publisher.continuity();
  assert.ok(opening);
  assert.equal(JSON.parse(opening.control).timingProfile, ISOLATED_FINANCIAL_TIMING);
  assert.notEqual(ack.target.principal, renewal.target.principal);
  assert.equal(renewal.manifestSha256, opening.manifest);
  assert.equal(ack.manifestSha256, opening.manifest);
  assert.equal(ack.journalDirectory, renewal.journalDirectory);
  const manager = WorkflowRunnerManager.getInstance();
  let demanded = false;
  const acknowledgements: Committed[] = [];
  const timings: { status: "failed" | "succeeded"; stepMs: number; ackMs: number; renewalMs: number; portfolioMs?: number }[] = [];
  const cancel = () => { publisher.close(); reader.close(); };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    manager.startIsolatedProducerRenewal(renewal, source, reader, publisher);
    for (const [index, raw] of [scenario.noEffect, scenario.submission].entries()) {
      signal?.throwIfAborted();
      // Cross the event-readiness threshold while the source is idle, then
      // append a NEW fresh event. No old event timestamp is advanced.
      if (index === 1) await delay(ISOLATED_FINANCIAL_LEASE_MS - ISOLATED_FINANCIAL_RUNWAY_MS + 1_000, undefined, { signal });
      const append = await publisher.append(raw);
      assert.equal(append.kind, "appended");
      if (append.kind !== "appended") throw new Error("No confirmed fixture append");
      const entryId = parseRedisEntryId(append.id);
      if (!entryId) throw new Error("Invalid fixture stream entry");
      const start = performance.now();
      const portfolio = index === 0 ? scenario.portfolio : undefined;
      const step = () => portfolio ? stepWithPortfolio(manager, reader, { source, entryId }, portfolio) :
        manager.stepIsolatedStrategy(reader, source).then(result => ({ result, portfolioMs: undefined, portfolioFailure: undefined }));
      let completed = await step();
      let { result } = completed;
      let renewalMs = 0;
      if (result.kind === "renewal_deferred") {
        demanded = true;
        assert.equal(result.entryId, entryId);
        const waiting = performance.now();
        assert.equal(await result.completion, "adopted");
        renewalMs = performance.now() - waiting;
        signal?.throwIfAborted();
        // Only an explicit subsequent call can admit the same retained row.
        completed = await step();
        result = completed.result;
      }
      assert.equal(result.kind, "applied");
      if (result.kind !== "applied" || result.value.kind !== "committed") throw new Error("No committed fixture outcome");
      const committed = result.value;
      assert.equal(committed.claim.delivery.entryId, entryId);
      const expected = index === 0 ? "failed" : "succeeded";
      assert.equal(committed.outcome.status, expected);
      assert.equal(committed.receipt, null);
      assert.equal(committed.outcome.fullHistory.kind, "pending");
      if (committed.outcome.fullHistory.kind !== "pending") throw new Error("No exact retained FULL payload");
      const history = committed.outcome.fullHistory.history;
      const stepMs = performance.now() - start;
      const current = publisher.continuity();
      assert.ok(current);
      const ackStart = performance.now();
      const deadline = ackStart + OUTCOME_ACK_BUDGET_MS;
      const timeout = AbortSignal.timeout(OUTCOME_ACK_BUDGET_MS);
      const ackSignal = AbortSignal.any([timeout, ...(signal ? [signal] : []), ...(ack.signal ? [ack.signal] : [])]);
      const authority = await openIsolatedRedisOwnershipAuthority({ ...ack, signal: ackSignal, authorize: async (identity, openingSignal) => {
        const approval = await ack.authorize(identity, openingSignal, source, "recoverOutcome");
        const entry = approval?.scopes[0];
        return approval?.session === "outcomeAck" && approval.scopes.length === 1 && entry &&
          sameSourceBinding(entry.source, source) && entry.ordered?.kind === "inspect" &&
          entry.ordered.recovery?.control === current.control && !entry.ordered.recovery.reclaim ? approval : null;
      } });
      try {
        const acknowledged = await authority.recoverOutcome(source, { entryId, deadline });
        assert.equal(acknowledged.kind, "applied");
        if (acknowledged.kind !== "applied" || acknowledged.value.kind !== "committed")
          throw new Error("No independently acknowledged fixture outcome");
        const value = acknowledged.value;
        const receipt = value.receipt;
        if (!receipt || receipt.target.kind !== "committed") throw new Error("Incorrect ACK target");
        assert.equal(value.claim.delivery.entryId, entryId);
        assert.equal(value.outcome.status, expected);
        assert.deepEqual(receipt.target.history, history);
        assert.deepEqual(value.outcome, committed.outcome);
        acknowledgements.push(value);
      } finally {
        await authority.closeAndDrain();
      }
      if (completed.portfolioFailure) throw completed.portfolioFailure.error;
      timings.push({ status: expected, stepMs, renewalMs, ackMs: performance.now() - ackStart,
        ...(completed.portfolioMs !== undefined && { portfolioMs: completed.portfolioMs }) });
    }
    assert.ok(demanded, "Scenario must exercise demand-driven renewal, not only first-grant execution");
    assert.notEqual(acknowledgements[0].claim.identity.eventId, acknowledgements[1].claim.identity.eventId);
    return { status: "completed" as const, timings, entries: acknowledgements.map(value => value.claim.delivery.entryId) };
  } finally {
    signal?.removeEventListener("abort", cancel);
    publisher.close();
    await reader.closeAndDrain();
  }
}

/** A03/A25: use a fresh, idle disposable scope with no background recovery
 * pass and a valid financial input. The independent reporter must prove the
 * row is still unread (not merely that FULL is missing) after Stop.
 */
export async function exerciseIsolatedStopWithUnread({ source, publisher, reader, control, reporting, submission }: Readonly<{
  source: SourceBinding; publisher: Publisher; reader: IsolatedRedisOwnershipAuthority;
  control: IsolatedOwnershipOptions; reporting: IsolatedOwnershipOptions; submission: Uint8Array;
}>) {
  const manager = WorkflowRunnerManager.getInstance();
  assert.equal(reader.status, "ready");
  assert.ok(publisher.continuity());
  const inspect = async () => {
    const authority = await openIsolatedRedisOwnershipAuthority({ ...reporting, authorize: async (identity, signal) => {
      const approval = await reporting.authorize(identity, signal, source, "report");
      const binding = approval?.scopes[0];
      return approval?.session === "outcomeReporting" && approval.scopes.length === 1 && binding &&
        sameSourceBinding(binding.source, source) && binding.ordered?.kind === "inspect" && !binding.ordered.recovery
        ? approval : null;
    } });
    try {
      const observed = await authority.inspectOrderedSource(source);
      assert.equal(observed.kind, "verified");
      if (observed.kind !== "verified") throw new Error("Missing independent source coverage");
      return observed;
    } finally {
      await authority.closeAndDrain();
    }
  };
  try {
    const appended = await publisher.append(submission);
    if (appended.kind !== "appended") throw new Error("Missing confirmed unread input");
    const entryId = parseRedisEntryId(appended.id);
    assert.ok(entryId);
    const before = await inspect();
    assert.equal(before.count, 1, "Use an empty independently enrolled source");
    assert.equal(before.assessment.oldestUnread, entryId);
    assert.equal(before.assessment.oldestPending, null);
    const result = await manager.stopIsolatedStrategy(control, source, reader, publisher, () => {
      // This driver is the sole input caller; there is no upstream task to stop.
    });
    assert.equal(result.kind, "deferred", "An unread suffix is not a clean stop");
    assert.notEqual(reader.status, "ready");
    assert.equal(publisher.continuity(), null);
    const after = await inspect();
    assert.equal(after.count, before.count);
    assert.equal(after.assessment.oldestUnread, entryId);
    assert.equal(after.assessment.oldestPending, null);
    return { status: "completed" as const, entryId };
  } finally {
    publisher.close();
    await reader.closeAndDrain();
  }
}

/** Wait for the actual admission barrier and always release it before waiting for FULL. */
async function stepWithPortfolio(manager: WorkflowRunnerManager, owner: IsolatedRedisOwnershipAuthority,
  delivery: DeliveryLocator, exercise: PortfolioExercise) {
  let admit!: IsolatedPortfolioFixtureBarrier["admitted"];
  let release!: () => void;
  const admitted = new Promise<Parameters<IsolatedPortfolioFixtureBarrier["admitted"]>[0]>(resolve => { admit = resolve; });
  const released = new Promise<void>(resolve => { release = resolve; });
  let portfolioMs: number | undefined;
  let portfolioFailure: { error: unknown } | undefined;
  let assertRevoked: ((atDecision?: boolean) => void) | undefined;
  let checkedAtDecision = false;
  const step = manager.stepIsolatedStrategy(owner, delivery.source, { entryId: delivery.entryId, admitted: admit, released,
    decisionStarted: () => {
      try {
        assertRevoked?.(true);
        checkedAtDecision = !!assertRevoked;
      } catch (error) {
        portfolioFailure ??= { error };
      }
    },
  });
  try {
    const boundary = await Promise.race([admitted, step.then(() => null)]);
    if (boundary) {
      const started = performance.now();
      assertRevoked = await exerciseIsolatedProtectedPortfolioReads(owner, delivery, exercise, boundary);
      portfolioMs = performance.now() - started;
    }
  } catch (error) {
    portfolioFailure = { error };
  } finally {
    release();
  }
  const result = await step;
  try {
    assertRevoked?.();
    if (result.kind === "applied") assert.ok(checkedAtDecision, "A committed fixture step must check revocation at the Broker decision");
  } catch (error) {
    portfolioFailure ??= { error };
  }
  return { result, portfolioMs, portfolioFailure };
}

async function exerciseIsolatedProtectedPortfolioReads(owner: IsolatedRedisOwnershipAuthority, delivery: DeliveryLocator,
  { inspection, revision, cash }: PortfolioExercise, boundary: Readonly<{ deadline: number; signal: AbortSignal }>) {
  const { PortfolioExecutor } = await import("../../../src/nodes/executors/PortfolioExecutor");
  const { source } = delivery;
  const signal = inspection.signal ? AbortSignal.any([inspection.signal, boundary.signal]) : boundary.signal;
  const approved: { digest?: Sha256Digest } = {};
  const authority = await openIsolatedRedisOwnershipAuthority({ ...inspection, signal, authorize: async (identity, openingSignal) => {
    const approval = await inspection.authorize(identity, openingSignal, source, "inspectFinancial");
    const binding = approval?.scopes[0];
    if (approval?.session !== "financialInspection" || !binding || approval.scopes.length !== 1 ||
        !sameSourceBinding(binding.source, source) || !approval.financial?.rootDigest) return null;
    approved.digest = approval.financial.rootDigest;
    return approval;
  } });
  try {
    const view = await authority.readProtectedPortfolio(source);
    assert.ok(view && approved.digest);
    const expected = { revision, digest: approved.digest };
    assert.equal(owner.openProtectedPortfolioEvent(delivery, null, expected), null);
    assert.equal(owner.openProtectedPortfolioEvent(delivery, view, { ...expected, revision: "0" }), null);
    assert.equal(owner.openProtectedPortfolioEvent(delivery, view, { ...expected, digest: "" }), null);
    const wrongEntry = parseRedisEntryId("0-1")!;
    assert.notEqual(wrongEntry, delivery.entryId);
    assert.equal(owner.openProtectedPortfolioEvent({ ...delivery, entryId: wrongEntry }, view, expected), null);
    const wrongSource = { ...source, authority: { ...source.authority, epoch: source.authority.epoch + "-other" } };
    assert.equal(owner.openProtectedPortfolioEvent({ ...delivery, source: wrongSource }, view, expected), null);
    assert.ok(performance.now() < boundary.deadline && !signal.aborted);
    const access = owner.openProtectedPortfolioEvent(delivery, view, expected);
    assert.ok(access);
    const { claim, reader } = access;
    assert.equal(claim.delivery.entryId, delivery.entryId);
    for (const operation of ["get_cash", "get_cash"]) {
      const result = PortfolioExecutor.executeProtectedRead(reader, claim, operation);
      assert.equal(result.status, "success");
      assert.deepEqual(result.data, { cash });
    }
    assert.equal(PortfolioExecutor.executeProtectedRead(reader, claim, "get_cash", view.quote + "-other").status, "error");
    for (const operation of ["get_position", "get_equity", "get_portfolio", "get_trades", "update_mtm", "sync_order_event", "create_portfolio"])
      assert.equal(PortfolioExecutor.executeProtectedRead(reader, claim, operation).status, "error");
    assert.equal(owner.openProtectedPortfolioEvent(delivery, view, expected), null);
    return (atDecision = false) => {
      if (atDecision) assert.ok(performance.now() < boundary.deadline && !signal.aborted);
      assert.equal(PortfolioExecutor.executeProtectedRead(reader, claim, "get_cash").status, "error");
      assert.equal(owner.openProtectedPortfolioEvent(delivery, view, expected), null);
    };
  } finally {
    await authority.closeAndDrain();
  }
}
