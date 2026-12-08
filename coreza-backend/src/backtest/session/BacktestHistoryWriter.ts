import { Semaphore } from "async-mutex";
import { supabase } from "../../config/supabase";
import type { Database } from "../../types/supabase";
import type { BacktestHistoryMetrics } from "./BacktestBarHistory";

type Row = Database["public"]["Tables"]["workflow_runs"]["Insert"];
type Batch = { rows: Row[]; bytes: number; release: Array<() => void> };
const MIB = 1024 * 1024;
const MAX_BATCH_BYTES = MIB;
const MAX_BATCH_ROWS = 200;
const MAX_ROW_BYTES = 8 * MIB;
const MAX_BATCH_AGE_MS = 500;
const MAX_ATTEMPTS = 3;
// Round up per row to bound the number of small objects as well as encoded bytes.
const CAPACITY_UNIT_BYTES = 8 * 1024;
const ROW_RESERVATION = MAX_ROW_BYTES / CAPACITY_UNIT_BYTES;
const MAX_CONCURRENT_WRITES = 2;

class HistoryCapacity {
  private readonly waiting: Array<() => void> = [];

  constructor(private available: number) {}

  reserve(signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    if (this.available >= ROW_RESERVATION && this.waiting.length === 0) {
      this.available -= ROW_RESERVATION;
      return Promise.resolve(true);
    }
    return new Promise(resolve => {
      const grant = () => {
        signal.removeEventListener("abort", cancel);
        this.available -= ROW_RESERVATION;
        resolve(true);
      };
      const cancel = () => {
        const index = this.waiting.indexOf(grant);
        if (index >= 0) this.waiting.splice(index, 1);
        resolve(false);
      };
      this.waiting.push(grant);
      signal.addEventListener("abort", cancel, { once: true });
    });
  }

  release(weight: number): void {
    this.available += weight;
    while (this.available >= ROW_RESERVATION && this.waiting.length) this.waiting.shift()!();
  }
}

const processCapacity = new HistoryCapacity(64 * MIB / CAPACITY_UNIT_BYTES);
const processWriters = new Semaphore(MAX_CONCURRENT_WRITES);
const emptyBatch = (): Batch => ({ rows: [], bytes: 2, release: [] });

function retryableWrite(status: number, code?: string): boolean {
  return status === 0 || status === 408 || status === 429 || status >= 500
    || code === "40001" || code === "40P01" || code === "55P03";
}

export class BacktestHistoryWriter {
  private readonly capacity = new HistoryCapacity(16 * MIB / CAPACITY_UNIT_BYTES);
  private readonly admission = new AbortController();
  private readonly queue: Batch[] = [];
  private partial = emptyBatch();
  private bufferedRows = 0;
  private bufferedBytes = 0;
  private active?: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;
  private drain?: Promise<void>;

  constructor(private readonly metrics: BacktestHistoryMetrics, private readonly onFailure: (error: unknown) => void) {}

  async enqueue(buildRow: () => { row: Row; bytes: number }): Promise<void> {
    const signal = this.admission.signal;
    const waitStartedAt = performance.now();
    if (!await this.capacity.reserve(signal)) {
      this.metrics.producerWaitMs += performance.now() - waitStartedAt;
      return;
    }
    let processReserved = false;
    let retained = 0;
    try {
      processReserved = await processCapacity.reserve(signal);
      this.metrics.producerWaitMs += performance.now() - waitStartedAt;
      if (!processReserved || signal.aborted) return;

      const { row, bytes } = buildRow();
      // A standalone batch needs one more byte than the row plus its separator.
      if (bytes + 1 > MAX_ROW_BYTES) throw new Error("A backtest history row exceeds the 8 MiB write limit");
      if (bytes + 1 > MAX_BATCH_BYTES) this.metrics.oversizedRows++;

      if (this.partial.rows.length && this.partial.bytes + bytes > MAX_BATCH_BYTES) this.queuePartial();
      const weight = Math.ceil((bytes + 1) / CAPACITY_UNIT_BYTES);
      this.bufferedRows++;
      this.bufferedBytes += bytes + Number(this.partial.rows.length === 0);
      this.partial.rows.push(row);
      this.partial.bytes += bytes;
      this.partial.release.push(() => this.releaseCapacity(weight));
      retained = weight;
      this.metrics.peakBufferedRows = Math.max(this.metrics.peakBufferedRows, this.bufferedRows);
      this.metrics.peakBufferedBytes = Math.max(this.metrics.peakBufferedBytes, this.bufferedBytes);
      if (this.partial.rows.length >= MAX_BATCH_ROWS || this.partial.bytes >= MAX_BATCH_BYTES) this.queuePartial();
      else this.timer ??= setTimeout(() => this.queuePartial(), MAX_BATCH_AGE_MS);
    } finally {
      const unused = ROW_RESERVATION - retained;
      if (unused > 0) {
        this.capacity.release(unused);
        if (processReserved) processCapacity.release(unused);
      }
    }
  }

  close(): Promise<void> {
    return this.drain ??= this.finish();
  }

  private async finish(): Promise<void> {
    const startedAt = performance.now();
    this.admission.abort();
    this.queuePartial();
    while (this.active) await this.active;
    this.metrics.finalDrainMs += performance.now() - startedAt;
  }

  private releaseCapacity(weight: number): void {
    this.capacity.release(weight);
    processCapacity.release(weight);
  }

  private queuePartial(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.partial.rows.length) return;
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
      const { rows } = batch;
      const bytes = batch.bytes - 1;
      this.bufferedRows -= batch.rows.length;
      this.bufferedBytes -= bytes;
      this.metrics.peakInFlightRows = Math.max(this.metrics.peakInFlightRows, batch.rows.length);
      this.metrics.peakInFlightBytes = Math.max(this.metrics.peakInFlightBytes, bytes);
      if ((this.metrics.acknowledgedBatches + this.metrics.failedBatches) % 16 === 0) {
        this.metrics.sampleProcessMemory();
      }
      const startedAt = performance.now();
      try {
        await processWriters.runExclusive(() => this.writeWithRetry(rows), bytes > MAX_BATCH_BYTES ? MAX_CONCURRENT_WRITES : 1);
        this.metrics.acknowledgedRows += batch.rows.length;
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
        batch.release.forEach(release => release());
        this.metrics.observeBatchLatency(performance.now() - startedAt);
      }
    }
  }

  private async writeWithRetry(rows: Row[]): Promise<void> {
    this.metrics.submittedRows += rows.length;
    for (let attempt = 1; ; attempt++) {
      this.metrics.batchAttempts++;
      if (attempt > 1) this.metrics.retries++;
      const startedAt = performance.now();
      let retryable: boolean;
      let failure: unknown;
      try {
        const { error, status } = await supabase.schema("public").from("workflow_runs")
          .upsert(rows, { onConflict: "id", ignoreDuplicates: true })
          .abortSignal(AbortSignal.timeout(15_000));
        if (!error) return;
        retryable = retryableWrite(status, error.code);
        failure = new Error(error.message);
      } catch (error) {
        // Fetch can reject without a response. Retry the same deterministic IDs.
        retryable = error instanceof TypeError || (error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name));
        failure = error;
      } finally {
        this.metrics.writeAttemptMs += performance.now() - startedAt;
      }
      if (!retryable || attempt >= MAX_ATTEMPTS) throw failure;
      const delayStartedAt = performance.now();
      await new Promise(resolve => setTimeout(resolve, 200 * attempt));
      this.metrics.retryDelayMs += performance.now() - delayStartedAt;
    }
  }
}
