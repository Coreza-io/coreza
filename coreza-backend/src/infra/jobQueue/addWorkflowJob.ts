import { isDeepStrictEqual } from "node:util";
import type { Job, Queue } from "bullmq";
import type { WorkflowJobData } from "./queueInterface";

export async function addWorkflowJob(queue: Queue, data: WorkflowJobData, attempts: number): Promise<Job> {
  const jobId = `${data.userId}:${data.workflowId}:${data.runId}`;
  try {
    return await queue.add("execute-workflow", data, {
      jobId, removeOnComplete: 50, removeOnFail: 100, attempts,
      backoff: attempts > 1 ? { type: "exponential", delay: 2000 } : undefined,
    });
  } catch (error) {
    if (!data.liveGraph && !data.workflowVersionId) throw error;
    // An enqueue response can be lost after BullMQ stored the job. Only accept the exact original
    // graph, scope and input in BullMQ's JSON representation. Never construct a replacement.
    const existing = await queue.getJob(jobId);
    if (existing?.name !== "execute-workflow" || !isDeepStrictEqual(existing.data, JSON.parse(JSON.stringify(data)))) {
      throw error;
    }
    return existing;
  }
}
