import { hasInlineHttpAuth, HTTP_CREDENTIAL_REQUIRED } from "./httpCredentialPolicy";
import { reserveBacktestJournal, wakeBacktestHistoryArchive, type ArchiveActivation } from "../backtest/session/history/HistoryArchiveWorker";
import { HistoryAdmissionError } from "../backtest/session/history/HistoryAdmissionError";
import { journalDb } from "../backtest/session/history/JournalDatabase";
import { PortfolioManager } from "../simulation/PortfolioManager";
import { randomUUID } from "crypto";
import logger from "../utils/logger";
import { LiveStrategiesRepository } from "../repositories/LiveStrategiesRepository";
import { FillSyncWorker } from "../workers/FillSyncWorker";
import { inspectOrdinaryJournalCheckpoint, ordinaryLiveJournal } from "../live/history/LiveJournal";
import { assertManagedFinancialCapabilities } from "../live/managedFinancialCapabilities";
import runSync from "../workers/RunSyncService";
import { inspectStreamCheckpoint, removeDrainedStreamHistoryGate, streamHistoryGate } from "../utils/streamHistoryGate";
import { journalReservation } from "../live/history/JournalHandoff";
import { parseRedisEntryId } from "../live/eventIdentity";
import { isBrokerPortfolioWorkflow } from "../reporting/liveWorkflowFilter";
import { serializeNodeResults } from "../contracts/nodeResult";
import { createError } from "../middleware/errorHandler";
import { WorkflowRunnerManager } from "../services/workflowRunnerManager";
import { BacktestLifecycleAdapter } from "../backtest";
import { BacktestSessionManager } from "../backtest/session/BacktestSessionManager";
import { SchedulerLifecycleAdapter } from "./SchedulerLifecycleAdapter";
import { StreamingLifecycleAdapter } from "./StreamingLifecycleAdapter";
import { WorkflowRepository } from "./WorkflowRepository";
import { WorkflowRunRepository } from "./WorkflowRunRepository";
import { computeCron } from "./schedulePolicy";
import { createNodeOutcomes, type WorkflowExecutionResult } from "../engine/types";
import {
  classifyTrigger,
  detectSingleTriggerOrThrow,
  type ClassifiedTrigger,
} from "./triggerClassifier";

export interface ActivationResult {
  workflow: any;
  next_run_at: string | null;
  message: string;
  streaming_status?: "starting" | "running";
}

export class WorkflowLifecycleService {
  constructor(
    private workflowRepo: WorkflowRepository,
    private runRepo: WorkflowRunRepository,
    private streaming: StreamingLifecycleAdapter,
    private scheduler: SchedulerLifecycleAdapter,
    private backtest: BacktestLifecycleAdapter,
  ) {}

  async inspectCheckpointRecovery(userId: string, workflowId: string) {
    const current: unknown = await this.workflowRepo.getOwnedWorkflow(
      userId, workflowId, "active_execution_id,active_workflow_version_id,nodes",
    );
    if (!current || typeof current !== "object" || !("active_execution_id" in current)) {
      return { status: "unavailable" };
    }
    if (current.active_execution_id === null) {
      const local = inspectOrdinaryJournalCheckpoint(userId, workflowId);
      if (local) return { status: "recovery_required", activationId: local.activationId, reason: local.kind,
        entry: local.entry, runId: local.runId };
      const retained = await LiveStrategiesRepository.retainedStreamBinding(userId, workflowId)
        .catch(() => ({ state: "unavailable" } as const));
      if (retained.state === "bound") {
        const status = await this.inspectStreamingActivation(userId, workflowId, retained.binding);
        return status.status === "recovery_required" ? status : { status: "unavailable", activationId: retained.binding.activationId };
      }
      return { status: retained.state === "absent" ? "stopped" : "unavailable" };
    }
    if (typeof current.active_execution_id !== "string" ||
        !("active_workflow_version_id" in current) ||
        (current.active_workflow_version_id !== null && typeof current.active_workflow_version_id !== "string")) {
      return { status: "unavailable" };
    }
    const { workflow, binding } = await LiveStrategiesRepository.getExecutionGraph(userId, workflowId, {
      active_execution_id: current.active_execution_id,
      active_workflow_version_id: current.active_workflow_version_id,
      nodes: "nodes" in current ? current.nodes : undefined,
    });
    if (!binding || !Array.isArray(workflow.nodes) || detectSingleTriggerOrThrow(workflow.nodes).kind !== "streaming") {
      return { status: "unavailable" };
    }

    return this.inspectStreamingActivation(userId, workflowId, binding);
  }

  private async inspectStreamingActivation(userId: string, workflowId: string,
    { activationId, versionId, revision }: { activationId: string; versionId: string; revision: number }) {
    const local = inspectOrdinaryJournalCheckpoint(userId, workflowId, activationId, versionId, revision);
    if (local) {
      return { status: "recovery_required", activationId, reason: local.kind, entry: local.entry, runId: local.runId };
    }
    const gate = await inspectStreamCheckpoint(userId, workflowId, activationId, `${versionId}:${revision}`)
      .catch(() => ({ state: "unavailable" } as const));
    const runner = WorkflowRunnerManager.getInstance();
    const deliveryStatus = (reason: string, entry: string, runId: string) => {
      if (reason === "awaiting_settlement") {
        const status = runner.streamingStatus(userId, workflowId, activationId, entry);
        if (status === "running" || status === "stopping") return { status, activationId };
        // The observed delivery can settle while the inspection reply is in flight.
        if (runner.streamingStatus(userId, workflowId, activationId) === "running") {
          return { status: "unavailable", activationId };
        }
        reason = "delivery_unresolved";
      }
      return { status: "recovery_required", activationId, reason, entry, runId };
    };
    if (gate.state === "reference") {
      return deliveryStatus(gate.reason, gate.marker.entry, gate.marker.runId);
    }
    if (gate.state === "journal") {
      let value: unknown;
      try { value = JSON.parse(gate.reservation); }
      catch { return { status: "unavailable", activationId }; }
      const parsed = journalReservation.safeParse(value);
      if (!parsed.success || !parseRedisEntryId(parsed.data.entry)) return { status: "unavailable", activationId };
      return deliveryStatus(gate.reason, parsed.data.entry, parsed.data.run);
    }
    const status = runner.streamingStatus(userId, workflowId, activationId);
    if (status === "recovery_required") return { status, activationId };
    if (gate.state === "unavailable") return { status: "unavailable", activationId };
    if (gate.phase === "drained") return { status: "stopped", activationId };
    if (gate.phase === "closed") return { status: status === "stopping" ? status : "unavailable", activationId };
    return { status: gate.phase === "prepared" && status !== "starting" ? "unavailable" : status, activationId };
  }

  async setActivationState(input: {
    userId: string;
    workflowId: string;
    isActive: boolean;
    executionId?: string;
  }): Promise<ActivationResult> {
    const workflow = (await this.workflowRepo.getOwnedWorkflow(
      input.userId,
      input.workflowId,
      "id,name,user_id,nodes,edges,node_clusters,revision,is_active,schedule_cron,active_execution_id,active_workflow_version_id,backtest_execution_history_enabled",
    )) as any;

    if (input.isActive && inspectOrdinaryJournalCheckpoint(input.userId, workflow.id)) {
      throw createError("Live journal delivery requires reconciliation before activation", 409);
    }
    if (input.isActive && workflow.active_workflow_version_id && !workflow.is_active) {
      throw createError("Queued live activation is starting or stopping; retry after it settles", 409);
    }
    if (input.isActive && !workflow.is_active && await LiveStrategiesRepository.hasRetainedStreamGraph(input.userId, workflow.id)) {
      throw createError("Retained live history requires reconciliation before activation", 409);
    }
    if (input.isActive && !workflow.is_active && await this.runRepo.hasQueuedLiveHistory(input.userId, workflow.id, true)) {
      throw createError("Wait for the queued live activation to finish draining before restarting", 409);
    }
    const active = (workflow.is_active || workflow.active_workflow_version_id)
      ? await LiveStrategiesRepository.getExecutionGraph(input.userId, workflow.id, workflow)
      : undefined;
    const activation = active?.workflow ?? workflow;
    let streamGraph = active?.binding ? `${active.binding.versionId}:${active.binding.revision}` : "";
    if (input.isActive && !workflow.is_active && (workflow.nodes ?? []).some(hasInlineHttpAuth)) {
      throw createError(HTTP_CREDENTIAL_REQUIRED, 400);
    }
    const trigger = detectSingleTriggerOrThrow(activation.nodes ?? []);
    if (input.isActive && !workflow.is_active && trigger.kind === "streaming") {
      const capability = assertManagedFinancialCapabilities(activation.nodes ?? [], activation.edges ?? [], trigger.node.id);
      if (capability !== "none") {
        const { verifyNativeFinancialTopology } = await import("../live/redis/nativeFinancialAuthority");
        // Run a retained-ledger cutover before the new journal writer binds.
        await verifyNativeFinancialTopology(capability === "required").catch(error => {
          if (capability === "required") throw error;
        });
      }
    }

    const existingReportingStatus = workflow.active_execution_id ? await LiveStrategiesRepository.status(workflow.active_execution_id) : null;
    const reporting = workflow.is_active || !input.isActive
      ? existingReportingStatus !== null
      : trigger.kind !== "backtest" && isBrokerPortfolioWorkflow(workflow);
    const queuedLive = trigger.kind === "scheduler" || trigger.kind === "webhook";
    let claimedId: string | undefined;
    let startupToken: string | undefined;
    if (input.isActive && workflow.is_active && trigger.kind === "streaming") {
      const activeId = workflow.active_execution_id;
      if (!activeId || (input.executionId && input.executionId !== activeId)) throw createError("Workflow is already active", 409);
      if (!active?.binding) throw createError("Streaming activation status unavailable", 409);
      const { status } = await this.inspectStreamingActivation(input.userId, workflow.id, active.binding);
      if (status !== "running") throw createError(`Streaming activation status is ${status.replaceAll("_", " ")}`, 409);
      if (reporting && existingReportingStatus !== "running") throw createError("Streaming reporting status is unavailable", 409);
      return { workflow, next_run_at: null, streaming_status: status,
        message: "Streaming already active. Saved edits take effect after reactivation." };
    }
    if (input.isActive && workflow.is_active && workflow.active_workflow_version_id) {
      if (input.executionId && input.executionId !== workflow.active_execution_id) throw createError("Workflow is already active", 409);
      return { workflow, next_run_at: null, message: "Workflow already active" };
    }
    if (input.isActive && (reporting || queuedLive || trigger.kind === "streaming")) {
      if (workflow.is_active) {
        if (await LiveStrategiesRepository.status(workflow.active_execution_id) !== "running") throw createError("Activation is starting or requires recovery; retry after it settles", 409);
        if (input.executionId && input.executionId !== workflow.active_execution_id) throw createError("Workflow is already active", 409);
        return { workflow, next_run_at: null, message: "Workflow already active" };
      }
      claimedId = (reporting ? input.executionId : undefined) ?? randomUUID();
      // Keep claim failures outside cleanup: a competing request owns resources.
      if (queuedLive) await LiveStrategiesRepository.claimQueued(input.userId, workflow.id, claimedId, workflow.revision, reporting);
      else if (reporting) {
        await ordinaryLiveJournal().claimOrdinary(input.userId, workflow.id, claimedId, workflow.revision);
      } else await LiveStrategiesRepository.claimStreaming(input.userId, workflow.id, claimedId, workflow.revision, reporting);
    } else if (!input.isActive && reporting && workflow.active_execution_id &&
      await LiveStrategiesRepository.status(workflow.active_execution_id) === "pending") {
      // An interrupted startup rollback can already own a closed cutoff. Let
      // close acquire a fresh token, while still rejecting an in-flight start.
      const phase = trigger.kind === "streaming"
        ? await streamHistoryGate(input.userId, workflow.id, workflow.active_execution_id, "phase") : undefined;
      if (phase !== "closed" && phase !== "drained") {
        throw createError("Activation is still starting; retry stop after startup settles", 409);
      }
    }

    try {
      if (input.isActive) {
        const pinned = claimedId
          ? await LiveStrategiesRepository.getExecutionGraph(input.userId, workflow.id,
            await this.workflowRepo.getOwnedWorkflow(input.userId, workflow.id))
          : undefined;
        if (claimedId && pinned?.binding?.activationId !== claimedId) {
          throw createError("Live graph claim could not be read", 503);
        }
        if (claimedId && trigger.kind === "streaming" && pinned?.binding) {
          startupToken = randomUUID();
          streamGraph = `${pinned.binding.versionId}:${pinned.binding.revision}`;
          const prepare = () => streamHistoryGate(input.userId, workflow.id, pinned.binding!.activationId, "prepare", startupToken, streamGraph);
          try { await prepare(); } catch (error) {
            if ((error as { statusCode?: number })?.statusCode === 409) throw error;
            await prepare();
          }
        }
        const graph = pinned?.workflow ?? workflow;
        return await this.activate(
          graph,
          pinned ? detectSingleTriggerOrThrow(graph.nodes ?? []) : trigger,
          input.userId,
          claimedId ?? input.executionId,
          reporting,
          streamGraph,
          startupToken,
        );
      }

      return await this.deactivate(activation, trigger, input.userId, streamGraph);
    } catch (error) {
      // Never let a failed stop fall through to the unscoped startup rollback.
      if (!input.isActive) throw error;
      if (claimedId && trigger.kind === "streaming") {
        const current = await this.workflowRepo.getOwnedWorkflow(input.userId, workflow.id) as any;
        if (!startupToken || current.active_execution_id !== claimedId) throw error;
        const { binding } = await LiveStrategiesRepository.getExecutionGraph(input.userId, workflow.id, current);
        if (!binding || `${binding.versionId}:${binding.revision}` !== streamGraph) throw error;
        const confirmed = current.is_active && (!reporting || await LiveStrategiesRepository.status(claimedId) === "running");
        if (confirmed) {
          await streamHistoryGate(input.userId, workflow.id, claimedId, "open", startupToken, streamGraph);
          const { status } = await this.inspectStreamingActivation(input.userId, workflow.id, binding);
          if (status !== "running" && status !== "starting") {
            throw createError(`Streaming activation status is ${status.replaceAll("_", " ")}`, 409);
          }
          return { workflow: current, next_run_at: null, streaming_status: status,
            message: status === "starting" ? "Streaming is starting" : "Streaming activated. Saved edits take effect after reactivation." };
        }
        const token = startupToken;
        await streamHistoryGate(input.userId, workflow.id, claimedId, "abort", token, streamGraph);
        try {
          await this.streaming.stopStreamingHistorySource(input.userId, workflow.id, claimedId, token, streamGraph);
          const journal = await LiveStrategiesRepository.ordinaryJournalGeneration(input.userId, workflow.id, claimedId);
          if (journal) await ordinaryLiveJournal().finishOrdinary(input.userId, workflow.id, claimedId, journal);
          if (reporting) await LiveStrategiesRepository.setStatus(claimedId, input.userId, workflow.id, "failed", String(error));
          await streamHistoryGate(input.userId, workflow.id, claimedId, "drained", token, streamGraph);
          await LiveStrategiesRepository.finishStreamingStop(input.userId, workflow.id, claimedId, streamGraph);
          await removeDrainedStreamHistoryGate(input.userId, workflow.id, claimedId, token, streamGraph);
        } catch (cleanupError) {
          await streamHistoryGate(input.userId, workflow.id, claimedId, "unlock", token).catch(() => undefined);
          throw cleanupError;
        }
        throw error;
      }
      // Backtests release only the activation claimed by their own run.
      if (trigger.kind === "backtest" || (error as { statusCode?: number })?.statusCode === 409) throw error;
      if (claimedId) {
        if (queuedLive) {
          const current = (await this.workflowRepo.getOwnedWorkflow(input.userId, workflow.id)) as any;
          if (current.active_execution_id !== claimedId) throw createError("Activation ownership changed", 409);
          // A lost completion response must not undo an already accepted start.
          if (current.is_active && (current.active_workflow_version_id ||
              await LiveStrategiesRepository.status(claimedId) === "running")) {
            return { workflow: current, next_run_at: null, message: "Workflow activated. Saved edits take effect after reactivation." };
          }
        }
        if (reporting) await LiveStrategiesRepository.setStatus(claimedId, input.userId, workflow.id, "failed",
          error instanceof Error ? error.message : "Activation failed");
        // Preserve cleanup/drain ownership; report a failed start even with no output.
        try {
          const owner = await this.workflowRepo.getOwnedWorkflow(input.userId, workflow.id, "active_execution_id");
          if ((owner as any).active_execution_id !== claimedId) throw createError("Activation ownership changed", 409);
          if (trigger.kind === "scheduler") await this.scheduler.unschedule(input.userId, workflow.id);
          await this.streaming.cleanupWorkflowSubscriptions(input.userId, workflow.id);
          if (reporting) await this.workflowRepo.releaseBacktestActivation(input.userId, workflow.id, claimedId);
          else await LiveStrategiesRepository.transitionUnlinkedQueued(input.userId, workflow.id, claimedId, "release");
        } catch (cleanupError) { throw createError(`Activation failed; cleanup requires retry: ${String(cleanupError)}`, 502); }
      } else if (!reporting) {
        await this.workflowRepo.setActivationState(input.userId, input.workflowId, false, null).catch(() => undefined);
      }

      const message =
        error instanceof Error ? error.message : "Unknown activation error";
      throw createError(`Activation failed: ${message}`, 502);
    }
  }

  private async activate(
    workflow: any,
    trigger: ClassifiedTrigger,
    userId: string,
    executionId?: string,
    reporting = false,
    streamGraph = "",
    startupToken?: string,
  ): Promise<ActivationResult> {
    let cronToSave: string | null = null;
    let nextRun: string | null = null;
    let message = "";

    switch (trigger.kind) {
      case "scheduler": {
        const schedule = computeCron(trigger.node);
        cronToSave = schedule.cron;
        nextRun = schedule.next;
        await this.scheduler.schedule(
          workflow.id,
          userId,
          schedule.cron,
          schedule.timezone,
          executionId,
        );
        message = "Workflow scheduled";
        break;
      }
      case "streaming": {
        const sourceId = await this.streaming.activateStreaming(
          userId,
          workflow.id,
          trigger.node,
          workflow.nodes,
          workflow.edges,
          executionId ?? randomUUID(),
          startupToken,
          streamGraph,
        );
        message = `Workflow subscribed to streaming source ${sourceId}`;
        break;
      }
      case "webhook": {
        message = "Webhook listener activated";
        break;
      }
      case "backtest": {
        const sessions = BacktestSessionManager.getInstance();
        if (sessions.isShuttingDown) throw createError("Backtests cannot start during server shutdown", 503);

        const runId = randomUUID();
        const token = randomUUID();
        const controller = new AbortController();
        const admissionStarted = performance.now();
        const logHistory = workflow.backtest_execution_history_enabled === true;
        const untrack = sessions.trackActivation(runId, () => controller.abort());
        const owner = { p_run_id: runId, p_workflow_id: workflow.id, p_user_id: userId, p_owner_token: token };
        let heartbeat: ReturnType<typeof setInterval> | undefined;
        let renewal: PromiseLike<void> | undefined;
        let result: WorkflowExecutionResult | undefined;
        let executionError: unknown;
        let journal: ArchiveActivation | undefined;

        try {
          if (logHistory) {
            journal = await reserveBacktestJournal({ runId, workflowId: workflow.id, userId });
            if (controller.signal.aborted) throw createError("Backtests cannot start during server shutdown", 503);
          }
          const args = {
            ...owner,
            p_revision: workflow.revision, p_name: workflow.name, p_nodes: workflow.nodes,
            p_edges: workflow.edges, p_clusters: workflow.node_clusters, p_bar_history: logHistory,
          };
          const activation = journal
            ? journalDb.rpc("open_direct_backtest_archive_v2", {
              ...args, p_generation: journal.binding.generation, p_spool_id: journal.binding.spoolId,
              p_direct: false, p_retention_days: journal.retentionDays,
            })
            : journalDb.rpc("open_direct_backtest", args);
          const { data, error } = await activation.abortSignal(AbortSignal.timeout(10_000));
          const scope = data as { barHistory?: boolean } | null;
          if (journal && (error?.code === "PGRST202" || error?.code === "42883")) {
            throw new HistoryAdmissionError("HISTORY_ARCHIVE_SCHEMA_UNAVAILABLE", "Apply the backtest history archive migration and refresh the database API schema.");
          }
          if (error?.code === "23505") throw createError(error.message, 409);
          if (error || !scope) {
            logger.error({ runId, code: error?.code }, "Direct backtest activation could not be confirmed");
            throw createError("Failed to open backtest activation", 503);
          }
          logger.info({ runId, admissionMs: performance.now() - admissionStarted }, "Acquired direct backtest lease");
          heartbeat = setInterval(() => {
            if (renewal) return;
            renewal = Promise.resolve(journalDb.rpc("renew_direct_backtest", {
              p_run_id: runId, p_owner_token: token,
            }).abortSignal(AbortSignal.timeout(5_000))).then(({ data, error }) => {
              if (error) {
                logger.warn({ runId, code: error.code }, "Could not renew direct backtest lease");
              } else if (!data) {
                logger.warn({ runId }, "Direct backtest lease is no longer active");
                controller.abort();
              }
            }).catch(() => {
              logger.warn({ runId }, "Direct backtest lease renewal request failed");
            }).finally(() => { renewal = undefined; });
          }, 10_000);
          heartbeat.unref();

          try {
            if (scope.barHistory !== logHistory) {
              throw new Error("Backtest history setting changed during activation. Retry the run.");
            }
            const output = await this.backtest.startBacktest(
              runId,
              workflow.id,
              userId,
              workflow.nodes,
              workflow.edges,
              trigger.node,
              { token, controller, history: journal ? { mode: "journal", createSink: journal.createSink } : { mode: "off" } },
            );
            const { control, ...initOutput } = output;
            const nodeResults = serializeNodeResults({ [trigger.node.id]: initOutput, ...control?.ownedNodeResults });
            result = {
              success: output.status === "success",
              resultFinalized: true,
              nodeResults,
              executionOrder: [trigger.node.id, ...(control?.ownedExecutionOrder ?? [])],
              nodeOutcomes: createNodeOutcomes(workflow.nodes.map((node: { id: string }) => node.id),
                nodeResults, output.status === "success" ? "skipped" : "not-executed"),
              ...(output.status !== "success" ? { error: {
                code: "BACKTEST_FAILED", message: output.error ?? "Backtest execution failed", phase: "execute" as const,
              } } : {}),
            };
            if (output.status !== "success") throw new Error(result.error!.message);
          } catch (error) {
            executionError = error;
          }
          await journal?.close();
          if (journal && result?.success && !executionError &&
              (journal.sourceEvents === null || journal.seal?.state !== "complete" || journal.seal.events !== journal.sourceEvents)) {
            const message = "Backtest history capture could not be confirmed complete";
            executionError = new Error(message);
            result = { ...result, success: false, error: { code: "BACKTEST_HISTORY_INCOMPLETE", message, phase: "execute" } };
          }
          const parentCommitStarted = performance.now();
          const outcome = await this.runRepo.finishDirectBacktest(owner,
            result?.success && !executionError ? "success" : "failed",
            executionError instanceof Error ? executionError.message : result?.error?.message ?? null,
            result, journal,
          );
          if (journal?.seal) wakeBacktestHistoryArchive();
          logger.info({ runId, outcome, parentCommitMs: performance.now() - parentCommitStarted }, "Committed direct backtest outcome");
          if (outcome === "failed") {
            throw executionError ?? createError("Backtest stopped before completion", 409);
          }
          return {
            workflow: await this.workflowRepo.getOwnedWorkflow(userId, workflow.id),
            next_run_at: null, message: outcome === "success" ? "Backtest completed" : "Backtest cancelled",
          };
        } finally {
          clearInterval(heartbeat);
          try { await journal?.close(); } finally { untrack(); }
        }
      }
    }

    const updated = executionId && workflow.active_workflow_version_id
      ? await LiveStrategiesRepository.transitionUnlinkedQueued(userId, workflow.id, executionId, "start", cronToSave)
      : executionId && reporting
        ? await LiveStrategiesRepository.completeStart(userId, workflow.id, executionId, cronToSave)
        : await this.workflowRepo.setActivationState(userId, workflow.id, true, cronToSave, executionId ?? null);
    if (trigger.kind === "streaming" && executionId) {
      await streamHistoryGate(userId, workflow.id, executionId, "open", startupToken, streamGraph);
      const status = WorkflowRunnerManager.getInstance().streamingStatus(userId, workflow.id, executionId);
      if (status !== "starting" && status !== "running") {
        throw createError(`Streaming activation status is ${status.replaceAll("_", " ")}`, 409);
      }
      return { workflow: updated, next_run_at: nextRun, streaming_status: status,
        message: status === "starting" ? "Streaming is starting" : message + ". Saved edits take effect after reactivation." };
    }
    message += ". Saved edits take effect after reactivation.";
    return {
      workflow: updated,
      next_run_at: nextRun,
      message,
    };
  }

  private async deactivate(
    workflow: any,
    trigger: ClassifiedTrigger,
    userId: string,
    streamGraph: string,
  ): Promise<ActivationResult> {
    const reportingId = workflow.active_execution_id && await LiveStrategiesRepository.status(workflow.active_execution_id)
      ? workflow.active_execution_id : undefined;
    if (trigger.kind === "backtest" && !reportingId) {
      const runId = typeof workflow.active_execution_id === "string" ? workflow.active_execution_id : null;
      if (!workflow.is_active) {
        return { workflow, next_run_at: null, message: "Workflow deactivated" };
      }
      if (runId) {
        await this.runRepo.requestCancellation(runId);
        await this.backtest.cancelRun(runId);
        const run = await this.runRepo.getOwnedRun(userId, workflow.id, runId);
        if (run.scope_snapshot?.directBacktestLease) {
          const current = await this.workflowRepo.getOwnedWorkflow(userId, workflow.id);
          return { workflow: current, next_run_at: null,
            message: current.active_execution_id === runId ? "Backtest cancellation requested" : "Workflow deactivated" };
        }
        // The producer publishes the terminal status and result together after draining.
        if (run.status === "cancelling" && run.scope_snapshot?.barHistory && run.scope_snapshot.backtestStarted) {
          return { workflow, next_run_at: null, message: "Backtest cancellation requested" };
        }
        await this.runRepo.markRunCancelled(runId);
      }
      const updated = await this.workflowRepo.releaseBacktestActivation(userId, workflow.id, runId);
      return { workflow: updated, next_run_at: null, message: "Workflow deactivated" };
    }
    if (trigger.kind === "streaming" && workflow.active_execution_id && (workflow.is_active || workflow.active_workflow_version_id)) {
      const activationId = workflow.active_execution_id as string;
      const token = randomUUID();
      const initialPhase = await streamHistoryGate(userId, workflow.id, activationId, "close", token, streamGraph);
      try {
        // Older cutoffs could drain with unread input. Recheck before releasing a retained pin.
        // Only an immutable graph with no native financial capability can
        // retire a checkpoint without an enrolled native ledger.
        let nonFinancial = false;
        if (streamGraph) {
          try {
            nonFinancial = assertManagedFinancialCapabilities(workflow.nodes ?? [], workflow.edges ?? [], trigger.node.id) === "none";
          } catch { /* Older or unsupported graphs keep the financial verification requirement. */ }
        }
        await this.streaming.stopStreamingHistorySource(userId, workflow.id, activationId, token, streamGraph, nonFinancial);
        const journal = await LiveStrategiesRepository.ordinaryJournalGeneration(userId, workflow.id, activationId);
        if (journal) await ordinaryLiveJournal().finishOrdinary(userId, workflow.id, activationId, journal);
        if (initialPhase !== "drained") {
          await runSync.syncPendingRuns(Date.now() + 2_000).catch(() => {
            logger.warn({ workflowId: workflow.id, activationId }, "Streaming history sync deferred");
          });
          // The exact activation gate, not the global sync worker, is the
          // authoritative check that no execution history is still pending.
          await streamHistoryGate(userId, workflow.id, activationId, "drained", token, streamGraph);
        }
        const reportingFlushed = !reportingId || await FillSyncWorker.flushWorkflow(userId, workflow.id, reportingId)
          .then(() => true, () => {
            logger.warn({ workflowId: workflow.id, activationId }, "Stopped activation reporting flush deferred");
            return false;
          });
        const updated = await LiveStrategiesRepository.finishStreamingStop(userId, workflow.id, activationId, streamGraph);
        // Cleanup must not turn a confirmed stop into a failed user request.
        const portfolio = PortfolioManager.existingInstance(userId, activationId);
        if (portfolio) {
          PortfolioManager.retireInstance(userId, activationId);
          // Check both views before releasing cumulative fill data. In
          // particular, an accepted Alpaca order may not be in Portfolio yet.
          if (reportingFlushed && !portfolio.getOpenOrders().length && !portfolio.getOpenAlgoOrders().length) {
            void (async () => {
              const { stoppedNativeActivationHasOutstandingOrders } = await import("../live/redis/nativeFinancialAuthority");
              if ((nonFinancial || !await stoppedNativeActivationHasOutstandingOrders(userId, workflow.id, activationId)) &&
                  PortfolioManager.existingInstance(userId, activationId) === portfolio &&
                  !portfolio.getOpenOrders().length && !portfolio.getOpenAlgoOrders().length) {
                PortfolioManager.removeInstance(userId, activationId);
              }
            })().catch(() => logger.warn({ workflowId: workflow.id, activationId }, "Stopped activation Portfolio retained for reconciliation"));
          }
        }
        if (reportingId) LiveStrategiesRepository.markDirty(reportingId);
        await this.streaming.clearStoppedRuntime(userId, workflow.id, activationId).catch(() => {
          logger.warn({ workflowId: workflow.id, activationId }, "Stopped activation runtime cleanup incomplete");
        });
        // The durable archive worker can finish reclamation after stop. Do
        // not hold the user response on broker-ledger storage work.
        void import("../live/redis/nativeFinancialAuthority")
          .then(({ compactStoppedNativeFinancialActivation }) =>
            compactStoppedNativeFinancialActivation(userId, workflow.id, activationId))
          .catch(() => logger.warn({ workflowId: workflow.id, activationId }, "Stopped activation financial compaction incomplete"));
        await removeDrainedStreamHistoryGate(userId, workflow.id, activationId, token, streamGraph).catch(() => undefined);
        return { workflow: updated, next_run_at: null, message: "Workflow deactivated" };
      } finally {
        await streamHistoryGate(userId, workflow.id, activationId, "unlock", token).catch(() => undefined);
      }
    }
    if (!workflow.is_active && workflow.active_workflow_version_id) {
      throw createError("Queued live activation is starting or stopping; retry after it settles", 409);
    }
    if (!workflow.is_active) return { workflow, next_run_at: null, message: "Workflow deactivated" };
    if (trigger.kind === "streaming") throw createError("Streaming activation has no verified history binding", 409);
    const unlinkedId = workflow.active_workflow_version_id ? workflow.active_execution_id as string : undefined;
    const queuedId = trigger.kind === "scheduler" || trigger.kind === "webhook" ? reportingId ?? unlinkedId : undefined;
    const stopToken = randomUUID();
    if (reportingId && !await LiveStrategiesRepository.claimStop(userId, workflow.id, reportingId, stopToken)) {
      return { workflow: await this.workflowRepo.getOwnedWorkflow(userId, workflow.id), next_run_at: null, message: "Workflow deactivated" };
    }
    if (unlinkedId) await LiveStrategiesRepository.transitionUnlinkedQueued(userId, workflow.id, unlinkedId, "cutoff");
    try {
      if (reportingId) await LiveStrategiesRepository.setStatus(reportingId, userId, workflow.id, "cancelled");
      if (queuedId) await this.runRepo.cancelQueuedLiveRuns(userId, workflow.id, queuedId);
      const cancelledJobs = await this.scheduler.cancelJobs(userId, workflow.id);

      if (cancelledJobs > 0) {
        await this.runRepo.cancelActiveRuns(userId, workflow.id);
      }

      if (reportingId) {
        const activationId = reportingId;
        await FillSyncWorker.flushWorkflow(userId, workflow.id, activationId);
        PortfolioManager.retireInstance(userId, activationId);
        // Status is durable even if summary finalization needs a later worker retry.
        try { await LiveStrategiesRepository.refresh(activationId, true); }
        catch { LiveStrategiesRepository.markDirty(activationId); }
      }
      await this.streaming.cleanupWorkflowSubscriptions(userId, workflow.id);

      const updated = reportingId
        ? await this.workflowRepo.releaseBacktestActivation(userId, workflow.id, reportingId)
        : unlinkedId
          ? await LiveStrategiesRepository.transitionUnlinkedQueued(userId, workflow.id, unlinkedId, "release")
          : await this.workflowRepo.setActivationState(userId, workflow.id, false, null);

      return {
        workflow: updated,
        next_run_at: null,
        message: "Workflow deactivated",
      };
    } finally {
      if (reportingId) await LiveStrategiesRepository.releaseStop(userId, workflow.id, reportingId, stopToken);
    }
  }

  async deleteWorkflow(userId: string, workflowId: string): Promise<void> {
    const workflow = (await this.workflowRepo.getOwnedWorkflow(
      userId,
      workflowId,
      "id,user_id,nodes,edges,is_active,active_execution_id,active_workflow_version_id",
    )) as any;

    if (!workflow.is_active && workflow.active_workflow_version_id) {
      throw createError("Queued live activation is starting or stopping; retry after it settles", 409);
    }
    if (inspectOrdinaryJournalCheckpoint(userId, workflowId)) {
      throw createError("Live journal delivery requires reconciliation before workflow deletion", 409);
    }
    // Avoid destructive runner/subscription cleanup before the database rejects
    // a workflow with retained or unpublished reference history.
    if (await LiveStrategiesRepository.hasRetainedStreamGraph(userId, workflowId)) {
      throw createError("Reference history requires verified disposition before workflow deletion", 409);
    }

    let queuedActivation = Boolean(workflow.active_workflow_version_id);
    let streamingWorkflow = (workflow.nodes ?? []).some((node: Parameters<typeof classifyTrigger>[0]) =>
      classifyTrigger(node) === "streaming");
    let cleanupGraph = workflow.nodes;
    if (workflow.is_active) {
      const { workflow: activation, binding } = await LiveStrategiesRepository.getExecutionGraph(userId, workflowId, workflow);
      const trigger = detectSingleTriggerOrThrow(activation.nodes ?? []);
      streamingWorkflow ||= trigger.kind === "streaming";
      queuedActivation ||= trigger.kind === "scheduler" || trigger.kind === "webhook";
      if (queuedActivation) cleanupGraph = activation.nodes;
      if (workflow.active_execution_id && await LiveStrategiesRepository.status(workflow.active_execution_id) === "pending") {
        throw createError("Activation is still starting; retry deletion after startup settles", 409);
      }
      const deactivation = await this.deactivate(activation, trigger, userId,
        binding ? `${binding.versionId}:${binding.revision}` : "");
      if (trigger.kind === "backtest" && deactivation.workflow.is_active) {
        throw createError("Wait for the backtest history to finish draining before deleting the workflow", 409);
      }
    }

    const guardedCleanup = streamingWorkflow || queuedActivation || await this.runRepo.hasQueuedLiveHistory(userId, workflowId);
    // Once the queue cutoff has committed, delete through the database guard
    // before clearing shared Redis keys. A concurrent successor wins the
    // workflow row and causes the delete to fail without touching its keys.
    if (guardedCleanup) await this.workflowRepo.delete(userId, workflowId, true);
    await this.streaming.fullCleanup(
      userId,
      workflowId,
      cleanupGraph ?? [],
      Boolean(workflow.is_active),
      { skipSubscriptionCleanup: Boolean(workflow.is_active) },
    );
    await this.scheduler.unschedule(userId, workflowId);
    if (!guardedCleanup) await this.workflowRepo.delete(userId, workflowId);
  }
}

