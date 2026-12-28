// Compare serialized representations offline. No broker, Redis, SQL or network access.
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { buildLivePack, decode, encode, verifyLivePack } from "../../src/live/history/LiveArchivePack";
import { encodeLiveRecord, MAX_FRAME, MiB, readLiveRecord, sha256, type LiveOutcome, type LiveScope } from "../../src/live/history/LiveHistoryCodec";

const scope: LiveScope = {
  generation: "70000000-0000-4000-8000-000000000001", sink: "linked-runtime/v1",
  source: { authority: { database: 0, epoch: "offline-fixture" }, provenance: {
    streamKey: "l5:offline", consumerGroup: "synthetic", generation: "70000000-0000-4000-8000-000000000002",
    activation: { tenantId: "70000000-0000-4000-8000-000000000003", workflowId: "70000000-0000-4000-8000-000000000004",
      reportingActivationId: "70000000-0000-4000-8000-000000000005", workflowVersionId: "70000000-0000-4000-8000-000000000006",
      graphRevision: "1" },
  } },
};

const byteLength = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
function summarize(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const p = (q: number) => sorted[Math.ceil(q * sorted.length) - 1];
  return { samples: sorted.length, mean: values.reduce((sum, value) => sum + value, 0) / values.length,
    p50: p(.5), p95: p(.95), p99: p(.99) };
}

// Fixed pseudo-random fixture data makes every run comparable. It carries no account or market data.
function largeFixture() {
  const sample = Buffer.alloc(4 * MiB);
  let state = 20261222;
  for (let i = 0; i < sample.length; i++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    sample[i] = state & 255;
  }
  return sample.toString("base64");
}

function fixture(workload: "sparse" | "burst") {
  return Array.from({ length: workload === "sparse" ? 16 : 600 }, (_, index) => {
    const arrival = workload === "sparse" ? 12_000 * index : Math.floor(index / 100) * 2_000;
    const timestamp = new Date(Date.UTC(2026, 0, 1) + arrival).toISOString();
    const slot = String(index + 1);
    const status = index % 13 === 0 ? "cancelled" : index % 11 === 0 ? "failed" : "success";
    const input: LiveOutcome = { entry: slot + "-0", status, started_at: timestamp, completed_at: timestamp,
      node_count: 2, edge_count: 1, variable_revision: "0", error_message: status === "failed" ? "échec " + slot : null };
    if (status === "cancelled") input.result = null;
    else if (status === "success") {
      input.result = Buffer.from(JSON.stringify({ success: true, symbol: "MOCK", price: "123.456789012345678900",
        note: workload === "burst" && index === 599 ? largeFixture() : "synthetic ".repeat(800), slot }));
    }
    const frame = encodeLiveRecord(scope, slot, input);
    const { data } = readLiveRecord(scope, slot, frame);
    const pin = scope.source.provenance.activation;
    const row = { id: data.run, workflow_id: pin.workflowId, initiated_by: pin.tenantId, execution_id: pin.reportingActivationId,
      source_workflow_revision: pin.graphRevision, workflow_version_id: pin.workflowVersionId, status, started_at: timestamp,
      completed_at: timestamp, error_message: input.error_message, result: input.result ? JSON.parse(input.result.toString()) : null,
      scope_snapshot: { streamHistoryActivationId: pin.reportingActivationId }, variable_revision: input.variable_revision };
    return { arrival, slot, frame, row, payload: input.result ?? Buffer.from("null"), entry: input.entry };
  });
}

type Trace = ReturnType<typeof fixture>;

async function sqlPackModel(trace: Trace) {
  let wireBytes = 0;
  let blockBytes = 0;
  let batches = 0;
  let batch: Trace = [];
  let size = 0;
  const flush = async () => {
    if (!batch.length) return;
    const raw = Buffer.concat(batch.map(run => run.payload));
    const { part, bytes } = await encode(raw, 0, 1);
    assert(raw.equals(await decode(async () => bytes, part, MAX_FRAME)));
    const rows = batch.map(({ row, payload, entry }) => ({ ...row, result: {
      corezaLivePackV1: sha256(payload), entry, length: payload.length,
    } }));
    wireBytes += byteLength({ p_rows: rows, p_block: part, p_payload: bytes.toString("base64") });
    blockBytes += bytes.length;
    batches++;
    batch = [];
    size = 0;
  };
  for (const item of trace) {
    const estimate = item.payload.length + byteLength({ ...item.row, result: null }) + 192;
    if (batch.length >= 64 || size + estimate > MiB) await flush();
    batch.push(item);
    size += estimate;
  }
  await flush();
  return { wireBytes, blockBytes, batches, runRows: trace.length, memberRows: trace.length };
}

async function journalModel(trace: Trace, dwellMs: number) {
  let batch: Trace = [];
  let inputBytes = 0;
  let objectBytes = 0;
  let catalogBytes = 0;
  let packs = 0;
  const wait: number[] = [];
  const codecMs: number[] = [];
  const histogram = monitorEventLoopDelay({ resolution: 1 });
  histogram.enable();
  const cpu = process.cpuUsage();
  const time = performance.now();
  const seal = async (visible: number) => {
    if (!batch.length) return;
    const before = performance.now();
    const { metadata, bytes } = await buildLivePack(scope, batch[0].slot, batch.map(run => run.frame), 1);
    const verified = await verifyLivePack(scope, metadata, bytes);
    assert.deepEqual(verified.map(run => run.hash), batch.map(run => sha256(run.frame)));
    codecMs.push(performance.now() - before);
    for (const run of batch) wait.push(visible - run.arrival);
    objectBytes += bytes.length;
    catalogBytes += byteLength({ directory: metadata, runs: verified.map(run => run.run) });
    packs++;
    batch = [];
    inputBytes = 0;
  };
  try {
    for (const item of trace) {
      if (batch.length && batch[0].arrival + dwellMs <= item.arrival) await seal(batch[0].arrival + dwellMs);
      if (batch.length && (batch.length >= 512 || inputBytes + item.frame.length > 4 * MiB)) await seal(item.arrival);
      batch.push(item);
      inputBytes += item.frame.length;
      if (batch.length === 512 || inputBytes >= 4 * MiB) await seal(item.arrival);
    }
    await seal(trace.at(-1)!.arrival);
    return { dwellMs, packs, objectBytes, catalogBytes, codecMs: summarize(codecMs), virtualDwellMs: summarize(wait),
      uploadAndFullReadbackBytes: objectBytes * 2, elapsedMs: performance.now() - time, cpuMicros: process.cpuUsage(cpu),
      rssSnapshot: process.memoryUsage().rss, eventLoopP95Ms: histogram.percentile(95) / 1e6 };
  } finally {
    histogram.disable();
  }
}

async function main() {
  for (const workload of ["sparse", "burst"] as const) {
    const trace = fixture(workload);
    const digest = createHash("sha256");
    for (const item of trace) digest.update(item.frame);
    const sqlPacks = await sqlPackModel(trace);
    const journal = [];
    for (const dwell of [1000, 5000, 15000]) journal.push(await journalModel(trace, dwell));
    console.log(JSON.stringify({ workload, traceHash: digest.digest("hex"), samples: trace.length,
      runtime: process.version, zlib: process.versions.zlib, platform: process.platform, arch: process.arch,
      rawFrameBytes: trace.reduce((total, item) => total + item.frame.length, 0),
      inline: { runRows: trace.length, rowJsonBytes: byteLength(trace.map(item => item.row)) },
      sqlPacks, journal }));
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
