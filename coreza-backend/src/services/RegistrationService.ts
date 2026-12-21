/**
 * Coreza - Open-source trading workflow automation platform
 * Copyright (C) 2026 Coreza-io
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License v3.0.
 *
 * See the LICENSE file for details.
 */

/**
 * ============================================
 * REGISTRATION SERVICE
 * ============================================
 *
 * Centralized service for managing test listener registrations.
 * Handles rate limiting, creation, deletion, activity tracking, and cleanup.
 *
 * All Redis operations use keys from REDIS_CHANNELS for consistency.
 */

import { randomUUID } from "crypto";
import { getRedisQueue, getRedisCache, marketStreamRoute } from "../config/redis";
import { REDIS_CHANNELS } from "../config/redisChannels";
import {
  MAX_LISTENERS_PER_USER,
  LISTENER_TTL_SECONDS,
  LUA_INCREMENT_LISTENER_COUNT,
  LUA_DECREMENT_LISTENER_COUNT,
} from "../config/streaming";
import logger from "../utils/logger";

// ============================================
// TYPES
// ============================================

export interface ListenerParams {
  registrationId?: string;
  expiresAt?: number;
  userId: string;
  workflowId: string;
  nodeId: string;
  source: string;
  mode: string;
  scope: string;
  environment?: string;
  symbols?: string[];
  streamTypes?: string[];
  exchange?: string;
  assetType?: string;
  marketType?: string;
  contractType?: "perpetual" | "current_quarter" | "next_quarter";
  interval?: string;
  depth_levels?: string;
}

export interface ListenerData {
  registrationId?: string;
  exchange: any;
  userId: string;
  workflowId: string;
  nodeId: string;
  status: "listening" | "stopped";
  startedAt: string;
  mode: string;
  scope: string;
  source: string;
  environment?: string;
  symbols?: string[];
  streamTypes?: string[];
  assetType?: string;
  marketType?: string;
  contractType?: "perpetual" | "current_quarter" | "next_quarter";
  interval?: string;
  depth_levels?: string;
}

export interface CleanupResult {
  cleaned: number;
  total: number;
}

// ============================================
// REGISTRATION SERVICE
// ============================================

export class RegistrationService {
  static async getEditorListener(userId: string, workflowId: string): Promise<ListenerData | null> {
    const value = await getRedisCache().get(REDIS_CHANNELS.TestListenerRouting(userId, workflowId));
    return value ? JSON.parse(value) as ListenerData : null;
  }

  static async hasEditorRoutingRecord(userId: string, workflowId: string, registrationId: string): Promise<boolean> {
    const routingId = REDIS_CHANNELS.TestListenerRouting(userId, workflowId);
    const value = await getRedisQueue().get(REDIS_CHANNELS.workflowRegistration(userId, routingId));
    return value ? JSON.parse(value)?.testListener?.registrationId === registrationId : false;
  }

  static async deleteEditorRoutingRecord(
    userId: string,
    workflowId: string,
    nodeId: string,
    registrationId: string,
  ): Promise<void> {
    const routingId = REDIS_CHANNELS.TestListenerRouting(userId, workflowId);
    await getRedisQueue().eval(
      `local value = redis.call('GET', KEYS[1])
       if not value then return 0 end
       local receiver = cjson.decode(value)
       if receiver.nodeId ~= ARGV[1] or not receiver.testListener
          or receiver.testListener.registrationId ~= ARGV[2] then return 0 end
       return redis.call('DEL', KEYS[1])`,
      1, REDIS_CHANNELS.workflowRegistration(userId, routingId), nodeId, registrationId,
    );
  }

  /** Claim startup before any broker subscription can be changed by a second request. */
  static async claimEditorListenerStartup(
    userId: string,
    workflowId: string,
    nodeId: string,
    ttlSeconds: number,
  ): Promise<(() => Promise<void>) | null> {
    const redis = getRedisCache();
    const listenerKey = REDIS_CHANNELS.TestListenerRouting(userId, workflowId);
    const startupKey = `${listenerKey}:starting`;
    const token = randomUUID();
    const claimed = await redis.eval(
      `local listener = redis.call('GET', KEYS[1])
       if listener and cjson.decode(listener).nodeId ~= ARGV[1] then return 0 end
       if redis.call('SET', KEYS[2], ARGV[2], 'EX', ARGV[3], 'NX') then return 1 end
       return 0`,
      2, listenerKey, startupKey, nodeId, token, String(ttlSeconds),
    );
    if (!claimed) return null;
    return async () => {
      await redis.eval(
        "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0",
        1, startupKey, token,
      );
    };
  }

  /**
   * Check and increment listener count (rate limiting)
   * Returns true if allowed, false if limit exceeded
   */
  static async checkAndIncrementListenerCount(
    userId: string,
  ): Promise<boolean> {
    const redis = getRedisCache();
    const countKey = REDIS_CHANNELS.userListenerCount(userId);

    const allowed = await redis.eval(
      LUA_INCREMENT_LISTENER_COUNT,
      1,
      countKey,
      String(MAX_LISTENERS_PER_USER),
      String(LISTENER_TTL_SECONDS),
    );

    if (allowed === 0) {
      logger.warn(
        { userId, maxListeners: MAX_LISTENERS_PER_USER },
        "User exceeded max test listeners",
      );
      return false;
    }

    return true;
  }

  /**
   * Decrement listener count when a listener is stopped
   */
  static async decrementListenerCount(userId: string): Promise<void> {
    const redis = getRedisCache();
    const countKey = REDIS_CHANNELS.userListenerCount(userId);
    await redis.eval(LUA_DECREMENT_LISTENER_COUNT, 1, countKey);
  }

  /**
   * Create a test listener with TTL
   */
  static async createListener(params: ListenerParams): Promise<string> {
    const {
      userId,
      workflowId,
      nodeId,
      source,
      mode = "listen",
      scope,
      environment,
      symbols,
      streamTypes,
      exchange,
      assetType,
      marketType,
      contractType,
      interval,
      depth_levels,
    } = params;
    const redis = getRedisCache();

    const listenerKey = params.registrationId
      ? REDIS_CHANNELS.TestListenerRouting(userId, workflowId)
      : REDIS_CHANNELS.Listener(userId, workflowId, nodeId);
    const now = new Date().toISOString();

    const listenerData: ListenerData = {
      registrationId: params.registrationId,
      userId,
      workflowId,
      nodeId,
      status: "listening",
      startedAt: now,
      mode,
      scope,
      source,
      environment,
      symbols,
      streamTypes,
      exchange,
      assetType,
      marketType,
      contractType,
      interval,
      depth_levels,
    };

    // Store listener with TTL (auto-expire)
    await redis.setex(
      listenerKey,
      params.expiresAt === undefined ? LISTENER_TTL_SECONDS : Math.max(1, Math.ceil((params.expiresAt - Date.now()) / 1000)),
      JSON.stringify(listenerData),
    );

    // Add to user's active listeners SET for efficient per-user queries
    const userListenersKey = REDIS_CHANNELS.userActiveListeners(userId);
    await redis.sadd(userListenersKey, listenerKey);

    logger.debug(
      { userId, workflowId, nodeId, source, listenerKey },
      "Created test listener",
    );

    return listenerKey;
  }

  /**
   * Delete a test listener and clean up associated resources
   */
  static async deleteListener(
    userId: string,
    workflowId: string,
    nodeId: string,
    expectedRegistrationId?: string,
  ): Promise<boolean> {
    const redis = getRedisCache();

    const listenerKey = expectedRegistrationId
      ? REDIS_CHANNELS.TestListenerRouting(userId, workflowId)
      : REDIS_CHANNELS.Listener(userId, workflowId, nodeId);
    const resultKey = `${listenerKey}:result`;
    const userListenersKey = REDIS_CHANNELS.userActiveListeners(userId);

    if (expectedRegistrationId) {
      const deleted = await redis.eval(
        `local value = redis.call('GET', KEYS[1])
         if not value then return 0 end
         local listener = cjson.decode(value)
         if listener.registrationId ~= ARGV[1] or listener.nodeId ~= ARGV[2] then return 0 end
         redis.call('DEL', KEYS[1], KEYS[2])
         redis.call('SREM', KEYS[3], KEYS[1])
         return 1`,
        3, listenerKey, resultKey, userListenersKey, expectedRegistrationId, nodeId,
      );
      if (!deleted) return false;
      await this.decrementListenerCount(userId);
      return true;
    }

    // Delete listener and result keys
    await redis.del(listenerKey);
    await redis.del(resultKey);

    // Remove from user's active listeners SET
    const removed = await redis.srem(userListenersKey, listenerKey);
    // Decrement count
    if (removed) await this.decrementListenerCount(userId);

    logger.debug(
      { userId, workflowId, nodeId, listenerKey },
      "Deleted test listener",
    );
    return Boolean(removed);
  }

  /**
   * Update activity timestamp for a workflow registration
   */
  static async updateActivity(
    userId: string,
    workflowId: string,
  ): Promise<boolean> {
    const redis = getRedisCache();
    const regKey = REDIS_CHANNELS.workflowRegistration(userId, workflowId);

    const data = await redis.get(regKey);
    if (!data) {
      return false;
    }

    try {
      const registration = JSON.parse(data);
      registration.lastActivityAt = new Date().toISOString();
      await redis.set(regKey, JSON.stringify(registration));
      return true;
    } catch (error) {
      logger.warn(
        { userId, workflowId, error },
        "Failed to update registration activity",
      );
      return false;
    }
  }

  /**
   * Publish registration control message to market-stream-service
   */
  static async publishRegisterWorkflow(params: {
    userId: string;
    workflowId: string;
    nodeId: string;
    source: string;
    scope: string;
    environment?: string;
    onlyClosedBars?: boolean;
    interval?: string;
    isLive?: boolean;
    activationId?: string;
    registrationId?: string;
    listenerExpiresAt?: number;
    subscriptionWorkflowId?: string;
    symbols?: string[];
    streamTypes?: string[];
    readinessChecks?: { source: string; symbols: string[]; streamType: string[];
      feed?: string; credentialId?: string; marketType?: string;
      exchange?: string; interval?: string; contractType?: string }[];
    // symbolMatchMode?: "exact" | "wildcard";
    // tradingNativeStreams?: string[];
  }): Promise<void> {
    const controlMessage = {
      action: "register_workflow",
      userId: params.userId,
      workflowId: params.workflowId,
      nodeId: params.nodeId,
      source: params.source,
      scope: params.scope,
      environment: params.environment,
      onlyClosedBars: params.onlyClosedBars ?? true, // Default to true
      interval: params.interval,
      isLive: params.isLive ?? false,
      activationId: params.activationId,
      marketRoute: params.isLive ? marketStreamRoute() : undefined,
      registrationId: params.registrationId,
      listenerExpiresAt: params.listenerExpiresAt,
      subscriptionWorkflowId: params.subscriptionWorkflowId,
      readinessChecks: params.readinessChecks,
      // symbols: params.symbols ?? [],
      // streamTypes: params.streamTypes ?? [],
      // symbolMatchMode: params.symbolMatchMode ?? "exact",
      // tradingNativeStreams: params.tradingNativeStreams ?? [],
    };

    if (params.readinessChecks) {
      const requestId = randomUUID();
      const expiresAt = Date.now() + 15000;
      const connection = getRedisQueue().duplicate({ lazyConnect: true,
        enableOfflineQueue: false, maxRetriesPerRequest: 0, commandTimeout: 15000,
        retryStrategy: () => null });
      connection.on("error", () => {});
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Listener startup timed out. Please retry.")), 15000);
      });
      const bounded = <T>(promise: Promise<T>) => Promise.race([promise, deadline]);
      try {
        await bounded(connection.connect());
        await bounded(connection.publish(REDIS_CHANNELS.controlRegister,
          JSON.stringify({ ...controlMessage, requestId, expiresAt: expiresAt - 500 })));
        const resultKey = `md:registration:result:${params.userId}:${requestId}`;
        while (Date.now() < expiresAt) {
          const raw = await bounded(connection.get(resultKey));
          if (raw) {
            await bounded(connection.del(resultKey));
            const result = JSON.parse(raw);
            if (!result.success) throw new Error(result.error || "Listener registration failed");
            if (params.isLive && result.marketRoute !== marketStreamRoute()) {
              throw new Error("Market service did not confirm the live Redis route.");
            }
            return;
          }
          await bounded(new Promise(resolve => setTimeout(resolve, 100)));
        }
        throw new Error("Listener startup timed out. Please retry.");
      } finally {
        if (timer) clearTimeout(timer);
        connection.disconnect();
      }
    }
    await getRedisQueue().publish(
      REDIS_CHANNELS.controlRegister,
      JSON.stringify(controlMessage),
    );

    logger.debug({ ...params }, "Published register_workflow control message");
  }

  /**
   * Publish unregistration control message to market-stream-service
   */
  static async publishUnregisterWorkflow(params: {
    userId: string;
    workflowId: string;
    isTestListener?: boolean;
    registrationId?: string;
  }): Promise<void> {
    const redis = getRedisQueue();

    const controlMessage = {
      action: "unregister_workflow",
      userId: params.userId,
      workflowId: params.workflowId,
      isTestListener: params.isTestListener,
      registrationId: params.registrationId,
    };

    await redis.publish(
      REDIS_CHANNELS.controlUnregister,
      JSON.stringify(controlMessage),
    );

    logger.debug(
      { ...params },
      "Published unregister_workflow control message",
    );
  }

  static async queueWorkflowSubscriptionCleanup(userId: string, workflowId: string, activationId?: string, setup = false): Promise<string> {
    const member = REDIS_CHANNELS.workflowCleanupMember(userId, workflowId, activationId, setup);
    const result = await getRedisQueue().multi()
      .zadd(REDIS_CHANNELS.workflowCleanupRequests, Date.now(), member)
      .publish(REDIS_CHANNELS.controlUnregister, JSON.stringify({
        action: "unregister_workflow",
        userId,
        workflowId,
        activationId,
        setup,
        cleanupSubscriptions: true,
      })).exec();
    if (!result?.[0] || result[0][0]) throw new Error("Failed to queue workflow subscription cleanup");
    if (result[1]?.[0]) logger.warn({ workflowId }, "Workflow cleanup queued without notifying the market stream service");
    return member;
  }

  static async publishUnregisterEditorListener(userId: string, workflowId: string, registrationId: string): Promise<void> {
    const subscriptionWorkflowId = REDIS_CHANNELS.EditorSubscriptionOwner(workflowId, registrationId);
    const member = `${userId}:${subscriptionWorkflowId}`;
    const result = await getRedisQueue().multi()
      .set(REDIS_CHANNELS.editorListenerStopped(member), "1", "EX", 600)
      .zadd(REDIS_CHANNELS.editorListenerDeadlines, Date.now(), member)
      .publish(REDIS_CHANNELS.controlUnregister, JSON.stringify({
        action: "unregister_workflow",
        userId,
        workflowId: REDIS_CHANNELS.TestListenerRouting(userId, workflowId),
        isTestListener: true,
        registrationId,
        subscriptionWorkflowId,
      })).exec();
    if (!result || result.some(([error]) => error)) throw new Error("Failed to queue editor listener cleanup");
  }

  static async isEditorListenerStopped(userId: string, workflowId: string, registrationId: string): Promise<boolean> {
    const owner = REDIS_CHANNELS.EditorSubscriptionOwner(workflowId, registrationId);
    return Boolean(await getRedisQueue().exists(REDIS_CHANNELS.editorListenerStopped(`${userId}:${owner}`)));
  }

  /**
   * Cleanup all test listeners for a user (e.g., on sign out)
   */
  static async cleanupUserListeners(userId: string): Promise<CleanupResult> {
    const redis = getRedisCache();
    const userListenersKey = REDIS_CHANNELS.userActiveListeners(userId);

    const editorPrefix = REDIS_CHANNELS.TestListenerRouting(userId, "");
    const listenerKeys = (await redis.smembers(userListenersKey)).filter(key => key.startsWith(editorPrefix));
    let cleanedCount = 0;

    for (const listenerKey of listenerKeys) {
      try {
        const listenerData = JSON.parse(await redis.get(listenerKey) ?? "null") as ListenerData | null;
        if (!listenerData?.registrationId) {
          const removed = await redis.eval(
            "if redis.call('EXISTS', KEYS[1]) == 0 then return redis.call('SREM', KEYS[2], KEYS[1]) end return 0",
            2, listenerKey, userListenersKey,
          );
          if (removed) await this.decrementListenerCount(userId);
          continue;
        }

        if (!await this.deleteListener(userId, listenerData.workflowId, listenerData.nodeId, listenerData.registrationId)) continue;
        await this.publishUnregisterEditorListener(userId, listenerData.workflowId, listenerData.registrationId);

        cleanedCount++;
      } catch (err) {
        logger.error(
          { listenerKey, error: err },
          "Failed to cleanup test listener",
        );
      }
    }

    logger.info(
      { userId, cleaned: cleanedCount, total: listenerKeys.length },
      "User listeners cleanup completed",
    );

    return { cleaned: cleanedCount, total: listenerKeys.length };
  }
}

export default RegistrationService;
