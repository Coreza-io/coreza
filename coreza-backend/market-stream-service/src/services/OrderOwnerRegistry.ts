import { createHash } from "node:crypto";
import { getRedisQueue } from "../config/redis";

const PREFIX = "orderowner";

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

// Mirrors the independently packaged backend's native-owner discriminator.
function nativeIdentity(owner: OrderOwner): string | undefined {
  if (owner.nativeScopeKind !== undefined || owner.nativeScopeKey !== undefined) {
    if (owner.accountId !== undefined || owner.nativeScopeKind !== "credential-v1" ||
        typeof owner.nativeScopeKey !== "string" || !/^[a-f0-9]{64}$/.test(owner.nativeScopeKey)) {
      throw new Error("Invalid native order-owner scope");
    }
    return "credential-v1:" + owner.nativeScopeKey;
  }
  if (owner.accountId !== undefined) {
    if (typeof owner.accountId !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(owner.accountId)) {
      throw new Error("Invalid native order-owner account");
    }
    return "physical:" + owner.accountId;
  }
  if (owner.nativeClientOrderId !== undefined) throw new Error("Native order owner has no scope");
}

export interface OrderOwnerIds {
  clientOrderId?: string;
  orderId?: string;
  clientAlgoId?: string;
  algoId?: string;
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

  static async findOwner(
    source: string,
    ids: OrderOwnerIds,
    context: OwnerLookupContext = {},
  ): Promise<OrderOwner | null> {
    const redis = getRedisQueue();
    const keys = (
      ["clientOrderId", "orderId", "clientAlgoId", "algoId"] as const
    )
      .map((k) => [k, String(ids[k] || "").trim()] as const)
      .filter(([, v]) => v.length > 0)
      .flatMap(([k, v]) => {
        const key = aliasKey(source, k, v, context.routeKey, context.symbol);
        return key ? [key] : [];
      });
    if (keys.length === 0) return null;
    const result = await redis.mget(...keys);
    const owners = result.flatMap(value => value ? [JSON.parse(value) as OrderOwner] : []);
    if (usesScopedBrokerAliases(source)) return scopedOwner(owners, source, context);
    const native = owners.find(owner => nativeIdentity(owner));
    if (!native) return owners[0] ?? null;
    const identity = nativeIdentity(native);
    if (native.source !== source || (ids.clientOrderId && native.nativeClientOrderId && ids.clientOrderId !== native.nativeClientOrderId) ||
        owners.some(owner => owner.source !== native.source || owner.userId !== native.userId || owner.workflowId !== native.workflowId ||
          owner.nodeId !== native.nodeId || owner.runId !== native.runId || owner.reportingExecutionId !== native.reportingExecutionId ||
          (nativeIdentity(owner) ?? identity) !== identity || (owner.environment && owner.environment !== native.environment) ||
          (owner.nativeClientOrderId && owner.nativeClientOrderId !== native.nativeClientOrderId))) {
      throw new Error("Conflicting native order-owner aliases");
    }
    return native;
  }

  static deriveCandidateIds(event: {
    clientOrderId?: string;
    orderId?: string;
    clientAlgoId?: string;
    algoId?: string;
    rawOrderData?: Record<string, any>;
  }): OrderOwnerIds {
    return {
      clientOrderId: event.clientOrderId,
      orderId: event.orderId,
      clientAlgoId: event.clientAlgoId,
      algoId: event.algoId,
    };
  }
}
