import { isDeepStrictEqual } from "node:util";
import { decimal } from "../../portfolio/decimal";
import type { OpenCost } from "../../portfolio/fillAccounting";
import { deriveEventIdentity, hasExactFields, isCanonicalUuid, parseRedisEntryId, readIdentityList } from "../eventIdentity";
import type {
  ActionId, ActionIdentity, ActivationRevision, DispatchAttempt, Fence, OrderIntent, OrderReservation,
  PhysicalBrokerAccount, RecoveryDurabilityTarget, RedisEntryId, Sha256Digest, SourceBinding,
} from "../eventLedger";
import {
  deriveOrderAction, deriveOrderAttemptId, isOrderAlias, isOrderDigest, MAX_ORDER_REQUEST_BYTES, orderAccountKey, orderAmount,
  readOrderAccount, readOrderSlot, resolveOrderRequest, orderDigest, type OrderSlot, type ResolvedOrder,
} from "../orderIdentity";
import { sameSourceBinding } from "../protectedDelivery";
import { incrementOwnershipCounter } from "./activationState";
import { decodeRecord, encodeRecord } from "./recordBytes";
import { decodeRecoveryBook, EMPTY_RECOVERY_BOOK, MAX_SETTLED_ORDERS, preparedAbortEvidence, isPreparedAbort, type RecoveredOrder, type RecoveryBook,
  type RecoveryTerms } from "./orderRecovery";

// One domain per independently approved standalone target/DB, even across journals and epochs.
export const FINANCIAL_ROOT = "coreza:live:v1:isolated-financial-domain";
export const NATIVE_FINANCIAL_INITIAL = '{"revision":"1","actions":{},"archive":{"records":0,"indexes":0,"fences":0,"bytes":0,"commitment":""}}';
export const FINANCIAL_LIMIT = 256 * 1024;
export const FINANCIAL_RECOVERY_RESERVE = 16 * 1024;
export const MAX_FINANCIAL_ACTIONS = 12;
const MAX_ACTION_BYTES = 16 * 1024;
const MIN_QUOTA = MAX_FINANCIAL_ACTIONS * MAX_ACTION_BYTES + FINANCIAL_RECOVERY_RESERVE + 2048;

type AccountBalance = Readonly<{ asset: string; total: string; external: string; spendable: string }>;
type AssetQuantity = Readonly<{ asset: string; quantity: string }>;
type Instrument = Readonly<{
  instrument: string; venue: string; base: string; quote: string;
  quantityScale: number; priceScale: number; quoteFeeCap: string;
}>;
type Account = Readonly<{
  account: PhysicalBrokerAccount;
  readiness: "reconciled";
  coexistence: "single_tenant" | "approved_shared_synthetic";
  routes: readonly Readonly<{ route: string; version: string }>[];
  balances: readonly AccountBalance[];
  instruments: readonly Instrument[];
}>;
type Allocation = Readonly<{
  activationRoot: string;
  accountKey: string;
  owned: readonly AssetQuantity[];
  slots: readonly OrderSlot[];
  openingBasis?: readonly Readonly<{ asset: string; cost: string; entryFees: string; entryOrderId: string; entryTime: string }>[];
}>;
export type FinancialEnrollment = Readonly<{
  version: 1 | 2;
  domainId: string;
  quotaBytes: number;
  initialEvidence: Sha256Digest;
  reconciliationGeneration: string;
  isolation: "exclusive_synthetic";
  accounts: readonly Account[];
  allocations: readonly Allocation[];
}>;
export type FinancialScope = Readonly<{ root: string; evidence: Readonly<{ source: SourceBinding }>;
  admission?: Readonly<{ kind: string }> }>;
type RegisteredAllocation = Allocation & Readonly<{ scope: FinancialScope; account: Account }>;
type RetainedAttempt = DispatchAttempt & Readonly<{ revision: ActivationRevision; authorizedAtMs: number }>;
type FinancialBlock = Readonly<{
  actionId: ActionId;
  reason: "identity_conflict" | "unknown_effect";
  evidence: Sha256Digest;
  recordedAtMs: number;
}>;
type SettledPredecessor = Readonly<{ actionId: ActionId; digest: Sha256Digest }>;
export type RetainedOrder = Readonly<{
  activationRoot: string;
  accountKey: string;
  entryId: RedisEntryId;
  preparedAtMs: number;
  settledBefore?: readonly SettledPredecessor[];
  intent: OrderIntent;
  attempt: RetainedAttempt | null;
  unknown: Readonly<{ evidence: Sha256Digest; recordedAtMs: number }> | null;
}>;
export type FinancialState = Readonly<{
  revision: string;
  actions: Readonly<Record<string, RetainedOrder>>;
  blocks: Readonly<Record<string, FinancialBlock>>;
  recovery?: RecoveryBook;
}>;
export type OrderEvidence = RetainedOrder & Readonly<{
  status: "prepared" | "dispatch_authorized" | "unknown" | "conflict";
  accountBlock: FinancialBlock["reason"] | "blocked" | null;
  block: FinancialBlock | null;
  target: Extract<RecoveryDurabilityTarget, { kind: "order_intent" }>;
  recovery?: RecoveredOrder;
  recoveryProof?: "legacy_unqualified" | "version_1";
}>;
export const INITIAL_FINANCIAL_STATE: FinancialState = { revision: "1", actions: {}, blocks: {} };
export const INITIAL_RECOVERY_STATE: FinancialState = { ...INITIAL_FINANCIAL_STATE, recovery: EMPTY_RECOVERY_BOOK };

function requireFinancial(condition: unknown): asserts condition {
  if (!condition) throw new TypeError("Invalid isolated financial evidence");
}

function list(value: unknown, max: number, min = 1): unknown[] {
  const items = readIdentityList(value);
  requireFinancial(items.length >= min && items.length <= max);
  return items;
}

function unique<T>(entries: readonly T[], key: (item: T) => string): void {
  requireFinancial(new Set(entries.map(key)).size === entries.length);
}

function scale(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 18;
}

export function snapshotFinancialEnrollment(value: unknown, scopes: ReadonlyMap<string, FinancialScope>): FinancialEnrollment {
  requireFinancial(hasExactFields(value, [
    "version", "domainId", "quotaBytes", "initialEvidence", "reconciliationGeneration", "isolation", "accounts", "allocations",
  ]));
  const { domainId, quotaBytes, initialEvidence, reconciliationGeneration } = value;
  requireFinancial((value.version === 1 || value.version === 2) && isCanonicalUuid(domainId) && typeof quotaBytes === "number" &&
    Number.isSafeInteger(quotaBytes) && quotaBytes >= MIN_QUOTA && quotaBytes <= FINANCIAL_LIMIT &&
    isOrderDigest(initialEvidence) && isCanonicalUuid(reconciliationGeneration) && value.isolation === "exclusive_synthetic");
  const accounts = list(value.accounts, 2).map((entry) => {
    requireFinancial(hasExactFields(entry, ["account", "readiness", "coexistence", "routes", "balances", "instruments"]) &&
      entry.readiness === "reconciled" && (entry.coexistence === "single_tenant" || entry.coexistence === "approved_shared_synthetic"));
    const account = readOrderAccount(entry.account);
    requireFinancial(account.broker === "synthetic" && account.environment === "isolated");
    const routes = list(entry.routes, 4).map((routeEntry) => {
      requireFinancial(hasExactFields(routeEntry, ["route", "version"]) &&
        isOrderAlias(routeEntry.route) && isOrderAlias(routeEntry.version));
      return { route: routeEntry.route, version: routeEntry.version };
    });
    const balances = list(entry.balances, 16).map((raw) => {
      requireFinancial(hasExactFields(raw, ["asset", "total", "external", "spendable"]) && isOrderAlias(raw.asset));
      const total = orderAmount(raw.total, true), external = orderAmount(raw.external, true);
      const spendable = orderAmount(raw.spendable, true);
      requireFinancial(decimal(total).sub(external).compare(spendable) >= 0);
      return { asset: raw.asset, total, external, spendable };
    });
    unique(balances, ({ asset }) => asset);
    const instruments = list(entry.instruments, 4).map((raw) => {
      requireFinancial(hasExactFields(raw, ["instrument", "venue", "base", "quote", "quantityScale", "priceScale", "quoteFeeCap"]) &&
        isOrderAlias(raw.instrument) && isOrderAlias(raw.venue) && isOrderAlias(raw.base) && isOrderAlias(raw.quote) &&
        raw.base !== raw.quote && scale(raw.quantityScale) && scale(raw.priceScale) &&
        balances.some(({ asset }) => asset === raw.base) && balances.some(({ asset }) => asset === raw.quote));
      return { instrument: raw.instrument, venue: raw.venue, base: raw.base, quote: raw.quote,
        quantityScale: raw.quantityScale, priceScale: raw.priceScale, quoteFeeCap: orderAmount(raw.quoteFeeCap, true) };
    });
    unique(instruments, ({ instrument }) => instrument);
    return { account, readiness: entry.readiness, coexistence: entry.coexistence, routes, balances, instruments } satisfies Account;
  });
  unique(accounts, ({ account }) => orderAccountKey(account));
  unique(accounts.flatMap(({ routes }) => routes), ({ route, version }) => JSON.stringify([route, version]));
  const allocations = list(value.allocations, 4).map((entry) => {
    const fields = ["activationRoot", "accountKey", "owned", "slots"] as const;
    const withBasis = hasExactFields(entry, [...fields, "openingBasis"]);
    requireFinancial((withBasis || hasExactFields(entry, fields)) &&
      typeof entry.activationRoot === "string" && isOrderDigest(entry.accountKey));
    const account = accounts.find(({ account }) => orderAccountKey(account) === entry.accountKey);
    requireFinancial(scopes.has(entry.activationRoot) && account);
    const owned = list(entry.owned, 16).map((raw) => {
      requireFinancial(hasExactFields(raw, ["asset", "quantity"]) && isOrderAlias(raw.asset) &&
        account.balances.some(({ asset }) => asset === raw.asset));
      return { asset: raw.asset, quantity: orderAmount(raw.quantity, true) };
    });
    const slots = list(entry.slots, 8).map(readOrderSlot);
    unique(owned, ({ asset }) => asset);
    unique(slots, (slot) => JSON.stringify(slot));
    if (withBasis) requireFinancial(scopes.get(entry.activationRoot)?.admission?.kind === "ordered_synthetic_v2");
    const openingBasis = withBasis && "openingBasis" in entry ? list(entry.openingBasis, 4, 0).map(raw => {
      requireFinancial(hasExactFields(raw, ["asset", "cost", "entryFees", "entryOrderId", "entryTime"]) &&
        isOrderAlias(raw.asset) && account.instruments.some(item => item.base === raw.asset) &&
        owned.some(item => item.asset === raw.asset && item.quantity !== "0") && isOrderAlias(raw.entryOrderId) &&
        typeof raw.entryTime === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(raw.entryTime) &&
        Number.isFinite(Date.parse(raw.entryTime)) && new Date(raw.entryTime).toISOString() === raw.entryTime);
      return { asset: raw.asset, cost: orderAmount(raw.cost), entryFees: orderAmount(raw.entryFees, true),
        entryOrderId: raw.entryOrderId, entryTime: raw.entryTime };
    }) : undefined;
    if (openingBasis) unique(openingBasis, item => item.asset);
    return { activationRoot: entry.activationRoot, accountKey: entry.accountKey, owned, slots, ...(openingBasis && { openingBasis }) };
  });
  unique(allocations, ({ activationRoot }) => activationRoot);
  unique(allocations, ({ activationRoot, accountKey }) => {
    const { tenantId, workflowId } = scopes.get(activationRoot)!.evidence.source.provenance.activation;
    return JSON.stringify([accountKey, tenantId, workflowId]);
  });
  for (const { account, balances, coexistence } of accounts) {
    const participants = allocations.filter(({ accountKey }) => accountKey === orderAccountKey(account));
    const profiles = new Set(participants.map(({ activationRoot }) => scopes.get(activationRoot)?.admission?.kind));
    requireFinancial(!profiles.has("ordered_synthetic_v2") || profiles.size === 1);
    const tenants = new Set(participants.map(({ activationRoot }) =>
      scopes.get(activationRoot)!.evidence.source.provenance.activation.tenantId));
    requireFinancial(participants.length > 0 && (tenants.size === 1 || coexistence === "approved_shared_synthetic"));
    for (const { asset, total } of balances) {
      const allocated = participants.reduce((sum, { owned }) => sum.add(quantity(owned, asset)), decimal("0"));
      requireFinancial(allocated.compare(total) <= 0);
    }
  }
  return { version: value.version, domainId, quotaBytes, initialEvidence, reconciliationGeneration, isolation: "exclusive_synthetic",
    accounts, allocations };
}

export function financialAllocation(enrollment: FinancialEnrollment, scope: FinancialScope): RegisteredAllocation | undefined {
  const allocation = enrollment.allocations.find(({ activationRoot }) => activationRoot === scope.root);
  const account = allocation && enrollment.accounts.find(({ account }) => orderAccountKey(account) === allocation.accountKey);
  return allocation && account ? { ...allocation, scope, account } : undefined;
}

export function approvedOrderAction(allocation: RegisteredAllocation, eventId: ActionIdentity["eventId"], slot: OrderSlot): ActionIdentity | null {
  return allocation.slots.some((approved) => isDeepStrictEqual(slot, approved)) ? deriveOrderAction(eventId, slot) : null;
}

function quantity(assets: readonly AssetQuantity[], asset: string): string {
  return assets.find((item) => item.asset === asset)?.quantity ?? "0";
}

function onScale(amount: string, digits: number): boolean {
  return (amount.split(".")[1]?.length ?? 0) <= digits;
}

export function orderIntent(allocation: RegisteredAllocation, action: ActionIdentity, resolved: ResolvedOrder): OrderIntent | null {
  const { request, artifact, fingerprint } = resolved;
  const { account, routes, instruments } = allocation.account;
  const instrument = instruments.find(({ instrument, venue }) => instrument === request.instrument && venue === request.venue);
  if (orderAccountKey(request.account) !== allocation.accountKey ||
      !routes.some(({ route, version }) => route === request.route && version === request.routeVersion) ||
      !instrument || request.operation !== "submit" || request.segment !== "spot" || request.orderType !== "limit" ||
      request.quantityKind !== "absolute" || request.requestedQuantity !== request.quantity || request.timeInForce !== "gtc" ||
      request.feeCap !== instrument.quoteFeeCap || !onScale(request.quantity, instrument.quantityScale) ||
      !onScale(request.limitPrice, instrument.priceScale)) return null;
  const { base, quote } = instrument;
  if (allocation.scope.admission?.kind === "ordered_synthetic_v2" && quantity(allocation.owned, base) !== "0" &&
      !allocation.openingBasis?.some(item => item.asset === base)) return null;
  const debit = (asset: string, amount: string) => ({ asset, quantity: amount as OrderReservation["debits"][number]["quantity"] });
  const debits = request.side === "buy"
    ? [debit(quote, decimal(request.quantity).mul(request.limitPrice).add(request.feeCap).toString())]
    : [debit(base, request.quantity), ...(request.feeCap === "0" ? [] : [debit(quote, request.feeCap)])];
  const { tenantId, workflowId } = allocation.scope.evidence.source.provenance.activation;
  return { action, account, operation: "submit", fingerprint, request: artifact, clientOrderId: "synthetic-" + action.actionId,
    reservation: { reservationId: action.actionId, allocation: { tenantId, workflowId }, debits } };
}

export function accountHasAttempt(state: FinancialState, accountKey: string): boolean {
  return Object.values(state.actions).some((order) => order.accountKey === accountKey && order.attempt !== null) ||
    !!state.recovery && Object.values(state.recovery.orders).some((order) => order.accountKey === accountKey);
}

export function hasRecoveryCapacity(state: FinancialState, actionId?: string): boolean {
  if (!state.recovery) return true;
  const obligations = new Set<string | undefined>(Object.entries(state.recovery.orders).filter(([, view]) => !isPreparedAbort(view)).map(([id]) => id));
  if (actionId === undefined || !isPreparedAbort(state.recovery.orders[actionId])) obligations.add(actionId);
  for (const order of Object.values(state.actions)) if (order.attempt) obligations.add(order.intent.action.actionId);
  return obligations.size <= MAX_SETTLED_ORDERS;
}

/** A historical attempt stops blocking only after its exact independent release receipt. */
export function settledOrderPredecessors(state: FinancialState, accountKey: string, except?: ActionId): SettledPredecessor[] | null {
  const predecessors: SettledPredecessor[] = [];
  let count = 0;
  for (const order of Object.values(state.actions)) {
    const { actionId } = order.intent.action;
    if (order.accountKey !== accountKey || actionId === except) continue;
    const view = state.recovery?.orders[actionId];
    // For a prepared-only predecessor the receipt must bind the exact
    // abort witness. The authority independently verifies the journal slot
    // before exposing this decoded state or authorizing a successor.
    if (!order.settledBefore || !view?.completion || !view.terminal || !view.released || view.block || view.remaining.length ||
        (!order.attempt && !view.completion.abortWitness) ||
        (view.fills.length && !view.allocation)) return null;
    if (!order.attempt && isPreparedAbort(view)) continue;
    if (predecessors[order.settledBefore.length]) return null;
    predecessors[order.settledBefore.length] = { actionId, digest: view.completion.digest };
    count++;
  }
  return count === predecessors.length ? predecessors : null;
}

export function orderInstrument(allocation: RegisteredAllocation, order: RetainedOrder) {
  if (order.intent.request.kind !== "inline") return undefined;
  const payload = decodeRecord(Buffer.from(order.intent.request.base64, "base64"), MAX_ORDER_REQUEST_BYTES);
  if (!payload) return undefined;
  try {
    const { request } = resolveOrderRequest(payload.value);
    if (orderAccountKey(request.account) !== allocation.accountKey) return undefined;
    const instrument = allocation.account.instruments.find(item => item.instrument === request.instrument && item.venue === request.venue);
    return instrument && { request, instrument };
  } catch {
    return undefined;
  }
}

export function recoveryTerms(enrollment: FinancialEnrollment, scope: FinancialScope, order: RetainedOrder,
  state: Pick<FinancialState, "actions" | "recovery">): RecoveryTerms | undefined {
  const allocation = financialAllocation(enrollment, scope);
  if (!allocation || order.activationRoot !== scope.root || allocation.accountKey !== order.accountKey) return undefined;
  const resolved = orderInstrument(allocation, order);
  if (!resolved) return undefined;
  const { request, instrument: { base, quote, quantityScale, priceScale } } = resolved;
  let accountBase = allocation.account.balances.find(({ asset }) => asset === base)?.spendable;
  let accountQuote = allocation.account.balances.find(({ asset }) => asset === quote)?.spendable;
  if (accountBase === undefined || accountQuote === undefined) return undefined;
  let ownedBase = quantity(allocation.owned, base);
  let ownedQuote = quantity(allocation.owned, quote);
  const openingBasis = allocation.openingBasis?.find(item => item.asset === base);
  let opening: OpenCost | null = openingBasis ? { quantity: ownedBase, cost: openingBasis.cost, entryFees: openingBasis.entryFees,
    entryOrderId: openingBasis.entryOrderId, entryTime: openingBasis.entryTime, realized: "0" } : null;
  let fees = "0";
  let realized = "0";
  for (const { actionId, digest } of order.settledBefore ?? []) {
    const prior = state.actions[actionId];
    const view = state.recovery?.orders[actionId];
    const previous = prior && orderInstrument(allocation, prior);
    // The finite profile continues on the same instrument and quote currency.
    if (!prior || prior.accountKey !== order.accountKey || !view?.terminal || !view.released || view.remaining.length ||
        view.completion?.digest !== digest || !previous || previous.request.instrument !== request.instrument ||
        previous.request.venue !== request.venue ||
        !state.recovery?.events.some(event => event.kind === "complete" && event.actionId === actionId &&
          event.receipt?.digest === digest && event.at <= order.preparedAtMs)) return undefined;
    accountBase = decimal(accountBase).add(view.risk.base).toString();
    accountQuote = decimal(accountQuote).add(view.risk.quote).toString();
    if (prior.activationRoot === scope.root && view.allocation) {
      ownedBase = view.allocation.position?.quantity ?? "0";
      ownedQuote = view.allocation.cash;
      opening = view.allocation.position;
      fees = view.allocation.fees;
      realized = view.allocation.realized;
    }
  }
  return { order, request, base, quote, quantityScale, priceScale, ownedBase,
    ...(order.settledBefore && { settlement: { opening, fees, realized } }),
    ownedQuote, accountBase, accountQuote, generation: enrollment.reconciliationGeneration,
    emptyOpening: allocation.owned.every((position) => position.asset === quote || position.quantity === "0") };
}

export function fitsSequentialReservation(terms: RecoveryTerms): boolean {
  return terms.order.intent.reservation.debits.every(({ asset, quantity: debit }) => asset === terms.base
    ? decimal(terms.accountBase).compare(debit) >= 0 && decimal(terms.ownedBase).compare(debit) >= 0
    : asset === terms.quote && decimal(terms.accountQuote).compare(debit) >= 0 && decimal(terms.ownedQuote).compare(debit) >= 0);
}

export function fitsReservation(state: FinancialState, allocation: RegisteredAllocation, intent: OrderIntent): boolean {
  const sameAccount = Object.values(state.actions).filter(({ accountKey }) => accountKey === allocation.accountKey);
  return intent.reservation.debits.every(({ asset, quantity: debit }) => {
    const balance = allocation.account.balances.find((balance) => balance.asset === asset);
    if (!balance) return false;
    let physicalRemaining = decimal(balance.spendable), ownedRemaining = decimal(quantity(allocation.owned, asset));
    for (const order of sameAccount) {
      const reserved = quantity(order.intent.reservation.debits, asset);
      physicalRemaining = physicalRemaining.sub(reserved);
      if (order.activationRoot === allocation.activationRoot) ownedRemaining = ownedRemaining.sub(reserved);
    }
    return physicalRemaining.compare(debit) >= 0 && ownedRemaining.compare(debit) >= 0;
  });
}

export { deriveOrderAttemptId as attemptId };

export function isFinancialCounter(value: unknown): value is string {
  return typeof value === "string" && value.length <= 32 && /^[1-9]/.test(value) && !/[^0-9]/.test(value);
}

function authorityTime(value: unknown, max: number, min = 1): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

function readOrder(value: unknown, key: string, allocation: RegisteredAllocation, maxTime: number): RetainedOrder {
  const fields = ["activationRoot", "accountKey", "entryId", "preparedAtMs", "intent", "attempt", "unknown"] as const;
  const sequential = allocation.scope.admission?.kind === "ordered_synthetic_v2";
  requireFinancial((hasExactFields(value, [...fields, "settledBefore"]) || hasExactFields(value, fields)) &&
    ("settledBefore" in value) === sequential && value.activationRoot === allocation.activationRoot && value.accountKey === allocation.accountKey &&
    authorityTime(value.preparedAtMs, maxTime));
  const { intent, preparedAtMs, unknown } = value;
  const entryId = parseRedisEntryId(value.entryId);
  requireFinancial(entryId && hasExactFields(intent, ["action", "account", "operation", "fingerprint", "request", "clientOrderId", "reservation"]) &&
    hasExactFields(intent.action, ["version", "actionId", "eventId", "nodeId", "invocationPath", "effectSlot"]));
  const { nodeId, invocationPath, effectSlot } = intent.action;
  const source = allocation.scope.evidence.source;
  const { eventId } = deriveEventIdentity(source.provenance, entryId);
  const action = approvedOrderAction(allocation, eventId, readOrderSlot({ nodeId, invocationPath, effectSlot }));
  requireFinancial(action && action.actionId === key);
  const artifact = intent.request;
  requireFinancial(hasExactFields(artifact, ["kind", "version", "byteLength", "digest", "base64"]) && typeof artifact.base64 === "string" &&
    artifact.base64.length <= 4 * Math.ceil(MAX_ORDER_REQUEST_BYTES / 3));
  const raw = decodeRecord(Buffer.from(artifact.base64, "base64"), MAX_ORDER_REQUEST_BYTES);
  requireFinancial(raw);
  const rebuilt = orderIntent(allocation, action, resolveOrderRequest(raw.value));
  requireFinancial(rebuilt && isDeepStrictEqual(rebuilt, intent));
  let attempt: RetainedAttempt | null = null;
  if (value.attempt !== null) {
    const item = value.attempt;
    requireFinancial(hasExactFields(item, ["attemptId", "owner", "actionId", "fingerprint", "revision", "authorizedAtMs"]) &&
      item.attemptId === deriveOrderAttemptId(action.actionId) && item.actionId === action.actionId && item.fingerprint === rebuilt.fingerprint &&
      isFinancialCounter(item.revision) && authorityTime(item.authorizedAtMs, maxTime, preparedAtMs) &&
      hasExactFields(item.owner, ["source", "ownerId", "fence"]) && isCanonicalUuid(item.owner.ownerId) &&
      isFinancialCounter(item.owner.fence) && isDeepStrictEqual(item.owner.source, source));
    attempt = { attemptId: item.attemptId, owner: { source, ownerId: item.owner.ownerId, fence: item.owner.fence as Fence },
      actionId: action.actionId, fingerprint: rebuilt.fingerprint, revision: item.revision as ActivationRevision,
      authorizedAtMs: item.authorizedAtMs };
  }
  requireFinancial(unknown === null || (attempt && hasExactFields(unknown, ["evidence", "recordedAtMs"]) &&
    isOrderDigest(unknown.evidence) && authorityTime(unknown.recordedAtMs, maxTime, attempt.authorizedAtMs)));
  const settledBefore = "settledBefore" in value ? list(value.settledBefore, MAX_SETTLED_ORDERS - 1, 0).map(item => {
    requireFinancial(hasExactFields(item, ["actionId", "digest"]) && isOrderDigest(item.actionId) && isOrderDigest(item.digest) &&
      String(item.actionId) !== String(action.actionId));
    return { actionId: item.actionId as string as ActionId, digest: item.digest };
  }) : undefined;
  return { activationRoot: allocation.activationRoot, accountKey: allocation.accountKey, entryId, preparedAtMs,
    ...(settledBefore && { settledBefore }), intent: rebuilt, attempt, unknown: unknown as RetainedOrder["unknown"] };
}

export function decodeFinancialState(bytes: Buffer, revision: string, maxTime: number, enrollment: FinancialEnrollment,
  scopeFor: (root: string) => FinancialScope | undefined): FinancialState {
  const decoded = decodeRecord(bytes, enrollment.quotaBytes);
  const common = ["revision", "actions", "blocks"] as const;
  requireFinancial(decoded && hasExactFields(decoded.value, [...common, ...(enrollment.version === 2 ? ["recovery"] : [])]) &&
    decoded.value.revision === revision && isFinancialCounter(revision));
  const { actions, blocks } = decoded.value;
  requireFinancial(actions && typeof actions === "object" && blocks && typeof blocks === "object");
  const actionsKeys = Object.keys(actions), blockKeys = Object.keys(blocks);
  requireFinancial(actionsKeys.length <= MAX_FINANCIAL_ACTIONS && blockKeys.length <= enrollment.accounts.length &&
    hasExactFields(actions, actionsKeys) && hasExactFields(blocks, blockKeys));
  const state: { revision: string; actions: Record<string, RetainedOrder>; blocks: Record<string, FinancialBlock> } =
    { revision, actions: {}, blocks: {} };
  const clients = new Set<string>();
  const attempted = new Set<string>();
  for (const key of actionsKeys) {
    const raw = actions[key];
    requireFinancial(isOrderDigest(key) && raw && typeof raw === "object" && "activationRoot" in raw &&
      typeof raw.activationRoot === "string");
    const scope = scopeFor(raw.activationRoot);
    const allocation = scope && financialAllocation(enrollment, scope);
    requireFinancial(allocation && encodeRecord(raw).length <= MAX_ACTION_BYTES);
    const order = readOrder(raw, key, allocation, maxTime);
    const client = order.accountKey + ":" + order.intent.clientOrderId;
    requireFinancial(!clients.has(client) && (order.settledBefore ||
      (fitsReservation(state, allocation, order.intent) && (!order.attempt || !attempted.has(order.accountKey)))));
    clients.add(client);
    if (!order.settledBefore && order.attempt) attempted.add(order.accountKey);
    state.actions[key] = order;
  }
  for (const key of blockKeys) {
    const block = blocks[key];
    requireFinancial(isOrderDigest(key) && hasExactFields(block, ["actionId", "reason", "evidence", "recordedAtMs"]) &&
      isOrderDigest(block.actionId) && isOrderDigest(block.evidence) &&
      (block.reason === "identity_conflict" || block.reason === "unknown_effect"));
    const order = state.actions[block.actionId];
    requireFinancial(order?.accountKey === key && authorityTime(block.recordedAtMs, maxTime, order.preparedAtMs) &&
      (block.reason !== "unknown_effect" || (order.unknown?.evidence === block.evidence &&
        order.unknown.recordedAtMs === block.recordedAtMs)));
    state.blocks[key] = { actionId: order.intent.action.actionId, reason: block.reason, evidence: block.evidence,
      recordedAtMs: block.recordedAtMs };
  }
  const orders = Object.values(state.actions);
  requireFinancial(orders.every((order) => !order.unknown || state.blocks[order.accountKey]));
  const book = enrollment.version === 2 ? decodeRecoveryBook(decoded.value.recovery, maxTime, (id, recovery) => {
    const order = state.actions[id];
    const scope = order && scopeFor(order.activationRoot);
    return scope && recoveryTerms(enrollment, scope, order, { actions: state.actions, recovery });
  }) : undefined;
  for (const order of orders) {
    const settledBefore = order.settledBefore;
    if (!settledBefore) continue;
    const accountOrders = orders.filter(item => item.accountKey === order.accountKey &&
      (item.attempt || !isPreparedAbort(book?.orders[item.intent.action.actionId])));
    const earlier = accountOrders.filter(item => (item.settledBefore?.length ?? Infinity) < settledBefore.length)
      .sort((left, right) => left.settledBefore!.length - right.settledBefore!.length);
    const scope = scopeFor(order.activationRoot);
    const terms = scope && recoveryTerms(enrollment, scope, order, { actions: state.actions, recovery: book });
    const view = book?.orders[order.intent.action.actionId];
    if (!order.attempt && view?.released) {
      const evidence = preparedAbortEvidence(order, view, enrollment.reconciliationGeneration);
      requireFinancial(evidence && view.completion?.abortWitness === orderDigest(evidence));
    }
    requireFinancial(terms && fitsSequentialReservation(terms) && earlier.length === settledBefore.length &&
      ((!order.attempt && isPreparedAbort(view)) ||
        accountOrders.filter(item => item.settledBefore?.length === settledBefore.length).length === 1) &&
      earlier.every((item, index) => item.intent.action.actionId === settledBefore[index].actionId));
  }
  const changes = orders.reduce((count, order) => count + 1n + (order.attempt ? 1n : 0n) + (order.unknown ? 1n : 0n), 1n)
    + BigInt(book?.events.length ?? 0)
    + BigInt(Object.values(state.blocks).filter(({ reason }) => reason === "identity_conflict").length);
  const complete = book ? { ...state, recovery: book } : state;
  requireFinancial(revision === String(changes) && encodeRecord(complete).equals(bytes));
  return complete;
}

export function nextFinancialState(state: FinancialState, order: RetainedOrder, block?: FinancialBlock): FinancialState {
  const revision = incrementOwnershipCounter(state.revision);
  requireFinancial(revision && encodeRecord(order).length <= MAX_ACTION_BYTES);
  return { revision, actions: { ...state.actions, [order.intent.action.actionId]: order },
    blocks: block && !state.blocks[order.accountKey] ? { ...state.blocks, [order.accountKey]: block } : state.blocks,
    ...(state.recovery && { recovery: state.recovery }) };
}

export function scopedOrderEvidence(state: FinancialState, scope: FinancialScope, order: RetainedOrder): OrderEvidence | null {
  if (scope.root !== order.activationRoot ||
      (order.attempt && !sameSourceBinding(order.attempt.owner.source, scope.evidence.source))) return null;
  const accountBlock = state.blocks[order.accountKey];
  const { action, fingerprint, request } = order.intent;
  const block = accountBlock?.actionId === action.actionId ? accountBlock : null;
  const recovery = state.recovery?.orders[action.actionId];
  const recoveryBlocked = order.settledBefore ? !settledOrderPredecessors(state, order.accountKey) :
    state.recovery && Object.values(state.recovery.orders).some(item => item.accountKey === order.accountKey);
  let status: OrderEvidence["status"] = order.attempt ? "dispatch_authorized" : "prepared";
  if (order.unknown) status = "unknown";
  else if (block?.reason === "identity_conflict") status = "conflict";
  return { ...order, status, accountBlock: block?.reason ?? (accountBlock || recoveryBlocked ? "blocked" : null), block,
    ...(recovery && { recovery, recoveryProof: state.recovery?.grant?.proof ? "version_1" as const : "legacy_unqualified" as const }),
    target: { kind: "order_intent", actionId: action.actionId, fingerprint,
      request: { version: request.version, digest: request.digest }, attemptId: order.attempt?.attemptId ?? null } };
}
