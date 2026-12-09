import { setTimeout as delay } from "node:timers/promises";
import type { ArchivePackBuilder } from "./ArchivePack";
import { JournalDatabaseError, journalRpc } from "./JournalDatabase";
import { journalSegmentId, type JournalBinding } from "./JournalFormat";
import { archiveHash, uploadArchiveObject } from "./JournalStorage";

export function historyByteLimit(variable: string): number {
  const bytes = Number(process.env[variable]);
  if (!Number.isSafeInteger(bytes) || bytes < 1) throw new Error(`Set a positive byte limit in ${variable}`);
  return bytes;
}

export async function publishArchivePack(
  binding: JournalBinding, claim: string, pack: ArchivePackBuilder, quota: number, signal: AbortSignal,
): Promise<number> {
  const { directory, bytes, rawBytes } = await pack.finish();
  const hash = archiveHash(bytes);
  const scope = { p_run_id: binding.runId, p_generation: binding.generation, p_spool_id: binding.spoolId };
  const descriptor = { index: pack.index, id: journalSegmentId(binding.generation, pack.index),
    first: pack.first, count: pack.count, bytes: bytes.length, hash, rawBytes, directory };
  for (let attempt = 0; ; attempt++) {
    try {
      const key = await journalRpc<string | null>("claim_backtest_history_pack", {
        ...scope, p_segment: descriptor, p_claim: claim, p_quota: quota,
      }, signal);
      if (key === "published") return bytes.length;
      if (!key) throw new JournalDatabaseError("P0002");
      await uploadArchiveObject(key, bytes, hash, signal);
      if (!await journalRpc<boolean>("publish_backtest_history_pack", {
        ...scope, p_index: pack.index, p_claim: claim, p_verified_at: new Date().toISOString(),
      }, signal)) throw new JournalDatabaseError("P0002");
      return bytes.length;
    } catch (error) {
      if (error instanceof JournalDatabaseError && error.code === "P0001") throw new Error("Backtest archive user byte quota exceeded");
      if (signal.aborted || attempt >= 1 || (error instanceof JournalDatabaseError
        && ["P0002", "22023", "23505"].includes(error.code))) throw error;
      await delay(250 + Math.random() * 250, undefined, { signal });
    }
  }
}
