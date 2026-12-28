import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveEventIdentity, parseRedisEntryId } from "../../src/live/eventIdentity";
import type { ActivationRevision, Fence, EventClaim } from "../../src/live/eventLedger";
import { FINANCIAL_REJECTIONS, orderAccountKey, orderDigest, resolveOrderRequest, type FinancialNoEffect } from "../../src/live/orderIdentity";
import { enrollIsolatedOwnershipJournal, IsolatedOwnershipJournal, MAX_SCOPES } from "../../src/live/redis/isolatedOwnershipJournal";
import { approvedOrderAction, decodeFinancialState, financialAllocation, fitsSequentialReservation, hasRecoveryCapacity,
  INITIAL_RECOVERY_STATE, nextFinancialState, orderIntent, recoveryTerms, settledOrderPredecessors,
  snapshotFinancialEnrollment, attemptId, type FinancialState, type RetainedOrder } from "../../src/live/redis/orderIntentState";
import { appendRecovery, EMPTY_RECOVERY_BOOK, isPreparedAbort, preparedAbortEvidence, preparedAbortOutcomeBinding, readRecoveryObservation,
  RECOVERY_LEASE_MS, recoveryApprovalDigest, recoveryCompletionReceipt, type RecoveryGrant } from "../../src/live/redis/orderRecovery";
import { encodeRecord } from "../../src/live/redis/recordBytes";
import { PortfolioManager } from "../../src/simulation/PortfolioManager";
import { ProtectedPortfolioContinuity } from "../../src/live/redis/protectedPortfolioContinuity";
import { projectProtectedPortfolio } from "../../src/live/redis/protectedPortfolioProjection";
import { decodeActivationBootstrap } from "../../src/live/redis/activationBootstrap";
import { encodeLiveRecord, scopeDigest, sha256, type LiveScope } from "../../src/live/history/LiveHistoryCodec";
import { completeOutcome, outcomeBootstrapCheckpoint, outcomeGraphDigest, outcomeInput, encodeOutcomeState,
  encodeOutcomeLedger, readOutcomeLedger, type OutcomeRecord } from "../../src/live/redis/outcomeLedger";
import { financialTimingEnrollment } from "./fixtures/isolatedFinancialTimingEnrollment";
import { bindProtectedPortfolioRead, readProtectedPortfolioEvent } from "../../src/live/protectedPortfolioRead";

function preparedFixture(otherMarket = false) {
  const fixture = financialTimingEnrollment();
  const scope = { ...fixture.manifest.scopes[0], root: fixture.root };
  const financial = fixture.manifest.financial!;
  const account = financial.accounts[0];
  const enrollment = snapshotFinancialEnrollment(otherMarket ? { ...financial, accounts: [{
    ...account, balances: [...account.balances, { asset: "OTHER", total: "0", external: "0", spendable: "0" }],
    instruments: [...account.instruments, { ...account.instruments[0], instrument: "OTHERUSD", base: "OTHER" }],
  }] } : financial, new Map([[scope.root, scope]]));
  const allocation = financialAllocation(enrollment, scope);
  if (!allocation) throw new Error("Missing allocation");
  const prepare = (entry: string, state: FinancialState, quantity = "40", instrument = "TESTUSD"): RetainedOrder => {
    const entryId = parseRedisEntryId(entry);
    if (!entryId) throw new Error("Invalid entry");
    const action = approvedOrderAction(allocation, deriveEventIdentity(fixture.source.provenance, entryId).eventId, allocation.slots[0]);
    const settledBefore = settledOrderPredecessors(state, allocation.accountKey);
    if (!action || !settledBefore) throw new Error("Unresolved predecessor");
    const intent = orderIntent(allocation, action, resolveOrderRequest({
      account: allocation.account.account, route: "fixture", routeVersion: "v1", operation: "submit", targetOrderId: null,
      instrument, venue: "fixture", side: "buy", segment: "spot", orderType: "limit", quantityKind: "absolute",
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

  test("a released prepared abort accepts exact witness repair and rejects retained contradictory grants", () => {
    const { order, state, terms, actionId, grant, observed, observation, enrollment, scope } = preparedFixture();
    const receipt = recoveryCompletionReceipt(observed, actionId, 12002, order);
    if (!receipt?.abortWitness || !grant.proof) throw new Error("Missing prepared abort proof");
    const released = appendRecovery(observed, { kind: "complete", actionId, at: 12002, receipt }, terms);
    const priorRootDigest = orderDigest("released financial root");
    const approvalFor = (digest: typeof receipt.terminal) => ({ ...grant.proof!.approval, observations: [digest] });
    const repairApproval = approvalFor(receipt.terminal);
    const repair: RecoveryGrant = { ...grant, fence: 2, ownerId: randomUUID(), journalId: randomUUID(),
      openedAtMs: grant.expiresAtMs, expiresAtMs: grant.expiresAtMs + RECOVERY_LEASE_MS,
      approval: recoveryApprovalDigest(priorRootDigest, scope.root, order.accountKey, repairApproval),
      proof: { version: 1, priorRootDigest, approval: repairApproval } };
    const repairing = appendRecovery(released, { kind: "grant", grant: repair }, terms);
    const reaffirmed = appendRecovery(repairing, { kind: "observe", actionId, at: repair.openedAtMs + 1,
      observation, digest: receipt.terminal }, terms);
    expect(reaffirmed.orders[actionId]).toEqual(released.orders[actionId]);
    expect(decodeFinancialState(encodeRecord({ ...state, revision: "7", recovery: reaffirmed }), "7",
      repair.openedAtMs + 1, enrollment, root => root === scope.root ? scope : undefined).recovery).toEqual(reaffirmed);
    expect(() => appendRecovery(repairing, { kind: "capacity", actionId, at: repair.openedAtMs + 1,
      evidence: receipt.terminal }, terms)).toThrow();

    const retiredApproval = approvalFor(orderDigest("contradictory post-release evidence"));
    const retired: RecoveryGrant = { ...repair,
      approval: recoveryApprovalDigest(priorRootDigest, scope.root, order.accountKey, retiredApproval),
      proof: { version: 1, priorRootDigest, approval: retiredApproval } };
    const next = { kind: "grant" as const, grant: retired };
    expect(() => appendRecovery(released, next, terms)).toThrow();
    const historical = { ...state, revision: "6", recovery: { ...released, grant: retired, events: [...released.events, next] } };
    expect(() => decodeFinancialState(encodeRecord(historical), "6", retired.openedAtMs, enrollment,
      root => root === scope.root ? scope : undefined)).toThrow();
  });

  test("protected portfolio retains the hold and restores availability after confirmed zero-effect release", () => {
    const { order, state, terms, actionId, observed, enrollment, scope } = preparedFixture();
    const prepared = projectProtectedPortfolio(enrollment, scope, state);
    expect(prepared).toMatchObject({ cash: "10000", position: null, realized: "0", fees: "0",
      available: { base: "0", quote: "6000" }, ready: false, readinessReason: "reservation_pending",
      orders: [{ actionId, status: "prepared", released: false, hold: order.intent.reservation.debits }] });
    expect(projectProtectedPortfolio(enrollment, scope, { ...state, recovery: observed })).toMatchObject({
      cash: "10000", available: { base: "0", quote: "6000" }, ready: false });
    const receipt = recoveryCompletionReceipt(observed, actionId, 12002, order);
    if (!receipt) throw new Error("Missing abort proof");
    const completed = appendRecovery(observed, { kind: "complete", actionId, at: 12002, receipt }, terms);
    const released = { ...state, recovery: completed };
    expect(projectProtectedPortfolio(enrollment, scope, released)).toMatchObject({
      cash: "10000", position: null, realized: "0", fees: "0", available: { base: "0", quote: "10000" },
      orders: [{ actionId, status: "not_submitted", released: true, hold: [] }] });
    expect(settledOrderPredecessors(released, order.accountKey)).toEqual([]);
  });

  test("mixed market evidence remains unavailable when a released abort is outside the selected market", () => {
    const { enrollment, scope, order, state, observed, terms, actionId, prepare } = preparedFixture(true);
    expect(projectProtectedPortfolio(enrollment, scope, INITIAL_RECOVERY_STATE)).toBeNull();
    expect(projectProtectedPortfolio(enrollment, scope, state)).toMatchObject({ cash: "10000", instrument: "TESTUSD" });
    const receipt = recoveryCompletionReceipt(observed, actionId, 12002, order);
    if (!receipt) throw new Error("Missing abort receipt");
    const recovery = appendRecovery(observed, { kind: "complete", actionId, at: 12002, receipt }, terms);
    const released = { ...state, revision: "5", recovery };
    expect(projectProtectedPortfolio(enrollment, scope, released)).toBeNull();
    const sameMarket = nextFinancialState(released, prepare("13000-0", released));
    expect(projectProtectedPortfolio(enrollment, scope, sameMarket)).toMatchObject({
      instrument: "TESTUSD", available: { base: "0", quote: "6000" },
    });
    // The historical abort is outside admission's economic chain. The
    // projection still refuses to attribute risk to different assets.
    const mixed = nextFinancialState(released, prepare("13000-0", released, "40", "OTHERUSD"));
    const decoded = decodeFinancialState(encodeRecord(mixed), mixed.revision, 13000, enrollment, root => root === scope.root ? scope : undefined);
    expect(projectProtectedPortfolio(enrollment, scope, decoded)).toBeNull();
  });

  test("a verified revision advances current eligibility and a recreated portfolio rejects stale snapshots", () => {
    const { order, state, enrollment, scope } = preparedFixture();
    const economics = projectProtectedPortfolio(enrollment, scope, state);
    if (!economics) throw new Error("Missing prepared projection");
    const source = scope.evidence.source;
    const { tenantId, workflowId, reportingActivationId: activationId } = source.provenance.activation;
    const identity = { tenantId, workflowId, activationId, source, activationRoot: scope.root, accountKey: order.accountKey,
      authorityAnchor: orderDigest(randomUUID()), generation: enrollment.reconciliationGeneration };
    const unrelated = orderDigest("unrelated account");
    const enrolled = () => ProtectedPortfolioContinuity.forEnrollment(identity.authorityAnchor, identity.generation, [identity.accountKey, unrelated])!;
    const continuity = enrolled();
    const account = continuity.account(identity.accountKey)!;
    const other = continuity.account(unrelated)!;
    const first = { financialRevision: "2", rootDigest: orderDigest("first revision") };
    const next = { financialRevision: "3", rootDigest: orderDigest("next revision") };
    try {
      continuity.observe(first, state);
      const manager = PortfolioManager.protectedInstance(identity, account)!;
      const original = { ...identity, ...economics, revision: first.financialRevision, digest: first.rootDigest };
      const originalView = manager.applyProtectedSettlement(original, manager.protectedReadValidity());
      if (!originalView) throw new Error("Missing verified view");
      expect(PortfolioManager.isVerifiedProtectedView(originalView, true)).toBe(true);

      continuity.observe(next, { ...state, revision: "3" });
      expect(PortfolioManager.isVerifiedProtectedView(originalView, true)).toBe(false);
      expect(PortfolioManager.isVerifiedProtectedView(originalView)).toBe(true);
      expect(manager.applyProtectedSettlement(original, manager.protectedReadValidity())).toBeNull();

      const unrelatedValidity = other.validity;
      PortfolioManager.removeInstance(tenantId, activationId);
      expect(PortfolioManager.isVerifiedProtectedView(originalView)).toBe(false);
      const replacement = PortfolioManager.protectedInstance(identity, enrolled().account(identity.accountKey)!)!;
      expect(replacement.applyProtectedSettlement(original, replacement.protectedReadValidity())).toBeNull();
      const latest = { ...original, revision: next.financialRevision, digest: next.rootDigest };
      expect(replacement.applyProtectedSettlement(latest, replacement.protectedReadValidity())).not.toBeNull();
      expect(other.validity).toBe(unrelatedValidity);
    } finally {
      PortfolioManager.removeInstance(tenantId, activationId);
    }
  });

  test("a decoded release revokes both enrolled workflows before its independent witnesses finish", () => {
    const { fixture, order, state, scope, actionId, grant, observed, terms } = preparedFixture();
    const source = scope.evidence.source;
    const sibling = financialTimingEnrollment(true, source);
    const control = financialTimingEnrollment(true, source);
    const scopes = [scope, { ...sibling.manifest.scopes[0], root: sibling.root }, { ...control.manifest.scopes[0], root: control.root }];
    const byRoot = new Map(scopes.map(item => [item.root, item]));
    const financial = fixture.manifest.financial!;
    const separate = { ...financial.accounts[0], account: { ...financial.accounts[0].account, accountId: "separate-account" },
      routes: [{ route: "separate-route", version: "v1" }] };
    const unrelated = orderAccountKey(separate.account);
    const allocation = financial.allocations[0];
    const enrollment = snapshotFinancialEnrollment({ ...financial, accounts: [financial.accounts[0], separate], allocations: [
      { ...allocation, owned: [{ asset: "USD", quantity: "6000" }] },
      { ...allocation, activationRoot: sibling.root, owned: [{ asset: "USD", quantity: "4000" }] },
      { ...allocation, activationRoot: control.root, accountKey: unrelated },
    ] }, byRoot);
    const authorityAnchor = orderDigest(randomUUID());
    const generation = enrollment.reconciliationGeneration;
    const continuity = ProtectedPortfolioContinuity.forEnrollment(authorityAnchor, generation,
      enrollment.allocations.map(({ accountKey }) => accountKey))!;
    const account = continuity.account(order.accountKey)!;
    const other = continuity.account(unrelated)!;
    const prior = { financialRevision: state.revision, rootDigest: orderDigest("prior") };
    const next = { financialRevision: "5", rootDigest: orderDigest("released") };
    const receipt = recoveryCompletionReceipt(observed, actionId, 12002, order);
    if (!receipt) throw new Error("Missing prepared fixture");
    const recovery = appendRecovery(observed, { kind: "complete", actionId, at: 12002, receipt }, terms);
    const released = { ...state, revision: next.financialRevision, recovery };
    const boundary = { deadline: Number.MAX_SAFE_INTEGER, signal: new AbortController().signal, live: () => true };
    try {
      continuity.observe(prior, state);
      const readers = scopes.map((participant) => {
        const { source } = participant.evidence;
        const { tenantId, workflowId, reportingActivationId: activationId } = source.provenance.activation;
        const { accountKey } = financialAllocation(enrollment, participant)!;
        const identity = { tenantId, workflowId, activationId, source, activationRoot: participant.root, accountKey,
          authorityAnchor, generation };
        const economics = projectProtectedPortfolio(enrollment, participant, state);
        const raw = Buffer.from(JSON.stringify({ version: 1, provenance: source.provenance, payload: { data: {
          type: "bar", BarSeries: [{ symbol: "TEST", interval: "1Min",
            bars: [{ time: 10000, open: 100, high: 101, low: 99, close: 100, volume: 10 }] }],
        } } }));
        const input = outcomeInput(source, order.entryId, raw, true);
        if (!input || !economics) throw new Error("Missing enrolled projection or event input");
        const event: EventClaim = { ...input, predecessor: outcomeBootstrapCheckpoint(), admittedAtMs: 10000,
          admittedBy: { source, ownerId: randomUUID(), fence: "2" as Fence } };
        const portfolio = PortfolioManager.protectedInstance(identity, continuity.account(accountKey)!)!;
        const validity = portfolio.protectedReadValidity();
        const settlement = { ...identity, ...economics, revision: prior.financialRevision, digest: prior.rootDigest };
        const view = portfolio.applyProtectedSettlement(settlement, validity);
        const reader = bindProtectedPortfolioRead(view, settlement, event, boundary);
        if (!view || !reader) throw new Error("Missing enrolled event read");
        expect(readProtectedPortfolioEvent(reader, event)).toBe(view);
        return { portfolio, validity, settlement, view, reader, event };
      });
      const [first, second, independent] = readers;
      expect(first.portfolio).not.toBe(second.portfolio);
      expect(first.view.workflowId).not.toBe(second.view.workflowId);
      expect(first.view.activationRoot).not.toBe(second.view.activationRoot);
      expect(first.view.accountKey).toBe(second.view.accountKey);
      expect(independent.view.accountKey).not.toBe(first.view.accountKey);
      expect(readers.map(({ view }) => view.cash)).toEqual(["6000", "4000", "10000"]);
      const ordinary = { financialRevision: "3", rootDigest: orderDigest("ordinary grant") };
      const granted = { ...state, revision: ordinary.financialRevision,
        recovery: appendRecovery(EMPTY_RECOVERY_BOOK, { kind: "grant", grant }, terms) };
      continuity.inspectSafety(ordinary, granted);
      expect(continuity.isCurrent(prior.financialRevision, prior.rootDigest)).toBe(true);
      continuity.observe(ordinary, granted);
      for (const { reader, event, view, settlement } of readers) {
        expect(readProtectedPortfolioEvent(reader, event)).toBe(view);
        expect(bindProtectedPortfolioRead(view, settlement, { ...event }, boundary)).toBeNull();
      }
      const staleFailure = continuity.captureInvalidation();
      const unrelatedValidity = other.validity;

      const decoded = decodeFinancialState(encodeRecord(released), next.financialRevision, 12002, enrollment,
        root => byRoot.get(root));
      continuity.inspectSafety(next, decoded);
      for (const { reader, event, view, settlement } of [first, second]) {
        expect(readProtectedPortfolioEvent(reader, event)).toBeNull();
        expect(bindProtectedPortfolioRead(view, settlement, { ...event }, boundary)).toBeNull();
      }
      expect(readProtectedPortfolioEvent(independent.reader, independent.event)).toBe(independent.view);
      expect(other.validity).toBe(unrelatedValidity);
      expect(continuity.isCurrent(ordinary.financialRevision, ordinary.rootDigest)).toBe(true);
      expect(continuity.isCurrent(next.financialRevision, next.rootDigest)).toBe(false);

      continuity.observe(ordinary, granted);
      expect(account.isCurrent(ordinary.financialRevision, ordinary.rootDigest)).toBe(false);
      continuity.observe(next, decoded, [actionId]);
      expect(account.isCurrent(next.financialRevision, next.rootDigest)).toBe(false);
      continuity.observe(next, decoded);
      expect(account.isCurrent(next.financialRevision, next.rootDigest)).toBe(true);
      expect(first.portfolio.applyProtectedSettlement({ ...first.settlement, revision: next.financialRevision, digest: next.rootDigest },
        first.validity)).toBeNull();
      const restoredValidity = account.validity;
      staleFailure(order.accountKey);
      expect(account.validity).toBe(restoredValidity);
      continuity.inspectSafety({ financialRevision: "6", rootDigest: orderDigest("ordinary successor") }, { ...released, revision: "6" });
      expect(account.validity).toBe(restoredValidity);
      [first, second].forEach(({ portfolio, settlement, event }, index) => {
        const economics = projectProtectedPortfolio(enrollment, scopes[index], decoded)!;
        const latest = { ...settlement, ...economics, revision: next.financialRevision, digest: next.rootDigest };
        const view = portfolio.applyProtectedSettlement(latest, portfolio.protectedReadValidity());
        const claim = { ...event };
        const reader = bindProtectedPortfolioRead(view, latest, claim, boundary);
        if (!view || !reader) throw new Error("Missing reverified event read");
        expect(readProtectedPortfolioEvent(reader, claim)).toBe(view);
      });
      expect(readProtectedPortfolioEvent(independent.reader, independent.event)).toBe(independent.view);
    } finally {
      for (const { evidence: { source } } of scopes) {
        const { tenantId, reportingActivationId } = source.provenance.activation;
        PortfolioManager.removeInstance(tenantId, reportingActivationId);
      }
    }
  });

  test("conflicting decoded receipts stay fenced across enrollment reuse before verification", () => {
    const { state, order, enrollment } = preparedFixture();
    const anchor = orderDigest(randomUUID());
    const enroll = () => ProtectedPortfolioContinuity.forEnrollment(anchor, enrollment.reconciliationGeneration, [order.accountKey])!;
    const initial = { financialRevision: state.revision, rootDigest: orderDigest("verified") };
    const next = { financialRevision: "5", rootDigest: orderDigest("decoded") };
    const later = { ...state, revision: "5" };
    enroll().observe(initial, state);
    enroll().inspectSafety(next, later);
    enroll().inspectSafety({ financialRevision: "6", rootDigest: orderDigest("later decoded") }, { ...state, revision: "6" });
    enroll().inspectSafety({ ...next, rootDigest: orderDigest("conflicting") }, later);
    enroll().observe(next, later);
    expect(enroll().account(order.accountKey)!.isCurrent(next.financialRevision, next.rootDigest)).toBe(false);
  });

  test("decoded ordinary order blocks revoke a shared account without revoking other allocations", () => {
    const { order, state, terms, actionId, grant, observed, enrollment, scope } = preparedFixture();
    const complete = recoveryCompletionReceipt(observed, actionId, 12002, order);
    if (!complete) throw new Error("Missing abort fixture");
    const released = appendRecovery(observed, { kind: "complete", actionId, at: 12002, receipt: complete }, terms);
    const priorRootDigest = orderDigest("original release");
    const digest = orderDigest("identity conflict");
    const unrelated = orderDigest("unrelated");
    const releaseState = { ...state, recovery: released, revision: "5" };
    const conflictState = nextFinancialState(releaseState, order, {
      actionId: order.intent.action.actionId, evidence: digest, reason: "identity_conflict", recordedAtMs: 12002,
    });
    for (const sample of [conflictState]) {
      const continuity = ProtectedPortfolioContinuity.forEnrollment(orderDigest(randomUUID()), enrollment.reconciliationGeneration,
        [order.accountKey, unrelated])!;
      const account = continuity.account(order.accountKey)!;
      const other = continuity.account(unrelated)!;
      const receipt = { financialRevision: "5", rootDigest: priorRootDigest };
      continuity.observe(receipt, releaseState);
      const accountBefore = account.validity;
      const otherBefore = other.validity;
      const decoded = decodeFinancialState(encodeRecord(sample), sample.revision, grant.expiresAtMs, enrollment,
        root => root === scope.root ? scope : undefined);
      continuity.inspectSafety({ financialRevision: sample.revision, rootDigest: orderDigest(encodeRecord(decoded)) }, decoded);
      expect(account.validity).not.toBe(accountBefore);
      expect(other.validity).toBe(otherBefore);
      expect(account.isCurrent(receipt.financialRevision, receipt.rootDigest)).toBe(false);
      expect(other.isCurrent(receipt.financialRevision, receipt.rootDigest)).toBe(true);
    }
  });

  test("bounded registration reclaims ordinary slots and retains an untracked-observation latch", () => {
    jest.isolateModules(() => {
      const { ProtectedPortfolioContinuity: Registry } = jest.requireActual<typeof import("../../src/live/redis/protectedPortfolioContinuity")>(
        "../../src/live/redis/protectedPortfolioContinuity");
      const reserve = (index: number, keys = ["account", "other"]) => Registry.forEnrollment(String(index), "generation", keys);
      const tracked = Array.from({ length: MAX_SCOPES }, (_, index) => reserve(index)!);
      const deref = WeakRef.prototype.deref;
      const expired = new Set<unknown>();
      const weakRefs = jest.spyOn(WeakRef.prototype, "deref").mockImplementation(function (this: WeakRef<object>) {
        const entry = deref.call(this);
        return expired.has(entry) ? undefined : entry;
      });
      try {
        expect(reserve(0, ["other", "account"])).toBe(tracked[0]);
        expect(reserve(0, ["account"])).toBeUndefined();
        expect(reserve(0, ["account", "other", "extra"])).toBeUndefined();
        tracked[0].markConflict();
        tracked[3].markConflict();
        expired.add(tracked[0]);
        expired.add(tracked[3]);
        expect(reserve(MAX_SCOPES)).toBeUndefined();
        expect(reserve(0)).toBe(tracked[0]);
        expect(reserve(3)).toBe(tracked[3]);
        expired.add(tracked[1]);
        expect(reserve(MAX_SCOPES)).toBeDefined();
        expect(reserve(MAX_SCOPES + 1)).toBeUndefined();
        Registry.noteUntrackedObservation();
        expired.add(tracked[2]);
        expect(reserve(MAX_SCOPES + 1)).toBeUndefined();
        expect(reserve(0)).toBe(tracked[0]);
      } finally {
        weakRefs.mockRestore();
      }
    });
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

test("a prepared-abort FULL retains the exact failed event and link without claiming a disposition", () => {
  const { fixture, order, grant } = preparedFixture();
  const binding = preparedAbortOutcomeBinding(order, grant.generation);
  if (!binding) throw new Error("Missing prepared binding");
  const link = orderDigest(binding);
  expect(preparedAbortOutcomeBinding(order, randomUUID())).not.toEqual(binding);
  expect(preparedAbortOutcomeBinding({ ...order, preparedAtMs: order.preparedAtMs + 1 }, grant.generation)).not.toEqual(binding);
  expect(preparedAbortOutcomeBinding({ ...order, unknown: { evidence: orderDigest("unknown"), recordedAtMs: 11000 } }, grant.generation)).toBeNull();
  const raw = Buffer.from(JSON.stringify({ version: 1, provenance: fixture.source.provenance, payload: { data: {
    type: "bar", BarSeries: [{ symbol: "TEST", interval: "1Min", bars: [{ time: 10000, open: 100, high: 101, low: 99, close: 100, volume: 10 }] }],
  } } }));
  const input = outcomeInput(fixture.source, order.entryId, raw, true);
  if (!input) throw new Error("Invalid event input");
  const owner = { id: randomUUID(), fence: "2" as Fence, expiresAtMs: 40000 };
  const claim: EventClaim = { ...input, predecessor: outcomeBootstrapCheckpoint(), admittedAtMs: 10000,
    admittedBy: { source: fixture.source, ownerId: owner.id, fence: owner.fence } };
  const graph = { nodes: [{ id: "trigger" }, { id: "broker" }], edges: [{ source: "trigger", target: "broker" }], nodeClusters: [] };
  const reason = FINANCIAL_REJECTIONS.prepared_aborted;
  const result = { success: false, error: { message: reason }, executionOrder: ["trigger", "broker"],
    nodeResults: { trigger: { status: "success", data: {} }, broker: { status: "error", data: null, error: reason } } };
  const evidence: FinancialNoEffect = { nodeId: "broker", actionId: order.intent.action.actionId,
    reason: "prepared_aborted", fingerprint: order.intent.fingerprint, financialRevision: "2",
    financialRootDigest: orderDigest("prepared root"), preparedAbort: link };
  const { preparedAbort, ...missing } = evidence;
  expect(completeOutcome(claim, 1, 10002, result, graph, "0", undefined, undefined, missing)).toBeNull();
  expect(completeOutcome(claim, 1, 10002, result, graph, "0", undefined, undefined,
    { ...evidence, reason: "account_blocked" })).toBeNull();
  expect(completeOutcome(claim, 1, 10002, { ...result, executionOrder: ["broker", "broker"] }, graph,
    "0", undefined, undefined, evidence)).toBeNull();
  const complete = completeOutcome(claim, 1, 10002, result, graph, "0", undefined, undefined, evidence);
  if (!complete) throw new Error("Missing exact FULL");
  expect(complete.outcome.actionIds).toEqual([]);
  expect(complete.outcome.status).toBe("failed");
  const staged: OutcomeRecord = { entry: order.entryId, raw: raw.toString("base64"), owner: owner.id, fence: owner.fence,
    admittedAt: claim.admittedAtMs, status: "executing", graph: outcomeGraphDigest(graph), financialNode: "broker",
    completion: { at: 10002, checkpoint: complete.checkpoint.state, full: complete.payload, failed: true, noEffect: evidence } };
  const bootstrap = decodeActivationBootstrap(fixture.evidence, fixture.bootstrap);
  if (!bootstrap) throw new Error("Missing bootstrap");
  const state = encodeOutcomeState({ revision: "3" as ActivationRevision, checkpoint: "bootstrap", owner });
  const ledger = readOutcomeLedger(bootstrap, state, encodeOutcomeLedger([staged]), 10003);
  expect(ledger?.deliveries[0].kind).toBe("executing");
  expect(ledger?.records[0].ack).toBeUndefined();
  const changed = { ...staged, completion: { ...staged.completion!, noEffect: { ...evidence, preparedAbort: orderDigest("wrong link") } } };
  expect(readOutcomeLedger(bootstrap, state, encodeOutcomeLedger([changed]), 10003)).toBeNull();
  const final = readOutcomeLedger(bootstrap, encodeOutcomeState({ revision: "4" as ActivationRevision, checkpoint: order.entryId, owner }),
    encodeOutcomeLedger([{ ...staged, status: "committed" }]), 10004);
  // Decoding is structural only; the authority independently gates commit
  // and ACK on the release link. Never treat this codec as a release proof.
  expect(final?.deliveries[0]).toMatchObject({ kind: "committed", receipt: null, outcome: complete.outcome });

  const scope: LiveScope = { source: fixture.source, generation: randomUUID(), sink: "linked-runtime/v1" };
  const journalReservation = { generation: scope.generation, binding: scopeDigest(scope), fence: randomUUID(),
    entry: order.entryId, event: claim.identity.eventId, run: claim.identity.runId, sequence: "1" };
  const frame = encodeLiveRecord(scope, "1", { entry: order.entryId, status: "failed",
    started_at: new Date(10000).toISOString(), completed_at: new Date(10002).toISOString(),
    node_count: graph.nodes.length, edge_count: graph.edges.length, variable_revision: "0",
    error_message: reason, result: Buffer.from(complete.payload.base64, "base64") });
  const { binding: journalBinding, event, run, sequence } = journalReservation;
  const journalReceipt = { binding: journalBinding, event, run, sequence, hash: sha256(frame), bytes: frame.length, at: 10003 };
  const withReceipt = readOutcomeLedger(bootstrap, state,
    encodeOutcomeLedger([{ ...staged, journalReservation, journalReceipt }]), 10003);
  expect(withReceipt?.records[0]).toMatchObject({ journalReservation, journalReceipt });
  expect(withReceipt?.deliveries[0].kind).toBe("executing");
  expect(readOutcomeLedger(bootstrap, state, encodeOutcomeLedger([{ ...staged, journalReservation }]), 10003)).toBeNull();
  expect(readOutcomeLedger(bootstrap, state, encodeOutcomeLedger([{ ...staged, journalReservation,
    journalReceipt: { ...journalReceipt, sequence: "2" } }]), 10003)).toBeNull();
  expect(readOutcomeLedger(bootstrap, state, encodeOutcomeLedger([{ ...staged,
    journalReservation: { ...journalReservation, generation: randomUUID() }, journalReceipt }]), 10003)).toBeNull();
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
    const binding = preparedAbortOutcomeBinding(order, grant.generation);
    if (!binding) throw new Error("Missing outcome link");
    const link = orderDigest(binding);
    expect(await journal.verifiedPreparedAbortLink(actionId, link)).toBe(false);
    await journal.confirmPreparedAbort(registration, stage, evidence);
    expect(await journal.verifiedPreparedAbortLink(actionId, link)).toBe(false);
    expect((await journal.status(registration, stage, true)).kind).toBe("known");
    expect((await journal.status(registration, release, true)).kind).toBe("fresh");
    const bytes = encodeRecord(["coreza.live.prepared-abort-release.v1", grant.generation, actionId, receipt]);
    await journal.confirmPreparedAbort(registration, release, bytes);
    await journal.confirmPreparedAbort(registration, release, bytes);
    expect(await journal.verifiedPreparedAbortLink(actionId, link)).toBe(false);
    await journal.confirmPreparedAbort(registration, `financial_abort_link_${actionId}`, binding);
    expect(await journal.verifiedPreparedAbortLink(actionId, link)).toBe(true);
    await expect(journal.verifiedPreparedAbortLink(actionId, orderDigest("wrong binding"))).rejects.toThrow();
    const reopened = await IsolatedOwnershipJournal.open(dir, fixture.manifest, digest);
    const registered = reopened.financialJournalScope;
    if (!registered) throw new Error("Missing reopened registration");
    expect((await reopened.status(registered, release, true)).kind).toBe("known");
    expect(await reopened.verifiedPreparedAbortLink(actionId, link)).toBe(true);
    await expect(reopened.confirmPreparedAbort(registered, release, Buffer.from("different proof"))).rejects.toThrow();
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});
