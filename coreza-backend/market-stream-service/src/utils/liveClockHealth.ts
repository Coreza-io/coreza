import { Counter } from "prom-client";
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
interface ClockRedis {
  readonly status: string;
  time(): Promise<number[]>;
  on(event: "close", listener: () => void): unknown;
}
let redis: ClockRedis | undefined;
let started = false;
let verified: { epoch: number; monotonic: number } | undefined;

function report(outcome: string): void {
  try { probes.inc({ outcome }); } catch { /* Observer isolation. */ }
}

export function liveClocksHealthy(): boolean {
  if (!verified) return false;
  const elapsed = performance.now() - verified.monotonic;
  if (redis?.status === "ready" && elapsed < expiryMs &&
      Math.abs(Date.now() - verified.epoch - elapsed) <= toleranceMs) return true;
  verified = undefined;
  return false;
}

export function startLiveClockChecks(getStreamRedis: () => ClockRedis): void {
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
    // Leave at most one command pending if the client is disconnected or hung.
    if (inFlight) return;
    inFlight = true;
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      verified = undefined;
      report("timeout");
    }, 1000).unref();
    try {
      if (!redis) {
        redis = getStreamRedis();
        redis.on("close", () => {
          connectionGeneration++;
          verified = undefined;
        });
      }
      if (redis.status !== "ready") throw new Error("Redis is not ready");
      const generation = connectionGeneration;
      const before = Date.now();
      const start = performance.now();
      const [seconds, micros] = (await redis.time()).map(Number);
      if (timedOut) return;
      const epoch = Date.now();
      const monotonic = performance.now();
      const rtt = monotonic - start;
      const offset = seconds * 1000 + micros / 1000 - (before + epoch) / 2;
      const wallStep = Math.abs(epoch - before - rtt) > toleranceMs ||
        (verified && Math.abs(epoch - verified.epoch - (monotonic - verified.monotonic)) > toleranceMs);
      if (!Number.isSafeInteger(seconds) || seconds <= 0 ||
          !Number.isInteger(micros) || micros < 0 || micros >= 1_000_000 ||
          wallStep || Math.abs(offset) + rtt / 2 + 1 > toleranceMs ||
          generation !== connectionGeneration || redis.status !== "ready") {
        verified = undefined;
        report("outside_tolerance");
        return;
      }
      verified = { epoch, monotonic };
      report("healthy");
    } catch {
      verified = undefined;
      if (!timedOut) report("unavailable");
    } finally {
      clearTimeout(timeout);
      inFlight = false;
    }
  };
  void probe();
  setInterval(() => void probe(), intervalMs).unref();
}
