import { isDeepStrictEqual } from "node:util";
import type { Queue } from "bullmq";
import { createError } from "../../middleware/errorHandler";
import { LiveStrategiesRepository } from "../../repositories/LiveStrategiesRepository";
import type { WorkflowJobData } from "./queueInterface";

export function workflowJobId({ userId, workflowId, runId }: Pick<WorkflowJobData, "userId" | "workflowId" | "runId">) {
  return `${userId}:${workflowId}:${runId}`;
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

export async function addWorkflowJob(queue: Queue, data: WorkflowJobData, attempts: number,
  schedule?: { key: string; lookupOnly: boolean }) {
  const jobId = workflowJobId(data);
  const add = () => queue.add("execute-workflow", data, {
    jobId, removeOnComplete: 50, removeOnFail: 100, attempts,
    backoff: attempts > 1 ? { type: "exponential", delay: 2000 } : undefined,
  });
  if (!data.liveGraph && !data.workflowVersionId) return add();

  const { userId, workflowId, runId } = data;
  const unresolved = () => Object.assign(createError("Workflow admission requires reconciliation", 503), {
    code: "workflow_admission_unconfirmed", details: { run_id: runId },
  });
  const binding = data.liveGraph ?? (data.workflowVersionId ? { versionId: data.workflowVersionId, revision: data.sourceRevision } : null);
  if (!binding || (data.liveGraph && data.workflowVersionId)) throw unresolved();
  // A duplicate add can resolve with the caller's data while Redis still holds a different job.
  const submitted = JSON.parse(JSON.stringify(data));
  if (!schedule?.lookupOnly) {
    try { await boundedQueueRequest(add()); } catch { /* Only the stored job and SQL state can confirm admission. */ }
  }
  const stored = await readWorkflowJob(queue, jobId).catch(() => null);
  const runStatus = await LiveStrategiesRepository.queuedRunStatus(userId, workflowId, runId, binding, {
    reportingExecutionId: data.reportingExecutionId, scheduleKey: schedule?.key ?? null,
  }).catch(() => { throw unresolved(); });
  if (stored && (stored.job.name !== "execute-workflow" || stored.job.id !== jobId ||
      !isDeepStrictEqual(stored.job.data, submitted))) throw unresolved();
  if (runStatus !== "queued" && runStatus !== "running") return { runStatus };
  if (!stored) throw unresolved();
  if (stored.state === "active" ||
      (runStatus === "queued" && ["waiting", "prioritized", "delayed"].includes(stored.state))) return { runStatus };
  if (stored.state === "failed" && runStatus === "queued") {
    const status = await LiveStrategiesRepository.finishUnstartedRun(userId, workflowId, runId,
      "failed", "Workflow job failed before execution", binding);
    if (status !== "running") return { runStatus: status };
  }
  throw unresolved();
}
