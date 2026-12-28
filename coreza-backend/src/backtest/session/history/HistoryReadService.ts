import { createHmac, timingSafeEqual } from "node:crypto";
import { createError } from "../../../middleware/errorHandler";
import { checkRow, decodeJournalJson, journalObject } from "./JournalFormat";
import { historyBarId } from "./HistorySink";
import { readBacktestElapsedMs } from "./HistoryTiming";
import { journalDb, journalRpc, type ArchiveEvent, type ArchiveRun, type ArchiveSegment } from "./JournalDatabase";
import { archiveReadable, invalidatePackedHistory, listPackedHistory, readPackedEvent, type PackCursor, type RowOrder } from "./PackedHistoryRead";
import { invalidateLocalHistory, listLocalHistory, prepareLocalHistory, probeLocalHistory, readLocalHistoryEvent, type LocalHistoryCoverage } from "./LocalSealedHistory";
import { isHistorySpoolOwner } from "./HistoryArchiveWorker";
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
  scanTime?: string;
  scanIndex?: number;
  scanThrough?: number;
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

function historyExpired(run: ArchiveRun): boolean {
  return Boolean(run.expired_at || (run.expires_at && Date.parse(run.expires_at) <= Date.now()));
}

function localCoverage(run: ArchiveRun, requireUnpublished = true): LocalHistoryCoverage | undefined {
  if (run.format_version !== 2 || run.transport !== "journal" || run.capture_state !== "complete"
    || run.discarded_at || historyExpired(run) || run.local_missing || run.local_removed
    || run.expected_events === null || run.expected_segments === null || run.expected_events !== run.source_events
    || (requireUnpublished && run.expected_events === run.archived_events && run.expected_segments === run.archived_segments)
    || !isHistorySpoolOwner(run.spool_id)) return undefined;
  return { userId: run.user_id, workflowId: run.workflow_id, runId: run.run_id,
    generation: run.generation, spoolId: run.spool_id, events: run.expected_events, segments: run.expected_segments };
}

async function authorizeLocalHistory(coverage: LocalHistoryCoverage, signal: AbortSignal) {
  const { data, error } = await journalDb.from("workflow_runs").select("status,completed_at")
    .eq("id", coverage.runId).eq("workflow_id", coverage.workflowId).eq("initiated_by", coverage.userId)
    .eq("scope_snapshot->>historyJournal", "true").is("scope_snapshot->>backtestParentRunId", null)
    .abortSignal(AbortSignal.any([signal, AbortSignal.timeout(5000)])).maybeSingle();
  if (error) throw createError("Backtest history authorization is unavailable", 503);
  if (!data?.completed_at || !["success", "failed", "cancelled"].includes(data.status)) return false;
  return archiveReadable(coverage, coverage.generation, signal).catch(() => {
    throw createError("Backtest history authorization is unavailable", 503);
  });
}

async function confirmLocalHistory(coverage: LocalHistoryCoverage, signal: AbortSignal) {
  const current = localCoverage(await journalRun(coverage, signal), false);
  if (!current || current.generation !== coverage.generation || current.spoolId !== coverage.spoolId
    || current.events !== coverage.events || current.segments !== coverage.segments
    || !await authorizeLocalHistory(coverage, signal)) {
    invalidateLocalHistory(coverage.runId);
    throw createError("Backtest history was not found", 404);
  }
}

function restartHistory(): never {
  const error = createError("Backtest history moved to a different source. Reload the first page.", 409);
  error.code = "HISTORY_SNAPSHOT_RESTART";
  throw error;
}

export async function journalHistoryStatus(owner: HistoryOwner, executionTerminal: boolean) {
  const run = await journalRun(owner);
  const expired = historyExpired(run);
  const unavailable = expired || Boolean(run.discarded_at);
  const state = expired ? "expired"
    : run.discarded_at && run.local_removed ? "cleared"
    : run.discarded_at ? "clearing"
    : run.capture_state === "capturing" ? (executionTerminal ? "incomplete" : "capturing")
    : run.local_missing ? "missing"
    : run.quota_blocked ? "quota_blocked"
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
      storageVerifiedAt: null, archivedAt: null, storedBytes: 0, rawBytes: 0, archivedObjects: 0, expiresAt: null,
    };
  }
  let local: LocalHistoryCoverage | undefined;
  if (executionTerminal && !unavailable) {
    const candidate = localCoverage(run);
    // Optional local readiness must not hide still-readable remote history.
    const probe = AbortSignal.timeout(5000);
    if (candidate && await authorizeLocalHistory(candidate, probe).catch(() => false)
      && await probeLocalHistory(candidate, probe).catch(() => false)) local = candidate;
  }
  if (unavailable || (run.archived_segments === run.expected_segments && run.archived_events === run.expected_events)) {
    invalidateLocalHistory(owner.runId);
  }
  return {
    ...(run.format_version === 2 ? {
      readSource: local ? "local" as const : "remote" as const,
      readableEvents: local?.events ?? (unavailable ? 0 : run.archived_events),
    } : {}),
    state, captureState: run.capture_state, archivedEvents: unavailable ? 0 : run.archived_events,
    expectedEvents: unavailable ? null : run.source_events ?? run.expected_events,
    storageVerifiedAt: unavailable ? null : run.storage_verified_at,
    archivedAt: unavailable ? null : run.archived_at,
    expiresAt: unavailable ? null : run.expires_at,
    archivedObjects: unavailable ? 0 : run.archived_objects,
    storedBytes: unavailable ? 0 : run.stored_archived_bytes,
    rawBytes: unavailable ? 0 : run.raw_archived_bytes,
  };
}

function scopeArgs(owner: HistoryOwner) {
  return { p_run_id: owner.runId, p_workflow_id: owner.workflowId, p_user_id: owner.userId };
}

function signHistoryCursor(
  payload: string, owner: HistoryOwner, generation: string, options: HistoryPage, kind: "scan" | "snapshot" | "local",
): Buffer {
  const key = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) throw createError("Backtest history continuation is unavailable", 503);
  const { userId, workflowId, runId } = owner;
  const { status, ascending, dateFrom, dateTo, barSymbol, barFrom, barTo, hideWarmup, afterTime, afterId } = options;
  return createHmac("sha256", key).update(JSON.stringify([
    "backtest-history-continuation-v1", kind, userId, workflowId, runId, generation,
    status, ascending, dateFrom, dateTo, barSymbol, barFrom, barTo, hideWarmup,
    kind === "snapshot" ? null : afterTime, kind === "snapshot" ? null : afterId, payload,
  ])).digest();
}

function readHistoryCursor<T>(
  token: string, owner: HistoryOwner, generation: string, options: HistoryPage, kind: "scan" | "snapshot" | "local",
): T {
  if (!/^[\w-]+\.[\w-]{43}$/.test(token)) throw createError("Invalid backtest history continuation", 400);
  const [payload, encodedSignature] = token.split(".");
  const signature = Buffer.from(encodedSignature, "base64url");
  const expected = signHistoryCursor(payload, owner, generation, options, kind);
  if (signature.length !== expected.length || !timingSafeEqual(signature, expected)) {
    throw createError("Invalid or stale backtest history continuation", 400);
  }
  return JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as T;
}

function summary(event: ArchiveEvent, owner: HistoryOwner) {
  return {
    id: event.id, workflow_id: owner.workflowId, initiated_by: owner.userId, status: event.status,
    execution_id: null, started_at: event.started_at, completed_at: event.completed_at,
    error_message: null, node_count: null, edge_count: null, parent_run_id: owner.runId,
    bar_symbol: event.bar_symbol, bar_time: event.bar_time, bar_index: event.bar_index,
    execution_mode: null, bar_history: null,
  };
}

export async function listJournalHistory(
  owner: HistoryOwner, options: HistoryPage & { continuation?: string; snapshot?: string }, signal: AbortSignal, allowLocal = false,
) {
  const run = await journalRun(owner, signal);
  if (run.discarded_at || historyExpired(run)) return { rows: [], unavailable: true };
  if (run.format_version === 2) {
    const localToken = options.snapshot?.startsWith("l.");
    const candidate = allowLocal ? localCoverage(run) : undefined;
    let local: LocalHistoryCoverage | undefined;
    if (candidate && await authorizeLocalHistory(candidate, signal) && prepareLocalHistory(candidate)) local = candidate;
    if (localToken) {
      const signedCoverage = readHistoryCursor<[number, number]>(options.snapshot!.slice(2), owner, run.generation, options, "local");
      if (options.continuation) throw createError("Invalid local backtest history continuation", 400);
      if (!local && !await archiveReadable(owner, run.generation, signal).catch(() => {
        throw createError("Backtest history authorization is unavailable", 503);
      })) return { rows: [], unavailable: true };
      if (!local || signedCoverage[0] !== local.events || signedCoverage[1] !== local.segments) return restartHistory();
    } else if (local && (options.snapshot || options.continuation)) {
      // Authenticate the previous token before asking the client to restart.
      if (options.snapshot) readHistoryCursor<number>(options.snapshot, owner, run.generation, options, "snapshot");
      if (options.continuation) readHistoryCursor<PackCursor>(options.continuation, owner, run.generation, options, "scan");
      return restartHistory();
    }
    if (local) {
      const parent = options.barSymbol || options.barFrom || options.barTo ? [] : await listArchiveParent(owner, options, signal);
      const rows = await listLocalHistory(local, options, parent, signal, check => confirmLocalHistory(local!, check));
      if (rows) {
        const payload = Buffer.from(JSON.stringify([local.events, local.segments])).toString("base64url");
        const last = rows[rows.length - 1];
        const bar = Boolean(options.barSymbol || options.barFrom || options.barTo);
        const next = { ...options, afterTime: last ? (bar ? last.bar_time ?? last.started_at : last.started_at) : options.afterTime,
          afterId: last?.id ?? options.afterId };
        const snapshot = `l.${payload}.${signHistoryCursor(payload, owner, run.generation, next, "local").toString("base64url")}`;
        return { rows, snapshot, readSource: "local" as const, readableEvents: local.events };
      }
      if (rows === null) {
        invalidateLocalHistory(owner.runId);
        if (localToken) return restartHistory();
      }
      if (localToken) throw createError("Local backtest history is busy. Try again shortly", 503);
    }
    const scan = options.continuation
      ? readHistoryCursor<PackCursor>(options.continuation, owner, run.generation, options, "scan") : undefined;
    const through = options.snapshot
      ? readHistoryCursor<number>(options.snapshot, owner, run.generation, options, "snapshot")
      : scan?.through ?? run.archived_segments;
    if (scan && scan.through !== through) throw createError("Mismatched backtest history continuation", 400);
    const parent = scan || options.barSymbol || options.barFrom || options.barTo
      ? [] : await listArchiveParent(owner, options, signal);
    const { more, ...page } = await listPackedHistory(owner, run.generation, run.archived_segments, {
      ...options, scanTime: scan?.time, scanIndex: scan?.index, scanThrough: through,
    }, signal, parent);
    if (page.unavailable) return page;
    const encode = (value: number | PackCursor, kind: "scan" | "snapshot") => {
      const payload = Buffer.from(JSON.stringify(value)).toString("base64url");
      return `${payload}.${signHistoryCursor(payload, owner, run.generation, options, kind).toString("base64url")}`;
    };
    const snapshot = options.snapshot ?? encode(through, "snapshot");
    return { ...page, readSource: "remote" as const, readableEvents: run.archived_events, snapshot, more: more && { token: encode(more, "scan"), nextBound: more.nextBound } };
  }
  if (options.continuation || options.snapshot) throw createError("Invalid backtest history continuation", 400);
  return { rows: await listLegacyHistory(owner, options, signal) };
}

async function listArchiveParent(owner: HistoryOwner, options: HistoryPage, signal: AbortSignal) {
  const rows = await journalRpc<RowOrder[] | null>("list_backtest_archive_parent_v2", {
    ...scopeArgs(owner), p_status: options.status ?? null, p_ascending: options.ascending ?? false,
    p_date_from: options.dateFrom ?? null, p_date_to: options.dateTo ?? null,
    p_after_time: options.afterTime ?? null, p_after_id: options.afterId ?? null,
  }, signal).catch(() => { throw createError("Backtest history list is unavailable", 503); });
  if (rows === null) throw createError("Backtest history was not found", 404);
  return rows;
}

async function listLegacyHistory(owner: HistoryOwner, options: HistoryPage, signal: AbortSignal) {
  const rows = await journalRpc<RowOrder[] | null>("list_backtest_journal_history", {
    ...scopeArgs(owner), p_status: options.status ?? null, p_ascending: options.ascending ?? false,
    p_date_from: options.dateFrom ?? null, p_date_to: options.dateTo ?? null,
    p_bar_symbol: options.barSymbol || null, p_bar_from: options.barFrom ?? null, p_bar_to: options.barTo ?? null,
    p_hide_warmup: options.hideWarmup ?? false, p_after_time: options.afterTime ?? null, p_after_id: options.afterId ?? null,
  }, signal).catch(() => { throw createError("Backtest history list is unavailable", 503); });
  if (rows === null) throw createError("Backtest history was not found", 404);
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
  invalidatePackedHistory(runId);
  invalidateLocalHistory(runId);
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

export async function readJournalEvent(owner: HistoryOwner, eventId: string, signal: AbortSignal, sequence?: number, allowLocal = false) {
  if (activeDetails >= 4) throw createError("Backtest history is busy. Try again shortly", 503);
  activeDetails++;
  try {
    const run = await journalRun(owner, signal);
    if (run.discarded_at || historyExpired(run)) throw createError("Backtest history event was not found", 404);
    if (run.format_version === 2) {
      if (sequence === undefined) throw createError("Archived backtest event details require its sequence", 400);
      if (!Number.isSafeInteger(sequence) || sequence < 0 || eventId !== historyBarId(owner.runId, sequence)) {
        throw createError("Backtest history event was not found", 404);
      }
      const local = allowLocal ? localCoverage(run) : undefined;
      if (local && await authorizeLocalHistory(local, signal)) {
        const event = prepareLocalHistory(local)
          ? await readLocalHistoryEvent(local, eventId, sequence, signal, check => confirmLocalHistory(local, check))
          : undefined;
        if (event) return event;
        if (sequence >= run.archived_events && sequence < local.events) {
          const current = await journalRun(owner, signal);
          if (sequence >= current.archived_events) throw createError("Local backtest history is busy. Try again shortly", 503);
        }
      }
      return await readPackedEvent(owner, run.generation, eventId, sequence, signal);
    }
    return await loadJournalEvent(owner, eventId, signal);
  } finally {
    activeDetails--;
  }
}

async function loadJournalEvent(owner: HistoryOwner, eventId: string, signal: AbortSignal) {
  const location = await journalRpc<{ event: ArchiveEvent; segment: ArchiveSegment } | null>("locate_backtest_journal_event", {
    ...scopeArgs(owner), p_event_id: eventId,
  }, signal).catch(() => { throw createError("Backtest history index is unavailable", 503); });
  if (!location) throw createError("Backtest history event was not found", 404);
  const { event, segment } = location;
  if (event.sequence < segment.first_sequence || event.sequence >= segment.first_sequence + segment.event_count) {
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
  const readable = await journalRpc<boolean>("backtest_journal_is_readable", {
    ...scopeArgs(owner), p_generation: event.generation,
  }, signal).catch(() => { throw createError("Backtest history metadata is unavailable", 503); });
  if (!readable) {
    invalidateJournalReadCache(owner.runId);
    throw createError("Backtest history event was not found", 404);
  }
  return { ...summary(event, owner), elapsed_ms: readBacktestElapsedMs(row.scope_snapshot), result: row.result, error_message: row.error_message, nodes: null, edges: null, node_clusters: null };
}
