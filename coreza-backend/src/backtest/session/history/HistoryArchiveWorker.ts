import { randomUUID } from "node:crypto";
import { BacktestHistoryMetrics } from "../BacktestBarHistory";
import { ArchivePackBuilder } from "./ArchivePack";
import { ArchiveQuotaError, historyByteLimit, publishArchivePack } from "./ArchivePublisher";
import { resolveHistoryAdmission, resolveHistorySpool, type HistoryAdmission } from "./HistoryArchiveConfig";
import { HistoryAdmissionError } from "./HistoryAdmissionError";
import logger from "../../../utils/logger";
import { journalDb, journalRpc, type ArchiveRun } from "./JournalDatabase";
import { journalSegmentId, readSegment, type JournalBinding, type RunBinding } from "./JournalFormat";
import { archiveHash, removeArchiveObject, uploadArchiveObject } from "./JournalStorage";
import { matchesArchiveIdentity, type ArchiveRunIdentity, type JournalActivation, type LocalHistorySpool, type ReclaimAuthorization } from "./LocalHistorySpool";
import { openHistorySpool } from "./openHistorySpool";

const terminal = ["success", "failed", "cancelled"];
const SCAN_INTERVAL_MS = 5000;
const RUNNABLE_YIELD_MS = 50;
const LOCAL_RETRY_MS = 10_000;
const LOCAL_RETRY_LIMIT = 256;
const archiveRetryFault = new HistoryAdmissionError("HISTORY_BACKEND_UNAVAILABLE", "Some backtest history archive work is waiting to retry.");

function archiveBacklogAge(run: ArchiveRun): number | null {
  if (!run.expires_at || run.retention_days === null) return null;
  // The archive schema derives expiry from terminalization plus retention days.
  const expiry = Date.parse(run.expires_at);
  return Number.isFinite(expiry) ? Math.max(0, Date.now() - expiry + run.retention_days * 86_400_000) : null;
}
type ArchiveIdentity = Pick<ArchiveRun, "run_id" | "generation" | "spool_id">;
type UploadTurn = { more: boolean; runnable: boolean; publishedEvents: number };
type Sweep = {
  run: (signal: AbortSignal) => Promise<UploadTurn | void>;
  name: string;
  failures: number;
  timer?: ReturnType<typeof setTimeout>;
  pending?: Promise<void>;
};
let worker: HistoryArchiveWorker | undefined;

export type ArchiveActivation = JournalActivation
  & { retentionDays: number | null; quota: number; admissionBytes: number };

let admission: HistoryAdmission | undefined;
let admissionError: HistoryAdmissionError | undefined;
let maintenanceError: HistoryAdmissionError | undefined;
let spoolError: HistoryAdmissionError | undefined;
let spaceError: HistoryAdmissionError | undefined;
let stopping = false;

const backendUnavailable = () => new HistoryAdmissionError("HISTORY_BACKEND_UNAVAILABLE", "Backtest history is unavailable. Check archive readiness in /health.");
const reason = (error: HistoryAdmissionError | undefined) => error ? { code: error.code, message: error.message } : null;

function historyFault(): HistoryAdmissionError | undefined {
  return admissionError ?? worker?.spool?.corruption;
}

export function backtestHistoryReadiness() {
  const fault = historyFault() ?? spaceError;
  const ready = admission && worker?.spool;
  const readiness = stopping ? "stopping" : fault ? "unavailable" : ready ? "ready" : "starting";
  const effectiveHistorySink = readiness === "ready" ? "journal_archive" as const : null;
  const cleanupFault = maintenanceError ?? worker?.cleanupFault;
  const recoveryFault = worker?.spool?.corruption ?? worker?.packedUploadFault ?? worker?.localSweepFault ?? worker?.runArchiveFault;
  return {
    configuredHistorySink: "journal_archive" as const,
    effectiveHistorySink,
    platform: process.platform,
    journalBackend: worker?.spool?.backend ?? null,
    durabilityMode: effectiveHistorySink ? "local_seal" as const : null,
    fallbackReason: null,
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
  binding: RunBinding,
): Promise<ArchiveActivation> {
  if (stopping) throw backendUnavailable();
  const fault = historyFault();
  if (fault) throw fault;
  const spool = worker?.spool;
  if (!admission || !spool) throw backendUnavailable();
  const { quota, admissionBytes, retentionDays } = admission;
  await checkAdmissionSpace(spool);
  if (stopping) throw backendUnavailable();
  // Preserve the spool's live seal and source-count getters.
  return Object.assign(spool.reserveJournal(binding), { quota, admissionBytes, retentionDays });
}

async function checkAdmissionSpace(spool: LocalHistorySpool) {
  try {
    await spool.checkAdmissionSpace();
    spaceError = undefined;
  } catch (error) {
    spaceError = error instanceof HistoryAdmissionError ? error : backendUnavailable();
    throw spaceError;
  }
}

export async function startBacktestHistoryArchive(): Promise<void> {
  try {
    admission = resolveHistoryAdmission(process.platform, process.env);
  } catch (error) {
    admissionError = error instanceof HistoryAdmissionError ? error : backendUnavailable();
  }

  let spoolConfig = admission?.spool;
  if (!spoolConfig && (process.env.BACKTEST_HISTORY_SPOOL_DIR || process.env.BACKTEST_HISTORY_SPOOL_ID)) {
    // Keep a previously bound spool recoverable even if new capture is disabled.
    try {
      spoolConfig = resolveHistorySpool(process.platform, process.env);
    } catch (error) {
      spoolError = error instanceof HistoryAdmissionError ? error : backendUnavailable();
    }
  }

  // Cleanup-only installations explicitly enable remote archive maintenance.
  if (spoolConfig || process.env.BACKTEST_HISTORY_ARCHIVE_CLEANUP === "true") {
    try {
      const { error } = await journalDb.from("backtest_history_archives").select("source_events,quota_blocked").limit(0)
        .abortSignal(AbortSignal.timeout(10_000));
      if (error) {
        logger.warn({ code: error.code }, "Backtest archive schema probe failed");
        throw new HistoryAdmissionError("HISTORY_ARCHIVE_SCHEMA_UNAVAILABLE", "Confirm that the archive migration is applied and the database is reachable.");
      }
      let spool: LocalHistorySpool | undefined;
      if (spoolConfig && !stopping) {
        try {
          spool = await openHistorySpool({ ...spoolConfig, initialize: Boolean(admission) }, runId => {
            logger.error({ runId }, "Corrupt journal retained. New journal admissions are paused");
          });
        } catch (error) {
          const fault = error instanceof HistoryAdmissionError ? error : backendUnavailable();
          if (!spool) spoolError = fault;
          if (admission) admissionError = fault;
        }
      }
      if (!stopping && admission && spool) {
        // An older schema can drain existing archives but cannot list new V2 parents.
        const nil = "00000000-0000-0000-0000-000000000000";
        const parent = await journalRpc("list_backtest_archive_parent_v2", {
          p_run_id: nil, p_workflow_id: nil, p_user_id: nil,
        }).catch(() => undefined);
        if (parent !== null) {
          admissionError = new HistoryAdmissionError("HISTORY_ARCHIVE_SCHEMA_UNAVAILABLE",
            "Confirm that the V2 archive parent reader migration is applied and the database is reachable.");
        } else await checkAdmissionSpace(spool).catch(() => {});
      }
      if (stopping) {
        await spool?.close();
        return;
      }
      worker = new HistoryArchiveWorker(spool);
      worker.start();
    } catch (error) {
      maintenanceError = error instanceof HistoryAdmissionError ? error : backendUnavailable();
      if (spoolConfig) spoolError ??= maintenanceError;
      if (admission) admissionError ??= maintenanceError;
    }
  }

  const status = backtestHistoryReadiness();
  if (status.reason || status.remoteCleanupReason || status.spoolRecoveryReason) {
    logger.warn(status, "Backtest history readiness requires attention");
  } else {
    logger.info(status, "Backtest history is ready");
  }
}

export function isHistorySpoolOwner(spoolId: string): boolean {
  return !stopping && process.env.BACKTEST_HISTORY_LOCAL_READS === "true" && worker?.spool?.spoolId === spoolId;
}

export async function withSealedHistoryRead<T>(
  identity: ArchiveRunIdentity,
  signal: AbortSignal,
  read: (spool: LocalHistorySpool, signal: AbortSignal) => Promise<T>,
): Promise<T | undefined> {
  if (!isHistorySpoolOwner(identity.spoolId)) return undefined;
  return worker?.readSealedHistory(identity.runId, signal, read);
}

export function wakeBacktestHistoryArchive(): void {
  worker?.wakeUpload();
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
  private runnableSeenInScan = false;
  private uploadWake = false;
  private readonly reclaiming = new Set<string>();
  private readonly reclaimAfter = new Map<string, number>();
  private localRead?: { runId: string; settled: Promise<unknown> };
  private readonly localRetryAt = new Map<string, number>();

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

  readSealedHistory<T>(
    runId: string, request: AbortSignal, read: (spool: LocalHistorySpool, signal: AbortSignal) => Promise<T>,
  ): Promise<T | undefined> {
    const spool = this.spool;
    if (!spool || this.localRead || this.reclaiming.has(runId) || spool.canServeLocalRead?.() === false) {
      return Promise.resolve(undefined);
    }
    const signal = AbortSignal.any([request, this.stopping.signal, AbortSignal.timeout(10_000)]);
    const settled = Promise.resolve().then(() => {
      signal.throwIfAborted();
      return read(spool, signal);
    }).finally(() => { this.localRead = undefined; });
    this.localRead = { runId, settled };
    return settled;
  }

  private async reclaim(spool: LocalHistorySpool, proof: ReclaimAuthorization, signal: AbortSignal): Promise<boolean> {
    const now = Date.now();
    if ((this.reclaimAfter.get(proof.runId) ?? 0) > now) return false;
    this.reclaimAfter.delete(proof.runId);
    if (this.localRead?.runId === proof.runId) {
      this.deferReclaim(proof.runId, now);
      return false;
    }
    this.reclaiming.add(proof.runId);
    try {
      const removed = await spool.acknowledge(proof, signal);
      if (!removed) this.deferReclaim(proof.runId, Date.now());
      return removed;
    } finally {
      this.reclaiming.delete(proof.runId);
    }
  }

  private deferReclaim(runId: string, now: number): void {
    if (this.reclaimAfter.size >= LOCAL_RETRY_LIMIT) this.reclaimAfter.delete(this.reclaimAfter.keys().next().value!);
    this.reclaimAfter.set(runId, now + SCAN_INTERVAL_MS);
  }

  wakeUpload(): void {
    const sweep = this.sweeps.find(entry => entry.name === "upload");
    if (!sweep || this.stopping.signal.aborted || this.uploadWake) return;
    this.uploadWake = true;
    if (sweep.pending || sweep.failures) return;
    clearTimeout(sweep.timer);
    this.schedule(sweep, RUNNABLE_YIELD_MS);
  }

  private schedule(sweep: Sweep, delay: number): void {
    const signal = this.stopping.signal;
    if (signal.aborted) return;
    const scheduledAt = performance.now();
    sweep.timer = setTimeout(() => {
      sweep.timer = undefined;
      const startedAt = performance.now();
      const isUpload = sweep.name === "upload";
      if (isUpload && !this.runs) this.uploadWake = false;
      let turn: UploadTurn | undefined;
      sweep.pending = sweep.run(signal).then(outcome => {
        turn = outcome || undefined;
        sweep.failures = 0;
        if (isUpload) this.localSweepFault = undefined;
      }).catch(() => {
        if (!signal.aborted) logger.warn({ sweep: sweep.name }, "Backtest history archive sweep failed");
        sweep.failures = Math.min(4, sweep.failures + 1);
        if (isUpload && sweep.failures >= 2) {
          this.localSweepFault = new HistoryAdmissionError("HISTORY_BACKEND_UNAVAILABLE", "Local journal recovery will retry after repeated upload sweep errors.");
        }
      }).finally(() => {
        sweep.pending = undefined;
        const fast = isUpload && !sweep.failures && (turn?.more || turn?.runnable || this.uploadWake);
        const next = fast ? RUNNABLE_YIELD_MS : Math.min(60_000, SCAN_INTERVAL_MS * 2 ** sweep.failures) + Math.random() * 1000;
        if (isUpload) logger.debug({
          scheduledDelayMs: delay, actualDelayMs: startedAt - scheduledAt, sweepMs: performance.now() - startedAt,
          outcome: sweep.failures ? "failed" : turn?.more ? "scan_continuation" : turn?.runnable ? "runnable" : "idle",
          publishedEvents: turn?.publishedEvents ?? 0,
        }, "Backtest archive upload sweep");
        this.schedule(sweep, next);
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
    await this.localRead?.settled.catch(() => {});
    await this.spool?.close();
  }

  private async sweepLocal(spool: LocalHistorySpool, signal: AbortSignal): Promise<UploadTurn> {
    if (spaceError && !signal.aborted) await checkAdmissionSpace(spool).catch(() => {});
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
    const turn: UploadTurn = { more: Boolean(this.runs), runnable: false, publishedEvents: 0 };
    if (signal.aborted) return turn;
    if (runIds.length) {
      const { data, error } = await journalDb.from("backtest_history_archives").select("*")
        .in("run_id", runIds).eq("spool_id", spool.spoolId)
        .abortSignal(AbortSignal.any([signal, AbortSignal.timeout(5000)]));
      if (error) throw new Error("Backtest archive metadata is unavailable");
      const archives = data ?? [];
      const previous = archives.reduce((total, run) => total + run.archived_events, 0);
      const runnable = await this.archiveBatch(spool, runIds, archives, signal);
      this.runnableSeenInScan ||= runnable;
      turn.publishedEvents = archives.reduce((total, run) => total + run.archived_events, 0) - previous;
    }
    if (turn.more) return turn;
    turn.runnable = this.runnableSeenInScan;
    this.runnableSeenInScan = false;
    if (!signal.aborted) {
      // A successful page can coexist with retrying runs elsewhere in the spool.
      if (!this.retrySeenInScan) this.runArchiveFault = undefined;
      this.retrySeenInScan = false;
    }
    return turn;
  }

  private async archiveBatch(spool: LocalHistorySpool, runIds: string[], metadata: ArchiveRun[], signal: AbortSignal): Promise<boolean> {
    let runnable = false;
    const byId = new Map(metadata.map(run => [run.run_id, run]));
    for (const runId of runIds) {
      if (signal.aborted) break;
      const run = byId.get(runId);
      if (!run) {
        logger.warn({ runId }, "Backtest history has no registered archive and was retained");
        continue;
      }
      const now = Date.now();
      const identity = `${run.run_id}:${run.generation}`;
      const localRetry = this.localRetryAt.get(identity) ?? 0;
      if (localRetry > now) {
        this.noteArchiveRetry();
        continue;
      }
      this.localRetryAt.delete(identity);
      const retryAt = run.archive_retry_at ? Date.parse(run.archive_retry_at) : 0;
      if (!run.discarded_at && retryAt > now) {
        if (!run.quota_blocked) this.noteArchiveRetry();
        continue;
      }
      try {
        const progressed = await this.archive(spool, run, signal);
        runnable ||= progressed;
      } catch (error) {
        if (signal.aborted) return false;
        const quotaBlocked = error instanceof ArchiveQuotaError;
        if (!quotaBlocked) this.noteArchiveRetry();
        logger.warn({ runId, archivedSegments: run.archived_segments, quotaBlocked,
          estimatedBacklogAgeMs: archiveBacklogAge(run) }, "Backtest history archival will retry");
        await this.progress(run, false, true, signal, false, quotaBlocked).catch(() => {
          if (this.localRetryAt.size >= LOCAL_RETRY_LIMIT) this.localRetryAt.delete(this.localRetryAt.keys().next().value!);
          this.localRetryAt.set(identity, Date.now() + LOCAL_RETRY_MS);
        });
      }
    }
    return runnable;
  }

  private async archive(spool: LocalHistorySpool, run: ArchiveRun, signal: AbortSignal): Promise<boolean> {
    const identity: ArchiveRunIdentity = {
      runId: run.run_id, workflowId: run.workflow_id, userId: run.user_id, generation: run.generation, spoolId: run.spool_id,
    };
    const scope = { p_run_id: run.run_id, p_generation: run.generation, p_spool_id: run.spool_id };
    if (run.discarded_at) {
      if (await this.reclaim(spool, { ...identity, kind: "discarded" }, signal)) await this.progress(run, true, false, signal);
      return false;
    }
    if (run.expires_at && Date.parse(run.expires_at) <= Date.now()) return false;

    const local = await spool.inspectRun(run.run_id);
    if (local.state === "absent") return false;
    const { binding } = local;
    if (binding && !matchesArchiveIdentity(binding, identity)) {
      throw new Error("Backtest archive ownership does not match its journal");
    }

    if (local.state === "reclaiming" && (run.archived_events !== run.expected_events || run.archived_segments !== run.expected_segments)) return false;
    if (run.expected_events === null || run.expected_segments === null || run.capture_state === "capturing") {
      const { data: parent, error } = await journalDb.from("workflow_runs").select("status")
        .eq("id", run.run_id).eq("workflow_id", run.workflow_id).eq("initiated_by", run.user_id)
        .abortSignal(AbortSignal.any([signal, AbortSignal.timeout(5000)])).maybeSingle();
      if (error) throw new Error("Backtest parent status is unavailable");
      if (!parent || !terminal.includes(parent.status)) return false;
      const recovered = await spool.recoverInactiveRun(run.run_id, signal);
      if (!await journalRpc<boolean>("reconcile_backtest_journal", {
        ...scope, p_events: recovered.sealedEvents, p_segments: recovered.segments, p_complete: recovered.state === "complete",
        p_source_events: recovered.sourceEvents,
      }, signal)) return false;
      logger.info({ ...recovered }, "Recovered backtest history journal");
      run.expected_events = recovered.sealedEvents;
      run.expected_segments = recovered.segments;
      run.source_events ??= recovered.sourceEvents;
    }
    const expectedSegments = run.expected_segments;
    const expectedEvents = run.expected_events;
    if (expectedSegments === null || expectedEvents === null) return false;
    if (local.state === "sealed" && (
      local.seal.events !== expectedEvents || local.seal.segments !== expectedSegments
      || (local.seal.sourceEvents !== undefined && run.source_events !== null && local.seal.sourceEvents !== run.source_events)
    )) {
      throw new Error("Backtest archive coverage does not match its local seal");
    }

    const previousSegments = run.archived_segments;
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
      const removed = await this.reclaim(spool, {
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
    return run.archived_segments > previousSegments && run.archived_segments < expectedSegments;
  }

  private async archivePacked(spool: LocalHistorySpool, run: ArchiveRun, binding: JournalBinding, expected: number, signal: AbortSignal) {
    const quota = this.packedQuota;
    if (quota === undefined) throw this.packedUploadFault ?? backendUnavailable();
    const metrics = new BacktestHistoryMetrics();
    const previousPublished = run.archived_events;
    const previousSegments = run.archived_segments;
    let publishedPacks = 0;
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
        publishedPacks++;
        run.archived_events += pack.count;
      }
    } finally {
      if (metrics.archiveRpcAttempts) {
        const { archiveEncodeMs, archiveUploadMs, archiveVerificationMs, archiveUploadBytes, archiveVerificationBytes,
          archiveStoredBytes, archiveRpcAttempts } = metrics;
        logger.info({ runId: run.run_id, journalBackend: spool.backend, sourceEvents: run.source_events, expectedEvents: run.expected_events,
          publishedPacks, publishedBlocks: run.archived_segments - previousSegments,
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
