import { getRedisQueue } from "../config/redis";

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
  source: string;
  symbol?: string;
  createdAt: string;
}

export interface OrderOwnerIds {
  clientOrderId?: string;
  orderId?: string;
  clientAlgoId?: string;
  algoId?: string;
  exchangeOrderId?: string;
}

export class OrderOwnerRegistry {
  static key(source: string, idType: keyof OrderOwnerIds, id: string): string {
    return `${PREFIX}:${source}:${idType}:${id}`;
  }

  static async saveOwner(input: OrderOwner & OrderOwnerIds): Promise<void> {
    const redis = getRedisQueue();
    const owner: OrderOwner = {
      userId: input.userId,
      workflowId: input.workflowId,
      nodeId: input.nodeId,
      runId: input.runId,
      reportingExecutionId: input.reportingExecutionId,
      source: input.source,
      symbol: input.symbol,
      createdAt: input.createdAt || new Date().toISOString(),
    };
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
      return id ? [this.key(input.source, key, id)] : [];
    });
    if (!keys.length) return;
    const written = await redis.eval(`
      local owner = cjson.decode(ARGV[1])
      local fields = {'userId', 'workflowId', 'nodeId', 'runId', 'reportingExecutionId', 'source'}
      for _, key in ipairs(KEYS) do
        local value = redis.call('GET', key)
        if value then
          local existing = cjson.decode(value)
          for _, field in ipairs(fields) do
            if existing[field] ~= owner[field] then return 0 end
          end
        end
      end
      for _, key in ipairs(KEYS) do redis.call('SETEX', key, ARGV[2], ARGV[1]) end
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
  ): Promise<OrderOwner | null> {
    const redis = getRedisQueue();
    const keys = ORDER_OWNER_ID_KEYS.map(
      (k) => [k, String(ids[k] || "").trim()] as const,
    )
      .filter(([, v]) => v)
      .map(([k, v]) => this.key(source, k, v));
    if (keys.length === 0) return null;
    const hits = await redis.mget(...keys);
    const first = hits.find(Boolean);
    return first ? (JSON.parse(first) as OrderOwner) : null;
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
