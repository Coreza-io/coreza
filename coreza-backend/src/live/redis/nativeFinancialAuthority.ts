import type Redis from "ioredis";
import { z } from "zod";
import { createActivationRegistryConnection, getMarketStreamRedis, getRedisCache } from "../../config/redis";
import { RedisKeys } from "../../infra/redisKeys";
import { decimal } from "../../portfolio/decimal";
import { createError } from "../../middleware/errorHandler";
import { OrderOwnerRegistry } from "../../services/OrderOwnerRegistry";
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
  phase: "prepared" | "attempted" | "open" | "settled"; attempt?: DispatchAttempt;
  observation?: NativeAlpacaObservation;
}>;
type Ledger = { revision: string; actions: Record<string, NativeAction> };
type Snapshot = { raw: string; ledger: Ledger };
type SourceProof = { source: OrdinaryFinancialSource; fields: string };
type Watermark = { revision: string; digest: string };
export type NativeFinancialTarget = { server: string; database: number };
type Target = NativeFinancialTarget;
type OrderAdapter = {
  account: Account; credential: CredentialVersion; body: Omit<NativeAlpacaBody, "client_order_id">;
  balance: () => Promise<{ account: Account; available: string }>;
  verifyCredential: () => Promise<boolean>;
  submit: (body: NativeAlpacaBody) => Promise<{ data: unknown; observation: NativeAlpacaObservation }>;
  lookup: (body: NativeAlpacaBody) => Promise<{ data: unknown; observation: NativeAlpacaObservation }>;
};
type NativeResult =
  | { kind: "busy" }
  | { kind: "insufficient" }
  | { kind: "unknown"; clientId: string }
  | { kind: "known"; clientId: string; data: unknown; observation: NativeAlpacaObservation };

const fingerprint = (raw: string, revision: string): Watermark => ({ revision, digest: orderDigest(raw) });
const targetsMatch = (left: Target, right: Target) => left.server === right.server && left.database === right.database;
const unavailable = () => createError("Native R15 requires one durable Redis primary and its original live journal volume.", 409);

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

async function verifiedRoot(redis: Redis, target: Target, bootstrap = false) {
  const volume = ordinaryLiveJournal();
  const anchor = orderDigest("coreza.native.financial/" + volume.nativeFinancialAnchor());
  const mark = await volume.nativeFinancialWatermark();
  let snapshot = await read(redis, target, anchor);
  if (!snapshot && !mark && bootstrap && process.env.LIVE_R15_BOOTSTRAP_REDIS_RUN_ID === target.server) {
    // A durable spent bootstrap marker prevents silent re-creation after loss.
    await volume.confirmNativeFinancialWatermark(Buffer.from(JSON.stringify(fingerprint("", "0"))));
    if (await ledgerCommand(redis, target, anchor, "initialize", undefined, INITIAL) !== 1) throw unavailable();
    await sync(redis);
    snapshot = await read(redis, target, anchor);
    if (snapshot?.raw !== INITIAL) throw unavailable();
    await volume.confirmNativeFinancialWatermark(Buffer.from(JSON.stringify(fingerprint(INITIAL, "1"))));
    return { snapshot, anchor };
  }
  if (!snapshot || mark?.toString() !== JSON.stringify(fingerprint(snapshot.raw, snapshot.ledger.revision))) throw unavailable();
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

async function change(redis: Redis, target: Target, anchor: string, before: Snapshot, op: string, id: string,
  action: NativeAction, proof?: SourceProof, recoveryUser = ""): Promise<Snapshot> {
  const ledger: Ledger = { revision: (BigInt(before.ledger.revision) + 1n).toString(),
    actions: { ...before.ledger.actions, [id]: action } };
  const raw = JSON.stringify(ledger);
  if (Buffer.byteLength(raw) > (op === "prepare" ? LIMIT : FINANCIAL_LIMIT - 512)) throw unavailable();
  if (await ledgerCommand(redis, target, anchor, op, before, raw, id, proof, action.accountKey, recoveryUser) !== 1) throw unavailable();
  await sync(redis);
  if ((await read(redis, target, anchor))?.raw !== raw) throw unavailable();
  await ordinaryLiveJournal().confirmNativeFinancialWatermark(Buffer.from(JSON.stringify(fingerprint(raw, ledger.revision))));
  return { raw, ledger };
}

function makeIntent(account: Account, body: NativeAlpacaBody, action: ReturnType<typeof deriveOrderAction>,
  source: OrdinaryFinancialSource): OrderIntent {
  const resolved = resolveOrderRequest({
    account, route: "alpaca-v2-orders", routeVersion: "1", operation: "submit", targetOrderId: null,
    instrument: body.symbol, venue: "alpaca", segment: "equity", side: body.side, orderType: body.type,
    quantityKind: "absolute", requestedQuantity: body.qty, quantity: body.qty, limitPrice: body.limit_price,
    timeInForce: body.time_in_force, feeCap: "0",
  });
  const quantity = orderAmount(body.side === "buy" ? decimal(body.qty).mul(body.limit_price).toString() : body.qty) as
    OrderIntent["reservation"]["debits"][number]["quantity"];
  return {
    action, account, operation: "submit" as const, request: resolved.artifact, fingerprint: resolved.fingerprint,
    clientOrderId: body.client_order_id, reservation: { reservationId: action.actionId,
      allocation: { tenantId: source.userId, workflowId: source.workflowId },
      debits: [{ asset: body.side === "buy" ? "USD" : body.symbol, quantity }] },
  };
}

async function projectOrderOwner(action: NativeAction, orderId?: string) {
  const { userId, workflowId, runId, activationId } = action.source;
  // Use bounded queue commands so a projection failure cannot stall financial authorization.
  const redis = createActivationRegistryConnection();
  try {
    await redis.connect();
    await OrderOwnerRegistry.saveOwner({
      source: "alpaca_trading", userId, workflowId, runId, reportingExecutionId: activationId,
      nodeId: action.intent.action.nodeId, symbol: action.body.symbol, createdAt: new Date().toISOString(),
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
  return {
    block() { blocked = true; },
    submit(nodeId: string, adapter: OrderAdapter): Promise<NativeResult> {
      const ordinal = ordinals.get(nodeId) ?? 0;
      ordinals.set(nodeId, ordinal + 1);
      const action = deriveOrderAction(eventId, { nodeId, invocationPath: [{ nodeId, ordinal }], effectSlot: 0 });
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
              if (prior?.phase === "prepared") throw unavailable();
              if (prior) return { kind: "unknown", clientId };
              for (const [id, old] of Object.entries(snapshot.ledger.actions)) {
                if (old.accountKey !== accountKey && (old.credential.id !== adapter.credential.id ||
                    old.account.environment !== adapter.account.environment)) continue;
                if (old.source.userId !== source.userId) throw unavailable();
                if (old.phase === "settled") continue;
                if (old.phase === "prepared") throw unavailable();
                if (old.accountKey !== accountKey || old.credential.id !== adapter.credential.id ||
                    old.credential.updatedAt !== adapter.credential.updatedAt ||
                    !await adapter.verifyCredential()) return { kind: "unknown", clientId: old.body.client_order_id };
                const observed = await adapter.lookup(old.body).catch(() => undefined);
                if (!observed) return { kind: "unknown", clientId: old.body.client_order_id };
                const observation = observationSchema.parse(observed.observation);
                if (old.observation && (old.observation.orderId !== observation.orderId ||
                    decimal(observation.filledQuantity).compare(old.observation.filledQuantity) < 0)) {
                  return { kind: "unknown", clientId: old.body.client_order_id };
                }
                if (!await adapter.verifyCredential()) return { kind: "unknown", clientId: old.body.client_order_id };
                try {
                  await projectOrderOwner(old, observation.orderId);
                  if (JSON.stringify(old.observation) !== JSON.stringify(observation)) {
                    snapshot = await change(redis, target, anchor, snapshot, "observe", id,
                      { ...old, observation, phase: observation.terminal ? "settled" : "open" }, proof);
                  }
                } catch {
                  return { kind: "unknown", clientId: old.body.client_order_id };
                }
                if (!observation.terminal) return { kind: "busy" };
              }
              const funds = await adapter.balance();
              if (orderAccountKey(funds.account) !== accountKey || !await adapter.verifyCredential() || blocked || !live()) throw unavailable();
              if (decimal(orderAmount(funds.available, true)).compare(intent.reservation.debits[0].quantity) < 0) {
                return { kind: "insufficient" };
              }
              const prepared: NativeAction = { account: adapter.account, accountKey, credential: adapter.credential,
                source, body, intent, phase: "prepared" };
              await projectOrderOwner(prepared);
              snapshot = await change(redis, target, anchor, snapshot, "prepare", action.actionId, prepared, proof);
              if (blocked || !live() || !await adapter.verifyCredential()) throw unavailable();
              const attempt: DispatchAttempt = { attemptId: deriveOrderAttemptId(action.actionId), actionId: action.actionId,
                fingerprint: intent.fingerprint, owner: { source: binding, ownerId: source.owner,
                  fence: (BigInt(snapshot.ledger.revision) + 1n).toString() as Fence } };
              const attempted: NativeAction = { ...prepared, attempt, phase: "attempted" };
              possible = true;
              snapshot = await change(redis, target, anchor, snapshot, "authorize", action.actionId, attempted, proof);
              const permit = issueBrokerDispatchPermit(attempt);
              let issued: { permit: typeof permit } | undefined = { permit };
              if (!burnBrokerDispatchPermit(issued, permit, () => { issued = undefined; }) || blocked || !live() ||
                  !await adapter.verifyCredential() ||
                  await ledgerCommand(redis, target, anchor, "check", snapshot, "", action.actionId, proof) !== 1 || blocked || !live()) {
                return { kind: "unknown", clientId };
              }
              const reply = await adapter.submit(body).catch(() => adapter.lookup(body)).catch(() => undefined);
              if (!reply || !await adapter.verifyCredential()) return { kind: "unknown", clientId };
              const observation = observationSchema.parse(reply.observation);
              await projectOrderOwner(attempted, observation.orderId);
              await change(redis, target, anchor, snapshot, "observe", action.actionId, {
                ...attempted, observation, phase: observation.terminal ? "settled" : "open",
              }, proof);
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
  };
}

/** Existing authenticated client-order lookup can repair broker disposition.
 * It has no permit, source mutation, or ACK authority. */
export function recoverNativeFinancialObservation(userId: string, account: Account, credential: CredentialVersion,
  clientOrderId: string, verify: (body: NativeAlpacaBody) => NativeAlpacaObservation, verifyCredential: () => Promise<boolean>,
) {
  return exclusive(async () => {
    const target = await inspectTarget(getRedisCache());
    return connection(target, async redis => {
      const { snapshot, anchor } = await verifiedRoot(redis, target);
      const accountKey = orderAccountKey(account);
      const selected = Object.entries(snapshot.ledger.actions).find(([, item]) =>
        item.accountKey === accountKey && item.source.userId === userId && item.body.client_order_id === clientOrderId);
      if (!selected) return undefined;
      const [id, old] = selected;
      if (old.phase === "prepared" || old.credential.id !== credential.id ||
          old.credential.updatedAt !== credential.updatedAt) throw unavailable();
      const observation = observationSchema.parse(verify(old.body));
      if (!await verifyCredential()) throw unavailable();
      if (old.observation && (old.observation.orderId !== observation.orderId ||
          decimal(observation.filledQuantity).compare(old.observation.filledQuantity) < 0)) throw unavailable();
      const unchanged = JSON.stringify(old.observation) === JSON.stringify(observation);
      if (old.phase === "settled" && !unchanged) throw unavailable();
      await projectOrderOwner(old, observation.orderId);
      if (unchanged) return old.phase;
      const phase = observation.terminal ? "settled" : "open";
      await change(redis, target, anchor, snapshot, "recover", id, { ...old, observation, phase }, undefined, userId);
      return phase;
    });
  });
}
