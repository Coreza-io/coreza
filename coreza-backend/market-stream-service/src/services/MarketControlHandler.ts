/**
 * Phase 5: Market Control Handler
 * Centralized subscription orchestration that listens to Redis control channels
 * and instructs MarketDataGateway instances to connect/subscribe/unsubscribe
 */

import Redis from "ioredis";
import { createHash } from "crypto";
import { Mutex } from "async-mutex";
import { createRedisPubSub, marketStreamRoute } from "../config/redis";
import { REDIS_CHANNELS } from "../config/redisChannels";
import { GATEWAY_CONFIGS } from "../marketGateways";
import { MarketDataGateway } from "./MarketDataGateway";
import { MarketDataSubscriber } from "./MarketDataSubscriber";
import CredentialManager from "../utils/credentialManager";
import { redisSetBreaker } from "../utils/redisCircuitBreaker";
import {
  buildStreamNames,
  extractSymbol,
  parseStreamName,
  tradingRoutingKey,
} from "../utils/streamName";
import {
  computeTradingNativeStreamsFromConfig,
  getBrokerStreamConfig,
  getCompanionSources as getCompanionSourcesFromConfig,
} from "../config/brokerStreamConfig";
import type { MarketSource } from "../types/marketEvent";

interface ControlMessage {
  action: "subscribe" | "unsubscribe";
  requestId?: string;
  expiresAt?: number;
  subscriptionExpiresAt?: number;
  userId: string;
  workflowId: string;
  nodeId?: string;
  symbols: string[];
  source: MarketSource;
  credentialId?: string;
  streamType?: string[];
  exchange?: string;
  feed?: string;
  environment?: string; // For Binance: testnet/live
  assetType?: string; // For Binance: spot/futures
  marketType?: string;
  scope: string;
  targetWorkflowId?: string;
  //tradingNativeStreams?: string[];
  // Raw interval/depth for stream name building (centralized in market-stream-service)
  interval?: string;
  depthLevels?: string;
  contractType?: "perpetual" | "current_quarter" | "next_quarter";
}

const SUBSCRIPTION_KEY = /^sub:userId:([^:]+):scope:(?:global|workflow:workflowId:([^:]+)):([^:]+):([^:]+):streams$/;
const EDITOR_OWNER = /^editor~([^~]+)~([^~]+)$/;

interface SourceState {
  source: MarketSource;
  gateway: MarketDataGateway;
  connectedUserId: string;
  credentialId: string;
  credentialIdentity?: string;
  environment?: string;
  feed?: string;
  marketType?: string;
  // Single source of truth: native stream names (btcusdt@kline_1m, bars.AAPL)
  streams: Set<string>;
  workflowStreams: Map<string, Set<string>>; // workflowId → streams (for reference counting)
}

function isTradingSource(source: string): boolean {
  return source.endsWith("_trading");
}

function computeTradingNativeStreams(
  source: MarketSource,
  marketType?: string,
): string[] {
  return computeTradingNativeStreamsFromConfig(source, marketType);
}

function getUnifiedSocketStateSource(source: string): string {
  const cfg = getBrokerStreamConfig(source);
  const baseSource = source.split("_")[0];
  const baseCfg = getBrokerStreamConfig(baseSource);
  return cfg.unifiedSocket || baseCfg.unifiedSocket ? baseSource : source;
}

/**
 * Build native market stream names for a control message using the generic
 * builder. Brokers may optionally preprocess the requested symbols (e.g. Dhan
 * splits `SYMBOL:securityId` tokens and seeds its in-memory resolution map).
 * Routing keys are identical to these native names for every broker.
 */
function buildNativeStreamNames(
  source: MarketSource,
  symbols: string[],
  streamType: string[] | undefined,
  interval: string | undefined,
  contractType: string | undefined,
  exchange?: string,
): string[] {
  const cfg = getBrokerStreamConfig(source);
  const resolvedSymbols = cfg.preprocessSubscriptionSymbols
    ? cfg.preprocessSubscriptionSymbols(symbols, exchange)
    : symbols;

  return buildStreamNames(
    source,
    resolvedSymbols,
    streamType || [],
    interval || "",
    contractType,
    exchange,
  );
}

export class MarketControlHandler {
  private static instance: MarketControlHandler;
  private redisSub: Redis;
  private redisPub: Redis;
  private sourceStates = new Map<string, SourceState>();
  private subscriptionKeysByUser = new Map<string, Set<string>>();
  private cleanupTimer: NodeJS.Timeout | undefined;
  private sweepingEditorDeadlines = false;
  private sweepingWorkflowCleanup = false;
  private initialized = false;
  private workflowControlQueues = new Map<string, Promise<void>>();
  private gatewayMutex = new Mutex(); // Mutex to prevent race conditions

  private constructor() {
    // Create isolated Redis connections for this service
    const { pub, sub } = createRedisPubSub();
    this.redisPub = pub;
    this.redisSub = sub;
  }

  static getInstance(): MarketControlHandler {
    if (!MarketControlHandler.instance) {
      MarketControlHandler.instance = new MarketControlHandler();
    }
    return MarketControlHandler.instance;
  }

  private connectionOptions(source: string, feed?: string, marketType?: string) {
    return GATEWAY_CONFIGS[source.split("_")[0]]?.normalizeConnectionOptions?.(
      source, { feed, marketType },
    ) ?? { feed, marketType };
  }

  private credentialIdentity(source: string, credentials: any): string | undefined {
    const fields = GATEWAY_CONFIGS[source.split("_")[0]]?.connectionCredentialFields;
    if (!fields) return undefined;
    return createHash("sha256").update(JSON.stringify(fields.map(field => credentials[field]))).digest("hex");
  }

  private async assertCurrentCredential(state: SourceState): Promise<void> {
    if (!state.credentialIdentity) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const lookup = CredentialManager.getCredentials(
      state.connectedUserId, state.source.split("_")[0], state.credentialId, { useCache: false },
    );
    const result = await Promise.race([lookup, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Saved credential verification timed out. Please retry.")), 5000);
    })]).finally(() => { if (timer) clearTimeout(timer); });
    const { credentials } = result;
    if (!credentials || this.credentialIdentity(state.source, credentials.client_json) !== state.credentialIdentity) {
      throw new Error("The saved credential has changed. Unsubscribe the existing connection and subscribe again.");
    }
  }

  private getStateKey(userId: string, source: MarketSource | string): string {
    return `${userId}:${getUnifiedSocketStateSource(source)}`;
  }

  /**
   * Initialize handler: connect to Redis and start listening to control channels
   */
  async initialize(): Promise<void> {
    if (this.initialized) {
      console.log("⚠️ [MarketControl] Already initialized");
      return;
    }

    try {
      // Redis connections are already established by factory
      console.log("✅ [MarketControl] Using shared Redis connections");

      // Subscribe to control channels including workflow registration and unregistration
      await this.redisSub.subscribe(
        REDIS_CHANNELS.controlSubscribe,
        REDIS_CHANNELS.controlUnsubscribe,
        REDIS_CHANNELS.controlRegister,
        REDIS_CHANNELS.controlUnregister,
      );
      console.log(
        "✅ [MarketControl] Subscribed to control channels (including workflow registration/unregistration)",
      );

      await this.gatewayMutex.runExclusive(async () => {
        this.setupControlListeners();
        // Seed the lookup once for persisted claims, including deployments upgrading in place.
        for (const key of await this.findSubscriptionKeys("sub:userId:*:scope:*:streams")) {
          const match = SUBSCRIPTION_KEY.exec(key);
          if (match) this.trackSubscriptionKey(match[1], key);
        }
        const pending = await this.redisPub.zrange(REDIS_CHANNELS.workflowCleanupRequests, 0, -1);
        for (const member of pending) {
          try { await this.finishPendingWorkflowCleanup(member); }
          catch {
            // Keep unresolved requests visible to the bounded cleanup sweep.
            await this.redisPub.zadd(REDIS_CHANNELS.workflowCleanupRequests, "XX", Date.now() + 10_000, member);
          }
        }
        await this.restoreFromRedis();
      });
      this.cleanupTimer = setInterval(() => {
        void this.expireEditorListeners();
        void this.sweepPendingWorkflowCleanup();
      }, 5_000);
      this.cleanupTimer.unref();

      this.initialized = true;
      console.log("✅ [MarketControl] Market Control Handler initialized");
    } catch (error) {
      console.error("❌ [MarketControl] Failed to initialize:", error);
      throw error;
    }
  }

  /**
   * Set up Redis message listeners for control channels
   */
  private setupControlListeners(): void {
    this.redisSub.on("message", async (channel, message) => {
      try {
        const msg = JSON.parse(message);
        console.log(`📨 [MarketControl] Received message on ${channel}:`, {
          action: msg.action,
          source: msg.source,
          subscriptionMode: msg.subscriptionMode,
          isTestListener: msg.isTestListener,
          workflowId: msg.workflowId,
          nodeId: msg.nodeId,
          userId: msg.userId,
        });

        const dispatch = async () => {
          if (channel === REDIS_CHANNELS.controlSubscribe) {
            await this.handleSubscribe(msg as ControlMessage);
          } else if (channel === REDIS_CHANNELS.controlUnsubscribe) {
            await this.gatewayMutex.runExclusive(() => this.handleUnsubscribe(msg as ControlMessage));
          } else if (channel === REDIS_CHANNELS.controlRegister) {
            await this.gatewayMutex.runExclusive(() => this.handleRegister(msg));
          } else if (channel === REDIS_CHANNELS.controlUnregister) {
            await this.gatewayMutex.runExclusive(() => this.handleUnregister(msg));
          }
        };
        // Preserve arrival order across registration's DB lookup and the earlier
        // stream lookup in handleRegister. Different workflows remain independent.
        const workflowId = channel === REDIS_CHANNELS.controlRegister && !msg.isLive && msg.registrationId
          ? REDIS_CHANNELS.TestListenerRouting(msg.userId, msg.workflowId)
          : msg.workflowId;
        if (typeof workflowId !== "string" || !workflowId) {
          await dispatch();
        } else {
          const previous = this.workflowControlQueues.get(workflowId) ?? Promise.resolve();
          const next = previous.then(dispatch);
          const settled = next.catch(() => {});
          this.workflowControlQueues.set(workflowId, settled);
          try {
            await next;
          } finally {
            if (this.workflowControlQueues.get(workflowId) === settled) {
              this.workflowControlQueues.delete(workflowId);
            }
          }
        }
      } catch (error) {
        console.error(
          `❌ [MarketControl] Error processing message on ${channel}:`,
          error,
        );
      }
    });

    this.redisSub.on("error", (error) => {
      console.error("❌ [MarketControl] Redis subscription error:", error);
    });
  }

  /**
   * Handle registration of streaming workflows (from workflow activation)
   *
   * Subscription mode controls which symbols the workflow receives:
   * - 'workflow' (default): ONLY symbols specifically scoped to this workflow
   * - 'global': ALL symbols subscribed globally by the user + workflow-specific symbols
   */
  private async handleRegister(msg: {
    action: string;
    requestId?: string;
    expiresAt?: number;
    readinessChecks?: { source: string; symbols: string[]; streamType: string[];
      feed?: string; credentialId?: string; marketType?: string;
      exchange?: string; interval?: string; contractType?: string }[];
    userId: string;
    workflowId: string;
    nodeId: string;
    source: string;
    scope: string;
    environment: string;
    onlyClosedBars?: boolean;
    interval?: string;
    isLive?: boolean;
    marketRoute?: string;
    activationId?: string;
    registrationId?: string;
    listenerExpiresAt?: number;
    subscriptionWorkflowId?: string;
    // symbols?: string[];
    // streamTypes?: string[];
    // filterSymbols?: string[];
    // symbolMatchMode?: "exact" | "wildcard";
    //tradingNativeStreams?: string[];
  }): Promise<void> {
    const {
      userId,
      workflowId,
      nodeId,
      source,
      scope,
      environment,
      onlyClosedBars,
      interval,
      isLive,
      // symbols,
      // streamTypes,
      // filterSymbols = [],
      //symbolMatchMode = "exact",
      //tradingNativeStreams = [],
    } = msg;

    try {
      console.log(
        `📡 [MarketControl] Registering streaming workflow ${workflowId} for user ${userId} (source: ${
          source || "all"
        }, mode: ${scope}, onlyClosedBars: ${onlyClosedBars ?? true}, isLive: ${isLive ?? false}
        )})`,
      );

      const subscriber = MarketDataSubscriber.getInstance();
      const subscriptionOwner = msg.subscriptionWorkflowId ?? workflowId;
      const useGlobalScope = scope === "global" && !msg.subscriptionWorkflowId;
      if (isLive) await this.finishPendingWorkflowCleanup(`${userId}:${workflowId}`);
      let streamToRegister: string[];
      const liveChecks: (() => boolean)[] = [];
      if (msg.readinessChecks) {
        if (!msg.readinessChecks.length) throw new Error("Select a stream and subscribe first.");
        const matched = new Set<string>();
        for (const check of msg.readinessChecks) {
          const state = this.sourceStates.get(this.getStateKey(userId, check.source));
          const selected = this.connectionOptions(check.source, check.feed, check.marketType);
          if (!state || state.environment !== environment || state.feed !== selected.feed ||
              (check.credentialId && state.credentialId !== check.credentialId) ||
              state.marketType !== selected.marketType) {
            throw new Error("No ready subscription matches this account, environment and feed. Subscribe first.");
          }
          await this.assertCurrentCredential(state);
          const key = useGlobalScope
            ? REDIS_CHANNELS.globalSubscriptionStreams(userId, check.source, environment)
            : REDIS_CHANNELS.workflowSubscriptionStreams(userId, subscriptionOwner, check.source, environment);
          const trading = isTradingSource(check.source);
          let requested = trading
            ? check.streamType.map(type => tradingRoutingKey(check.source, type))
            : buildNativeStreamNames(check.source as MarketSource, check.symbols, check.streamType,
                check.interval, check.contractType, check.exchange);
          // Listen without symbols means all matching streams in the selected scope.
          const matchAll = !check.symbols.length && !trading;
          if (matchAll) {
            const cfg = getBrokerStreamConfig(check.source);
            requested = (await this.redisPub.smembers(key)).filter(stream => {
              const parsed = parseStreamName(check.source, stream);
              return check.streamType.some(type =>
                (cfg.normalizeStreamType?.(type) ?? type) === parsed.streamType) &&
                (!check.interval || parsed.interval === check.interval) &&
                (!parsed.contractType || !check.contractType || parsed.contractType === check.contractType) &&
                (!check.exchange || parsed.exchange?.toLowerCase() === check.exchange.toLowerCase());
            });
          }
          const claimed = matchAll ? new Set(requested) : await this.getClaimedStreams([key], requested);
          if (!requested.length || requested.some(stream => !claimed.has(stream)) ||
              !state.gateway.isSubscriptionReady(requested)) {
            throw new Error("No active, ready subscription matches the requested streams. Subscribe first.");
          }
          liveChecks.push(() => state.gateway.isSubscriptionReady(requested));
          requested.forEach(stream => matched.add(stream));
        }
        if (Date.now() >= (msg.expiresAt ?? Infinity)) throw new Error("Listener startup timed out. Please retry.");
        streamToRegister = [...matched];
      } else {
        streamToRegister = useGlobalScope
          ? await this.getUserSubscribedStreams(userId, source, environment)
          : await this.getWorkflowScopedStreams(userId, subscriptionOwner, source, environment);
      }

      if (streamToRegister.length === 0) {
        console.log(
          `ℹ️ [MarketControl] No active subscriptions for user ${userId}, workflow ${workflowId} will receive data when symbols are subscribed`,
        );
      }

      // Still register the workflow with empty symbols - it will receive data when symbols are subscribed later
      const testListener = !isLive && msg.registrationId
        ? { workflowId, registrationId: msg.registrationId, expiresAt: msg.listenerExpiresAt,
          subscriptionWorkflowId: msg.subscriptionWorkflowId }
        : undefined;
      if (testListener?.expiresAt) {
        const owner = REDIS_CHANNELS.EditorSubscriptionOwner(workflowId, testListener.registrationId);
        await this.setEditorDeadline(`${userId}:${owner}`, testListener.expiresAt);
      }
      await subscriber.registerWorkflow(
        testListener ? REDIS_CHANNELS.TestListenerRouting(userId, workflowId) : workflowId,
        nodeId,
        userId,
        streamToRegister,
        source as MarketSource,
        environment,
        onlyClosedBars,
        isLive,
        [],
        "exact",
        [],
        interval,
        false, // Keep dev's requireActive parameter position; activation is not committed yet.
        msg.expiresAt,
        msg.readinessChecks ? () => liveChecks.every(check => check()) : undefined,
        testListener,
        msg.marketRoute,
        msg.activationId,
      );

      if (msg.requestId && Date.now() < (msg.expiresAt ?? Infinity)) {
        await this.redisPub.set(`md:registration:result:${userId}:${msg.requestId}`,
          JSON.stringify({ success: true, marketRoute: isLive ? marketStreamRoute() : undefined }), "EX", 30);
      }

      console.log(
        `✅ [MarketControl] Registered streaming workflow ${workflowId} to receive data for ${
          streamToRegister.length
        } stream: ${streamToRegister.join(", ")}`,
      );
    } catch (error) {
      if (msg.requestId) {
        await this.redisPub.set(`md:registration:result:${userId}:${msg.requestId}`,
          JSON.stringify({ success: false, error: error instanceof Error ? error.message : "Listener registration failed" }), "EX", 30);
      }
      console.error(
        `❌ [MarketControl] Failed to register streaming workflow ${workflowId}:`,
        error,
      );
    }
  }

  /**
   * Handle unregistration of streaming workflows (from workflow deactivation or test listener cleanup)
   */
  private async handleUnregister(msg: {
    action: string;
    userId: string;
    workflowId: string;
    registrationId?: string;
    subscriptionWorkflowId?: string;
    activationId?: string;
    cleanupSubscriptions?: boolean;
    setup?: boolean;
  }): Promise<void> {
    const { userId, workflowId, registrationId, subscriptionWorkflowId } = msg;
    if (msg.cleanupSubscriptions) {
      await this.finishPendingWorkflowCleanup(REDIS_CHANNELS.workflowCleanupMember(userId, workflowId, msg.activationId, msg.setup));
      return;
    }

    await MarketDataSubscriber.getInstance().unregisterWorkflow(userId, workflowId, registrationId);
    if (!subscriptionWorkflowId || !registrationId) return;

    await this.releaseWorkflowSubscriptions(userId, subscriptionWorkflowId);
    await this.redisPub.zrem(REDIS_CHANNELS.editorListenerDeadlines, `${userId}:${subscriptionWorkflowId}`);
  }

  private async releaseWorkflowSubscriptions(userId: string, owner: string): Promise<void> {
    const keys = this.subscriptionKeysByUser.get(userId);
    for (const key of [...(keys ?? [])]) {
      const match = SUBSCRIPTION_KEY.exec(key);
      if (!match || match[2] !== owner) continue;
      await this.handleUnsubscribe({
        action: "unsubscribe",
        userId,
        workflowId: owner,
        source: match[3] as MarketSource,
        environment: match[4],
        scope: "workflow",
        symbols: [],
      }, true);
    }
  }

  // Called under the gateway lock before restoring or creating subscriptions.
  private async finishPendingWorkflowCleanup(member: string): Promise<void> {
    const requests = REDIS_CHANNELS.workflowCleanupRequests;
    if (await this.redisPub.zscore(requests, member) === null) return;

    const setup = member.startsWith("setup:");
    const scoped = setup || member.startsWith("live:");
    const [userId, workflowId, activationId] = scoped
      ? member.slice(setup ? 6 : 5).split(":")
      : [member.slice(0, member.indexOf(":")), member.slice(member.indexOf(":") + 1)];
    if (!userId || !workflowId || (scoped && !activationId) ||
        member !== REDIS_CHANNELS.workflowCleanupMember(userId, workflowId, activationId, setup)) {
      throw new Error("Invalid workflow cleanup request");
    }
    const subscriber = MarketDataSubscriber.getInstance();
    // False is stale. Uncertain ownership or proof throws and retains the request.
    const confirmed = await subscriber.unregisterWorkflow(userId, workflowId, undefined, activationId, setup);
    if (confirmed) {
      await this.releaseWorkflowSubscriptions(userId, workflowId);
      // Lost acknowledgement of ZREM must not strand an already released owner.
      if (activationId) subscriber.completeRetirement(workflowId, userId, activationId);
    }
    await this.redisPub.zrem(requests, member);
  }

  private async sweepPendingWorkflowCleanup(): Promise<void> {
    if (this.sweepingWorkflowCleanup) return;
    this.sweepingWorkflowCleanup = true;
    const requests = REDIS_CHANNELS.workflowCleanupRequests;
    try {
      const due = await this.redisPub.zrangebyscore(requests, "-inf", Date.now(), "LIMIT", 0, 50);
      for (const member of due) {
        await this.gatewayMutex.runExclusive(async () => {
          try {
            await this.finishPendingWorkflowCleanup(member);
          } catch (error) {
            await this.redisPub.zadd(requests, "XX", Date.now() + 10_000, member);
            console.error(`Failed to release subscriptions for ${member}:`, error);
          }
        });
      }
    } catch (error) {
      console.error("Failed to retry workflow subscription cleanup:", error);
    } finally {
      this.sweepingWorkflowCleanup = false;
    }
  }

  private async setEditorDeadline(member: string, expiresAt: number): Promise<void> {
    const set = await this.redisPub.eval(
      `if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
       redis.call('ZADD', KEYS[2], ARGV[1], ARGV[2])
       return 1`,
      2, REDIS_CHANNELS.editorListenerStopped(member), REDIS_CHANNELS.editorListenerDeadlines,
      expiresAt, member,
    );
    if (!set) throw new Error("Editor listener was stopped.");
  }

  private async expireEditorListeners(): Promise<void> {
    if (this.sweepingEditorDeadlines) return;
    this.sweepingEditorDeadlines = true;
    try {
      const deadlines = REDIS_CHANNELS.editorListenerDeadlines;
      const due = await this.redisPub.zrangebyscore(deadlines, "-inf", Date.now(), "LIMIT", 0, 50);
      for (const member of due) {
        const colon = member.indexOf(":");
        const owner = member.slice(colon + 1);
        const match = colon > 0 && EDITOR_OWNER.exec(owner);
        if (!match) continue;
        const userId = member.slice(0, colon);
        const [, workflowId, registrationId] = match;
        await this.gatewayMutex.runExclusive(async () => {
          const deadline = await this.redisPub.zscore(deadlines, member);
          if (deadline === null || Number(deadline) > Date.now()) return;
          try {
            await this.handleUnregister({
              action: "unregister_workflow",
              userId,
              workflowId: REDIS_CHANNELS.TestListenerRouting(userId, workflowId),
              registrationId,
              subscriptionWorkflowId: owner,
            });
          } catch (error) {
            // Let the rest of the due batch proceed if a single cleanup needs retrying.
            await this.redisPub.zadd(deadlines, "XX", Date.now() + 10_000, member);
            console.error(`Failed to expire editor listener ${registrationId}:`, error);
          }
        });
      }
    } catch (error) {
      console.error("Failed to expire editor listeners:", error);
    } finally {
      this.sweepingEditorDeadlines = false;
    }
  }

  /**
   * Get companion sources for a market source.
   * Account-wide streams (trading/news) are discovered alongside market subscriptions.
   */
  private getCompanionSources(source: string): string[] {
    return getCompanionSourcesFromConfig(source);
  }

  /**
   * Get symbols specifically scoped to a workflow
   */
  private async getWorkflowScopedStreams(
    userId: string,
    workflowId: string,
    source?: string,
    environment?: string,
  ): Promise<string[]> {
    const allStreams = new Set<string>();

    try {
      // If source specified, only check that source
      if (source) {
        const key = REDIS_CHANNELS.workflowSubscriptionStreams(
          userId,
          workflowId,
          source,
          String(environment || ""),
        );
        console.log(
          `🔍 [MarketControl] Checking workflow-scoped symbols at key: ${key}`,
        );
        const streams = await this.redisPub.smembers(key);
        console.log(
          `🔍 [MarketControl] Found ${streams.length} workflow-scoped symbols:`,
          streams,
        );
        streams.forEach((s) => allStreams.add(s));

        // Also check companion sources (e.g., trading/news alongside market)
        const companionSources = this.getCompanionSources(source);
        for (const companionSource of companionSources) {
          const companionKey = REDIS_CHANNELS.workflowSubscriptionStreams(
            userId,
            workflowId,
            companionSource,
            String(environment || ""),
          );
          console.log(
            `🔍 [MarketControl] Checking companion streams at key: ${companionKey}`,
          );
          const companionStreams = await this.redisPub.smembers(companionKey);
          if (companionStreams.length > 0) {
            console.log(
              `🔍 [MarketControl] Found ${companionStreams.length} companion streams:`,
              companionStreams,
            );
            companionStreams.forEach((s) => allStreams.add(s));
          }
        }
      }
    } catch (err) {
      console.error(
        `❌ [MarketControl] Failed to get workflow-scoped symbols for ${workflowId}:`,
        err,
      );
    }

    return Array.from(allStreams);
  }

  /**
   * Get all GLOBAL symbols currently subscribed for a user across all sources
   * Uses pattern matching to find ALL subscription keys (handles _stream suffix variants)
   */
  private async getUserSubscribedStreams(
    userId: string,
    source: string,
    environment: string,
  ): Promise<string[]> {
    const allStream = new Set<string>();

    try {
      // Use pattern matching to find ALL subscription keys for this user
      const streamKey = REDIS_CHANNELS.globalSubscriptionStreams(
        userId,
        source,
        environment,
      );
      const streams = await this.redisPub.smembers(streamKey);
      streams.forEach((s) => allStream.add(s));

      // Also check companion sources (e.g., trading/news alongside market/crypto)
      const companionSources = this.getCompanionSources(source);
      for (const companionSource of companionSources) {
        const companionKey = REDIS_CHANNELS.globalSubscriptionStreams(
          userId,
          companionSource,
          environment,
        );
        const companionStreams = await this.redisPub.smembers(companionKey);
        if (companionStreams.length > 0) {
          console.log(
            `🔍 [MarketControl] Found ${companionStreams.length} companion streams (global):`,
            companionStreams,
          );
          companionStreams.forEach((s) => allStream.add(s));
        }
      }
    } catch (err) {
      console.error(
        `❌ [MarketControl] Failed to get user subscribed symbols:`,
        err,
      );
    }

    return Array.from(allStream);
  }

  /**
   * Update active streaming workflows for a user with newly subscribed streams
   * This ensures workflows activated BEFORE streams were subscribed still receive data
   *
   * IMPORTANT: Respects subscription scope:
   * - 'workflow' scope: ONLY updates the target workflow
   * - 'global' scope: Updates ALL active streaming workflows for the user
   */
  private async updateActiveStreamingWorkflows(
    userId: string,
    newStreamNames: string[],
    newSymbolsOrScope: string[] | string,
    scopeOrTargetWorkflowId?: string,
    targetWorkflowIdOrTradingStreams?: string | string[],
    maybeTradingNativeStreams: string[] = [],
  ): Promise<void> {
    const legacySignature = Array.isArray(newSymbolsOrScope);
    const newSymbols = legacySignature ? newSymbolsOrScope : [];
    const scope = legacySignature
      ? String(scopeOrTargetWorkflowId || "global")
      : newSymbolsOrScope;
    const targetWorkflowId = legacySignature
      ? typeof targetWorkflowIdOrTradingStreams === "string"
        ? targetWorkflowIdOrTradingStreams
        : undefined
      : scopeOrTargetWorkflowId;
    const tradingNativeStreams = legacySignature
      ? Array.isArray(targetWorkflowIdOrTradingStreams)
        ? targetWorkflowIdOrTradingStreams
        : maybeTradingNativeStreams
      : [];

    try {
      const subscriber = MarketDataSubscriber.getInstance();

      // If workflow-scoped, only update the target workflow AND any test listeners for it
      if (scope === "workflow" && targetWorkflowId) {
        console.log(
          `📡 [MarketControl] Updating ONLY target workflow ${targetWorkflowId} with ${newStreamNames.length} workflow-scoped streams`,
        );
        await subscriber.addStreamsToRegistration(
          targetWorkflowId,
          newStreamNames,
          tradingNativeStreams,
        );
        if (newSymbols.length > 0) {
          await subscriber.addAllowedSymbolsToRegistration(
            targetWorkflowId,
            newSymbols,
          );
        }

        const fallbackWorkflowIds =
          subscriber.getRegisteredWorkflowIdsForUser(userId);
        if (!fallbackWorkflowIds.includes(targetWorkflowId)) {
          console.warn(
            `⚠️ [MarketControl] Target workflow ${targetWorkflowId} not found in memory; skipping workflow-scoped update for user ${userId}`,
          );
        }

        // Also update any test listeners for this workflow (handles race condition)
        const workflowStreamListenerKey = `listener:userId:${userId}:workflowId:${targetWorkflowId}:*`;
        try {
          const workflowStreamListeners = await this.redisPub.keys(
            workflowStreamListenerKey,
          );
          if (workflowStreamListeners.length > 0) {
            console.log(
              `🧪 [MarketControl] Found ${workflowStreamListeners.length} test listener(s) for workflow ${targetWorkflowId}`,
            );
            for (const workflowStreamListener of workflowStreamListeners) {
              const workflowId = workflowStreamListener.split(":")[4];
              await subscriber.addStreamsToRegistration(
                workflowId,
                newStreamNames,
                tradingNativeStreams,
              );
              if (newSymbols.length > 0) {
                await subscriber.addAllowedSymbolsToRegistration(
                  workflowId,
                  newSymbols,
                );
              }
              console.log(
                `🧪 [MarketControl] Updated test listener ${workflowStreamListener} with ${newStreamNames.length} streams`,
              );
            }
          }
        } catch (err) {
          console.warn(
            `⚠️ [MarketControl] Failed to update test listeners for ${targetWorkflowId}:`,
            err,
          );
        }

        console.log(
          `✅ [MarketControl] Added ${newStreamNames.length} streams to target workflow ${targetWorkflowId} only`,
        );
        return;
      }

      // Global scope: update all active workflows for this user
      const activeStreamingWorkflowsKey =
        REDIS_CHANNELS.activeStreamingWorkflows(userId);
      const activeStreamingWorkflows = new Set(
        await this.redisPub.smembers(activeStreamingWorkflowsKey),
      );

      // Fallback: include in-memory registrations so subscribe can patch workflows
      // even if scope/targetWorkflowId metadata was missing in control message.
      const inMemoryactiveStreamingWorkflows =
        subscriber.getRegisteredWorkflowIdsForUser(userId);
      inMemoryactiveStreamingWorkflows.forEach((workflowId) =>
        activeStreamingWorkflows.add(workflowId),
      );

      if (activeStreamingWorkflows.size === 0) {
        console.log(
          `ℹ️ [MarketControl] No active streaming workflows for user ${userId} (Redis SET and in-memory fallback empty)`,
        );
        return;
      }

      console.log(
        `📡 [MarketControl] Updating ${activeStreamingWorkflows.size} active streaming workflows with new GLOBAL streams:`,
        newStreamNames,
      );

      for (const activeStreamingWorkflow of activeStreamingWorkflows) {
        try {
          // Apply stream filter if specified
          const streamsToAdd = newStreamNames;

          // Add new streams to existing registration
          await subscriber.addStreamsToRegistration(
            activeStreamingWorkflow,
            streamsToAdd,
            tradingNativeStreams,
          );
          if (newSymbols.length > 0) {
            await subscriber.addAllowedSymbolsToRegistration(
              activeStreamingWorkflow,
              newSymbols,
            );
          }

          console.log(
            `✅ [MarketControl] Added ${streamsToAdd.length} streams to workflow ${activeStreamingWorkflow}`,
          );
        } catch (err) {
          console.error(
            `❌ [MarketControl] Failed to update workflow ${activeStreamingWorkflow}:`,
            err,
          );
        }
      }

      // Also update test listeners for global scope
      // Use user-specific SET for O(1) lookup instead of pattern scanning
      // Key pattern: user:${userId}:stream:active_listeners
      const activeUserStreamListenersKey = `user:${userId}:stream:active_listeners`;
      try {
        const activeUserStreamListenerKeys = await this.redisPub.smembers(
          activeUserStreamListenersKey,
        );

        if (activeUserStreamListenerKeys.length > 0) {
          console.log(
            `🔍 [MarketControl] Found ${activeUserStreamListenerKeys.length} test listener(s) for user ${userId} to update with global streams`,
          );

          for (const activeUserStreamListenerKey of activeUserStreamListenerKeys) {
            try {
              const listenerJson = await this.redisPub.get(
                activeUserStreamListenerKey,
              );
              if (!listenerJson) {
                // Listener expired, clean up stale SET entry
                await this.redisPub.srem(
                  activeUserStreamListenersKey,
                  activeUserStreamListenerKey,
                );
                continue;
              }

              const listenerData = JSON.parse(listenerJson);

              // Apply filter_symbols if specified
              let streamsToAdd = newStreamNames;
              if (
                listenerData.filterSymbols &&
                listenerData.filterSymbols.length > 0
              ) {
                const allowedStreams = listenerData.filterSymbols.map(
                  (s: string) => s,
                );
                streamsToAdd = newStreamNames.filter((s) =>
                  allowedStreams.includes(s),
                );

                if (streamsToAdd.length === 0) {
                  console.log(
                    `ℹ️ [MarketControl] Test listener ${activeUserStreamListenerKey} filters exclude new symbols, skipping`,
                  );
                  continue;
                }
              }

              await subscriber.addStreamsToRegistration(
                activeUserStreamListenerKey,
                streamsToAdd,
                // tradingNativeStreams,
              );
              // await subscriber.addAllowedSymbolsToRegistration(
              //   activeUserStreamListenerKey,
              //   newSymbols,
              // );
              console.log(
                `🧪 [MarketControl] Updated test listener ${activeUserStreamListenerKey} with ${streamsToAdd.length} global streams`,
              );
            } catch (err) {
              console.warn(
                `⚠️ [MarketControl] Failed to update test listener ${activeUserStreamListenerKey}:`,
                err,
              );
            }
          }
        }
      } catch (err) {
        console.warn(
          `⚠️ [MarketControl] Failed to get user test listeners for global update:`,
          err,
        );
      }
    } catch (error) {
      console.error(
        `❌ [MarketControl] Failed to update active streaming workflows:`,
        error,
      );
    }
  }

  /**
   * Handle subscribe control message (with mutex protection)
   *
   * IMPORTANT: Subscribe nodes ONLY manage gateway subscriptions.
   * They do NOT register for data delivery - that's handled by StreamData trigger nodes.
   * Data routing is managed by md:control:register_workflow channel.
   */
  private async handleSubscribe(msg: ControlMessage): Promise<void> {
    const {
      source,
      userId,
      workflowId,
      symbols,
      streamType,
      exchange,
      feed,
      environment,
      assetType,
      marketType,
      interval,
      depthLevels,
      contractType,
      scope,
      targetWorkflowId,
      // tradingNativeStreams = [],
    } = msg;

    const owner = scope === "workflow" && targetWorkflowId ? targetWorkflowId : workflowId;
    let notifyReady: (() => Promise<void>) | undefined;
    try {
      if (!environment) {
        throw new Error(
          `[MarketControl] Missing required environment for subscribe (${source})`,
        );
      }
      // Acquire mutex to prevent concurrent gateway connections
      const readiness = await this.gatewayMutex.runExclusive(async () => {
        if (scope === "workflow" && owner && !EDITOR_OWNER.test(owner)) {
          await this.finishPendingWorkflowCleanup(`${userId}:${owner}`);
        }

        const stateKey = this.getStateKey(userId, source);
        let state = this.sourceStates.get(stateKey);

        const deadline = msg.expiresAt ?? Date.now() + 15000;
        const assertCurrent = () => {
          if (Date.now() >= deadline) throw new Error("Subscription startup timed out. Please retry.");
        };
        assertCurrent();
        if (msg.subscriptionExpiresAt !== undefined && EDITOR_OWNER.test(owner)) {
          if (msg.subscriptionExpiresAt <= Date.now()) throw new Error("Editor listener startup expired.");
          await this.setEditorDeadline(`${userId}:${owner}`, msg.subscriptionExpiresAt);
        }
        const selected = this.connectionOptions(source, feed, marketType);
        if (state && (state.credentialId !== (msg.credentialId || "default") ||
            state.environment !== environment || state.feed !== selected.feed || state.marketType !== selected.marketType)) {
          throw new Error("An existing gateway uses a different account, environment, market or feed. Unsubscribe it before changing the connection.");
        }
        if (state) await this.assertCurrentCredential(state);
        // Connect gateway if needed
        if (!state || !state.gateway.getStats().connected) {
          console.log(`🔌 [MarketControl] Connecting to ${source} gateway...`);
          await this.connectGateway(
            source,
            userId,
            msg.credentialId,
            feed,
            marketType,
            environment,
            deadline,
          );
          state = this.sourceStates.get(stateKey)!;
          console.log(`✅ [MarketControl] Connected to ${source} gateway`);
        }

        // // Build stream names FIRST (before any tracking)
        // const processedStreamType = this.processStreamTypesForStreamNames(
        //   streamType || [],
        //   source,
        //   interval,
        //   depthLevels,
        //   contractType,
        // );

        const tradingSource = isTradingSource(source);

        const requestedStreamNames = tradingSource
          ? (streamType ?? []).map((eventType) =>
              tradingRoutingKey(source, eventType),
            )
          : buildNativeStreamNames(
              source,
              symbols,
              streamType,
              interval,
              contractType,
              exchange,
            );

        // Check which stream names are NEW (not already in state.streams)
        const newStreamNames = requestedStreamNames.filter(
          (name) => !state.streams.has(name),
        );

        if (requestedStreamNames.length === 0) throw new Error("Select at least one stream to subscribe.");
        if (requestedStreamNames.length > 0) {
          const previousWorkflowStreams = new Set(state.workflowStreams.get(owner) ?? []);
          const streamsKey = scope === "workflow" && owner
            ? REDIS_CHANNELS.workflowSubscriptionStreams(userId, owner, source, environment)
            : REDIS_CHANNELS.globalSubscriptionStreams(userId, source, environment);
          const previousRouting = new Set(await this.redisPub.smembers(streamsKey));
          try {
            assertCurrent();
            state.gateway.subscribeStreams(newStreamNames);
            const readiness = await state.gateway.waitForSubscriptionReady(requestedStreamNames, deadline);
            assertCurrent();
            console.log(
              `➕ [MarketControl] Ensuring subscriptions on ${source}:`,
              requestedStreamNames.slice(0, 5).join(", ") +
                (requestedStreamNames.length > 5 ? "..." : ""),
            );

            // Add to tracking
            newStreamNames.forEach((name) => state.streams.add(name));

            // Track workflow streams (for reference counting only, NOT for data routing)
            const currentStream =
              state.workflowStreams.get(owner) || new Set();
            requestedStreamNames.forEach((s) => currentStream.add(s));
            state.workflowStreams.set(owner, currentStream);

            // Persist every requested stream for this scope, including streams
            // already subscribed by another workflow or an earlier listener.
            const routingStreamNames = requestedStreamNames;

            // Persist to Redis
            await this.persistState(userId, source);

            // Store routing stream names in Redis (:streams key)
            await this.redisPub.sadd(streamsKey, ...routingStreamNames);
            this.trackSubscriptionKey(userId, streamsKey);
            console.log(
              `💾 [MarketControl] Stored ${routingStreamNames.length} routing stream names in ${streamsKey}`,
            );

            // Persist broker resolution state (e.g. Dhan symbol->securityId map)
            // for one-time rehydration on process restart (never per tick).
            const subCfg = getBrokerStreamConfig(source);
            if (subCfg.persistSubscriptionState) {
              const snapshot = subCfg.persistSubscriptionState();
              if (snapshot && Object.keys(snapshot).length > 0) {
                await this.redisPub.hset(`md:resolution:${source}`, snapshot);
              }
            }

            // Extract symbols from new stream names for workflow notification
            // const newSymbols = [
            //   ...new Set(
            //     newStreamNames.map((name) => extractSymbol(source, name)),
            //   ),
            // ];

            // Notify active streaming workflows about new symbols (respecting scope)
            if (!owner?.startsWith("editor~")) notifyReady = () => this.updateActiveStreamingWorkflows(
              userId,
              routingStreamNames,
              // symbols,
              scope,
              targetWorkflowId,
              // tradingSource ? streamType : tradingNativeStreams,
            );

            console.log(
              `✅ [MarketControl] Recorded ${requestedStreamNames.length} subscription stream(s) on ${source}`,
            );
            assertCurrent();
            return readiness;
          } catch (error) {
            // Only release resources acquired by this attempt; prior claims survive.
            newStreamNames.forEach(name => state!.streams.delete(name));
            try {
              state.gateway.unsubscribeStreams(newStreamNames);
            } catch {
              console.warn("Failed to send unsubscribe during subscription rollback");
            }
            if (previousWorkflowStreams.size) state.workflowStreams.set(owner, previousWorkflowStreams);
            else state.workflowStreams.delete(owner);
            const addedRouting = requestedStreamNames.filter(name => !previousRouting.has(name));
            if (addedRouting.length) {
              try {
                await this.redisPub.srem(streamsKey, ...addedRouting);
                if (!previousRouting.size) this.forgetSubscriptionKey(userId, streamsKey);
              } catch {
                console.warn("Failed to remove routing entries during subscription rollback");
              }
            }
            if (state.streams.size === 0) {
              state.gateway.disconnect();
              this.sourceStates.delete(stateKey);
              try {
                await this.redisPub.del(REDIS_CHANNELS.gatewayState(userId, getUnifiedSocketStateSource(source)));
              } catch {
                console.warn("Failed to remove persisted gateway state during subscription rollback");
              }
            } else {
              await this.persistState(userId, source);
            }
            throw error;
          }
        }
      });
      if (msg.requestId) {
        await this.redisPub.set(
          `md:subscription:result:${userId}:${msg.requestId}`,
          JSON.stringify({ success: true, readiness }),
          "EX", 120,
        );
      }
      await notifyReady?.();
    } catch (error) {
      const failedStateKey = this.getStateKey(userId, source);
      const failedState = this.sourceStates.get(failedStateKey);
      if (failedState && failedState.streams.size === 0) {
        failedState.gateway.disconnect();
        this.sourceStates.delete(failedStateKey);
      }
      if (msg.requestId) {
        await this.redisPub.set(
          `md:subscription:result:${userId}:${msg.requestId}`,
          JSON.stringify({ success: false, error: error instanceof Error ? error.message : "Subscription failed" }),
          "EX", 120,
        );
      }
      console.error(
        `❌ [MarketControl] Failed to handle subscribe for ${source}:`,
        error,
      );
      throw error;
    }
  }

  /**
   * Handle unsubscribe control message
   */
  private async findSubscriptionKeys(pattern: string): Promise<string[]> {
    const keys = new Set<string>();
    let cursor = "0";
    do {
      const [next, batch] = await this.redisPub.scan(cursor, "MATCH", pattern, "COUNT", 100);
      batch.forEach(key => keys.add(key));
      cursor = next;
    } while (cursor !== "0");
    return [...keys];
  }

  private trackSubscriptionKey(userId: string, key: string): void {
    const keys = this.subscriptionKeysByUser.get(userId) ?? new Set<string>();
    keys.add(key);
    this.subscriptionKeysByUser.set(userId, keys);
  }

  private forgetSubscriptionKey(userId: string, key: string): void {
    const keys = this.subscriptionKeysByUser.get(userId);
    keys?.delete(key);
    if (!keys?.size) this.subscriptionKeysByUser.delete(userId);
  }

  private gatewaySubscriptionKeys(userId: string, source: MarketSource, environment: string): string[] {
    const gatewaySource = getUnifiedSocketStateSource(source);
    return [...(this.subscriptionKeysByUser.get(userId) ?? [])].filter(key => {
      const match = SUBSCRIPTION_KEY.exec(key);
      return match?.[4] === environment && getUnifiedSocketStateSource(match[3]) === gatewaySource;
    });
  }

  private async getClaimedStreams(keys: string[], streams: string[]): Promise<Set<string>> {
    const claimed = new Set<string>();
    if (!keys.length || !streams.length) return claimed;

    // Pipeline SISMEMBER so deployments without SMISMEMBER can check claims in one round trip.
    const membership = this.redisPub.pipeline();
    for (const key of keys) {
      for (const stream of streams) membership.sismember(key, stream);
    }
    const replies = await membership.exec();
    if (!replies) throw new Error("Failed to read subscription claims");
    replies.forEach(([error, present], index) => {
      if (error) throw error;
      if (present === 1) claimed.add(streams[index % streams.length]);
    });
    return claimed;
  }

  private async handleUnsubscribe(msg: ControlMessage, entireClaim = false): Promise<void> {
    const { userId, source, workflowId, symbols, streamType, interval, exchange,
      contractType, environment, scope, targetWorkflowId } = msg;

    try {
      if (!environment) throw new Error(`Missing required environment for unsubscribe (${source})`);
      const owner = scope === "workflow" ? targetWorkflowId || workflowId : workflowId;
      if (scope === "workflow" && !owner) throw new Error("A workflow ID is required for workflow-scoped unsubscribe");

      const stateKey = this.getStateKey(userId, source);
      const state = this.sourceStates.get(stateKey);
      const subscriber = MarketDataSubscriber.getInstance();
      if (state && !symbols.length && !entireClaim) {
        if (workflowId) {
          await subscriber.unregisterWorkflow(userId, workflowId);
          state.workflowStreams.delete(workflowId);
        }
        return;
      }

      const streamsKey = scope === "workflow"
        ? REDIS_CHANNELS.workflowSubscriptionStreams(userId, owner, source, environment)
        : REDIS_CHANNELS.globalSubscriptionStreams(userId, source, environment);
      const persistedStreams = await this.redisPub.smembers(streamsKey);
      const requested = new Set(entireClaim || !symbols.length ? persistedStreams : isTradingSource(source)
        ? (streamType ?? []).map(type => tradingRoutingKey(source, type))
        : buildNativeStreamNames(source, symbols, streamType, interval, contractType, exchange));
      const removed = persistedStreams.filter(stream => requested.has(stream));
      if (!removed.length) {
        if (!persistedStreams.length) this.forgetSubscriptionKey(userId, streamsKey);
        return;
      }

      const matchingGateway = state?.environment === environment ? state : undefined;
      const otherKeys = matchingGateway
        ? this.gatewaySubscriptionKeys(userId, source, environment).filter(key => key !== streamsKey)
        : [];
      const claimed = await this.getClaimedStreams(otherKeys, removed);
      const unclaimed = removed.filter(stream => !claimed.has(stream));

      // Keep the claim available for retries if a shared gateway's unsubscribe throws.
      if (matchingGateway && unclaimed.length) {
        const unclaimedOnGateway = unclaimed.filter(stream => matchingGateway.streams.has(stream));
        if (unclaimedOnGateway.length && unclaimedOnGateway.length < matchingGateway.streams.size) {
          matchingGateway.gateway.unsubscribeStreams(unclaimedOnGateway);
          // A retry after a failed claim removal must not unsubscribe twice.
          if (entireClaim) unclaimedOnGateway.forEach(stream => matchingGateway.streams.delete(stream));
        }
      }
      await this.redisPub.srem(streamsKey, ...removed).catch(async error => {
        if (!entireClaim || await this.redisPub.scard(streamsKey) !== 0) throw error;
      });
      if (removed.length === persistedStreams.length) this.forgetSubscriptionKey(userId, streamsKey);

      if (matchingGateway) {
        const ownerStreams = matchingGateway.workflowStreams.get(owner);
        removed.forEach(stream => ownerStreams?.delete(stream));
        if (ownerStreams?.size === 0) matchingGateway.workflowStreams.delete(owner);
        unclaimed.forEach(stream => matchingGateway.streams.delete(stream));
        if (matchingGateway.streams.size) {
          await this.persistState(userId, source);
        } else {
          matchingGateway.gateway.disconnect();
          this.sourceStates.delete(stateKey);
          await this.redisPub.del(REDIS_CHANNELS.gatewayState(userId, getUnifiedSocketStateSource(source)));
        }
      }

      if (entireClaim) return;
      const editorOwner = EDITOR_OWNER.exec(owner ?? "");
      if (editorOwner) {
        await subscriber.removeStreamsFromRegistration(
          userId, REDIS_CHANNELS.TestListenerRouting(userId, editorOwner[1]), removed, editorOwner[2],
        );
      } else if (owner) {
        await subscriber.removeStreamsFromRegistration(userId, owner, removed);
      }
    } catch (error) {
      console.error(`❌ [MarketControl] Failed to handle unsubscribe for ${source}:`, error);
      throw error;
    }
  }

  /**
   * Connect to a gateway using credentials
   */
  private async connectGateway(
    source: MarketSource,
    userId: string,
    credentialId?: string,
    feed?: string,
    marketType?: string,
    environment?: string,
    deadline = Date.now() + 15000,
  ): Promise<void> {
    const bounded = async <T>(operation: Promise<T>): Promise<T> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([operation, new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Gateway startup timed out. Please retry.")),
            Math.max(0, deadline - Date.now()));
        })]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };
    let connectingGateway: MarketDataGateway | undefined;
    try {
      // Map source to credential service type and gateway source
      const baseSource = source.split("_")[0];

      const serviceType = baseSource;
      const gatewaySource = baseSource;

      ({ feed, marketType } = this.connectionOptions(source, feed, marketType));
      let creds: any;

      // Use getCredentials (like brokers) when credentialId is provided
      if (credentialId) {
        const { credentials } = await bounded(CredentialManager.getCredentials(
          userId,
          serviceType,
          credentialId,
          { useCache: !GATEWAY_CONFIGS[baseSource]?.connectionCredentialFields },
        ));

        if (!credentials?.client_json) {
          throw new Error(
            `No credentials found for ${serviceType}/${credentialId}`,
          );
        }

        console.log(
          `🔑 [MarketControl] Retrieved credentials for ${serviceType}/${credentialId}`,
        );
        creds = credentials.client_json;
      } else {
        // Fallback: get most recent credential (backward compatibility)
        const { credentials, error } =
          await bounded(CredentialManager.getDecryptedCredentials(userId, serviceType));

        if (error || !credentials) {
          throw new Error(`No credentials found for ${serviceType}: ${error}`);
        }

        console.log(
          `🔑 [MarketControl] Retrieved credentials for ${serviceType} (fallback)`,
        );
        creds = credentials;
      }

      // Add feed parameter to credentials if provided (for Alpaca)
      if (feed) {
        creds = { ...creds, feed };
        console.log(
          `📡 [MarketControl] Using ${feed.toUpperCase()} feed for ${source}`,
        );
      }

      // Add environment for broker WS routing (Binance + Alpaca)
      if (environment) {
        creds = {
          ...creds,
          environment,
        };
        console.log(
          `🌐 [MarketControl] Using ${environment} environment for ${source}`,
        );
      }
      if (marketType) {
        creds = { ...creds, marketType: marketType };
        console.log(
          `📊 [MarketControl] Using ${marketType} asset type for ${source}`,
        );
      }

      // Get or create gateway instance using mapped gateway source
      // Pass original source (e.g., 'alpaca_news') for behavior routing
      const gatewayInstanceSource = getUnifiedSocketStateSource(source);
      const gateway = MarketDataGateway.getInstance(
        gatewaySource,
        gatewayInstanceSource,
        this.getStateKey(userId, source),
      );

      connectingGateway = gateway;
      // Connect gateway with credentials
      if (Date.now() >= deadline) throw new Error("Gateway startup timed out. Please retry.");
      await bounded(gateway.connect(creds, {
        userId,
        credentialId: credentialId || "default",
        source: gatewayInstanceSource,
      }));

      // Track state with streams (single source of truth)
      this.sourceStates.set(this.getStateKey(userId, source), {
        source: gatewayInstanceSource as MarketSource,
        gateway,
        connectedUserId: userId,
        credentialId: credentialId || "default",
        credentialIdentity: credentialId ? this.credentialIdentity(source, creds) : undefined,
        environment,
        feed,
        marketType,
        streams: this.sourceStates.get(this.getStateKey(userId, source))?.streams ?? new Set(), // Native stream names as single source of truth
        workflowStreams: this.sourceStates.get(this.getStateKey(userId, source))?.workflowStreams ?? new Map(),
      });

      console.log(
        `✅ [MarketControl] Gateway ${source} connected for user ${userId}`,
      );
    } catch (error) {
      connectingGateway?.disconnect();
      console.error(
        `❌ [MarketControl] Failed to connect gateway ${source}:`,
        error,
      );
      throw error;
    }
  }

  /**
   * Persist gateway state to Redis (with circuit breaker)
   */
  private async persistState(
    userId: string,
    source: MarketSource,
  ): Promise<void> {
    const state = this.sourceStates.get(this.getStateKey(userId, source));
    if (!state) return;

    const persistedSource = getUnifiedSocketStateSource(source);

    const stateData = {
      userId: state.connectedUserId,
      credentialId: state.credentialId,
      environment: state.environment,
      feed: state.feed,
      marketType: state.marketType,
      // Store native stream names directly
      streams: Array.from(state.streams),
      workflowStreams: Array.from(state.workflowStreams.entries()).map(
        ([wfId, stream]) => ({
          workflowId: wfId,
          streams: Array.from(stream),
        }),
      ),
      timestamp: new Date().toISOString(),
    };

    try {
      await redisSetBreaker.fire(
        REDIS_CHANNELS.gatewayState(userId, persistedSource),
        JSON.stringify(stateData),
      );

      if (persistedSource !== source) {
        await this.redisPub.del(REDIS_CHANNELS.gatewayState(userId, source));
      }

      console.log(
        `💾 [MarketControl] Persisted state for ${source} as ${persistedSource}`,
      );
    } catch (error) {
      console.warn(
        `⚠️ [MarketControl] Failed to persist state for ${source}, continuing with in-memory state`,
      );
      // Continue operation - state is still in memory
    }
  }

  /**
   * Restore active subscriptions from Redis on startup
   */
  private async restoreFromRedis(): Promise<void> {
    try {
      console.log("🔄 [MarketControl] Restoring gateway states from Redis...");

      const stateKeys = await this.redisPub.keys("gateway:userId:*:*:state");
      let restoredCount = 0;

      for (const stateKey of stateKeys) {
        const match = stateKey.match(/^gateway:userId:([^:]+):([^:]+):state$/);
        if (!match) {
          continue;
        }
        const [, userId, source] = match;
        const stateJson = await this.redisPub.get(stateKey);

        if (stateJson) {
          try {
            const stateData = JSON.parse(stateJson);
            const persistedWorkflowStreams = stateData.workflowStreams || [];

            console.log(`📦 [MarketControl] Found saved state for ${source}:`, {
              userId: stateData.userId,
              streamCount: stateData.streams?.length || 0,
              workflowCount: persistedWorkflowStreams.length || 0,
            });

            const restoredStateKey = this.getStateKey(
              userId,
              source as MarketSource,
            );
            const subscribedStreams: string[] = stateData.environment
              ? [...new Set((await Promise.all(
                  this.gatewaySubscriptionKeys(userId, source, stateData.environment)
                    .map(key => this.redisPub.smembers(key)),
                )).flat())]
              : stateData.streams ?? [];
            if (!subscribedStreams.length) {
              await this.redisPub.del(stateKey);
              continue;
            }

            let state = this.sourceStates.get(restoredStateKey);

            // Rehydrate broker resolution state (e.g. Dhan symbol->securityId
            // map) before connecting. Gateway open can immediately resubscribe,
            // so native names without securityId must be resolvable first.
            const restoreCfg = getBrokerStreamConfig(source as MarketSource);
            if (restoreCfg.restoreSubscriptionState) {
              const snapshot = await this.redisPub.hgetall(
                `md:resolution:${source}`,
              );
              if (snapshot && Object.keys(snapshot).length > 0) {
                restoreCfg.restoreSubscriptionState(snapshot);
              }
            }

            if (!state || !state.gateway.getStats().connected) {
              // Reconnect gateway. unifiedSocket aliases (for example, schwab_trading)
              // deliberately collapse to the base gateway state key.
              await this.connectGateway(
                source as MarketSource,
                userId,
                stateData.credentialId,
                stateData.feed,
                stateData.marketType,
                stateData.environment,
              );
              state = this.sourceStates.get(restoredStateKey)!;
            }

            // Restore streams directly - no conversion needed!
            subscribedStreams.forEach(stream => state.streams.add(stream));
            state.gateway.subscribeStreams(subscribedStreams);

            // Restore workflow mappings
            if (Array.isArray(persistedWorkflowStreams)) {
              persistedWorkflowStreams.forEach((wf: any) => {
                const streams = new Set<string>();
                const persistedStreams = Array.isArray(wf.streams)
                  ? wf.streams
                  : [];

                persistedStreams.forEach((s: string) => streams.add(String(s)));

                state.workflowStreams.set(wf.workflowId, streams);
              });
            }

            restoredCount++;
            console.log(
              `✅ [MarketControl] Restored ${source} gateway with ${state.streams.size} streams`,
            );
          } catch (error) {
            console.error(
              `❌ [MarketControl] Failed to restore ${source}:`,
              error,
            );
          }
        }
      }

      console.log(
        `✅ [MarketControl] Restored ${restoredCount} gateway(s) from Redis`,
      );
    } catch (error) {
      console.error("❌ [MarketControl] Failed to restore from Redis:", error);
    }
  }

  /**
   * Get current statistics for all gateways
   */
  getStats() {
    const stats: Record<string, any> = {};

    for (const [stateKey, state] of this.sourceStates.entries()) {
      stats[stateKey] = {
        connected: state.gateway.getStats().connected,
        authenticated: state.gateway.getStats().authenticated,
        source: state.source,
        userId: state.connectedUserId,
        streamCount: state.streams.size,
        streams: Array.from(state.streams),
        workflowCount: state.workflowStreams.size,
        workflows: Array.from(state.workflowStreams.entries()).map(
          ([wfId, streams]) => ({
            workflowId: wfId,
            streamCount: streams.size,
          }),
        ),
      };
    }

    return {
      initialized: this.initialized,
      gatewayCount: this.sourceStates.size,
      gateways: stats,
    };
  }

  /**
   * Cleanup and disconnect all gateways
   */
  async cleanup(): Promise<void> {
    console.log("🧹 [MarketControl] Cleaning up...");

    for (const [, state] of this.sourceStates.entries()) {
      try {
        state.gateway.disconnect();
        console.log(`✅ [MarketControl] Disconnected ${state.source} gateway`);
      } catch (error) {
        console.error(
          `❌ [MarketControl] Error disconnecting ${state.source}:`,
          error,
        );
      }
    }

    this.sourceStates.clear();
    this.subscriptionKeysByUser.clear();
    clearInterval(this.cleanupTimer);
    this.cleanupTimer = undefined;

    await this.redisSub.quit();
    await this.redisPub.quit();
    console.log("✅ [MarketControl] Cleanup complete");
  }
}

