import { createHash, randomUUID } from "node:crypto";
import type { BacktestHistoryMetrics } from "../BacktestBarHistory";
import { ARCHIVE_BLOCK_BYTES, ARCHIVE_BLOCK_ROWS, ArchivePackBuilder } from "./ArchivePack";
import { publishArchivePack } from "./ArchivePublisher";
import { HistoryAdmissionError } from "./HistoryAdmissionError";
import { checkRow, encodeJournalRow, JOURNAL_VERSION, segmentFooter, type JournalBinding, type RunBinding } from "./JournalFormat";
import { journalManifest } from "./JournalRecovery";
import type { BarRow, EncodedHistoryRow, HistorySink } from "./HistorySink";

const AGE_MS = 1000;
const activeUsers = new Set<string>();

export function reserveDirectHistoryArchive(binding: RunBinding, quota: number, maxRunBytes: number, ownerToken: string) {
  if (activeUsers.size >= 2 || activeUsers.has(binding.userId)) {
    throw new HistoryAdmissionError("HISTORY_CONCURRENCY_LIMIT", "Direct history capacity is busy. Retry after an active capture finishes.", 429);
  }
  activeUsers.add(binding.userId);
  const identity: JournalBinding = Object.freeze({
    ...binding, version: JOURNAL_VERSION, generation: randomUUID(), spoolId: randomUUID(),
  });
  let sink: DirectHistoryArchive | undefined;
  let sourceEvents: number | null = null;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    activeUsers.delete(binding.userId);
  };
  return {
    binding: identity,
    transport: "direct" as const,
    createSink(metrics: BacktestHistoryMetrics, onFailure: (error: unknown) => void, signal: AbortSignal) {
      if (sink || released) throw new Error("Direct history archive is already in use");
      sourceEvents = metrics.expectedSourceEvents;
      return sink = new DirectHistoryArchive(identity, quota, maxRunBytes, ownerToken, signal, metrics, onFailure, release);
    },
    get sourceEvents() { return sourceEvents; },
    get seal() { return sink?.seal; },
    async close() {
      try { await sink?.close(false); } finally { release(); }
    },
  };
}

class DirectHistoryArchive implements HistorySink {
  seal?: ReturnType<typeof journalManifest>;
  private block: Buffer[] = [];
  private blockBytes = 0;
  private totalBytes = 0;
  private accepted = 0;
  private nextBlock = 0;
  private durableBlocks = 0;
  private partial = false;
  private pack?: ArchivePackBuilder;
  private writing?: Promise<void>;
  private failure?: Error;
  private tail: Promise<void> = Promise.resolve();
  private timer?: ReturnType<typeof setTimeout>;
  private drain?: Promise<void>;
  private pendingRow = false;
  private readonly claim = randomUUID();

  constructor(
    private readonly binding: JournalBinding,
    private readonly quota: number,
    private readonly maxRunBytes: number,
    private readonly ownerToken: string,
    private readonly signal: AbortSignal,
    private readonly metrics: BacktestHistoryMetrics,
    private readonly onFailure: (error: unknown) => void,
    private readonly release: () => void,
  ) {
    metrics.sinkMode = "direct_archive";
    metrics.batchProfile = { name: "direct_archive", rows: ARCHIVE_BLOCK_ROWS, bytes: ARCHIVE_BLOCK_BYTES, ageMs: AGE_MS };
    metrics.effectiveBatchProfile = "direct_archive";
    metrics.admissionMode = "actual";
  }

  encodeRow = encodeJournalRow;

  enqueue(buildRow: () => EncodedHistoryRow & { row: BarRow }): Promise<void> {
    if (this.pendingRow || this.drain) throw new Error("Cannot append to the direct history archive");
    this.pendingRow = true;
    const start = performance.now();
    return this.schedule(async () => {
      this.signal.throwIfAborted();
      if (this.failure) throw this.failure;
      const { row, frame } = buildRow();
      checkRow(row, this.binding, this.accepted);
      if (!frame || this.totalBytes + frame.length > this.maxRunBytes) throw new Error("Direct history run byte limit exceeded");
      if (this.block.length && this.blockBytes + frame.length > ARCHIVE_BLOCK_BYTES) await this.sealBlock();
      this.signal.throwIfAborted();
      this.block.push(frame);
      this.blockBytes += frame.length;
      this.totalBytes += frame.length;
      this.accepted++;
      this.metrics.acceptedArchiveRows++;
      this.partial ||= row.status !== "success";
      this.metrics.peakBufferedBytes = Math.max(this.metrics.peakBufferedBytes, this.blockBytes);
      if (this.blockBytes >= ARCHIVE_BLOCK_BYTES || this.block.length >= ARCHIVE_BLOCK_ROWS) await this.sealBlock();
      if (!this.drain && !this.timer) this.armTimer();
    }).finally(() => {
      this.pendingRow = false;
      this.metrics.producerWaitMs += performance.now() - start;
    });
  }

  close(complete: boolean): Promise<void> {
    if (this.drain) return this.drain;
    clearTimeout(this.timer);
    const start = performance.now();
    this.drain = this.schedule(async () => {
      try {
        if (!this.failure && !this.signal.aborted) {
          await this.sealBlock();
          await this.submitPack();
        }
      } finally {
        await this.writing;
      }
    }).catch(() => {}).then(() => {
      const events = this.metrics.remotelyPublishedRows;
      this.seal = journalManifest(this.binding, this.durableBlocks, events,
        complete && !this.failure && !this.signal.aborted && !this.partial && events === this.metrics.expectedSourceEvents,
        this.metrics.expectedSourceEvents);
      this.block = [];
      this.pack = undefined;
      this.release();
      this.metrics.finalDrainMs += performance.now() - start;
    });
    return this.drain;
  }

  private schedule(task: () => Promise<void>): Promise<void> {
    const work = this.tail.then(task);
    this.tail = work.catch(error => { this.fail(error); });
    return work;
  }

  private fail(error: unknown): void {
    if (!this.failure) {
      this.failure = error instanceof Error ? error : new Error("Direct history archive failed");
      this.onFailure(this.failure);
    }
    clearTimeout(this.timer);
  }

  private armTimer(): void {
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.schedule(async () => {
        if (this.failure) return;
        await this.sealBlock();
        await this.submitPack();
      }).catch(() => {});
    }, AGE_MS);
    this.timer.unref();
  }

  private async sealBlock(): Promise<void> {
    if (!this.block.length) return;
    this.signal.throwIfAborted();
    const startedAt = performance.now();
    const first = this.accepted - this.block.length;
    const hash = createHash("sha256");
    for (const frame of this.block) hash.update(frame);
    const footer = Buffer.from(JSON.stringify(segmentFooter(
      this.binding, this.nextBlock, first, this.block.length, this.blockBytes, hash.digest("hex"),
    )) + "\n");
    const bytes = this.blockBytes + footer.length;
    const footerMs = performance.now() - startedAt;
    if (this.pack && !this.pack.canAdd(bytes)) await this.submitPack();
    const pack = this.pack ??= new ArchivePackBuilder(this.nextBlock, first);
    const encodeStart = performance.now();
    const block = Buffer.concat([...this.block, footer], bytes);
    this.block = [];
    this.blockBytes = 0;
    await pack.append(block, this.binding);
    this.metrics.archiveEncodeMs += footerMs + performance.now() - encodeStart;
    this.nextBlock++;
  }

  private async submitPack(): Promise<void> {
    const pack = this.pack;
    if (!pack) return;
    await this.writing;
    this.signal.throwIfAborted();
    if (this.failure) throw this.failure;
    this.pack = undefined;
    const start = performance.now();
    this.metrics.submittedRows += pack.count;
    this.metrics.batchAttempts++;
    this.writing = publishArchivePack(this.binding, this.claim, pack, this.quota,
      AbortSignal.any([this.signal, AbortSignal.timeout(90_000)]), this.ownerToken, this.metrics)
      .then(bytes => {
        this.metrics.requestBytes += bytes;
        this.metrics.acknowledgedRows += pack.count;
        this.metrics.remotelyPublishedRows += pack.count;
        this.metrics.acknowledgedBatches++;
        this.durableBlocks += pack.blockCount;
      }).catch(error => {
        this.metrics.failedBatches++;
        this.fail(error);
      }).finally(() => {
        const elapsed = performance.now() - start;
        this.metrics.writeAttemptMs += elapsed;
        this.metrics.observeBatchLatency(elapsed);
      });
  }
}
