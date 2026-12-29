import type Redis from "ioredis";
import { z } from "zod";
import { createActivationRegistryConnection, getMarketStreamRedis, getRedisCache } from "../../config/redis";
import { RedisKeys } from "../../infra/redisKeys";
import { decimal } from "../../portfolio/decimal";
import { createError } from "../../middleware/errorHandler";
import { OrderOwnerRegistry, type OrderOwner } from "../../services/OrderOwnerRegistry";
import { countLive, observeNativeFinancialRoot } from "../../utils/liveTiming";
import { ordinaryLiveJournal } from "../history/LiveJournal";
import type { DispatchAttempt, EventId, Fence, OrderIntent, SourceBinding } from "../eventLedger";
import { deriveOrderAction, deriveOrderAttemptId, orderAccountKey, orderAmount, orderDigest, resolveOrderRequest } from "../orderIdentity";
import type { CredentialVersion } from "../../utils/credentialManager";
import { FINANCIAL_LIMIT, FINANCIAL_ROOT } from "./orderIntentState";
import { nativeFinancialOrderScript } from "./ownershipTransitions";
import { burnBrokerDispatchPermit, issueBrokerDispatchPermit } from "./redisOwnershipAuthority";

const INITIAL = '{"revision":"1","actions":{}}';
const LIMIT = FINANCIAL_LIMIT - 4096;
const amount = z.string().max(72);
const bodySchema = z.object({
  symbol: z.string().regex(/^[A-Z][A-Z0-9.]{0,14}$/), side: z.enum(["buy", "sell"]),
  type: z.literal("limit"), time_in_force: z.enum(["day", "gtc"]),
  qty: z.string().regex(/^[1-9][0-9]{0,8}$/), limit_price: amount,
  client_order_id: z.string().regex(/^cz-[a-f0-9]{40}$/),
}).strict();
export type NativeAlpacaBody = z.infer<typeof bodySchema>;
const observationSchema = z.object({
  orderId: z.string().uuid(), status: z.string().regex(/^[a-z_]{1,32}$/),
  filledQuantity: amount, averagePrice: amount.nullable(), terminal: z.boolean(),
}).strict();
export type NativeAlpacaObservation = z.infer<typeof observationSchema>;
type Account = Readonly<{ broker: "alpaca"; environment: "paper" | "live"; accountId: string }>;

export type OrdinaryFinancialSource = Readonly<{
  userId: string; workflowId: string; activationId: string; graph: string; owner: string; server: string;
  binding: string; stream: string; group: string; consumer: string; entry: string; runId: string; reservation: string;
}>;
type NativeAction = Readonly<{
  account: Account; accountKey: string; credential: CredentialVersion; source: OrdinaryFinancialSource;
  body: NativeAlpacaBody; intent: ReturnType<typeof makeIntent>;
  phase: "prepared" | "attempted" | "open" | "settled" | "retired" | "conflict"; attempt?: DispatchAttempt;
  observation?: NativeAlpacaObservation;
  balance?: { gross: string; available: string };
  target?: { actionId: string; orderId: string };
  settledDebit?: string;
}>;
type Ledger = { revision: string; actions: Record<string, NativeAction> };
type Snapshot = { raw: string; ledger: Ledger };
type SourceProof = { source: OrdinaryFinancialSource; fields: string };
const digestSchema = z.string().regex(/^[a-f0-9]{64}$/);
const watermarkSchema = z.object({ revision: z.string().regex(/^(0|[1-9][0-9]{0,19})$/), digest: digestSchema }).strict();
const pendingSchema = z.object({
  version: z.literal(1), anchor: digestSchema, database: z.number().int().nonnegative(),
  server: z.string().regex(/^[a-f0-9]{40}$/), before: watermarkSchema.nullable(), after: watermarkSchema,
  operation: z.enum(["initialize", "prepare", "authorize", "observe", "recover", "retire", "retire_closed", "contradict"]),
  actionId: digestSchema.nullable(), attemptId: digestSchema.nullable(),
  phase: z.enum(["prepared", "attempted", "open", "settled", "retired", "conflict"]).nullable(),
}).strict();
type Watermark = z.infer<typeof watermarkSchema>;
type Pending = z.infer<typeof pendingSchema>;
export type NativeFinancialTarget = { server: string; database: number };
type Target = NativeFinancialTarget;
type OrderAdapter = {
  account: Account; credential: CredentialVersion; body: Omit<NativeAlpacaBody, "client_order_id">;
  balance: () => Promise<{ account: Account; gross: string; available: string }>;
  verifyCredential: () => Promise<boolean>;
  submit: (body: NativeAlpacaBody) => Promise<{ data: unknown; observation: NativeAlpacaObservation }>;
  lookup: (body: NativeAlpacaBody) => Promise<{ data: unknown; observation: NativeAlpacaObservation }>;
};
type CancelAdapter = Pick<OrderAdapter, "account" | "credential" | "verifyCredential" | "lookup"> & {
  cancel: (orderId: string) => Promise<void>;
};
type NativeResult =
  | { kind: "insufficient" }
  | { kind: "unknown"; clientId: string }
  | { kind: "known"; clientId: string; data: unknown; observation: NativeAlpacaObservation };

const fingerprint = (raw: string, revision: string): Watermark => ({ revision, digest: orderDigest(raw) });
const snapshotMark = (snapshot: Snapshot) => fingerprint(snapshot.raw, snapshot.ledger.revision);
const sameMark = (left: Watermark, right: Watermark) => left.revision === right.revision && left.digest === right.digest;
const targetsMatch = (left: Target, right: Target) => left.server === right.server && left.database === right.database;
const unavailable = () => createError("Native R15 requires one durable Redis primary and its original live journal volume.", 409);
const MAX_BALANCE_AGE_MS = 15000;

function reservationOutstanding(action: NativeAction): boolean {
  return action.phase !== "retired" && (action.phase !== "settled" || (!action.target && action.observation?.filledQuantity !== "0"));
}

function observedAction(action: NativeAction, observation: NativeAlpacaObservation): NativeAction {
  if (!observation.terminal) return { ...action, observation, phase: "open" };
  const executed = decimal(observation.filledQuantity);
  const settledDebit = !action.target ? orderAmount(
    (action.body.side === "buy" ? executed.mul(action.body.limit_price) : executed).toString(), true,
  ) : undefined;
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
    proof?.fields ?? "", source?.userId ?? recoveryUser, "3");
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
        if (pending.operation === "initialize" ? snapshot.raw !== INITIAL
          : !action || action.phase !== pending.phase || (action.attempt?.attemptId ?? null) !== pending.attemptId) {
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

async function change(redis: Redis, target: Target, anchor: string, before: Snapshot, op: Exclude<Pending["operation"], "initialize">, id: string,
  action: NativeAction, proof?: SourceProof, recoveryUser = ""): Promise<Snapshot> {
  const ledger: Ledger = { revision: (BigInt(before.ledger.revision) + 1n).toString(),
    actions: { ...before.ledger.actions, [id]: action } };
  const raw = JSON.stringify(ledger);
  const ceiling = op === "prepare" ? (action.target ? FINANCIAL_LIMIT - 2048 : LIMIT) : FINANCIAL_LIMIT - 512;
  if (Buffer.byteLength(raw) > ceiling) {
    countLive("native_financial_capacity", "held");
    throw unavailable();
  }
  const volume = ordinaryLiveJournal();
  if (await volume.nativeFinancialPending()) throw unavailable();
  const witness: Pending = { version: 1, anchor, ...target, before: snapshotMark(before), after: fingerprint(raw, ledger.revision),
    operation: op, actionId: id, attemptId: action.attempt?.attemptId ?? null, phase: action.phase };
  await volume.stageNativeFinancialTransition(Buffer.from(JSON.stringify(witness)));
  if (await ledgerCommand(redis, target, anchor, op, before, raw, id, proof, action.accountKey, recoveryUser) !== 1) throw unavailable();
  await sync(redis);
  if ((await read(redis, target, anchor))?.raw !== raw) throw unavailable();
  await volume.confirmNativeFinancialWatermark(Buffer.from(JSON.stringify(witness.after)));
  observeNativeFinancialRoot(Buffer.byteLength(raw), Object.keys(ledger.actions).length);
  return { raw, ledger };
}

function makeIntent(account: Account, body: NativeAlpacaBody, action: ReturnType<typeof deriveOrderAction>,
  source: OrdinaryFinancialSource, targetOrderId?: string): OrderIntent {
  const operation = targetOrderId ? "cancel" : "submit";
  const resolved = resolveOrderRequest({
    account, route: "alpaca-v2-orders", routeVersion: "1", operation, targetOrderId: targetOrderId ?? null,
    instrument: body.symbol, venue: "alpaca", segment: "equity", side: body.side, orderType: body.type,
    quantityKind: "absolute", requestedQuantity: body.qty, quantity: body.qty, limitPrice: body.limit_price,
    timeInForce: body.time_in_force, feeCap: "0",
  });
  const quantity = orderAmount(body.side === "buy" ? decimal(body.qty).mul(body.limit_price).toString() : body.qty) as
    OrderIntent["reservation"]["debits"][number]["quantity"];
  return {
    action, account, operation, request: resolved.artifact, fingerprint: resolved.fingerprint,
    clientOrderId: targetOrderId ? "cz-" + action.actionId.slice(0, 40) : body.client_order_id, reservation: { reservationId: action.actionId,
      allocation: { tenantId: source.userId, workflowId: source.workflowId },
      debits: targetOrderId ? [] : [{ asset: body.side === "buy" ? "USD" : body.symbol, quantity }] },
  };
}

function retainedOwner(action: NativeAction): OrderOwner {
  const { userId, workflowId, runId, activationId } = action.source;
  return {
    source: "alpaca_trading", userId, workflowId, runId, reportingExecutionId: activationId,
    nodeId: action.intent.action.nodeId, symbol: action.body.symbol, createdAt: new Date().toISOString(),
    accountId: action.account.accountId, environment: action.account.environment, nativeClientOrderId: action.body.client_order_id,
  };
}

async function projectOrderOwner(action: NativeAction, orderId?: string) {
  // Use bounded queue commands so a projection failure cannot stall financial authorization.
  const redis = createActivationRegistryConnection();
  try {
    await redis.connect();
    await OrderOwnerRegistry.saveOwner({
      ...retainedOwner(action),
      clientOrderId: action.body.client_order_id, orderId,
    }, redis);
  } finally {
    redis.disconnect();
  }
}

export type NativeFinancialDelivery = ReturnType<typeof nativeFinancialDelivery>;

export function nativeFinancialDelivery(target: Target, source: OrdinaryFinancialSource, binding: SourceBinding,
  eventId: EventId, streamFields: readonly string[], live: () => boolean) {
  const ordinals = new Map<string, number>();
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
  return {
    block() { blocked = true; },
    submit(nodeId: string, adapter: OrderAdapter): Promise<NativeResult> {
      const action = nextAction(nodeId);
      const clientId = "cz-" + action.actionId.slice(0, 40);
      return exclusive(async () => {
        try {
          if (blocked || !live()) throw unavailable();
          const result = await connection<NativeResult>(target, async redis => {
            let possible = false;
            try {
              const body = bodySchema.parse({ ...adapter.body, client_order_id: clientId });
              if (streamFields.length > 128 || Buffer.byteLength(proof.fields) > 256 * 1024) throw unavailable();
              const intent = makeIntent(adapter.account, body, action, source);
              const accountKey = orderAccountKey(adapter.account);
              let { snapshot, anchor } = await verifiedRoot(redis, target);
              if (blocked || !live()) throw unavailable();
              const prior = snapshot.ledger.actions[action.actionId];
              if (prior?.phase === "prepared" || prior?.phase === "retired") throw unavailable();
              if (prior) return { kind: "unknown", clientId };
              const debit = intent.reservation.debits[0];
              let requiredGross = decimal(debit.quantity);
              for (const old of Object.values(snapshot.ledger.actions)) {
                if (old.accountKey !== accountKey && (old.credential.id !== adapter.credential.id ||
                    old.account.environment !== adapter.account.environment)) continue;
                if (old.source.userId !== source.userId) throw unavailable();
                if (!reservationOutstanding(old)) continue;
                if (old.phase === "prepared") throw unavailable();
                if (old.phase === "attempted" || old.phase === "conflict" || old.accountKey !== accountKey) {
                  return { kind: "unknown", clientId: old.body.client_order_id };
                }
                const other = old.intent.reservation.debits[0];
                if (other?.asset === debit.asset) requiredGross = requiredGross.add(old.settledDebit ?? other.quantity);
              }
              const balanceStarted = performance.now();
              const funds = await adapter.balance();
              if (orderAccountKey(funds.account) !== accountKey || !await adapter.verifyCredential() || blocked || !live()) throw unavailable();
              const balance = { gross: orderAmount(funds.gross, true), available: orderAmount(funds.available, true) };
              if (requiredGross.compare(balance.gross) > 0 || decimal(debit.quantity).compare(balance.available) > 0) {
                countLive("native_financial_reservation", "funds_held");
                return { kind: "insufficient" };
              }
              const prepared: NativeAction = { account: adapter.account, accountKey, credential: adapter.credential,
                source, body, intent, phase: "prepared", balance };
              await projectOrderOwner(prepared);
              if (performance.now() - balanceStarted > MAX_BALANCE_AGE_MS) throw unavailable();
              snapshot = await change(redis, target, anchor, snapshot, "prepare", action.actionId, prepared, proof);
              if (blocked || !live() || !await adapter.verifyCredential() || performance.now() - balanceStarted > MAX_BALANCE_AGE_MS) {
                await change(redis, target, anchor, snapshot, "retire", action.actionId, { ...prepared, phase: "retired" }, proof);
                throw unavailable();
              }
              possible = true;
              const { confirmed, attempted } = await authorize(redis, anchor, snapshot, prepared, adapter.verifyCredential,
                () => active() && performance.now() - balanceStarted <= MAX_BALANCE_AGE_MS);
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
            const clientId = placement.body.client_order_id;
            if (snapshot.ledger.actions[action.actionId] || Object.values(snapshot.ledger.actions).some(item =>
              item.target?.actionId === targetActionId && reservationOutstanding(item))) return { kind: "unknown", clientId };
            if (placement.phase !== "open" && placement.phase !== "settled") throw unavailable();
            const readTarget = async () => {
              const reply = await adapter.lookup(placement.body);
              const observation = observationSchema.parse(reply.observation);
              if (observation.orderId !== orderId || !await adapter.verifyCredential() || !placement.observation ||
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
            const body = placement.body;
            const prepared: NativeAction = { account: adapter.account, accountKey, credential: adapter.credential, source, body,
              intent: makeIntent(adapter.account, body, action, source, orderId), phase: "prepared",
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
  };
}

/** Existing authenticated client-order lookup can repair broker disposition.
 * It has no permit, source mutation, or ACK authority. */
export function recoverNativeFinancialObservation(userId: string, account: Account,
  clientOrderId: string, verify: (body: NativeAlpacaBody) => NativeAlpacaObservation, verifyCredential: () => Promise<boolean>,
) {
  return exclusive(async () => {
    const target = await inspectTarget(getRedisCache());
    return connection(target, async redis => {
      let { snapshot, anchor } = await verifiedRoot(redis, target);
      const accountKey = orderAccountKey(account);
      const selected = Object.entries(snapshot.ledger.actions).find(([, item]) =>
        !item.target && item.accountKey === accountKey && item.source.userId === userId && item.body.client_order_id === clientOrderId);
      if (!selected) return undefined;
      const [id, old] = selected;
      // Explicit account-scoped lookup can reconcile a rotated credential. The original attempt and credential remain immutable.
      const observation = observationSchema.parse(verify(old.body));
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
        order.observation?.orderId === orderId && (!clientOrderId || order.body.client_order_id === clientOrderId));
      if (matches.length !== 1) return undefined;
      await projectOrderOwner(matches[0], orderId);
      return retainedOwner(matches[0]);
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
        clientOrderId: order.intent.clientOrderId, targetClientOrderId: order.target ? order.body.client_order_id : undefined,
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
