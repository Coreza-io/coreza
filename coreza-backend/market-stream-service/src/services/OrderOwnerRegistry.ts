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

export class OrderOwnerRegistry {
  static key(source: string, idType: keyof OrderOwnerIds, id: string): string {
    return `${PREFIX}:${source}:${idType}:${id}`;
  }

  static async findOwner(
    source: string,
    ids: OrderOwnerIds,
  ): Promise<OrderOwner | null> {
    const redis = getRedisQueue();
    const keys = (
      ["clientOrderId", "orderId", "clientAlgoId", "algoId"] as const
    )
      .map((k) => [k, String(ids[k] || "").trim()] as const)
      .filter(([, v]) => v.length > 0)
      .map(([k, v]) => this.key(source, k, v));
    if (keys.length === 0) return null;
    const result = await redis.mget(...keys);
    const owners = result.flatMap(value => value ? [JSON.parse(value) as OrderOwner] : []);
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
