import { ordinaryLiveJournal, JournalAdmissionUnavailable } from "../live/history/LiveJournal";
import { stringifyWorkflowRunResult } from "../utils/workflowRunResultContract";
import { canObserveShadow, rememberShadowRun, shadowSession } from "../live/history/LiveHistoryShadow";
import { isPersistentVariableEdit, referencesVariables } from "../variables/contract";
import { withActivationRedis } from "../variables/ActivationRegistry";
import { FillSyncWorker } from "../workers/FillSyncWorker";
import { LiveStrategiesRepository } from "../repositories/LiveStrategiesRepository";
import { resultSuccess } from "../contracts/nodeResult";
import Redis from "ioredis";
import { z } from "zod";
import { deriveEventIdentity, parseRedisEntryId } from "../live/eventIdentity";
import type { EventId, SourceBinding } from "../live/eventLedger";
import type { NativeFinancialCapability } from "../live/managedFinancialCapabilities";
import type { NativeFinancialTarget } from "../live/redis/nativeFinancialAuthority";
import { hintNativeTradeUpdate } from "../live/redis/nativeFinancialMaintenance";
import { createLiveFinancialFence } from "../live/financialFence";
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
import { encodeReferenceCheckpointMarker } from "../utils/streamCheckpointMarker";
import type { JournalReceipt } from "../live/history/JournalHandoff";
import { streamHistoryGate, streamHistoryRedisIdentity, type NativeSettlementStamp } from "../utils/streamHistoryGate";
import { retireUnexecutedMarketData } from "../utils/streamStopRetirement";
import { REDIS_CHANNELS } from "../config/redisChannels";
import { RedisKeys } from "../infra/redisKeys";
import { liveClocksHealthy } from "../utils/liveClockHealth";
import {
  LIVE_TIMING_ENABLED, timingNow, liveEventKind, liveProvider, observeStage, observeLive, observeEpoch,
  countLive, liveStage, liveQueueDelay, liveExecution, liveRunnerCycle, liveReceiptToDecision,
  liveStreamToRead, liveRunnerByOrderPath, sampleLiveTrace, markLiveTrace, measureLiveStage, liveTimingFailure,
  type LiveTimingEnvelope, type LiveExecutionTiming,
} from "../utils/liveTiming";

const readerSource = z.object({
  server: z.string().regex(/^[a-f0-9]{40}$/),
  cursor: z.string().refine(value => value === "0-0" || parseRedisEntryId(value) !== null),
  stream: z.string(), group: z.string(), route: z.string(), database: z.number().int().nonnegative(),
}).strict();

const AUTOCLAIM_IDLE_MS = 60_000; // 60s idle threshold for reclaiming
const POLL_BLOCK_MS = 5_000;
const POLL_BATCH_SIZE = 10;
const TRANSIENT_BACKOFF_MS = 1_000;

const sourceDurabilityOutcome = (reply: unknown) => Array.isArray(reply) && reply[0] === 1 ? "success"
  : Array.isArray(reply) && reply[0] === 0 ? "timeout" : "error";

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
  private journalAuthority?: { epoch: string; database: number; clientId: string };
  private nativeTarget?: NativeFinancialTarget;
  private readerRegistration?: string;
  private readonly shadow?: ReturnType<typeof shadowSession>;
  private readonly group: string;
  private readonly generation = marketGeneration();
  private readonly executionId: string;
  private running = false;
  private readerActive = false;
  private interrupted = false;
  private startup?: Promise<void>;
  private initialized = false;
  private readerTask?: Promise<void>;
  private stopRequested = false;
  private readAttempted = false;
  // One read at a time. Remove IDs only after durable execution ACK or proven unadmitted stop retirement.
  private readonly deliveries = new Map<string, "unadmitted" | "unknown" | "admitted">();
  private stopProgress?: {
    eligible: boolean;
    active?: Promise<void>;
    joined?: boolean;
    flushed?: boolean;
    destroyed?: boolean;
    retired?: boolean;
    cleaned?: boolean;
    disconnected?: boolean;
    confirmed?: boolean;
    recoveryHandoff?: boolean;
    handoffComplete?: boolean;
  };
  private stopOwner?: string;
  private activeMessage?: Promise<void>;
  private activeEntry?: string;
  private stopTask?: Promise<void>;
  private stopIncomplete = false;
  private readonly usesVariables: boolean;
  private managedSource?: z.infer<typeof readerSource>;
  private sourceConnectionLost = false;
  private readonly onManagedSourceClosed = () => { this.sourceConnectionLost = true; };
  get runnerInstanceId(): string { return this.executionId; }
  get requiresRecovery(): boolean { return this.stopIncomplete || this.interrupted; }
  get stopRecoveryHandedOff(): boolean { return this.stopProgress?.handoffComplete === true; }

  streamingStatus(userId: string, activationId: string, awaitingEntry?: string) {
    if (userId !== this.userId || activationId !== this.executionId) return "unavailable";
    if (this.requiresRecovery || this.sourceConnectionLost || (!this.readerActive && this.readAttempted && this.deliveries.size)) {
      return "recovery_required";
    }
    if (awaitingEntry && awaitingEntry !== this.activeEntry) return "unavailable";
    if (this.stopRequested) return "stopping";
    if (this.generation !== marketGeneration()) return "recovery_required";
    if (this.readerActive) return this.streamRedisClient.status === "ready" ? "running" : "unavailable";
    return this.readAttempted ? "stopped" : "starting";
  }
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
    private readonly journalGeneration?: string,
    private readonly startupToken?: string,
    private readonly nativeCapability: NativeFinancialCapability = "none",
  ) {
    if (graphReference && !executionId) throw new Error("Reference history requires a bound streaming activation");
    this.executionId = executionId ?? "";
    this.group = hasMarketStream ? "strategy-group:" + this.executionId : "strategy-group";
    this.usesVariables = referencesVariables(nodes.map(node => node.values)) || nodes.some(isPersistentVariableEdit);
    this.streamRedisClient = createDedicatedStreamConnection(
      `Strategy-${workflowId}`, true,
    );
    this.streamKey = RedisKeys.strategyStream(userId, workflowId);
    const eligible = !journalGeneration && canObserveShadow(graphReference, reporting);
    if (eligible && graphReference) {
      this.shadow = shadowSession(userId, workflowId, this.executionId, graphReference, this.streamKey,
        this.group, this.streamRedisClient.options.db ?? 0);
    }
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
    }).finally(() => {
      this.readerActive = false;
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
        if (phase === "recoveryRequired") this.recoveryRequired("Indicator checkpoint unconfirmed");
        if (phase === "closed" || phase === "drained") return;
        if (phase !== "prepared") this.recoveryRequired("Managed stream gate state unverified");
        await wait(100, undefined, { signal: this.abortController.signal }).catch(error => {
          if (!this.stopRequested) throw error;
        });
      }
    }
    if (this.stopRequested || this.abortController.signal.aborted) return;
    if (this.graphReference) {
      const source = this.managedSource;
      try {
        this.verifyRoute();
        if (!source || await this.verifyManagedSource(source, false) !== 1) {
          throw new Error("Managed source binding changed");
        }
        this.verifyRoute();
      } catch { this.recoveryRequired("Managed stream source changed before the first read"); }
      if (this.stopRequested || this.abortController.signal.aborted) return;
    }
    this.running = true;
    if (!hasMarketStream && !this.graphReference) await this.reclaimPendingMessages();
    if (!this.stopRequested && !this.deliveries.size) {
      this.readerActive = true;
      await this.pollLoop();
    }
  }

  initialize(): Promise<void> {
    return this.startup ??= this.prepare().then(() => { this.initialized = true; });
  }

  private async prepare(): Promise<void> {
    await this.engine.initialize();
    if (this.graphReference) {
      try { await this.prepareManagedSource(); }
      catch { this.recoveryRequired("Managed stream startup ownership or cursor could not be confirmed"); }
      return;
    }
    if (!hasMarketStream) {
      if (this.journalGeneration) throw new Error("Live journal requires a dedicated market stream");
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
    if (this.journalGeneration) {
      const authority = ordinaryLiveJournal().bindOrdinaryReader(this.userId, this.workflowId,
        this.executionId, this.journalGeneration);
      this.journalAuthority = { ...authority, clientId: String(await this.streamRedisClient.call("CLIENT", "ID")) };
      await this.waitForJournalSource();
    }
  }

  private async prepareManagedSource(): Promise<void> {
    const reference = this.graphReference;
    if (!reference || !this.startupToken) throw new Error("Prepared stream owner required");
    const graph = `${reference.workflow_version_id}:${reference.source_workflow_revision}`;
    const prepared = () => streamHistoryGate(this.userId, this.workflowId, this.executionId, "readerSource", this.startupToken, graph);
    const binding = await prepared();
    const source = readerSource.parse(JSON.parse(binding));
    if (source.route !== marketStreamRoute() || source.stream !== this.streamKey || source.group !== this.group ||
        source.database !== (this.streamRedisClient.options.db ?? 0)) throw new Error("Prepared stream route changed");

    this.streamRedisClient.once("close", this.onManagedSourceClosed);
    if (hasMarketStream) {
      await this.streamRedisClient.connect();
      await verifyMarketReader(this.streamRedisClient);
    }
    if (this.nativeCapability !== "none") {
      const { verifyNativeFinancialTopology } = await import("../live/redis/nativeFinancialAuthority");
      try {
        const target = await verifyNativeFinancialTopology(this.nativeCapability === "required");
        if (target.server !== source.server || target.database !== source.database) {
          throw new Error("Native financial Redis target differs from the registered reader");
        }
        this.nativeTarget = target;
      } catch (error) {
        if (this.nativeCapability === "required") throw error;
      }
    }
    // Only the prepared reader creates a consumer. The lifecycle owns group creation.
    const claimed = await this.verifyManagedSource(source, true);
    if (claimed !== 1 || await prepared() !== binding) throw new Error("Prepared stream reader unconfirmed");
    this.managedSource = source;
    this.readerRegistration = binding;
    this.verifyRoute();
    if (this.journalGeneration) {
      if (!hasMarketStream) throw new Error("Live journal requires a dedicated market stream");
      const authority = ordinaryLiveJournal().bindOrdinaryReader(this.userId, this.workflowId,
        this.executionId, this.journalGeneration);
      if (authority.epoch !== source.server || authority.database !== source.database) throw new Error("Journal source changed");
      this.journalAuthority = { ...authority, clientId: String(await this.streamRedisClient.call("CLIENT", "ID")) };
      await this.waitForJournalSource();
    }
  }

  private verifyManagedSource(source: z.infer<typeof readerSource>, register: boolean) {
    return this.streamRedisClient.eval(`
      local server = ${streamHistoryRedisIdentity}
      if server ~= ARGV[1] or redis.call('TYPE', KEYS[1]).ok ~= 'stream' then return 0 end
      local groups = redis.call('XINFO', 'GROUPS', KEYS[1])
      if #groups ~= 1 then return 0 end
      local group = {}
      for i = 1, #groups[1], 2 do group[groups[1][i]] = groups[1][i+1] end
      if group.name ~= ARGV[2] or group['last-delivered-id'] ~= ARGV[3] or group.pending ~= 0 then return 0 end
      if ARGV[3] ~= '0-0' and #redis.call('XRANGE', KEYS[1], ARGV[3], ARGV[3], 'COUNT', 1) ~= 1 then return 0 end
      if ARGV[5] == 'register' then
        return redis.call('XGROUP', 'CREATECONSUMER', KEYS[1], ARGV[2], ARGV[4])
      end
      for _, consumer in ipairs(redis.call('XINFO', 'CONSUMERS', KEYS[1], ARGV[2])) do
        for i = 1, #consumer, 2 do
          if consumer[i] == 'name' and consumer[i+1] == ARGV[4] then return 1 end
        end
      end
      return 0
    `, 1, this.streamKey, source.server, this.group, source.cursor, this.consumerName, register ? "register" : "verify");
  }

  private async confirmJournalSource() {
    const expected = this.journalAuthority;
    this.verifyRoute();
    if (!expected || (this.streamRedisClient.options.db ?? 0) !== expected.database ||
        String(await this.streamRedisClient.call("CLIENT", "ID")) !== expected.clientId ||
        (await this.streamRedisClient.info("server")).match(/^run_id:([a-f0-9]{40})\r?$/m)?.[1] !== expected.epoch) {
      this.recoveryRequired("Live journal source changed");
    }
    this.verifyRoute();
  }

  private async waitForJournalSource(stage?: "admission" | "ack") {
    const waitForDurability = () => this.streamRedisClient.call("WAITAOF", 1, 0, 1000);
    const signal = this.abortController.signal;
    const reply = stage ? await measureLiveStage(`runner_${stage}_source_waitaof`, waitForDurability, sourceDurabilityOutcome, signal)
      : await waitForDurability();
    if (!Array.isArray(reply) || reply[0] !== 1) this.recoveryRequired("Live journal source durability is unconfirmed");
    if (stage) await measureLiveStage(`runner_${stage}_source_identity`, () => this.confirmJournalSource(), undefined, signal);
    else await this.confirmJournalSource();
  }

  // Local route continuity only. Full producer gap/admission fencing is L1A-3.
  private verifyRoute(messageId?: string): void {
    if (!hasMarketStream && !this.graphReference) return;
    try {
      marketStreamRoute();
      if (!this.sourceConnectionLost && this.generation === marketGeneration()) return;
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

  private rememberBatch(messages: [string, string[]][]): void {
    if (!this.graphReference && !hasMarketStream) return;
    for (const [id] of messages) this.deliveries.set(id, "unadmitted");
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
      if (!messages?.length || !this.running) return;

      const parsed = this.parseAndSortMessages(messages, captureStreamRead("reclaimed"));

      for (const item of parsed) {
        if (!this.running) break;
        await this.processMessage(item);
        if (this.deliveries.has(item.messageId)) return;
      }
    } catch (err) {
      if (this.interrupted) throw err;
      // Legacy readers tolerate Redis servers without XAUTOCLAIM.
      console.warn(
        "[WorkflowRunner] XAUTOCLAIM failed (non-fatal):",
        (err as Error).message,
      );
    }
  }

  private async pollLoop(): Promise<void> {
    while (this.running) {
      if (this.graphReference) {
        const phase = await streamHistoryGate(this.userId, this.workflowId, this.executionId, "phase");
        if (phase === "recoveryRequired") this.recoveryRequired("Indicator checkpoint unconfirmed");
        if (phase !== "open") break;
      }
      let results: [string, [string, string[]][]][] | null = null;
      let readTiming: StreamReadTiming | undefined;
      const readStartedAt = timingNow();
      let readOutcome = "error";

      try {
        if (this.stopRequested) break;
        this.verifyRoute();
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
        if (results?.length) {
          readTiming = captureStreamRead("new");
          for (const [, messages] of results) this.rememberBatch(messages);
        }
        readOutcome = results?.length ? "data" : "idle";
      } catch (err) {
        if (!this.running) {
          if (hasMarketStream || this.graphReference) this.interrupted = true;
          break;
        }
        if (hasMarketStream || this.graphReference) {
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

      if (!this.running) break;
      this.verifyRoute();
      if (!results?.length) continue;

      for (const [, messages] of results) {
        const parsed = this.parseAndSortMessages(messages, readTiming);

        for (const item of parsed) {
          if (!this.running) break;
          this.verifyRoute(item.messageId);
          await this.processMessage(item);
          if (this.deliveries.has(item.messageId)) return;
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
      this.activeEntry = message.messageId;
      const task = this.executeMessage(message, timing);
      this.activeMessage = task;
      try { await task; } finally {
        if (this.activeMessage === task) {
          this.activeMessage = undefined;
          this.activeEntry = undefined;
        }
      }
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

  private async executeMessage({ messageId, payload, fields }: StreamMessageWithSequence, timing?: LiveExecutionTiming): Promise<void> {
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
    const signal = this.abortController.signal;
    hintNativeTradeUpdate(this.userId, this.workflowId, envelope.data);

    // Reserve disk before atomically admitting the event on the activation gate.
    const journal = this.journalGeneration ? ordinaryLiveJournal() : undefined;
    let admission: Awaited<ReturnType<ReturnType<typeof ordinaryLiveJournal>["reserve"]>> | undefined;
    let reservation = "";
    let receipt = "";
    let committedReceipt: JournalReceipt | undefined;
    const graph = this.graphReference;
    const journalGate = (action: "journalAdmit" | "journalRecord" | "journalAck" | "journalCheckpointUnconfirmed" | "journalDeliveryUnresolved", checkpointUnconfirmed = false, redis?: Redis, stamp?: NativeSettlementStamp) => {
      if (!graph) throw new Error("Journal activation requires a pinned graph");
      return streamHistoryGate(this.userId, this.workflowId, this.executionId, action, reservation,
        `${graph.workflow_version_id}:${graph.source_workflow_revision}`, receipt, checkpointUnconfirmed, redis, false, stamp);
    };
    const retainJournalDelivery = async (checkpointUnconfirmed = false) => {
      if (!journal || !graph || admission?.kind !== "reserved") return;
      await journal.markOrdinaryDeliveryUnresolved(this.userId, this.workflowId, this.executionId,
        graph.workflow_version_id, graph.source_workflow_revision, admission.reservation)
        .catch(() => { countLive("journal_recovery", "local_commit_unconfirmed"); });
      await journalGate(checkpointUnconfirmed ? "journalCheckpointUnconfirmed" : "journalDeliveryUnresolved").catch(() => undefined);
    };
    if (journal && this.journalGeneration) {
      for (;;) {
        if (this.stopRequested || this.abortController.signal.aborted) return;
        const phase = await measureLiveStage("runner_activation_gate_check",
          () => streamHistoryGate(this.userId, this.workflowId, this.executionId, "phase"),
          phase => phase === "open" ? "success" : phase === "closed" || phase === "drained" ? "cancelled" : "unavailable", signal);
        if (phase !== "open") return;
        try {
          admission = await journal.reserve(this.journalGeneration, messageId);
          break;
        } catch (error) {
          if (LIVE_TIMING_ENABLED) countLive("runner_journal_reserve", error instanceof JournalAdmissionUnavailable
            ? "unavailable" : liveTimingFailure(error, signal));
          if (!(error instanceof JournalAdmissionUnavailable)) throw error;
          await wait(250);
        }
      }
      if (admission?.kind !== "reserved") this.recoveryRequired("Live journal event already executed", messageId);
      reservation = JSON.stringify(admission.reservation);
      try {
        await this.waitForJournalSource("admission");
        if (await measureLiveStage("runner_admission_delivery_owner", () => this.managedDelivery(messageId),
          reply => reply === 1 ? "success" : "unconfirmed", signal) !== 1) {
          this.recoveryRequired("Live journal delivery ownership changed", messageId);
        }
        const releaseAtCutoff = async () => {
          if (admission?.kind !== "reserved" || !this.startupToken || !this.readerRegistration) {
            throw new Error("Live journal cutoff proof unavailable");
          }
          await journal.releaseOrdinaryUnadmitted(admission.reservation, this.startupToken, this.readerRegistration);
        };
        if (this.stopRequested) {
          await releaseAtCutoff();
          return;
        }
        const gateStarted = timingNow();
        try {
          await journalGate("journalAdmit");
          observeStage("runner_journal_gate_admit", gateStarted);
        } catch (error) {
          if (LIVE_TIMING_ENABLED) observeStage("runner_journal_gate_admit", gateStarted,
            this.stopRequested ? "cancelled" : liveTimingFailure(error, signal));
          // Closing the gate may win while the local reservation is being
          // written. Release only on positive no-admission proof; uncertainty
          // still follows the original reconciliation path.
          await releaseAtCutoff().catch(() => { throw error; });
          return;
        }
        this.deliveries.set(messageId, "admitted");
      } catch (error) {
        await retainJournalDelivery();
        throw error;
      }
    }

    let runId: string;
    let referenceEvent: EventId | undefined;
    let referenceBinding: SourceBinding | undefined;
    if (admission?.kind === "reserved") {
      runId = admission.reservation.run;
    } else if (graph) {
      const entry = parseRedisEntryId(messageId);
      const source = this.managedSource;
      const registration = this.startupToken;
      if (!entry || !source || !registration) this.recoveryRequired("Managed delivery identity unavailable", messageId);
      referenceBinding = {
        provenance: { activation: { tenantId: this.userId, workflowId: this.workflowId, reportingActivationId: this.executionId,
          workflowVersionId: graph.workflow_version_id, graphRevision: graph.source_workflow_revision },
          streamKey: source.stream, consumerGroup: source.group, generation: registration },
        authority: { epoch: source.server, database: source.database },
      };
      const identity = deriveEventIdentity(referenceBinding.provenance, entry);
      runId = identity.runId;
      referenceEvent = identity.eventId;
    } else {
      runId = randomUUID();
    }
    const started = journal ? new Date().toISOString() : undefined;
    if (timing?.trace) timing.trace.runId = runId;
    const admissionStartedAt = timingNow();
    let admissionOutcome = journal ? "success" : "error";
    if (!journal) {
      try {
        const previous = this.deliveries.get(messageId);
        if (previous) this.deliveries.set(messageId, "unknown");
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
          messageId,
        );
        if (created && this.shadow) rememberShadowRun(this.shadow, runId, messageId);
        // A failed admission response is not positive proof that no descriptor exists.
        if (previous && created) this.deliveries.set(messageId, "admitted");
        if (!created && graph) {
          const phase = await streamHistoryGate(this.userId, this.workflowId, this.executionId, "phase");
          if (phase === "closed" && previous === "unadmitted" && this.startupToken) {
            // A negative result alone is ambiguous (for example a duplicate
            // descriptor). Prove absence of the exact run under the closed gate.
            await streamHistoryGate(this.userId, this.workflowId, this.executionId, "referenceUnadmitted",
              encodeReferenceCheckpointMarker(runId, messageId), `${graph.workflow_version_id}:${graph.source_workflow_revision}`, this.startupToken);
            this.deliveries.set(messageId, "unadmitted");
            return;
          }
          if (this.abortController.signal.aborted || phase === "closed" || phase === "drained") return;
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
    }

    // Each admitted delivery owns this fence through graph execution and settlement.
    const financialFence = createLiveFinancialFence(await (async () => {
      const { nativeTarget, readerRegistration, startupToken } = this;
      if (!nativeTarget || !graph || !readerRegistration || !startupToken) return;
      return measureLiveStage("runner_financial_delivery_binding", async () => {
        const local = admission?.kind === "reserved" ? admission.reservation : undefined;
        const binding = local ? journal?.nativeSourceBinding(local) : referenceBinding;
        const event = local ? local.event as EventId : referenceEvent;
        if (!binding || !event) this.recoveryRequired("Native financial delivery binding unavailable", messageId, runId);
        const { nativeFinancialDelivery } = await import("../live/redis/nativeFinancialAuthority");
        return nativeFinancialDelivery(nativeTarget, {
          userId: this.userId, workflowId: this.workflowId, activationId: this.executionId,
          graph: `${graph.workflow_version_id}:${graph.source_workflow_revision}`, owner: startupToken,
          server: nativeTarget.server, binding: readerRegistration, stream: this.streamKey,
          group: this.group, consumer: this.consumerName, entry: messageId, runId, reservation,
          // Ordinary runners do not receive the protected portfolio's allocation authority.
          allocationPolicy: "broker-managed-v1",
        }, binding, event, fields, () => !this.stopRequested && !this.interrupted && !this.sourceConnectionLost &&
          !signal.aborted && this.generation === marketGeneration() &&
          this.activeEntry === messageId && this.deliveries.get(messageId) === "admitted");
      }, undefined, signal);
    })());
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
      this.engine.setLiveFinancialFence(financialFence);
      if (timing) this.engine.setLiveTiming(timing);

      // Preload trigger node results with actual stream data so downstream
      // nodes can reference them (e.g. $('OnBar').json.data)
      const triggerOutput = resultSuccess(envelope.data);
      const preload: Record<string, any> = {};
      for (const triggerId of this.triggerNodeIds) {
        preload[triggerId] = triggerOutput;
      }
      this.engine.preloadResults(preload);
      // Admission can wait on storage. Recheck connection continuity before any node can submit effects.
      this.verifyRoute(messageId);
      if (graph && !journal) {
        if (await measureLiveStage("runner_admission_delivery_owner", () => this.managedDelivery(messageId),
          reply => reply === 1 ? "success" : "unconfirmed", signal) !== 1) {
          this.recoveryRequired("Live delivery ownership changed", messageId, runId);
        }
        this.verifyRoute(messageId);
      }
    } catch (error) {
      this.observeExecution(timing, messageId, admissionOutcome);
      await retainJournalDelivery();
      throw error; // Preserve the existing pending-event behavior on preparation failure.
    }

    let recorded = false;
    let needsReconciliation = false;
    let knownFinancialFailure = false;
    let checkpointUnconfirmed = true;
    try {
      // Execute from downstream nodes only — trigger executors are skipped
      let executionResult: WorkflowExecutionResult;
      try {
        let checkpointReports = 0;
        let checkpointConfirmed = false;
        executionResult = await this.engine.executeFromEntries(
          { data: envelope.data },
          this.downstreamEntryIds,
          checkpoint => {
            checkpointReports++;
            checkpointConfirmed = checkpoint === "confirmed" || checkpoint === "no_write_needed";
          },
        );
        checkpointUnconfirmed = checkpointReports !== 1 || !checkpointConfirmed;
        if (financialFence.failure) {
          executionResult = { ...executionResult, success: false, error: financialFence.failure };
        }
        if (timing) timing.outcome = executionResult.success ? "success" : executionResult.error?.code === "CANCELLED" ? "cancelled" : "failed";
      } catch (error) {
        needsReconciliation = true;
        if (timing) timing.outcome = this.abortController.signal.aborted ? "cancelled" : "failed";
        throw error;
      } finally {
        this.observeExecution(timing, messageId, admissionOutcome);
      }

      // A failed graph or a failed node does not prove that no broker effect occurred.
      if (graph || journal) {
        const failed = Object.entries(executionResult.nodeResults).filter(([, node]) => node.status === "error" || node.status === "cancelled");
        const known = failed.length > 0 && failed.every(([id, node]) =>
          node.status === "error" && (financialFence.native?.isKnownFailure(id, node.details?.code) ||
            financialFence.native?.isTerminalIncompleteSplit(id, node.details?.code)));
        knownFinancialFailure = !executionResult.success && executionResult.resultFinalized === true &&
          executionResult.error?.code === "NODE_FAILED" && known;
        needsReconciliation = (!executionResult.success && !knownFinancialFailure) || (failed.length > 0 && !known);
      }
      if (journal && admission && started) {
        const status = executionResult.success ? "success" : executionResult.error?.code === "CANCELLED" ? "cancelled" : "failed";
        const accepted = admission;
        committedReceipt = await measureLiveStage("runner_journal_receipt", () => journal.record(accepted, {
          entry: messageId, status, started_at: started, completed_at: new Date().toISOString(),
          node_count: this.serializedSnapshot.node_count!, edge_count: this.serializedSnapshot.edge_count!,
          variable_revision: this.engine.variableRevision ?? "0",
          error_message: executionResult.error?.message?.slice(0, 4096) ?? null,
          result: Buffer.from(stringifyWorkflowRunResult(executionResult)),
        }, checkpointUnconfirmed), undefined, signal);
        receipt = JSON.stringify(committedReceipt);
        await measureLiveStage("runner_journal_record_gate", () => journalGate("journalRecord", checkpointUnconfirmed), undefined, signal);
        recorded = true;
      } else {
        const checkpointEntry = checkpointUnconfirmed ? messageId : undefined;
        recorded = executionResult.success ? await this.recordSuccess(runId, executionResult, checkpointEntry) : await this.recordFailure(
          runId,
          new Error(executionResult.error?.message ?? "Workflow execution failed"),
          executionResult,
          checkpointEntry,
        );
      }
    } catch {
      // Preserve the admitted obligation when execution or the outcome write is ambiguous.
    }

    if (!recorded && timing) timing.outcome = "outcome_error";
    if (timing?.trace) timing.trace.outcomeRecorded = recorded;
    markLiveTrace(timing, "outcomeWriteSettled");
    if (!recorded || checkpointUnconfirmed || needsReconciliation || financialFence.failure) {
      await retainJournalDelivery(checkpointUnconfirmed);
    }
    if (checkpointUnconfirmed) {
      if (!recorded && !journal && graph) {
        // The admitted descriptor may still be queued if the engine rejected or the terminal reply was lost.
        await streamHistoryGate(this.userId, this.workflowId, this.executionId, "referenceCheckpointUnconfirmed",
          encodeReferenceCheckpointMarker(runId, messageId), `${graph.workflow_version_id}:${graph.source_workflow_revision}`)
          .catch(() => undefined);
      }
      if (timing) timing.outcome = "checkpoint_unconfirmed";
      this.recoveryRequired("Indicator checkpoint unconfirmed", messageId, runId);
    }
    if (financialFence.failure) this.recoveryRequired(financialFence.failure.message, messageId, runId);
    if (needsReconciliation) this.recoveryRequired("Live execution outcome needs reconciliation", messageId, runId);
    if (!recorded) this.recoveryRequired("Terminal outcome unconfirmed", messageId, runId);
    // Phase 6: Ack
    let acknowledged: boolean;
    try {
      if (journal && (admission?.kind !== "reserved" || !committedReceipt)) {
        throw new Error("Journal settlement requires the exact committed receipt");
      }
      const referenceMarker = encodeReferenceCheckpointMarker(runId, messageId);
      const financial = financialFence.native;
      const settlement = await (financial && measureLiveStage("runner_financial_settlement_stage",
        () => financial.stageSettlement(receipt || referenceMarker), evidence => evidence ? "success" : "no_effect", signal));
      acknowledged = await this.ack(messageId, timing, runId);
      if (acknowledged && journal && admission?.kind === "reserved" && committedReceipt) {
        await measureLiveStage("runner_journal_ack_gate", async () => {
          if (financial && settlement) await financial.settleGate(settlement, (redis, stamp) => journalGate("journalAck", false, redis, stamp));
          else await journalGate("journalAck");
        }, undefined, signal);
        const { reservation } = admission;
        const recordedReceipt = committedReceipt;
        await measureLiveStage("runner_journal_settlement",
          () => journal.settleOrdinaryDelivery(reservation, recordedReceipt, settlement), undefined, signal);
      } else if (acknowledged && graph && !journal) {
        const settle = (redis?: Redis, stamp?: NativeSettlementStamp) => streamHistoryGate(this.userId, this.workflowId, this.executionId, "referenceAck",
          referenceMarker, `${graph.workflow_version_id}:${graph.source_workflow_revision}`, settlement?.referenceDigest ?? "", false, redis, knownFinancialFailure, stamp);
        if (financial && settlement) {
          await financial.settleGate(settlement, settle);
          await financial.confirmReferenceSettlement(settlement);
        } else await settle();
      }
      if (acknowledged && settlement) await financial?.compactSettled().catch(() => countLive("native_financial_retirement", "unconfirmed"));
    } catch {
      await retainJournalDelivery();
      this.recoveryRequired("Live delivery settlement unconfirmed", messageId, runId);
    }
    if (!acknowledged && timing) {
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
    checkpointUnconfirmedEntry?: string,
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
          checkpointUnconfirmedEntry,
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
    checkpointUnconfirmedEntry?: string,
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
          checkpointUnconfirmedEntry,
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

  private managedDelivery(messageId: string, acknowledge = false) {
    const server = this.journalAuthority?.epoch ?? this.managedSource?.server;
    if (!server) throw new Error("Managed stream source unconfirmed");
    return this.streamRedisClient.eval(`
      local server = ${streamHistoryRedisIdentity}
      if server ~= ARGV[3] then return 0 end
      local pending = redis.call('XPENDING', KEYS[1], ARGV[1], ARGV[2], ARGV[2], 1)
      if #pending ~= 1 or pending[1][1] ~= ARGV[2] or pending[1][2] ~= ARGV[4] or pending[1][4] ~= 1 then return 0 end
      if ARGV[5] == 'ack' then return redis.call('XACK', KEYS[1], ARGV[1], ARGV[2]) end
      return 1
    `, 1, this.streamKey, this.group, messageId, server, this.consumerName, acknowledge ? "ack" : "verify");
  }

  private async ack(messageId: string, timing?: LiveExecutionTiming, runId?: string): Promise<boolean> {
    const startedAt = timingNow();
    const signal = this.abortController.signal;
    let outcome: "success" | "missing" | "error" = "error";
    try {
      this.verifyRoute(messageId);
      if (this.journalAuthority) await measureLiveStage("runner_ack_source_precheck", () => this.confirmJournalSource(), undefined, signal);
      const acknowledged = this.graphReference || this.journalAuthority
        ? await measureLiveStage("runner_ack_delivery_owner", () => this.managedDelivery(messageId, true),
          reply => typeof reply !== "number" ? "error" : reply > 0 ? "success" : "missing", signal)
        : await this.streamRedisClient.xack(this.streamKey, this.group, messageId);
      if (typeof acknowledged !== "number") throw new Error("Malformed acknowledgement");
      if (acknowledged > 0 && this.journalAuthority) await this.waitForJournalSource("ack");
      else if (acknowledged > 0 && this.nativeTarget) {
        const durable = await measureLiveStage("runner_ack_source_waitaof", () => this.streamRedisClient.call("WAITAOF", 1, 0, 1000),
          sourceDurabilityOutcome, signal);
        const expectedServer = this.nativeTarget.server;
        if (!Array.isArray(durable) || durable[0] !== 1 || !await measureLiveStage("runner_ack_source_identity",
          async () => (await this.streamRedisClient.info("server")).match(/^run_id:([a-f0-9]{40})\r?$/m)?.[1] === expectedServer,
          matches => matches ? "success" : "unconfirmed", signal)) {
          throw new Error("Native financial acknowledgement durability is unconfirmed");
        }
      }
      if (acknowledged > 0 && this.graphReference) this.verifyRoute(messageId);
      outcome = acknowledged > 0 ? "success" : "missing";
      if (acknowledged > 0) this.deliveries.delete(messageId);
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
    if (this.stopTask) {
      if (this.stopOwner !== stopToken) throw new Error("Streaming stop owner changed");
      return this.stopTask;
    }
    this.stopOwner = stopToken;
    this.stopTask = this.stopRunner(stopToken).catch(error => {
      if (this.stopRequested) this.stopIncomplete = true;
      throw error;
    }).finally(() => {
      this.stopTask = undefined;
      this.stopOwner = undefined;
    });
    return this.stopTask;
  }

  private async verifyCutoff(stopToken: string): Promise<void> {
    const graph = this.graphReference;
    if (!graph) throw new Error("Streaming runner has no graph binding");
    const phase = await streamHistoryGate(this.userId, this.workflowId, this.executionId, "verifyStop", stopToken,
      `${graph.workflow_version_id}:${graph.source_workflow_revision}`);
    if (phase !== "closed") throw new Error("Streaming cutoff is no longer owned");
  }

  private async stopRunner(stopToken?: string): Promise<void> {
    if (stopToken) await this.verifyCutoff(stopToken);
    const progress: NonNullable<WorkflowRunner["stopProgress"]> = this.stopProgress ??= {
      eligible: this.initialized && (this.running || !this.readAttempted),
      active: this.activeMessage,
    };
    this.stopRequested = true;
    this.running = false;
    if (!progress.joined) {
      if (!progress.active) this.abortController.abort();
      if (!stopToken && progress.active) {
        const phase = this.graphReference && await streamHistoryGate(this.userId, this.workflowId, this.executionId, "phase");
        if (phase !== "closed" && phase !== "drained") {
          progress.eligible = false;
          this.abortController.abort();
        }
      }
      if (progress.active) {
        await this.joinTask(progress.active, 2000);
        progress.active = undefined;
      }
      this.abortController.abort();
      if (this.readerTask) await this.joinTask(this.readerTask, POLL_BLOCK_MS + 1000);
      progress.joined = true;
    }
    if (!this.interrupted && this.deliveries.size && stopToken && progress.eligible && hasMarketStream &&
        this.graphReference && this.managedSource && this.readerRegistration &&
        [...this.deliveries.values()].every(status => status === "unadmitted")) {
      await this.verifyCutoff(stopToken);
      this.verifyRoute();
      if (this.journalAuthority) await this.confirmJournalSource();
      const ids = [...this.deliveries.keys()];
      const retired = await retireUnexecutedMarketData(this.streamRedisClient, {
        userId: this.userId, workflowId: this.workflowId, activationId: this.executionId,
        graph: `${this.graphReference.workflow_version_id}:${this.graphReference.source_workflow_revision}`,
        stopToken, route: this.managedSource.route, pending: { ids, binding: this.readerRegistration },
      });
      this.verifyRoute();
      await this.verifyCutoff(stopToken);
      if (this.journalAuthority) await this.confirmJournalSource();
      for (const id of ids) this.deliveries.delete(id);
      console.info("[WorkflowRunner] Retired unexecuted stream deliveries at stop", { workflowId: this.workflowId, activationId: this.executionId, retired });
    }
    // The reader and active execution have joined. Release only a single
    // recorded journal delivery to the adapter; it must still prove the
    // producer stopped and settle financial/source obligations before drain.
    if (!progress.recoveryHandoff && stopToken && this.interrupted && this.initialized &&
        hasMarketStream && this.graphReference && this.managedSource && this.journalGeneration) {
      // A single journal reservation may be surrounded by other entries from
      // the same fetched batch. None of those siblings can have begun admission.
      const admitted = [...this.deliveries].filter(([, status]) => status === "admitted");
      if (admitted.length === 1 && [...this.deliveries.values()].every(status => status !== "unknown")) {
        const [entry] = admitted[0];
        await this.verifyCutoff(stopToken);
        this.verifyRoute();
        await ordinaryLiveJournal().releaseOrdinaryReaderForStop(this.userId, this.workflowId, this.executionId,
          this.journalGeneration, entry, stopToken,
          `${this.graphReference.workflow_version_id}:${this.graphReference.source_workflow_revision}`);
        progress.recoveryHandoff = true;
      }
    }
    if ((this.interrupted || this.deliveries.size) && !progress.recoveryHandoff) {
      process.stderr.write(JSON.stringify({ activationId: this.executionId, workflowId: this.workflowId,
        stage: "reader", deliveries: [...this.deliveries], recoveryRequired: true }) + "\n");
      throw new Error("Live deliveries require reconciliation");
    }
    if (stopToken) {
      await this.verifyCutoff(stopToken);
      this.verifyRoute();
    }
    if (!progress.flushed) {
      try {
        await FillSyncWorker.flushWorkflow(this.userId, this.workflowId, this.executionId);
        progress.flushed = true;
      } catch (error) {
        if (!stopToken) throw error;
        // Reporting retains its own pending writes and retries independently.
        // A joined, fenced runner must not stay active due to reporting errors.
        console.warn("[WorkflowRunner] Stopped activation reporting flush deferred", { workflowId: this.workflowId, activationId: this.executionId });
      }
    }
    try {
      if (!progress.destroyed) {
        this.engine.destroy();
        progress.destroyed = true;
      }
      if (!progress.retired) {
        PortfolioManager.retireInstance(this.userId, this.executionId);
        progress.retired = true;
      }
    } catch {
      this.recoveryRequired("Runner resource retirement uncertain");
    }
    if (!progress.cleaned) {
      try {
        await this.cleanupRunnerKeys();
        progress.cleaned = true;
      } catch (error) {
        if (!stopToken) throw error;
        // The lifecycle retries activation-scoped cleanup after durable stop.
        console.warn("[WorkflowRunner] Stopped activation runtime cleanup deferred", { workflowId: this.workflowId, activationId: this.executionId });
      }
    }
    if (!progress.disconnected) {
      this.streamRedisClient.removeListener("close", this.onManagedSourceClosed);
      if (hasMarketStream) this.streamRedisClient.disconnect();
      else if (this.streamRedisClient.status !== "end") await this.streamRedisClient.quit();
      progress.disconnected = true;
    }
    if (this.graphReference && this.initialized && !stopToken) {
      // Local process shutdown can release resources, but cannot attest a live cutoff.
      this.stopIncomplete = true;
      return;
    }
    if (progress.recoveryHandoff) {
      // Do not claim a runner stop marker while the admitted delivery remains.
      // The adapter will create it only after durable ACK and journal settlement.
      if (!stopToken) throw new Error("Journal recovery handoff requires explicit stop");
      await this.verifyCutoff(stopToken);
      progress.handoffComplete = true;
      this.stopIncomplete = true;
      return;
    }
    if (stopToken && !progress.eligible) throw new Error("Live runner stop eligibility unverified");
    if (progress.eligible && (hasMarketStream || stopToken)) {
      await this.confirmStopMarker(stopToken, !!progress.confirmed);
      progress.confirmed = true;
    }
    this.stopIncomplete = false;
    if (this.usesVariables) {
      // A successful teardown bounds the interruption marker; incomplete stops retain it.
      await withActivationRedis(client => client.expire(RedisKeys.liveEphemeralActivation(this.userId, this.workflowId, this.executionId), 86400)).catch(() => { /* Retain the marker if expiry cannot be scheduled. */ });
    }
  }

  private async joinTask(task: Promise<void>, timeout: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([task.catch(() => { this.interrupted = true; }), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Streaming reader has not settled")), timeout);
      })]);
    } finally { if (timer) clearTimeout(timer); }
  }

  private async confirmStopMarker(stopToken: string | undefined, alreadyConfirmed: boolean): Promise<void> {
    const check = async (verifyOnly: boolean) => {
      if (stopToken) await this.verifyCutoff(stopToken);
      this.verifyRoute();
      if (!hasMarketStream) {
        const key = REDIS_CHANNELS.sharedStopProof(this.userId, this.workflowId, this.executionId, "runner");
        return await getRedisQueue().eval(`
          local server = string.match(redis.call('INFO', 'server'), 'run_id:(%w+)')
          if not server or (ARGV[3] ~= '' and server ~= ARGV[3])
            or redis.call('XPENDING', KEYS[1], ARGV[1])[1] ~= 0 then return 0 end
          if redis.call('GET', KEYS[2]) == server then return 1 end
          if ARGV[2] == 'verify' then return 0 end
          redis.call('SET', KEYS[2], server, 'EX', 86400)
          return 1
        `, 2, this.streamKey, key, this.group, verifyOnly ? "verify" : "write", this.managedSource?.server ?? "") === 1;
      }
      const confirmed = await getMarketStreamRedis().eval(`
        if ARGV[4] ~= '' and ${streamHistoryRedisIdentity} ~= ARGV[4] then return 0 end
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
        if redis.call('XPENDING', KEYS[1], ARGV[1])[1] ~= 0 then return 0 end
        if stopped then return 1 end
        if ARGV[3] == 'verify' then return 0 end
        return redis.call('XGROUP', 'CREATECONSUMER', KEYS[1], ARGV[1], 'coreza:runner-stopped')
      `, 1, this.streamKey, this.group, this.consumerName, verifyOnly ? "verify" : "write", this.managedSource?.server ?? "");
      return confirmed === 1;
    };
    const confirmed = await check(alreadyConfirmed).catch(() => check(true));
    this.verifyRoute();
    if (stopToken) await this.verifyCutoff(stopToken);
    if (!confirmed) throw new Error("Live runner stop proof unverified. Reconcile before reactivation.");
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

