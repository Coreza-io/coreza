/**
 * Coreza - Open-source trading workflow automation platform
 * Copyright (C) 2026 Coreza-io
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License v3.0.
 *
 * See the LICENSE file for details.
 */

import { encodeReferenceCheckpointMarker, referenceCheckpointMarkerLua } from "./streamCheckpointMarker";
import { parseRedisEntryId } from "../live/eventIdentity";
import { streamHistoryRedisIdentity } from "./streamHistoryGate";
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
  workflow_version_id: string;
  source_workflow_revision: string;
}>;
export type RedisRunSnapshot = {
  node_count?: number;
  edge_count?: number;
  source?: string;
  variable_revision?: string;
} & (LiveGraphReference & { nodes?: never; edges?: never } | {
  workflow_version_id?: never; source_workflow_revision?: never; nodes?: any; edges?: any;
});
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function validLiveGraphReference(value: { workflow_version_id?: string; source_workflow_revision?: string }): value is LiveGraphReference {
  return typeof value.workflow_version_id === "string" &&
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
  managedStreaming = false,
  reporting = true,
  signal?: AbortSignal,
  sourceEntryId?: string,
): Promise<boolean> {

  const runData: Record<string, string> = {
    id: runId,
    workflow_id: workflowId,
    initiated_by: userId,
    status: "queued",
    started_at: new Date().toISOString(),
  };
  if (snapshot?.variable_revision !== undefined) runData.variable_revision = snapshot.variable_revision;
  if (snapshot?.workflow_version_id !== undefined || snapshot?.source_workflow_revision !== undefined) {
    if (!validLiveGraphReference(snapshot) || !executionId || !uuid.test(executionId) ||
        snapshot.source !== "stream" || snapshot.nodes !== undefined || snapshot.edges !== undefined ||
        !Number.isSafeInteger(snapshot.node_count) || snapshot.node_count! < 0 ||
        !Number.isSafeInteger(snapshot.edge_count) || snapshot.edge_count! < 0) return false;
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

  if (managedStreaming) {
    const entry = parseRedisEntryId(sourceEntryId);
    if (!executionId || !snapshot || !validLiveGraphReference(snapshot) || !entry) return false;
    const delivery = encodeReferenceCheckpointMarker(runId, entry);
    // An untouched variable scope starts at revision zero.
    runData.variable_revision ??= "0";
    runData.history_activation_id = executionId;
    if (!reporting) runData.unlinked_history = "1";
    const admit = () => getRedisCache().eval(`
      local gate = KEYS[4]
      local pending = redis.call('HGET', gate, 'pending')
      if not pending or not string.match(pending, '^%d+$')
        or redis.call('HEXISTS', gate, 'checkpointUnconfirmed') == 1
        or redis.call('HEXISTS', gate, 'referenceDelivery') == 1
        or redis.call('HGET', gate, 'server') ~= ${streamHistoryRedisIdentity}
        or redis.call('HGET', gate, 'phase') ~= 'open' or redis.call('HGET', gate, 'graph') ~= ARGV[3] then return 0 end
      local listType = redis.call('TYPE', KEYS[2]).ok
      local setType = redis.call('TYPE', KEYS[3]).ok
      if (listType ~= 'list' and listType ~= 'none') or (setType ~= 'set' and setType ~= 'none')
        or redis.call('EXISTS', KEYS[1]) ~= 0 or redis.call('HEXISTS', gate, 'run:' .. ARGV[1]) == 1 then return 0 end
      local count = tonumber(pending)
      if count >= 10000 or redis.call('LLEN', KEYS[2]) >= 10000 then return -1 end
      -- Record the obligation before the descriptor. A command error leaves
      -- the gate conservative and the caller cannot start execution.
      redis.call('HSET', gate, 'run:' .. ARGV[1], 'pending:' .. ARGV[4],
        'referenceDelivery', ARGV[5], 'pending', count + 1)
      redis.call('HSET', KEYS[1], unpack(ARGV, 6))
      redis.call('LPUSH', KEYS[2], ARGV[1])
      redis.call('SADD', KEYS[3], ARGV[2])
      return 1
    `, 4, RedisKeys.userRun(userId, runId), RedisKeys.userRunsPending(userId, true),
    RedisKeys.registryRunsPending(true), RedisKeys.streamHistoryGate(userId, workflowId, executionId),
    runId, userId, `${snapshot.workflow_version_id}:${snapshot.source_workflow_revision}`, entry, delivery, ...Object.entries(runData).flat());
    let admitted = await admit();
    while (admitted === -1 && !signal?.aborted) {
      // Keep this event pending. Closing the gate wakes this loop without
      // reserving a run, and publication frees capacity during steady state.
      await new Promise(resolve => setTimeout(resolve, 100));
      if (!signal?.aborted) admitted = await admit();
    }
    return admitted === 1;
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
  if (snapshot && validLiveGraphReference(snapshot)) {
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
    checkpointUnconfirmedEntry?: string;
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

  let encoded = true;
  if (executionResult !== undefined) {
    try {
      const normalized = normalizeRedisRunResultUpdate(executionResult);
      if (normalized.result !== undefined) updates.result = stringifyWorkflowRunResult(normalized.result);
      if (normalized.errorMessage) updates.error_message = normalized.errorMessage;
    } catch (error) {
      if (!updates.completed_at || !metadata?.reference || !metadata.checkpointUnconfirmedEntry) throw error;
      // Record the checkpoint obligation even if FULL could not be encoded.
      encoded = false;
    }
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
    const marker = metadata.checkpointUnconfirmedEntry === undefined ? ""
      : encodeReferenceCheckpointMarker(runId, metadata.checkpointUnconfirmedEntry);
    written = await getRedisCache().eval(`
      ${referenceCheckpointMarkerLua}
      if redis.call('HGET', KEYS[1], 'id') ~= ARGV[1]
        or redis.call('HGET', KEYS[1], 'initiated_by') ~= ARGV[2]
        or redis.call('HGET', KEYS[1], 'workflow_id') ~= ARGV[3]
        or redis.call('HGET', KEYS[1], 'execution_id') ~= ARGV[4]
        or redis.call('HGET', KEYS[1], 'workflow_version_id') ~= ARGV[5]
        or redis.call('HGET', KEYS[1], 'source_workflow_revision') ~= ARGV[6]
        or redis.call('HEXISTS', KEYS[1], 'nodes') ~= 0
        or redis.call('HEXISTS', KEYS[1], 'edges') ~= 0 then return 0 end
      local status = redis.call('HGET', KEYS[1], 'status')
      if status ~= 'queued' and status ~= 'running' then return 0 end
      local managed = redis.call('HGET', KEYS[1], 'history_activation_id')
      if managed then
        local gate = KEYS[2]
        local phase = redis.call('HGET', gate, 'phase')
        local delivery = redis.call('HGET', gate, 'referenceDelivery')
        local run, entry
        if delivery then run, entry = decodeReferenceMarker(delivery) end
        if managed ~= ARGV[4] or redis.call('HGET', gate, 'server') ~= ${streamHistoryRedisIdentity}
          or redis.call('HGET', gate, 'graph') ~= ARGV[5] .. ':' .. ARGV[6]
          or (phase ~= 'open' and phase ~= 'closed')
          or run ~= ARGV[1] or redis.call('HGET', gate, 'run:' .. run) ~= 'pending:' .. entry
          or redis.call('HEXISTS', gate, 'journalReservation') == 1
          or redis.call('HEXISTS', gate, 'journalReceipt') == 1
          or redis.call('HEXISTS', gate, 'checkpointUnconfirmed') == 1 then return 0 end
        if ARGV[8] ~= '' then
          if ARGV[8] ~= delivery then return 0 end
          redis.call('HSET', gate, 'checkpointUnconfirmed', ARGV[8])
        end
      end
      if ARGV[9] ~= '1' then return 0 end
      redis.call('HSET', KEYS[1], unpack(ARGV, 10))
      if managed then return 1 end
      return redis.call('EXPIRE', KEYS[1], ARGV[7])`, 2, runKey,
      RedisKeys.streamHistoryGate(userId, metadata.workflowId, metadata.executionId), runId, userId, metadata.workflowId,
      metadata.executionId, reference.workflow_version_id, reference.source_workflow_revision, String(RUN_TTL_SECONDS),
      marker, encoded ? "1" : "0", ...Object.entries(updates).flat()) === 1;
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
