import type { BacktestHistoryCapture } from "../../backtest/session/history/HistorySink";
/**
 * Coreza - Open-source trading workflow automation platform
 * Copyright (C) 2026 Coreza-io
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License v3.0.
 *
 * See the LICENSE file for details.
 */

import { Queue, Worker, Job, FlowProducer } from "bullmq";
import { v4 as uuidv4 } from "uuid";
import { supabase } from "../../config/supabase";
import { getRedisQueue } from "../../config/redis";
import {
  IWorkflowJobQueue,
  WorkflowJobData,
  ParallelLoopOptions,
  WorkflowRunCancellation,
} from "./queueInterface";
import { isDeepStrictEqual } from "node:util";
import { addWorkflowJob, hasQueuedManualJob, readWorkflowJob, workflowJobId } from "./addWorkflowJob";
import { createWorkflowWorker } from "../../utils/workflowWorker";
import { createScheduledWorkflowWorker } from "../../utils/scheduledWorkflowWorker";
import {
  WorkflowJobResult,
  isWorkflowCancelled,
} from "../../types/workflowJobResult";
import { WorkflowRunnerManager } from "../../services/workflowRunnerManager";
import { BacktestSessionManager } from "../../backtest";
import { BacktestExecutor } from "../../backtest";
import { runPreparedBacktest } from "../../backtest/runPreparedBacktest";
import { ParameterResolver } from "../../engine/parameterResolver";
import type { WorkflowNode } from "../../nodes/types";
import { RedisKeys } from "../redisKeys";
import type { NodeResult } from "../../nodes/types";

const redis = getRedisQueue();
const WORKFLOW_JOB_ATTEMPTS = parseInt(
  process.env.WORKFLOW_JOB_ATTEMPTS || "1",
  10,
);
// Queue instances
const workflowQueue = new Queue("workflow-execution", {
  connection: redis,
});
const scheduledQueue = new Queue("scheduled-workflows", {
  connection: redis,
});

// FlowProducer for parent-child job patterns (parallel loops)
const flowProducer = new FlowProducer({ connection: redis });

/**
 * Creates per-item parent store with Loop node output injected for current item.
 * This replaces pre-resolution - resolveReferences() will handle template resolution at runtime.
 */
function createItemParentStore(
  parentStoreData: Record<string, any>,
  loopId: string,
  item: any,
  itemIndex: number,
  totalItems: number,
): Record<string, any> {
  return {
    ...parentStoreData,
    // Override Loop node's output with current item (not the full array)
    // This allows {{ $('Loop').json.data }} to resolve to current item during execution
    [loopId]: {
      data: {
        Item: [item],
        totalItem: totalItems,
        CurrentIndex: itemIndex,
        isLastIndex: itemIndex === totalItems - 1,
      },
      $loopContext: {
        itemIndex,
        totalItems,
        isFirstItem: itemIndex === 0,
        isLastItem: itemIndex === totalItems - 1,
      },
    },
  };
}

// Workflow execution worker
const workflowWorker = createWorkflowWorker({ redis, workflowQueue });

// Scheduled workflow worker
const scheduledWorker = createScheduledWorkflowWorker({
  redis,
  workflowQueue,
  workflowJobAttempts: WORKFLOW_JOB_ATTEMPTS,
});

// Queue management functions
export class BullMQJobQueue implements IWorkflowJobQueue {
  hasQueuedManualJob(data: WorkflowJobData) {
    return hasQueuedManualJob(workflowQueue, data);
  }

  async verifyManualSubmission(data: WorkflowJobData): Promise<"match" | "conflict" | "unverified"> {
    const jobId = workflowJobId(data);
    const stored = await readWorkflowJob(workflowQueue, jobId).catch(() => null);
    if (!stored || stored.state === "unknown" || stored.job.id !== jobId || stored.job.name !== "execute-workflow" ||
        !stored.job.data || !Object.hasOwn(stored.job.data, "initialInput")) return "unverified";
    const { initialInput, ...original } = stored.job.data;
    const { initialInput: requested, ...expected } = JSON.parse(JSON.stringify(data));
    if (!isDeepStrictEqual(original, expected)) return "unverified";
    return isDeepStrictEqual(initialInput, requested) ? "match" : "conflict";
  }

  async addWorkflowExecution(data: WorkflowJobData) {
    return addWorkflowJob(workflowQueue, data, WORKFLOW_JOB_ATTEMPTS);
  }

  /**
   * Creates parallel loop execution jobs using BullMQ FlowProducer.
   *
   * Architecture:
   * - Creates one parent aggregator job and N child jobs (one per loop item)
   * - Children execute in parallel across workers (limited by maxConcurrency)
   * - Parent waits for all children to complete via BullMQ dependency system
   * - Results are stored in Redis hash by itemIndex for ordered retrieval
   * - Supports continueOnError for fault-tolerant parallel processing
   *
   * @param parentRunId - The parent workflow run ID
   * @param loopId - The loop node ID
   * @param workflowId - The workflow ID
   * @param userId - The user ID
   * @param subgraphNodes - Nodes in the loop body subgraph
   * @param subgraphEdges - Edges in the loop body subgraph
   * @param items - Array of items to process in parallel
   * @param options - Parallel execution options (maxConcurrency, continueOnError)
   */
  async addParallelLoopExecution(
    parentRunId: string,
    loopId: string,
    workflowId: string,
    userId: string,
    subgraphNodes: any[],
    subgraphEdges: any[],
    items: any[],
    options: ParallelLoopOptions = {},
  ): Promise<void> {
    const {
      maxConcurrency = 10,
      continueOnError = false,
      useRedisStorage = true,
    } = options;

    console.log(
      `🔄 Creating ${items.length} parallel loop jobs for loop ${loopId} (maxConcurrency: ${maxConcurrency}, continueOnError: ${continueOnError})`,
    );

    // Store loop metadata in Redis for continuation
    await redis.set(
      RedisKeys.loopMeta(userId, workflowId, parentRunId, loopId),
      JSON.stringify({
        totalItems: items.length,
        maxConcurrency,
        continueOnError,
        userId,
        workflowId,
        startedAt: new Date().toISOString(),
      }),
    );
    await redis.expire(
      RedisKeys.loopMeta(userId, workflowId, parentRunId, loopId),
      3600,
    );

    // Find the first node(s) in the loop body - targets of edges from the Loop node's "loop" handle
    const loopBodyEntryEdges = subgraphEdges.filter(
      (e) =>
        e.source === loopId && (!e.sourceHandle || e.sourceHandle === "loop"),
    );
    const startNodeId = loopBodyEntryEdges[0]?.target;

    if (!startNodeId) {
      console.warn(
        `⚠️ No entry node found for loop ${loopId} - loop body may be empty`,
      );
    }

    // Create child jobs with rate limiting via delay
    // BullMQ will process up to `concurrency` jobs simultaneously
    // We add incremental delays to chunks beyond the first maxConcurrency items
    const childJobs = items.map((item, i) => {
      // Calculate delay to implement per-loop rate limiting
      const batchIndex = Math.floor(i / maxConcurrency);
      const delayMs = batchIndex > 0 ? batchIndex * 100 : 0; // 100ms between batches

      // Create per-item parent store with Loop node output as current item (not full array)
      // This allows resolveReferences() to handle ALL templates at runtime, including:
      // - {{ $('Loop').json.data }} → current item
      // - {{ $('RSI').json.result }} → upstream node output
      // - {{ $loopContext.itemIndex }} → loop context
      const itemParentStore = createItemParentStore(
        options.parentStoreData || {},
        loopId,
        item,
        i,
        items.length,
      );

      return {
        name: `loop-item-${i}`,
        queueName: "workflow-execution",
        data: {
          runId: uuidv4(),
          workflowId,
          userId,
          nodes: subgraphNodes, // Original nodes - no pre-resolution needed
          edges: subgraphEdges,
          // All data accessible via $parentStore.Loop (data + $loopContext)
          // No redundant top-level fields needed
          initialInput: { $parentStore: itemParentStore },
          trigger: "loop_parallel",
          executionMode: options.executionMode ?? "manual",
        reportingExecutionId: options.reportingExecutionId,
          parentRunId,
          rootRunId: options.rootRunId ?? parentRunId,
          scope: options.scope,
          sourceRevision: options.sourceRevision,
          planHash: options.planHash,
          allowedExecutableNodeIds: options.allowedExecutableNodeIds,
          loopId,
          itemIndex: i,
          totalItems: items.length,
          useRedisStorage,
          continueOnError,
          startNodeId,
        } as WorkflowJobData,
        opts: {
          removeOnComplete: 50,
          removeOnFail: continueOnError ? 50 : 100,
          attempts: continueOnError ? 1 : WORKFLOW_JOB_ATTEMPTS,
          delay: delayMs,
          backoff:
            !continueOnError && WORKFLOW_JOB_ATTEMPTS > 1
              ? {
                  type: "exponential" as const,
                  delay: 2000,
                }
              : undefined,
          failParentOnFailure: !continueOnError,
        },
      };
    });

    console.log(
      `📦 Created ${items.length} child jobs with per-item store injection`,
    );

    // Create the flow with parent aggregator and children
    await flowProducer.add({
      name: "loop-aggregator",
      queueName: "workflow-execution",
      data: {
        isLoopAggregator: true,
        parentRunId,
        rootRunId: options.rootRunId ?? parentRunId,
        scope: options.scope,
        sourceRevision: options.sourceRevision,
        planHash: options.planHash,
        allowedExecutableNodeIds: options.allowedExecutableNodeIds,
        loopId,
        workflowId,
        userId,
        totalItems: items.length,
        useRedisStorage,
        runId: parentRunId,
        nodes: [],
        edges: [],
        continueOnError,
        executionMode: options.executionMode ?? "manual",
        reportingExecutionId: options.reportingExecutionId,
        // Include continuation metadata for done edge routing
        doneEdges: options.doneEdges || [],
        parentNodes: options.parentNodes || [],
        parentEdges: options.parentEdges || [],
      } as WorkflowJobData & {
        doneEdges: any[];
        parentNodes: any[];
        parentEdges: any[];
      },
      opts: {
        removeOnComplete: 50,
        removeOnFail: 100,
      },
      children: childJobs,
    });

    console.log(
      `✅ Created ${
        items.length
      } parallel loop jobs with aggregator (${Math.ceil(
        items.length / maxConcurrency,
      )} batches)`,
    );
  }

  async startWorkflowRunner(
    workflowId: string,
    userId: string,
    nodes: any[],
    edges: any[],
    executionId?: string,
    startupToken?: string,
  ): Promise<void> {
    const manager = WorkflowRunnerManager.getInstance();
    await manager.startStrategy(workflowId, userId, nodes, edges, executionId, startupToken);
  }

  async stopWorkflowRunner(workflowId: string, activationId?: string, stopToken?: string): Promise<void> {
    const manager = WorkflowRunnerManager.getInstance();
    await manager.stopStrategy(workflowId, activationId, stopToken);
  }

  async startBacktest(
    runId: string,
    workflowId: string,
    userId: string,
    nodes: any[],
    edges: any[],
    backtestInitNode: any,
    abortSignal: AbortSignal,
    lease: { token: string; history: BacktestHistoryCapture },
  ): Promise<NodeResult> {
    abortSignal.throwIfAborted();
    const backtestExecutor = new BacktestExecutor();
    // Activation can be cancelled from another process. The producer still owns the drain.
    const remoteCancellation = new AbortController();
    const signal = remoteCancellation.signal;
    const relayCancellation = () => remoteCancellation.abort(abortSignal.reason);
    abortSignal.addEventListener("abort", relayCancellation, { once: true });
    let finished = false;
    const pollStats = { queries: 0, errors: 0, elapsedMs: 0 };
    let pollRequest: Promise<void> | undefined;
    let pollController: AbortController | undefined;
    const checkCancellation = async (controller: AbortController) => {
      const startedAt = performance.now();
      const timeout = setTimeout(() => controller.abort(), 5000);
      pollStats.queries++;
      try {
        const { data, error } = await supabase.from("workflow_runs").select("status")
          .eq("id", runId).eq("workflow_id", workflowId).eq("initiated_by", userId)
          .abortSignal(controller.signal).maybeSingle()
          .overrideTypes<{ status: string }, { merge: false }>();
        if (error && !finished) pollStats.errors++;
        if (!finished && !error && data?.status !== "running") remoteCancellation.abort();
      } catch {
        if (!finished) pollStats.errors++;
      } finally {
        clearTimeout(timeout);
        pollStats.elapsedMs += performance.now() - startedAt;
      }
    };
    const cancellationPoll = setInterval(() => {
      if (pollRequest || signal.aborted) return;
      pollController = new AbortController();
      pollRequest = checkCancellation(pollController).finally(() => {
        pollRequest = undefined;
        pollController = undefined;
      });
    }, 1000);
    cancellationPoll.unref();
    try {
      const resolver = new ParameterResolver([backtestInitNode]);
      const capture = lease.history;
      const history: BacktestHistoryCapture = capture.mode === "journal"
        ? { mode: "journal", createSink: (metrics, onFailure, sessionSignal) =>
          capture.createSink(metrics, onFailure, AbortSignal.any([signal, sessionSignal])) }
        : capture;
      const context = {
        userId, workflowId, runId, nodes, edges, abortSignal: signal, persistence: "database" as const,
        leaseToken: lease.token,
        history,
        resolveNodeParameters: (node: WorkflowNode, input: unknown) => resolver.resolve(node, input, () => ({})),
      };
      const result = await backtestExecutor.execute(backtestInitNode, backtestInitNode?.values || {}, context);
      return await runPreparedBacktest(result, signal);
    } finally {
      finished = true;
      clearInterval(cancellationPoll);
      abortSignal.removeEventListener("abort", relayCancellation);
      pollController?.abort();
      await pollRequest;
      console.log(`[BacktestCancellationPoll] Run ${runId}`, pollStats);
    }
  }

  async stopBacktest(backtestId: string): Promise<void> {
    const manager = BacktestSessionManager.getInstance();
    await manager.stopBacktest(backtestId);
  }

  async scheduleWorkflow(
    workflowId: string,
    userId: string,
    cronExpression: string,
    timezone?: string,
    activationId?: string,
  ): Promise<Job> {
    const schedulerId = `${userId}:${workflowId}`;
    // Remove existing scheduled job
    await this.unscheduleWorkflow(schedulerId);

    // Add new scheduled job
    const job = await scheduledQueue.upsertJobScheduler(
      schedulerId, // scheduler ID
      {
        pattern: cronExpression,
        tz: timezone,
      },
      {
        name: "scheduled-workflow",
        data: {
          workflowId,
          userId,
          cronExpression,
          timezone,
          activationId,
        },
        opts: {
          attempts: WORKFLOW_JOB_ATTEMPTS,
          backoff:
            WORKFLOW_JOB_ATTEMPTS > 1
              ? {
                  type: "exponential",
                  delay: 2000,
                }
              : undefined,
          removeOnFail: true,
        },
      },
    );

    console.log(
      `📅 Registered scheduled workflow ${workflowId} (cron=${cronExpression}, timezone=${
        timezone ?? "UTC"
      }`,
    );

    return job;
  }

  async unscheduleWorkflow(schedulerId: string): Promise<void> {
    console.log(`🗑 Removing scheduler for: ${schedulerId}`);
    // Stop all future scheduled executions
    await scheduledQueue.removeJobScheduler(schedulerId);
  }

  async obliterateQueue(queueName: string): Promise<void> {
    console.log(`🗑️ Obliterating queue: ${queueName}`);
    const queue = new Queue(queueName, { connection: redis });
    await queue.obliterate({ force: true });
    await queue.close();
    console.log(`✅ Queue ${queueName} obliterated`);
  }

  /**
   * Cancel all queued/running jobs for a workflow.
   * - Uses native BullMQ worker.cancelJob() for active jobs (triggers AbortSignal immediately)
   * - Removes waiting/delayed jobs immediately
   * - Also cancels child jobs from parallel loops
   * - Returns count of jobs affected
   */
  async cancelWorkflowJobs(
    userId: string,
    workflowId: string,
  ): Promise<number> {
    console.log(`🛑 Cancelling workflow ${workflowId}`);
    const schedulerId = `${userId}:${workflowId}`;

    // 1️⃣ Stop future scheduled executions
    await this.unscheduleWorkflow(schedulerId);

    // 2️⃣ Cancel queued & active execution jobs
    const jobs = await workflowQueue.getJobs([
      "waiting",
      "waiting-children",
      "delayed",
      "active",
      "prioritized",
    ]);

    let cancelledCount = 0;

    const orderedJobs = [...jobs].sort((left, right) =>
      Number(Boolean(left.data?.isLoopAggregator)) -
      Number(Boolean(right.data?.isLoopAggregator)));
    for (const job of orderedJobs) {
      if (job.data?.userId !== userId || job.data?.workflowId !== workflowId)
        continue;

      try {
        if (job.processedOn && !job.finishedOn) {
          // Active job - use BullMQ native cancellation
          // This triggers the AbortSignal in the worker IMMEDIATELY
          workflowWorker.cancelJob(job.id!, "Job cancelled by user");
          console.log(
            `🛑 Cancelled active job ${job.id} via BullMQ AbortSignal`,
          );
          cancelledCount++;
        } else {
          // Keep legacy jobs for reconciliation. Active jobs still receive the stop signal.
          if (job.data.trigger === "recovery_retry" || (job.name === "execute-workflow" &&
              !job.data.workflowVersionId && !job.data.liveGraph && job.data.scope?.kind !== "cluster")) continue;
          // Waiting/delayed - remove from queue directly
          await job.remove();
          console.log(`🗑️ Removed waiting/delayed job ${job.id}`);
          cancelledCount++;
        }

        // Update run status in database
        if (job.data.runId) {
          await (supabase.from("workflow_runs") as any)
            .update({
              status: "cancelled",
              completed_at: new Date().toISOString(),
              error_message: "Workflow cancelled by user",
            })
            .eq("id", job.data.runId).eq("workflow_id", workflowId).eq("initiated_by", userId)
            .is("scope_snapshot->>backtestParentRunId", null)
            .is("scope_snapshot->>liveActivationId", null)
            .or("scope_kind.eq.cluster,scope_snapshot->>executionMode.eq.backtest,and(status.eq.queued,workflow_version_id.not.is.null)")
            .in("status", ["running", "queued"]);
        }
      } catch (err) {
        console.error(`Failed cancelling job ${job.id}`, err);
      }
    }

    const manager = WorkflowRunnerManager.getInstance();
    if (manager.isRunning(workflowId)) {
      await manager.stopStrategy(workflowId);
      cancelledCount++;
    }

    const backtestManager = BacktestSessionManager.getInstance();
    const activeBacktests = await (supabase.from("backtests") as any)
      .select("id")
      .eq("workflow_id", workflowId)
      .eq("status", "running");

    for (const backtest of activeBacktests.data || []) {
      if (backtestManager.isRunning(backtest.id)) {
        await backtestManager.stopBacktest(backtest.id);
        cancelledCount++;
      }
    }

    console.log(
      `✅ Cancelled ${cancelledCount} jobs for workflow ${workflowId}`,
    );
    return cancelledCount;
  }

  /**
   * Cancel a specific workflow run by runId.
   * Uses BullMQ native job cancellation for immediate AbortSignal triggering.
   */
  async cancelWorkflowRun(userId: string, workflowId: string, runId: string, signalOnly = false): Promise<WorkflowRunCancellation> {
    console.log(`🛑 Cancelling workflow run ${runId}`);

    const jobs = await workflowQueue.getJobs([
      "waiting",
      "waiting-children",
      "delayed",
      "active",
      "prioritized",
    ]);

    let found = false;
    let removedQueued = false;
    let signalledActive = false;
    let cancellationError: unknown;
    const orderedJobs = [...jobs].sort((left, right) =>
      Number(Boolean(left.data?.isLoopAggregator)) -
      Number(Boolean(right.data?.isLoopAggregator)));
    for (const job of orderedJobs) {
      if (job.data?.userId === userId && job.data?.workflowId === workflowId &&
          (job.data?.runId === runId || job.data?.rootRunId === runId || job.data?.parentRunId === runId)) {
        found = true;
        try {
          const state = await job.getState();
          if (state === "active") {
            // Active job - use BullMQ native cancellation
            await workflowWorker.cancelJob(job.id!);
            signalledActive = true;
            console.log(
              `🛑 Cancelled active run ${runId} via BullMQ AbortSignal`,
            );
          } else if (!signalOnly) {
            // Waiting/delayed - remove from queue
            await job.remove();
            removedQueued = true;
            console.log(`🗑️ Removed waiting/delayed run ${runId}`);
          }

        } catch (err) {
          cancellationError ??= err;
          console.error(`Failed cancelling run ${runId}:`, err);
        }
      }
    }

    if (!found) console.log(`⚠️ Run ${runId} not found in queue`);
    if (cancellationError && !removedQueued && !signalledActive) throw cancellationError;
    return { found, removedQueued, signalledActive };
  }

  async getQueueStats() {
    const [workflowStats, scheduledStats] = await Promise.all([
      workflowQueue.getJobCounts(),
      scheduledQueue.getJobCounts(),
    ]);

    return {
      workflow: workflowStats,
      scheduled: scheduledStats,
      mode: "bullmq",
    };
  }

  async cleanup(): Promise<void> {
    console.log("🧹 Cleaning up queues...");
    await Promise.all([
      workflowWorker.close(),
      scheduledWorker.close(),
      flowProducer.close(),
    ]);

    await redis.quit();
    console.log("✅ Queue cleanup completed");
  }

  /**
   * Get workers for graceful shutdown handler.
   */
  getWorkers(): Worker[] {
    return [workflowWorker, scheduledWorker];
  }
}

// Event listeners for monitoring
workflowWorker.on("completed", (job, result: WorkflowJobResult) => {
  if (isWorkflowCancelled(result)) {
    console.log(`🛑 Workflow job ${job.id} cancelled: ${result.reason}`);
  } else {
    console.log(`✅ Workflow job ${job.id} completed`);
  }
});

workflowWorker.on("failed", (job, err) => {
  console.error(`❌ Workflow job ${job?.id} failed:`, err.message);
});

scheduledWorker.on("completed", (job) => {
  console.log(`⏰ Scheduled job ${job.id} completed`);
});

export const bullMqJobQueue = new BullMQJobQueue();

// Initialize graceful shutdown handler with workers
import { GracefulShutdownHandler } from "../../workers/GracefulShutdownHandler";

const gracefulShutdown = new GracefulShutdownHandler(
  bullMqJobQueue.getWorkers(),
);

// The HTTP process owns the signal handlers and waits for the queue and backtests.
export async function shutdownWorkflowQueue(): Promise<void> {
  await gracefulShutdown.initiateShutdown();
  await Promise.all([workflowQueue.close(), scheduledQueue.close(), flowProducer.close()]);
  await redis.quit();
  console.log("✅ All queue resources cleaned up");
}

