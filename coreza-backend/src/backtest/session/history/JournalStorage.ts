import { createHash } from "node:crypto";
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

export function archiveHash(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

function storageRequest(path: string, options: RequestInit, signal?: AbortSignal): Promise<Response> {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("Backtest archive storage credentials are unavailable");
  const timeout = AbortSignal.timeout(20_000);
  const headers = new Headers(options.headers);
  headers.set("apikey", key);
  headers.set("Authorization", `Bearer ${key}`);
  return fetch(`${url.replace(/\/$/, "")}/storage/v1/object/${path}`, {
    ...options, headers, redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
}

async function readVerifiedObject(path: string, bytes: number, hash: string, signal?: AbortSignal, payload?: Buffer,
  range?: { offset: number; total: number }, metrics?: BacktestHistoryMetrics): Promise<void> {
  const bounds = range && `${range.offset}-${range.offset + bytes - 1}`;
  const response = await storageRequest(path, {
    method: "GET", headers: bounds ? { Range: `bytes=${bounds}` } : undefined,
  }, signal);
  if (!response.body || (range ? response.status !== 206
    || response.headers.get("content-range") !== `bytes ${bounds}/${range.total}` : !response.ok)) {
    await response.body?.cancel();
    throw new Error(`Backtest archive download failed (HTTP ${response.status})`);
  }
  const digest = createHash("sha256");
  const reader = response.body.getReader();
  let received = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (metrics) metrics.archiveVerificationBytes += value.length;
      if (received + value.length > bytes) throw new Error("Backtest archive object exceeds its manifest size");
      digest.update(value);
      payload?.set(value, received);
      received += value.length;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  if (received !== bytes || digest.digest("hex") !== hash) throw new Error("Backtest archive object failed integrity verification");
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
  signal.throwIfAborted();
  if (metrics) metrics.archiveUploadBytes += bytes.length;
  const uploadStarted = performance.now();
  try {
    const response = await storageRequest(path, {
      method: "POST", headers: { "Content-Type": "application/octet-stream", "x-upsert": "false" },
      body: bytes as unknown as RequestInit["body"],
    }, signal).catch(error => {
      if (signal.aborted) throw error;
      // An interrupted request may have committed. Verify the immutable key below.
      return undefined;
    });
    await response?.body?.cancel().catch(() => {});
    if (response && !response.ok && response.status < 500 && ![400, 408, 409].includes(response.status)) {
      throw new Error(`Backtest archive upload failed (HTTP ${response.status})`);
    }
  } finally {
    if (metrics) metrics.archiveUploadMs += performance.now() - uploadStarted;
  }
  // Packed history needs ranged reads. Verify Storage's range response before publishing its index.
  const range = key.endsWith(".pack") ? { offset: 0, total: bytes.length } : undefined;
  const verificationStarted = performance.now();
  try {
    await readVerifiedObject(path, bytes.length, hash, signal, undefined, range, metrics);
  } finally {
    if (metrics) metrics.archiveVerificationMs += performance.now() - verificationStarted;
  }
}

async function isMissingObject(path: string, signal: AbortSignal): Promise<boolean> {
  const head = await storageRequest(path, { method: "HEAD" }, signal);
  if (head.status !== 400) return head.status === 404;
  // Some Storage versions return 400 with an object-not-found error for this route.
  const response = await storageRequest(path, { method: "GET" }, signal);
  if (response.status !== 400 || !response.body) {
    await response.body?.cancel();
    return response.status === 404;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  try {
    let bytes = 0;
    let json = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > 2048) return false;
      json += decoder.decode(value, { stream: true });
    }
    const error = JSON.parse(json + decoder.decode());
    return String(error?.statusCode) === "404" || ["not_found", "NoSuchKey"].includes(error?.error);
  } catch {
    return false;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export async function removeArchiveObject(key: string, signal: AbortSignal): Promise<void> {
  const response = await storageRequest(BUCKET, {
    method: "DELETE", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prefixes: [objectPath(key)] }),
  }, signal);
  await response.body?.cancel();
  if (!response.ok) throw new Error(`Backtest archive cleanup failed (HTTP ${response.status})`);
  if (!await isMissingObject(`${BUCKET}/${objectPath(key)}`, signal)) {
    throw new Error("Backtest archive object removal could not be confirmed");
  }
}
