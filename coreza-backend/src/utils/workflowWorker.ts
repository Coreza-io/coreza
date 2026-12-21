/**
 * Coreza - Open-source trading workflow automation platform
 * Copyright (C) 2026 Coreza-io
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License v3.0.
 *
 * See the LICENSE file for details.
 */

import type Redis from "ioredis";
import { Job, Queue, UnrecoverableError, Worker } from "bullmq";
import { rootBinding, workflowJobId } from "../infra/jobQueue/addWorkflowJob";
import { v4 as uuidv4 } from "uuid";
import { supabase } from "../config/supabase";
import { LiveStrategiesRepository } from "../repositories/LiveStrategiesRepository";
import { executeWorkflow } from "../engine";
import { EnginePool } from "../engine";
import { serializeWorkflowRunResult } from "./workflowRunResultContract";
import { initializeNodeExecutors, getAllRegisteredCategories } from "../nodes";
import { createSuccessOutput, createErrorOutput } from "./nodeResultHelpers";
import type { WorkflowJobData } from "../infra/jobQueue/queueInterface";
import { RedisKeys } from "../infra/redisKeys";
import type {
  WorkflowJobResult,
  WorkflowCancelledResult,
  LoopItemResult,
} from "../types/workflowJobResult";
import { createNodeOutcomes, type WorkflowExecutionResult } from "../engine/types";

interface WorkflowWorkerDependencies {
  redis: Redis;
  workflowQueue: Queue;
}

/**
 * Collects and orders results from Redis hash by itemIndex.
 * Handles both successful and failed items gracefully.
 */
async function collectOrderedResults(
  redis: Redis,
  userId: string,
  workflowId: string,
  parentRunId: string,
  loopId: string,
  totalItems: number,
): Promise<{
  results: LoopItemResult[];
  hasErrors: boolean;
  errorCount: number;
}> {
  const key = RedisKeys.loopResults(userId, workflowId, parentRunId, loopId);
  const resultsHash = await redis.hgetall(key);

  const results: LoopItemResult[] = new Array(totalItems);
  let hasErrors = false;
  let errorCount = 0;

  for (let i = 0; i < totalItems; i++) {
    const rawValue = resultsHash[String(i)];
    if (rawValue) {
      try {
        const parsed = JSON.parse(rawValue);
        if (parsed.error || parsed.success === false) {
          hasErrors = true;
          errorCount++;
          const errorOutput = createErrorOutput(
            parsed.error || "Unknown error",
            {
              nodeName: `loop-item-${i}`,
              category: "loop",
            },
          );
          results[i] = { ...errorOutput, itemIndex: i };
        } else {
          const successOutput = createSuccessOutput(parsed.data ?? parsed, {
            nodeName: `loop-item-${i}`,
            category: "loop",
          });
          results[i] = { ...successOutput, itemIndex: i };
        }
      } catch {
        hasErrors = true;
        errorCount++;
        const errorOutput = createErrorOutput("Failed to parse result", {
          nodeName: `loop-item-${i}`,
          category: "loop",
        });
        results[i] = { ...errorOutput, itemIndex: i };
      }
    } else {
      // Missing result - treat as error
      hasErrors = true;
      errorCount++;
      const errorOutput = createErrorOutput("No result received", {
        nodeName: `loop-item-${i}`,
        category: "loop",
      });
      results[i] = { ...errorOutput, itemIndex: i };
    }
  }

  return { results, hasErrors, errorCount };
}

/**
 * Cleans up Redis keys after loop aggregation completes.
 */
async function cleanupLoopKeys(
  redis: Redis,
  userId: string,
  workflowId: string,
  parentRunId: string,
  loopId: string,
): Promise<void> {
  const keysToDelete = [
    RedisKeys.loopResults(userId, workflowId, parentRunId, loopId),
    RedisKeys.loopAggregated(userId, workflowId, parentRunId, loopId),
    RedisKeys.loopMeta(userId, workflowId, parentRunId, loopId),
  ];

  await Promise.all(keysToDelete.map((key) => redis.del(key)));
  console.log(`🧹 Cleaned up Redis keys for loop ${loopId}`);
}

function cancelledResult(runId: string, message?: string): WorkflowCancelledResult {
  const reason = message?.toLowerCase() ?? "";
  console.log(`🛑 Workflow run ${runId} cancelled`);
  return { cancelled: true, reason: reason.includes("deactivated") ? "workflow_deactivated"
    : reason.includes("by user") ? "user_request" : "unknown" };
}

function confirmedClaim(row: unknown, runId: string): boolean {
  return typeof row === "object" && row !== null && "id" in row && row.id === runId;
}

function unclaimedResult(runId: string, status: string): WorkflowJobResult {
  if (status === "cancelled") return cancelledResult(runId);
  if (status === "success") return createSuccessOutput({ skipped: true, runId, status });
  throw new UnrecoverableError(status === "failed" ? "Workflow run already failed" : "Workflow claim requires reconciliation");
}

export function createWorkflowWorker({
  redis,
  workflowQueue,
}: WorkflowWorkerDependencies): Worker<WorkflowJobData, WorkflowJobResult> {
  return new Worker<WorkflowJobData, WorkflowJobResult>(
    "workflow-execution",
    async (
      job: Job<WorkflowJobData>,
      token?: string,
      signal?: AbortSignal,
    ): Promise<WorkflowJobResult> => {
      // Ensure node executors are registered (handles circular dependency race condition)
      const registeredCategories = getAllRegisteredCategories();
      if (registeredCategories.length === 0) {
        console.log("🔧 Initializing node executors from worker...");
        initializeNodeExecutors();
      }

      const {
        runId,
        nodes,
        edges,
        userId,
        workflowId,
        useRedisStorage,
        liveGraph,
        trigger,
        isLoopAggregator,
        parentRunId,
        loopId,
        itemIndex,
        totalItems,
        continueOnError = false,
      } = job.data;

      if (String(trigger) === "recovery_retry") throw new UnrecoverableError("Inline recovery jobs are retired");
      if (trigger === "market_data") {
        return { success: true, skipped: true, reason: "legacy_market_data_job" };
      }
      const { reportingExecutionId } = job.data;
      const root = job.name === "execute-workflow" && job.id === workflowJobId(job.data);
      let validatedBinding: ReturnType<typeof rootBinding> = null;
      if (root) {
        try { validatedBinding = rootBinding(job.data); }
        catch { throw new UnrecoverableError("Invalid or retired workflow root binding"); }
      } else {
        // FlowProducer and continuations use BullMQ-generated IDs and distinct job names.
        const loop = parentRunId && loopId && job.data.rootRunId && job.id && !job.id.includes(":") &&
          !liveGraph && !job.data.workflowVersionId && (
            (job.name === "loop-aggregator" && isLoopAggregator === true && !trigger && runId === parentRunId) ||
            (!isLoopAggregator && runId !== parentRunId && (
              (trigger === "loop_parallel" && Number.isInteger(itemIndex) && job.name === `loop-item-${itemIndex}`) ||
              (trigger === "loop_continuation" && job.name === "workflow-continuation"))));
        if (!loop) throw new UnrecoverableError("Unsupported or retired workflow job");
      }

      // Handle parallel loop item execution
      if (trigger === "loop_parallel" && !isLoopAggregator) {
        console.log(
          `🔄 Processing loop item ${
            (itemIndex ?? 0) + 1
          }/${totalItems} for loop ${loopId}`,
        );

        const startNodeId = (job.data as any).startNodeId;
        console.log(
          `🎯 Loop item starting from node: ${startNodeId || "auto-detect"}`,
        );

        try {
          const result = await executeWorkflow(
            runId,
            workflowId,
            userId,
            nodes,
            edges,
            {
              initialInput: job.data.initialInput,
              startNodeId, // Pass entry point to workflow engine
              abortSignal: signal, // Pass abort signal from BullMQ for cancellation
              executionMode: (job.data as any).executionMode,
              reportingExecutionId: job.data.reportingExecutionId,
              allowedExecutableNodeIds: job.data.allowedExecutableNodeIds,
              executionScope: job.data.scope?.kind === "cluster" ? {
                kind: "cluster",
                clusterId: job.data.scope.clusterId,
                planHash: job.data.planHash,
                sourceRevision: job.data.sourceRevision,
                rootRunId: job.data.rootRunId ?? job.data.parentRunId,
                allowedExecutableNodeIds: job.data.allowedExecutableNodeIds,
              } : undefined,
            },
          );

          // Store successful result in Redis by itemIndex
          const key = RedisKeys.loopResults(
            userId,
            workflowId,
            parentRunId!,
            loopId!,
          );
          await redis.hset(key, String(itemIndex), JSON.stringify(result));
          await redis.expire(key, 3600); // 1 hour TTL

          console.log(
            `✅ Loop item ${(itemIndex ?? 0) + 1}/${totalItems} completed`,
          );
          const successOutput = createSuccessOutput(result, {
            nodeName: `loop-item-${itemIndex}`,
            category: "loop",
          });
          return { ...successOutput, itemIndex };
        } catch (error) {
          const errorOutput = createErrorOutput(error, {
            nodeName: `loop-item-${itemIndex}`,
            category: "loop",
          });
          console.error(
            `❌ Loop item ${(itemIndex ?? 0) + 1}/${totalItems} failed:`,
            errorOutput.error,
          );

          // Store error in Redis for aggregation (allows continueOnError)
          const key = RedisKeys.loopResults(
            userId,
            workflowId,
            parentRunId!,
            loopId!,
          );
          await redis.hset(key, String(itemIndex), JSON.stringify(errorOutput));
          await redis.expire(key, 3600);

          // If continueOnError is false, throw to fail the job
          if (!continueOnError) {
            throw new Error(errorOutput.error);
          }

          // Return error result for aggregation
          return { ...errorOutput, itemIndex };
        }
      }
      // Handle aggregator (parent job that waits for all children)
      if (isLoopAggregator) {
        console.log(
          `📊 Aggregating ${totalItems} parallel loop results for loop ${loopId}`,
        );

        // Extract continuation metadata
        const doneEdges = (job.data as any).doneEdges || [];
        const parentNodes = (job.data as any).parentNodes || [];
        const parentEdges = (job.data as any).parentEdges || [];

        try {
          // Collect ordered results from Redis hash (more reliable than getChildrenValues)
          const { results, hasErrors, errorCount } =
            await collectOrderedResults(
              redis,
              userId,
              workflowId,
              parentRunId!,
              loopId!,
              totalItems ?? 0,
            );

          // Keep full NodeResult for each item, preserving structure
          const aggregatedOutput = results.map((r) => ({
            status: r.status,
            data: r.data,
            error: r.error,
            itemIndex: r.itemIndex,
            meta: r.meta,
          }));

          // Store aggregated results for parent workflow to retrieve
          const aggregatedKey = RedisKeys.loopAggregated(userId, workflowId, parentRunId!, loopId!);
          await redis.set(
            aggregatedKey,
            JSON.stringify({
              results: aggregatedOutput,
              meta: {
                totalItems,
                successCount: totalItems! - errorCount,
                errorCount,
                hasErrors,
                completedAt: new Date().toISOString(),
              },
            }),
          );
          await redis.expire(aggregatedKey, 3600);

          console.log(
            `✅ Aggregated ${results.length} loop results (${errorCount} errors) for loop ${loopId}`,
          );

          // Queue continuation jobs for done edges (parent workflow continuation)
          if (doneEdges.length > 0 && parentNodes.length > 0) {
            console.log(
              `🔗 Queuing ${doneEdges.length} continuation jobs from loop ${loopId}`,
            );

            for (const edge of doneEdges) {
              const continuationRunId = uuidv4();

              await workflowQueue.add(
                "workflow-continuation",
                {
                  runId: continuationRunId,
                  workflowId,
                  userId,
                  nodes: parentNodes,
                  edges: parentEdges,
                  trigger: "loop_continuation",
                  executionMode: (job.data as any).executionMode,
                  reportingExecutionId: job.data.reportingExecutionId,
                  initialInput: {
                    data: aggregatedOutput,
                    $loopResult: {
                      loopId,
                      totalItems,
                      successCount: totalItems! - errorCount,
                      errorCount,
                      hasErrors,
                    },
                  },
                  // Start execution from the done edge target node
                  startNodeId: edge.target,
                  parentRunId,
                  rootRunId: job.data.rootRunId ?? parentRunId,
                  scope: job.data.scope,
                  sourceRevision: job.data.sourceRevision,
                  planHash: job.data.planHash,
                  allowedExecutableNodeIds: job.data.allowedExecutableNodeIds,
                  loopId,
                } as WorkflowJobData & { startNodeId: string },
                {
                  removeOnComplete: 50,
                  removeOnFail: 100,
                },
              );

              console.log(`📤 Queued continuation to node ${edge.target}`);
            }
          } else {
            // No done edges - Loop is a terminal node, complete the parent workflow run with aggregated result
            console.log(
              `📋 No done edges for loop ${loopId} - completing parent run ${parentRunId}`,
            );

            const finalResult = createSuccessOutput(
              {
                finalOutput: aggregatedOutput,
                loopResult: {
                  loopId,
                  totalItems,
                  successCount: totalItems! - errorCount,
                  errorCount,
                  hasErrors,
                  completedAt: new Date().toISOString(),
                },
              },
              { nodeName: loopId, category: "loop" },
            );

            if (useRedisStorage) {
              // Update Redis-stored run
              await redis.hset(RedisKeys.userRun(userId, parentRunId!), {
                status: "success",
                result: JSON.stringify(finalResult),
                completed_at: new Date().toISOString(),
              });
              console.log(
                `✅ Parent run ${parentRunId} completed in Redis with loop result`,
              );
            } else {
              // Update Supabase directly
              await supabase
                .from("workflow_runs")
                .update({
                  status: "success",
                  result: finalResult,
                  completed_at: new Date().toISOString(),
                })
                .eq("id", parentRunId).eq("workflow_id", workflowId).eq("initiated_by", userId)
                .eq("status", "running");
              console.log(
                `✅ Parent run ${parentRunId} completed in Supabase with loop result`,
              );
            }
          }

          // Signal completion via Redis pub/sub (for monitoring/debugging)
          await redis.publish(
            "loop:completed",
            JSON.stringify({
              parentRunId,
              loopId,
              workflowId,
              userId,
              resultCount: results.length,
              successCount: totalItems! - errorCount,
              errorCount,
              hasErrors,
              continuationQueued: doneEdges.length > 0,
            }),
          );

          // Cleanup Redis keys after successful aggregation
          await cleanupLoopKeys(redis, userId, workflowId, parentRunId!, loopId!);

          return createSuccessOutput(
            {
              aggregated: aggregatedOutput,
              count: results.length,
              successCount: totalItems! - errorCount,
              errorCount,
              continuationQueued: doneEdges.length > 0,
            },
            { nodeName: loopId, category: "loop" },
          );
        } catch (error) {
          const errorOutput = createErrorOutput(error, {
            nodeName: loopId,
            category: "loop",
          });
          console.error(
            `❌ Loop aggregation failed for ${loopId}:`,
            errorOutput.error,
          );

          // Publish failure event
          await redis.publish(
            "loop:failed",
            JSON.stringify({
              parentRunId,
              loopId,
              error: errorOutput.error,
            }),
          );

          throw new Error(errorOutput.error);
        }
      }

      // Handle loop continuation (resuming parent workflow after parallel loop completes)
      if (trigger === "loop_continuation") {
        const startNodeId = (job.data as any).startNodeId;
        console.log(
          `🔗 Continuing workflow from node ${startNodeId} after parallel loop ${loopId}`,
        );

        try {
          // Execute continuation workflow starting from the done edge target
          const result = await executeWorkflow(
            runId,
            workflowId,
            userId,
            nodes,
            edges,
            {
              initialInput: job.data.initialInput,
              startNodeId, // Pass start node to workflow engine
              abortSignal: signal, // Pass abort signal from BullMQ for cancellation
              executionMode: (job.data as any).executionMode,
              reportingExecutionId: job.data.reportingExecutionId,
              allowedExecutableNodeIds: job.data.allowedExecutableNodeIds,
              executionScope: job.data.scope?.kind === "cluster" ? {
                kind: "cluster",
                clusterId: job.data.scope.clusterId,
                planHash: job.data.planHash,
                sourceRevision: job.data.sourceRevision,
                rootRunId: job.data.rootRunId ?? job.data.parentRunId,
                allowedExecutableNodeIds: job.data.allowedExecutableNodeIds,
              } : undefined,
            },
          );

          console.log(
            `✅ Workflow continuation completed from node ${startNodeId}`,
          );
          return createSuccessOutput(result, {
            nodeName: startNodeId,
            category: "loop_continuation",
          });
        } catch (error) {
          const errorOutput = createErrorOutput(error, {
            nodeName: startNodeId,
            category: "loop_continuation",
          });
          console.error(
            `❌ Workflow continuation failed from node ${startNodeId}:`,
            errorOutput.error,
          );
          throw new Error(errorOutput.error);
        }
      }

      // Normal workflow execution
      console.log(
        `🚀 Processing workflow job ${job.id} for run ${runId} (Redis storage: ${useRedisStorage})`,
      );

      const binding = validatedBinding && { ...validatedBinding, reportingExecutionId };
      const unresolved = (): never => {
        throw new UnrecoverableError(`Workflow disposition requires reconciliation for run ${runId}`);
      };
      if (binding) {
        const readStatus = () => LiveStrategiesRepository.queuedRunStatus(userId, workflowId, runId, binding,
          { reportingExecutionId, scheduleKey: trigger === "scheduled" ? undefined : null })
          .catch(() => { throw new UnrecoverableError("Workflow claim requires reconciliation"); });
        const current = await readStatus();
        if (current !== "queued") return unclaimedResult(runId, current);
        if (signal?.aborted) {
          const status = await LiveStrategiesRepository.finishUnstartedRun(userId, workflowId, runId,
            "cancelled", "Workflow cancelled by user", binding).catch(unresolved);
          return unclaimedResult(runId, status);
        }

        // Only the successful conditional claim authorizes dispatch. A running row alone never does.
        let claimed = false;
        try {
          if (liveGraph) {
            claimed = await LiveStrategiesRepository.startQueuedRun(userId, workflowId, runId, liveGraph);
          } else {
            const { data: started, error } = await supabase.from("workflow_runs")
              .update({ status: "running" })
              .eq("id", runId).eq("workflow_id", workflowId).eq("initiated_by", userId)
              .eq("workflow_version_id", binding.versionId).eq("source_workflow_revision", binding.revision)
              .is("execution_id", null)
              .is("scope_snapshot->>liveActivationId", null).is("scope_snapshot->>executionMode", null)
              .eq("scope_kind", "workflow").eq("status", "queued")
              .select("id,scope_snapshot").maybeSingle();
            claimed = !error && confirmedClaim(started, runId);
          }
        } catch { /* Verify disposition below without retrying an uncertain claim. */ }
        if (!claimed) return unclaimedResult(runId, await readStatus());
      } else if (signal?.aborted) {
        console.log(`🛑 Job ${job.id} was cancelled before starting`);
        throw new Error("Workflow cancelled by user");
      } else if (job.data.scope?.kind === "cluster") {
        const { data: claimed, error } = await supabase.from("workflow_runs")
          .update({ status: "running" }).eq("id", runId).eq("workflow_id", workflowId).eq("initiated_by", userId)
          .eq("scope_kind", "cluster").eq("scope_cluster_id", job.data.scope.clusterId)
          .eq("source_workflow_revision", job.data.sourceRevision!).eq("scope_snapshot->>planHash", job.data.planHash!)
          .is("workflow_version_id", null).is("execution_id", null).eq("status", "queued")
          .select("id,scope_snapshot").maybeSingle();
        if (error || !confirmedClaim(claimed, runId)) throw new UnrecoverableError("Cluster claim could not be confirmed");
      } else {
        throw new UnrecoverableError("Missing workflow root binding");
      }

      let executionResult:
        | Awaited<ReturnType<typeof executeWorkflow>>
        | undefined;

      try {
        // Execute workflow using the unified engine
        const input = job.data.initialInput;
        const renamed = {
          data: input?.marketEvent ?? input?.data ?? input,
        };

        // Scoped plans deliberately bypass EnginePool: its legacy cache key does
        // not include revision or scope and could otherwise reuse another graph.
        const result = job.data.scope?.kind === "cluster"
          ? await executeWorkflow(runId, workflowId, userId, nodes, edges, {
              mode: "fail-fast",
              abortSignal: signal,
              executionMode: "manual",
              entryActivations: job.data.entryActivations,
              referenceContext: job.data.referenceContext as Record<string, unknown> | undefined,
              pinnedResults: job.data.pinnedResults as Record<string, unknown> | undefined,
              allowedExecutableNodeIds: job.data.allowedExecutableNodeIds,
              executionScope: {
                kind: "cluster",
                clusterId: job.data.scope.clusterId,
                planHash: job.data.planHash,
                sourceRevision: job.data.sourceRevision,
                rootRunId: job.data.rootRunId,
                allowedExecutableNodeIds: job.data.allowedExecutableNodeIds,
              },
              boundaryOutputEdges: job.data.boundaryOutputEdges,
            })
          : await (async () => {
              const run = EnginePool.getInstance().getOrCreate(
                workflowId, runId, userId, nodes, edges,
                { mode: "best-effort", abortSignal: signal, executionMode: job.data.executionMode, reportingExecutionId: job.data.reportingExecutionId },
              );
              try { return await run.execute(renamed); } finally { run.destroy(); }
            })();

        executionResult = result;

        // Check if workflow actually succeeded - if not, throw to enter catch block
        if (result.success !== true) {
          throw new Error(result.error?.message || "Workflow execution failed");
        }

        // Save successful result (only if not already cancelled)
        if (binding) {
          const confirmed = await LiveStrategiesRepository.finishQueuedRun(userId, workflowId, runId, binding,
            "success", serializeWorkflowRunResult(result)).catch(unresolved);
          if (confirmed === "cancelled") return cancelledResult(runId);
        } else {
          // Persist snapshots independently so a concurrent cancellation does not discard
          // outputs that completed before the cancellation was acknowledged.
          await supabase
            .from("workflow_runs")
            .update({ result: serializeWorkflowRunResult(result) })
            .eq("id", runId);
          const { data: completedRun, error: completionError } = await supabase
            .from("workflow_runs")
            .update({
              status: "success",
              completed_at: new Date().toISOString(),
            })
            .eq("id", runId)
            .in("status", ["running", "queued"])
            .select("id")
            .maybeSingle();
          if (completionError) throw completionError;
          if (!completedRun) {
            await supabase
              .from("workflow_runs")
              .update({
                status: "cancelled",
                error_message: "Run cancelled by user",
                cancel_acknowledged_at: new Date().toISOString(),
                completed_at: new Date().toISOString(),
              })
              .eq("id", runId)
              .eq("status", "cancelling");
          }
        }

        console.log(`✅ Workflow run ${runId} completed successfully`);
        return createSuccessOutput(result, {
          nodeName: "workflow",
          category: "execution",
        });
      } catch (error) {
        // A lost terminal response is not evidence that execution failed.
        if (binding && executionResult?.success) throw error;
        const errorOutput = createErrorOutput(error, {
          nodeName: "workflow",
          category: "execution",
        });
        const errorMessage =
          errorOutput.error || (error as Error).message || "Unknown error";

        // Detect if this was a cancellation (not a real failure)
        const isCancellation =
          errorMessage.toLowerCase().includes("cancelled") ||
          errorMessage.toLowerCase().includes("deactivated");

        const status = isCancellation ? "cancelled" : "failed";
        if (executionResult === undefined) {
          const missingOutcome = isCancellation ? "cancelled" as const : "not-executed" as const;
          const finalFailureResult: WorkflowExecutionResult = {
            success: false,
            resultFinalized: true,
            nodeResults: {},
            executionOrder: [],
            nodeOutcomes: createNodeOutcomes(nodes.map(({ id }) => id), {}, missingOutcome),
            error: {
              code: isCancellation ? "CANCELLED" : "EXECUTION_ERROR",
              message: errorMessage,
              phase: "execute",
              retryable: !isCancellation,
            },
          };
          executionResult = finalFailureResult;
        }

        // Save error with appropriate status
        if (binding) {
          const confirmed = await LiveStrategiesRepository.finishQueuedRun(userId, workflowId, runId, binding, status,
            serializeWorkflowRunResult(executionResult), errorMessage).catch(unresolved);
          if (confirmed === "cancelled") return cancelledResult(runId, isCancellation ? errorMessage : undefined);
        } else {
          await supabase
            .from("workflow_runs")
            .update({ result: executionResult ? serializeWorkflowRunResult(executionResult) : undefined })
            .eq("id", runId);
          await supabase
            .from("workflow_runs")
            .update({
              status,
              error_message: errorMessage,
              completed_at: new Date().toISOString(),
            })
            .eq("id", runId)
            .in("status", isCancellation ? ["running", "queued", "cancelling"] : ["running", "queued"]);
        }

        if (isCancellation) return cancelledResult(runId, errorMessage);
        console.log(`❌ Workflow run ${runId} failed`);
        throw new Error(errorMessage);
      }
    },
    {
      connection: redis,
      concurrency: parseInt(process.env.WORKFLOW_JOB_CONCURRENCY || "5"),
      removeOnComplete: { count: 50 },
      removeOnFail: { count: 100 },
      lockDuration: 300000, // 5 minutes (default is 30s) - for long-running loops
      stalledInterval: 60000, // Check for stalled jobs every 60 seconds
      maxStalledCount: 3, // Allow 3 stall checks before marking as stalled
    },
  );
}

