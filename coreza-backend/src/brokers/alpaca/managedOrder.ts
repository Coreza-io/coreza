import axios from "axios";
import { resultFailure, resultState, resultSuccess } from "../../contracts/nodeResult";
import type { NodeExecutionContext } from "../../engine/types";
import { isCanonicalUuid } from "../../live/eventIdentity";
import { rejectUnverifiedFinancialEffect, type LiveFinancialFence } from "../../live/financialFence";
import { orderAmount } from "../../live/orderIdentity";
import type { NativeAlpacaBody, NativeAlpacaObservation } from "../../live/redis/nativeFinancialAuthority";
import { decimal } from "../../portfolio/decimal";
import { OrderOwnerRegistry } from "../../services/OrderOwnerRegistry";
import CredentialManager from "../../utils/credentialManager";
import { alpacaConfig } from "./http/config";
import { validateAlpacaSubmission } from "./http/operations";
import { alpacaTradingBaseUrl } from "./helpers";

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid provider response");
  return value as Record<string, unknown>;
}

const amount = (value: unknown) => orderAmount(typeof value === "number" ? String(value) : value, true);
const terminal = new Set(["filled", "canceled", "expired", "rejected"]);

export function readManagedAlpacaObservation(data: unknown, body: NativeAlpacaBody): NativeAlpacaObservation {
  const rejected = validateAlpacaSubmission(data, {}, body) === "confirmed_rejection";
  const raw = record(data);
  if (!isCanonicalUuid(raw.id) || typeof raw.status !== "string") throw new Error("Unconfirmed Alpaca receipt");
  const filledQuantity = amount(raw.filled_qty);
  const averagePrice = decimal(filledQuantity).compare("0") > 0 ? orderAmount(String(raw.filled_avg_price)) : null;
  if (decimal(filledQuantity).compare(body.qty) > 0 ||
      (raw.status === "filled" && decimal(filledQuantity).compare(body.qty) !== 0) ||
      (raw.status === "rejected" && !rejected)) throw new Error("Unconfirmed Alpaca fill totals");
  return { orderId: raw.id, status: raw.status, filledQuantity, averagePrice, terminal: terminal.has(raw.status) };
}

export async function executeManagedAlpacaOrder(
  nodeId: string, input: Record<string, unknown>, credentialName: string,
  context: NodeExecutionContext, fence: LiveFinancialFence,
) {
  const { environment } = input;
  if (!fence.native || (environment !== "paper" && environment !== "live")) {
    return rejectUnverifiedFinancialEffect(fence, nodeId, "Native Alpaca requires the verified Redis target and explicit paper or live mode");
  }
  const mode: "paper" | "live" = environment;
  let dispatchEntered = false;
  try {
    if (input.type !== "limit" || (input.side !== "buy" && input.side !== "sell") ||
        (input.time_in_force !== "day" && input.time_in_force !== "gtc") ||
        (input.assetType ?? input.asset_type) === "crypto" || input.extended_hours === true || input.extended_hours === "true" ||
        (input.notional != null && input.notional !== "")) {
      return rejectUnverifiedFinancialEffect(fence, nodeId, "Native Alpaca supports DAY or GTC equity limit orders in whole shares");
    }
    const order = alpacaConfig.operations.place_order;
    const params = { ...input, _idempotencyKey: undefined };
    const normalized = record(await order.makeBody?.(params));
    const symbol = typeof normalized.symbol === "string" ? normalized.symbol.toUpperCase() : "";
    const qty = amount(normalized.qty);
    const price = orderAmount(normalized.limit_price);
    const priceDecimals = price.split(".")[1]?.length ?? 0;
    if (priceDecimals > (decimal(price).compare("1") < 0 ? 4 : 2)) {
      return rejectUnverifiedFinancialEffect(fence, nodeId, "Native Alpaca limit price exceeds the allowed decimal precision");
    }
    if (!/^[A-Z][A-Z0-9.]{0,14}$/.test(symbol) || !/^[1-9][0-9]{0,8}$/.test(qty)) {
      return rejectUnverifiedFinancialEffect(fence, nodeId, "Native Alpaca order requires a US equity symbol and whole shares");
    }
    const { credentials, version } = await CredentialManager.getCredentials(
      context.userId, "alpaca", credentialName, { requireVersion: true },
    );
    if (!credentials || !version) {
      return rejectUnverifiedFinancialEffect(fence, nodeId, "Native Alpaca credential is unavailable");
    }
    const verifyCredential = () => CredentialManager.matchesCredentialVersion(context.userId, "alpaca", credentialName, version);
    const base = alpacaTradingBaseUrl(mode);
    const headers = await alpacaConfig.makeAuthHeaders(credentials.client_json);
    const request = axios.create({ baseURL: base, headers, maxRedirects: 0, timeout: 10000, signal: context.abortSignal });
    const readAccount = async () => {
      const { data } = await request.get<unknown>("/v2/account");
      const raw = record(data);
      if (!isCanonicalUuid(raw.id) || raw.status !== "ACTIVE" || raw.trading_blocked !== false || raw.account_blocked !== false) {
        throw new Error("Authenticated Alpaca account is unavailable for trading");
      }
      const account = { broker: "alpaca", environment: mode, accountId: raw.id } as const;
      return { account, raw };
    };
    const { account } = await readAccount();
    const { data: assetData } = await request.get<unknown>(`/v2/assets/${encodeURIComponent(symbol)}`);
    const asset = record(assetData);
    if (asset.symbol !== symbol || (asset.class ?? asset.asset_class) !== "us_equity" ||
        asset.status !== "active" || asset.tradable !== true) throw new Error("Unsupported native Alpaca asset");

    const validate = (data: unknown, body: NativeAlpacaBody) => ({
      observation: readManagedAlpacaObservation(data, body),
      data: order.transformResult ? order.transformResult(data, params) : data,
    });
    const result = await fence.native.submit(nodeId, {
      account, credential: version,
      body: { symbol, qty, limit_price: price, side: input.side, type: "limit", time_in_force: input.time_in_force },
      verifyCredential,
      balance: async () => {
        const latest = await readAccount();
        if (latest.account.accountId !== account.accountId) throw new Error("Alpaca account changed");
        if (input.side === "buy") {
          const cash = amount(latest.raw.cash), buyingPower = amount(latest.raw.buying_power);
          return { account: latest.account, available: decimal(cash).compare(buyingPower) < 0 ? cash : buyingPower };
        }
        const position = record((await request.get<unknown>(`/v2/positions/${encodeURIComponent(symbol)}`)).data);
        if (position.symbol !== symbol || position.side !== "long") throw new Error("Alpaca sell requires a verified long position");
        return { account: latest.account, available: amount(position.qty_available) };
      },
      registerOwner: (clientOrderId, orderId) => OrderOwnerRegistry.saveOwner({
        source: "alpaca_trading", userId: context.userId, workflowId: context.workflowId, nodeId,
        runId: context.runId, reportingExecutionId: context.reportingExecutionId ?? context.executionId,
        symbol, createdAt: new Date().toISOString(), clientOrderId, ...(orderId && { orderId }),
      }),
      submit: async body => {
        dispatchEntered = true;
        if (order.method !== "post" || order.path !== "/v2/orders") throw new Error("Alpaca order route changed");
        return validate((await request.post<unknown>(order.path, body)).data, body);
      },
      lookup: async body => {
        const lookup = alpacaConfig.operations.get_order;
        const lookupParams = { environment, client_order_id: body.client_order_id };
        if (lookup.method !== "get" || typeof lookup.path !== "function") throw new Error("Alpaca lookup unavailable");
        const path = lookup.path(lookupParams);
        if (path !== "/v2/orders:by_client_order_id") throw new Error("Alpaca lookup route changed");
        return validate((await request.get<unknown>(path, { params: lookup.makeParams?.(lookupParams) })).data, body);
      },
    });
    if (result.kind === "busy" || result.kind === "insufficient") {
      return resultState("skipped", { reason: result.kind === "busy" ? "NATIVE_ORDER_OPEN" : "NATIVE_INSUFFICIENT_FUNDS" });
    }
    if (result.kind === "unknown") {
      const message = "Alpaca order disposition requires reconciliation";
      fence.block({ code: "ORDER_STATUS_UNKNOWN", nodeId, message, phase: "execute", retryable: false });
      return resultFailure(message, { data: { clientOrderId: result.clientId }, details: { code: "ORDER_STATUS_UNKNOWN" } });
    }
    if (result.observation.status === "rejected") {
      return resultFailure("Alpaca rejected the order without a fill", {
        data: { clientOrderId: result.clientId, orderId: result.observation.orderId },
        details: { code: "ORDER_REJECTED", recoverable: false },
      });
    }
    return resultSuccess(result.data);
  } catch {
    if (!dispatchEntered) return rejectUnverifiedFinancialEffect(fence, nodeId, "Native Alpaca order preconditions could not be verified");
    const message = "Alpaca order disposition requires reconciliation";
    fence.block({ code: "ORDER_STATUS_UNKNOWN", nodeId, message, phase: "execute", retryable: false });
    return resultFailure(message, { details: { code: "ORDER_STATUS_UNKNOWN" } });
  }
}
