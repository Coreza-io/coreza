/**
 * Coreza - Open-source trading workflow automation platform
 * Copyright (C) 2026 Coreza-io
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License v3.0.
 *
 * See the LICENSE file for details.
 */

import crypto from "crypto";
import { getRedisCache } from "../config/redis";
import { RedisKeys } from "../infra/redisKeys";

export interface OrderIdempotencyParams {
  workflowId: string;
  nodeId: string;
  runId: string;
  symbol: string;
  side: string;
  quantity: string | number;
}

export interface CachedOrder {
  idempotencyKey: string;
  status: "pending" | "success" | "failed" | "rejected";
  orderId?: string;
  result?: any;
  createdAt: string;
  broker: string;
  projectionId?: string;
  confirmedNoEffect?: true;
}

const ORDER_CACHE_TTL = 86400; // 24 hours in seconds

function normalizeValue(value: string | number | undefined): string {
  if (value === undefined || value === null) return "";
  return String(value);
}

/**
 * Generate deterministic idempotency key from order parameters.
 * Same inputs always produce same key.
 */
export function generateIdempotencyKey(params: OrderIdempotencyParams): string {
  const data = [
    normalizeValue(params.workflowId),
    normalizeValue(params.nodeId),
    normalizeValue(params.runId),
    normalizeValue(params.symbol).toUpperCase(),
    normalizeValue(params.side).toUpperCase(),
    normalizeValue(params.quantity),
  ].join("|");

  return crypto.createHash("sha256").update(data).digest("hex").substring(0, 32);
}

/**
 * Check if order already exists in cache.
 */
export async function getOrderFromCache(
  userId: string,
  workflowId: string,
  idempotencyKey: string
): Promise<CachedOrder | null> {
  const redis = getRedisCache();
  const cached = await redis.get(RedisKeys.order(userId, workflowId, idempotencyKey));
  return cached ? JSON.parse(cached) : null;
}

/**
 * Cache order intent before submission.
 */
export async function cacheOrderIntent(
  userId: string,
  workflowId: string,
  idempotencyKey: string,
  broker: string
): Promise<string | undefined> {
  const redis = getRedisCache();
  const order: CachedOrder = {
    idempotencyKey,
    status: "pending",
    createdAt: new Date().toISOString(),
    broker,
    projectionId: crypto.randomUUID(),
  };
  const pending = JSON.stringify(order);
  const written = await redis.eval(`
    local saved = redis.call('GET', KEYS[1])
    local reverse = redis.call('GET', KEYS[2])
    if reverse and reverse ~= ARGV[2] then return 0 end
    if saved then
      local prior = cjson.decode(saved)
      if prior.status ~= 'failed' or prior.confirmedNoEffect ~= true or prior.idempotencyKey ~= ARGV[2] then return 0 end
    end
    redis.call('SETEX', KEYS[2], ARGV[1], ARGV[2])
    redis.call('SETEX', KEYS[1], ARGV[1], ARGV[3])
    return 1
  `, 2, RedisKeys.order(userId, workflowId, idempotencyKey), RedisKeys.orderReverse(userId, workflowId, idempotencyKey),
  ORDER_CACHE_TTL, idempotencyKey, pending);
  if (written === 1) return pending;
  if (written !== 0) throw new Error("Order intent write unconfirmed");
}

/**
 * Update cache with order result.
 * Also creates a scoped reverse index (`...:orderReverse:{orderId}` → idempotencyKey)
 * so we can look up whether an incoming orderId belongs to us.
 */
export async function updateOrderCache(
  userId: string,
  workflowId: string,
  idempotencyKey: string,
  status: "success" | "failed" | "rejected",
  result: any,
  orderId?: string,
  intent?: string,
): Promise<boolean> {
  const redis = getRedisCache();
  const key = RedisKeys.order(userId, workflowId, idempotencyKey);
  const expected = intent;
  if (!expected) return false;
  const existing: CachedOrder = JSON.parse(expected);
  if (existing.status !== "pending" || !existing.projectionId || existing.idempotencyKey !== idempotencyKey) return false;
  const updated: CachedOrder = { ...existing, status, result, orderId, ...(status === "failed" && { confirmedNoEffect: true }) };
  const keys = orderId ? [key, RedisKeys.orderReverse(userId, workflowId, orderId)] : [key];
  // Set the terminal projection last, so a reverse-index error leaves the pending intent.
  return await redis.eval(`
    if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
    if KEYS[2] then
      local reverse = redis.call('GET', KEYS[2])
      if reverse and reverse ~= ARGV[3] then return 0 end
      redis.call('SETEX', KEYS[2], ARGV[2], ARGV[3])
    end
    redis.call('SETEX', KEYS[1], ARGV[2], ARGV[4])
    return 1
  `, keys.length, ...keys, expected, ORDER_CACHE_TTL, idempotencyKey, JSON.stringify(updated)) === 1;
}

/**
 * Check if an orderId was placed by this system (exists in Redis reverse index).
 * Returns the cached order if found, null otherwise.
 */
export async function isOurOrder(
  userId: string,
  workflowId: string,
  orderId: string,
): Promise<{ ours: boolean; order?: CachedOrder }> {
  const redis = getRedisCache();
  const idempotencyKey = await redis.get(
    RedisKeys.orderReverse(userId, workflowId, orderId),
  );
  if (!idempotencyKey) {
    return { ours: false };
  }
  const order = await getOrderFromCache(userId, workflowId, idempotencyKey);
  return { ours: true, order: order ?? undefined };
}
