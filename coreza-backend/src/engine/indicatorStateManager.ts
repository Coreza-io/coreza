/**
 * Coreza - Open-source trading workflow automation platform
 * Copyright (C) 2026 Coreza-io
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License v3.0.
 *
 * See the LICENSE file for details.
 */

import { getRedisCache } from "../config/redis";
import { timingNow, observeStage, countLive, observeLive, liveIndicatorDirtyKeys } from "../utils/liveTiming";
import { buildIndicatorKey } from "../utils/executionKey";
export { buildIndicatorKey } from "../utils/executionKey";
import {
  IndicatorService,
  IncrementalUpdater,
  normalizeIndicatorTimestamp,
  RSI_ALGORITHM,
} from "../nodes/logic/indicators";

export interface IndicatorState {
  version: number;
  indicator: string;
  params: Record<string, any>;
  currentValue: number | Record<string, any> | null;
  previousValue: number | Record<string, any> | null;
  lastBarTime: string;
  warmupCompleted: boolean;
  isReady: boolean;
  observedBars: number;
  requiredWarmupBars: number;
  internalState: Record<string, any>;
  lastWarmupTs?: number | null;
}

export { normalizeIndicatorTimestamp };

function validateCachedRsi(state: IndicatorState): void {
  if (normalizeIndicatorType(state.indicator) === "rsi" && state.internalState?.algorithm !== RSI_ALGORITHM) {
    throw new Error("RSI state requires a fresh historical warmup");
  }
}

export function normalizeIndicatorType(value: string): string {
  const normalized = value.trim().toLowerCase();
  if (normalized === "bollinger") return "bollinger bands";
  if (normalized === "volumeoscillator") return "volume-oscillator";
  if (
    normalized === "support & resistance" ||
    normalized === "supportresistance"
  ) {
    return "support-resistance";
  }
  return normalized;
}

export function serializeParams(params: Record<string, any>): string {
  const normalize = (value: any): string => {
    if (Array.isArray(value)) {
      return `[${value.map((item) => normalize(item)).join(",")}]`;
    }
    if (value && typeof value === "object") {
      return `{${Object.keys(value)
        .sort()
        .map((key) => `${key}:${normalize(value[key])}`)
        .join(",")}}`;
    }
    return String(value);
  };

  return Object.keys(params)
    .sort()
    .map((k) => `${k}=${normalize(params[k])}`)
    .join(":");
}

export const STATE_VERSION = 4;

const CALCULATION_PARAM_KEYS = [
  "period",
  "window",
  "fastPeriod",
  "slowPeriod",
  "signalPeriod",
  "stdDev",
  "k_period",
  "d_period",
  "conversion_period",
  "base_period",
  "leading_span_b_period",
  "displacement",
  "session_type",
  "custom_start_time",
  "method",
  "lookback_period",
  "sensitivity",
  "num_levels",
  "short_period",
  "long_period",
  "smoothing",
  "smoothing_method",
  "moving_average_type",
] as const;

function calculationParams(
  params: Record<string, unknown>,
): Record<string, unknown> {
  return Object.fromEntries(
    CALCULATION_PARAM_KEYS.flatMap((key) =>
      params[key] === undefined ? [] : [[key, params[key]]],
    ),
  );
}

export function isIndicatorStateCompatible(
  state: IndicatorState,
  indicator: string,
  params: Record<string, unknown>,
): boolean {
  return (
    state.version === STATE_VERSION &&
    normalizeIndicatorType(state.indicator) ===
      normalizeIndicatorType(indicator) &&
    serializeParams(calculationParams(state.params)) ===
      serializeParams(calculationParams(params))
  );
}

function positivePeriod(value: unknown, fallback = 1): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.ceil(parsed) : fallback;
}

export function requiredWarmupBars(
  indicator: string,
  params: Record<string, unknown>,
): number {
  switch (normalizeIndicatorType(indicator)) {
    case "rsi":
      return positivePeriod(params.period ?? params.window) + 1;
    case "ema":
    case "sma":
    case "bollinger bands":
      return positivePeriod(params.period ?? params.window);
    case "macd":
      return (
        positivePeriod(params.slowPeriod) + positivePeriod(params.signalPeriod)
      );
    case "adx":
      return positivePeriod(params.period) * 2;
    case "atr":
      // Wilder and Simple ATR both seed on the period-th valid True Range.
      return positivePeriod(params.period);
    case "stochastic":
      return (
        positivePeriod(params.k_period) + positivePeriod(params.d_period) - 1
      );
    case "ichimoku":
      return Math.max(positivePeriod(params.conversion_period), positivePeriod(params.base_period),
        positivePeriod(params.leading_span_b_period), 1) + positivePeriod(params.displacement);
    case "volume-oscillator":
    case "volumeoscillator":
      return positivePeriod(params.long_period);
    case "support-resistance":
    case "support & resistance":
    case "supportresistance":
      return positivePeriod(params.lookback_period);
    default:
      return 1;
  }
}

type FlushOutcome = "empty" | "success" | "pending" | "error";
type ImmediateWriteOutcome = "confirmed" | "pending" | "superseded";

const MAX_PENDING_INVALIDATIONS = 1024;

function confirmedDeleteCount(reply: unknown, requested: number): number {
  if (typeof reply !== "number" || !Number.isInteger(reply) || reply < 0 || reply > requested) {
    throw new Error("Indicator state deletion was not confirmed");
  }
  return reply;
}

export class IndicatorStateManager {
  get dirtyCount(): number { return this.dirtyKeys.size; }
  get hasPendingInvalidations(): boolean {
    return this.invalidationLimitExceeded || this.pendingDeletes.size !== 0 || this.pendingClears.size !== 0;
  }
  // Counters bind a checkpoint to an invocation without clearing shared state.
  checkpointChanges = 0;
  checkpointUncertainties = 0;
  lastFlushOutcome: FlushOutcome = "empty";
  private readonly l1Cache = new Map<string, IndicatorState>();
  private readonly dirtyKeys = new Map<string, symbol>();
  private readonly pendingDeletes = new Map<string, symbol>();
  private readonly pendingClears = new Map<string, symbol>();
  private invalidationLimitExceeded = false;
  private readonly redisReads = new Map<string, Promise<IndicatorState | null>>();
  private redisTail: Promise<void> = Promise.resolve();
  private readonly updaterCache = new Map<string, IncrementalUpdater>();

  constructor(private readonly ttlSeconds?: number, private readonly measureLive = false,
    readonly localOnly = false) {}

  restoreLocalState(key: string, state: IndicatorState): void {
    if (!this.localOnly || this.l1Cache.has(key)) throw new Error("Invalid local indicator restore");
    this.l1Cache.set(key, state);
  }

  captureLocalStates(): ReadonlyMap<string, IndicatorState> {
    if (!this.localOnly) throw new Error("Local indicator capture unavailable");
    return this.l1Cache;
  }

  private sequenceRedis<T>(work: () => Promise<T>): Promise<T> {
    const next = this.redisTail.then(work);
    this.redisTail = next.then(() => undefined, () => undefined);
    return next;
  }

  private markDirty(key: string): symbol {
    this.checkpointChanges++;
    const generation = Symbol();
    this.dirtyKeys.set(key, generation);
    return generation;
  }

  private confirmWrite(key: string, generation: symbol): void {
    if (this.dirtyKeys.get(key) === generation) this.dirtyKeys.delete(key);
  }

  async getState(key: string): Promise<IndicatorState | null> {
    const fromL1 = this.l1Cache.get(key);
    if (fromL1) validateCachedRsi(fromL1);
    if (fromL1 || this.localOnly) return fromL1 ?? null;
    const pending = this.redisReads.get(key);
    if (pending) return pending;
    const read: Promise<IndicatorState | null> = this.sequenceRedis(async () => {
      const current = this.l1Cache.get(key);
      if (current) return current;
      if (this.redisReads.get(key) !== read) return null;
      if (this.pendingDeletes.has(key)) throw new Error("Indicator state invalidation is unresolved");
      for (const prefix of this.pendingClears.keys()) {
        if (key.startsWith(prefix)) throw new Error("Indicator scope invalidation is unresolved");
      }
      const raw = await getRedisCache().get(key);
      const newer = this.l1Cache.get(key);
      if (newer) return newer;
      if (!raw || this.redisReads.get(key) !== read) return null;
      const state = JSON.parse(raw) as IndicatorState;
      if (state.version !== STATE_VERSION) return null;
      validateCachedRsi(state);
      if (normalizeIndicatorType(state.indicator) === "ichimoku") {
        state.requiredWarmupBars = requiredWarmupBars(state.indicator, state.params);
        state.isReady = state.observedBars >= state.requiredWarmupBars;
      }
      this.l1Cache.set(key, state);
      return state;
    });
    this.redisReads.set(key, read);
    try {
      return await read;
    } catch (error) {
      this.checkpointUncertainties++;
      throw error;
    } finally {
      if (this.redisReads.get(key) === read) this.redisReads.delete(key);
    }
  }

  getStateSync(key: string): IndicatorState | null {
    const state = this.l1Cache.get(key);
    if (state?.version !== STATE_VERSION) return null;
    validateCachedRsi(state);
    return state;
  }

  /** Reports the captured generation at its Redis confirmation boundary. */
  async setState(key: string, state: IndicatorState): Promise<ImmediateWriteOutcome> {
    if (this.localOnly) throw new Error("Local indicator state requires synchronous writes");
    this.l1Cache.set(key, state);
    const generation = this.markDirty(key);
    const startedAt = this.measureLive ? timingNow() : 0;
    let outcome = "error";
    try {
      const json = JSON.stringify(state);
      if (typeof json !== "string") throw new Error("Indicator state is not serializable");
      const written = await this.sequenceRedis<ImmediateWriteOutcome>(async () => {
        const before = this.dirtyKeys.get(key);
        if (before !== generation) return before ? "pending" : "superseded";
        const redis = getRedisCache();
        const reply = this.ttlSeconds && this.ttlSeconds > 0
          ? await redis.set(key, json, "EX", this.ttlSeconds)
          : await redis.set(key, json);
        if (reply !== "OK") throw new Error("Indicator state write was not confirmed");
        const after = this.dirtyKeys.get(key);
        if (after !== generation) return after ? "pending" : "superseded";
        this.dirtyKeys.delete(key);
        return "confirmed";
      });
      outcome = written === "confirmed" ? "success" : written === "superseded" ? "skipped" : written;
      if (written === "superseded") this.checkpointUncertainties++;
      return written;
    } catch (error) {
      this.checkpointUncertainties++;
      throw error;
    } finally {
      if (this.measureLive) observeStage("indicator_immediate_write", startedAt, outcome);
    }
  }

  setStateSync(key: string, state: IndicatorState): void {
    this.l1Cache.set(key, state);
    this.markDirty(key);
  }

  flushToRedis(): Promise<FlushOutcome> {
    if (this.localOnly) throw new Error("Local indicator state cannot be flushed");
    const dirtyCount = this.dirtyKeys.size;
    if (this.measureLive) observeLive(liveIndicatorDirtyKeys, {}, dirtyCount);
    const captured: { key: string; generation: symbol; json: string }[] = [];
    const unserialized: [string, symbol][] = [];
    const serializationStartedAt = this.measureLive ? timingNow() : 0;
    // Capture before queueing so this flush cannot move a newer value ahead of a deletion.
    for (const [key, generation] of this.dirtyKeys) {
      const state = this.l1Cache.get(key);
      try {
        const json = state && JSON.stringify(state);
        if (typeof json === "string") {
          captured.push({ key, generation, json });
          continue;
        }
      } catch {
        // Retain this generation and flush the other keys.
      }
      unserialized.push([key, generation]);
    }
    if (this.measureLive && dirtyCount) {
      observeStage("indicator_serialize", serializationStartedAt, unserialized.length ? "error" : "success");
    }
    return this.sequenceRedis(async () => {
      const batch = captured.filter(({ key, generation }) => this.dirtyKeys.get(key) === generation);
      const serializationFailed = unserialized.some(([key, generation]) => this.dirtyKeys.get(key) === generation);
      if (!batch.length) {
        this.lastFlushOutcome = serializationFailed ? "error" : (this.dirtyKeys.size || this.hasPendingInvalidations) ? "pending" : "empty";
        return this.lastFlushOutcome;
      }

      this.lastFlushOutcome = "error";
      const flushStartedAt = this.measureLive ? timingNow() : 0;
      try {
        const pipeline = getRedisCache().pipeline();
        for (const { key, json } of batch) {
          if (this.ttlSeconds && this.ttlSeconds > 0) pipeline.set(key, json, "EX", this.ttlSeconds);
          else pipeline.set(key, json);
        }
        const replies = await pipeline.exec();
        const results = replies?.length === batch.length ? replies : null;
        let complete = !serializationFailed && results !== null;
        for (const [index, { key, generation }] of batch.entries()) {
          const reply = results?.[index];
          if (reply?.length === 2 && reply[0] === null && reply[1] === "OK") this.confirmWrite(key, generation);
          else complete = false;
        }
        this.lastFlushOutcome = complete ? ((this.dirtyKeys.size || this.hasPendingInvalidations) ? "pending" : "success") : "error";
        if (this.measureLive && !complete) countLive("indicator_pipeline", "command_error");
        return this.lastFlushOutcome;
      } catch {
        if (this.measureLive) countLive("indicator_pipeline", "transport_error");
        return "error";
      } finally {
        if (this.measureLive) observeStage("indicator_redis_write", flushStartedAt, this.lastFlushOutcome);
      }
    });
  }

  clearL1Cache(): void {
    if (this.dirtyKeys.size) this.checkpointUncertainties++;
    this.redisReads.clear();
    this.l1Cache.clear();
    this.dirtyKeys.clear();
    this.updaterCache.clear();
  }

  private getUpdater(
    indicator: string,
    params: Record<string, any>,
  ): IncrementalUpdater {
    const normalizedIndicator = normalizeIndicatorType(indicator);
    const cacheKey = `${normalizedIndicator}:${serializeParams(params)}`;
    let updater = this.updaterCache.get(cacheKey);
    if (!updater) {
      updater = IndicatorService.createIncrementalUpdater(
        normalizedIndicator,
        params,
      );
      this.updaterCache.set(cacheKey, updater);
    }
    return updater;
  }

  async initialize(
    key: string,
    indicator: string,
    params: Record<string, any>,
    sync = false,
  ): Promise<IndicatorState> {
    const updater = this.getUpdater(indicator, params);
    const empty = updater.warmUp([]);
    const state: IndicatorState = {
      version: STATE_VERSION,
      indicator,
      params,
      currentValue: 0,
      previousValue: 0,
      lastBarTime: "",
      warmupCompleted: false,
      isReady: false,
      observedBars: 0,
      requiredWarmupBars: requiredWarmupBars(indicator, params),
      internalState: empty.internalState,
      lastWarmupTs: null,
    };

    if (sync) this.setStateSync(key, state);
    else await this.setState(key, state);
    return state;
  }

  markWarmupCompleted(key: string): IndicatorState | null {
    const state = this.l1Cache.get(key);
    if (!state) return null;
    state.warmupCompleted = true;
    this.markDirty(key);
    return state;
  }

  completeWarmup(): number {
    let ready = 0;
    for (const key of this.l1Cache.keys()) {
      if (this.markWarmupCompleted(key)?.isReady) ready++;
    }
    return ready;
  }

  async warmUp(
    key: string,
    indicator: string,
    params: Record<string, any>,
    bars: any[],
    sync = false,
  ): Promise<IndicatorState> {
    const state = this.buildWarmupState(indicator, params, bars);
    if (sync) this.setStateSync(key, state);
    else await this.setState(key, state);
    return state;
  }

  warmUpSync(
    key: string,
    indicator: string,
    params: Record<string, any>,
    bars: any[],
    warmupCompleted = true,
  ): IndicatorState {
    const state = this.buildWarmupState(indicator, params, bars);
    state.warmupCompleted = warmupCompleted;
    this.setStateSync(key, state);
    return state;
  }

  private buildWarmupState(
    indicator: string,
    params: Record<string, any>,
    bars: any[],
  ): IndicatorState {
    const updater = this.getUpdater(indicator, params);
    const warmup = updater.warmUp(bars);

    const minimumBars = requiredWarmupBars(indicator, params);
    const state: IndicatorState = {
      version: STATE_VERSION,
      indicator,
      params,
      currentValue: warmup.value ?? 0,
      previousValue: warmup.previousValue ?? 0,
      lastBarTime: warmup.lastBarTime,
      warmupCompleted: true,
      isReady: (warmup.acceptedCount ?? bars.length) >= minimumBars,
      internalState: warmup.internalState,
      observedBars: warmup.acceptedCount ?? bars.length,
      requiredWarmupBars: minimumBars,
      lastWarmupTs: normalizeIndicatorTimestamp(warmup.lastBarTime),
    };

    return state;
  }

  async update(key: string, bar: any, sync = false): Promise<IndicatorState> {
    await this.getState(key);
    const existing = this.l1Cache.get(key);
    if (!existing) {
      throw new Error(`Indicator state not found for key ${key}`);
    }

    const updated = this.applyUpdate(existing, bar);
    if (!updated) return existing;

    if (sync) {
      this.setStateSync(key, existing);
    } else {
      await this.setState(key, existing);
    }
    return existing;
  }

  updateSync(key: string, bar: any): IndicatorState {
    const existing = this.l1Cache.get(key);
    if (!existing) {
      throw new Error(`Indicator state not found for key ${key}`);
    }

    const updated = this.applyUpdate(existing, bar);
    if (!updated) return existing;
    this.markDirty(key);
    return existing;
  }

  private applyUpdate(existing: IndicatorState, bar: any): boolean {
    const barTime = bar?.time ?? bar?.t ?? bar?.timestamp;
    const barTs = normalizeIndicatorTimestamp(barTime);
    const lastBarTs = normalizeIndicatorTimestamp(existing.lastBarTime);
    if (barTs !== null && lastBarTs !== null && barTs <= lastBarTs) return false;
    if (
      barTs !== null &&
      existing.lastWarmupTs != null &&
      barTs <= existing.lastWarmupTs
    ) {
      return false;
    }

    const updater = this.getUpdater(existing.indicator, existing.params);
    const { value, internalState, accepted = true } = updater.update(
      existing.internalState,
      bar,
    );
    if (!accepted) return false;

    existing.previousValue = existing.currentValue;
    existing.currentValue = value ?? 0;
    existing.observedBars = (existing.observedBars ?? 0) + 1;
    existing.requiredWarmupBars ??= requiredWarmupBars(
      existing.indicator,
      existing.params,
    );
    existing.isReady = existing.observedBars >= existing.requiredWarmupBars;
    existing.lastBarTime = String(barTime ?? "");
    existing.lastWarmupTs = undefined;
    existing.internalState = internalState;
    return true;
  }

  async invalidate(key: string): Promise<void> {
    if (this.localOnly) throw new Error("Local indicator invalidation requires a checkpoint codec");
    const generation = this.beginInvalidation(this.pendingDeletes, key);
    this.forgetState(key);
    await this.finishInvalidation(this.pendingDeletes, key, generation, async () =>
      confirmedDeleteCount(await getRedisCache().del(key), 1));
  }

  async clearWorkflow(userId: string, workflowId: string): Promise<number> {
    return this.clearPrefix(`indicator:userId:${userId}:workflowId:${workflowId}:executionId:`);
  }

  async clearExecutionScope(userId: string, workflowId: string, executionId: string): Promise<number> {
    return this.clearPrefix(`indicator:userId:${userId}:workflowId:${workflowId}:executionId:${executionId}:`);
  }

  private beginInvalidation(operations: Map<string, symbol>, key: string): symbol {
    if (!operations.has(key) && this.pendingDeletes.size + this.pendingClears.size >= MAX_PENDING_INVALIDATIONS) {
      this.invalidationLimitExceeded = true;
      this.checkpointUncertainties++;
      throw new Error("Too many unresolved indicator invalidations");
    }
    const generation = Symbol();
    operations.set(key, generation);
    this.checkpointChanges++;
    return generation;
  }

  private forgetState(key: string): void {
    this.redisReads.delete(key);
    this.l1Cache.delete(key);
    this.dirtyKeys.delete(key);
  }

  private finishInvalidation(
    operations: Map<string, symbol>, key: string, generation: symbol, work: () => Promise<number>,
  ): Promise<number> {
    return this.sequenceRedis(async () => {
      try {
        const removed = await work();
        if (operations.get(key) === generation) operations.delete(key);
        return removed;
      } catch (error) {
        this.checkpointUncertainties++;
        throw error;
      }
    });
  }

  private clearPrefix(prefix: string): Promise<number> {
    if (this.localOnly) throw new Error("Local indicator scope cannot be cleared in Redis");
    const generation = this.beginInvalidation(this.pendingClears, prefix);
    for (const key of this.redisReads.keys()) {
      if (key.startsWith(prefix)) this.redisReads.delete(key);
    }
    for (const key of this.l1Cache.keys()) {
      if (key.startsWith(prefix)) this.forgetState(key);
    }

    const pattern = prefix.replace(/[\\*?\[\]]/g, "\\$&") + "*";
    return this.finishInvalidation(this.pendingClears, prefix, generation, async () => {
      const redis = getRedisCache();
      let cursor = "0";
      let removed = 0;
      do {
        const reply: unknown = await redis.scan(cursor, "MATCH", pattern, "COUNT", 200);
        if (!Array.isArray(reply) || reply.length !== 2 || typeof reply[0] !== "string"
            || !/^(0|[1-9]\d{0,19})$/.test(reply[0])
            || (reply[0].length === 20 && reply[0] > "18446744073709551615")
            || !Array.isArray(reply[1]) || !Array.from(reply[1]).every(key => typeof key === "string" && key.startsWith(prefix))) {
          throw new Error("Indicator scope scan was not confirmed");
        }
        const [next, keys] = reply;
        cursor = next;
        for (let offset = 0; offset < keys.length; offset += 200) {
          const batch = keys.slice(offset, offset + 200);
          removed += confirmedDeleteCount(await redis.del(...batch), batch.length);
        }
      } while (cursor !== "0");
      return removed;
    });
  }
}
