import { createHash } from "node:crypto";
import { lstat, opendir, realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import { ArchivePackBuilder, decodeArchiveRange, type ArchiveGzipLevel } from "../src/backtest/session/history/ArchivePack";
import { journalUuid, readJournalFile, SEGMENT_NAME } from "../src/backtest/session/history/JournalFormat";
import { privateDirectory, readJournalMetadata, readJournalSeal } from "../src/backtest/session/history/JournalRecovery";
import { MAX_ARCHIVE_BYTES } from "../src/backtest/session/history/JournalStorage";

async function main() {
  const [directoryArg, spoolId] = process.argv.slice(2);
  if (!directoryArg || !journalUuid(spoolId)) throw new Error("Usage: tsx scripts/benchmark-backtest-history-pack.ts <sealed-run-dir> <spool-uuid>");
  const directory = await realpath(directoryArg);
  await privateDirectory(directory);
  const runId = basename(directory);
  if (!journalUuid(runId)) throw new Error("Expected a private UUID-named run directory");
  const { binding, sourceEvents } = await readJournalMetadata(directory, runId, spoolId);
  const seal = await readJournalSeal(directory, binding, sourceEvents);
  let segments = 0;
  for await (const entry of await opendir(directory)) {
    const segment = SEGMENT_NAME.exec(entry.name);
    if (segment?.[2] === "open") throw new Error("Use a private snapshot of an inactive journal as the archive fixture");
    if (entry.isFile() && segment?.[2] === "sealed") segments++;
  }
  if (!segments) throw new Error("No sealed capture segments");
  if (seal && seal.segments !== segments) throw new Error("Fixture coverage does not match its manifest");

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
    const sourceHash = createHash("sha256");
    while (index < segments) {
      const pack = new ArchivePackBuilder(index, sequence, level);
      const firstPath = join(directory, `${index}.sealed`);
      const firstBlock = await readJournalFile(firstPath, MAX_ARCHIVE_BYTES);
      while (index < segments) {
        const path = join(directory, `${index}.sealed`);
        if (!pack.canAdd((await lstat(path)).size)) break;
        const raw = index === pack.index ? firstBlock : await readJournalFile(path, MAX_ARCHIVE_BYTES);
        sourceHash.update(raw);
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
    if (seal && sequence !== seal.events) throw new Error("Fixture event count does not match its manifest");
    process.stdout.write(JSON.stringify({
      level, rows: sequence, segments, packs, rawBytes, storedBytes, indexBytes, encodeMs, detailDecodeMs, verifyMs, peakRssBytes,
      sourceEvents, captureState: seal?.state ?? "incomplete", sourceSha256: sourceHash.digest("hex"),
    }) + "\n");
  }
}

void main().catch(error => {
  process.stderr.write((error instanceof Error ? error.message : "Archive benchmark failed") + "\n");
  process.exitCode = 1;
});
