import { decimal } from "../../portfolio/decimal";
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
}>;
type RecoveryEvent =
  | Readonly<{ kind: "grant"; grant: RecoveryGrant }>
  | Readonly<{ kind: "observe"; actionId: string; at: number; observation: Observation }>
  | Readonly<{ kind: "capacity"; actionId: string; at: number; evidence: Sha256Digest }>
  | Readonly<{ kind: "project"; actionId: string; at: number; digest: Sha256Digest; head: Sha256Digest }>
  | Readonly<{ kind: "complete"; actionId: string; at: number }>;
type RecoveryBlock = Readonly<{ reason: "conflicting_fill" | "conflicting_order" | "unsupported_economics" | "fill_capacity";
  evidence: Sha256Digest }>;
export type RecoveredOrder = Readonly<{
  accountKey: string; nativeOrderId: string | null; lifecycle: Status;
  totals: Quantities; remaining: readonly Readonly<{ asset: string; quantity: string }>[];
  risk: Readonly<{ base: string; quote: string }>;
  fills: readonly FillReceipt[]; terminal: TerminalObservation | null; block: RecoveryBlock | null;
  projection: Readonly<{ digest: Sha256Digest; head: Sha256Digest }> | null; released: boolean;
}>;
export type RecoveryBook = Readonly<{
  events: readonly RecoveryEvent[]; grant: RecoveryGrant | null; orders: Readonly<Record<string, RecoveredOrder>>;
}>;
export type RecoveryTerms = Readonly<{
  order: RetainedOrder; request: SyntheticOrderRequest; base: string; quote: string;
  quantityScale: number; priceScale: number; ownedBase: string; ownedQuote: string;
  accountBase: string; accountQuote: string; generation: string; emptyOpening: boolean;
}>;
type LookupTerms = (id: string) => RecoveryTerms | undefined;
export const EMPTY_RECOVERY_BOOK: RecoveryBook = { events: [], grant: null, orders: {} };

export class RecoveryCapacity extends Error {}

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

function financials(terms: RecoveryTerms, totals: Quantities) {
  const { request, base, quote } = terms;
  const quantity = decimal(request.quantity).sub(totals.quantity);
  const fee = decimal(request.feeCap).sub(totals.fee);
  const buy = request.side === "buy";
  const risk = { base: (buy ? decimal(totals.quantity) : decimal(totals.quantity).neg()).toString(),
    quote: (buy ? decimal(totals.notional).neg() : decimal(totals.notional)).sub(totals.fee).toString() };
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

function settle(terms: RecoveryTerms, prior: RecoveredOrder, observation: Observation, book: RecoveryBook): RecoveredOrder {
  const { order, request, quote } = terms;
  const block = (reason: RecoveryBlock["reason"]): RecoveredOrder => prior.block ? prior :
    { ...prior, block: { reason, evidence: orderDigest(encodeRecord(observation)) } };
  const { nativeOrderId, clientOrderId } = observation;
  const account = observation.kind === "fill" ? observation.identity.account : observation.account;
  demand(orderAccountKey(account) === order.accountKey);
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
    // A late execution invalidates completeness and projection evidence. The old
    // terminal observation remains in the retained recovery history.
    return { ...prior, nativeOrderId, lifecycle: terminalStatus(prior.lifecycle) ? prior.lifecycle : "partial", totals, ...risk,
      fills: [...prior.fills, { id, fingerprint, fill: observation, predecessor, obligation }], terminal: null, projection: null };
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
      (status === "filled" && prior.totals.quantity !== request.quantity) ||
      observation.quantity !== prior.totals.quantity || observation.notional !== prior.totals.notional ||
      observation.fee !== prior.totals.fee ||
      prior.fills.some(({ fill }) => fill.executedAtMs > observation.observedAtMs) ||
      decimal(terms.accountBase).add(prior.risk.base).compare(observation.available.base) !== 0 ||
      decimal(terms.accountQuote).add(prior.risk.quote).compare(observation.available.quote) !== 0) return block("conflicting_order");
  return { ...prior, nativeOrderId, lifecycle: status, terminal: observation, projection: null };
}

export function recoveryProjectionHead(order: RecoveredOrder): Sha256Digest {
  return orderDigest(encodeRecord([order.fills.at(-1)?.obligation ?? null, order.terminal?.status ?? null,
    order.terminal?.observedAtMs ?? null, order.terminal?.coverage ?? null, order.terminal?.balances ?? null]));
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
    grant = next;
  } else {
    demand(grant && grant.actionId === id && event.actionId === id && event.at >= grant.openedAtMs && event.at < grant.expiresAtMs);
    if (event.kind === "observe") {
      const time = event.observation.kind === "fill" ? event.observation.executedAtMs : event.observation.observedAtMs;
      demand(time <= event.at && time >= terms.order.preparedAtMs);
      result = settle(terms, prior, event.observation, book);
      if (prior === result) return book;
    } else if (event.kind === "capacity") {
      demand(!prior.block);
      result = { ...prior, block: { reason: "fill_capacity", evidence: event.evidence } };
    } else if (event.kind === "project") {
      demand(prior.fills.length > 0 && !prior.block && event.head === recoveryProjectionHead(prior));
      if (prior.projection?.digest === event.digest && prior.projection.head === event.head) return book;
      demand(!prior.projection);
      result = { ...prior, projection: { digest: event.digest, head: event.head } };
    } else {
      demand(!prior.block && prior.terminal && (!prior.fills.length || prior.projection?.head === recoveryProjectionHead(prior)));
      if (prior.released) return book;
      result = { ...prior, remaining: [], released: true };
    }
  }
  const next = { events: [...book.events, event], grant, orders: { ...book.orders, [id]: result } };
  const orderEvents = next.events.filter((item) => item.kind !== "grant" && item.actionId === id);
  // Reserve one digest-only block for each slot without a first block, including
  // slots whose grant has yet to be opened.
  const reserved = MAX_SETTLED_ORDERS - Object.values(next.orders).filter((order) => order.block !== null).length;
  if (next.events.length + reserved > MAX_RECOVERY_EVENTS || Object.keys(next.orders).length > MAX_SETTLED_ORDERS ||
      encodeRecord([orderEvents, result]).length + (result.block ? 0 : CAPACITY_BLOCK_BYTES) > MAX_ORDER_RECOVERY_BYTES ||
      encodeRecord(next).length + reserved * CAPACITY_BLOCK_BYTES > MAX_RECOVERY_BYTES) {
    throw new RecoveryCapacity("Isolated recovery evidence capacity reached");
  }
  return next;
}

function readRecoveryEvent(value: unknown, maxTime: number): RecoveryEvent {
  if (hasExactFields(value, ["kind", "grant"]) && value.kind === "grant") {
    const item = value.grant;
    demand(hasExactFields(item, ["fence", "ownerId", "actionId", "accountKey", "activationRoot", "attemptId", "generation", "approval",
      "journalId", "openedAtMs", "expiresAtMs"]) && typeof item.fence === "number" && Number.isSafeInteger(item.fence) &&
      isCanonicalUuid(item.ownerId) && isOrderDigest(item.actionId) && isOrderDigest(item.accountKey) && positiveScope(item.activationRoot) &&
      (item.attemptId === null || isOrderDigest(item.attemptId)) && isCanonicalUuid(item.generation) && isOrderDigest(item.approval) &&
      isCanonicalUuid(item.journalId) && timestamp(item.openedAtMs, maxTime) && timestamp(item.expiresAtMs));
    return { kind: "grant", grant: { fence: item.fence, ownerId: item.ownerId, actionId: item.actionId, accountKey: item.accountKey,
      activationRoot: item.activationRoot, attemptId: item.attemptId, generation: item.generation, approval: item.approval,
      journalId: item.journalId, openedAtMs: item.openedAtMs, expiresAtMs: item.expiresAtMs } };
  }
  const common = ["kind", "actionId", "at"] as const;
  if (hasExactFields(value, [...common, "observation"]) && value.kind === "observe" &&
      isOrderDigest(value.actionId) && timestamp(value.at, maxTime)) return { kind: "observe", actionId: value.actionId, at: value.at,
    observation: readRecoveryObservation(value.observation) };
  if (hasExactFields(value, [...common, "evidence"]) && value.kind === "capacity" && isOrderDigest(value.actionId) &&
      timestamp(value.at, maxTime) && isOrderDigest(value.evidence))
    return { kind: "capacity", actionId: value.actionId, at: value.at, evidence: value.evidence };
  if (hasExactFields(value, [...common, "digest", "head"]) && value.kind === "project" && isOrderDigest(value.actionId) &&
      timestamp(value.at, maxTime) && isOrderDigest(value.digest) && isOrderDigest(value.head))
    return { kind: "project", actionId: value.actionId, at: value.at, digest: value.digest, head: value.head };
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
    const terms = lookup(event.kind === "grant" ? event.grant.actionId : event.actionId);
    demand(terms && time >= priorTime);
    const next = appendRecovery(book, event, terms);
    demand(next !== book);
    book = next;
    priorTime = time;
  }
  demand(encodeRecord(book).equals(encodeRecord(value)));
  return book;
}
