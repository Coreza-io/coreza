import axios, { type AxiosResponse, type AxiosStatic } from "axios";
import BigNumber from "bignumber.js";
import { resultFailure, resultState, resultSuccess } from "../contracts/nodeResult";
import type { NodeExecutionContext } from "../engine/types";
import { rejectUnverifiedFinancialEffect, type LiveFinancialFence } from "../live/financialFence";
import { nativeCredentialKey, type NativeBrokerCredentialScope } from "../live/nativeCredentialScope";
import { orderAmount } from "../live/orderIdentity";
import { recoverNativeFinancialObservation, type listNativeReconciliationCandidates,
  type NativeBrokerBody, type NativeAlpacaObservation, type NativeBrokerRejection } from "../live/redis/nativeFinancialAuthority";
import { binanceSplitAdmissionsEnabled } from "../live/redis/nativeBinanceSplit";
import { brokerOrderOwnerRoute } from "../services/OrderOwnerRegistry";
import CredentialManager, { type CredentialVersion } from "../utils/credentialManager";
import { decimal } from "../portfolio/decimal";
import { getBinanceTimestamp } from "../utils/binanceTimeSync";
import { signHmacSha256 } from "../utils/crypto";
import { binanceConfig } from "./binance/http/config";
import { prepareBinancePlacement, preserveBinanceOrderIds } from "./binance/http/operations";
import { binanceOrderId } from "./binance/orderOwnerExtract";
import { binanceSpotCloseFields, planBinanceSpotClose, prepareBinanceSpotClose } from "./binance/closeSpotPosition";
import { dhanConfig } from "./dhan/http/config";
import { extractDhanOrderOwnerIds } from "./dhan/orderOwnerExtract";
import type { BrokerHttpRole } from "./types";

type Broker = "binance" | "dhan";
type Timing = { http: <T>(role: BrokerHttpRole, action: () => Promise<AxiosResponse<T>>) => Promise<AxiosResponse<T>>;
  intentSelected: () => void };
const unmeasured: Timing["http"] = (_role, action) => action();
const Average = BigNumber.clone({ DECIMAL_PLACES: 18, ROUNDING_MODE: BigNumber.ROUND_DOWN });
const fail = (): never => { throw new Error("Native broker request or receipt could not be verified"); };
const record = (value: unknown): Record<string, unknown> => {
  if (Array.isArray(value) && value.length === 1) value = value[0];
  if (!value || typeof value !== "object" || Array.isArray(value)) return fail();
  return value as Record<string, unknown>;
};
const amount = (value: unknown, zero = true) => orderAmount(typeof value === "number" ? String(value) : value, zero);
const matchAmount = (a: unknown, b: unknown) => decimal(amount(a)).compare(amount(b)) === 0;
const terminal = new Set(["filled", "canceled", "expired", "rejected"]);
const binanceStatuses: Record<string, string> = {
  NEW: "new", PARTIALLY_FILLED: "partially_filled", FILLED: "filled", CANCELED: "canceled",
  PENDING_CANCEL: "pending_cancel", REJECTED: "rejected", EXPIRED: "expired", EXPIRED_IN_MATCH: "expired",
};
const dhanStatuses: Record<string, string> = {
  TRANSIT: "pending_new", PENDING: "new", PART_TRADED: "partially_filled", TRADED: "filled",
  CANCELLED: "canceled", REJECTED: "rejected", EXPIRED: "expired",
};

/** Validate the exact submitted order, not a position or an approximate match. */
function observation(value: unknown, body: NativeBrokerBody, cancelClientOrderId?: string, targetOrderId?: string): NativeAlpacaObservation {
  const raw = record(value), fields = body.fields;
  let orderId: string | undefined, status: string, filledQuantity: string, averagePrice: string | null;
  let requested: string | undefined, verifiedCancelId: string | undefined;
  if (body.broker === "binance") {
    orderId = binanceOrderId(raw.orderId);
    if (cancelClientOrderId && targetOrderId && orderId === targetOrderId && raw.clientOrderId === cancelClientOrderId &&
        raw.status === "CANCELED" && body.path === "/api/v3/order") verifiedCancelId = cancelClientOrderId;
    if (!orderId || (raw.clientOrderId !== body.providerClientOrderId && !verifiedCancelId) || raw.symbol !== body.symbol ||
        raw.side !== fields.side || (raw.origType ?? raw.type) !== fields.type ||
        (fields.quantity !== undefined && !matchAmount(raw.origQty, fields.quantity)) ||
        (fields.quoteOrderQty !== undefined && !matchAmount(raw.origQuoteOrderQty, fields.quoteOrderQty))) return fail();
    for (const key of ["price", "stopPrice", "icebergQty"] as const) {
      if (fields[key] !== undefined && !matchAmount(raw[key], fields[key])) return fail();
    }
    for (const key of ["timeInForce", "positionSide", "reduceOnly", "priceMatch"] as const) {
      if (fields[key] !== undefined && String(raw[key]) !== String(fields[key])) return fail();
    }
    status = binanceStatuses[String(raw.status)];
    filledQuantity = amount(raw.executedQty);
    requested = fields.quantity === undefined ? undefined : amount(fields.quantity, false);
    averagePrice = filledQuantity === "0" ? null : raw.avgPrice !== undefined
      ? amount(raw.avgPrice, false)
      : amount(new Average(amount(raw.cummulativeQuoteQty, false)).dividedBy(filledQuantity).toFixed(), false);
  } else {
    const ids = extractDhanOrderOwnerIds(raw);
    orderId = ids.orderId;
    if (!orderId || ids.clientOrderId !== body.providerClientOrderId || raw.correlationId !== body.providerClientOrderId) return fail();
    for (const key of ["dhanClientId", "transactionType", "exchangeSegment", "productType", "orderType", "validity", "securityId", "afterMarketOrder"] as const) {
      if (String(raw[key]) !== String(fields[key])) return fail();
    }
    for (const key of ["quantity", "price", "triggerPrice", "disclosedQuantity"] as const) {
      if (!matchAmount(raw[key], fields[key])) return fail();
    }
    status = dhanStatuses[String(raw.orderStatus)];
    filledQuantity = amount(raw.filledQty);
    requested = amount(fields.quantity, false);
    averagePrice = filledQuantity === "0" ? null : amount(raw.averageTradedPrice, false);
  }
  const filled = decimal(filledQuantity);
  if (!status || !orderId || (requested !== undefined && filled.compare(requested) > 0) ||
      (status === "filled" && (filled.compare(0) <= 0 || (requested !== undefined && filled.compare(requested) !== 0))) ||
      (status === "partially_filled" && (filled.compare(0) <= 0 || (requested !== undefined && filled.compare(requested) === 0))) ||
      (status === "rejected" && filled.compare(0) !== 0)) return fail();
  return { orderId, status, filledQuantity, averagePrice, terminal: terminal.has(status), providerClientOrderId: body.providerClientOrderId,
    ...(verifiedCancelId && { cancelClientOrderId: verifiedCancelId }) };
}

// Only documented, definitive non-admission responses from the placement POST qualify.
// Duplicate-ID, rate-limit, timeout, and server failures still require exact lookup.
function definitiveRejection(broker: Broker, error: unknown): NativeBrokerRejection | undefined {
  if (!axios.isAxiosError(error) || error.response?.status !== 400) return;
  const raw = error.response.data;
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || raw.orderId != null || raw.orderStatus != null) return;
  if (broker === "binance") {
    if (raw.code === -1013 && typeof raw.msg === "string") return "BINANCE_INVALID_MESSAGE";
    if (raw.code === -2010 && ["Account has insufficient balance for requested action.", "Market is closed."].includes(raw.msg)) return "BINANCE_NEW_ORDER_REJECTED";
  } else {
    if (typeof raw.errorMessage !== "string" || !raw.errorMessage || /duplicate|already|timeout|unknown|correlation/i.test(raw.errorMessage)) return;
    if (raw.errorCode === "DH-905" && raw.errorType === "Input_Exception") return "DHAN_INPUT_EXCEPTION";
    if (raw.errorCode === "DH-906" && raw.errorType === "Order_Error") return "DHAN_ORDER_ERROR";
  }
}

function route(broker: Broker, userId: string, version: CredentialVersion, input: Record<string, unknown>, creds: Record<string, any>): NativeBrokerCredentialScope {
  const market = broker === "dhan" ? "orders" : input.marketType ?? input.asset_type ?? (input.assetType === "crypto" ? "spot" : input.assetType);
  const environment = broker === "dhan" ? String(creds.environment ?? "").toLowerCase() : input.environment;
  if (broker === "dhan" ? environment !== "live" || (input.environment !== undefined && input.environment !== "live")
    : (environment !== "live" && environment !== "testnet") || (market !== "spot" && market !== "futures") ||
      (input.asset_type !== undefined && input.asset_type !== market) ||
      (input.assetType !== undefined && input.assetType !== "crypto" && input.assetType !== market) ||
      (creds.environment && creds.environment !== environment) || (creds.marketType && creds.marketType !== market)) return fail();
  const instrument = broker === "binance" ? String(input.symbol ?? "").trim().toUpperCase() : "";
  const routeKey = brokerOrderOwnerRoute(`${broker}_trading`, userId, String(environment), String(market),
    broker === "binance" ? creds.api_key : String(creds.client_id ?? ""));
  if (!routeKey) return fail();
  const account = { kind: "credential-v1", broker, environment, market, instrument, userId, credentialId: version.id, routeKey } as NativeBrokerCredentialScope;
  nativeCredentialKey(account);
  return account;
}
async function connection(account: NativeBrokerCredentialScope, creds: Record<string, any>, signal?: AbortSignal, timing?: Timing) {
  const config = account.broker === "binance" ? binanceConfig : dhanConfig;
  const input = { environment: account.environment, marketType: account.market, symbol: account.instrument };
  const baseUrl = typeof config.baseUrl === "function" ? config.baseUrl(creds, input) : config.baseUrl;
  const headers = await config.makeAuthHeaders(creds);
  const request = axios.create({ baseURL: baseUrl, headers, timeout: 10000, maxRedirects: 0, signal,
    ...(account.broker === "binance" && { transformResponse: [preserveBinanceOrderIds, ...([] as any[]).concat(axios.defaults.transformResponse ?? [])] }),
  });
  const http = timing?.http ?? unmeasured;
  const path = account.broker === "dhan" ? "/orders" : account.market === "spot" ? "/api/v3/order" : "/fapi/v1/order";
  const lookup = async (identity: { orderId?: string; clientOrderId?: string }, deadline?: AbortSignal) => {
    const op = config.operations[account.broker === "binance" ? "get_order" : identity.orderId ? "get_order_by_id" : "get_order_by_correlation_id"];
    const params = { ...input, ...(identity.orderId ? { orderId: identity.orderId } :
      account.broker === "binance" ? { origClientOrderId: identity.clientOrderId } : { correlationId: identity.clientOrderId }) };
    if (op.method !== "get" || typeof op.path !== "function" || !op.validateResponse) return fail();
    const lookupPath = op.path(params, creds);
    const response = await http("reconciliation", () => request.get<unknown>(lookupPath,
      { params: op.makeParams?.(params, creds), ...(deadline && { signal: deadline }) }));
    op.validateResponse(response.data, params);
    return response.data;
  };
  return { config, input, baseUrl, headers, request, http, lookup, path };
}

export async function executeManagedBrokerOrder(broker: Broker, operation: string, nodeId: string,
  input: Record<string, unknown>, credentialName: string, context: NodeExecutionContext, fence: LiveFinancialFence, timing?: Timing) {
  if (!fence.native || context.protectedOutcome) return rejectUnverifiedFinancialEffect(fence, nodeId, "Native broker authority unavailable");
  const authority = fence.native;
  try {
    const { credentials, version } = await CredentialManager.getCredentials(context.userId, broker, credentialName, { requireVersion: true });
    if (!credentials || !version) return fail();
    const creds = credentials.client_json;
    const account = route(broker, context.userId, version, input, creds);
    // Futures development is paused. Existing read/reconciliation paths remain available.
    if (broker === "binance" && account.market !== "spot") return fail();
    const verifyCredential = () => CredentialManager.matchesCredentialVersion(context.userId, broker, credentialName, version);
    const c = await connection(account, creds, context.abortSignal, timing);
    const unknown = (clientId: string | undefined, orderId?: string) => {
      const message = `${broker} order disposition requires reconciliation`;
      fence.block({ code: "ORDER_STATUS_UNKNOWN", nodeId, message, phase: "execute", retryable: false });
      return resultFailure(message, { data: clientId ? { clientOrderId: clientId, orderId } : null,
        details: { code: "ORDER_STATUS_UNKNOWN" } });
    };
    const validate = (data: unknown, body: NativeBrokerBody, cancelClientOrderId?: string, orderId?: string) =>
      ({ data, observation: observation(data, body, cancelClientOrderId, orderId) });
    if (operation === "cancel_order") {
      const orderId = broker === "binance" ? binanceOrderId(input.orderId) : extractDhanOrderOwnerIds({ orderId: input.orderId }).orderId;
      if (!orderId || !/^[A-Za-z0-9_-]{1,128}$/.test(orderId) || input.algoId || input.clientAlgoId || input.client_algo_id || input.origClientOrderId || input.orig_client_order_id) return fail();
      const op = c.config.operations.cancel_order;
      const params = { ...c.input, orderId };
      if (op.method !== "delete" || typeof op.path !== "function") return fail();
      const path = op.path(params, creds);
      if (path !== (broker === "binance" ? c.path : `/orders/${encodeURIComponent(orderId)}`)) return fail();
      const result = await authority.cancel(nodeId, orderId, {
        account, credential: version, verifyCredential, intentSelected: timing?.intentSelected,
        cancel: async (id, cancelClientOrderId) => {
          if (id !== orderId || (broker === "binance" && !cancelClientOrderId)) return fail();
          await c.http("order_submit", () => c.request.delete(path, { params: op.makeParams?.({ ...params,
            ...(cancelClientOrderId && { newClientOrderId: cancelClientOrderId }) }, creds) }));
        },
        lookup: async (body, cancelClientOrderId) => {
          if (!("broker" in body) || body.broker !== broker) return fail();
          return validate(await c.lookup({ orderId }), body, cancelClientOrderId, orderId);
        },
      });
      if (result.kind === "unknown") return unknown(result.clientId, orderId);
      if (result.kind === "already-terminal") return resultState("skipped", { submitted: false, reason: "CANCEL_TARGET_TERMINAL", orderId });
      if (result.observation.status === "canceled") return resultSuccess(result.data);
      authority.markKnownFailure(nodeId, "ORDER_CANCEL_NOT_APPLIED");
      return resultFailure("Order reached a terminal state without cancellation", { data: result.data, details: { code: "ORDER_CANCEL_NOT_APPLIED" } });
    }
    if (operation !== "place_order" && !(broker === "binance" && operation === "close_position" && account.market === "spot")) return fail();
    const op = c.config.operations.place_order;
    const preparedInput = { ...input, ...c.input, _idempotencyKey: "cz-prepare" };
    const placement = (deadline?: AbortSignal) => ({
      account, credential: version, verifyCredential, intentSelected: timing?.intentSelected,
      submit: async (body: NativeBrokerBody) => {
        let response: AxiosResponse<unknown>;
        try {
          response = await c.http("order_submit", () => broker === "binance"
            ? c.request.post<unknown>(body.path, null, { params: signHmacSha256({ ...body.fields, recvWindow: 60000,
                timestamp: getBinanceTimestamp(account.environment, "spot") }, creds.secret_key),
              ...(deadline && { signal: deadline }) })
            : c.request.post<unknown>(body.path, body.fields));
        } catch (error) {
          const rejection = definitiveRejection(broker, error);
          if (rejection) return { rejection };
          throw error;
        }
        // A minimal ACK is not a fill observation. The authority falls back to exact client-ID lookup.
        return validate(response.data, body);
      },
      lookup: async (body: NativeBrokerBody) => validate(await c.lookup({ clientOrderId: body.providerClientOrderId }, deadline), body),
    });
    let fields: Record<string, string | number | boolean>;
    if (broker === "binance") {
      if (operation === "close_position") {
        const close = { input: preparedInput, creds, baseUrl: c.baseUrl, headers: c.headers, request: c.request as AxiosStatic };
        if (binanceSplitAdmissionsEnabled()) {
          const deadline = AbortSignal.timeout(45000);
          const signal = context.abortSignal ? AbortSignal.any([context.abortSignal, deadline]) : deadline;
          const plan = await planBinanceSpotClose(close, Number.MAX_SAFE_INTEGER, signal);
          if (plan.childCount > 1) {
            const { rawRequestedQuantity, executableQuantity, roundingDust } = plan;
            const result = await authority.submitBinanceSplit(nodeId, {
              ...placement(signal), signal, requiredChildren: plan.childCount,
              target: { rawRequestedQuantity, executableQuantity, roundingDust },
              proof: { initialAvailableQuantity: plan.availableQuantity, initialIncrement: plan.commonIncrement,
                initialMinimum: plan.minimumChildQuantity, initialMaximum: plan.maximumChildQuantity },
              nextQuantity: async (remaining, slots) => {
                const initial = remaining === executableQuantity;
                const next = initial ? plan : await planBinanceSpotClose({
                  ...close, input: { ...preparedInput, percentage: undefined, qty: remaining },
                }, slots, signal);
                if (!initial && next.roundingDust !== "0") return { stop: "rounding_dust" };
                const quantity = next.childQuantities().next().value;
                return quantity ? { quantity } : undefined;
              },
              prepare: (clientId, quantity) => ({
                broker, symbol: account.instrument, path: c.path, providerClientOrderId: clientId,
                fields: binanceSpotCloseFields(account.instrument, quantity, clientId),
              }),
            });
            const data = { ...result, symbol: account.instrument, environment: account.environment };
            if (result.disposition === "completed") return resultSuccess(data);
            if (result.disposition === "blocked") {
              const message = "Binance Spot split close requires reconciliation";
              fence.block({ code: "ORDER_STATUS_UNKNOWN", nodeId, message, phase: "execute", retryable: false });
              return resultFailure(message, { data, details: { code: "ORDER_STATUS_UNKNOWN" } });
            }
            return resultFailure("Binance Spot split close is incomplete", {
              data, details: { code: "BINANCE_SPOT_CLOSE_INCOMPLETE", provider: "binance", recoverable: false },
            });
          }
          fields = binanceSpotCloseFields(plan.symbol, plan.executableQuantity, "cz-prepare");
        } else {
          fields = { ...(await prepareBinanceSpotClose(close)).params };
        }
      } else {
        if (typeof op.path !== "function" || op.path(preparedInput) !== c.path) return fail();
        fields = prepareBinancePlacement(preparedInput);
      }
    } else {
      if (op.path !== c.path || !op.makeBody) return fail();
      fields = await op.makeBody({ ...input, _idempotencyKey: "cz-prepare" }, creds);
      if (!["CNC", "INTRADAY", "MARGIN", "MTF"].includes(String(fields.productType))) return fail();
    }
    const result = await authority.submit(nodeId, {
      ...placement(),
      ...(broker === "binance" && operation === "close_position" && { binanceInventoryClose: true as const }),
      prepare: clientId => ({ broker, symbol: broker === "binance" ? account.instrument : String(input.symbol), path: c.path,
        providerClientOrderId: clientId, fields: { ...fields, [broker === "binance" ? "newClientOrderId" : "correlationId"]: clientId } }),
    });
    if (result.kind === "unknown") {
      return result.priorSplit ? unknown(result.priorSplit.clientOrderId, result.priorSplit.orderId) : unknown(result.clientId, result.orderId);
    }
    if (result.kind === "rejected") {
      authority.markKnownFailure(nodeId, "ORDER_REJECTED");
      return resultFailure(`${broker} rejected the order`, { data: { clientOrderId: result.clientId },
        details: { code: "ORDER_REJECTED", provider: broker, recoverable: false, response: { providerCode: result.rejection } } });
    }
    if (result.observation.status === "rejected") {
      authority.markKnownFailure(nodeId, "ORDER_REJECTED");
      return resultFailure(`${broker} rejected the order`, { data: result.data, details: { code: "ORDER_REJECTED" } });
    }
    return resultSuccess(result.data);
  } catch {
    return rejectUnverifiedFinancialEffect(fence, nodeId, `Native ${broker} order preconditions could not be verified`);
  }
}

export async function reconcileRetainedBrokerOrder(candidate: Awaited<ReturnType<typeof listNativeReconciliationCandidates>>[number], signal: AbortSignal) {
  const { account, identity, credential, workflowId, body } = candidate;
  if (account.broker === "alpaca" || !("broker" in body) || body.broker !== account.broker) return fail();
  const { userId, broker } = account;
  const { credentials, version } = await CredentialManager.getDecryptedCredentials(userId, broker, credential.id,
    { lookupById: true, includeVersion: true, useCache: false, signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });
  if (!credentials || !version || version.id !== credential.id || version.updatedAt !== credential.updatedAt || signal.aborted) return fail();
  const resolved = route(broker, userId, version, { environment: account.environment, marketType: account.market, symbol: account.instrument }, credentials);
  if (nativeCredentialKey(resolved) !== nativeCredentialKey(account)) return fail();
  const c = await connection(account, credentials, signal);
  const data = await c.lookup(identity);
  return recoverNativeFinancialObservation(account, identity, fail,
    () => CredentialManager.matchesCredentialVersion(userId, broker, undefined, credential, AbortSignal.any([signal, AbortSignal.timeout(5000)])),
    fail, credential, { observation: candidate.observation, workflowId, actionId: candidate.id, verifyBroker: (body, cancelId, orderId) => observation(data, body, cancelId, orderId) });
}

/** Reuse a verified exact Broker-node read as reconciliation evidence. No extra REST call. */
export async function reconcileManagedBrokerLookup(broker: Broker, userId: string, credentialName: string, version: CredentialVersion,
  creds: Record<string, any>, input: Record<string, unknown>, value: unknown, workflowId?: string, signal?: AbortSignal) {
  const raw = record(value);
  const clientId = broker === "binance" ? raw.clientOrderId : extractDhanOrderOwnerIds(raw).clientOrderId;
  const orderId = broker === "binance" ? binanceOrderId(raw.orderId) : extractDhanOrderOwnerIds(raw).orderId;
  if (!orderId || typeof clientId !== "string") return;
  const cancellation = broker === "binance" && /^cx-[a-f0-9]{32}$/.test(clientId);
  if (!cancellation && !(broker === "binance" ? /^cz-[a-f0-9]{32}$/.test(clientId) : /^cz-[a-f0-9]{22}$/.test(clientId))) return;
  const account = route(broker, userId, version, input, creds);
  const verifyBroker = (body: NativeBrokerBody, cancelId?: string, targetId?: string) => observation(value, body, cancelId, targetId);
  const phase = await recoverNativeFinancialObservation(account, cancellation ? { orderId } : { orderId, clientOrderId: clientId }, fail,
    () => CredentialManager.matchesCredentialVersion(userId, broker, credentialName, version, signal),
    fail, version, { workflowId, verifyBroker });
  // An attempted submit may not yet have a stored broker order ID. Never look up a cancel ID as a placement.
  const disposition = phase ?? (cancellation ? undefined : await recoverNativeFinancialObservation(account, { clientOrderId: clientId }, fail,
    () => CredentialManager.matchesCredentialVersion(userId, broker, credentialName, version, signal),
    fail, version, { workflowId, verifyBroker }));
  if (disposition) return { phase: disposition, environment: account.environment, scopeKey: nativeCredentialKey(account) };
}
