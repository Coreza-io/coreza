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
 * STATUS SERVICE
 * ============================================
 *
 * Centralized service for aggregating subscription status.
 * Provides read-only views of gateway states, registrations, and subscriptions.
 *
 * All Redis operations use keys from REDIS_CHANNELS for consistency.
 */

import { getRedisCache, getRedisQueue } from "../config/redis";
import { REDIS_CHANNELS, REDIS_KEY_PATTERNS } from "../config/redisChannels";
import { supabase } from "../config/supabase";
import logger from "../utils/logger";
import { parseStreamName } from "../utils/streamName";

// ============================================
// TYPES
// ============================================

export interface GatewayState {
  source: string;
  connected: boolean;
  symbols: string[];
  eventTypes: string[];
  connectedAt: string | null;
  lastMessageAt: string | null;
}

export interface WorkflowRegistration {
  workflowId: string;
  workflowName?: string;
  nodeId: string;
  registrationId?: string;
  streams: string[];
  symbols: string[];
  eventTypes: string[];
  source: string;
  isActive: boolean;
}

export interface WorkflowScopedSubscription {
  workflowId: string;
  subscriptionWorkflowId?: string;
  workflowName?: string;
  source: string;
  symbols: string[];
  streams?: string[]; // Native stream names (e.g., btcusdt@kline_1m)
  environment: string;
}

export interface SubscriptionStatus {
  sources: GatewayState[];
  workflows: WorkflowRegistration[];
  userSubscriptions: Record<string, string[]>; // source -> stream names (new)
  environment: Record<string, string>;
  workflowScopedSubscriptions: WorkflowScopedSubscription[];
  stats: {
    totalSources: number;
    totalStreams: number;
    totalWorkflows: number;
    connectedSources: string[];
  };
}

// ============================================
// STATUS SERVICE
// ============================================

export class StatusService {
  /**
   * Get all gateway states for a user
   */
  static async getGatewayStates(userId: string): Promise<GatewayState[]> {
    const redis = getRedisQueue();
    const gatewayKeys = await redis.keys(
      REDIS_KEY_PATTERNS.userGatewayStates(userId),
    );
    const sources: GatewayState[] = [];

    for (const key of gatewayKeys) {
      const stateStr = await redis.get(key);
      if (stateStr) {
        try {
          const state = JSON.parse(stateStr);
          // Extract source from key: gateway:userId:{userId}:{source}:state
          const sourceMatch = key.match(
            new RegExp(`^gateway:userId:${userId}:([^:]+):state$`),
          );
          if (sourceMatch) {
            sources.push({
              source: sourceMatch[1],
              connected: true,
              symbols: state.symbols || [],
              eventTypes: state.eventTypes || [],
              connectedAt: state.connectedAt || null,
              lastMessageAt: state.lastMessageAt || null,
            });
          }
        } catch (e) {
          logger.error({ key, error: e }, "Error parsing gateway state");
        }
      }
    }

    return sources;
  }

  /**
   * Get all workflow registrations for a user
   */
  static async getWorkflowRegistrations(
    userId: string,
  ): Promise<WorkflowRegistration[]> {
    const redis = getRedisCache();
    const routingRedis = getRedisQueue();
    const regKeys = await routingRedis.keys(
      REDIS_KEY_PATTERNS.userWorkflowRegistrations(userId),
    );
    const registrations: WorkflowRegistration[] = [];
    const workflowIds = new Set<string>();

    for (const key of regKeys) {
      const regStr = await routingRedis.get(key);
      if (regStr) {
        try {
          const reg = JSON.parse(regStr);
          const workflowId = reg.testListener?.workflowId ?? reg.workflowId;
          if (typeof workflowId !== "string" || !workflowId) continue;
          registrations.push({
            workflowId,
            nodeId: reg.nodeId,
            registrationId: reg.testListener?.registrationId,
            streams: reg.streams || [],
            symbols: reg.symbols || [],
            eventTypes: reg.eventTypes || [],
            source: reg.source || "unknown",
            isActive: reg.testListener?.expiresAt === undefined || Date.now() < reg.testListener.expiresAt,
          });
          workflowIds.add(workflowId);
        } catch (e) {
          logger.error(
            { key, error: e },
            "Error parsing workflow registration",
          );
        }
      }
    }

    // Also check active streaming workflows SET
    const activeWorkflows = await redis.smembers(
      REDIS_CHANNELS.activeStreamingWorkflows(userId),
    );

    for (const workflowId of activeWorkflows) {
      workflowIds.add(workflowId);

      const alreadyIncluded = registrations.some(
        (r) => r.workflowId === workflowId && !r.registrationId,
      );
      if (!alreadyIncluded) {
        // Try to get additional info from stream filter
        const filterKey = REDIS_CHANNELS.workflowStreamFilter(
          userId,
          workflowId,
        );
        const filterStr = await redis.get(filterKey);
        let source = "unknown";
        let eventTypes: string[] = [];

        if (filterStr) {
          try {
            const filter = JSON.parse(filterStr);
            source = filter.source || "unknown";
            eventTypes = filter.eventTypes || [];
          } catch {
            /* ignore parse errors */
          }
        }

        registrations.push({
          workflowId,
          nodeId: "",
          streams: [],
          symbols: [],
          eventTypes,
          source,
          isActive: true,
        });
      }
    }

    // Fetch workflow names from Supabase
    if (workflowIds.size > 0) {
      const { data } = await supabase
        .from("workflows")
        .select("id, name")
        .in("id", Array.from(workflowIds));

      const workflows = (data ?? []) as { id: string; name: string }[];

      for (const reg of registrations) {
        const wf = workflows.find((w) => w.id === reg.workflowId);
        reg.workflowName = wf?.name || "Unknown Workflow";
      }
    }

    return registrations;
  }

  /**
   * Get global (user-level) subscriptions - returns both symbols (legacy) and streams (new)
   */
  static async getGlobalSubscriptions(userId: string): Promise<{
    streams: Record<string, string[]>;
    environments: Record<string, string>;
  }> {
    const redis = getRedisQueue();
    const streams: Record<string, string[]> = {};
    const environments: Record<string, string> = {};

    // Try new :streams key pattern first
    const streamKeys = await redis.keys(
      REDIS_KEY_PATTERNS.userGlobalSubscriptionStreams(userId),
    );

    for (const key of streamKeys) {
      // Pattern: sub:userId:{userId}:scope:global:{source}:{environment}:streams
      const match = key.match(
        /sub:userId:[^:]+:scope:global:([^:]+):([^:]+):streams$/,
      );
      if (match) {
        const source = match[1];
        const environment = match[2];
        const streamNames = await redis.smembers(key);
        if (streamNames.length > 0) {
          streams[source] = streamNames;
          environments[source] = environment;
        }
      }
    }

    return { streams, environments };
  }

  /**
   * Get workflow-scoped subscriptions
   */
  static async getWorkflowScopedSubscriptions(
    userId: string,
  ): Promise<WorkflowScopedSubscription[]> {
    const redis = getRedisQueue();
    const subscriptionsMap = new Map<string, WorkflowScopedSubscription>();
    const workflowIds = new Set<string>();

    // Try new :streams key pattern first
    const streamKeys = await redis.keys(
      REDIS_KEY_PATTERNS.userWorkflowSubscriptionStreams(userId),
    );

    for (const key of streamKeys) {
      // Pattern: sub:userId:{userId}:scope:workflow:workflowId:{workflowId}:{source}:{environment}:streams
      const match = key.match(
        /sub:userId:[^:]+:scope:workflow:workflowId:([^:]+):([^:]+):([^:]+):streams$/,
      );
      if (match) {
        const [, owner, source, environment] = match;
        const editorOwner = /^editor~([^~]+)~([^~]+)$/.exec(owner);
        const workflowId = editorOwner?.[1] ?? owner;
        //const source = sourceEvent.split("_")[0];
        const streamNames = await redis.smembers(key);
        if (streamNames.length > 0) {
          const mapKey = `${owner}:${source}:${environment}`;
          // Extract symbols from stream names
          const extractedSymbols = new Set<string>();
          for (const streamName of streamNames) {
            const parsed = parseStreamName(source, streamName);
            extractedSymbols.add(parsed.symbol);
          }
          subscriptionsMap.set(mapKey, {
            workflowId,
            ...(editorOwner && { subscriptionWorkflowId: owner }),
            source,
            symbols: Array.from(extractedSymbols),
            streams: streamNames,
            environment: environment || " ",
          });
          workflowIds.add(workflowId);
        }
      }
    }

    const subscriptions = Array.from(subscriptionsMap.values());

    // Fetch workflow names from Supabase
    if (workflowIds.size > 0) {
      const { data } = await supabase
        .from("workflows")
        .select("id, name")
        .in("id", Array.from(workflowIds));

      const workflows = (data ?? []) as { id: string; name: string }[];

      for (const sub of subscriptions) {
        const wf = workflows.find((w) => w.id === sub.workflowId);
        sub.workflowName = wf?.name || "Unknown Workflow";
      }
    }

    return subscriptions;
  }

  /**
   * Get complete subscription status for a user
   */
  static async getSubscriptionStatus(
    userId: string,
  ): Promise<SubscriptionStatus> {
    const [sources, workflows, globalSubsResult, workflowScopedSubscriptions] =
      await Promise.all([
        this.getGatewayStates(userId),
        this.getWorkflowRegistrations(userId),
        this.getGlobalSubscriptions(userId),
        this.getWorkflowScopedSubscriptions(userId),
      ]);

    const { streams: userSubscriptions, environments: environment } =
      globalSubsResult;

    // Count total streams
    let totalStreams = 0;
    for (const streamList of Object.values(userSubscriptions)) {
      totalStreams += streamList.length;
    }
    for (const sub of workflowScopedSubscriptions) {
      if (sub.streams) {
        totalStreams += sub.streams.length;
      }
    }

    return {
      sources,
      workflows,
      userSubscriptions,
      environment,
      workflowScopedSubscriptions,
      stats: {
        totalSources: sources.filter((s) => s.connected).length,
        totalStreams,
        totalWorkflows: workflows.length,
        connectedSources: sources
          .filter((s) => s.connected)
          .map((s) => s.source),
      },
    };
  }
}

export default StatusService;
