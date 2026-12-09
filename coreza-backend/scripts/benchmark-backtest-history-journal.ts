import { randomUUID } from "node:crypto";
import { mkdtemp, realpath } from "node:fs/promises";
import { join } from "node:path";
import { BacktestBarHistory } from "../src/backtest/session/BacktestBarHistory";
import { HistoryJournalSpool } from "../src/backtest/session/history/DurableHistoryJournal";
import type { RecoveredJournal } from "../src/backtest/session/history/JournalRecovery";
import { resultSuccess } from "../src/contracts/nodeResult";

const SYMBOLS = ["SNPS", "CDNS"];
const WARMUP_TIMESTAMPS = 21;
const START_TIME = Date.UTC(2025, 0, 2, 14, 30);
const MIB = 1024 * 1024;

async function main() {
  const [, , root, timestampsArg = "7488", maxRunMiBArg = "512"] = process.argv;
  const timestamps = Number(timestampsArg);
  const maxRunBytes = Number(maxRunMiBArg) * MIB;
  if (!root || !Number.isSafeInteger(timestamps) || timestamps < 1 || timestamps > 1_000_000
    || !Number.isSafeInteger(maxRunBytes) || maxRunBytes < MIB) {
    throw new Error("Usage: tsx scripts/benchmark-backtest-history-journal.ts <local-volume-directory> [strategy timestamps] [run quota MiB]");
  }
  const directory = await mkdtemp(join(await realpath(root), "backtest-journal-"));
  const options = { directory, spoolId: randomUUID(), maxRunBytes, maxSpoolBytes: maxRunBytes, minFreeBytes: 64 * MIB };
  const binding = { runId: randomUUID(), workflowId: randomUUID(), userId: randomUUID() };
  const spool = await HistoryJournalSpool.open(options);
  const expectedEvents = (timestamps + WARMUP_TIMESTAMPS) * SYMBOLS.length;
  const startedAt = performance.now();
  let journalMetrics: ReturnType<HistoryJournalSpool["createJournal"]>["measurements"] | undefined;
  const history = new BacktestBarHistory(binding.runId, binding.workflowId, binding.userId, (metrics, onFailure) => {
    const journal = spool.createJournal(binding, metrics, onFailure);
    journalMetrics = journal.measurements;
    return journal;
  }, new AbortController().signal, expectedEvents);
  const windows = new Map(SYMBOLS.map(symbol => [symbol, [] as Array<Record<string, number | string>>]));
  let finished = false;
  try {
    for (let index = 0; index < timestamps + WARMUP_TIMESTAMPS; index++) {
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
      if (index % 128 === 0) history.metrics.sampleProcessMemory();
    }
    finished = true;
  } finally {
    await history.close(finished);
    await spool.close();
  }
  if (history.failure) throw history.failure;
  const captureAndSealMs = performance.now() - startedAt;

  let recovered: RecoveredJournal | undefined;
  const recoveryStartedAt = performance.now();
  const reopened = await HistoryJournalSpool.open(options, run => { recovered = run; });
  const recoveryMs = performance.now() - recoveryStartedAt;
  await reopened.close();
  console.log(JSON.stringify({
    directory, workload: "synthetic capture", expectedEvents, captureAndSealMs, recoveryMs, recovered,
    history: history.metrics.summary(),
    journal: journalMetrics,
  }, null, 2));
}

void main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
