import {
  FINANCIAL_REJECTIONS,
  type IsolatedOrderResult,
} from "../../live/orderIdentity";
import type { NodeExecutionContext } from "../../engine/types/executionContext";
import {
  NodeResultError,
  resultSuccess,
  resultFailure,
} from "../../contracts/nodeResult";
/**
 * Coreza - Open-source trading workflow automation platform
 * Copyright (C) 2026 Coreza-io
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License v3.0.
 *
 * See the LICENSE file for details.
 */

import { INodeExecutor, NodeInput, NodeResult, WorkflowNode } from "../types";
import axios, { type AxiosResponse } from "axios";
import { isAlpacaClientOrderId } from "../../brokers/alpaca/http/operations";
import { preserveBinanceOrderIds } from "../../brokers/binance/http/operations";
import { extractBinanceOrderOwnerIds } from "../../brokers/binance/orderOwnerExtract";
import {
  agreesWithDhanCorrelationId,
  extractDhanOrderOwnerIds,
} from "../../brokers/dhan/orderOwnerExtract";
import { resolveDhanEnvironment } from "../../brokers/dhan/environment";
import { performance } from "perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import type { HistoricalFetchMetrics } from "../../marketData/HistoricalDataService";
import {
  AlpacaHistoricalRange,
  alpacaHistoryError,
  historicalBudgetError,
  usesLocalAlpacaHistory,
} from "../../marketData/AlpacaHistoricalFetch";
import { scheduleAlpacaHistory } from "../../marketData/AlpacaReadScheduler";
import { LOG } from "../../utils/logging";
import { liveClocksHealthy } from "../../utils/liveClockHealth";
import {
  LIVE_TIMING_ENABLED,
  observeLive,
  observeEpoch,
  orderSubmitHttp,
  orderStage,
  liveSignalToSubmit,
  liveReceiptToSubmit,
  liveOrderDecision,
  liveOrderDecisionToSubmit,
  countLive,
  orderHttpByRole,
  countOrderHttp,
  orderPreSubmit,
  type LiveExecutionTiming,
  type LiveBrokerRequestTrace,
} from "../../utils/liveTiming";
import {
  historicalRowCount,
  safeToolError,
  toolInputFields,
  traceToolHttp,
  ToolExecutionTrace,
} from "../../utils/toolExecutionLog";
import {
  getBrokerConfig,
  OrderSubmissionUnknownError,
  BrokerOperation,
  PaginationConfig,
  type BrokerHttpRole,
} from "../../brokers";
import CredentialManager from "../../utils/credentialManager";
import type { CredentialLookupEvent } from "../../utils/credentialCache";
import { refreshOAuthTokenIfNeeded } from "../../utils/oauthTokenManager";
import {
  formatBrokerAuthenticationFailure,
  isBrokerAuthError,
} from "../../utils/brokerAuthError";
import {
  cacheOrderIntent,
  generateIdempotencyKey,
  getOrderFromCache,
  updateOrderCache,
} from "../../utils/orderIdempotency";
import {
  createSuccessOutput,
  createErrorOutput,
} from "../../utils/nodeResultHelpers";
import {
  brokerOrderOwnerRoute,
  OrderOwnerRegistry,
  type OrderOwnerIds,
} from "../../services/OrderOwnerRegistry";
import {
  rejectUnverifiedFinancialEffect,
  type LiveFinancialFence,
} from "../../live/financialFence";
import {
  brokerAuthorityUnavailable,
  brokerOperationMayTrade,
  isNonFinancialBrokerWrite,
  supportsNativeBrokerOperation,
} from "../../live/managedFinancialCapabilities";
import { getFieldValueMode } from "../../utils/fieldValueModes";
import { isCanonicalUuid } from "../../live/eventIdentity";
import {
  nativeCredentialKey,
  nativeCredentialScope,
} from "../../live/nativeCredentialScope";
import { ToolInputError } from "../logic/toolInputContract";
import {
  BROKER_CAPABILITIES,
  getOrderOwnerExtractor,
  getPlaceOrderEnrichment,
} from "../../brokers/capabilities";

const RATE_LIMIT_DELAY_MS = 350; // ~170 requests/min, under 200 limit
const TIMED_HTTP_METHODS = new Set([
  "request",
  "get",
  "delete",
  "head",
  "options",
  "post",
  "put",
  "patch",
  "postForm",
  "putForm",
  "patchForm",
]);
const SUBMISSION_HTTP_METHODS = new Set([
  "post",
  "put",
  "patch",
  "delete",
  "postform",
  "putform",
  "patchform",
]);
const slowOrderMs = Number(process.env.LIVE_TIMING_SLOW_ORDER_MS ?? 0);
let lastSlowOrderAt = -Infinity;

function configuredHttpMethod(config: unknown): string {
  return config &&
    typeof config === "object" &&
    "method" in config &&
    typeof config.method === "string"
    ? config.method
    : "get";
}

function wrapBrokerRequests(
  client: typeof axios,
  observe: (
    invoke: () => Promise<AxiosResponse<unknown>>,
    method: string,
  ) => Promise<AxiosResponse<unknown>>,
): typeof axios {
  return new Proxy(client, {
    apply(target, receiver, args) {
      const config = typeof args[0] === "string" ? args[1] : args[0];
      return observe(
        () => Reflect.apply(target, receiver, args),
        configuredHttpMethod(config),
      );
    },
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (property === "create" && typeof value === "function") {
        return (...args: unknown[]) =>
          wrapBrokerRequests(Reflect.apply(value, target, args), observe);
      }
      return typeof property === "string" &&
        TIMED_HTTP_METHODS.has(property) &&
        typeof value === "function"
        ? (...args: unknown[]) =>
            observe(
              () => Reflect.apply(value, target, args),
              property === "request" ? configuredHttpMethod(args[0]) : property,
            )
        : value;
    },
  });
}

const safeOrderId = (value: unknown) =>
  typeof value === "string" && /^[a-zA-Z0-9_.:-]{1,128}$/.test(value)
    ? value
    : undefined;

function brokerEnvironment(host: string): string {
  switch (host) {
    case "api.alpaca.markets":
    case "api.binance.com":
    case "fapi.binance.com":
      return "live";
    case "paper-api.alpaca.markets":
      return "paper";
    case "testnet.binance.vision":
    case "demo-fapi.binance.com":
      return "testnet";
    default:
      return "unknown";
  }
}

interface OrderRequestTiming {
  at: number;
  settledAt?: number;
  firstForEvent: boolean;
}

const disabledTradeTiming = {
  configure: (
    _broker: string,
    _operation: string,
    _managedEnvironment?: unknown,
  ) => {},
  setHost: (_host: string) => {},
  mark: (_phase: string) => {},
  wrap: (client: typeof axios, _role?: BrokerHttpRole) => client,
  http: undefined,
  source: (_name: string, _source: unknown) => {},
  orderDecision: () => {},
  orderIntentCached: () => {},
  credentialLookup: undefined,
  finish: (_fields: Record<string, unknown>) => {},
};

// Keep timing local to one invocation; never log request bodies, credentials or responses.
function createBrokerTiming(
  enabled: boolean,
  liveTiming?: LiveExecutionTiming,
  historical?: HistoricalFetchMetrics,
  managed = false,
) {
  if (!enabled && !historical) return disabledTradeTiming;
  const started = performance.now();
  const measure = enabled && LIVE_TIMING_ENABLED;
  let metricBroker = "other";
  let metricOperation = "place_order";
  let environment = "unknown";
  const phasesMs: Record<string, number> = {};
  const sources: Record<string, unknown> = {};
  const credentialLookups: CredentialLookupEvent[] = [];
  let phase = managed ? "managed_broker_operation" : "setup";
  let phaseStarted = started;
  let httpMs = 0;
  let httpRequestCount = 0;
  let httpFailureCount = 0;
  let decision:
    | { at: number; epoch: number; clockVerified: boolean }
    | undefined;
  let intentCachedAt: number | undefined;
  let firstRequest: OrderRequestTiming | undefined;
  let preSubmitMs: number | undefined;
  const preparationRequests: Array<{
    role: BrokerHttpRole;
    outcome: string;
    elapsedMs: number;
  }> = [];
  const pathLabel: { path?: "managed_live" } = managed
    ? { path: "managed_live" }
    : {};
  const recordRequest = (
    role: BrokerHttpRole,
    outcome: string,
    elapsedMs: number,
  ) => {
    const labels = {
      broker: metricBroker,
      operation: metricOperation,
      environment,
      role,
      outcome,
      ...pathLabel,
    };
    observeLive(orderHttpByRole, labels, elapsedMs / 1000);
    countOrderHttp(labels);
  };
  const mark = (next: string) => {
    const now = performance.now();
    const elapsed = now - phaseStarted;
    if (enabled) phasesMs[phase] = (phasesMs[phase] ?? 0) + elapsed;
    if (historical && phase === "credentials")
      historical.credentialMs += elapsed;
    if (historical && phase === "authentication")
      historical.authenticationMs += elapsed;
    if (measure)
      observeLive(
        orderStage,
        { stage: phase, outcome: "settled" },
        elapsed / 1000,
      );
    phase = next;
    phaseStarted = now;
  };
  const observe = async <T>(
    invoke: () => Promise<AxiosResponse<T>>,
    method: string,
    taggedRole?: BrokerHttpRole,
  ) => {
    const submission =
      measure &&
      (managed
        ? taggedRole === "order_submit"
        : phase === "brokerOperation" &&
          (taggedRole
            ? taggedRole === "order_submit"
            : SUBMISSION_HTTP_METHODS.has(method.toLowerCase())));
    const role = taggedRole ?? (submission ? "order_submit" : "other");
    const firstSubmission = submission && !!liveTiming && !liveTiming.submitted;
    if (firstSubmission && liveTiming) {
      liveTiming.submitted = true;
    }
    let outcome = "success";
    httpRequestCount += 1;
    if (historical) historical.httpRequests++;
    const submissionEpoch = firstSubmission ? Date.now() : 0;
    const submissionClockVerified = firstSubmission && liveClocksHealthy();
    const begin = performance.now();
    const preSubmit =
      submission && preSubmitMs === undefined
        ? begin - phaseStarted
        : undefined;
    if (preSubmit !== undefined) preSubmitMs = preSubmit;
    const requestTiming: OrderRequestTiming | undefined =
      submission && liveTiming && !firstRequest
        ? { at: begin, firstForEvent: firstSubmission }
        : undefined;
    if (requestTiming) firstRequest = requestTiming;
    const traceRequests =
      liveTiming?.trace && (liveTiming.trace.brokerRequests ??= []);
    const traceRequest: LiveBrokerRequestTrace | undefined =
      traceRequests && traceRequests.length < 16 && liveTiming
        ? {
            role,
            broker: metricBroker,
            operation: metricOperation,
            environment,
            operationStartedMs: started - liveTiming.startedAt,
            requestOffsetMs: begin - started,
          }
        : undefined;
    if (traceRequest) traceRequests?.push(traceRequest);
    try {
      const response = await invoke();
      if (historical) {
        const length = response?.headers?.["content-length"];
        const bytes = Number(length);
        if (length != null && Number.isSafeInteger(bytes) && bytes >= 0) {
          historical.reportedResponseBytes += bytes;
          historical.responsesWithReportedSize++;
        }
      }
      return response;
    } catch (error) {
      outcome = "error";
      httpFailureCount += 1;
      if (historical) {
        historical.httpFailures++;
        if (axios.isAxiosError(error) && error.response?.status === 429)
          historical.rateLimits++;
      }
      throw error;
    } finally {
      const finishedAt = performance.now();
      const elapsedMs = finishedAt - begin;
      httpMs += elapsedMs;
      if (historical) historical.httpMs += elapsedMs;
      if (requestTiming) requestTiming.settledAt = finishedAt;
      if (traceRequest) {
        traceRequest.durationMs = elapsedMs;
        traceRequest.outcome = outcome;
      }
      if (measure) {
        // Keep histogram and counter updates out of the measured preparation path.
        if (
          !managed &&
          preSubmitMs === undefined &&
          preparationRequests.length < 8
        ) {
          preparationRequests.push({ role, outcome, elapsedMs });
        } else {
          recordRequest(role, outcome, elapsedMs);
        }
        if (preSubmit !== undefined) {
          observeLive(
            orderPreSubmit,
            {
              broker: metricBroker,
              operation: metricOperation,
              environment,
              ...pathLabel,
            },
            preSubmit / 1000,
          );
        }
      }
      // Observe after capturing the request interval so collector work is not HTTP latency.
      if (firstSubmission && liveTiming) {
        observeLive(
          liveSignalToSubmit,
          { event_kind: liveTiming.eventKind, outcome: "submitted" },
          (begin - liveTiming.executionStartedAt) / 1000,
        );
        observeEpoch(
          liveReceiptToSubmit,
          "receipt_to_submit",
          liveTiming.ingress?.barEligibleAt ??
            liveTiming.ingress?.gatewayReceivedAt,
          submissionEpoch,
          liveTiming.eventKind,
          "submitted",
          submissionClockVerified && liveTiming.ingress?.clockVerified === true,
        );
      }
      if (submission)
        observeLive(
          orderSubmitHttp,
          {
            broker: metricBroker,
            operation: metricOperation,
            outcome,
            ...pathLabel,
          },
          elapsedMs / 1000,
        );
    }
  };
  const wrap = (client: typeof axios, role?: BrokerHttpRole) =>
    wrapBrokerRequests(client, (invoke, method) =>
      observe(invoke, method, role),
    );
  return {
    configure: (
      broker: string,
      operation: string,
      managedEnvironment?: unknown,
    ) => {
      metricBroker = [
        "alpaca",
        "binance",
        "dhan",
        "hyperliquid",
        "schwab",
      ].includes(broker)
        ? broker
        : "other";
      metricOperation =
        operation === "close_position" ||
        (managed && operation === "cancel_order")
          ? operation
          : "place_order";
      if (managed)
        environment =
          managedEnvironment === "paper" || managedEnvironment === "live"
            ? managedEnvironment
            : "unknown";
    },
    setHost: (host: string) => {
      if (measure) environment = brokerEnvironment(host);
    },
    mark,
    wrap,
    http: <T>(role: BrokerHttpRole, invoke: () => Promise<AxiosResponse<T>>) =>
      observe(invoke, "", role),
    orderDecision: () => {
      if (measure && liveTiming)
        decision = {
          at: performance.now(),
          epoch: Date.now(),
          clockVerified: liveClocksHealthy(),
        };
    },
    orderIntentCached: () => {
      if (liveTiming?.trace) intentCachedAt = performance.now();
    },
    source: (name: string, source: unknown) => {
      if (enabled && LOG) sources[name] = source;
    },
    credentialLookup:
      enabled && LOG
        ? (event: CredentialLookupEvent) => {
            credentialLookups.push(event);
            if (event.outcome === "hit") sources.credentials = event.source;
          }
        : undefined,
    finish: (fields: Record<string, unknown> & { status: string }) => {
      const totalMs = enabled ? performance.now() - started : 0;
      mark("finished");
      if (!enabled) return;
      if (measure) {
        for (const { role, outcome, elapsedMs } of preparationRequests)
          recordRequest(role, outcome, elapsedMs);
        countLive(
          managed
            ? metricOperation === "cancel_order"
              ? "managed_cancel"
              : "managed_order"
            : "order",
          fields.status,
        );
      }
      if (measure && liveTiming) {
        if (decision) {
          observeEpoch(
            liveOrderDecision,
            "receipt_to_order_decision",
            liveTiming.ingress?.barEligibleAt ??
              liveTiming.ingress?.gatewayReceivedAt,
            decision.epoch,
            liveTiming.eventKind,
            "intent_selected",
            decision.clockVerified &&
              liveTiming.ingress?.clockVerified === true,
          );
          if (firstRequest) {
            observeLive(
              liveOrderDecisionToSubmit,
              { event_kind: liveTiming.eventKind, outcome: "submitted" },
              (firstRequest.at - decision.at) / 1000,
            );
          }
        }
        const trace = liveTiming.trace;
        if (
          trace &&
          (firstRequest?.firstForEvent ||
            (decision && !liveTiming.submitted && !trace.brokerOrder))
        ) {
          const offset = (at?: number) =>
            at === undefined ? undefined : at - liveTiming.startedAt;
          trace.brokerOrder = {
            decision: offset(decision?.at),
            intentCacheWritten: offset(intentCachedAt),
            requestStarted: offset(firstRequest?.at),
            requestSettled: offset(firstRequest?.settledAt),
            outcome: fields.status,
          };
        }
      }
      if (!LOG) return;
      if (
        measure &&
        slowOrderMs > 0 &&
        totalMs >= slowOrderMs &&
        performance.now() - lastSlowOrderAt >= 1000
      ) {
        lastSlowOrderAt = performance.now();
        try {
          console.info("[SLOW_ORDER_TIMING]", {
            broker: metricBroker,
            operation: metricOperation,
            environment,
            outcome: fields.status,
            totalMs,
            preSubmitMs,
            httpMs,
            httpRequestCount,
          });
        } catch {
          /* Observer isolation. */
        }
      }
      const round = (ms: number) => +ms.toFixed(3);
      // HTTP is summed across requests, so it can exceed wall time for concurrent custom operations.
      // The residual below uses exclusive phase wall times rather than subtracting summed HTTP time.
      const brokerOperationMs = phasesMs.brokerOperation ?? 0;
      const enrichmentMs = phasesMs.enrichment ?? 0;
      try {
        console.info("[TRADE_TIMING]", {
          ...fields,
          totalMs: round(totalMs),
          brokerOperationMs: round(brokerOperationMs),
          enrichmentMs: round(enrichmentMs),
          otherWorkMs: round(
            Math.max(0, totalMs - brokerOperationMs - enrichmentMs),
          ),
          httpMs: round(httpMs),
          httpRequestCount,
          httpFailureCount,
          sources,
          credentialLookups,
          phasesMs: Object.fromEntries(
            Object.entries(phasesMs).map(([name, ms]) => [name, round(ms)]),
          ),
        });
      } catch {
        /* Diagnostics must not change the order result. */
      }
    },
  };
}

export class BrokerExecutor implements INodeExecutor {
  constructor(
    private readonly isolatedSubmit?: (
      nodeId: string,
      params: unknown,
    ) => Promise<IsolatedOrderResult>,
  ) {}

  private async submitIsolated(
    node: WorkflowNode,
    input: NodeInput,
    context?: NodeExecutionContext,
  ): Promise<NodeResult> {
    if (
      !this.isolatedSubmit ||
      !context ||
      context.nodeId !== node.id ||
      context.executionMode !== "live" ||
      context.isWarmingUp ||
      context.checkCancellation()
    )
      return resultFailure("Isolated submission unavailable");
    const params: unknown = context.resolveNodeParameters(node, input);
    const result = await this.isolatedSubmit(node.id, params);
    return result.status === "no_effect"
      ? resultFailure(FINANCIAL_REJECTIONS[result.reason])
      : resultSuccess(result);
  }

  /** Inactive synthetic boundary. Real transport requires separate account and adapter qualification. */
  async consumeIsolatedOrderDispatch(
    authority: import("../../live/redis/redisOwnershipAuthority").IsolatedRedisOwnershipAuthority,
    permit: import("../../live/eventLedger").DispatchPermit,
  ) {
    const { consumeIsolatedBrokerDispatch } =
      await import("../../live/redis/redisOwnershipAuthority");
    return consumeIsolatedBrokerDispatch(authority, permit);
  }
  readonly category = "Broker";

  async execute(
    node: WorkflowNode,
    input: NodeInput,
    context?: any,
    historicalRange?: AlpacaHistoricalRange,
  ): Promise<NodeResult> {
    if (this.isolatedSubmit) return this.submitIsolated(node, input, context);
    const orderOperation = ["place_order", "close_position"].includes(
      node.values?.operation,
    );
    const liveTiming: LiveExecutionTiming | undefined =
      LIVE_TIMING_ENABLED && orderOperation ? context?.liveTiming : undefined;
    if (liveTiming) liveTiming.orderRequested = true;
    const historical: HistoricalFetchMetrics | undefined =
      node.values?.operation === "get_candle"
        ? context?.historicalFetch
        : undefined;
    let timing = createBrokerTiming(
      orderOperation && (LOG || LIVE_TIMING_ENABLED),
      liveTiming,
      historical,
    );
    let managedOrder = false;
    let managedExecutionStarted = false;
    let timingStatus = "error";
    const startTime = Date.now();
    let idempotencyKey: string | null = null;
    let isOrderOperation = false;
    let shouldPersistRedisState = true;
    const userId = context?.userId ?? "system";
    const workflowId = context?.workflowId ?? "manual";
    let operation = "";
    let broker = "";
    let apiKeyRequest = false;
    let credentialLabel: string | undefined;
    let requestHost: string | undefined;
    let requestEnvironment: string | undefined;
    let fetchStart: number | undefined;
    let requestCount = () => 0;
    let readCancellation = false;
    let alpacaHistory: AlpacaHistoricalRange | undefined;
    const fence: LiveFinancialFence | undefined = context?.liveFinancialFence;
    let dispatched = false;
    let dispatchUncertain = false;
    let replyCanBindOwner = false;
    let pendingIntent: string | undefined;

    let preRegisteredClientOrderId: string | undefined;
    let preRegisteredClientAlgoId: string | undefined;
    let orderIds: OrderOwnerIds = {};
    let targetOrderId: string | undefined;
    let ownerRoute: string | undefined;
    let ownerEnvironment: string | undefined;
    const rejectedOrder = (ids: unknown) =>
      resultFailure("Broker rejected this order without a fill", {
        data: ids,
        details: {
          code: "ORDER_REJECTED",
          provider: broker,
          recoverable: false,
        },
      });
    const rememberOrderIds = (data: unknown) => {
      const extractor = getOrderOwnerExtractor(broker);
      if (!extractor) return;
      orderIds = {
        ...orderIds,
        ...Object.fromEntries(
          Object.entries(extractor(data)).filter(([, id]) => safeOrderId(id)),
        ),
      };
    };
    const retainOwner = (ids: OrderOwnerIds, symbol: string) =>
      OrderOwnerRegistry.saveOwner({
        source: `${broker}_trading`,
        userId,
        workflowId,
        nodeId: node.id,
        runId: context?.runId,
        reportingExecutionId:
          context?.reportingExecutionId ??
          (context?.executionMode === "live" ? context.executionId : undefined),
        symbol,
        createdAt: new Date().toISOString(),
        ...(ownerRoute && {
          routeKey: ownerRoute,
          environment: ownerEnvironment,
        }),
        ...ids,
      });
    const unknownOrder = (clientId?: string | null) => {
      const submittedId =
        ((broker === "alpaca" || broker === "dhan") &&
          operation === "place_order") ||
        (broker === "binance" && isOrderOperation)
          ? preRegisteredClientOrderId
          : undefined;
      const clientOrderId =
        submittedId ?? safeOrderId(clientId) ?? orderIds.clientOrderId;
      const observedClientOrderId =
        orderIds.clientOrderId !== clientOrderId
          ? orderIds.clientOrderId
          : undefined;
      const intentId = safeOrderId(idempotencyKey);
      const ids = {
        ...orderIds,
        ...(clientOrderId ? { clientOrderId } : {}),
        ...(preRegisteredClientAlgoId
          ? { clientAlgoId: preRegisteredClientAlgoId }
          : {}),
        ...(observedClientOrderId ? { observedClientOrderId } : {}),
        ...(intentId && intentId !== clientOrderId ? { intentId } : {}),
        ...(targetOrderId ? { targetOrderId } : {}),
      };
      const identity = Object.entries(ids)
        .map(([key, id]) => `${key} ${id}`)
        .join(", ");
      const message = `Broker operation requires reconciliation${identity ? " (" + identity + ")" : ""}. Check the exchange before submitting again.`;
      fence?.block({
        code: "ORDER_STATUS_UNKNOWN",
        message,
        nodeId: node.id,
        phase: "execute",
        retryable: false,
      });
      return resultFailure(message, {
        data: identity ? ids : null,
        details: {
          code: "ORDER_STATUS_UNKNOWN",
          provider: broker,
          recoverable: false,
        },
      });
    };
    let orderSymbol = "";
    try {
      const saved = node.values ?? {};
      const dynamic =
        fence && getFieldValueMode(saved, "operation") === "expression"
          ? context?.resolveNodeParameters?.(node, input)
          : undefined;
      const resolvedOperation: unknown = dynamic?.operation ?? saved.operation;
      operation =
        typeof resolvedOperation === "string" ? resolvedOperation : "";
      if (
        context?.isWarmingUp &&
        /^(place|modify|replace|cancel|close|liquidate)(_|$)/.test(operation)
      ) {
        return resultFailure("ORDER_DURING_WARMUP");
      }
      const brokerNode = node as WorkflowNode & { subCategory: string };
      broker = (brokerNode.subCategory ?? node.name ?? "").toLowerCase();
      if (historicalRange) {
        if (
          operation !== "get_candle" ||
          !usesLocalAlpacaHistory(broker) ||
          fence ||
          historicalRange.run.userId !== context?.userId
        ) {
          throw alpacaHistoryError(
            "HISTORICAL_FETCH_COORDINATION_UNAVAILABLE",
            "local_history_mode",
            "The verified local Alpaca historical mode is unavailable.",
          );
        }
        alpacaHistory = historicalRange;
      }
      // Classify supported managed operations before credential and authority checks.
      if (fence && supportsNativeBrokerOperation(broker, operation)) {
        managedOrder = true;
        const managedLiveTiming: LiveExecutionTiming | undefined =
          LIVE_TIMING_ENABLED ? context?.liveTiming : undefined;
        if (managedLiveTiming) managedLiveTiming.orderRequested = true;
        timing = createBrokerTiming(
          LIVE_TIMING_ENABLED,
          managedLiveTiming,
          undefined,
          true,
        );
        timing.configure(
          broker,
          operation,
          dynamic?.environment ?? saved.environment,
        );
      } else {
        timing.configure(broker, operation);
      }
      const credential_id = saved.credential_id;
      //shouldPersistRedisState = context?.executionMode === "live";

      if (!credential_id) {
        return resultFailure(
          `${broker || "Broker"} credential_id is required`,
          {
            details: {
              code: "BROKER_CREDENTIALS_UNAVAILABLE",
              provider: broker,
              recoverable: false,
            },
          },
        );
      }

      // Get broker config (in-memory lookup, no HTTP)
      const config = getBrokerConfig(broker);
      if (LOG) timing.source("brokerConfig", "in_memory_registry");
      if (!config) {
        return resultFailure(`Unsupported broker: ${broker}`, { data: null });
      }

      const op = config.operations[operation];
      if (!op) {
        return resultFailure(
          `Unsupported operation: ${operation} for ${broker}`,
          { data: null },
        );
      }
      const nonFinancialWrite = isNonFinancialBrokerWrite(broker, operation);
      const effectCapable = brokerOperationMayTrade(broker, operation, op);
      const dhanPlacement = broker === "dhan" && operation === "place_order";
      const binanceSubmission =
        broker === "binance" &&
        (operation === "place_order" || operation === "close_position");
      if (fence && effectCapable) {
        if (
          !fence.failure &&
          fence.native &&
          supportsNativeBrokerOperation(broker, operation)
        ) {
          const params =
            dynamic ??
            (context?.resolveNodeParameters
              ? context.resolveNodeParameters(node, input)
              : { ...saved, ...input });
          timing.configure(broker, operation, params.environment);
          const credential = params.credential_id ?? credential_id;
          if (typeof credential !== "string" || !credential.trim()) {
            return rejectUnverifiedFinancialEffect(
              fence,
              node.id,
              "Native broker order requires a saved credential",
            );
          }
          managedExecutionStarted = true;
          const managedTiming = timing.http && {
            http: timing.http,
            intentSelected: timing.orderDecision,
          };
          const result = await (async () => {
            if (broker === "binance" || broker === "dhan") {
              const { executeManagedBrokerOrder } =
                await import("../../brokers/managedOrder");
              const normalized = config.normalizeInput?.({ ...params }) ?? {
                ...params,
              };
              if (normalized.assetType === "crypto")
                BROKER_CAPABILITIES[broker]?.normalizeCryptoParams?.(
                  normalized,
                );
              return executeManagedBrokerOrder(
                broker,
                operation,
                node.id,
                normalized,
                credential,
                context,
                fence,
                managedTiming,
              );
            }
            const {
              executeManagedAlpacaCancel,
              executeManagedAlpacaClose,
              executeManagedAlpacaOrder,
            } = await import("../../brokers/alpaca/managedOrder");
            const execute =
              operation === "cancel_order"
                ? executeManagedAlpacaCancel
                : operation === "close_position"
                  ? executeManagedAlpacaClose
                  : executeManagedAlpacaOrder;
            return execute(
              node.id,
              params,
              credential,
              context,
              fence,
              managedTiming,
            );
          })();
          timingStatus =
            result.details?.code === "ORDER_STATUS_UNKNOWN"
              ? "unknown"
              : result.details?.code === "ORDER_REJECTED"
                ? "rejected"
                : result.status === "success" || result.status === "skipped"
                  ? result.status
                  : "error";
          return result;
        }
        return rejectUnverifiedFinancialEffect(
          fence,
          node.id,
          brokerAuthorityUnavailable(broker, operation),
        );
      }
      replyCanBindOwner =
        !op.validateResponse && !dhanPlacement && !binanceSubmission;

      timing.mark("parameters");
      if (LOG)
        timing.source("parameters", {
          nodeValues: "in_memory_node_snapshot",
          input: "in_memory_execution_input",
          resolution: context?.resolveNodeParameters
            ? "execution_context_resolver"
            : "node_values_input_merge",
        });
      readCancellation = op.supportsCancellation === true;

      // Resolve and merge node parameters with input data
      if (LOG)
        console.log(
          `🔧 [BROKER] Starting parameter resolution for node ${node.id}`,
        );
      let resolvedParams =
        dynamic ??
        (context?.resolveNodeParameters
          ? context.resolveNodeParameters(node, input)
          : { ...node.values, ...input });
      if (LOG)
        console.log(
          `🔧 [BROKER] Parameter resolution completed for node ${node.id}`,
        );

      resolvedParams =
        config.normalizeInput?.(resolvedParams) ?? resolvedParams;
      const exactAlpacaLookup =
        broker === "alpaca" &&
        operation === "get_order" &&
        (isAlpacaClientOrderId(resolvedParams.client_order_id) ||
          isCanonicalUuid(resolvedParams.order_id)) &&
        (resolvedParams.environment === "paper" ||
          resolvedParams.environment === "live");
      const exactBinanceLookup =
        broker === "binance" &&
        (operation === "get_order" || operation === "get_algo_order");
      const exactDhanLookup =
        broker === "dhan" &&
        (operation === "get_order_by_correlation_id" ||
          operation === "get_order_by_id");
      if (effectCapable)
        targetOrderId = safeOrderId(
          resolvedParams.order_id ?? resolvedParams.orderId,
        );

      // Config-driven crypto symbol normalization
      const brokerCap = BROKER_CAPABILITIES[broker];
      if (
        brokerCap?.normalizeCryptoParams &&
        resolvedParams.assetType === "crypto"
      ) {
        brokerCap.normalizeCryptoParams(resolvedParams);
      }
      context?.agentDataTrace?.(
        "broker_parameters",
        () => ({
          broker,
          operation,
          fields: toolInputFields(resolvedParams, operation),
        }),
        "debug",
      );
      const exactLookup =
        exactAlpacaLookup || exactBinanceLookup || exactDhanLookup;

      const signal =
        alpacaHistory?.signal ??
        (readCancellation || exactLookup ? context?.abortSignal : undefined);

      const noRedirects = Boolean(fence || effectCapable || exactLookup);

      const transformResponse =
        broker === "binance" &&
        (effectCapable || exactBinanceLookup || operation === "get_orders")
          ? [
              preserveBinanceOrderIds,
              ...[axios.defaults.transformResponse ?? []].flat(),
            ]
          : undefined;

      const client =
        noRedirects || signal || transformResponse
          ? (axios.create({
              signal,
              ...(noRedirects ? { maxRedirects: 0 } : {}),
              ...(transformResponse && { transformResponse }),
            }) as typeof axios)
          : axios;

      const transport = context?.agentDataTrace
        ? traceToolHttp(client, context.agentDataTrace, resolvedParams)
        : undefined;
      const requestForRole = (role?: BrokerHttpRole) => {
        const measured = timing.wrap(transport?.client ?? client, role);
        if (nonFinancialWrite || (!effectCapable && !fence)) return measured;
        return wrapBrokerRequests(measured, async (invoke, method) => {
          if (
            role !== "order_submit" &&
            !SUBMISSION_HTTP_METHODS.has(method.toLowerCase())
          )
            return invoke();
          if (fence) {
            throw new NodeResultError(
              rejectUnverifiedFinancialEffect(
                fence,
                node.id,
                "Managed streaming has no verified broker dispatch authority",
              ),
            );
          }
          if (dispatchUncertain)
            throw new Error("Previous broker request requires reconciliation");
          dispatched = true;
          try {
            const response = await invoke();
            if (!dhanPlacement && !binanceSubmission)
              rememberOrderIds(response.data);
            return response;
          } catch (error) {
            dispatchUncertain = true;
            unknownOrder();
            throw error;
          }
        });
      };
      let request = requestForRole();
      if (transport) requestCount = transport.requestCount;

      isOrderOperation =
        operation === "place_order" || operation === "close_position";
      if (isOrderOperation) orderSymbol = String(resolvedParams?.symbol || "");

      timing.mark("idempotency");
      if (isOrderOperation) {
        idempotencyKey = generateIdempotencyKey({
          workflowId,
          nodeId: node.id,
          runId: context?.runId ?? `manual-${Date.now()}`,
          symbol: resolvedParams.symbol ?? "",
          side:
            operation === "close_position"
              ? JSON.stringify([
                  "close",
                  broker,
                  credential_id,
                  resolvedParams.environment ?? "",
                ])
              : (resolvedParams.side ??
                resolvedParams.instruction ??
                resolvedParams.transactionType ??
                ""),
          quantity:
            operation === "close_position"
              ? resolvedParams.qty != null && resolvedParams.qty !== ""
                ? `qty:${resolvedParams.qty}`
                : resolvedParams.percentage != null &&
                    resolvedParams.percentage !== ""
                  ? `percentage:${resolvedParams.percentage}`
                  : "full"
              : ((broker === "binance" && resolvedParams.quoteOrderQty
                  ? `quote:${resolvedParams.quoteOrderQty}`
                  : undefined) ??
                resolvedParams.quantity ??
                resolvedParams.qty ??
                resolvedParams.percentage ??
                resolvedParams.notional ??
                "full"),
        });

        if (shouldPersistRedisState) {
          if (LOG)
            timing.source("idempotency", {
              storage: "redis_cache",
              outcome: "attempted",
            });
          const cached = await getOrderFromCache(
            userId,
            workflowId,
            idempotencyKey,
          );
          if (LOG)
            timing.source("idempotency", {
              storage: "redis_cache",
              outcome: cached ? `hit_${cached.status}` : "miss",
            });
          if (cached) {
            if (cached.status === "success") {
              if (LOG)
                console.log(
                  `🔒 [IDEMPOTENCY] Returning cached order: ${idempotencyKey}`,
                );
              timingStatus = "cached";
              return resultSuccess(cached.result, { meta: { cached: true } });
            }

            if (cached.status === "rejected") {
              timingStatus = "rejected";
              return {
                ...rejectedOrder(cached.result),
                meta: { cached: true },
              };
            }
            if (cached.status === "pending") {
              timingStatus = "pending";
              return { ...unknownOrder(), meta: { cached: true } };
            }
          }
        }
        resolvedParams._idempotencyKey = idempotencyKey;
      }

      timing.mark("credentials");
      if (LOG) timing.source("credentials", "not_resolved");
      alpacaHistory?.check();
      const credentialReadAt = alpacaHistory ? performance.now() : 0;

      const { credentials, version } = await CredentialManager.getCredentials(
        context?.userId,
        broker,
        credential_id,
        {
          useCache: shouldPersistRedisState,
          requireVersion: exactAlpacaLookup || Boolean(alpacaHistory),
          onLookup: timing.credentialLookup,
          ...(alpacaHistory && {
            signal: alpacaHistory.signal,
          }),
        },
      );

      alpacaHistory?.check();

      if (!credentials) {
        if (LOG) timing.source("credentials", "not_found_or_error");
        return resultFailure(`Credentials not found for ${broker}`, {
          details: {
            code: "BROKER_CREDENTIALS_UNAVAILABLE",
            provider: broker,
            recoverable: false,
          },
        });
      }

      // credential_id is the saved name: CredentialManager resolves it with eq("name", ...),
      // including on cache hits. Its returned payload contains no display-label field.
      credentialLabel =
        typeof credential_id === "string" ? credential_id : undefined;
      const creds = credentials.client_json;

      timing.mark("authentication");
      // Handle OAuth token refresh if needed
      let workingCreds = creds;
      if (config.authType === "oauth") {
        workingCreds = await refreshOAuthTokenIfNeeded(
          broker,
          creds,
          context?.userId,
          credential_id,
        );
      }

      // Build request to EXTERNAL broker API
      const baseUrl =
        typeof config.baseUrl === "function"
          ? config.baseUrl(workingCreds, resolvedParams)
          : config.baseUrl;

      const headers = await config.makeAuthHeaders(workingCreds);
      let verifyHistoricalCredential:
        | ((signal: AbortSignal) => Promise<void>)
        | undefined;
      if (alpacaHistory) {
        const apiKey = headers["APCA-API-KEY-ID"];
        if (!version || typeof apiKey !== "string" || !apiKey.trim()) {
          throw alpacaHistoryError(
            "BROKER_CREDENTIALS_UNAVAILABLE",
            "missing_credential_version",
            "A verified Alpaca credential is required for historical data.",
          );
        }
        alpacaHistory.run.bindCredential(version);
        let checkedAt = credentialReadAt;
        verifyHistoricalCredential = async (signal) => {
          const started = performance.now();
          const matches = await CredentialManager.matchesCredentialVersion(
            userId,
            broker,
            credential_id,
            version,
            signal,
          );
          signal.throwIfAborted();
          if (!matches) {
            throw alpacaHistoryError(
              "BROKER_CREDENTIALS_UNAVAILABLE",
              "credential_changed",
              "The Alpaca credential could not be revalidated for this historical range.",
            );
          }
          checkedAt = started;
        };
        request = scheduleAlpacaHistory(
          request,
          apiKey,
          {
            isFresh: () => performance.now() - checkedAt < 30_000,
            verify: verifyHistoricalCredential,
          },
          alpacaHistory,
        );
      }

      apiKeyRequest = config.authType === "api_key";
      requestHost = new URL(baseUrl).hostname;
      timing.setHost(requestHost);
      if (isOrderOperation && broker === "binance") {
        // The selected HTTP host, not an untrusted response field, identifies the market.
        const market =
          requestHost === "fapi.binance.com" ||
          requestHost === "demo-fapi.binance.com"
            ? "futures"
            : "spot";
        ownerEnvironment =
          requestHost === "api.binance.com" ||
          requestHost === "fapi.binance.com"
            ? "live"
            : "testnet";
        ownerRoute = brokerOrderOwnerRoute(
          "binance_trading",
          userId,
          ownerEnvironment,
          market,
          workingCreds.api_key,
        );
      } else if (isOrderOperation && broker === "dhan") {
        ownerEnvironment = resolveDhanEnvironment(workingCreds);
        ownerRoute = brokerOrderOwnerRoute(
          "dhan_trading",
          userId,
          ownerEnvironment,
          "orders",
          String(workingCreds.client_id ?? ""),
        );
      }
      if (
        isOrderOperation &&
        (broker === "binance" || broker === "dhan") &&
        !ownerRoute
      ) {
        throw new Error("Broker order attribution route is unavailable");
      }
      if (broker === "alpaca") {
        requestEnvironment =
          requestHost === "paper-api.alpaca.markets"
            ? "Paper Trading"
            : requestHost === "api.alpaca.markets"
              ? "Live Trading"
              : undefined;
      }

      timing.mark("requestPreparation");
      let data: any;
      let lookupObservation: unknown;
      let confirmedRejection = false;
      fetchStart = performance.now();

      const stageOrderProjection = async () => {
        if (!shouldPersistRedisState || !idempotencyKey) return;
        timing.orderDecision();
        pendingIntent = await cacheOrderIntent(
          userId,
          workflowId,
          idempotencyKey,
          broker,
        );
        if (!pendingIntent) throw new NodeResultError(unknownOrder());
        timing.orderIntentCached();
      };

      const preRegisterOwner = async (
        required: boolean,
        wireId: unknown,
        kind: "clientOrderId" | "clientAlgoId" = "clientOrderId",
      ) => {
        const clientId = typeof wireId === "string" ? wireId.trim() : "";
        if (required && !clientId)
          throw new Error("Client order ID is required before submission");
        if (clientId) {
          timing.mark("ownerBeforeRequest");
          if (LOG) timing.source("ownerBeforeRequest", "redis_queue");
          if (kind === "clientAlgoId") preRegisteredClientAlgoId = clientId;
          else preRegisteredClientOrderId = clientId;
          try {
            await retainOwner({ [kind]: clientId }, orderSymbol);
          } catch (err) {
            console.warn(
              "Failed to pre-save order-owner mapping",
              safeToolError(err),
            );
            if (required) throw err;
          }
        }
      };

      if (op.execute) {
        if (isOrderOperation) await stageOrderProjection();
        if (op.preRegisterOrderOwner)
          await preRegisterOwner(true, resolvedParams._idempotencyKey);
        if (LOG)
          console.log(`📤 [BROKER] Executing custom ${broker}.${operation}`);
        timing.mark("brokerOperation");
        data = await op.execute({
          input: resolvedParams,
          creds: workingCreds,
          baseUrl,
          headers,
          request,
          requestForRole:
            LIVE_TIMING_ENABLED && orderOperation ? requestForRole : undefined,
        });
      } else {
        const path =
          typeof op.path === "function"
            ? op.path(resolvedParams, workingCreds)
            : op.path;

        const url = `${baseUrl}${path}`;
        const params = op.makeParams?.(resolvedParams, workingCreds) ?? {};
        const body = op.makeBody
          ? await op.makeBody(resolvedParams, workingCreds)
          : undefined;
        if (isOrderOperation) await stageOrderProjection();
        if (operation === "place_order") {
          if (broker === "binance") {
            if (params.clientAlgoId !== undefined)
              await preRegisterOwner(true, params.clientAlgoId, "clientAlgoId");
            else await preRegisterOwner(true, params.newClientOrderId);
          } else {
            await preRegisterOwner(
              broker === "alpaca" || dhanPlacement,
              dhanPlacement
                ? extractDhanOrderOwnerIds(body).clientOrderId
                : resolvedParams._idempotencyKey,
            );
          }
        }

        timing.mark("requestPreparation");
        if (LOG) console.log(`📤 [BROKER] Executing ${broker}.${operation}`);

        // Check if pagination is enabled and requested
        const autoPaginate = resolvedParams.auto_paginate !== false; // Default true
        const maxPages =
          alpacaHistory?.pageLimit ?? (Number(resolvedParams.max_pages) || 100);
        const pagination = op.pagination;
        context?.agentDataTrace?.(
          "broker_options",
          () => ({
            broker,
            operation,
            effectiveOptions: {
              auto_paginate: autoPaginate,
              max_pages: maxPages,
              paginationEnabled: !!pagination?.enabled,
            },
          }),
          "debug",
        );

        timing.mark("brokerOperation");
        if (alpacaHistory && (!pagination?.enabled || !autoPaginate)) {
          throw alpacaHistoryError(
            "HISTORICAL_PAGINATION_INCOMPLETE",
            "pagination_unavailable",
            "Automatic pagination is required for a complete Alpaca historical range.",
          );
        }
        if (pagination?.enabled && autoPaginate) {
          // Execute with automatic pagination
          data = await this.executeWithPagination(
            op,
            url,
            headers,
            params,
            body,
            resolvedParams,
            pagination,
            maxPages,
            broker,
            operation,
            context?.agentDataTrace,
            request,
            alpacaHistory?.signal ??
              (readCancellation ? context?.abortSignal : undefined),
            config.toolContract?.supports(operation)
              ? context?.dataContext?.getStats()?.maxSizeBytes
              : undefined,
            historical,
            alpacaHistory,
          );
        } else {
          if (exactLookup && !version)
            throw new Error(
              "Broker credential version unavailable for exact order lookup",
            );
          // Single request (no pagination or disabled)
          const response = await request({
            method: op.method,
            url,
            headers: body
              ? { ...headers, "Content-Type": "application/json" }
              : headers,
            params,
            data: body,
            timeout: 30000,
          });

          if (exactLookup) lookupObservation = response.data;
          const transformStarted = historical ? performance.now() : 0;
          if (effectCapable || exactLookup) {
            confirmedRejection =
              op.validateResponse?.(response.data, resolvedParams, body) ===
              "confirmed_rejection";
          }
          if (dhanPlacement) {
            const observed = extractDhanOrderOwnerIds(response.data);
            if (
              !preRegisteredClientOrderId ||
              !agreesWithDhanCorrelationId(
                response.data,
                preRegisteredClientOrderId,
              )
            ) {
              throw new Error(
                "Dhan placement receipt has a different correlation ID",
              );
            }
            if (!safeOrderId(observed.orderId))
              throw new Error("Dhan placement receipt has no exact order ID");
            rememberOrderIds(response.data);
            orderIds.clientOrderId = preRegisteredClientOrderId;
          }
          replyCanBindOwner = !binanceSubmission;
          if (
            exactLookup &&
            (!version ||
              !(await CredentialManager.matchesCredentialVersion(
                userId,
                broker,
                credential_id,
                version,
                signal,
              )))
          ) {
            throw new Error(
              "Broker credential changed during exact order lookup",
            );
          }
          data = op.transformResult
            ? op.transformResult(response.data, resolvedParams, response)
            : response.data;
          if (historical)
            historical.transformationMs += performance.now() - transformStarted;
        }
      }

      if (dispatchUncertain)
        throw new Error("Previous broker request requires reconciliation");
      if (isOrderOperation) rememberOrderIds(data);
      if (op.finalizeResult) {
        const started = historical ? performance.now() : 0;
        try {
          data = await op.finalizeResult(data, {
            input: resolvedParams,
            creds: workingCreds,
            baseUrl,
            headers,
            request,
          });
        } finally {
          if (historical)
            historical.brokerPostprocessMs += performance.now() - started;
        }
      }
      if (alpacaHistory && verifyHistoricalCredential) {
        alpacaHistory.check();
        await verifyHistoricalCredential(alpacaHistory.signal);
        alpacaHistory.check();
      }

      timing.mark("responseProcessing");
      context?.agentDataTrace?.("broker_fetch", () => ({
        durationMs: performance.now() - fetchStart!,
        broker,
        operation,
        requestCount: requestCount(),
        transformedRowCount:
          operation === "get_candle"
            ? historicalRowCount(data, resolvedParams.symbol)
            : null,
      }));
      fetchStart = undefined;
      if (LOG)
        console.log(
          `✅ [BROKER] ${broker}.${operation} completed successfully`,
        );

      if (binanceSubmission) {
        const observed = extractBinanceOrderOwnerIds(data);
        const symbol =
          data && typeof data === "object" ? data.symbol : undefined;
        const matchingIdentity = preRegisteredClientAlgoId
          ? observed.clientAlgoId === preRegisteredClientAlgoId &&
            !!safeOrderId(observed.algoId)
          : !!preRegisteredClientOrderId &&
            observed.clientOrderId === preRegisteredClientOrderId &&
            !!safeOrderId(observed.orderId);
        if (
          !matchingIdentity ||
          typeof symbol !== "string" ||
          symbol.toUpperCase() !== orderSymbol.toUpperCase()
        ) {
          throw new Error(
            "Binance submission receipt has a different or unconfirmed identity",
          );
        }
        rememberOrderIds(data);
        replyCanBindOwner = true;
      }
      let boundDhanOwner: OrderOwnerIds | undefined;
      if (operation === "place_order" && !confirmedRejection) {
        if (dhanPlacement && orderIds.orderId && orderIds.clientOrderId) {
          await retainOwner(orderIds, orderSymbol);
          boundDhanOwner = orderIds;
        }
        timing.mark("enrichment");
        data = await this.enrichPlacedOrder({
          broker,
          data,
          config,
          baseUrl,
          headers,
          workingCreds,
          request,
          clientOrderId: dhanPlacement ? preRegisteredClientOrderId : undefined,
        });
      }

      timing.mark("ownerAfterRequest");
      if (isOrderOperation) {
        if (LOG) timing.source("ownerAfterRequest", "redis_queue");
        rememberOrderIds(data);
        if (dispatched && !Object.keys(orderIds).length)
          throw new Error("Broker order identity unconfirmed");
        if (
          !boundDhanOwner ||
          orderIds.exchangeOrderId !== boundDhanOwner.exchangeOrderId
        ) {
          await retainOwner(orderIds, orderSymbol);
        }
      }

      const normalized = confirmedRejection
        ? rejectedOrder(orderIds)
        : createSuccessOutput(data);
      if (exactAlpacaLookup && version) {
        const environment: unknown = resolvedParams.environment;
        const clientId: unknown = resolvedParams.client_order_id;
        const orderId: unknown = resolvedParams.order_id;
        const replyOrderId =
          lookupObservation &&
          typeof lookupObservation === "object" &&
          "id" in lookupObservation
            ? lookupObservation.id
            : undefined;
        const identity = isAlpacaClientOrderId(clientId)
          ? {
              clientOrderId: clientId,
              legacyOrderId: isCanonicalUuid(replyOrderId)
                ? replyOrderId
                : undefined,
            }
          : isCanonicalUuid(orderId)
            ? { orderId }
            : undefined;
        let nativeDisposition = "unconfirmed";
        let nativeScopeKey: string | undefined;
        if (
          (environment === "paper" || environment === "live") &&
          identity &&
          isCanonicalUuid(userId) &&
          isCanonicalUuid(version.id)
        ) {
          const [
            { recoverNativeFinancialObservation },
            { readManagedAlpacaObservation, readManagedAlpacaCloseObservation },
          ] = await Promise.all([
            import("../../live/redis/nativeFinancialAuthority"),
            import("../../brokers/alpaca/managedOrder"),
          ]);
          const scope = nativeCredentialScope(userId, version.id, environment);
          const phase = await recoverNativeFinancialObservation(
            scope,
            identity,
            (body) => readManagedAlpacaObservation(lookupObservation, body),
            () =>
              CredentialManager.matchesCredentialVersion(
                userId,
                "alpaca",
                credential_id,
                version,
              ),
            (body) =>
              readManagedAlpacaCloseObservation(lookupObservation, body),
            version,
            { workflowId: context?.workflowId },
          ).catch(() => undefined);
          if (phase) {
            nativeDisposition = phase;
            nativeScopeKey = nativeCredentialKey(scope);
          }
        }
        normalized.meta = {
          ...normalized.meta,
          orderLookup: {
            broker,
            environment: resolvedParams.environment,
            credentialId: version.id,
            credentialVersion: version.updatedAt,
            nativeDisposition,
            ...(nativeScopeKey && {
              nativeScopeKind: "credential-v1",
              nativeScopeKey,
            }),
          },
        };
      }
      if (
        version &&
        ((broker === "binance" && operation === "get_order") ||
          (broker === "dhan" && exactDhanLookup))
      ) {
        const { reconcileManagedBrokerLookup } =
          await import("../../brokers/managedOrder");
        const recovered = await reconcileManagedBrokerLookup(
          broker,
          userId,
          credential_id,
          version,
          workingCreds,
          resolvedParams,
          lookupObservation,
          context?.workflowId,
          signal,
        ).catch(() => undefined);
        if (recovered)
          normalized.meta = {
            ...normalized.meta,
            orderLookup: {
              broker,
              environment: recovered.environment,
              credentialId: version.id,
              credentialVersion: version.updatedAt,
              nativeDisposition: recovered.phase,
              nativeScopeKind: "credential-v1",
              nativeScopeKey: recovered.scopeKey,
            },
          };
      }
      timing.mark("orderCache");
      if (shouldPersistRedisState && isOrderOperation && idempotencyKey) {
        if (LOG) timing.source("orderCache", "redis_cache");
        const confirmed = await updateOrderCache(
          userId,
          workflowId,
          idempotencyKey,
          confirmedRejection ? "rejected" : "success",
          confirmedRejection ? orderIds : data,
          orderIds.orderId ?? orderIds.algoId ?? orderIds.exchangeOrderId,
          pendingIntent,
        );
        if (!confirmed) throw new Error("Order cache settlement unconfirmed");
      }

      timing.mark("result");
      timingStatus = confirmedRejection ? "rejected" : "success";
      return normalized;
    } catch (error) {
      if (managedExecutionStarted) {
        if (
          fence?.failure?.code === "ORDER_STATUS_UNKNOWN" ||
          error instanceof OrderSubmissionUnknownError
        )
          timingStatus = "unknown";
        throw error;
      }
      if (dispatched || error instanceof OrderSubmissionUnknownError) {
        timingStatus = "unknown";
        const result = unknownOrder(
          error instanceof OrderSubmissionUnknownError
            ? error.clientOrderId
            : undefined,
        );
        // Retain IDs recovered from the reply even if transformation or persistence failed.
        if (
          isOrderOperation &&
          replyCanBindOwner &&
          Object.keys(orderIds).length
        ) {
          await retainOwner(orderIds, orderSymbol).catch((err) =>
            console.warn(
              "Order-owner evidence write unconfirmed",
              safeToolError(err),
            ),
          );
        }
        return result;
      }
      if (error instanceof NodeResultError) return error.result;
      if (alpacaHistory) {
        alpacaHistory.check();
        if (error instanceof ToolInputError) {
          return resultFailure(error.message, {
            details: {
              code: "INVALID_INPUT",
              provider: broker,
              field: error.issues[0]?.field,
            },
          });
        }
        const status = axios.isAxiosError(error)
          ? error.response?.status
          : undefined;
        return alpacaHistoryError(
          "HISTORICAL_FETCH_FAILED",
          status === 401 || status === 403
            ? "calendar_authorization"
            : "provider_output",
          "Alpaca could not finalize the historical range.",
          { status },
        ).result;
      }
      if (
        readCancellation &&
        (context?.abortSignal?.aborted || axios.isCancel(error))
      )
        throw error;
      timing.mark("errorHandling");
      if (fetchStart !== undefined)
        context?.agentDataTrace?.("broker_fetch", {
          durationMs: performance.now() - fetchStart,
          operation,
          success: false,
        });
      console.error(`❌ [BROKER] Execution failed:`, safeToolError(error));
      const diagnostics = safeToolError(error);
      const providerCode = axios.isAxiosError(error)
        ? error.response?.data?.code
        : undefined;
      let enrichedError = isBrokerAuthError(error)
        ? error.message
        : "Broker operation failed";
      if (diagnostics.code === "RESOURCE_LIMIT")
        enrichedError = "Historical data exceeds the run memory budget";
      if (providerCode === -4120) {
        enrichedError =
          "Conditional order types must use the algoOrder endpoint";
      }

      if (
        apiKeyRequest &&
        axios.isAxiosError(error) &&
        error.response?.status === 401 &&
        !isBrokerAuthError(error)
      ) {
        enrichedError = formatBrokerAuthenticationFailure({
          provider: broker,
          nodeName:
            node.displayName ||
            node.data?.displayName ||
            node.id ||
            node.name ||
            "Broker",
          operation,
          credentialLabel,
          environment: requestEnvironment,
          requestHost,
        });
      }

      if (pendingIntent && idempotencyKey) {
        if (LOG) timing.source("orderCache", "redis_cache");
        await updateOrderCache(
          userId,
          workflowId,
          idempotencyKey,
          "failed",
          {
            error: enrichedError,
          },
          undefined,
          pendingIntent,
        ).catch((err) =>
          console.warn(
            "Unattempted order cache write unconfirmed",
            safeToolError(err),
          ),
        );
      }

      if (isBrokerAuthError(error)) {
        return resultFailure(error.message, {
          data: null,
          details: {
            code: error.code,
            provider: error.provider,
            recoverable: error.recoverable,
          },
        });
      }

      const normalized = createErrorOutput(enrichedError, {
        nodeId: node.id,
        nodeName: node.name,
        category: this.category,
        startTime,
      });
      normalized.details = {
        status: diagnostics.httpStatus,
        code: diagnostics.code,
        ...(typeof providerCode === "number" && Number.isFinite(providerCode)
          ? { response: { providerCode } }
          : {}),
      };
      return normalized;
    } finally {
      if (
        historical ||
        ((orderOperation || managedOrder) && (LOG || LIVE_TIMING_ENABLED))
      )
        timing.finish({
          workflowId,
          nodeId: node.id,
          runId: context?.runId ?? context?.executionId,
          executionId: context?.reportingExecutionId ?? context?.executionId,
          broker,
          operation,
          status: timingStatus,
        });
    }
  }

  private async enrichPlacedOrder(input: {
    broker: string;
    data: unknown;
    config: NonNullable<ReturnType<typeof getBrokerConfig>>;
    baseUrl: string;
    headers: Record<string, string>;
    workingCreds: unknown;
    request?: typeof axios;
    clientOrderId?: string;
  }): Promise<unknown> {
    const enrichment = getPlaceOrderEnrichment(input.broker);
    if (!enrichment) return input.data;

    const orderId = enrichment.getOrderId(input.data);
    if (!orderId) return input.data;

    const op = input.config.operations[enrichment.operation];
    if (!op) {
      console.warn(
        `⚠️ [BROKER] Missing ${input.broker}.${enrichment.operation} enrichment operation`,
      );
      return input.data;
    }

    const attempts = Math.max(1, enrichment.pollAttempts ?? 1);
    const delayMs = Math.max(0, enrichment.pollDelayMs ?? 0);

    let enrichedData = input.data;
    let enriched = false;
    let lastError: unknown;

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        if (attempt > 1 && delayMs > 0) {
          await this.delay(delayMs);
        }

        const params = { orderId };
        const path =
          typeof op.path === "function"
            ? op.path(params, input.workingCreds)
            : op.path;
        const url = `${input.baseUrl}${path}`;
        const queryParams = op.makeParams?.(params, input.workingCreds) ?? {};
        const body = op.makeBody
          ? await op.makeBody(params, input.workingCreds)
          : undefined;

        const response = await (input.request ?? axios)({
          method: op.method,
          url,
          headers: body
            ? { ...input.headers, "Content-Type": "application/json" }
            : input.headers,
          params: queryParams,
          data: body,
          timeout: 30000,
        });

        const detail = op.transformResult
          ? op.transformResult(response.data, params, response)
          : response.data;

        if (
          input.clientOrderId &&
          !agreesWithDhanCorrelationId(
            Array.isArray(detail) ? detail[0] : detail,
            input.clientOrderId,
          )
        ) {
          throw new Error("Dhan order detail has a different correlation ID");
        }

        // Validate each Dhan poll against the last accepted identity, not only the initial ACK.
        const previous = input.broker === "dhan" ? enrichedData : input.data;
        const merged = enrichment.merge(previous, detail);
        if (merged !== previous) {
          enrichedData = merged;
          enriched = true;
        }
      } catch (err) {
        lastError = err;
      }
    }

    if (!enriched && lastError) {
      console.warn(
        `⚠️ [BROKER] Failed to enrich ${input.broker}.place_order response`,
        safeToolError(lastError),
      );
    }

    return enriched ? enrichedData : input.data;
  }

  private async executeWithPagination(
    op: BrokerOperation,
    baseUrl: string,
    headers: Record<string, string>,
    baseParams: Record<string, any>,
    body: any,
    resolvedParams: any,
    pagination: PaginationConfig,
    maxPages: number,
    broker: string,
    operation: string,
    trace?: ToolExecutionTrace,
    request: typeof axios = axios,
    signal?: AbortSignal,
    maxBytes?: number,
    historical?: HistoricalFetchMetrics,
    alpacaHistory?: AlpacaHistoricalRange,
  ): Promise<any> {
    type RequestParams = Record<string, any>;
    const allData: Record<string, any[]> = Object.create(null);
    let pageToken: string | null = null;
    let requestCount = 0;
    let receivedBytes = 0;
    alpacaHistory?.start(baseParams);

    do {
      signal?.throwIfAborted();
      // Add page token if we have one
      const pageParams: RequestParams = {
        ...baseParams,
        ...(pageToken ? { [pagination.paramField]: pageToken } : {}),
      };
      alpacaHistory?.checkNextPage(pageParams[pagination.paramField]);

      // Rate limit between requests (except first)
      if (requestCount > 0 && !alpacaHistory) {
        const started = historical ? performance.now() : 0;
        try {
          await delay(RATE_LIMIT_DELAY_MS, undefined, { signal });
        } catch (error) {
          signal?.throwIfAborted();
          throw error;
        } finally {
          if (historical)
            historical.paginationWaitMs += performance.now() - started;
        }
      }

      signal?.throwIfAborted();
      const pageStart = performance.now();
      trace?.(
        "broker_page_request",
        () => ({
          page: requestCount + 1,
          request: {
            query: toolInputFields(pageParams, operation),
            body: toolInputFields(body, operation, true),
          },
        }),
        "debug",
      );
      const response = await request({
        method: op.method,
        url: baseUrl,
        headers: body
          ? { ...headers, "Content-Type": "application/json" }
          : headers,
        params: pageParams,
        data: body,
        timeout: 30000,
      });

      // Extract data from response
      const responseData = response.data;
      try {
        op.validateResponse?.(responseData, resolvedParams);
      } catch (error) {
        if (!alpacaHistory) throw error;
        throw alpacaHistoryError(
          "HISTORICAL_PAGINATION_INVALID",
          "invalid_page",
          "Alpaca returned a malformed historical page.",
        );
      }
      const pageData = responseData[pagination.dataField];
      alpacaHistory?.accept(
        pageData,
        responseData[pagination.tokenField],
        pageParams,
        resolvedParams.assetType,
      );
      if (maxBytes !== undefined) {
        receivedBytes += Buffer.byteLength(
          JSON.stringify(pageData) ?? "",
          "utf8",
        );
        if (receivedBytes > maxBytes)
          throw Object.assign(
            new Error("Historical data exceeds the run memory budget"),
            { code: "RESOURCE_LIMIT" },
          );
      }

      // Merge data based on strategy
      if (pagination.mergeStrategy === "concat") {
        if (typeof pageData === "object" && !Array.isArray(pageData)) {
          Object.entries(pageData).forEach(([symbol, value]) => {
            if (Array.isArray(value)) {
              const key = alpacaHistory ? baseParams.symbols : symbol;
              const merged = (allData[key] ??= []);
              for (const row of value) merged.push(row);
            }
          });
        }
      }

      // Get next page token
      pageToken = responseData[pagination.tokenField] || null;
      requestCount++;
      if (historical) historical.completedPages++;

      trace?.("broker_page", () => ({
        page: requestCount,
        durationMs: performance.now() - pageStart,
        rawRowCount:
          operation === "get_candle"
            ? historicalRowCount(responseData, resolvedParams.symbol)
            : null,
        hasNextPage: !!pageToken,
      }));
    } while (pageToken && requestCount < maxPages);

    if (alpacaHistory && pageToken)
      throw historicalBudgetError("range", "pages", maxPages);

    // Build merged response for transformResult
    const mergedResponse = {
      [pagination.dataField]: allData,
      next_page_token: pageToken,
    };

    // Transform and add pagination metadata
    const transformStarted = historical ? performance.now() : 0;
    const transformed = op.transformResult
      ? op.transformResult(mergedResponse, resolvedParams)
      : mergedResponse;
    if (historical)
      historical.transformationMs += performance.now() - transformStarted;

    return {
      ...transformed,
      pages_fetched: requestCount,
      pagination_complete: !pageToken,
    };
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
