// Opt-in comparison only. SQL owns publication, recovery, cleanup and the visible history.
// Neither the observer nor its storage client has any source ACK or trading responsibility.
import { randomUUID } from "node:crypto";
import type { WorkflowNode } from "../../nodes/types";
import type { LiveGraphReference } from "../../utils/redisRunStorage";
import { isCanonicalUuid, parseRedisEntryId } from "../eventIdentity";
import { buildLivePack, verifyLivePack } from "./LiveArchivePack";
import { encodeLiveRecord, MiB, sha256, terminal, type LiveScope } from "./LiveHistoryCodec";

const bucket = "live-history-shadow";
const maxPending = 10_000;
const maxQueueBytes = 16 * MiB;
const targetBytes = MiB;
const targetRows = 64;
const stats = {
  admitted: 0, verified: 0, packs: 0, rawBytes: 0, packedBytes: 0, gzipBlocks: 0,
  skipped: 0, failed: 0, unmatched: 0, cleanupErrors: 0,
  lastVerifiedAt: null as string | null, lastError: null as string | null,
};

type Target = { userId: string; workflowId: string; storage: boolean };
let target: Target | undefined;

// Called once by the backend entry point after dotenv. Never infer activation mode from a missing row.
export function configureLiveHistoryShadow() {
  const mode = process.env.LIVE_HISTORY_STORAGE_MODE ?? "sql";
  if (mode === "sql") return;
  const userId = process.env.LIVE_HISTORY_SHADOW_USER_ID;
  const workflowId = process.env.LIVE_HISTORY_SHADOW_WORKFLOW_ID;
  const output = process.env.LIVE_HISTORY_SHADOW_TARGET ?? "memory";
  if (mode !== "shadow" || !isCanonicalUuid(userId) || !isCanonicalUuid(workflowId) ||
      (output !== "memory" && output !== "supabase")) {
    throw new Error("Expected sql or shadow with canonical shadow user/workflow UUIDs and memory or supabase target");
  }
  target = { userId, workflowId, storage: output === "supabase" };
}

export function selectedShadow(userId: string, workflowId: string) {
  return !!target && target.userId === userId && target.workflowId === workflowId;
}

// Static scope check for the paper pilot. It does not change credentials or reroute orders.
export function paperGraph(nodes: WorkflowNode[]) {
  let portfolio = false;
  let stream = false;
  for (const node of nodes) {
    const values = node.values ?? node.data?.values ?? {};
    const kind = String(node.name ?? node.type ?? node.node_type).toLowerCase();
    const category = String(node.category).toLowerCase();
    if (values.environment != null && values.environment !== "paper") return false;
    if (kind === "portfolio" || category === "portfolio") {
      if (values.mode !== "broker" || values.broker !== "alpaca") return false;
      portfolio = true;
    }
    const listener = kind === "alpacastreamlistener" || kind === "alpacastreamdata";
    if (category === "broker" || category === "stream" || node.node_type === "trigger" ||
        kind === "alpaca" || kind === "alpacatrade" || listener) {
      if (!listener && kind !== "alpaca" && kind !== "alpacatrade") return false;
      if (values.environment !== "paper") return false;
      if (listener) stream = true;
    }
  }
  return portfolio && stream;
}

type Session = { scope: LiveScope; next: bigint };
type Pending = { session: Session; entry: string };
type Sample = Pending & { data: Record<string, string>; bytes: number; slot: string };
const pending = new Map<string, Pending>();
const queue: Sample[] = [];
let queuedBytes = 0;
let running = false;
let inFlight = 0;
let timer: NodeJS.Timeout | undefined;

export function shadowSession(userId: string, workflowId: string, executionId: string,
  graph: LiveGraphReference, streamKey: string, consumerGroup: string, database: number): Session {
  // Observer-local IDs only. The ordinary consumer does not establish a protected L1 epoch.
  const generation = randomUUID();
  return { next: 1n, scope: {
    sink: "linked-shadow/v1", generation,
    source: {
      authority: { database, epoch: "shadow:" + generation },
      provenance: { generation: randomUUID(), streamKey, consumerGroup, activation: {
        tenantId: userId, workflowId, reportingActivationId: executionId,
        workflowVersionId: graph.workflow_version_id, graphRevision: graph.source_workflow_revision,
      } },
    },
  } };
}

export function rememberShadowRun(session: Session, runId: string, entry: string) {
  stats.admitted++;
  if (pending.size >= maxPending || !parseRedisEntryId(entry)) {
    stats.skipped++;
    stats.lastError = "correlation_limit_or_invalid_entry";
    return;
  }
  pending.set(runId, { session, entry });
}

// Called only for SQL-verified linked rows. Consume the mapping once even if SQL cleanup retries.
// Retain immutable strings, never the parsed engine result or a graph. No I/O in this callback.
export function offerShadow(data: Record<string, string>) {
  if (!selectedShadow(data.initiated_by, data.workflow_id) || data.unlinked_history) return;
  try {
    enqueue(data);
  } catch {
    stats.failed++;
    stats.lastError = "handoff";
  }
}

function enqueue(data: Record<string, string>) {
  const match = pending.get(data.id);
  if (!match) { stats.unmatched++; return; }
  pending.delete(data.id);
  const binding = match.session.scope.source.provenance.activation;
  const bytes = Buffer.byteLength(data.result ?? "") + Buffer.byteLength(data.error_message ?? "") + 1024;
  if (binding.reportingActivationId !== data.execution_id || data.history_activation_id !== data.execution_id ||
      binding.workflowVersionId !== data.workflow_version_id || binding.graphRevision !== data.source_workflow_revision ||
      queue.length >= 1024 || queuedBytes + bytes > maxQueueBytes) {
    stats.lastError = "binding_or_capacity";
    stats.skipped++;
    return;
  }
  queue.push({ ...match, data, bytes, slot: String(match.session.next++) });
  queuedBytes += bytes;
  schedule();
}

function schedule() {
  if (running || timer || !queue.length) return;
  // Coalesce a sync batch. A sparse last row needs no later market event to trigger work.
  timer = setTimeout(() => {
    timer = undefined;
    void drain();
  }, queue.length >= targetRows || queuedBytes >= targetBytes ? 0 : 500);
  timer.unref();
}

async function storageRoundTrip(bytes: Buffer): Promise<Buffer> {
  if (stats.cleanupErrors) throw new Error("cleanup_required");
  const { supabase } = await import("../../config/supabase");
  const { data: info } = await supabase.storage.getBucket(bucket);
  if (info?.id !== bucket || info.public !== false) throw new Error("private_bucket_required");
  const store = supabase.storage.from(bucket);
  const path = "comparison/" + randomUUID() + ".pack";
  try {
    const upload = await store.upload(path, bytes, { contentType: "application/octet-stream", upsert: false });
    if (upload.error) throw new Error("upload");
    const { data } = await store.download(path).asStream();
    if (!data) throw new Error("download");
    const reader = data.getReader();
    const copy = Buffer.alloc(bytes.length);
    let offset = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!(value instanceof Uint8Array) || offset + value.length > copy.length) throw new Error("size");
        copy.set(value, offset);
        offset += value.length;
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    if (offset !== copy.length) throw new Error("size");
    return copy;
  } finally {
    const removed = await store.remove([path]).catch(() => null);
    if (!removed?.data?.length) {
      stats.cleanupErrors++;
      throw new Error("cleanup");
    }
  }
}

async function drain() {
  if (running || !queue.length) return;
  running = true;
  const first = queue[0];
  let count = 0;
  let bytes = 0;
  for (const row of queue) {
    if (row.session !== first.session || count >= targetRows || (count && bytes + row.bytes > targetBytes)) break;
    bytes += row.bytes;
    count++;
  }
  const batch = queue.splice(0, count);
  queuedBytes -= bytes;
  inFlight = count;
  let stage = "encode";
  try {
    const { scope } = first.session;
    const frames = batch.map(({ slot, entry, data }) => encodeLiveRecord(scope, slot, {
      entry, status: terminal.parse(data.status), started_at: data.started_at, completed_at: data.completed_at,
      node_count: Number(data.node_count), edge_count: Number(data.edge_count),
      variable_revision: data.variable_revision ?? "0", error_message: data.error_message ?? null,
      result: data.result === undefined ? undefined : data.result === "null" ? null : Buffer.from(data.result, "utf8"),
    }, data.id));
    const pack = await buildLivePack(scope, first.slot, frames, 1);
    stage = "storage";
    const stored = target?.storage ? await storageRoundTrip(pack.bytes) : pack.bytes;
    stage = "verify";
    const verified = await verifyLivePack(scope, pack.metadata, stored);
    if (verified.length !== count || verified.some((record, i) =>
      record.run !== batch[i].data.id || record.hash !== sha256(frames[i]))) throw new Error("mismatch");
    stats.verified += count;
    stats.packs++;
    stats.rawBytes += frames.reduce((sum, frame) => sum + frame.length, 0);
    stats.packedBytes += stored.length;
    stats.gzipBlocks += pack.metadata.blocks.filter(block => block.codec === "gzip").length;
    stats.lastVerifiedAt = new Date().toISOString();
  } catch {
    stats.failed += count;
    stats.lastError = stats.cleanupErrors ? "storage_cleanup" : stage;
  } finally {
    inFlight = 0;
    running = false;
    schedule();
  }
}

export function liveHistoryShadowStatus() {
  if (!target) return { mode: "sql" };
  return {
    mode: "shadow", target: target.storage ? "supabase" : "memory",
    ...stats, awaitingSql: pending.size, queued: queue.length, queuedBytes, inFlight,
  };
}
