import { getBrokerConfig, type BrokerOperation } from "../brokers";
import { alpacaManagedOrderTypes } from "../brokers/alpaca/http/operations";
import { buildExecutorCategoryMap } from "../brokers/capabilities";
import { createError } from "../middleware/errorHandler";
import { resolveCategory } from "../nodes/categoryMap";
import type { WorkflowEdge, WorkflowNode } from "../nodes/types";
import { getFieldValueMode } from "../utils/fieldValueModes";

export function isNonFinancialBrokerWrite(broker: string, operation: string): boolean {
  return (operation === "get_candle" && (broker === "dhan" || broker === "hyperliquid")) ||
    (broker === "binance" && ["start_user_data_stream", "keepalive_user_data_stream", "close_user_data_stream"].includes(operation));
}

export function brokerOperationMayTrade(broker: string, operation: string, adapter: BrokerOperation): boolean {
  return !isNonFinancialBrokerWrite(broker, operation) && (adapter.method !== "get" || adapter.execute !== undefined);
}

export function supportsNativeBrokerOperation(broker: string, operation: string): boolean {
  return (broker === "alpaca" || broker === "binance" || broker === "dhan") &&
    (operation === "place_order" || operation === "cancel_order" ||
      (broker !== "dhan" && operation === "close_position"));
}

export function brokerAuthorityUnavailable(broker: string, operation: string): string {
  const prefix = `Managed streaming cannot authorize ${broker}.${operation}`;
  if (broker === "alpaca" && (operation === "cancel_orders" || operation === "cancel_all_orders")) {
    return prefix + ". Bulk cancellation has no verified pre-dispatch target set.";
  }
  return prefix + ". Native account, attempt and recovery authorization is unavailable.";
}

export const portfolioCancellationUnavailable =
  "Use the Broker node to cancel the order, then send the verified broker order update to Portfolio sync_order_event.";

export type NativeFinancialCapability = "none" | "optional" | "required";

export function assertManagedFinancialCapabilities(
  nodes: readonly WorkflowNode[], edges: readonly WorkflowEdge[], triggerId: string,
): NativeFinancialCapability {
  let native: NativeFinancialCapability = "none";
  const byId = new Map(nodes.map(node => [node.id, node]));
  const outgoing = new Map<string, string[]>();
  const tools = new Map<string, string[]>();
  for (const edge of edges) {
    const index = edge.targetHandle === "tool" ? tools : outgoing;
    const key = edge.targetHandle === "tool" ? edge.target : edge.source;
    const next = edge.targetHandle === "tool" ? edge.source : edge.target;
    const entries = index.get(key);
    if (entries) entries.push(next);
    else index.set(key, [next]);
  }

  const checked = new Set<string>([`workflow:${triggerId}`]);
  const pending = (outgoing.get(triggerId) ?? []).map(id => ({ id, tool: false }));
  const brokerTools = buildExecutorCategoryMap();
  for (const { id, tool } of pending) {
    const key = `${tool ? "tool" : "workflow"}:${id}`;
    const node = byId.get(id);
    if (!node || checked.has(key) || (!tool && node.node_type === "sub")) continue;
    checked.add(key);
    const directCategory = resolveCategory(node);
    const delegated = tool || directCategory === "Tool";
    const name = delegated ? node.name?.replace(/Tool$/, "") : node.name;
    const category = (delegated && name ? brokerTools[name] : undefined) ?? directCategory;
    const values = node.values ?? {};
    const operation: unknown = values.operation;
    if (category === "Broker" && typeof operation === "string" && getFieldValueMode(values, "operation") === "fixed") {
      const broker = (node.subCategory ?? name ?? "").toLowerCase();
      const adapter = getBrokerConfig(broker)?.operations[operation];
      if (adapter && brokerOperationMayTrade(broker, operation, adapter)) {
        if (!supportsNativeBrokerOperation(broker, operation)) throw createError(brokerAuthorityUnavailable(broker, operation), 409);
        if (broker === "alpaca" && getFieldValueMode(values, "environment") === "fixed" && values.environment !== "paper" && values.environment !== "live") {
          throw createError("Native Alpaca order nodes require an explicit paper or live environment.", 409);
        }
        if (broker === "alpaca" && operation === "place_order" && getFieldValueMode(values, "type") === "fixed" &&
            !alpacaManagedOrderTypes.some(type => type === values.type)) {
          throw createError("Order type is unavailable for managed Alpaca placement.", 409);
        }
        if (broker === "binance") {
          const market = values.marketType ?? values.asset_type ?? values.assetType;
          if (getFieldValueMode(values, "environment") === "fixed" && values.environment !== "live" && values.environment !== "testnet")
            throw createError("Native Binance requires an explicit live or testnet environment.", 409);
          if (market === "futures" && (operation === "close_position" ||
              (operation === "place_order" && getFieldValueMode(values, "type") === "fixed" &&
                !["MARKET", "LIMIT"].includes(String(values.type).toUpperCase()))))
            throw createError("Native Binance futures currently supports standard market and limit orders, not conditional algo orders.", 409);
        }
        if (broker === "dhan" && values.environment === "sandbox" && getFieldValueMode(values, "environment") === "fixed")
          throw createError("Native Dhan requires verified live correlation lookup; sandbox is not enabled.", 409);
        native = "required";
      }
    } else if (category === "Broker" && ["alpaca", "binance", "dhan"].includes((node.subCategory ?? name ?? "").toLowerCase())) {
      // A reachable dynamic Alpaca tool can resolve to place_order.
      if (native === "none") native = "optional";
    }
    if (category === "Portfolio" && values.mode === "broker" && operation === "cancel_order" &&
        getFieldValueMode(values, "mode") === "fixed" && getFieldValueMode(values, "operation") === "fixed") {
      throw createError(portfolioCancellationUnavailable, 409);
    }
    if (category === "HttpRequest" || (tool && name === "HttpRequest" && values.credential_id)) {
      throw createError("Managed streaming requires a registered adapter for external requests.", 409);
    }
    if (!tool) for (const next of outgoing.get(id) ?? []) pending.push({ id: next, tool: false });
    if (category === "AIAgent") for (const next of tools.get(id) ?? []) pending.push({ id: next, tool: true });
  }
  return native;
}
