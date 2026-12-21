import { LiveStrategiesRepository } from "../repositories/LiveStrategiesRepository";
import { bullMqJobQueue as jobQueue } from "../infra/jobQueue/jobQueueManager";
import { ClusterWorkflowSnapshot, compileClusterExecutionPlan } from "./clusterExecution";
import { WorkflowRepository } from "./WorkflowRepository";
import { WorkflowRunRepository } from "./WorkflowRunRepository";
import { ExecuteWorkflowInput } from "./schemas";
import { createError } from "../middleware/errorHandler";
import { createHash } from "crypto";
import { BacktestLifecycleAdapter } from "../backtest/BacktestLifecycleAdapter";
import { admissionUnconfirmed } from "../infra/jobQueue/addWorkflowJob";
import type { IWorkflowJobQueue, WorkflowJobData } from "../infra/jobQueue/queueInterface";

function requestError(code: string, statusCode: number) {
  return Object.assign(createError(code, statusCode), { code });
}

function requestFingerprint(value: unknown, canonical = false): string {
  // Preserve the original comparator for clusters and pre-v2 fingerprints.
  const compare = (a: string, b: string) => canonical ? (a < b ? -1 : a > b ? 1 : 0) : a.localeCompare(b);
  const normalize = (item: unknown): unknown => Array.isArray(item)
    ? item.map(normalize)
    : item !== null && typeof item === "object"
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => compare(a, b)).map(([key, child]) => [key, normalize(child)]))
      : item;
  return createHash("sha256").update(JSON.stringify(normalize(value))).digest("hex");
}

function scopeMemberNodeIds(scopeSnapshot: { memberNodeIds?: unknown } | null): string[] {
  return Array.isArray(scopeSnapshot?.memberNodeIds)
    ? scopeSnapshot.memberNodeIds.filter((id): id is string => typeof id === "string")
    : [];
}

export class WorkflowExecutionService {
  constructor(
    private workflowRepo: WorkflowRepository,
    private runRepo: WorkflowRunRepository,
    private executionQueue: IWorkflowJobQueue = jobQueue,
  ) {}

  async executeManual(
    userId: string,
    workflowId: string,
    request: ExecuteWorkflowInput,
  ) {
    const workflow = await this.workflowRepo.getOwnedWorkflow(
      userId,
      workflowId,
    ) as unknown as ClusterWorkflowSnapshot;
    if (workflow.revision !== request.expected_revision) {
      throw requestError("revision_conflict", 409);
    }
    if (request.scope.kind === "cluster" && !request.idempotency_key) {
      throw requestError("idempotency_key_required", 400);
    }
    const plan = request.scope.kind === "cluster"
      ? compileClusterExecutionPlan({
          workflow,
          clusterId: request.scope.clusterId,
          boundaryInputs: Object.fromEntries(
            Object.entries(request.boundary_inputs ?? {}).map(
              ([edgeId, value]) => [edgeId, { value, provenance: "explicit" as const }],
            ),
          ),
          referenceSnapshots: request.reference_snapshots,
        })
      : undefined;
    if (!plan && (request.boundary_inputs || request.reference_snapshots)) {
      throw requestError("scope_inputs_require_cluster", 400);
    }
    const fields = {
      workflowId,
      sourceRevision: workflow.revision,
      scope: request.scope,
      planHash: plan?.planHash,
      boundaryInputs: request.boundary_inputs ?? {},
      referenceSnapshots: request.reference_snapshots ?? {},
      pinnedResults: plan?.pinnedResults ?? {},
    };
    const input = request.input_data ?? {};
    const fingerprint = plan ? requestFingerprint(fields) : `v2:${requestFingerprint({ ...fields, input }, true)}`;
    const nodes = plan
      ? workflow.nodes.filter((node) => plan.memberNodeIds.includes(node.id))
      : workflow.nodes;
    const edges = plan ? [...plan.internalMainEdges, ...plan.internalAttachmentEdges] : workflow.edges;
    const submission = (runId: string, versionId?: string | null): WorkflowJobData => ({
      runId, rootRunId: runId, workflowId, userId, nodes, edges,
      trigger: "manual", executionMode: "manual", initialInput: input,
      scope: request.scope, sourceRevision: workflow.revision, planHash: plan?.planHash,
      workflowVersionId: versionId ?? undefined,
      failurePolicy: plan?.failurePolicy ?? "best-effort", entryActivations: plan?.entryActivations,
      referenceContext: plan?.referenceContext, pinnedResults: plan?.pinnedResults,
      boundaryOutputEdges: plan?.boundaryOutputEdges, allowedExecutableNodeIds: plan?.executableNodeIds,
    });
    type ExistingRun = NonNullable<Awaited<ReturnType<WorkflowRunRepository["findIdempotentRun"]>>>;
    const reuse = async (existing: ExistingRun) => {
      const legacy = existing.request_fingerprint !== fingerprint;
      if (legacy && (plan || existing.request_fingerprint !== requestFingerprint(fields))) {
        throw requestError("idempotency_key_conflict", 409);
      }
      const { id, workflow_version_id: versionId } = existing;
      let status = existing.status;
      if (!plan && (legacy || status === "queued")) {
        const owned = existing.scope_kind === "workflow" && existing.execution_id === null &&
          existing.source_workflow_revision === workflow.revision;
        const graph = owned ? await LiveStrategiesRepository.manualSubmissionGraph(userId, workflowId, id, workflow.revision, versionId)
          .catch(() => null) : null;
        const original = graph && { ...submission(id, versionId), ...graph };
        if (legacy) {
          const evidence = original ? await this.executionQueue.verifyManualSubmission(original) : "unverified";
          if (evidence === "conflict") throw requestError("idempotency_key_conflict", 409);
          if (evidence !== "match") throw Object.assign(requestError("idempotency_key_unverified", 409), {
            details: { run_id: id },
          });
        }
        if (status === "queued" && versionId && owned) {
          const accepted = original && await this.executionQueue.hasQueuedManualJob(original).catch(() => false);
          // The worker may have claimed or completed this run while we inspected BullMQ.
          status = await LiveStrategiesRepository.queuedRunStatus(userId, workflowId, id,
            { versionId, revision: workflow.revision }, { scheduleKey: null }).catch(() => { throw admissionUnconfirmed(id); });
          if (status === "queued" && !accepted) throw admissionUnconfirmed(id);
        } else if (status === "queued") throw admissionUnconfirmed(id);
      }
      if (!plan && !versionId && ["pending", "running", "cancelling"].includes(status)) throw admissionUnconfirmed(id);
      return { run_id: id, status, message: "Existing workflow execution returned" };
    };
    if (request.idempotency_key) {
      const existing = await this.runRepo.findIdempotentRun(workflowId, userId, request.idempotency_key);
      if (existing) return reuse(existing);
    }

    const run = await this.runRepo.createRun(workflowId, userId, nodes, edges, workflow.node_clusters, workflow.revision, {
      scopeKind: request.scope.kind,
      scopeClusterId: plan?.clusterId,
      scopeSnapshot: plan ? {
        title: plan.titleSnapshot,
        memberNodeIds: plan.memberNodeIds,
        planHash: plan.planHash,
        boundaryInputs: plan.entryActivations.flatMap(({ inputs }) =>
          inputs.map(({ edgeId, provenance }) => ({ edgeId, provenance }))),
        boundaryOutputs: plan.boundaryOutputEdges,
      } : {},
      idempotencyKey: request.idempotency_key,
      requestFingerprint: fingerprint,
    });
    const runRecord = run as { id: string; workflow_version_id?: string | null; idempotent_existing?: false }
      | (ExistingRun & { idempotent_existing: true });
    if (runRecord.idempotent_existing) return reuse(runRecord);
    const runId = runRecord.id;
    if (!plan) {
      const versionId = runRecord.workflow_version_id;
      if (!versionId) throw admissionUnconfirmed(runId);
      // The RPC checks the revision under lock but returns only the version ID.
      const status = await LiveStrategiesRepository.queuedRunStatus(userId, workflowId, runId,
        { versionId, revision: workflow.revision }, { scheduleKey: null }).catch(() => { throw admissionUnconfirmed(runId); });
      if (status !== "queued") return { run_id: runId, status, message: "Workflow execution status confirmed" };
    }
    try {
      const receipt = await this.executionQueue.addWorkflowExecution(submission(runId, runRecord.workflow_version_id));
      if (runRecord.workflow_version_id) {
        if (!("runStatus" in receipt)) throw admissionUnconfirmed(runId);
        return { run_id: runId, status: receipt.runStatus,
          message: receipt.runStatus === "queued" ? "Workflow execution queued" : "Workflow execution status confirmed" };
      }
    } catch (error) {
      if (plan) {
        await this.runRepo.markRunFailed(runId, error instanceof Error ? error.message : "Failed to enqueue workflow run");
      }
      throw error;
    }
    return { run_id: runId, status: "queued", message: "Workflow execution queued" };
  }

  async cancelManualRun(userId: string, workflowId: string, runId: string) {
    const run = await this.runRepo.getOwnedRun(userId, workflowId, runId);
    if (["success", "failed", "cancelled"].includes(run.status)) {
      return { run_id: runId, status: run.status, cancelled: run.status === "cancelled" };
    }
    // A queue scan cannot establish that a retired root never dispatched.
    if (!run.workflow_version_id && run.scope_kind === "workflow" && run.scope_snapshot?.executionMode !== "backtest") {
      await this.executionQueue.cancelWorkflowRun(userId, workflowId, runId, true).catch(() => undefined);
      throw Object.assign(createError("Legacy workflow cancellation requires reconciliation", 409), {
        details: { run_id: runId, stage: "cancellation" },
      });
    }
    const hasGraphReference = Boolean(run.scope_snapshot?.liveActivationId ||
      (run.workflow_version_id && run.scope_kind === "workflow" && run.scope_snapshot?.executionMode !== "backtest"));
    if (hasGraphReference && run.status === "queued") {
      if (!run.workflow_version_id) throw requestError("missing_workflow_version", 409);
      const status = await LiveStrategiesRepository.finishUnstartedRun(userId, workflowId, runId, "cancelled", "Run cancelled by user",
        { versionId: run.workflow_version_id, activationId: run.scope_snapshot?.liveActivationId });
      if (status === "cancelled") await this.executionQueue.cancelWorkflowRun(userId, workflowId, runId);
      if (status === "success" || status === "failed" || status === "cancelled") {
        return { run_id: runId, status, cancelled: status === "cancelled" };
      }
    }
    await this.runRepo.requestCancellation(runId);
    const backtestCancellation = new BacktestLifecycleAdapter().cancelRun(runId);
    if (run.scope_snapshot?.directBacktestLease) {
      await backtestCancellation;
      const durable = await this.runRepo.getOwnedRun(userId, workflowId, runId);
      return { run_id: runId, status: durable.status, cancelled: durable.status === "cancelled" };
    }
    if (backtestCancellation) {
      await backtestCancellation;
      if (run.scope_snapshot?.barHistory) {
        const durable = await this.runRepo.getOwnedRun(userId, workflowId, runId);
        if (durable.scope_snapshot?.backtestStarted) {
          return { run_id: runId, status: durable.status, cancelled: durable.status === "cancelled" };
        }
      }
      await this.runRepo.markRunCancelled(runId);
      return { run_id: runId, status: "cancelled", cancelled: true };
    }
    const cancellation = await this.executionQueue.cancelWorkflowRun(userId, workflowId, runId);
    if (!hasGraphReference && cancellation.removedQueued && !cancellation.signalledActive) {
      await this.runRepo.finalizeQueuedCancellation(runId, scopeMemberNodeIds(run.scope_snapshot));
      return { run_id: runId, status: "cancelled", cancelled: true };
    }

    const durable = await this.runRepo.getOwnedRun(userId, workflowId, runId);
    const startedHistory = durable.scope_snapshot?.barHistory && durable.scope_snapshot.backtestStarted;
    if (!hasGraphReference && !cancellation.found && durable.status === "cancelling" && !startedHistory) {
      await this.runRepo.finalizeQueuedCancellation(runId, scopeMemberNodeIds(run.scope_snapshot));
      return { run_id: runId, status: "cancelled", cancelled: true };
    }
    return {
      run_id: runId,
      status: durable.status,
      cancelled: durable.status === "cancelled",
    };
  }
}
