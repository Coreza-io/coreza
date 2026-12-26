import { archiveHash, readVerifiedObject, uploadVerifiedPack, removeVerifiedObject } from "../../../infra/history/VerifiedStorage";
export { archiveHash };
import type { BacktestHistoryMetrics } from "../BacktestBarHistory";
import { journalUuid, MAX_METADATA_BYTES } from "./JournalFormat";
import { MAX_HISTORY_ROW_BYTES } from "./HistorySink";

const BUCKET = "backtest-history";
export const MAX_ARCHIVE_BYTES = MAX_HISTORY_ROW_BYTES + MAX_METADATA_BYTES;
export const MAX_PACK_BYTES = 16 * 1024 * 1024;

function objectPath(key: string): string {
  const parts = key.split("/");
  if (parts.length !== 4 || !parts.slice(0, 3).every(journalUuid)
    || !/\.(ndjson|pack)$/.test(parts[3]) || !journalUuid(parts[3].split(".")[0]) || parts[3].split(".").length !== 2) {
    throw new Error("Invalid backtest archive object key");
  }
  return parts.join("/");
}

export async function downloadArchiveObject(key: string, bytes: number, hash: string, signal?: AbortSignal): Promise<Buffer> {
  if (!Number.isInteger(bytes) || bytes < 1 || bytes > MAX_ARCHIVE_BYTES) throw new Error("Invalid archive object size");
  const payload = Buffer.allocUnsafe(bytes);
  await readVerifiedObject(`${BUCKET}/${objectPath(key)}`, bytes, hash, signal, payload);
  return payload;
}

export async function downloadArchiveRange(
  key: string, offset: number, bytes: number, total: number, hash: string, signal?: AbortSignal,
): Promise<Buffer> {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(bytes) || bytes < 1
    || !Number.isSafeInteger(total) || total > MAX_PACK_BYTES || bytes > total - offset) {
    throw new Error("Invalid backtest archive range");
  }
  const payload = Buffer.allocUnsafe(bytes);
  await readVerifiedObject(`${BUCKET}/${objectPath(key)}`, bytes, hash, signal, payload, { offset, total });
  return payload;
}

export async function uploadArchiveObject(
  key: string, bytes: Buffer, hash: string, signal: AbortSignal, metrics?: BacktestHistoryMetrics,
): Promise<void> {
  if (!bytes.length || bytes.length > MAX_PACK_BYTES) throw new Error("Backtest archive exceeds its object limit");
  const path = `${BUCKET}/${objectPath(key)}`;
  return uploadVerifiedPack(path, bytes, hash, signal, metrics);
}

export async function removeArchiveObject(key: string, signal: AbortSignal): Promise<void> {
  return removeVerifiedObject(BUCKET, objectPath(key), signal);
}
