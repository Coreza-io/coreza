import { setTimeout as delay } from "node:timers/promises";
import type { BacktestHistoryMetrics } from "../BacktestBarHistory";
import type { ArchivePackBuilder } from "./ArchivePack";
import { HistoryAdmissionError } from "./HistoryAdmissionError";
import { JournalDatabaseError, journalRpc } from "./JournalDatabase";
import { journalSegmentId, type JournalBinding } from "./JournalFormat";
import { archiveHash, uploadArchiveObject } from "./JournalStorage";

export class ArchiveQuotaError extends Error {
  constructor() { super("Backtest archive user byte quota exceeded"); }
}

export function historyByteLimit(variable: string): number {
  const bytes = Number(process.env[variable]);
  if (!Number.isSafeInteger(bytes) || bytes < 1) {
    throw new HistoryAdmissionError("HISTORY_SPOOL_INVALID_CONFIG", `Set a positive byte limit in ${variable}`);
  }
  return bytes;
}

export async function publishArchivePack(
  binding: JournalBinding, claim: string, pack: ArchivePackBuilder, quota: number, signal: AbortSignal,
  ownerToken?: string, metrics?: BacktestHistoryMetrics,
): Promise<number> {
  signal.throwIfAborted();
  const encodeStart = performance.now();
  const { directory, bytes, rawBytes } = await pack.finish();
  const hash = archiveHash(bytes);
  if (metrics) metrics.archiveEncodeMs += performance.now() - encodeStart;
  const scope = { p_run_id: binding.runId, p_generation: binding.generation, p_spool_id: binding.spoolId,
    p_owner_token: ownerToken ?? null };
  const descriptor = { index: pack.index, id: journalSegmentId(binding.generation, pack.index),
    first: pack.first, count: pack.count, bytes: bytes.length, hash, rawBytes, directory,
    sourceEvents: ownerToken ? metrics?.expectedSourceEvents : undefined };
  for (let attempt = 0; ; attempt++) {
    try {
      signal.throwIfAborted();
      if (metrics) metrics.archiveRpcAttempts++;
      const key = await journalRpc<string | null>("claim_backtest_history_pack", {
        ...scope, p_segment: descriptor, p_claim: claim, p_quota: quota,
      }, signal);
      if (!key) throw new JournalDatabaseError("P0002");
      if (key !== "published") {
        await uploadArchiveObject(key, bytes, hash, signal, metrics);
        signal.throwIfAborted();
        if (metrics) metrics.archiveRpcAttempts++;
        if (!await journalRpc<boolean>("publish_backtest_history_pack", {
          ...scope, p_index: pack.index, p_claim: claim, p_verified_at: new Date().toISOString(),
        }, signal)) throw new JournalDatabaseError("P0002");
      }
      if (metrics) {
        metrics.archiveRawBytes += rawBytes;
        metrics.archiveStoredBytes += bytes.length;
        metrics.archiveIndexBytes += directory.index.bytes;
      }
      return bytes.length;
    } catch (error) {
      if (error instanceof JournalDatabaseError && error.code === "P1025") throw new ArchiveQuotaError();
      if (signal.aborted || attempt >= 1 || (error instanceof JournalDatabaseError
        && ["P0002", "22023", "23505"].includes(error.code))) throw error;
      await delay(250 + Math.random() * 250, undefined, { signal });
    }
  }
}
