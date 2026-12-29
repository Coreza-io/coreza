import { getBrokerConfig, type BrokerOperation } from "../brokers";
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
  return broker === "alpaca" && (operation === "place_order" || operation === "cancel_order");
}

export function brokerAuthorityUnavailable(broker: string, operation: string): string {
  const prefix = `Managed streaming cannot authorize ${broker}.${operation}`;
  if (broker === "alpaca" && operation === "close_position") {
    return prefix + ". The close endpoint cannot bind a client order ID to the liquidation request.";
  }
  if (broker === "alpaca" && (operation === "cancel_orders" || operation === "cancel_all_orders")) {
    return prefix + ". Bulk cancellation has no verified pre-dispatch target set.";
  }
  return prefix + ". Native account, attempt and recovery authorization is unavailable.";
}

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
        if (getFieldValueMode(values, "environment") === "fixed" && values.environment !== "paper" && values.environment !== "live") {
          throw createError("Native Alpaca order nodes require an explicit paper or live environment.", 409);
        }
        const fixed = (key: string) => values[key] !== undefined && getFieldValueMode(values, key) === "fixed";
        const assetKey = values.assetType == null ? "asset_type" : "assetType";
        if (operation === "place_order" && ((getFieldValueMode(values, "type") === "fixed" && values.type !== "limit") ||
            (fixed("side") && values.side !== "buy" && values.side !== "sell") ||
            (fixed("time_in_force") && values.time_in_force !== "day" && values.time_in_force !== "gtc") ||
            (fixed(assetKey) && values[assetKey] === "crypto") ||
            (fixed("extended_hours") && (values.extended_hours === true || values.extended_hours === "true")) ||
            (fixed("notional") && values.notional != null && values.notional !== ""))) {
          throw createError("Native Alpaca supports DAY or GTC limit orders for whole shares of US equities during regular hours.", 409);
        }
        native = "required";
      }
    } else if (category === "Broker" && (node.subCategory ?? name ?? "").toLowerCase() === "alpaca") {
      // A reachable dynamic Alpaca tool can resolve to place_order.
      if (native === "none") native = "optional";
    }
    if (category === "Portfolio" && values.mode === "broker" && operation === "cancel_order" &&
        getFieldValueMode(values, "mode") === "fixed" && getFieldValueMode(values, "operation") === "fixed") {
      if (getFieldValueMode(values, "broker") === "fixed" && values.broker !== "alpaca") {
        throw createError("Managed Portfolio cancellation requires a retained native Alpaca order.", 409);
      }
      if (getFieldValueMode(values, "environment") === "fixed" && values.environment !== "paper" && values.environment !== "live") {
        throw createError("Managed Portfolio cancellation requires an explicit Alpaca paper or live environment.", 409);
      }
      if (getFieldValueMode(values, "credential_id") === "fixed" &&
          (typeof values.credential_id !== "string" || !values.credential_id.trim())) {
        throw createError("Managed Portfolio cancellation requires a saved Alpaca credential.", 409);
      }
      native = "required";
    } else if (category === "Portfolio" && native === "none" &&
        (getFieldValueMode(values, "operation") === "expression" || getFieldValueMode(values, "mode") === "expression")) {
      native = "optional";
    }
    if (category === "HttpRequest" || (tool && name === "HttpRequest" && values.credential_id)) {
      throw createError("Managed streaming requires a registered adapter for external requests.", 409);
    }
    if (!tool) for (const next of outgoing.get(id) ?? []) pending.push({ id: next, tool: false });
    if (category === "AIAgent") for (const next of tools.get(id) ?? []) pending.push({ id: next, tool: true });
  }
  return native;
}
