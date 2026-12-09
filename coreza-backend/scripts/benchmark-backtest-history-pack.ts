import { lstat, opendir, realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import { ArchivePackBuilder, decodeArchiveRange, type ArchiveGzipLevel } from "../src/backtest/session/history/ArchivePack";
import { journalUuid, readJournalFile } from "../src/backtest/session/history/JournalFormat";
import { privateDirectory, readJournalBinding } from "../src/backtest/session/history/JournalRecovery";
import { MAX_ARCHIVE_BYTES } from "../src/backtest/session/history/JournalStorage";

async function main() {
  const [directoryArg, spoolId] = process.argv.slice(2);
  if (!directoryArg || !journalUuid(spoolId)) throw new Error("Usage: tsx scripts/benchmark-backtest-history-pack.ts <sealed-run-dir> <spool-uuid>");
  const directory = await realpath(directoryArg);
  await privateDirectory(directory);
  const runId = basename(directory);
  if (!journalUuid(runId)) throw new Error("Expected a private UUID-named run directory");
  const binding = await readJournalBinding(directory, runId, spoolId);
  let segments = 0;
  for await (const entry of await opendir(directory)) {
    if (entry.isFile() && /^\d+\.sealed$/.test(entry.name)) segments++;
  }
  if (!segments) throw new Error("No sealed capture segments");

  for (const level of [0, 1, 3, 6] satisfies ArchiveGzipLevel[]) {
    let sequence = 0;
    let index = 0;
    let packs = 0;
    let rawBytes = 0;
    let storedBytes = 0;
    let indexBytes = 0;
    let encodeMs = 0;
    let detailDecodeMs = 0;
    let verifyMs = 0;
    let peakRssBytes = process.memoryUsage().rss;
    while (index < segments) {
      const pack = new ArchivePackBuilder(index, sequence, level);
      const firstPath = join(directory, `${index}.sealed`);
      const firstBlock = await readJournalFile(firstPath, MAX_ARCHIVE_BYTES);
      while (index < segments) {
        const path = join(directory, `${index}.sealed`);
        if (!pack.canAdd((await lstat(path)).size)) break;
        const raw = index === pack.index ? firstBlock : await readJournalFile(path, MAX_ARCHIVE_BYTES);
        const started = performance.now();
        await pack.append(raw, binding);
        encodeMs += performance.now() - started;
        index++;
      }
      let started = performance.now();
      const packed = await pack.finish();
      encodeMs += performance.now() - started;
      const first = packed.directory.blocks[0];
      started = performance.now();
      const decoded = await decodeArchiveRange(packed.bytes.subarray(first.offset, first.offset + first.bytes),
        first, MAX_ARCHIVE_BYTES);
      detailDecodeMs += performance.now() - started;
      if (!decoded.equals(firstBlock)) throw new Error("Archive codec changed serialized capture bytes");
      for (const [offset, range] of packed.directory.blocks.slice(1).entries()) {
        const original = await readJournalFile(join(directory, `${pack.index + offset + 1}.sealed`), MAX_ARCHIVE_BYTES);
        started = performance.now();
        const decoded = await decodeArchiveRange(packed.bytes.subarray(range.offset, range.offset + range.bytes), range, MAX_ARCHIVE_BYTES);
        verifyMs += performance.now() - started;
        if (!decoded.equals(original)) throw new Error("Archive codec changed serialized capture bytes");
      }
      started = performance.now();
      const range = packed.directory.index;
      await decodeArchiveRange(packed.bytes.subarray(range.offset, range.offset + range.bytes), range, MAX_ARCHIVE_BYTES);
      verifyMs += performance.now() - started;
      rawBytes += packed.rawBytes;
      storedBytes += packed.bytes.length;
      indexBytes += packed.directory.index.bytes;
      packs++;
      sequence += pack.count;
      peakRssBytes = Math.max(peakRssBytes, process.memoryUsage().rss);
    }
    process.stdout.write(JSON.stringify({
      level, rows: sequence, segments, packs, rawBytes, storedBytes, indexBytes, encodeMs, detailDecodeMs, verifyMs, peakRssBytes,
    }) + "\n");
  }
}

void main().catch(error => {
  process.stderr.write((error instanceof Error ? error.message : "Archive benchmark failed") + "\n");
  process.exitCode = 1;
});
