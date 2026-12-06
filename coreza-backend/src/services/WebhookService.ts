import { LiveStrategiesRepository } from "../repositories/LiveStrategiesRepository";
/**
 * Coreza - Open-source trading workflow automation platform
 * Copyright (C) 2026 Coreza-io
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License v3.0.
 *
 * See the LICENSE file for details.
 */

import { supabase } from "../config/supabase";
import { bullMqJobQueue } from "../infra/jobQueue/jobQueueManager";
import { createLogger } from "../utils/logger";
import { validateWebhookAuth } from "../utils/webhookAuth";
import {
  getProviderConfig,
  verifyProviderSignature,
} from "../config/webhookProviders";
import CredentialManager from "../utils/credentialManager";

type WorkflowWebhookRow = {
  active_execution_id?: string | null;
  is_active?: boolean | null;
  nodes?: any[] | null;
  edges?: any[] | null;
  node_clusters?: unknown;
  revision?: number;
};

const logger = createLogger("WebhookService");

export interface NormalizedWebhookPayload {
  timestamp: string;
  method: string;
  headers: Record<string, any>;
  body: any;
  query: Record<string, any>;
  raw: any;
}

export class WebhookService {
  private static instance: WebhookService;

  private constructor() {}

  static getInstance(): WebhookService {
    if (!WebhookService.instance) {
      WebhookService.instance = new WebhookService();
    }
    return WebhookService.instance;
  }

  /**
   * Generate callback URL for webhook
   */
  generateCallbackUrl(
    userId: string,
    workflowId: string,
    nodeId: string,
    provider: string = "generic",
  ): string {
    const baseUrl = process.env.NGROK_URL;
    return `${baseUrl}/webhooks/${provider}/incoming/${userId}/${workflowId}/${nodeId}`;
  }

  /**
   * Register webhook with external provider (if applicable)
   */
  async registerWithProvider(params: {
    provider: string;
    userId: string;
    credentialId: string;
    callbackUrl: string;
    updateTypes?: string[];
    secretToken?: string;
    workflowId?: string;
    nodeId?: string;
    filters?: Record<string, unknown>;
  }): Promise<{ success: boolean; message?: string; webhookInfo?: any }> {
    const {
      provider,
      userId,
      credentialId,
      callbackUrl,
      updateTypes,
      secretToken,
      workflowId,
      nodeId,
      filters,
    } = params;

    const providerConfig = getProviderConfig(provider);
    if (!providerConfig || !providerConfig.externalApi?.setWebhook) {
      return {
        success: true,
        message: "Provider does not require external registration",
      };
    }

    try {
      if (provider === "gmail" && (!userId || !credentialId)) {
        return {
          success: false,
          message: "userId and credentialId required for Gmail trigger",
        };
      }

      // Fetch credentials
      const { credentials } = await CredentialManager.getCredentials(
        userId,
        provider,
        credentialId,
      );
      if (!credentials) {
        return { success: false, message: "Credentials not found" };
      }

      const creds = credentials?.client_json;
      if (!creds) {
        return {
          success: false,
          message: "no credentials found",
        };
      }

      // Register webhook with provider
      const result = await providerConfig.externalApi.setWebhook({
        creds,
        callbackUrl,
        secretToken,
        allowedUpdates: updateTypes,
        workflowId,
        nodeId,
        userId,
        credentialId,
        filters,
      });

      return {
        success: result.success,
        message:
          result.description ||
          (result.success
            ? "Webhook registered successfully"
            : "Failed to register webhook"),
      };
    } catch (error) {
      logger.error(
        { err: error, provider },
        "Error registering webhook with provider",
      );
      return {
        success: false,
        message: error instanceof Error ? error.message : "Unknown error",
      };
    }
  }

  /**
   * Unregister webhook from external provider
   */
  async unregisterFromProvider(params: {
    provider: string;
    userId: string;
    credentialId: string;
    workflowId?: string;
    nodeId?: string;
  }): Promise<{ success: boolean; message?: string }> {
    const { provider, userId, credentialId, workflowId, nodeId } = params;

    const providerConfig = getProviderConfig(provider);
    if (!providerConfig || !providerConfig.externalApi?.deleteWebhook) {
      return {
        success: true,
        message: "Provider does not require external unregistration",
      };
    }

    try {
      const credentials = await CredentialManager.getCredentials(
        userId,
        provider,
        credentialId,
      );
      if (!credentials) {
        return { success: false, message: "Credentials not found" };
      }

      const providerCredential =
        credentials.bot_token ||
        credentials.credentials?.client_json?.bot_token ||
        credentialId;

      const success = await providerConfig.externalApi.deleteWebhook(
        providerCredential,
        { workflowId, nodeId, credentialId },
      );

      return {
        success,
        message: success
          ? "Webhook unregistered successfully"
          : "Failed to unregister webhook",
      };
    } catch (error) {
      logger.error(
        { err: error, provider },
        "Error unregistering webhook from provider",
      );
      return {
        success: false,
        message: error instanceof Error ? error.message : "Unknown error",
      };
    }
  }

  /**
   * Dispatch an internally produced provider event through the same delivery
   * semantics as inbound webhook HTTP requests.
   */
  async dispatchInternal(
    workflowId: string,
    nodeId: string,
    provider: string,
    body: unknown,
    userId?: string,
  ): Promise<void> {
    const resolvedUserId = userId || (await this.getWorkflowUserId(workflowId));
    if (!resolvedUserId) {
      logger.warn({ workflowId, nodeId, provider }, "Workflow user not found");
      return;
    }

    await this.handleIncoming({
      provider,
      userId: resolvedUserId,
      workflowId,
      nodeId,
      method: "POST",
      headers: {},
      body,
      query: {},
    });
  }

  /**
   * Dispatch a terminal provider-side listener error to the frontend without
   * creating a workflow run or enqueueing backend execution.
   */
  async dispatchInternalError(
    workflowId: string,
    nodeId: string,
    provider: string,
    error: { code: string; message: string; recoverable?: boolean },
    userId?: string,
  ): Promise<void> {
    const resolvedUserId = userId || (await this.getWorkflowUserId(workflowId));
    if (!resolvedUserId) {
      logger.warn({ workflowId, nodeId, provider }, "Workflow user not found");
      return;
    }

    const { getRedisQueue } = await import("../config/redis");
    const redis = getRedisQueue();

    await redis.publish(
      `ws:user:${resolvedUserId}`,
      JSON.stringify({
        type: "webhook_error",
        workflowId,
        nodeId,
        provider,
        error: {
          code: error.code,
          message: error.message,
          recoverable: error.recoverable,
        },
        timestamp: new Date().toISOString(),
      }),
    );

    logger.info(
      { workflowId, nodeId, userId: resolvedUserId, provider, code: error.code },
      "Webhook error pushed to frontend via WebSocket",
    );
  }

  private async getWorkflowUserId(workflowId: string): Promise<string | null> {
    const { data, error } = await supabase
      .from("workflows")
      .select("user_id")
      .eq("id", workflowId)
      .single();

    if (error || !data) return null;
    return (data as { user_id?: string }).user_id ?? null;
  }

  /**
   * Handle incoming webhook request with dual execution paths
   */
  async handleIncoming(params: {
    provider?: string;
    userId: string;
    workflowId: string;
    nodeId: string;
    method: string;
    headers: Record<string, any>;
    body: any;
    query: Record<string, any>;
  }): Promise<void> {
    const {
      provider = "generic",
      userId,
      workflowId,
      nodeId,
      method,
      headers,
      body,
      query,
    } = params;

    logger.info(
      { workflowId, nodeId, method, provider },
      "Incoming webhook request",
    );

    try {
      // Fetch workflow from database
      const { data, error: workflowError } = await supabase
        .from("workflows")
        .select("*")
        .eq("id", workflowId)
        .eq("user_id", userId)
        .single();

      const current = data as WorkflowWebhookRow | null;

      if (workflowError || !current) {
        logger.warn({ workflowId, nodeId }, "Workflow not found");
        return; // Return 200 to prevent external service retries
      }

      const { workflow, reportingExecutionId } = current.is_active
        ? await LiveStrategiesRepository.getExecutionGraph(userId, workflowId, current)
        : { workflow: current, reportingExecutionId: undefined };
      const nodes = workflow.nodes ?? [];
      const node = nodes.find((n: any) => n.id === nodeId);

      if (!node) {
        logger.warn({ workflowId, nodeId }, "Node not found in workflow");
        return;
      }

      // Extract node configuration
      const nodeConfig = node.values || {};

      const authResult = await validateWebhookAuth(nodeConfig, headers);
      if (!authResult.valid) {
        logger.warn(
          { workflowId, nodeId, provider, error: authResult.error },
          "Webhook authentication failed",
        );
        return;
      }

      // Apply filters (provider-aware)
      if (!this.applyFilters(nodeConfig, method, headers, body, provider)) {
        logger.info(
          { workflowId, nodeId, provider },
          "Webhook filtered out by node configuration",
        );
        return;
      }

      // Normalize payload (provider-aware)
      const normalizedPayload = this.normalizePayload(
        method,
        headers,
        body,
        query,
        provider,
      );

      if (workflow.is_active) {
        // MODE 2: Backend execution via BullMQ (Activated workflow)
        logger.info(
          { workflowId, nodeId, mode: "backend" },
          "Webhook triggering backend execution for active workflow",
        );

        // Create workflow run with snapshot of current workflow state
        const { data: run, error: runError } = await supabase
          .from("workflow_runs")
          .insert({
            workflow_id: workflowId,
            status: "queued",
            initiated_by: userId,
            execution_id: reportingExecutionId,
            nodes: workflow.nodes,
            edges: workflow.edges,
            node_clusters: workflow.node_clusters ?? [],
            source_workflow_revision: workflow.revision,
            node_count: Array.isArray(workflow.nodes)
              ? workflow.nodes.length
              : 0,
            edge_count: Array.isArray(workflow.edges)
              ? workflow.edges.length
              : 0,
          } as any)
          .select()
          .single();

        if (runError) {
          logger.error({ err: runError }, "Failed to create workflow run");
          return;
        }

        const runId = (run as any).id;

        // Queue workflow execution with webhook payload as initial input
        await bullMqJobQueue.addWorkflowExecution({
          runId,
          workflowId,
          userId,
          nodes: workflow.nodes ?? [],
          edges: workflow.edges ?? [],
          trigger: "webhook",
          executionMode: "manual",
          reportingExecutionId,
          initialInput: {
            webhookPayload: normalizedPayload,
          },
        });

        logger.info(
          { workflowId, nodeId, runId },
          "Workflow queued for backend execution",
        );
      } else {
        // MODE 1: Push to frontend via WebSocket (Manual run)
        logger.info(
          { workflowId, nodeId, mode: "frontend" },
          "Webhook pushing to frontend for manual run",
        );

        const { getRedisQueue } = await import("../config/redis");
        const redis = getRedisQueue();

        await redis.publish(
          `ws:user:${userId}`,
          JSON.stringify({
            type: "webhook_event",
            workflowId,
            nodeId,
            payload: normalizedPayload,
            timestamp: new Date().toISOString(),
          }),
        );

        logger.info(
          { workflowId, nodeId, userId },
          "Webhook data pushed to frontend via WebSocket",
        );
      }
    } catch (error) {
      logger.error({ err: error }, "Error handling incoming webhook");
      // Still return successfully to prevent external retries
    }
  }

  /**
   * Apply filters based on node configuration (provider-aware)
   */
  private applyFilters(
    nodeConfig: any,
    method: string,
    headers: Record<string, any>,
    body: any,
    provider: string = "generic",
  ): boolean {
    const providerConfig = getProviderConfig(provider);

    // Verify signature/token if secret is configured
    const secret = nodeConfig.secret || nodeConfig.secretToken;
    if (secret && providerConfig) {
      const isValid = verifyProviderSignature(
        providerConfig,
        secret,
        headers,
        body,
      );
      if (!isValid) {
        logger.warn({ provider }, "Invalid signature/token");
        return false;
      }
    }

    // Filter by HTTP method (single selection or ALL) - only for generic webhooks
    if (provider === "generic") {
      const allowedMethod = nodeConfig.httpMethod || "ALL";
      if (allowedMethod !== "ALL" && method.toUpperCase() !== allowedMethod) {
        logger.info(
          { method, allowed: allowedMethod },
          "HTTP method not allowed",
        );
        return false;
      }
    }

    // Filter by Telegram update types if configured
    if (
      provider === "telegram" &&
      nodeConfig.updateTypes &&
      Array.isArray(nodeConfig.updateTypes)
    ) {
      if (!nodeConfig.updateTypes.includes("all")) {
        const updateType = body.message
          ? "message"
          : body.edited_message
            ? "edited_message"
            : body.channel_post
              ? "channel_post"
              : body.callback_query
                ? "callback_query"
                : body.inline_query
                  ? "inline_query"
                  : "unknown";

        if (!nodeConfig.updateTypes.includes(updateType)) {
          logger.info(
            { updateType, allowed: nodeConfig.updateTypes },
            "Update type not allowed",
          );
          return false;
        }
      }
    }

    return true;
  }

  /**
   * Normalize webhook payload to standard format (provider-aware)
   */
  private normalizePayload(
    method: string,
    headers: Record<string, any>,
    body: any,
    query: Record<string, any>,
    provider: string = "generic",
  ): any {
    const providerConfig = getProviderConfig(provider);

    if (providerConfig) {
      return providerConfig.normalizePayload({ method, headers, body, query });
    }

    // Fallback to generic normalization
    return {
      timestamp: new Date().toISOString(),
      method,
      headers: {
        ...headers,
        authorization: headers.authorization ? "[REDACTED]" : undefined,
      },
      body,
      query,
      raw: { method, headers, body, query },
    };
  }

  /**
   * Get webhook status
   */
  async getStatus(
    workflowId: string,
    nodeId: string,
  ): Promise<{
    active: boolean;
    callbackUrl?: string;
    error?: string;
  }> {
    try {
      const { data: workflow, error } = await supabase
        .from("workflows")
        .select("nodes, is_active, user_id")
        .eq("id", workflowId)
        .single();

      if (error || !workflow) {
        return { active: false, error: "Workflow not found" };
      }

      const userId = (workflow as { user_id: string }).user_id;

      const nodes = ((workflow as { nodes?: any[] } | null)?.nodes ??
        []) as any[];
      const node = nodes.find((n: any) => n.id === nodeId);

      if (!node) {
        return { active: false, error: "Node not found" };
      }

      const callbackUrl = this.generateCallbackUrl(userId, workflowId, nodeId);

      return {
        active: (workflow as any).is_active,
        callbackUrl,
      };
    } catch (error) {
      logger.error({ err: error }, "Error getting webhook status");
      return {
        active: false,
        error: error instanceof Error ? error.message : "Unknown error",
      };
    }
  }
}

export const webhookService = WebhookService.getInstance();
