import { open, lstat, link, unlink, type FileHandle } from "node:fs/promises";
import { resolve, extname } from "node:path";
import type { BacktestHistoryMetrics } from "../BacktestBarHistory";
import type { Database } from "../../../types/supabase";

type Row = Database["public"]["Tables"]["workflow_runs"]["Insert"];
const MAX_ROW_BYTES = 8 * 1024 * 1024;

// Local operator configuration only. Never accept an export path from a workflow or HTTP request.
export function historyFixtureExportPath(): string | undefined {
  if (process.env.BACKTEST_HISTORY_EXPORT_ENABLED !== "true") return;
  if (process.env.NODE_ENV === "production") {
    throw new Error("Backtest history fixture export is available only in non-production environments");
  }
  const path = resolve(process.env.BACKTEST_HISTORY_EXPORT_PATH?.trim() || "./history.ndjson");
  if (extname(path).toLowerCase() !== ".ndjson") {
    throw new Error("BACKTEST_HISTORY_EXPORT_PATH must end in .ndjson");
  }
  return path;
}

// The caller is the single ordered backtest producer. Each write is awaited, so
// there is no growing file queue or whole-run buffer. Only publish after runAll
// completes successfully. A partial file is intentionally retained on failure.
export class HistoryFixtureExporter {
  private handle?: FileHandle;
  private opening?: Promise<FileHandle>;
  private pending?: Promise<void>;
  private closing?: Promise<void>;
  private publishing?: Promise<void>;
  private failed = false;
  private written = 0;
  private lastSequence = -1;
  private readonly partialPath: string;

  constructor(
    private readonly path: string,
    private readonly parentRunId: string,
    private readonly metrics: BacktestHistoryMetrics,
    private readonly onFailure: (error: unknown) => void,
  ) {
    this.partialPath = path + ".partial";
    metrics.persistenceMode = "ndjson-export";
    metrics.exportPath = path;
  }

  measureRowBytes(row: Row): number {
    // Match the normal RPC JSON nesting depth and row-plus-separator sizing.
    return Buffer.byteLength(JSON.stringify({ p_rows: [row] }))
      - Buffer.byteLength(JSON.stringify({ p_rows: [] })) + 1;
  }

  private async openFile(): Promise<FileHandle> {
    // Fail early on a previous completed file; exclusive create also prevents
    // concurrent exporters sharing the same partial path.
    try {
      await lstat(this.path);
      throw new Error("History fixture already exists; move it or choose another export path");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const handle = await open(this.partialPath, "wx", 0o600);
    this.handle = handle;
    return handle;
  }

  enqueue(buildRow: () => { row: Row; bytes: number }): Promise<void> {
    if (this.closing || this.pending || this.failed) {
      return Promise.reject(new Error("History fixture exporter is not accepting rows"));
    }
    const task = this.append(buildRow);
    this.pending = task;
    return task.finally(() => { this.pending = undefined; });
  }

  private async append(buildRow: () => { row: Row; bytes: number }): Promise<void> {
    try {
      const { row, bytes } = buildRow();
      if (bytes + 1 > MAX_ROW_BYTES) throw new Error("History fixture event exceeds the 8 MiB limit");
      const scope = row.scope_snapshot;
      if (!scope || typeof scope !== "object" || Array.isArray(scope)
        || scope.backtestParentRunId !== this.parentRunId
        || scope.backtestBarSequence !== this.lastSequence + 1) {
        throw new Error("History fixture event sequence or parent does not match");
      }
      const line = JSON.stringify(row) + "\n";
      const handle = await (this.opening ??= this.openFile());
      this.metrics.submittedRows++;
      const startedAt = performance.now();
      try {
        await handle.writeFile(line, "utf8");
      } finally {
        this.metrics.exportWriteMs += performance.now() - startedAt;
      }
      this.lastSequence++;
      this.written++;
      this.metrics.exportWrittenRows = this.written;
      this.metrics.exportWrittenBytes += Buffer.byteLength(line);
      if (this.written % 256 === 0) this.metrics.sampleProcessMemory();
    } catch (error) {
      this.failed = true;
      throw error;
    }
  }

  close(): Promise<void> {
    return this.closing ??= this.finish();
  }

  private async finish(): Promise<void> {
    const startedAt = performance.now();
    try {
      await this.pending?.catch(() => {});
      const handle = this.handle;
      if (handle) {
        try {
          if (!this.failed) await handle.sync();
        } finally {
          this.handle = undefined;
          await handle.close();
        }
      }
    } catch (error) {
      this.failed = true;
      this.onFailure(error);
    } finally {
      this.metrics.finalDrainMs += performance.now() - startedAt;
    }
  }

  publish(expectedRows: number): Promise<void> {
    return this.publishing ??= this.publishComplete(expectedRows);
  }

  private async publishComplete(expectedRows: number): Promise<void> {
    await this.close();
    if (this.failed) return;
    try {
      if (expectedRows < 1 || this.written !== expectedRows) {
        throw new Error(`Incomplete history fixture: wrote ${this.written} of ${expectedRows} events`);
      }
      // Atomic no-overwrite publication on the same filesystem. A rename can
      // replace an existing file on some platforms. Hard links are supported on
      // local NTFS and typical POSIX filesystems; fail explicitly otherwise.
      await link(this.partialPath, this.path);
      this.metrics.acknowledgedRows = this.written;
      this.metrics.exportComplete = true;
      // Publication is complete even if removing the extra hard link fails.
      await unlink(this.partialPath).catch(() => {});
      console.log(`[BacktestHistoryExport] Complete: ${this.written} rows -> ${this.path}`);
    } catch (error) {
      this.failed = true;
      this.onFailure(error);
    }
  }
}
