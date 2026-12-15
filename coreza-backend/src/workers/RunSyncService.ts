/**
 * Coreza - Open-source trading workflow automation platform
 * Copyright (C) 2026 Coreza-io
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License v3.0.
 *
 * See the LICENSE file for details.
 */

import { getRedisCache } from "../config/redis";
import { supabase } from "../config/supabase";
import logger from "../utils/logger";
import { RedisKeys } from "../infra/redisKeys";
import { WorkflowRunRepository } from "../workflow/WorkflowRunRepository";
import { LIVE_TIMING_ENABLED, observeHistoryPublish, observeStage, timingNow } from "../utils/liveTiming";
import { IsolatedOwnershipJournal, MAX_SCOPES } from "../live/redis/isolatedOwnershipJournal";
import { activationRootKey } from "../live/redis/activationBootstrap";
import { copySourceBinding, sameSourceBinding } from "../live/protectedDelivery";
import type { SourceBinding } from "../live/eventLedger";
import type { IsolatedOwnershipOptions, IsolatedRedisOwnershipAuthority } from "../live/redis/redisOwnershipAuthority";

/**
 * RunSyncService - Periodically syncs workflow runs from Redis to Supabase
 *
 * This service reduces database write load by:
 * 1. Storing workflow run metadata in Redis during high-frequency execution
 * 2. Batch syncing completed runs to Supabase every N seconds
 * 3. Cleaning up synced runs from Redis
 *
 * Pending lists are user-scoped: `runqueue:userId:${userId}:pending`
 * Active users are discovered from: `registry:runs:pending`
 * Data keys are user-scoped: `run:userId:${userId}:runId:${runId}`
 */
export class RunSyncService {
  private static instance: RunSyncService;
  private syncInterval: NodeJS.Timeout | null = null;
  private readonly SYNC_INTERVAL_MS = 10000; // 10 seconds
  private readonly BATCH_SIZE = 500;
  private readonly runRepository = new WorkflowRunRepository();
  private nextHistoryCleanupAt = 0;
  private isRunning = false;
  private protectedOptions: IsolatedOwnershipOptions | undefined;
  private retentionOptions: IsolatedOwnershipOptions | undefined;
  private protectedRoots: readonly string[] = [];
  private readonly protectedPasses = new Map<string, { controller: AbortController; work: Promise<void> }>();
  private protectedCursor = 0;
  private readonly continuousMaintenance = new Map<string, { source: SourceBinding; live: () => boolean;
    reclaim: (options: IsolatedOwnershipOptions, signal: AbortSignal, source: SourceBinding) => Promise<"reclaimed" | "deferred" | "uncertain"> }>();

  private constructor() {}

  static getInstance(): RunSyncService {
    if (!RunSyncService.instance) {
      RunSyncService.instance = new RunSyncService();
    }
    return RunSyncService.instance;
  }

  /** Registration comes from the existing actual isolated reader/publisher
   * manager, not a user request or a newly created worker. */
  registerContinuousMaintenance(source: SourceBinding, coordinator: {
    live: () => boolean; reclaim: (options: IsolatedOwnershipOptions, signal: AbortSignal, source: SourceBinding) => Promise<"reclaimed" | "deferred" | "uncertain">;
  }): void {
    const root = activationRootKey(source.provenance.activation);
    for (const [key, entry] of this.continuousMaintenance) if (!entry.live()) this.continuousMaintenance.delete(key);
    if (!root || this.continuousMaintenance.has(root) || this.continuousMaintenance.size >= MAX_SCOPES || !coordinator.live())
      throw new Error("Continuous maintenance participant conflict");
    this.continuousMaintenance.set(root, { source: copySourceBinding(source), ...coordinator });
  }

  /**
   * Start the periodic sync service
   */
  start(protectedOptions?: IsolatedOwnershipOptions, retention?: IsolatedOwnershipOptions): void {
    if (protectedOptions && !this.protectedOptions) {
      if (retention && (retention.manifestSha256 !== protectedOptions.manifestSha256 ||
          retention.journalDirectory !== protectedOptions.journalDirectory)) throw new Error("Mismatched retention inventory");
      this.protectedRoots = IsolatedOwnershipJournal.reportingRoots(protectedOptions.manifest, protectedOptions.manifestSha256);
      this.protectedOptions = protectedOptions;
      this.retentionOptions = retention;
    }
    if (this.syncInterval) {
      if (protectedOptions) this.runProtectedPass();
      else logger.warn("RunSyncService already running");
      return;
    }

    logger.info(
      { intervalMs: this.SYNC_INTERVAL_MS },
      "Starting RunSyncService",
    );

    // Run immediately on start
    this.syncPendingRuns();
    this.runProtectedPass();

    // Then run periodically
    this.syncInterval = setInterval(() => {
      this.syncPendingRuns();
      this.runProtectedPass();
    }, this.SYNC_INTERVAL_MS);
  }

  /**
   * Stop the periodic sync service
   */
  async stop(): Promise<void> {
    if (this.syncInterval) {
      clearInterval(this.syncInterval);
      this.syncInterval = null;
      logger.info("RunSyncService stopped");
    }
    this.protectedOptions = undefined;
    this.retentionOptions = undefined;
    this.protectedRoots = [];
    const passes = [...this.protectedPasses.values()];
    for (const { controller } of passes) controller.abort();
    // Keep even a non-cooperating callback tracked and fenced across a restart.
    if (passes.length) await new Promise<void>(resolve => {
      const timer = setTimeout(() => {
        logger.warn({ count: this.protectedPasses.size }, "Protected reporting still draining after cancellation");
        resolve();
      }, 5_000);
      void Promise.all(passes.map(pass => pass.work)).then(() => { clearTimeout(timer); resolve(); });
    });
  }

  /** Coalesced wake after a confirmed ACK; no additional queue or worker. */
  requestContinuousPass(source: SourceBinding): void {
    const root = activationRootKey(source.provenance.activation);
    const entry = root && this.continuousMaintenance.get(root);
    if (root && entry && sameSourceBinding(entry.source, source) && entry.live() && this.protectedRoots.includes(root))
      this.runProtectedPass(root);
  }

  private runProtectedPass(preferred?: string): void {
    const options = this.protectedOptions;
    if (!options || options.signal?.aborted || this.protectedPasses.size >= MAX_SCOPES) return;
    // Advance before any I/O. One stuck approval can occupy only its own slot.
    for (let i = 0; i < this.protectedRoots.length; i++) {
      const root = preferred ?? this.protectedRoots[this.protectedCursor % this.protectedRoots.length];
      if (!preferred) this.protectedCursor = (this.protectedCursor + 1) % this.protectedRoots.length;
      if (this.protectedPasses.has(root)) { if (preferred) return; continue; }
      const controller = new AbortController();
      const abort = () => controller.abort();
      options.signal?.addEventListener("abort", abort, { once: true });
      const timer = setTimeout(() => {
        logger.warn("Protected reporting scope timed out");
        abort();
      }, 30_000);
      const work = this.syncNextProtectedScope(root, options, controller.signal, this.retentionOptions).catch(() => {
        logger.warn("Protected run sync deferred");
      }).finally(() => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", abort);
        this.protectedPasses.delete(root);
      });
      this.protectedPasses.set(root, { controller, work });
      return;
    }
  }

  private async syncNextProtectedScope(root: string, options: IsolatedOwnershipOptions, signal: AbortSignal,
    retention?: IsolatedOwnershipOptions): Promise<void> {
    let authority: IsolatedRedisOwnershipAuthority | undefined;
    const closeAuthority = () => authority?.close();
    signal.addEventListener("abort", closeAuthority, { once: true });
    try {
      const { openIsolatedRedisOwnershipAuthority } = await import("../live/redis/redisOwnershipAuthority");
      signal.throwIfAborted();
      const journal = await IsolatedOwnershipJournal.open(options.journalDirectory, options.manifest, options.manifestSha256);
      signal.throwIfAborted();
      const scope = journal.scopeByRoot(root);
      if (scope?.admission?.kind !== "ordered_synthetic_v2" || (await journal.status(scope, "source")).kind !== "known") return;
      const source = scope.evidence.source;
      const open = (config: IsolatedOwnershipOptions, session: "outcomeReporting" | "outcomeRetention", recover = false) =>
        openIsolatedRedisOwnershipAuthority({
          ...config,
          signal: config.signal ? AbortSignal.any([signal, config.signal]) : signal,
          authorize: async (identity, openingSignal) => {
            openingSignal?.throwIfAborted();
            const approval = await config.authorize(identity, openingSignal, copySourceBinding(source),
              recover ? "recoverTrim" : session === "outcomeRetention" ? "compact" : "report");
            if (openingSignal?.aborted || approval?.session !== session) return null;
            const binding = approval.scopes.find(entry => sameSourceBinding(entry.source, source));
            return binding && (!recover || binding.ordered?.kind === "recoverTrim") ? { ...approval, scopes: [binding] } : null;
          },
        });
      // An interrupted maintenance intent blocks reporting as well as admission.
      // Discover it before attempting the ordinary reporting snapshot. Recovery
      // still requires an exact independent approval and expired participants.
      if (scope.admission.profile === "continuous_v1") {
        const head = await journal.trimHead(scope);
        if (head.pending || !head.released) {
          const coordinator = this.continuousMaintenance.get(root);
          if (coordinator?.live() || !retention || retention.signal?.aborted) return;
          this.continuousMaintenance.delete(root);
          authority = await open(retention, "outcomeRetention", true);
          signal.throwIfAborted();
          const result = await authority.reclaimActiveOutcome(source, performance.now() + 15_000);
          logger.info({ status: result.kind }, "Protected interrupted reclamation pass");
          return;
        }
      }
      authority = await open(options, "outcomeReporting");
      signal.throwIfAborted();
      const results = await this.syncProtectedRuns(authority, signal);
      if (results.length) logger.info({ statuses: results.map(result => result.status) }, "Protected history pass");
      if (!retention || retention.signal?.aborted || signal.aborted || authority.status !== "ready" ||
          results.some(result => result.status !== "cleaned")) return;
      authority.close();
      retention.signal?.addEventListener("abort", closeAuthority, { once: true });
      try {
        authority = await open(retention, "outcomeRetention");
        signal.throwIfAborted();
        retention.signal?.throwIfAborted();
        const compact = await authority.compactOutcomeHistory(source);
        // Compaction changes the approved revision. Active trim obtains a new
        // independently approved authority inside the original participant gate.
        if (!signal.aborted && !retention.signal?.aborted && compact !== "uncertain") {
          if (scope.admission.profile === "continuous_v1") {
            authority.close();
            const coordinator = this.continuousMaintenance.get(root);
            if (coordinator && sameSourceBinding(coordinator.source, source) && coordinator.live()) {
              const result = await coordinator.reclaim(retention, signal, coordinator.source);
              if (result === "uncertain") this.continuousMaintenance.delete(root);
              logger.info({ status: result }, "Protected active reclamation pass");
            } else if (coordinator) this.continuousMaintenance.delete(root);
          } else if (compact === "deferred") await authority.trimSealedOutcome(source);
        }
      } finally {
        retention.signal?.removeEventListener("abort", closeAuthority);
      }
    } finally {
      signal.removeEventListener("abort", closeAuthority);
      authority?.close();
    }
  }

  /** An independently opened reporting authority supplies its bounded durable inventory on each pass. */
  async syncProtectedRuns(authority: IsolatedRedisOwnershipAuthority, signal?: AbortSignal) {
    const results = [];
    signal?.throwIfAborted();
    for (const work of await authority.pendingOutcomeHistory()) {
      if (signal?.aborted) break;
      const status = await (work.kind === "publish" ? authority.syncOutcomeHistory(work.delivery, signal) :
        authority.cleanOutcomeHistory(work.delivery)).catch(() => "uncertain" as const);
      results.push({ entryId: work.delivery.entryId, status });
      if (authority.status !== "ready") break;
    }
    return results;
  }

  /**
   * Sync pending runs from Redis to Supabase
   */
  async syncPendingRuns(): Promise<void> {
    if (this.isRunning) {
      logger.debug("Sync already in progress, skipping");
      return;
    }

    this.isRunning = true;
    const redis = getRedisCache();

    try {
      const activeUsers = await redis.smembers(RedisKeys.registryRunsPending());
      if (activeUsers.length === 0) {
        return;
      }

      logger.debug({ count: activeUsers.length }, "Processing users with pending runs");

      // Fetch run data for each active user's pending queue
      const parsedEntries: Array<{ userId: string; runId: string }> = [];
      const fetchPipeline = redis.pipeline();

      for (const userId of activeUsers) {
        const pendingEntries = await redis.lrange(
          RedisKeys.userRunsPending(userId),
          0,
          this.BATCH_SIZE - 1,
        );

        if (pendingEntries.length === 0) {
          await redis.srem(RedisKeys.registryRunsPending(), userId);
          continue;
        }

        for (const runId of pendingEntries) {
          parsedEntries.push({ userId, runId });
          fetchPipeline.hgetall(RedisKeys.userRun(userId, runId));
        }
      }

      if (parsedEntries.length === 0) {
        return;
      }

      const results = await fetchPipeline.exec();
      if (!results) {
        return;
      }

      const runs: Array<{
        id: string;
        workflow_id: string;
        initiated_by: string;
        status: string;
        started_at: string;
        completed_at?: string;
        result?: string;
        error_message?: string;
        nodes?: string;
        edges?: string;
        node_count?: string;
        edge_count?: string;
        execution_id?: string;
        variable_revision?: string;
        source?: string;
        completedClockVerified: boolean;
      }> = [];

      for (let i = 0; i < parsedEntries.length; i++) {
        const [err, runData] = results[i];
        if (err || !runData || !(runData as Record<string, string>).id) {
          continue;
        }

        const data = runData as Record<string, string>;
        runs.push({
          id: data.id,
          workflow_id: data.workflow_id,
          initiated_by: data.initiated_by,
          status: data.status,
          started_at: data.started_at,
          completed_at: data.completed_at,
          result: data.result,
          error_message: data.error_message,
          nodes: data.nodes,
          edges: data.edges,
          node_count: data.node_count,
          edge_count: data.edge_count,
          execution_id: data.execution_id,
          variable_revision: data.variable_revision,
          source: data.source,
          completedClockVerified: data.completed_clock_verified === "1",
        });
      }

      // Filter to only completed runs (success, failed, or cancelled)
      const completedRuns = runs.filter(
        (r) =>
          r.status === "success" ||
          r.status === "failed" ||
          r.status === "cancelled",
      );

      if (completedRuns.length === 0) {
        return;
      }

      // Parse result JSON strings and prepare for insert
      const runsToInsert = completedRuns.map((run) => ({
        id: run.id,
        workflow_id: run.workflow_id,
        initiated_by: run.initiated_by,
        status: run.status,
        started_at: run.started_at,
        completed_at: run.completed_at || new Date().toISOString(),
        result: run.result ? JSON.parse(run.result) : null,
        error_message: run.error_message || null,
        ...(run.nodes ? { nodes: JSON.parse(run.nodes) } : {}),
        ...(run.edges ? { edges: JSON.parse(run.edges) } : {}),
        ...(run.node_count ? { node_count: parseInt(run.node_count, 10) } : {}),
        ...(run.edge_count ? { edge_count: parseInt(run.edge_count, 10) } : {}),
        ...(run.execution_id ? { execution_id: run.execution_id } : {}),
        ...(run.variable_revision ? { variable_revision: run.variable_revision } : {}),
      }));

      // Batch upsert to Supabase
      const liveRuns = LIVE_TIMING_ENABLED ? completedRuns.filter(run => run.source === "stream") : [];
      const publishStartedAt = liveRuns.length ? timingNow() : 0;
      let published = false;
      let error;
      try {
        ({ error } = await supabase.from("workflow_runs").upsert(runsToInsert, { onConflict: "id" }));
        published = !error;
      } finally {
        if (liveRuns.length) {
          const publishedAt = Date.now();
          observeStage("history_sql_upsert", publishStartedAt, published ? "success" : "error");
          if (published) {
            for (const run of liveRuns) observeHistoryPublish(run.completed_at, publishedAt, run.completedClockVerified);
          }
        }
      }

      if (error) {
        logger.error(
          { err: error, count: runsToInsert.length },
          "Failed to sync runs to Supabase",
        );
        return;
      }

      logger.info(
        { count: completedRuns.length },
        "Synced workflow runs to Supabase",
      );

      // Remove synced runs from Redis using initiated_by for user-scoped keys
      const cleanupPipeline = redis.pipeline();
      const touchedUsers = new Set<string>();
      for (const run of completedRuns) {
        cleanupPipeline.del(RedisKeys.userRun(run.initiated_by, run.id));
        cleanupPipeline.lrem(
          RedisKeys.userRunsPending(run.initiated_by),
          1,
          run.id,
        );
        touchedUsers.add(run.initiated_by);
      }

      for (const userId of touchedUsers) {
        cleanupPipeline.llen(RedisKeys.userRunsPending(userId));
      }
      const cleanupResults = await cleanupPipeline.exec();

      if (cleanupResults) {
        let index = completedRuns.length * 2;
        for (const userId of touchedUsers) {
          const [lenErr, lenRaw] = cleanupResults[index] ?? [];
          const pendingLen = lenErr ? null : Number(lenRaw ?? 0);
          if (pendingLen === 0) {
            await redis.srem(RedisKeys.registryRunsPending(), userId);
          }
          index += 1;
        }
      }

      logger.debug(
        { count: completedRuns.length },
        "Cleaned up synced runs from Redis",
      );
    } catch (error) {
      logger.error({ err: error }, "RunSyncService error during sync");
    } finally {
      if (this.syncInterval && Date.now() >= this.nextHistoryCleanupAt) {
        this.nextHistoryCleanupAt = Date.now() + 60_000;
        try {
          if (await this.runRepository.expireExecutionHistory()) {
            this.nextHistoryCleanupAt = Date.now();
          }
        } catch (error) {
          logger.error({ err: error }, "Failed to expire execution history");
        }
      }
      this.isRunning = false;
    }
  }

  /**
   * Force sync all pending runs (useful for shutdown)
   */
  async flushAll(): Promise<void> {
    logger.info("Flushing all pending runs to Supabase...");

    let hasMore = true;
    while (hasMore) {
      const redis = getRedisCache();
      const activeUsers = await redis.smembers(RedisKeys.registryRunsPending());
      let count = 0;
      for (const userId of activeUsers) {
        count += await redis.llen(RedisKeys.userRunsPending(userId));
      }
      if (count === 0) {
        hasMore = false;
      } else {
        await this.syncPendingRuns();
      }
    }

    logger.info("All pending runs flushed");
  }

  /**
   * Get stats about pending runs
   */
  async getStats(): Promise<{ pendingCount: number }> {
    const redis = getRedisCache();
    const activeUsers = await redis.smembers(RedisKeys.registryRunsPending());
    let pendingCount = 0;
    for (const userId of activeUsers) {
      pendingCount += await redis.llen(RedisKeys.userRunsPending(userId));
    }
    return { pendingCount };
  }
}

export default RunSyncService.getInstance();
