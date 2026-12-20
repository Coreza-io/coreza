import { isDeepStrictEqual } from "node:util";
import type { Queue } from "bullmq";
import { validate as isUuid } from "uuid";
import { createError } from "../../middleware/errorHandler";
import { LiveStrategiesRepository } from "../../repositories/LiveStrategiesRepository";
import type { WorkflowJobData } from "./queueInterface";

export function workflowJobId({ userId, workflowId, runId }: Pick<WorkflowJobData, "userId" | "workflowId" | "runId">) {
  return `${userId}:${workflowId}:${runId}`;
}

export function admissionUnconfirmed(runId: string) {
  return Object.assign(createError("Workflow admission requires reconciliation", 503), {
    code: "workflow_admission_unconfirmed", details: { run_id: runId, stage: "admission" },
  });
}

// The only unversioned execute-workflow job is an owned cluster plan.
export function rootBinding(data: WorkflowJobData): { versionId: string; revision: number; activationId?: string } | null {
  const { runId, workflowId, userId, liveGraph, workflowVersionId, sourceRevision, trigger, scope } = data;
  if (![userId, workflowId, runId].every(id => isUuid(id)) || data.executionMode !== "manual" ||
      (data.useRedisStorage !== undefined && data.useRedisStorage !== false) ||
      data.parentRunId !== undefined || data.isLoopAggregator !== undefined || data.loopId !== undefined ||
      data.itemIndex !== undefined || data.totalItems !== undefined || data.continueOnError !== undefined ||
      !Array.isArray(data.nodes) || !Array.isArray(data.edges)) throw admissionUnconfirmed(runId);

  if (trigger === "manual" && data.rootRunId === runId && liveGraph === undefined &&
      data.reportingExecutionId === undefined && typeof sourceRevision === "number" &&
      Number.isSafeInteger(sourceRevision) && sourceRevision >= 0) {
    if (scope?.kind === "cluster" && isUuid(scope.clusterId) && workflowVersionId === undefined &&
        typeof data.planHash === "string" && data.planHash) return null;
    if (scope?.kind === "workflow" && data.planHash === undefined && workflowVersionId && isUuid(workflowVersionId) &&
        data.initialInput && typeof data.initialInput === "object" && !Array.isArray(data.initialInput)) {
      return { versionId: workflowVersionId, revision: sourceRevision };
    }
  }
  if (liveGraph && isUuid(liveGraph.activationId) && isUuid(liveGraph.versionId) &&
      Number.isSafeInteger(liveGraph.revision) && liveGraph.revision >= 0 &&
      workflowVersionId === undefined && sourceRevision === undefined && data.planHash === undefined &&
      scope === undefined && data.rootRunId === undefined &&
      (data.reportingExecutionId === undefined || data.reportingExecutionId === liveGraph.activationId) &&
      ((trigger === "scheduled" && data.initialInput === undefined) ||
       (trigger === "webhook" && Object.hasOwn(data.initialInput ?? {}, "webhookPayload")))) return liveGraph;
  throw admissionUnconfirmed(runId);
}

async function boundedQueueRequest<T>(request: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([request, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Workflow queue request timed out")), 5000);
    })]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function readWorkflowJob(queue: Queue, jobId: string) {
  return boundedQueueRequest(queue.getJob(jobId).then(async job =>
    job ? { job, state: await job.getState() } : null));
}

async function submittedState(queue: Queue, jobId: string, submitted: unknown) {
  const stored = await readWorkflowJob(queue, jobId).catch(() => null);
  if (!stored) return null;
  if (stored.job.name !== "execute-workflow" || stored.job.id !== jobId ||
      !isDeepStrictEqual(stored.job.data, submitted)) return "mismatch";
  return stored.state;
}

function acceptedState(state: string | null) {
  return state === "active" || state === "waiting" || state === "prioritized" || state === "delayed";
}

export async function hasQueuedManualJob(queue: Queue, data: WorkflowJobData) {
  if (data.trigger !== "manual" || !rootBinding(data)) return false;
  return acceptedState(await submittedState(queue, workflowJobId(data), JSON.parse(JSON.stringify(data))));
}

export async function addWorkflowJob(queue: Queue, data: WorkflowJobData, attempts: number,
  schedule?: { key: string; lookupOnly: boolean }) {
  const jobId = workflowJobId(data);
  const add = () => queue.add("execute-workflow", data, {
    jobId, removeOnComplete: 50, removeOnFail: 100, attempts,
    backoff: attempts > 1 ? { type: "exponential", delay: 2000 } : undefined,
  });
  const binding = rootBinding(data);
  if (!binding) return add();
  const { userId, workflowId, runId } = data;
  const unresolved = () => admissionUnconfirmed(runId);
  if ((data.trigger === "scheduled") !== !!schedule?.key) throw unresolved();
  // A duplicate add can resolve with the caller's data while Redis still holds a different job.
  const submitted = JSON.parse(JSON.stringify(data));
  if (!schedule?.lookupOnly) {
    try { await boundedQueueRequest(add()); } catch { /* Only the stored job and SQL state can confirm admission. */ }
  }
  const state = await submittedState(queue, jobId, submitted);
  const runStatus = await LiveStrategiesRepository.queuedRunStatus(userId, workflowId, runId, binding, {
    reportingExecutionId: data.reportingExecutionId, scheduleKey: schedule?.key ?? null,
  }).catch(() => { throw unresolved(); });
  if (state === "mismatch") throw unresolved();
  if (runStatus !== "queued" && runStatus !== "running") return { runStatus };
  if (state === "active" || (runStatus === "queued" && acceptedState(state))) return { runStatus };
  if (state === "failed" && runStatus === "queued") {
    const status = await LiveStrategiesRepository.finishUnstartedRun(userId, workflowId, runId,
      "failed", "Workflow job failed before execution", binding);
    if (status !== "running") return { runStatus: status };
  }
  throw unresolved();
}
