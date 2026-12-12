import { Counter } from "prom-client";
import type Redis from "ioredis";
import { LOG } from "./logging";

// Mirrored in the independently packaged market-stream service.
const enabled = LOG && process.env.LIVE_TIMING_CLOCKS_VERIFIED === "true";
const toleranceMs = Number(process.env.LIVE_TIMING_CLOCK_MAX_ERROR_MS ?? "5");
const intervalMs = Number(process.env.LIVE_TIMING_CLOCK_CHECK_MS ?? "30000");
const expiryMs = Number(process.env.LIVE_TIMING_CLOCK_EXPIRY_MS ?? "90000");
const probes = new Counter({
  name: "coreza_live_clock_probes_total",
  help: "Periodic stream Redis clock verification results",
  labelNames: ["outcome"],
});
let redis: Redis | undefined;
let probeRedis: Redis | undefined;
let started = false;
let verified: { epoch: number; monotonic: number; errorBoundMs: number } | undefined;

function report(outcome: string): void {
  try { probes.inc({ outcome }); } catch { /* Observer isolation. */ }
}

export function liveClocksHealthy(): boolean {
  if (!verified) return false;
  const elapsed = performance.now() - verified.monotonic;
  if (redis?.status === "ready" && probeRedis?.status === "ready" && elapsed < expiryMs &&
      verified.errorBoundMs + Math.abs(Date.now() - verified.epoch - elapsed) <= toleranceMs) return true;
  verified = undefined;
  return false;
}

export function startLiveClockChecks(getStreamRedis: () => Redis, verify?: (client: Redis) => Promise<void>): void {
  if (!enabled || started) return;
  if (!Number.isFinite(toleranceMs) || toleranceMs < 1 || toleranceMs > 1000) {
    report("invalid_tolerance");
    return;
  }
  if (!Number.isInteger(intervalMs) || intervalMs < 1000 || intervalMs > 300_000 ||
      !Number.isInteger(expiryMs) || expiryMs <= intervalMs || expiryMs > 900_000) {
    report("invalid_interval");
    return;
  }
  started = true;
  let inFlight = false;
  let connectionGeneration = 0;
  const probe = async () => {
    if (inFlight) return;
    inFlight = true;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      if (!redis) {
        redis = getStreamRedis();
        redis.on("close", () => {
          connectionGeneration++;
          verified = undefined;
          probeRedis?.disconnect();
          probeRedis = undefined;
        });
      }
      if (redis.status !== "ready") throw new Error("Redis is not ready");
      const generation = connectionGeneration;
      // A delayed TIME reply must never block later probes or leave work queued on
      // the connection used by the application.
      if (probeRedis?.status === "end") probeRedis = undefined;
      const connection = probeRedis ??= redis.duplicate({
        connectionName: "coreza-live-clock", lazyConnect: true, connectTimeout: 1000,
        maxRetriesPerRequest: 0, enableOfflineQueue: false,
        autoResendUnfulfilledCommands: false,
        retryStrategy: () => null, sentinelRetryStrategy: () => null, failoverDetector: false,
      });
      const deadline = new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          timedOut = true;
          reject(new Error("Clock probe timed out"));
        }, 1000).unref();
      });
      if (connection.status === "wait") {
        await Promise.race([connection.connect(), deadline]);
        if (verify) await Promise.race([verify(connection), deadline]);
      }
      const before = Date.now();
      const start = performance.now();
      const [seconds, micros] = (await Promise.race([connection.time(), deadline])).map(Number);
      const epoch = Date.now();
      const monotonic = performance.now();
      const rtt = monotonic - start;
      const offset = seconds * 1000 + micros / 1000 - (before + epoch) / 2;
      const errorBoundMs = Math.abs(offset) + rtt / 2 + 1;
      const wallStep = Math.abs(epoch - before - rtt) > toleranceMs ||
        (verified && Math.abs(epoch - verified.epoch - (monotonic - verified.monotonic)) > toleranceMs);
      if (!Number.isSafeInteger(seconds) || seconds <= 0 ||
          !Number.isInteger(micros) || micros < 0 || micros >= 1_000_000 ||
          wallStep || errorBoundMs > toleranceMs ||
          generation !== connectionGeneration || redis.status !== "ready" || connection.status !== "ready") {
        verified = undefined;
        report("outside_tolerance");
        return;
      }
      verified = { epoch, monotonic, errorBoundMs };
      report("healthy");
    } catch {
      verified = undefined;
      probeRedis?.disconnect();
      probeRedis = undefined;
      report(timedOut ? "timeout" : "unavailable");
    } finally {
      clearTimeout(timeout);
      inFlight = false;
    }
  };
  void probe();
  setInterval(() => void probe(), intervalMs).unref();
}
