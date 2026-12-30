/**
 * Coreza - Open-source trading workflow automation platform
 * Copyright (C) 2026 Coreza-io
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License v3.0.
 *
 * See the LICENSE file for details.
 */

export const RedisKeys = {
  liveEphemeralActivation: (owner: string, workflow: string, activation: string): string =>
    `coreza:ephemeral-vars:v1:${owner}:${workflow}:${activation}`,
  editorVariables: (identity: string): string => `coreza:editor-vars:v1:${identity}`,
  nativeFinancialArchive: (bucket: "records" | "indexes" | "fences") => `coreza:live:v1:native-financial-archive:${bucket}`,
  nativeFinancialSettlement: (runId: string) => `coreza:live:v1:native-financial-settlement:${runId}`,
  // ── User scope ──
  userRun: (userId: string, runId: string): string =>
    `run:userId:${userId}:runId:${runId}`,
  userRunsPending: (userId: string, streaming = false): string =>
    `runqueue:userId:${userId}:pending${streaming ? ":streaming" : ""}`,
  streamHistoryGate: (userId: string, workflowId: string, activationId: string): string =>
    `coreza:stream-history:v1:${userId}:${workflowId}:${activationId}`,

  // ── Workflow scope ──
  store: (userId: string, workflowId: string, varName: string): string =>
    `store:userId:${userId}:workflowId:${workflowId}:${varName}`,
  storePattern: (userId: string, workflowId: string): string =>
    `store:userId:${userId}:workflowId:${workflowId}:*`,

  strategyStream: (userId: string, workflowId: string): string =>
    `strategy:userId:${userId}:workflowId:${workflowId}:stream`,

  portfolioFillsStream: (userId: string, workflowId: string): string =>
    `fills:userId:${userId}:workflowId:${workflowId}:stream`,

  portfolioSnapshotLatest: (userId: string, workflowId: string, executionId?: string, source?: string): string =>
    `portfolio:userId:${userId}:workflowId:${workflowId}:snapshot${executionId ? `:executionId:${executionId}` : ""}${source ? `:source:${source}` : ""}`,

  order: (userId: string, workflowId: string, idempotencyKey: string): string =>
    `order:userId:${userId}:workflowId:${workflowId}:${idempotencyKey}`,
  orderReverse: (userId: string, workflowId: string, orderId: string): string =>
    `order:userId:${userId}:workflowId:${workflowId}:reverse:${orderId}`,

  persistent: (userId: string, workflowId: string, key: string): string =>
    `persistent:userId:${userId}:workflowId:${workflowId}:${key}`,

  editorConsolidator: (
    userId: string,
    workflowId: string,
    sessionId: string,
    nodeId: string,
    configFingerprint: string,
  ): string =>
    `editor-consolidator:userId:${userId}:workflowId:${workflowId}:sessionId:${sessionId}:nodeId:${nodeId}:config:${configFingerprint}`,

  // ── User-scoped discovery sets ──
  userActiveFillStreams: (userId: string): string =>
    `fills:userId:${userId}:active_streams`,
  userActiveSnapshotKeys: (userId: string): string =>
    `portfolio:userId:${userId}:active_keys`,

  // ── Execution scope ──
  indicator: (
    userId: string,
    workflowId: string,
    executionId: string,
    symbol: string,
    timeframe: string,
    indicator: string,
  ): string =>
    `indicator:userId:${userId}:workflowId:${workflowId}:executionId:${executionId}:${symbol}:${timeframe}:${indicator}`,

  rollingWindow: (
    userId: string,
    workflowId: string,
    executionId: string,
    symbol: string,
    timeframe: string,
  ): string =>
    `RollingWindow:userId:${userId}:workflowId:${workflowId}:executionId:${executionId}:${symbol}:${timeframe}`,

  executionPattern: (
    userId: string,
    workflowId: string,
    executionId: string,
  ): string =>
    `*:userId:${userId}:workflowId:${workflowId}:executionId:${executionId}:*`,

  // ── Run scope ──
  nodeState: (
    userId: string,
    workflowId: string,
    executionId: string,
    nodeId: string,
  ): string =>
    `nodestate:userId:${userId}:workflowId:${workflowId}:executionId:${executionId}:${nodeId}`,

  // ── Loop scope ──
  loopMeta: (
    userId: string,
    workflowId: string,
    parentRunId: string,
    loopId: string,
  ): string =>
    `loop:userId:${userId}:workflowId:${workflowId}:${parentRunId}:${loopId}:meta`,
  loopResults: (
    userId: string,
    workflowId: string,
    parentRunId: string,
    loopId: string,
  ): string =>
    `loop:userId:${userId}:workflowId:${workflowId}:${parentRunId}:${loopId}:results`,
  loopAggregated: (
    userId: string,
    workflowId: string,
    parentRunId: string,
    loopId: string,
  ): string =>
    `loop:userId:${userId}:workflowId:${workflowId}:${parentRunId}:${loopId}:aggregated`,
  loopPattern: (userId: string, workflowId: string, parentRunId: string): string =>
    `loop:userId:${userId}:workflowId:${workflowId}:${parentRunId}:*`,

  // ── Global registries (minimal system discovery only) ──
  registryRunsPending: (streaming = false): string => streaming ? "registry:runs:pending:streaming" : "registry:runs:pending",
  registryFillsActive: (): string => "registry:fills:active",
  registrySnapshotsActive: (): string => "registry:snapshots:active",

  backtestProgress: (userId: string, backtestId: string): string =>
    `backtest:userId:${userId}:backtestId:${backtestId}:progress`,
};
