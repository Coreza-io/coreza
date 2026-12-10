import type { NodeResultObserver, WorkflowExecutionResult } from "../../engine/types";
import { toPublicWorkflowRunError } from "../../utils/workflowRunResultContract";

import { historyBarId, type BarRow, type HistorySink, type HistorySinkFactory } from "./history/HistorySink";
import { encodeCapturedJournalRow, type CapturedHistoryResult } from "./history/JournalFormat";
import { captureJournalNode, type JournalNodeSnapshot } from "./history/JournalNodeSnapshot";
import type { LocalHistorySpool } from "./history/LocalHistorySpool";

const MAX_NODE_METRICS = 64;
const LATENCY_OVERFLOW_BUCKET = 17; // Buckets 0–16 have upper limits of 2^bucket ms.

type BarStatus = "success" | "failed" | "cancelled";

export class BacktestHistoryMetrics {
  readonly sinkMode = "journal";
  journalBackend: LocalHistorySpool["backend"] | null = null;
  expectedSourceEvents: number | null = null;
  acceptedArchiveRows = 0;
  locallyDurableRows = 0;
  remotelyPublishedRows = 0;
  archiveRawBytes = 0;
  archiveStoredBytes = 0;
  archiveIndexBytes = 0;
  archiveUploadBytes = 0;
  archiveVerificationBytes = 0;
  archiveRpcAttempts = 0;
  archiveEncodeMs = 0;
  archiveUploadMs = 0;
  archiveVerificationMs = 0;
  journalAppendMs = 0;
  journalSyncMs = 0;
  journalSealMs = 0;
  sqlite?: {
    transferredBytes: number;
    workerAppendMs: number;
    appendIpcMs: number;
    spaceCheckMs: number;
    checkpointMs: number;
    peakSampledAllocatedBytes: number;
    peakSampledDatabaseBytes: number;
    peakSampledWalBytes: number;
    peakSampledSharedMemoryBytes: number;
    peakSampledReusableBytes: number;
  };
  readonly alignedTimestamps = { warmup: 0, strategy: 0 };
  readonly eligibleSymbolInvocations = { warmup: 0, strategy: 0 };
  readonly capturedSymbolInvocations = { warmup: 0, strategy: 0 };
  observedNodeInvocations = 0;
  captureSetupMs = 0;
  observeMs = 0;
  resultBuildMs = 0;
  rowEncodingMs = 0;
  snapshotFastPathCount = 0;
  snapshotNormalizationCount = 0;
  snapshotReferenceRequiredCount = 0;
  encodedFastPathRows = 0;
  referenceEncodingRows = 0;
  readonly referenceEncodingReasonCounts = { deepOrRaw: 0, metadata: 0 };
  referenceEncodingRangeErrorRetries = 0;
  readonly serializationTimings?: {
    nodeStringifyMs: number;
    snapshotNormalizationMs: number;
    metadataEncodingMs: number;
    fragmentAssemblyMs: number;
    utf8BufferMs: number;
    referenceEncodingMs: number;
  };
  // Record time includes admission waits. The writer runs concurrently with the producer.
  recordMs = 0;
  producerWaitMs = 0;
  finalDrainMs = 0;
  writeAttemptMs = 0;
  retryDelayMs = 0;
  producedRows = 0;
  submittedRows = 0;
  recordFailures = 0;
  acknowledgedRows = 0;
  confirmedRejectedRows = 0;
  encodedRowBytes = 0;
  largestRowBytes = 0;
  oversizedRows = 0;
  batchProfile: { name: string; rows: number; bytes: number; ageMs: number } | null = null;
  effectiveBatchProfile: string | null = null;
  admissionMode: "actual" | "reserved" = "reserved";
  peakPendingRowBytes = 0;
  peakWriterPayloadBytes = 0;
  peakBufferedRows = 0;
  peakBufferedBytes = 0;
  peakInFlightRows = 0;
  peakInFlightBytes = 0;
  peakSessionReservedBytes = 0;
  peakProcessLifetimeReservedBytes = 0;
  ageFlushes = 0;
  rowLimitFlushes = 0;
  byteLimitFlushes = 0;
  drainFlushes = 0;
  batchAttempts = 0;
  largestBatchRows = 0;
  firstHistoryAcknowledgedMs: number | null = null;
  acknowledgedBatches = 0;
  failedBatches = 0;
  retries = 0;
  maxBatchLatencyMs = 0;
  peakSampledHeapBytes = 0;
  peakSampledRssBytes = 0;
  peakSampledExternalBytes = 0;
  observedNodeBytes = 0;
  untrackedNodeInvocations = 0;
  largestNodeSnapshot: { nodeId: string; bytes: number } | null = null;
  private readonly nodeSizes = new Map<string, { invocations: number; bytes: number }>();
  private readonly latencyBuckets = new Uint32Array(LATENCY_OVERFLOW_BUCKET + 1);

  constructor(profileSerialization = false) {
    if (profileSerialization) {
      this.serializationTimings = {
        nodeStringifyMs: 0, snapshotNormalizationMs: 0, metadataEncodingMs: 0,
        fragmentAssemblyMs: 0, utf8BufferMs: 0, referenceEncodingMs: 0,
      };
    }
  }

  observeNode(nodeId: string, bytes: number): void {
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
    const { heapUsed, rss, external } = process.memoryUsage();
    this.peakSampledHeapBytes = Math.max(this.peakSampledHeapBytes, heapUsed);
    this.peakSampledRssBytes = Math.max(this.peakSampledRssBytes, rss);
    this.peakSampledExternalBytes = Math.max(this.peakSampledExternalBytes, external);
  }

  summary() {
    this.sampleProcessMemory();
    const { nodeSizes, latencyBuckets, ...totals } = this;
    return {
      ...totals,
      durabilityMode: "local_seal" as const,
      snapshotFailures: this.observedNodeInvocations - this.snapshotFastPathCount
        - this.snapshotNormalizationCount - this.snapshotReferenceRequiredCount,
      missingDurableRows: this.expectedSourceEvents === null ? null : Math.max(0,
        this.expectedSourceEvents - this.locallyDurableRows),
      writerServiceMs: this.writeAttemptMs + this.retryDelayMs,
      unconfirmedRows: this.submittedRows - this.acknowledgedRows - this.confirmedRejectedRows,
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
  private readonly nodeResults: Record<string, JournalNodeSnapshot> = Object.create(null);
  private readonly executionOrder: string[] = [];
  private readonly timing: NonNullable<WorkflowExecutionResult["timing"]> = Object.create(null);

  constructor(private readonly metrics: BacktestHistoryMetrics) {}

  readonly observe: NodeResultObserver = (nodeId, result, elapsedMs) => {
    const startedAt = performance.now();
    this.metrics.observedNodeInvocations++;
    try {
      // Executors can mutate and return the same object on a later invocation.
      const { snapshot, observedBytes } = captureJournalNode(result, this.metrics);
      this.nodeResults[nodeId] = snapshot;
      this.executionOrder.push(nodeId);
      const totalMs = (this.timing[nodeId]?.totalMs ?? 0) + elapsedMs;
      const count = (this.timing[nodeId]?.count ?? 0) + 1;
      this.timing[nodeId] = { totalMs, count, avgMs: totalMs / count };
      this.metrics.observeNode(nodeId, observedBytes);
    } finally {
      this.metrics.observeMs += performance.now() - startedAt;
    }
  };

  result(status: BarStatus, error?: WorkflowExecutionResult["error"]): CapturedHistoryResult {
    const nodeOutcomes: NonNullable<WorkflowExecutionResult["nodeOutcomes"]> = Object.create(null);
    for (const id of Object.keys(this.nodeResults)) {
      nodeOutcomes[id] = "executed";
    }
    return {
      success: status === "success",
      resultFinalized: true,
      nodeResults: this.nodeResults,
      executionOrder: this.executionOrder,
      nodeOutcomes,
      timing: this.timing,
      error: toPublicWorkflowRunError(error),
    };
  }
}

export class BacktestBarHistory {
  readonly metrics: BacktestHistoryMetrics;
  private sequence = 0;
  private readonly writer: HistorySink;
  private writeError?: Error;

  get failure(): Error | undefined {
    return this.writeError;
  }

  constructor(
    private readonly parentRunId: string,
    private readonly workflowId: string,
    private readonly userId: string,
    createSink: HistorySinkFactory,
    signal: AbortSignal,
    expectedSourceEvents: number,
    profileSerialization = false,
  ) {
    this.metrics = new BacktestHistoryMetrics(profileSerialization);
    this.metrics.expectedSourceEvents = expectedSourceEvents;
    this.writer = createSink(this.metrics, error => this.recordFailure(error), signal);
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
      const completedAt = new Date().toISOString();
      await this.writer.enqueue(() => {
        const buildStartedAt = performance.now();
        const sequence = this.sequence++;
        const result = capture.result(status, error);
        const row = {
          id: historyBarId(this.parentRunId, sequence),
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
          completed_at: completedAt,
          status,
          error_message: error?.message ?? null,
        } satisfies Omit<BarRow, "result">;
        this.metrics.resultBuildMs += performance.now() - buildStartedAt;
        const encodeStartedAt = performance.now();
        const encoded = encodeCapturedJournalRow(row, result, this.metrics);
        this.metrics.rowEncodingMs += performance.now() - encodeStartedAt;
        this.metrics.producedRows++;
        this.metrics.encodedRowBytes += encoded.bytes - 1;
        this.metrics.largestRowBytes = Math.max(this.metrics.largestRowBytes, encoded.bytes - 1);
        return encoded;
      });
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

  close(complete = false): Promise<void> {
    if (complete && this.metrics.producedRows !== this.metrics.expectedSourceEvents) {
      this.recordFailure(new Error("Captured history count does not match the aligned source events"));
    }
    return this.writer.close(complete && !this.failure);
  }
}
