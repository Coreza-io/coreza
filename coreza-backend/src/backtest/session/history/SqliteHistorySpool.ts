import { randomUUID } from "node:crypto";
import { Worker } from "node:worker_threads";
import type { BacktestHistoryMetrics } from "../BacktestBarHistory";
import { HistoryAdmissionError } from "./HistoryAdmissionError";
import type { BarRow, EncodedHistoryRow, HistorySink } from "./HistorySink";
import { checkRow, encodeJournalRow, journalUuid, JOURNAL_VERSION, MAX_METADATA_BYTES, type JournalBinding, type RunBinding } from "./JournalFormat";
import { journalManifest, type RecoveredJournal } from "./JournalRecovery";
import type { JournalActivation, JournalSeal, LocalHistorySpool, LocalRunInspection, ReclaimAuthorization } from "./LocalHistorySpool";
import { SQLITE_BATCH_ROWS, sqliteHistoryCorruption, type SqliteHistoryOptions, type SqliteHistoryStore } from "./SqliteHistoryStore";
import { checkWindowsHistoryDirectory } from "./WindowsHistoryDirectory";

const BATCH_BYTES = 1024 * 1024;
const BATCH_AGE_MS = 250;
const MAX_ACTIVE_RUNS = 2;

type WorkerReply = {
  id: number;
  value?: unknown;
  error?: { code: HistoryAdmissionError["code"]; message: string; statusCode: HistoryAdmissionError["statusCode"] };
};
type Pending = { resolve(value: unknown): void; reject(error: unknown): void };
const unavailable = () => new HistoryAdmissionError("HISTORY_BACKEND_UNAVAILABLE", "The SQLite history worker is unavailable.");

class SqliteHistoryConnection {
  private readonly worker: Worker;
  private readonly pending = new Map<number, Pending>();
  private next = 1;
  private fault?: HistoryAdmissionError;
  private closing?: Promise<void>;
  readonly ready: Promise<void>;
  private readonly exited: Promise<number>;

  constructor(options: SqliteHistoryOptions) {
    // Production uses the compiled worker, and the development entry uses tsx like the backend.
    this.worker = new Worker(`
      const { workerData } = require("node:worker_threads");
      if (workerData.entry.endsWith(".ts")) require(require.resolve("tsx/cjs", { paths: [require("node:path").dirname(workerData.entry)] }));
      require(workerData.entry);
    `, { eval: true, workerData: { entry: require.resolve("./SqliteHistoryWorker"), options } });
    this.ready = new Promise<void>((resolve, reject) => this.pending.set(0, { resolve: () => resolve(), reject }));
    this.worker.on("message", ({ id, value, error }: WorkerReply) => {
      const task = this.pending.get(id);
      this.pending.delete(id);
      if (error) task?.reject(new HistoryAdmissionError(error.code, error.message, error.statusCode));
      else task?.resolve(value);
    });
    this.worker.on("error", () => this.fail());
    this.exited = new Promise(resolve => this.worker.once("exit", code => {
      this.fail();
      resolve(code);
    }));
  }

  get canServeLocalRead() { return !this.fault && !this.closing && this.pending.size < 4; }

  get failure() { return this.fault; }

  private fail() {
    this.fault ??= unavailable();
    for (const task of this.pending.values()) task.reject(this.fault);
    this.pending.clear();
  }

  request<K extends keyof SqliteHistoryStore>(method: K, args: Parameters<SqliteHistoryStore[K]>, transfer?: ArrayBuffer):
    Promise<ReturnType<SqliteHistoryStore[K]>> {
    if (this.fault || (this.closing && method !== "close")) return Promise.reject(this.fault ?? unavailable());
    // The two active runs and the two maintenance sweeps each await their own request.
    if (this.pending.size >= 16 && method !== "close") {
      return Promise.reject(new HistoryAdmissionError("HISTORY_CONCURRENCY_LIMIT", "The SQLite history worker is busy.", 429));
    }
    const id = this.next++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: value => resolve(value as ReturnType<SqliteHistoryStore[K]>), reject });
      try {
        this.worker.postMessage({ id, method, args }, transfer ? [transfer] : []);
      } catch {
        this.pending.delete(id);
        reject(unavailable());
      }
    });
  }

  close(): Promise<void> {
    return this.closing ??= (async () => {
      try {
        await this.request("close", []);
        await this.exited;
      } catch {
        await this.worker.terminate();
      }
    })();
  }
}

export class SqliteHistorySpool implements LocalHistorySpool {
  readonly backend = "sqlite_wal";
  private readonly active = new Set<string>();
  private corrupt?: HistoryAdmissionError;
  private closing?: Promise<void>;

  private constructor(private readonly options: SqliteHistoryOptions, private readonly store: SqliteHistoryConnection) {}

  static async open(options: SqliteHistoryOptions): Promise<SqliteHistorySpool> {
    const limit = (value: number) => Number.isSafeInteger(value) && value > 0;
    if (!journalUuid(options.spoolId) || !limit(options.maxSpoolBytes) || !limit(options.maxRunBytes)
      || !limit(options.minFreeBytes) || options.maxRunBytes > options.maxSpoolBytes || options.maxSpoolBytes < BATCH_BYTES) {
      throw new HistoryAdmissionError("HISTORY_SPOOL_INVALID_CONFIG", "Set a stable spool UUID and valid Windows journal byte limits.");
    }
    const directory = await checkWindowsHistoryDirectory(options.directory);
    const store = new SqliteHistoryConnection({ ...options, directory });
    try {
      await store.ready;
      return new SqliteHistorySpool(options, store);
    } catch (error) {
      await store.close();
      throw error;
    }
  }

  get spoolId() { return this.options.spoolId; }
  get corruption() { return this.corrupt ?? this.store.failure; }

  private request<K extends keyof SqliteHistoryStore>(method: K, args: Parameters<SqliteHistoryStore[K]>, transfer?: ArrayBuffer) {
    return this.store.request(method, args, transfer).catch(error => {
      if (error instanceof HistoryAdmissionError && error.code === "HISTORY_SPOOL_CORRUPT") this.corrupt ??= error;
      throw error;
    });
  }

  usage() { return this.request("usage", []); }

  async checkAdmissionSpace(): Promise<void> {
    if (this.corruption) throw this.corruption;
    await this.request("checkSpace", []);
  }

  reserveJournal(run: RunBinding): JournalActivation {
    if (![run.runId, run.workflowId, run.userId].every(journalUuid)) throw new Error("Invalid backtest history run binding");
    if (this.corruption) throw this.corruption;
    if (this.closing) throw unavailable();
    if (this.active.has(run.runId) || this.active.size >= MAX_ACTIVE_RUNS) {
      throw new HistoryAdmissionError("HISTORY_CONCURRENCY_LIMIT", "SQLite history capture is busy. Retry after an active capture finishes.",
        this.active.has(run.runId) ? 409 : 429);
    }
    const binding: JournalBinding = Object.freeze({ ...run, spoolId: this.spoolId, version: JOURNAL_VERSION, generation: randomUUID() });
    this.active.add(run.runId);
    let released = false;
    let sink: SqliteHistorySink | undefined;
    const release = () => {
      if (released) return;
      released = true;
      this.active.delete(run.runId);
    };
    return {
      binding,
      get sourceEvents() { return sink?.sourceEvents ?? null; },
      get seal() { return sink?.seal; },
      createSink: (metrics, onFailure, signal) => {
        if (released || sink) throw new Error("Backtest history activation has already used its journal");
        metrics.journalBackend = this.backend;
        const sourceEvents = metrics.expectedSourceEvents;
        return sink = new SqliteHistorySink(metrics, onFailure, signal, binding,
          () => this.request("begin", [binding, sourceEvents]),
          (sequence, count, payload) => this.request("append", [run.runId, sequence, count, payload], payload.buffer),
          complete => this.request("seal", [run.runId, complete]), this.options.maxRunBytes, release);
      },
      close: async () => { if (sink) await sink.close(false); else release(); },
    };
  }

  private ensureInactive(runId: string) {
    if (this.active.has(runId) || !journalUuid(runId)) throw new Error("SQLite history run is active or invalid");
  }

  async *inactiveRuns(): AsyncGenerator<string> {
    let after = "";
    for (;;) {
      const page = await this.request("list", [after]);
      if (!page.length) return;
      for (const runId of page) if (!this.active.has(runId)) yield runId;
      after = page[page.length - 1];
    }
  }

  canServeLocalRead() { return this.store.canServeLocalRead; }

  async inspectRun(runId: string): Promise<LocalRunInspection> {
    this.ensureInactive(runId);
    const run = await this.request("run", [runId]);
    if (!run) return { state: "absent" };
    if (run.reclaiming) return { state: "reclaiming", binding: run.binding };
    if (!run.sealed) return { state: "incomplete", binding: run.binding };
    return { state: "sealed", binding: run.binding,
      seal: journalManifest(run.binding, run.segments, run.events, run.sealed === "complete", run.sourceEvents) };
  }

  async recoverInactiveRun(runId: string, signal?: AbortSignal): Promise<RecoveredJournal> {
    this.ensureInactive(runId);
    signal?.throwIfAborted();
    const run = await this.request("run", [runId]);
    if (!run || run.reclaiming) throw new Error("SQLite history changed before recovery");
    let sealedEvents = 0;
    let diskBytes = 0;
    for (let index = 0; index < run.segments; index++) {
      signal?.throwIfAborted();
      const block = await this.request("verify", [runId, index, sealedEvents]);
      sealedEvents += block.events;
      diskBytes += block.bytes;
    }
    signal?.throwIfAborted();
    if (sealedEvents !== run.events || diskBytes !== run.bytes) throw this.corrupt ??= sqliteHistoryCorruption();
    const usage = await this.usage();
    return { runId, state: run.sealed === "complete" ? "complete" : "incomplete", sealedEvents, unsealedEvents: 0,
      sourceEvents: run.sourceEvents, segments: run.segments, diskBytes, allocatedBytes: null,
      spoolAllocatedBytes: usage.allocatedBytes, spoolReusableBytes: usage.reusableBytes };
  }

  async sealedBlockBytes(runId: string, index: number) {
    this.ensureInactive(runId);
    return this.request("bytes", [runId, index]);
  }

  async readSealedBlock(runId: string, index: number, signal: AbortSignal) {
    this.ensureInactive(runId);
    signal.throwIfAborted();
    const bytes = await this.request("read", [runId, index]);
    signal.throwIfAborted();
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  async acknowledge(proof: ReclaimAuthorization, signal?: AbortSignal) {
    this.ensureInactive(proof.runId);
    for (let pass = 0; pass < 4; pass++) {
      signal?.throwIfAborted();
      if (await this.request("acknowledge", [proof])) return true;
    }
    return false;
  }

  async isRemovalComplete(runId: string) {
    if (this.active.has(runId)) return false;
    return !await this.request("run", [runId]);
  }

  close() { return this.closing ??= this.store.close(); }
}

class SqliteHistorySink implements HistorySink {
  readonly sourceEvents: number | null;
  seal?: JournalSeal;
  private frames: Buffer[] = [];
  private bytes = 0;
  private runBytes = 0;
  private sequence = 0;
  private firstAcceptedAt?: number;
  private failed = false;
  private storageFailed = false;
  private incomplete = false;
  private busy = false;
  private timer?: ReturnType<typeof setTimeout>;
  private tail = Promise.resolve();
  private initialized = false;
  private drain?: Promise<void>;
  private readonly sqliteMetrics: NonNullable<BacktestHistoryMetrics["sqlite"]> = {
    transferredBytes: 0, workerAppendMs: 0, appendIpcMs: 0, spaceCheckMs: 0, checkpointMs: 0,
    peakSampledAllocatedBytes: 0, peakSampledDatabaseBytes: 0, peakSampledWalBytes: 0,
    peakSampledSharedMemoryBytes: 0, peakSampledReusableBytes: 0,
  };

  constructor(
    private readonly metrics: BacktestHistoryMetrics,
    private readonly onFailure: (error: unknown) => void,
    private readonly signal: AbortSignal,
    private readonly binding: JournalBinding,
    private readonly begin: () => Promise<void>,
    private readonly append: (sequence: number, count: number, payload: Uint8Array<ArrayBuffer>) => Promise<ReturnType<SqliteHistoryStore["append"]>>,
    private readonly writeSeal: (complete: boolean) => Promise<ReturnType<SqliteHistoryStore["seal"]>>,
    private readonly maxRunBytes: number,
    private readonly release: () => void,
  ) {
    this.sourceEvents = metrics.expectedSourceEvents;
    metrics.sqlite = this.sqliteMetrics;
    metrics.batchProfile = { name: "journal", rows: SQLITE_BATCH_ROWS, bytes: BATCH_BYTES, ageMs: BATCH_AGE_MS };
    metrics.effectiveBatchProfile = "journal";
    metrics.admissionMode = "actual";
  }

  encodeRow(row: BarRow): EncodedHistoryRow { return encodeJournalRow(row); }

  enqueue(buildRow: () => EncodedHistoryRow & { row: BarRow }): Promise<void> {
    if (this.busy || this.drain) throw new Error("SQLite history cannot append a concurrent row or append after close");
    this.busy = true;
    const queued = performance.now();
    return this.schedule(async () => {
      this.metrics.producerWaitMs += performance.now() - queued;
      if (this.failed) throw new Error("SQLite history capture has failed");
      if (!this.initialized) await this.waitForWrite(() => this.initialize());
      if (this.sourceEvents !== null && this.sequence >= this.sourceEvents) {
        throw new Error("SQLite history exceeds the expected source event count");
      }
      const { row, frame } = buildRow();
      checkRow(row, this.binding, this.sequence);
      if (!frame) throw new Error("Missing SQLite history frame");
      this.metrics.peakPendingRowBytes = Math.max(this.metrics.peakPendingRowBytes, frame.length);
      if (frame.length > BATCH_BYTES) this.metrics.oversizedRows++;
      if (this.bytes && this.bytes + frame.length > BATCH_BYTES) {
        this.metrics.byteLimitFlushes++;
        await this.waitForWrite(() => this.flush());
      }
      if (frame.length + MAX_METADATA_BYTES > this.maxRunBytes - this.runBytes - this.bytes) {
        throw new HistoryAdmissionError("HISTORY_SPOOL_FULL", "This SQLite history run reached its byte limit.", 429);
      }
      this.firstAcceptedAt ??= performance.now();
      this.frames.push(frame);
      this.bytes += frame.length;
      this.sequence++;
      this.incomplete ||= row.status !== "success";
      this.metrics.acceptedArchiveRows++;
      this.metrics.peakBufferedRows = Math.max(this.metrics.peakBufferedRows, this.frames.length);
      this.metrics.peakBufferedBytes = Math.max(this.metrics.peakBufferedBytes, this.bytes);
      if (this.frames.length === SQLITE_BATCH_ROWS || this.bytes >= BATCH_BYTES) {
        if (this.frames.length === SQLITE_BATCH_ROWS) this.metrics.rowLimitFlushes++;
        else this.metrics.byteLimitFlushes++;
        await this.waitForWrite(() => this.flush());
      } else if (!this.timer && !this.drain) {
        this.timer = setTimeout(() => {
          this.metrics.ageFlushes++;
          void this.schedule(() => this.flush()).catch(() => {});
        }, BATCH_AGE_MS);
        this.timer.unref();
      }
    }).finally(() => { this.busy = false; });
  }

  close(complete: boolean): Promise<void> {
    if (this.drain) return this.drain;
    clearTimeout(this.timer);
    const started = performance.now();
    this.drain = this.schedule(async () => {
      if (this.storageFailed) return;
      if (!this.initialized) await this.initialize();
      if (this.frames.length) this.metrics.drainFlushes++;
      await this.flush();
      const full = complete && !this.failed && !this.incomplete && !this.signal.aborted;
      const exact = this.sequence === this.sourceEvents;
      if (full && !exact) this.onFailure(new Error("SQLite history capture did not reach the expected source event count"));
      const sealing = performance.now();
      const result = await this.writeSeal(full && exact);
      this.seal = result.manifest;
      this.metrics.journalSealMs = performance.now() - sealing;
      this.recordSpaceSample(result);
    }).catch(() => {}).finally(() => {
      this.frames = [];
      this.metrics.finalDrainMs += performance.now() - started;
      this.release();
    });
    return this.drain;
  }

  private async waitForWrite(write: () => Promise<void>) {
    const started = performance.now();
    try { await write(); } finally { this.metrics.producerWaitMs += performance.now() - started; }
  }

  private async initialize() {
    try {
      await this.begin();
      this.initialized = true;
    } catch (error) {
      this.storageFailed = true;
      throw error;
    }
  }

  private schedule(work: () => Promise<void>) {
    const task = this.tail.then(work);
    this.tail = task.catch(error => {
      if (!this.failed) {
        this.failed = true;
        clearTimeout(this.timer);
        this.onFailure(error);
      }
    });
    return task;
  }

  private async flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.storageFailed || !this.frames.length) return;
    const count = this.frames.length;
    const first = this.sequence - count;
    const payload = new Uint8Array(new ArrayBuffer(this.bytes + MAX_METADATA_BYTES), 0, this.bytes);
    this.metrics.peakInFlightRows = Math.max(this.metrics.peakInFlightRows, count);
    this.metrics.peakInFlightBytes = Math.max(this.metrics.peakInFlightBytes, this.bytes);
    this.metrics.peakWriterPayloadBytes = Math.max(this.metrics.peakWriterPayloadBytes, this.bytes);
    let offset = 0;
    for (const frame of this.frames) {
      payload.set(frame, offset);
      offset += frame.length;
    }
    this.frames = [];
    this.bytes = 0;
    this.metrics.batchAttempts++;
    this.metrics.largestBatchRows = Math.max(this.metrics.largestBatchRows, count);
    const payloadBytes = payload.buffer.byteLength;
    const started = performance.now();
    try {
      const result = await this.append(first, count, payload);
      const acknowledgedAt = performance.now();
      this.sqliteMetrics.workerAppendMs += result.workerMs;
      this.sqliteMetrics.appendIpcMs += Math.max(0, acknowledgedAt - started - result.workerMs);
      this.recordSpaceSample(result);
      this.metrics.acknowledgedBatches++;
      this.metrics.firstHistoryAcknowledgedMs ??= acknowledgedAt - this.firstAcceptedAt!;
      this.runBytes += result.bytes;
      this.metrics.archiveRawBytes += result.bytes;
      this.metrics.journalSyncMs += result.commitMs;
      this.metrics.locallyDurableRows += count;
      this.metrics.acknowledgedRows += count;
    } catch (error) {
      // Submitted rows remain unconfirmed when the worker cannot return a commit acknowledgement.
      this.metrics.failedBatches++;
      this.storageFailed = true;
      throw error;
    } finally {
      const elapsed = performance.now() - started;
      // Posting with the transfer list detaches the buffer. Queue refusals leave it intact.
      if (payload.buffer.byteLength === 0) {
        this.metrics.submittedRows += count;
        this.sqliteMetrics.transferredBytes += payloadBytes;
      }
      this.metrics.journalAppendMs += elapsed;
      this.metrics.observeBatchLatency(elapsed);
    }
  }

  private recordSpaceSample({ space, spaceCheckMs, checkpointMs }: ReturnType<SqliteHistoryStore["seal"]> | ReturnType<SqliteHistoryStore["append"]>) {
    const metrics = this.sqliteMetrics;
    metrics.spaceCheckMs += spaceCheckMs;
    metrics.checkpointMs += checkpointMs;
    metrics.peakSampledAllocatedBytes = Math.max(metrics.peakSampledAllocatedBytes, space.allocatedBytes);
    metrics.peakSampledDatabaseBytes = Math.max(metrics.peakSampledDatabaseBytes, space.databaseBytes);
    metrics.peakSampledWalBytes = Math.max(metrics.peakSampledWalBytes, space.walBytes);
    metrics.peakSampledSharedMemoryBytes = Math.max(metrics.peakSampledSharedMemoryBytes, space.sharedMemoryBytes);
    metrics.peakSampledReusableBytes = Math.max(metrics.peakSampledReusableBytes, space.reusableBytes);
  }
}
