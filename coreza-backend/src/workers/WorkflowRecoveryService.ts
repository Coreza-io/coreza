/**
 * Coreza - Open-source trading workflow automation platform
 * Copyright (C) 2026 Coreza-io
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License v3.0.
 *
 * See the LICENSE file for details.
 */

import { Queue } from "bullmq";
import { readWorkflowJob, rootBinding, workflowJobId } from "../infra/jobQueue/addWorkflowJob";
import { supabase } from "../config/supabase";
import { getRedisQueue, getRedisCache } from "../config/redis";
import logger from "../utils/logger";
import { RedisKeys } from "../infra/redisKeys";
import { workflowRecoveryCounter, staleRunsGauge } from "../utils/metrics";
import { LiveStrategiesRepository } from "../repositories/LiveStrategiesRepository";

export interface RecoveryStats {
  staleRunsFound: number;
  markedInterrupted: number;
  requeuedForRetry: number;
  alreadyCompleted: number;
  errors: number;
  orphanedLoopKeysCleanedUp: number;
}

interface StaleRun {
  id: string;
  workflow_id: string;
  status: string;
  started_at: string;
  scope_kind: string;
  scope_cluster_id?: string | null;
  source_workflow_revision?: number | null;
  initiated_by?: string;
  live_activation_id?: string;
  workflow_version_id?: string | null;
}

export class WorkflowRecoveryService {
  private workflowQueue: Queue;
  private redis: ReturnType<typeof getRedisCache>;
  private staleThresholdMinutes: number;

  constructor(staleThresholdMinutes: number = 5) {
    this.workflowQueue = new Queue("workflow-execution", {
      connection: getRedisQueue(),
    });
    this.redis = getRedisCache();
    this.staleThresholdMinutes = staleThresholdMinutes;
  }

  startDirectBacktestRecovery(): () => void {
    let pending = false;
    let request: AbortController | undefined;
    const recover = async () => {
      if (pending) return;
      pending = true;
      const controller = new AbortController();
      request = controller;
      const timeout = setTimeout(() => controller.abort(), 10_000);
      try {
        const { data, error } = await supabase.rpc("recover_direct_backtests")
          .abortSignal(controller.signal);
        if (error && !controller.signal.aborted) {
          logger.warn({ code: error.code }, "Direct backtest recovery could not reconcile expired leases");
        } else if (data?.length) {
          logger.info({ runIds: data }, "Recovered expired direct backtest leases");
        }
      } catch {
        logger.warn("Direct backtest recovery request failed");
      } finally {
        clearTimeout(timeout);
        request = undefined;
        pending = false;
      }
    };
    void recover();
    const timer = setInterval(() => { void recover(); }, 15_000);
    timer.unref();
    return () => {
      clearInterval(timer);
      request?.abort();
    };
  }

  /**
   * Recover stale workflow runs on startup.
   * Reconcile the original job only. Uncertain work must never be reconstructed.
   */
  async recoverStaleRuns(): Promise<RecoveryStats> {
    const stats: RecoveryStats = {
      staleRunsFound: 0,
      markedInterrupted: 0,
      requeuedForRetry: 0,
      alreadyCompleted: 0,
      errors: 0,
      orphanedLoopKeysCleanedUp: 0,
    };

    try {
      logger.info(
        { thresholdMinutes: this.staleThresholdMinutes },
        "Starting stale workflow run recovery..."
      );

      // Find stale runs - status is running/queued and started_at is older than threshold
      const thresholdTime = new Date(
        Date.now() - this.staleThresholdMinutes * 60 * 1000
      ).toISOString();

      const { data: staleRuns, error } = await supabase
        .from("workflow_runs")
        .select("id, workflow_id, status, started_at, initiated_by, scope_kind, scope_cluster_id, source_workflow_revision, workflow_version_id, live_activation_id:scope_snapshot->>liveActivationId")
        .in("status", ["running", "queued", "cancelling"])
        .is("scope_snapshot->>backtestParentRunId", null)
        // Backtest activations execute directly, outside the BullMQ job registry.
        .or("scope_snapshot->>executionMode.is.null,scope_snapshot->>executionMode.neq.backtest")
        .lt("started_at", thresholdTime)
        .order("started_at", { ascending: true });

      if (error) {
        logger.error({ err: error }, "Failed to query stale runs");
        stats.errors++;
        return stats;
      }

      stats.staleRunsFound = staleRuns?.length || 0;
      staleRunsGauge.set(stats.staleRunsFound);

      if (!staleRuns || staleRuns.length === 0) {
        logger.info("No stale workflow runs found");
        return stats;
      }

      logger.info(
        { count: staleRuns.length },
        "Found stale workflow runs to recover"
      );

      // Process each stale run
      for (const run of staleRuns as StaleRun[]) {
        try {
          await this.recoverSingleRun(run);
        } catch (err) {
          logger.error(
            { err, runId: run.id },
            "Failed to recover individual run"
          );
          stats.errors++;
        }
      }

      // Log recovery summary
      logger.info(
        {
          stats,
        },
        "Stale run recovery completed"
      );

      return stats;
    } catch (error) {
      logger.error({ err: error }, "Recovery process failed");
      stats.errors++;
      return stats;
    }
  }

  /**
   * Recover a single stale run.
   */
  private async recoverSingleRun(run: StaleRun): Promise<void> {
    const { id: runId, workflow_id: workflowId } = run;

    if (run.scope_kind === "workflow" && (run.live_activation_id || run.workflow_version_id)) {
      // A versioned queued run has one deterministic BullMQ id. A Redis error
      // propagates to the recovery loop and leaves the SQL run unchanged.
      const userId = run.initiated_by;
      if (!userId || !run.workflow_version_id || run.source_workflow_revision == null) {
        throw new Error("Versioned workflow run binding is incomplete");
      }
      const jobId = workflowJobId({ userId, workflowId, runId });
      const stored = await readWorkflowJob(this.workflowQueue, jobId);
      const job = stored?.job;
      if (job) {
        const data = job.data;
        const graph = rootBinding(data);
        const matchesGraph = graph && graph.activationId === (run.live_activation_id ?? undefined) &&
          graph.versionId === run.workflow_version_id && graph.revision === run.source_workflow_revision;
        if (!matchesGraph || job.id !== jobId || job.name !== "execute-workflow" || data.runId !== runId ||
            data.userId !== userId || data.workflowId !== workflowId) {
          workflowRecoveryCounter.inc({ action: "reconciliation_required" });
          logger.warn({ runId, workflowId }, "Queued job binding mismatch requires reconciliation");
          return;
        }
      }
      const state = stored?.state;
      const binding = { versionId: run.workflow_version_id, activationId: run.live_activation_id, revision: run.source_workflow_revision };
      if (state && !["unknown", "completed", "failed"].includes(state)) return;
      const current = await LiveStrategiesRepository.queuedRunStatus(userId, workflowId, runId, binding);
      if (["cancelled", "failed", "success"].includes(current)) return;
      if (current === "queued" && (!state || state === "failed")) {
        await LiveStrategiesRepository.finishUnstartedRun(
          userId, workflowId, runId, "failed", "Queued workflow job is no longer available",
          binding,
        );
      } else {
        workflowRecoveryCounter.inc({ action: "reconciliation_required" });
        logger.warn({ runId, workflowId, status: current, state }, "Interrupted workflow execution requires reconciliation before retry");
      }
      return;
    }

    // Cluster jobs retain their own queue identity. Legacy roots may have a random
    // ID or an old writer, so absence here cannot prove they were never dispatched.
    if (run.scope_kind === "cluster" && run.scope_cluster_id && run.initiated_by) {
      const jobId = workflowJobId({ userId: run.initiated_by, workflowId, runId });
      const stored = await readWorkflowJob(this.workflowQueue, jobId);
      const data = stored?.job.data;
      if (stored && stored.job.id === jobId && stored.job.name === "execute-workflow" &&
          data?.userId === run.initiated_by && data.workflowId === workflowId && data.runId === runId &&
          data.scope?.kind === "cluster" && data.scope.clusterId === run.scope_cluster_id &&
          data.sourceRevision === run.source_workflow_revision && rootBinding(data) === null &&
          ["waiting", "delayed", "prioritized", "active", "waiting-children"].includes(stored.state)) {
        workflowRecoveryCounter.inc({ action: "already_active" });
        return;
      }
    }
    workflowRecoveryCounter.inc({ action: "reconciliation_required" });
    logger.warn({ runId, workflowId, scope: run.scope_kind, status: run.status },
      "Unverified workflow obligation retained for reconciliation");
  }

  /**
   * Clean up orphaned Redis keys from interrupted parallel loops.
   */
  async cleanupOrphanedLoopData(): Promise<number> {
    let cleanedCount = 0;

    try {
      const scanKeys = async (pattern: string): Promise<string[]> => {
        let cursor = "0";
        const allKeys: string[] = [];

        do {
          const [nextCursor, batch] = await this.redis.scan(
            cursor,
            "MATCH",
            pattern,
            "COUNT",
            200,
          );
          cursor = nextCursor;
          if (batch.length > 0) {
            allKeys.push(...batch);
          }
        } while (cursor !== "0");

        return allKeys;
      };

      // Find all user/workflow scoped loop metadata keys
      const keys = await scanKeys("loop:userId:*:workflowId:*:*:*:meta");

      for (const metaKey of keys) {
        // Extract key segments: loop:userId:{uid}:workflowId:{wid}:{parentRunId}:{loopId}:meta
        const parts = metaKey.split(":");
        if (parts.length < 8) continue;

        const userId = parts[2];
        const workflowId = parts[4];
        const parentRunId = parts[5];

        // Check if parent run is still active
        const { data: run, error } = await supabase
          .from("workflow_runs")
          .select("status")
          .eq("id", parentRunId)
          .single();

        // If run doesn't exist or is in terminal state, clean up
        if (error || !run || ["success", "failed", "cancelled", "interrupted"].includes(run.status)) {
          // Get all keys for this loop
          const loopPattern = RedisKeys.loopPattern(
            userId,
            workflowId,
            parentRunId,
          );
          const loopKeys = await scanKeys(loopPattern);

          if (loopKeys.length > 0) {
            await this.redis.del(...loopKeys);
            cleanedCount += loopKeys.length;
            logger.debug(
              { parentRunId, keysDeleted: loopKeys.length },
              "Cleaned up orphaned loop keys"
            );
          }
        }
      }

      if (cleanedCount > 0) {
        logger.info(
          { cleanedCount },
          "Orphaned loop data cleanup completed"
        );
      }

      return cleanedCount;
    } catch (error) {
      logger.error({ err: error }, "Failed to cleanup orphaned loop data");
      return cleanedCount;
    }
  }

  /**
   * Close resources.
   */
  async close(): Promise<void> {
    await this.workflowQueue.close();
  }
}

// Export singleton instance
export const workflowRecoveryService = new WorkflowRecoveryService(
  parseInt(process.env.STALE_RUN_THRESHOLD_MINUTES || "5", 10)
);
