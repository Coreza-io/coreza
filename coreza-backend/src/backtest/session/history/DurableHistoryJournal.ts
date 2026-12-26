import { createHash, randomUUID, type Hash } from "node:crypto";
import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { lstat, mkdir, open, opendir, realpath, rename, rm, statfs, type FileHandle } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import type { BacktestHistoryMetrics } from "../BacktestBarHistory";
import { HistoryAdmissionError } from "./HistoryAdmissionError";
import { MAX_HISTORY_ROW_BYTES, type BarRow, type EncodedHistoryRow, type HistorySink } from "./HistorySink";
import {
  checkRow, CREATE_FILE, encodeJournalRow, journalUuid, JOURNAL_VERSION, MAX_METADATA_BYTES, readJournalFile, replaceMetadata,
  segmentFooter, SEGMENT_NAME, syncDirectory, writeFrames, type JournalBinding, type RunBinding,
} from "./JournalFormat";
import {
  journalManifest, privateDirectory, readJournalBinding, readJournalMetadata, readJournalSeal,
  recoverJournalRun, UnreadableJournalBinding, type RecoveredJournal,
} from "./JournalRecovery";
import { matchesArchiveIdentity, type JournalSeal, type LocalHistorySpool, type LocalRunInspection, type ReclaimAuthorization } from "./LocalHistorySpool";

export type { JournalActivation, JournalSeal } from "./LocalHistorySpool";

const MIB = 1024 * 1024;
const MAX_SEGMENT_BYTES = MAX_HISTORY_ROW_BYTES + MAX_METADATA_BYTES;
const OWNER = ".owner";
// Linux ext2/3/4, XFS and Btrfs on a local persistent volume.
const LOCAL_FILESYSTEMS = new Set([0xef53, 0x58465342, 0x9123683e]);

export async function checkLinuxHistoryFilesystem(directory: string): Promise<void> {
  const fsType = (await statfs(directory)).type >>> 0;
  if (process.platform !== "linux" || !LOCAL_FILESYSTEMS.has(fsType)) {
    throw new HistoryAdmissionError("HISTORY_FILESYSTEM_UNSUPPORTED", "Use a local Linux journal volume formatted as ext2/3/4, XFS, or Btrfs.");
  }
}

async function lockSpool(directory: string, spoolId: string, initialize: boolean) {
  await checkLinuxHistoryFilesystem(directory);
  const owner = join(directory, OWNER);
  if (initialize) {
    await mkdir(owner, { mode: 0o700 }).catch(error => { if (error.code !== "EEXIST") throw error; });
  } else {
    await privateDirectory(owner);
    const originalId = await readJournalFile(join(owner, "spool-id"), MAX_METADATA_BYTES);
    if (originalId.toString() !== spoolId) {
      throw new HistoryAdmissionError("HISTORY_SPOOL_ID_MISMATCH", "Use the BACKTEST_HISTORY_SPOOL_ID already assigned to this volume.");
    }
  }
  // A regular .owner file belongs to the previous protocol and requires exclusive maintenance.
  if (!(await lstat(owner)).isDirectory()) {
    throw new HistoryAdmissionError("HISTORY_SPOOL_LOCKED", "The journal uses a legacy owner marker. Follow the exclusive spool maintenance procedure.", 409);
  }
  await privateDirectory(owner);
  const lock = await open(join(owner, "lock"), constants.O_RDWR | constants.O_CREAT
    | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const stat = await lock.stat();
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()) {
      throw new HistoryAdmissionError("HISTORY_SPOOL_UNSAFE_PATH", "The journal lock must be a private file owned by the backend user.");
    }
    // File descriptor 3 shares Node's open file description. Closing the helper's
    // copy leaves the lock held until Node closes its copy or the process exits.
    await new Promise<void>((resolve, reject) => {
      const child = spawn("/usr/bin/flock", ["--nonblock", "--conflict-exit-code", "75", "--exclusive", "3"], {
        stdio: ["ignore", "ignore", "ignore", lock.fd],
      });
      const unavailable = new HistoryAdmissionError("HISTORY_BACKEND_UNAVAILABLE", "The journal lock could not start. Check that util-linux flock is installed.");
      child.once("error", () => reject(unavailable));
      child.once("close", code => {
        if (code === 0) resolve();
        else if (code === 75) reject(new HistoryAdmissionError("HISTORY_SPOOL_LOCKED", "Another backend holds the journal spool lock.", 409));
        else reject(unavailable);
      });
    });
    const volumeIdPath = join(owner, "spool-id");
    const volumeId = await readJournalFile(volumeIdPath, MAX_METADATA_BYTES).catch(error => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if ((!volumeId && !initialize) || (volumeId && volumeId.toString() !== spoolId)) {
      throw new HistoryAdmissionError("HISTORY_SPOOL_ID_MISMATCH", "Use the BACKTEST_HISTORY_SPOOL_ID already assigned to this volume.");
    }
    // Commit an ID for an existing volume only after all run bindings have been checked.
    await syncDirectory(directory);
    return { lock, identified: Boolean(volumeId) };
  } catch (error) {
    await lock.close();
    throw error;
  }
}

export interface SpoolOptions {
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
  segmentRows?: number;
}

export class HistoryJournalSpool implements LocalHistorySpool {
  readonly backend = "linux_file";
  private readonly active = new Set<string>();
  private nextRemovalSweepAt = 0;
  private readonly pendingRemovals = new Map<string, number>();
  private usedBytes = 0;
  private writingBytes = 0;
  private closing?: Promise<void>;
  private corrupt = false;

  private constructor(private readonly options: Readonly<Required<SpoolOptions>>, private readonly lock: FileHandle) {}

  static async open(
    options: SpoolOptions & { initialize?: boolean }, onCorrupt?: (runId: string) => void,
  ): Promise<HistoryJournalSpool> {
    const config = {
      maxActiveJournals: 2, batchRows: 256, batchBytes: MIB, syncMs: 250, segmentBytes: 4 * MIB, segmentRows: 512,
      ...options, directory: resolve(options.directory),
    };
    const limit = (value: number, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(value) && value > 0 && value <= max;
    if (!isAbsolute(options.directory) || !journalUuid(config.spoolId) || !limit(config.maxSpoolBytes)
      || !limit(config.maxRunBytes, config.maxSpoolBytes) || !limit(config.minFreeBytes)
      || !limit(config.maxActiveJournals, 4) || !limit(config.batchRows, 256)
      || !limit(config.batchBytes, 2 * MIB) || !limit(config.segmentBytes, MAX_HISTORY_ROW_BYTES)
      || !limit(config.segmentRows, 512) || config.batchBytes > config.segmentBytes || !limit(config.syncMs, 1000)) {
      throw new HistoryAdmissionError("HISTORY_SPOOL_INVALID_CONFIG", "Set an absolute spool directory, a stable UUID, and valid journal byte limits.");
    }
    const canonical = await realpath(config.directory).catch(() => {
      throw new HistoryAdmissionError("HISTORY_SPOOL_UNSAFE_PATH", "Configure an existing private journal directory accessible to the backend.");
    });
    if (canonical !== config.directory) {
      throw new HistoryAdmissionError("HISTORY_SPOOL_UNSAFE_PATH", "Use a canonical journal directory without symbolic links.");
    }
    await privateDirectory(config.directory);
    const { lock, identified } = await lockSpool(config.directory, config.spoolId, options.initialize !== false);
    const spool = new HistoryJournalSpool(config, lock);
    try {
      for await (const entry of await opendir(config.directory)) {
        if (entry.name === OWNER) continue;
        const acknowledged = entry.name.endsWith(".acked");
        const runId = acknowledged ? entry.name.slice(0, -6) : entry.name;
        if (!entry.isDirectory() || !journalUuid(runId)) {
          throw new HistoryAdmissionError("HISTORY_SPOOL_CORRUPT", "The journal root contains unexpected entries. Use the assigned journal directory.");
        }
        const directory = join(config.directory, entry.name);
        if (!identified) {
          // Never claim a populated volume or resume its reclaims without proof of identity.
          if (acknowledged) {
            throw new HistoryAdmissionError("HISTORY_SPOOL_ID_MISMATCH", "Restore the original volume UUID before resuming acknowledged journal cleanup.");
          }
          await privateDirectory(directory);
          await readJournalBinding(directory, runId, config.spoolId).catch(() => {
            throw new HistoryAdmissionError("HISTORY_SPOOL_ID_MISMATCH", "Verify the original UUID of the populated journal volume before opening it.");
          });
        }
        if (acknowledged) {
          await spool.removeAcknowledged(entry.name);
          continue;
        }
        try {
          // Establish the spool budget before the worker can stage recovery copies.
          const bytes = await journalDiskBytes(directory);
          spool.usedBytes += bytes;
        } catch (error) {
          if (!identified || !onCorrupt) throw error;
          spool.corrupt = true;
          onCorrupt(entry.name);
        }
      }
      if (!spool.corrupt && !identified) {
        const owner = join(config.directory, OWNER);
        await rm(join(owner, "spool-id.tmp"), { force: true });
        await replaceMetadata(owner, "spool-id", Buffer.from(config.spoolId));
      }
      return spool;
    } catch (error) {
      await spool.close();
      throw error;
    }
  }

  createJournal(binding: RunBinding, metrics: BacktestHistoryMetrics, onFailure: (error: unknown) => void) {
    return this.reserveJournal(binding).createSink(metrics, onFailure);
  }

  reserveJournal(binding: RunBinding) {
    const { runId, workflowId, userId } = binding;
    if (!journalUuid(runId) || !journalUuid(workflowId) || !journalUuid(userId)) {
      throw new Error("Invalid backtest history run binding");
    }
    if (this.corrupt) throw journalCorruption();
    if (this.closing) throw new HistoryAdmissionError("HISTORY_BACKEND_UNAVAILABLE", "The journal spool is closing.");
    if (this.active.has(runId)) {
      throw new HistoryAdmissionError("HISTORY_CONCURRENCY_LIMIT", "This run already owns a journal.", 409);
    }
    if (this.active.size >= this.options.maxActiveJournals) {
      throw new HistoryAdmissionError("HISTORY_CONCURRENCY_LIMIT", "Journal capacity is busy. Retry after an active capture finishes.", 429);
    }
    if (this.usedBytes >= this.options.maxSpoolBytes) {
      throw new HistoryAdmissionError("HISTORY_SPOOL_FULL", "The journal spool has reached its byte limit. Wait for archival or clear old history.", 429);
    }
    const identity: JournalBinding = Object.freeze({
      version: JOURNAL_VERSION, spoolId: this.options.spoolId, generation: randomUUID(), runId, userId, workflowId,
    });
    this.active.add(runId);
    let journal: DurableHistoryJournal | undefined;
    let sourceEvents: number | null = null;
    let released = false;
    const release = async (failedReservation = 0) => {
      if (released) return;
      released = true;
      try {
        if (failedReservation) {
          const remaining = await journalDiskBytes(join(this.directory, runId));
          // Unwritten reservations can be refunded once the failed writer closes its files.
          this.usedBytes -= Math.max(0, failedReservation - remaining);
        }
      } catch {
        // Keep the reservation if disk usage could not be measured. Startup will reconcile it.
      } finally {
        this.active.delete(runId);
      }
    };
    return {
      binding: identity,
      createSink: (metrics: BacktestHistoryMetrics, onFailure: (error: unknown) => void, signal?: AbortSignal) => {
        if (released || journal) throw new Error("Backtest history activation has already used its journal");
        sourceEvents = metrics.expectedSourceEvents;
        metrics.journalBackend = this.backend;
        return journal = new DurableHistoryJournal(
          identity, this.options, metrics, onFailure,
          bytes => {
            if (bytes > this.options.maxSpoolBytes - this.usedBytes) throw new Error("Backtest history spool quota exceeded");
            this.usedBytes += bytes;
          },
          (bytes, write) => this.writeWithFreeSpace(bytes, write), release, signal,
        );
      },
      get sourceEvents() { return sourceEvents; },
      get seal() { return journal?.sealMetadata; },
      close: async () => {
        if (journal) await journal.close(false);
        else await release();
      },
    };
  }

  get directory(): string { return this.options.directory; }
  get spoolId(): string { return this.options.spoolId; }
  get corruption(): HistoryAdmissionError | undefined { return this.corrupt ? journalCorruption() : undefined; }

  async checkAdmissionSpace(): Promise<void> {
    if (this.usedBytes >= this.options.maxSpoolBytes) {
      throw new HistoryAdmissionError("HISTORY_SPOOL_FULL", "The journal spool has reached its byte limit. Wait for archival or clear old history.", 429);
    }
    await this.checkFreeSpace(2 * MAX_METADATA_BYTES);
  }

  async inspectRun(runId: string): Promise<LocalRunInspection> {
    const directory = this.inactiveRunDirectory(runId);
    const present = await privateDirectory(directory).catch(error => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (!present) return { state: "absent" };
    const metadata = await readJournalMetadata(directory, runId, this.spoolId).catch(error => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (!metadata) return { state: "incomplete" };
    const { binding, sourceEvents } = metadata;
    const seal = await readJournalSeal(directory, binding, sourceEvents);
    return seal ? { state: "sealed", binding, seal } : { state: "incomplete", binding };
  }

  async sealedBlockBytes(runId: string, index: number): Promise<number> {
    const stat = await lstat(this.sealedBlockPath(runId, index));
    if (!stat.isFile() || stat.size < 1 || stat.size > MAX_SEGMENT_BYTES) {
      throw new Error("Invalid sealed backtest journal block");
    }
    return stat.size;
  }

  async readSealedBlock(runId: string, index: number, signal: AbortSignal): Promise<Buffer> {
    signal.throwIfAborted();
    await privateDirectory(this.inactiveRunDirectory(runId));
    const bytes = await readJournalFile(this.sealedBlockPath(runId, index), MAX_SEGMENT_BYTES);
    signal.throwIfAborted();
    return bytes;
  }

  private sealedBlockPath(runId: string, index: number): string {
    if (!Number.isSafeInteger(index) || index < 0) throw new Error("Invalid backtest journal block index");
    return join(this.inactiveRunDirectory(runId), `${index}.sealed`);
  }

  private inactiveRunDirectory(runId: string): string {
    if (!journalUuid(runId) || this.active.has(runId)) throw new Error("Backtest journal must be inactive");
    return join(this.directory, runId);
  }

  async recoverInactiveRun(runId: string, signal?: AbortSignal): Promise<RecoveredJournal> {
    const directory = this.inactiveRunDirectory(runId);
    const before = await journalDiskBytes(directory, undefined, signal);
    let reserved = 0;
    try {
      const recovered = await recoverJournalRun(directory, runId, this.spoolId, (bytes, write) => {
        if (bytes > this.options.maxSpoolBytes - this.usedBytes) throw new Error("Backtest history recovery requires spool capacity");
        // Charge during the write, including while another producer is admitting rows.
        reserved = bytes;
        this.usedBytes += bytes;
        return this.writeWithFreeSpace(bytes, write);
      }, signal);
      this.usedBytes += recovered.diskBytes - before - reserved;
      return recovered;
    } catch (error) {
      // Cooperative cancellation happens before recovery changes any files.
      if (!signal?.aborted || error !== signal.reason) {
        this.usedBytes += await journalDiskBytes(directory) - before - reserved;
      }
      throw error;
    }
  }

  async *inactiveRuns(onCleanupFailure: (runId: string) => void): AsyncGenerator<string> {
    const retryRemoval = (name: string) => this.removeAcknowledged(name).catch(() => onCleanupFailure(name.slice(0, -6)));
    const cleanupDue = Date.now() >= this.nextRemovalSweepAt;
    if (cleanupDue) {
      this.nextRemovalSweepAt = Date.now() + 5000;
      for (const name of this.pendingRemovals.keys()) await retryRemoval(name);
    }
    for await (const entry of await opendir(this.directory)) {
      if (!entry.isDirectory()) continue;
      if (entry.name.endsWith(".acked") && journalUuid(entry.name.slice(0, -6))) {
        if (cleanupDue && !this.pendingRemovals.has(entry.name)) await retryRemoval(entry.name);
      } else if (journalUuid(entry.name) && !this.active.has(entry.name)) {
        yield entry.name;
      }
    }
  }

  async isRemovalComplete(runId: string): Promise<boolean> {
    if (!journalUuid(runId) || this.active.has(runId) || this.pendingRemovals.has(`${runId}.acked`)) {
      return false;
    }
    for (const name of [runId, `${runId}.acked`]) {
      try {
        await lstat(join(this.directory, name));
        return false;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    return true;
  }

  async acknowledge(proof: ReclaimAuthorization, signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted();
    const { runId, spoolId } = proof;
    const directory = this.inactiveRunDirectory(runId);
    if (spoolId !== this.spoolId) throw new Error("Backtest journal reclamation has the wrong spool identity");
    const name = `${runId}.acked`;
    const present = await privateDirectory(directory).catch(error => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (!present) {
      await this.removeAcknowledged(name);
      return true;
    }
    const metadata = await (proof.kind === "archived"
      ? readJournalMetadata(directory, runId, spoolId)
      : readJournalBinding(directory, runId, spoolId).then(binding => ({ binding, sourceEvents: null }))).catch(error => {
      if (error.code !== "ENOENT" && !(proof.kind === "discarded" && error instanceof UnreadableJournalBinding)) throw error;
      return undefined;
    });
    const binding = metadata?.binding;
    if (binding && !matchesArchiveIdentity(binding, proof)) {
      throw new Error("Backtest journal reclamation has the wrong run identity");
    }
    let sealedBlocks = 0;
    let retainEvidence = false;
    const bytes = await journalDiskBytes(directory, proof.kind === "archived" ? name => {
      const segment = SEGMENT_NAME.exec(name);
      if (segment?.[2] === "sealed") {
        if (Number(segment[1]) >= proof.segments) throw new Error("Backtest journal extends beyond the verified archive");
        sealedBlocks++;
      } else if (segment || name === "recovery.quarantine" || name === "recovery.tmp") {
        retainEvidence = true;
      } else if (!["run.json", "run.json.tmp", "manifest.json", "manifest.json.tmp"].includes(name)) {
        throw new Error("Unexpected file in backtest journal");
      }
    } : undefined, signal);
    if (proof.kind === "archived") {
      if (retainEvidence) return false;
      if (sealedBlocks !== proof.segments || (!binding && (proof.segments || proof.events))) {
        throw new Error("Backtest journal does not match the verified archive coverage");
      }
      const seal = metadata && await readJournalSeal(directory, metadata.binding, metadata.sourceEvents);
      if (seal && (seal.events !== proof.events || seal.segments !== proof.segments)) {
        throw new Error("Backtest journal seal does not match the verified archive coverage");
      }
      if (!binding) await recoverJournalRun(directory, runId, spoolId, undefined, signal);
    }
    signal?.throwIfAborted();
    await rename(directory, join(this.directory, name));
    this.pendingRemovals.set(name, bytes);
    await this.removeAcknowledged(name);
    return true;
  }

  private async removeAcknowledged(name: string): Promise<void> {
    const directory = join(this.directory, name);
    // Persist the acknowledgement before unlinking, including when a previous sync failed.
    await syncDirectory(this.directory);
    await privateDirectory(directory).then(
      () => rm(directory, { recursive: true }),
      error => { if (error.code !== "ENOENT") throw error; },
    );
    await syncDirectory(this.directory);
    this.usedBytes = Math.max(0, this.usedBytes - (this.pendingRemovals.get(name) ?? 0));
    this.pendingRemovals.delete(name);
  }

  close(): Promise<void> {
    if (this.active.size) throw new Error("Close active backtest journals before releasing their spool");
    return this.closing ??= this.lock.close();
  }

  private async writeWithFreeSpace(bytes: number, write: () => Promise<void>): Promise<void> {
    this.writingBytes += bytes;
    try {
      await this.checkFreeSpace();
      await write();
    } finally {
      this.writingBytes -= bytes;
    }
  }

  private async checkFreeSpace(extraBytes = 0): Promise<void> {
    const { bsize, bavail } = await statfs(this.options.directory, { bigint: true }).catch(() => {
      throw new HistoryAdmissionError("HISTORY_BACKEND_UNAVAILABLE", "The journal volume's free space could not be checked.");
    });
    // Cover block rounding for each in-flight write and the prospective admission.
    const writers = this.active.size + Number(extraBytes > 0);
    if (bsize * bavail < BigInt(this.options.minFreeBytes) + BigInt(this.writingBytes) + BigInt(extraBytes) + bsize * BigInt(writers)) {
      throw new HistoryAdmissionError("HISTORY_DISK_LOW", "The journal volume is below its free-space minimum.", 429);
    }
  }
}

function journalCorruption() {
  return new HistoryAdmissionError("HISTORY_SPOOL_CORRUPT", "The journal spool needs recovery before admitting more runs.");
}

async function journalDiskBytes(directory: string, onFile?: (name: string) => void, signal?: AbortSignal): Promise<number> {
  signal?.throwIfAborted();
  try {
    await privateDirectory(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
  let bytes = 0;
  for await (const entry of await opendir(directory)) {
    signal?.throwIfAborted();
    if (!entry.isFile()) throw new Error("Unexpected entry in backtest journal");
    onFile?.(entry.name);
    bytes += (await lstat(join(directory, entry.name))).size;
  }
  return bytes;
}

interface Segment {
  firstSequence: number;
  events: number;
  bytes: number;
  hash: Hash;
  file?: FileHandle;
}

class DurableHistoryJournal implements HistorySink {
  sealMetadata?: JournalSeal;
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
    private readonly releaseRun: (failedReservation: number) => Promise<void>,
    private readonly signal?: AbortSignal,
  ) {
    this.directory = join(options.directory, binding.runId);
    metrics.batchProfile = { name: "journal", rows: options.batchRows, bytes: options.batchBytes, ageMs: options.syncMs };
    metrics.effectiveBatchProfile = "journal";
    metrics.admissionMode = "actual";
  }

  encodeRow(row: BarRow): EncodedHistoryRow {
    return encodeJournalRow(row);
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
          complete && !this.failed && !this.incomplete && !this.signal?.aborted, this.metrics.expectedSourceEvents);
        const sealing = performance.now();
        await this.writeMetadata("manifest.json", manifest);
        this.metrics.journalSealMs = performance.now() - sealing;
        this.sealMetadata = manifest;
      } finally {
        this.frames = [];
        await this.segment?.file?.close();
      }
    }).catch(() => {
      // The shared capture path reports sink failures through onFailure.
    }).finally(() => {
      this.metrics.finalDrainMs += performance.now() - startedAt;
      return this.releaseRun(this.sealMetadata ? 0 : this.runBytes);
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
    const bytes = Buffer.from(JSON.stringify({ ...this.binding, sourceEvents: this.metrics.expectedSourceEvents }));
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
      this.metrics.acceptedArchiveRows++;
      this.incomplete ||= !success;
      segment.events++;
      segment.bytes += frame.length;
      this.frames.push(frame);
      this.bufferedBytes += frame.length;
      this.metrics.peakBufferedRows = Math.max(this.metrics.peakBufferedRows, this.frames.length);
      this.metrics.peakBufferedBytes = Math.max(this.metrics.peakBufferedBytes, this.bufferedBytes);
      if (segment.bytes >= this.options.segmentBytes || segment.events >= this.options.segmentRows) await this.seal(segment);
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
    const elapsed = performance.now() - startedAt;
    this.measurements.appendMs += elapsed;
    this.metrics.journalAppendMs += elapsed;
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
    this.metrics.archiveRawBytes += segment.bytes + footer.length;
    this.metrics.acknowledgedRows = this.sealedEvents;
    this.metrics.locallyDurableRows = this.sealedEvents;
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
    const elapsed = performance.now() - startedAt;
    this.measurements.segmentSyncMs += elapsed;
    this.metrics.journalSyncMs += elapsed;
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
