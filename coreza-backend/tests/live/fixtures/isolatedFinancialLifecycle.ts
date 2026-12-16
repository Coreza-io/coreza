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
import type { DeliveryRecord, EventClaim, SourceBinding } from "../../../src/live/eventLedger";
import { sameSourceBinding } from "../../../src/live/protectedDelivery";
import { openIsolatedRedisOwnershipAuthority, type IsolatedOwnershipOptions,
  type IsolatedRedisOwnershipAuthority } from "../../../src/live/redis/redisOwnershipAuthority";
import type { ProtectedPortfolioView } from "../../../src/simulation/PortfolioManager";
import { WorkflowRunnerManager } from "../../../src/services/workflowRunnerManager";

type Publisher = Awaited<ReturnType<typeof openOrderedSourcePublisher>>;
type Committed = Extract<DeliveryRecord, { kind: "committed" }>;
type Scenario = Readonly<{
  source: SourceBinding;
  publisher: Publisher;
  reader: IsolatedRedisOwnershipAuthority;
  renewal: IsolatedOwnershipOptions;
  reaffirmation: IsolatedOwnershipOptions;
  ack: IsolatedOwnershipOptions;
  // Two actual protected input envelopes for one pinned graph. The first must
  // produce ordinary no-effect failure, the second a synthetic submission.
  noEffect: Uint8Array;
  submission: Uint8Array;
  signal?: AbortSignal;
}>;

export async function exerciseIsolatedFinancialLifecycle(scenario: Scenario) {
  const { source, publisher, reader, renewal, reaffirmation, ack, signal } = scenario;
  signal?.throwIfAborted();
  const opening = publisher.continuity();
  assert.ok(opening);
  assert.equal(JSON.parse(opening.control).timingProfile, ISOLATED_FINANCIAL_TIMING);
  assert.notEqual(ack.target.principal, renewal.target.principal);
  assert.notEqual(reaffirmation.target.principal, renewal.target.principal);
  assert.equal(renewal.manifestSha256, opening.manifest);
  assert.equal(ack.manifestSha256, opening.manifest);
  assert.equal(reaffirmation.manifestSha256, opening.manifest);
  assert.equal(ack.journalDirectory, renewal.journalDirectory);
  assert.equal(reaffirmation.journalDirectory, renewal.journalDirectory);
  const manager = WorkflowRunnerManager.getInstance();
  let demanded = false;
  const acknowledgements: Committed[] = [];
  const timings: { status: "failed" | "succeeded"; stepMs: number; ackMs: number; renewalMs: number }[] = [];
  const cancel = () => { publisher.close(); reader.close(); };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    manager.startIsolatedProducerRenewal(renewal, source, reader, publisher, reaffirmation);
    for (const [index, raw] of [scenario.noEffect, scenario.submission].entries()) {
      signal?.throwIfAborted();
      // Cross the event-readiness threshold while the source is idle, then
      // append a NEW fresh event. No old event timestamp is advanced.
      if (index === 1) await delay(ISOLATED_FINANCIAL_LEASE_MS - ISOLATED_FINANCIAL_RUNWAY_MS + 1_000, undefined, { signal });
      const append = await publisher.append(raw);
      assert.equal(append.kind, "appended");
      if (append.kind !== "appended") throw new Error("No confirmed fixture append");
      const start = performance.now();
      let result = await manager.stepIsolatedStrategy(reader, source);
      let renewalMs = 0;
      if (result.kind === "renewal_deferred") {
        demanded = true;
        assert.equal(result.entryId, append.id);
        const waiting = performance.now();
        assert.equal(await result.completion, "adopted");
        renewalMs = performance.now() - waiting;
        signal?.throwIfAborted();
        // Only an explicit subsequent call can admit the same retained row.
        result = await manager.stepIsolatedStrategy(reader, source);
      }
      assert.equal(result.kind, "applied");
      if (result.kind !== "applied" || result.value.kind !== "committed") throw new Error("No committed fixture outcome");
      const committed = result.value;
      assert.equal(committed.claim.delivery.entryId, append.id);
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
        const acknowledged = await authority.recoverOutcome(source, { entryId: append.id, deadline });
        assert.equal(acknowledged.kind, "applied");
        if (acknowledged.kind !== "applied" || acknowledged.value.kind !== "committed" || !acknowledged.value.receipt)
          throw new Error("No independently acknowledged fixture outcome");
        const value = acknowledged.value;
        assert.equal(value.claim.delivery.entryId, append.id);
        assert.equal(value.outcome.status, expected);
        assert.equal(value.receipt.target.kind, "committed");
        if (value.receipt.target.kind !== "committed") throw new Error("Incorrect ACK target");
        assert.deepEqual(value.receipt.target.history, history);
        assert.deepEqual(value.outcome, committed.outcome);
        acknowledgements.push(value);
      } finally {
        await authority.closeAndDrain();
      }
      timings.push({ status: expected, stepMs, renewalMs, ackMs: performance.now() - ackStart });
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

/** Invoke read-only Portfolio operations in an already admitted isolated event.
 * The fixture owner supplies a separately approved financial inspection session
 * and the original claim boundary. This performs no workflow or broker dispatch.
 */
export async function exerciseIsolatedProtectedPortfolioReads(
  inspection: IsolatedRedisOwnershipAuthority,
  claim: EventClaim,
  expected: Pick<ProtectedPortfolioView, "authorityAnchor" | "revision" | "digest">,
  boundary: Readonly<{ deadline: number; signal: AbortSignal; live: () => boolean }>,
  operations: readonly string[],
) {
  const { bindProtectedPortfolioRead } = await import("../../../src/live/protectedPortfolioRead");
  const { PortfolioExecutor } = await import("../../../src/nodes/executors/PortfolioExecutor");
  const view = await inspection.readProtectedPortfolio(claim.delivery.source);
  const reader = bindProtectedPortfolioRead(view, expected, claim, boundary);
  return reader ? operations.map(operation => PortfolioExecutor.executeProtectedRead(reader, claim, operation)) : null;
}
