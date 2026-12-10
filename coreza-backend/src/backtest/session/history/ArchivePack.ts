import { promisify } from "node:util";
import { gzip, gunzip } from "node:zlib";
import { readSegment, type JournalBinding } from "./JournalFormat";
import { archiveHash } from "./JournalStorage";
import { isElapsedMs, readBacktestElapsedMs } from "./HistoryTiming";

const compress = promisify(gzip);
const decompress = promisify(gunzip);
const MIB = 1024 * 1024;
export const ARCHIVE_BLOCK_BYTES = 4 * MIB;
export const ARCHIVE_BLOCK_ROWS = 512;
export const PACK_RAW_BYTES = 32 * MIB;
const PACK_DATA_BYTES = 12 * MIB;
export const PACK_INDEX_BYTES = 4 * MIB;
export const PACK_BLOCKS = 8;

// Sequence is implicit in index order. Keep UUIDs for the existing time/ID sort.
export type ArchiveSummary = [
  id: string, status: "success" | "failed" | "cancelled", started: string, completed: string,
  barTime: string, barIndex: number, symbol: string, elapsedMs?: number,
];

/** Existing seven-slot V2 index entries remain valid; new entries may append a duration. */
export function isArchiveSummary(row: unknown): row is ArchiveSummary {
  return Array.isArray(row) && (row.length === 7 || (row.length === 8 && isElapsedMs(row[7])))
    && typeof row[0] === "string" && typeof row[2] === "string" && typeof row[4] === "string";
}

export function archiveSummaryForRow(row: Record<string, unknown>): ArchiveSummary {
  const scope = row.scope_snapshot as Record<string, unknown>;
  // Caller must validate the row with readSegment/checkRow first.
  const fields = [row.id, row.status, row.started_at, row.completed_at,
    scope.backtestBarTime, scope.backtestBarIndex, scope.backtestBarSymbol] as ArchiveSummary;
  fields[2] = new Date(fields[2]).toISOString();
  fields[3] = new Date(fields[3]).toISOString();
  fields[4] = new Date(fields[4]).toISOString();
  const elapsedMs = readBacktestElapsedMs(scope);
  if (elapsedMs !== undefined) fields.push(elapsedMs);
  return fields;
}

export type ArchiveRange = {
  offset: number; bytes: number; rawBytes: number; hash: string; rawHash: string; codec: "raw" | "gzip";
};
export type ArchiveBlock = ArchiveRange & { first: number; count: number };
export type ArchiveDirectory = {
  version: 2;
  blocks: ArchiveBlock[];
  index: ArchiveRange;
  startedMin: string; startedMax: string; barMin: string; barMax: string;
};

type Part = { bytes: Buffer; range: Omit<ArchiveRange, "offset"> };
export type ArchiveGzipLevel = 0 | 1 | 3 | 6;
async function encodePart(raw: Buffer, level: ArchiveGzipLevel): Promise<Part> {
  const compressed = level === 0 ? raw : await compress(raw, { level });
  const useGzip = compressed.length < raw.length;
  const bytes = useGzip ? compressed : raw;
  const rawHash = archiveHash(raw);
  return { bytes, range: { bytes: bytes.length, rawBytes: raw.length,
    hash: useGzip ? archiveHash(bytes) : rawHash, rawHash, codec: useGzip ? "gzip" : "raw" } };
}

export async function decodeArchiveRange(stored: Buffer, range: ArchiveRange, maxRaw: number): Promise<Buffer> {
  if ((range.codec !== "raw" && range.codec !== "gzip") || !Number.isSafeInteger(range.rawBytes)
    || range.rawBytes < 1 || range.rawBytes > maxRaw || stored.length !== range.bytes) {
    throw new Error("Invalid backtest archive block");
  }
  const raw = range.codec === "gzip" ? await decompress(stored, { maxOutputLength: range.rawBytes }) : stored;
  if (raw.length !== range.rawBytes || archiveHash(raw) !== range.rawHash) {
    throw new Error("Backtest archive block checksum or length mismatch");
  }
  return raw;
}

export class ArchivePackBuilder {
  private readonly parts: Buffer[] = [];
  private readonly blocks: ArchiveBlock[] = [];
  private readonly summaries: ArchiveSummary[] = [];
  private rawBytes = 0;
  private storedBytes = 0;

  constructor(readonly index: number, readonly first: number, private readonly level: ArchiveGzipLevel = 1) {}

  get count(): number { return this.summaries.length; }
  get blockCount(): number { return this.blocks.length; }

  canAdd(bytes: number): boolean {
    // Reserve room for a raw fallback before encoding the next block.
    return bytes > 0 && this.blockCount < PACK_BLOCKS && this.rawBytes + bytes <= PACK_RAW_BYTES
      && this.storedBytes + bytes <= PACK_DATA_BYTES;
  }

  async append(raw: Buffer, binding: JournalBinding): Promise<void> {
    if (!this.canAdd(raw.length)) throw new Error("Backtest archive pack limit exceeded");
    const first = this.first + this.count;
    const index = this.index + this.blockCount;
    const count = readSegment(raw, binding, index, first, true, row => {
      // readSegment validates the row and its identity before visiting it.
      this.summaries.push(archiveSummaryForRow(row));
    });
    const part = await encodePart(raw, this.level);
    this.blocks.push({ ...part.range, offset: this.storedBytes, first, count });
    this.parts.push(part.bytes);
    this.storedBytes += part.bytes.length;
    this.rawBytes += raw.length;
  }

  async finish() {
    if (!this.count) throw new Error("Cannot publish an empty backtest archive");
    const index = Buffer.from(JSON.stringify(this.summaries));
    if (index.length > PACK_INDEX_BYTES) throw new Error("Backtest archive index exceeds its byte limit");
    const part = await encodePart(index, this.level);
    let startedMin = this.summaries[0][2];
    let startedMax = startedMin;
    let barMin = this.summaries[0][4];
    let barMax = barMin;
    for (const [, , started, , bar] of this.summaries) {
      if (started < startedMin) startedMin = started;
      if (started > startedMax) startedMax = started;
      if (bar < barMin) barMin = bar;
      if (bar > barMax) barMax = bar;
    }
    const directory: ArchiveDirectory = {
      version: 2, blocks: this.blocks, index: { ...part.range, offset: this.storedBytes },
      startedMin, startedMax, barMin, barMax,
    };
    return { directory, rawBytes: this.rawBytes, bytes: Buffer.concat([...this.parts, part.bytes], this.storedBytes + part.bytes.length) };
  }
}

export function locateArchiveRanges(directory: ArchiveDirectory, bytes: number, first: number, count: number): ArchiveDirectory {
  if (directory?.version !== 2 || !Array.isArray(directory.blocks) || !directory.blocks.length
    || directory.blocks.length > PACK_BLOCKS || !Number.isSafeInteger(count) || count < 1) {
    throw new Error("Invalid backtest archive directory");
  }
  let offset = 0;
  let sequence = first;
  let rawBytes = 0;
  for (const block of directory.blocks) {
    if (block.offset !== offset || block.first !== sequence || !Number.isSafeInteger(block.count) || block.count < 1
      || !Number.isSafeInteger(block.bytes) || block.bytes < 1 || !Number.isSafeInteger(block.rawBytes) || block.rawBytes < 1) {
      throw new Error("Invalid backtest archive block offsets");
    }
    offset += block.bytes;
    sequence += block.count;
    rawBytes += block.rawBytes;
  }
  const index = directory.index;
  if (!index || index.offset !== offset || !Number.isSafeInteger(index.bytes) || index.bytes < 1
    || offset + index.bytes !== bytes || sequence !== first + count || rawBytes > PACK_RAW_BYTES) {
    throw new Error("Invalid backtest archive index offsets");
  }
  return directory;
}
