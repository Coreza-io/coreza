import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { createError } from "../middleware/errorHandler";
import { supabase } from "../config/supabase";
import { buildLiveMetrics, liveTradeMetricInput, normalizeLiveEquitySnapshots, LiveTradeAggregate } from "../reporting/liveMetrics";
import { finiteMetrics, reportingPages } from "../reporting/persistence";

import type { WorkflowEdge, WorkflowNode } from "../nodes/types";
import type { Registration } from "../live/history/JournalCatalog";
import type { SourceBinding } from "../live/eventLedger";
import { copySourceBinding, isSourceBinding, protectedHistoryClaimArguments } from "../live/protectedDelivery";
import type { IsolatedRedisOwnershipAuthority } from "../live/redis/redisOwnershipAuthority";
import type { IsolatedOwnershipJournal } from "../live/redis/isolatedOwnershipJournal";
import type { LiveGraphReference } from "../utils/redisRunStorage";
import { classifyTrigger } from "../workflow/triggerClassifier";
import type { OutcomeGraph } from "../live/protectedOutcomeWorkflow";

const db = supabase as any;

export type QueuedRunStatus = "queued" | "running" | "cancelling" | "success" | "failed" | "cancelled";
export type QueuedRunBinding = { versionId: string; activationId?: string; revision?: number };

interface LiveWorkflowSnapshot {
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
  node_clusters: unknown;
  source_workflow_revision: number | null;
}

export class LiveStrategiesRepository {
  private static dirty = new Set<string>();
  private static refreshes = new Map<string, Promise<void>>();

  static markDirty(id: string): void { this.dirty.add(id); }

  static async claimStreaming(userId: string, workflowId: string, executionId: string, revision: number, reporting: boolean, journal?: Registration) {
    if (journal) {
      const a = journal.source.provenance.activation;
      if (!reporting || a.tenantId !== userId || a.workflowId !== workflowId || a.reportingActivationId !== executionId ||
          a.graphRevision !== String(revision)) throw createError("Invalid journal activation", 409);
      for (let attempt = 0; attempt < 2; attempt++) {
        const reply = await Promise.resolve(db.rpc("claim_live_journal", { p_registration: journal })
          .abortSignal(AbortSignal.timeout(8000))).catch(() => null);
        if (reply && !reply.error && isSourceBinding(reply.data)) return reply.data;
      }
      throw createError("Journal claim unconfirmed", 503);
    }
    const claim = (verifyOnly: boolean) => db.rpc("claim_stream_history_activation", {
      p_user_id: userId, p_workflow_id: workflowId, p_execution_id: executionId, p_revision: revision,
      p_reporting: reporting, p_verify_only: verifyOnly,
    });
    const reply = await Promise.resolve(claim(false)).catch(() => null);
    if (reply?.data === true) return;
    if (reply?.error?.code === "40001") throw createError(reply.error.message, 409);
    const verified = await Promise.resolve(claim(true)).catch(() => null);
    if (verified?.data !== true) throw createError("Streaming activation claim could not be confirmed", 503);
  }

  static async finishStreamingStop(userId: string, workflowId: string, executionId: string, graph: string) {
    const reply = await Promise.resolve(db.rpc("finish_stream_history_stop", {
      p_user_id: userId, p_workflow_id: workflowId, p_execution_id: executionId,
    })).catch(() => null);
    if (reply?.data && !reply.error) return reply.data;

    // Only a reporting activation has an independent retirement receipt after the workflow pin clears.
    const { data: receipt, error } = await db.from("live_strategies")
      .select("workflow_version_id,source_workflow_revision")
      .eq("id", executionId).eq("execution_id", executionId).eq("workflow_id", workflowId).eq("user_id", userId)
      .eq("mode", "live").is("protected_live_source", null).eq("stream_history_drained", true).maybeSingle();
    if (!error && receipt && `${receipt.workflow_version_id}:${receipt.source_workflow_revision}` === graph) {
      const current = await db.from("workflows").select("*").eq("id", workflowId).eq("user_id", userId)
        .eq("is_active", false).is("active_execution_id", null).is("active_workflow_version_id", null).maybeSingle();
      if (!current.error && current.data) return current.data;
    }
    throw createError("Streaming stop could not be confirmed. Reconcile the activation before retrying.", 409);
  }

  static async claimQueued(userId: string, workflowId: string, executionId: string, revision: number, reporting: boolean) {
    const claim = (verifyOnly: boolean) => db.rpc("claim_queued_live_activation", {
      p_user_id: userId, p_workflow_id: workflowId, p_execution_id: executionId,
      p_expected_revision: revision, p_reporting: reporting, p_verify_only: verifyOnly,
    });
    const reply = await Promise.resolve(claim(false)).catch(() => null);
    if (reply?.data === true) return;
    if (reply?.error?.code === "40001") throw createError(reply.error.message, 409);
    const verified = await Promise.resolve(claim(true)).catch(() => null);
    if (verified?.data !== true) throw createError("Queued live activation claim could not be confirmed", 503);
  }

  static async transitionUnlinkedQueued(userId: string, workflowId: string, executionId: string,
    action: "start" | "cutoff" | "release", cron: string | null = null) {
    const { data, error } = await db.rpc("transition_unlinked_queued_activation", {
      p_user_id: userId, p_workflow_id: workflowId, p_activation_id: executionId,
      p_action: action, p_schedule_cron: cron,
    });
    if (error) throw error;
    if (!data) throw createError("Queued live activation ownership changed", 409);
    return data;
  }

  static async admitQueuedRun(userId: string, workflowId: string,
    binding: { activationId: string; versionId: string; revision: number }, scheduleKey?: string) {
    const { data, error, status } = await db.rpc("admit_queued_live_run", {
      p_user_id: userId, p_workflow_id: workflowId, p_activation_id: binding.activationId,
      p_version_id: binding.versionId, p_revision: binding.revision, p_schedule_key: scheduleKey ?? null,
    });
    // Only a duplicate or lost transport response may reuse the exact scheduled occurrence.
    if (error && scheduleKey && (status === 0 || error.code === "23505")) {
      const existing = await this.findScheduledRun(userId, workflowId, binding, scheduleKey);
      if (existing) {
        const current = await this.queuedRunStatus(userId, workflowId, existing, binding);
        return { runId: existing, lookupOnly: error.code === "23505" || current !== "queued" };
      }
    }
    if (error) throw error;
    return typeof data === "string" ? { runId: data, lookupOnly: false } : null;
  }

  private static async findScheduledRun(userId: string, workflowId: string,
    binding: { activationId: string; versionId: string; revision: number }, scheduleKey: string) {
    const { data, error } = await db.from("workflow_runs").select("id")
      .eq("workflow_id", workflowId).eq("initiated_by", userId).eq("schedule_key", scheduleKey)
      .eq("scope_snapshot->>liveActivationId", binding.activationId)
      .eq("workflow_version_id", binding.versionId).eq("source_workflow_revision", binding.revision)
      .maybeSingle();
    if (error) throw error;
    return (data?.id as string | undefined) ?? null;
  }

  static async startQueuedRun(userId: string, workflowId: string, runId: string,
    binding: { activationId: string; versionId: string }) {
    const { data, error } = await db.rpc("start_queued_live_run", {
      p_user_id: userId, p_workflow_id: workflowId, p_run_id: runId,
      p_activation_id: binding.activationId, p_version_id: binding.versionId,
    });
    if (error) throw error;
    return data === true;
  }

  static async manualSubmissionGraph(userId: string, workflowId: string, runId: string, revision: number, versionId: string | null) {
    const query = db.from("workflow_runs").select(versionId
      ? "workflow_versions!workflow_runs_workflow_version_id_fkey!inner(nodes,edges,source_workflow_revision,workflow_id)"
      : "nodes,edges")
      .eq("workflow_id", workflowId).eq("initiated_by", userId).eq("id", runId)
      .eq("source_workflow_revision", revision).eq("scope_kind", "workflow").is("execution_id", null)
      .is("scope_snapshot->>liveActivationId", null).is("scope_snapshot->>executionMode", null);
    const { data, error } = await (versionId ? query.eq("workflow_version_id", versionId) : query.is("workflow_version_id", null))
      .abortSignal(AbortSignal.timeout(5000)).maybeSingle();
    const graph = versionId ? data?.workflow_versions : data;
    if (error || !Array.isArray(graph?.nodes) || !Array.isArray(graph?.edges) ||
        (versionId && (graph.workflow_id !== workflowId || graph.source_workflow_revision !== revision))) return null;
    return { nodes: graph.nodes, edges: graph.edges };
  }

  static async queuedRunStatus(userId: string, workflowId: string, runId: string, binding: QueuedRunBinding,
    expected?: { reportingExecutionId?: string; scheduleKey?: string | null }): Promise<QueuedRunStatus> {
    let query = db.from("workflow_runs").select("status,completed_at")
      .eq("id", runId).eq("initiated_by", userId).eq("workflow_id", workflowId)
      .eq("workflow_version_id", binding.versionId).eq("scope_kind", "workflow")
      .is("scope_snapshot->>executionMode", null);
    query = binding.activationId ? query.eq("scope_snapshot->>liveActivationId", binding.activationId)
      : query.is("scope_snapshot->>liveActivationId", null).is("execution_id", null);
    if (binding.revision !== undefined) query = query.eq("source_workflow_revision", binding.revision);
    if (expected) {
      query = expected.reportingExecutionId ? query.eq("execution_id", expected.reportingExecutionId) : query.is("execution_id", null);
      query = expected.scheduleKey === undefined ? query.not("schedule_key", "is", null)
        : expected.scheduleKey === null ? query.is("schedule_key", null) : query.eq("schedule_key", expected.scheduleKey);
    }
    const { data, error } = await query.abortSignal(AbortSignal.timeout(5000)).maybeSingle();
    if (!error && data && (["queued", "running", "cancelling"].includes(data.status) ||
        (data.completed_at && ["success", "failed", "cancelled"].includes(data.status)))) return data.status;
    throw createError("Workflow run requires reconciliation", 503);
  }

  static async finishUnstartedRun(userId: string, workflowId: string, runId: string, status: "failed" | "cancelled",
    message: string, binding: QueuedRunBinding): Promise<QueuedRunStatus> {
    if (!binding.versionId) throw createError("Missing queued run version", 409);
    const write = db.from("workflow_runs")
      .update({ status, completed_at: new Date().toISOString(), error_message: message })
      .eq("id", runId).eq("initiated_by", userId).eq("workflow_id", workflowId)
      .eq("workflow_version_id", binding.versionId).eq("scope_kind", "workflow").eq("status", "queued")
      .is("scope_snapshot->>executionMode", null);
    if (binding.revision !== undefined) write.eq("source_workflow_revision", binding.revision);
    const scoped = binding.activationId ? write.eq("scope_snapshot->>liveActivationId", binding.activationId)
      : write.is("scope_snapshot->>liveActivationId", null).is("execution_id", null);
    const reply = await Promise.resolve(scoped.select("id,status,scope_snapshot").maybeSingle()).catch(() => null);
    if (!reply?.error && reply?.data?.id === runId && reply.data.status === status) return status;
    const current = await this.queuedRunStatus(userId, workflowId, runId, binding);
    if (current === "queued") throw createError("Queued run update requires reconciliation", 503);
    return current;
  }

  static async finishQueuedRun(userId: string, workflowId: string, runId: string,
    binding: { versionId: string; activationId?: string; revision: number; reportingExecutionId?: string },
    status: "success" | "failed" | "cancelled", result: unknown, message?: string) {
    // Write and reconcile against the same identity that authorized dispatch.
    const bound = (query: ReturnType<typeof db.from>) => {
      const run = query.eq("id", runId).eq("initiated_by", userId).eq("workflow_id", workflowId)
        .eq("workflow_version_id", binding.versionId).eq("source_workflow_revision", binding.revision)
        .eq("scope_kind", "workflow").is("scope_snapshot->>executionMode", null);
      if (binding.reportingExecutionId) run.eq("execution_id", binding.reportingExecutionId);
      else run.is("execution_id", null);
      return binding.activationId ? run.eq("scope_snapshot->>liveActivationId", binding.activationId)
        : run.is("scope_snapshot->>liveActivationId", null);
    };
    const now = new Date().toISOString();
    for (const from of ["running", "cancelling"] as const) {
      const cancelling = from === "cancelling";
      const confirmedStatus = cancelling ? "cancelled" : status;
      const outcome = {
        status: confirmedStatus, completed_at: now, result,
        error_message: cancelling ? "Run cancelled" : message ?? null,
        ...(cancelling ? { cancel_acknowledged_at: now } : {}),
      };
      const scoped = bound(db.from("workflow_runs").update(outcome)).eq("status", from);
      const reply = await Promise.resolve(scoped.select("id,status,scope_snapshot").maybeSingle()).catch(() => null);
      if (reply?.data?.id === runId && reply.data.status === confirmedStatus && !reply.error) return confirmedStatus;
      if (reply && !reply.error && !reply.data) continue;

      // A transport failure can follow a commit. Verify the original result without dispatching again.
      const { data, error } = await bound(db.from("workflow_runs")
        .select("result,error_message,cancel_acknowledged_at"))
        .eq("status", outcome.status).eq("completed_at", now).maybeSingle();
      // Cancellation may have won before the running update whose reply was lost.
      // The second update still requires this exact run to be in cancelling state.
      if (!error && !data && !cancelling) continue;
      if (!error && data
          && (cancelling ? Date.parse(data.cancel_acknowledged_at) === Date.parse(now) : data.cancel_acknowledged_at == null)
          && data.error_message === outcome.error_message && isDeepStrictEqual(data.result, JSON.parse(JSON.stringify(result)))) return confirmedStatus;
      throw new Error("Versioned run terminal write requires reconciliation");
    }
    throw new Error("Versioned run terminal state could not be confirmed");
  }

  /** Inactive startup. An exact registered C source and its independent journal precede SQL. */
  static async claimProtected(journal: IsolatedOwnershipJournal, source: SourceBinding, signal: AbortSignal, verifyOnly = false):
    Promise<"confirmed" | "absent" | "ineligible" | "conflict" | "unconfirmed"> {
    const scope = isSourceBinding(source) ? journal.lookup(source) : undefined;
    if (!scope || scope.admission?.kind !== "ordered_synthetic_v2") return "ineligible";
    const args = protectedHistoryClaimArguments(scope.evidence.source);
    const evidence = Buffer.from(JSON.stringify(args));
    try {
      const requestSignal = () => AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
      signal.throwIfAborted();
      const readiness = await supabase.rpc("protected_live_retirement_ready").abortSignal(requestSignal());
      signal.throwIfAborted();
      if (readiness.error || readiness.data !== true) return "ineligible";
      const current = await journal.status(scope, "reporting");
      signal.throwIfAborted();
      if (verifyOnly && current.kind === "fresh") return "unconfirmed";
      const attempt = current.kind === "fresh" ? await journal.reserve(scope, evidence, "reporting") : current.attempt;
      if (!attempt || attempt.bootstrapSha256 !== createHash("sha256").update(evidence).digest("hex")) return "unconfirmed";
      const claim = async (verifyOnly: boolean) => {
        signal.throwIfAborted();
        try {
          const result = await supabase.rpc("claim_protected_reporting_activation", { ...args, p_verify_only: verifyOnly })
            .abortSignal(requestSignal());
          return result.error ? null : result.data;
        } catch { return null; }
      };
      let reply = await claim(true);
      // Only an unfinished exact enrollment can retry after authoritative absence.
      // A confirmed claim that disappeared is a continuity failure.
      if (reply === "absent" && !verifyOnly && current.kind !== "known") reply = await claim(false) ?? await claim(true);
      signal.throwIfAborted();
      if (reply === "absent" && verifyOnly && current.kind === "attempted") return "absent";
      if (reply === "conflict") return "conflict";
      if (reply === "ineligible") return "ineligible";
      if (reply !== "claimed" && reply !== "verified") return "unconfirmed";
      if (current.kind !== "known") await journal.confirm(scope, attempt, "reporting");
      return "confirmed";
    } catch { return "unconfirmed"; }
  }

  static async retireProtected(authority: IsolatedRedisOwnershipAuthority, source: SourceBinding, signal?: AbortSignal):
    Promise<"confirmed" | "unconfirmed" | "conflict" | "ineligible"> {
    if (!isSourceBinding(source)) return "ineligible";
    if (signal?.aborted) return "unconfirmed";
    const binding = copySourceBinding(source);
    const { confirmIsolatedTerminal } = await import("../live/redis/redisOwnershipAuthority");
    if (signal?.aborted) return "unconfirmed";
    const close = () => authority.close();
    signal?.addEventListener("abort", close, { once: true });
    let proof;
    try {
      proof = await confirmIsolatedTerminal(authority, binding);
    } finally {
      signal?.removeEventListener("abort", close);
    }
    if (!proof || signal?.aborted) return "unconfirmed";
    const args = { ...protectedHistoryClaimArguments(binding), p_terminal_digest: proof.digest, p_status: proof.status };
    const request = async (verifyOnly: boolean) => {
      if (signal?.aborted) return null;
      const timeout = AbortSignal.timeout(5_000);
      try {
        const { data, error } = await supabase.rpc("retire_protected_live_activation", { ...args, p_verify_only: verifyOnly })
          .abortSignal(signal ? AbortSignal.any([signal, timeout]) : timeout);
        return error || signal?.aborted ? null : data;
      } catch { return null; }
    };
    let result = await request(true);
    if (result === "absent") {
      // The transaction accepts only this immutable proof and matching active link.
      const mutation = await request(false);
      if (mutation === "conflict" || mutation === "ineligible") return mutation;
      result = await request(true);
    }
    return result === "verified" ? "confirmed" : result === "conflict" || result === "ineligible" ? result : "unconfirmed";
  }

  /** Read the immutable pinned snapshot once for independent capability validation. */
  static async readOutcomeGraph(source: SourceBinding, requireClaim = true, signal?: AbortSignal): Promise<OutcomeGraph | null> {
    const args = protectedHistoryClaimArguments(source);
    const claimed = () => db.from("live_strategies")
      .select("workflow_versions!live_strategies_workflow_version_id_fkey(nodes,edges,node_clusters,source_workflow_revision)")
      .eq("id", args.p_activation_id).eq("execution_id", args.p_activation_id).eq("mode", "live")
      .eq("user_id", args.p_user_id).eq("workflow_id", args.p_workflow_id).eq("workflow_version_id", args.p_version_id)
      .eq("protected_live_source", args.p_source_digest).is("history_cleared_at", null)
      .in("status", ["pending", "running"]).eq("workflow_versions.workflow_id", args.p_workflow_id);
    const pinned = () => db.from("workflow_versions")
      .select("nodes,edges,node_clusters,source_workflow_revision,workflows!workflow_versions_workflow_id_fkey!inner(user_id)")
      .eq("id", args.p_version_id).eq("workflow_id", args.p_workflow_id).eq("workflows.user_id", args.p_user_id);
    const timeout = AbortSignal.timeout(5_000);
    signal?.throwIfAborted();
    const { data, error } = await (requireClaim ? claimed() : pinned())
      .abortSignal(signal ? AbortSignal.any([signal, timeout]) : timeout).maybeSingle();
    if (error) throw error;
    const graph = (requireClaim ? data?.workflow_versions : data) as LiveWorkflowSnapshot | null | undefined;
    if (!graph || graph.source_workflow_revision !== args.p_expected_revision || !Array.isArray(graph.nodes) ||
        !Array.isArray(graph.edges) || !Array.isArray(graph.node_clusters)) return null;
    return { nodes: graph.nodes, edges: graph.edges, nodeClusters: graph.node_clusters };
  }

  static async ordinaryJournalGeneration(userId: string, workflowId: string, activation: string): Promise<string | undefined> {
    const { data, error } = await db.from("live_strategies")
      .select("generation:metrics_context->>journalGeneration")
      .eq("id", activation).eq("execution_id", activation).eq("user_id", userId).eq("workflow_id", workflowId)
      .eq("mode", "live").is("protected_live_source", null)
      .eq("metrics_context->>ordinaryJournal", "true").maybeSingle();
    if (error) throw error;
    return typeof data?.generation === "string" ? data.generation : undefined;
  }

  static async getSnapshot(userId: string, workflowId: string, executionId: string): Promise<LiveWorkflowSnapshot | null> {
    return (await this.readSnapshot(userId, workflowId, executionId, false)).snapshot;
  }

  static async resolveStreamingActivation(userId: string, workflowId: string, requestedId?: string) {
    const { data, error } = await supabase.from("workflows").select("active_execution_id,active_workflow_version_id")
      .eq("id", workflowId).eq("user_id", userId).single();
    if (error) throw error;
    const { workflow, binding, reportingExecutionId } = await this.getExecutionGraph(userId, workflowId, data);
    if (!binding || binding.activationId !== requestedId || !("nodes" in workflow) || !("edges" in workflow) ||
        !Array.isArray(workflow.nodes) || !Array.isArray(workflow.edges) ||
        !workflow.nodes.some((node: WorkflowNode) => classifyTrigger(node) === "streaming")) {
      throw createError("Streaming activation requires its pinned workflow version", 409);
    }
    return { executionId: binding.activationId, nodes: workflow.nodes, edges: workflow.edges, reporting: Boolean(reportingExecutionId),
      reference: { workflow_version_id: binding.versionId, source_workflow_revision: String(binding.revision) } };
  }

  private static async readSnapshot(userId: string, workflowId: string, executionId: string, legacy: boolean):
    Promise<{ snapshot: LiveWorkflowSnapshot | null; reportingExecutionId?: string; reference?: LiveGraphReference }> {
    const lookup = db.from("live_strategies")
      .select("user_id,workflow_id,execution_id,workflow_version_id,source_workflow_revision,protected_live_source,history_cleared_at,execution_mode:metrics_context->>executionMode,journal:metrics_context->>journalGeneration,ordinary_journal:metrics_context->>ordinaryJournal,workflow_versions!live_strategies_workflow_version_id_fkey(nodes,edges,node_clusters,source_workflow_revision)")
      .eq("id", executionId).eq("mode", "live").eq("workflow_versions.workflow_id", workflowId);
    // Execution routing needs to distinguish an unlinked legacy activation from a row owned by another scope.
    const query = legacy ? lookup : lookup.eq("user_id", userId).eq("workflow_id", workflowId);
    const { data, error } = await query.maybeSingle();
    if (error) throw error;
    if (!data) return { snapshot: null };
    if (legacy) {
      if (data.user_id !== userId || data.workflow_id !== workflowId || (data.workflow_version_id && !data.workflow_versions)) {
        throw createError("Live activation binding could not be verified", 409);
      }
      if (data.journal && data.ordinary_journal !== "true") {
        throw createError("Journal activation requires its isolated owner", 409);
      }
      if (data.execution_mode === "protected" || data.protected_live_source != null) throw createError("Protected activation requires isolated execution", 409);
    }
    const graph = data.workflow_versions;
    const valid = data.user_id === userId && data.history_cleared_at == null &&
      data.workflow_id === workflowId && data.execution_id === executionId && data.workflow_version_id &&
      graph && Array.isArray(graph.nodes) && Array.isArray(graph.edges) && Array.isArray(graph.node_clusters) &&
      Number.isSafeInteger(data.source_workflow_revision) && data.source_workflow_revision >= 0 &&
      data.source_workflow_revision === graph.source_workflow_revision && data.protected_live_source == null;
    const reference: LiveGraphReference | undefined = valid ? Object.freeze({
      workflow_version_id: data.workflow_version_id, source_workflow_revision: String(data.source_workflow_revision),
    }) : undefined;
    return { snapshot: graph ?? null, reportingExecutionId: executionId, reference };
  }

  static async getExecutionGraph<T extends {
    active_execution_id?: string | null; active_workflow_version_id?: string | null; revision?: number | null; nodes?: unknown;
  }>(userId: string, workflowId: string, current: T) {
    const activationId = current.active_execution_id ?? undefined;
    const versionId = current.active_workflow_version_id;
    if (versionId) {
      const { data, error } = await db.from("workflow_versions")
        .select("nodes,edges,node_clusters,source_workflow_revision,workflows!workflow_versions_workflow_id_fkey!inner(user_id)")
        .eq("id", versionId).eq("workflow_id", workflowId).eq("workflows.user_id", userId).maybeSingle();
      if (error) throw error;
      if (!activationId || !data || !Array.isArray(data.nodes) || !Array.isArray(data.edges) ||
          !Array.isArray(data.node_clusters) || !Number.isSafeInteger(data.source_workflow_revision) ||
          data.source_workflow_revision < 0) {
        throw createError("Live graph reference binding could not be verified", 409);
      }
      return {
        workflow: { ...current, nodes: data.nodes, edges: data.edges, node_clusters: data.node_clusters, revision: data.source_workflow_revision },
        binding: { activationId, versionId, revision: data.source_workflow_revision },
        reportingExecutionId: undefined,
      };
    }
    const activation = activationId ? await this.readSnapshot(userId, workflowId, activationId, true) : null;
    const snapshot = activation?.snapshot;
    const workflow = snapshot ? {
      ...current, nodes: snapshot.nodes, edges: snapshot.edges, node_clusters: snapshot.node_clusters,
      revision: snapshot.source_workflow_revision,
    } : current;
    return {
      workflow, reportingExecutionId: activation?.reportingExecutionId,
      binding: activationId && activation?.reference ? {
        activationId, versionId: activation.reference.workflow_version_id, revision: Number(activation.reference.source_workflow_revision),
      } : undefined,
    };
  }

  // Derive the retained ordinary streaming activation from its immutable graph.
  // Match the SQL lifecycle guard; no new activation storage discriminator.
  private static retainedStreamGraphs(userId: string, workflowId: string) {
    return db.from("live_strategies")
      .select("id,execution_id,workflow_version_id,source_workflow_revision,workflow_versions!live_strategies_workflow_version_id_fkey!inner(source_workflow_revision)")
      .eq("user_id", userId).eq("workflow_id", workflowId).eq("mode", "live")
      .is("protected_live_source", null).is("history_cleared_at", null).eq("stream_history_drained", false)
      .eq("workflow_versions.workflow_id", workflowId)
      .contains("workflow_versions.nodes", JSON.stringify([{ node_type: "trigger", executionMode: "streaming" }]));
  }

  static async hasRetainedStreamGraph(userId: string, workflowId: string, executionId?: string): Promise<boolean> {
    let query = this.retainedStreamGraphs(userId, workflowId);
    if (executionId) query = query.eq("id", executionId);
    const { data, error } = await query.limit(1);
    if (error) throw error;
    return Boolean(data?.length);
  }

  static async retainedStreamBinding(userId: string, workflowId: string) {
    const { data, error } = await this.retainedStreamGraphs(userId, workflowId).limit(2);
    if (error || !data) throw error ?? new Error("Retained streaming history unavailable");
    if (!data.length) return { state: "absent" } as const;
    const row = data[0];
    if (data.length !== 1 || row.id !== row.execution_id || !row.workflow_version_id ||
        !Number.isSafeInteger(row.source_workflow_revision) || row.source_workflow_revision < 0 ||
        row.source_workflow_revision !== row.workflow_versions?.source_workflow_revision) {
      return { state: "unavailable" } as const;
    }
    return { state: "bound", binding: {
      activationId: row.id, versionId: row.workflow_version_id, revision: row.source_workflow_revision,
    } } as const;
  }

  static async isStreamingActivationDrained(userId: string, workflowId: string, executionId: string): Promise<boolean> {
    const { data, error } = await db.from("live_strategies").select("id")
      .eq("id", executionId).eq("execution_id", executionId).eq("workflow_id", workflowId).eq("user_id", userId)
      .eq("mode", "live").is("protected_live_source", null).eq("stream_history_drained", true).maybeSingle();
    if (error) throw error;
    return Boolean(data);
  }

  static async status(id: string): Promise<string | null> {
    const { data, error } = await db.from("live_strategies").select("status").eq("id", id).eq("mode", "live").maybeSingle();
    if (error) throw error;
    return data?.status ?? null;
  }

  static async completeStart(userId: string, workflowId: string, executionId: string, cron: string | null): Promise<any> {
    const { data, error } = await db.rpc("complete_reporting_activation", {
      p_user_id: userId, p_workflow_id: workflowId, p_execution_id: executionId, p_schedule_cron: cron,
    });
    if (error) throw new Error(error.message);
    this.markDirty(executionId);
    return data;
  }

  static async recordBaseline(userId: string, workflowId: string, executionId: string, capital: number, source: { broker: string; credential_id: string; base_currency: string }): Promise<void> {
    if (!Number.isFinite(capital) || capital <= 0) return;
    const { error } = await db.rpc("record_reporting_baseline", {
      p_user_id: userId, p_workflow_id: workflowId, p_execution_id: executionId, p_capital: capital, p_source: source,
    });
    if (error) throw error;
  }

  static async claimStop(userId: string, workflowId: string, executionId: string, token: string): Promise<boolean> {
    const { data, error } = await db.rpc("claim_reporting_stop", {
      p_user_id: userId, p_workflow_id: workflowId, p_execution_id: executionId, p_token: token,
    });
    if (error) throw createError(error.message, 409);
    return data === true;
  }

  static async releaseStop(userId: string, workflowId: string, executionId: string, token: string): Promise<void> {
    const { error } = await db.rpc("release_reporting_stop", {
      p_user_id: userId, p_workflow_id: workflowId, p_execution_id: executionId, p_token: token,
    });
    if (error) throw error;
  }

  static async setStatus(id: string, userId: string, workflowId: string, status: "running" | "completed" | "cancelled" | "failed", errorMessage?: string): Promise<void> {
    const { data, error } = await db.from("live_strategies").update({
      status, updated_at: new Date().toISOString(),
      ...(status !== "running" ? { completed_at: new Date().toISOString() } : {}),
      ...(errorMessage ? { error_message: errorMessage } : {}),
    }).eq("id", id).eq("user_id", userId).eq("workflow_id", workflowId).eq("mode", "live")
      .in("status", status === "running" ? ["pending"] : ["pending", "running"]).select("id").maybeSingle();
    if (error) throw error;
    if (data) this.markDirty(id);
  }

  static async recoverPending(): Promise<void> {
    const rows = await reportingPages(() => db.from("live_strategies").select("id")
      .eq("mode", "live").or("metrics_updated_at.is.null,metrics_context->>finalization_pending.eq.true,metrics_context->>refresh_pending.eq.true").order("id"));
    rows.forEach(row => this.markDirty(row.id));
  }

  static async refreshDirty(): Promise<void> {
    for (const id of [...this.dirty]) {
      this.dirty.delete(id);
      try { await this.refresh(id); }
      catch (error) { this.dirty.add(id); throw error; }
    }
  }

  static async refresh(id: string, full = false): Promise<void> {
    // Serialize per activation so an older refresh cannot overwrite final metrics.
    const previous = this.refreshes.get(id) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(() => this.refreshMetrics(id, full));
    this.refreshes.set(id, current);
    try { await current; }
    finally { if (this.refreshes.get(id) === current) this.refreshes.delete(id); }
  }

  private static async refreshMetrics(id: string, full: boolean): Promise<void> {
    const { data: header, error } = await db.from("live_strategies").select("*").eq("id", id).eq("mode", "live").maybeSingle();
    if (error) throw error;
    if (!header) return;
    full ||= !["pending", "running"].includes(header.status);
    const base = () => db.from("portfolio").select("*").eq("live_strategy_id", id);
    const selectedSource = header.metrics_context?.snapshot_source;
    const selected = selectedSource ? base().eq("broker", selectedSource.broker).eq("credential_id", selectedSource.credential_id)
      [selectedSource.base_currency == null ? "is" : "eq"]("base_currency", selectedSource.base_currency) : base();
    const { data: first, error: firstError } = await selected.order("snapshot_at").order("id").limit(1).maybeSingle();
    if (firstError) throw firstError;
    let snapshots: any[] = [];
    if (first) {
      const series = () => base().eq("broker", first.broker).eq("credential_id", first.credential_id)
        [first.base_currency == null ? "is" : "eq"]("base_currency", first.base_currency);
      if (full) snapshots = await reportingPages(() => series().order("snapshot_at").order("id"));
      else {
        const { data: last, error: lastError } = await series().order("snapshot_at", { ascending: false }).order("id", { ascending: false }).limit(1).single();
        if (lastError) throw lastError;
        snapshots = first.id === last.id ? [first] : [first, last];
      }
    }
    let trades: any[] = [];
    let aggregate: LiveTradeAggregate | undefined;
    if (full) trades = await reportingPages(() => db.from("trades").select("*").eq("live_strategy_id", id).order("exitTime").order("id"));
    else {
      const { data, error: aggregateError } = await db.rpc("reporting_trade_aggregate", { p_live_strategy_id: id });
      if (aggregateError) throw aggregateError;
      aggregate = data;
    }
    const summary = header.initial_capital == null ? undefined : { initial_capital: Number(header.initial_capital) };
    const metrics = finiteMetrics(buildLiveMetrics(summary, trades.map(liveTradeMetricInput), snapshots, aggregate));
    // Compact refreshes must not estimate risk from only the first/last samples.
    if (!full) for (const key of ["max_drawdown", "annualized_return", "sharpe_ratio", "sortino_ratio", "calmar_ratio"]) delete metrics[key];
    const normalization = normalizeLiveEquitySnapshots(snapshots, summary);
    const revision = header.metrics_context?.data_revision;
    const update = db.from("live_strategies").update({
      ...metrics, base_currency: first?.base_currency ?? header.base_currency,
      metrics_updated_at: new Date().toISOString(),
      metrics_context: { ...header.metrics_context,
        refresh_pending: false,
        ...(full ? { finalization_pending: false } : {}),
        initial_capital: header.initial_capital != null ? "recorded" : normalization.initialCapital == null ? "unavailable" : "inferred",
        ...(first ? { snapshot_source: { broker: first.broker, credential_id: first.credential_id, base_currency: first.base_currency } } : {}),
      },
    }).eq("id", id).eq("mode", "live").eq("status", header.status);
    const { data: updated, error: updateError } = await (revision == null
      ? update.is("metrics_context->>data_revision", null)
      : update.eq("metrics_context->>data_revision", String(revision)))
      .select("id").maybeSingle();
    if (!updated && !updateError) { this.markDirty(id); return; }
    if (updateError) throw updateError;
  }
}
