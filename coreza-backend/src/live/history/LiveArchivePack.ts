import { createHash } from "node:crypto";
import { isDeepStrictEqual, promisify } from "node:util";
import { gzip, gunzip } from "node:zlib";
import { z } from "zod";
import {
  digest, MAX_FRAME, MiB, readLiveRecord, scopeDigest, sequence, sha256, summarize, summary, timestamp,
  type LiveScope, type LiveSummary,
} from "./LiveHistoryCodec";

const compress = promisify(gzip);
const decompress = promisify(gunzip);
const BLOCK = 4 * MiB;
const INDEX = 4 * MiB;
export const DATA = 12 * MiB;
// Budget the raw fallback and worst-case escaped error text in the index before fetching FULL.
export const MAX_ROWS = 1536;
const positive = z.number().int().positive();
const range = z.object({
  codec: z.enum(["raw", "gzip"]), offset: z.number().int().min(0).max(DATA),
  bytes: positive.max(MAX_FRAME), rawBytes: positive.max(MAX_FRAME), hash: digest, rawHash: digest,
}).strict();
const level = z.union([z.literal(0), z.literal(1), z.literal(3), z.literal(6)]);
const directory = z.object({
  format: z.literal("live-pack/v1"), scope: digest, first: sequence, last: sequence, level,
  count: positive.max(MAX_ROWS), coverage: digest, hash: digest, bytes: positive.max(DATA + INDEX),
  blocks: z.array(range.extend({ first: sequence, count: positive.max(512) })).min(1).max(8),
  index: range, startedMin: timestamp, startedMax: timestamp,
  totals: z.object({ success: z.number().int().nonnegative(), failed: z.number().int().nonnegative(),
    cancelled: z.number().int().nonnegative() }).strict(),
}).strict();
export type LiveDirectory = z.infer<typeof directory>;
export type GzipLevel = z.infer<typeof level>;
type Range = z.infer<typeof range>;
export type ReadRange = (offset: number, length: number) => Promise<Buffer>;

export async function encode(raw: Buffer, offset: number, setting: GzipLevel) {
  const encoded = setting ? await compress(raw, { level: setting }) : raw;
  const bytes = encoded.length < raw.length ? encoded : raw;
  const part: Range = { codec: bytes === raw ? "raw" : "gzip", offset, bytes: bytes.length,
    rawBytes: raw.length, hash: sha256(bytes), rawHash: sha256(raw) };
  return { part, bytes };
}

export async function decode(read: ReadRange, part: Range, limit: number) {
  range.strip().parse(part);
  if (part.bytes > limit || part.rawBytes > limit) throw new Error("Live range exceeds budget");
  const bytes = await read(part.offset, part.bytes);
  if (bytes.length !== part.bytes || sha256(bytes) !== part.hash) throw new Error("Invalid live stored range");
  const raw = part.codec === "raw" ? bytes : await decompress(bytes, { maxOutputLength: part.rawBytes });
  if (raw.length !== part.rawBytes || sha256(raw) !== part.rawHash) throw new Error("Invalid live decoded range");
  return raw;
}

// The small directory lives in the catalog, outside the immutable data + index object.
export function readDirectory(scope: LiveScope, json: string): LiveDirectory {
  if (Buffer.byteLength(json) > 16384) throw new Error("Oversized live directory");
  const d = directory.parse(JSON.parse(json));
  let offset = 0;
  let count = 0;
  let raw = 0;
  for (const part of [...d.blocks, d.index]) {
    if (part.offset !== offset || (part.codec === "raw" ? part.bytes !== part.rawBytes :
        !d.level || part.bytes >= part.rawBytes)) throw new Error("Invalid live offsets or codec");
    offset += part.bytes;
  }
  for (const block of d.blocks) {
    if (BigInt(block.first) !== BigInt(d.first) + BigInt(count) ||
        (block.rawBytes > BLOCK && (block.count !== 1 || d.count !== 1))) throw new Error("Invalid live block");
    count += block.count;
    raw += block.rawBytes;
  }
  if (d.scope !== scopeDigest(scope) || count !== d.count || BigInt(d.last) !== BigInt(d.first) + BigInt(count - 1) ||
      raw > DATA || d.index.rawBytes > INDEX || offset !== d.bytes || d.startedMin > d.startedMax ||
      d.totals.success + d.totals.failed + d.totals.cancelled !== count) throw new Error("Invalid live directory");
  return d;
}

function aggregate(rows: LiveSummary[]) {
  const totals = { success: 0, failed: 0, cancelled: 0 };
  let startedMin = rows[0].started_at;
  let startedMax = startedMin;
  for (const row of rows) {
    totals[row.status]++;
    if (row.started_at < startedMin) startedMin = row.started_at;
    if (row.started_at > startedMax) startedMax = row.started_at;
  }
  return { totals, startedMin, startedMax };
}

export async function buildLivePack(scope: LiveScope, first: string, frames: Buffer[], setting: GzipLevel) {
  const base = BigInt(sequence.parse(first));
  level.parse(setting);
  if (!frames.length || frames.length > MAX_ROWS || frames.reduce((sum, f) => sum + f.length, 0) > DATA ||
      (frames.length > 1 && frames.some(f => f.length > BLOCK))) throw new Error("Invalid live pack budget");
  const chunks: Buffer[] = [];
  const blocks: LiveDirectory["blocks"] = [];
  const rows: LiveSummary[] = [];
  const coverage = createHash("sha256");
  let offset = 0;
  while (rows.length < frames.length) {
    const start = rows.length;
    let size = 0;
    while (rows.length < frames.length && rows.length - start < 512) {
      const frame = frames[rows.length];
      if (size && size + frame.length > BLOCK) break;
      const { data, end } = readLiveRecord(scope, String(base + BigInt(rows.length)), frame);
      if (end !== frame.length) throw new Error("Trailing live frame bytes");
      rows.push(summarize(scope, data, blocks.length, rows.length - start));
      coverage.update(frame);
      size += frame.length;
    }
    if (blocks.length === 8) throw new Error("Live block count exceeded");
    const { part, bytes } = await encode(Buffer.concat(frames.slice(start, rows.length), size), offset, setting);
    blocks.push({ ...part, first: rows[start].sequence, count: rows.length - start });
    chunks.push(bytes);
    offset += bytes.length;
  }
  const raw = Buffer.from(JSON.stringify(rows));
  if (raw.length > INDEX) throw new Error("Oversized live index");
  const index = await encode(raw, offset, setting);
  const bytes = Buffer.concat([...chunks, index.bytes]);
  const metadata = readDirectory(scope, JSON.stringify({
    format: "live-pack/v1", scope: scopeDigest(scope), first, last: rows[rows.length - 1].sequence,
    level: setting, count: rows.length, coverage: coverage.digest("hex"), hash: sha256(bytes), bytes: bytes.length,
    blocks, index: index.part, ...aggregate(rows),
  }));
  // Keep the catalog tie-breaker separate from the existing immutable directory format.
  const latestRun = rows.reduce((id, row) =>
    row.started_at === metadata.startedMax && row.id > id ? row.id : id, "");
  return { metadata, bytes, latestRun };
}

export async function readLiveIndex(scope: LiveScope, d: LiveDirectory, read: ReadRange) {
  if (d.scope !== scopeDigest(scope)) throw new Error("Foreign live index");
  const raw = await decode(read, d.index, INDEX);
  const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  if (!Array.isArray(parsed) || parsed.length !== d.count) {
    throw new Error("Invalid live index");
  }
  const rows = parsed.map(row => summary.parse(row));
  const { tenantId, workflowId, reportingActivationId } = scope.source.provenance.activation;
  const seen = new Set<string>();
  let i = 0;
  for (const [block, part] of d.blocks.entries()) {
    for (let record = 0; record < part.count; record++) {
      const row = rows[i++];
      if (row.initiated_by !== tenantId || row.workflow_id !== workflowId || row.execution_id !== reportingActivationId ||
          row.started_at > row.completed_at || seen.has(row.id) || row.block !== block || row.record !== record ||
          BigInt(row.sequence) !== BigInt(part.first) + BigInt(record)) throw new Error("Invalid live locator");
      seen.add(row.id);
    }
  }
  const { totals, startedMin, startedMax } = aggregate(rows);
  if (!isDeepStrictEqual(totals, d.totals) || startedMin !== d.startedMin || startedMax !== d.startedMax) {
    throw new Error("Invalid live aggregates");
  }
  return rows;
}

function* records(scope: LiveScope, d: LiveDirectory, block: number, raw: Buffer): Generator<LiveDetail> {
  const part = d.blocks[block];
  let offset = 0;
  for (let i = 0; i < part.count; i++) {
    const row = readLiveRecord(scope, String(BigInt(part.first) + BigInt(i)), raw, offset);
    offset = row.end;
    yield { ...row, summary: summarize(scope, row.data, block, i) };
  }
  if (offset !== raw.length) throw new Error("Trailing live block bytes");
}

export type LiveDetail = ReturnType<typeof readLiveRecord> & { summary: LiveSummary };

/** The caller supplies locators from the verified index of this authorized pack. */
export async function readLiveDetails<T>(
  scope: LiveScope, d: LiveDirectory, locators: readonly LiveSummary[], read: ReadRange,
  select: (detail: LiveDetail, index: number) => T,
  options?: { signal?: AbortSignal; onBlock?: (stored: number, decoded: number, reused: number) => void },
): Promise<T[]> {
  if (locators.length > MAX_ROWS || d.scope !== scopeDigest(scope)) throw new Error("Invalid live detail request");
  const groups = new Map<number, Map<number, number[]>>();
  for (const [i, input] of locators.entries()) {
    const locator = summary.parse(input);
    const part = d.blocks[locator.block];
    if (!part || locator.record >= part.count ||
        BigInt(locator.sequence) !== BigInt(part.first) + BigInt(locator.record)) {
      throw new Error("Invalid live detail locator");
    }
    let block = groups.get(locator.block);
    if (!block) groups.set(locator.block, block = new Map());
    const matches = block.get(locator.record);
    if (matches) matches.push(i);
    else block.set(locator.record, [i]);
  }

  const results: T[] = [];
  for (const [block, requested] of groups) {
    options?.signal?.throwIfAborted();
    const part = d.blocks[block];
    const raw = await decode(read, part, d.count === 1 ? MAX_FRAME : BLOCK);
    options?.signal?.throwIfAborted();
    let resolved = 0;
    for (const detail of records(scope, d, block, raw)) {
      for (const i of requested.get(detail.summary.record) ?? []) {
        if (!isDeepStrictEqual(detail.summary, locators[i])) throw new Error("Invalid live detail locator");
        results[i] = select(detail, i);
        resolved++;
      }
    }
    options?.onBlock?.(part.bytes, raw.length, resolved - 1);
  }
  options?.signal?.throwIfAborted();
  return results;
}

export async function readLiveDetail(scope: LiveScope, d: LiveDirectory, locator: LiveSummary, read: ReadRange) {
  const [detail] = await readLiveDetails(scope, d, [locator], read, row => row);
  return detail;
}

export async function verifyLivePack(scope: LiveScope, d: LiveDirectory, bytes: Buffer) {
  if (bytes.length !== d.bytes || sha256(bytes) !== d.hash) throw new Error("Live object mismatch");
  const read: ReadRange = async (offset, length) => bytes.subarray(offset, offset + length);
  const index = await readLiveIndex(scope, d, read);
  const coverage = createHash("sha256");
  const verified: { hash: string; bytes: number; event: string; run: string }[] = [];
  let i = 0;
  for (const [block, part] of d.blocks.entries()) {
    const raw = await decode(read, part, d.count === 1 ? MAX_FRAME : BLOCK);
    coverage.update(raw);
    let start = 0;
    for (const row of records(scope, d, block, raw)) {
      verified.push({ hash: sha256(raw.subarray(start, row.end)), bytes: row.end - start,
        event: row.data.event, run: row.data.run });
      start = row.end;
      if (!isDeepStrictEqual(index[i++], row.summary)) throw new Error("Live index mismatch");
    }
  }
  if (i !== d.count || coverage.digest("hex") !== d.coverage) throw new Error("Live coverage mismatch");
  return verified;
}
