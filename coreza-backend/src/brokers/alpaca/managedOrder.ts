import axios from "axios";
import { resultFailure, resultSuccess } from "../../contracts/nodeResult";
import type { NodeExecutionContext } from "../../engine/types";
import { isCanonicalUuid } from "../../live/eventIdentity";
import { rejectUnverifiedFinancialEffect, type LiveFinancialFence } from "../../live/financialFence";
import { orderAmount } from "../../live/orderIdentity";
import type { NativeAlpacaBody, NativeAlpacaObservation } from "../../live/redis/nativeFinancialAuthority";
import { decimal } from "../../portfolio/decimal";
import CredentialManager from "../../utils/credentialManager";
import { alpacaConfig } from "./http/config";
import { validateAlpacaSubmission } from "./http/operations";
import { alpacaTradingBaseUrl } from "./helpers";

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid provider response");
  return value as Record<string, unknown>;
}

const amount = (value: unknown, allowZero = true) => orderAmount(typeof value === "number" ? String(value) : value, allowZero);
const terminal = new Set(["filled", "canceled", "expired", "rejected"]);

export function readManagedAlpacaObservation(data: unknown, body: NativeAlpacaBody): NativeAlpacaObservation {
  const rejected = validateAlpacaSubmission(data, {}, body) === "confirmed_rejection";
  const raw = record(data);
  if (!isCanonicalUuid(raw.id) || typeof raw.status !== "string" || raw.extended_hours === true ||
      (raw.order_class != null && raw.order_class !== "" && raw.order_class !== "simple") ||
      (raw.legs != null && (!Array.isArray(raw.legs) || raw.legs.length !== 0))) {
    throw new Error("Unconfirmed Alpaca receipt");
  }
  const filledQuantity = amount(raw.filled_qty);
  const filled = decimal(filledQuantity);
  const hasFill = filled.compare("0") > 0;
  const quantityComparison = filled.compare(body.qty);
  const averagePrice = hasFill ? amount(raw.filled_avg_price, false) : null;
  if (quantityComparison > 0 || (raw.status === "filled" && quantityComparison !== 0) ||
      (raw.status === "partially_filled" && (!hasFill || quantityComparison === 0)) ||
      (raw.status === "rejected" && !rejected)) throw new Error("Unconfirmed Alpaca fill totals");
  return { orderId: raw.id, status: raw.status, filledQuantity, averagePrice, terminal: terminal.has(raw.status) };
}

async function managedAlpacaConnection(environment: "paper" | "live", credentialName: string, context: NodeExecutionContext) {
  const { credentials, version } = await CredentialManager.getCredentials(
    context.userId, "alpaca", credentialName, { requireVersion: true },
  );
  if (!credentials || !version) throw new Error("Native Alpaca credential is unavailable");
  const verifyCredential = () => CredentialManager.matchesCredentialVersion(context.userId, "alpaca", credentialName, version);
  const base = alpacaTradingBaseUrl(environment);
  const headers = await alpacaConfig.makeAuthHeaders(credentials.client_json);
  const request = axios.create({ baseURL: base, headers, maxRedirects: 0, timeout: 10000, signal: context.abortSignal });
  const readAccount = async () => {
    const { data } = await request.get<unknown>("/v2/account");
    const raw = record(data);
    if (!isCanonicalUuid(raw.id) || raw.status !== "ACTIVE" || raw.trading_blocked !== false || raw.account_blocked !== false) {
      throw new Error("Authenticated Alpaca account is unavailable for trading");
    }
    const account = { broker: "alpaca", environment, accountId: raw.id } as const;
    return { account, raw };
  };
  const { account } = await readAccount();
  return { account, version, request, verifyCredential, readAccount };
}

export async function executeManagedAlpacaOrder(
  nodeId: string, input: Record<string, unknown>, credentialName: string,
  context: NodeExecutionContext, fence: LiveFinancialFence,
) {
  const { environment } = input;
  if (!fence.native || (environment !== "paper" && environment !== "live")) {
    return rejectUnverifiedFinancialEffect(fence, nodeId, "Native Alpaca requires the verified Redis target and explicit paper or live mode");
  }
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
    const { account, version, request, verifyCredential, readAccount } = await managedAlpacaConnection(environment, credentialName, context);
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
          return { account: latest.account, gross: amount(latest.raw.cash), available: amount(latest.raw.buying_power) };
        }
        const position = record((await request.get<unknown>(`/v2/positions/${encodeURIComponent(symbol)}`)).data);
        if (position.symbol !== symbol || position.side !== "long") throw new Error("Alpaca sell requires a verified long position");
        return { account: latest.account, gross: amount(position.qty), available: amount(position.qty_available) };
      },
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
    if (result.kind === "insufficient") {
      return rejectUnverifiedFinancialEffect(fence, nodeId, "Available Alpaca funds or quantity do not cover this order and retained reservations");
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

export async function executeManagedAlpacaCancel(nodeId: string, input: Record<string, unknown>, credentialName: string,
  context: NodeExecutionContext, fence: LiveFinancialFence,
) {
  const { environment, order_id: orderId } = input;
  if (!fence.native || (environment !== "paper" && environment !== "live") || !isCanonicalUuid(orderId)) {
    return rejectUnverifiedFinancialEffect(fence, nodeId, "Native Alpaca cancellation requires a native order ID and explicit paper or live mode");
  }
  try {
    const { account, version, request, verifyCredential } = await managedAlpacaConnection(environment, credentialName, context);
    const operation = alpacaConfig.operations.cancel_order;
    const lookup = alpacaConfig.operations.get_order;
    const expectedPath = `/v2/orders/${encodeURIComponent(orderId)}`;
    const target = { environment, order_id: orderId };
    if (operation.method !== "delete" || typeof operation.path !== "function" || operation.path(target) !== expectedPath ||
        lookup.method !== "get" || typeof lookup.path !== "function" || lookup.path(target) !== expectedPath) {
      return rejectUnverifiedFinancialEffect(fence, nodeId, "Alpaca cancellation route could not be verified");
    }
    const result = await fence.native.cancel(nodeId, orderId, {
      account, credential: version, verifyCredential,
      cancel: async id => {
        if (id !== orderId) throw new Error("Alpaca cancellation target changed");
        await request.delete(expectedPath);
      },
      lookup: async body => {
        const { data } = await request.get<unknown>(expectedPath);
        return { data, observation: readManagedAlpacaObservation(data, body) };
      },
    });
    if (result.kind === "unknown") {
      const message = "Alpaca cancellation disposition requires reconciliation";
      fence.block({ code: "ORDER_STATUS_UNKNOWN", nodeId, message, phase: "execute", retryable: false });
      return resultFailure(message, { data: { clientOrderId: result.clientId, orderId }, details: { code: "ORDER_STATUS_UNKNOWN" } });
    }
    if (result.kind === "known") {
      if (result.observation.status === "canceled") return resultSuccess(result.data);
      return resultFailure("Alpaca order reached a terminal state without cancellation", {
        data: result.data, details: { code: "ORDER_CANCEL_NOT_APPLIED", recoverable: false },
      });
    }
    return rejectUnverifiedFinancialEffect(fence, nodeId, "Alpaca cancellation could not be authorized");
  } catch {
    return rejectUnverifiedFinancialEffect(fence, nodeId, "Alpaca cancellation requires an exact retained order in the authenticated account");
  }
}
