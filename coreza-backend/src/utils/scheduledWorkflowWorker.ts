import { LiveStrategiesRepository } from "../repositories/LiveStrategiesRepository";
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
import { Job, Queue, Worker } from "bullmq";
import { supabase } from "../config/supabase";
import { createSuccessOutput, createErrorOutput } from "./nodeResultHelpers";

export interface ScheduledWorkflowJobData {
  workflowId: string;
  userId: string;
  cronExpression: string;
  timezone?: string;
  activationId?: string;
}

interface ScheduledWorkerDependencies {
  redis: Redis;
  workflowQueue: Queue;
  workflowJobAttempts: number;
}

export function createScheduledWorkflowWorker({
  redis,
  workflowQueue,
  workflowJobAttempts,
}: ScheduledWorkerDependencies): Worker<ScheduledWorkflowJobData> {
  return new Worker(
    "scheduled-workflows",
    async (job: Job<ScheduledWorkflowJobData>) => {
      const { workflowId, userId, activationId } = job.data;
      const scheduledTimestamp = job.timestamp ?? Date.now();

      console.log(
        `⏰ Processing scheduled workflow ${workflowId} (jobId=${
          job.id
        }, fireTime=${new Date(scheduledTimestamp).toISOString()})`,
      );

      try {
        // Get workflow details
        const { data: current, error } = await supabase
          .from("workflows")
          .select("active_execution_id,active_workflow_version_id")
          .eq("id", workflowId)
          .eq("user_id", userId)
          .eq("is_active", true)
          .maybeSingle();

        if (error) throw error;
        if (!current) {
          console.error(`Workflow ${workflowId} not found or not active`);
          return;
        }

        if (!activationId || activationId !== current.active_execution_id || !job.id) return;
        const { workflow, reportingExecutionId, binding } = await LiveStrategiesRepository.getExecutionGraph(userId, workflowId, current);
        if (!binding || !("nodes" in workflow) || !("edges" in workflow)) {
          throw new Error("Scheduled live activation has no pinned graph");
        }

        let runId: string | null;
        try {
          runId = await LiveStrategiesRepository.admitQueuedRun(userId, workflowId, binding, job.id);
        } catch (error) {
          if ((error as { code?: string }).code !== "23505") throw error;
          // The prior attempt may have committed admission before losing its
          // queue response. Retry only that still-queued run and its exact pin.
          runId = await LiveStrategiesRepository.findQueuedScheduledRun(userId, workflowId, binding, job.id);
          if (!runId) {
            return createSuccessOutput(
              { skipped: true, schedule_key: job.id },
              { nodeName: "scheduler", category: "scheduled" },
            );
          }
        }
        if (!runId) return;
        const jobId = `${userId}:${workflowId}:${runId}`;
        const data = {
          runId,
          workflowId,
          userId,
          nodes: workflow.nodes,
          edges: workflow.edges,
          trigger: "scheduled",
          executionMode: "manual" as const,
          reportingExecutionId,
          liveGraph: binding,
        };

        try {
          await workflowQueue.add("execute-workflow", data, {
            jobId,
            removeOnComplete: 50,
            removeOnFail: 100,
            attempts: workflowJobAttempts,
            backoff:
              workflowJobAttempts > 1
                ? {
                    type: "exponential",
                    delay: 2000,
                  }
                : undefined,
          });
        } catch (error) {
          if (job.attemptsMade + 1 >= (job.opts.attempts ?? 1)) {
            await LiveStrategiesRepository.finishUnstartedRun(userId, workflowId, runId, "failed", "Scheduled job could not be queued");
          }
          throw error;
        }

        console.log(
          `✅ Scheduled workflow run created for ${workflowId} (runId=${runId}, schedule_key=${job.id})`,
        );
        return createSuccessOutput(
          { runId, scheduleKey: job.id },
          { nodeName: "scheduler", category: "scheduled" },
        );
      } catch (error) {
        const errorOutput = createErrorOutput(error, {
          nodeName: "scheduler",
          category: "scheduled",
        });
        console.error(
          `❌ Scheduled workflow failed for ${workflowId}:`,
          errorOutput.error,
        );
        throw new Error(errorOutput.error);
      }
    },
    {
      connection: redis,
      concurrency: 10,
    },
  );
}

