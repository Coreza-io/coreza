import { createHash } from "node:crypto";
import { getRedisQueue } from "../config/redis";
import { isCanonicalUuid } from "../live/eventIdentity";

const TTL_SECONDS = 86400;
const PREFIX = "orderowner";
const ORDER_OWNER_ID_KEYS = [
  "clientOrderId",
  "orderId",
  "clientAlgoId",
  "algoId",
  "exchangeOrderId",
] as const;

export interface OrderOwner {
  userId: string;
  workflowId: string;
  nodeId: string;
  runId?: string;
  reportingExecutionId?: string;
  accountId?: string;
  nativeScopeKind?: "credential-v1";
  nativeScopeKey?: string;
  environment?: string;
  routeKey?: string;
  nativeClientOrderId?: string;
  source: string;
  symbol?: string;
  createdAt: string;
}

export function nativeOwnerIdentity(owner: OrderOwner | null | undefined): string | undefined {
  if (!owner) return;
  if (owner.nativeScopeKind !== undefined || owner.nativeScopeKey !== undefined) {
    if (owner.accountId !== undefined || owner.nativeScopeKind !== "credential-v1" ||
        typeof owner.nativeScopeKey !== "string" || !/^[a-f0-9]{64}$/.test(owner.nativeScopeKey)) {
      throw new Error("Invalid native order-owner scope");
    }
    return "credential-v1:" + owner.nativeScopeKey;
  }
  if (owner.accountId !== undefined) {
    if (!isCanonicalUuid(owner.accountId)) throw new Error("Invalid native order-owner account");
    return "physical:" + owner.accountId;
  }
  if (owner.nativeClientOrderId !== undefined) throw new Error("Native order owner has no scope");
}

export interface OrderOwnerIds {
  clientOrderId?: string;
  orderId?: string;
  clientAlgoId?: string;
  algoId?: string;
  exchangeOrderId?: string;
}

// Account/route identity is only for order attribution, never for financial
// eligibility. Store the digest, not the credential selector.
export function usesScopedBrokerAliases(source: string): boolean {
  return source === "binance_trading" || source === "dhan_trading";
}

export function brokerOrderOwnerRoute(source: string, userId: string | undefined,
  environment: string, market: string, account: unknown): string | undefined {
  if (!usesScopedBrokerAliases(source) || !userId || typeof account !== "string" || !account.trim()) return;
  if (source === "binance_trading" && (!["live", "testnet"].includes(environment) || !["spot", "futures"].includes(market))) return;
  if (source === "dhan_trading" && (!["live", "sandbox"].includes(environment) || market !== "orders")) return;
  return createHash("sha256").update(JSON.stringify([source, userId, environment, market, account.trim()])).digest("hex");
}

type OwnerLookupContext = { userId?: string; workflowId?: string; routeKey?: string; symbol?: string };

function aliasKey(source: string, kind: keyof OrderOwnerIds, id: string, routeKey?: string, symbol?: string): string | undefined {
  if (!usesScopedBrokerAliases(source) || kind === "clientOrderId" || kind === "clientAlgoId") {
    return `${PREFIX}:${source}:${kind}:${id}`;
  }
  if (!routeKey || !/^[a-f0-9]{64}$/.test(routeKey)) return;
  const instrument = source === "binance_trading" ? symbol?.trim().toUpperCase() : "";
  if (source === "binance_trading" && (!instrument || !/^[A-Z0-9_]{1,32}$/.test(instrument))) return;
  return `${PREFIX}:${source}:route:${routeKey}:${instrument}:${kind}:${id}`;
}

function scopedOwner(owners: OrderOwner[], source: string, context: OwnerLookupContext): OrderOwner | null {
  if (!context.userId || !owners.length) return null;
  const first = owners[0];
  if (owners.some(owner => owner.userId !== context.userId || owner.source !== source ||
      (context.routeKey && owner.routeKey && owner.routeKey !== context.routeKey) ||
      (context.workflowId && owner.workflowId !== context.workflowId) ||
      (source === "binance_trading" && context.symbol && owner.symbol &&
        owner.symbol.trim().toUpperCase() !== context.symbol.trim().toUpperCase()) ||
      owner.workflowId !== first.workflowId || owner.nodeId !== first.nodeId ||
      owner.runId !== first.runId || owner.reportingExecutionId !== first.reportingExecutionId ||
      (owner.routeKey && first.routeKey && owner.routeKey !== first.routeKey))) {
    throw new Error("Conflicting broker order-owner aliases");
  }
  return first;
}

export class OrderOwnerRegistry {
  static key(source: string, idType: keyof OrderOwnerIds, id: string): string {
    return `${PREFIX}:${source}:${idType}:${id}`;
  }

  static async saveOwner(input: OrderOwner & OrderOwnerIds, redis = getRedisQueue()): Promise<void> {
    const owner: OrderOwner = {
      userId: input.userId,
      workflowId: input.workflowId,
      nodeId: input.nodeId,
      runId: input.runId,
      reportingExecutionId: input.reportingExecutionId,
      accountId: input.accountId,
      nativeScopeKind: input.nativeScopeKind,
      nativeScopeKey: input.nativeScopeKey,
      environment: input.environment,
      routeKey: input.routeKey,
      nativeClientOrderId: input.nativeClientOrderId,
      source: input.source,
      symbol: input.symbol,
      createdAt: input.createdAt || new Date().toISOString(),
    };
    nativeOwnerIdentity(owner);
    const payload = JSON.stringify(owner);
    const ids: OrderOwnerIds = {
      clientOrderId: input.clientOrderId,
      orderId: input.orderId,
      clientAlgoId: input.clientAlgoId,
      algoId: input.algoId,
      exchangeOrderId: input.exchangeOrderId,
    };
    const keys = ORDER_OWNER_ID_KEYS.flatMap(key => {
      const id = ids[key]?.trim();
      const alias = id && aliasKey(input.source, key, id, input.routeKey, input.symbol);
      return alias ? [alias] : [];
    });
    if (!keys.length) return;
    const written = await redis.eval(`
      local owner = cjson.decode(ARGV[1])
      local fields = {'userId', 'workflowId', 'nodeId', 'runId', 'reportingExecutionId', 'source'}
      local function validNative(value)
        if value.nativeScopeKind or value.nativeScopeKey then
          return value.nativeScopeKind == 'credential-v1' and not value.accountId and
            type(value.nativeScopeKey) == 'string' and #value.nativeScopeKey == 64 and not value.nativeScopeKey:find('[^0-9a-f]')
        end
        return value.accountId or not value.nativeClientOrderId
      end
      for _, key in ipairs(KEYS) do
        local value = redis.call('GET', key)
        if value then
          local existing = cjson.decode(value)
          if not validNative(existing) or (owner.accountId and existing.nativeScopeKind) or
            (owner.nativeScopeKind and existing.accountId) then return 0 end
          for _, field in ipairs(fields) do
            if existing[field] ~= owner[field] then return 0 end
          end
          for _, field in ipairs({'accountId', 'nativeScopeKind', 'nativeScopeKey', 'environment', 'nativeClientOrderId', 'routeKey'}) do
            if existing[field] and owner[field] and existing[field] ~= owner[field] then return 0 end
            owner[field] = owner[field] or existing[field]
          end
        end
      end
      local confirmed = cjson.encode(owner)
      for _, key in ipairs(KEYS) do redis.call('SETEX', key, ARGV[2], confirmed) end
      return 1
    `, keys.length, ...keys, payload, TTL_SECONDS);
    if (written !== 1) throw new Error("Order-owner aliases could not be confirmed");
  }

  static async deleteOwnerIds(
    source: string,
    ids: OrderOwnerIds,
  ): Promise<number> {
    const redis = getRedisQueue();
    const keys = ORDER_OWNER_ID_KEYS.map(
      (k) => [k, String(ids[k] || "").trim()] as const,
    )
      .filter(([, v]) => v)
      .map(([k, v]) => this.key(source, k, v));
    if (keys.length === 0) return 0;
    return redis.del(...keys);
  }

  static async findOwner(
    source: string,
    ids: OrderOwnerIds,
    context: OwnerLookupContext = {},
  ): Promise<OrderOwner | null> {
    const redis = getRedisQueue();
    const keys = ORDER_OWNER_ID_KEYS.map(
      (k) => [k, String(ids[k] || "").trim()] as const,
    )
      .filter(([, v]) => v)
      .flatMap(([k, v]) => {
        const key = aliasKey(source, k, v, context.routeKey, context.symbol);
        return key ? [key] : [];
      });
    if (keys.length === 0) return null;
    const hits = await redis.mget(...keys);
    const owners = hits.flatMap(value => value ? [JSON.parse(value) as OrderOwner] : []);
    if (usesScopedBrokerAliases(source)) return scopedOwner(owners, source, context);
    const native = owners.find(owner => nativeOwnerIdentity(owner));
    const identity = nativeOwnerIdentity(native);
    if (native && (native.source !== source || (ids.clientOrderId && native.nativeClientOrderId && ids.clientOrderId !== native.nativeClientOrderId) ||
        owners.some(owner => owner.source !== native.source || owner.userId !== native.userId || owner.workflowId !== native.workflowId ||
        owner.runId !== native.runId || owner.reportingExecutionId !== native.reportingExecutionId ||
        owner.nodeId !== native.nodeId || (nativeOwnerIdentity(owner) ?? identity) !== identity ||
        (owner.environment && owner.environment !== native.environment) ||
        (owner.nativeClientOrderId && owner.nativeClientOrderId !== native.nativeClientOrderId)))) {
      throw new Error("Conflicting native order-owner aliases");
    }
    return native ?? owners[0] ?? null;
  }

  static async cleanupByWorkflow(workflowId: string): Promise<number> {
    const redis = getRedisQueue();
    let cursor = "0";
    let cleaned = 0;

    do {
      const [nextCursor, keys] = await redis.scan(
        cursor,
        "MATCH",
        `${PREFIX}:*`,
        "COUNT",
        200,
      );
      cursor = nextCursor;

      if (keys.length === 0) {
        continue;
      }

      const values = await redis.mget(...keys);
      const keysToDelete = keys.filter((key, index) => {
        const value = values[index];
        if (!value) {
          return false;
        }

        try {
          const owner = JSON.parse(value) as OrderOwner;
          return owner.workflowId === workflowId;
        } catch {
          return false;
        }
      });

      if (keysToDelete.length > 0) {
        await redis.del(...keysToDelete);
        cleaned += keysToDelete.length;
      }
    } while (cursor !== "0");

    return cleaned;
  }
}
