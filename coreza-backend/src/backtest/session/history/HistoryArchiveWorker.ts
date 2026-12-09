import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { ArchivePackBuilder } from "./ArchivePack";
import { ArchiveQuotaError, historyByteLimit, publishArchivePack } from "./ArchivePublisher";
import { reserveDirectHistoryArchive } from "./DirectHistoryArchive";
import { HistoryAdmissionError } from "./HistoryAdmissionError";
import logger from "../../../utils/logger";
import { HistoryJournalSpool, type JournalActivation } from "./DurableHistoryJournal";
import { journalDb, journalRpc, type ArchiveRun } from "./JournalDatabase";
import { journalSegmentId, readJournalFile, readSegment, type JournalBinding, type RunBinding } from "./JournalFormat";
import { privateDirectory, readJournalBinding, recoverJournalRun } from "./JournalRecovery";
import { archiveHash, MAX_ARCHIVE_BYTES, removeArchiveObject, uploadArchiveObject } from "./JournalStorage";

const terminal = ["success", "failed", "cancelled"];
const SCAN_INTERVAL_MS = 5000;
type ArchiveIdentity = Pick<ArchiveRun, "run_id" | "generation" | "spool_id">;
type Sweep = {
  run: (signal: AbortSignal) => Promise<void>;
  name: string;
  failures: number;
  timer?: ReturnType<typeof setTimeout>;
  pending?: Promise<void>;
};
let worker: HistoryArchiveWorker | undefined;

export type ArchiveActivation = (JournalActivation & { transport: "journal" } | ReturnType<typeof reserveDirectHistoryArchive>)
  & { retentionDays: number | null; quota: number; admissionBytes: number };

type ArchiveMode = "journal_archive" | "direct_archive";
type ConfiguredMode = ArchiveMode | "database" | "journal";
type Admission = { mode: "database" } | {
  mode: ArchiveMode; quota: number; maxRunBytes: number; admissionBytes: number; retentionDays: number | null;
};

let configuredMode: ConfiguredMode | null = null;
let admission: Admission | undefined;
let admissionError: HistoryAdmissionError | undefined;
let maintenanceError: HistoryAdmissionError | undefined;
let spoolError: HistoryAdmissionError | undefined;
let fallbackReason: "HISTORY_PLATFORM_UNSUPPORTED" | null = null;
let stopping = false;

const backendUnavailable = () => new HistoryAdmissionError("HISTORY_BACKEND_UNAVAILABLE", "Backtest history is unavailable. Check archive readiness in /health.");
const platformUnsupported = () => new HistoryAdmissionError("HISTORY_PLATFORM_UNSUPPORTED",
  "Journal history requires a Linux backend. Set BACKTEST_HISTORY_SINK to direct_archive or database on this platform.");
const reason = (error: HistoryAdmissionError | undefined) => error ? { code: error.code, message: error.message } : null;

function resolveAdmission(mode: ConfiguredMode): Admission {
  const fallback = process.env.BACKTEST_HISTORY_UNSUPPORTED_FALLBACK ?? "none";
  if (fallback !== "none" && fallback !== "database") {
    throw new HistoryAdmissionError("HISTORY_SPOOL_INVALID_CONFIG", "Set BACKTEST_HISTORY_UNSUPPORTED_FALLBACK to none or database.");
  }
  if (mode === "database") return { mode };
  if (mode !== "direct_archive" && process.platform !== "linux") {
    if (fallback !== "database") throw platformUnsupported();
    fallbackReason = "HISTORY_PLATFORM_UNSUPPORTED";
    return { mode: "database" };
  }

  const quota = historyByteLimit("BACKTEST_HISTORY_MAX_USER_ARCHIVE_BYTES");
  const maxRunBytes = historyByteLimit("BACKTEST_HISTORY_MAX_RUN_BYTES");
  const configuredRetention = process.env.BACKTEST_HISTORY_RETENTION_DAYS;
  const retentionDays = configuredRetention ? Number(configuredRetention) : null;
  if (retentionDays !== null && (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650)) {
    throw new HistoryAdmissionError("HISTORY_SPOOL_INVALID_CONFIG", "Set BACKTEST_HISTORY_RETENTION_DAYS to a whole number from 1 to 3650.");
  }
  return { mode: mode === "journal" ? "journal_archive" : mode, quota, maxRunBytes, admissionBytes: Math.min(quota, maxRunBytes), retentionDays };
}

function historyFault(): HistoryAdmissionError | undefined {
  return admissionError ?? (admission?.mode === "journal_archive" ? worker?.spool?.corruption : undefined);
}

export function backtestHistoryReadiness() {
  const fault = historyFault();
  const ready = admission && (admission.mode === "database" || worker);
  const readiness = stopping ? "stopping" : fault ? "unavailable" : ready ? "ready" : "starting";
  const effectiveHistorySink = readiness === "ready" ? admission?.mode ?? null : null;
  return {
    configuredHistorySink: configuredMode,
    effectiveHistorySink,
    platform: process.platform,
    journalBackend: effectiveHistorySink === "journal_archive" ? "linux_file" : null,
    durabilityMode: effectiveHistorySink === "journal_archive" ? "local_seal"
      : effectiveHistorySink === "direct_archive" ? "remote_publication" : effectiveHistorySink,
    fallbackReason,
    readiness,
    reason: reason(fault),
    remoteCleanup: stopping || !worker ? (maintenanceError ? "unavailable" : "inactive") : "ready",
    remoteCleanupReason: reason(maintenanceError),
    spoolRecovery: spoolError ? "unavailable" : worker?.spool && !stopping ? "ready" : "inactive",
    spoolRecoveryReason: reason(spoolError),
  };
}

export async function reserveBacktestJournal(
  binding: RunBinding, ownerToken: string,
): Promise<ArchiveActivation | undefined> {
  if (stopping) throw backendUnavailable();
  const fault = historyFault();
  if (fault) throw fault;
  if (!admission) throw backendUnavailable();
  if (admission.mode === "database") return;
  if (!worker) throw backendUnavailable();
  const { mode, quota, maxRunBytes, admissionBytes, retentionDays } = admission;
  if (mode === "direct_archive") {
    return Object.assign(reserveDirectHistoryArchive(binding, quota, maxRunBytes, ownerToken), { quota, admissionBytes, retentionDays });
  }
  const spool = worker.spool;
  if (!spool) throw backendUnavailable();
  await spool.checkAdmissionSpace();
  if (stopping) throw backendUnavailable();
  // Preserve the spool's live seal getter.
  return Object.assign(spool.reserveJournal(binding), { quota, admissionBytes, transport: "journal" as const, retentionDays });
}

export async function startBacktestHistoryArchive(): Promise<void> {
  const configured = process.env.BACKTEST_HISTORY_SINK ?? "database";
  const directory = process.env.BACKTEST_HISTORY_SPOOL_DIR;
  const localDirectory = process.platform === "linux" ? directory : undefined;
  try {
    if (configured !== "database" && configured !== "journal" && configured !== "journal_archive" && configured !== "direct_archive") {
      throw new HistoryAdmissionError("HISTORY_SPOOL_INVALID_CONFIG", "Set BACKTEST_HISTORY_SINK to database, direct_archive, or journal_archive.");
    }
    configuredMode = configured;
    admission = resolveAdmission(configured);
    if (admission.mode === "journal_archive" && !localDirectory) {
      throw new HistoryAdmissionError("HISTORY_SPOOL_INVALID_CONFIG", "Set BACKTEST_HISTORY_SPOOL_DIR to a private persistent Linux directory.");
    }
  } catch (error) {
    admissionError = error instanceof HistoryAdmissionError ? error : backendUnavailable();
  }

  if (directory && !localDirectory) {
    spoolError = new HistoryAdmissionError("HISTORY_PLATFORM_UNSUPPORTED", "Recover this local journal volume from a Linux backend.");
  }
  const needsArchive = !admissionError && admission && admission.mode !== "database";
  if (needsArchive || localDirectory || process.env.BACKTEST_HISTORY_ARCHIVE_CLEANUP === "true") {
    try {
      const { error } = await journalDb.from("backtest_history_archives").select("source_events,quota_blocked").limit(0)
        .abortSignal(AbortSignal.timeout(10_000));
      if (error) {
        logger.warn({ code: error.code }, "Backtest archive schema probe failed");
        throw new HistoryAdmissionError("HISTORY_ARCHIVE_SCHEMA_UNAVAILABLE", "Confirm that the archive migration is applied and the database is reachable.");
      }
      let spool: HistoryJournalSpool | undefined;
      if (localDirectory && !stopping) {
        try {
          spool = await HistoryJournalSpool.open({
            directory: localDirectory,
            spoolId: process.env.BACKTEST_HISTORY_SPOOL_ID ?? "",
            maxSpoolBytes: Number(process.env.BACKTEST_HISTORY_MAX_SPOOL_BYTES),
            maxRunBytes: Number(process.env.BACKTEST_HISTORY_MAX_RUN_BYTES),
            minFreeBytes: Number(process.env.BACKTEST_HISTORY_MIN_FREE_BYTES),
          }, runId => logger.error({ runId }, "Corrupt journal retained. New journal admissions are paused"));
        } catch (error) {
          spoolError = error instanceof HistoryAdmissionError ? error
            : new HistoryAdmissionError("HISTORY_BACKEND_UNAVAILABLE", "The local journal spool could not open. Check directory permissions and volume availability.");
          if (admission?.mode === "journal_archive") admissionError ??= spoolError;
        }
      }
      if (stopping) {
        await spool?.close();
        return;
      }
      worker = new HistoryArchiveWorker(spool);
      worker.start();
    } catch (error) {
      maintenanceError = error instanceof HistoryAdmissionError ? error : backendUnavailable();
      if (localDirectory) spoolError ??= maintenanceError;
      if (needsArchive) admissionError ??= maintenanceError;
    }
  }

  const status = backtestHistoryReadiness();
  if (status.reason || status.remoteCleanupReason || status.spoolRecoveryReason || status.fallbackReason) {
    logger.warn(status, "Backtest history readiness requires attention");
  } else {
    logger.info(status, "Backtest history is ready");
  }
}

export function pauseBacktestHistoryArchive(): void {
  stopping = true;
  worker?.pause();
}
export async function stopBacktestHistoryArchive(): Promise<void> {
  pauseBacktestHistoryArchive();
  await worker?.stop();
  worker = undefined;
}

async function exists(path: string): Promise<boolean> {
  try { await lstat(path); return true; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

class HistoryArchiveWorker {
  private readonly stopping = new AbortController();
  private readonly claim = randomUUID();
  private readonly sweeps: Sweep[] = [];
  private runs?: AsyncGenerator<string>;
  private checkedUntil?: string;
  private removalCheckedUntil?: string;

  constructor(readonly spool?: HistoryJournalSpool) {}

  start(): void {
    const spool = this.spool;
    if (spool) {
      this.sweeps.push({ name: "upload", failures: 0, run: signal => this.sweepLocal(spool, signal) });
    }
    this.sweeps.push({ name: "cleanup", failures: 0, run: async signal => {
      await this.cleanup(signal);
      if (spool && !signal.aborted) await this.reconcileLocalRemovals(spool, signal);
      if (spool && !signal.aborted) await this.detectMissingJournals(spool, signal);
    } });
    for (const sweep of this.sweeps) this.schedule(sweep, 0);
  }

  private schedule(sweep: Sweep, delay: number): void {
    const signal = this.stopping.signal;
    if (signal.aborted) return;
    sweep.timer = setTimeout(() => {
      sweep.pending = sweep.run(signal).then(() => {
        sweep.failures = 0;
      }).catch(() => {
        if (!signal.aborted) logger.warn({ sweep: sweep.name }, "Backtest history archive sweep failed");
        sweep.failures = Math.min(4, sweep.failures + 1);
      }).finally(() => {
        const delay = Math.min(60_000, SCAN_INTERVAL_MS * 2 ** sweep.failures);
        this.schedule(sweep, delay + Math.random() * 1000);
      });
    }, delay);
    sweep.timer.unref();
  }

  pause(): void {
    this.stopping.abort();
    for (const sweep of this.sweeps) clearTimeout(sweep.timer);
  }

  async stop(): Promise<void> {
    this.pause();
    await Promise.all(this.sweeps.map(sweep => sweep.pending));
    await this.runs?.return(undefined);
    await this.spool?.close();
  }

  private async sweepLocal(spool: HistoryJournalSpool, signal: AbortSignal): Promise<void> {
    const runs = this.runs ??= spool.inactiveRuns(runId => {
      if (!signal.aborted) logger.warn({ runId }, "Acknowledged backtest journal cleanup will retry");
    });
    const runIds: string[] = [];
    while (runIds.length < 16 && !signal.aborted) {
      const next = await runs.next();
      if (next.done) {
        this.runs = undefined;
        break;
      }
      runIds.push(next.value);
    }
    if (signal.aborted) return;
    if (runIds.length) {
      const { data, error } = await journalDb.from("backtest_history_archives").select("*")
        .in("run_id", runIds).eq("spool_id", spool.spoolId)
        .abortSignal(AbortSignal.any([signal, AbortSignal.timeout(5000)]));
      if (error) throw new Error("Backtest archive metadata is unavailable");
      await this.archiveBatch(spool, runIds, data ?? [], signal);
    }
  }

  private async archiveBatch(spool: HistoryJournalSpool, runIds: string[], metadata: ArchiveRun[], signal: AbortSignal): Promise<void> {
    const byId = new Map(metadata.map(run => [run.run_id, run]));
    for (const runId of runIds) {
      if (signal.aborted) break;
      const run = byId.get(runId);
      if (!run) {
        logger.warn({ runId }, "Backtest history has no registered archive and was retained");
        continue;
      }
      if (!run.discarded_at && run.archive_retry_at && Date.parse(run.archive_retry_at) > Date.now()) continue;
      try {
        await this.archive(spool, run, signal);
      } catch (error) {
        if (signal.aborted) return;
        const quotaBlocked = error instanceof ArchiveQuotaError;
        logger.warn({ runId, archivedSegments: run.archived_segments, quotaBlocked }, "Backtest history archival will retry");
        await this.progress(run, false, true, signal, false, quotaBlocked).catch(() => {});
      }
    }
  }

  private async archive(spool: HistoryJournalSpool, run: ArchiveRun, signal: AbortSignal): Promise<void> {
    const directory = join(spool.directory, run.run_id);
    const scope = { p_run_id: run.run_id, p_generation: run.generation, p_spool_id: run.spool_id };
    if (run.discarded_at) {
      await spool.acknowledge(run.run_id);
      await this.progress(run, true, false, signal);
      return;
    }
    if (run.expires_at && Date.parse(run.expires_at) <= Date.now()) return;

    await privateDirectory(directory);
    const binding = await exists(join(directory, "run.json"))
      ? await readJournalBinding(directory, run.run_id, run.spool_id)
      : undefined;
    if (binding && (binding.generation !== run.generation || binding.userId !== run.user_id || binding.workflowId !== run.workflow_id)) {
      throw new Error("Backtest archive ownership does not match its journal");
    }

    if (run.expected_events === null || run.expected_segments === null || run.capture_state === "capturing") {
      const { data: parent, error } = await journalDb.from("workflow_runs").select("status")
        .eq("id", run.run_id).eq("workflow_id", run.workflow_id).eq("initiated_by", run.user_id)
        .abortSignal(AbortSignal.any([signal, AbortSignal.timeout(5000)])).maybeSingle();
      if (error) throw new Error("Backtest parent status is unavailable");
      if (!parent || !terminal.includes(parent.status)) return;
      const recovered = await spool.recoverInactiveRun(run.run_id);
      if (!await journalRpc<boolean>("reconcile_backtest_journal", {
        ...scope, p_events: recovered.sealedEvents, p_segments: recovered.segments, p_complete: recovered.state === "complete",
        p_source_events: recovered.sourceEvents,
      }, signal)) return;
      logger.info({ ...recovered }, "Recovered backtest history journal");
      run.expected_events = recovered.sealedEvents;
      run.expected_segments = recovered.segments;
    }
    const expectedSegments = run.expected_segments;
    const expectedEvents = run.expected_events;
    if (expectedSegments === null || expectedEvents === null) return;

    if (run.archived_segments < expectedSegments) {
      if (!binding) throw new Error("Missing backtest journal identity");
      if (run.format_version === 2) {
        await this.archivePacked(run, binding, directory, expectedSegments, signal);
      } else {
        await this.archiveLegacy(run, binding, directory, expectedSegments, scope, signal);
      }
    }
    if (run.archived_segments === expectedSegments && run.archived_events === expectedEvents) {
      if (await exists(join(directory, `${expectedSegments}.sealed`))) {
        throw new Error("Local backtest history extends beyond the confirmed archive range");
      }
      if (await exists(join(directory, `${expectedSegments}.open`)) || await exists(join(directory, "recovery.quarantine"))) {
        // Keep the private recovery evidence until this history is cleared or expires.
        if (run.archive_error) await this.progress(run, false, false, signal);
        return;
      }
      if (!binding) await recoverJournalRun(directory, run.run_id, run.spool_id);
      await spool.acknowledge(run.run_id);
      await this.progress(run, true, false, signal);
      return;
    }
  }

  private async archivePacked(run: ArchiveRun, binding: JournalBinding, directory: string, expected: number, signal: AbortSignal) {
    const quota = historyByteLimit("BACKTEST_HISTORY_MAX_USER_ARCHIVE_BYTES");
    for (let pass = 0; pass < 2 && run.archived_segments < expected; pass++) {
      const pack = new ArchivePackBuilder(run.archived_segments, run.archived_events);
      for (let index = pack.index; index < expected; index++) {
        signal.throwIfAborted();
        const path = join(directory, `${index}.sealed`);
        if (!pack.canAdd((await lstat(path)).size)) {
          if (!pack.blockCount) throw new Error("Backtest history segment exceeds its pack limit");
          break;
        }
        await pack.append(await readJournalFile(path, MAX_ARCHIVE_BYTES), binding);
      }
      await publishArchivePack(binding, this.claim, pack, quota, signal);
      run.archived_segments += pack.blockCount;
      run.archived_events += pack.count;
    }
  }

  private async archiveLegacy(run: ArchiveRun, binding: JournalBinding, directory: string, expectedSegments: number,
    scope: Record<string, unknown>, signal: AbortSignal,
  ) {
    // Cap one run's work per sweep so concurrent captures and cleanup get a turn.
    const endIndex = Math.min(expectedSegments, run.archived_segments + 8);
    for (let index = run.archived_segments; index < endIndex; index++) {
      signal.throwIfAborted();
      const raw = await readJournalFile(join(directory, `${index}.sealed`), MAX_ARCHIVE_BYTES);
      const events: object[] = [];
      let payloadHash = "";
      const first = run.archived_events;
      const count = readSegment(raw, binding, index, first, true, (row, sequence) => {
        const fields = row.scope_snapshot as Record<string, unknown>;
        events.push({
          sequence, id: row.id, status: row.status, started_at: row.started_at, completed_at: row.completed_at,
          bar_time: fields.backtestBarTime, bar_index: fields.backtestBarIndex, bar_symbol: fields.backtestBarSymbol,
        });
      }, hash => { payloadHash = hash; });
      const hash = archiveHash(raw);
      const id = journalSegmentId(binding.generation, index);
      const key = await journalRpc<string | null>("claim_backtest_history_segment", {
        ...scope, p_claim: this.claim,
        p_segment: { index, id, first, count, bytes: raw.length, hash, payloadHash },
      }, signal);
      if (!key) return;
      if (key !== "published") {
        await uploadArchiveObject(key, raw, hash, signal);
        if (!await journalRpc<boolean>("publish_backtest_history_segment", {
          ...scope, p_claim: this.claim, p_index: index, p_events: events, p_verified_at: new Date().toISOString(),
        }, signal)) return;
      }
      run.archived_events += count;
      run.archived_segments = index + 1;
    }
  }

  private progress(run: ArchiveIdentity, removed: boolean, failed: boolean, signal: AbortSignal, missing = false, quotaBlocked = false) {
    return journalRpc<void>("backtest_journal_archive_progress", {
      p_run_id: run.run_id, p_generation: run.generation, p_spool_id: run.spool_id,
      p_local_removed: removed, p_failed: failed, p_missing: missing, p_quota_blocked: quotaBlocked,
    }, signal);
  }

  private async detectMissingJournals(spool: HistoryJournalSpool, signal: AbortSignal): Promise<void> {
    let query = journalDb.from("backtest_history_archives").select("run_id,generation,spool_id,expected_events").eq("spool_id", spool.spoolId)
      .eq("transport", "journal").is("archived_at", null).is("discarded_at", null).eq("local_missing", false);
    if (this.checkedUntil) query = query.gt("run_id", this.checkedUntil);
    const { data, error } = await query.order("run_id").limit(16)
      .abortSignal(AbortSignal.any([signal, AbortSignal.timeout(5000)]));
    if (error) throw new Error("Backtest archive backlog is unavailable");
    for (const run of data ?? []) {
      if (!await spool.isRemovalComplete(run.run_id)) continue;
      if (run.expected_events === null) {
        // Reconciliation is allowed only after the execution parent is terminal.
        if (await journalRpc<boolean>("reconcile_backtest_journal", {
          p_run_id: run.run_id, p_generation: run.generation, p_spool_id: run.spool_id,
          p_events: 0, p_segments: 0, p_complete: false,
        }, signal)) await this.progress(run, true, false, signal);
      } else if (run.expected_events > 0) {
        logger.error({ runId: run.run_id }, "Backtest history journal is missing from its configured spool");
        await this.progress(run, false, false, signal, true);
      }
    }
    this.checkedUntil = data?.length === 16 ? data[15].run_id : undefined;
  }

  private async cleanup(signal: AbortSignal): Promise<void> {
    await journalRpc<void>("recover_abandoned_direct_history", {}, signal);
    await journalRpc<void>("expire_backtest_history_archives", {}, signal);
    const { data: segments, error } = await journalDb.from("backtest_history_archive_segments")
      .select("run_id,generation,segment_index,object_key,cleanup_after").lte("cleanup_after", new Date().toISOString())
      .order("cleanup_after").limit(16).abortSignal(AbortSignal.any([signal, AbortSignal.timeout(5000)]));
    if (error) throw new Error("Backtest archive cleanup queue is unavailable");
    for (const segment of segments ?? []) {
      signal.throwIfAborted();
      let removed = false;
      try {
        await removeArchiveObject(segment.object_key, signal);
        removed = true;
      } catch {
        signal.throwIfAborted();
        logger.warn({ runId: segment.run_id, segment: segment.segment_index }, "Backtest archive cleanup will retry");
      }
      await journalRpc<void>("confirm_backtest_journal_cleanup", {
        p_run_id: segment.run_id, p_generation: segment.generation, p_index: segment.segment_index,
        p_cleanup_after: segment.cleanup_after, p_removed: removed,
      }, signal);
    }
  }

  private async reconcileLocalRemovals(spool: HistoryJournalSpool, signal: AbortSignal): Promise<void> {
    let query = journalDb.from("backtest_history_archives").select("run_id,generation,spool_id")
      .eq("spool_id", spool.spoolId).eq("local_removed", false)
      .or("discarded_at.not.is.null,archived_at.not.is.null");
    if (this.removalCheckedUntil) query = query.gt("run_id", this.removalCheckedUntil);
    const { data, error } = await query.order("run_id").limit(16)
      .abortSignal(AbortSignal.any([signal, AbortSignal.timeout(5000)]));
    if (error) throw new Error("Removed backtest journal metadata is unavailable");
    for (const run of data ?? []) {
      if (await spool.isRemovalComplete(run.run_id)) await this.progress(run, true, false, signal);
    }
    // Retained partial journals cannot stall acknowledgement of later runs.
    this.removalCheckedUntil = data?.length === 16 ? data[15].run_id : undefined;
  }
}
