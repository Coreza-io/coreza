import { setImmediate as yieldToIO } from "node:timers/promises";
import logger from "../../../utils/logger";
import { createError } from "../../../middleware/errorHandler";
import { archiveSummaryForRow, type ArchiveSummary } from "./ArchivePack";
import { isHistorySpoolOwner, withSealedHistoryRead } from "./HistoryArchiveWorker";
import { historyBarId } from "./HistorySink";
import { readSegment, type JournalBinding } from "./JournalFormat";
import { matchesArchiveIdentity, type ArchiveRunIdentity, type LocalHistorySpool } from "./LocalHistorySpool";
import { canonicalTime, packedHistorySummary, type RowOrder } from "./PackedHistoryRead";
import type { HistoryPage } from "./HistoryReadService";

export type LocalHistoryCoverage = ArchiveRunIdentity & { events: number; segments: number };
type IndexedRow = { fields: ArchiveSummary; sequence: number };
type Block = { first: number; count: number };
type Snapshot = {
  coverage: LocalHistoryCoverage;
  blocks: Block[];
  rows: IndexedRow[];
  startOrder?: IndexedRow[];
  barOrder?: IndexedRow[];
  bytes: number;
  busy: boolean;
  unavailable?: boolean;
  lifetime: AbortController;
  retry?: ReturnType<typeof setTimeout>;
};

const MAX_SUMMARY_BYTES = 32 * 1024 * 1024;
const MAX_EVENTS = 125_000;
const index = new Map<string, Snapshot>();
const compare = (time: 2 | 4) => (a: IndexedRow, b: IndexedRow) =>
  a.fields[time].localeCompare(b.fields[time]) || a.fields[0].localeCompare(b.fields[0]);
const compareStart = compare(2);
const compareBar = compare(4);

export function invalidateLocalHistory(runId: string): void {
  const snapshot = index.get(runId);
  if (snapshot) {
    snapshot.lifetime.abort();
    clearTimeout(snapshot.retry);
  }
  index.delete(runId);
}

function compatible(snapshot: Snapshot | undefined, coverage: LocalHistoryCoverage): snapshot is Snapshot {
  const stored = snapshot?.coverage;
  return !!stored && stored.userId === coverage.userId && stored.workflowId === coverage.workflowId
    && stored.generation === coverage.generation && stored.spoolId === coverage.spoolId
    && stored.events === coverage.events && stored.segments === coverage.segments;
}

async function completeSeal(spool: LocalHistorySpool, coverage: LocalHistoryCoverage): Promise<JournalBinding | undefined> {
  if (spool.canServeLocalRead?.() === false) throw createError("Local backtest history is busy", 503);
  const local = await spool.inspectRun(coverage.runId);
  if (local.state !== "sealed" || local.seal.state !== "complete" || !matchesArchiveIdentity(local.binding, coverage)
      || local.seal.events !== coverage.events || local.seal.sourceEvents !== coverage.events
      || local.seal.segments !== coverage.segments) return undefined;
  return local.binding;
}

/** Keep bounded summary-only indexes in memory. Build in short, resumable turns on demand. */
export function prepareLocalHistory(coverage: LocalHistoryCoverage, activeUntil = performance.now() + 8000): boolean {
  if (!isHistorySpoolOwner(coverage.spoolId) || coverage.events > MAX_EVENTS) return false;
  let snapshot: Snapshot | undefined = index.get(coverage.runId);
  if (!compatible(snapshot, coverage)) {
    invalidateLocalHistory(coverage.runId);
    for (const cached of index.values()) {
      if (!cached.busy && (index.size >= 2 || cached.coverage.userId === coverage.userId)) {
        invalidateLocalHistory(cached.coverage.runId);
      }
    }
    if (index.size >= 2 || [...index.values()].some(cached => cached.coverage.userId === coverage.userId)) return false;
    snapshot = { coverage, blocks: [], rows: [], bytes: 0, busy: false, lifetime: new AbortController() };
    index.set(coverage.runId, snapshot);
  }
  if (snapshot.startOrder) return true;
  if (snapshot.busy || snapshot.unavailable) return false;
  const current = snapshot;
  clearTimeout(current.retry);
  const initialBlocks = current.blocks.length;
  current.busy = true;
  void withSealedHistoryRead(coverage, current.lifetime.signal, async (spool, signal) => {
    const binding = await completeSeal(spool, coverage);
    if (!binding) return;
    const started = performance.now();
    const deadline = started + 2000;
    let readBytes = 0;
    while (current.blocks.length < coverage.segments && readBytes < 64 * 1024 * 1024 && performance.now() < deadline) {
      signal.throwIfAborted();
      if (spool.canServeLocalRead?.() === false) return;
      const blockIndex = current.blocks.length;
      const first = current.rows.length;
      const raw = await spool.readSealedBlock(coverage.runId, blockIndex, signal);
      const blockRows: IndexedRow[] = [];
      let bytes = 0;
      const count = readSegment(raw, binding, blockIndex, first, true, (row, sequence) => {
        const fields = archiveSummaryForRow(row);
        fields[2] = canonicalTime(fields[2]);
        fields[4] = canonicalTime(fields[4]);
        bytes += 192 + fields.reduce<number>((sum, field) => sum + (typeof field === "string" ? field.length * 2 : 0), 0);
        blockRows.push({ fields, sequence });
      });
      if (current.bytes + bytes > MAX_SUMMARY_BYTES || first + count > coverage.events) {
        current.rows.length = 0;
        current.blocks.length = 0;
        current.unavailable = true;
        return;
      }
      current.bytes += bytes;
      readBytes += raw.length;
      current.rows.push(...blockRows);
      current.blocks.push({ first, count });
      await yieldToIO();
    }
    signal.throwIfAborted();
    if (current.blocks.length === coverage.segments) {
      if (current.rows.length !== coverage.events) throw new Error("Local backtest history coverage differs from its seal");
      current.startOrder = [...current.rows].sort(compareStart);
      current.barOrder = [...current.rows].sort(compareBar);
      logger.debug({ indexTurnMs: performance.now() - started, events: current.rows.length,
        blocks: current.blocks.length, summaryBytes: current.bytes }, "Local backtest history index ready");
    }
  }).catch(error => {
    if (current.lifetime.signal.aborted || (error instanceof Error &&
      (["AbortError", "TimeoutError"].includes(error.name) || ("statusCode" in error && error.statusCode === 503)))) return;
    current.rows.length = 0;
    current.blocks.length = 0;
    current.unavailable = true;
    logger.warn("Local backtest history could not be verified. The journal was retained.");
  }).finally(() => {
    current.busy = false;
    if (!current.lifetime.signal.aborted && !current.startOrder && !current.unavailable
        && current.blocks.length > initialBlocks && performance.now() < activeUntil) {
      current.retry = setTimeout(() => prepareLocalHistory(coverage, activeUntil), 50);
      current.retry.unref();
    }
  });
  return false;
}

export async function probeLocalHistory(coverage: LocalHistoryCoverage, request: AbortSignal): Promise<boolean> {
  if (!prepareLocalHistory(coverage)) return false;
  const sealed = await withSealedHistoryRead(coverage, request, async (spool) => Boolean(await completeSeal(spool, coverage)));
  if (sealed === false) invalidateLocalHistory(coverage.runId);
  // A ready index remains readable after transient contention on its owner.
  return sealed !== false;
}

export async function listLocalHistory(
  coverage: LocalHistoryCoverage, options: HistoryPage, parentRows: RowOrder[], request: AbortSignal, confirm: (signal: AbortSignal) => Promise<void>,
) {
  const snapshot = index.get(coverage.runId);
  if (!compatible(snapshot, coverage) || !snapshot.startOrder || !snapshot.barOrder) return undefined;
  return withSealedHistoryRead(coverage, request, async (spool, signal) => {
    if (!await completeSeal(spool, coverage)) return null;
    const bar = Boolean(options.barSymbol || options.barFrom || options.barTo);
    const ordered = (bar ? snapshot.barOrder : snapshot.startOrder)!;
    const dateFrom = options.dateFrom && canonicalTime(options.dateFrom);
    const dateTo = options.dateTo && canonicalTime(options.dateTo);
    const barFrom = options.barFrom && canonicalTime(options.barFrom);
    const barTo = options.barTo && canonicalTime(options.barTo);
    const after = options.afterTime && canonicalTime(options.afterTime);
    const direction = options.ascending ? 1 : -1;
    const matches: ReturnType<typeof packedHistorySummary>[] = [];
    const at = (offset: number) => ordered[options.ascending ? offset : ordered.length - offset - 1];
    let startOffset = 0;
    if (after && options.afterId) {
      const afterId = options.afterId;
      let end = ordered.length;
      while (startOffset < end) {
        const middle = Math.floor((startOffset + end) / 2);
        const { fields } = at(middle);
        const order = (fields[bar ? 4 : 2]).localeCompare(after) || fields[0].localeCompare(afterId);
        if (direction * order <= 0) startOffset = middle + 1;
        else end = middle;
      }
    }
    for (let offset = startOffset; offset < ordered.length && matches.length < 20; offset++) {
      const { fields, sequence } = at(offset);
      const [, status, start, , barTime, barIndex, symbol] = fields;
      const time = bar ? barTime : start;
      if ((options.status && options.status !== "all" && options.status !== status)
        || (options.hideWarmup && barIndex < 0) || (options.barSymbol && options.barSymbol !== symbol)
        || (dateFrom && start < dateFrom) || (dateTo && start >= dateTo)
        || (barFrom && time < barFrom) || (barTo && time > barTo)) continue;
      matches.push(packedHistorySummary(fields, sequence, coverage));
    }
    await confirm(signal);
    signal.throwIfAborted();
    const time = (row: RowOrder) => canonicalTime((bar ? row.bar_time : row.started_at) ?? row.started_at);
    const parent = parentRows.filter(row => row.id === coverage.runId)
      .map(row => ({ ...row, started_at: canonicalTime(row.started_at) }));
    return [...parent, ...matches].sort((a, b) => direction * (time(a).localeCompare(time(b)) || a.id.localeCompare(b.id))).slice(0, 20);
  });
}

export async function readLocalHistoryEvent(coverage: LocalHistoryCoverage, id: string, sequence: number, request: AbortSignal,
  confirm: (signal: AbortSignal) => Promise<void>,
) {
  if (!Number.isSafeInteger(sequence) || sequence < 0 || sequence >= coverage.events || id !== historyBarId(coverage.runId, sequence)) {
    throw createError("Backtest history event was not found", 404);
  }
  const snapshot = index.get(coverage.runId);
  if (!compatible(snapshot, coverage) || !snapshot.startOrder) return undefined;
  const blockIndex = snapshot.blocks.findIndex(({ first, count }) => sequence >= first && sequence < first + count);
  if (blockIndex === -1) throw createError("Invalid local backtest history index", 503);
  return withSealedHistoryRead(coverage, request, async (spool, signal) => {
    const binding = await completeSeal(spool, coverage);
    if (!binding) return undefined;
    if (spool.canServeLocalRead?.() === false) return undefined;
    const raw = await spool.readSealedBlock(coverage.runId, blockIndex, signal);
    const block = snapshot.blocks[blockIndex];
    let detail: Record<string, unknown> | undefined;
    const count = readSegment(raw, binding, blockIndex, block.first, true, (row, index) => {
      if (index === sequence) detail = row;
    });
    if (count !== block.count || !detail || detail.id !== id) throw createError("Invalid local backtest history block", 503);
    await confirm(signal);
    signal.throwIfAborted();
    return { ...packedHistorySummary(archiveSummaryForRow(detail), sequence, coverage),
      result: detail.result, error_message: detail.error_message, nodes: null, edges: null, node_clusters: null };
  });
}
