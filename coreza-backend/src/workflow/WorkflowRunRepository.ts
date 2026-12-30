import { archiveExportPage, exportState, journalDetail, recentDashboard } from "../live/history/JournalReads";
import { catalog, resolveJournal } from "../live/history/JournalCatalog";
import { inspectOrdinaryJournalCheckpoint, journalPending } from "../live/history/LiveJournal";
import { journalHistoryStatus, invalidateJournalReadCache } from "../backtest/session/history/HistoryReadService";
import type { ArchiveActivation } from "../backtest/session/history/HistoryArchiveWorker";
import { journalDb } from "../backtest/session/history/JournalDatabase";
import { LiveStrategiesRepository } from "../repositories/LiveStrategiesRepository";
import { serializeWorkflowRunResult } from "../utils/workflowRunResultContract";
import { supabase } from "../config/supabase";
import logger from "../utils/logger";
import { createError } from "../middleware/errorHandler";
import { WorkflowEdge, WorkflowNode } from "../nodes/types";
import type { WorkflowExecutionResult } from "../engine/types";
import { deriveEventIdentity, hasExactFields, parseRedisEntryId } from "../live/eventIdentity";
import type { DeliveryLocator } from "../live/eventLedger";
import { copySourceBinding, isSourceBinding, protectedHistorySourceDigest, sameSourceBinding } from "../live/protectedDelivery";
import { readProtectedJson } from "../live/protectedJson";
import { readVerifiedInlineArtifact } from "../live/redis/inlineRecords";
import { encodeRecord } from "../live/redis/recordBytes";
import type { IsolatedRedisOwnershipAuthority } from "../live/redis/redisOwnershipAuthority";
import { z } from "zod";
import type { Database } from "../types/supabase";

type WorkflowRunRow = Omit<Database["public"]["Tables"]["workflow_runs"]["Row"], "lease_owner_hash" | "lease_expires_at">;
const RUN_HISTORY_COLUMNS = "id,workflow_id,initiated_by,status,started_at,completed_at,error_message,result,execution_id,schedule_key,nodes,edges,node_clusters,workflow_version_id,source_workflow_revision,scope_kind,scope_cluster_id,scope_snapshot,idempotency_key,request_fingerprint,cancel_requested_at,cancel_acknowledged_at,node_count,edge_count,variable_revision,protected_live_publication";
export type IdempotentRun = Pick<WorkflowRunRow, "id" | "status" | "request_fingerprint" |
  "workflow_version_id" | "source_workflow_revision" | "scope_kind" | "execution_id">;

type CreateRunResult =
  | (IdempotentRun & { idempotent_existing: true })
  | (Pick<IdempotentRun, "id" | "workflow_version_id"> & { idempotent_existing: false });

const runReceipt = z.object({
  id: z.string().uuid(),
  status: z.enum(["pending", "queued", "running", "cancelling", "success", "failed", "cancelled", "interrupted"]),
  request_fingerprint: z.string().nullable(),
  workflow_version_id: z.string().uuid().nullable(),
});
const idempotentRun = runReceipt.extend({
  source_workflow_revision: z.number().int().nonnegative().safe().nullable(),
  scope_kind: z.enum(["workflow", "cluster"]),
  execution_id: z.string().uuid().nullable(),
});

function unconfirmedReceipt(data: unknown) {
  const known = runReceipt.pick({ id: true }).safeParse(data);
  return Object.assign(createError("Workflow admission requires reconciliation", 503), {
    code: "workflow_admission_unconfirmed",
    details: { stage: "admission", run_id: known.success ? known.data.id : undefined },
  });
}

const BACKTEST_PARENT = "scope_snapshot->>backtestParentRunId";
const WITHOUT_STARTED_BAR_HISTORY = "scope_snapshot->>barHistory.is.null,scope_snapshot->>barHistory.neq.true,scope_snapshot->>backtestStarted.is.null,scope_snapshot->>backtestStarted.neq.true";
const HISTORY_DELETE_BATCH_SIZE = 50;
const HISTORY_RETENTION_MS = 24 * 60 * 60 * 1000;
const PROTECTED_FULL_VERSION = "live-full/v1";
const MAX_PROTECTED_FULL_BYTES = 128 * 1024;
const PROTECTED_FULL_FIELDS = ["version", "tenantId", "workflowId", "activationId", "workflowVersionId",
  "sourceDigest", "entryId", "eventId", "runId", "status", "startedAt", "completedAt", "result", "errorMessage",
  "variableRevision", "nodes", "edges", "nodeClusters"] as const;

type ProtectedPublication = "verified" | "absent" | "conflict" | "ineligible" | "unconfirmed";

export class WorkflowRunRepository {
  /** Reads committed evidence before SQL. Publication does not mutate the Redis ledger. */
  async publishProtectedLiveHistory(authority: IsolatedRedisOwnershipAuthority, delivery: DeliveryLocator,
    mode: "publish" | "verify" = "publish", signal?: AbortSignal): Promise<ProtectedPublication> {
    if (signal?.aborted) return "unconfirmed";
    const entryId = parseRedisEntryId(delivery.entryId);
    if (!entryId || !isSourceBinding(delivery.source)) return "ineligible";
    const source = copySourceBinding(delivery.source);
    const sourceDigest = protectedHistorySourceDigest(source);
    const { provenance } = source;
    const { tenantId, workflowId, reportingActivationId, workflowVersionId } = provenance.activation;
    const { eventId, runId } = deriveEventIdentity(provenance, entryId);
    let record;
    try {
      const { readIsolatedCommittedDelivery } = await import("../live/redis/redisOwnershipAuthority");
      if (signal?.aborted) return "unconfirmed";
      record = await readIsolatedCommittedDelivery(authority, { source, entryId });
    } catch { return "unconfirmed"; }
    const obligation = record?.outcome.fullHistory;
    if (!record || obligation?.kind !== "pending") return "ineligible";
    if (record.claim.delivery.entryId !== entryId || !sameSourceBinding(record.claim.delivery.source, source) ||
        record.claim.identity.eventId !== eventId || record.claim.identity.runId !== runId) return "conflict";
    const artifact = readVerifiedInlineArtifact(obligation.payload, PROTECTED_FULL_VERSION, MAX_PROTECTED_FULL_BYTES);
    const history = obligation.history;
    if (!artifact || history.version !== PROTECTED_FULL_VERSION || history.digest !== artifact.artifact.digest ||
        history.tenantId !== tenantId || history.runId !== runId) return "conflict";
    const full = readProtectedJson(artifact.bytes, { maxBytes: MAX_PROTECTED_FULL_BYTES });
    const content = full?.value;
    if (!full || !hasExactFields(content, PROTECTED_FULL_FIELDS) || !encodeRecord(content).equals(full.bytes) ||
        content.version !== PROTECTED_FULL_VERSION || content.tenantId !== tenantId || content.workflowId !== workflowId ||
        content.activationId !== reportingActivationId || content.workflowVersionId !== workflowVersionId ||
        content.sourceDigest !== sourceDigest || content.entryId !== entryId || content.eventId !== eventId ||
        content.runId !== runId || content.status !== (record.outcome.status === "succeeded" ? "success" : "failed") ||
        content.variableRevision !== record.outcome.checkpoint.variableRevision) return "conflict";
    const args = {
      p_user_id: tenantId, p_workflow_id: workflowId, p_activation_id: reportingActivationId,
      p_version_id: workflowVersionId, p_source_digest: sourceDigest, p_run_id: runId, p_event_id: eventId,
      p_digest: history.digest, p_full: full.bytes.toString("utf8"),
    };
    // Recovery can compare the exact existing row without issuing an insert.
    for (const verifyOnly of mode === "verify" ? [true] : [false, true]) {
      if (signal?.aborted) return "unconfirmed";
      const timeout = AbortSignal.timeout(5_000);
      try {
        const rpc = process.env.LIVE_PROTECTED_SQL_GRAPH_REFERENCES === "true"
          ? "publish_protected_live_history_reference" : "publish_protected_live_history";
        const { data, error } = await supabase.rpc(rpc, { ...args, p_verify_only: verifyOnly })
          .abortSignal(signal ? AbortSignal.any([signal, timeout]) : timeout);
        if (signal?.aborted) return "unconfirmed";
        if (error) continue;
        if (data === "verified" || data === "conflict" || data === "ineligible") return data;
        if (data === "absent" && verifyOnly) return mode === "verify" ? "absent" : "unconfirmed";
      } catch {
        // Unavailable or ambiguous SQL responses leave the Redis obligation pending.
      }
    }
    return "unconfirmed";
  }

  async finishDirectBacktest(
    owner: Omit<Database["public"]["Functions"]["finish_direct_backtest"]["Args"], "p_status" | "p_message" | "p_result">,
    status: "success" | "failed",
    message: string | null,
    result?: WorkflowExecutionResult,
    journal?: ArchiveActivation,
  ): Promise<"success" | "failed" | "cancelled"> {
    const args = {
      ...owner, p_status: status, p_message: message,
      p_result: result ? serializeWorkflowRunResult(result) : null,
    };
    for (let attempt = 1; attempt <= 3; attempt++) {
      const request = journal
        ? journalDb.rpc("finish_direct_backtest_journal", {
          ...args, p_generation: journal.binding.generation, p_seal: journal.seal ?? null, p_source_events: journal.sourceEvents,
        })
        : journalDb.rpc("finish_direct_backtest", args);
      const { data, error } = await request.abortSignal(AbortSignal.timeout(5_000));
      if (data === "success" || data === "failed" || data === "cancelled") return data;
      if (!error) {
        logger.warn({ runId: owner.p_run_id }, "Direct backtest no longer owns terminalization");
        throw createError("Backtest activation ownership was lost", 409);
      }
      logger.warn({ runId: owner.p_run_id, attempt, code: error.code }, "Direct backtest terminalization is unconfirmed");
    }
    throw createError("Backtest terminal status could not be confirmed", 503);
  }

  async createRun(
    workflowId: string,
    userId: string,
    nodes: WorkflowNode[],
    edges: WorkflowEdge[],
    nodeClusters: unknown = [],
    sourceWorkflowRevision?: number,
    scope: {
      scopeKind: "workflow" | "cluster";
      scopeClusterId?: string;
      scopeSnapshot: Record<string, unknown>;
      idempotencyKey?: string;
      requestFingerprint?: string;
    } = { scopeKind: "workflow", scopeSnapshot: {} },
  ): Promise<CreateRunResult> {
    if (scope.scopeKind !== "cluster" && (scope.scopeKind !== "workflow" || !Number.isSafeInteger(sourceWorkflowRevision))) {
      throw createError("Full workflow admission requires the saved revision", 409);
    }
    const { data, error } = scope.scopeKind === "workflow"
      ? await (supabase as any).rpc("create_workflow_reference_run", {
          p_user_id: userId,
          p_workflow_id: workflowId,
          p_revision: sourceWorkflowRevision,
          p_idempotency_key: scope.idempotencyKey ?? null,
          p_request_fingerprint: scope.requestFingerprint ?? null,
        })
      : await supabase.from("workflow_runs").insert({
          workflow_id: workflowId,
          status: "queued",
          initiated_by: userId,
          nodes,
          edges,
          node_clusters: nodeClusters,
          source_workflow_revision: sourceWorkflowRevision,
          scope_kind: scope.scopeKind,
          scope_cluster_id: scope.scopeClusterId,
          scope_snapshot: scope.scopeSnapshot,
          idempotency_key: scope.idempotencyKey,
          request_fingerprint: scope.requestFingerprint,
          node_count: nodes.length,
          edge_count: edges.length,
        }).select("id,status,request_fingerprint,workflow_version_id").single();

    if (error?.code === "23505" && scope.idempotencyKey) {
      const existing = await this.findIdempotentRun(
        workflowId,
        userId,
        scope.idempotencyKey,
      );
      if (existing) return { ...existing, idempotent_existing: true };
    }
    if (error?.code === "40001") throw Object.assign(createError("revision_conflict", 409), { code: "revision_conflict" });
    const receipt = runReceipt.safeParse(data);
    if (error || !receipt.success || receipt.data.status !== "queued" ||
        receipt.data.request_fingerprint !== (scope.requestFingerprint ?? null) ||
        (scope.scopeKind === "workflow") !== Boolean(receipt.data.workflow_version_id)) {
      if (scope.scopeKind === "workflow") throw unconfirmedReceipt(data);
      throw createError("Failed to create workflow run", 500);
    }

    return { idempotent_existing: false, id: receipt.data.id, workflow_version_id: receipt.data.workflow_version_id };
  }

  async findIdempotentRun(workflowId: string, userId: string, idempotencyKey: string): Promise<IdempotentRun | null> {
    const { data, error } = await supabase.from("workflow_runs").select("id,status,request_fingerprint,workflow_version_id,source_workflow_revision,scope_kind,execution_id")
      .eq("workflow_id", workflowId).eq("initiated_by", userId).eq("idempotency_key", idempotencyKey).maybeSingle();
    if (error) throw createError("Failed to inspect workflow run", 500);
    if (data === null) return null;
    const existing = idempotentRun.safeParse(data);
    if (!existing.success) throw unconfirmedReceipt(data);
    return existing.data;
  }

  async getOwnedRun(userId: string, workflowId: string, runId: string) {
    const { data, error } = await supabase.from("workflow_runs").select("id,status,scope_snapshot,workflow_version_id,scope_kind")
      .eq("id", runId).eq("workflow_id", workflowId).eq("initiated_by", userId).is("scope_snapshot->>backtestParentRunId", null).single();
    if (error || !data) throw createError("Workflow run not found", 404);
    return data as { id: string; status: string; workflow_version_id: string | null; scope_kind: string; scope_snapshot: { memberNodeIds?: unknown; barHistory?: boolean; backtestStarted?: boolean; directBacktestLease?: boolean; liveActivationId?: string; executionMode?: string } | null };
  }

  async requestCancellation(runId: string): Promise<void> {
    const { error } = await (supabase.from("workflow_runs") as any).update({
      status: "cancelling", cancel_requested_at: new Date().toISOString(), error_message: null,
    }).eq("id", runId).is("scope_snapshot->>backtestParentRunId", null).in("status", ["pending", "queued", "running"]);
    if (error) throw createError("Failed to request workflow cancellation", 500);
  }

  async markRunCancelled(runId: string): Promise<void> {
    const now = new Date().toISOString();
    const { error } = await (supabase.from("workflow_runs") as any).update({
      status: "cancelled", cancel_acknowledged_at: now, completed_at: now, error_message: "Run cancelled by user",
    }).eq("id", runId).is(BACKTEST_PARENT, null).eq("status", "cancelling").or(WITHOUT_STARTED_BAR_HISTORY);
    if (error) throw createError("Failed to cancel workflow run", 500);
  }

  async finalizeQueuedCancellation(runId: string, memberNodeIds: readonly string[]): Promise<void> {
    const now = new Date().toISOString();
    const nodeOutcomes = Object.fromEntries(memberNodeIds.map((nodeId) => [nodeId, "cancelled"]));
    const { error } = await (supabase.from("workflow_runs") as any).update({
      status: "cancelled",
      cancel_acknowledged_at: now,
      completed_at: now,
      error_message: "Run cancelled by user",
      result: {
        success: false,
        resultFinalized: true,
        nodeResults: {},
        executionOrder: [],
        nodeOutcomes,
        error: { code: "CANCELLED", message: "Run cancelled by user", phase: "queue", retryable: false },
      },
    }).eq("id", runId).is(BACKTEST_PARENT, null).eq("status", "cancelling").or(WITHOUT_STARTED_BAR_HISTORY);
    if (error) throw createError("Failed to finalize workflow cancellation", 500);
  }

  async markRunFailed(runId: string, errorMessage: string): Promise<void> {
    const { error } = await (supabase.from("workflow_runs") as any)
      .update({
        status: "failed",
        completed_at: new Date().toISOString(),
        error_message: errorMessage,
      })
      .eq("id", runId).is("scope_snapshot->>backtestParentRunId", null);

    if (error) {
      throw createError("Failed to update workflow run status", 500);
    }
  }

  dashboard(owner: string, recent: boolean, signal: AbortSignal) {
    if (!recent) return catalog<{ total: number; success: number }>("dashboard", { owner }, signal);
    return recentDashboard(owner, signal);
  }

  async exportWorkflowRuns(owner: string, workflow: string, request: {
    from?: string; to?: string; cursor?: string;
  }, signal: AbortSignal) {
    const { state, encode } = await exportState(owner, workflow, { from: request.from, to: request.to }, request.cursor, signal);
    if (state.journal) {
      const { runs, next } = await archiveExportPage(owner, workflow, state, signal);
      return { version: 1, runs, source: "journal", cursor: next ? encode({ ...state, journal: next }) : null };
    }
    // Preserve the existing export's exclusions and hydrate any older pack markers.
    // Keep the page small since legacy result rows can be large.
    let query = supabase.from("workflow_runs").select(RUN_HISTORY_COLUMNS).eq("workflow_id", workflow)
      .is(BACKTEST_PARENT, null).lte("started_at", state.asOf);
    if (state.from) query = query.gte("started_at", state.from);
    if (state.to) query = query.lt("started_at", state.to);
    if (state.sql) {
      const { time, id } = state.sql;
      query = query.or(`started_at.lt.${time},and(started_at.eq.${time},id.lt.${id})`);
    }
    const { data, error } = await query.order("started_at", { ascending: false })
      .order("id", { ascending: false }).limit(9).abortSignal(signal);
    if (error) throw createError("Could not export workflow history", 503);
    const runs: WorkflowRunRow[] = (data ?? []).slice(0, 8);
    const last = runs[runs.length - 1];
    const next = data && data.length > runs.length && last
      ? { ...state, sql: { time: last.started_at, id: last.id } }
      : state.heads.length ? { ...state, journal: { index: 0, after: "0" } } : null;
    return { version: 1, runs, source: "sql", cursor: next ? encode(next) : null };
  }

  async listByWorkflow(workflowId: string) {
    const { data, error } = await supabase
      .from("workflow_runs")
      .select(RUN_HISTORY_COLUMNS)
      .eq("workflow_id", workflowId)
      .is("scope_snapshot->>backtestParentRunId", null)
      .order("started_at", { ascending: false });

    if (error) {
      throw createError("Failed to fetch workflow runs", 500);
    }

    return data;
  }

  async getExecutionHistoryScope(
    userId: string, workflowId: string, activeId: string | null,
    target: { backtestId?: string; liveExecutionId?: string; knownRunId?: string; knownVersionId?: string },
  ) {
    const db = supabase as any;
    const ownedBacktests = () => db.from("backtests")
      .select("id,workflow_run_id,status,started_at,completed_at")
      .eq("workflow_id", workflowId).eq("user_id", userId);
    const ownedLive = () => db.from("live_strategies")
      .select("id,status,started_at,completed_at,history_cleared_at,workflow_version_id,journal:metrics_context->>journalGeneration")
      .eq("workflow_id", workflowId).eq("user_id", userId).eq("mode", "live");
    const backtestParents = () => db.from("workflow_runs")
      .select("id,status,started_at,completed_at,workflow_version_id,journal_enabled:scope_snapshot->historyJournal")
      .eq("workflow_id", workflowId).eq("initiated_by", userId)
      .eq("scope_snapshot->>executionMode", "backtest").is(BACKTEST_PARENT, null);
    const read = async (query: PromiseLike<{ data: any; error: unknown }>) => {
      const { data, error } = await query;
      if (error) throw error;
      return data;
    };
    const graph = (row: any) => Array.isArray(row?.nodes) && Array.isArray(row?.edges)
      ? { nodes: row.nodes, edges: row.edges, node_clusters: row.node_clusters }
      : null;
    const backtestScope = async (report: any, parent?: any) => {
      const id = report?.workflow_run_id ?? parent?.id ?? null;
      const run = parent ?? (id ? await read(backtestParents().eq("id", id).maybeSingle()) : null);
      let snapshot = null;
      if (run && id !== target.knownRunId) {
        snapshot = run.workflow_version_id
          ? await read(db.from("workflow_versions").select("nodes,edges,node_clusters")
            .eq("id", run.workflow_version_id).eq("workflow_id", workflowId).maybeSingle())
          : await read(backtestParents().select("nodes,edges,node_clusters").eq("id", id).maybeSingle());
      }
      const journal = id && run?.journal_enabled === true ? await journalHistoryStatus({ userId, workflowId, runId: id }, Boolean(run.completed_at)) : undefined;
      return {
        kind: "backtest" as const, id, reportId: report?.id ?? null, versionId: run?.workflow_version_id ?? null,
        status: run?.status ?? report?.status ?? "pending", startedAt: run?.started_at ?? report?.started_at ?? null,
        completedAt: run?.completed_at ?? report?.completed_at ?? null, graph: graph(snapshot), journal,
        historyCleared: journal?.state === "cleared" || journal?.state === "clearing" || journal?.state === "expired",
      };
    };
    const liveJournal = async (activation: string, generation: string) => {
      const g = await resolveJournal({ owner: userId, workflow: workflowId, activation });
      if (g?.generation !== generation) throw createError("Live history changed. Refresh and retry.", 409);
      const pending = journalPending(g.generation, g.published);
      return { mode: g.mode, generation: g.generation, published: g.published, epoch: g.epoch, state: g.state,
        pending: pending?.count ?? (g.drained ? 0 : null), oldestMs: pending?.oldestMs ?? null };
    };
    const liveScope = async (run: any) => {
      const knownGraph = Boolean(run.workflow_version_id && run.id === target.knownRunId && run.workflow_version_id === target.knownVersionId);
      const snapshot = run.history_cleared_at || knownGraph ? null : await LiveStrategiesRepository.getSnapshot(userId, workflowId, run.id);
      // Recheck visibility after the graph lookup, including when the client can reuse its graph.
      const journal = !run.history_cleared_at && run.journal ? await liveJournal(run.id, run.journal) : undefined;
      const historyCleared = Boolean(run.history_cleared_at) || journal?.state === "cleared";
      const graphOmitted = !historyCleared && knownGraph;
      return {
        liveJournal: historyCleared ? undefined : journal,
        kind: "live" as const, id: run.id, reportId: run.id, status: run.status,
        historyCleared, versionId: run.workflow_version_id ?? null,
        startedAt: run.started_at, completedAt: run.completed_at, graphOmitted,
        graph: historyCleared || graphOmitted ? null : graph(snapshot),
      };
    };

    if (target.backtestId) {
      const report = await read(ownedBacktests().eq("id", target.backtestId).maybeSingle());
      if (!report) throw createError("Backtest not found", 404);
      return backtestScope(report);
    }
    if (target.liveExecutionId) {
      const run = await read(ownedLive().eq("id", target.liveExecutionId).maybeSingle());
      if (!run) throw createError("Live activation not found", 404);
      return liveScope(run);
    }
    if (activeId) {
      const [parent, live] = await Promise.all([
        read(backtestParents().eq("id", activeId).in("status", ["pending", "queued", "running", "cancelling"]).maybeSingle()),
        read(ownedLive().eq("id", activeId).in("status", ["pending", "running"]).maybeSingle()),
      ]);
      if (parent) return backtestScope(null, parent);
      if (live) return liveScope(live);
    }
    const newest = (query: any) => read(query.not("started_at", "is", null)
      .order("started_at", { ascending: false }).order("id", { ascending: false }).limit(1).maybeSingle());
    const [backtest, startedParent, live, unlinkedLive] = await Promise.all([
      newest(ownedBacktests()),
      newest(backtestParents().eq("scope_snapshot->>backtestStarted", "true")),
      newest(ownedLive()),
      newest(db.from("workflow_runs").select("id,started_at")
        .eq("workflow_id", workflowId).eq("initiated_by", userId).is("execution_id", null)
        .or("scope_snapshot->>liveActivationId.not.is.null,scope_snapshot->>streamHistoryActivationId.not.is.null")),
    ]);
    const isLater = (candidate: { id: string; started_at: string }, other: { id: string; started_at: string } | null) => {
      if (!other) return true;
      const candidateTime = Date.parse(candidate.started_at);
      const otherTime = Date.parse(other.started_at);
      return candidateTime > otherTime || (candidateTime === otherTime && candidate.id > other.id);
    };
    const linkedParent = startedParent && backtest?.workflow_run_id === startedParent.id;
    const parent = startedParent && (linkedParent || isLater(startedParent, backtest)) ? startedParent : null;
    const newestBacktest = parent ?? backtest;
    if (unlinkedLive && isLater(unlinkedLive, live) && isLater(unlinkedLive, newestBacktest)) return null;
    if (newestBacktest && isLater(newestBacktest, live)) {
      return backtestScope(parent && !linkedParent ? null : backtest, parent);
    }
    return live ? liveScope(live) : null;
  }

  async clearExecutionHistory(
    userId: string, workflowId: string, backtestRunId?: string, liveExecutionId?: string, singleBatch = false,
  ): Promise<{ deleted: number; hasMore: boolean }> {
    const db = supabase as any;
    if (!backtestRunId && inspectOrdinaryJournalCheckpoint(userId, workflowId, liveExecutionId)) {
      throw createError("Live journal delivery requires reconciliation before clearing history", 409);
    }
    if (liveExecutionId) {
      const { data: activation, error } = await db.from("live_strategies").select("*")
        .eq("id", liveExecutionId).eq("mode", "live").eq("workflow_id", workflowId)
        .eq("user_id", userId).maybeSingle();
      if (error) throw createError("Failed to find Live history", 500);
      if (!activation) throw createError("Live activation not found", 404);
      if (await LiveStrategiesRepository.hasRetainedStreamGraph(userId, workflowId, liveExecutionId)) {
        throw createError("Reference history clearing requires verified pending-run disposition", 409);
      }
      if (!["completed", "failed", "cancelled"].includes(activation.status)) {
        throw createError("Wait for the activation to finish before clearing its history", 409);
      }
    }
    if (backtestRunId || liveExecutionId) {
      let rpc = liveExecutionId ? "clear_live_execution_history_batch" : "clear_backtest_execution_history_batch";
      if (backtestRunId) {
        const { data: parent, error } = await journalDb.from("workflow_runs").select("scope_snapshot")
          .eq("id", backtestRunId).eq("workflow_id", workflowId).eq("initiated_by", userId).maybeSingle();
        if (error) throw createError("Failed to find backtest history", 500);
        if (parent?.scope_snapshot?.historyJournal === true) rpc = "clear_backtest_journal";
      }
      const args = {
        p_user_id: userId,
        p_workflow_id: workflowId,
        ...(liveExecutionId ? { p_execution_id: liveExecutionId } : { p_run_id: backtestRunId }),
      };

      let deleted = 0;
      for (;;) {
        const { data: batch, error } = await db.rpc(rpc, args);
        if (error) {
          const status = error.code === "P0002" ? 404 : error.code === "40001" ? 409 : 500;
          throw createError(error.message, status);
        }
        if (rpc === "clear_backtest_journal" && backtestRunId) invalidateJournalReadCache(backtestRunId);
        deleted += batch.deleted;
        if (singleBatch || !batch.hasMore) return { deleted, hasMore: batch.hasMore };
      }
    }
    const cutoff = new Date().toISOString();
    let deleted = 0;
    for (;;) {
      const batch = await this.pruneUnlinkedHistory(cutoff, workflowId);
      deleted += batch.deleted;
      if (batch.roots < HISTORY_DELETE_BATCH_SIZE) return { deleted, hasMore: false };
    }
  }

  async expireExecutionHistory(): Promise<boolean> {
    const cutoff = new Date(Date.now() - HISTORY_RETENTION_MS).toISOString();
    const batch = await this.pruneUnlinkedHistory(cutoff);
    return batch.roots === HISTORY_DELETE_BATCH_SIZE;
  }

  private async pruneUnlinkedHistory(cutoff: string, workflowId?: string): Promise<{ roots: number; deleted: number }> {
    const { data, error } = await (supabase as any).rpc("prune_unlinked_execution_history", {
      p_cutoff: cutoff, p_batch_size: HISTORY_DELETE_BATCH_SIZE, ...(workflowId ? { p_workflow_id: workflowId } : {}),
    });
    if (error?.code === "40001") throw createError(error.message, 409);
    if (error) throw error;
    return data;
  }

  async getRunStatus(workflowId: string, runId: string, userId?: string) {
    const { data, error } = await supabase
      .from("workflow_runs")
      .select("id,workflow_id,initiated_by,execution_id,workflow_version_id,status,error_message,result,source_workflow_revision,scope_kind,scope_cluster_id,scope_snapshot,started_at,completed_at")
      .eq("id", runId)
      .eq("workflow_id", workflowId)
      .maybeSingle();

    if (!error && !data && userId) {
      const event = await journalDetail(userId, runId, workflowId);
      if (event) return event;
    }
    if (error || !data) {
      throw createError("Workflow run not found", 404);
    }

    return data;
  }

  // Per-node SQL history is retired. Keep the existing response shape for
  // callers while preserving the workflow/run access checks above this layer.
  async getNodeExecutions(workflowId: string, runId: string, userId?: string) {
    if (userId) await this.getRunStatus(workflowId, runId, userId);
    else await this.getRunStatus(workflowId, runId);
    return [];
  }

  async getNodeExecutionCount(_runId: string): Promise<number> {
    return 0;
  }

  async hasQueuedLiveHistory(userId: string, workflowId: string, unfinishedOnly = false): Promise<boolean> {
    let query = supabase.from("workflow_runs").select("id").eq("workflow_id", workflowId)
      .eq("initiated_by", userId).not("scope_snapshot->>liveActivationId", "is", null).limit(1);
    if (unfinishedOnly) query = query.in("status", ["queued", "running", "cancelling"]);
    const { data, error } = await query;
    if (error) throw error;
    return Boolean(data?.length);
  }

  async cancelQueuedLiveRuns(userId: string, workflowId: string, activationId: string): Promise<void> {
    const now = new Date().toISOString();
    const { error } = await supabase.from("workflow_runs").update({
      status: "cancelled", completed_at: now, error_message: "Workflow deactivated by user",
    }).eq("workflow_id", workflowId).eq("initiated_by", userId)
      .eq("scope_kind", "workflow").not("workflow_version_id", "is", null)
      .eq("scope_snapshot->>liveActivationId", activationId).eq("status", "queued");
    if (error) throw error;
    const { error: cancellationError } = await supabase.from("workflow_runs")
      .update({ status: "cancelling", cancel_requested_at: now, error_message: "Workflow deactivated by user" })
      .eq("workflow_id", workflowId).eq("initiated_by", userId)
      .eq("scope_kind", "workflow").not("workflow_version_id", "is", null)
      .eq("scope_snapshot->>liveActivationId", activationId).eq("status", "running");
    if (cancellationError) throw cancellationError;
  }

  async cancelActiveRuns(userId: string, workflowId: string): Promise<void> {
    // A returned representation reapplies the JSON filter to the UPDATE's returned columns.
    const { error } = await (supabase.from("workflow_runs") as any)
      .update({
        status: "cancelled",
        completed_at: new Date().toISOString(),
        error_message: "Workflow deactivated by user",
      })
      .eq("workflow_id", workflowId).eq("initiated_by", userId)
      .is("scope_snapshot->>backtestParentRunId", null)
      .is("scope_snapshot->>liveActivationId", null)
      .or("scope_kind.eq.cluster,scope_snapshot->>executionMode.eq.backtest,and(status.eq.queued,workflow_version_id.not.is.null)")
      // Started backtests with history must drain before their terminal transition.
      .or(WITHOUT_STARTED_BAR_HISTORY)
      .in("status", ["running", "queued"]);

    if (error) {
      throw createError("Failed to cancel workflow runs", 500);
    }
    // A started manual reference owns its final result until the worker acknowledges cancellation.
    const { error: cancellationError } = await supabase.from("workflow_runs")
      .update({ status: "cancelling", cancel_requested_at: new Date().toISOString() })
      .eq("workflow_id", workflowId).eq("initiated_by", userId).eq("scope_kind", "workflow").eq("status", "running")
      .not("workflow_version_id", "is", null).is("execution_id", null)
      .is(BACKTEST_PARENT, null).is("scope_snapshot->>liveActivationId", null).is("scope_snapshot->>executionMode", null);
    if (cancellationError) throw createError("Failed to request manual workflow cancellation", 500);
  }

  async cancelActiveBacktests(workflowId: string) {
    const { data: active, error } = await supabase
      .from("backtests")
      .select("id")
      .eq("workflow_id", workflowId)
      .in("status", ["pending", "running"]);

    if (error) {
      throw createError("Failed to fetch active backtests", 500);
    }

    if (active?.length) {
      const { error: updateError } = await (supabase.from("backtests") as any)
        .update({
          status: "cancelled",
          completed_at: new Date().toISOString(),
          error_message: "Workflow deactivated by user",
        })
        .eq("workflow_id", workflowId)
        .in("status", ["pending", "running"]);

      if (updateError) {
        throw createError("Failed to cancel backtests", 500);
      }
    }

    return active?.length || 0;
  }
}
