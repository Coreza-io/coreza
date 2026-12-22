import { z } from "zod";
import { supabase } from "../../config/supabase";
import { parseRedisEntryId } from "../eventIdentity";
import { encode, decode } from "./LiveArchivePack";
import { MAX_FRAME, sha256, digest } from "./LiveHistoryCodec";
import { liveHistoryShadowStatus } from "./LiveHistoryShadow";

let ready = false;
const stats = {
  admitted: 0, verified: 0, packs: 0, rawBytes: 0, packedBytes: 0, gzipBlocks: 0,
  failed: 0, retried: 0, inlineOversize: 0, inFlight: 0, reads: 0, readErrors: 0,
  lastVerifiedAt: null as string | null, lastError: null as string | null,
};

export async function initializeLiveArchive() {
  try {
    const { data, error } = await supabase.rpc("live_history_packs_ready", {}).abortSignal(AbortSignal.timeout(5000));
    ready = !error && data === true;
  } catch {
    ready = false;
  }
  return ready;
}

export function archiveReady() { return ready; }
export function recordLiveAdmission() { stats.admitted++; }
export function recordLiveCleanup(packed: boolean) {
  if (packed) stats.verified++;
  else stats.inlineOversize++;
}

export function liveArchiveStatus() {
  const shadow = liveHistoryShadowStatus();
  return ready ? {
    mode: "compressed", target: "postgres", eligibleActivations: shadow.eligibleActivations,
    excludedByReason: shadow.excludedByReason, ...stats,
  } : { ...shadow, archiveReady: false };
}

type Pending = { runId: string; data: Record<string, string>; row: Record<string, unknown> };
const marker = z.object({
  corezaLivePackV1: digest, entry: z.string().max(41), length: z.number().int().positive().max(MAX_FRAME),
}).strict();

export function isPackedRun(data: Record<string, string>) {
  return data.live_pack_entry !== undefined && Buffer.byteLength(data.result ?? "null") <= MAX_FRAME;
}

// Keep the receipt independent of batch membership so an ambiguous reply can be
// retried with different neighbours. The existing sync worker owns Redis cleanup.
export async function publishLivePack(batch: Pending[], signal: AbortSignal, measure: (bytes: number) => void) {
  stats.inFlight += batch.length;
  let stage = "encode";
  try {
    const chunks = batch.map(run => Buffer.from(run.data.result ?? "null", "utf8"));
    const raw = Buffer.concat(chunks);
    if (!raw.length || raw.length > MAX_FRAME) throw new Error("Invalid live result block size");
    const rows = batch.map(({ data, row }, i) => ({
      ...row,
      result: { corezaLivePackV1: sha256(chunks[i]), entry: data.live_pack_entry, length: chunks[i].length },
    }));
    signal.throwIfAborted();
    const { part, bytes } = await encode(raw, 0, 1);
    stage = "verify";
    if (!raw.equals(await decode(async () => bytes, part, MAX_FRAME))) throw new Error("Live pack verification failed");
    signal.throwIfAborted();
    stage = "publish";
    const args = { p_rows: rows, p_block: part, p_payload: bytes.toString("base64") };
    measure(Buffer.byteLength(JSON.stringify(args)));
    const { data, error } = await supabase.rpc("publish_live_history_pack", args).abortSignal(signal);
    if (error || !Array.isArray(data) || data.length !== batch.length ||
        data.some((item, i) => item?.id !== batch[i].runId || item?.status !== "verified" || typeof item.inserted !== "boolean")) {
      throw new Error("Live pack publication unconfirmed");
    }
    const created = data.filter(item => item.inserted).length;
    stats.retried += batch.length - created;
    if (created) {
      stats.packs++;
      stats.gzipBlocks += Number(part.codec === "gzip");
      stats.rawBytes += raw.length;
      stats.packedBytes += bytes.length;
    }
    stats.lastVerifiedAt = new Date().toISOString();
    stats.lastError = null;
  } catch (error) {
    stats.failed++;
    stats.lastError = stage;
    throw error;
  } finally {
    stats.inFlight -= batch.length;
  }
}

type HistoryRow = {
  id: string; workflow_id: string; initiated_by: string | null; execution_id: string | null;
  workflow_version_id: string | null; scope_snapshot: unknown; result: unknown;
};

const stored = z.object({
  block: z.object({
    codec: z.enum(["gzip", "raw"]), offset: z.literal(0), bytes: z.number().int().positive().max(MAX_FRAME),
    rawBytes: z.number().int().positive().max(MAX_FRAME), hash: digest, rawHash: digest,
  }).strict(),
  payload: z.string().max(2 * MAX_FRAME),
  members: z.array(z.object({ id: z.string().uuid(), start: z.number().int().nonnegative().max(MAX_FRAME) })).min(1).max(64),
});

// Decode a block once per request. Never present an archive marker as a node result.
export async function hydrateLiveResults(rows: HistoryRow[]) {
  const pending = new Map<string, HistoryRow>();
  try {
    for (const row of rows) {
      const scope = row.scope_snapshot;
      if (row.result && typeof row.result === "object" && "corezaLivePackV1" in row.result &&
          scope && typeof scope === "object" && "streamHistoryActivationId" in scope) {
        if (!row.execution_id || row.execution_id !== scope.streamHistoryActivationId ||
            !row.workflow_version_id || !row.initiated_by) throw new Error("Invalid archive binding");
        pending.set(row.id, row);
      }
    }
    for (const first of pending.values()) {
      const { data, error } = await supabase.rpc("read_live_history_pack", {
        p_run_id: first.id, p_owner: first.initiated_by!, p_workflow: first.workflow_id,
        p_activation: first.execution_id!, p_version: first.workflow_version_id!,
      }).abortSignal(AbortSignal.timeout(10000));
      if (error || !data) throw new Error("Archive unavailable");
      const { block, payload, members } = stored.parse(data);
      const raw = await decode(async () => Buffer.from(payload, "base64"), block, MAX_FRAME);
      for (const { id, start } of members) {
        const row = pending.get(id);
        if (!row) continue;
        const ref = marker.parse(row.result);
        const end = start + ref.length;
        const slice = raw.subarray(start, end);
        if (row.initiated_by !== first.initiated_by || row.workflow_id !== first.workflow_id ||
            row.execution_id !== first.execution_id || row.workflow_version_id !== first.workflow_version_id ||
            !parseRedisEntryId(ref.entry) || end > raw.length || sha256(slice) !== ref.corezaLivePackV1) {
          throw new Error("Live record mismatch");
        }
        row.result = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(slice));
        pending.delete(id);
        stats.reads++;
      }
      if (pending.has(first.id)) throw new Error("Missing live history member");
    }
  } catch {
    stats.readErrors++;
    throw new Error("Live history detail unavailable or corrupt");
  }
}
