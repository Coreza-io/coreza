import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, open, realpath } from "node:fs/promises";
import { join } from "node:path";
import { BacktestBarHistory } from "../src/backtest/session/BacktestBarHistory";
import { HistoryJournalSpool } from "../src/backtest/session/history/DurableHistoryJournal";
import { MAX_HISTORY_ROW_BYTES, type BarRow, type HistorySink } from "../src/backtest/session/history/HistorySink";
import { decodeJournalJson, JOURNAL_VERSION, journalObject, journalUuid, MAX_METADATA_BYTES, matchesMetadata,
  readSegment, type JournalBinding } from "../src/backtest/session/history/JournalFormat";
import { journalManifest } from "../src/backtest/session/history/JournalRecovery";
import { SqliteHistorySpool } from "../src/backtest/session/history/SqliteHistorySpool";
import { resultSuccess } from "../src/contracts/nodeResult";

const SYMBOLS = ["SNPS", "CDNS"];
const WARMUP_TIMESTAMPS = 21;
const START_TIME = Date.UTC(2025, 0, 2, 14, 30);
const MIB = 1024 * 1024;

// Replay an isolated copy of a real sealed Linux journal using its exact encoded frames.
async function readFixtureFile(path: string, limit: number) {
  const file = await open(path, "r");
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > limit) throw new Error("Invalid history fixture file size");
    const bytes = Buffer.allocUnsafe(stat.size);
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error("History fixture was truncated");
      offset += bytesRead;
    }
    return bytes;
  } finally {
    await file.close();
  }
}

async function openFixture(directory: string) {
  const raw = decodeJournalJson(await readFixtureFile(join(directory, "run.json"), MAX_METADATA_BYTES));
  const seal = decodeJournalJson(await readFixtureFile(join(directory, "manifest.json"), MAX_METADATA_BYTES));
  if (!journalObject(raw) || raw.version !== JOURNAL_VERSION || !journalUuid(raw.runId) || !journalUuid(raw.workflowId)
    || !journalUuid(raw.userId) || !journalUuid(raw.spoolId) || !journalUuid(raw.generation) || !journalObject(seal)
    || typeof seal.events !== "number" || typeof seal.segments !== "number" || !Number.isSafeInteger(seal.events)
    || !Number.isSafeInteger(seal.segments) || seal.events < 0 || seal.events > 2147483647 || seal.segments < 0
    || seal.segments > seal.events || Boolean(seal.segments) !== Boolean(seal.events) || raw.sourceEvents !== seal.events) {
    throw new Error("Use a private snapshot of a complete journal with known source coverage");
  }
  const binding: JournalBinding = { version: JOURNAL_VERSION, runId: raw.runId, workflowId: raw.workflowId,
    userId: raw.userId, spoolId: raw.spoolId, generation: raw.generation };
  if (!matchesMetadata(seal, journalManifest(binding, seal.segments, seal.events, true, seal.events))) {
    throw new Error("Journal fixture seal does not match its binding");
  }
  const { events, segments } = seal;
  return {
    binding, events,
    async replay(sink: HistorySink, afterBlock: (rows: number, bytes: number) => Promise<void>) {
      const hash = createHash("sha256");
      let sequence = 0;
      for (let index = 0; index < segments; index++) {
        const block = await readFixtureFile(join(directory, `${index}.sealed`), MAX_HISTORY_ROW_BYTES + MAX_METADATA_BYTES);
        const rows: { row: BarRow; frame: Buffer; bytes: number }[] = [];
        let offset = 0;
        sequence += readSegment(block, binding, index, sequence, true, (row, _seq, end) => {
          const frame = block.subarray(offset, end);
          rows.push({ row: row as BarRow, frame, bytes: frame.length });
          offset = end;
        });
        hash.update(block.subarray(0, offset));
        for (const row of rows) await sink.enqueue(() => row);
        await afterBlock(rows.length, offset);
      }
      if (sequence !== events) throw new Error("History fixture did not reach sealed event coverage");
      return hash.digest("hex");
    },
  };
}

async function main() {
  const [, , root, timestampsArg = "7488", maxRunMiBArg = "512", fixturePath] = process.argv;
  const timestamps = Number(timestampsArg);
  const maxRunBytes = Number(maxRunMiBArg) * MIB;
  if (!root || !Number.isSafeInteger(timestamps) || timestamps < 1 || timestamps > 1_000_000
    || !Number.isSafeInteger(maxRunBytes) || maxRunBytes < MIB) {
    throw new Error("Usage: tsx scripts/benchmark-backtest-history-journal.ts <local-volume-directory> [strategy timestamps] [run quota MiB] [private sealed fixture directory]");
  }
  const directory = await mkdtemp(join(await realpath(root), "backtest-journal-"));
  const options = { directory, spoolId: randomUUID(), maxRunBytes, maxSpoolBytes: maxRunBytes, minFreeBytes: 64 * MIB };
  const fixture = fixturePath ? await openFixture(await realpath(fixturePath)) : undefined;
  const { runId, workflowId, userId } = fixture?.binding ?? { runId: randomUUID(), workflowId: randomUUID(), userId: randomUUID() };
  const binding = { runId, workflowId, userId };
  const openSpool = () => process.platform === "win32" ? SqliteHistorySpool.open(options) : HistoryJournalSpool.open(options);
  const spool = await openSpool();
  try {
    await spool.checkAdmissionSpace();
  } catch (error) {
    await spool.close();
    throw error;
  }
  const expectedEvents = fixture?.events ?? (timestamps + WARMUP_TIMESTAMPS) * SYMBOLS.length;
  const startedAt = performance.now();
  let journalMetrics: ReturnType<HistoryJournalSpool["createJournal"]>["measurements"] | undefined;
  const activation = spool.reserveJournal(binding);
  const signal = new AbortController().signal;
  let sink: HistorySink;
  const history = new BacktestBarHistory(runId, workflowId, userId, (metrics, onFailure) => {
    sink = activation.createSink(metrics, onFailure, signal);
    if ("measurements" in sink) journalMetrics = sink.measurements as typeof journalMetrics;
    return sink;
  }, signal, expectedEvents);
  let peakSqliteAllocatedBytes = 0;
  let sqliteUsage: Awaited<ReturnType<SqliteHistorySpool["usage"]>> | undefined;
  const windows = new Map(SYMBOLS.map(symbol => [symbol, [] as Array<Record<string, number | string>>]));
  const sample = async () => {
    history.metrics.sampleProcessMemory();
    if (spool instanceof SqliteHistorySpool) peakSqliteAllocatedBytes = Math.max(peakSqliteAllocatedBytes, (await spool.usage()).allocatedBytes);
  };
  let finished = false;
  let fixtureSha256: string | undefined;
  let captureAndSealMs = 0;
  try {
    if (fixture) {
      fixtureSha256 = await fixture.replay(sink!, async (rows, bytes) => {
        history.metrics.producedRows += rows;
        history.metrics.encodedRowBytes += bytes - rows;
        await sample();
      });
    }
    for (let index = 0; !fixture && index < timestamps + WARMUP_TIMESTAMPS; index++) {
      const warmup = index < WARMUP_TIMESTAMPS;
      const phase = warmup ? "warmup" : "strategy";
      const time = new Date(START_TIME + index * 60_000).toISOString();
      history.metrics.alignedTimestamps[phase]++;
      for (const symbol of SYMBOLS) {
        const price = 150 + (index % 1500) / 13;
        const window = windows.get(symbol)!;
        window.push({ time, open: price, high: price + 3.11, low: price - 1.65, close: price + 1.25, volume: 1800 + index });
        if (window.length > 50) window.shift();

        history.metrics.eligibleSymbolInvocations[phase]++;
        const capture = history.createCapture(warmup);
        capture.observe("rollingWindow", resultSuccess(window), 0);
        for (let node = 1; node < 12 + Number(index % 3 !== 0); node++) {
          capture.observe(`signal${node}`, resultSuccess({ symbol, price, active: !warmup && index % node === 0 }), 0);
        }
        await history.record(index - WARMUP_TIMESTAMPS, symbol, time, capture, "success");
        if (history.failure) throw history.failure;
      }
      if (index % 128 === 0) await sample();
    }
    finished = true;
  } finally {
    try {
      if (fixture) await sink!.close(finished);
      else await history.close(finished);
      captureAndSealMs = performance.now() - startedAt;
      if (spool instanceof SqliteHistorySpool) sqliteUsage = await spool.usage();
    } finally {
      await spool.close();
    }
  }
  if (history.failure) throw history.failure;
  if (activation.seal?.state !== "complete") throw new Error("Capture did not produce a complete seal");

  const recoveryStartedAt = performance.now();
  const reopened = await openSpool();
  const recovered = await reopened.recoverInactiveRun(runId).catch(async error => {
    await reopened.close();
    throw error;
  });
  const recoveryMs = performance.now() - recoveryStartedAt;
  try {
    if (fixtureSha256) {
      const hash = createHash("sha256");
      let sequence = 0;
      for (let index = 0; index < recovered.segments; index++) {
        const block = await reopened.readSealedBlock(runId, index, signal);
        let endOfRows = 0;
        sequence += readSegment(block, activation.binding, index, sequence, true, (_row, _seq, end) => { endOfRows = end; });
        hash.update(block.subarray(0, endOfRows));
      }
      if (sequence !== expectedEvents || hash.digest("hex") !== fixtureSha256) throw new Error("Replay changed captured frame bytes");
    }
  } finally {
    await reopened.close();
  }
  console.log(JSON.stringify({
    directory, workload: fixture ? "captured frame replay" : "synthetic capture", fixtureSha256,
    platform: process.platform, node: process.version, expectedEvents,
    captureAndSealMs, recoveryMs, recovered, sqliteUsage,
    peakSqliteAllocatedBytes: sqliteUsage ? Math.max(peakSqliteAllocatedBytes, sqliteUsage.allocatedBytes) : undefined,
    history: history.metrics.summary(),
    journal: journalMetrics,
  }, null, 2));
}

void main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
