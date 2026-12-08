import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { v5 as uuidv5 } from "uuid";
import { HistoryFixtureExporter, historyFixtureExportPath } from "../src/backtest/session/history/HistoryFixtureExporter";
import type { BacktestHistoryMetrics } from "../src/backtest/session/BacktestBarHistory";
import { HistoryChunkBuilder, readHistoryEvent } from "../src/backtest/session/history/HistoryChunkBuilder";
import { encodeHistoryChunk, decodeHistoryChunk, historyFormats } from "../src/backtest/session/history/HistoryCodec";

const parent = "550e8400-e29b-41d4-a716-446655440000";
const event = (sequence: number) => ({
  id: uuidv5(`backtest-bar:${sequence}`, parent),
  workflow_id: parent,
  initiated_by: parent,
  status: "success",
  scope_snapshot: { backtestParentRunId: parent, backtestBarSequence: sequence },
  result: { nodeResults: { Test: { status: "success", data: { text: "é\n雪" } } } },
});

function fixture(path: string) {
  const metrics = {
    submittedRows: 0, acknowledgedRows: 0, exportWrittenRows: 0, exportWrittenBytes: 0,
    exportWriteMs: 0, finalDrainMs: 0, exportComplete: false, sampleProcessMemory: jest.fn(),
  } as unknown as BacktestHistoryMetrics;
  const onFailure = jest.fn();
  const writer = new HistoryFixtureExporter(path, parent, metrics, onFailure);
  const append = (sequence: number) => writer.enqueue(() => {
    const row = event(sequence);
    return { row, bytes: writer.measureRowBytes(row) };
  });
  return { writer, metrics, onFailure, append };
}

describe("local history fixture export", () => {
  let directory: string;
  let path: string;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "coreza-history-"));
    path = join(directory, "history.ndjson");
  });
  afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

  test("publishes complete ordered NDJSON only after close and publish", async () => {
    const { writer, metrics, onFailure, append } = fixture(path);
    await append(0);
    await append(1);
    await writer.close();
    await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
    await writer.publish(2);
    await writer.publish(2);
    const lines = (await readFile(path, "utf8")).trimEnd().split("\n").map(line => JSON.parse(line));
    expect(lines).toEqual([event(0), event(1)]);
    const builder = new HistoryChunkBuilder();
    for (const line of lines) builder.append(readHistoryEvent(line));
    const chunk = builder.flush()!;
    for (const format of historyFormats) {
      const restored = await decodeHistoryChunk(await encodeHistoryChunk(chunk, format));
      expect(restored).toEqual(lines);
    }
    expect(metrics.exportWrittenBytes).toBe((await readFile(path)).length);
    expect(metrics.acknowledgedRows).toBe(2);
    expect(metrics.exportComplete).toBe(true);
    expect(onFailure).not.toHaveBeenCalled();
  });

  test("close alone leaves a partial file and refuses further rows", async () => {
    const { writer, append, metrics } = fixture(path);
    await append(0);
    await writer.close();
    await expect(append(1)).rejects.toThrow();
    await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(path + ".partial", "utf8")).toContain(event(0).id);
    expect(metrics.exportComplete).toBe(false);
  });

  test("rejects incomplete export and sequence gaps", async () => {
    const first = fixture(path);
    await first.append(0);
    await first.writer.publish(2);
    expect(first.onFailure).toHaveBeenCalled();
    await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
    const second = fixture(join(directory, "gap.ndjson"));
    await expect(second.append(1)).rejects.toThrow("sequence");
    await second.writer.close();
  });

  test("never overwrites a completed or in-progress fixture", async () => {
    await writeFile(path, "original");
    const first = fixture(path);
    await expect(first.append(0)).rejects.toThrow("already exists");
    await first.writer.close();
    expect(await readFile(path, "utf8")).toBe("original");
    const next = join(directory, "next.ndjson");
    const owner = fixture(next);
    const competing = fixture(next);
    await owner.append(0);
    await expect(competing.append(0)).rejects.toMatchObject({ code: "EEXIST" });
    await competing.writer.close();
    await owner.writer.publish(1);
    expect(JSON.parse(await readFile(next, "utf8"))).toEqual(event(0));
  });

  test("rejects an invalid deterministic event ID", async () => {
    const { writer } = fixture(path);
    const row = { ...event(0), id: parent };
    await expect(writer.enqueue(() => ({ row, bytes: writer.measureRowBytes(row) }))).rejects.toThrow("ID");
    await writer.close();
    await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("rejects an incorrect measured byte count", async () => {
    const { writer } = fixture(path);
    const row = event(0);
    await expect(writer.enqueue(() => ({ row, bytes: 1 }))).rejects.toThrow("byte count");
    await writer.close();
    await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("cancellation before publication retains only the partial fixture", async () => {
    const { writer, append, metrics } = fixture(path);
    await append(0);
    const controller = new AbortController();
    controller.abort();
    await writer.publish(1, controller.signal);
    await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(path + ".partial", "utf8")).toContain(event(0).id);
    expect(metrics.exportComplete).toBe(false);
  });

  test("does not overwrite a file created while exporting", async () => {
    const { writer, append, metrics, onFailure } = fixture(path);
    await append(0);
    await writeFile(path, "existing");
    await writer.publish(1);
    expect(await readFile(path, "utf8")).toBe("existing");
    expect(await readFile(path + ".partial", "utf8")).toContain(event(0).id);
    expect(onFailure).toHaveBeenCalled();
    expect(metrics.exportComplete).toBe(false);
  });

  test("configuration is opt-in and rejected in production", () => {
    const before = { ...process.env };
    try {
      delete process.env.BACKTEST_HISTORY_EXPORT_ENABLED;
      expect(historyFixtureExportPath()).toBeUndefined();
      process.env.BACKTEST_HISTORY_EXPORT_ENABLED = "true";
      process.env.BACKTEST_HISTORY_EXPORT_PATH = path;
      process.env.NODE_ENV = "test";
      expect(historyFixtureExportPath()).toBe(path);
      process.env.NODE_ENV = "production";
      expect(() => historyFixtureExportPath()).toThrow("non-production");
    } finally {
      for (const key of ["BACKTEST_HISTORY_EXPORT_ENABLED", "BACKTEST_HISTORY_EXPORT_PATH", "NODE_ENV"]) {
        if (before[key] === undefined) delete process.env[key];
        else process.env[key] = before[key];
      }
    }
  });
});
