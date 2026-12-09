import { randomUUID } from "node:crypto";
import { opendir } from "node:fs/promises";
import { BacktestHistoryMetrics } from "../BacktestBarHistory";
import { ArchivePackBuilder } from "./ArchivePack";
import { ArchiveQuotaError, historyByteLimit, publishArchivePack } from "./ArchivePublisher";
import { historyDurabilityMode, resolveHistoryAdmission, type Admission, type ConfiguredMode } from "./HistoryArchiveConfig";
import { reserveDirectHistoryArchive } from "./DirectHistoryArchive";
import { HistoryAdmissionError } from "./HistoryAdmissionError";
import logger from "../../../utils/logger";
import { HistoryJournalSpool } from "./DurableHistoryJournal";
import { journalDb, journalRpc, type ArchiveRun } from "./JournalDatabase";
import { journalSegmentId, readSegment, type JournalBinding, type RunBinding } from "./JournalFormat";
import { archiveHash, removeArchiveObject, uploadArchiveObject } from "./JournalStorage";
import { matchesArchiveIdentity, type ArchiveRunIdentity, type JournalActivation, type LocalHistorySpool } from "./LocalHistorySpool";
import { SqliteHistorySpool } from "./SqliteHistorySpool";
import { WINDOWS_HISTORY_FILES } from "./WindowsHistoryDirectory";

const terminal = ["success", "failed", "cancelled"];
const SCAN_INTERVAL_MS = 5000;
const archiveRetryFault = new HistoryAdmissionError("HISTORY_BACKEND_UNAVAILABLE", "Some backtest history archive work is waiting to retry.");

function archiveBacklogAge(run: ArchiveRun): number | null {
  if (!run.expires_at || run.retention_days === null) return null;
  // The archive schema derives expiry from terminalization plus retention days.
  const expiry = Date.parse(run.expires_at);
  return Number.isFinite(expiry) ? Math.max(0, Date.now() - expiry + run.retention_days * 86_400_000) : null;
}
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

let configuredMode: ConfiguredMode | null = null;
let admission: Admission | undefined;
let admissionError: HistoryAdmissionError | undefined;
let maintenanceError: HistoryAdmissionError | undefined;
let spoolError: HistoryAdmissionError | undefined;
let stopping = false;

const backendUnavailable = () => new HistoryAdmissionError("HISTORY_BACKEND_UNAVAILABLE", "Backtest history is unavailable. Check archive readiness in /health.");
const reason = (error: HistoryAdmissionError | undefined) => error ? { code: error.code, message: error.message } : null;

function historyFault(): HistoryAdmissionError | undefined {
  return admissionError ?? (admission?.mode === "journal_archive" ? worker?.spool?.corruption : undefined);
}

export function backtestHistoryReadiness() {
  const fault = historyFault();
  const ready = admission && (admission.mode === "database" || worker);
  const readiness = stopping ? "stopping" : fault ? "unavailable" : ready ? "ready" : "starting";
  const effectiveHistorySink = readiness === "ready" ? admission?.mode ?? null : null;
  const cleanupFault = maintenanceError ?? worker?.cleanupFault;
  const recoveryFault = worker?.spool?.corruption ?? worker?.packedUploadFault ?? worker?.localSweepFault ?? worker?.runArchiveFault;
  return {
    configuredHistorySink: configuredMode,
    effectiveHistorySink,
    platform: process.platform,
    journalBackend: effectiveHistorySink === "journal_archive" ? worker?.spool?.backend ?? null : null,
    durabilityMode: effectiveHistorySink ? historyDurabilityMode(effectiveHistorySink) : null,
    fallbackReason: admission?.fallbackReason ?? null,
    readiness,
    reason: reason(fault),
    remoteCleanup: stopping ? "inactive" : maintenanceError ? "unavailable" : worker?.cleanupReadiness ?? "inactive",
    remoteCleanupReason: reason(cleanupFault),
    spoolRecovery: stopping ? "inactive" : spoolError ? "unavailable"
      : recoveryFault ? "degraded" : worker?.spool ? "ready" : "inactive",
    spoolRecoveryReason: reason(spoolError ?? recoveryFault),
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
  const windows = process.platform === "win32";
  let localDirectory = process.platform === "linux" ? directory : undefined;
  try {
    if (configured !== "database" && configured !== "journal" && configured !== "journal_archive" && configured !== "direct_archive") {
      throw new HistoryAdmissionError("HISTORY_SPOOL_INVALID_CONFIG", "Set BACKTEST_HISTORY_SINK to database, direct_archive, or journal_archive.");
    }
    configuredMode = configured;
    admission = resolveHistoryAdmission(configured, process.platform, process.env);
    if (admission.mode === "journal_archive") {
      if (!directory) {
        throw new HistoryAdmissionError("HISTORY_SPOOL_INVALID_CONFIG", "Set BACKTEST_HISTORY_SPOOL_DIR to a private persistent directory.");
      }
      localDirectory = directory;
    }
  } catch (error) {
    admissionError = error instanceof HistoryAdmissionError ? error : backendUnavailable();
  }

  if (directory && !localDirectory) {
    if (windows && /^[a-z]:[\\/]/i.test(directory)) {
      // Recovery remains enabled for an existing native spool after disabling new Windows captures.
      try {
        for await (const { name } of await opendir(directory)) {
          if (WINDOWS_HISTORY_FILES.includes(name.toLowerCase())) {
            localDirectory = directory;
            break;
          }
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") spoolError = backendUnavailable();
      }
    }
    if (!localDirectory) {
      spoolError ??= new HistoryAdmissionError("HISTORY_PLATFORM_UNSUPPORTED",
        "No compatible local journal could be opened for recovery. Use the spool's original backend and directory.");
    }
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
      let spool: LocalHistorySpool | undefined;
      if (localDirectory && !stopping) {
        try {
          const options = {
            directory: localDirectory,
            spoolId: process.env.BACKTEST_HISTORY_SPOOL_ID ?? "",
            maxSpoolBytes: Number(process.env.BACKTEST_HISTORY_MAX_SPOOL_BYTES),
            maxRunBytes: Number(process.env.BACKTEST_HISTORY_MAX_RUN_BYTES),
            minFreeBytes: Number(process.env.BACKTEST_HISTORY_MIN_FREE_BYTES),
          };
          spool = windows ? await SqliteHistorySpool.open(options)
            : await HistoryJournalSpool.open(options, runId => {
              logger.error({ runId }, "Corrupt journal retained. New journal admissions are paused");
            });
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

class HistoryArchiveWorker {
  private readonly stopping = new AbortController();
  private readonly claim = randomUUID();
  private readonly sweeps: Sweep[] = [];
  private readonly packedQuota?: number;
  private runs?: AsyncGenerator<string>;
  private checkedUntil?: string;
  private removalCheckedUntil?: string;
  private retrySeenInScan = false;

  runArchiveFault?: HistoryAdmissionError;

  private noteArchiveRetry(): void {
    this.retrySeenInScan = true;
    this.runArchiveFault = archiveRetryFault;
  }

  cleanupReadiness: "starting" | "ready" | "degraded" = "starting";
  cleanupFault?: HistoryAdmissionError;
  localSweepFault?: HistoryAdmissionError;
  readonly packedUploadFault?: HistoryAdmissionError;

  constructor(readonly spool?: LocalHistorySpool) {
    if (spool) {
      try {
        this.packedQuota = historyByteLimit("BACKTEST_HISTORY_MAX_USER_ARCHIVE_BYTES");
      } catch (error) {
        this.packedUploadFault = error instanceof HistoryAdmissionError ? error : backendUnavailable();
      }
    }
  }

  start(): void {
    const spool = this.spool;
    if (spool) {
      this.sweeps.push({ name: "upload", failures: 0, run: signal => this.sweepLocal(spool, signal) });
    }
    this.sweeps.push({ name: "cleanup", failures: 0, run: async signal => {
      try {
        this.cleanupReadiness = await this.cleanup(signal) ? "ready" : "degraded";
        this.cleanupFault = this.cleanupReadiness === "degraded"
          ? new HistoryAdmissionError("HISTORY_BACKEND_UNAVAILABLE", "Object cleanup will retry after a storage error.")
          : undefined;
      } catch (error) {
        this.cleanupReadiness = "degraded";
        this.cleanupFault = new HistoryAdmissionError("HISTORY_BACKEND_UNAVAILABLE", "Remote archive cleanup could not finish its sweep.");
        throw error;
      }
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
        if (sweep.name === "upload") this.localSweepFault = undefined;
      }).catch(() => {
        if (!signal.aborted) logger.warn({ sweep: sweep.name }, "Backtest history archive sweep failed");
        sweep.failures = Math.min(4, sweep.failures + 1);
        if (sweep.name === "upload" && sweep.failures >= 2) {
          this.localSweepFault = new HistoryAdmissionError("HISTORY_BACKEND_UNAVAILABLE", "Local journal recovery will retry after repeated upload sweep errors.");
        }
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

  private async sweepLocal(spool: LocalHistorySpool, signal: AbortSignal): Promise<void> {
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
    if (!this.runs && !signal.aborted) {
      // A successful page can coexist with retrying runs elsewhere in the spool.
      if (!this.retrySeenInScan) this.runArchiveFault = undefined;
      this.retrySeenInScan = false;
    }
  }

  private async archiveBatch(spool: LocalHistorySpool, runIds: string[], metadata: ArchiveRun[], signal: AbortSignal): Promise<void> {
    const byId = new Map(metadata.map(run => [run.run_id, run]));
    for (const runId of runIds) {
      if (signal.aborted) break;
      const run = byId.get(runId);
      if (!run) {
        logger.warn({ runId }, "Backtest history has no registered archive and was retained");
        continue;
      }
      const now = Date.now();
      const retryAt = run.archive_retry_at ? Date.parse(run.archive_retry_at) : 0;
      if (!run.discarded_at && retryAt > now) {
        if (!run.quota_blocked) this.noteArchiveRetry();
        continue;
      }
      try {
        await this.archive(spool, run, signal);
      } catch (error) {
        if (signal.aborted) return;
        const quotaBlocked = error instanceof ArchiveQuotaError;
        if (!quotaBlocked) this.noteArchiveRetry();
        logger.warn({ runId, archivedSegments: run.archived_segments, quotaBlocked,
          estimatedBacklogAgeMs: archiveBacklogAge(run) }, "Backtest history archival will retry");
        await this.progress(run, false, true, signal, false, quotaBlocked).catch(() => {});
      }
    }
  }

  private async archive(spool: LocalHistorySpool, run: ArchiveRun, signal: AbortSignal): Promise<void> {
    const identity: ArchiveRunIdentity = {
      runId: run.run_id, workflowId: run.workflow_id, userId: run.user_id, generation: run.generation, spoolId: run.spool_id,
    };
    const scope = { p_run_id: run.run_id, p_generation: run.generation, p_spool_id: run.spool_id };
    if (run.discarded_at) {
      if (await spool.acknowledge({ ...identity, kind: "discarded" }, signal)) await this.progress(run, true, false, signal);
      return;
    }
    if (run.expires_at && Date.parse(run.expires_at) <= Date.now()) return;

    const local = await spool.inspectRun(run.run_id);
    if (local.state === "absent") return;
    const { binding } = local;
    if (binding && !matchesArchiveIdentity(binding, identity)) {
      throw new Error("Backtest archive ownership does not match its journal");
    }

    if (run.expected_events === null || run.expected_segments === null || run.capture_state === "capturing") {
      const { data: parent, error } = await journalDb.from("workflow_runs").select("status")
        .eq("id", run.run_id).eq("workflow_id", run.workflow_id).eq("initiated_by", run.user_id)
        .abortSignal(AbortSignal.any([signal, AbortSignal.timeout(5000)])).maybeSingle();
      if (error) throw new Error("Backtest parent status is unavailable");
      if (!parent || !terminal.includes(parent.status)) return;
      const recovered = await spool.recoverInactiveRun(run.run_id, signal);
      if (!await journalRpc<boolean>("reconcile_backtest_journal", {
        ...scope, p_events: recovered.sealedEvents, p_segments: recovered.segments, p_complete: recovered.state === "complete",
        p_source_events: recovered.sourceEvents,
      }, signal)) return;
      logger.info({ ...recovered }, "Recovered backtest history journal");
      run.expected_events = recovered.sealedEvents;
      run.expected_segments = recovered.segments;
      run.source_events ??= recovered.sourceEvents;
    }
    const expectedSegments = run.expected_segments;
    const expectedEvents = run.expected_events;
    if (expectedSegments === null || expectedEvents === null) return;
    if (local.state === "sealed" && (
      local.seal.events !== expectedEvents || local.seal.segments !== expectedSegments
      || (local.seal.sourceEvents !== undefined && run.source_events !== null && local.seal.sourceEvents !== run.source_events)
    )) {
      throw new Error("Backtest archive coverage does not match its local seal");
    }

    if (run.archived_segments < expectedSegments) {
      if (!binding) throw new Error("Missing backtest journal identity");
      if (run.format_version === 2) {
        await this.archivePacked(spool, run, binding, expectedSegments, signal);
      } else {
        await this.archiveLegacy(spool, run, binding, expectedSegments, scope, signal);
      }
    }
    if (run.archived_segments === expectedSegments && run.archived_events === expectedEvents) {
      const reclaimStarted = performance.now();
      const removed = await spool.acknowledge({
        ...identity, kind: "archived", segments: expectedSegments, events: expectedEvents,
      }, signal);
      const reclaimMs = performance.now() - reclaimStarted;
      const confirmationStarted = performance.now();
      if (removed || run.archive_error) {
        await this.progress(run, removed, false, signal);
      }
      if (removed) logger.info({ runId: run.run_id, journalBackend: spool.backend,
        estimatedBacklogAgeMs: archiveBacklogAge(run), reclaimMs,
        reclaimConfirmationMs: performance.now() - confirmationStarted }, "Reclaimed archived backtest history");
    }
  }

  private async archivePacked(spool: LocalHistorySpool, run: ArchiveRun, binding: JournalBinding, expected: number, signal: AbortSignal) {
    const quota = this.packedQuota;
    if (quota === undefined) throw this.packedUploadFault ?? backendUnavailable();
    const metrics = new BacktestHistoryMetrics();
    const previousPublished = run.archived_events;
    try {
      for (let pass = 0; pass < 2 && run.archived_segments < expected; pass++) {
        const pack = new ArchivePackBuilder(run.archived_segments, run.archived_events);
        for (let index = pack.index; index < expected; index++) {
          signal.throwIfAborted();
          if (!pack.canAdd(await spool.sealedBlockBytes(run.run_id, index))) {
            if (!pack.blockCount) throw new Error("Backtest history segment exceeds its pack limit");
            break;
          }
          const block = await spool.readSealedBlock(run.run_id, index, signal);
          const started = performance.now();
          await pack.append(block, binding);
          metrics.archiveEncodeMs += performance.now() - started;
        }
        await publishArchivePack(binding, this.claim, pack, quota, signal, undefined, metrics);
        run.archived_segments += pack.blockCount;
        run.archived_events += pack.count;
      }
    } finally {
      if (metrics.archiveRpcAttempts) {
        const { archiveEncodeMs, archiveUploadMs, archiveVerificationMs, archiveUploadBytes, archiveVerificationBytes,
          archiveStoredBytes, archiveRpcAttempts } = metrics;
        logger.info({ runId: run.run_id, journalBackend: spool.backend, sourceEvents: run.source_events, expectedEvents: run.expected_events,
          publishedEvents: run.archived_events, newlyPublishedEvents: run.archived_events - previousPublished,
          estimatedBacklogAgeMs: archiveBacklogAge(run),
          publicationComplete: run.archived_segments === expected && run.archived_events === run.expected_events,
          archiveEncodeMs, archiveUploadMs, archiveVerificationMs, archiveUploadBytes, archiveVerificationBytes,
          archiveStoredBytes, archiveRpcAttempts }, "Backtest history archive publication");
      }
    }
  }

  private async archiveLegacy(spool: LocalHistorySpool, run: ArchiveRun, binding: JournalBinding, expectedSegments: number,
    scope: Record<string, unknown>, signal: AbortSignal,
  ) {
    // Cap one run's work per sweep so concurrent captures and cleanup get a turn.
    const endIndex = Math.min(expectedSegments, run.archived_segments + 8);
    for (let index = run.archived_segments; index < endIndex; index++) {
      signal.throwIfAborted();
      const raw = await spool.readSealedBlock(run.run_id, index, signal);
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

  private async detectMissingJournals(spool: LocalHistorySpool, signal: AbortSignal): Promise<void> {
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

  private async cleanup(signal: AbortSignal): Promise<boolean> {
    await journalRpc<void>("recover_abandoned_direct_history", {}, signal);
    await journalRpc<void>("expire_backtest_history_archives", {}, signal);
    const { data: segments, error } = await journalDb.from("backtest_history_archive_segments")
      .select("run_id,generation,segment_index,object_key,cleanup_after").lte("cleanup_after", new Date().toISOString())
      .order("cleanup_after").limit(16).abortSignal(AbortSignal.any([signal, AbortSignal.timeout(5000)]));
    if (error) throw new Error("Backtest archive cleanup queue is unavailable");
    let healthy = true;
    for (const segment of segments ?? []) {
      signal.throwIfAborted();
      let removed = false;
      try {
        await removeArchiveObject(segment.object_key, signal);
        removed = true;
      } catch {
        signal.throwIfAborted();
        healthy = false;
        logger.warn({ runId: segment.run_id, segment: segment.segment_index }, "Backtest archive cleanup will retry");
      }
      await journalRpc<void>("confirm_backtest_journal_cleanup", {
        p_run_id: segment.run_id, p_generation: segment.generation, p_index: segment.segment_index,
        p_cleanup_after: segment.cleanup_after, p_removed: removed,
      }, signal);
    }
    return healthy;
  }

  private async reconcileLocalRemovals(spool: LocalHistorySpool, signal: AbortSignal): Promise<void> {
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
