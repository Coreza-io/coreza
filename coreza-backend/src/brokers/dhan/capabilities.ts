import { BrokerCapabilities } from "../capabilities";
import { lookupSecurityId } from "./scripMaster";
import { extractDhanOrderOwnerIds } from "./orderOwnerExtract";

function toRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : undefined;
}

export const dhanCapabilities: BrokerCapabilities = {
  id: "dhan",
  displayName: "Dhan",

  nodeNames: {
    data: "Dhan",
    trade: "DhanTrade",
    subscribe: "DhanSubscribe",
    streamData: "DhanStreamData",
  },

  streaming: {
    sourceId: "dhan_stream",
    tradingSourceId: "dhan_trading",
    tradingStreams: ["order_alert"],
  },

  prepareSubscriptionSymbols: async (symbols, { exchange }) => {
    const segment = exchange || "NSE_EQ";
    const resolved: string[] = [];
    for (const symbol of symbols) {
      if (symbol === "*" || /^\d+$/.test(symbol)) {
        resolved.push(symbol);
        continue;
      }
      const securityId = await lookupSecurityId(symbol, segment);
      if (!securityId) throw new Error(`Security ID not found for symbol="${symbol}" segment="${segment}"`);
      resolved.push(`${symbol}:${securityId}`);
    }
    return resolved;
  },

  streamParser: {
    separator: "@",
    symbolFirst: true,
  },

  credentialValidation: {
    requiredFields: [
      { key: "client_id", label: "Dhan client ID" },
      { key: "api_key", label: "Dhan access token" },
    ],
  },

  orderOwnerExtract: extractDhanOrderOwnerIds,

  placeOrderEnrichment: {
    operation: "get_order_by_id",
    getOrderId: (data: unknown) => extractDhanOrderOwnerIds(data).orderId,
    merge: (placeData: unknown, detail: unknown) => {
      const placeRecord = toRecord(placeData);
      const detailRecord = toRecord(Array.isArray(detail) ? detail[0] : detail);
      const placed = extractDhanOrderOwnerIds(placeRecord);
      const found = extractDhanOrderOwnerIds(detailRecord);
      if (!placed.orderId || found.orderId !== placed.orderId ||
          (placed.clientOrderId && found.clientOrderId && found.clientOrderId !== placed.clientOrderId) ||
          (placed.exchangeOrderId && found.exchangeOrderId && found.exchangeOrderId !== placed.exchangeOrderId)) {
        return placeData;
      }
      if (!placeRecord || !detailRecord) return placeData;
      // Later details may omit aliases. Preserve verified evidence rather than
      // letting a blank field erase it before the next poll.
      return {
        ...placeRecord, ...detailRecord,
        orderId: placed.orderId,
        ...(placed.clientOrderId || found.clientOrderId
          ? { correlationId: placed.clientOrderId ?? found.clientOrderId } : {}),
        ...(placed.exchangeOrderId || found.exchangeOrderId
          ? { exchangeOrderId: placed.exchangeOrderId ?? found.exchangeOrderId } : {}),
      };
    },
    pollAttempts: 3,
    pollDelayMs: 400,
  },

  tradingRoutingKey: () => "order_alert",

  supportsAlgoOrders: false,

  assetTypes: ["equity"],

  toolDescriptions: {
    data: "Fetch market data from Dhan for Indian markets.",
    trade: "Execute equity trades on Dhan with basic order operations.",
  },
};
