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
import { getRedisQueue, getRedisCache } from "../config/redis";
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
  /**
   * Delete user active listeners SET key when empty.
   */
  private static async deleteActiveListenersSetIfEmpty(
    userListenersKey: string,
  ): Promise<void> {
    const redis = getRedisCache();
    const remaining = await redis.scard(userListenersKey);

    if (remaining === 0) {
      await redis.del(userListenersKey);
    }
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

    const listenerKey = REDIS_CHANNELS.Listener(userId, workflowId, nodeId);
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

    const listenerKey = REDIS_CHANNELS.Listener(userId, workflowId, nodeId);
    const resultKey = REDIS_CHANNELS.ListenerResult(userId, workflowId, nodeId);
    const userListenersKey = REDIS_CHANNELS.userActiveListeners(userId);

    if (expectedRegistrationId) {
      const deleted = await redis.eval(
        `local value = redis.call('GET', KEYS[1])
         if not value or cjson.decode(value).registrationId ~= ARGV[1] then return 0 end
         redis.call('DEL', KEYS[1], KEYS[2])
         redis.call('SREM', KEYS[3], KEYS[1])
         return 1`,
        3, listenerKey, resultKey, userListenersKey, expectedRegistrationId,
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
    await this.deleteActiveListenersSetIfEmpty(userListenersKey);

    // Decrement count
    if (removed) await this.decrementListenerCount(userId);

    logger.debug(
      { userId, workflowId, nodeId, listenerKey },
      "Deleted test listener",
    );
    return Boolean(removed);
  }

  /**
   * Get all active listeners for a user
   */
  static async getActiveListeners(userId: string): Promise<ListenerData[]> {
    const redis = getRedisCache();
    const userListenersKey = REDIS_CHANNELS.userActiveListeners(userId);

    const listenerKeys = await redis.smembers(userListenersKey);
    const listeners: ListenerData[] = [];

    for (const key of listenerKeys) {
      const data = await redis.get(key);
      if (data) {
        try {
          listeners.push(JSON.parse(data));
        } catch {
          // Key exists in SET but data is invalid, clean up
          await redis.srem(userListenersKey, key);
        }
      } else {
        // Key exists in SET but not in Redis, clean up orphan
        await redis.srem(userListenersKey, key);
      }
    }

    await this.deleteActiveListenersSetIfEmpty(userListenersKey);

    return listeners;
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
    registrationId?: string;
    listenerExpiresAt?: number;
    symbols?: string[];
    streamTypes?: string[];
    readinessChecks?: { source: string; symbols: string[]; streamType: string[];
      feed?: string; credentialId?: string; marketType?: string;
      exchange?: string; interval?: string; contractType?: string }[];
    // symbolMatchMode?: "exact" | "wildcard";
    // tradingNativeStreams?: string[];
  }): Promise<void> {
    const redis = getRedisCache();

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
      registrationId: params.registrationId,
      listenerExpiresAt: params.listenerExpiresAt,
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
    await redis.publish(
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

  /**
   * Cleanup all test listeners for a user (e.g., on sign out)
   */
  static async cleanupUserListeners(userId: string): Promise<CleanupResult> {
    const redis = getRedisCache();
    const userListenersKey = REDIS_CHANNELS.userActiveListeners(userId);

    // Get all test listener keys for this user
    const listenerKeys = await redis.smembers(userListenersKey);
    let cleanedCount = 0;

    for (const listenerKey of listenerKeys) {
      try {
        // Get listener data for logging
        const listenerData = JSON.parse(await redis.get(listenerKey) ?? "null") as ListenerData | null;
        if (listenerData) {
          logger.debug(
            { listenerKey, source: listenerData.source },
            "Cleaning up test listener",
          );
        }

        // Delete the listener key and result key
        await redis.del(listenerKey);
        await redis.del(`${listenerKey}:result`);

        // Remove from user's active listeners SET
        await redis.srem(userListenersKey, listenerKey);

        // Publish unregister message to market-stream-service
        await this.publishUnregisterWorkflow({
          userId,
          workflowId: listenerData?.registrationId
            ? REDIS_CHANNELS.TestListenerRouting(userId, listenerData.workflowId)
            : listenerKey,
          isTestListener: true,
          registrationId: listenerData?.registrationId,
        });

        cleanedCount++;
      } catch (err) {
        logger.error(
          { listenerKey, error: err },
          "Failed to cleanup test listener",
        );
      }
    }

    await this.deleteActiveListenersSetIfEmpty(userListenersKey);

    // Reset user's listener count
    const countKey = REDIS_CHANNELS.userListenerCount(userId);
    await redis.del(countKey);

    logger.info(
      { userId, cleaned: cleanedCount, total: listenerKeys.length },
      "User listeners cleanup completed",
    );

    return { cleaned: cleanedCount, total: listenerKeys.length };
  }
}

export default RegistrationService;
