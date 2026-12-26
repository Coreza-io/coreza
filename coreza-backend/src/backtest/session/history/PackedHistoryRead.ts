import { createError } from "../../../middleware/errorHandler";
import { decodeArchiveRange, locateArchiveRanges, isArchiveSummary, PACK_INDEX_BYTES, type ArchiveDirectory, type ArchiveRange, type ArchiveSummary } from "./ArchivePack";
import { historyBarId, MAX_HISTORY_ROW_BYTES } from "./HistorySink";
import { readBacktestElapsedMs } from "./HistoryTiming";
import type { HistoryPage } from "./HistoryReadService";
import { journalRpc } from "./JournalDatabase";
import { checkRow, decodeJournalJson, journalObject, MAX_METADATA_BYTES, type RunBinding } from "./JournalFormat";
import { downloadArchiveRange } from "./JournalStorage";

type PackHeader = {
  segment_index: number; first_sequence: number; event_count: number; object_bytes: number; object_key: string;
  directory: ArchiveDirectory; bound: string;
};
export type PackCursor = { time: string; index: number; through: number; nextBound: string };
export type RowOrder = { id: string; started_at: string; bar_time: string | null };

const cache = new Map<string, { bytes: Buffer; expires: number; owner: string }>();
type RangeFlight = { controller: AbortController; request: Promise<Buffer>; waiters: number };
const inflight = new Map<string, RangeFlight>();
let cachedBytes = 0;
let activePages = 0;

function evict(key: string) {
  const entry = cache.get(key);
  if (entry) cachedBytes -= entry.bytes.length;
  cache.delete(key);
}

export function invalidatePackedHistory(runId: string) {
  for (const key of cache.keys()) if (key.split("/")[1] === runId) evict(key);
  for (const [key, flight] of inflight) if (key.split("/")[1] === runId) flight.controller.abort();
}

async function awaitRange(flight: RangeFlight, signal: AbortSignal): Promise<Buffer> {
  signal.throwIfAborted();
  flight.waiters++;
  let cancel!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
  });
  try {
    return await Promise.race([flight.request, aborted]);
  } finally {
    signal.removeEventListener("abort", cancel);
    if (--flight.waiters === 0) flight.controller.abort();
  }
}

async function readRange(pack: PackHeader, range: ArchiveRange, maxRaw: number, signal: AbortSignal): Promise<Buffer> {
  signal.throwIfAborted();
  const owner = pack.object_key.split("/")[0];
  const key = `${pack.object_key}:${range.offset}:${range.hash}`;
  const entry = cache.get(key);
  if (entry && entry.expires > Date.now()) {
    cache.delete(key);
    cache.set(key, entry);
    return entry.bytes;
  }
  evict(key);
  const pending = inflight.get(key);
  if (pending) {
    if (!pending.controller.signal.aborted) return awaitRange(pending, signal);
    await pending.request.catch(() => {});
    return readRange(pack, range, maxRaw, signal);
  }
  if (inflight.size >= 4) throw createError("Backtest archive is busy", 503);
  const controller = new AbortController();
  const request = downloadArchiveRange(pack.object_key, range.offset, range.bytes, pack.object_bytes, range.hash, controller.signal)
    .then(stored => decodeArchiveRange(stored, range, maxRaw)).then(bytes => {
      controller.signal.throwIfAborted();
      // Keep at most two decoded ranges per tenant and a bounded shared cache.
      const tenantEntries = [...cache].filter(([, entry]) => entry.owner === owner);
      for (const [old] of tenantEntries.slice(0, Math.max(0, tenantEntries.length - 1))) evict(old);
      cache.set(key, { bytes, owner, expires: Date.now() + 60_000 });
      cachedBytes += bytes.length;
      while (cache.size > 8 || cachedBytes > 16 * 1024 * 1024) evict(cache.keys().next().value!);
      return bytes;
    }).catch(() => {
      throw createError("Backtest archive range is unavailable or failed verification", 503);
    }).finally(() => { inflight.delete(key); });
  const flight = { controller, request, waiters: 0 };
  inflight.set(key, flight);
  return awaitRange(flight, signal);
}

function scopeArgs(owner: RunBinding) {
  return { p_run_id: owner.runId, p_workflow_id: owner.workflowId, p_user_id: owner.userId };
}

export async function archiveReadable(owner: RunBinding, generation: string, signal: AbortSignal) {
  const readable = await journalRpc<boolean>("backtest_journal_is_readable", {
    ...scopeArgs(owner), p_generation: generation,
  }, signal);
  if (!readable) invalidatePackedHistory(owner.runId);
  return readable;
}

export function packedHistorySummary(row: ArchiveSummary, sequence: number, owner: RunBinding) {
  const [id, status, started_at, completed_at, bar_time, bar_index, bar_symbol, elapsed_ms] = row;
  return { id, status, started_at: canonicalTime(started_at), completed_at: canonicalTime(completed_at),
    bar_time: canonicalTime(bar_time), bar_index, bar_symbol, archive_sequence: sequence, elapsed_ms,
    workflow_id: owner.workflowId, initiated_by: owner.userId, parent_run_id: owner.runId,
    execution_id: null, error_message: null, node_count: null, edge_count: null, execution_mode: null, bar_history: null };
}

export function canonicalTime(time: string): string {
  // Preserve microseconds in PostgreSQL timestamps and put all keys in UTC before comparing.
  const fraction = /\.(\d+)/.exec(time)?.[1] ?? "";
  return new Date(time).toISOString().slice(0, 23) + fraction.padEnd(6, "0").slice(3, 6) + "Z";
}

export async function listPackedHistory(
  owner: RunBinding, generation: string, archivedSegments: number, options: HistoryPage, signal: AbortSignal, parentRows: RowOrder[],
) {
  if (activePages >= 2) throw createError("Backtest archive is busy", 503);
  activePages++;
  try {
    const bar = Boolean(options.barSymbol || options.barFrom || options.barTo);
    const dateFrom = options.dateFrom && canonicalTime(options.dateFrom);
    const dateTo = options.dateTo && canonicalTime(options.dateTo);
    const barFrom = options.barFrom && canonicalTime(options.barFrom);
    const barTo = options.barTo && canonicalTime(options.barTo);
    const after = options.afterTime && canonicalTime(options.afterTime);
    const through = Math.min(archivedSegments, options.scanThrough ?? archivedSegments);
    const packs = await journalRpc<PackHeader[] | null>("page_backtest_history_packs", {
      ...scopeArgs(owner), p_bar: bar, p_ascending: options.ascending ?? false,
      p_from: (bar ? options.barFrom : options.dateFrom) ?? null, p_to: (bar ? options.barTo : options.dateTo) ?? null,
      p_after: options.afterTime ?? null, p_cursor_time: options.scanTime ?? null, p_cursor_index: options.scanIndex ?? null, p_through: through,
    }, signal);
    if (!packs) throw createError("Backtest history was not found", 404);
    const key = (row: RowOrder) => canonicalTime((bar ? row.bar_time : row.started_at) ?? row.started_at);
    const rows = parentRows.map(row => ({ ...row, started_at: canonicalTime(row.started_at) })).slice(0, 20);
    const ordered = rows.map(row => ({ row, time: key(row) }));
    let scanned = 0;
    let decodedBytes = 0;
    let settled = false;
    const scanStartedAt = performance.now();
    for (; scanned < Math.min(8, packs.length); scanned++) {
      const pack = packs[scanned];
      if (ordered.length === 20) {
        const bound = canonicalTime(pack.bound);
        const last = ordered[19].time;
        if (options.ascending ? bound > last : bound < last) {
          settled = true;
          break;
        }
      }
      const directory = locateArchiveRanges(pack.directory, pack.object_bytes, pack.first_sequence, pack.event_count);
      if (scanned && (decodedBytes + directory.index.rawBytes > 2 * PACK_INDEX_BYTES
        || performance.now() - scanStartedAt >= 2500)) break;
      decodedBytes += directory.index.rawBytes;
      const index = decodeJournalJson(await readRange(pack, directory.index, PACK_INDEX_BYTES, signal));
      if (!Array.isArray(index) || index.length !== pack.event_count) throw new Error("Invalid backtest archive index");
      for (let offset = 0; offset < index.length; offset++) {
        const row: unknown = index[offset];
        if (!isArchiveSummary(row)) throw new Error("Invalid backtest archive index row");
        const [id, status, started, , timestamp, barIndex, symbol] = row;
        if ((options.status && options.status !== "all" && status !== options.status)
          || (options.hideWarmup && barIndex < 0) || (options.barSymbol && symbol !== options.barSymbol)) continue;
        const start = canonicalTime(started);
        const barTime = canonicalTime(timestamp);
        if ((dateFrom && start < dateFrom) || (dateTo && start >= dateTo)
          || (barFrom && barTime < barFrom) || (barTo && barTime > barTo)) continue;
        const time = bar ? barTime : start;
        if (after && options.afterId) {
          const order = time === after ? id.localeCompare(options.afterId) : time < after ? -1 : 1;
          if (options.ascending ? order <= 0 : order >= 0) continue;
        }
        const position = ordered.findIndex(entry => {
          const order = time === entry.time ? id.localeCompare(entry.row.id) : time < entry.time ? -1 : 1;
          return options.ascending ? order < 0 : order > 0;
        });
        if (position === -1 && ordered.length === 20) continue;
        const candidate = { row: packedHistorySummary(row, pack.first_sequence + offset, owner), time };
        if (position === -1) ordered.push(candidate);
        else ordered.splice(position, 0, candidate);
        if (ordered.length > 20) ordered.pop();
      }
    }
    const lastPack = packs[scanned - 1];
    const nextPack = packs[scanned];
    const more: PackCursor | undefined = !settled && lastPack && nextPack
      ? { time: lastPack.bound, index: lastPack.segment_index, through, nextBound: nextPack.bound }
      : undefined;
    if (!await archiveReadable(owner, generation, signal)) return { rows: [], unavailable: true };
    return { rows: ordered.map(candidate => candidate.row), more };
  } catch (error) {
    if (!signal.aborted && !await archiveReadable(owner, generation, signal)) return { rows: [], unavailable: true };
    throw error;
  } finally {
    activePages--;
  }
}

export async function readPackedEvent(owner: RunBinding, generation: string, id: string, sequence: number, signal: AbortSignal) {
  if (!Number.isSafeInteger(sequence) || sequence < 0 || id !== historyBarId(owner.runId, sequence)) {
    throw createError("Backtest history event was not found", 404);
  }
  const pack = await journalRpc<PackHeader | null>("locate_backtest_history_pack", {
    ...scopeArgs(owner), p_sequence: sequence,
  }, signal);
  if (!pack) throw createError("Backtest history event was not found", 404);
  const directory = locateArchiveRanges(pack.directory, pack.object_bytes, pack.first_sequence, pack.event_count);
  const block = directory.blocks.find(block => sequence >= block.first && sequence < block.first + block.count);
  if (!block) throw new Error("Missing backtest history block");
  const raw = await readRange(pack, block, MAX_HISTORY_ROW_BYTES + MAX_METADATA_BYTES, signal);
  let start = 0;
  for (let index = block.first; index < sequence; index++) {
    const end = raw.indexOf(10, start);
    if (end < 0) throw new Error("Missing backtest history event");
    start = end + 1;
  }
  const end = raw.indexOf(10, start);
  if (end < 0) throw new Error("Missing backtest history event");
  const row = decodeJournalJson(raw.subarray(start, end));
  checkRow(row, owner, sequence);
  if (!journalObject(row) || !journalObject(row.scope_snapshot)) throw new Error("Invalid backtest history event");
  const fields = row.scope_snapshot;
  if (!await archiveReadable(owner, generation, signal)) throw createError("Backtest history was not found", 404);
  return {
    ...packedHistorySummary([id, row.status, row.started_at, row.completed_at, fields.backtestBarTime,
      fields.backtestBarIndex, fields.backtestBarSymbol] as ArchiveSummary, sequence, owner),
    elapsed_ms: readBacktestElapsedMs(fields),
    result: row.result, error_message: row.error_message, nodes: null, edges: null, node_clusters: null,
  };
}
