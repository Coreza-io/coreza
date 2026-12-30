import axios from "axios";
import { resultFailure, resultSuccess } from "../../contracts/nodeResult";
import type { NodeExecutionContext } from "../../engine/types";
import { isCanonicalUuid } from "../../live/eventIdentity";
import { rejectUnverifiedFinancialEffect, type LiveFinancialFence } from "../../live/financialFence";
import { orderAmount } from "../../live/orderIdentity";
import { alpacaNativeRequest, type NativeAlpacaBody, type NativeAlpacaCloseRequest, type NativeAlpacaObservation } from "../../live/redis/nativeFinancialAuthority";
import { decimal } from "../../portfolio/decimal";
import CredentialManager from "../../utils/credentialManager";
import { alpacaConfig } from "./http/config";
import { isAlpacaClientOrderId, normalizeAlpacaOrderSymbol, readAlpacaOrder, validateAlpacaSubmission } from "./http/operations";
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
  if (!isCanonicalUuid(raw.id) || typeof raw.status !== "string" || (raw.extended_hours === true) !== (body.extended_hours === true) ||
      (raw.order_class != null && raw.order_class !== "" && raw.order_class !== "simple") ||
      (raw.legs != null && (!Array.isArray(raw.legs) || raw.legs.length !== 0))) {
    throw new Error("Unconfirmed Alpaca receipt");
  }
  const filledQuantity = amount(raw.filled_qty);
  const filled = decimal(filledQuantity);
  const hasFill = filled.compare("0") > 0;
  const quantityComparison = body.qty === undefined ? undefined : filled.compare(body.qty);
  const averagePrice = hasFill ? amount(raw.filled_avg_price, false) : null;
  if ((quantityComparison !== undefined && quantityComparison > 0) ||
      (raw.status === "filled" && (!hasFill || (quantityComparison !== undefined && quantityComparison !== 0))) ||
      (raw.status === "partially_filled" && (!hasFill || quantityComparison === 0)) ||
      (raw.status === "rejected" && !rejected)) throw new Error("Unconfirmed Alpaca fill totals");
  return { orderId: raw.id, status: raw.status, filledQuantity, averagePrice, terminal: terminal.has(raw.status) };
}

export function readManagedAlpacaCloseObservation(data: unknown, original: NativeAlpacaCloseRequest): NativeAlpacaObservation {
  const raw = readAlpacaOrder(data);
  const qty = amount(raw.qty, false);
  const clientId = raw.client_order_id;
  if (!isAlpacaClientOrderId(clientId) ||
      decimal(qty).compare(original.positionQuantity) > 0 ||
      (original.params.qty && decimal(qty).compare(original.params.qty) !== 0) ||
      (!original.params.qty && !original.params.percentage && decimal(qty).compare(original.positionQuantity) !== 0)) {
    throw new Error("Alpaca close acknowledgement did not match the retained position request");
  }
  const order = alpacaNativeRequest.parse({ symbol: original.symbol, side: original.side, type: "market", qty,
    time_in_force: raw.time_in_force });
  return { ...readManagedAlpacaObservation(raw, { ...order, client_order_id: clientId }), providerClientOrderId: clientId };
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
  const { data } = await request.get<unknown>("/v2/account");
  const raw = record(data);
  if (!isCanonicalUuid(raw.id)) throw new Error("Authenticated Alpaca account identity is unavailable");
  const account = { broker: "alpaca", environment, accountId: raw.id } as const;
  return { account, version, request, verifyCredential };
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
    const order = alpacaConfig.operations.place_order;
    const path = order.path;
    if (order.method !== "post" || path !== "/v2/orders" || !order.makeBody || context.protectedOutcome) {
      return rejectUnverifiedFinancialEffect(fence, nodeId, "Native Alpaca placement route or allocation policy is unavailable");
    }
    const params = { ...input, _idempotencyKey: undefined };
    const body = alpacaNativeRequest.parse(await order.makeBody(params));
    const { account, version, request, verifyCredential } = await managedAlpacaConnection(environment, credentialName, context);

    const validate = (data: unknown, body: NativeAlpacaBody) => ({
      observation: readManagedAlpacaObservation(data, body),
      data: order.transformResult ? order.transformResult(data, params) : data,
    });
    const result = await fence.native.submit(nodeId, {
      account, credential: version,
      body, verifyCredential,
      submit: async body => {
        dispatchEntered = true;
        return validate((await request.post<unknown>(path, body)).data, body);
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
    if (result.kind === "legacy-reservation") {
      return rejectUnverifiedFinancialEffect(fence, nodeId, "A prior Coreza order reservation still requires reconciliation");
    }
    if (result.kind === "unknown") {
      const message = "Alpaca order disposition requires reconciliation";
      fence.block({ code: "ORDER_STATUS_UNKNOWN", nodeId, message, phase: "execute", retryable: false });
      const data = result.localOnly ? { retainedIntentId: result.clientId } : { clientOrderId: result.clientId };
      return resultFailure(message, { data, details: { code: "ORDER_STATUS_UNKNOWN" } });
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
  if (!fence.native || context.protectedOutcome || (environment !== "paper" && environment !== "live") || !isCanonicalUuid(orderId)) {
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
        return { data, observation: "client_order_id" in body ? readManagedAlpacaObservation(data, body) : readManagedAlpacaCloseObservation(data, body) };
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

export async function executeManagedAlpacaClose(nodeId: string, input: Record<string, unknown>, credentialName: string,
  context: NodeExecutionContext, fence: LiveFinancialFence,
) {
  const { environment } = input;
  if (!fence.native || context.protectedOutcome || (environment !== "paper" && environment !== "live")) {
    return rejectUnverifiedFinancialEffect(fence, nodeId, "Native Alpaca close requires an explicit paper or live account");
  }
  try {
    const operation = alpacaConfig.operations.close_position;
    if (operation.method !== "delete" || typeof operation.path !== "function" || !operation.makeParams) throw new Error("Unexpected close route");
    const path = operation.path(input);
    const symbol = /^\/v2\/positions\/([A-Za-z0-9][A-Za-z0-9.-]{0,31})$/.exec(path)?.[1];
    if (!symbol) throw new Error("Unexpected close target");
    const query = operation.makeParams(input);
    const params = {
      ...(query.qty !== undefined && { qty: amount(query.qty, false) }),
      ...(query.percentage !== undefined && { percentage: amount(query.percentage) }),
    };
    const { account, version, request, verifyCredential } = await managedAlpacaConnection(environment, credentialName, context);
    const position = record((await request.get<unknown>(path)).data);
    if (normalizeAlpacaOrderSymbol(position.symbol) !== normalizeAlpacaOrderSymbol(symbol) || (position.side !== "long" && position.side !== "short") ||
        (typeof position.qty !== "number" && typeof position.qty !== "string")) throw new Error("Alpaca close position unverified");
    const positionQuantity = orderAmount(String(position.qty).replace(/^-/, ""));
    const result = await fence.native.close(nodeId, {
      account, credential: version, verifyCredential,
      body: { symbol, path, params, positionQuantity, side: position.side === "long" ? "sell" : "buy" },
      submit: async original => {
        const { data } = await request.delete<unknown>(original.path, { params: original.params });
        const observation = readManagedAlpacaCloseObservation(data, original);
        return { observation, data: operation.transformResult ? operation.transformResult(data, input) : data };
      },
    });
    if (result.kind === "unknown") {
      const message = "Alpaca close disposition requires manual reconciliation";
      fence.block({ code: "ORDER_STATUS_UNKNOWN", nodeId, message, phase: "execute", retryable: false });
      const data = result.localOnly ? { retainedIntentId: result.clientId } : { clientOrderId: result.clientId, orderId: result.orderId };
      return resultFailure(message, { data, details: { code: "ORDER_STATUS_UNKNOWN" } });
    }
    if (result.kind === "open-close") {
      return rejectUnverifiedFinancialEffect(fence, nodeId, "An earlier Alpaca close for this position is still open");
    }
    if (result.kind === "legacy-reservation") {
      return rejectUnverifiedFinancialEffect(fence, nodeId, "A prior Coreza order reservation still requires reconciliation");
    }
    return result.observation.status === "rejected" ? resultFailure("Alpaca rejected the close order without a fill", {
      data: { clientOrderId: result.clientId, orderId: result.observation.orderId },
      details: { code: "ORDER_REJECTED", recoverable: false },
    }) : resultSuccess(result.data);
  } catch {
    return rejectUnverifiedFinancialEffect(fence, nodeId, "Native Alpaca close preconditions could not be verified");
  }
}
