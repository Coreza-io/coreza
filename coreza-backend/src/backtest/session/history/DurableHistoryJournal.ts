import { createHash, randomUUID, type Hash } from "node:crypto";
import { mkdir, open, opendir, realpath, rename, statfs, unlink, type FileHandle } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import type { BacktestHistoryMetrics } from "../BacktestBarHistory";
import { MAX_HISTORY_ROW_BYTES, type BarRow, type EncodedHistoryRow, type HistorySink } from "./HistorySink";
import {
  checkRow, CREATE_FILE, journalUuid, JOURNAL_VERSION, MAX_METADATA_BYTES, replaceMetadata,
  segmentFooter, syncDirectory, writeFrames, type JournalBinding, type RunBinding,
} from "./JournalFormat";
import { journalManifest, privateDirectory, recoverJournalRun, type RecoveredJournal } from "./JournalRecovery";

const MIB = 1024 * 1024;
const OWNER = ".owner";
const RPC_ROW_PREFIX = '{"p_rows":[';

interface SpoolOptions {
  directory: string;
  spoolId: string;
  maxSpoolBytes: number;
  maxRunBytes: number;
  minFreeBytes: number;
  maxActiveJournals?: number;
  batchRows?: number;
  batchBytes?: number;
  syncMs?: number;
  segmentBytes?: number;
}

export class HistoryJournalSpool {
  private readonly active = new Set<string>();
  private usedBytes = 0;
  private writingBytes = 0;
  private closing?: Promise<void>;

  private constructor(private readonly options: Readonly<Required<SpoolOptions>>) {}

  static async open(options: SpoolOptions, onRecovered?: (run: RecoveredJournal) => void): Promise<HistoryJournalSpool> {
    const config = {
      maxActiveJournals: 2, batchRows: 256, batchBytes: MIB, syncMs: 250, segmentBytes: 4 * MIB,
      ...options, directory: resolve(options.directory),
    };
    const limit = (value: number, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(value) && value > 0 && value <= max;
    if (!isAbsolute(options.directory) || !journalUuid(config.spoolId) || !limit(config.maxSpoolBytes)
      || !limit(config.maxRunBytes, config.maxSpoolBytes) || !limit(config.minFreeBytes)
      || !limit(config.maxActiveJournals, 4) || !limit(config.batchRows, 256)
      || !limit(config.batchBytes, 2 * MIB) || !limit(config.segmentBytes, MAX_HISTORY_ROW_BYTES)
      || config.batchBytes > config.segmentBytes || !limit(config.syncMs, 1000)) {
      throw new Error("Invalid backtest history journal spool configuration");
    }
    if (await realpath(config.directory) !== config.directory) throw new Error("Backtest spool path contains a symlink");
    await privateDirectory(config.directory);
    const spool = new HistoryJournalSpool(config);
    const lock = await open(join(config.directory, OWNER), CREATE_FILE, 0o600).catch(error => {
      if (error.code === "EEXIST") throw new Error("Backtest journal spool already has an owner");
      throw error;
    });
    try {
      await lock.close();
      await syncDirectory(config.directory);
      for await (const entry of await opendir(config.directory)) {
        if (entry.name === OWNER) continue;
        if (!entry.isDirectory() || !journalUuid(entry.name)) throw new Error("Unexpected entry in backtest journal spool");
        const run = await recoverJournalRun(join(config.directory, entry.name), entry.name, config.spoolId);
        spool.usedBytes += run.diskBytes;
        onRecovered?.(run);
      }
      return spool;
    } catch (error) {
      await spool.close();
      throw error;
    }
  }

  createJournal(binding: RunBinding, metrics: BacktestHistoryMetrics, onFailure: (error: unknown) => void) {
    if (this.closing || this.active.has(binding.runId) || this.active.size >= this.options.maxActiveJournals
      || this.usedBytes >= this.options.maxSpoolBytes) {
      throw new Error("Backtest journal spool cannot admit another run");
    }
    const { runId, workflowId, userId } = binding;
    if (!journalUuid(runId) || !journalUuid(workflowId) || !journalUuid(userId)) {
      throw new Error("Invalid backtest history run binding");
    }
    this.active.add(runId);
    return new DurableHistoryJournal(
      { version: JOURNAL_VERSION, spoolId: this.options.spoolId, generation: randomUUID(), runId, userId, workflowId },
      this.options, metrics, onFailure,
      bytes => {
        if (bytes > this.options.maxSpoolBytes - this.usedBytes) throw new Error("Backtest history spool quota exceeded");
        this.usedBytes += bytes;
      },
      (bytes, write) => this.writeWithFreeSpace(bytes, write),
      () => this.active.delete(runId),
    );
  }

  close(): Promise<void> {
    if (this.active.size) throw new Error("Close active backtest journals before releasing their spool");
    return this.closing ??= this.releaseOwner();
  }

  private async releaseOwner(): Promise<void> {
    await unlink(join(this.options.directory, OWNER));
    await syncDirectory(this.options.directory);
  }

  private async writeWithFreeSpace(bytes: number, write: () => Promise<void>): Promise<void> {
    this.writingBytes += bytes;
    try {
      const { bsize, bavail } = await statfs(this.options.directory, { bigint: true });
      // Cover block rounding for each in-flight write as well as the bytes awaiting write completion.
      if (bsize * bavail < BigInt(this.options.minFreeBytes) + BigInt(this.writingBytes) + bsize * BigInt(this.active.size)) {
        throw new Error("Backtest journal free-space minimum reached");
      }
      await write();
    } finally {
      this.writingBytes -= bytes;
    }
  }
}

interface Segment {
  firstSequence: number;
  events: number;
  bytes: number;
  hash: Hash;
  file?: FileHandle;
}

class DurableHistoryJournal implements HistorySink {
  readonly measurements = {
    appends: 0, appendMs: 0, segmentSyncs: 0, segmentSyncMs: 0, segments: 0, metadataBytes: 0,
  };
  private readonly directory: string;
  private segment?: Segment;
  private frames: Buffer[] = [];
  private bufferedBytes = 0;
  private nextSequence = 0;
  private sealedEvents = 0;
  private runBytes = 0;
  private initialized = false;
  private dirty = false;
  private pendingRow = false;
  private failed = false;
  private storageFailed = false;
  private incomplete = false;
  private timer?: ReturnType<typeof setTimeout>;
  private tail = Promise.resolve();
  private drain?: Promise<void>;

  constructor(
    private readonly binding: JournalBinding,
    private readonly options: Readonly<Required<SpoolOptions>>,
    private readonly metrics: BacktestHistoryMetrics,
    private readonly onFailure: (error: unknown) => void,
    private readonly chargeSpool: (bytes: number) => void,
    private readonly writeWithFreeSpace: (bytes: number, write: () => Promise<void>) => Promise<void>,
    private readonly releaseRun: () => void,
  ) {
    this.directory = join(options.directory, binding.runId);
    metrics.batchProfile = { name: "journal", rows: options.batchRows, bytes: options.batchBytes, ageMs: options.syncMs };
    metrics.effectiveBatchProfile = "journal";
    metrics.admissionMode = "actual";
  }

  encodeRow(row: BarRow): EncodedHistoryRow {
    // Use the DB encoder's nesting so the common deep-output fallback still applies.
    const encoded = JSON.stringify({ p_rows: [row] });
    const json = encoded.slice(RPC_ROW_PREFIX.length, -2);
    if (json.length + 2 > MAX_HISTORY_ROW_BYTES
      || (json.length * 3 + 2 > MAX_HISTORY_ROW_BYTES && Buffer.byteLength(json) + 2 > MAX_HISTORY_ROW_BYTES)) {
      throw new Error("Backtest journal row exceeds the 8 MiB history envelope");
    }
    const frame = Buffer.from(`${json}\n`);
    return { frame, bytes: frame.length };
  }

  enqueue(buildRow: () => EncodedHistoryRow & { row: BarRow }): Promise<void> {
    if (this.drain || this.pendingRow) throw new Error("Backtest journal cannot admit a concurrent row or append after close");
    this.pendingRow = true;
    const queuedAt = performance.now();
    return this.schedule(async () => {
      this.metrics.producerWaitMs += performance.now() - queuedAt;
      if (this.failed) throw new Error("Backtest history journal has failed");
      if (!this.initialized) await this.initialize();
      const { row, frame } = buildRow();
      checkRow(row, this.binding, this.nextSequence);
      if (!frame) throw new Error("Backtest journal row has no encoded frame");
      await this.accept(frame, row.status === "success");
    }).finally(() => { this.pendingRow = false; });
  }

  close(complete: boolean): Promise<void> {
    if (this.drain) return this.drain;
    clearTimeout(this.timer);
    const startedAt = performance.now();
    this.drain = this.schedule(async () => {
      try {
        if (this.storageFailed) return;
        await this.initialize();
        if (this.segment) await this.seal(this.segment);
        const manifest = journalManifest(this.binding, this.measurements.segments, this.sealedEvents,
          complete && !this.failed && !this.incomplete);
        await this.writeMetadata("manifest.json", manifest);
      } finally {
        this.frames = [];
        await this.segment?.file?.close();
      }
    }).catch(() => {
      // The shared capture path reports sink failures through onFailure.
    }).finally(() => {
      this.metrics.finalDrainMs += performance.now() - startedAt;
      this.releaseRun();
    });
    return this.drain;
  }

  private schedule(work: () => Promise<void>): Promise<void> {
    const task = this.tail.then(work);
    this.tail = task.catch(error => {
      this.failed = true;
      clearTimeout(this.timer);
      this.onFailure(error);
    });
    return task;
  }

  private charge(bytes: number): void {
    if (bytes > this.options.maxRunBytes - this.runBytes) throw new Error("Backtest history run quota exceeded");
    this.chargeSpool(bytes);
    this.runBytes += bytes;
  }

  private async initialize(): Promise<void> {
    if (this.initialized) return;
    const bytes = Buffer.from(JSON.stringify(this.binding));
    // Keep space for the terminal manifest even after row admission reaches its quota.
    this.charge(bytes.length + MAX_METADATA_BYTES);
    await this.store(bytes.length + MAX_METADATA_BYTES, async () => {
      await mkdir(this.directory, { mode: 0o700 });
      await syncDirectory(this.options.directory);
      await replaceMetadata(this.directory, "run.json", bytes);
    });
    this.measurements.metadataBytes += bytes.length;
    this.initialized = true;
  }

  private async accept(frame: Buffer, success: boolean): Promise<void> {
    const startedAt = performance.now();
    try {
      if (this.segment && this.segment.bytes + frame.length > this.options.segmentBytes) await this.seal(this.segment);
      if (this.frames.length && this.bufferedBytes + frame.length > this.options.batchBytes) await this.flush();
      // Reserve the footer alongside the first row so an admitted segment can always be sealed within quota.
      this.charge(frame.length + (this.segment ? 0 : MAX_METADATA_BYTES));
      const segment = this.segment ??= { firstSequence: this.nextSequence, events: 0, bytes: 0, hash: createHash("sha256") };
      this.nextSequence++;
      this.incomplete ||= !success;
      segment.events++;
      segment.bytes += frame.length;
      this.frames.push(frame);
      this.bufferedBytes += frame.length;
      this.metrics.peakBufferedRows = Math.max(this.metrics.peakBufferedRows, this.frames.length);
      this.metrics.peakBufferedBytes = Math.max(this.metrics.peakBufferedBytes, this.bufferedBytes);
      if (segment.bytes >= this.options.segmentBytes) await this.seal(segment);
      else if (this.frames.length >= this.options.batchRows || this.bufferedBytes >= this.options.batchBytes) await this.flush();
      if (this.segment && !this.drain && !this.timer) this.armSync(this.segment);
    } finally {
      this.metrics.producerWaitMs += performance.now() - startedAt;
    }
  }

  private armSync(segment: Segment): void {
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.schedule(async () => {
        if (this.failed || this.segment !== segment) return;
        await this.flush();
        // A flush can have emptied the batch before the age timer fired.
        if (this.dirty && segment.file) await this.sync(segment.file);
      }).catch(() => {});
    }, this.options.syncMs);
    this.timer.unref();
  }

  private async flush(): Promise<void> {
    const segment = this.segment;
    if (!segment || !this.frames.length) return;
    const startedAt = performance.now();
    await this.store(this.bufferedBytes, async () => {
      if (!segment.file) {
        segment.file = await open(this.segmentPath("open"), CREATE_FILE, 0o600);
        await syncDirectory(this.directory);
      }
      await writeFrames(segment.file, this.frames);
    });
    for (const frame of this.frames) segment.hash.update(frame);
    this.metrics.submittedRows += this.frames.length;
    this.measurements.appends++;
    this.measurements.appendMs += performance.now() - startedAt;
    this.frames = [];
    this.bufferedBytes = 0;
    this.dirty = true;
  }

  private async seal(segment: Segment): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    await this.flush();
    const footer = Buffer.from(JSON.stringify(segmentFooter(
      this.binding, this.measurements.segments, segment.firstSequence, segment.events, segment.bytes, segment.hash.digest("hex"),
    )) + "\n");
    const file = segment.file!;
    await this.store(footer.length, async () => {
      await writeFrames(file, [footer]);
      await this.sync(file);
      await file.close();
      segment.file = undefined;
      await rename(this.segmentPath("open"), this.segmentPath("sealed"));
      await syncDirectory(this.directory);
    });
    this.segment = undefined;
    this.measurements.segments++;
    this.measurements.metadataBytes += footer.length;
    // Release only the unused part of the reservation. Retained bytes stay charged.
    this.charge(footer.length - MAX_METADATA_BYTES);
    this.sealedEvents += segment.events;
    this.metrics.acknowledgedRows = this.sealedEvents;
  }

  private segmentPath(state: "open" | "sealed"): string {
    return join(this.directory, `${this.measurements.segments}.${state}`);
  }

  private async sync(file: FileHandle): Promise<void> {
    const startedAt = performance.now();
    try {
      await file.sync();
    } catch (error) {
      this.storageFailed = true;
      throw error;
    }
    this.dirty = false;
    this.measurements.segmentSyncs++;
    this.measurements.segmentSyncMs += performance.now() - startedAt;
  }

  private async store(bytes: number, write: () => Promise<void>): Promise<void> {
    try {
      await this.writeWithFreeSpace(bytes, write);
    } catch (error) {
      this.storageFailed = true;
      throw error;
    }
  }

  private async writeMetadata(name: string, value: object): Promise<void> {
    const bytes = Buffer.from(JSON.stringify(value));
    await this.store(bytes.length, () => replaceMetadata(this.directory, name, bytes));
    this.measurements.metadataBytes += bytes.length;
    this.charge(bytes.length - MAX_METADATA_BYTES);
  }
}
