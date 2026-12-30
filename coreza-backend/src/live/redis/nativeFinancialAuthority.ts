import type Redis from "ioredis";
import { z } from "zod";
import { alpacaManagedOrderTypes, isAlpacaClientOrderId, normalizeAlpacaOrderSymbol } from "../../brokers/alpaca/http/operations";
import { createActivationRegistryConnection, getMarketStreamRedis, getRedisCache } from "../../config/redis";
import { RedisKeys } from "../../infra/redisKeys";
import { decimal } from "../../portfolio/decimal";
import { createError } from "../../middleware/errorHandler";
import { OrderOwnerRegistry, type OrderOwner } from "../../services/OrderOwnerRegistry";
import { countLive, observeNativeFinancialRoot } from "../../utils/liveTiming";
import { ordinaryLiveJournal } from "../history/LiveJournal";
import type { DispatchAttempt, EventId, Fence, OrderIntent, SourceBinding } from "../eventLedger";
import { encodeIdentity } from "../eventIdentity";
import { deriveOrderAction, deriveOrderAttemptId, orderAccountKey, orderAmount, orderDigest } from "../orderIdentity";
import type { CredentialVersion } from "../../utils/credentialManager";
import { FINANCIAL_LIMIT, FINANCIAL_ROOT } from "./orderIntentState";
import { nativeFinancialOrderScript } from "./ownershipTransitions";
import { burnBrokerDispatchPermit, issueBrokerDispatchPermit } from "./redisOwnershipAuthority";

const INITIAL = '{"revision":"1","actions":{}}';
const LIMIT = FINANCIAL_LIMIT - 4096;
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
}>;
type NativeRequest = NativeAlpacaBody | NativeAlpacaCloseRequest;
const isPlacement = (body: NativeRequest): body is NativeAlpacaBody => "client_order_id" in body;
const observationSchema = z.object({
  orderId: z.string().uuid(), status: z.string().regex(/^[a-z_]{1,32}$/),
  filledQuantity: amount, averagePrice: amount.nullable(), terminal: z.boolean(),
  providerClientOrderId: z.string().refine(isAlpacaClientOrderId).optional(),
}).strict();
export type NativeAlpacaObservation = z.infer<typeof observationSchema>;
type Account = Readonly<{ broker: "alpaca"; environment: "paper" | "live"; accountId: string }>;

export type OrdinaryFinancialSource = Readonly<{
  userId: string; workflowId: string; activationId: string; graph: string; owner: string; server: string;
  binding: string; stream: string; group: string; consumer: string; entry: string; runId: string; reservation: string;
  allocationPolicy?: "broker-managed-v1";
  replayScope?: string;
}>;
type NativeIntent = Pick<OrderIntent, "action" | "fingerprint"> & {
  operation: "submit" | "cancel" | "close";
  clientOrderId: string;
  requestVersion?: 2;
  reservation?: OrderIntent["reservation"];
};
type NativeAction = Readonly<{
  account: Account; accountKey: string; credential: CredentialVersion; source: OrdinaryFinancialSource;
  body: NativeRequest; intent: NativeIntent;
  phase: "prepared" | "attempted" | "open" | "settled" | "retired" | "conflict"; attempt?: DispatchAttempt;
  observation?: NativeAlpacaObservation;
  target?: { actionId: string; orderId: string };
  settledDebit?: string;
}>;
type Ledger = { revision: string; actions: Record<string, NativeAction>; acknowledged?: Record<string, string> };
type Snapshot = { raw: string; ledger: Ledger };
type SourceProof = { source: OrdinaryFinancialSource; fields: string };
const digestSchema = z.string().regex(/^[a-f0-9]{64}$/);
const watermarkSchema = z.object({ revision: z.string().regex(/^(0|[1-9][0-9]{0,19})$/), digest: digestSchema }).strict();
const pendingSchema = z.object({
  version: z.literal(1), anchor: digestSchema, database: z.number().int().nonnegative(),
  server: z.string().regex(/^[a-f0-9]{40}$/), before: watermarkSchema.nullable(), after: watermarkSchema,
  operation: z.enum(["initialize", "prepare", "authorize", "observe", "recover", "retire", "retire_closed", "contradict", "compact"]),
  actionId: digestSchema.nullable(), attemptId: digestSchema.nullable(),
  phase: z.enum(["prepared", "attempted", "open", "settled", "retired", "conflict"]).nullable(),
  acknowledgedEntry: z.string().max(41).optional(),
}).strict();
type Watermark = z.infer<typeof watermarkSchema>;
type Pending = z.infer<typeof pendingSchema>;
export type NativeFinancialTarget = { server: string; database: number };
type Target = NativeFinancialTarget;
type OrderAdapter = {
  account: Account; credential: CredentialVersion; body: Omit<NativeAlpacaBody, "client_order_id">;
  verifyCredential: () => Promise<boolean>;
  submit: (body: NativeAlpacaBody) => Promise<{ data: unknown; observation: NativeAlpacaObservation }>;
  lookup: (body: NativeAlpacaBody) => Promise<{ data: unknown; observation: NativeAlpacaObservation }>;
};
type CancelAdapter = Pick<OrderAdapter, "account" | "credential" | "verifyCredential"> & {
  cancel: (orderId: string) => Promise<void>;
  lookup: (body: NativeRequest) => Promise<{ data: unknown; observation: NativeAlpacaObservation }>;
};
type CloseAdapter = Pick<OrderAdapter, "account" | "credential" | "verifyCredential"> & {
  body: NativeAlpacaCloseRequest;
  submit: (body: NativeAlpacaCloseRequest) => Promise<{ data: unknown; observation: NativeAlpacaObservation }>;
};
type NativeResult =
  | { kind: "legacy-reservation" }
  | { kind: "unknown"; clientId: string; localOnly?: true; orderId?: string }
  | { kind: "known"; clientId: string; data: unknown; observation: NativeAlpacaObservation };
type NativeCloseResult = NativeResult | { kind: "open-close" };

const fingerprint = (raw: string, revision: string): Watermark => ({ revision, digest: orderDigest(raw) });
const snapshotMark = (snapshot: Snapshot) => fingerprint(snapshot.raw, snapshot.ledger.revision);
const sameMark = (left: Watermark, right: Watermark) => left.revision === right.revision && left.digest === right.digest;
const targetsMatch = (left: Target, right: Target) => left.server === right.server && left.database === right.database;
const unavailable = () => createError("Native R15 requires one durable Redis primary and its original live journal volume.", 409);
const COMPACTION_BATCH = 16;

function compareEntries(left: string, right: string) {
  const [leftTime, leftSeq] = left.split("-").map(BigInt);
  const [rightTime, rightSeq] = right.split("-").map(BigInt);
  return leftTime === rightTime ? (leftSeq > rightSeq ? 1 : leftSeq < rightSeq ? -1 : 0) : leftTime > rightTime ? 1 : -1;
}
const unresolved = (action: NativeAction) => action.phase !== "retired" && action.phase !== "settled";
const hasRetainedAllocation = (action: NativeAction) => !!action.intent.reservation?.debits.length &&
  action.phase !== "retired" && (action.phase !== "settled" || action.observation?.filledQuantity !== "0");

function checkRetainedAction(prior: NativeAction | undefined, intent: NativeIntent, accountKey: string) {
  if (!prior) return;
  if (prior.accountKey !== accountKey || (prior.intent.requestVersion === 2 && prior.intent.fingerprint !== intent.fingerprint)) {
    throw createError("The retained action is bound to another broker account or request", 409);
  }
  if (prior.phase === "prepared" || prior.phase === "retired") throw unavailable();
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

async function inspectTarget(redis: Redis): Promise<Target> {
  const [info, identity] = await Promise.all([redis.info(), redis.call("CLIENT", "INFO")]);
  const server = info.match(/^run_id:([a-f0-9]{40})\r?$/m)?.[1];
  const version = info.match(/^redis_version:(\d+)\.(\d+)\./m);
  const db = typeof identity === "string" ? /(?:^| )db=(\d+)(?: |$)/.exec(identity)?.[1] : undefined;
  if (!version || Number(version[1]) < 7 || (Number(version[1]) === 7 && Number(version[2]) < 4) ||
      !server || db === undefined || !/^role:master\r?$/m.test(info) || !/^cluster_enabled:0\r?$/m.test(info) ||
      !/^aof_enabled:1\r?$/m.test(info) || !/^aof_last_write_status:ok\r?$/m.test(info) ||
      !/^maxmemory_policy:noeviction\r?$/m.test(info)) throw unavailable();
  return { server, database: Number(db) };
}

let tail = Promise.resolve();
function exclusive<T>(action: () => Promise<T>): Promise<T> {
  const next = tail.then(action);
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
  action = "", proof?: SourceProof, accountKey = "", recoveryUser = "") {
  const source = proof?.source;
  const keys = source ? [FINANCIAL_ROOT, RedisKeys.streamHistoryGate(source.userId, source.workflowId, source.activationId),
    source.stream] : [FINANCIAL_ROOT];
  return redis.eval(nativeFinancialOrderScript, keys.length, ...keys, "0", String(FINANCIAL_LIMIT), anchor, op,
    before?.ledger.revision ?? "0", before?.raw ?? "", after, action, target.server, ...fields(source), accountKey,
    proof?.fields ?? "", source?.userId ?? recoveryUser, source?.replayScope ?? "", "3");
}

async function read(redis: Redis, target: Target, anchor: string): Promise<Snapshot | undefined> {
  const reply: unknown = await ledgerCommand(redis, target, anchor, "read");
  if (!Array.isArray(reply) || reply.length !== 2 || typeof reply[0] !== "string" || typeof reply[1] !== "string") throw unavailable();
  const [revision, raw] = reply;
  if (revision === "0" && raw === "") return;
  const state: unknown = JSON.parse(raw);
  if (!/^[1-9][0-9]{0,19}$/.test(revision) || !state || typeof state !== "object" || !("revision" in state) ||
      state.revision !== revision || !("actions" in state) || !state.actions ||
      typeof state.actions !== "object" || Array.isArray(state.actions)) throw unavailable();
  // Every writer compares the exact predecessor bytes and the original volume
  // watermark. Arbitrary Redis state is never imported into the ledger.
  return { raw, ledger: state as Ledger };
}

async function sync(redis: Redis) {
  const reply: unknown = await redis.call("WAITAOF", 1, 0, 2500);
  if (!Array.isArray(reply) || reply[0] !== 1) throw unavailable();
}

async function confirmRoot(redis: Redis, target: Target, anchor: string, snapshot: Snapshot) {
  if (await ledgerCommand(redis, target, anchor, "reaffirm", snapshot) !== 1) throw unavailable();
  await sync(redis);
  if ((await read(redis, target, anchor))?.raw !== snapshot.raw) throw unavailable();
  await ordinaryLiveJournal().confirmNativeFinancialWatermark(Buffer.from(JSON.stringify(snapshotMark(snapshot))));
  observeNativeFinancialRoot(Buffer.byteLength(snapshot.raw), Object.keys(snapshot.ledger.actions).length);
}

async function verifiedRoot(redis: Redis, target: Target, bootstrap = false) {
  const volume = ordinaryLiveJournal();
  const anchor = orderDigest("coreza.native.financial/" + volume.nativeFinancialAnchor());
  const markBytes = await volume.nativeFinancialWatermark();
  const mark = markBytes && watermarkSchema.parse(JSON.parse(markBytes.toString()));
  const pendingBytes = await volume.nativeFinancialPending();
  if (pendingBytes && pendingBytes.length > 1024) throw unavailable();
  const pending = pendingBytes && pendingSchema.parse(JSON.parse(pendingBytes.toString()));
  let snapshot = await read(redis, target, anchor);
  if (pending) {
    if (pending.anchor !== anchor || pending.database !== target.database ||
        (pending.before ? !mark || !sameMark(pending.before, mark) : mark !== undefined) ||
        BigInt(pending.after.revision) !== BigInt(pending.before?.revision ?? "0") + 1n) throw unavailable();
    if (snapshot) {
      const current = snapshotMark(snapshot);
      if (sameMark(current, pending.after)) {
        const action = pending.actionId && snapshot.ledger.actions[pending.actionId];
        const verified = pending.operation === "initialize" ? snapshot.raw === INITIAL
          : pending.operation === "compact" ? !!pending.actionId && !!pending.acknowledgedEntry &&
            snapshot.ledger.acknowledged?.[pending.actionId] === pending.acknowledgedEntry
          : !!action && action.phase === pending.phase && (action.attempt?.attemptId ?? null) === pending.attemptId;
        if (!verified) {
          throw unavailable();
        }
      } else if (!pending.before || !sameMark(current, pending.before)) throw unavailable();
      // This confirms only retained Redis bytes. The stream gate still requires its original process incarnation.
      await confirmRoot(redis, target, anchor, snapshot);
      return { snapshot, anchor };
    }
    if (pending.operation !== "initialize" || pending.before || pending.server !== target.server ||
        !sameMark(pending.after, fingerprint(INITIAL, "1"))) throw unavailable();
  }
  if (!snapshot && !mark && bootstrap && process.env.LIVE_R15_BOOTSTRAP_REDIS_RUN_ID === target.server) {
    if (!pending) {
      const witness: Pending = { version: 1, anchor, ...target, before: null, after: fingerprint(INITIAL, "1"),
        operation: "initialize", actionId: null, attemptId: null, phase: null };
      await volume.stageNativeFinancialTransition(Buffer.from(JSON.stringify(witness)));
    }
    if (await ledgerCommand(redis, target, anchor, "initialize", undefined, INITIAL) !== 1) throw unavailable();
    await sync(redis);
    snapshot = await read(redis, target, anchor);
    if (snapshot?.raw !== INITIAL) throw unavailable();
    await volume.confirmNativeFinancialWatermark(Buffer.from(JSON.stringify(fingerprint(INITIAL, "1"))));
    return { snapshot, anchor };
  }
  if (!snapshot || !mark || !sameMark(mark, snapshotMark(snapshot))) throw unavailable();
  return { snapshot, anchor };
}

/** Run during activation, before a financial workflow can open a source. */
export async function verifyNativeFinancialTopology(bootstrap = true): Promise<Target> {
  try {
    const [cache, market] = await Promise.all([inspectTarget(getRedisCache()), inspectTarget(getMarketStreamRedis())]);
    if (!targetsMatch(cache, market)) throw unavailable();
    await exclusive(() => connection(cache, async redis => { await verifiedRoot(redis, cache, bootstrap); }));
    return cache;
  } catch {
    throw unavailable();
  }
}

async function commitLedger(redis: Redis, target: Target, anchor: string, before: Snapshot, ledger: Ledger,
  evidence: Pick<Pending, "operation" | "actionId" | "attemptId" | "phase" | "acknowledgedEntry">,
  ceiling: number, proof?: SourceProof, accountKey = "", recoveryUser = ""): Promise<Snapshot> {
  const raw = JSON.stringify(ledger);
  if (Buffer.byteLength(raw) > ceiling) {
    countLive("native_financial_capacity", "held");
    throw unavailable();
  }
  const volume = ordinaryLiveJournal();
  if (await volume.nativeFinancialPending()) throw unavailable();
  const witness: Pending = { version: 1, anchor, ...target, before: snapshotMark(before), after: fingerprint(raw, ledger.revision),
    ...evidence };
  await volume.stageNativeFinancialTransition(Buffer.from(JSON.stringify(witness)));
  if (await ledgerCommand(redis, target, anchor, evidence.operation, before, raw, evidence.actionId ?? "", proof, accountKey, recoveryUser) !== 1) throw unavailable();
  await sync(redis);
  if ((await read(redis, target, anchor))?.raw !== raw) throw unavailable();
  await volume.confirmNativeFinancialWatermark(Buffer.from(JSON.stringify(witness.after)));
  observeNativeFinancialRoot(Buffer.byteLength(raw), Object.keys(ledger.actions).length);
  return { raw, ledger };
}

function change(redis: Redis, target: Target, anchor: string, before: Snapshot, op: Exclude<Pending["operation"], "initialize" | "compact">,
  id: string, action: NativeAction, proof?: SourceProof, recoveryUser = ""): Promise<Snapshot> {
  const ledger: Ledger = { ...before.ledger, revision: (BigInt(before.ledger.revision) + 1n).toString(),
    actions: { ...before.ledger.actions, [id]: action } };
  const ceiling = op === "prepare" ? (action.target ? FINANCIAL_LIMIT - 2048 : LIMIT) : FINANCIAL_LIMIT - 512;
  return commitLedger(redis, target, anchor, before, ledger,
    { operation: op, actionId: id, attemptId: action.attempt?.attemptId ?? null, phase: action.phase }, ceiling, proof, action.accountKey, recoveryUser);
}

function makeIntent(account: Account, body: NativeRequest, action: ReturnType<typeof deriveOrderAction>, targetOrderId?: string): NativeIntent {
  const operation = targetOrderId ? "cancel" : isPlacement(body) ? "submit" : "close";
  const fingerprint = orderDigest(encodeIdentity("coreza.live.native.order.v2", [
    orderAccountKey(account), operation, targetOrderId ? [targetOrderId] : [],
    targetOrderId || isPlacement(body) ? "/v2/orders" : body.path, JSON.stringify(body),
  ]));
  return {
    action, operation, requestVersion: 2, fingerprint,
    clientOrderId: isPlacement(body) && !targetOrderId ? body.client_order_id : "cz-" + action.actionId.slice(0, 40),
  };
}

const providerClientId = (action: NativeAction) => isPlacement(action.body) ? action.body.client_order_id : action.observation?.providerClientOrderId;

function retainedOwner(action: NativeAction): OrderOwner {
  const { userId, workflowId, runId, activationId } = action.source;
  return {
    source: "alpaca_trading", userId, workflowId, runId, reportingExecutionId: activationId,
    nodeId: action.intent.action.nodeId, symbol: action.body.symbol, createdAt: new Date().toISOString(),
    accountId: action.account.accountId, environment: action.account.environment, nativeClientOrderId: providerClientId(action),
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

export type NativeFinancialDelivery = ReturnType<typeof nativeFinancialDelivery>;

export function nativeFinancialDelivery(target: Target, admission: OrdinaryFinancialSource & { allocationPolicy: "broker-managed-v1" }, binding: SourceBinding,
  eventId: EventId, streamFields: readonly string[], live: () => boolean) {
  const ordinals = new Map<string, number>();
  const replayScope = orderDigest(encodeIdentity("coreza.live.native.replay.scope.v1", [admission.userId, admission.workflowId,
    admission.activationId, admission.graph, admission.owner, admission.server, admission.stream, admission.group, admission.consumer]));
  const source = { ...admission, replayScope };
  const proof = { source, fields: JSON.stringify(streamFields) };
  let blocked = false;
  const active = () => !blocked && live();
  const nextAction = (nodeId: string) => {
    const ordinal = ordinals.get(nodeId) ?? 0;
    ordinals.set(nodeId, ordinal + 1);
    return deriveOrderAction(eventId, { nodeId, invocationPath: [{ nodeId, ordinal }], effectSlot: 0 });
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

  function overlappingObligation(snapshot: Snapshot, accountKey: string, adapter: Pick<OrderAdapter, "account" | "credential">): NativeResult | undefined {
    for (const old of Object.values(snapshot.ledger.actions)) {
      if (old.accountKey !== accountKey && (old.credential.id !== adapter.credential.id ||
          old.account.environment !== adapter.account.environment)) continue;
      if (old.source.userId !== source.userId) throw unavailable();
      if (!unresolved(old) && !hasRetainedAllocation(old)) continue;
      if (old.phase === "prepared") throw unavailable();
      if (old.phase === "attempted" || old.phase === "conflict" || old.accountKey !== accountKey) {
        const providerId = providerClientId(old);
        return providerId ? { kind: "unknown", clientId: providerId }
          : { kind: "unknown", clientId: old.intent.clientOrderId, localOnly: true };
      }
      if (hasRetainedAllocation(old)) return { kind: "legacy-reservation" };
    }
  }
  return {
    block() { blocked = true; },
    async compactAcknowledged(): Promise<void> {
      if (ordinals.size === 0 || blocked || streamFields.length > 128 || Buffer.byteLength(proof.fields) > 256 * 1024) return;
      await exclusive(() => connection(target, async redis => {
        const { snapshot, anchor } = await verifiedRoot(redis, target);
        const acknowledged = snapshot.ledger.acknowledged?.[replayScope];
        if (acknowledged && compareEntries(source.entry, acknowledged) <= 0) return;
        const actions = { ...snapshot.ledger.actions };
        const activeTargets = new Set(Object.values(actions).filter(unresolved).flatMap(item => item.target ? [item.target.actionId] : []));
        let removed = 0;
        for (const [id, item] of Object.entries(actions)) {
          if (item.source.replayScope === replayScope && item.intent.requestVersion === 2 && !item.intent.reservation &&
              item.phase === "settled" && item.observation?.terminal && item.observation.filledQuantity === "0" &&
              !activeTargets.has(id) && compareEntries(item.source.entry, source.entry) <= 0) {
            delete actions[id];
            if (++removed === COMPACTION_BATCH) break;
          }
        }
        if (!removed) return;
        const ledger: Ledger = { revision: (BigInt(snapshot.ledger.revision) + 1n).toString(), actions,
          acknowledged: { ...snapshot.ledger.acknowledged, [replayScope]: source.entry } };
        await commitLedger(redis, target, anchor, snapshot, ledger, { operation: "compact", actionId: replayScope,
          attemptId: null, phase: null, acknowledgedEntry: source.entry }, FINANCIAL_LIMIT - 512, proof);
        countLive("native_financial_retirement", "zero_fill");
      }));
    },
    submit(nodeId: string, adapter: OrderAdapter): Promise<NativeResult> {
      const action = nextAction(nodeId);
      const clientId = "cz-" + action.actionId.slice(0, 40);
      return exclusive(async () => {
        try {
          if (blocked || !live()) throw unavailable();
          const result = await connection<NativeResult>(target, async redis => {
            let possible = false;
            try {
              const body = { ...alpacaNativeRequest.parse(adapter.body), client_order_id: clientId };
              if (streamFields.length > 128 || Buffer.byteLength(proof.fields) > 256 * 1024) throw unavailable();
              const intent = makeIntent(adapter.account, body, action);
              const accountKey = orderAccountKey(adapter.account);
              let { snapshot, anchor } = await verifiedRoot(redis, target);
              if (blocked || !live()) throw unavailable();
              const prior = snapshot.ledger.actions[action.actionId];
              checkRetainedAction(prior, intent, accountKey);
              if (prior) return { kind: "unknown", clientId };
              const conflict = overlappingObligation(snapshot, accountKey, adapter);
              if (conflict) return conflict;
              if (!await adapter.verifyCredential() || !active()) throw unavailable();
              const prepared: NativeAction = { account: adapter.account, accountKey, credential: adapter.credential,
                source, body, intent, phase: "prepared" };
              await projectOrderOwner(prepared);
              snapshot = await change(redis, target, anchor, snapshot, "prepare", action.actionId, prepared, proof);
              if (!active() || !await adapter.verifyCredential()) {
                await change(redis, target, anchor, snapshot, "retire", action.actionId, { ...prepared, phase: "retired" }, proof);
                throw unavailable();
              }
              possible = true;
              const { confirmed, attempted } = await authorize(redis, anchor, snapshot, prepared, adapter.verifyCredential, active);
              const reply = await adapter.submit(body).catch(() => adapter.lookup(body)).catch(() => undefined);
              if (!reply || !await adapter.verifyCredential()) return { kind: "unknown", clientId };
              const observation = observationSchema.parse(reply.observation);
              await projectOrderOwner(attempted, observation.orderId);
              await change(redis, target, anchor, confirmed, "observe", action.actionId, observedAction(attempted, observation), proof);
              return { kind: "known", clientId, data: reply.data, observation };
            } catch (error) {
              if (possible) return { kind: "unknown", clientId };
              throw error;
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
    cancel(nodeId: string, orderId: string, adapter: CancelAdapter): Promise<NativeResult> {
      const action = nextAction(nodeId);
      return exclusive(async () => {
        try {
          if (!active() || streamFields.length > 128 || Buffer.byteLength(proof.fields) > 256 * 1024) throw unavailable();
          const result = await connection<NativeResult>(target, async redis => {
            let { snapshot, anchor } = await verifiedRoot(redis, target);
            const accountKey = orderAccountKey(adapter.account);
            const matches = Object.entries(snapshot.ledger.actions).filter(([, item]) => !item.target &&
              item.accountKey === accountKey && item.source.userId === source.userId && item.observation?.orderId === orderId);
            if (matches.length !== 1 || !active() || !await adapter.verifyCredential()) throw unavailable();
            const [targetActionId, placement] = matches[0];
            const body = placement.body;
            const clientId = providerClientId(placement);
            if (!clientId) throw unavailable();
            const intent = makeIntent(adapter.account, body, action, orderId);
            const prior = snapshot.ledger.actions[action.actionId];
            checkRetainedAction(prior, intent, accountKey);
            if (prior || Object.values(snapshot.ledger.actions).some(item =>
              item.target?.actionId === targetActionId && unresolved(item))) return { kind: "unknown", clientId };
            if (placement.phase !== "open" && placement.phase !== "settled") throw unavailable();
            const readTarget = async () => {
              const reply = await adapter.lookup(body);
              const observation = observationSchema.parse(reply.observation);
              if (observation.orderId !== orderId || !await adapter.verifyCredential() || !placement.observation ||
                  observation.providerClientOrderId !== placement.observation.providerClientOrderId ||
                  decimal(observation.filledQuantity).compare(placement.observation.filledQuantity) < 0) throw unavailable();
              return { ...reply, observation };
            };
            const initial = await readTarget();
            if (initial.observation.terminal) {
              if (placement.phase === "open") {
                await projectOrderOwner(placement, orderId);
                await change(redis, target, anchor, snapshot, "observe", targetActionId, observedAction(placement, initial.observation), proof);
              } else if (JSON.stringify(placement.observation) !== JSON.stringify(initial.observation)) throw unavailable();
              return { kind: "known", clientId, ...initial };
            }
            if (placement.phase !== "open" || !active()) throw unavailable();
            const prepared: NativeAction = { account: adapter.account, accountKey, credential: adapter.credential, source, body,
              intent, phase: "prepared",
              target: { actionId: targetActionId, orderId } };
            snapshot = await change(redis, target, anchor, snapshot, "prepare", action.actionId, prepared, proof);
            if (!active() || !await adapter.verifyCredential()) {
              await change(redis, target, anchor, snapshot, "retire", action.actionId, { ...prepared, phase: "retired" }, proof);
              throw unavailable();
            }
            try {
              const { confirmed, attempted } = await authorize(redis, anchor, snapshot, prepared, adapter.verifyCredential, active);
              await adapter.cancel(orderId).catch(() => undefined);
              const reply = await readTarget();
              if (!reply.observation.terminal) return { kind: "unknown", clientId };
              await projectOrderOwner(placement, orderId);
              snapshot = await change(redis, target, anchor, confirmed, "observe", targetActionId, observedAction(placement, reply.observation), proof);
              await change(redis, target, anchor, snapshot, "observe", action.actionId, observedAction(attempted, reply.observation), proof);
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
    close(nodeId: string, adapter: CloseAdapter): Promise<NativeCloseResult> {
      const action = nextAction(nodeId);
      const intent = makeIntent(adapter.account, adapter.body, action);
      const actionId = action.actionId;
      const clientId = intent.clientOrderId;
      return exclusive(async () => {
        try {
          if (!active() || streamFields.length > 128 || Buffer.byteLength(proof.fields) > 256 * 1024) throw unavailable();
          const result = await connection<NativeCloseResult>(target, async redis => {
            const { snapshot, anchor } = await verifiedRoot(redis, target);
            const accountKey = orderAccountKey(adapter.account);
            const prior = snapshot.ledger.actions[actionId];
            checkRetainedAction(prior, intent, accountKey);
            if (prior) return { kind: "unknown", clientId, localOnly: true };
            const conflict = overlappingObligation(snapshot, accountKey, adapter);
            if (conflict) return conflict;
            const symbol = normalizeAlpacaOrderSymbol(adapter.body.symbol);
            if (Object.values(snapshot.ledger.actions).some(old => old.accountKey === accountKey && old.intent.operation === "close" &&
                old.phase === "open" && normalizeAlpacaOrderSymbol(old.body.symbol) === symbol)) return { kind: "open-close" };
            if (!await adapter.verifyCredential() || !active()) throw unavailable();
            const prepared: NativeAction = { account: adapter.account, accountKey, credential: adapter.credential,
              source, body: adapter.body, intent, phase: "prepared" };
            const stored = await change(redis, target, anchor, snapshot, "prepare", actionId, prepared, proof);
            if (!active() || !await adapter.verifyCredential()) {
              await change(redis, target, anchor, stored, "retire", actionId, { ...prepared, phase: "retired" }, proof);
              throw unavailable();
            }
            let verifiedIdentity: { clientId: string; orderId: string } | undefined;
            try {
              const { confirmed, attempted } = await authorize(redis, anchor, stored, prepared, adapter.verifyCredential, active);
              const reply = await adapter.submit(adapter.body);
              const observation = observationSchema.parse(reply.observation);
              if (!observation.providerClientOrderId || !await adapter.verifyCredential()) return { kind: "unknown", clientId, localOnly: true };
              verifiedIdentity = { clientId: observation.providerClientOrderId, orderId: observation.orderId };
              const observed = observedAction(attempted, observation);
              await change(redis, target, anchor, confirmed, "observe", actionId, observed, proof);
              await projectOrderOwner(observed, observation.orderId);
              return { kind: "known", clientId: observation.providerClientOrderId, data: reply.data, observation };
            } catch {
              // The venue generated the order ID. A lost reply cannot be matched safely or retried automatically.
              if (verifiedIdentity) return { kind: "unknown", ...verifiedIdentity };
              return { kind: "unknown", clientId, localOnly: true };
            }
          });
          if (result.kind === "unknown" || result.kind === "open-close") blocked = true;
          return result;
        } catch (error) {
          blocked = true;
          throw error;
        }
      });
    },
  };
}

/** Existing authenticated client-order lookup can repair broker disposition.
 * It has no permit, source mutation, or ACK authority. */
export function recoverNativeFinancialObservation(userId: string, account: Account,
  clientOrderId: string, verify: (body: NativeAlpacaBody) => NativeAlpacaObservation, verifyCredential: () => Promise<boolean>,
  verifyClose: (body: NativeAlpacaCloseRequest) => NativeAlpacaObservation,
) {
  return exclusive(async () => {
    let volume: ReturnType<typeof ordinaryLiveJournal>;
    try { volume = ordinaryLiveJournal(); }
    catch { return undefined; }
    if (!await volume.nativeFinancialWatermark() && !await volume.nativeFinancialPending()) return undefined;
    const target = await inspectTarget(getRedisCache());
    return connection(target, async redis => {
      let { snapshot, anchor } = await verifiedRoot(redis, target);
      const accountKey = orderAccountKey(account);
      const selected = Object.entries(snapshot.ledger.actions).find(([, item]) =>
        !item.target && item.accountKey === accountKey && item.source.userId === userId && providerClientId(item) === clientOrderId);
      if (!selected) return undefined;
      const [id, old] = selected;
      // Explicit account-scoped lookup can reconcile a rotated credential. The original attempt and credential remain immutable.
      const observation = observationSchema.parse(isPlacement(old.body) ? verify(old.body) : verifyClose(old.body));
      if (!await verifyCredential()) throw unavailable();
      if (old.phase === "prepared" || old.phase === "retired") {
        await change(redis, target, anchor, snapshot, "contradict", id, { ...old, observation, phase: "conflict" }, undefined, userId);
        return "conflict";
      }
      if (old.phase === "conflict") return "conflict";
      if (old.observation && (old.observation.orderId !== observation.orderId ||
          decimal(observation.filledQuantity).compare(old.observation.filledQuantity) < 0)) throw unavailable();
      const unchanged = JSON.stringify(old.observation) === JSON.stringify(observation);
      if (old.phase === "settled" && !unchanged) throw unavailable();
      await projectOrderOwner(old, observation.orderId);
      const phase = observation.terminal ? "settled" : "open";
      if (!unchanged) snapshot = await change(redis, target, anchor, snapshot, "recover", id,
        observedAction(old, observation), undefined, userId);
      if (observation.terminal) {
        for (const [cancelId, cancel] of Object.entries(snapshot.ledger.actions)) {
          if (cancel.phase === "attempted" && cancel.target?.actionId === id && cancel.target.orderId === observation.orderId &&
              cancel.accountKey === accountKey && cancel.source.userId === userId) {
            snapshot = await change(redis, target, anchor, snapshot, "recover", cancelId,
              observedAction(cancel, observation), undefined, userId);
          }
        }
      }
      return phase;
    });
  });
}

/** Cache alias expiry does not remove an owner recorded with an exact native receipt. */
export function findRetainedNativeOrderOwner(userId: string, workflowId: string, orderId: string, clientOrderId?: string) {
  return exclusive(async () => {
    const target = await inspectTarget(getRedisCache());
    return connection(target, async redis => {
      const { snapshot } = await verifiedRoot(redis, target);
      const matches = Object.values(snapshot.ledger.actions).filter(order => !order.target && order.source.userId === userId &&
        order.source.workflowId === workflowId && (order.phase === "open" || order.phase === "settled") &&
        order.observation?.orderId === orderId && (!clientOrderId || providerClientId(order) === clientOrderId));
      if (matches.length !== 1) return undefined;
      await projectOrderOwner(matches[0], orderId);
      return retainedOwner(matches[0]);
    });
  });
}

// The stop path must not bootstrap a missing ledger or infer broker outcomes
// from the workflow result. Keep the verified root stable while the exact
// delivery is acknowledged; the caller also compares its bytes in Redis.
export function withVerifiedNativeCheckpointStop<T>(source: OrdinaryFinancialSource, database: number,
  action: (redis: Redis, root: string, anchor: string) => Promise<T>): Promise<T> {
  return exclusive(async () => {
    const [target, market] = await Promise.all([inspectTarget(getRedisCache()), inspectTarget(getMarketStreamRedis())]);
    if (!targetsMatch(target, market) || target.server !== source.server || target.database !== database) throw unavailable();
    return connection(target, async redis => {
      const { snapshot, anchor } = await verifiedRoot(redis, target);
      for (const order of Object.values(snapshot.ledger.actions)) {
        const original = order.source;
        if (original.userId !== source.userId || original.workflowId !== source.workflowId ||
            original.activationId !== source.activationId ||
            (original.runId !== source.runId && original.entry !== source.entry)) continue;
        if (Object.entries(source).some(([key, value]) => key !== "allocationPolicy" &&
            original[key as keyof OrdinaryFinancialSource] !== value)) throw unavailable();
        if (order.phase === "retired" && !order.attempt) continue;
        if ((order.phase !== "open" && order.phase !== "settled") ||
            !order.attempt || !observationSchema.safeParse(order.observation).success ||
            order.observation?.terminal !== (order.phase === "settled")) throw unavailable();
      }
      return action(redis, snapshot.raw, anchor);
    });
  });
}

export function inspectNativeDeliveryOrders(userId: string, workflowId: string, activationId: string, runId: string) {
  return exclusive(async () => {
    const target = await inspectTarget(getRedisCache());
    return connection(target, async redis => {
      const { snapshot } = await verifiedRoot(redis, target);
      return Object.values(snapshot.ledger.actions).filter(({ source }) => source.userId === userId &&
        source.workflowId === workflowId && source.activationId === activationId && source.runId === runId).map(order => ({
        operation: order.intent.operation, retainedIntentId: order.intent.clientOrderId,
        clientOrderId: isPlacement(order.body) ? order.intent.clientOrderId : providerClientId(order),
        targetClientOrderId: order.target ? providerClientId(order) : undefined,
        phase: order.phase, environment: order.account.environment,
      }));
    });
  });
}

export function retireClosedNativePreparation(userId: string, workflowId: string, activationId: string, runId: string, clientOrderId: string) {
  return exclusive(async () => {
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
