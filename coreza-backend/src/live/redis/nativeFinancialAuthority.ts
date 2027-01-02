import type Redis from "ioredis";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { z } from "zod";
import { alpacaManagedOrderTypes, isAlpacaClientOrderId } from "../../brokers/alpaca/http/operations";
import { createActivationRegistryConnection, getMarketStreamRedis, getRedisCache, getRedisQueue } from "../../config/redis";
import { RedisKeys } from "../../infra/redisKeys";
import type { NativeSettlementStamp } from "../../utils/streamHistoryGate";
import { decimal } from "../../portfolio/decimal";
import { createError } from "../../middleware/errorHandler";
import { OrderOwnerRegistry, type OrderOwner } from "../../services/OrderOwnerRegistry";
import { LIVE_TIMING_ENABLED, countLive, measureLiveStage, observeNativeArchiveCandidates, observeNativeFinancialRoot,
  observeNativeFinancialStorage, observeStage, timingNow } from "../../utils/liveTiming";
import { inspectNativeTarget as inspectTarget, nativeEnrollmentSchema, nativeProject, nativeTargetIdentity,
  type NativeEnrollment, type NativeFinancialTarget } from "./nativeFinancialProvisioning";
import { readJournalHandoff } from "../history/JournalHandoff";
import { ordinaryLiveJournal, type NativeDeliveryCommit } from "../history/LiveJournal";
import type { DispatchAttempt, EventId, Fence, OrderIntent, SourceBinding } from "../eventLedger";
import { encodeIdentity, isCanonicalUuid } from "../eventIdentity";
import { nativeCredentialKey, nativeCredentialScope, type NativeCredentialScope, type NativeBrokerCredentialScope, type NativeAlpacaCredentialScope } from "../nativeCredentialScope";
import { deriveOrderAction, deriveOrderAttemptId, orderAccountKey, orderAmount, orderDigest } from "../orderIdentity";
import type { CredentialVersion } from "../../utils/credentialManager";
import { FINANCIAL_LIMIT, FINANCIAL_ROOT, NATIVE_FINANCIAL_INITIAL } from "./orderIntentState";
import { nativeFinancialOrderScript } from "./ownershipTransitions";
import { burnBrokerDispatchPermit, issueBrokerDispatchPermit } from "./redisOwnershipAuthority";
import { BINANCE_SPLIT_ARCHIVE_BYTES, BINANCE_SPLIT_CHILD_LIMIT, BINANCE_SPLIT_PREPARE_BYTES, BINANCE_SPLIT_SLOT_BYTES,
  binanceSplitAdmissionsEnabled, validateBinanceSplitBinding, unfilledSplitQuantity,
  type BinanceSplitBinding, type BinanceSplitProof, type BinanceSplitTarget } from "./nativeBinanceSplit";

const LEGACY_INITIAL = '{"revision":"1","actions":{}}';
const INITIAL = NATIVE_FINANCIAL_INITIAL;
const settlementWriter = randomUUID();
const ROOT_METADATA_BYTES = Buffer.byteLength(FINANCIAL_ROOT) + 1 + 64 + 16 + 6 +
  ["schema", "anchor", "state", "revision", "clockMs", "usedBytes"].reduce((sum, field) => sum + field.length, 0);
const ATTEMPT_RESERVE = 4096;
const OBSERVATION_RESERVE = 768;
const percent = (value: string | undefined, fallback: number) => {
  const number = Number(value);
  return Number.isInteger(number) && number >= 1 && number <= 95 ? number / 100 : fallback;
};
const hotHigh = percent(process.env.LIVE_R15_ROOT_HIGH_WATER_PERCENT, 0.7);
const hotLow = Math.min(hotHigh, percent(process.env.LIVE_R15_ROOT_LOW_WATER_PERCENT, 0.5));
const configuredArchiveLimit = Number(process.env.LIVE_R15_ARCHIVE_MAX_BYTES);
const archiveLimit = Number.isSafeInteger(configuredArchiveLimit) && configuredArchiveLimit >= FINANCIAL_LIMIT
  ? configuredArchiveLimit : 1024 * 1024 * 1024;
let rootUnderPressure = false;
let storage: { server: string; sampleAt: number; used: number; limit: number; aof: number } | undefined;
const amount = z.string().max(72);
const positiveAmount = amount.transform(value => orderAmount(value));
export const alpacaNativeRequest = z.object({
  symbol: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9./-]{0,31}$/), side: z.enum(["buy", "sell"]),
  type: z.enum(alpacaManagedOrderTypes), time_in_force: z.enum(["day", "gtc", "opg", "cls", "ioc", "fok"]),
  qty: positiveAmount.optional(), notional: positiveAmount.optional(), limit_price: positiveAmount.optional(),
  stop_price: positiveAmount.optional(), trail_price: positiveAmount.optional(), trail_percent: positiveAmount.optional(),
  extended_hours: z.literal(true).optional(),
}).strict().refine(body => (body.qty !== undefined) !== (body.notional !== undefined), "One quantity or notional is required");
export type NativeAlpacaBody = z.infer<typeof alpacaNativeRequest> & { client_order_id: string };
export type NativeAlpacaCloseRequest = Readonly<{
  symbol: string; path: string; side: "buy" | "sell"; positionQuantity: string;
  params: Readonly<{ qty?: string; percentage?: string }>;
  requestedQty?: string;
}>;
export type NativeBrokerBody = Readonly<{
  broker: "binance" | "dhan"; symbol: string; path: string; providerClientOrderId: string;
  fields: Record<string, string | number | boolean>;
}>;
export type NativeRequest = NativeAlpacaBody | NativeAlpacaCloseRequest | NativeBrokerBody;
const isBrokerPlacement = (body: NativeRequest): body is NativeBrokerBody => "broker" in body;
const clientIdFor = (scope: NativeCredentialScope, id: string) =>
  "cz-" + id.slice(0, scope.broker === "dhan" ? 22 : scope.broker === "binance" ? 32 : 40);
function checkBrokerBody(scope: NativeBrokerCredentialScope, body: NativeBrokerBody, clientId: string) {
  if (body.broker !== scope.broker || body.providerClientOrderId !== clientId ||
      Object.values(body.fields).some(value => typeof value !== "string" && typeof value !== "boolean" &&
        (typeof value !== "number" || !Number.isFinite(value))) ||
      (scope.broker === "binance" ? body.symbol !== scope.instrument || body.fields.symbol !== scope.instrument ||
        body.path !== (scope.market === "spot" ? "/api/v3/order" : "/fapi/v1/order") || body.fields.newClientOrderId !== clientId
        : body.path !== "/orders" || body.fields.correlationId !== clientId)) throw unavailable();
}
const isPlacement = (body: NativeRequest): body is NativeAlpacaBody => "client_order_id" in body;
const observationSchema = z.object({
  orderId: z.string().uuid(), status: z.string().regex(/^[a-z_]{1,32}$/),
  filledQuantity: amount, averagePrice: amount.nullable(), terminal: z.boolean(),
  providerClientOrderId: z.string().refine(isAlpacaClientOrderId).optional(),
}).strict();
export type NativeAlpacaObservation = z.infer<typeof observationSchema> & { cancelClientOrderId?: string };
const brokerObservationSchema = observationSchema.extend({
  orderId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  providerClientOrderId: z.string().regex(/^cz-(?:[a-f0-9]{22}|[a-f0-9]{32})$/),
  cancelClientOrderId: z.string().regex(/^cx-[a-f0-9]{32}$/).optional(),
});
function parseObservation(body: NativeRequest, value: unknown): NativeAlpacaObservation {
  if (!isBrokerPlacement(body)) return observationSchema.parse(value);
  const observation = brokerObservationSchema.parse(value);
  if (observation.providerClientOrderId !== body.providerClientOrderId ||
      (observation.cancelClientOrderId && (body.broker !== "binance" || body.path !== "/api/v3/order" ||
        observation.status !== "canceled" || !observation.terminal))) throw unavailable();
  return observation;
}
type LegacyAccount = Readonly<{ broker: "alpaca"; environment: "paper" | "live"; accountId: string }>;
type Account = LegacyAccount | NativeCredentialScope;

export type OrdinaryFinancialSource = Readonly<{
  userId: string; workflowId: string; activationId: string; graph: string; owner: string; server: string;
  binding: string; stream: string; group: string; consumer: string; entry: string; runId: string; reservation: string;
  allocationPolicy?: "broker-managed-v1";
  replayScope?: string;
}>;
type NativeIntent = Pick<OrderIntent, "action" | "fingerprint"> & {
  operation: "submit" | "cancel" | "close";
  clientOrderId: string;
  requestVersion?: 2 | 3;
  reservation?: OrderIntent["reservation"];
};
const rejectionSchema = z.enum(["BINANCE_INVALID_MESSAGE", "BINANCE_NEW_ORDER_REJECTED", "DHAN_INPUT_EXCEPTION", "DHAN_ORDER_ERROR"]);
export type NativeBrokerRejection = z.infer<typeof rejectionSchema>;
type NativeAction = Readonly<{
  account: Account; accountKey: string; credential: CredentialVersion; source: OrdinaryFinancialSource;
  body: NativeRequest; intent: NativeIntent;
  phase: "prepared" | "attempted" | "open" | "settled" | "retired" | "conflict"; attempt?: DispatchAttempt;
  observation?: NativeAlpacaObservation;
  correction?: NativeAlpacaObservation;
  rejection?: NativeBrokerRejection;
  target?: { actionId: string; orderId: string };
  settledDebit?: string;
  split?: BinanceSplitBinding;
}>;
function isKnownRejection(action: NativeAction): boolean {
  return action.phase === "settled" && !!action.attempt && !action.target && !action.observation &&
    !action.intent.reservation && action.intent.operation === "submit" && isBrokerPlacement(action.body) &&
    action.account.broker === action.body.broker &&
    rejectionSchema.safeParse(action.rejection).success &&
    action.rejection!.startsWith(action.body.broker === "binance" ? "BINANCE_" : "DHAN_");
}
const hasTerminalEvidence = (action: NativeAction) => action.observation?.terminal === true || isKnownRejection(action);
const binanceCancelId = (actionId: string) => "cx-" + actionId.slice(0, 32);
const archiveBuckets = ["records", "indexes", "fences"] as const;
const archiveKeys = archiveBuckets.map(RedisKeys.nativeFinancialArchive);
const archiveManifest = z.object({
  records: z.number().int().nonnegative(), indexes: z.number().int().nonnegative(),
  fences: z.number().int().nonnegative(), bytes: z.number().int().nonnegative(),
  commitment: z.string().regex(/^(?:[a-f0-9]{64})?$/),
}).strict();
type ArchiveManifest = z.infer<typeof archiveManifest>;
const archiveBatchSchema = z.object({
  retired: z.array(z.tuple([z.string().regex(/^[a-f0-9]{64}$/), z.string().max(32768)])).max(16),
  writes: z.array(z.tuple([z.enum(archiveBuckets), z.string().max(512), z.string().max(32768).nullable(),
    z.string().max(32768)])).max(4096),
  completedRuns: z.array(z.string().uuid()).max(16),
}).strict();
type ArchiveBatch = z.infer<typeof archiveBatchSchema>;
type Ledger = { revision: string; actions: Record<string, NativeAction>; acknowledged?: Record<string, string>; archive?: ArchiveManifest };
type Snapshot = { raw: string; ledger: Ledger; schema: "3" | "4" | "5" | "6" | "7" };
type SourceProof = { source: OrdinaryFinancialSource; fields: string };
type DeliverySettlement = { version: 1; state: "staged" | "confirmed"; writer?: string; source: OrdinaryFinancialSource;
  mode: "journal" | "reference"; receipt: string; digest: string };
const digestSchema = z.string().regex(/^[a-f0-9]{64}$/);
const watermarkSchema = z.object({ revision: z.string().regex(/^(0|[1-9][0-9]{0,19})$/), digest: digestSchema }).strict();
const pendingSchema = z.object({
  version: z.literal(1), anchor: digestSchema, database: z.number().int().nonnegative(),
  server: z.string().regex(/^[a-f0-9]{40}$/), before: watermarkSchema.nullable(), after: watermarkSchema,
  operation: z.enum(["initialize", "prepare", "authorize", "observe", "recover", "retire", "retire_closed", "contradict", "correct_conflict", "compact", "migrate", "credential_cutover", "broker_cutover", "split_cutover", "archive", "archive_conflict"]),
  actionId: digestSchema.nullable(), attemptId: digestSchema.nullable(),
  phase: z.enum(["prepared", "attempted", "open", "settled", "retired", "conflict"]).nullable(),
  acknowledgedEntry: z.string().max(41).optional(),
  enrollment: digestSchema.optional(),
  archiveDigest: digestSchema.optional(),
}).strict();
type Watermark = z.infer<typeof watermarkSchema>;
type Pending = z.infer<typeof pendingSchema>;
export type { NativeFinancialTarget } from "./nativeFinancialProvisioning";
type Target = NativeFinancialTarget;
type OrderAdapter = {
  account: NativeAlpacaCredentialScope; credential: CredentialVersion; body: Omit<NativeAlpacaBody, "client_order_id">;
  intentSelected?: () => void;
  verifyCredential: () => Promise<boolean>;
  submit: (body: NativeAlpacaBody) => Promise<{ data: unknown; observation: NativeAlpacaObservation }>;
  lookup: (body: NativeAlpacaBody) => Promise<{ data: unknown; observation: NativeAlpacaObservation }>;
};
type BrokerOrderAdapter = Omit<OrderAdapter, "account" | "body" | "submit" | "lookup"> & {
  account: NativeBrokerCredentialScope;
  binanceInventoryClose?: true;
  prepare: (clientId: string) => NativeBrokerBody;
  submit: (body: NativeBrokerBody) => Promise<{ data: unknown; observation: NativeAlpacaObservation } | { rejection: NativeBrokerRejection }>;
  lookup: (body: NativeBrokerBody) => Promise<{ data: unknown; observation: NativeAlpacaObservation }>;
};
type CancelAdapter = Omit<Pick<OrderAdapter, "account" | "credential" | "verifyCredential" | "intentSelected">, "account"> & {
  account: NativeCredentialScope;
  cancel: (orderId: string, cancelClientOrderId?: string) => Promise<void>;
  lookup: (body: NativeRequest, cancelClientOrderId?: string) => Promise<{ data: unknown; observation: NativeAlpacaObservation }>;
};
type CloseAdapter = Pick<OrderAdapter, "account" | "credential" | "verifyCredential" | "intentSelected"> & {
  request: Pick<NativeAlpacaCloseRequest, "path" | "params">;
  position: () => Promise<NativeAlpacaCloseRequest | undefined>;
  lookup: (orderId: string) => Promise<unknown>;
  validate: (data: unknown, body: NativeAlpacaCloseRequest) => NativeAlpacaObservation;
  transform: (data: unknown) => unknown;
  submit: (body: NativeAlpacaCloseRequest) => Promise<{ data: unknown; observation: NativeAlpacaObservation }>;
};
type NativeResult =
  | { kind: "unknown"; clientId: string; localOnly?: true; orderId?: string;
      priorSplit?: { clientOrderId?: string; orderId?: string } }
  | { kind: "known"; clientId: string; data: unknown; observation: NativeAlpacaObservation };
type NativeSubmitResult = NativeResult | { kind: "rejected"; clientId: string; rejection: NativeBrokerRejection };
type SplitChild = {
  clientOrderId: string;
  requestedQuantity: string;
  observation?: NativeAlpacaObservation;
  rejection?: NativeBrokerRejection;
};
type BinanceSplitAdapter = Omit<BrokerOrderAdapter, "prepare"> & {
  target: BinanceSplitTarget;
  proof: BinanceSplitProof;
  requiredChildren: number;
  signal: AbortSignal;
  nextQuantity: (remaining: string, slots: number) => Promise<{ quantity: string } | { stop: "rounding_dust" } | undefined>;
  prepare: (clientId: string, quantity: string) => NativeBrokerBody;
};
type BinanceSplitOutcome = BinanceSplitTarget & {
  disposition: "completed" | "partial" | "blocked";
  reason?: "rounding_dust" | "capacity" | "budget" | "no_progress" | "rejected" | "cancelled" | "quantity_unavailable" | "reconciliation";
  confirmedExecutedQuantity: string;
  confirmedRemainingQuantity: string | null;
  attemptedChildren: number;
  submittedChildren: number;
  terminalChildren: number;
  children: SplitChild[];
  blockingChild?: { clientOrderId: string; orderId?: string };
};
function splitOutcome(target: BinanceSplitTarget, children: SplitChild[], executed: string,
  disposition: BinanceSplitOutcome["disposition"], reason?: BinanceSplitOutcome["reason"]): BinanceSplitOutcome {
  return {
    rawRequestedQuantity: target.rawRequestedQuantity, executableQuantity: target.executableQuantity,
    roundingDust: target.roundingDust, disposition, ...(reason && { reason }),
    confirmedExecutedQuantity: executed,
    confirmedRemainingQuantity: disposition === "blocked" ? null : unfilledSplitQuantity(target.executableQuantity, executed),
    attemptedChildren: children.length,
    submittedChildren: children.filter(child => !!child.observation).length,
    terminalChildren: children.filter(child => child.observation?.terminal || child.rejection).length,
    children,
  };
}
type NativeCancelResult = NativeResult | { kind: "already-terminal"; observation: NativeAlpacaObservation };
type NativeCloseResult = NativeResult | { kind: "no-position" };

const fingerprint = (raw: string, revision: string): Watermark => ({ revision, digest: orderDigest(raw) });
const snapshotMark = (snapshot: Snapshot) => fingerprint(snapshot.raw, snapshot.ledger.revision);
const sameMark = (left: Watermark, right: Watermark) => left.revision === right.revision && left.digest === right.digest;
const targetsMatch = (left: Target, right: Target) => left.server === right.server && left.database === right.database;
const unavailable = () => createError("Native R15 requires one durable Redis primary and its original live journal volume.", 409);
const COMPACTION_BATCH = 16;
export const nativeFinancialUnderPressure = () => rootUnderPressure;
export class NativeFinancialCapacityError extends Error {
  constructor() { super("R15_CAPACITY_HELD: Financial ledger capacity is held. Confirm delivery settlement and Redis storage headroom."); }
}

function rootBytes(raw: string, revision: string) {
  return Buffer.byteLength(raw) + revision.length + ROOT_METADATA_BYTES;
}

function reservedSplitSlots(actions: Ledger["actions"], run?: string) {
  const groups = new Map<string, { remaining: number; stopped: boolean }>();
  for (const item of Object.values(actions)) {
    if (!item.split || (run !== undefined && item.source.runId !== run)) continue;
    const first = actions[item.split.firstActionId]?.split;
    if (!first) continue; // There is no continuation after the first child is archived.
    const group = groups.get(first.firstActionId) ?? { remaining: first.childLimit, stopped: false };
    group.remaining--;
    group.stopped ||= item.phase === "retired" || item.phase === "conflict" ||
      (item.phase === "settled" && (item.rejection !== undefined || item.observation?.filledQuantity === "0" ||
        item.observation?.status === "canceled"));
    groups.set(first.firstActionId, group);
  }
  let reserved = 0;
  for (const group of groups.values()) if (!group.stopped) reserved += Math.max(0, group.remaining);
  return reserved;
}

function reportRoot(snapshot: Snapshot) {
  const { ledger, raw } = snapshot;
  const actions = Object.values(ledger.actions);
  const bytes = rootBytes(raw, ledger.revision);
  const phases: Record<NativeAction["phase"], number> = { prepared: 0, attempted: 0, open: 0, settled: 0, retired: 0, conflict: 0 };
  let oldest = Date.now();
  for (const item of actions) {
    phases[item.phase]++;
    if (unresolved(item)) oldest = Math.min(oldest, Number(item.source.entry.split("-", 1)[0]));
  }
  observeNativeFinancialRoot(bytes, actions.length, FINANCIAL_LIMIT, phases, Math.max(0, Date.now() - oldest) / 1000,
    ledger.archive?.records ?? 0, ledger.archive?.bytes ?? 0);
  if (!rootUnderPressure && bytes >= FINANCIAL_LIMIT * hotHigh) countLive("native_financial_capacity", "high_water");
  rootUnderPressure = bytes >= FINANCIAL_LIMIT * (rootUnderPressure ? hotLow : hotHigh);
}

async function checkArchiveHeadroom(redis: Redis, target: Target, ledger: Ledger, splitSlots = 0) {
  if (!ledger.archive) return;
  if (!storage || storage.server !== target.server || Date.now() - storage.sampleAt > 15_000) {
    const info = await redis.info();
    const metric = (field: string) => Number(new RegExp("^" + field + ":(\\d+)\\r?$", "m").exec(info)?.[1]);
    const used = metric("used_memory"), limit = metric("maxmemory"), aof = metric("aof_current_size");
    if (![used, limit, aof].every(Number.isSafeInteger)) throw new NativeFinancialCapacityError();
    storage = { server: target.server, sampleAt: Date.now(), used, limit, aof };
    observeNativeFinancialStorage(storage.used, storage.limit, storage.aof, archiveLimit);
  }
  const splitBytes = splitSlots * BINANCE_SPLIT_ARCHIVE_BYTES;
  if (ledger.archive.bytes + splitBytes >= archiveLimit * 0.85 ||
      (storage.limit > 0 && storage.used + splitBytes >= storage.limit * 0.85)) {
    countLive("native_financial_capacity", "storage_held");
    throw new NativeFinancialCapacityError();
  }
}

function compareEntries(left: string, right: string) {
  const [leftTime, leftSeq] = left.split("-").map(BigInt);
  const [rightTime, rightSeq] = right.split("-").map(BigInt);
  return leftTime === rightTime ? (leftSeq > rightSeq ? 1 : leftSeq < rightSeq ? -1 : 0) : leftTime > rightTime ? 1 : -1;
}
const unresolved = (action: NativeAction) => action.phase !== "retired" && action.phase !== "settled";
const hasRetainedAllocation = (action: NativeAction) => !!action.intent.reservation?.debits.length &&
  action.phase !== "retired" && (action.phase !== "settled" || action.observation?.filledQuantity !== "0");

function checkRetainedAction(prior: NativeAction | undefined, intent: NativeIntent, accountKey: string,
  credential: CredentialVersion, source: OrdinaryFinancialSource) {
  if (!prior) return;
  if (prior.accountKey !== accountKey || prior.intent.requestVersion !== 3 || prior.intent.fingerprint !== intent.fingerprint ||
      !sameCredential(prior.credential, credential) || prior.intent.action.actionId !== intent.action.actionId ||
      prior.source.replayScope !== source.replayScope || prior.source.binding !== source.binding ||
      prior.source.runId !== source.runId || prior.source.entry !== source.entry) {
    throw createError("The retained action is bound to another delivery, credential version or request", 409);
  }
  if (prior.phase === "prepared" || prior.phase === "retired") throw unavailable();
}

const sameCredential = (left: CredentialVersion, right: CredentialVersion) =>
  left.id === right.id && left.updatedAt === right.updatedAt;

function sameCredentialScope(item: NativeAction, scope: NativeCredentialScope) {
  return (scope.broker === "alpaca" || ("kind" in item.account && item.account.broker !== "alpaca" && item.accountKey === nativeCredentialKey(scope))) && item.account.broker === scope.broker && item.account.environment === scope.environment &&
    item.source.userId === scope.userId && item.credential.id === scope.credentialId;
}

const archivedActionConflict = (id: string) => "action-conflict:" + id;

function sameAveragePrice(previous: NativeAlpacaObservation, observed: NativeAlpacaObservation) {
  return previous.averagePrice === observed.averagePrice ||
    (previous.averagePrice !== null && observed.averagePrice !== null &&
      decimal(previous.averagePrice).compare(observed.averagePrice) === 0);
}

function sameObservation(previous: NativeAlpacaObservation | undefined, observed: NativeAlpacaObservation) {
  return previous !== undefined && previous.orderId === observed.orderId &&
    previous.providerClientOrderId === observed.providerClientOrderId &&
    previous.cancelClientOrderId === observed.cancelClientOrderId &&
    previous.status === observed.status && previous.terminal === observed.terminal &&
    decimal(previous.filledQuantity).compare(observed.filledQuantity) === 0 && sameAveragePrice(previous, observed);
}

function contradictsObservation(previous: NativeAlpacaObservation, observed: NativeAlpacaObservation) {
  const fillChange = decimal(observed.filledQuantity).compare(previous.filledQuantity);
  return fillChange < 0 || (fillChange === 0 && !sameAveragePrice(previous, observed));
}

function observedAction(action: NativeAction, observation: NativeAlpacaObservation): NativeAction {
  if (!observation.terminal) return { ...action, observation, phase: "open" };
  let settledDebit: string | undefined;
  if (action.intent.reservation?.debits.length) {
    if (!isPlacement(action.body)) throw unavailable();
    const executed = decimal(observation.filledQuantity);
    settledDebit = orderAmount((action.body.side === "buy" ? executed.mul(orderAmount(action.body.limit_price)) : executed).toString(), true);
  }
  return { ...action, observation, phase: "settled", settledDebit };
}


let tail = Promise.resolve();
type NativeLockOperation = "submit" | "close" | "cancel" | "reconcile" | "archive" | "owner_lookup" | "settle" | "other";
function exclusive<T>(operation: NativeLockOperation, action: () => Promise<T>): Promise<T> {
  const queuedAt = timingNow();
  const next = tail.then(LIVE_TIMING_ENABLED ? () => {
    observeStage(`native_financial_lock_wait_${operation}`, queuedAt, "started");
    return measureLiveStage(`native_financial_lock_hold_${operation}`, action);
  } : action);
  tail = next.then(() => {}, () => {});
  return next;
}

async function connection<T>(expected: Target, action: (redis: Redis) => Promise<T>): Promise<T> {
  const redis = getRedisCache().duplicate({
    lazyConnect: true, retryStrategy: () => null, reconnectOnError: () => false, enableOfflineQueue: false,
    autoResendUnfulfilledCommands: false, maxRetriesPerRequest: 0, commandTimeout: 5000,
  });
  redis.on("error", () => {});
  try {
    await redis.connect();
    if (!targetsMatch(await inspectTarget(redis), expected)) throw unavailable();
    return await action(redis);
  } finally {
    redis.disconnect();
  }
}

function fields(source?: OrdinaryFinancialSource) {
  return source ? [source.owner, source.graph, source.binding, source.group, source.consumer, source.entry,
    source.runId, source.reservation] : Array<string>(8).fill("");
}

function ledgerCommand(redis: Redis, target: Target, anchor: string, op: string, before?: Snapshot, after = "",
  action = "", proof?: SourceProof, accountKey = "", recoveryUser = "", schema = before?.schema ?? "5", archive = "") {
  const source = proof?.source;
  const keys = source ? [FINANCIAL_ROOT, RedisKeys.streamHistoryGate(source.userId, source.workflowId, source.activationId),
    source.stream] : [FINANCIAL_ROOT];
  keys.push(...archiveKeys);
  return redis.eval(nativeFinancialOrderScript, keys.length, ...keys, "0", String(FINANCIAL_LIMIT), anchor, op,
    before?.ledger.revision ?? "0", before?.raw ?? "", after, action, target.server, ...fields(source), accountKey,
    proof?.fields ?? "", source?.userId ?? recoveryUser, source?.replayScope ?? "", archive ? orderDigest(archive) : "", archive, schema);
}

async function read(redis: Redis, target: Target, anchor: string): Promise<Snapshot | undefined> {
  const observedSchema = await redis.hget(FINANCIAL_ROOT, "schema");
  if (observedSchema !== null && observedSchema !== "3" && observedSchema !== "4" && observedSchema !== "5" &&
      observedSchema !== "6" && observedSchema !== "7") throw unavailable();
  const schema = observedSchema ?? "5";
  const reply: unknown = await ledgerCommand(redis, target, anchor, "read", undefined, "", "", undefined, "", "", schema);
  if (reply === "archive_integrity") countLive("native_financial_integrity", "archive_manifest");
  if (!Array.isArray(reply) || reply.length !== 2 || typeof reply[0] !== "string" || typeof reply[1] !== "string") throw unavailable();
  const [revision, raw] = reply;
  if (revision === "0" && raw === "") return;
  const state: unknown = JSON.parse(raw);
  if (!/^[1-9][0-9]{0,19}$/.test(revision) || !state || typeof state !== "object" || !("revision" in state) ||
      state.revision !== revision || !("actions" in state) || !state.actions ||
      typeof state.actions !== "object" || Array.isArray(state.actions)) throw unavailable();
  // Every writer compares the exact predecessor bytes and the original volume
  // watermark. Arbitrary Redis state is never imported into the ledger.
  if (schema !== "3" && (!("archive" in state) || !archiveManifest.safeParse(state.archive).success || "acknowledged" in state)) throw unavailable();
  const ledger = state as Ledger;
  if (schema === "7") {
    for (const item of Object.values(ledger.actions)) {
      if (item.split) validateBinanceSplitBinding(item.split, item.intent.action);
    }
  }
  return { raw, ledger, schema };
}

async function sync(redis: Redis) {
  const reply: unknown = await redis.call("WAITAOF", 1, 0, 2500);
  if (!Array.isArray(reply) || reply[0] !== 1) throw unavailable();
}

async function confirmRoot(redis: Redis, target: Target, anchor: string, snapshot: Snapshot, enrollment?: NativeEnrollment, retiredRuns: string[] = []) {
  if (await ledgerCommand(redis, target, anchor, "reaffirm", snapshot) !== 1) throw unavailable();
  await sync(redis);
  if ((await read(redis, target, anchor))?.raw !== snapshot.raw) throw unavailable();
  await ordinaryLiveJournal().confirmNativeFinancialWatermark(Buffer.from(JSON.stringify(snapshotMark(snapshot))), enrollment, retiredRuns);
  reportRoot(snapshot);
}

const readinessMessages = {
  R15_REDIS_TOPOLOGY_MISMATCH: "Cache and market Redis must use the same primary and database.",
  R15_REDIS_DURABILITY_UNAVAILABLE: "Verify Redis connectivity, permissions, standalone primary mode, healthy AOF and noeviction.",
  R15_JOURNAL_UNAVAILABLE: "Open the original live journal before activating this workflow.",
  R15_ENROLLMENT_ELIGIBLE: "The original journal is enrolled for first-time initialization.",
  R15_INITIALIZATION_REQUIRED: "Run Coreza Setup to verify first-time enrollment of the original live journal.",
  R15_FINANCIAL_STATE_MISSING: "The financial root is missing. Preserve the original Redis and journal for recovery.",
  R15_FINANCIAL_STATE_CONFLICT: "Financial state does not match the original journal. Preserve both stores for recovery.",
  R15_INITIALIZATION_UNCONFIRMED: "Financial initialization is unconfirmed. Preserve both stores and retry recovery.",
  R15_CREDENTIAL_CUTOVER_REQUIRED: "Complete the stopped R15 credential identity upgrade before activating native orders.",
  R15_CREDENTIAL_CUTOVER_ACTIVE_JOURNAL: "Stop and settle the original live journal writer before upgrading R15.",
  R15_CREDENTIAL_CUTOVER_HOT_OBLIGATION: "Reconcile retained open, unresolved or allocated R15 actions before upgrading.",
  R15_CREDENTIAL_CUTOVER_ARCHIVE_CONFLICT: "Reconcile the retained R15 archive conflict before upgrading.",
  R15_CREDENTIAL_CUTOVER_ARCHIVE_UNVERIFIED: "The R15 archive fence scan could not be verified within its bounds.",
} as const;
type ReadinessCode = keyof typeof readinessMessages;
class NativeReadinessError extends Error {
  readonly isOperational = true;
  constructor(readonly code: ReadinessCode, readonly statusCode = 409) {
    super(`${code}: ${readinessMessages[code]}`);
  }
}
let readiness: { status: string; reason?: ReadinessCode; redisVerified: boolean } = { status: "not_checked", redisVerified: false };
export const nativeFinancialReadiness = () => ({ ...readiness,
  legacyBootstrapIgnored: Boolean(process.env.LIVE_R15_BOOTSTRAP_REDIS_RUN_ID) });

async function verifiedRoot(redis: Redis, target: Target, bootstrap = false, readOnly = false, cutover = false) {
  let volume: ReturnType<typeof ordinaryLiveJournal>;
  try { volume = ordinaryLiveJournal(); }
  catch { throw new NativeReadinessError("R15_JOURNAL_UNAVAILABLE", 503); }
  const spool = volume.nativeFinancialAnchor();
  const anchor = orderDigest("coreza.native.financial/" + spool);
  const markBytes = await volume.nativeFinancialWatermark();
  const mark = markBytes && watermarkSchema.parse(JSON.parse(markBytes.toString()));
  const pendingBytes = await volume.nativeFinancialPending();
  if (pendingBytes && pendingBytes.length > 1024) throw unavailable();
  const pending = pendingBytes && pendingSchema.parse(JSON.parse(pendingBytes.toString()));
  const archiveBytes = await volume.nativeArchivePending();
  if (Boolean(archiveBytes) !== Boolean(pending?.archiveDigest) ||
      (archiveBytes && (archiveBytes.length > 524288 || orderDigest(archiveBytes.toString()) !== pending?.archiveDigest))) throw unavailable();
  const archive = archiveBytes && archiveBatchSchema.parse(JSON.parse(archiveBytes.toString()));
  const enrollmentBytes = await volume.nativeFinancialEnrollment();
  const enrollment = enrollmentBytes && nativeEnrollmentSchema.parse(JSON.parse(enrollmentBytes.toString()));
  const targetIdentity = nativeTargetIdentity(redis, target.database);
  if (enrollment && (enrollment.spool !== spool || enrollment.project !== nativeProject())) throw unavailable();
  const initialized = (): NativeEnrollment => enrollment ? { ...enrollment, phase: "initialized" }
    : { version: 1, project: nativeProject(), spool, target: targetIdentity, origin: "retained-root", phase: "initialized" };
  let snapshot = await read(redis, target, anchor);
  if (pending) {
    if (pending.anchor !== anchor || pending.database !== target.database ||
        (pending.enrollment && (pending.operation !== "initialize" || enrollment?.phase !== "eligible" ||
          pending.enrollment !== orderDigest(JSON.stringify(enrollment)))) ||
        (pending.before ? !mark || !sameMark(pending.before, mark) : mark !== undefined) ||
        BigInt(pending.after.revision) !== BigInt(pending.before?.revision ?? "0") + 1n) throw unavailable();
    if (readOnly) throw new NativeReadinessError(pending.operation === "initialize"
      ? "R15_INITIALIZATION_UNCONFIRMED" : "R15_FINANCIAL_STATE_CONFLICT");
    if (snapshot) {
      const current = snapshotMark(snapshot);
      const successor = sameMark(current, pending.after);
      if (pending.operation === "split_cutover" && (archive || snapshot.schema !== (successor ? "7" : "6"))) throw unavailable();
      if (pending.operation === "broker_cutover" && (archive || snapshot.schema !== (successor ? "6" : "5"))) throw unavailable();
      if (pending.operation === "credential_cutover" && (archive || snapshot.schema !== (successor ? "5" : "4"))) throw unavailable();
      if (archive) await verifyArchiveWrites(redis, archive, successor);
      if (successor) {
        const action = pending.actionId && snapshot.ledger.actions[pending.actionId];
        const verified = pending.operation === "initialize" ? snapshot.raw === INITIAL || snapshot.raw === LEGACY_INITIAL
          : pending.operation === "split_cutover" ? snapshot.schema === "7"
          : pending.operation === "broker_cutover" ? snapshot.schema === "6"
          : pending.operation === "credential_cutover" ? snapshot.schema === "5"
          : archive ? snapshot.ledger.archive?.commitment === pending.archiveDigest
          : pending.operation === "compact" ? !!pending.actionId && !!pending.acknowledgedEntry &&
            snapshot.ledger.acknowledged?.[pending.actionId] === pending.acknowledgedEntry
          : !!action && action.phase === pending.phase && (action.attempt?.attemptId ?? null) === pending.attemptId;
        if (!verified) throw unavailable();
      } else if (!pending.before || !sameMark(current, pending.before)) throw unavailable();
      await confirmRoot(redis, target, anchor, snapshot, bootstrap || pending.operation === "initialize" ? initialized() : undefined,
        successor && archive ? archive.completedRuns : []);
      if (cutover) snapshot = await cutoverNativeLedger(redis, target, anchor, snapshot);
      return { snapshot, anchor };
    }
    if (pending.operation !== "initialize" || pending.before) throw new NativeReadinessError("R15_FINANCIAL_STATE_MISSING");
    if (pending.server !== target.server || !sameMark(pending.after, fingerprint(INITIAL, "1"))) {
      throw new NativeReadinessError("R15_INITIALIZATION_UNCONFIRMED");
    }
  }
  if (!snapshot && !mark && enrollment?.phase === "eligible" && enrollment.target === targetIdentity && bootstrap) {
    const enrollmentDigest = orderDigest(JSON.stringify(enrollment));
    if (pending && pending.enrollment !== enrollmentDigest) throw new NativeReadinessError("R15_INITIALIZATION_UNCONFIRMED");
    try {
      if (!pending) {
        const witness: Pending = { version: 1, anchor, ...target, before: null, after: fingerprint(INITIAL, "1"),
          operation: "initialize", actionId: null, attemptId: null, phase: null, enrollment: enrollmentDigest };
        await volume.stageNativeFinancialTransition(Buffer.from(JSON.stringify(witness)));
      }
      if (await ledgerCommand(redis, target, anchor, "initialize", undefined, INITIAL) !== 1) throw unavailable();
      snapshot = await read(redis, target, anchor);
      if (snapshot?.raw !== INITIAL || snapshot.schema !== "5") throw unavailable();
      await confirmRoot(redis, target, anchor, snapshot, initialized());
      return { snapshot, anchor };
    } catch { throw new NativeReadinessError("R15_INITIALIZATION_UNCONFIRMED"); }
  }
  if (!snapshot) {
    if (readOnly && !mark && enrollment?.phase === "eligible" && enrollment.target === targetIdentity) {
      throw new NativeReadinessError("R15_ENROLLMENT_ELIGIBLE");
    }
    throw new NativeReadinessError(mark || enrollment?.phase === "initialized" ? "R15_FINANCIAL_STATE_MISSING"
      : pending ? "R15_INITIALIZATION_UNCONFIRMED" : "R15_INITIALIZATION_REQUIRED");
  }
  if (!mark || !sameMark(mark, snapshotMark(snapshot))) throw unavailable();
  if (bootstrap && enrollment?.phase !== "initialized") {
    await volume.confirmNativeFinancialWatermark(Buffer.from(JSON.stringify(mark)), initialized());
  }
  if (cutover) snapshot = await cutoverNativeLedger(redis, target, anchor, snapshot);
  return { snapshot, anchor };
}

/** Run during activation, before a financial workflow can open a source. */
export async function verifyNativeFinancialTopology(bootstrap = true, readOnly = false): Promise<Target> {
  let redisVerified = false;
  try {
    const [cache, market] = await Promise.all([inspectTarget(getRedisCache()), inspectTarget(getMarketStreamRedis(getRedisQueue))]);
    if (!targetsMatch(cache, market)) throw new NativeReadinessError("R15_REDIS_TOPOLOGY_MISMATCH");
    await exclusive("other", () => connection(cache, async redis => {
      redisVerified = true;
      const { snapshot } = await verifiedRoot(redis, cache, bootstrap, readOnly, !readOnly);
      if (snapshot.schema !== "5" && snapshot.schema !== "6" && snapshot.schema !== "7") throw new NativeReadinessError("R15_CREDENTIAL_CUTOVER_REQUIRED");
    }));
    readiness = { status: "initialized", redisVerified };
    return cache;
  } catch (error) {
    const failure = error instanceof NativeReadinessError ? error : redisVerified
      ? new NativeReadinessError("R15_FINANCIAL_STATE_CONFLICT") : new NativeReadinessError("R15_REDIS_DURABILITY_UNAVAILABLE", 503);
    readiness = { status: failure.code === "R15_ENROLLMENT_ELIGIBLE" ? "eligible"
      : failure.code === "R15_INITIALIZATION_REQUIRED" ? "enrollment_required" : failure.statusCode === 503 ? "unavailable" : "held",
      reason: failure.code, redisVerified };
    countLive("native_financial_readiness", failure.code);
    throw failure;
  }
}

export async function probeNativeFinancialReadiness() {
  await verifyNativeFinancialTopology(false, true).catch(() => undefined);
}

async function commitLedger(redis: Redis, target: Target, anchor: string, before: Snapshot, ledger: Ledger,
  evidence: Pick<Pending, "operation" | "actionId" | "attemptId" | "phase" | "acknowledgedEntry">,
  ceiling: number, proof?: SourceProof, accountKey = "", recoveryUser = "", archive?: ArchiveBatch): Promise<Snapshot> {
  const raw = JSON.stringify(ledger);
  const reserved = before.schema === "7" ? reservedSplitSlots(ledger.actions) * BINANCE_SPLIT_SLOT_BYTES : 0;
  if (rootBytes(raw, ledger.revision) > Math.min(ceiling, FINANCIAL_LIMIT - reserved)) {
    countLive("native_financial_capacity", "held");
    throw new NativeFinancialCapacityError();
  }
  const volume = ordinaryLiveJournal();
  if (await volume.nativeFinancialPending()) throw unavailable();
  const archiveRaw = archive ? JSON.stringify(archive) : "";
  if (Buffer.byteLength(archiveRaw) > 524288) throw unavailable();
  const witness: Pending = { version: 1, anchor, ...target, before: snapshotMark(before), after: fingerprint(raw, ledger.revision),
    ...evidence, ...(archiveRaw && { archiveDigest: orderDigest(archiveRaw) }) };
  await volume.stageNativeFinancialTransition(Buffer.from(JSON.stringify(witness)), archiveRaw ? Buffer.from(archiveRaw) : undefined);
  if (await ledgerCommand(redis, target, anchor, evidence.operation, before, raw, evidence.actionId ?? "", proof, accountKey,
    recoveryUser, before.schema, archiveRaw) !== 1) throw unavailable();
  await sync(redis);
  const schema: Snapshot["schema"] = evidence.operation === "split_cutover" ? "7"
    : evidence.operation === "broker_cutover" ? "6" : evidence.operation === "credential_cutover" ? "5"
    : evidence.operation === "migrate" ? "4" : before.schema;
  const after = await read(redis, target, anchor);
  if (after?.raw !== raw || after.schema !== schema) throw unavailable();
  if (archive) await verifyArchiveWrites(redis, archive, true);
  await volume.confirmNativeFinancialWatermark(Buffer.from(JSON.stringify(witness.after)), undefined, archive?.completedRuns);
  const committed = { raw, ledger, schema };
  reportRoot(committed);
  return committed;
}

function change(redis: Redis, target: Target, anchor: string, before: Snapshot, op: Exclude<Pending["operation"], "initialize" | "compact" | "migrate" | "credential_cutover" | "broker_cutover" | "split_cutover" | "archive" | "archive_conflict">,
  id: string, action: NativeAction, proof?: SourceProof, recoveryUser = ""): Promise<Snapshot> {
  const ledger: Ledger = { ...before.ledger, revision: (BigInt(before.ledger.revision) + 1n).toString(),
    actions: { ...before.ledger.actions, [id]: action } };
  const open = op === "prepare" ? Object.values(ledger.actions).filter(item =>
    before.schema === "7" ? item.phase !== "retired" : unresolved(item)).length : 0;
  let ceiling = FINANCIAL_LIMIT;
  if (op === "prepare") {
    ceiling -= ATTEMPT_RESERVE + open * OBSERVATION_RESERVE + reservedSplitSlots(ledger.actions) * BINANCE_SPLIT_SLOT_BYTES;
    if (action.split && Buffer.byteLength(JSON.stringify(ledger)) - Buffer.byteLength(before.raw) > BINANCE_SPLIT_PREPARE_BYTES) {
      throw new NativeFinancialCapacityError();
    }
    const inDelivery = Object.values(ledger.actions).filter(item => item.source.runId === action.source.runId);
    if (inDelivery.some(item => item.split) && inDelivery.length + reservedSplitSlots(ledger.actions, action.source.runId) > 256) {
      throw new NativeFinancialCapacityError();
    }
  }
  const commit = () => commitLedger(redis, target, anchor, before, ledger,
    { operation: op, actionId: id, attemptId: action.attempt?.attemptId ?? null, phase: action.phase }, ceiling, proof, action.accountKey, recoveryUser);
  return op === "prepare" || op === "observe" ? measureLiveStage(`native_financial_${op}`, commit) : commit();
}

function makeIntent(account: NativeCredentialScope, body: NativeRequest, action: ReturnType<typeof deriveOrderAction>, targetOrderId?: string): NativeIntent {
  const operation = targetOrderId ? "cancel" : isPlacement(body) || isBrokerPlacement(body) ? "submit" : "close";
  const route = targetOrderId ? isBrokerPlacement(body)
    ? body.broker === "binance" ? body.path : `/orders/${encodeURIComponent(targetOrderId)}`
    : `/v2/orders/${encodeURIComponent(targetOrderId)}` : isPlacement(body) ? "/v2/orders" : body.path;
  const fingerprint = orderDigest(encodeIdentity("coreza.live.native.order.v3", [
    nativeCredentialKey(account), operation, targetOrderId ? [targetOrderId] : [],
    route, JSON.stringify(body),
  ]));
  return {
    action, operation, requestVersion: 3, fingerprint,
    clientOrderId: !targetOrderId && isBrokerPlacement(body) ? body.providerClientOrderId : isPlacement(body) && !targetOrderId ? body.client_order_id : "cz-" + action.actionId.slice(0, 40),
  };
}

const providerClientId = (action: NativeAction) => isBrokerPlacement(action.body) ? action.body.providerClientOrderId : isPlacement(action.body) ? action.body.client_order_id : action.observation?.providerClientOrderId;

function retainedOwner(action: NativeAction): OrderOwner {
  const { userId, workflowId, runId, activationId } = action.source;
  return {
    source: `${action.account.broker}_trading`, userId, workflowId, runId, reportingExecutionId: activationId,
    nodeId: action.intent.action.nodeId, symbol: action.body.symbol, createdAt: new Date().toISOString(),
    ...("kind" in action.account ? { nativeScopeKind: action.account.kind, nativeScopeKey: action.accountKey }
      : { accountId: action.account.accountId }),
    ...("routeKey" in action.account ? { routeKey: action.account.routeKey } : {}),
    environment: action.account.environment, nativeClientOrderId: providerClientId(action),
  };
}

async function projectOrderOwner(action: NativeAction, orderId?: string) {
  // Use bounded queue commands so a projection failure cannot stall financial authorization.
  const redis = createActivationRegistryConnection();
  try {
    await redis.connect();
    await OrderOwnerRegistry.saveOwner({
      ...retainedOwner(action),
      clientOrderId: providerClientId(action), orderId,
    }, redis);
  } finally {
    redis.disconnect();
  }
}

const emptyArchive = (): ArchiveManifest => ({ records: 0, indexes: 0, fences: 0, bytes: 0, commitment: "" });
const archiveIndex = {
  client: (user: string, account: string, id: string) => `client:${user}:${account}:${id}`,
  order: (user: string, account: string, id: string) => `order:${user}:${account}:${id}`,
  owner: (user: string, workflow: string, id: string) => `owner:${user}:${workflow}:${id}`,
  brokerOwner: (user: string, workflow: string, broker: string, client: string) => `owner-client:${user}:${workflow}:${broker}:${client}`,
  delivery: (user: string, workflow: string, activation: string, run: string) => `delivery:${user}:${workflow}:${activation}:${run}`,
};

function deliveryIndex(source: OrdinaryFinancialSource) {
  return archiveIndex.delivery(source.userId, source.workflowId, source.activationId, source.runId);
}

function orderIndexes(item: NativeAction) {
  if (item.target) return [];
  const providerId = providerClientId(item);
  if (!providerId) throw unavailable();
  const { userId, workflowId } = item.source;
  const clientIndex = archiveIndex.client(userId, item.accountKey, providerId);
  // A definitive rejection has no broker order ID. Retain the replay index only.
  if (isKnownRejection(item)) return [clientIndex];
  if (!item.observation) throw unavailable();
  return [clientIndex,
    archiveIndex.order(userId, item.accountKey, item.observation.orderId),
    item.account.broker === "alpaca" ? archiveIndex.owner(userId, workflowId, item.observation.orderId) :
      archiveIndex.brokerOwner(userId, workflowId, item.account.broker, providerId)];
}

async function archiveField(redis: Redis, bucket: typeof archiveBuckets[number], field: string) {
  const key = RedisKeys.nativeFinancialArchive(bucket);
  const value = await redis.hget(key, field);
  if (value !== null) {
    const expiry = await redis.call("HPTTL", key, "FIELDS", 1, field);
    if (!Array.isArray(expiry) || expiry[0] !== -1) throw unavailable();
  }
  return value;
}

async function verifyArchiveWrites(redis: Redis, batch: ArchiveBatch, applied: boolean) {
  const scan = redis.pipeline();
  for (const [bucket, field] of batch.writes) {
    const key = RedisKeys.nativeFinancialArchive(bucket);
    scan.hget(key, field).call("HPTTL", key, "FIELDS", 1, field);
  }
  if (!batch.writes.length) return;
  const replies = await scan.exec();
  if (!replies || replies.length !== batch.writes.length * 2) throw unavailable();
  for (const [index, [, , previous, value]] of batch.writes.entries()) {
    const [error, actual] = replies[2 * index];
    const [expiryError, expiry] = replies[2 * index + 1];
    const expected = applied ? value : previous;
    if (error || actual !== expected || expiryError ||
        (expected !== null && (!Array.isArray(expiry) || expiry[0] !== -1))) throw unavailable();
  }
}

function archiveCommit(redis: Redis, target: Target, anchor: string, snapshot: Snapshot,
  operation: "archive" | "migrate" | "archive_conflict", batch: ArchiveBatch, actions: Ledger["actions"],
  actionId: string | null = null, accountKey = "", userId = "") {
  const manifest = { ...(snapshot.ledger.archive ?? emptyArchive()), commitment: orderDigest(JSON.stringify(batch)) };
  for (const [bucket, field, previous, after] of batch.writes) {
    if (previous === null) {
      manifest[bucket]++;
      manifest.bytes += Buffer.byteLength(field);
    }
    manifest.bytes += Buffer.byteLength(after) - Buffer.byteLength(previous ?? "");
  }
  if (operation === "archive" && manifest.bytes > archiveLimit) throw new NativeFinancialCapacityError();
  const ledger = { revision: (BigInt(snapshot.ledger.revision) + 1n).toString(), actions, archive: manifest };
  return commitLedger(redis, target, anchor, snapshot, ledger, { operation, actionId, attemptId: null, phase: null },
    FINANCIAL_LIMIT, undefined, accountKey, userId, batch);
}

function migrateNativeLedger(redis: Redis, target: Target, anchor: string, snapshot: Snapshot) {
  // The exclusive authority owns the original volume. No other local caller
  // can hold a dispatch permit while this schema transition runs.
  const writes: ArchiveBatch["writes"] = Object.entries(snapshot.ledger.acknowledged ?? {}).map(([scope, entry]) =>
    ["fences", scope, null, entry]);
  return archiveCommit(redis, target, anchor, snapshot, "migrate", { retired: [], writes, completedRuns: [] }, snapshot.ledger.actions);
}

async function cutoverNativeLedger(redis: Redis, target: Target, anchor: string, snapshot: Snapshot): Promise<Snapshot> {
  if (snapshot.schema === "5" || snapshot.schema === "6" || snapshot.schema === "7") return snapshot;
  const journal = ordinaryLiveJournal().status();
  if (journal.tradingWriter && !journal.settled) throw new NativeReadinessError("R15_CREDENTIAL_CUTOVER_ACTIVE_JOURNAL");
  const actions = Object.values(snapshot.ledger.actions);
  if (actions.some(item => "kind" in item.account || !isCanonicalUuid(item.account.accountId) ||
      !isCanonicalUuid(item.source.userId) || !isCanonicalUuid(item.credential.id))) {
    throw new NativeReadinessError("R15_FINANCIAL_STATE_CONFLICT");
  }
  if (actions.some(item => unresolved(item) || hasRetainedAllocation(item))) {
    throw new NativeReadinessError("R15_CREDENTIAL_CUTOVER_HOT_OBLIGATION");
  }
  if (snapshot.schema === "3") snapshot = await migrateNativeLedger(redis, target, anchor, snapshot);
  let cursor = "0";
  // The original journal volume and authority lock cover the stopped writer.
  // Preserve replay fences and validate conflict references without a bulk read.
  for (let page = 0; page < 1024; page++) {
    const [next, fields] = await redis.hscan(RedisKeys.nativeFinancialArchive("fences"), cursor, "MATCH", "conflict:*", "COUNT", 256);
    if (fields.length % 2 !== 0) throw new NativeReadinessError("R15_CREDENTIAL_CUTOVER_ARCHIVE_UNVERIFIED");
    if (fields.length) {
      const [field, id] = fields;
      const action = await readArchivedAction(redis, id);
      if (!action || "kind" in action.account || field !== "conflict:" + action.accountKey ||
          await archiveField(redis, "fences", field) !== id) {
        throw new NativeReadinessError("R15_CREDENTIAL_CUTOVER_ARCHIVE_UNVERIFIED");
      }
      throw new NativeReadinessError("R15_CREDENTIAL_CUTOVER_ARCHIVE_CONFLICT");
    }
    cursor = next;
    if (cursor === "0") {
      const ledger = { ...snapshot.ledger, revision: (BigInt(snapshot.ledger.revision) + 1n).toString() };
      return commitLedger(redis, target, anchor, snapshot, ledger,
        { operation: "credential_cutover", actionId: null, attemptId: null, phase: null }, FINANCIAL_LIMIT);
    }
  }
  throw new NativeReadinessError("R15_CREDENTIAL_CUTOVER_ARCHIVE_UNVERIFIED");
}

const deliveryIds = z.array(digestSchema).max(256);
async function readArchivedAction(redis: Redis, id: string): Promise<NativeAction | undefined> {
  if (!digestSchema.safeParse(id).success) throw unavailable();
  const raw = await archiveField(redis, "records", id);
  if (raw === null) return;
  if (Buffer.byteLength(raw) > 32768) throw unavailable();
  const { digest, ...record } = JSON.parse(raw) as {
    version: 1; digest: string; action: NativeAction; settlement: DeliverySettlement;
  };
  const { action, settlement } = record;
  if (action.split) validateBinanceSplitBinding(action.split, action.intent.action);
  const identityMatches = "kind" in action.account
    ? action.account.kind === "credential-v1" && action.intent.requestVersion === 3 &&
      sameCredentialScope(action, action.account) && nativeCredentialKey(action.account) === action.accountKey
    : action.intent.requestVersion === 2 && orderAccountKey(action.account) === action.accountKey;
  if (record.version !== 1 || digest !== orderDigest(JSON.stringify(record)) || action.intent.action.actionId !== id ||
      !identityMatches || action.phase !== "settled" || !hasTerminalEvidence(action) || !settledEvidence(settlement, action)) throw unavailable();
  const indexes = orderIndexes(action);
  for (const field of indexes) if (await archiveField(redis, "indexes", field) !== id) throw unavailable();
  const matches = deliveryIds.parse(JSON.parse(await archiveField(redis, "indexes", deliveryIndex(action.source)) ?? "null"));
  if (!matches.includes(id)) throw unavailable();
  return action;
}

const redisTarget = async () => {
  const [cache, market] = await Promise.all([inspectTarget(getRedisCache()), inspectTarget(getMarketStreamRedis(getRedisQueue))]);
  if (!targetsMatch(cache, market)) throw new NativeReadinessError("R15_REDIS_TOPOLOGY_MISMATCH");
  return cache;
};

async function recordArchivedConflict(redis: Redis, target: Target, anchor: string, snapshot: Snapshot,
  action: NativeAction, observation: NativeAlpacaObservation) {
  const id = action.intent.action.actionId;
  const legacy = snapshot.schema !== "5" && snapshot.schema !== "6" && snapshot.schema !== "7";
  const field = legacy ? "conflict:" + action.accountKey : archivedActionConflict(id);
  const previous = await archiveField(redis, "fences", field);
  const correction = JSON.stringify(observation);
  const correctionField = `conflict:${id}:${orderDigest(correction)}`;
  const recorded = await archiveField(redis, "indexes", correctionField);
  if (recorded === correction && (legacy ? previous !== null : previous === id)) return;
  if ((recorded !== null && (legacy || recorded !== correction)) || (!legacy && previous !== null && previous !== id)) throw unavailable();
  const batch: ArchiveBatch = { retired: [], completedRuns: [], writes: [
    ["indexes", correctionField, recorded, correction], ["fences", field, previous, id],
  ] };
  await archiveCommit(redis, target, anchor, snapshot, "archive_conflict", batch, snapshot.ledger.actions,
    id, action.accountKey, action.source.userId);
  countLive("native_financial_recovery", "archive_conflict");
}

async function archivedConflict(redis: Redis, action: NativeAction): Promise<"held" | "legacy" | "clear"> {
  const id = action.intent.action.actionId;
  const marked = await archiveField(redis, "fences", archivedActionConflict(id));
  if (marked !== null) {
    if (marked !== id) throw unavailable();
    return "held";
  }
  const legacy = await archiveField(redis, "fences", "conflict:" + action.accountKey);
  if (legacy === null) return "clear";
  if (legacy === id) return "held";
  // An old scope pointer could have been overwritten by another order.
  // Consult only correction evidence for this exact action, within a bounded read.
  let cursor = "0";
  for (let page = 0; page < 128; page++) {
    const [next, fields] = await redis.hscan(RedisKeys.nativeFinancialArchive("indexes"), cursor, "MATCH", `conflict:${id}:*`, "COUNT", 256);
    if (fields.length) return "held";
    if (next === "0") return "legacy";
    cursor = next;
  }
  throw unavailable();
}

// Archived corrections are retained as action-scoped fences. Inspect those
// fences against the same verified root revision used by prepare; an incomplete
// scan is not evidence that the route is clear. No network I/O inside Lua.
async function findArchivedSplitConflict(redis: Redis, routeKey: string, instrument: string): Promise<NativeAction | undefined> {
  let cursor = "0";
  for (let page = 0; page < 128; page++) {
    const [next, fields] = await redis.hscan(RedisKeys.nativeFinancialArchive("fences"), cursor,
      "MATCH", "action-conflict:*", "COUNT", 256);
    if (fields.length % 2 !== 0) throw unavailable();
    for (let index = 0; index < fields.length; index += 2) {
      const [field, id] = [fields[index], fields[index + 1]];
      if (field !== archivedActionConflict(id) || await archiveField(redis, "fences", field) !== id) throw unavailable();
      const action = await readArchivedAction(redis, id);
      if (!action) throw unavailable();
      if (action.split && "routeKey" in action.account && action.account.routeKey === routeKey &&
          action.account.instrument === instrument) return action;
    }
    if (next === "0") return;
    cursor = next;
  }
  throw unavailable();
}

async function archivedByIndex(redis: Redis, index: string) {
  const id = await archiveField(redis, "indexes", index);
  if (!id) return;
  const action = await readArchivedAction(redis, id);
  if (!action || !orderIndexes(action).includes(index)) throw unavailable();
  return action;
}

type ScopedOrderIdentity = { orderId: string; clientOrderId?: string } |
  { orderId?: never; clientOrderId: string; legacyOrderId?: string };
async function findScopedOrder(redis: Redis, snapshot: Snapshot, scope: NativeCredentialScope, credential: CredentialVersion,
  identity: ScopedOrderIdentity, workflowId?: string) {
  const key = nativeCredentialKey(scope);
  const matches = (item: NativeAction) => !item.target && sameCredentialScope(item, scope) &&
    (identity.orderId === undefined || item.observation?.orderId === identity.orderId) &&
    (identity.clientOrderId === undefined || providerClientId(item) === identity.clientOrderId);
  const hot = Object.values(snapshot.ledger.actions).filter(matches);
  if (snapshot.ledger.archive) {
    const scopedIndex = identity.orderId !== undefined ? archiveIndex.order(scope.userId, key, identity.orderId)
      : archiveIndex.client(scope.userId, key, identity.clientOrderId);
    const scoped = await archivedByIndex(redis, scopedIndex);
    if (scoped && !matches(scoped)) throw unavailable();
    if (scoped) hot.push(scoped);
    const legacyOrderId = identity.orderId ?? ("legacyOrderId" in identity ? identity.legacyOrderId : undefined);
    if (scope.broker === "alpaca" && !scoped && workflowId && legacyOrderId) {
      const legacy = await archivedByIndex(redis, archiveIndex.owner(scope.userId, workflowId, legacyOrderId));
      if (legacy && !("kind" in legacy.account) && matches(legacy)) hot.push(legacy);
    }
  }
  if (hot.length > 1) throw unavailable();
  const item = hot[0];
  if (!item) return;
  if (!sameCredential(item.credential, credential)) throw unavailable();
  if ("kind" in item.account) {
    if (item.account.kind !== scope.kind || item.account.userId !== scope.userId || item.account.credentialId !== scope.credentialId ||
        item.accountKey !== key || item.intent.requestVersion !== 3) throw unavailable();
  } else if (orderAccountKey(item.account) !== item.accountKey) throw unavailable();
  return item;
}

function matchesSettlement(evidence: DeliverySettlement, item: NativeAction) {
  return evidence?.version === 1 &&
    evidence.mode === (item.source.reservation ? "journal" : "reference") &&
    typeof evidence.receipt === "string" && evidence.digest === orderDigest(evidence.receipt) &&
    JSON.stringify(evidence.source) === JSON.stringify(item.source);
}

function settledEvidence(evidence: DeliverySettlement, item: NativeAction) {
  return evidence?.state === "confirmed" && matchesSettlement(evidence, item);
}

function deliveryCommit(settlement: DeliverySettlement): NativeDeliveryCommit {
  return { run: settlement.source.runId, staged: Buffer.from(JSON.stringify({ ...settlement, state: "staged" })),
    confirmed: Buffer.from(JSON.stringify({ ...settlement, state: "confirmed" })) };
}

async function reaffirmSettlement(redis: Redis, evidence: NativeDeliveryCommit) {
  const key = RedisKeys.nativeFinancialSettlement(evidence.run);
  const digest = orderDigest(evidence.staged.toString());
  const result: unknown = await redis.eval(`
    local saved = redis.call('GET', KEYS[1])
    if not saved then return 0 end
    if saved ~= ARGV[1] or redis.call('PTTL', KEYS[1]) ~= -1 then return -1 end
    redis.call('SET', KEYS[1], saved)
    return 1
  `, 1, key, digest);
  if (result === 0) return false;
  if (result !== 1) throw unavailable();
  await sync(redis);
  if (await redis.get(key) !== digest) throw unavailable();
  return true;
}

let compactionOffset = 0;
type EvidenceRetry = { delay: number; checkedAt: number };
type ArchiveSweep = { checked: Map<string, EvidenceRetry>; recoveredCheck?: EvidenceRetry; pressure: boolean };
const proofRetries = new Map<string, EvidenceRetry>();
let proofRetryAnchor: string | undefined;

type CompactionProof = { outcome: "missing_evidence" | "oversized_evidence" | "invalid_evidence" } |
  { outcome: "staged_evidence" | "confirmed_evidence"; proof: DeliverySettlement };

function readCompactionProof(run: string, saved: Buffer | undefined): CompactionProof {
  if (!saved) return { outcome: "missing_evidence" };
  if (saved.length > 8192) return { outcome: "oversized_evidence" };
  try {
    const proof = JSON.parse(saved.toString()) as DeliverySettlement;
    if (proof?.version === 1 && proof.source?.runId === run &&
        proof.mode === (proof.source.reservation ? "journal" : "reference") &&
        (proof.writer === undefined || typeof proof.writer === "string") &&
        (proof.state === "staged" || proof.state === "confirmed") &&
        typeof proof.receipt === "string" && proof.digest === orderDigest(proof.receipt)) {
      return { outcome: proof.state === "staged" ? "staged_evidence" : "confirmed_evidence", proof };
    }
  } catch { /* Retain the action when the evidence cannot be decoded. */ }
  return { outcome: "invalid_evidence" };
}

export function compactNativeFinancialArchive(target?: Target, prioritizeRun?: string,
  stoppedActivation?: Pick<OrdinaryFinancialSource, "userId" | "workflowId" | "activationId">) {
  const compact = () => compactArchive(target, prioritizeRun, stoppedActivation);
  return prioritizeRun ? measureLiveStage("native_financial_targeted_compaction", compact) : compact();
}

async function compactArchive(target?: Target, prioritizeRun?: string,
  stoppedActivation?: Pick<OrdinaryFinancialSource, "userId" | "workflowId" | "activationId">, sweep?: ArchiveSweep) {
  if (prioritizeRun) proofRetries.delete(prioritizeRun);
  const volume = ordinaryLiveJournal();
  if (!await volume.nativeFinancialWatermark()) return;
  const verifiedTarget = target ?? await redisTarget();
  return exclusive("archive", () => connection(verifiedTarget, async redis => {
    const { snapshot, anchor } = await measureLiveStage("native_financial_archive_verify", () => verifiedRoot(redis, verifiedTarget));
    if (!snapshot.ledger.archive) return;
    if (proofRetryAnchor !== anchor) {
      proofRetries.clear();
      proofRetryAnchor = anchor;
    }
    if (prioritizeRun) proofRetries.delete(prioritizeRun);
    if (sweep) {
      const now = performance.now();
      for (const [run, retry] of proofRetries) if (now - retry.checkedAt > 600_000) proofRetries.delete(run);
    }
    const proofByRun = new Map<string, CompactionProof>();
    const checkedThisSweep = (run: string, retry: EvidenceRetry | undefined) => retry && sweep?.checked.get(run) === retry;
    const readProof = async (run: string) => {
      const cached = proofByRun.get(run);
      if (cached) return cached;
      const result = readCompactionProof(run, await volume.nativeDeliveryEvidence(run));
      countLive("native_financial_retirement", result.outcome);
      const previous = proofRetries.get(run);
      proofRetries.delete(run);
      if (sweep && result.outcome !== "confirmed_evidence") {
        const retry = { checkedAt: performance.now(), delay: Math.min(300_000, (previous?.delay || 15_000) * 2) };
        if (proofRetries.size >= 256) {
          for (const oldest of proofRetries.keys()) { proofRetries.delete(oldest); break; }
        }
        proofRetries.set(run, retry);
        sweep.checked.set(run, retry);
      }
      proofByRun.set(run, result);
      return result;
    };
    const actions = { ...snapshot.ledger.actions };
    const all = Object.entries(actions);
    const recorded = prioritizeRun || stoppedActivation ? undefined : volume.nativeRecordedDelivery();
    const recordedRetry = recorded && proofRetries.get(recorded.reservation.run);
    if (recorded && (!recordedRetry || sweep?.recoveredCheck !== recordedRetry)) {
      const run = recorded.reservation.run;
      const saved = await readProof(run);
      const proof = "proof" in saved ? saved.proof : undefined;
      if (proof?.state === "staged" && proof.writer && proof.writer !== settlementWriter && proof.mode === "journal" &&
          proof.receipt === JSON.stringify(recorded.receipt) && proof.source.reservation === JSON.stringify(recorded.reservation) &&
          all.some(([, action]) => matchesSettlement(proof, action))) {
        const evidence = deliveryCommit(proof);
        if (await reaffirmSettlement(redis, evidence)) {
          await volume.settleOrdinaryDelivery(recorded.reservation, recorded.receipt, evidence, true);
          proof.state = "confirmed";
          proofRetries.delete(run);
          countLive("native_financial_retirement", "journal_settlement_recovered");
        }
      }
      if (sweep) sweep.recoveredCheck = proofRetries.get(run);
    }
    const scanStarted = timingNow();
    const activeTargets = new Set(all.filter(([, item]) => unresolved(item) && item.target).map(([, item]) => item.target?.actionId));
    const candidates = all.filter(([id, item]) => (!prioritizeRun || item.source.runId === prioritizeRun) &&
       (!stoppedActivation || (item.source.userId === stoppedActivation.userId &&
         item.source.workflowId === stoppedActivation.workflowId && item.source.activationId === stoppedActivation.activationId)) &&
      (item.intent.requestVersion === 2 || item.intent.requestVersion === 3) &&
      !item.intent.reservation && item.phase === "settled" && hasTerminalEvidence(item) &&
      (!item.split || id === item.split.firstActionId || !actions[item.split.firstActionId]) &&
      item.attempt && !activeTargets.has(id) && (!item.target || !actions[item.target.actionId] ||
        actions[item.target.actionId].phase === "settled"));
    observeStage("native_financial_archive_scan", scanStarted);
    if (LIVE_TIMING_ENABLED && !prioritizeRun && !stoppedActivation) {
      const now = Date.now();
      const oldest = candidates.reduce((time, [, item]) => Math.min(time, Number(item.source.entry.split("-", 1)[0])), now);
      observeNativeArchiveCandidates(candidates.length, (now - oldest) / 1000);
    }
    if (!candidates.length) return;
    const offset = prioritizeRun || stoppedActivation ? 0 : compactionOffset % candidates.length;
    const selected = [...candidates.slice(offset), ...candidates.slice(0, offset)].slice(0, COMPACTION_BATCH);
    if (!prioritizeRun && !stoppedActivation) compactionOffset = offset + selected.length;
    const batch: ArchiveBatch = { retired: [], writes: [], completedRuns: [] };
    const deliveries = new Map<string, string[]>();
    const evaluatedRuns = new Set<string>();
    const retiredRuns = new Set<string>();
    const indexFields = new Set<string>();
    let batchBytes = 0;
    for (const [id, item] of selected) {
      const run = item.source.runId;
      if (!evaluatedRuns.has(run)) {
        evaluatedRuns.add(run);
        const retry = sweep && proofRetries.get(run);
        if (!proofByRun.has(run) && retry && (checkedThisSweep(run, retry) ||
            (!sweep?.pressure && performance.now() - retry.checkedAt < retry.delay))) {
          countLive("native_financial_retirement", "evidence_deferred");
          continue;
        }
        const saved = await readProof(run);
        const proof = "proof" in saved ? saved.proof : undefined;
        if (proof?.state === "staged" && proof.writer && proof.writer !== settlementWriter && proof.mode === "reference" &&
            matchesSettlement(proof, item)) {
          const evidence = deliveryCommit(proof);
          if (await reaffirmSettlement(redis, evidence)) {
            await volume.confirmNativeReferenceDelivery(evidence);
            proof.state = "confirmed";
            proofRetries.delete(run);
            countLive("native_financial_retirement", "reference_settlement_recovered");
          }
        }
      }
      const saved = proofByRun.get(run);
      const settlement = saved && "proof" in saved ? saved.proof : undefined;
      if (!settlement || !settledEvidence(settlement, item)) continue;
      const indexes = orderIndexes(item);
      const occupied = await Promise.all(indexes.map(field => archiveField(redis, "indexes", field)));
      if (indexes.some(field => indexFields.has(field)) || occupied.some(value => value !== null)) {
        countLive("native_financial_retirement", "index_conflict");
        continue;
      }
      const record = { version: 1, action: item, settlement };
      const raw = JSON.stringify({ ...record, digest: orderDigest(JSON.stringify(record)) });
      const bytes = Buffer.byteLength(raw);
      if (bytes > 32768) continue;
      if (batchBytes + 2 * bytes > 448 * 1024) break;
      batchBytes += 2 * bytes;
      for (const field of indexes) indexFields.add(field);
      batch.retired.push([id, raw]);
      batch.writes.push(["records", id, null, raw], ...indexes.map((field): ArchiveBatch["writes"][number] => ["indexes", field, null, id]));
      const field = deliveryIndex(item.source);
      const ids = deliveries.get(field) ?? [];
      ids.push(id);
      deliveries.set(field, ids);
      retiredRuns.add(run);
      delete actions[id];
    }
    if (!batch.retired.length) return;
    for (const [field, ids] of deliveries) {
      const previous = await archiveField(redis, "indexes", field);
      const combined = deliveryIds.parse([...(previous ? deliveryIds.parse(JSON.parse(previous)) : []), ...ids]);
      batch.writes.push(["indexes", field, previous, JSON.stringify(combined)]);
    }
    const remainingRuns = new Set(Object.values(actions).map(item => item.source.runId));
    batch.completedRuns = [...retiredRuns].filter(run => !remainingRuns.has(run));
    for (const run of batch.completedRuns) {
      const saved = proofByRun.get(run);
      if (!saved || !("proof" in saved) || !saved.proof.writer) continue;
      const settlement = saved.proof;
      const { staged } = deliveryCommit(settlement);
      const deleted: unknown = await redis.eval(`
        local saved = redis.call('GET', KEYS[1])
        if not saved then return 0 end
        if saved ~= ARGV[1] or redis.call('PTTL', KEYS[1]) ~= -1 then return -1 end
        return redis.call('DEL', KEYS[1])
      `, 1, RedisKeys.nativeFinancialSettlement(run), orderDigest(staged.toString()));
      if (deleted !== 0 && deleted !== 1) throw unavailable();
    }
    await archiveCommit(redis, verifiedTarget, anchor, snapshot, "archive", batch, actions);
    countLive("native_financial_retirement", "archived");
    return batch.retired.length;
  }));
}

export async function sweepNativeFinancialArchive() {
  const sweep: ArchiveSweep = { checked: new Map(), pressure: false };
  await compactArchive(undefined, undefined, undefined, sweep)
    .catch(() => countLive("native_financial_retirement", "unconfirmed"));
  if (nativeFinancialUnderPressure()) {
    sweep.pressure = true;
    await compactArchive(undefined, undefined, undefined, sweep)
      .catch(() => countLive("native_financial_retirement", "unconfirmed"));
  }
}

// Only the explicit stop path calls this after the old activation is drained.
// Reuse the existing durable compaction protocol; do not erase broker evidence.
export async function compactStoppedNativeFinancialActivation(userId: string, workflowId: string, activationId: string) {
  for (let batch = 0; batch < 16; batch++) {
    if (!await compactNativeFinancialArchive(undefined, undefined, { userId, workflowId, activationId })) break;
  }
}

export type NativeFinancialDelivery = ReturnType<typeof nativeFinancialDelivery>;

export function nativeFinancialDelivery(target: Target, admission: OrdinaryFinancialSource & { allocationPolicy: "broker-managed-v1" }, binding: SourceBinding,
  eventId: EventId, streamFields: readonly string[], live: () => boolean) {
  const ordinals = new Map<string, number>();
  const knownFailures = new Map<string, "ORDER_REJECTED" | "ORDER_CANCEL_NOT_APPLIED">();
  const incompleteSplits = new Set<string>();
  const replayScope = orderDigest(encodeIdentity("coreza.live.native.replay.scope.v1", [admission.userId, admission.workflowId,
    admission.activationId, admission.graph, admission.owner, admission.server, admission.stream, admission.group, admission.consumer]));
  const source = { ...admission, replayScope };
  const proof = { source, fields: JSON.stringify(streamFields) };
  let blocked = false;
  let hasSplitInvocation = false;
  const active = () => !blocked && live() && bindingBytes <= ATTEMPT_RESERVE - 1024;
  const checkScope = (adapter: Pick<CancelAdapter, "account" | "credential">) => {
    if (adapter.account.userId !== source.userId || adapter.account.credentialId !== adapter.credential.id) throw unavailable();
  };
  const bindingBytes = Buffer.byteLength(JSON.stringify(binding));
  const nextAction = (nodeId: string) => {
    knownFailures.delete(nodeId);
    incompleteSplits.delete(nodeId);
    const ordinal = ordinals.get(nodeId) ?? 0;
    ordinals.set(nodeId, ordinal + 1);
    return deriveOrderAction(eventId, { nodeId, invocationPath: [{ nodeId, ordinal }], effectSlot: 0 });
  };
  const intentSelected = (adapter: Pick<OrderAdapter, "intentSelected">) => {
    try { adapter.intentSelected?.(); } catch { /* Observer isolation. */ }
  };
  async function authorize(redis: Redis, anchor: string, snapshot: Snapshot, prepared: NativeAction,
    verifyCredential: () => Promise<boolean>, valid: () => boolean) {
    const { actionId } = prepared.intent.action;
    const attempt: DispatchAttempt = { attemptId: deriveOrderAttemptId(actionId), actionId,
      fingerprint: prepared.intent.fingerprint, owner: { source: binding, ownerId: source.owner,
        fence: (BigInt(snapshot.ledger.revision) + 1n).toString() as Fence } };
    const attempted: NativeAction = { ...prepared, attempt, phase: "attempted" };
    const confirmed = await change(redis, target, anchor, snapshot, "authorize", actionId, attempted, proof);
    const permit = issueBrokerDispatchPermit(attempt);
    let issued: { permit: typeof permit } | undefined = { permit };
    if (!burnBrokerDispatchPermit(issued, permit, () => { issued = undefined; }) || !valid() || !await verifyCredential() ||
        await ledgerCommand(redis, target, anchor, "check", confirmed, "", actionId, proof) !== 1 || !valid()) throw unavailable();
    return { confirmed, attempted };
  }

  async function submitAction(action: ReturnType<typeof deriveOrderAction>, adapter: OrderAdapter | BrokerOrderAdapter,
    split?: BinanceSplitBinding, signal?: AbortSignal): Promise<NativeSubmitResult> {
    const valid = () => active() && (!split || (binanceSplitAdmissionsEnabled() && !signal?.aborted));
    const clientId = clientIdFor(adapter.account, action.actionId);
    return exclusive("submit", async () => {
      try {
        if (blocked || !live() || (split && !valid())) throw unavailable();
        const result = await connection<NativeSubmitResult>(target, async redis => {
          let possible = false;
          try {
            const submission = "prepare" in adapter ? (() => {
              const body = adapter.prepare(clientId);
              checkBrokerBody(adapter.account, body, clientId);
              return { body, send: () => adapter.submit(body), lookup: () => adapter.lookup(body) };
            })() : (() => {
              const body = { ...alpacaNativeRequest.parse(adapter.body), client_order_id: clientId };
              return { body, send: () => adapter.submit(body), lookup: () => adapter.lookup(body) };
            })();
            const { body } = submission;
            if (streamFields.length > 128 || Buffer.byteLength(proof.fields) > 256 * 1024) throw unavailable();
            const intent = makeIntent(adapter.account, body, action);
            checkScope(adapter);
            const accountKey = nativeCredentialKey(adapter.account);
            let { snapshot, anchor } = await verifiedRoot(redis, target);
            if ((snapshot.schema !== "5" && snapshot.schema !== "6" && snapshot.schema !== "7") || blocked || !live()) throw unavailable();
            if (snapshot.schema === "7" && "prepare" in adapter && (split || adapter.binanceInventoryClose)) {
              if (adapter.account.broker !== "binance" || adapter.account.market !== "spot") throw unavailable();
              const { routeKey, instrument } = adapter.account;
              // The prepare CAS uses these same ledger bytes. A new close must wait for retained exposure,
              // even if the next request fits a single order or split admissions have since been disabled.
              const held = Object.values(snapshot.ledger.actions).find(item => item.split &&
                item.split.firstActionId !== split?.firstActionId && unresolved(item) &&
                "routeKey" in item.account && item.account.routeKey === routeKey && item.account.instrument === instrument) ??
                (snapshot.ledger.archive ? await findArchivedSplitConflict(redis, routeKey, instrument) : undefined);
              if (held) {
                const priorSplit = held.source.workflowId === source.workflowId
                  ? { clientOrderId: held.intent.clientOrderId, orderId: held.observation?.orderId } : {};
                return { kind: "unknown", clientId, priorSplit };
              }
            }
            if (adapter.account.broker !== "alpaca" && snapshot.schema === "5") {
              snapshot = await commitLedger(redis, target, anchor, snapshot,
                { ...snapshot.ledger, revision: (BigInt(snapshot.ledger.revision) + 1n).toString() },
                { operation: "broker_cutover", actionId: null, attemptId: null, phase: null }, FINANCIAL_LIMIT);
            }
            if (split) {
              validateBinanceSplitBinding(split, action);
              if (!isBrokerPlacement(body) || adapter.account.broker !== "binance" || adapter.account.market !== "spot" ||
                  body.fields.side !== "SELL" || body.fields.type !== "MARKET" ||
                  body.fields.newOrderRespType !== "FULL" || body.fields.quoteOrderQty !== undefined || !valid()) throw unavailable();
              orderAmount(body.fields.quantity);
              // The settlement witness is per delivery. Leave room for the
              // bounded journal receipt/marker in its existing 8 KiB frame.
              if (Buffer.byteLength(JSON.stringify(source)) > 4096) throw new NativeFinancialCapacityError();
              if (snapshot.schema === "6") {
                if (action.effectSlot !== 0) throw unavailable();
                snapshot = await commitLedger(redis, target, anchor, snapshot,
                  { ...snapshot.ledger, revision: (BigInt(snapshot.ledger.revision) + 1n).toString() },
                  { operation: "split_cutover", actionId: null, attemptId: null, phase: null }, FINANCIAL_LIMIT);
              }
            }
            const prior = snapshot.ledger.actions[action.actionId] ?? (snapshot.ledger.archive && await readArchivedAction(redis, action.actionId));
            checkRetainedAction(prior, intent, accountKey, adapter.credential, source);
            if (prior) return { kind: "unknown", clientId };
            if (!await adapter.verifyCredential() || !valid()) throw unavailable();
            const splitSlots = reservedSplitSlots(snapshot.ledger.actions) +
              Object.values(snapshot.ledger.actions).filter(item => item.split).length +
              (split && action.effectSlot === 0 ? split.childLimit : 0);
            await checkArchiveHeadroom(redis, target, snapshot.ledger, splitSlots);
            if (await findScopedOrder(redis, snapshot, adapter.account, adapter.credential, { clientOrderId: clientId })) throw unavailable();
            intentSelected(adapter);
            const prepared: NativeAction = { account: adapter.account, accountKey, credential: adapter.credential,
              source, body, intent, phase: "prepared", ...(split && { split }) };
            if (!split) await projectOrderOwner(prepared);
            snapshot = await change(redis, target, anchor, snapshot, "prepare", action.actionId, prepared, proof);
            if (split) {
              try { await projectOrderOwner(prepared); }
              catch (error) {
                await change(redis, target, anchor, snapshot, "retire", action.actionId, { ...prepared, phase: "retired" }, proof);
                throw error;
              }
            }
            if (!valid() || !await adapter.verifyCredential()) {
              await change(redis, target, anchor, snapshot, "retire", action.actionId, { ...prepared, phase: "retired" }, proof);
              throw unavailable();
            }
            possible = true;
            const { confirmed, attempted } = await measureLiveStage("native_financial_authorize", () =>
              authorize(redis, anchor, snapshot, prepared, adapter.verifyCredential, valid));
            const reply = await submission.send().catch(() => submission.lookup()).catch(() => undefined);
            if (!reply || !await adapter.verifyCredential()) return { kind: "unknown", clientId };
            if ("rejection" in reply) {
              const rejected: NativeAction = { ...attempted, phase: "settled", rejection: reply.rejection };
              if (!isKnownRejection(rejected)) throw unavailable();
              await change(redis, target, anchor, confirmed, "observe", action.actionId, rejected, proof);
              return { kind: "rejected", clientId, rejection: reply.rejection };
            }
            const observation = parseObservation(body, reply.observation);
            if (split && isBrokerPlacement(body) &&
                decimal(orderAmount(observation.filledQuantity, true)).compare(orderAmount(body.fields.quantity)) > 0) throw unavailable();
            await change(redis, target, anchor, confirmed, "observe", action.actionId, observedAction(attempted, observation), proof);
            await projectOrderOwner(attempted, observation.orderId).catch(() => countLive("native_financial_recovery", "owner_unconfirmed"));
            return { kind: "known", clientId, data: reply.data, observation };
          } catch (error) {
            if (possible) return { kind: "unknown", clientId };
            throw error;
          }
        });
        if (result.kind === "unknown") blocked = true;
        return result;
      } catch (error) {
        if (!(split && error instanceof NativeFinancialCapacityError)) blocked = true;
        throw error;
      }
    });
  }

  async function submitBinanceSplit(nodeId: string, adapter: BinanceSplitAdapter): Promise<BinanceSplitOutcome> {
    hasSplitInvocation = true;
    const first = nextAction(nodeId);
    const split = { ...adapter.target, ...adapter.proof, firstActionId: first.actionId, childLimit: BINANCE_SPLIT_CHILD_LIMIT };
    const children: SplitChild[] = [];
    let executed = decimal(0);
    const finish = (disposition: BinanceSplitOutcome["disposition"], reason?: BinanceSplitOutcome["reason"]): BinanceSplitOutcome => {
      if (disposition === "blocked") blocked = true;
      if (disposition === "partial") incompleteSplits.add(nodeId);
      return splitOutcome(split, children, executed.toString(), disposition, reason);
    };
    const canContinue = () => !adapter.signal.aborted && active() && binanceSplitAdmissionsEnabled();
    if (!canContinue() || !Number.isSafeInteger(adapter.requiredChildren) || adapter.requiredChildren < 2) throw unavailable();
    const unavailableObservation = () => { throw unavailable(); };
    if (adapter.requiredChildren > split.childLimit) return finish("partial", "capacity");
    validateBinanceSplitBinding(split, first);

    for (let slot = 0; slot < split.childLimit; slot++) {
      if (!canContinue()) return finish("partial", "budget");
      const remaining = unfilledSplitQuantity(split.executableQuantity, executed.toString());
      const next = await adapter.nextQuantity(remaining, split.childLimit - slot).catch(() => undefined);
      if (!canContinue()) return finish("partial", "budget");
      if (!next) return finish("partial", "quantity_unavailable");
      if ("stop" in next) return finish("partial", next.stop);
      let exactQuantity: string;
      try { exactQuantity = orderAmount(next.quantity); }
      catch { return finish("partial", "quantity_unavailable"); }
      if (decimal(exactQuantity).compare(remaining) > 0) return finish("partial", "quantity_unavailable");
      const action = slot === 0 ? first : deriveOrderAction(eventId,
        { nodeId, invocationPath: first.invocationPath, effectSlot: slot });
      const clientOrderId = clientIdFor(adapter.account, action.actionId);
      const child: SplitChild = { clientOrderId, requestedQuantity: exactQuantity };
      let result: NativeSubmitResult;
      try {
        result = await submitAction(action, { ...adapter, prepare: id => adapter.prepare(id, exactQuantity) }, split, adapter.signal);
      } catch (error) {
        if (error instanceof NativeFinancialCapacityError) return finish("partial", "capacity");
        // A lost Redis reply or credential/ownership change does not prove the absence of an effect.
        children.push(child);
        return finish("blocked", "reconciliation");
      }
      if (result.kind === "unknown" && result.priorSplit) {
        const { clientOrderId: blockingId, orderId } = result.priorSplit;
        return { ...finish("blocked", "reconciliation"), ...(blockingId && { blockingChild: { clientOrderId: blockingId, orderId } }) };
      }
      children.push(child);
      if (result.kind === "unknown") return finish("blocked", "reconciliation");
      if (result.kind === "rejected") {
        child.rejection = result.rejection;
        return finish("partial", "rejected");
      }
      let observed = result.observation;
      const body = adapter.prepare(clientOrderId, exactQuantity);
      for (let poll = 0; !observed.terminal && poll < 2 && canContinue(); poll++) {
        // Lookup and pacing occur outside the native lock. Recovery commits
        // only exact evidence and cannot issue a dispatch permit.
        try {
          await wait(250, undefined, { signal: adapter.signal });
          const reply = await adapter.lookup(body);
          const current = parseObservation(body, reply.observation);
          const phase = await recoverNativeFinancialObservation(adapter.account, {
            clientOrderId, orderId: observed.orderId,
          }, unavailableObservation, adapter.verifyCredential, unavailableObservation, adapter.credential,
          { observation: observed, workflowId: source.workflowId, actionId: action.actionId, verifyBroker: () => current });
          if (phase !== (current.terminal ? "settled" : "open")) break;
          observed = current;
        } catch { break; }
      }
      child.observation = observed;
      executed = executed.add(observed.filledQuantity);
      if (!observed.terminal) return finish("blocked", "reconciliation");
      if (observed.status === "rejected") return finish("partial", "rejected");
      if (observed.status === "canceled") return finish("partial", "cancelled");
      if (observed.filledQuantity === "0") return finish("partial", "no_progress");
      if (executed.compare(split.executableQuantity) === 0) {
        return split.roundingDust === "0" ? finish("completed") : finish("partial", "rounding_dust");
      }
    }
    return finish("partial", "budget");
  }

  return {
    block() { blocked = true; },
    markKnownFailure(nodeId: string, code: "ORDER_REJECTED" | "ORDER_CANCEL_NOT_APPLIED") { knownFailures.set(nodeId, code); },
    isKnownFailure(nodeId: string, code: unknown) { return code !== undefined && knownFailures.get(nodeId) === code; },
    isTerminalIncompleteSplit(nodeId: string, code: unknown) {
      return code === "BINANCE_SPOT_CLOSE_INCOMPLETE" && incompleteSplits.has(nodeId);
    },
    async stageSettlement(receipt: string): Promise<NativeDeliveryCommit | undefined> {
      if (hasSplitInvocation && blocked) throw unavailable();
      if (!ordinals.size || blocked) return;
      return exclusive("settle", () => connection(target, async redis => {
        const { snapshot } = await verifiedRoot(redis, target);
        const actions = Object.values(snapshot.ledger.actions).filter(item => item.source.runId === source.runId &&
          item.source.replayScope === source.replayScope);
        if (!actions.length) return;
        if (actions.some(item => item.split && unresolved(item))) throw unavailable();
        let referenceDigest: string | undefined;
        if (source.reservation) {
          if (!readJournalHandoff(binding, source.entry, JSON.parse(source.reservation), JSON.parse(receipt))) throw unavailable();
        } else {
          const [result, status] = await redis.hmget(RedisKeys.userRun(source.userId, source.runId), "result", "status");
          if (result === null || (status !== "success" && status !== "failed")) throw unavailable();
          referenceDigest = createHash("sha1").update(result).digest("hex");
          receipt = JSON.stringify({ marker: receipt, status, digest: referenceDigest });
        }
        const settlement: DeliverySettlement = { version: 1, source, state: "staged", writer: settlementWriter,
          mode: source.reservation ? "journal" : "reference", receipt, digest: orderDigest(receipt) };
        const evidence = { ...deliveryCommit(settlement), referenceDigest };
        if (evidence.staged.length > 8192) throw unavailable();
        await ordinaryLiveJournal().stageNativeDelivery(evidence);
        proofRetries.delete(source.runId);
        return evidence;
      }));
    },
    async settleGate(evidence: NativeDeliveryCommit, settle: (redis: Redis, stamp: NativeSettlementStamp) => Promise<string>) {
      if (evidence.run !== source.runId) throw unavailable();
      const stamp = { run: source.runId, digest: orderDigest(evidence.staged.toString()), owner: source.owner, binding: source.binding };
      await connection(target, async redis => {
        await settle(redis, stamp);
        await sync(redis);
        if (await redis.get(RedisKeys.nativeFinancialSettlement(stamp.run)) !== stamp.digest) throw unavailable();
      });
    },
    compactSettled() { return compactNativeFinancialArchive(target, source.runId); },
    async confirmReferenceSettlement(evidence: NativeDeliveryCommit) {
      await ordinaryLiveJournal().confirmNativeReferenceDelivery(evidence);
      proofRetries.delete(evidence.run);
    },
    submit(nodeId: string, adapter: OrderAdapter | BrokerOrderAdapter): Promise<NativeSubmitResult> {
      return submitAction(nextAction(nodeId), adapter);
    },
    submitBinanceSplit,
    cancel(nodeId: string, orderId: string, adapter: CancelAdapter): Promise<NativeCancelResult> {
      const action = nextAction(nodeId);
      return exclusive("cancel", async () => {
        try {
          if (!active() || streamFields.length > 128 || Buffer.byteLength(proof.fields) > 256 * 1024) throw unavailable();
          const result = await connection<NativeCancelResult>(target, async redis => {
            let { snapshot, anchor } = await verifiedRoot(redis, target);
            checkScope(adapter);
            if (snapshot.schema !== "5" && snapshot.schema !== "6" && snapshot.schema !== "7" || !active() || !await adapter.verifyCredential()) throw unavailable();
            const accountKey = nativeCredentialKey(adapter.account);
            const placement = await findScopedOrder(redis, snapshot, adapter.account, adapter.credential, { orderId }, source.workflowId);
            if (!placement) throw unavailable();
            const targetActionId = placement.intent.action.actionId;
            const body = placement.body;
            const clientId = providerClientId(placement);
            if (!clientId) throw unavailable();
            const intent = makeIntent(adapter.account, body, action, orderId);
            const prior = snapshot.ledger.actions[action.actionId] ?? (snapshot.ledger.archive && await readArchivedAction(redis, action.actionId));
            checkRetainedAction(prior, intent, accountKey, adapter.credential, source);
            if (prior || Object.values(snapshot.ledger.actions).some(item =>
              item.target?.actionId === targetActionId && unresolved(item))) return { kind: "unknown", clientId };
            if (placement.phase !== "open" && placement.phase !== "settled") throw unavailable();
            const archived = !snapshot.ledger.actions[targetActionId];
            const legacy = !("kind" in placement.account);
            if (!placement.observation) throw unavailable();
            let previous = placement.observation;
            let observedPlacement = placement;
            const readTarget = async (cancelClientOrderId = previous.cancelClientOrderId) => {
              const reply = await adapter.lookup(body, cancelClientOrderId);
              const observation = parseObservation(body, reply.observation);
              if (observation.orderId !== orderId || !await adapter.verifyCredential() ||
                  observation.providerClientOrderId !== previous.providerClientOrderId ||
                  (observation.cancelClientOrderId && observation.cancelClientOrderId !== cancelClientOrderId)) throw unavailable();
              return { ...reply, observation };
            };
            const holdTarget = (before: Snapshot, observation: NativeAlpacaObservation) =>
              change(redis, target, anchor, before, "correct_conflict", targetActionId,
                { ...observedPlacement, phase: "conflict", correction: observation }, undefined, source.userId);
            if (archived) {
              const conflict = await archivedConflict(redis, placement);
              if (conflict === "held") return { kind: "unknown", clientId };
              if (conflict === "legacy") {
                const { observation } = await readTarget();
                if (!sameObservation(previous, observation)) {
                  await recordArchivedConflict(redis, target, anchor, snapshot, placement, observation);
                  return { kind: "unknown", clientId };
                }
              }
              if (!previous.terminal) throw unavailable();
              return { kind: "already-terminal", observation: previous };
            }
            const initial = await readTarget();
            if (placement.phase === "settled" ? !sameObservation(previous, initial.observation) :
                contradictsObservation(previous, initial.observation)) {
              await holdTarget(snapshot, initial.observation);
              return { kind: "unknown", clientId };
            }
            if (legacy) {
              if (placement.phase !== "settled") throw unavailable();
              return { kind: "already-terminal", observation: initial.observation };
            }
            if (initial.observation.terminal) {
              if (placement.phase === "open") {
                await change(redis, target, anchor, snapshot, "observe", targetActionId, observedAction(placement, initial.observation), proof);
                await projectOrderOwner(placement, orderId).catch(() => countLive("native_financial_recovery", "owner_unconfirmed"));
              }
              return { kind: "known", clientId, ...initial };
            }
            if (placement.phase !== "open" || !active()) throw unavailable();
            if (decimal(initial.observation.filledQuantity).compare(previous.filledQuantity) > 0) {
              observedPlacement = observedAction(placement, initial.observation);
              snapshot = await change(redis, target, anchor, snapshot, "observe", targetActionId, observedPlacement, proof);
              previous = initial.observation;
            }
            await checkArchiveHeadroom(redis, target, snapshot.ledger);
            intentSelected(adapter);
            const prepared: NativeAction = { account: adapter.account, accountKey, credential: adapter.credential, source, body,
              intent, phase: "prepared",
              target: { actionId: targetActionId, orderId } };
            snapshot = await change(redis, target, anchor, snapshot, "prepare", action.actionId, prepared, proof);
            if (!active() || !await adapter.verifyCredential()) {
              await change(redis, target, anchor, snapshot, "retire", action.actionId, { ...prepared, phase: "retired" }, proof);
              throw unavailable();
            }
            try {
              const { confirmed, attempted } = await measureLiveStage("native_financial_authorize", () =>
                authorize(redis, anchor, snapshot, prepared, adapter.verifyCredential, active));
              // The action ID is already durable; its distinct wire cancel ID is recoverable after a lost response.
              const cancelClientOrderId = adapter.account.broker === "binance" && adapter.account.market === "spot"
                ? binanceCancelId(action.actionId) : undefined;
              await adapter.cancel(orderId, cancelClientOrderId).catch(() => undefined);
              const reply = await readTarget(cancelClientOrderId);
              if (contradictsObservation(previous, reply.observation)) {
                await holdTarget(confirmed, reply.observation);
                return { kind: "unknown", clientId };
              }
              if (!reply.observation.terminal) return { kind: "unknown", clientId };
              snapshot = await change(redis, target, anchor, confirmed, "observe", targetActionId, observedAction(observedPlacement, reply.observation), proof);
              await change(redis, target, anchor, snapshot, "observe", action.actionId, observedAction(attempted, reply.observation), proof);
              await projectOrderOwner(placement, orderId).catch(() => countLive("native_financial_recovery", "owner_unconfirmed"));
              return { kind: "known", clientId, ...reply };
            } catch {
              return { kind: "unknown", clientId };
            }
          });
          if (result.kind === "unknown") blocked = true;
          return result;
        } catch (error) {
          blocked = true;
          throw error;
        }
      });
    },
    async close(nodeId: string, adapter: CloseAdapter): Promise<NativeCloseResult> {
      const action = nextAction(nodeId);
      const actionId = action.actionId;
      const clientId = "cz-" + actionId.slice(0, 40);
      const accountKey = nativeCredentialKey(adapter.account);
      const unknown = { kind: "unknown", clientId, localOnly: true } as const;
      try {
        checkScope(adapter);
        if (!active() || streamFields.length > 128 || Buffer.byteLength(proof.fields) > 256 * 1024) throw unavailable();
        const retained = await exclusive("close", () => connection(target, async redis => {
          const { snapshot } = await verifiedRoot(redis, target);
          if (snapshot.schema !== "5" && snapshot.schema !== "6" && snapshot.schema !== "7") throw unavailable();
          const prior = snapshot.ledger.actions[actionId] ?? (snapshot.ledger.archive && await readArchivedAction(redis, actionId));
          if (prior) {
            if (prior.source.userId !== source.userId || prior.intent.operation !== "close" || isPlacement(prior.body) || isBrokerPlacement(prior.body) ||
                prior.body.path !== adapter.request.path ||
                (prior.body.requestedQty ?? prior.body.params.qty) !== adapter.request.params.qty ||
                prior.body.params.percentage !== adapter.request.params.percentage) throw unavailable();
            checkRetainedAction(prior, makeIntent(adapter.account, prior.body, action), accountKey, adapter.credential, source);
          }
          return prior;
        }));
        if (retained) {
          if (!retained.observation || isPlacement(retained.body) || isBrokerPlacement(retained.body)) {
            blocked = true;
            return unknown;
          }
          const retainedBody = retained.body;
          const orderId = retained.observation.orderId;
          const reconciled = await (async () => {
            const data = await adapter.lookup(orderId);
            const phase = await recoverNativeFinancialObservation(adapter.account, { orderId },
              () => { throw unavailable(); }, adapter.verifyCredential, body => adapter.validate(data, body), adapter.credential,
              { observation: retained.observation, actionId });
            return { data, phase };
          })().catch(() => undefined);
          const { phase, data } = reconciled ?? {};
          if (!reconciled) countLive("native_financial_recovery", "close_lookup_unconfirmed");
          if (phase !== "open" && phase !== "settled") {
            blocked = true;
            return { kind: "unknown", clientId: providerClientId(retained) ?? clientId, orderId };
          }
          const observation = adapter.validate(data, retainedBody);
          if (observation.terminal !== (phase === "settled")) { blocked = true; return unknown; }
          return { kind: "known", clientId: providerClientId(retained) ?? clientId, data: adapter.transform(data), observation };
        }
        const body = await adapter.position();
        if (!body) return { kind: "no-position" };
        const intent = makeIntent(adapter.account, body, action);
        const result = await exclusive("close", () => connection<NativeCloseResult>(target, async redis => {
          const { snapshot, anchor } = await verifiedRoot(redis, target);
          if (snapshot.schema !== "5" && snapshot.schema !== "6" && snapshot.schema !== "7") throw unavailable();
          const prior = snapshot.ledger.actions[actionId] ?? (snapshot.ledger.archive && await readArchivedAction(redis, actionId));
          checkRetainedAction(prior, intent, accountKey, adapter.credential, source);
          if (prior) return unknown;
          if (!await adapter.verifyCredential() || !active()) throw unavailable();
          await checkArchiveHeadroom(redis, target, snapshot.ledger);
          intentSelected(adapter);
          const prepared: NativeAction = { account: adapter.account, accountKey, credential: adapter.credential,
            source, body, intent, phase: "prepared" };
          const stored = await change(redis, target, anchor, snapshot, "prepare", actionId, prepared, proof);
          if (!active() || !await adapter.verifyCredential()) {
            await change(redis, target, anchor, stored, "retire", actionId, { ...prepared, phase: "retired" }, proof);
            throw unavailable();
          }
          let verifiedIdentity: { clientId: string; orderId: string } | undefined;
          try {
            const { confirmed, attempted } = await measureLiveStage("native_financial_authorize", () =>
              authorize(redis, anchor, stored, prepared, adapter.verifyCredential, active));
            const reply = await adapter.submit(body);
            const observation = observationSchema.parse(reply.observation);
            if (!observation.providerClientOrderId || !await adapter.verifyCredential()) return { kind: "unknown", clientId, localOnly: true };
            verifiedIdentity = { clientId: observation.providerClientOrderId, orderId: observation.orderId };
            const observed = observedAction(attempted, observation);
            await change(redis, target, anchor, confirmed, "observe", actionId, observed, proof);
            await projectOrderOwner(observed, observation.orderId).catch(() => countLive("native_financial_recovery", "owner_unconfirmed"));
            return { kind: "known", clientId: observation.providerClientOrderId, data: reply.data, observation };
          } catch {
            // The venue generated the order ID. A lost reply cannot be matched safely or retried automatically.
            if (verifiedIdentity) return { kind: "unknown", ...verifiedIdentity };
            return { kind: "unknown", clientId, localOnly: true };
          }
        }));
        if (result.kind === "unknown") blocked = true;
        return result;
      } catch (error) {
        blocked = true;
        throw error;
      }
    },
  };
}

/** Existing authenticated client-order lookup can repair broker disposition.
 * It has no permit, source mutation, or ACK authority. */
export function recoverNativeFinancialObservation(account: NativeCredentialScope, identity: ScopedOrderIdentity,
  verify: (body: NativeAlpacaBody) => NativeAlpacaObservation, verifyCredential: () => Promise<boolean>,
  verifyClose: (body: NativeAlpacaCloseRequest) => NativeAlpacaObservation, credential: CredentialVersion,
  expected?: { observation?: NativeAlpacaObservation; workflowId?: string; actionId?: string; verifyBroker?: (body: NativeBrokerBody, cancelClientOrderId?: string, orderId?: string) => NativeAlpacaObservation },
) {
  const userId = account.userId;
  let terminalRun: string | undefined;
  return exclusive("reconcile", async () => {
    let volume: ReturnType<typeof ordinaryLiveJournal>;
    try { volume = ordinaryLiveJournal(); }
    catch { return undefined; }
    if (!await volume.nativeFinancialWatermark() && !await volume.nativeFinancialPending()) return undefined;
    const target = await redisTarget();
    return connection(target, async redis => {
      let { snapshot, anchor } = await verifiedRoot(redis, target);
      const old = await findScopedOrder(redis, snapshot, account, credential, identity, expected?.workflowId);
      if (!old) return undefined;
      const id = old.intent.action.actionId;
      if (expected?.actionId && id !== expected.actionId) throw unavailable();
      const archived = !snapshot.ledger.actions[id];
      if (isKnownRejection(old)) throw unavailable(); // A proved non-admission cannot be replaced by an unrelated broker order.
      let cancelClientOrderId = old.observation?.cancelClientOrderId;
      if (!cancelClientOrderId && old.account.broker === "binance" && isBrokerPlacement(old.body) &&
          old.body.path === "/api/v3/order" && old.observation) {
        const pendingCancel = Object.values(snapshot.ledger.actions).find(item => item.phase === "attempted" &&
          item.target?.actionId === id && item.target.orderId === old.observation?.orderId && item.accountKey === old.accountKey);
        if (pendingCancel) cancelClientOrderId = binanceCancelId(pendingCancel.intent.action.actionId);
      }
      const observation = parseObservation(old.body, isBrokerPlacement(old.body)
        ? expected?.verifyBroker?.(old.body, cancelClientOrderId, old.observation?.orderId) : isPlacement(old.body) ? verify(old.body) : verifyClose(old.body));
      if (observation.cancelClientOrderId && observation.cancelClientOrderId !== cancelClientOrderId) throw unavailable();
      if (!await verifyCredential()) throw unavailable();
      if (expected?.actionId || expected?.observation) {
        const unchanged = expected.observation ? sameObservation(old.observation, expected.observation) : old.observation === undefined;
        if (!unchanged && !sameObservation(old.observation, observation)) throw unavailable();
      }
      if (old.phase === "prepared" || old.phase === "retired") {
        await change(redis, target, anchor, snapshot, "contradict", id, { ...old, observation, phase: "conflict" }, undefined, userId);
        return "conflict";
      }
      if (old.phase === "conflict") return "conflict";
      if ((identity.orderId && identity.orderId !== observation.orderId) ||
          (identity.clientOrderId && providerClientId(old) !== identity.clientOrderId) || (old.observation &&
          (old.observation.orderId !== observation.orderId ||
            old.observation.providerClientOrderId !== observation.providerClientOrderId))) throw unavailable();
      const previous = old.observation;
      const fillChange = previous ? decimal(observation.filledQuantity).compare(previous.filledQuantity) : 0;
      const priceCorrection = previous && fillChange === 0 && !sameAveragePrice(previous, observation);
      const unchanged = sameObservation(previous, observation);
      if (fillChange < 0 || priceCorrection || (old.phase === "settled" && !unchanged)) {
        if (archived) {
          await recordArchivedConflict(redis, target, anchor, snapshot, old, observation);
          return "conflict";
        }
        await change(redis, target, anchor, snapshot, "correct_conflict", id,
          { ...old, phase: "conflict", correction: observation }, undefined, userId);
        countLive("native_financial_recovery", "observation_conflict");
        return "conflict";
      }
      if (archived && await archivedConflict(redis, old) === "held") return "conflict";
      const phase = observation.terminal ? "settled" : "open";
      if (!unchanged) {
        snapshot = await change(redis, target, anchor, snapshot, "recover", id, observedAction(old, observation), undefined, userId);
        if (observation.terminal) terminalRun = old.source.runId;
      }
      if (observation.terminal) {
        for (const [cancelId, cancel] of Object.entries(snapshot.ledger.actions)) {
          if (cancel.phase === "attempted" && cancel.target?.actionId === id && cancel.target.orderId === observation.orderId &&
              cancel.accountKey === old.accountKey && cancel.source.userId === userId && sameCredential(cancel.credential, credential)) {
            snapshot = await change(redis, target, anchor, snapshot, "recover", cancelId,
              observedAction(cancel, observation), undefined, userId);
          }
        }
      }
      await projectOrderOwner(old, observation.orderId).catch(() => countLive("native_financial_recovery", "owner_unconfirmed"));
      countLive("native_financial_recovery", unchanged ? "duplicate" : phase);
      return phase;
    });
  }).then(async phase => {
    if (terminalRun) await compactNativeFinancialArchive(undefined, terminalRun)
      .catch(() => countLive("native_financial_retirement", "unconfirmed"));
    return phase;
  });
}

export type NativeReconciliationHint = {
  userId: string; workflowId: string; orderId: string; clientOrderId?: string; broker?: NativeCredentialScope["broker"]; terminalStatus?: string; filledQuantity?: string;
  averagePrice?: string;
};
export async function listNativeReconciliationCandidates(hints: readonly NativeReconciliationHint[] = []) {
  const volume = ordinaryLiveJournal();
  if (!await volume.nativeFinancialWatermark()) return [];
  const pendingHints = hints.slice(0, 8);
  return exclusive("reconcile", async () => {
    const target = await redisTarget();
    return connection(target, async redis => {
      const { snapshot } = await verifiedRoot(redis, target);
      const targets = new Set(Object.values(snapshot.ledger.actions).filter(item => item.target && item.phase === "attempted")
        .map(item => item.target?.actionId));
      const hinted: NativeAction[] = [];
      if (snapshot.ledger.archive) {
        for (const { userId, workflowId, orderId, clientOrderId, broker = "alpaca", terminalStatus, filledQuantity, averagePrice } of pendingHints) {
          if (terminalStatus === undefined && filledQuantity === undefined) continue;
          if (broker !== "alpaca" && !clientOrderId) continue;
          const field = broker === "alpaca" ? archiveIndex.owner(userId, workflowId, orderId)
            : archiveIndex.brokerOwner(userId, workflowId, broker, clientOrderId!);
          const action = await archivedByIndex(redis, field).catch(() => {
            countLive("native_financial_recovery", "owner_unconfirmed");
            return undefined;
          });
          if (!action?.observation || action.account.broker !== broker || action.observation.orderId !== orderId ||
              (clientOrderId && providerClientId(action) !== clientOrderId)) continue;
          // Exact REST is warranted for a suspected correction, not for a
          // duplicate or an older nonterminal update to an archived order.
          const changedStatus = terminalStatus !== undefined && terminalStatus !== action.observation.status;
          const fillChange = filledQuantity === undefined ? undefined : decimal(filledQuantity).compare(action.observation.filledQuantity);
          const changedQuantity = fillChange !== undefined && (terminalStatus !== undefined ? fillChange !== 0 : fillChange > 0);
          const changedPrice = fillChange === 0 && averagePrice !== undefined && action.observation.averagePrice !== null &&
            decimal(averagePrice).compare(action.observation.averagePrice) !== 0;
          if ((changedStatus || changedQuantity || changedPrice) &&
              await archiveField(redis, "fences", archivedActionConflict(action.intent.action.actionId))
                .then(value => value === null, () => false)) hinted.push(action);
        }
      }
      const active = Object.values(snapshot.ledger.actions).filter(item =>
        item.phase === "open" || (item.phase === "settled" && targets.has(item.intent.action.actionId)) ||
        (item.phase === "attempted" && item.intent.operation === "submit"));
      const seen = new Set<string>();
      return [...hinted, ...active].flatMap(item => {
        const id = item.intent.action.actionId;
        if (item.target || seen.has(id)) return [];
        let identity: ScopedOrderIdentity;
        if (item.observation?.orderId && (item.account.broker !== "alpaca" || isCanonicalUuid(item.observation.orderId))) {
          identity = { orderId: item.observation.orderId };
        } else {
          const { intent, attempt, body, credential } = item;
          const clientOrderId = "kind" in item.account ? clientIdFor(item.account, id) : "cz-" + id.slice(0, 40);
          if (item.phase !== "attempted" || intent.operation !== "submit" || (!isPlacement(body) && !isBrokerPlacement(body)) ||
              (intent.requestVersion !== 2 && intent.requestVersion !== 3) ||
              providerClientId(item) !== clientOrderId || intent.clientOrderId !== clientOrderId ||
              attempt?.actionId !== id || attempt.attemptId !== deriveOrderAttemptId(id) || attempt.fingerprint !== intent.fingerprint ||
              !isCanonicalUuid(credential.id) || !Number.isFinite(Date.parse(credential.updatedAt))) return [];
          identity = { clientOrderId };
        }
        seen.add(id);
        const account = "kind" in item.account ? item.account : nativeCredentialScope(item.source.userId, item.credential.id, item.account.environment);
        const prioritized = pendingHints.some(hint => (hint.broker ?? "alpaca") === account.broker && hint.userId === account.userId && hint.workflowId === item.source.workflowId &&
          (account.broker === "alpaca" || hint.clientOrderId === providerClientId(item)) &&
          (identity.orderId !== undefined ? hint.orderId === identity.orderId : hint.clientOrderId === identity.clientOrderId));
        const pendingOutcome = item.phase === "attempted" || targets.has(id);
        return [{ id, account, body: item.body, providerClientOrderId: providerClientId(item), credential: item.credential, workflowId: item.source.workflowId, identity,
          archived: !snapshot.ledger.actions[id],
          priority: pendingOutcome ? 0 : prioritized ? 1 : 2,
          observation: item.observation, entry: item.source.entry }];
      }).sort((left, right) => left.priority - right.priority || compareEntries(left.entry, right.entry));
    });
  });
}

/** Cache alias expiry does not remove an owner recorded with an exact native receipt. */
export function findRetainedNativeOrderOwner(userId: string, workflowId: string, orderId: string, clientOrderId?: string,
  terminal?: { activationId: string; cumulativeQuantity: string }, broker = "alpaca") {
  return exclusive("owner_lookup", async () => {
    const target = await inspectTarget(getRedisCache());
    return connection(target, async redis => {
      const { snapshot } = await verifiedRoot(redis, target);
      const matches = Object.values(snapshot.ledger.actions).filter(order => !order.target && order.source.userId === userId &&
        order.account.broker === broker && order.source.workflowId === workflowId && (order.phase === "open" || order.phase === "settled" || order.phase === "conflict") &&
        order.observation?.orderId === orderId && (!clientOrderId || providerClientId(order) === clientOrderId));
      if (matches.length > 1) return undefined;
      const archived = snapshot.ledger.archive && (broker === "alpaca" || clientOrderId) && await archivedByIndex(redis, broker === "alpaca"
        ? archiveIndex.owner(userId, workflowId, orderId) : archiveIndex.brokerOwner(userId, workflowId, broker, clientOrderId!));
      if (archived && matches.length) throw unavailable();
      const order = matches[0] ?? archived;
      if (!order || order.observation?.orderId !== orderId || order.account.broker !== broker || (clientOrderId && providerClientId(order) !== clientOrderId)) return undefined;
      if (terminal) {
        if (order.source.activationId !== terminal.activationId || order.phase !== "settled" ||
            !order.observation?.terminal || decimal(terminal.cumulativeQuantity).compare(0) < 0 ||
            decimal(terminal.cumulativeQuantity).compare(order.observation.filledQuantity) > 0 ||
            (archived && await archivedConflict(redis, order) === "held")) return undefined;
      }
      await projectOrderOwner(order, orderId).catch(() => countLive("native_financial_recovery", "owner_unconfirmed"));
      return retainedOwner(order);
    });
  });
}

// The stop path must not bootstrap a missing ledger or infer broker outcomes
// from the workflow result. Keep the verified root stable while the exact
// delivery is acknowledged; the caller also compares its bytes in Redis.
export function withVerifiedNativeCheckpointStop<T>(source: OrdinaryFinancialSource, database: number, receipt: string,
  action: (redis: Redis, root: string, anchor: string, financial?: NativeDeliveryCommit) => Promise<T>, nonFinancial = false): Promise<T> {
  return exclusive("settle", async () => {
    const [target, market] = await Promise.all([inspectTarget(getRedisCache()), inspectTarget(getMarketStreamRedis(getRedisQueue))]);
    if (!targetsMatch(target, market) || target.server !== source.server || target.database !== database) throw unavailable();
    return connection(target, async redis => {
      // A verified non-financial graph may never have enrolled an R15 ledger.
      // Never bootstrap or excuse a missing root on a volume with a watermark.
      if (nonFinancial && !await ordinaryLiveJournal().nativeFinancialWatermark() &&
          await redis.exists(FINANCIAL_ROOT) === 0) return action(redis, "", "");
      const { snapshot, anchor } = await verifiedRoot(redis, target);
      let deliveryOrder: NativeAction | undefined;
      for (const order of Object.values(snapshot.ledger.actions)) {
        const original = order.source;
        if (original.userId !== source.userId || original.workflowId !== source.workflowId ||
            original.activationId !== source.activationId ||
            (original.runId !== source.runId && original.entry !== source.entry)) continue;
        if (Object.entries(source).some(([key, value]) => key !== "allocationPolicy" &&
            original[key as keyof OrdinaryFinancialSource] !== value)) throw unavailable();
        if (order.phase === "retired" && !order.attempt) continue;
        if (!isKnownRejection(order)) {
          if ((order.phase !== "open" && order.phase !== "settled") || !order.attempt ||
              parseObservation(order.body, order.observation).terminal !== (order.phase === "settled")) throw unavailable();
        }
        if (deliveryOrder && JSON.stringify(deliveryOrder.source) !== JSON.stringify(original)) throw unavailable();
        deliveryOrder = order;
      }
      // Even a failed graph can have verified broker effects. Stop ACK must
      // confirm the same delivery evidence as normal ACK, otherwise its
      // terminal actions would remain permanently in the hot ledger.
      let financial: NativeDeliveryCommit | undefined;
      if (deliveryOrder) {
        const volume = ordinaryLiveJournal();
        const saved = await volume.nativeDeliveryEvidence(source.runId);
        const proof: DeliverySettlement = saved ? JSON.parse(saved.toString()) : {
          version: 1, state: "staged", writer: settlementWriter, source: deliveryOrder.source,
          mode: "journal", receipt, digest: orderDigest(receipt),
        };
        if (!matchesSettlement(proof, deliveryOrder) || proof.receipt !== receipt ||
            (proof.state !== "staged" && proof.state !== "confirmed")) throw unavailable();
        financial = deliveryCommit(proof);
        if (financial.staged.length > 8192) throw unavailable();
        if (!saved) {
          await volume.stageNativeDelivery(financial);
          proofRetries.delete(source.runId);
        }
      }
      return action(redis, snapshot.raw, anchor, financial);
    });
  });
}

// The local Portfolio can lag the broker ledger. Missing/unverified evidence
// must retain the late-fill instance rather than falsely declaring it clear.
export async function stoppedNativeActivationHasOutstandingOrders(userId: string, workflowId: string, activationId: string) {
  const volume = ordinaryLiveJournal();
  if (!await volume.nativeFinancialWatermark()) return true;
  return exclusive("other", async () => {
    const target = await inspectTarget(getRedisCache());
    return connection(target, async redis => {
      const { snapshot } = await verifiedRoot(redis, target);
      return Object.values(snapshot.ledger.actions).some(item =>
        item.source.userId === userId && item.source.workflowId === workflowId &&
        item.source.activationId === activationId && (unresolved(item) || hasRetainedAllocation(item)));
    });
  });
}

export function inspectNativeDeliveryOrders(userId: string, workflowId: string, activationId: string, runId: string) {
  return exclusive("other", async () => {
    const target = await inspectTarget(getRedisCache());
    return connection(target, async redis => {
      const { snapshot } = await verifiedRoot(redis, target);
      const orders = Object.values(snapshot.ledger.actions).filter(({ source }) => source.userId === userId &&
        source.workflowId === workflowId && source.activationId === activationId && source.runId === runId);
      if (snapshot.ledger.archive) {
        const field = archiveIndex.delivery(userId, workflowId, activationId, runId);
        const index = await archiveField(redis, "indexes", field);
        for (const id of index ? deliveryIds.parse(JSON.parse(index)) : []) {
          const order = await readArchivedAction(redis, id);
          if (!order || deliveryIndex(order.source) !== field) throw unavailable();
          orders.push(order.split && await archivedConflict(redis, order) === "held" ? { ...order, phase: "conflict" } : order);
        }
      }
      const groups = new Map<string, NativeAction[]>();
      for (const order of orders) {
        if (!order.split) continue;
        const group = groups.get(order.split.firstActionId) ?? [];
        group.push(order);
        groups.set(order.split.firstActionId, group);
      }
      const progress = new Map<string, BinanceSplitOutcome>();
      for (const [firstActionId, group] of groups) {
        group.sort((left, right) => left.intent.action.effectSlot - right.intent.action.effectSlot);
        const first = group[0];
        if (!first.split || first.intent.action.actionId !== firstActionId) throw unavailable();
        let executed = decimal(0);
        const children: SplitChild[] = [];
        for (const [slot, child] of group.entries()) {
          if (child.intent.action.effectSlot !== slot || child.accountKey !== first.accountKey ||
              !sameCredential(child.credential, first.credential) ||
              JSON.stringify(child.split) !== JSON.stringify(first.split) || !isBrokerPlacement(child.body)) throw unavailable();
          if (!child.attempt) continue;
          executed = executed.add(child.observation?.filledQuantity ?? "0");
          children.push({ clientOrderId: child.body.providerClientOrderId,
            requestedQuantity: orderAmount(child.body.fields.quantity), observation: child.observation, rejection: child.rejection });
        }
        const blocked = group.some(unresolved);
        const alignedComplete = executed.compare(first.split.executableQuantity) === 0;
        if (executed.compare(first.split.executableQuantity) > 0) throw unavailable();
        progress.set(firstActionId, splitOutcome(first.split, children, executed.toString(),
          blocked ? "blocked" : alignedComplete && first.split.roundingDust === "0" ? "completed" : "partial",
          blocked ? "reconciliation" : alignedComplete && first.split.roundingDust !== "0" ? "rounding_dust" : undefined));
      }
      return orders.map(order => ({
        operation: order.intent.operation, retainedIntentId: order.intent.clientOrderId,
        clientOrderId: isPlacement(order.body) ? order.intent.clientOrderId : providerClientId(order),
        targetClientOrderId: order.target ? providerClientId(order) : undefined,
        phase: order.phase, environment: order.account.environment,
        ...(order.split && {
          splitFirstActionId: order.split.firstActionId,
          splitChildSlot: order.intent.action.effectSlot,
          ...(progress.has(order.intent.action.actionId) && { splitClose: progress.get(order.intent.action.actionId) }),
        }),
      }));
    });
  });
}

export function retireClosedNativePreparation(userId: string, workflowId: string, activationId: string, runId: string, clientOrderId: string) {
  return exclusive("other", async () => {
    const target = await inspectTarget(getRedisCache());
    return connection(target, async redis => {
      const { snapshot, anchor } = await verifiedRoot(redis, target);
      const match = Object.entries(snapshot.ledger.actions).find(([, order]) => order.source.userId === userId &&
        order.source.workflowId === workflowId && order.source.activationId === activationId && order.source.runId === runId &&
        order.intent.clientOrderId === clientOrderId);
      if (!match) throw createError("Prepared order not found for this delivery", 404);
      const [id, order] = match;
      if (order.phase === "retired") return { phase: "retired" };
      const source = order.source;
      if (order.phase !== "prepared" || order.attempt || source.server !== target.server) {
        throw createError("Original no-dispatch evidence is unconfirmed", 409);
      }
      const rows = await redis.xrange(source.stream, source.entry, source.entry, "COUNT", 1);
      if (rows.length !== 1 || rows[0][0] !== source.entry) throw unavailable();
      await change(redis, target, anchor, snapshot, "retire_closed", id, { ...order, phase: "retired" },
        { source, fields: JSON.stringify(rows[0][1]) });
      countLive("native_financial_recovery", "prepared_retired");
      return { phase: "retired" };
    });
  });
}
