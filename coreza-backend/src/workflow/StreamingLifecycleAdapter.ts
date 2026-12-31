import { resolveSymbols } from "../brokers/helpers";
import { FillSyncWorker } from "../workers/FillSyncWorker";
import { getRedisCache, getRedisQueue, getMarketStreamRedis, hasMarketStream, marketGeneration, marketStreamRoute } from "../config/redis";
import { REDIS_CHANNELS } from "../config/redisChannels";
import { createError } from "../middleware/errorHandler";
import { getSourceMapping, MarketSource } from "../brokers";
import {
  getTradingStreamsForSource,
  isTradingSource as checkIsTradingSource,
} from "../brokers/capabilities";
import { WorkflowEdge, WorkflowNode } from "../nodes/types";
import { RegistrationService } from "../services/RegistrationService";
import { bullMqJobQueue as jobQueue } from "../infra/jobQueue/jobQueueManager";
import { SubscriptionService } from "../services/SubscriptionService";
import { resolveStreamSourceId } from "./subscriptionPolicy";
import { classifyTrigger, findStreamingDataNodes } from "./triggerClassifier";
import { parseRedisEntryId } from "../live/eventIdentity";
import { streamHistoryGate, streamHistoryRedisIdentity, STOP_RETIREMENT_FIELD } from "../utils/streamHistoryGate";
import { retireStoppedJournalCheckpoint, retireUnexecutedMarketData } from "../utils/streamStopRetirement";
import { assertManagedFinancialCapabilities } from "../live/managedFinancialCapabilities";
import { RedisKeys } from "../infra/redisKeys";
import logger from "../utils/logger";
import { MAX_LISTENERS_PER_USER } from "../config/streaming";
import { OrderOwnerRegistry } from "../services/OrderOwnerRegistry";
import { withActivationRedis } from "../variables/ActivationRegistry";

const ORDER_UPDATE_MARKERS = new Set([
  "trade_updates",
  "ORDER_TRADE_UPDATE",
  "ALGO_UPDATE",
  "executionReport",
  "account_activity",
  "order_alert",
]);

const NEWS_MARKERS = new Set(["news"]);

function normalizeStreamTypeList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map((streamType) => String(streamType).trim()).filter(Boolean);
  }
  if (typeof value === "string") {
    return value
      .split(",")
      .map((streamType) => streamType.trim())
      .filter(Boolean);
  }
  return [];
}

function toMarketSource(
  source: MarketSource | `${MarketSource}_${string}` | null,
): MarketSource | null {
  if (!source) {
    return null;
  }

  return getSourceMapping(source).gatewaySource;
}

function getTradingNativeStreams(
  source: string,
  marketType?: string,
): string[] {
  return getTradingStreamsForSource(source, marketType);
}

function isTradingSource(source: string): boolean {
  return checkIsTradingSource(source);
}

// Stop and the next reservation must agree on the same cursor, including
// retained acknowledged history. XPENDING alone excludes undelivered entries.
const streamCursor = `
  local function drainedCursor(key, expected)
    local groups = redis.call('XINFO', 'GROUPS', key)
    if #groups ~= 1 then return nil end
    local group = {}
    for i = 1, #groups[1], 2 do group[groups[1][i]] = groups[1][i+1] end
    local name, cursor = group.name, group['last-delivered-id']
    if not name or not cursor or (expected and name ~= expected) then return nil end
    if redis.call('XPENDING', key, name)[1] ~= 0 then return nil end
    if cursor ~= '0-0' and #redis.call('XRANGE', key, cursor, cursor, 'COUNT', 1) ~= 1 then return nil end
    if #redis.call('XRANGE', key, '(' .. cursor, '+', 'COUNT', 1) ~= 0 then return nil end
    return cursor, name
  end
  local function dedicatedStopped(key, name, owner)
    local runner, producer, owned = false, false, false
    for _, consumer in ipairs(redis.call('XINFO', 'CONSUMERS', key, name)) do
      for i = 1, #consumer, 2 do
        if consumer[i] == 'name' then
          local id = consumer[i+1]
          if id == 'coreza:runner-stopped' then runner = true
          elseif id == 'coreza:producer-stopped' then producer = true
          elseif id == owner then owned = true
          else return false end
        end
      end
    end
    return runner and producer and owned
  end
`;

export class StreamingLifecycleAdapter {
  private async deleteByPattern(pattern: string): Promise<void> {
    const redis = getRedisCache();
    let cursor = "0";

    do {
      const [nextCursor, keys] = await redis.scan(
        cursor,
        "MATCH",
        pattern,
        "COUNT",
        100,
      );
      cursor = nextCursor;

      if (keys.length > 0) {
        await redis.del(...keys);
      }
    } while (cursor !== "0");
  }

  private async clearSessionData(
    userId: string,
    workflowId: string,
    streaming = false,
  ): Promise<void> {
    await FillSyncWorker.flushWorkflow(userId, workflowId);
    // A stop request does not prove the writer quiesced. Retain the stream and
    // order evidence, even when the pending count happens to be zero.
    if (streaming) return;
    await this.deleteByPattern(RedisKeys.order(userId, workflowId, "*"));
    await this.deleteByPattern(RedisKeys.orderReverse(userId, workflowId, "*"));
  }

  async activateStreaming(
    userId: string,
    workflowId: string,
    triggerNode: WorkflowNode,
    allNodes: WorkflowNode[],
    allEdges: WorkflowEdge[],
    requestedId: string,
    startupToken: string | undefined,
    graph: string,
  ): Promise<string> {
    const executionId = requestedId;
    if (!executionId || !startupToken) throw new Error("Streaming activation requires a prepared execution ID");
    assertManagedFinancialCapabilities(allNodes, allEdges, triggerNode.id);
    await this.clearSessionData(userId, workflowId, true);
    const redis = getRedisCache();
    const nodeValues = ((
      triggerNode as WorkflowNode & {
        values?: {
          scope?: string;
          onlyClosedBars?: boolean;
          symbols?: unknown;
          stream_type?: string[] | string;
          stream_types?: string[] | string;
          credential_id?: string;
          exchange?: string;
          feed?: string;
          environment?: string;
          assetType?: string;
          marketType?: string;
          contractType?: string;
          interval?: string;
          depth_levels?: number;
          crypto_base?: string;
          crypto_quote?: string;
        };
      }
    ).values || {}) as {
      mode: string;
      scope?: string;
      onlyClosedBars?: boolean;
      symbols?: unknown;
      stream_type?: string[] | string;
      stream_types?: string[] | string;
      credential_id?: string;
      exchange?: string;
      feed?: string;
      environment?: string;
      assetType?: string;
      marketType?: string;
      contractType?: string;
      interval?: string;
      depth_levels?: number;
      crypto_base?: string;
      crypto_quote?: string;
    };

    const sourceId = resolveStreamSourceId(triggerNode);
    if (!sourceId) {
      throw createError("Unknown streaming source", 400);
    }

    // --- Resolve symbols (standard + crypto fallback) ---
    const symbols = resolveSymbols(sourceId, {
      assetType: nodeValues.assetType, symbols: nodeValues.symbols,
      cryptoBase: nodeValues.crypto_base, cryptoQuote: nodeValues.crypto_quote,
      preferSymbols: true,
    });

    const streamType = normalizeStreamTypeList(
      nodeValues.stream_type ?? nodeValues.stream_types,
    );
    // Split trading lifecycle marker from market stream types
    const hasOrderUpdate = streamType.some((streamName) =>
      ORDER_UPDATE_MARKERS.has(streamName),
    );
    const hasNews = streamType.some((streamName) =>
      NEWS_MARKERS.has(streamName),
    );

    const { marketstreamType, tradingstreamType, newsStreamType } =
      streamType.reduce(
        (acc, t: string) => {
          if (ORDER_UPDATE_MARKERS.has(t)) {
            acc.tradingstreamType.push(t);
          } else if (NEWS_MARKERS.has(t)) {
            acc.newsStreamType.push(t);
          } else {
            acc.marketstreamType.push(t);
          }
          return acc;
        },
        {
          marketstreamType: [] as string[],
          tradingstreamType: [] as string[],
          newsStreamType: [] as string[],
        },
      );

    const environment = nodeValues.environment as string;
    const subscriptionScope: "workflow" | "global" =
      nodeValues.scope === "global" ? "global" : "workflow";

    const subscribeReady = async (params: Parameters<typeof SubscriptionService.subscribe>[0]) => {
      const result = await SubscriptionService.subscribe(params);
      if (!result.success) throw new Error(result.error || "Stream subscription failed");
      return result;
    };

    if (nodeValues.mode !== "listen") {
      // --- Subscribe FIRST, then wait for readiness, then register ---

      // 1. Subscribe to trading source for order updates
      if (hasOrderUpdate) {
        const baseName = triggerNode.subCategory;
        const tradingSourceId = `${baseName}_trading`;
        await subscribeReady({
          source: tradingSourceId,
          userId,
          workflowId,
          nodeId: triggerNode.id,
          credentialId: nodeValues.credential_id || "",
          symbols: ["*"],
          streamType: tradingstreamType,
          environment,
          assetType: nodeValues.assetType,
          marketType: nodeValues.marketType,
          contractType: nodeValues.contractType as
            | "perpetual"
            | "current_quarter"
            | "next_quarter"
            | undefined,
          scope: subscriptionScope,
          targetWorkflowId: workflowId,
        });
      }

      // 1b. Subscribe to dedicated news source when selected
      if (hasNews) {
        const baseName = triggerNode.subCategory;
        const newsSourceId = `${baseName}_news`;
        await subscribeReady({
          source: newsSourceId,
          userId,
          workflowId,
          nodeId: triggerNode.id,
          credentialId: nodeValues.credential_id || "",
          symbols,
          streamType: newsStreamType.length > 0 ? newsStreamType : ["news"],
          feed: nodeValues.feed,
          environment,
          assetType: nodeValues.assetType,
          marketType: nodeValues.marketType,
          contractType: nodeValues.contractType as
            | "perpetual"
            | "current_quarter"
            | "next_quarter"
            | undefined,
          scope: subscriptionScope,
          targetWorkflowId: workflowId,
        });
      }

      // 2. Subscribe to market/crypto streams
      if (
        symbols.length > 0 &&
        (marketstreamType.length > 0 || (!hasOrderUpdate && !hasNews))
      ) {
        const marketSubscribeParams = {
          source: sourceId,
          userId,
          workflowId,
          nodeId: triggerNode.id,
          credentialId: nodeValues.credential_id || "",
          symbols,
          streamType: marketstreamType.length > 0 ? marketstreamType : undefined,
          exchange: nodeValues.exchange,
          feed: nodeValues.feed,
          environment,
          assetType: nodeValues.assetType,
          marketType: nodeValues.marketType,
          contractType: nodeValues.contractType as
            | "perpetual"
            | "current_quarter"
            | "next_quarter"
            | undefined,
          interval: nodeValues.interval,
          depth_levels:
            nodeValues.depth_levels !== undefined
              ? String(nodeValues.depth_levels)
              : undefined,
          scope: subscriptionScope,
          targetWorkflowId: workflowId,
        };

        await subscribeReady(marketSubscribeParams);
      }
    }

    // Rate limit check for test listener
    const allowed =
      await RegistrationService.checkAndIncrementListenerCount(userId);

    if (!allowed) {
      throw new Error(
        `⚠️ [ExecuteStreamNode] User ${userId} exceeded max test listeners (${MAX_LISTENERS_PER_USER})`,
      );
    }

    let listenerKey: string | undefined;
    try {
      // Create listener
      listenerKey = await RegistrationService.createListener({
        userId,
        workflowId,
        nodeId: triggerNode.id,
        source: sourceId,
        mode: nodeValues.mode,
        scope: nodeValues.scope || "workflow",
        environment,
        symbols: symbols,
        streamTypes: streamType,
        assetType: nodeValues.assetType,
        marketType: nodeValues.marketType,
        contractType: nodeValues.contractType as
          | "perpetual"
          | "current_quarter"
          | "next_quarter"
          | undefined,
        interval: nodeValues.interval,
        depth_levels:
          nodeValues.depth_levels !== undefined
            ? String(nodeValues.depth_levels)
            : undefined,
      });

      await streamHistoryGate(userId, workflowId, executionId, "reserve", startupToken, graph);
      const stream = RedisKeys.strategyStream(userId, workflowId);
      const generation = marketGeneration();
      const route = marketStreamRoute();
      const client = hasMarketStream ? getMarketStreamRedis() : getRedisQueue();
      const reserved = await client.eval(`${streamCursor}
        local key, target = KEYS[1], ARGV[1]
        local server = ${streamHistoryRedisIdentity}
        if not server then return 0 end
        if redis.call('EXISTS', key) == 0 then
          redis.call('XGROUP', 'CREATE', key, target, '0', 'MKSTREAM')
          return {server, '0-0'}
        end
        local cursor, name = drainedCursor(key)
        if not cursor then return 0 end
        if target == 'strategy-group' then
          if name == target then return {server, cursor} end
          return 0
        end
        local old = string.match(name, '^strategy%-group:(.+)$')
        if not old or name == target or not dedicatedStopped(key, name, ARGV[2] .. old) then return 0 end
        -- Rotate the dedicated group only after validating the previous owner.
        redis.call('XGROUP', 'CREATE', key, target, cursor)
        redis.call('XGROUP', 'DESTROY', key, name)
        return {server, cursor}
      `, 1, stream, hasMarketStream ? "strategy-group:" + executionId : "strategy-group", `consumer-${workflowId}-`);
      if (!Array.isArray(reserved) || reserved.length !== 2 || typeof reserved[0] !== "string" || !/^[a-f0-9]{40}$/.test(reserved[0]) ||
          (reserved[1] !== "0-0" && !parseRedisEntryId(reserved[1])) ||
          !route || generation !== marketGeneration() || route !== marketStreamRoute()) {
        throw Object.assign(createError("Stream input requires reconciliation before startup", 409), {
          details: { activation_id: executionId, stage: "unread_stream" },
        });
      }
      // No producer request can precede this durable, owner-checked boundary.
      await streamHistoryGate(userId, workflowId, executionId, "register", startupToken, graph, JSON.stringify({
        server: reserved[0], cursor: reserved[1], route, stream,
        database: client.options.db ?? 0, group: hasMarketStream ? "strategy-group:" + executionId : "strategy-group",
      }));
      // 3. NOW register the workflow (subscriptions are materialized)
      await RegistrationService.publishRegisterWorkflow({
        readinessChecks: [
          ...(marketstreamType.length ? [{ source: sourceId, symbols, streamType: marketstreamType,
            credentialId: nodeValues.credential_id, feed: nodeValues.feed, marketType: nodeValues.marketType,
            exchange: nodeValues.exchange, interval: nodeValues.interval, contractType: nodeValues.contractType }] : []),
          ...(hasOrderUpdate ? [{ source: `${triggerNode.subCategory}_trading`, symbols: ["*"],
            streamType: tradingstreamType, credentialId: nodeValues.credential_id, marketType: nodeValues.marketType }] : []),
          ...(hasNews ? [{ source: `${triggerNode.subCategory}_news`, symbols, streamType: newsStreamType,
            credentialId: nodeValues.credential_id, feed: nodeValues.feed, marketType: nodeValues.marketType }] : []),
        ],
        userId,
        workflowId,
        nodeId: triggerNode.id,
        source: sourceId,
        scope: subscriptionScope,
        environment,
        onlyClosedBars: nodeValues.onlyClosedBars ?? true,
        interval: nodeValues.interval,
        isLive: true,
        activationId: executionId,
        symbols: symbols,
        streamTypes: streamType,
      });
    } catch (error) {
      try {
        if (listenerKey) await RegistrationService.deleteListener(userId, workflowId, triggerNode.id);
        else await RegistrationService.decrementListenerCount(userId);
      } catch {
        logger.warn({ workflowId }, "Failed to release listener reservation after startup failure");
      }
      throw error;
    }

    await redis.sadd(
      REDIS_CHANNELS.activeStreamingWorkflows(userId),
      workflowId,
    );

    await jobQueue.startWorkflowRunner(
      workflowId,
      userId,
      allNodes,
      allEdges,
      executionId,
      startupToken,
    );
    return sourceId;
  }

  async stopStreamingHistorySource(userId: string, workflowId: string, activationId: string, stopToken: string,
    graph: string, nonFinancial = false): Promise<void> {
    const queue = getRedisQueue();
    const serverId = async () => (await queue.info("server")).match(/^run_id:(\w+)/m)?.[1];
    const generation = marketGeneration();
    let stage = "cutoff";
    try {
      const route = marketStreamRoute();
      const before = await serverId();
      if (!hasMarketStream && route !== `legacy:${before}:${queue.options.db ?? 0}`) {
        throw new Error("Shared stream route is unverified");
      }
      const cutoff = await streamHistoryGate(userId, workflowId, activationId, "verifyStop", stopToken, graph);
      const beforeRegistration = cutoff === "beforeRegistration" || cutoff === "drainedSetup";
      const drained = cutoff === "drained" || cutoff === "drainedSetup";
      const verifyOwner = async () => {
        const phase = await streamHistoryGate(userId, workflowId, activationId, "verifyStop", stopToken, graph);
        if (!route || !before || (!beforeRegistration && !drained && cutoff !== "closed") || phase !== cutoff ||
            route !== marketStreamRoute() || generation !== marketGeneration()) {
          throw new Error("Streaming stop ownership changed");
        }
      };
      await verifyOwner();
      const retireProducer = async () => {
        const deadline = Date.now() + 2_000;
        const member = await RegistrationService.queueWorkflowSubscriptionCleanup(userId, workflowId, activationId, beforeRegistration);
        while (await queue.zscore(REDIS_CHANNELS.workflowCleanupRequests, member) !== null) {
          if (Date.now() >= deadline) throw new Error("Streaming producer is still stopping");
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        // A positive removal proof wins even if the final Redis read was slow.
      };
      // Issue the retirement request before joining the blocking read. Keep the
      // cutoff owner until both branches settle, even if one fails immediately.
      const [producer, runner] = await Promise.allSettled([
        drained ? Promise.resolve() : retireProducer(),
        drained || beforeRegistration ? Promise.resolve() : jobQueue.stopWorkflowRunner(workflowId, activationId, stopToken),
      ]);
      await verifyOwner();
      stage = "producer";
      if (producer.status === "rejected") throw producer.reason;
      stage = "runner";
      if (runner.status === "rejected") throw runner.reason;
      if (hasMarketStream && cutoff === "closed" && !beforeRegistration && route) {
        stage = "indicator_checkpoint";
        await retireStoppedJournalCheckpoint({ userId, workflowId, activationId, graph, stopToken, route, nonFinancial });
        await verifyOwner();
      }
      stage = "unread_stream";
      const stream = RedisKeys.strategyStream(userId, workflowId);
      const client = hasMarketStream ? getMarketStreamRedis() : queue;
      const target = hasMarketStream ? "strategy-group:" + activationId : "strategy-group";
      const inspectStopped = () => client.eval(`${streamCursor}
        local key, target = KEYS[1], ARGV[1]
        local untouched = ARGV[3] == 'setup'
        if untouched and redis.call('EXISTS', key) == 0 then return 1 end
        local cursor, name = drainedCursor(key)
        if not cursor then return -1 end
        if target == 'strategy-group' then return name == target and 1 or -1 end
        local owner = string.match(name, '^strategy%-group:(.+)$')
        if not owner or (not untouched and name ~= target) then return -1 end
        return dedicatedStopped(key, name, ARGV[2] .. owner) and 1 or 0
      `, 1, stream, target, `consumer-${workflowId}-`, beforeRegistration ? "setup" : "stop");
      let stopped = await inspectStopped();
      if (hasMarketStream && cutoff === "closed" && !beforeRegistration && route) {
        const gate = RedisKeys.streamHistoryGate(userId, workflowId, activationId);
        const hasReceipt = () => getRedisCache().hexists(gate, STOP_RETIREMENT_FIELD);
        // Bound work per stop request, not the total number of late market
        // events. A retry can continue from the last fsynced cursor.
        for (let batch = 0; batch < 16 && (stopped === -1 || await hasReceipt() === 1); batch++) {
          await verifyOwner();
          const retired = await retireUnexecutedMarketData(client, { userId, workflowId, activationId, graph, stopToken, route });
          if (retired > 0) logger.info({ workflowId, activationId, retired }, "Confirmed unexecuted event retirement at streaming cutoff");
          await verifyOwner();
          stopped = await inspectStopped();
        }
        if (await hasReceipt() === 1) throw new Error("Stream retirement durability requires confirmation");
      }
      if (stopped === -1) throw new Error("Stream cursor or pending deliveries require reconciliation");
      stage = "stop_proof";
      if (stopped !== 1) throw new Error("Stream stop unverified");
      if (!hasMarketStream && !beforeRegistration) {
        const [runnerProof, producerProof] = await queue.mget(
          REDIS_CHANNELS.sharedStopProof(userId, workflowId, activationId, "runner"),
          REDIS_CHANNELS.sharedStopProof(userId, workflowId, activationId, "producer"));
        if (runnerProof !== before || producerProof !== before) throw new Error("Shared stream stop unverified");
      }
      if (before !== await serverId()) throw new Error("Streaming producer continuity changed");
      await verifyOwner();
      if (drained) return;
      stage = "cleanup";
      const redis = getRedisCache();
      await redis.srem(REDIS_CHANNELS.activeStreamingWorkflows(userId), workflowId);
      await redis.del(REDIS_CHANNELS.workflowStreamFilter(userId, workflowId));
      await FillSyncWorker.flushWorkflow(userId, workflowId, activationId).catch(() => {
        logger.warn({ workflowId, activationId }, "Stopped activation reporting flush deferred");
      });
      // Keep scoped order owners until their existing TTL so late fills retain identity.
      await this.cleanupWorkflowListeners(userId, workflowId);
      if (before !== await serverId()) throw new Error("Streaming producer continuity changed");
      await verifyOwner();
    } catch {
      // Expose the actual blocked phase without leaking connection or broker details.
      logger.warn({ workflowId, activationId, stage }, "Streaming stop incomplete");
      throw Object.assign(createError(`Streaming stop incomplete (${stage}). Reconcile before reactivation.`, 409), {
        details: { activation_id: activationId, stage },
      });
    }
  }

  // The activation is already durably stopped. This also clears state when
  // its original runner process is gone, without touching another activation.
  async clearStoppedRuntime(userId: string, workflowId: string, activationId: string): Promise<void> {
    const pattern = RedisKeys.executionPattern(userId, workflowId, activationId);
    const results = await Promise.allSettled([
      ...[getRedisQueue(), getRedisCache()].map(async redis => {
        let cursor = "0";
        do {
          const [next, keys] = await redis.scan(cursor, "MATCH", pattern, "COUNT", 200);
          if (keys.length) await redis.del(...keys);
          cursor = next;
        } while (cursor !== "0");
      }),
      withActivationRedis(redis => redis.del(RedisKeys.liveEphemeralActivation(userId, workflowId, activationId))),
    ]);
    if (results.some(result => result.status === "rejected")) {
      logger.warn({ workflowId, activationId }, "Stopped activation runtime cleanup incomplete");
    }
  }

  async unsubscribeStreamingNodes(
    userId: string,
    workflowId: string,
    nodes: WorkflowNode[],
  ): Promise<void> {
    const streamingNodes = findStreamingDataNodes(nodes);

    for (const node of streamingNodes) {
      const nodeValues = node.values || node.data?.values || {};
      const sourceId = toMarketSource(resolveStreamSourceId(node));

      if (!sourceId) {
        continue;
      }
      const symbolArray = resolveSymbols(sourceId, {
        assetType: nodeValues.assetType, symbols: nodeValues.symbols,
        cryptoBase: nodeValues.crypto_base, cryptoQuote: nodeValues.crypto_quote,
        preferSymbols: true,
      });

      const streamTypes = normalizeStreamTypeList(
        nodeValues.stream_type ?? nodeValues.stream_types,
      );
      // If order_update is included, also unsubscribe from trading source
      // Split trading lifecycle marker from market stream types
      const hasOrderUpdate = streamTypes.some((streamName) =>
        ORDER_UPDATE_MARKERS.has(streamName),
      );
      const { marketstreamType, tradingstreamType } = streamTypes.reduce(
        (acc, t: string) => {
          if (ORDER_UPDATE_MARKERS.has(t)) {
            acc.tradingstreamType.push(t);
          } else {
            acc.marketstreamType.push(t);
          }
          return acc;
        },
        {
          marketstreamType: [] as string[],
          tradingstreamType: [] as string[],
        },
      );

      if (hasOrderUpdate) {
        //const tradingSourceId = `${source}_trading`;
        await SubscriptionService.unsubscribe({
          source: sourceId as any,
          userId,
          workflowId: workflowId,
          credentialId: nodeValues.credential_id,
          symbols: symbolArray,
          streamType: tradingstreamType,
          scope: nodeValues.scope,
          environment: nodeValues.environment,
          targetWorkflowId: workflowId,
        });
      }

      let result: any;
      // Market unsubscribe
      if (marketstreamType.length > 0) {
        await SubscriptionService.unsubscribe({
          source: sourceId,
          userId,
          workflowId,
          nodeId: node.id,
          credentialId: nodeValues.credential_id as string,
          symbols: symbolArray,
          streamType: marketstreamType,
          exchange: nodeValues.exchange as string,
          feed: nodeValues.feed as string,
          environment: nodeValues.environment as string,
          assetType: nodeValues.assetType as string,
          marketType: nodeValues.marketType as string,
          contractType: nodeValues.contractType as
            | "perpetual"
            | "current_quarter"
            | "next_quarter"
            | undefined,
          interval: nodeValues.interval as string,
          depth_levels:
            nodeValues.depth_levels !== undefined
              ? String(nodeValues.depth_levels)
              : undefined,
          scope: nodeValues.scope,
          targetWorkflowId: workflowId,
        });
      }
    }
  }

  async unregisterStreamingTriggers(
    userId: string,
    workflowId: string,
  ): Promise<void> {
    await RegistrationService.publishUnregisterWorkflow({ userId, workflowId });
    await jobQueue.stopWorkflowRunner(workflowId);
    await this.clearSessionData(userId, workflowId, true);
  }

  private async cleanupWorkflowListeners(
    userId: string,
    workflowId: string,
  ): Promise<void> {
    const redis = getRedisCache();
    const userListenersKey = REDIS_CHANNELS.userActiveListeners(userId);
    const listenerKeys = await redis.smembers(userListenersKey);
    const workflowPrefix = REDIS_CHANNELS.Listener(userId, workflowId, "");

    const workflowListenerKeys = listenerKeys.filter((key) =>
      key.startsWith(workflowPrefix),
    );

    for (const listenerKey of workflowListenerKeys) {
      const nodeId = listenerKey.slice(workflowPrefix.length);
      if (!nodeId) {
        continue;
      }

      await RegistrationService.deleteListener(userId, workflowId, nodeId);
    }
  }

  async cleanupWorkflowSubscriptions(
    userId: string,
    workflowId: string,
  ): Promise<void> {
    // The gateway must read and release the stored claims under its control lock.
    await RegistrationService.queueWorkflowSubscriptionCleanup(userId, workflowId);
  }

  async fullCleanup(
    userId: string,
    workflowId: string,
    nodes: WorkflowNode[],
    isActive: boolean,
    options?: {
      skipSubscriptionCleanup?: boolean;
    },
  ): Promise<void> {
    const redis = getRedisCache();
    let sessionDataCleared = false;

    await redis.srem(
      REDIS_CHANNELS.activeStreamingWorkflows(userId),
      workflowId,
    );
    await redis.del(REDIS_CHANNELS.workflowStreamFilter(userId, workflowId));

    if (isActive) {
      await this.unsubscribeStreamingNodes(userId, workflowId, nodes);

      const hasStreamingTrigger = nodes.some(
        (node) => classifyTrigger(node) === "streaming",
      );
      if (hasStreamingTrigger) {
        await this.unregisterStreamingTriggers(userId, workflowId);
        sessionDataCleared = true;
      }
    }

    if (!nodes.some(node => classifyTrigger(node) === "streaming")) {
      await OrderOwnerRegistry.cleanupByWorkflow(workflowId);
    }

    await this.cleanupWorkflowListeners(userId, workflowId);

    if (!options?.skipSubscriptionCleanup) {
      await this.cleanupWorkflowSubscriptions(userId, workflowId);
    }

    if (!sessionDataCleared) {
      await this.clearSessionData(userId, workflowId, nodes.some(node => classifyTrigger(node) === "streaming"));
    }
  }
}
