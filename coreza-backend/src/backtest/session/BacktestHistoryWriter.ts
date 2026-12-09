import { Semaphore } from "async-mutex";
import type { SupabaseClient } from "@supabase/supabase-js";
import { supabase } from "../../config/supabase";
import type { Database } from "../../types/supabase";
import type { BacktestHistoryMetrics } from "./BacktestBarHistory";
import { MAX_HISTORY_ROW_BYTES, type BarRow as Row, type HistorySink } from "./history/HistorySink";

type HistoryRpc = Database["public"]["Functions"]["write_backtest_history_batch"];
type HistoryClient = SupabaseClient<{
  public: { Tables: {}; Views: {}; Functions: {
    write_backtest_history_batch: HistoryRpc;
    write_leased_backtest_history_batch: Database["public"]["Functions"]["write_leased_backtest_history_batch"];
  } };
}>;
const historyDb = supabase as unknown as Pick<HistoryClient, "rpc">;
type Batch = { rows: Row[]; bytes: number; release: Array<() => void> };
class RejectedBatch extends Error {}
class BatchTimeout extends Error {
  constructor(readonly ambiguous: boolean, cause: unknown) {
    super("Backtest history batch timed out", { cause });
  }
}
const MIB = 1024 * 1024;
const STANDALONE_ROW_THRESHOLD_BYTES = MIB;
const batchProfiles = [
  { name: "baseline", rows: 200, bytes: STANDALONE_ROW_THRESHOLD_BYTES, ageMs: 500 },
  { name: "a", rows: 500, bytes: 2 * MIB, ageMs: 500 },
  { name: "b", rows: 1000, bytes: 4 * MIB, ageMs: 500 },
  { name: "c", rows: 1000, bytes: 4 * MIB, ageMs: 1000 },
  { name: "d", rows: 1000, bytes: 4 * MIB, ageMs: 2000 },
] as const;
const configuredProfile = process.env.BACKTEST_HISTORY_BATCH_PROFILE?.trim().toLowerCase();
const batchProfile = batchProfiles.find(profile => profile.name === configuredProfile) ?? batchProfiles[0];
const actualSizeAdmission = process.env.BACKTEST_HISTORY_ADMISSION === "actual";
const MAX_ATTEMPTS = 3;
// Round up per row to bound the number of small objects as well as encoded bytes.
const CAPACITY_UNIT_BYTES = 8 * 1024;
const ROW_RESERVATION = MAX_HISTORY_ROW_BYTES / CAPACITY_UNIT_BYTES;
const MAX_CONCURRENT_WRITES = 2;

class HistoryCapacity {
  private readonly waiting: Array<{ weight: number; grant: () => void }> = [];
  private available: number;
  peakBytes = 0;

  constructor(private readonly limit: number) { this.available = limit; }

  private charge(weight: number): void {
    this.available -= weight;
    this.peakBytes = Math.max(this.peakBytes, (this.limit - this.available) * CAPACITY_UNIT_BYTES);
  }

  reserve(signal: AbortSignal, weight: number): boolean | Promise<boolean> {
    if (signal.aborted) return false;
    if (this.available >= weight && this.waiting.length === 0) {
      this.charge(weight);
      return true;
    }
    return new Promise(resolve => {
      const waiter = {
        weight,
        grant: () => {
          signal.removeEventListener("abort", cancel);
          this.charge(weight);
          resolve(true);
        },
      };
      const cancel = () => {
        const index = this.waiting.indexOf(waiter);
        if (index >= 0) this.waiting.splice(index, 1);
        resolve(false);
        this.grantWaiting();
      };
      this.waiting.push(waiter);
      signal.addEventListener("abort", cancel, { once: true });
    });
  }

  release(weight: number): void {
    this.available += weight;
    this.grantWaiting();
  }

  private grantWaiting(): void {
    while (this.waiting.length && this.available >= this.waiting[0].weight) {
      this.waiting.shift()!.grant();
    }
  }
}

const processCapacity = new HistoryCapacity(64 * MIB / CAPACITY_UNIT_BYTES);
const processWriters = new Semaphore(MAX_CONCURRENT_WRITES);
const emptyBatch = (): Batch => ({ rows: [], bytes: 2, release: [] });

function retryableWrite(status: number, code?: string): boolean {
  if (code === "P0002" || code === "22023" || code === "23505") return false;
  return status === 0 || status === 408 || status === 429 || status >= 500
    || code === "40001" || code === "40P01" || code === "55P03";
}

export class BacktestHistoryWriter implements HistorySink {
  private readonly capacity = new HistoryCapacity(16 * MIB / CAPACITY_UNIT_BYTES);
  private readonly admission = new AbortController();
  private readonly pendingAdmissions = new Set<Promise<void>>();
  private readonly rpcEnvelopeBytes: number;
  private readonly queue: Batch[] = [];
  private partial = emptyBatch();
  private bufferedRows = 0;
  private bufferedBytes = 0;
  private inFlightBytes = 0;
  private active?: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;
  private drain?: Promise<void>;
  private firstQueuedAt?: number;
  private profile = batchProfile;

  constructor(
    private readonly owner: Omit<HistoryRpc["Args"], "p_rows">,
    private readonly metrics: BacktestHistoryMetrics,
    private readonly onFailure: (error: unknown) => void,
    private readonly leaseToken?: string,
  ) {
    this.rpcEnvelopeBytes = Buffer.byteLength(JSON.stringify(this.rpcPayload([]))) - 2;
    this.metrics.batchProfile = batchProfile;
    this.metrics.effectiveBatchProfile = batchProfile.name;
    this.metrics.admissionMode = actualSizeAdmission ? "actual" : "reserved";
  }

  private rpcPayload(rows: Row[]) {
    return { ...this.owner, ...(this.leaseToken ? { p_owner_token: this.leaseToken } : {}), p_rows: rows };
  }

  encodeRow(row: Row): { bytes: number } {
    return { bytes: this.measureRowBytes(row) };
  }

  private measureRowBytes(row: Row): number {
    // Use the RPC's JSON nesting for the deep-output fallback. Count the row plus one separator.
    return Buffer.byteLength(JSON.stringify(this.rpcPayload([row]))) - this.rpcEnvelopeBytes - 1;
  }

  enqueue(buildRow: () => { row: Row; bytes: number }): Promise<void> {
    if (actualSizeAdmission && this.pendingAdmissions.size) {
      throw new Error("Backtest history already has a pending row");
    }
    const admission = this.admit(buildRow);
    this.pendingAdmissions.add(admission);
    return admission.finally(() => this.pendingAdmissions.delete(admission));
  }

  private waitForCapacity(capacity: HistoryCapacity, signal: AbortSignal, weight: number): boolean | Promise<boolean> {
    const reservation = capacity.reserve(signal, weight);
    if (typeof reservation === "boolean") return reservation;
    const startedAt = performance.now();
    return reservation.then(granted => {
      this.metrics.producerWaitMs += performance.now() - startedAt;
      return granted;
    });
  }

  private async admit(buildRow: () => { row: Row; bytes: number }): Promise<void> {
    const signal = this.admission.signal;
    let sessionWeight = 0;
    let processWeight = 0;
    try {
      if (!actualSizeAdmission) {
        if (!await this.waitForCapacity(this.capacity, signal, ROW_RESERVATION)) return;
        sessionWeight = ROW_RESERVATION;
      }
      if (!await this.waitForCapacity(processCapacity, signal, ROW_RESERVATION)) return;
      processWeight = ROW_RESERVATION;
      if (signal.aborted) return;

      const { row, bytes } = buildRow();
      // A standalone batch needs one more byte than the row plus its separator.
      if (bytes + 1 > MAX_HISTORY_ROW_BYTES) {
        const scope = row.scope_snapshot;
        throw new Error(`History row for run ${this.owner.p_run_id}, bar ${scope.backtestBarIndex}, symbol ${scope.backtestBarSymbol} requires ${bytes + 1} bytes (8 MiB limit)`);
      }
      const weight = Math.ceil((bytes + 1) / CAPACITY_UNIT_BYTES);
      if (actualSizeAdmission) {
        // One pending row per writer is charged to the process before it is built.
        // All writers in this mode acquire process capacity before session capacity.
        this.metrics.peakPendingRowBytes = Math.max(this.metrics.peakPendingRowBytes, bytes + 1);
        this.samplePayloadBytes(bytes + 1);
        processCapacity.release(processWeight - weight);
        processWeight = weight;
        if (!await this.waitForCapacity(this.capacity, signal, weight)) return;
        sessionWeight = weight;
        if (signal.aborted) return;
      }
      this.bufferRow(row, bytes, weight);
      sessionWeight -= weight;
      processWeight -= weight;
    } finally {
      if (sessionWeight) this.capacity.release(sessionWeight);
      if (processWeight) processCapacity.release(processWeight);
    }
  }

  private bufferRow(row: Row, bytes: number, weight: number): void {
    // Preserve PostgreSQL's larger JSONB allowance for rows sent alone by the baseline.
    const standaloneBytes = bytes + 1;
    const standalone = standaloneBytes >= STANDALONE_ROW_THRESHOLD_BYTES;
    if (standaloneBytes > STANDALONE_ROW_THRESHOLD_BYTES) this.metrics.oversizedRows++;
    if (this.partial.rows.length && (standalone || this.partial.bytes + bytes > this.profile.bytes)) {
      this.queuePartial("byteLimitFlushes");
    }
    const empty = this.partial.rows.length === 0;
    const addedBytes = bytes - Number(empty);
    this.firstQueuedAt ??= performance.now();
    this.bufferedRows++;
    this.bufferedBytes += addedBytes + (empty ? 2 : 0);
    this.partial.rows.push(row);
    this.partial.bytes += addedBytes;
    this.partial.release.push(() => this.releaseCapacity(weight));
    this.metrics.peakBufferedRows = Math.max(this.metrics.peakBufferedRows, this.bufferedRows);
    this.metrics.peakBufferedBytes = Math.max(this.metrics.peakBufferedBytes, this.bufferedBytes);
    this.samplePayloadBytes();
    if (this.partial.rows.length >= this.profile.rows) this.queuePartial("rowLimitFlushes");
    else if (standalone || this.partial.bytes >= this.profile.bytes) this.queuePartial("byteLimitFlushes");
    else this.timer ??= setTimeout(() => this.queuePartial("ageFlushes"), this.profile.ageMs);
  }

  private samplePayloadBytes(pendingBytes = 0): void {
    this.metrics.peakWriterPayloadBytes = Math.max(
      this.metrics.peakWriterPayloadBytes, this.bufferedBytes + this.inFlightBytes + pendingBytes,
    );
  }

  close(): Promise<void> {
    return this.drain ??= this.finish();
  }

  private async finish(): Promise<void> {
    const startedAt = performance.now();
    this.admission.abort();
    this.queuePartial("drainFlushes");
    await Promise.allSettled(this.pendingAdmissions);
    while (this.active) await this.active;
    this.metrics.finalDrainMs += performance.now() - startedAt;
    this.metrics.peakSessionReservedBytes = this.capacity.peakBytes;
    this.metrics.peakProcessLifetimeReservedBytes = processCapacity.peakBytes;
  }

  private releaseCapacity(weight: number): void {
    this.capacity.release(weight);
    processCapacity.release(weight);
  }

  private queuePartial(reason: "rowLimitFlushes" | "byteLimitFlushes" | "ageFlushes" | "drainFlushes"): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.partial.rows.length) return;
    this.metrics[reason]++;
    this.queue.push(this.partial);
    this.partial = emptyBatch();
    this.startWriter();
  }

  private startWriter(): void {
    if (this.active || !this.queue.length) return;
    this.active = this.writeBatches().finally(() => {
      this.active = undefined;
      this.startWriter();
    });
  }

  private async writeBatches(): Promise<void> {
    for (let batch = this.queue.shift(); batch; batch = this.queue.shift()) {
      const { rows, bytes } = batch;
      this.bufferedRows -= batch.rows.length;
      this.bufferedBytes -= bytes;
      this.inFlightBytes = bytes;
      this.metrics.peakInFlightRows = Math.max(this.metrics.peakInFlightRows, batch.rows.length);
      this.metrics.peakInFlightBytes = Math.max(this.metrics.peakInFlightBytes, bytes);
      if ((this.metrics.acknowledgedBatches + this.metrics.failedBatches) % 16 === 0) {
        this.metrics.sampleProcessMemory();
      }
      const startedAt = performance.now();
      const oversized = rows.length === 1 && bytes > STANDALONE_ROW_THRESHOLD_BYTES;
      try {
        await processWriters.runExclusive(() => {
          this.metrics.writerPermitWaitMs += performance.now() - startedAt;
          return this.writeBatch(rows, bytes);
        }, oversized ? MAX_CONCURRENT_WRITES : 1);
        this.metrics.acknowledgedBatches++;
      } catch (error) {
        this.metrics.failedBatches++;
        this.admission.abort();
        this.onFailure(error);
        // Keep acknowledged rows. Stop submitting buffered rows after an exhausted write.
        clearTimeout(this.timer);
        this.timer = undefined;
        for (const pending of [this.partial, ...this.queue]) pending.release.forEach(release => release());
        this.partial = emptyBatch();
        this.queue.length = 0;
        this.bufferedRows = 0;
        this.bufferedBytes = 0;
      } finally {
        this.inFlightBytes = 0;
        batch.release.forEach(release => release());
        this.metrics.observeBatchLatency(performance.now() - startedAt);
      }
    }
  }

  private async writeBatch(rows: Row[], bytes: number, previouslySubmitted = false): Promise<void> {
    const baseline = batchProfiles[0];
    const canSplit = rows.length > 1 && (rows.length > baseline.rows || bytes > baseline.bytes);
    if (canSplit && this.profile === baseline) {
      let chunk: Row[] = [];
      let chunkBytes = 2;
      for (const row of rows) {
        const rowBytes = this.measureRowBytes(row);
        if (chunk.length >= baseline.rows || (chunk.length && chunkBytes + rowBytes > baseline.bytes)) {
          await this.writeBatch(chunk, chunkBytes, previouslySubmitted);
          chunk = [];
          chunkBytes = 2;
        }
        chunkBytes += rowBytes - Number(chunk.length === 0);
        chunk.push(row);
      }
      await this.writeBatch(chunk, chunkBytes, previouslySubmitted);
      return;
    }

    if (!previouslySubmitted) this.metrics.submittedRows += rows.length;
    try {
      await this.writeWithRetry(rows, bytes + this.rpcEnvelopeBytes, canSplit, previouslySubmitted);
    } catch (error) {
      if (error instanceof BatchTimeout) {
        this.metrics.batchTimeoutFallbacks++;
        this.profile = baseline;
        this.metrics.effectiveBatchProfile = baseline.name;
        // A timed-out request may have committed. Keep its IDs and reconcile
        // each smaller batch before moving on to later queued rows.
        if (!error.ambiguous) this.metrics.submittedRows -= rows.length;
        await this.writeBatch(rows, bytes, error.ambiguous);
        return;
      }
      if (error instanceof RejectedBatch) this.metrics.confirmedRejectedRows += rows.length;
      throw error;
    }

    this.metrics.acknowledgedRows += rows.length;
    if (this.metrics.firstHistoryAcknowledgedMs === null && this.firstQueuedAt !== undefined) {
      this.metrics.firstHistoryAcknowledgedMs = performance.now() - this.firstQueuedAt;
    }
  }

  private async writeWithRetry(
    rows: Row[], requestBytes: number, canSplit: boolean, ambiguousAttempt: boolean,
  ): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      this.metrics.batchAttempts++;
      this.metrics.requestBytes += requestBytes;
      this.metrics.largestRequestBytes = Math.max(this.metrics.largestRequestBytes, requestBytes);
      this.metrics.largestBatchRows = Math.max(this.metrics.largestBatchRows, rows.length);
      if (attempt > 1) this.metrics.retries++;
      const startedAt = performance.now();
      let retryable: boolean;
      let failure: unknown;
      let rejectedByDatabase = false;
      let timedOut = false;
      try {
        const request = this.leaseToken
          ? historyDb.rpc("write_leased_backtest_history_batch", { ...this.owner, p_rows: rows, p_owner_token: this.leaseToken })
          : historyDb.rpc("write_backtest_history_batch", { ...this.owner, p_rows: rows });
        const { error, status } = await request.abortSignal(AbortSignal.timeout(15_000));
        if (!error) return;
        retryable = retryableWrite(status, error.code);
        failure = new Error(error.message);
        timedOut = status === 408 || status === 504 || error.code === "57014"
          || (status === 0 && /timeout|timed out/i.test(error.message));
        rejectedByDatabase = status !== 0 && status !== 408 && status !== 504 && /^[0-9A-Z]{5}$/.test(error.code);
        if (!rejectedByDatabase) ambiguousAttempt = true;
      } catch (error) {
        // Fetch can reject without a response. Retry the same deterministic IDs.
        retryable = error instanceof TypeError || (error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name));
        failure = error;
        timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
        ambiguousAttempt = true;
      } finally {
        this.metrics.writeAttemptMs += performance.now() - startedAt;
      }
      if (canSplit && timedOut) throw new BatchTimeout(ambiguousAttempt, failure);
      if (!retryable || attempt >= MAX_ATTEMPTS) {
        if (rejectedByDatabase && !ambiguousAttempt && failure instanceof Error) throw new RejectedBatch(failure.message);
        throw failure;
      }
      const delayStartedAt = performance.now();
      await new Promise(resolve => setTimeout(resolve, 200 * attempt));
      this.metrics.retryDelayMs += performance.now() - delayStartedAt;
    }
  }
}
