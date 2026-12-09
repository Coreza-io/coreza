import { createError } from "../../../middleware/errorHandler";
import { checkRow, decodeJournalJson, journalObject } from "./JournalFormat";
import { journalDb, type ArchiveEvent, type ArchiveRun, type ArchiveSegment } from "./JournalDatabase";
import { downloadArchiveObject } from "./JournalStorage";

type HistoryOwner = { userId: string; workflowId: string; runId: string };
export type HistoryPage = {
  status?: string;
  ascending?: boolean;
  dateFrom?: string;
  dateTo?: string;
  barSymbol?: string;
  barFrom?: string;
  barTo?: string;
  hideWarmup?: boolean;
  afterTime?: string;
  afterId?: string;
};

async function journalRun({ userId, workflowId, runId }: HistoryOwner, signal?: AbortSignal): Promise<ArchiveRun> {
  const timeout = AbortSignal.timeout(5000);
  const request = signal ? AbortSignal.any([timeout, signal]) : timeout;
  const { data, error } = await journalDb.from("backtest_history_archives").select("*")
    .eq("run_id", runId).eq("workflow_id", workflowId).eq("user_id", userId).abortSignal(request).maybeSingle();
  if (error) throw createError("Backtest history metadata is unavailable", 503);
  if (!data) throw createError("Backtest history was not found", 404);
  return data;
}

export async function journalHistoryStatus(owner: HistoryOwner, executionTerminal: boolean) {
  const run = await journalRun(owner);
  const state = run.discarded_at && run.local_removed ? "cleared"
    : run.discarded_at ? "clearing"
    : run.capture_state === "capturing" ? (executionTerminal ? "incomplete" : "capturing")
    : run.local_missing ? "missing"
    : run.archive_error ? "retrying"
    : run.expected_segments !== null && run.expected_segments > run.archived_segments ? "uploading"
    : run.capture_state === "complete" && run.expected_events === run.archived_events
      && run.expected_segments === run.archived_segments ? "available"
    : run.capture_state === "failed" ? "failed"
    : "incomplete";
  if (state === "cleared") {
    const { data, error } = await journalDb.from("backtest_history_archive_segments").select("segment_index")
      .eq("run_id", run.run_id).eq("generation", run.generation).not("cleanup_after", "is", null)
      .is("cleaned_at", null).limit(1).abortSignal(AbortSignal.timeout(5000));
    if (error) throw createError("Backtest history cleanup status is unavailable", 503);
    if (data?.length) return {
      state: "clearing" as const, captureState: run.capture_state, archivedEvents: 0, expectedEvents: null,
      storageVerifiedAt: null, archivedAt: null,
    };
  }
  return {
    state, captureState: run.capture_state, archivedEvents: run.discarded_at ? 0 : run.archived_events,
    expectedEvents: run.discarded_at ? null : run.expected_events,
    storageVerifiedAt: run.discarded_at ? null : run.storage_verified_at,
    archivedAt: run.discarded_at ? null : run.archived_at,
  };
}

async function verifyWorkflow({ userId, workflowId }: HistoryOwner, signal: AbortSignal): Promise<void> {
  const { data, error } = await journalDb.from("workflows").select("id")
    .eq("id", workflowId).eq("user_id", userId).abortSignal(signal).maybeSingle();
  if (error) throw createError("Backtest workflow is unavailable", 503);
  if (!data) throw createError("Backtest history was not found", 404);
}

function summary(event: ArchiveEvent, run: ArchiveRun) {
  return {
    id: event.id, workflow_id: run.workflow_id, initiated_by: run.user_id, status: event.status,
    execution_id: null, started_at: event.started_at, completed_at: event.completed_at,
    error_message: null, node_count: null, edge_count: null, parent_run_id: run.run_id,
    bar_symbol: event.bar_symbol, bar_time: event.bar_time, bar_index: event.bar_index,
    execution_mode: null, bar_history: null,
  };
}

export async function listJournalHistory(owner: HistoryOwner, options: HistoryPage, signal: AbortSignal) {
  await verifyWorkflow(owner, signal);
  const run = await journalRun(owner, signal);
  if (run.discarded_at) return [];
  const barFilter = Boolean(options.barSymbol || options.barFrom || options.barTo);
  const time = barFilter ? "bar_time" : "started_at";
  const matchesCursor = (id: string, date: string) => {
    if (!options.afterTime || !options.afterId) return true;
    const order = Date.parse(date) - Date.parse(options.afterTime) || id.localeCompare(options.afterId);
    return options.ascending ? order > 0 : order < 0;
  };
  let query = journalDb.from("backtest_history_archive_events").select("*")
    .eq("run_id", run.run_id).eq("generation", run.generation);
  if (options.status && options.status !== "all") query = query.eq("status", options.status);
  if (options.dateFrom) query = query.gte("started_at", options.dateFrom);
  if (options.dateTo) query = query.lt("started_at", options.dateTo);
  if (options.barSymbol) query = query.eq("bar_symbol", options.barSymbol);
  if (options.barFrom) query = query.gte("bar_time", options.barFrom);
  if (options.barTo) query = query.lte("bar_time", options.barTo);
  if (options.hideWarmup) query = query.gte("bar_index", 0);
  if (options.afterTime && options.afterId) {
    const op = options.ascending ? "gt" : "lt";
    query = query.or(`${time}.${op}.${options.afterTime},and(${time}.eq.${options.afterTime},id.${op}.${options.afterId})`);
  }
  const { data, error } = await query.order(time, { ascending: options.ascending })
    .order("id", { ascending: options.ascending }).limit(20).abortSignal(signal);
  if (error) throw createError("Backtest history list is unavailable", 503);
  const rows = (data ?? []).map(event => summary(event, run));
  if (!barFilter) {
    const { data: parent, error: parentError } = await journalDb.from("workflow_runs")
      .select("id,workflow_id,initiated_by,status,execution_id,started_at,completed_at,error_message,node_count,edge_count")
      .eq("id", owner.runId).eq("workflow_id", owner.workflowId).eq("initiated_by", owner.userId)
      .abortSignal(signal).maybeSingle();
    if (parentError) throw createError("Backtest history parent is unavailable", 503);
    if (parent?.started_at && (!options.status || options.status === "all" || parent.status === options.status)
      && (!options.dateFrom || Date.parse(parent.started_at) >= Date.parse(options.dateFrom))
      && (!options.dateTo || Date.parse(parent.started_at) < Date.parse(options.dateTo))
      && matchesCursor(parent.id, parent.started_at)) {
      const merged = [...rows, {
        ...parent, parent_run_id: null, bar_symbol: null, bar_time: null, bar_index: null,
        execution_mode: "backtest", bar_history: true,
      }];
      merged.sort((a, b) => {
        const order = Date.parse(a.started_at) - Date.parse(b.started_at) || a.id.localeCompare(b.id);
        return options.ascending ? order : -order;
      });
      if ((await journalRun(owner, signal)).discarded_at) return [];
      return merged.slice(0, 20);
    }
  }
  if ((await journalRun(owner, signal)).discarded_at) return [];
  return rows;
}

const CACHE_BYTES = 12 * 1024 * 1024;
const CACHE_ENTRIES = 4;
const cache = new Map<string, { data: Buffer; expires: number }>();
const inflight = new Map<string, Promise<Buffer>>();
let cachedBytes = 0;

function evict(key: string): void {
  const entry = cache.get(key);
  if (entry) cachedBytes -= entry.data.length;
  cache.delete(key);
}

export function invalidateJournalReadCache(runId: string): void {
  for (const key of cache.keys()) {
    if (key.split("/")[1] === runId) evict(key);
  }
}

function readSegment(segment: ArchiveSegment): Promise<Buffer> {
  const key = segment.object_key;
  const entry = cache.get(key);
  if (entry && entry.expires > Date.now()) {
    cache.delete(key);
    cache.set(key, entry);
    return Promise.resolve(entry.data);
  }
  evict(key);
  const pending = inflight.get(key);
  if (pending) return pending;
  if (inflight.size >= 2) throw createError("Backtest history is busy. Try again shortly", 503);
  const load = downloadArchiveObject(key, segment.object_bytes, segment.object_hash).then(data => {
    cache.set(key, { data, expires: Date.now() + 60_000 });
    cachedBytes += data.length;
    while (cache.size > CACHE_ENTRIES || cachedBytes > CACHE_BYTES) evict(cache.keys().next().value!);
    return data;
  }).catch(() => {
    throw createError("The archived backtest segment is missing or failed integrity verification", 503);
  }).finally(() => { inflight.delete(key); });
  inflight.set(key, load);
  return load;
}

let activeDetails = 0;

export async function readJournalEvent(owner: HistoryOwner, eventId: string, signal: AbortSignal) {
  if (activeDetails >= 4) throw createError("Backtest history is busy. Try again shortly", 503);
  activeDetails++;
  try {
    return await loadJournalEvent(owner, eventId, signal);
  } finally {
    activeDetails--;
  }
}

async function loadJournalEvent(owner: HistoryOwner, eventId: string, signal: AbortSignal) {
  await verifyWorkflow(owner, signal);
  const run = await journalRun(owner, signal);
  if (run.discarded_at) throw createError("Backtest history was cleared", 404);
  const { data: event, error: eventError } = await journalDb.from("backtest_history_archive_events").select("*")
    .eq("run_id", run.run_id).eq("generation", run.generation).eq("id", eventId).abortSignal(signal).maybeSingle();
  if (eventError) throw createError("Backtest history index is unavailable", 503);
  if (!event) throw createError("Backtest history event was not found", 404);
  const { data: segment, error: segmentError } = await journalDb.from("backtest_history_archive_segments").select("*")
    .eq("run_id", run.run_id).eq("generation", run.generation).eq("segment_index", event.segment_index)
    .eq("published", true).abortSignal(signal).maybeSingle();
  if (segmentError || !segment || event.sequence < segment.first_sequence || event.sequence >= segment.first_sequence + segment.event_count) {
    throw createError("Backtest history segment metadata is unavailable", 503);
  }
  signal.throwIfAborted();
  const raw = await readSegment(segment);
  signal.throwIfAborted();
  let start = 0;
  for (let sequence = segment.first_sequence; sequence < event.sequence; sequence++) {
    const end = raw.indexOf(10, start);
    if (end < 0) throw createError("Backtest history event is missing from its segment", 503);
    start = end + 1;
  }
  const end = raw.indexOf(10, start);
  if (end < 0) throw createError("Backtest history event is missing from its segment", 503);
  const row = decodeJournalJson(raw.subarray(start, end));
  checkRow(row, owner, event.sequence);
  if (!journalObject(row) || row.id !== eventId) throw createError("Backtest history event identity does not match its index", 503);
  await verifyWorkflow(owner, signal);
  const current = await journalRun(owner, signal);
  if (current.discarded_at || current.generation !== run.generation) {
    invalidateJournalReadCache(run.run_id);
    throw createError("Backtest history was cleared", 404);
  }
  return { ...summary(event, run), result: row.result, error_message: row.error_message, nodes: null, edges: null, node_clusters: null };
}
