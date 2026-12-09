import { createHash } from "node:crypto";
import { journalUuid, MAX_METADATA_BYTES } from "./JournalFormat";
import { MAX_HISTORY_ROW_BYTES } from "./HistorySink";

const BUCKET = "backtest-history";
export const MAX_ARCHIVE_BYTES = MAX_HISTORY_ROW_BYTES + MAX_METADATA_BYTES;

function objectPath(key: string): string {
  const parts = key.split("/");
  if (parts.length !== 4 || !parts.slice(0, 3).every(journalUuid)
    || !parts[3].endsWith(".ndjson") || !journalUuid(parts[3].slice(0, -7))) {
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

export async function downloadArchiveObject(key: string, bytes: number, hash: string, signal?: AbortSignal): Promise<Buffer> {
  if (!Number.isInteger(bytes) || bytes < 1 || bytes > MAX_ARCHIVE_BYTES) throw new Error("Invalid archive object size");
  const response = await storageRequest(`${BUCKET}/${objectPath(key)}`, { method: "GET" }, signal);
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(`Backtest archive download failed (HTTP ${response.status})`);
  }
  const payload = Buffer.allocUnsafe(bytes);
  const reader = response.body.getReader();
  let received = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (received + value.length > bytes) throw new Error("Backtest archive object exceeds its manifest size");
      payload.set(value, received);
      received += value.length;
    }
  } finally {
    await reader.cancel();
  }
  if (received !== bytes || archiveHash(payload) !== hash) throw new Error("Backtest archive object failed integrity verification");
  return payload;
}

export async function uploadArchiveObject(key: string, bytes: Buffer, hash: string, signal: AbortSignal): Promise<void> {
  try {
    const response = await storageRequest(`${BUCKET}/${objectPath(key)}`, {
      method: "POST", headers: { "Content-Type": "application/octet-stream", "x-upsert": "false" },
      body: bytes as unknown as RequestInit["body"],
    }, signal);
    await response.body?.cancel();
    if (!response.ok && ![400, 409, 500, 502, 503, 504].includes(response.status)) {
      throw new Error(`Backtest archive upload failed (HTTP ${response.status})`);
    }
  } catch (error) {
    if (signal.aborted) throw error;
    // A transport failure can follow a committed upload. Verify the immutable key below.
  }
  await downloadArchiveObject(key, bytes.length, hash, signal);
}

export async function removeArchiveObject(key: string, signal: AbortSignal): Promise<void> {
  const response = await storageRequest(BUCKET, {
    method: "DELETE", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prefixes: [objectPath(key)] }),
  }, signal);
  await response.body?.cancel();
  if (!response.ok) throw new Error(`Backtest archive cleanup failed (HTTP ${response.status})`);
  const verify = await storageRequest(`${BUCKET}/${objectPath(key)}`, { method: "HEAD" }, signal);
  if (verify.status !== 404 && verify.status !== 400) {
    throw new Error("Backtest archive object removal could not be confirmed");
  }
}
