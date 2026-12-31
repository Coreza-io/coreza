import axios, { type AxiosResponse } from "axios";
import { resultFailure, resultState, resultSuccess } from "../../contracts/nodeResult";
import type { NodeExecutionContext } from "../../engine/types";
import { isCanonicalUuid } from "../../live/eventIdentity";
import { rejectUnverifiedFinancialEffect, type LiveFinancialFence } from "../../live/financialFence";
import { orderAmount } from "../../live/orderIdentity";
import { alpacaNativeRequest, NativeFinancialCapacityError, listNativeReconciliationCandidates, recoverNativeFinancialObservation, type NativeAlpacaBody, type NativeAlpacaCloseRequest, type NativeAlpacaObservation } from "../../live/redis/nativeFinancialAuthority";
import { decimal } from "../../portfolio/decimal";
import CredentialManager from "../../utils/credentialManager";
import { measureLiveStage } from "../../utils/liveTiming";
import type { BrokerHttpRole } from "../types";
import { alpacaConfig } from "./http/config";
import { isAlpacaClientOrderId, normalizeAlpacaOrderSymbol, readAlpacaOrder, validateAlpacaSubmission } from "./http/operations";
import { alpacaTradingBaseUrl } from "./helpers";

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid provider response");
  return value as Record<string, unknown>;
}

const amount = (value: unknown, allowZero = true) => orderAmount(typeof value === "number" ? String(value) : value, allowZero);
const terminal = new Set(["filled", "canceled", "expired", "rejected"]);

type ManagedAlpacaTiming = {
  http: <T>(role: BrokerHttpRole, action: () => Promise<AxiosResponse<T>>) => Promise<AxiosResponse<T>>;
  intentSelected: () => void;
};
const unmeasuredHttp: ManagedAlpacaTiming["http"] = (_role, action) => action();

export function readManagedAlpacaObservation(data: unknown, body: NativeAlpacaBody): NativeAlpacaObservation {
  const rejected = validateAlpacaSubmission(data, {}, body) === "confirmed_rejection";
  const raw = record(data);
  if (!isCanonicalUuid(raw.id) || typeof raw.status !== "string" || (raw.extended_hours === true) !== (body.extended_hours === true) ||
      (raw.order_class != null && raw.order_class !== "" && raw.order_class !== "simple") ||
      (raw.legs != null && (!Array.isArray(raw.legs) || raw.legs.length !== 0))) {
    throw new Error("Unconfirmed Alpaca receipt");
  }
  if (terminal.has(raw.status) && [raw.replaced_by, raw.replaces].some(value => value != null && value !== "")) {
    throw new Error("Alpaca replacement requires exact order reconciliation");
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

async function managedAlpacaConnection(environment: "paper" | "live", credentialName: string, context: NodeExecutionContext,
  timing?: ManagedAlpacaTiming) {
  const readCredentials = () => CredentialManager.getCredentials(
    context.userId, "alpaca", credentialName, { requireVersion: true },
  );
  const { credentials, version } = await (timing ? measureLiveStage("managed_alpaca_credentials", readCredentials,
    result => result.credentials && result.version ? "success" : "unavailable", context.abortSignal) : readCredentials());
  if (!credentials || !version) throw new Error("Native Alpaca credential is unavailable");
  const checkVersion = () => CredentialManager.matchesCredentialVersion(context.userId, "alpaca", credentialName, version);
  const verifyCredential = timing ? () => measureLiveStage("managed_alpaca_credential_version", checkVersion,
    matches => matches ? "success" : "unavailable", context.abortSignal) : checkVersion;
  const base = alpacaTradingBaseUrl(environment);
  const headers = await alpacaConfig.makeAuthHeaders(credentials.client_json);
  const request = axios.create({ baseURL: base, headers, maxRedirects: 0, timeout: 10000, signal: context.abortSignal });
  const http = timing?.http ?? unmeasuredHttp;
  const { data } = await http("account_balance", () => request.get<unknown>("/v2/account"));
  const raw = record(data);
  if (!isCanonicalUuid(raw.id)) throw new Error("Authenticated Alpaca account identity is unavailable");
  const account = { broker: "alpaca", environment, accountId: raw.id } as const;
  return { account, version, request, verifyCredential, http };
}

async function exactAlpacaOrder(request: ReturnType<typeof axios.create>, environment: "paper" | "live", orderId: string,
  http = unmeasuredHttp) {
  if (!isCanonicalUuid(orderId)) throw new Error("Alpaca order ID is invalid");
  const lookup = alpacaConfig.operations.get_order;
  const input = { environment, order_id: orderId };
  if (lookup.method !== "get" || typeof lookup.path !== "function") throw new Error("Alpaca lookup unavailable");
  const path = lookup.path(input);
  if (path !== `/v2/orders/${encodeURIComponent(orderId)}`) throw new Error("Alpaca lookup route changed");
  const { data } = await http("reconciliation", () => request.get<unknown>(path));
  lookup.validateResponse?.(data, input);
  return data;
}

export async function reconcileRetainedAlpacaOrder(
  candidate: Awaited<ReturnType<typeof listNativeReconciliationCandidates>>[number], signal: AbortSignal,
) {
  const { userId, account, orderId, credential } = candidate;
  const { credentials, version } = await CredentialManager.getDecryptedCredentials(userId, "alpaca", credential.id,
    { lookupById: true, includeVersion: true, useCache: false, signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });
  if (!credentials || version?.id !== credential.id || version.updatedAt !== credential.updatedAt || signal.aborted) {
    throw new Error("Retained Alpaca credential version is unavailable");
  }
  const headers = await alpacaConfig.makeAuthHeaders(credentials);
  const request = axios.create({ baseURL: alpacaTradingBaseUrl(account.environment), headers, maxRedirects: 0, timeout: 5000, signal });
  const order = await measureLiveStage("native_financial_reconciliation_rest", async () => {
    const { data } = await request.get<unknown>("/v2/account");
    if (record(data).id !== account.accountId) throw new Error("Retained Alpaca account did not match");
    return exactAlpacaOrder(request, account.environment, orderId);
  }, undefined, signal);
  return recoverNativeFinancialObservation(userId, account, { orderId }, body => readManagedAlpacaObservation(order, body),
    () => CredentialManager.matchesCredentialVersion(userId, "alpaca", undefined, credential,
      AbortSignal.any([signal, AbortSignal.timeout(5000)])),
    body => readManagedAlpacaCloseObservation(order, body), credential, candidate.observation);
}

export async function executeManagedAlpacaOrder(
  nodeId: string, input: Record<string, unknown>, credentialName: string,
  context: NodeExecutionContext, fence: LiveFinancialFence, timing?: ManagedAlpacaTiming,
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
    const { account, version, request, verifyCredential, http } = await managedAlpacaConnection(environment, credentialName, context, timing);

    const validate = (data: unknown, body: NativeAlpacaBody) => ({
      observation: readManagedAlpacaObservation(data, body),
      data: order.transformResult ? order.transformResult(data, params) : data,
    });
    const result = await fence.native.submit(nodeId, {
      account, credential: version,
      body, verifyCredential, intentSelected: timing?.intentSelected,
      submit: async body => {
        dispatchEntered = true;
        return validate((await http("order_submit", () => request.post<unknown>(path, body))).data, body);
      },
      lookup: async body => {
        const lookup = alpacaConfig.operations.get_order;
        const lookupParams = { environment, client_order_id: body.client_order_id };
        if (lookup.method !== "get" || typeof lookup.path !== "function") throw new Error("Alpaca lookup unavailable");
        const path = lookup.path(lookupParams);
        if (path !== "/v2/orders:by_client_order_id") throw new Error("Alpaca lookup route changed");
        const params = lookup.makeParams?.(lookupParams);
        return validate((await http("reconciliation", () => request.get<unknown>(path, { params }))).data, body);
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
      fence.native.markKnownFailure(nodeId, "ORDER_REJECTED");
      return resultFailure("Alpaca rejected the order without a fill", {
        data: { clientOrderId: result.clientId, orderId: result.observation.orderId },
        details: { code: "ORDER_REJECTED", recoverable: false },
      });
    }
    return resultSuccess(result.data);
  } catch (error) {
    if (error instanceof NativeFinancialCapacityError) return rejectUnverifiedFinancialEffect(fence, nodeId, error.message);
    if (!dispatchEntered) return rejectUnverifiedFinancialEffect(fence, nodeId, "Native Alpaca order preconditions could not be verified");
    const message = "Alpaca order disposition requires reconciliation";
    fence.block({ code: "ORDER_STATUS_UNKNOWN", nodeId, message, phase: "execute", retryable: false });
    return resultFailure(message, { details: { code: "ORDER_STATUS_UNKNOWN" } });
  }
}

export async function executeManagedAlpacaCancel(nodeId: string, input: Record<string, unknown>, credentialName: string,
  context: NodeExecutionContext, fence: LiveFinancialFence, timing?: ManagedAlpacaTiming,
) {
  const { environment, order_id: orderId } = input;
  if (!fence.native || context.protectedOutcome || (environment !== "paper" && environment !== "live") || !isCanonicalUuid(orderId)) {
    return rejectUnverifiedFinancialEffect(fence, nodeId, "Native Alpaca cancellation requires a native order ID and explicit paper or live mode");
  }
  try {
    const { account, version, request, verifyCredential, http } = await managedAlpacaConnection(environment, credentialName, context, timing);
    const operation = alpacaConfig.operations.cancel_order;
    const lookup = alpacaConfig.operations.get_order;
    const expectedPath = `/v2/orders/${encodeURIComponent(orderId)}`;
    const target = { environment, order_id: orderId };
    if (operation.method !== "delete" || typeof operation.path !== "function" || operation.path(target) !== expectedPath ||
        lookup.method !== "get" || typeof lookup.path !== "function" || lookup.path(target) !== expectedPath) {
      return rejectUnverifiedFinancialEffect(fence, nodeId, "Alpaca cancellation route could not be verified");
    }
    const result = await fence.native.cancel(nodeId, orderId, {
      account, credential: version, verifyCredential, intentSelected: timing?.intentSelected,
      cancel: async id => {
        if (id !== orderId) throw new Error("Alpaca cancellation target changed");
        await http("order_submit", () => request.delete(expectedPath));
      },
      lookup: async body => {
        const { data } = await http("reconciliation", () => request.get<unknown>(expectedPath));
        return { data, observation: "client_order_id" in body ? readManagedAlpacaObservation(data, body) : readManagedAlpacaCloseObservation(data, body) };
      },
    });
    if (result.kind === "unknown") {
      const message = "Alpaca cancellation disposition requires reconciliation";
      fence.block({ code: "ORDER_STATUS_UNKNOWN", nodeId, message, phase: "execute", retryable: false });
      return resultFailure(message, { data: { clientOrderId: result.clientId, orderId }, details: { code: "ORDER_STATUS_UNKNOWN" } });
    }
    if (result.kind === "already-terminal") {
      return resultState("skipped", { submitted: false, reason: "CANCEL_TARGET_TERMINAL", orderId,
        orderStatus: result.observation.status }, { details: { code: "CANCEL_TARGET_TERMINAL", recoverable: false } });
    }
    if (result.kind === "known") {
      if (result.observation.status === "canceled") return resultSuccess(result.data);
      fence.native.markKnownFailure(nodeId, "ORDER_CANCEL_NOT_APPLIED");
      return resultFailure("Alpaca order reached a terminal state without cancellation", {
        data: result.data, details: { code: "ORDER_CANCEL_NOT_APPLIED", recoverable: false },
      });
    }
    return rejectUnverifiedFinancialEffect(fence, nodeId, "Alpaca cancellation could not be authorized");
  } catch (error) {
    if (error instanceof NativeFinancialCapacityError) return rejectUnverifiedFinancialEffect(fence, nodeId, error.message);
    return rejectUnverifiedFinancialEffect(fence, nodeId, "Alpaca cancellation requires an exact retained order in the authenticated account");
  }
}

export async function executeManagedAlpacaClose(nodeId: string, input: Record<string, unknown>, credentialName: string,
  context: NodeExecutionContext, fence: LiveFinancialFence, timing?: ManagedAlpacaTiming,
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
    const { account, version, request, verifyCredential, http } = await managedAlpacaConnection(environment, credentialName, context, timing);
    const result = await fence.native.close(nodeId, {
      account, credential: version, verifyCredential, intentSelected: timing?.intentSelected,
      request: { symbol, path, params },
      position: async reconciled => {
        const reply = await http("position", () => request.get<unknown>(path, { validateStatus: status => status === 200 || status === 404 }));
        const position = record(reply.data);
        if (reply.status === 404 && position.code === 40410000) return undefined;
        if (reply.status !== 200 || normalizeAlpacaOrderSymbol(position.symbol) !== normalizeAlpacaOrderSymbol(symbol) ||
            (position.side !== "long" && position.side !== "short") ||
            (typeof position.qty !== "number" && typeof position.qty !== "string")) throw new Error("Alpaca close position unverified");
        const positionQuantity = orderAmount(String(position.qty).replace(/^-/, ""), true);
        if (positionQuantity === "0") return undefined;
        const requested = reconciled && params.qty && decimal(params.qty).compare(positionQuantity) > 0
          ? { ...params, qty: positionQuantity } : params;
        return { symbol, path, params: requested, positionQuantity, side: position.side === "long" ? "sell" : "buy",
          ...(requested !== params && { requestedQty: params.qty }) };
      },
      lookup: orderId => exactAlpacaOrder(request, environment, orderId, http),
      validate: readManagedAlpacaCloseObservation,
      transform: data => operation.transformResult ? operation.transformResult(data, input) : data,
      submit: async original => {
        const { data } = await http("order_submit", () => request.delete<unknown>(original.path, { params: original.params }));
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
    if (result.kind === "open-close" || result.kind === "no-position" || result.kind === "position-changed") {
      const reason = result.kind === "open-close" ? "CLOSE_IN_PROGRESS"
        : result.kind === "position-changed" ? "CLOSE_POSITION_CHANGED" : "NO_POSITION";
      return resultState("skipped", { submitted: false, reason }, { details: { code: reason, recoverable: false } });
    }
    if (result.kind === "legacy-reservation") {
      return rejectUnverifiedFinancialEffect(fence, nodeId, "A prior Coreza order reservation still requires reconciliation");
    }
    if (result.observation.status === "rejected") {
      fence.native.markKnownFailure(nodeId, "ORDER_REJECTED");
      return resultFailure("Alpaca rejected the close order without a fill", {
        data: { clientOrderId: result.clientId, orderId: result.observation.orderId },
        details: { code: "ORDER_REJECTED", recoverable: false },
      });
    }
    return resultSuccess(result.data);
  } catch (error) {
    if (error instanceof NativeFinancialCapacityError) return rejectUnverifiedFinancialEffect(fence, nodeId, error.message);
    return rejectUnverifiedFinancialEffect(fence, nodeId, "Native Alpaca close preconditions could not be verified");
  }
}
