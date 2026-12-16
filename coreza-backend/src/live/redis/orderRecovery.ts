import { decimal } from "../../portfolio/decimal";
import { calculatePositionFill, cashAfterQuoteFill, normalizeFill, type OpenCost } from "../../portfolio/fillAccounting";
import { encodeIdentity, hasExactFields, isCanonicalUuid, readIdentityList } from "../eventIdentity";
import type { ActionId, Sha256Digest } from "../eventLedger";
import { durableFillId, fillScopeParts, isSyntheticNativeId, readFillIdentity, syntheticFillEconomics } from "../fillIdentity";
import { isOrderAlias, isOrderDigest, orderAccountKey, orderAmount, orderDigest, readOrderAccount,
  type SyntheticOrderRequest } from "../orderIdentity";
import type { RetainedOrder } from "./orderIntentState";
import { encodeRecord } from "./recordBytes";

export const MAX_RECOVERY_EVENTS = 22;
export const MAX_RECOVERY_BYTES = 14 * 1024;
export const MAX_RECOVERY_GRANTS = 4;
export const RECOVERY_LEASE_MS = 30_000;
export const MAX_SETTLED_ORDERS = 2;
const MAX_FILLS = 2;
const MAX_EVIDENCE_BYTES = 640;
const MAX_ORDER_RECOVERY_BYTES = 5 * 1024;
const CAPACITY_BLOCK_BYTES = 384;

const TERMINAL = ["filled", "cancelled", "rejected", "not_submitted"] as const;
type Terminal = typeof TERMINAL[number];
type Status = "unknown" | "accepted" | "open" | "partial" | Terminal;
type Quantities = Readonly<{ quantity: string; notional: string; fee: string }>;
type EvidenceBinding = Readonly<{
  account: RetainedOrder["intent"]["account"]; clientOrderId: string; nativeOrderId: string | null;
}>;
type OrderObservation = EvidenceBinding & Readonly<{ kind: "order"; status: "accepted" | "open"; observedAtMs: number }>;
type TerminalObservation = EvidenceBinding & Quantities & Readonly<{
  kind: "terminal"; status: Terminal; observedAtMs: number; coverage: Sha256Digest; balances: Sha256Digest;
  available: Readonly<{ base: string; quote: string }>;
}>;
type FillObservation = Readonly<{
  kind: "fill"; identity: ReturnType<typeof readFillIdentity>; nativeOrderId: string; clientOrderId: string;
  instrument: string; side: "buy" | "sell"; executedAtMs: number; economics: ReturnType<typeof syntheticFillEconomics>;
}>;
type Observation = OrderObservation | TerminalObservation | FillObservation;
type FillReceipt = Readonly<{
  id: Sha256Digest; fingerprint: Sha256Digest; fill: FillObservation; predecessor: Sha256Digest | null; obligation: Sha256Digest;
}>;
export type RecoveryGrant = Readonly<{
  fence: number; ownerId: string; actionId: string; accountKey: string; activationRoot: string;
  attemptId: string | null; generation: string; approval: Sha256Digest; journalId: string;
  openedAtMs: number; expiresAtMs: number;
  proof?: Readonly<{ version: 1; priorRootDigest: Sha256Digest; approval: RecoveryApproval }>;
}>;
export type AllocationSettlement = Readonly<{
  generation: string;
  fillHead: Sha256Digest;
  cash: string;
  position: OpenCost | null;
  fees: string;
  realized: string;
}>;
type ProjectionProof = Readonly<{ digest: Sha256Digest; head: Sha256Digest }>;
type CompletionReceipt = Readonly<{
  version: 1; terminal: Sha256Digest; fillHead: Sha256Digest | null; projection: ProjectionProof | null;
  abortWitness?: Sha256Digest; digest: Sha256Digest;
}>;
type RecoveryEvent =
  | Readonly<{ kind: "grant"; grant: RecoveryGrant }>
  | Readonly<{ kind: "observe"; actionId: string; at: number; observation: Observation; digest?: Sha256Digest; positionRealized?: 1 }>
  | Readonly<{ kind: "capacity"; actionId: string; at: number; evidence: Sha256Digest }>
  | Readonly<{ kind: "project"; actionId: string; at: number; digest: Sha256Digest; head: Sha256Digest }>
  | Readonly<{ kind: "complete"; actionId: string; at: number; receipt?: CompletionReceipt }>;
type RecoveryBlock = Readonly<{ reason: "conflicting_fill" | "conflicting_order" | "unsupported_economics" | "fill_capacity";
  evidence: Sha256Digest }>;
export type RecoveredOrder = Readonly<{
  accountKey: string; nativeOrderId: string | null; lifecycle: Status;
  totals: Quantities; remaining: readonly Readonly<{ asset: string; quantity: string }>[];
  risk: Readonly<{ base: string; quote: string }>;
  fills: readonly FillReceipt[]; terminal: TerminalObservation | null; block: RecoveryBlock | null;
  projection: ProjectionProof | null; released: boolean; completion?: CompletionReceipt; allocation?: AllocationSettlement;
}>;
export type RecoveryBook = Readonly<{
  events: readonly RecoveryEvent[]; grant: RecoveryGrant | null; orders: Readonly<Record<string, RecoveredOrder>>;
}>;
export type RecoveryTerms = Readonly<{
  order: RetainedOrder; request: SyntheticOrderRequest; base: string; quote: string;
  quantityScale: number; priceScale: number; ownedBase: string; ownedQuote: string;
  accountBase: string; accountQuote: string; generation: string; emptyOpening: boolean;
  settlement?: Readonly<{ opening: OpenCost | null; fees: string; realized: string }>;
}>;
type LookupTerms = (id: string, book: RecoveryBook) => RecoveryTerms | undefined;
export const EMPTY_RECOVERY_BOOK: RecoveryBook = { events: [], grant: null, orders: {} };

export class RecoveryCapacity extends Error {}
export class RecoveryWaiting extends Error {}

function demand(condition: unknown): asserts condition {
  if (!condition) throw new TypeError("Invalid isolated order recovery evidence");
}
function timestamp(value: unknown, ceiling = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= ceiling;
}
function terminalStatus(value: unknown): value is Terminal {
  return TERMINAL.some((status) => value === status);
}
function positiveScope(value: unknown): value is string {
  return typeof value === "string" && value.length <= 256;
}

export function readRecoveryObservation(value: unknown): Observation {
  let result: Observation;
  if (hasExactFields(value, ["kind", "identity", "nativeOrderId", "clientOrderId", "instrument", "side", "executedAtMs", "economics"]) &&
      value.kind === "fill") {
    demand(isSyntheticNativeId(value.nativeOrderId) && isOrderAlias(value.clientOrderId) && isOrderAlias(value.instrument) &&
      (value.side === "buy" || value.side === "sell") && timestamp(value.executedAtMs));
    result = { kind: "fill", identity: readFillIdentity(value.identity), nativeOrderId: value.nativeOrderId,
      clientOrderId: value.clientOrderId, instrument: value.instrument, side: value.side, executedAtMs: value.executedAtMs,
      economics: syntheticFillEconomics(value.economics) };
  } else {
    const common = ["kind", "account", "clientOrderId", "nativeOrderId", "status", "observedAtMs"] as const;
    const terminalFields = [...common, "quantity", "notional", "fee", "coverage", "balances", "available"] as const;
    demand(hasExactFields(value, common) || hasExactFields(value, terminalFields));
    const { status, clientOrderId, nativeOrderId, observedAtMs } = value;
    demand(isOrderAlias(clientOrderId) && (nativeOrderId === null || isSyntheticNativeId(nativeOrderId)) && timestamp(observedAtMs));
    const binding = { account: readOrderAccount(value.account), clientOrderId, nativeOrderId };
    if (hasExactFields(value, terminalFields)) {
      demand(value.kind === "terminal" && terminalStatus(status) && isOrderDigest(value.coverage) && isOrderDigest(value.balances) &&
        hasExactFields(value.available, ["base", "quote"]));
      result = { kind: "terminal", ...binding, status, observedAtMs, quantity: orderAmount(value.quantity, true),
        notional: orderAmount(value.notional, true), fee: orderAmount(value.fee, true), coverage: value.coverage, balances: value.balances,
        available: { base: orderAmount(value.available.base, true), quote: orderAmount(value.available.quote, true) } };
    } else {
      demand(value.kind === "order" && (status === "accepted" || status === "open") && nativeOrderId);
      result = { kind: "order", ...binding, status, observedAtMs };
    }
  }
  demand(encodeRecord(result).length <= MAX_EVIDENCE_BYTES);
  return result;
}

export type RecoveryApproval = Readonly<{
  actionId: ActionId; attemptId: string | null; generation: string; operatorEvidence: Sha256Digest;
  oldSenderIsolated: Sha256Digest; observations: readonly Sha256Digest[];
}>;
export function readRecoveryApproval(value: unknown): RecoveryApproval {
  demand(hasExactFields(value, ["actionId", "attemptId", "generation", "operatorEvidence", "oldSenderIsolated", "observations"]) &&
    isOrderDigest(value.actionId) && (value.attemptId === null || isOrderDigest(value.attemptId)) &&
    isCanonicalUuid(value.generation) && isOrderDigest(value.operatorEvidence) && isOrderDigest(value.oldSenderIsolated));
  const observations = readIdentityList(value.observations);
  demand(observations.length <= MAX_RECOVERY_EVENTS && observations.every(isOrderDigest) &&
    new Set(observations).size === observations.length);
  return { actionId: value.actionId as unknown as ActionId, attemptId: value.attemptId, generation: value.generation,
    operatorEvidence: value.operatorEvidence, oldSenderIsolated: value.oldSenderIsolated, observations };
}

export function recoveryApprovalDigest(priorRoot: Sha256Digest, activationRoot: string, accountKey: string,
  approval: RecoveryApproval): Sha256Digest {
  return orderDigest(encodeRecord([priorRoot, activationRoot, accountKey, approval]));
}

function financials(terms: RecoveryTerms, totals: Quantities) {
  const { request, base, quote } = terms;
  const quantity = decimal(request.quantity).sub(totals.quantity);
  const fee = decimal(request.feeCap).sub(totals.fee);
  const buy = request.side === "buy";
  const risk = { base: (buy ? decimal(totals.quantity) : decimal(totals.quantity).neg()).toString(),
    quote: cashAfterQuoteFill("0", request.side, totals.notional, totals.fee).toString() };
  if (quantity.compare("0") < 0 || fee.compare("0") < 0 ||
      [terms.ownedBase, terms.accountBase].some((value) => decimal(value).add(risk.base).compare("0") < 0) ||
      [terms.ownedQuote, terms.accountQuote].some((value) => decimal(value).add(risk.quote).compare("0") < 0)) return null;
  const quoteQuantity = buy ? quantity.mul(request.limitPrice).add(fee) : fee;
  const remaining = [...(!buy && quantity.compare("0") > 0 ? [{ asset: base, quantity: quantity.toString() }] : []),
    ...(quoteQuantity.compare("0") > 0 ? [{ asset: quote, quantity: quoteQuantity.toString() }] : [])];
  return { risk, remaining };
}

function freshOrder(terms: RecoveryTerms): RecoveredOrder {
  const totals = { quantity: "0", notional: "0", fee: "0" };
  return { accountKey: terms.order.accountKey, nativeOrderId: null, lifecycle: "unknown", totals,
    ...financials(terms, totals)!, fills: [], terminal: null, block: null, projection: null, released: false };
}

function economicFingerprint(actionId: string, item: FillObservation) {
  const { quantity, price, notional, fee, feeAsset, mode } = item.economics;
  return orderDigest(encodeIdentity("coreza.live.order.execution.economics", [actionId, item.nativeOrderId, item.clientOrderId,
    item.instrument, item.side, item.executedAtMs, quantity, price, notional, fee, feeAsset, mode]));
}

function terminalEconomics(terms: RecoveryTerms, prior: RecoveredOrder, terminal: TerminalObservation) {
  const risk = financials(terms, terminal)?.risk;
  if (!risk || terminal.observedAtMs < (terms.order.attempt?.authorizedAtMs ?? terms.order.preparedAtMs) ||
      ((terminal.status === "rejected" || terminal.status === "not_submitted") && terminal.quantity !== "0") ||
      (terminal.quantity.split(".")[1]?.length ?? 0) > terms.quantityScale ||
      decimal(terms.accountBase).add(risk.base).compare(terminal.available.base) !== 0 ||
      decimal(terms.accountQuote).add(risk.quote).compare(terminal.available.quote) !== 0) return "conflict";
  const quantity = decimal(terminal.quantity).sub(prior.totals.quantity);
  const notional = decimal(terminal.notional).sub(prior.totals.notional);
  const fee = decimal(terminal.fee).sub(prior.totals.fee);
  if (quantity.compare("0") < 0 || fee.compare("0") < 0) return "conflict";
  if (quantity.compare("0") === 0) return notional.compare("0") === 0 && fee.compare("0") === 0 ? "matched" : "conflict";
  const limit = notional.compare(quantity.mul(terms.request.limitPrice));
  return notional.compare(quantity.mul("1e-" + terms.priceScale)) >= 0 &&
    (terms.request.side === "buy" ? limit <= 0 : limit >= 0) ? "waiting" : "conflict";
}

export function recoveryOpenPosition(terms: RecoveryTerms, position: OpenCost | null): OpenCost | null {
  // An order opened from flat can only buy. Legacy receipts copied aggregate
  // realized P&L into that new position, which has no realized exits.
  return position && terms.settlement?.opening === null ? { ...position, realized: "0" } : position;
}

function settleAllocation(terms: RecoveryTerms, prior: RecoveredOrder, fill: FillObservation,
  fillId: Sha256Digest, fillHead: Sha256Digest, positionRealized: boolean): AllocationSettlement | undefined {
  if (!terms.settlement) return undefined;
  const priorFill = prior.fills.at(-1);
  // Preserve the applied cost-basis order, including executions in the same millisecond.
  demand(!priorFill || (prior.allocation?.fillHead === priorFill.obligation &&
    (priorFill.fill.executedAtMs < fill.executedAtMs ||
      (priorFill.fill.executedAtMs === fill.executedAtMs && priorFill.id < fillId))));
  const before = prior.allocation;
  const retainedPosition = before ? before.position : terms.settlement.opening;
  const position = positionRealized ? recoveryOpenPosition(terms, retainedPosition) : retainedPosition;
  demand(position || before || terms.ownedBase === "0");
  const { quantity, notional, fee } = normalizeFill({ ...fill.economics, cumulative: false });
  demand(quantity === fill.economics.quantity && notional === fill.economics.notional && fee === fill.economics.fee);
  const applied = calculatePositionFill(position ?? undefined, fill.side, quantity, notional, fee, fill.nativeOrderId,
    new Date(fill.executedAtMs).toISOString());
  const realized = decimal(before?.realized ?? terms.settlement.realized).add(applied.realized).toString();
  return { generation: terms.generation, fillHead, cash: cashAfterQuoteFill(before?.cash ?? terms.ownedQuote, fill.side, notional, fee).toString(),
    position: applied.position ? (positionRealized ? applied.position : { ...applied.position, realized }) : null,
    fees: decimal(before?.fees ?? terms.settlement.fees).add(fee).toString(), realized };
}

export function isPreparedAbortObservation(order: RetainedOrder, observation: Observation): boolean {
  return observation.kind === "terminal" && observation.status === "not_submitted" && observation.nativeOrderId === null &&
    observation.clientOrderId === order.intent.clientOrderId && observation.quantity === "0" &&
    observation.notional === "0" && observation.fee === "0";
}

export function contradictsPreparedAbort(order: RetainedOrder, observation: Observation): boolean {
  const account = observation.kind === "fill" ? observation.identity.account : observation.account;
  return orderAccountKey(account) === order.accountKey && observation.clientOrderId === order.intent.clientOrderId &&
    !isPreparedAbortObservation(order, observation);
}

function settle(terms: RecoveryTerms, prior: RecoveredOrder, observation: Observation, book: RecoveryBook,
  proofBearing: boolean, positionRealized: boolean): RecoveredOrder | "waiting" {
  const { order, request, quote } = terms;
  const block = (reason: RecoveryBlock["reason"]): RecoveredOrder => prior.block ? prior :
    { ...prior, block: { reason, evidence: orderDigest(encodeRecord(observation)) } };
  const { nativeOrderId, clientOrderId } = observation;
  const account = observation.kind === "fill" ? observation.identity.account : observation.account;
  demand(orderAccountKey(account) === order.accountKey);
  if (!order.attempt && isPreparedAbort(prior) && contradictsPreparedAbort(order, observation)) {
    return block(observation.kind === "fill" ? "conflicting_fill" : "conflicting_order");
  }
  if (order.settledBefore && nativeOrderId && Object.entries(book.orders).some(([id, item]) =>
    id !== order.intent.action.actionId && item.accountKey === order.accountKey && item.nativeOrderId === nativeOrderId))
    return block("conflicting_order");
  if (observation.kind === "fill") {
    const id = durableFillId(observation.identity);
    const fingerprint = economicFingerprint(order.intent.action.actionId, observation);
    const retained = Object.values(book.orders).flatMap((record) => record.fills).find((fill) => fill.id === id);
    if (retained) return retained.fingerprint === fingerprint ? prior : block("conflicting_fill");
    if (prior.block) return prior;
    const firstScope = prior.fills[0]?.fill.identity.scope;
    if (!order.attempt || observation.executedAtMs < order.attempt.authorizedAtMs || prior.released ||
        clientOrderId !== order.intent.clientOrderId ||
        (prior.nativeOrderId && prior.nativeOrderId !== nativeOrderId) ||
        (firstScope && !encodeRecord(firstScope).equals(encodeRecord(observation.identity.scope))) ||
        observation.instrument !== request.instrument || observation.side !== request.side ||
        fillScopeParts(observation.identity.scope).some(([kind, value]) =>
          value !== (kind === "instrument" ? request.instrument : kind === "order" ? nativeOrderId : request.segment))) {
      return block("conflicting_fill");
    }
    if (prior.fills.length >= MAX_FILLS) return block("fill_capacity");
    const { quantity, price, notional, fee, feeAsset } = observation.economics;
    const priceComparison = decimal(price).compare(request.limitPrice);
    if (feeAsset !== quote || decimal(quantity).mul(price).compare(notional) !== 0 ||
        (quantity.split(".")[1]?.length ?? 0) > terms.quantityScale || (price.split(".")[1]?.length ?? 0) > terms.priceScale ||
        (request.side === "buy" ? priceComparison > 0 : priceComparison < 0)) return block("unsupported_economics");
    const totals = { quantity: decimal(prior.totals.quantity).add(quantity).toString(),
      notional: decimal(prior.totals.notional).add(notional).toString(), fee: decimal(prior.totals.fee).add(fee).toString() };
    const risk = financials(terms, totals);
    if (!risk) return block("unsupported_economics");
    const predecessor = prior.fills.at(-1)?.obligation ?? null;
    const obligation = orderDigest(encodeRecord([order.intent.action.actionId, predecessor, id, fingerprint, observation.executedAtMs]));
    let allocation: AllocationSettlement | undefined;
    try {
      allocation = settleAllocation(terms, prior, observation, id, obligation, positionRealized);
    } catch {
      return block("unsupported_economics");
    }
    if (allocation && (allocation.cash !== decimal(terms.ownedQuote).add(risk.risk.quote).toString() ||
        (allocation.position?.quantity ?? "0") !== decimal(terms.ownedBase).add(risk.risk.base).toString()))
      return block("unsupported_economics");
    // A late execution invalidates completeness and projection evidence. The old
    // terminal observation remains in the retained recovery history.
    return { ...prior, nativeOrderId, lifecycle: terminalStatus(prior.lifecycle) ? prior.lifecycle : "partial", totals, ...risk,
      fills: [...prior.fills, { id, fingerprint, fill: observation, predecessor, obligation }], terminal: null, projection: null,
      ...(allocation && { allocation }) };
  }
  if (prior.block) return prior;
  if (clientOrderId !== order.intent.clientOrderId ||
      (prior.nativeOrderId !== null && prior.nativeOrderId !== nativeOrderId)) return block("conflicting_order");
  if (observation.kind === "order") {
    if (!order.attempt || !nativeOrderId || prior.released) return block("conflicting_order");
    const lifecycle = terminalStatus(prior.lifecycle) || prior.lifecycle === "partial" || prior.lifecycle === "open"
      ? prior.lifecycle : observation.status;
    return prior.nativeOrderId === nativeOrderId && lifecycle === prior.lifecycle ? prior : { ...prior, nativeOrderId, lifecycle };
  }
  const { status } = observation;
  if (prior.terminal && encodeRecord(prior.terminal).equals(encodeRecord(observation))) return prior;
  if (prior.released || prior.terminal ||
      (status === "not_submitted" ? nativeOrderId !== null || prior.totals.quantity !== "0" : !order.attempt || !nativeOrderId) ||
      (status === "rejected" && prior.totals.quantity !== "0") ||
      (status === "filled" && observation.quantity !== request.quantity) ||
      prior.fills.some(({ fill }) => fill.executedAtMs > observation.observedAtMs)) return block("conflicting_order");
  if (proofBearing) {
    const result = terminalEconomics(terms, prior, observation);
    if (result === "waiting") return prior.fills.length < MAX_FILLS ? result : block("fill_capacity");
    if (result === "conflict") return block("conflicting_order");
  } else if (observation.quantity !== prior.totals.quantity || observation.notional !== prior.totals.notional ||
      observation.fee !== prior.totals.fee ||
      decimal(terms.accountBase).add(prior.risk.base).compare(observation.available.base) !== 0 ||
      decimal(terms.accountQuote).add(prior.risk.quote).compare(observation.available.quote) !== 0) return block("conflicting_order");
  return { ...prior, nativeOrderId, lifecycle: status, terminal: observation, projection: null };
}

export function recoveryProjectionHead(order: RecoveredOrder): Sha256Digest {
  return orderDigest(encodeRecord([order.fills.at(-1)?.obligation ?? null, order.terminal?.status ?? null,
    order.terminal?.observedAtMs ?? null, order.terminal?.coverage ?? null, order.terminal?.balances ?? null]));
}

function currentGrantEvents(book: RecoveryBook): readonly RecoveryEvent[] {
  let index = book.events.length - 1;
  while (index >= 0 && book.events[index].kind !== "grant") index--;
  return book.events.slice(index + 1);
}

/** Stable identity shared by the staged FULL and the independently durable
 * reservation release. The complete receipt is separately witnessed; this
 * link never authorizes dispatch or substitutes for that receipt. */
export function preparedAbortOutcomeBinding(order: RetainedOrder, generation: string): Buffer | null {
  if (!order.settledBefore || order.attempt || order.unknown) return null;
  return encodeRecord(["coreza.live.prepared-abort-outcome.v1", generation, order]);
}

/** A retained prepared action has never crossed the durable authorization boundary.
 * This evidence is stable across independently approved recovery grants. The
 * journal must witness it AFTER durable terminal observation, BEFORE release.
 */
export function preparedAbortEvidence(order: RetainedOrder, view: RecoveredOrder, generation: string): Buffer | null {
  const terminal = view.terminal;
  if (!order.settledBefore || order.attempt || order.unknown || !terminal || terminal.status !== "not_submitted" ||
      terminal.clientOrderId !== order.intent.clientOrderId || orderAccountKey(terminal.account) !== order.accountKey ||
      view.accountKey !== order.accountKey || terminal.observedAtMs < order.preparedAtMs ||
      terminal.nativeOrderId !== null || view.nativeOrderId !== null || (view.block && !isPreparedAbort(view)) || view.fills.length ||
      view.projection !== null || view.allocation || view.lifecycle !== "not_submitted" ||
      terminal.quantity !== "0" || terminal.notional !== "0" || terminal.fee !== "0" ||
      view.totals.quantity !== "0" || view.totals.notional !== "0" || view.totals.fee !== "0" ||
      view.risk.base !== "0" || view.risk.quote !== "0") return null;
  return encodeRecord(["coreza.live.prepared-abort.v1", generation, order, terminal]);
}

export function recoveryCompletionReceipt(book: RecoveryBook, actionId: string, at: number,
  preparedOrder?: RetainedOrder): CompletionReceipt | null {
  const grant = book.grant;
  const order = book.orders[actionId];
  if (!grant?.proof || grant.actionId !== actionId || !order?.terminal || order.block ||
      at < grant.openedAtMs || at >= grant.expiresAtMs) return null;
  const events = currentGrantEvents(book);
  const evaluated = new Set(events.flatMap((event) => event.kind === "observe" && event.digest ? [event.digest] : []));
  const approved = grant.proof.approval.observations;
  const terminal = orderDigest(encodeRecord(order.terminal));
  if (evaluated.size !== approved.length || !approved.every((digest) => evaluated.has(digest)) || !evaluated.has(terminal)) return null;
  const fillHead = order.fills.at(-1)?.obligation ?? null;
  const projection = order.projection;
  if (fillHead ? !projection || projection.head !== recoveryProjectionHead(order) ||
      !events.some((event) => event.kind === "project" && event.digest === projection.digest && event.head === projection.head)
    : projection !== null) return null;
  let abortWitness: Sha256Digest | undefined;
  if (preparedOrder) {
    const evidence = preparedAbortEvidence(preparedOrder, order, grant.generation);
    if (!evidence || grant.attemptId !== null || preparedOrder.intent.action.actionId !== actionId ||
        approved.length !== 1 || approved[0] !== terminal) return null;
    abortWitness = orderDigest(evidence);
  }
  const digest = orderDigest(encodeRecord([1, grant.fence, grant.ownerId, grant.journalId, grant.approval, actionId,
    grant.attemptId, approved, terminal, fillHead, projection, at, ...(abortWitness ? [abortWitness] : [])]));
  return { version: 1, terminal, fillHead, projection, ...(abortWitness && { abortWitness }), digest };
}

export function appendRecovery(book: RecoveryBook, event: RecoveryEvent, terms: RecoveryTerms): RecoveryBook {
  const id = terms.order.intent.action.actionId;
  const prior = book.orders[id] ?? freshOrder(terms);
  let grant = book.grant;
  let result = prior;
  if (event.kind === "grant") {
    const next = event.grant;
    demand(next.fence === (book.events.filter(({ kind }) => kind === "grant").length + 1) && next.fence <= MAX_RECOVERY_GRANTS &&
      (!grant || next.openedAtMs >= grant.expiresAtMs) && next.actionId === id && next.accountKey === terms.order.accountKey &&
      next.activationRoot === terms.order.activationRoot && next.attemptId === (terms.order.attempt?.attemptId ?? null) &&
      next.generation === terms.generation && next.expiresAtMs === next.openedAtMs + RECOVERY_LEASE_MS &&
      next.openedAtMs >= (terms.order.attempt?.authorizedAtMs ?? terms.order.preparedAtMs));
    const proof = next.proof;
    demand(!grant || !!grant.proof === !!proof);
    if (proof) demand(proof.approval.actionId === id && proof.approval.attemptId === next.attemptId &&
      proof.approval.generation === next.generation && next.approval === recoveryApprovalDigest(
        proof.priorRootDigest, next.activationRoot, next.accountKey, proof.approval));
    grant = next;
  } else {
    demand(grant && grant.actionId === id && event.actionId === id && event.at >= grant.openedAtMs && event.at < grant.expiresAtMs);
    const proof = grant.proof;
    if (event.kind === "observe") {
      if (event.positionRealized) demand(proof && terms.settlement && event.observation.kind === "fill");
      const time = event.observation.kind === "fill" ? event.observation.executedAtMs : event.observation.observedAtMs;
      demand(time <= event.at && time >= terms.order.preparedAtMs);
      if (proof) {
        const digest = orderDigest(encodeRecord(event.observation));
        demand(event.digest === digest && proof.approval.observations.includes(digest));
        if (prior.block || currentGrantEvents(book).some((item) => item.kind === "observe" && item.digest === digest)) return book;
      } else demand(event.digest === undefined);
      const settled = settle(terms, prior, event.observation, book, !!proof, event.positionRealized === 1);
      if (settled === "waiting") throw new RecoveryWaiting("Additional approved executions are required");
      if (!proof && prior === settled) return book;
      result = settled;
    } else if (event.kind === "capacity") {
      demand(!prior.block && (!proof || proof.approval.observations.includes(event.evidence)));
      result = { ...prior, block: { reason: "fill_capacity", evidence: event.evidence } };
    } else if (event.kind === "project") {
      demand(prior.fills.length > 0 && !prior.block && event.head === recoveryProjectionHead(prior));
      if (terms.settlement) demand(prior.allocation &&
        event.digest === orderDigest(encodeRecord([event.head, prior.allocation])));
      if (prior.projection) {
        demand(prior.projection.digest === event.digest && prior.projection.head === event.head);
        if (!proof || currentGrantEvents(book).some((item) =>
          item.kind === "project" && item.digest === event.digest && item.head === event.head)) return book;
      }
      result = { ...prior, projection: { digest: event.digest, head: event.head } };
    } else {
      demand(!prior.block && prior.terminal && (!prior.fills.length || prior.projection?.head === recoveryProjectionHead(prior)));
      if (proof) {
        const receipt = recoveryCompletionReceipt(book, id, event.at,
          terms.order.settledBefore && !terms.order.attempt ? terms.order : undefined);
        demand(receipt && event.receipt && encodeRecord(receipt).equals(encodeRecord(event.receipt)));
      } else demand(event.receipt === undefined && !(terms.order.settledBefore && !terms.order.attempt));
      if (prior.released) return book;
      result = { ...prior, remaining: [], released: true, ...(event.receipt && { completion: event.receipt }) };
    }
  }
  const next = { events: [...book.events, event], grant, orders: { ...book.orders, [id]: result } };
  checkRecoveryCapacity(next, id, result);
  return next;
}

/** A historical abort receipt stays outside the economic chain after a
 * dispute. Callers that authorize successors must also require no block. */
export function isPreparedAbort(view: RecoveredOrder | undefined): boolean {
  return !!view?.released && !!view.completion?.abortWitness && view.terminal?.status === "not_submitted" &&
    !view.remaining.length && !view.fills.length && view.nativeOrderId === null;
}

/** An approved post-release contradiction fences the account even if the
 * recovery writer stops before recording the observation itself. */
export function hasPreparedAbortDispute(book: RecoveryBook, accountKey: string, actionId?: string): boolean {
  const released = new Map<string, Sha256Digest>();
  for (const event of book.events) {
    if (event.kind === "complete" && event.receipt?.abortWitness) {
      released.set(event.actionId, event.receipt.terminal);
    } else if (event.kind === "grant" && event.grant.accountKey === accountKey &&
        (actionId === undefined || event.grant.actionId === actionId)) {
      const terminal = released.get(event.grant.actionId);
      if (terminal && event.grant.proof?.approval.observations.some(digest => digest !== terminal)) return true;
    }
  }
  return false;
}

function checkRecoveryCapacity(book: RecoveryBook, actionId: string, order: RecoveredOrder, pendingEvents = 0, pendingBytes = 0): void {
  const orderEvents = book.events.filter((item) => item.kind !== "grant" && item.actionId === actionId);
  // Reserve one digest-only block for each slot without a first block, including
  // slots whose grant has yet to be opened.
  const economic = Object.values(book.orders).filter(item => !isPreparedAbort(item));
  const reserved = MAX_SETTLED_ORDERS - economic.filter(item => item.block !== null).length;
  // Aborts still consume bounded grant, action, event and byte capacity.
  if (book.events.length + reserved + pendingEvents > MAX_RECOVERY_EVENTS || economic.length > MAX_SETTLED_ORDERS ||
      Object.keys(book.orders).length > MAX_RECOVERY_GRANTS ||
      encodeRecord([orderEvents, order]).length + pendingBytes + (order.block ? 0 : CAPACITY_BLOCK_BYTES) > MAX_ORDER_RECOVERY_BYTES ||
      encodeRecord(book).length + pendingBytes + reserved * CAPACITY_BLOCK_BYTES > MAX_RECOVERY_BYTES) {
    throw new RecoveryCapacity("Isolated recovery evidence capacity reached");
  }
}

export function preflightRecoveryGrant(book: RecoveryBook, grant: RecoveryGrant, terms: RecoveryTerms): void {
  const proof = grant.proof;
  demand(proof);
  const next = appendRecovery(book, { kind: "grant", grant }, terms);
  const { actionId } = grant;
  const at = Number.MAX_SAFE_INTEGER;
  const digest = proof.priorRootDigest;
  const order = next.orders[actionId];
  const observations = proof.approval.observations.length;
  const observe = encodeRecord({ kind: "observe", actionId, at, observation: {}, digest }).length + 1;
  // Exact observation bytes are checked incrementally once independently supplied.
  if (order.released) {
    checkRecoveryCapacity(next, actionId, order, observations, observations * observe);
    return;
  }
  const projection = { digest, head: digest };
  const receipt: CompletionReceipt = { version: 1, terminal: digest, fillHead: digest, projection,
    ...(terms.order.settledBefore && !terms.order.attempt && { abortWitness: digest }), digest };
  const fixed = encodeRecord([{ kind: "project", actionId, at, ...projection }, { kind: "complete", actionId, at, receipt },
    projection, receipt]).length;
  checkRecoveryCapacity(next, actionId, order, observations + 2, observations * observe + fixed);
}

function readCompletionReceipt(value: unknown): CompletionReceipt {
  const fields = ["version", "terminal", "fillHead", "projection", "digest"] as const;
  demand((hasExactFields(value, fields) || hasExactFields(value, [...fields, "abortWitness"])) && value.version === 1 &&
    isOrderDigest(value.terminal) && (value.fillHead === null || isOrderDigest(value.fillHead)) && isOrderDigest(value.digest));
  const abortWitness = "abortWitness" in value ? value.abortWitness : undefined;
  demand(abortWitness === undefined || isOrderDigest(abortWitness));
  const projection = value.projection;
  demand(projection === null || (hasExactFields(projection, ["digest", "head"]) &&
    isOrderDigest(projection.digest) && isOrderDigest(projection.head)));
  return { version: 1, terminal: value.terminal, fillHead: value.fillHead,
    projection: projection && { digest: projection.digest, head: projection.head },
    ...(abortWitness && { abortWitness }), digest: value.digest };
}

function readRecoveryEvent(value: unknown, maxTime: number): RecoveryEvent {
  if (hasExactFields(value, ["kind", "grant"]) && value.kind === "grant") {
    const item = value.grant;
    const grantFields = ["fence", "ownerId", "actionId", "accountKey", "activationRoot", "attemptId", "generation", "approval",
      "journalId", "openedAtMs", "expiresAtMs"] as const;
    const proofFields = [...grantFields, "proof"] as const;
    demand((hasExactFields(item, grantFields) || hasExactFields(item, proofFields)) &&
      typeof item.fence === "number" && Number.isSafeInteger(item.fence) &&
      isCanonicalUuid(item.ownerId) && isOrderDigest(item.actionId) && isOrderDigest(item.accountKey) && positiveScope(item.activationRoot) &&
      (item.attemptId === null || isOrderDigest(item.attemptId)) && isCanonicalUuid(item.generation) && isOrderDigest(item.approval) &&
      isCanonicalUuid(item.journalId) && timestamp(item.openedAtMs, maxTime) && timestamp(item.expiresAtMs));
    let proof: RecoveryGrant["proof"];
    if (hasExactFields(item, proofFields)) {
      const value = item.proof;
      demand(hasExactFields(value, ["version", "priorRootDigest", "approval"]) && value.version === 1 && isOrderDigest(value.priorRootDigest));
      proof = { version: 1, priorRootDigest: value.priorRootDigest, approval: readRecoveryApproval(value.approval) };
    }
    return { kind: "grant", grant: { fence: item.fence, ownerId: item.ownerId, actionId: item.actionId, accountKey: item.accountKey,
      activationRoot: item.activationRoot, attemptId: item.attemptId, generation: item.generation, approval: item.approval,
      journalId: item.journalId, openedAtMs: item.openedAtMs, expiresAtMs: item.expiresAtMs, ...(proof && { proof }) } };
  }
  const common = ["kind", "actionId", "at"] as const;
  const observed = [...common, "observation"] as const;
  const observedWithDigest = [...observed, "digest"] as const;
  const observedWithPositionRealized = [...observedWithDigest, "positionRealized"] as const;
  if ((hasExactFields(value, observed) || hasExactFields(value, observedWithDigest) ||
      hasExactFields(value, observedWithPositionRealized)) && value.kind === "observe" &&
      isOrderDigest(value.actionId) && timestamp(value.at, maxTime)) {
    const event = { kind: "observe" as const, actionId: value.actionId, at: value.at,
      observation: readRecoveryObservation(value.observation) };
    if (hasExactFields(value, observedWithPositionRealized)) {
      demand(value.positionRealized === 1 && isOrderDigest(value.digest) && event.observation.kind === "fill");
      return { ...event, digest: value.digest, positionRealized: 1 };
    }
    if (!hasExactFields(value, observedWithDigest)) return event;
    demand(isOrderDigest(value.digest));
    return { ...event, digest: value.digest };
  }
  if (hasExactFields(value, [...common, "evidence"]) && value.kind === "capacity" && isOrderDigest(value.actionId) &&
      timestamp(value.at, maxTime) && isOrderDigest(value.evidence))
    return { kind: "capacity", actionId: value.actionId, at: value.at, evidence: value.evidence };
  if (hasExactFields(value, [...common, "digest", "head"]) && value.kind === "project" && isOrderDigest(value.actionId) &&
      timestamp(value.at, maxTime) && isOrderDigest(value.digest) && isOrderDigest(value.head))
    return { kind: "project", actionId: value.actionId, at: value.at, digest: value.digest, head: value.head };
  if (hasExactFields(value, [...common, "receipt"]) && value.kind === "complete" && isOrderDigest(value.actionId) &&
      timestamp(value.at, maxTime)) return { kind: "complete", actionId: value.actionId, at: value.at,
    receipt: readCompletionReceipt(value.receipt) };
  demand(hasExactFields(value, common) && value.kind === "complete" && isOrderDigest(value.actionId) && timestamp(value.at, maxTime));
  return { kind: "complete", actionId: value.actionId, at: value.at };
}

export function decodeRecoveryBook(value: unknown, maxTime: number, lookup: LookupTerms): RecoveryBook {
  demand(hasExactFields(value, ["events", "grant", "orders"]) && encodeRecord(value).length <= MAX_RECOVERY_BYTES);
  let book = EMPTY_RECOVERY_BOOK;
  let priorTime = 0;
  const events = readIdentityList(value.events);
  demand(events.length <= MAX_RECOVERY_EVENTS);
  for (const item of events) {
    const event = readRecoveryEvent(item, maxTime);
    const time = event.kind === "grant" ? event.grant.openedAtMs : event.at;
    const terms = lookup(event.kind === "grant" ? event.grant.actionId : event.actionId, book);
    demand(terms && time >= priorTime);
    const next = appendRecovery(book, event, terms);
    demand(next !== book);
    book = next;
    priorTime = time;
  }
  demand(encodeRecord(book).equals(encodeRecord(value)));
  return book;
}
