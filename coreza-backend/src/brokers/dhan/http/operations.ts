import { BrokerOperation } from "../../types";
import { resolveDhanEnvironment } from "../environment";
import { agreesWithDhanCorrelationId, extractDhanOrderOwnerIds } from "../orderOwnerExtract";
import {
  fetchDhanCandles,
  buildDhanModifyOrder,
  buildDhanPlaceOrder,
} from "../helpers";

function getOrderPath(input: any): string {
  const { orderId } = extractDhanOrderOwnerIds({ orderId: input.orderId });
  if (!orderId || orderId === "." || orderId === "..") {
    throw new Error("orderId is required for this Dhan order operation");
  }

  return `/orders/${encodeURIComponent(orderId)}`;
}

export const dhanOperations: Record<string, BrokerOperation> = {
  get_account: {
    method: "get",
    path: "/fundlimit",
  },
  get_positions: {
    method: "get",
    path: "/positions",
  },
  get_holdings: {
    method: "get",
    path: "/holdings",
  },
  get_orders: {
    method: "get",
    path: "/orders",
  },
  get_trades: {
    method: "get",
    path: "/trades",
  },
  get_order_by_id: {
    method: "get",
    path: (input: any) => getOrderPath(input),
    validateResponse: (data, input) => {
      const detail = Array.isArray(data) && data.length === 1 ? data[0] : data;
      const expected = extractDhanOrderOwnerIds({ orderId: input.orderId }).orderId;
      const found = extractDhanOrderOwnerIds(detail).orderId;
      if (!expected || found !== expected) throw new Error("Dhan order lookup returned a different identity");
    },
  },
  get_order_by_correlation_id: {
    method: "get",
    path: (input, creds) => {
      if (typeof creds?.environment !== "string" || creds.environment.toLowerCase() !== "live" ||
          resolveDhanEnvironment(creds) !== "live" ||
          (input.environment !== undefined && input.environment !== "live")) {
        throw new Error("Dhan correlation lookup requires explicit live credentials");
      }
      const correlationId: unknown = input.correlationId;
      if (typeof correlationId !== "string" || !/^[A-Za-z0-9_-]{1,25}$/.test(correlationId)) {
        throw new Error("A valid Dhan correlationId is required");
      }
      return `/orders/external/${encodeURIComponent(correlationId)}`;
    },
    validateResponse: (data, input) => {
      const { orderId, clientOrderId } = extractDhanOrderOwnerIds(data);
      if (!orderId || !clientOrderId || clientOrderId !== input.correlationId || !agreesWithDhanCorrelationId(data, clientOrderId)) {
        throw new Error("Dhan correlation lookup returned a different identity");
      }
    },
  },
  place_order: {
    method: "post",
    path: "/orders",
    makeBody: (input: any, creds: any) => buildDhanPlaceOrder(input, creds),
  },
  modify_order: {
    method: "put",
    path: (input: any) => getOrderPath(input),
    makeBody: (input: any, creds: any) => buildDhanModifyOrder(input, creds),
  },
  cancel_order: {
    method: "delete",
    path: (input: any) => getOrderPath(input),
  },
  get_candle: {
    method: "post",
    path: "/charts/intraday",
    execute: fetchDhanCandles,
  },
};
