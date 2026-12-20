import { addWorkflowJob } from "../infra/jobQueue/addWorkflowJob";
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
import { Job, Queue, UnrecoverableError, Worker } from "bullmq";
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
        if (!binding || !("nodes" in workflow) || !("edges" in workflow) ||
            !Array.isArray(workflow.nodes) || !Array.isArray(workflow.edges)) {
          throw new Error("Scheduled live activation has no pinned graph");
        }

        const admission = await LiveStrategiesRepository.admitQueuedRun(userId, workflowId, binding, job.id);
        if (!admission) return;
        const { runId, lookupOnly } = admission;
        const data = {
          runId,
          workflowId,
          userId,
          nodes: workflow.nodes,
          edges: workflow.edges,
          trigger: "scheduled" as const,
          executionMode: "manual" as const,
          reportingExecutionId,
          liveGraph: binding,
        };

        const receipt = await addWorkflowJob(workflowQueue, data, workflowJobAttempts, { key: job.id, lookupOnly })
          .catch(() => { throw new UnrecoverableError("Scheduled workflow admission requires reconciliation"); });
        if (!("runStatus" in receipt) || receipt.runStatus === "failed") {
          throw new UnrecoverableError("Scheduled workflow admission failed");
        }
        return createSuccessOutput(
          { runId, scheduleKey: job.id, status: receipt.runStatus },
          { nodeName: "scheduler", category: "scheduled" },
        );
      } catch (error) {
        if (error instanceof UnrecoverableError) throw error;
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

