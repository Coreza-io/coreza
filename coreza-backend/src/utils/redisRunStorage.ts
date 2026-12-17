/**
 * Coreza - Open-source trading workflow automation platform
 * Copyright (C) 2026 Coreza-io
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License v3.0.
 *
 * See the LICENSE file for details.
 */

import { RedisKeys } from "../infra/redisKeys";
import { RedisOps } from "../infra/redisOps";
import { getRedisCache } from "../config/redis";
import logger from "../utils/logger";
import { liveClocksHealthy } from "./liveClockHealth";
import {
  normalizeRedisRunResultUpdate,
  stringifyWorkflowRunResult,
  type RedisRunResultUpdate,
} from "./workflowRunResultContract";

const RUN_TTL_SECONDS = 86400; // Existing ordinary-history retention; not protected evidence.
export type LiveGraphReference = Readonly<{
  graph_storage_mode: "version_ref_v1";
  workflow_version_id: string;
  source_workflow_revision: string;
}>;
export type RedisRunSnapshot = {
  node_count?: number;
  edge_count?: number;
  source?: string;
  variable_revision?: string;
} & (LiveGraphReference & { nodes?: never; edges?: never } | {
  graph_storage_mode?: never; nodes?: any; edges?: any;
});
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function validLiveGraphReference(value: { graph_storage_mode?: string; workflow_version_id?: string; source_workflow_revision?: string }): value is LiveGraphReference {
  return value.graph_storage_mode === "version_ref_v1" && typeof value.workflow_version_id === "string" &&
    uuid.test(value.workflow_version_id) && typeof value.source_workflow_revision === "string" &&
    /^(0|[1-9][0-9]{0,18})$/.test(value.source_workflow_revision) &&
    BigInt(value.source_workflow_revision) <= 9223372036854775807n;
}
/**
 * Create a workflow run in Redis (instead of direct Supabase insert)
 */
export async function createRunInRedis(
  userId: string,
  workflowId: string,
  runId: string,
  snapshot?: RedisRunSnapshot,
  executionId?: string,
): Promise<boolean> {

  const runData: Record<string, string> = {
    id: runId,
    workflow_id: workflowId,
    initiated_by: userId,
    status: "queued",
    started_at: new Date().toISOString(),
  };
  if (snapshot?.variable_revision !== undefined) runData.variable_revision = snapshot.variable_revision;
  if (snapshot?.graph_storage_mode !== undefined) {
    if (!validLiveGraphReference(snapshot) || !executionId || !uuid.test(executionId) ||
        snapshot.source !== "stream" || snapshot.nodes !== undefined || snapshot.edges !== undefined ||
        !Number.isSafeInteger(snapshot.node_count) || snapshot.node_count! < 0 ||
        !Number.isSafeInteger(snapshot.edge_count) || snapshot.edge_count! < 0) return false;
    runData.graph_storage_mode = snapshot.graph_storage_mode;
    runData.workflow_version_id = snapshot.workflow_version_id;
    runData.source_workflow_revision = snapshot.source_workflow_revision;
  }

  if (snapshot?.nodes !== undefined) {
    runData.nodes =
      typeof snapshot.nodes === "string"
        ? snapshot.nodes
        : JSON.stringify(snapshot.nodes);
  }
  if (snapshot?.edges !== undefined) {
    runData.edges =
      typeof snapshot.edges === "string"
        ? snapshot.edges
        : JSON.stringify(snapshot.edges);
  }
  if (snapshot?.node_count !== undefined) {
    runData.node_count = String(snapshot.node_count);
  }
  if (snapshot?.edge_count !== undefined) {
    runData.edge_count = String(snapshot.edge_count);
  }
  if (snapshot?.source) {
    runData.source = snapshot.source;
  }
  if (executionId) {
    runData.execution_id = executionId;
  }

  // Store run data in Redis hash with TTL and queue for sync in one round-trip
  const pipeline = RedisOps.pipeline();
  const runKey = RedisKeys.userRun(userId, runId);
  const pendingQueue = RedisKeys.userRunsPending(userId);
  pipeline.hset(runKey, runData);
  pipeline.expire(runKey, RUN_TTL_SECONDS);
  pipeline.lpush(pendingQueue, runId);
  pipeline.ltrim(pendingQueue, 0, 9999);
  pipeline.sadd(RedisKeys.registryRunsPending(), userId);
  const results = await pipeline.exec();

  logger.debug({ runId, workflowId }, "Created run in Redis");
  // Report partial writes without changing the existing admission/retry policy.
  if (snapshot?.graph_storage_mode === "version_ref_v1") {
    return results?.length === 5 && results.every(([error]) => !error) &&
      results[1][1] === 1 && typeof results[2][1] === "number" && results[2][1] > 0 &&
      results[3][1] === "OK";
  }
  return !!results && results.every(([error]) => !error);
}

/**
 * Update run status in Redis
 */
export async function updateRunStatusInRedis(
  userId: string,
  runId: string,
  status: "running" | "success" | "failed" | "cancelled",
  executionResult?: RedisRunResultUpdate,
  metadata?: {
    variableRevision?: string;
    measureLiveClock?: boolean;
    reference?: LiveGraphReference;
    workflowId?: string;
    executionId?: string;
  },
): Promise<boolean> {

  const updates: Record<string, string> = {
    status,
  };

  if (status === "success" || status === "failed" || status === "cancelled") {
    updates.completed_at = new Date().toISOString();
    if (metadata?.measureLiveClock) updates.completed_clock_verified = liveClocksHealthy() ? "1" : "0";
  }

  if (executionResult !== undefined) {
    const normalized = normalizeRedisRunResultUpdate(executionResult);
    if (normalized.result !== undefined) updates.result = stringifyWorkflowRunResult(normalized.result);
    if (normalized.errorMessage) updates.error_message = normalized.errorMessage;
  }

  if (metadata?.variableRevision !== undefined) {
    updates.variable_revision = metadata.variableRevision;
  }

  const runKey = RedisKeys.userRun(userId, runId);
  let written = true;
  if (updates.completed_at && metadata?.reference) {
    // Same round trip as the old terminal pipeline; never recreate an expired/missing ref hash.
    const reference = metadata.reference;
    if (!validLiveGraphReference(reference) || !metadata.workflowId || !metadata.executionId) return false;
    written = await getRedisCache().eval(`
      if redis.call('HGET', KEYS[1], 'id') ~= ARGV[1]
        or redis.call('HGET', KEYS[1], 'initiated_by') ~= ARGV[2]
        or redis.call('HGET', KEYS[1], 'workflow_id') ~= ARGV[3]
        or redis.call('HGET', KEYS[1], 'execution_id') ~= ARGV[4]
        or redis.call('HGET', KEYS[1], 'graph_storage_mode') ~= 'version_ref_v1'
        or redis.call('HGET', KEYS[1], 'workflow_version_id') ~= ARGV[5]
        or redis.call('HGET', KEYS[1], 'source_workflow_revision') ~= ARGV[6]
        or redis.call('HEXISTS', KEYS[1], 'nodes') ~= 0
        or redis.call('HEXISTS', KEYS[1], 'edges') ~= 0 then return 0 end
      local status = redis.call('HGET', KEYS[1], 'status')
      if status ~= 'queued' and status ~= 'running' then return 0 end
      redis.call('HSET', KEYS[1], unpack(ARGV, 8))
      return redis.call('EXPIRE', KEYS[1], ARGV[7])`, 1, runKey, runId, userId, metadata.workflowId,
      metadata.executionId, reference.workflow_version_id, reference.source_workflow_revision, String(RUN_TTL_SECONDS),
      ...Object.entries(updates).flat()) === 1;
  } else if (updates.completed_at) {
    const results = await RedisOps.pipeline().hset(runKey, updates).expire(runKey, RUN_TTL_SECONDS).exec();
    written = results?.length === 2 && results.every(([error]) => !error) && results[1][1] === 1;
  } else {
    await RedisOps.hset(runKey, updates);
  }

  logger.debug({ runId, status }, "Updated run status in Redis");
  return written;
}

/**
 * Check if run exists in Redis
 */
export async function runExistsInRedis(
  userId: string,
  runId: string,
): Promise<boolean> {
  return (await RedisOps.exists(RedisKeys.userRun(userId, runId))) === 1;
}
