// Run only on a Windows NTFS test machine with a disposable, private spool parent.
import { strict as assert } from "node:assert";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { link, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BacktestHistoryMetrics } from "../src/backtest/session/BacktestBarHistory";
import { HistoryAdmissionError } from "../src/backtest/session/history/HistoryAdmissionError";
import { historyBarId, type BarRow } from "../src/backtest/session/history/HistorySink";
import { encodeJournalRow, readSegment, takeJournalFrame, type RunBinding } from "../src/backtest/session/history/JournalFormat";
import { SqliteHistorySpool } from "../src/backtest/session/history/SqliteHistorySpool";
import type { SqliteHistoryOptions } from "../src/backtest/session/history/SqliteHistoryStore";
import { WINDOWS_HISTORY_DATABASE } from "../src/backtest/session/history/WindowsHistoryDirectory";

const MIB = 1024 * 1024;
const expectCode = (code: string) => (error: unknown) => error instanceof HistoryAdmissionError && error.code === code;
async function expectOpenFailure(options: SqliteHistoryOptions, code: string) {
  await assert.rejects(SqliteHistorySpool.open(options).then(spool => spool.close()), expectCode(code));
}
const newRun = () => ({ runId: randomUUID(), workflowId: randomUUID(), userId: randomUUID() });
const time = "2025-01-02T14:30:00.000Z";
// One oversized frame commits immediately, independent of the batch age timer.
const fixtureOutput = "x".repeat(MIB + 1);
function makeRow(run: RunBinding, sequence: number): BarRow {
  return {
    id: historyBarId(run.runId, sequence), workflow_id: run.workflowId, initiated_by: run.userId,
    started_at: time, completed_at: time, status: "success", error_message: null,
    scope_snapshot: {
      backtestParentRunId: run.runId, backtestBarSequence: sequence, backtestBarIndex: sequence,
      backtestBarTime: time, backtestBarSymbol: "SNPS",
    },
    result: {
      resultFinalized: true, success: true, executionOrder: [], nodeOutcomes: {},
      nodeResults: { fixture: { output: fixtureOutput } }, timing: {},
    },
  };
}

async function capture(spool: SqliteHistorySpool, run: RunBinding, seal: boolean) {
  const activation = spool.reserveJournal(run);
  const metrics = new BacktestHistoryMetrics();
  metrics.expectedSourceEvents = seal ? 1 : 2;
  let failure: unknown;
  const sink = activation.createSink(metrics, error => { failure ??= error; }, new AbortController().signal);
  const row = makeRow(run, 0);
  await sink.enqueue(() => encodeJournalRow(row));
  assert.equal(metrics.locallyDurableRows, 1);
  if (seal) {
    await sink.close(true);
    assert.equal(activation.seal?.state, "complete");
  }
  if (failure) throw failure;
}

async function crashCapture(options: SqliteHistoryOptions, run: RunBinding, seal: boolean) {
  const child = fork(__filename, ["--capture", JSON.stringify(options), JSON.stringify(run), String(seal)], {
    execArgv: ["--require", require.resolve("tsx/cjs")], stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const exit = once(child, "exit");
  try {
    const ready = once(child, "message", { signal: AbortSignal.timeout(45_000) });
    await Promise.race([ready, exit.then(() => { throw new Error("Capture process exited before its durable boundary"); })]);
    await expectOpenFailure(options, "HISTORY_SPOOL_LOCKED");
  } finally {
    child.kill("SIGKILL");
    await exit;
  }
}

async function main() {
  if (process.platform !== "win32") throw new Error("This fault harness requires native Windows and a fixed NTFS volume");
  const [root, childOptions, childRun, childSeal] = process.argv.slice(2);
  if (root === "--capture") {
    const spool = await SqliteHistorySpool.open(JSON.parse(childOptions));
    try {
      await capture(spool, JSON.parse(childRun), childSeal === "true");
      process.send?.("durable");
      await once(process, "disconnect");
    } finally {
      await spool.close();
    }
    return;
  }
  if (!root) throw new Error("Usage: tsx scripts/test-backtest-history-windows.ts <private-ntfs-test-parent>");
  const parent = await mkdtemp(join(await realpath(root), "coreza-history-fault-"));
  try {
    const options = { directory: join(parent, "spool"), spoolId: randomUUID(), maxSpoolBytes: 64 * MIB,
      maxRunBytes: 32 * MIB, minFreeBytes: 16 * MIB };
    await mkdir(options.directory);
    const incomplete = newRun();
    const complete = newRun();
    await crashCapture(options, incomplete, false);
    await crashCapture(options, complete, true);
    await expectOpenFailure({ ...options, spoolId: randomUUID() }, "HISTORY_SPOOL_ID_MISMATCH");
    const spool = await SqliteHistorySpool.open(options);
    try {
      for (const [run, state] of [[incomplete, "incomplete"], [complete, "complete"]] as const) {
        const local = await spool.inspectRun(run.runId);
        assert.ok(local.state !== "absent" && local.binding);
        await assert.rejects(spool.recoverInactiveRun(run.runId, AbortSignal.abort()), { name: "AbortError" });
        const recovered = await spool.recoverInactiveRun(run.runId);
        assert.equal(recovered.state, state);
        assert.equal(recovered.sourceEvents, state === "complete" ? 1 : 2);
        assert.equal(recovered.sealedEvents, 1);
        const signal = new AbortController().signal;
        let sequence = 0;
        for (let index = 0; index < recovered.segments; index++) {
          const raw = await spool.readSealedBlock(run.runId, index, signal);
          let offset = 0;
          sequence += readSegment(raw, local.binding, index, sequence, true, (_row, seq, end) => {
            const expected = takeJournalFrame(encodeJournalRow(makeRow(run, seq)), run, seq);
            assert.ok(raw.subarray(offset, end).equals(expected.frame));
            offset = end;
          });
        }
        assert.equal(sequence, 1);
        const proof = { ...local.binding, kind: "archived" as const, segments: recovered.segments, events: sequence };
        await assert.rejects(spool.acknowledge(proof, AbortSignal.abort()), { name: "AbortError" });
        await assert.rejects(spool.acknowledge({ ...proof, generation: randomUUID() }));
        await assert.rejects(spool.acknowledge({ ...proof, events: sequence - 1 }));
        assert.equal(await spool.isRemovalComplete(run.runId), false);
        assert.equal(await spool.acknowledge(proof), true);
        assert.equal(await spool.acknowledge(proof), true);
        assert.equal(await spool.isRemovalComplete(run.runId), true);
      }
    } finally {
      await spool.close();
    }

    const lowDisk = await SqliteHistorySpool.open({ ...options, minFreeBytes: Number.MAX_SAFE_INTEGER });
    try {
      const before = await lowDisk.usage();
      await assert.rejects(lowDisk.checkAdmissionSpace(), expectCode("HISTORY_DISK_LOW"));
      const after = await lowDisk.usage();
      assert.ok(after.allocatedBytes <= before.allocatedBytes);
    } finally {
      await lowDisk.close();
    }
    const hardLink = join(parent, "hard-link");
    await mkdir(hardLink);
    const target = join(parent, "target");
    await writeFile(target, "");
    await link(target, join(hardLink, WINDOWS_HISTORY_DATABASE));
    await expectOpenFailure({ ...options, directory: hardLink }, "HISTORY_SPOOL_UNSAFE_PATH");
    console.log("Windows history crash, ownership, exact-byte recovery and reclamation checks passed.");
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
}

void main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
