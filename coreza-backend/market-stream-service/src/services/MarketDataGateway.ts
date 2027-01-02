import WebSocket from "ws";
import { randomUUID } from "crypto";
import { LOG } from "../utils/logging";
import { LIVE_TIMING_ENABLED, liveEventKind } from "../utils/liveTiming";
import { liveClocksHealthy } from "../utils/liveClockHealth";
import type { SubscriptionReadinessPolicy } from "../marketGateways/types";
import { getRedisQueue } from "../config/redis";
import { REDIS_CHANNELS } from "../config/redisChannels";
import {
  GatewayConfig,
  GATEWAY_CONFIGS,
  GatewayPreConnectContext,
  SubscribeOptions,
} from "../marketGateways";
import { CorezaMarketEvent, MarketSource } from "../types/marketEvent";
import { redisPublishBreaker } from "../utils/redisCircuitBreaker";
import { RedisBuffer } from "./RedisBuffer";
import { brokerOrderOwnerRoute } from "./OrderOwnerRegistry";
import {
  resolveTradingPublishStreamName,
} from "../config/brokerStreamConfig";
import { createLogger } from "../utils/logger";
import {
  marketMessagesCounter,
  marketMessageLatencyHistogram,
  activeGatewayConnectionsGauge,
} from "../utils/metrics";
import {
  alertGatewayDisconnected,
  alertMaxReconnectAttempts,
} from "../utils/alerting";
import {
  parseStreamName,
  extractSymbol,
} from "../utils/streamName";

const TRADING_LIFECYCLE_EVENTS = new Set([
  "algo_update",
  "trade_updates",
  "ORDER_TRADE_UPDATE",
  "executionReport",
  "account_activity",
  "account_activity ",
  "order_update",
  "order_alert",
  "listen_key_expired",
]);

export class MarketDataGateway {
  // Key: full source_id (e.g., 'alpaca_news', 'alpaca_stream') for unique instances
  private static instances = new Map<string, MarketDataGateway>();

  private ws: WebSocket | null = null;
  private config: GatewayConfig;
  private source: string; // Full source_id for behavior routing (e.g., 'alpaca_news')
  private readonly timingGeneration = LIVE_TIMING_ENABLED ? randomUUID() : "";
  private credentials: any = null;
  private preConnectContext: GatewayPreConnectContext | null = null;
  private orderOwnerRoute?: string;
  private orderOwnerEnvironment?: string;
  // Single source of truth: native stream names (btcusdt@kline_1m, bars.AAPL)
  private subscribedStreams = new Set<string>();
  private confirmedStreams = new Set<string>();
  private sentStreams = new Map<string, number>();
  private pendingSubscriptions = new Map<string, unknown>();
  private startupError: string | null = null;
  private subscribedStreamSources = new Map<string, string>();
  private isAuthenticated = false;
  private reconnectAttempts = 0;
  private redis = getRedisQueue();
  private logger = createLogger("MarketDataGateway");
  private keepaliveInterval: NodeJS.Timeout | null = null;
  private tradingKeepaliveInterval: NodeJS.Timeout | null = null;
  private messageSequence = 0;
  private awaitingPostAuth = false;
  private lastFatalControlMessage: unknown = null;
  private lastPongAt: number | null = null;
  private connectionGeneration = 0;
  private connectPromise: Promise<void> | null = null;
  private connectReject: ((error: Error) => void) | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private connectionOpenedAt: number | null = null;
  private lastSubscribeSentAt: number | null = null;

  private constructor(config: GatewayConfig, source: string) {
    this.config = config;
    this.source = source;
  }

  /**
   * Get or create a gateway instance.
   * @param gatewaySource - The gateway config key (e.g., 'alpaca')
   * @param sourceId - The full source_id for behavior routing (e.g., 'alpaca_news', 'alpaca_stream')
   * @param instanceKey - Optional unique key for instance isolation (e.g., user+source)
   */
  static getInstance(
    gatewaySource: MarketSource,
    sourceId?: string,
    instanceKey?: string,
  ): MarketDataGateway {
    const sourceKey = sourceId || gatewaySource;
    const key = instanceKey || sourceKey;

    if (!this.instances.has(key)) {
      const config = GATEWAY_CONFIGS[gatewaySource];
      if (!config) throw new Error(`Unknown market source: ${gatewaySource}`);
      this.instances.set(key, new MarketDataGateway(config, sourceKey));
    }
    return this.instances.get(key)!;
  }

  connect(
    credentials: any,
    preConnectContext?: GatewayPreConnectContext,
  ): Promise<void> {
    if (this.connectPromise) return this.connectPromise;
    if (this.ws?.readyState === WebSocket.OPEN && this.isAuthenticated) return Promise.resolve();
    if (this.ws?.readyState === WebSocket.CONNECTING) {
      return Promise.reject(
        new Error(
          `Gateway ${this.source} is connecting without a tracked connect promise`,
        ),
      );
    }

    this.credentials = credentials;
    if (preConnectContext) {
      this.preConnectContext = preConnectContext;
    }

    const generation = ++this.connectionGeneration;
    this.connectPromise = this.connectSocket(credentials, preConnectContext, generation).finally(() => {
      if (generation === this.connectionGeneration) {
        this.connectPromise = null;
        this.connectReject = null;
      }
    });

    return this.connectPromise;
  }

  private async connectSocket(
    credentials: any,
    preConnectContext: GatewayPreConnectContext | undefined,
    generation: number,
  ): Promise<void> {
    // Run pre-connect setup if required (e.g., Schwab OAuth streaming URL fetch, Binance listenKey)
    const needsPreConnect =
      typeof this.config.requiresPreConnect === "function"
        ? this.config.requiresPreConnect(this.source, credentials)
        : this.config.requiresPreConnect;
    if (needsPreConnect && this.config.preConnect) {
      if (!this.preConnectContext) {
        throw new Error(
          `Missing pre-connect context for ${this.source} gateway`,
        );
      }

      this.logger.info({ source: this.source }, "Running pre-connect setup");
      const preparation = this.config.preConnect(credentials, preConnectContext ?? this.preConnectContext);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const prepared = await Promise.race([preparation, new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Gateway setup timed out. Please retry.")), 8000);
        })]);
        if (generation !== this.connectionGeneration) throw new Error("Gateway startup was cancelled.");
        this.credentials = prepared;
      } catch {
        // A late REST setup must never open a socket or retain keepalive timers.
        void preparation.then(prepared => {
          if (prepared?._listenKeyRefreshInterval) clearInterval(prepared._listenKeyRefreshInterval);
          return prepared?._closeListenKey?.();
        }).catch(() => {});
        throw new Error("Gateway setup could not be completed. Please retry.");
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    if (generation !== this.connectionGeneration) {
      throw new Error("Gateway startup was cancelled.");
    }
    // Compute the non-secret route once per authenticated connection.
    this.orderOwnerRoute = undefined;
    this.orderOwnerEnvironment = undefined;
    const connectedUser = this.preConnectContext?.userId;
    if (this.source === "binance_trading") {
      const market = String(this.credentials?.marketType ?? "").toLowerCase() === "futures" ? "futures" : "spot";
      this.orderOwnerEnvironment = this.credentials?.environment === "testnet" ? "testnet" : "live";
      this.orderOwnerRoute = brokerOrderOwnerRoute(this.source, connectedUser, this.orderOwnerEnvironment, market, this.credentials?.api_key);
    } else if (this.source === "dhan_trading") {
      this.orderOwnerEnvironment = String(this.credentials?.environment ?? "").toLowerCase() === "sandbox" ? "sandbox" : "live";
      this.orderOwnerRoute = brokerOrderOwnerRoute(this.source, connectedUser, this.orderOwnerEnvironment, "orders", String(this.credentials?.client_id ?? ""));
    }
    // Pass source to wsUrl function for behavior routing (e.g., alpaca_news uses different URL)
    const url =
      typeof this.config.wsUrl === "function"
        ? this.config.wsUrl(this.credentials, this.source)
        : this.config.wsUrl;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error("Gateway connection timed out. Please retry."));
        this.disconnect();
      }, 10000);
      const complete = () => { clearTimeout(timer); resolve(); };
      const fail = (error: Error) => { clearTimeout(timer); reject(error); };
      this.connectReject = fail;
      let socket: WebSocket;
      try {
        socket = new WebSocket(url, { headers: this.config.makeAuthHeaders?.(this.credentials) });
      } catch {
        fail(new Error("Gateway connection could not be created. Check the environment and feed."));
        return;
      }
      this.ws = socket;
      this.isAuthenticated = false;
      this.startupError = null;
      this.confirmedStreams.clear();
      this.sentStreams.clear();
      this.pendingSubscriptions.clear();
      const isCurrentSocket = () => this.ws === socket;

      socket.on("open", () => {
        if (!isCurrentSocket()) {
          if (LOG) this.logger.debug(
            { source: this.source },
            "Ignoring open from replaced gateway socket",
          );
          return;
        }

        this.logger.info({ source: this.source }, "Gateway connected");
        this.clearReconnectTimer();
        this.connectionOpenedAt = Date.now();
        this.lastPongAt = null;
        activeGatewayConnectionsGauge.set({ source: this.source }, 1);
        this.startKeepalive();
        this.awaitingPostAuth = false;
        this.lastFatalControlMessage = null;
        const authMsg = this.config.makeAuthMessage?.(
          this.credentials,
          this.source,
        );
        if (authMsg) {
          const payload = this.encodeMessage(authMsg);
          if (this.assertSocketBoundary(authMsg, "send")) {
            this.logger.info(
              {
                source: this.source,
              },
              "Sending gateway authentication message",
            );
            socket.send(payload);
            if (this.authCompletesOnSend()) {
              this.markConnectionReady(complete);
            }
          }
        } else {
          this.markConnectionReady(complete);
        }
      });

      socket.on("message", (data: WebSocket.RawData, isBinary: boolean) => {
        if (!isCurrentSocket()) {
          if (LOG) this.logger.debug(
            { source: this.source },
            "Ignoring message from replaced gateway socket",
          );
          return;
        }
        const buffer = Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.isBuffer(data)
            ? data
            : Buffer.from(new Uint8Array(data));
        this.handleMessage(buffer, complete, isBinary);
      });

      socket.on("close", (code: number) => {
        if (!isCurrentSocket()) {
          if (LOG) this.logger.debug(
            { source: this.source, code },
            "Ignoring close from replaced gateway socket",
          );
          return;
        }

        const now = Date.now();
        const uptimeMs = this.connectionOpenedAt
          ? now - this.connectionOpenedAt
          : null;
        const msSinceSubscribe = this.lastSubscribeSentAt
          ? now - this.lastSubscribeSentAt
          : null;
        this.logger.warn(
          {
            source: this.source,
            code,
            uptimeMs,
            msSinceSubscribe,
            lastPongAt: this.lastPongAt,
          },
          "Gateway disconnected",
        );
        this.ws = null;
        activeGatewayConnectionsGauge.set({ source: this.source }, 0);
        alertGatewayDisconnected(
          this.source,
          `Connection closed: ${code}`,
        );
        this.isAuthenticated = false;
        this.awaitingPostAuth = false;
        this.stopKeepalive();
        this.stopTradingKeepalive();
        this.clearCredentialIntervals();
        this.resetReconnectAttemptsAfterStableClose(uptimeMs);
        this.handleReconnect();
        fail(
          new Error(
            `Gateway disconnected before connection completed (code ${code}). Please retry.`,
          ),
        );
      });

      socket.on("error", (err) => {
        if (!isCurrentSocket()) {
          if (LOG) this.logger.debug(
            { source: this.source, error: err },
            "Ignoring error from replaced gateway socket",
          );
          return;
        }
        this.logger.error({ source: this.source }, "Gateway connection failed");
        this.startupError = "Gateway connection failed. Please retry.";
        fail(new Error(this.startupError));
      });

      socket.on("ping", (payload: Buffer) => {
        if (!isCurrentSocket()) {
          if (LOG) this.logger.debug(
            { source: this.source },
            "Ignoring ping from replaced gateway socket",
          );
          return;
        }
        if (LOG) this.logger.debug(
          { source: this.source, payloadBytes: payload.length, autoPong: true },
          "Received gateway ping",
        );
      });

      socket.on("pong", (payload: Buffer) => {
        if (!isCurrentSocket()) {
          if (LOG) this.logger.debug(
            { source: this.source },
            "Ignoring pong from replaced gateway socket",
          );
          return;
        }
        this.lastPongAt = Date.now();
        if (LOG) this.logger.debug(
          { source: this.source, payloadBytes: payload.length },
          "Received gateway pong",
        );
      });

      socket.on("unexpected-response", (_request, response) => {
        if (!isCurrentSocket()) {
          if (LOG) this.logger.debug(
            { source: this.source },
            "Ignoring unexpected response from replaced gateway socket",
          );
          return;
        }
        response.resume();
        this.logger.error({ source: this.source, statusCode: response.statusCode }, "Gateway handshake rejected");
        fail(new Error(`Gateway handshake rejected (HTTP ${response.statusCode ?? "unknown"}). Check the environment and feed.`));
      });
    });
  }

  private async handleMessage(
    buffer: Buffer,
    resolveConnect?: () => void,
    isBinary = false,
  ): Promise<void> {
    try {
      const startTime = Date.now();
      const clockVerified = LIVE_TIMING_ENABLED && liveClocksHealthy();
      const messages = this.config.parseMessage(buffer, this.source, isBinary);

      // Provider messages can include authentication material.
      if (LOG) this.logger.debug(
        { source: this.source, messageCount: messages.length },
        "Provider messages received",
      );

      for (const msg of messages) {

        // Check for auth success/error messages
        if (
          !this.isAuthenticated &&
          !this.awaitingPostAuth &&
          this.config.isAuthSuccess &&
          this.config.isAuthSuccess(msg, this.source)
        ) {
          if (this.config.postAuthHook && this.ws) {
            this.logger.info(
              { source: this.source },
              "Authentication successful, running post-auth hook",
            );
            const postAuthStarted = this.config.postAuthHook(
              this.ws,
              this.credentials,
              this.source,
              this.logger,
            );
            if (postAuthStarted) {
              this.awaitingPostAuth = true;
            } else {
              this.markConnectionReady(resolveConnect);
            }
          } else {
            this.markConnectionReady(resolveConnect);
          }
          continue;
        }

        if (
          this.awaitingPostAuth &&
          this.config.isPostAuthSuccess &&
          this.config.isPostAuthSuccess(msg, this.source)
        ) {
          this.markConnectionReady(resolveConnect);
          continue;
        }

        if (
          this.config.isAuthError &&
          this.config.isAuthError(msg, this.source)
        ) {
          this.startupError = this.describeStartupError(msg);
          if (!this.isAuthenticated) {
            this.connectReject?.(new Error(this.startupError));
            this.ws?.close();
          }
          continue;
        }

        // Handle control messages (subscription confirmations, etc.) - pass source
        if (this.config.handleControlMessage) {
          this.config.handleControlMessage(msg, this.logger, this.source);
        }

        if (this.config.isFatalControlMessage?.(msg, this.source)) {
          this.lastFatalControlMessage = msg;
          this.startupError = "Provider rejected stream startup. Check the feed and subscription.";
        }

        // Provider startup checks apply to control messages, not market ticks.
        if (!this.config.shouldPublish(msg, this.source)) {
          const startupError = this.config.describeStartupError?.(msg, this.source);
          if (startupError) this.startupError = startupError;
          else this.confirmSubscription(msg);
          continue;
        }

        // Normalize message - pass source for proper event formatting
        const event = this.config.normalize(msg, this.source);
        if (!event) continue;
        const isTradingLifecycleEvent =
          typeof event.type === "string" &&
          TRADING_LIFECYCLE_EVENTS.has(event.type);
        if (isTradingLifecycleEvent) {
          event._listenerUserId = this.preConnectContext?.userId;
          if (this.orderOwnerRoute) {
            event._listenerOrderRoute = this.orderOwnerRoute;
            event._listenerEnvironment = this.orderOwnerEnvironment;
          }
        }
        if (!event.symbol && !isTradingLifecycleEvent) continue;
        event._seq = ++this.messageSequence;
        // Keep ordering domain bound to gateway source identifier (this.source),
        // not normalized event.source. Example: alpaca_trading -> *_trading domain.
        event._orderingDomain = `${this.source}:${event.type}`;
        if (LIVE_TIMING_ENABLED) event._timing = {
          gatewayReceivedAt: startTime,
          eventKind: liveEventKind(event.type),
          gatewayGeneration: this.timingGeneration,
          clockVerified,
        };

        if (event.type === "news") {
          const eventSymbols = Array.isArray(event.symbols)
            ? event.symbols.map((s: string) => String(s).toUpperCase())
            : [];

          for (const subscribedStream of this.subscribedStreams) {
            if (!subscribedStream.endsWith("@news")) continue;

            const subscribedSymbol = subscribedStream
              .split("@")[0]
              .toUpperCase();
            const subscribedNormalized = subscribedSymbol.replace(/\//g, "");
            if (
              subscribedNormalized !== "*" &&
              !eventSymbols.includes(subscribedNormalized)
            ) {
              continue;
            }

            const channel = REDIS_CHANNELS.streamData(subscribedStream);
            const publishEvent = {
              ...event,
              symbol: subscribedSymbol,
            };
            await this.publishToRedis(channel, JSON.stringify(publishEvent));
            if (LOG) {
              console.log(`🔴 [DEBUG-1] PUBLISHED to Redis channel: ${channel}`);
            }

            marketMessagesCounter.inc({
              source: this.source,
              stream: subscribedStream,
            });
          }

          continue;
        }

        // Publish to Redis symbol channel with circuit breaker
        // Trading sources use fixed stream names to match subscriber expectations

        const exchangePart = event.exchange
          ? `@${event.exchange.toLowerCase()}`
          : "";
        const stream = isTradingLifecycleEvent
          ? resolveTradingPublishStreamName(event.source, event.type)
          : event.timeframe
            ? event.contractType
              ? `${event.symbol.toLowerCase()}_${event.contractType.toLowerCase()}@${event.type}_${event.timeframe}`
              : `${event.symbol.toLowerCase()}${exchangePart}@${event.type}_${event.timeframe}`
            : event.contractType
              ? `${event.symbol.toLowerCase()}_${event.contractType.toLowerCase()}@${event.type}`
              : `${event.symbol.toLowerCase()}${exchangePart}@${event.type}`;

        const channel = REDIS_CHANNELS.streamData(stream);
        await this.publishToRedis(channel, JSON.stringify(event));
        if (LOG) {
          console.log(`🔴 [DEBUG-1] PUBLISHED to Redis channel: ${channel}`);
        }

        // Metrics
        marketMessagesCounter.inc({
          source: this.source,
          stream: stream,
        });
        const latency = (Date.now() - startTime) / 1000;
        marketMessageLatencyHistogram.observe({ source: this.source }, latency);

        if (LOG) this.logger.debug(
          {
            source: this.source,
            stream: stream,
            price: event.c,
          },
          "Market event published",
        );
      }
    } catch (error) {
      this.logger.error({ source: this.source, error }, "Message parse error");
    }
  }

  // private resolveTradingRoutingKey(event: CorezaMarketEvent): string {
  //   const nativeEventType =
  //     event.rawOrderData?.e ||
  //     (event.type === "algo_update"
  //       ? "ALGO_UPDATE"
  //       : event.type === "listen_key_expired"
  //         ? "listenKeyExpired"
  //         : "ORDER_TRADE_UPDATE");
  //   return tradingRoutingKey(this.source, nativeEventType);
  // }

  /**
   * Publish to Redis with circuit breaker and fallback buffering
   */
  private async publishToRedis(
    channel: string,
    message: string,
  ): Promise<void> {
    try {
      await redisPublishBreaker.fire(channel, message);
    } catch (error) {
      this.logger.warn(
        { source: this.source, channel },
        "Redis unavailable, buffering message",
      );
      RedisBuffer.getInstance().bufferMessage(channel, message);
    }
  }

  private sendGatewayMessages(msg: unknown): number {
    const messages = Array.isArray(msg) ? msg : [msg];
    let sentCount = 0;

    for (const message of messages) {
      if (message === null || message === undefined) continue;
      const payload = this.encodeMessage(message);
      if (this.assertSocketBoundary(message, "send")) {
        this.ws?.send(payload);
        sentCount += 1;
      }
    }

    return sentCount;
  }

  private makeSubscribeMessageSafely(
    streams: string[],
    streamSource: string,
  ): unknown | undefined {
    try {
      const msg = this.config.makeSubscribeMessage(
        streams,
        streamSource,
        this.credentials,
      );
      const payloadCount = this.countGatewayMessages(msg);

      if (payloadCount === 0) {
        this.logger.warn(
          { source: this.source, streamSource, streams },
          "No subscribe payload generated; skipping gateway send",
        );
        return undefined;
      }

      if (LOG) this.logger.debug(
        {
          source: this.source,
          streamSource,
          streamCount: streams.length,
          payloadCount,
        },
        "Generated subscribe payloads",
      );
      return msg;
    } catch (error) {
      this.logger.error(
        { source: this.source, streamSource, streams, err: error },
        "Failed to generate subscribe payload",
      );
      return undefined;
    }
  }

  private countGatewayMessages(msg: unknown): number {
    const messages = Array.isArray(msg) ? msg : [msg];
    return messages.filter(
      (message) => message !== null && message !== undefined,
    ).length;
  }

  /**
   * Subscribe to streams using native stream names directly
   * This is the primary subscription method
   */
  subscribeStreams(streamNames: string[]): void {
    const newStreams = streamNames.filter(
      (name) => !this.subscribedStreams.has(name),
    );

    if (newStreams.length === 0) {
      if (LOG) this.logger.debug(
        { source: this.source },
        "All streams already subscribed",
      );
      return;
    }

    // Add to tracking
    newStreams.forEach((name) => {
      this.subscribedStreams.add(name);
      this.subscribedStreamSources.set(name, this.source);
    });

    if (this.ws?.readyState === WebSocket.OPEN && this.isAuthenticated) {
      const msg = this.makeSubscribeMessageSafely(newStreams, this.source);
      if (!msg) {
        if (this.subscriptionReadiness().requiresSubscriptionMessage) {
          throw new Error("No subscription could be sent. Check the requested streams.");
        }
        return;
      }
      const payloadCount = this.sendGatewayMessages(msg);
      if (!payloadCount) throw new Error("Subscription could not be sent on this connection.");
      this.trackSubscriptionSend(newStreams, msg);
      this.lastSubscribeSentAt = Date.now();
      this.logger.info(
        { source: this.source, streams: newStreams, payloadCount },
        "Subscribed to streams",
      );
    }
  }

  private subscriptionReadiness() {
    return this.config.subscriptionReadiness?.(this.source) ?? {
      requiresSubscriptionMessage: true,
      confirmation: "sent" as const,
      observationMs: 0,
    };
  }

  private describeStartupError(msg: unknown): string {
    return this.config.describeStartupError?.(msg, this.source) ??
      "Provider rejected stream startup. Check the credentials, feed and subscription.";
  }

  private trackSubscriptionSend(streams: string[], payload: unknown): void {
    for (const stream of streams) {
      this.sentStreams.set(stream, Date.now());
      if (this.subscriptionReadiness().confirmation !== "acknowledgment") continue;
      const expected = this.config.makeSubscriptionExpectation?.(stream, payload, this.source, this.credentials);
      if (expected !== undefined) this.pendingSubscriptions.set(stream, expected);
    }
  }

  private confirmSubscription(msg: unknown): void {
    for (const [stream, expected] of this.pendingSubscriptions) {
      if (this.config.isSubscriptionConfirmed?.(msg, expected, this.source)) {
        this.confirmedStreams.add(stream);
        this.pendingSubscriptions.delete(stream);
      }
    }
  }

  isSubscriptionReady(streams: string[]): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN || !this.isAuthenticated || this.startupError) return false;
    const policy = this.subscriptionReadiness();
    return streams.length > 0 && streams.every(stream => {
      if (!this.subscribedStreams.has(stream)) return false;
      if (policy.confirmation === "acknowledgment") return this.confirmedStreams.has(stream);
      const readyAt = policy.confirmation === "connection"
        ? this.connectionOpenedAt : this.sentStreams.get(stream);
      return readyAt != null && Date.now() - readyAt >= (policy.observationMs ?? 0);
    });
  }

  async waitForSubscriptionReady(streams: string[], deadline: number): Promise<SubscriptionReadinessPolicy["confirmation"]> {
    const socket = this.ws;
    while (Date.now() < deadline) {
      if (this.startupError) throw new Error(this.startupError);
      if (this.ws !== socket || socket?.readyState !== WebSocket.OPEN) {
        throw new Error("Gateway disconnected during stream startup. Please retry.");
      }
      if (this.isSubscriptionReady(streams)) return this.subscriptionReadiness().confirmation;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error("Subscription readiness timed out. Please retry.");
  }

  /**
   * Unsubscribe from streams using native stream names
   */
  unsubscribeStreams(streamNames: string[]): void {
    const existingStreams = streamNames.filter((name) =>
      this.subscribedStreams.has(name),
    );

    if (existingStreams.length === 0) return;

    if (this.ws?.readyState === WebSocket.OPEN) {
      const msg = this.config.makeUnsubscribeMessage(
        existingStreams,
        this.source,
        this.credentials,
      );
      this.sendGatewayMessages(msg);
      this.logger.info(
        { source: this.source, streams: existingStreams },
        "Unsubscribed from streams",
      );
    }

    existingStreams.forEach((name) => {
      this.subscribedStreams.delete(name);
      this.confirmedStreams.delete(name);
      this.sentStreams.delete(name);
      this.pendingSubscriptions.delete(name);
      this.subscribedStreamSources.delete(name);
    });

    if (this.isAuthenticated && !this.lastFatalControlMessage) this.startupError = null;
  }

  private resubscribeAll(): void {
    if (this.subscribedStreams.size === 0) return;

    const streamsBySource = new Map<string, string[]>();
    for (const stream of this.subscribedStreams) {
      const streamSource =
        this.subscribedStreamSources.get(stream) || this.source;
      const streams = streamsBySource.get(streamSource) || [];
      streams.push(stream);
      streamsBySource.set(streamSource, streams);
    }

    for (const [streamSource, streams] of streamsBySource.entries()) {
      const msg = this.makeSubscribeMessageSafely(streams, streamSource);
      if (!msg) continue;

      const payloadCount = this.sendGatewayMessages(msg);
      if (!payloadCount) {
        this.startupError = "Subscription could not be sent on this connection.";
        continue;
      }
      this.trackSubscriptionSend(streams, msg);
      this.lastSubscribeSentAt = Date.now();
      this.logger.info(
        { source: this.source, streamSource, streams, payloadCount },
        "Resubscribed to streams",
      );
    }
  }

  private assertSocketBoundary(msg: any, direction: "send" | "receive"): boolean {
    if (!msg || typeof msg !== "object") return true;
    const allowed = this.config.validateOutbound?.(msg, this.source) ?? true;
    if (!allowed) this.logger.error({ source: this.source, direction }, "Dropped payload outside socket protocol");
    return allowed;
  }

  private isBinaryProtocol(source = this.source): boolean {
    return typeof this.config.isBinary === "function"
      ? this.config.isBinary(source)
      : Boolean(this.config.isBinary);
  }

  private authCompletesOnSend(source = this.source): boolean {
    return typeof this.config.authCompletesOnSend === "function"
      ? this.config.authCompletesOnSend(source)
      : Boolean(this.config.authCompletesOnSend);
  }

  private encodeMessage(msg: any): Buffer | string {
    if (this.isBinaryProtocol()) {
      return this.config.encodeOutboundBinary
        ? this.config.encodeOutboundBinary(msg)
        : Buffer.from(JSON.stringify(msg));
    }

    // JSON protocol (default)
    return JSON.stringify(msg);
  }

  private handleReconnect(): void {
    if (this.reconnectTimer) {
      if (LOG) this.logger.debug(
        { source: this.source },
        "Reconnect already scheduled; skipping duplicate request",
      );
      return;
    }

    if (this.lastFatalControlMessage) {
      const reasonCode = (this.lastFatalControlMessage as { reasonCode?: unknown }).reasonCode;
      this.logger.error(
        {
          source: this.source,
          ...(typeof reasonCode === "number" && Number.isInteger(reasonCode) && reasonCode >= 100 && reasonCode <= 999
            ? { controlMessage: { reasonCode } } : {}),
        },
        "Suppressing reconnect after fatal gateway control message",
      );
      this.lastFatalControlMessage = null;
      return;
    }

    const maxAttempts = this.config.maxReconnectAttempts ?? 5;
    if (this.reconnectAttempts >= maxAttempts) {
      console.error(`[${this.source}] Max reconnection attempts reached`);
      alertMaxReconnectAttempts(this.source, maxAttempts);
      return;
    }

    const baseDelay = this.config.reconnectDelay ?? 1000;
    const exponential = baseDelay * Math.pow(2, this.reconnectAttempts);
    const capped = this.config.maxReconnectDelay
      ? Math.min(exponential, this.config.maxReconnectDelay)
      : exponential;
    const jitter =
      this.config.reconnectJitter && this.config.reconnectJitter > 0
        ? Math.floor(Math.random() * (this.config.reconnectJitter + 1))
        : 0;
    const delay = capped + jitter;
    this.reconnectAttempts++;

    console.log(
      `[${this.source}] Reconnecting in ${delay}ms (attempt ${this.reconnectAttempts}/${maxAttempts})`,
    );

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.credentials) return;
      this.connect(this.credentials, this.preConnectContext ?? undefined).catch(
        (error) => {
          this.logger.error(
            { source: this.source, error },
            "Gateway reconnect failed",
          );
        },
      );
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (!this.reconnectTimer) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  private startKeepalive(): void {
    this.stopKeepalive();
    this.keepaliveInterval = setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.ws.ping();
        if (LOG) this.logger.debug({ source: this.source }, "Sent keepalive ping");
      }
    }, 30000); // Ping every 30 seconds
  }

  private startTradingKeepalive(): void {
    this.stopTradingKeepalive();

    const hasKeepalive = this.config.makeTradingKeepaliveMessage?.(
      this.credentials,
      this.source,
    );
    if (!hasKeepalive) return;

    this.tradingKeepaliveInterval = setInterval(
      () => {
        if (this.ws?.readyState !== WebSocket.OPEN) return;
        const keepaliveMsg = this.config.makeTradingKeepaliveMessage?.(
          this.credentials,
          this.source,
        );
        if (!keepaliveMsg) return;

        const payload = this.encodeMessage(keepaliveMsg);
        if (this.assertSocketBoundary(keepaliveMsg, "send")) {
          this.ws.send(payload);
          if (LOG) this.logger.debug(
            { source: this.source },
            "Sent trading keepalive ping",
          );
        }
      },
      30 * 60 * 1000,
    );
  }

  private stopTradingKeepalive(): void {
    if (this.tradingKeepaliveInterval) {
      clearInterval(this.tradingKeepaliveInterval);
      this.tradingKeepaliveInterval = null;
    }
  }

  private markConnectionReady(resolveConnect?: () => void): void {
    this.logger.info({ source: this.source }, "Authentication successful");
    this.clearReconnectTimer();
    if (this.config.reconnectResetAfterMs === undefined) {
      this.reconnectAttempts = 0;
    }
    this.isAuthenticated = true;
    this.awaitingPostAuth = false;
    this.resubscribeAll();
    this.startTradingKeepalive();
    if (resolveConnect) resolveConnect();
  }

  private resetReconnectAttemptsAfterStableClose(uptimeMs: number | null): void {
    const resetAfterMs = this.config.reconnectResetAfterMs;
    if (resetAfterMs === undefined || uptimeMs === null || uptimeMs < resetAfterMs) {
      return;
    }

    this.logger.info(
      { source: this.source, uptimeMs, reconnectResetAfterMs: resetAfterMs },
      "Resetting reconnect attempts after stable gateway connection",
    );
    this.reconnectAttempts = 0;
  }

  private stopKeepalive(): void {
    if (this.keepaliveInterval) {
      clearInterval(this.keepaliveInterval);
      this.keepaliveInterval = null;
    }
  }

  /**
   * Clear any intervals stored on credentials (e.g., Binance listenKey refresh)
   */
  private clearCredentialIntervals(): void {
    if (this.credentials?._listenKeyRefreshInterval) {
      clearInterval(this.credentials._listenKeyRefreshInterval);
      this.credentials._listenKeyRefreshInterval = null;
    }

    if (typeof this.credentials?._closeListenKey === "function") {
      Promise.resolve(this.credentials._closeListenKey()).catch((error) => {
        this.logger.warn(
          { source: this.source, error },
          "Failed to close listenKey during teardown",
        );
      });
      this.credentials._closeListenKey = null;
    }
  }

  disconnect(): void {
    ++this.connectionGeneration;
    this.clearReconnectTimer();
    this.connectReject?.(
      new Error(`Gateway ${this.source} disconnected intentionally`),
    );
    this.connectPromise = null;
    this.connectReject = null;
    this.stopKeepalive();
    this.stopTradingKeepalive();
    this.clearCredentialIntervals();
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    this.isAuthenticated = false;
    this.awaitingPostAuth = false;
    this.lastFatalControlMessage = null;
    this.reconnectAttempts = 0;
  }

  getStats() {
    return {
      source: this.source,
      connected: this.ws?.readyState === WebSocket.OPEN,
      authenticated: this.isAuthenticated,
      subscribedStreams: Array.from(this.subscribedStreams),
      reconnectAttempts: this.reconnectAttempts,
    };
  }
}
