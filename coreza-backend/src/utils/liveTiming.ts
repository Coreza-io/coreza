import client from "prom-client";
import { LOG } from "./logging";
import { liveClocksHealthy } from "./liveClockHealth";
import type { BrokerHttpRole } from "../brokers/types";

// Reuse the existing startup logging switch; no separate timing-enable setting.
export const LIVE_TIMING_ENABLED = LOG;
const traceRate = Number(process.env.LIVE_TIMING_TRACE_SAMPLE_RATE ?? 0);
const buckets = [0.0001, 0.00025, 0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30];
const queueAgeBuckets = [...buckets, 60, 120, 300, 900, 3600, 86400];
export type LiveEventKind = "tick" | "bar" | "aggregated_bar" | "order" | "other";
// Wire contract mirrored in market-stream-service/src/utils/liveTiming.ts.
export interface LiveTimingEnvelope {
  gatewayReceivedAt: number;
  eventKind: LiveEventKind;
  gatewayGeneration: string;
  clockVerified?: boolean;
  barEligibleAt?: number;
}
export interface LiveExecutionTiming {
  eventKind: LiveEventKind;
  startedAt: number;
  executionStartedAt: number;
  executionStartedEpoch: number;
  executionStartClockVerified?: boolean;
  ingress?: LiveTimingEnvelope;
  orderRequested?: boolean;
  submitted: boolean;
  outcome: string;
  trace?: LiveTrace;
}

type LiveTraceStage = "admissionWriteSettled" | "executionStart" | "executionSettled" | "outcomeWriteSettled" | "ackSettled";
export interface LiveBrokerRequestTrace {
  role: BrokerHttpRole;
  broker: string;
  environment: string;
  operation: string;
  operationStartedMs: number;
  requestOffsetMs: number;
  durationMs?: number;
  outcome?: string;
}
interface LiveTrace {
  runId?: string;
  ackOutcome?: "success" | "missing" | "error";
  outcomeRecorded?: boolean;
  marks: Partial<Record<LiveTraceStage, number>>;
  brokerRequests?: LiveBrokerRequestTrace[];
  brokerOrder?: {
    decision?: number;
    intentCacheWritten?: number;
    requestStarted?: number;
    requestSettled?: number;
    outcome: string;
  };
}

export function sampleLiveTrace(): LiveTrace | undefined {
  if (LIVE_TIMING_ENABLED && traceRate > 0 && traceRate <= 1 && Math.random() < traceRate) return { marks: {} };
}

export function markLiveTrace(timing: LiveExecutionTiming | undefined, stage: LiveTraceStage, at?: number): void {
  if (timing?.trace) timing.trace.marks[stage] ??= (at ?? timingNow()) - timing.startedAt;
}

export function liveProvider(orderingDomain: string): string {
  const provider = orderingDomain.split(/[_:]/, 1)[0];
  return ["alpaca", "binance", "dhan", "schwab"].includes(provider) ? provider : "other";
}

const barTypes = new Set(["bar", "kline", "daily_bar", "continuousKline"]);
const orderTypes = new Set(["order", "order_update", "algo_update", "account_update", "account_config_update", "margin_call", "listen_key_expired"]);
const tickTypes = new Set(["tick", "trade", "aggTrade", "quote", "ticker", "full", "index", "miniTicker", "bookTicker", "depth", "depthUpdate", "24hrTicker", "markPriceUpdate"]);
export function liveEventKind(type: unknown): LiveEventKind {
  // Metadata is optional/untrusted; never coerce objects or return them as labels.
  if (typeof type !== "string") return "other";
  if (type === "aggregated_bar") return type;
  if (barTypes.has(type)) return "bar";
  if (orderTypes.has(type)) return "order";
  return tickTypes.has(type) ? "tick" : "other";
}

function histogram(name: string, help: string) {
  return new client.Histogram({ name, help, buckets, labelNames: ["event_kind", "outcome"] });
}
export const liveQueueDelay = histogram("coreza_live_queue_delay_seconds", "Approximate Redis stream append to execution start; requires verified clocks");
export const liveExecution = histogram("coreza_live_execution_seconds", "Per-event reset/preload through engine completion including required indicator flush");
export const liveRunnerCycle = histogram("coreza_live_runner_cycle_seconds", "Per-event admission through finalization/ACK; excludes stream reads and batch parsing");
export const liveReceiptToDecision = histogram("coreza_live_receipt_to_decision_seconds", "Approximate Coreza receipt (bar eligibility for aggregated bars) to engine completion");
export const liveReceiptToSubmit = histogram("coreza_live_receipt_to_submit_seconds", "Approximate Coreza receipt (bar eligibility for aggregated bars) to first submission request");
export const liveSignalToSubmit = histogram("coreza_live_signal_to_submit_seconds", "Execution start to first submission request; nested within execution");
export const liveOrderDecision = histogram("coreza_live_receipt_to_order_decision_seconds", "Approximate gateway receipt (bar eligibility for aggregated bars) to order intent selection");
export const liveOrderDecisionToSubmit = histogram("coreza_live_order_decision_to_submit_seconds", "Order intent selection to the first submission request within each broker invocation");
export const liveStreamToRead = new client.Histogram({ name: "coreza_live_stream_to_read_seconds", help: "Approximate Redis stream append to runner read or reclaim; requires verified clocks", buckets: queueAgeBuckets, labelNames: ["event_kind", "outcome"] });
export const liveRunnerByOrderPath = new client.Histogram({ name: "coreza_live_runner_by_order_path_seconds", help: "Runner cycle grouped by observed broker order path", buckets, labelNames: ["provider", "event_kind", "engine", "order_path", "outcome"] });
const liveHistoryPublishDelay = new client.Histogram({ name: "coreza_live_history_publish_delay_seconds", help: "Approximate Redis run completion to successful SQL upsert response; requires verified clocks", buckets: queueAgeBuckets });
const historyBytes = new client.Histogram({
  name: "coreza_live_history_bytes", help: "UTF-8 result, estimated RESP2 pipeline or JSON request body bytes",
  buckets: [256, 1024, 4096, 16384, 65536, 262144, 1048576, 2097152, 4194304, 8388608, 16777216, 67108864],
  labelNames: ["queue", "stage"],
});
const historyRows = new client.Counter({
  name: "coreza_live_history_rows_total", help: "RunSync observations including retries. Only cleaned counts confirmed removals",
  labelNames: ["queue", "stage"],
});
const historyAge = new client.Histogram({
  name: "coreza_live_history_candidate_age_seconds", help: "Age since terminal write timestamp at fetch, verified clocks only",
  buckets: queueAgeBuckets, labelNames: ["queue"],
});
export const liveIndicatorDirtyKeys = new client.Histogram({ name: "coreza_live_indicator_dirty_keys", help: "Dirty keys at the start of each live indicator flush attempt", buckets: [0, 1, 2, 5, 10, 25, 50, 100, 250, 500, 1000] });
export const liveStage = new client.Histogram({ name: "coreza_live_stage_seconds", help: "Local monotonic stage wall time; stages can be nested", buckets, labelNames: ["stage", "outcome"] });
export const liveEvents = new client.Counter({ name: "coreza_live_events_total", help: "Observed live event dispositions; not proof of lossless provider delivery", labelNames: ["stage", "outcome"] });
const nativeFinancialBytes = new client.Gauge({ name: "coreza_live_financial_root_bytes", help: "Most recently confirmed native financial state size" });
const nativeFinancialActions = new client.Gauge({ name: "coreza_live_financial_root_actions", help: "Most recently confirmed native financial action count" });
const nativeFinancialPhase = new client.Gauge({ name: "coreza_live_financial_root_phase_actions", help: "Confirmed native action count by phase", labelNames: ["phase"] });
const nativeFinancialStorage = new client.Gauge({ name: "coreza_live_financial_storage_bytes", help: "Most recently observed native financial storage sizes", labelNames: ["kind"] });
const nativeFinancialAge = new client.Gauge({ name: "coreza_live_financial_oldest_unresolved_seconds", help: "Age of the oldest unresolved source entry" });
const nativeArchiveCount = new client.Gauge({ name: "coreza_live_financial_archive_actions", help: "Confirmed terminal archive action count" });
const nativeArchiveCandidates = new client.Gauge({ name: "coreza_live_financial_archive_candidates", help: "Terminal hot-root actions awaiting settlement evidence or archive capacity" });
const nativeArchiveCandidateAge = new client.Gauge({ name: "coreza_live_financial_archive_oldest_candidate_seconds", help: "Age of the oldest terminal hot-root archive candidate by source entry" });
export function observeNativeArchiveCandidates(count: number, oldestSeconds: number) {
  if (!LIVE_TIMING_ENABLED) return;
  try {
    nativeArchiveCandidates.set(count);
    nativeArchiveCandidateAge.set(oldestSeconds);
  } catch { /* Observer isolation. */ }
}
export function observeNativeFinancialRoot(bytes: number, actions: number, limit: number, phases: Record<string, number>,
  age: number, archived: number, archiveBytes: number): void {
  if (!LIVE_TIMING_ENABLED) return;
  try {
    nativeFinancialBytes.set(bytes);
    nativeFinancialActions.set(actions);
    for (const [phase, count] of Object.entries(phases)) nativeFinancialPhase.set({ phase }, count);
    nativeFinancialStorage.set({ kind: "root_limit" }, limit);
    nativeFinancialStorage.set({ kind: "root_headroom" }, limit - bytes);
    nativeFinancialStorage.set({ kind: "archive" }, archiveBytes);
    nativeFinancialAge.set(age);
    nativeArchiveCount.set(archived);
  } catch { /* Observer isolation. */ }
}
export function observeNativeFinancialStorage(used: number, limit: number, aof: number, archiveLimit: number) {
  if (!LIVE_TIMING_ENABLED) return;
  try {
    nativeFinancialStorage.set({ kind: "redis_memory" }, used);
    nativeFinancialStorage.set({ kind: "redis_maxmemory" }, limit);
    nativeFinancialStorage.set({ kind: "redis_aof" }, aof);
    nativeFinancialStorage.set({ kind: "archive_limit" }, archiveLimit);
  } catch { /* Observer isolation. */ }
}
const clockSamples = new client.Counter({ name: "coreza_live_clock_samples_total", help: "Cross-clock sample eligibility", labelNames: ["stage", "outcome"] });
export const orderSubmitHttp = new client.Histogram({ name: "coreza_order_submit_http_seconds", help: "Each classified order submission HTTP attempt through response/error; excludes enrichment", buckets, labelNames: ["broker", "operation", "outcome", "path"] });
const brokerHttpLabels = ["broker", "operation", "environment", "role", "outcome", "path"] as const;
export const orderHttpByRole = new client.Histogram({ name: "coreza_order_http_role_seconds", help: "Order HTTP request duration by bounded request role", buckets, labelNames: brokerHttpLabels });
const orderHttpRequests = new client.Counter({ name: "coreza_order_http_requests_total", help: "Settled order HTTP requests by bounded request role", labelNames: brokerHttpLabels });
export const orderPreSubmit = new client.Histogram({ name: "coreza_order_pre_submit_seconds", help: "Time in brokerOperation before the first submission attempt per invocation", buckets, labelNames: ["broker", "operation", "environment", "path"] });
export const orderStage = new client.Histogram({ name: "coreza_order_stage_seconds", help: "Exclusive broker preparation/post-response phases; HTTP samples are nested", buckets, labelNames: ["stage", "outcome"] });

export const timingNow = () => LIVE_TIMING_ENABLED ? performance.now() : 0;
export function observeLive(metric: client.Histogram<string>, labels: Record<string, string>, value: number): void {
  if (!LIVE_TIMING_ENABLED) return;
  try { if (Number.isFinite(value) && value >= 0) metric.observe(labels, value); } catch { /* Telemetry never changes execution. */ }
}
export function countLive(stage: string, outcome: string): void {
  if (!LIVE_TIMING_ENABLED) return;
  try { liveEvents.inc({ stage, outcome }); } catch { /* Observer isolation. */ }
}
export function countOrderHttp(labels: Omit<Record<(typeof brokerHttpLabels)[number], string>, "path"> & { path?: "managed_live" }): void {
  if (!LIVE_TIMING_ENABLED) return;
  try { orderHttpRequests.inc(labels); } catch { /* Observer isolation. */ }
}
export function observeStage(stage: string, startedAt: number, outcome = "success"): void {
  if (!LIVE_TIMING_ENABLED) return;
  observeLive(liveStage, { stage, outcome }, (timingNow() - startedAt) / 1000);
}
export function liveTimingFailure(error: unknown, signal?: AbortSignal): "error" | "timeout" | "cancelled" {
  try {
    if (error instanceof Error) {
      const code = "code" in error ? error.code : undefined;
      if (error.name === "TimeoutError" || error.message === "Command timed out" || code === "ETIMEDOUT" || code === "ECONNABORTED") return "timeout";
      if (error.name === "AbortError" || code === "ERR_CANCELED") return "cancelled";
    }
  } catch { /* Observer isolation. */ }
  return signal?.aborted ? "cancelled" : "error";
}

export function measureLiveStage<T>(stage: string, action: () => Promise<T>, classify?: (result: T) => string, signal?: AbortSignal): Promise<T> {
  if (!LIVE_TIMING_ENABLED) return action();
  return (async () => {
    const started = timingNow();
    let outcome = "success";
    try {
      const result = await action();
      if (classify) {
        try { outcome = classify(result); } catch { /* Observer isolation. */ }
      }
      return result;
    } catch (error) {
      outcome = liveTimingFailure(error, signal);
      throw error;
    } finally {
      observeStage(stage, started, outcome);
    }
  })();
}
export function observeEpoch(metric: client.Histogram<string>, stage: string, from: unknown, to: number, eventKind: LiveEventKind, outcome = "success", timestampsVerified = true): void {
  observeCrossClock(metric, stage, from, to, { event_kind: eventKind, outcome }, timestampsVerified);
}
export function countHistory(streaming: boolean, stage: "candidate" | "submitted" | "confirmed" | "cleaned" | "unresolved", rows: number): void {
  if (!LIVE_TIMING_ENABLED) return;
  try { historyRows.inc({ queue: streaming ? "managed" : "legacy", stage }, rows); } catch { /* Observer isolation. */ }
}
export function observeHistoryBytes(streaming: boolean, stage: "result" | "fetch_request" | "fetch_reply" | "sql_request" | "cleanup_request", bytes: number): void {
  observeLive(historyBytes, { queue: streaming ? "managed" : "legacy", stage }, bytes);
}
export function observeHistoryCandidate(streaming: boolean, data: Record<string, string>, fetchedAt: number): void {
  if (!LIVE_TIMING_ENABLED) return;
  if (typeof data.result === "string") observeHistoryBytes(streaming, "result", Buffer.byteLength(data.result));
  observeCrossClock(historyAge, "history_candidate", Date.parse(data.completed_at), fetchedAt,
    { queue: streaming ? "managed" : "legacy" }, data.completed_clock_verified === "1");
}
export function observeHistoryPublish(completedAt: string | undefined, publishedAt: number, sourceVerified: boolean): void {
  observeCrossClock(liveHistoryPublishDelay, "history_publish", completedAt ? Date.parse(completedAt) : undefined, publishedAt, {}, sourceVerified);
}
function observeCrossClock(metric: client.Histogram<string>, stage: string, from: unknown, to: number, labels: Record<string, string>, timestampsVerified: boolean): void {
  if (!LIVE_TIMING_ENABLED) return;
  const status = !liveClocksHealthy() ? "unverified" : typeof from !== "number" ? "missing" : !timestampsVerified ? "unverified" : !Number.isFinite(from) || from <= 0 || !Number.isFinite(to) || to < from ? "invalid" : "approximate";
  try { clockSamples.inc({ stage, outcome: status }); } catch { /* Observer isolation. */ }
  if (status === "approximate") observeLive(metric, labels, (to - (from as number)) / 1000);
}
