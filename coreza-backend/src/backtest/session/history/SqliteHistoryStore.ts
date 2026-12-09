import { createHash } from "node:crypto";
import { statfsSync, statSync } from "node:fs";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { HistoryAdmissionError } from "./HistoryAdmissionError";
import { MAX_HISTORY_ROW_BYTES } from "./HistorySink";
import { JOURNAL_VERSION, journalUuid, MAX_METADATA_BYTES, readSegment, segmentFooter, type JournalBinding } from "./JournalFormat";
import { journalManifest } from "./JournalRecovery";
import { matchesArchiveIdentity, type ReclaimAuthorization } from "./LocalHistorySpool";
import { WINDOWS_HISTORY_DATABASE, WINDOWS_HISTORY_FILES } from "./WindowsHistoryDirectory";

export interface SqliteHistoryOptions {
  directory: string;
  spoolId: string;
  maxSpoolBytes: number;
  maxRunBytes: number;
  minFreeBytes: number;
}

export const SQLITE_BATCH_ROWS = 256;
const PAGE_BYTES = 4096;
const WRITE_RESERVE = 64 * PAGE_BYTES;
const SQLITE_APPLICATION_ID = 0x435a484a;
const SQLITE_SPOOL_VERSION = 1;

interface Run {
  runId: string;
  workflowId: string;
  userId: string;
  generation: string;
  sourceEvents: number | null;
  events: number;
  segments: number;
  bytes: number;
  sealed: "complete" | "incomplete" | null;
  reclaiming: 0 | 1;
}

export function sqliteHistoryCorruption() {
  return new HistoryAdmissionError("HISTORY_SPOOL_CORRUPT", "The SQLite history journal contains invalid data. The spool was retained.");
}

function spoolFull() {
  return new HistoryAdmissionError("HISTORY_SPOOL_FULL", "The SQLite history spool reached its byte limit. Wait for archival before retrying.", 429);
}

export function sqliteHistoryError(error: unknown): HistoryAdmissionError {
  if (error instanceof HistoryAdmissionError) return error;
  const code = (error as { code?: string } | null)?.code;
  if (code?.startsWith("SQLITE_BUSY") || code?.startsWith("SQLITE_LOCKED")) {
    return new HistoryAdmissionError("HISTORY_SPOOL_LOCKED", "Another backend owns this SQLite history spool.", 409);
  }
  if (code?.startsWith("SQLITE_CORRUPT") || code === "SQLITE_NOTADB") return sqliteHistoryCorruption();
  if (code === "SQLITE_FULL" || code === "ENOSPC") return spoolFull();
  return new HistoryAdmissionError("HISTORY_BACKEND_UNAVAILABLE", "The SQLite history spool is unavailable. Check the native dependency, volume and permissions.");
}

export function openSqliteHistoryStore(options: SqliteHistoryOptions) {
  const { directory, spoolId, maxSpoolBytes, maxRunBytes, minFreeBytes } = options;
  const fileBytes = (name: string, unit: number) => {
    try {
      return Math.ceil(statSync(join(directory, name)).size / unit) * unit;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return 0;
    }
  };
  const occupied = (unit: number) => WINDOWS_HISTORY_FILES.reduce((sum, name) => sum + fileBytes(name, unit), 0);
  const disk = () => {
    const { bsize, bavail } = statfsSync(directory, { bigint: true });
    return { unit: Number(bsize), free: bsize * bavail };
  };
  const { unit, free } = disk();
  if (occupied(unit) === 0 && free < BigInt(minFreeBytes) + BigInt(WRITE_RESERVE + 4 * unit)) {
    throw new HistoryAdmissionError("HISTORY_DISK_LOW", "The Windows history volume is below its configured free-space reserve.", 429);
  }

  // Load the native binding only inside the SQLite worker.
  const Sqlite = require("better-sqlite3") as typeof Database;
  const db = new Sqlite(join(directory, WINDOWS_HISTORY_DATABASE), { timeout: 0 });
  const pragma = (sql: string) => db.pragma(sql, { simple: true });
  const checkpoint = () => { db.pragma("wal_checkpoint(TRUNCATE)"); };
  try {
    // In WAL mode this connection keeps the exclusive lifetime lock after the first write.
    if (pragma("locking_mode = EXCLUSIVE") !== "exclusive") throw sqliteHistoryCorruption();
    db.pragma("synchronous = FULL");
    const application = pragma("application_id");
    const fresh = application === 0 && !db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get();
    if (!fresh && (application !== SQLITE_APPLICATION_ID || pragma("user_version") !== SQLITE_SPOOL_VERSION)) {
      throw new HistoryAdmissionError("HISTORY_SPOOL_ID_MISMATCH", "Use the original SQLite spool directory and backend version.");
    }
    if (fresh) {
      db.pragma(`page_size = ${PAGE_BYTES}`);
      db.pragma("auto_vacuum = INCREMENTAL");
    } else {
      // Verify identity before writing a checkpoint or updating connection settings.
      const metadata = db.prepare<[], { spoolId: string; journalVersion: number }>(
        "SELECT spool_id AS spoolId, journal_version AS journalVersion FROM spool WHERE id = 1",
      ).get();
      if (metadata?.spoolId !== spoolId || metadata.journalVersion !== JOURNAL_VERSION) {
        throw new HistoryAdmissionError("HISTORY_SPOOL_ID_MISMATCH", "The SQLite history spool UUID or journal version does not match.");
      }
    }
    if (pragma("journal_mode = WAL") !== "wal") throw sqliteHistoryCorruption();
    db.pragma("synchronous = FULL");
    db.pragma("foreign_keys = ON");
    db.pragma("temp_store = MEMORY");
    if (pragma("synchronous") !== 2 || pragma("foreign_keys") !== 1
      || pragma("page_size") !== PAGE_BYTES || pragma("auto_vacuum") !== 2) throw sqliteHistoryCorruption();
    db.pragma("wal_autocheckpoint = 256");
    db.pragma(`max_page_count = ${Math.min(0xfffffffe, Math.floor(maxSpoolBytes / PAGE_BYTES))}`);
    db.transaction(() => {
      if (fresh) {
        db.exec(`
          PRAGMA application_id = ${SQLITE_APPLICATION_ID};
          PRAGMA user_version = ${SQLITE_SPOOL_VERSION};
          CREATE TABLE spool (
            id INTEGER PRIMARY KEY CHECK (id = 1), spool_id TEXT NOT NULL, journal_version INTEGER NOT NULL
          ) STRICT;
          CREATE TABLE runs (
            runId TEXT PRIMARY KEY, workflowId TEXT NOT NULL, userId TEXT NOT NULL, generation TEXT NOT NULL,
            sourceEvents INTEGER CHECK (sourceEvents >= 0 AND sourceEvents <= 2147483647),
            events INTEGER NOT NULL DEFAULT 0 CHECK (events >= 0 AND (sourceEvents IS NULL OR events <= sourceEvents)),
            segments INTEGER NOT NULL DEFAULT 0 CHECK (segments >= 0 AND segments <= events),
            bytes INTEGER NOT NULL DEFAULT 0 CHECK (bytes >= 0),
            sealed TEXT CHECK (sealed IN ('complete', 'incomplete')),
            reclaiming INTEGER NOT NULL DEFAULT 0 CHECK (reclaiming IN (0, 1)),
            CHECK (sealed IS NOT 'complete' OR (sourceEvents IS NOT NULL AND events = sourceEvents))
          ) WITHOUT ROWID, STRICT;
          CREATE TABLE blocks (
            runId TEXT NOT NULL REFERENCES runs(runId), idx INTEGER NOT NULL CHECK (idx >= 0),
            firstSequence INTEGER NOT NULL CHECK (firstSequence >= 0),
            events INTEGER NOT NULL CHECK (events BETWEEN 1 AND ${SQLITE_BATCH_ROWS}), raw BLOB NOT NULL,
            PRIMARY KEY (runId, idx)
          ) WITHOUT ROWID, STRICT;
        `);
        db.prepare("INSERT INTO spool VALUES (1, ?, ?)").run(spoolId, JOURNAL_VERSION);
      }
      // BEGIN EXCLUSIVE takes the lifetime writer lock even for an existing spool.
    }).exclusive();
    if (pragma("locking_mode") !== "exclusive") throw sqliteHistoryCorruption();
  } catch (error) {
    db.close();
    throw error;
  }

  function reclaimPages() {
    if (Number(pragma("freelist_count")) > 0) db.pragma("incremental_vacuum(256)");
    checkpoint();
  }

  function checkSpace(payload = 0) {
    // Count both copies during checkpoint and allow transaction metadata and allocation rounding.
    const { unit, free } = disk();
    const extra = 2 * (payload + Math.ceil(payload / PAGE_BYTES) * 128 + WRITE_RESERVE) + 4 * unit;
    const current = occupied(unit);
    const minimum = BigInt(minFreeBytes) + BigInt(extra);
    if (current > maxSpoolBytes - extra || free < minimum) {
      reclaimPages();
      if (occupied(unit) > maxSpoolBytes - extra) throw spoolFull();
      if (disk().free < minimum) {
        throw new HistoryAdmissionError("HISTORY_DISK_LOW", "The Windows history volume is below its configured free-space reserve.", 429);
      }
    }
  }

  const runQuery = db.prepare<[string], Run>("SELECT * FROM runs WHERE runId = ?");
  const binding = (run: Run): JournalBinding => {
    if (![run.runId, run.workflowId, run.userId, run.generation].every(journalUuid)) throw sqliteHistoryCorruption();
    return { version: JOURNAL_VERSION, spoolId, runId: run.runId,
      workflowId: run.workflowId, userId: run.userId, generation: run.generation };
  };
  const requiredRun = (runId: string) => {
    const run = runQuery.get(runId);
    if (!run) throw sqliteHistoryCorruption();
    return run;
  };
  const blockQuery = db.prepare<[string, number], { firstSequence: number; events: number; raw: Buffer }>(
    "SELECT firstSequence, events, raw FROM blocks WHERE runId = ? AND idx = ? AND length(raw) <= " +
    (MAX_HISTORY_ROW_BYTES + MAX_METADATA_BYTES),
  );
  const blockBytes = db.prepare<[string, number], number>("SELECT length(raw) FROM blocks WHERE runId = ? AND idx = ?").pluck();
  const insertRun = db.prepare("INSERT INTO runs (runId, workflowId, userId, generation, sourceEvents) VALUES (?, ?, ?, ?, ?)");
  const insertBlock = db.prepare("INSERT INTO blocks VALUES (?, ?, ?, ?, ?)");
  const advanceRun = db.prepare("UPDATE runs SET events = events + ?, segments = segments + 1, bytes = bytes + ? WHERE runId = ?");
  const writeSeal = db.prepare("UPDATE runs SET sealed = ? WHERE runId = ?");
  const findRuns = db.prepare<[string], string>("SELECT runId FROM runs WHERE runId > ? ORDER BY runId LIMIT 32").pluck();
  const markReclaiming = db.prepare("UPDATE runs SET reclaiming = 1 WHERE runId = ?");
  const firstBlocks = db.prepare<[string], { idx: number; bytes: number }>(
    "SELECT idx, length(raw) AS bytes FROM blocks WHERE runId = ? ORDER BY idx LIMIT 9",
  );
  const extraBlock = db.prepare("SELECT 1 FROM blocks WHERE runId = ? AND idx >= ? LIMIT 1");
  const removeBlocks = db.prepare("DELETE FROM blocks WHERE runId = ? AND idx <= ?");
  const removeRun = db.prepare("DELETE FROM runs WHERE runId = ?");
  const remove = db.transaction((runId: string) => {
    const blocks = firstBlocks.all(runId);
    let bytes = 0;
    let count = 0;
    // Delete at most eight blocks and charge a large singleton by itself.
    for (const block of blocks) {
      if (count && (count === 8 || bytes + block.bytes > MAX_HISTORY_ROW_BYTES)) break;
      bytes += block.bytes;
      count++;
    }
    if (count) removeBlocks.run(runId, blocks[count - 1].idx);
    if (count !== blocks.length) return false;
    removeRun.run(runId);
    return true;
  });
  const commitBlock = db.transaction((run: Run, count: number, raw: Buffer) => {
    insertBlock.run(run.runId, run.segments, run.events, count, raw);
    advanceRun.run(count, raw.length, run.runId);
  });

  function verifiedBlock(runId: string, index: number, firstSequence?: number) {
    const run = requiredRun(runId);
    const block = blockQuery.get(runId, index);
    if (run.reclaiming || !block || index >= run.segments
      || (firstSequence !== undefined && block.firstSequence !== firstSequence)) throw sqliteHistoryCorruption();
    try {
      const events = readSegment(block.raw, binding(run), index, block.firstSequence, true);
      if (events === block.events) return block;
    } catch { /* Retain the invalid block and report only the error code. */ }
    throw sqliteHistoryCorruption();
  }

  return {
    checkSpace,
    usage() {
      const { unit } = disk();
      const [databaseBytes, walBytes, sharedMemoryBytes, rollbackBytes] = WINDOWS_HISTORY_FILES.map(name => fileBytes(name, unit));
      return { databaseBytes, walBytes, sharedMemoryBytes, rollbackBytes,
        allocatedBytes: databaseBytes + walBytes + sharedMemoryBytes + rollbackBytes + unit,
        reusableBytes: Number(pragma("freelist_count")) * PAGE_BYTES };
    },
    begin(id: JournalBinding, sourceEvents: number | null) {
      if (runQuery.get(id.runId)) throw new HistoryAdmissionError("HISTORY_CONCURRENCY_LIMIT", "This run already has a local journal.", 409);
      checkSpace();
      insertRun.run(id.runId, id.workflowId, id.userId, id.generation, sourceEvents);
    },
    append(runId: string, firstSequence: number, count: number, payload: Uint8Array) {
      const run = requiredRun(runId);
      if (run.sealed || run.reclaiming || run.events !== firstSequence || count < 1 || count > SQLITE_BATCH_ROWS
        || (run.sourceEvents !== null && firstSequence + count > run.sourceEvents)) throw sqliteHistoryCorruption();
      const frames = Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
      const footer = Buffer.from(JSON.stringify(segmentFooter(binding(run), run.segments, firstSequence, count, frames.length,
        createHash("sha256").update(frames).digest("hex"))) + "\n");
      const bytes = frames.length + footer.length;
      if (frames.length > MAX_HISTORY_ROW_BYTES || footer.length > MAX_METADATA_BYTES
        || bytes > payload.buffer.byteLength - payload.byteOffset) throw sqliteHistoryCorruption();
      if (bytes > maxRunBytes - run.bytes) throw spoolFull();
      checkSpace(bytes);
      const raw = Buffer.from(payload.buffer, payload.byteOffset, bytes);
      footer.copy(raw, frames.length);
      const started = performance.now();
      commitBlock(run, count, raw);
      return { bytes, commitMs: performance.now() - started };
    },
    seal(runId: string, complete: boolean) {
      const run = requiredRun(runId);
      if (run.reclaiming || run.sealed || (complete && run.events !== run.sourceEvents)) throw sqliteHistoryCorruption();
      checkSpace();
      writeSeal.run(complete ? "complete" : "incomplete", runId);
      return journalManifest(binding(run), run.segments, run.events, complete, run.sourceEvents);
    },
    list(after: string) { return findRuns.all(after); },
    run(runId: string) {
      const run = runQuery.get(runId);
      if (!run) return;
      if (extraBlock.get(runId, run.segments)) throw sqliteHistoryCorruption();
      return { ...run, binding: binding(run) };
    },
    bytes(runId: string, index: number) {
      const bytes = blockBytes.get(runId, index);
      if (!bytes || bytes > MAX_HISTORY_ROW_BYTES + MAX_METADATA_BYTES) throw sqliteHistoryCorruption();
      return bytes;
    },
    read(runId: string, index: number) { return verifiedBlock(runId, index).raw; },
    verify(runId: string, index: number, firstSequence: number) {
      const { events, raw } = verifiedBlock(runId, index, firstSequence);
      return { events, bytes: raw.length };
    },
    acknowledge(proof: ReclaimAuthorization) {
      if (proof.spoolId !== spoolId) throw new Error("Incorrect SQLite history spool identity");
      const run = runQuery.get(proof.runId);
      if (!run) return true;
      if (!matchesArchiveIdentity(binding(run), proof)) throw new Error("Incorrect SQLite history run identity");
      if (proof.kind === "archived" && (run.events !== proof.events || run.segments !== proof.segments)) {
        throw new Error("SQLite history does not match the verified archive coverage");
      }
      // Persist authorization before any deletion. A later sweep can resume from this state.
      checkpoint();
      if (!run.reclaiming) markReclaiming.run(proof.runId);
      const removed = remove(proof.runId);
      // Reuse free pages in SQLite. Reclaim a bounded amount of actual disk per call.
      reclaimPages();
      return removed;
    },
    close() { db.close(); },
  };
}

export type SqliteHistoryStore = ReturnType<typeof openSqliteHistoryStore>;
