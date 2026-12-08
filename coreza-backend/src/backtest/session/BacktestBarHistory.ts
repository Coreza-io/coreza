import { v5 as uuidv5 } from "uuid";
import { supabase } from "../../config/supabase";
import { readNodeResult, stringifyNodeResult, toPublicNodeResult } from "../../contracts/nodeResult";
import { createNodeOutcomes, type NodeResultObserver, type WorkflowExecutionResult } from "../../engine/types";
import type { Database } from "../../types/supabase";
import { serializeWorkflowRunResult, toPublicWorkflowRunError } from "../../utils/workflowRunResultContract";

const MAX_BATCH_ROWS = 200;
const MAX_BATCH_BYTES = 1024 * 1024;
const MAX_ATTEMPTS = 3;
const MAX_NODE_METRICS = 64;
const LATENCY_OVERFLOW_BUCKET = 17; // Buckets 0–16 have upper limits of 2^bucket ms.

type BarRow = Database["public"]["Tables"]["workflow_runs"]["Insert"];
type BarStatus = "success" | "failed" | "cancelled";

class BacktestHistoryMetrics {
  readonly alignedTimestamps = { warmup: 0, strategy: 0 };
  readonly eligibleSymbolInvocations = { warmup: 0, strategy: 0 };
  readonly capturedSymbolInvocations = { warmup: 0, strategy: 0 };
  observedNodeInvocations = 0;
  captureSetupMs = 0;
  observeMs = 0;
  resultBuildMs = 0;
  rowEncodingMs = 0;
  // Record time includes inline flush waits. Request and retry time are nested in flush time.
  recordMs = 0;
  producerWaitMs = 0;
  finalDrainMs = 0;
  writeAttemptMs = 0;
  retryDelayMs = 0;
  producedRows = 0;
  submittedRows = 0;
  recordFailures = 0;
  acknowledgedRows = 0;
  encodedRowBytes = 0;
  largestRowBytes = 0;
  oversizedRows = 0;
  peakBufferedRows = 0;
  peakBufferedBytes = 0;
  peakInFlightRows = 0;
  peakInFlightBytes = 0;
  batchAttempts = 0;
  acknowledgedBatches = 0;
  failedBatches = 0;
  retries = 0;
  maxBatchLatencyMs = 0;
  peakSampledHeapBytes = 0;
  peakSampledRssBytes = 0;
  observedNodeBytes = 0;
  untrackedNodeInvocations = 0;
  largestNodeSnapshot: { nodeId: string; bytes: number } | null = null;
  private readonly nodeSizes = new Map<string, { invocations: number; bytes: number }>();
  private readonly latencyBuckets = new Uint32Array(LATENCY_OVERFLOW_BUCKET + 1);

  observeNode(nodeId: string, encoded: string): void {
    const bytes = Buffer.byteLength(encoded);
    this.observedNodeBytes += bytes;
    if (!this.largestNodeSnapshot || bytes > this.largestNodeSnapshot.bytes) {
      this.largestNodeSnapshot = { nodeId, bytes };
    }
    const aggregate = this.nodeSizes.get(nodeId);
    if (aggregate) {
      aggregate.invocations++;
      aggregate.bytes += bytes;
    } else if (this.nodeSizes.size < MAX_NODE_METRICS) {
      this.nodeSizes.set(nodeId, { invocations: 1, bytes });
    } else {
      this.untrackedNodeInvocations++;
    }
  }

  observeBatchLatency(elapsedMs: number): void {
    const bucket = Math.min(LATENCY_OVERFLOW_BUCKET, Math.ceil(Math.log2(Math.max(1, elapsedMs))));
    this.latencyBuckets[bucket]++;
    this.maxBatchLatencyMs = Math.max(this.maxBatchLatencyMs, elapsedMs);
  }

  private batchLatencyUpperBound(percentile: number): number | null {
    const count = this.acknowledgedBatches + this.failedBatches;
    if (count === 0) return null;
    const rank = Math.ceil(count * percentile);
    let seen = 0;
    for (let bucket = 0; bucket < LATENCY_OVERFLOW_BUCKET; bucket++) {
      seen += this.latencyBuckets[bucket];
      if (seen >= rank) return 2 ** bucket;
    }
    return Math.ceil(this.maxBatchLatencyMs);
  }

  sampleProcessMemory(): void {
    const { heapUsed, rss } = process.memoryUsage();
    this.peakSampledHeapBytes = Math.max(this.peakSampledHeapBytes, heapUsed);
    this.peakSampledRssBytes = Math.max(this.peakSampledRssBytes, rss);
  }

  summary() {
    this.sampleProcessMemory();
    const { nodeSizes, latencyBuckets, ...totals } = this;
    return {
      ...totals,
      unconfirmedRows: this.submittedRows - this.acknowledgedRows,
      producedButUnsubmittedRows: this.producedRows - this.submittedRows,
      invocationsWithoutProducedRows: this.eligibleSymbolInvocations.warmup + this.eligibleSymbolInvocations.strategy - this.producedRows,
      batchLatencyUpperBoundMs: {
        p50: this.batchLatencyUpperBound(0.50),
        p95: this.batchLatencyUpperBound(0.95),
        p99: this.batchLatencyUpperBound(0.99),
      },
      nodeSnapshotBytes: Object.fromEntries(Array.from(nodeSizes, ([id, size]) => [id, size.bytes] as const)),
      nodeSnapshotInvocations: Object.fromEntries(Array.from(nodeSizes, ([id, size]) => [id, size.invocations] as const)),
    };
  }
}

export class BacktestBarCapture {
  readonly startedAt = new Date().toISOString();
  private readonly nodeResults: WorkflowExecutionResult["nodeResults"] = Object.create(null);
  private readonly executionOrder: string[] = [];
  private readonly timing: NonNullable<WorkflowExecutionResult["timing"]> = Object.create(null);

  constructor(private readonly metrics: BacktestHistoryMetrics) {}

  readonly observe: NodeResultObserver = (nodeId, result, elapsedMs) => {
    const startedAt = performance.now();
    this.metrics.observedNodeInvocations++;
    try {
      // Executors can mutate and return the same object on a later invocation.
      const encoded = stringifyNodeResult(result);
      this.nodeResults[nodeId] = JSON.parse(encoded);
      this.executionOrder.push(nodeId);
      const totalMs = (this.timing[nodeId]?.totalMs ?? 0) + elapsedMs;
      const count = (this.timing[nodeId]?.count ?? 0) + 1;
      this.timing[nodeId] = { totalMs, count, avgMs: totalMs / count };
      this.metrics.observeNode(nodeId, encoded);
    } finally {
      this.metrics.observeMs += performance.now() - startedAt;
    }
  };

  result(status: BarStatus, error?: WorkflowExecutionResult["error"]): WorkflowExecutionResult {
    // Each stored snapshot already passed through the public JSON encoder in observe.
    // Recheck the envelope after parsing without walking the payload again.
    const nodeResults = Object.fromEntries(Object.entries(this.nodeResults).map(([id, snapshot]) => [
      id, toPublicNodeResult(readNodeResult(snapshot)),
    ]));
    return {
      success: status === "success",
      resultFinalized: true,
      nodeResults,
      executionOrder: this.executionOrder,
      nodeOutcomes: createNodeOutcomes(Object.keys(this.nodeResults), this.nodeResults, "skipped"),
      timing: this.timing,
      error: toPublicWorkflowRunError(error),
    };
  }
}

export class BacktestBarHistory {
  readonly metrics = new BacktestHistoryMetrics();
  private sequence = 0;
  private rows: BarRow[] = [];
  private batchBytes = 2; // JSON array brackets
  private writeError?: Error;

  get failure(): Error | undefined {
    return this.writeError;
  }

  constructor(
    private readonly parentRunId: string,
    private readonly workflowId: string,
    private readonly userId: string,
  ) {
    this.metrics.sampleProcessMemory();
  }

  createCapture(isWarmingUp: boolean): BacktestBarCapture {
    const startedAt = performance.now();
    const capture = new BacktestBarCapture(this.metrics);
    this.metrics.capturedSymbolInvocations[isWarmingUp ? "warmup" : "strategy"]++;
    this.metrics.captureSetupMs += performance.now() - startedAt;
    return capture;
  }

  async record(
    barIndex: number, symbol: string, barTime: string, capture: BacktestBarCapture,
    status: BarStatus, error?: WorkflowExecutionResult["error"],
  ): Promise<void> {
    if (this.failure) return;
    const startedAt = performance.now();
    try {
      const sequence = this.sequence++;
      const row = {
        id: uuidv5(`backtest-bar:${sequence}`, this.parentRunId),
        workflow_id: this.workflowId,
        initiated_by: this.userId,
        scope_snapshot: {
          backtestParentRunId: this.parentRunId,
          backtestBarSequence: sequence,
          backtestBarIndex: barIndex,
          backtestBarSymbol: symbol.toUpperCase(),
          backtestBarTime: barTime,
        },
        started_at: capture.startedAt,
        completed_at: new Date().toISOString(),
        status,
        result: capture.result(status, error),
        error_message: error?.message ?? null,
      } satisfies BarRow;
      this.metrics.resultBuildMs += performance.now() - startedAt;
      const encodeStartedAt = performance.now();
      let encodedArrayBytes: number;
      try {
        // Include the same array nesting used by the SDK when sending a batch.
        encodedArrayBytes = Buffer.byteLength(JSON.stringify([row]));
      } catch (serializationError) {
        if (!(serializationError instanceof RangeError)) throw serializationError;
        // The previous serializer can replace an over-deep node payload with a diagnostic.
        row.result = serializeWorkflowRunResult(row.result);
        encodedArrayBytes = Buffer.byteLength(JSON.stringify([row]));
      }
      const rowBytes = encodedArrayBytes - 1; // remove two brackets, add one separator
      this.metrics.rowEncodingMs += performance.now() - encodeStartedAt;
      this.metrics.producedRows++;
      this.metrics.encodedRowBytes += rowBytes - 1;
      this.metrics.largestRowBytes = Math.max(this.metrics.largestRowBytes, rowBytes - 1);
      if (1 + rowBytes > MAX_BATCH_BYTES) this.metrics.oversizedRows++;

      if (this.batchBytes + rowBytes > MAX_BATCH_BYTES) await this.flush();
      if (this.failure) return;
      this.rows.push(row);
      this.batchBytes += rowBytes;
      this.metrics.peakBufferedRows = Math.max(this.metrics.peakBufferedRows, this.rows.length);
      this.metrics.peakBufferedBytes = Math.max(this.metrics.peakBufferedBytes, this.batchBytes - 1);
      // Send an oversized result by itself through the regular execution-history write path.
      if (this.rows.length >= MAX_BATCH_ROWS || this.batchBytes >= MAX_BATCH_BYTES) await this.flush();
    } catch (error) {
      this.metrics.recordFailures++;
      this.recordFailure(error);
    } finally {
      this.metrics.recordMs += performance.now() - startedAt;
    }
  }

  private recordFailure(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.writeError ??= new Error(`Backtest bar history persistence failed: ${message}`, { cause: error });
  }

  async flush(finalDrain = false): Promise<void> {
    if (!this.rows.length) return;
    const startedAt = performance.now();
    const rows = this.rows;
    this.metrics.peakInFlightRows = Math.max(this.metrics.peakInFlightRows, rows.length);
    this.metrics.peakInFlightBytes = Math.max(this.metrics.peakInFlightBytes, this.batchBytes - 1);
    if ((this.metrics.acknowledgedBatches + this.metrics.failedBatches) % 16 === 0) {
      this.metrics.sampleProcessMemory();
    }
    this.rows = [];
    this.batchBytes = 2;

    try {
      await this.writeWithRetry(rows);
      this.metrics.acknowledgedRows += rows.length;
      this.metrics.acknowledgedBatches++;
    } catch (error) {
      this.metrics.failedBatches++;
      this.recordFailure(error);
    } finally {
      const elapsedMs = performance.now() - startedAt;
      this.metrics.observeBatchLatency(elapsedMs);
      if (finalDrain) this.metrics.finalDrainMs += elapsedMs;
      else this.metrics.producerWaitMs += elapsedMs;
    }
  }

  private async writeWithRetry(rows: BarRow[]): Promise<void> {
    this.metrics.submittedRows += rows.length;
    for (let attempt = 1; ; attempt++) {
      this.metrics.batchAttempts++;
      if (attempt > 1) this.metrics.retries++;
      const startedAt = performance.now();
      try {
        const { error, status } = await supabase.schema("public").from("workflow_runs")
          .upsert(rows, { onConflict: "id", ignoreDuplicates: true })
          .abortSignal(AbortSignal.timeout(15_000));
        if (!error) return;
        const retryable = status === 0 || status === 408 || status === 429 || status >= 500
          || ["40001", "40P01", "55P03"].includes(error.code);
        if (!retryable || attempt >= MAX_ATTEMPTS) throw new Error(error.message);
      } finally {
        this.metrics.writeAttemptMs += performance.now() - startedAt;
      }
      const delayStartedAt = performance.now();
      await new Promise(resolve => setTimeout(resolve, 200 * attempt));
      this.metrics.retryDelayMs += performance.now() - delayStartedAt;
    }
  }
}
