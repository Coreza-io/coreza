import { randomUUID } from "node:crypto";
import client from "prom-client";
import { supabase } from "../../config/supabase";
import { removeVerifiedObject } from "../../infra/history/VerifiedStorage";
import { isCanonicalUuid } from "../eventIdentity";
import { catalog } from "./JournalCatalog";

type CleanupClaim = { key: string; generation: string; epoch: number; fence: string; spool: string; claim: string; due: string };
const operations = new client.Counter({ name: "coreza_live_journal_cleanup_total", help: "Live journal cleanup outcomes", labelNames: ["status"] });
const lag = new client.Gauge({ name: "coreza_live_journal_cleanup_lag_seconds", help: "Lateness of the most recent live journal cleanup claim" });
let worker: { stop(): Promise<void> } | undefined;

async function cleanup(signal: AbortSignal) {
  const claim = randomUUID();
  const job = await catalog<CleanupClaim | null>("claimCleanup", { claim }, signal);
  if (!job) {
    lag.set(0);
    return;
  }
  const due = Date.parse(job.due);
  if (job.claim !== claim || !isCanonicalUuid(job.spool) || !isCanonicalUuid(job.fence) ||
      !Number.isSafeInteger(job.epoch) || job.epoch < 1 || !Number.isFinite(due) ||
      !isCanonicalUuid(job.generation) || !job.key.startsWith(job.generation + "/") ||
      !/^[a-f0-9-]{36}\/[1-9]\d{0,18}-[1-9]\d{0,18}-[a-f0-9]{64}\.pack$/.test(job.key)) throw new Error("Invalid journal cleanup claim");
  lag.set(Math.max(0, (Date.now() - due) / 1000));
  try {
    await removeVerifiedObject("live-history", job.key, AbortSignal.any([signal, AbortSignal.timeout(30_000)]));
    await catalog("removed", job, signal);
  } catch (error) {
    if (!signal.aborted) await catalog("defer", job, signal);
    throw error;
  }
  operations.inc({ status: "removed" });
}

// Cleanup depends on the remote tombstone, never on mounting its old spool.
// Use one bounded request per process. SQL leases keep overlapping workers safe.
export async function startLiveJournalCleanup() {
  if (worker || !process.env.LIVE_HISTORY_SPOOL_ID) return;
  const { data, error } = await supabase.rpc("live_journal_ready").abortSignal(AbortSignal.timeout(5000));
  if (error || data !== true) throw new Error("Journal cleanup schema unavailable");
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  let work: Promise<void> | undefined;
  const schedule = (delay: number) => {
    if (controller.signal.aborted) return;
    timer = setTimeout(() => {
      work = cleanup(controller.signal).catch(() => {
        if (!controller.signal.aborted) operations.inc({ status: "retry" });
      }).finally(() => schedule(10_000 + Math.random() * 2_000));
    }, delay).unref();
  };
  worker = { async stop() {
    controller.abort();
    clearTimeout(timer);
    await work;
  } };
  schedule(0);
}

export async function stopLiveJournalCleanup() {
  const current = worker;
  await current?.stop();
  if (worker === current) worker = undefined;
}
