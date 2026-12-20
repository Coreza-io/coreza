import { isPersistentVariableEdit, referencesVariables } from "../variables/contract";
import { withActivationRedis } from "../variables/ActivationRegistry";
import { FillSyncWorker } from "../workers/FillSyncWorker";
import { LiveStrategiesRepository } from "../repositories/LiveStrategiesRepository";
import { resultSuccess } from "../contracts/nodeResult";
import Redis from "ioredis";
import { randomUUID } from "crypto";
import { setTimeout as wait } from "node:timers/promises";
import {
  createDedicatedStreamConnection, getRedisQueue, getMarketStreamRedis,
  hasMarketStream, marketGeneration, marketStreamRoute, verifyMarketReader,
} from "../config/redis";
import { WorkflowEdge, WorkflowNode } from "../nodes/types";
import { WorkflowEngine } from "../engine";
import { PortfolioManager } from "../simulation/PortfolioManager";
import {
  createRunInRedis,
  updateRunStatusInRedis,
  type LiveGraphReference,
  type RedisRunSnapshot,
} from "../utils/redisRunStorage";
import { WorkflowExecutionResult } from "../engine/types";
import { streamHistoryGate } from "../utils/streamHistoryGate";
import { RedisKeys } from "../infra/redisKeys";
import { liveClocksHealthy } from "../utils/liveClockHealth";
import {
  LIVE_TIMING_ENABLED, timingNow, liveEventKind, liveProvider, observeStage, observeLive, observeEpoch,
  countLive, liveStage, liveQueueDelay, liveExecution, liveRunnerCycle, liveReceiptToDecision,
  liveStreamToRead, liveRunnerByOrderPath, sampleLiveTrace, markLiveTrace,
  type LiveTimingEnvelope, type LiveExecutionTiming,
} from "../utils/liveTiming";

const AUTOCLAIM_IDLE_MS = 60_000; // 60s idle threshold for reclaiming
const POLL_BLOCK_MS = 5_000;
const POLL_BATCH_SIZE = 10;
const TRANSIENT_BACKOFF_MS = 1_000;

interface StreamEventEnvelope {
  _timing?: LiveTimingEnvelope;
  type?: string;
  data: unknown;
  timestamp?: string;
  symbol?: string;
}

interface StreamReadTiming {
  receivedAt: number;
  receivedEpoch: number;
  clockVerified: boolean;
  path: "new" | "reclaimed";
}

function captureStreamRead(path: StreamReadTiming["path"]): StreamReadTiming | undefined {
  if (LIVE_TIMING_ENABLED) return { receivedAt: timingNow(), receivedEpoch: Date.now(), clockVerified: liveClocksHealthy(), path };
}

interface StreamMessageWithSequence {
  readTiming?: StreamReadTiming;
  messageId: string;
  fields: string[];
  payload:
    | { status: "valid"; envelope: StreamEventEnvelope }
    | { status: "missing" | "invalid" };
  seq: number;
  orderingDomain: string;
  index: number;
}

export class WorkflowRunner {
  private readonly engine: WorkflowEngine;
  private readonly streamRedisClient: Redis;
  private readonly streamKey: string;
  private readonly group: string;
  private readonly generation = hasMarketStream ? marketGeneration() : 0;
  private readonly executionId: string;
  private running = false;
  private interrupted = false;
  private startup?: Promise<void>;
  private initialized = false;
  private readerTask?: Promise<void>;
  private stopRequested = false;
  private readAttempted = false;
  private proofPending = false;
  private activeMessage?: Promise<void>;
  private stopTask?: Promise<void>;
  private stopIncomplete = false;
  private readonly usesVariables: boolean;
  get runnerInstanceId(): string { return this.executionId; }
  get requiresRecovery(): boolean { return this.stopIncomplete; }
  private readonly abortController: AbortController;
  private readonly consumerName: string;
  private readonly serializedSnapshot: RedisRunSnapshot;
  /** Entry/trigger node IDs (nodes with no incoming edges and type trigger/backtest) */
  private readonly triggerNodeIds: readonly string[];
  /** Immediate downstream targets of trigger nodes — execution starts here */
  private readonly downstreamEntryIds: string[];

  constructor(
    private readonly workflowId: string,
    private readonly userId: string,
    nodes: WorkflowNode[],
    edges: WorkflowEdge[],
    executionId?: string,
    private readonly graphReference?: LiveGraphReference,
    private readonly reporting = true,
  ) {
    if (graphReference && !executionId) throw new Error("Reference history requires a bound streaming activation");
    this.executionId = executionId ?? "";
    this.group = hasMarketStream ? "strategy-group:" + this.executionId : "strategy-group";
    this.usesVariables = referencesVariables(nodes.map(node => node.values)) || nodes.some(isPersistentVariableEdit);
    this.streamRedisClient = createDedicatedStreamConnection(
      `Strategy-${workflowId}`, true,
    );
    this.streamKey = RedisKeys.strategyStream(userId, workflowId);
    this.abortController = new AbortController();
    this.consumerName = `consumer-${workflowId}-${this.executionId}`;
    this.serializedSnapshot = {
      ...(graphReference ?? { nodes: JSON.stringify(nodes), edges: JSON.stringify(edges) }),
      node_count: nodes.length,
      edge_count: edges.length,
      source: "stream",
    };
    this.engine = new WorkflowEngine(
      this.executionId,
      workflowId,
      userId,
      nodes,
      edges,
      "best-effort",
      this.abortController.signal,
      "live",
    );
    // Cache trigger node IDs and their downstream targets at build time
    const graph = this.engine.getGraph();
    this.triggerNodeIds = graph.entryNodeIds;
    const downstreamSet = new Set<string>();
    for (const triggerId of this.triggerNodeIds) {
      for (const edge of graph.getOutgoingEdges(triggerId)) {
        downstreamSet.add(edge.target);
      }
    }
    this.downstreamEntryIds = [...downstreamSet];
  }

  start(): Promise<void> {
    if (this.stopRequested) return Promise.resolve();
    return this.readerTask ??= this.runReader().catch(error => {
      this.interrupted = true;
      throw error;
    });
  }

  private async runReader(): Promise<void> {
    await this.initialize();
    if (this.stopRequested) return;
    if (this.graphReference) {
      while (!this.abortController.signal.aborted) {
        const phase = await streamHistoryGate(this.userId, this.workflowId, this.executionId, "phase");
        if (this.stopRequested) return;
        if (phase === "open") break;
        if (phase !== "prepared") return;
        await wait(100, undefined, { signal: this.abortController.signal }).catch(error => {
          if (!this.stopRequested) throw error;
        });
      }
    }
    if (this.stopRequested || this.abortController.signal.aborted) return;
    this.running = true;
    if (!hasMarketStream) await this.reclaimPendingMessages();
    if (!this.stopRequested) await this.pollLoop();
  }

  initialize(): Promise<void> {
    return this.startup ??= this.prepare().then(() => { this.initialized = true; });
  }

  private async prepare(): Promise<void> {
    await this.engine.initialize();
    if (!hasMarketStream) {
      await this.ensureConsumerGroup();
      return;
    }
    await this.streamRedisClient.connect();
    await verifyMarketReader(this.streamRedisClient);
    const created = await this.streamRedisClient.xgroup("CREATECONSUMER", this.streamKey, this.group, this.consumerName);
    if (created !== 1) throw new Error("Live activation already consumed. Reconcile before restarting.");
    // A previous read may have reached Redis without its reply reaching the runner.
    // Neither replay nor reading past an unresolved delivery is safe.
    const [pending] = await this.streamRedisClient.xpending(this.streamKey, this.group);
    if (pending !== 0) throw new Error("Pending live events require reconciliation before starting.");
  }

  // Local route continuity only. Full producer gap/admission fencing is L1A-3.
  private verifyRoute(messageId?: string): void {
    if (!hasMarketStream) return;
    try {
      marketStreamRoute();
      if (this.generation === marketGeneration()) return;
    } catch { /* Unverified route. */ }
    this.recoveryRequired("Market Redis route interrupted", messageId);
  }

  private recoveryRequired(reason: string, messageId?: string, runId?: string): never {
    this.interrupted = true;
    process.stderr.write(JSON.stringify({ reason, workflowId: this.workflowId, activationId: this.executionId,
      messageId, runId, recoveryRequired: true }) + "\n");
    throw new Error(reason + ". Reconcile before restarting.");
  }

  private async ensureConsumerGroup(): Promise<void> {
    try {
      await this.streamRedisClient.xgroup(
        "CREATE",
        this.streamKey,
        this.group,
        "0",
        "MKSTREAM",
      );
    } catch (err: any) {
      // BUSYGROUP = group already exists, safe to ignore
      if (!err?.message?.includes("BUSYGROUP")) throw err;
    }
  }

  private async reclaimPendingMessages(): Promise<void> {
    try {
      this.readAttempted = true;
      const claimed = await (this.streamRedisClient as any).xautoclaim(
        this.streamKey,
        this.group,
        this.consumerName,
        AUTOCLAIM_IDLE_MS,
        "0-0",
        "COUNT",
        POLL_BATCH_SIZE,
      );

      // xautoclaim returns [nextStartId, [[id, fields], ...], deletedIds]
      const messages = claimed?.[1];
      if (!messages?.length) return;

      const parsed = this.parseAndSortMessages(messages, captureStreamRead("reclaimed"));

      for (const item of parsed) {
        if (!this.running) break;
        await this.processMessage(item);
      }
    } catch (err) {
      if (this.graphReference) throw err;
      // Legacy readers tolerate Redis servers without XAUTOCLAIM.
      console.warn(
        "[WorkflowRunner] XAUTOCLAIM failed (non-fatal):",
        (err as Error).message,
      );
    }
  }

  private async pollLoop(): Promise<void> {
    while (this.running) {
      if (this.graphReference && await streamHistoryGate(this.userId, this.workflowId, this.executionId, "phase") !== "open") {
        break;
      }
      let results: [string, [string, string[]][]][] | null = null;
      let readTiming: StreamReadTiming | undefined;
      const readStartedAt = timingNow();
      let readOutcome = "error";

      try {
        if (this.stopRequested) break;
        this.readAttempted = true;
        results = (await (this.streamRedisClient as any).xreadgroup(
          "GROUP",
          this.group,
          this.consumerName,
          "BLOCK",
          String(POLL_BLOCK_MS),
          "COUNT",
          String(POLL_BATCH_SIZE),
          "STREAMS",
          this.streamKey,
          ">",
        )) as [string, [string, string[]][]][] | null;
        if (results?.length) readTiming = captureStreamRead("new");
        readOutcome = results?.length ? "data" : "idle";
      } catch (err) {
        if (!this.running) {
          if (hasMarketStream) this.interrupted = true;
          break;
        }
        if (hasMarketStream) {
          this.streamRedisClient.disconnect();
          this.recoveryRequired("Live group read uncertain");
        }
        console.warn(
          "[WorkflowRunner] XREADGROUP error (retrying):",
          (err as Error).message,
        );
        await this.sleep(TRANSIENT_BACKOFF_MS);
        continue;
      } finally {
        observeStage("stream_read", readStartedAt, readOutcome);
      }

      if (this.running) this.verifyRoute();
      if (!results?.length) continue;

      for (const [, messages] of results) {
        const parsed = this.parseAndSortMessages(messages, readTiming);

        for (const item of parsed) {
          if (!this.running) break;
          this.verifyRoute(item.messageId);
          await this.processMessage(item);
        }
      }
    }
  }

  private async processMessage(
    message: StreamMessageWithSequence,
  ): Promise<void> {
    const ingress = message.payload.status === "valid" ? message.payload.envelope._timing : undefined;
    const timing: LiveExecutionTiming | undefined = LIVE_TIMING_ENABLED ? {
      eventKind: liveEventKind(ingress?.eventKind ?? (message.payload.status === "valid" ? (message.payload.envelope.data as any)?.type : undefined)),
      startedAt: timingNow(), executionStartedAt: 0, executionStartedEpoch: 0, ingress, submitted: false, outcome: "error",
      trace: sampleLiveTrace(),
    } : undefined;
    const traceStartedEpoch = timing?.trace ? Date.now() : undefined;
    if (timing && message.readTiming) observeStage("consumer_batch_wait", message.readTiming.receivedAt);
    try {
      const task = this.executeMessage(message, timing);
      this.activeMessage = task;
      try { await task; } finally { if (this.activeMessage === task) this.activeMessage = undefined; }
    } finally {
      if (timing) {
        const seconds = (timingNow() - timing.startedAt) / 1000;
        const labels = { event_kind: timing.eventKind, outcome: timing.outcome };
        const provider = liveProvider(message.orderingDomain);
        const orderPath = timing.submitted ? "submitted" : timing.orderRequested ? "order_node" : "unobserved";
        observeLive(liveRunnerCycle, labels, seconds);
        observeLive(liveRunnerByOrderPath, { ...labels, provider, engine: "dynamic", order_path: orderPath }, seconds);
        if (message.readTiming) {
          observeEpoch(liveStreamToRead, "stream_to_read", Number(message.messageId.split("-", 1)[0]), message.readTiming.receivedEpoch, timing.eventKind, message.readTiming.path, message.readTiming.clockVerified);
        }
        countLive("runner", timing.outcome);
        if (timing.trace) {
          try {
            console.debug("[LIVE_EVENT_TIMING]", {
              activationId: this.executionId,
              runId: timing.trace.runId,
              streamEntryId: message.messageId,
              gatewayGeneration: typeof ingress?.gatewayGeneration === "string" &&
                /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(ingress.gatewayGeneration)
                ? ingress.gatewayGeneration : undefined,
              streamReadPath: message.readTiming?.path,
              ackOutcome: timing.trace.ackOutcome,
              outcomeRecorded: timing.trace.outcomeRecorded,
              provider,
              eventKind: timing.eventKind,
              orderPath,
              outcome: timing.outcome,
              gatewayReceivedEpochMs: typeof ingress?.gatewayReceivedAt === "number" ? ingress.gatewayReceivedAt : undefined,
              barEligibleEpochMs: typeof ingress?.barEligibleAt === "number" ? ingress.barEligibleAt : undefined,
              gatewayClockVerified: ingress?.clockVerified === true,
              streamReadEpochMs: message.readTiming?.receivedEpoch,
              runnerStartedEpochMs: traceStartedEpoch,
              elapsedMs: timing.trace.marks,
              brokerOrder: timing.trace.brokerOrder,
              brokerRequests: timing.trace.brokerRequests,
            });
          } catch { /* Observer isolation. */ }
        }
      }
    }
  }

  private async executeMessage({ messageId, payload }: StreamMessageWithSequence, timing?: LiveExecutionTiming): Promise<void> {
    // Phase 1: Missing payload — permanent failure
    if (payload.status === "missing") {
      if (timing) timing.outcome = "missing";
      if (!(await this.ack(messageId, timing)) && timing) timing.outcome = "ack_error";
      return;
    }

    // Phase 2: Invalid JSON — discard only after the admission check
    if (payload.status !== "valid") {
      if (timing) timing.outcome = "invalid";
      console.warn(
        "[WorkflowRunner] Invalid JSON, discarding message:",
        messageId,
      );
      if (!(await this.ack(messageId, timing)) && timing) timing.outcome = "ack_error";
      return;
    }
    const envelope = payload.envelope;

    // Phase 3: Create run record — transient failure, do NOT ack
    const runId = randomUUID();
    if (timing?.trace) timing.trace.runId = runId;
    const admissionStartedAt = timingNow();
    let admissionOutcome = "error";
    try {
      const created = await createRunInRedis(
        this.userId,
        this.workflowId,
        runId,
        {
          ...this.serializedSnapshot,
          variable_revision: this.engine.variableRevision,
        },
        this.executionId,
        Boolean(this.graphReference),
        this.reporting,
        this.abortController.signal,
      );
      if (!created && this.graphReference) {
        if (this.abortController.signal.aborted) return;
        const phase = await streamHistoryGate(this.userId, this.workflowId, this.executionId, "phase");
        if (phase === "closed" || phase === "drained") return;
        throw new Error("Streaming history admission could not be confirmed");
      }
      admissionOutcome = created ? "success" : "command_error";
      if (hasMarketStream && !created) throw new Error("Incomplete live run creation.");
    } catch (err) {
      if (timing) timing.outcome = "pending";
      if (hasMarketStream || this.graphReference) this.recoveryRequired("Live event admission failed", messageId, runId);
      console.warn(
        "[WorkflowRunner] createRunInRedis failed (will retry):",
        (err as Error).message,
      );
      return; // No ack — message stays pending for reclaim
    } finally {
      markLiveTrace(timing, "admissionWriteSettled");
      observeStage("run_create", admissionStartedAt, admissionOutcome);
      countLive("run_create", admissionOutcome);
    }

    // Phase 4: Execute workflow — skip trigger, start from downstream
    if (timing) {
      timing.executionStartedEpoch = Date.now();
      timing.executionStartedAt = timingNow();
      timing.executionStartClockVerified = liveClocksHealthy();
      markLiveTrace(timing, "executionStart", timing.executionStartedAt);
    }
    try {
      this.engine.resetForNextBar(true);
      // History belongs to this event's run, not the reused engine's lifetime.
      this.engine.clearNodeTiming();
      this.engine.setRunId(runId);
      this.engine.setVariableEventId(`${this.streamKey}:${messageId}`);
      if (timing) this.engine.setLiveTiming(timing);

      // Preload trigger node results with actual stream data so downstream
      // nodes can reference them (e.g. $('OnBar').json.data)
      const triggerOutput = resultSuccess(envelope.data);
      const preload: Record<string, any> = {};
      for (const triggerId of this.triggerNodeIds) {
        preload[triggerId] = triggerOutput;
      }
      this.engine.preloadResults(preload);
    } catch (error) {
      this.observeExecution(timing, messageId, admissionOutcome);
      throw error; // Preserve the existing pending-event behavior on preparation failure.
    }

    let recorded = false;
    let recording = false;
    try {
      // Execute from downstream nodes only — trigger executors are skipped
      let executionResult: WorkflowExecutionResult;
      try {
        executionResult = await this.engine.executeFromEntries(
          { data: envelope.data },
          this.downstreamEntryIds,
        );
        if (timing) timing.outcome = executionResult.success ? "success" : executionResult.error?.code === "CANCELLED" ? "cancelled" : "failed";
      } catch (error) {
        if (timing) timing.outcome = this.abortController.signal.aborted ? "cancelled" : "failed";
        throw error;
      } finally {
        this.observeExecution(timing, messageId, admissionOutcome);
      }

      recording = true;
      recorded = executionResult.success ? await this.recordSuccess(runId, executionResult) : await this.recordFailure(
        runId,
        new Error(executionResult.error?.message ?? "Workflow execution failed"),
        executionResult,
      );
    } catch (error) {
      // A thrown outcome write must never turn an executed success into a failure.
      if (!recording || !hasMarketStream) {
        try { recorded = await this.recordFailure(runId, error); }
        catch (writeError) { if (!hasMarketStream) throw writeError; }
      }
    }

    if (!recorded && timing) timing.outcome = "outcome_error";
    if (timing?.trace) timing.trace.outcomeRecorded = recorded;
    markLiveTrace(timing, "outcomeWriteSettled");
    if ((hasMarketStream || this.graphReference) && !recorded) this.recoveryRequired("Terminal outcome unconfirmed", messageId, runId);
    // Phase 6: Ack
    if (!(await this.ack(messageId, timing, runId)) && timing) {
      timing.outcome = timing.outcome === "outcome_error" ? "outcome_and_ack_error" : "ack_error";
    }
    if (timing?.outcome === "success" && admissionOutcome !== "success") timing.outcome = "admission_error";
  }

  private observeExecution(timing: LiveExecutionTiming | undefined, messageId: string, admissionOutcome: string): void {
    if (!timing) return;
    const finishedAt = timingNow();
    const finishedEpoch = Date.now();
    markLiveTrace(timing, "executionSettled", finishedAt);
    observeLive(liveExecution, { event_kind: timing.eventKind, outcome: timing.outcome }, (finishedAt - timing.executionStartedAt) / 1000);
    observeLive(liveStage, { stage: "runner_admission", outcome: admissionOutcome }, (timing.executionStartedAt - timing.startedAt) / 1000);
    observeEpoch(liveQueueDelay, "queue_delay", Number(messageId.split("-", 1)[0]), timing.executionStartedEpoch, timing.eventKind, "success", timing.executionStartClockVerified === true);
    observeEpoch(liveReceiptToDecision, "receipt_to_decision", timing.ingress?.barEligibleAt ?? timing.ingress?.gatewayReceivedAt, finishedEpoch, timing.eventKind, timing.outcome, timing.ingress?.clockVerified === true);
  }

  private parseAndSortMessages(
    messages: [string, string[]][],
    readTiming?: StreamReadTiming,
  ): StreamMessageWithSequence[] {
    const parseStartedAt = timingNow();
    // Secondary ordering safety only:
    // Subscriber ingress serializes per workflow and ordering domain.
    // This sort protects reclaimed/mixed batches and malformed edge cases.
    const parsed = messages.map(([messageId, fields], index) => {
      const rawPayload = this.extractPayload(fields);
      let seq = 0;
      let orderingDomain = "unknown";
      let payload: StreamMessageWithSequence["payload"] = { status: "missing" };

      if (rawPayload) {
        try {
          const parsedEnvelope = this.parseEnvelope(rawPayload);
          payload = { status: "valid", envelope: parsedEnvelope };
          if (
            parsedEnvelope.data &&
            typeof parsedEnvelope.data === "object" &&
            "_seq" in parsedEnvelope.data
          ) {
            const value = (parsedEnvelope.data as { _seq?: unknown })._seq;
            seq = typeof value === "number" ? value : 0;
          }
          if (
            parsedEnvelope.data &&
            typeof parsedEnvelope.data === "object" &&
            "_orderingDomain" in parsedEnvelope.data
          ) {
            const value = (parsedEnvelope.data as { _orderingDomain?: unknown })
              ._orderingDomain;
            orderingDomain = typeof value === "string" ? value : "unknown";
          }
        } catch {
          payload = { status: "invalid" };
          seq = 0;
          orderingDomain = "unknown";
        }
      }

      return { messageId, fields, payload, seq, orderingDomain, index, readTiming };
    });

    parsed.sort((a, b) => {
      if (a.orderingDomain !== b.orderingDomain) {
        return a.index - b.index;
      }
      return a.seq - b.seq;
    });

    observeStage("parse_batch", parseStartedAt);
    return parsed;
  }

  private extractPayload(fields: string[]): string | undefined {
    const idx = fields.findIndex((f) => f === "event");
    return idx >= 0 ? fields[idx + 1] : undefined;
  }

  private parseEnvelope(raw: string): StreamEventEnvelope {
    const parsed = JSON.parse(raw);
    // Normalize: if parsed has a data property, use it as-is; otherwise wrap
    if (parsed && typeof parsed === "object" && "data" in parsed) {
      return parsed as StreamEventEnvelope;
    }
    return { data: parsed };
  }

  private async recordSuccess(
    runId: string,
    executionResult: WorkflowExecutionResult,
  ): Promise<boolean> {
    const startedAt = timingNow();
    let outcome = "error";
    try {
      const written = await updateRunStatusInRedis(
        this.userId,
        runId,
        "success",
        executionResult,
        {
          variableRevision: this.engine.variableRevision,
          measureLiveClock: LIVE_TIMING_ENABLED,
          ...(this.graphReference ? { reference: this.graphReference, workflowId: this.workflowId, executionId: this.executionId } : {}),
        },
      );
      outcome = written ? "success" : "command_error";
    } catch (err) {
      console.warn(
        "[WorkflowRunner] recordSuccess failed:",
        (err as Error).message,
      );
    } finally {
      observeStage("outcome_write", startedAt, outcome);
      countLive("outcome_write", outcome);
    }
    return outcome === "success";
  }

  private async recordFailure(
    runId: string,
    error: unknown,
    executionResult?: WorkflowExecutionResult,
  ): Promise<boolean> {
    const startedAt = timingNow();
    let outcome = "error";
    try {
      // Prefer the finalized outcome over an abort received during indicator flushing.
      const cancelled = (
        executionResult
          ? executionResult.error?.code === "CANCELLED"
          : this.abortController.signal.aborted
      );
      const written = await updateRunStatusInRedis(
        this.userId,
        runId,
        cancelled ? "cancelled" : "failed",
        {
          result: executionResult,
          errorMessage: error instanceof Error ? error.message : String(error),
        },
        {
          variableRevision: this.engine.variableRevision,
          measureLiveClock: LIVE_TIMING_ENABLED,
          ...(this.graphReference ? { reference: this.graphReference, workflowId: this.workflowId, executionId: this.executionId } : {}),
        },
      );
      outcome = written ? "success" : "command_error";
    } catch (err) {
      console.warn(
        "[WorkflowRunner] recordFailure failed:",
        (err as Error).message,
      );
    } finally {
      observeStage("outcome_write", startedAt, outcome);
      countLive("outcome_write", outcome);
    }
    console.error("[WorkflowRunner] Execution error:", error);
    return outcome === "success";
  }

  private async ack(messageId: string, timing?: LiveExecutionTiming, runId?: string): Promise<boolean> {
    const startedAt = timingNow();
    let outcome: "success" | "missing" | "error" = "error";
    try {
      const acknowledged = await this.streamRedisClient.xack(
        this.streamKey,
        this.group,
        messageId,
      );
      outcome = acknowledged > 0 ? "success" : "missing";
    } catch (err) {
      console.warn(
        "[WorkflowRunner] ACK failed for",
        messageId,
        ":",
        (err as Error).message,
      );
    } finally {
      if (timing?.trace) timing.trace.ackOutcome = outcome;
      markLiveTrace(timing, "ackSettled");
      observeStage("ack", startedAt, outcome);
      countLive("ack", outcome);
    }
    if ((hasMarketStream || this.graphReference) && outcome !== "success") this.recoveryRequired("Live acknowledgement uncertain", messageId, runId);
    return outcome === "success";
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async stop(stopToken?: string): Promise<void> {
    if (this.stopTask) return this.stopTask;
    this.stopTask = this.stopRunner(stopToken).catch(error => {
      this.stopIncomplete = this.stopRequested;
      this.stopTask = undefined;
      throw error;
    });
    return this.stopTask;
  }

  private async verifyCutoff(stopToken: string): Promise<void> {
    const graph = this.graphReference;
    if (!graph) throw new Error("Streaming runner has no graph binding");
    await streamHistoryGate(this.userId, this.workflowId, this.executionId, "verifyStop", stopToken,
      `${graph.workflow_version_id}:${graph.source_workflow_revision}`);
  }

  private async stopRunner(stopToken?: string): Promise<void> {
    if (!this.proofPending) await this.teardown(stopToken);
    if (this.proofPending) await this.confirmStopMarker(stopToken);
    if (this.usesVariables) {
      // A successful teardown bounds the interruption marker; incomplete stops retain it.
      await withActivationRedis(client => client.expire(RedisKeys.liveEphemeralActivation(this.userId, this.workflowId, this.executionId), 86400)).catch(() => { /* Retain the marker if expiry cannot be scheduled. */ });
    }
  }

  private async teardown(stopToken?: string): Promise<void> {
    if (stopToken) await this.verifyCutoff(stopToken);
    const wasRunning = this.running;
    const hadActiveMessage = !!this.activeMessage;
    this.stopRequested = true;
    this.running = false;
    if (!hadActiveMessage) this.abortController.abort();
    const phase = this.graphReference && !stopToken
      ? await streamHistoryGate(this.userId, this.workflowId, this.executionId, "phase").catch(() => undefined)
      : undefined;
    const admissionClosed = !!stopToken || phase === "closed" || phase === "drained";
    if (!admissionClosed) this.abortController.abort();
    if (this.activeMessage) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([this.activeMessage, new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Strategy stop incomplete: active event has not settled")), 2000);
        })]);
      } finally { if (timer) clearTimeout(timer); }
    }
    this.abortController.abort();
    // Join the prepared wait and any outstanding read before teardown or stop attestation.
    await this.readerTask?.catch(() => { this.interrupted = true; });
    await FillSyncWorker.flushWorkflow(this.userId, this.workflowId, this.executionId);
    this.engine.destroy();
    PortfolioManager.retireInstance(this.userId, this.executionId);
    await this.cleanupRunnerKeys();
    if (hasMarketStream) this.streamRedisClient.disconnect();
    else await this.streamRedisClient.quit();
    const stoppedBeforeRead = this.initialized && !this.readAttempted && !!stopToken;
    this.proofPending = hasMarketStream && (wasRunning || stoppedBeforeRead) && (!hadActiveMessage || admissionClosed) &&
      !this.interrupted && !this.stopIncomplete && (!this.graphReference || !!stopToken);
  }

  private async confirmStopMarker(stopToken?: string): Promise<void> {
    if (this.graphReference) {
      if (!stopToken) throw new Error("Streaming stop requires the cutoff owner");
      await this.verifyCutoff(stopToken);
    }
    const check = async (verifyOnly: boolean) => {
      this.verifyRoute();
      const confirmed = await getMarketStreamRedis().eval(`
        local groups = redis.call('XINFO', 'GROUPS', KEYS[1])
        if #groups ~= 1 then return 0 end
        local owned, stopped = false, false
        for _, consumer in ipairs(redis.call('XINFO', 'CONSUMERS', KEYS[1], ARGV[1])) do
          for i = 1, #consumer, 2 do
            if consumer[i] == 'name' then
              if consumer[i+1] ~= ARGV[2] and consumer[i+1] ~= 'coreza:runner-stopped'
                and consumer[i+1] ~= 'coreza:producer-stopped' then return 0 end
              owned = owned or consumer[i+1] == ARGV[2]
              stopped = stopped or consumer[i+1] == 'coreza:runner-stopped'
            end
          end
        end
        if not owned then return 0 end
        if ARGV[4] == 'unread' and redis.call('XPENDING', KEYS[1], ARGV[1])[1] ~= 0 then return 0 end
        if stopped then return 1 end
        if ARGV[3] == 'verify' then return 0 end
        return redis.call('XGROUP', 'CREATECONSUMER', KEYS[1], ARGV[1], 'coreza:runner-stopped')
      `, 1, this.streamKey, this.group, this.consumerName, verifyOnly ? "verify" : "write", this.readAttempted ? "read" : "unread");
      this.verifyRoute();
      return confirmed === 1;
    };
    const confirmed = await check(false).catch(() => check(true)).catch(() => false);
    if (!confirmed) throw new Error("Live runner stop proof unverified. Reconcile before reactivation.");
    this.proofPending = false;
  }

  private async cleanupRunnerKeys(): Promise<void> {
    // Execution keys remain on queue Redis when the market stream moves.
    const redis = hasMarketStream ? getRedisQueue() : this.streamRedisClient;
    const pattern = RedisKeys.executionPattern(
      this.userId,
      this.workflowId,
      this.executionId,
    );
    let cursor = "0";

    do {
      const [nextCursor, keys] = await redis.scan(
        cursor,
        "MATCH",
        pattern,
        "COUNT",
        "200",
      );

      cursor = nextCursor;

      if (keys.length > 0) {
        await redis.del(...keys);
      }
    } while (cursor !== "0");
  }
}

