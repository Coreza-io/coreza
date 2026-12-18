import { formatInTimeZone } from "date-fns-tz";
import { bullMqJobQueue as jobQueue } from "../infra/jobQueue/jobQueueManager";

export class SchedulerLifecycleAdapter {
  async schedule(
    workflowId: string,
    userId: string,
    cron: string,
    timezone: string,
    activationId?: string,
  ): Promise<void> {
    await jobQueue.scheduleWorkflow(workflowId, userId, cron, timezone, activationId);
  }

  async unschedule(userId: string, workflowId: string): Promise<void> {
    await jobQueue.unscheduleWorkflow(`${userId}:${workflowId}`);
  }

  async cancelJobs(userId: string, workflowId: string): Promise<number> {
    return jobQueue.cancelWorkflowJobs(userId, workflowId);
  }

  async getScheduledJobs() {
    const jobs = (await (jobQueue as any).getScheduledJobs()) as any[];

    return jobs.map((job) => ({
      workflow_id: job.id?.startsWith("schedule:")
        ? job.id.replace("schedule:", "")
        : job.id,
      cron_expression: job.pattern,
      timezone: job.timezone || "UTC",
      next_run: job.next
        ? formatInTimeZone(
            job.next,
            job.timezone || "UTC",
            "yyyy-MM-dd HH:mm:ssXXX",
          )
        : null,
    }));
  }
}
