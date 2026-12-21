// In-memory paper comparison only. SQL owns publication, recovery, cleanup and the visible history.
// The observer has no source ACK or trading responsibility.
import { randomUUID } from "node:crypto";
import type { WorkflowNode } from "../../nodes/types";
import type { LiveGraphReference } from "../../utils/redisRunStorage";
import { parseRedisEntryId } from "../eventIdentity";
import { buildLivePack, verifyLivePack } from "./LiveArchivePack";
import { encodeLiveRecord, MiB, sha256, terminal, type LiveScope } from "./LiveHistoryCodec";

const maxPending = 10_000;
const maxQueueBytes = 16 * MiB;
const targetBytes = MiB;
const targetRows = 64;
const stats = {
  admitted: 0, verified: 0, packs: 0, rawBytes: 0, packedBytes: 0, gzipBlocks: 0,
  skipped: 0, failed: 0,
  lastVerifiedAt: null as string | null, lastError: null as string | null,
};

// Observe the existing reporting-linked paper stream. Portfolio reporting eligibility
// is already decided by the activation service. Keep this check independent of order routing.
type ShadowExclusion = "graph_reference_missing" | "reporting_unlinked" |
  "non_paper_environment" | "unsupported_broker_or_stream" | "paper_environment_missing" |
  "alpaca_listener_missing";

const excludedByReason: Partial<Record<ShadowExclusion, number>> = {};
let eligibleActivations = 0;

function paperGraphExclusion(nodes: WorkflowNode[]): ShadowExclusion | undefined {
  let stream = false;
  for (const node of nodes) {
    const values = node.values ?? node.data?.values ?? {};
    const kind = String(node.type ?? node.name ?? node.node_type).toLowerCase();
    const category = String(node.category).toLowerCase();
    const listener = kind === "alpacastreamlistener" || kind === "alpacastreamdata";
    const alpaca = listener || kind === "alpaca" || kind === "alpacatrade" ||
      kind === "alpacastreamsubscribe" || kind === "alpacasubscribe";
    if (values.environment != null && values.environment !== "paper") return "non_paper_environment";
    if (category === "broker" || category === "stream" || node.node_type === "trigger" || alpaca) {
      if (!alpaca) return "unsupported_broker_or_stream";
      if (values.environment !== "paper") return "paper_environment_missing";
      if (listener) stream = true;
    }
  }
  return stream ? undefined : "alpaca_listener_missing";
}

export function canObserveShadow(nodes: WorkflowNode[], graphReference: LiveGraphReference | undefined, reporting: boolean) {
  const reason = !graphReference ? "graph_reference_missing" :
    !reporting ? "reporting_unlinked" : paperGraphExclusion(nodes);
  if (reason) {
    excludedByReason[reason] = (excludedByReason[reason] ?? 0) + 1;
    return false;
  }
  eligibleActivations++;
  return true;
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
  if (data.unlinked_history || !pending.has(data.id)) return;
  try {
    enqueue(data);
  } catch {
    stats.failed++;
    stats.lastError = "handoff";
  }
}

function enqueue(data: Record<string, string>) {
  const match = pending.get(data.id);
  if (!match) return;
  const binding = match.session.scope.source.provenance.activation;
  if (binding.tenantId !== data.initiated_by || binding.workflowId !== data.workflow_id) return;
  pending.delete(data.id);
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
    stage = "verify";
    const verified = await verifyLivePack(scope, pack.metadata, pack.bytes);
    if (verified.length !== count || verified.some((record, i) =>
      record.run !== batch[i].data.id || record.hash !== sha256(frames[i]))) throw new Error("mismatch");
    stats.verified += count;
    stats.packs++;
    stats.rawBytes += frames.reduce((sum, frame) => sum + frame.length, 0);
    stats.packedBytes += pack.bytes.length;
    stats.gzipBlocks += pack.metadata.blocks.filter(block => block.codec === "gzip").length;
    stats.lastVerifiedAt = new Date().toISOString();
  } catch {
    stats.failed += count;
    stats.lastError = stage;
  } finally {
    inFlight = 0;
    running = false;
    schedule();
  }
}

export function liveHistoryShadowStatus() {
  return {
    mode: "shadow", target: "memory",
    eligibleActivations, excludedByReason: { ...excludedByReason },
    ...stats, awaitingSql: pending.size, queued: queue.length, queuedBytes, inFlight,
  };
}
