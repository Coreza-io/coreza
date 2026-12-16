import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveEventIdentity, parseRedisEntryId } from "../../src/live/eventIdentity";
import type { ActivationRevision, Fence } from "../../src/live/eventLedger";
import { orderDigest, resolveOrderRequest } from "../../src/live/orderIdentity";
import { enrollIsolatedOwnershipJournal, IsolatedOwnershipJournal } from "../../src/live/redis/isolatedOwnershipJournal";
import { approvedOrderAction, decodeFinancialState, financialAllocation, fitsSequentialReservation, hasRecoveryCapacity,
  INITIAL_RECOVERY_STATE, nextFinancialState, orderIntent, recoveryTerms, settledOrderPredecessors,
  snapshotFinancialEnrollment, attemptId, type FinancialState, type RetainedOrder } from "../../src/live/redis/orderIntentState";
import { appendRecovery, EMPTY_RECOVERY_BOOK, isPreparedAbort, preparedAbortEvidence, readRecoveryObservation,
  RECOVERY_LEASE_MS, recoveryApprovalDigest, recoveryCompletionReceipt, type RecoveryGrant } from "../../src/live/redis/orderRecovery";
import { encodeRecord } from "../../src/live/redis/recordBytes";
import { financialTimingEnrollment } from "./fixtures/isolatedFinancialTimingEnrollment";

function preparedFixture() {
  const fixture = financialTimingEnrollment();
  const scope = { ...fixture.manifest.scopes[0], root: fixture.root };
  const enrollment = snapshotFinancialEnrollment(fixture.manifest.financial, new Map([[scope.root, scope]]));
  const allocation = financialAllocation(enrollment, scope);
  if (!allocation) throw new Error("Missing allocation");
  const prepare = (entry: string, state: FinancialState, quantity = "40"): RetainedOrder => {
    const entryId = parseRedisEntryId(entry);
    if (!entryId) throw new Error("Invalid entry");
    const action = approvedOrderAction(allocation, deriveEventIdentity(fixture.source.provenance, entryId).eventId, allocation.slots[0]);
    const settledBefore = settledOrderPredecessors(state, allocation.accountKey);
    if (!action || !settledBefore) throw new Error("Unresolved predecessor");
    const intent = orderIntent(allocation, action, resolveOrderRequest({
      account: allocation.account.account, route: "fixture", routeVersion: "v1", operation: "submit", targetOrderId: null,
      instrument: "TESTUSD", venue: "fixture", side: "buy", segment: "spot", orderType: "limit", quantityKind: "absolute",
      requestedQuantity: quantity, quantity, limitPrice: "100", timeInForce: "gtc", feeCap: "0",
    }));
    if (!intent) throw new Error("Invalid fixture intent");
    return { activationRoot: scope.root, accountKey: allocation.accountKey, entryId, preparedAtMs: Number(entry.split("-")[0]),
      settledBefore, intent, attempt: null, unknown: null };
  };
  const order = prepare("10000-0", INITIAL_RECOVERY_STATE);
  const state = nextFinancialState(INITIAL_RECOVERY_STATE, order);
  const terms = recoveryTerms(enrollment, scope, order, state);
  if (!terms) throw new Error("Missing recovery terms");
  const actionId = order.intent.action.actionId;
  const observation = readRecoveryObservation({
    kind: "terminal", account: order.intent.account, clientOrderId: order.intent.clientOrderId, nativeOrderId: null,
    status: "not_submitted", observedAtMs: 11000, quantity: "0", notional: "0", fee: "0",
    coverage: orderDigest("complete isolated coverage"), balances: orderDigest("verified balances"),
    available: { base: "0", quote: "10000" },
  });
  const digest = orderDigest(encodeRecord(observation));
  const approval = { actionId, attemptId: null, generation: enrollment.reconciliationGeneration,
    operatorEvidence: orderDigest("independent approval"), oldSenderIsolated: orderDigest("old sender fenced"), observations: [digest] };
  const priorRootDigest = orderDigest("exact prepared financial root");
  const grant: RecoveryGrant = { fence: 1, ownerId: randomUUID(), journalId: randomUUID(), actionId,
    accountKey: order.accountKey, activationRoot: scope.root, attemptId: null, generation: enrollment.reconciliationGeneration,
    approval: recoveryApprovalDigest(priorRootDigest, scope.root, order.accountKey, approval),
    openedAtMs: 12000, expiresAtMs: 12000 + RECOVERY_LEASE_MS, proof: { version: 1, priorRootDigest, approval } };
  const granted = appendRecovery(EMPTY_RECOVERY_BOOK, { kind: "grant", grant }, terms);
  const observed = appendRecovery(granted, { kind: "observe", actionId, at: 12001, observation, digest }, terms);
  return { fixture, scope, enrollment, prepare, order, state, terms, actionId, grant, observed, observation, digest };
}

describe("protected prepared-order abort", () => {
  test("terminal observation retains the hold; exact witnessed completion releases only the prepared reservation", () => {
    const { order, state, terms, actionId, grant, observed, enrollment, scope, prepare } = preparedFixture();
    expect(order.intent.reservation.debits).toEqual([{ asset: "USD", quantity: "4000" }]);
    expect(observed.orders[actionId].remaining).toEqual(order.intent.reservation.debits);
    expect(observed.orders[actionId].released).toBe(false);
    expect(settledOrderPredecessors({ ...state, recovery: observed }, order.accountKey)).toBeNull();
    const evidence = preparedAbortEvidence(order, observed.orders[actionId], grant.generation);
    if (!evidence) throw new Error("No abort proof");
    const receipt = recoveryCompletionReceipt(observed, actionId, 12002, order);
    if (!receipt) throw new Error("No abort receipt");
    expect(receipt.abortWitness).toBe(orderDigest(evidence));
    const completed = appendRecovery(observed, { kind: "complete", actionId, at: 12002, receipt }, terms);
    expect(completed.orders[actionId]).toMatchObject({
      released: true, remaining: [], lifecycle: "not_submitted", totals: { quantity: "0", notional: "0", fee: "0" },
      risk: { base: "0", quote: "0" }, fills: [], completion: receipt,
    });
    expect(isPreparedAbort(completed.orders[actionId])).toBe(true);
    const retained = { ...state, revision: "5", recovery: completed };
    const decoded = decodeFinancialState(encodeRecord(retained), "5", 12002, enrollment, root => root === scope.root ? scope : undefined);
    expect(decoded).toEqual(retained);
    expect(decoded.actions[actionId]).toEqual(order);
    // No economic predecessor is manufactured and the full allocation remains
    // available to a later action after authority-level witness verification.
    expect(settledOrderPredecessors(decoded, order.accountKey)).toEqual([]);
    const successor = prepare("13000-0", decoded, "100");
    const nextTerms = recoveryTerms(enrollment, scope, successor, decoded);
    if (!nextTerms) throw new Error("Missing successor terms");
    expect(nextTerms.ownedQuote).toBe("10000");
    expect(fitsSequentialReservation(nextTerms)).toBe(true);
    expect(hasRecoveryCapacity(decoded, successor.intent.action.actionId)).toBe(true);
    expect(hasRecoveryCapacity(nextFinancialState(decoded, successor), orderDigest("second economic slot"))).toBe(true);
    expect(appendRecovery(completed, { kind: "complete", actionId, at: 12002, receipt }, terms)).toBe(completed);
  });

  test("missing or altered witness, unknown attempt and non-zero economics cannot be prepared aborts", () => {
    const { fixture, order, actionId, observed, grant, terms } = preparedFixture();
    const view = observed.orders[actionId];
    const receipt = recoveryCompletionReceipt(observed, actionId, 12002, order);
    if (!receipt) throw new Error("Missing receipt");
    const { abortWitness, ...unwitnessed } = receipt;
    expect(() => appendRecovery(observed, { kind: "complete", actionId, at: 12002, receipt: unwitnessed }, terms)).toThrow();
    expect(() => appendRecovery(observed, { kind: "complete", actionId, at: 12002,
      receipt: { ...receipt, abortWitness: orderDigest("wrong witness") } }, terms)).toThrow();
    const attempt = { attemptId: attemptId(actionId), actionId, fingerprint: order.intent.fingerprint, revision: "2" as ActivationRevision,
      authorizedAtMs: 11000, owner: { source: fixture.source,
        ownerId: randomUUID(), fence: "2" as Fence } };
    expect(preparedAbortEvidence({ ...order, attempt }, view, grant.generation)).toBeNull();
    expect(preparedAbortEvidence({ ...order, unknown: { evidence: orderDigest("uncertain send"), recordedAtMs: 11000 } }, view, grant.generation)).toBeNull();
    expect(preparedAbortEvidence(order, { ...view, totals: { ...view.totals, quantity: "0.1" } }, grant.generation)).toBeNull();
    expect(preparedAbortEvidence(order, { ...view, block: { reason: "conflicting_order", evidence: orderDigest("conflict") } }, grant.generation)).toBeNull();
    expect(recoveryCompletionReceipt(observed, actionId, grant.expiresAtMs, order)).toBeNull();
  });
});

const linuxTest = process.platform === "linux" ? test : test.skip;
linuxTest("abort stage and release witnesses are independent, exact and idempotent", async () => {
  const { fixture, order, actionId, observed, grant } = preparedFixture();
  const parent = await mkdtemp(join(await realpath(tmpdir()), "coreza-abort-test-"));
  try {
    const dir = join(parent, "journal");
    const digest = await enrollIsolatedOwnershipJournal(dir, fixture.manifest);
    const journal = await IsolatedOwnershipJournal.open(dir, fixture.manifest, digest);
    const registration = journal.financialJournalScope;
    const evidence = preparedAbortEvidence(order, observed.orders[actionId], grant.generation);
    const receipt = recoveryCompletionReceipt(observed, actionId, 12002, order);
    if (!registration || !evidence || !receipt) throw new Error("Missing abort fixture proof");
    const stage = `financial_abort_${actionId}` as const;
    const release = `financial_abort_release_${actionId}` as const;
    await journal.confirmPreparedAbort(registration, stage, evidence);
    expect((await journal.status(registration, stage, true)).kind).toBe("known");
    expect((await journal.status(registration, release, true)).kind).toBe("fresh");
    const bytes = encodeRecord(["coreza.live.prepared-abort-release.v1", grant.generation, actionId, receipt]);
    await journal.confirmPreparedAbort(registration, release, bytes);
    await journal.confirmPreparedAbort(registration, release, bytes);
    const reopened = await IsolatedOwnershipJournal.open(dir, fixture.manifest, digest);
    const registered = reopened.financialJournalScope;
    if (!registered) throw new Error("Missing reopened registration");
    expect((await reopened.status(registered, release, true)).kind).toBe("known");
    await expect(reopened.confirmPreparedAbort(registered, release, Buffer.from("different proof"))).rejects.toThrow();
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});
