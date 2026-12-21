// Offline synthetic source, private disposable Redis and a local object-store stand-in only.
import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import Redis from "ioredis";
import { z } from "zod";
import { isCanonicalUuid } from "../../src/live/eventIdentity";
import { isSourceBinding } from "../../src/live/protectedDelivery";
import { stringifyWorkflowRunResult } from "../../src/utils/workflowRunResultContract";
import { encodeLiveRecord, MiB, readLiveRecord, sha256, type LiveOutcome, type LiveScope } from "../../src/live/history/LiveHistoryCodec";
import { TrialArchive } from "./TrialArchive";
import { TrialJournal } from "./TrialJournal";

const { inspectRedis, verifyAuthenticationRequired }: {
  inspectRedis(client: Redis, target: { dataDirectory: string; principal: string }): Promise<{
    runId: string | null; selectedDb: number | null; durabilityCandidate: boolean; aofBytes: string | null;
    usedMemory: string | null; capabilities: Record<string, boolean | null>;
  }>;
  verifyAuthenticationRequired(redis: typeof Redis, peer: { address: string; port: number }): Promise<string>;
} = require("../../market-stream-service/redis-market.cjs");

const options = z.object({
  L5_DISPOSABLE: z.literal("synthetic-only"), L5_REDIS_PORT: z.coerce.number().int().min(1024).max(65535).refine(n => n !== 6379),
  L5_REDIS_USER: z.string().min(1), L5_REDIS_PASSWORD: z.string().min(1), L5_REDIS_DIR: z.string().startsWith("/"),
  L5_REDIS_RUN_ID: z.string().regex(/^[a-f0-9]{40}$/), L5_OBJECT_DIR: z.string().startsWith("/"),
});

type Trace = "empty" | "sparse" | "steady" | "burst" | "large";
function fixture(ordinal: bigint, trace: Trace): LiveOutcome {
  const entry = ordinal + "-0";
  const status = ordinal % 13n === 0n ? "cancelled" : ordinal % 11n === 0n ? "failed" : "success";
  const started_at = new Date(Date.UTC(2026, 0, 1) + Number(ordinal % 73n) * 1000).toISOString();
  const common = { entry, status, started_at, completed_at: started_at, node_count: 2, edge_count: 1,
    variable_revision: "0", error_message: status === "failed" ? "échec".repeat(100) : null } as const;
  if (status === "failed" && ordinal % 2n === 0n) return common;
  if (status === "cancelled") return { ...common, result: null };
  const size = trace === "large" && ordinal === 600n ? 5 * MiB : 8000;
  const data = { symbol: "MOCK", price: "123.456789012345678900", entry, note: "x".repeat(size) };
  return { ...common, result: Buffer.from(stringifyWorkflowRunResult({
    success: status === "success", resultFinalized: true, executionOrder: ["OnBar", "Window", "Window"],
    nodeOutcomes: { OnBar: "executed", Window: "executed" },
    nodeResults: { OnBar: { status: "success", data }, Window: { status: "success", data: [1, 2] } },
  })) };
}

// Wire-size model of RunSyncService's linked reference row. No SQL or network timings are inferred.
function referenceBytes(scope: LiveScope, slot: string, frame: Buffer) {
  const { data, result } = readLiveRecord(scope, slot, frame);
  const a = scope.source.provenance.activation;
  return Buffer.byteLength(JSON.stringify({
    id: data.run, workflow_id: a.workflowId, initiated_by: a.tenantId, status: data.status,
    started_at: data.started_at, completed_at: data.completed_at, result: result ? JSON.parse(result.toString()) : null,
    error_message: data.error_message || null, workflow_version_id: a.workflowVersionId,
    source_workflow_revision: a.graphRevision, execution_id: a.reportingActivationId,
    history_activation_id: a.reportingActivationId, node_count: data.node_count, edge_count: data.edge_count,
    variable_revision: data.variable_revision,
  }));
}

async function privateDirectory(path: string) {
  const stat = await lstat(path);
  if (process.platform !== "linux" || !stat.isDirectory() || await realpath(path) !== path ||
      stat.uid !== process.getuid?.() || (stat.mode & 0o077)) throw new Error("Expected private Linux directory");
}

async function registration(root: string, id: string, runId: string) {
  await privateDirectory(root);
  const resume = id !== "new";
  const generation = resume ? id : randomUUID();
  if (!isCanonicalUuid(generation)) throw new Error("Invalid generation");
  const directory = join(root, generation);
  if (!resume) await mkdir(directory, { mode: 0o700 });
  await privateDirectory(directory);
  const path = join(directory, "source.json");
  if (!resume) {
    // Fixture identities match across policy variants. Archive generation and directory remain unique.
    const source = { authority: { database: 0, epoch: runId }, provenance: {
      activation: { tenantId: "70000000-0000-4000-8000-000000000001", workflowId: "70000000-0000-4000-8000-000000000002",
        reportingActivationId: "70000000-0000-4000-8000-000000000003",
        workflowVersionId: "70000000-0000-4000-8000-000000000004", graphRevision: "1" },
      generation: "70000000-0000-4000-8000-000000000005", streamKey: "l5:fixture", consumerGroup: "synthetic",
    } };
    const file = await open(path, "wx", 0o600);
    try { await file.writeFile(JSON.stringify(source)); await file.sync(); } finally { await file.close(); }
    for (const folder of [directory, root]) {
      const handle = await open(folder, "r");
      try { await handle.sync(); } finally { await handle.close(); }
    }
  }
  const stat = await lstat(path);
  if (!stat.isFile() || stat.size > 4096) throw new Error("Invalid source registration");
  const file = await open(path, "r");
  try {
    const source: unknown = JSON.parse(await file.readFile("utf8"));
    if (!isSourceBinding(source) || source.authority.epoch !== runId || source.authority.database !== 0) {
      throw new Error("Trial source changed");
    }
    const scope: LiveScope = { generation, source, sink: "linked-trial/v1" };
    return { resume, directory, scope };
  } finally { await file.close(); }
}

async function main() {
  const args = process.argv.slice(2);
  const realTime = args.at(-1) === "--real-time";
  if (realTime) args.pop();
  const [trace, level, seconds, id] = z.tuple([
    z.enum(["empty", "sparse", "steady", "burst", "large"]),
    z.union([z.literal("0"), z.literal("1"), z.literal("3"), z.literal("6")]),
    z.enum(["15", "60", "300"]), z.string(),
  ]).parse(args);
  const env = options.parse(process.env);
  const port = env.L5_REDIS_PORT;
  const host = "127.0.0.1";
  const target = { dataDirectory: env.L5_REDIS_DIR, principal: env.L5_REDIS_USER };
  const client = new Redis({ host, port, db: 0, username: target.principal, password: env.L5_REDIS_PASSWORD,
    lazyConnect: true, connectTimeout: 3000, commandTimeout: 5000, maxRetriesPerRequest: 0,
    autoResendUnfulfilledCommands: false, retryStrategy: () => null, enableOfflineQueue: false });
  client.on("error", () => {});
  let timer: ReturnType<typeof setInterval> | undefined;
  let archiveWork: Promise<void> | undefined;
  let archiveFailure: { error: unknown } | undefined;
  try {
    await client.connect();
    const before = await inspectRedis(client, target);
    if (before.runId !== env.L5_REDIS_RUN_ID || !before.durabilityCandidate || before.selectedDb !== 0 ||
        !before.capabilities.waitaof || !before.capabilities.eval ||
        await verifyAuthenticationRequired(Redis, { address: host, port }) !== "verified") {
      throw new Error("Disposable Redis unavailable");
    }
    const { scope, directory, resume } = await registration(env.L5_OBJECT_DIR, id, before.runId);
    const policy = JSON.stringify(["synthetic/v1", trace, level, seconds, ...(realTime ? ["real-time"] : [])]);
    const journal = new TrialJournal(client, scope, policy);
    const levels = { "0": 0, "1": 1, "3": 3, "6": 6 } as const;
    const archive = new TrialArchive(journal, directory, levels[level], Number(seconds) * 1000);
    await journal.open(resume);
    function scheduleArchive() {
      if (archiveWork || archiveFailure) return;
      archiveWork = archive.tick(Date.now()).catch(error => { archiveFailure = { error }; })
        .finally(() => { archiveWork = undefined; });
    }
    function checkArchive() {
      if (archiveFailure) throw archiveFailure.error;
    }
    console.error("Synthetic trial directory", scope.generation);
    const end = trace === "empty" ? 0n : trace === "sparse" ? 12n : 600n;
    if (BigInt(journal.state.captured) > end || (journal.state.closed && journal.state.captured !== String(end))) {
      throw new Error("Invalid mock source cutoff");
    }
    const captured = BigInt(journal.state.captured);
    const samples: number[] = [];
    const started = performance.now();
    let clock = 0;
    let rawResultBytes = 0, sqlRowJsonBytes = 0, largestFrame = 0;
    const cpu = process.cpuUsage();
    // Verify the original source prefix before recovery is allowed to publish or release any bytes.
    if (resume && captured === 0n) await archive.recover();
    for (let n = 1n; n <= end; n++) {
      const input = fixture(n, trace);
      const slot = String(n);
      const frame = encodeLiveRecord(scope, slot, input);
      rawResultBytes += input.result?.length ?? 0;
      sqlRowJsonBytes += referenceBytes(scope, slot, frame);
      largestFrame = Math.max(largestFrame, frame.length);
      const previousClock = clock;
      if (n > 1n) clock += trace === "sparse" ? 12000 : trace === "burst" ? (n % 100n === 1n ? 2000 : 0) : 1000;
      if (n <= captured) {
        const meta = await journal.describe(slot);
        if (meta.bytes !== frame.length || meta.hash !== sha256(frame)) throw new Error("Changed synthetic trace");
        if (n === captured) await archive.recover();
        continue;
      }
      if (realTime) {
        timer ??= setInterval(scheduleArchive, 250);
        if (clock > previousClock) await wait(clock - previousClock);
        checkArchive();
        // Only capacity pressure joins archive work. Ordinary appends run independently.
        while (!journal.canAppend(frame.length)) {
          const current = archiveWork ?? archive.tick(Date.now(), false, frame.length);
          archiveWork = current;
          try { await current; } finally { if (archiveWork === current) archiveWork = undefined; }
          checkArchive();
          if (!journal.canAppend(frame.length) && journal.state.pendingBytes === 0) {
            throw new Error("Trial frame cannot fit");
          }
        }
      } else {
        for (let t = previousClock + 1000; t < clock; t += 1000) await archive.tick(t);
        await archive.tick(clock, false, frame.length);
      }
      const start = performance.now();
      await journal.append(input, realTime ? Date.now() : clock);
      samples.push(performance.now() - start);
      if (realTime) scheduleArchive();
      else await archive.tick(clock);
    }
    clearInterval(timer);
    await archiveWork;
    checkArchive();
    const active = await archive.history();
    const stop = performance.now();
    await archive.tick(realTime ? Date.now() : clock, true);
    const { rows, detail, ...history } = await archive.history();
    if (!history.complete || history.watermark !== String(end) || journal.state.reclaimed !== String(end) ||
        BigInt(history.total) !== end) throw new Error("Incomplete trial");
    const stopAndReadMs = performance.now() - stop;
    const after = await inspectRedis(client, target);
    if (!after.durabilityCandidate || after.runId !== before.runId) throw new Error("Redis identity lost");
    samples.sort((a, b) => a - b);
    const percentile = (p: number) => samples[Math.ceil(samples.length * p) - 1] ?? null;
    console.log(JSON.stringify({ trace, level, seconds, resume, realTime, generation: scope.generation, synthetic: true,
      node: process.version, zlib: process.versions.zlib, elapsedMs: performance.now() - started, cpu: process.cpuUsage(cpu),
      rawResultBytes, sqlRowJsonBytes, largestFrame, appendMs: { samples: samples.length, p50: percentile(.5), p95: percentile(.95), p99: percentile(.99) },
      aofBytes: [before.aofBytes, after.aofBytes], redisBytes: [before.usedMemory, after.usedMemory],
      stopAndReadMs, beforeStop: { published: active.watermark, pending: active.pending, lastPublishedAt: active.lastPublishedAt }, history, recent: rows.length,
      detailRead: !!detail, ...archive.metrics }));
  } finally {
    clearInterval(timer);
    try { await archiveWork; } finally { client.disconnect(); }
  }
}

main().catch(() => {
  console.error("Synthetic L5 trial blocked. Preserve the dedicated Redis data and object directory for reconciliation.");
  process.exitCode = 1;
});
