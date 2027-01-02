import { NodeResultError, resultFailure, type ResultErrorDetails } from "../contracts/nodeResult";
import type { CredentialVersion } from "../utils/credentialManager";
import { sameMarketSymbol } from "./normalizeCandles";

const MIB = 1024 * 1024;
export const ALPACA_HISTORY_LIMITS = {
  attemptsPerRequest: 5,
  requestMs: 180_000,
  responseBytes: 4 * MIB,
  responseWorkingBytes: 24 * MIB,
  range: { pages: 500, attempts: 1_200, rows: 150_000, bytes: 32 * MIB, ms: 720_000 },
  run: { pages: 2_500, attempts: 5_000, rows: 400_000, bytes: 96 * MIB, ms: 1_800_000 },
  runMemory: 256 * MIB,
  processMemory: 512 * MIB,
  processRuns: 4,
  userRuns: 2,
} as const;

let processMemory = 0;
let processRuns = 0;
const userRuns = new Map<string, number>();

export function usesLocalAlpacaHistory(provider: string): boolean {
  return provider === "alpaca" && process.platform === "win32" &&
    process.env.COREZA_ALPACA_HISTORY_MODE === "windows-single-process-verified";
}

export function alpacaHistoryError(
  code: string,
  reason: string,
  message: string,
  details: Omit<ResultErrorDetails, "code" | "reason" | "provider"> = {},
): NodeResultError {
  return new NodeResultError(resultFailure(message, {
    details: { code, reason, provider: "alpaca", recoverable: false, ...details },
  }));
}

export function historicalBudgetError(scope: string, resource: string, limit: number): NodeResultError {
  return alpacaHistoryError("HISTORICAL_FETCH_BUDGET_EXHAUSTED", `${scope}_${resource.replaceAll(" ", "_")}`,
    `Alpaca historical data exceeded the ${scope} ${resource} budget (${limit}).`,
    { response: { limit } });
}

type Usage = { pages: number; attempts: number; rows: number; bytes: number };
type Resource = keyof Usage;
const emptyUsage = (): Usage => ({ pages: 0, attempts: 0, rows: 0, bytes: 0 });

type Diagnostic = Record<string, string | number | boolean | null>;

export class AlpacaHistoricalRun {
  readonly controller = new AbortController();
  readonly deadline = performance.now() + ALPACA_HISTORY_LIMITS.run.ms;
  readonly timeout = AbortSignal.timeout(ALPACA_HISTORY_LIMITS.run.ms);
  readonly signal: AbortSignal;
  private readonly usage = emptyUsage();
  private memory = 0;
  private closed = false;
  private credentialVersion?: CredentialVersion;

  constructor(readonly userId: string, readonly backtestId: string, parent?: AbortSignal) {
    const active = userRuns.get(userId) ?? 0;
    if (processRuns >= ALPACA_HISTORY_LIMITS.processRuns || active >= ALPACA_HISTORY_LIMITS.userRuns) {
      throw alpacaHistoryError("HISTORICAL_FETCH_BUSY", "active_runs",
        "The local Alpaca historical fetch service is busy.", { recoverable: true });
    }
    this.signal = AbortSignal.any(parent ? [parent, this.controller.signal, this.timeout] : [this.controller.signal, this.timeout]);
    processRuns++;
    userRuns.set(userId, active + 1);
  }

  check(): void {
    if (this.timeout.aborted || performance.now() >= this.deadline) {
      throw alpacaHistoryError("HISTORICAL_FETCH_DEADLINE", "run_deadline", "The Alpaca historical run deadline expired.");
    }
    this.signal.throwIfAborted();
  }

  bindCredential(version: CredentialVersion): void {
    const bound = this.credentialVersion;
    if (bound && (bound.id !== version.id || bound.updatedAt !== version.updatedAt)) {
      throw alpacaHistoryError("BROKER_CREDENTIALS_UNAVAILABLE", "credential_changed",
        "The Alpaca credential changed between historical ranges.");
    }
    this.credentialVersion ??= version;
  }

  charge(resource: Resource, amount: number): void {
    const limit = ALPACA_HISTORY_LIMITS.run[resource];
    if (this.usage[resource] + amount > limit) throw historicalBudgetError("run", resource, limit);
    this.usage[resource] += amount;
  }

  reserve(bytes: number): void {
    if (this.memory + bytes > ALPACA_HISTORY_LIMITS.runMemory) {
      throw historicalBudgetError("run", "memory", ALPACA_HISTORY_LIMITS.runMemory);
    }
    if (processMemory + bytes > ALPACA_HISTORY_LIMITS.processMemory) {
      throw historicalBudgetError("process", "memory", ALPACA_HISTORY_LIMITS.processMemory);
    }
    this.memory += bytes;
    processMemory += bytes;
  }

  release(bytes: number): void {
    this.memory -= bytes;
    processMemory -= bytes;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.release(this.memory);
    processRuns--;
    const active = userRuns.get(this.userId) ?? 0;
    if (active <= 1) userRuns.delete(this.userId);
    else userRuns.set(this.userId, active - 1);
  }
}

export class AlpacaHistoricalRange {
  readonly deadline: number;
  readonly timeout = AbortSignal.timeout(ALPACA_HISTORY_LIMITS.range.ms);
  readonly signal: AbortSignal;
  readonly usage = emptyUsage();
  readonly pageLimit = ALPACA_HISTORY_LIMITS.range.pages;
  private readonly seenTokens = new Set<string>();
  private readonly seenTimestamps = new Set<number>();
  private readonly samples: Diagnostic[] = [];
  private query?: Diagnostic;
  private firstHttpFailure?: Diagnostic;
  private firstRateLimit?: Diagnostic;
  private lastAttempt?: Diagnostic;
  private lastPage?: Diagnostic;
  private nextPage = false;
  private expectedToken: string | undefined;
  private latestTimestamp: number | undefined;
  private noProgress = 0;
  private emptyPages = 0;
  private returnedBars = 0;
  private requestsRecovered = 0;
  private queueMs = 0;
  private retryWaitMs = 0;
  private calendarAttempts = 0;

  constructor(readonly run: AlpacaHistoricalRun, readonly kind: "strategy" | "warmup") {
    this.deadline = Math.min(run.deadline, performance.now() + ALPACA_HISTORY_LIMITS.range.ms);
    this.signal = AbortSignal.any([run.signal, this.timeout]);
  }

  check(): void {
    this.run.check();
    if (this.timeout.aborted || performance.now() >= this.deadline) {
      throw alpacaHistoryError("HISTORICAL_FETCH_DEADLINE", "range_deadline", "The Alpaca historical range deadline expired.");
    }
  }

  charge(resource: Exclude<Resource, "pages">, amount: number): void {
    const limit = ALPACA_HISTORY_LIMITS.range[resource];
    if (this.usage[resource] + amount > limit) throw historicalBudgetError("range", resource, limit);
    this.run.charge(resource, amount);
    this.usage[resource] += amount;
  }

  checkNextPage(token: unknown): void {
    this.check();
    if (token !== this.expectedToken) {
      throw alpacaHistoryError("HISTORICAL_PAGINATION_INVALID", "cursor_mismatch",
        "The Alpaca continuation cursor did not match the previous page.");
    }
    // Reserve the run's page slot once, before admitting any physical attempts for it.
    this.run.charge("pages", 1);
  }

  start(params: Record<string, unknown>): void {
    const safe = (value: unknown) => typeof value === "string" && /^[a-zA-Z0-9+._,:/-]{1,128}$/.test(value) ? value : null;
    this.query = {
      symbol: safe(params.symbols), start: safe(params.start), end: safe(params.end),
      timeframe: safe(params.timeframe), feed: safe(params.feed), adjustment: safe(params.adjustment),
      pageSize: typeof params.limit === "number" ? params.limit : null, autoPaginate: true, pageLimit: this.pageLimit,
    };
    if (typeof params.page_token === "string") {
      this.seenTokens.add(params.page_token);
      this.expectedToken = params.page_token;
      this.nextPage = true;
    }
  }

  attempted(diagnostic: Diagnostic, failed: boolean, waitMs: number): void {
    this.queueMs += waitMs;
    if (diagnostic.requestKind !== "bars") this.calendarAttempts++;
    if (failed) this.firstHttpFailure ??= diagnostic;
    if (diagnostic.status === 429) this.firstRateLimit ??= diagnostic;
    this.lastAttempt = diagnostic;
  }

  recovered(): void {
    this.requestsRecovered++;
  }

  waited(ms: number): void {
    this.retryWaitMs += ms;
  }

  accept(pageData: Record<string, unknown>, token: unknown, params: Record<string, unknown>, assetType: string): void {
    this.check();
    const invalid = (reason: string, message: string) => alpacaHistoryError("HISTORICAL_PAGINATION_INVALID", reason, message);
    if (token != null && (typeof token !== "string" || !token.trim() || token.length > 8_192)) {
      throw invalid("invalid_token", "Alpaca returned an invalid continuation cursor.");
    }
    this.nextPage = token != null;
    if (typeof token === "string" && this.seenTokens.has(token)) {
      throw alpacaHistoryError("HISTORICAL_PAGINATION_STALLED", "repeated_token",
        "Alpaca repeated a historical continuation cursor.");
    }
    const entries = Object.entries(pageData);
    const entry = entries[0];
    if (entries.length > 1 || (entry && !sameMarketSymbol(entry[0], params.symbols, assetType))) {
      throw invalid("symbol_mismatch", "Alpaca returned a different historical series.");
    }

    const rows: unknown[] = Array.isArray(entry?.[1]) ? entry[1] : [];
    this.charge("rows", rows.length);
    // Includes raw rows, timestamp tracking, normalization and range merging copies.
    this.run.reserve(rows.length * 640);
    const start = Date.parse(String(params.start));
    const end = Date.parse(String(params.end));
    let first = Infinity;
    let last = -Infinity;
    let added = 0;
    for (const row of rows) {
      const record = row as Record<string, unknown>;
      const time = typeof record.t === "string" ? Date.parse(record.t) : NaN;
      if (![record.o, record.h, record.l, record.c, record.v].every(value => typeof value === "number" && Number.isFinite(value)) ||
          [record.n, record.vw].some(value => value != null && (typeof value !== "number" || !Number.isFinite(value)))) {
        throw invalid("invalid_bar_values", "Alpaca returned invalid historical bar values.");
      }
      if (!Number.isFinite(time) || time < start || time > end ||
          (record.symbol != null && !sameMarketSymbol(record.symbol, params.symbols, assetType))) {
        throw invalid("bar_outside_range", "Alpaca returned a historical bar outside the requested series or time range.");
      }
      if (time < last || (this.latestTimestamp !== undefined && time < this.latestTimestamp && !this.seenTimestamps.has(time))) {
        throw invalid("out_of_order", "Alpaca returned historical bars out of order.");
      }
      first = Math.min(first, time);
      last = time;
      if (!this.seenTimestamps.has(time)) {
        this.seenTimestamps.add(time);
        added++;
      }
    }
    if (!rows.length) this.emptyPages++;
    if (added) this.noProgress = 0;
    else if (rows.length) this.noProgress++;
    if (this.noProgress >= 3 && token != null) {
      throw alpacaHistoryError("HISTORICAL_PAGINATION_STALLED", "no_timestamp_progress",
        "Alpaca historical pages stopped advancing through the requested series.");
    }

    this.usage.pages++;
    if (typeof token === "string") this.seenTokens.add(token);
    this.expectedToken = typeof token === "string" ? token : undefined;
    if (rows.length) this.latestTimestamp = Math.max(this.latestTimestamp ?? -Infinity, last);
    const sample = {
      page: this.usage.pages, rawRows: rows.length, newRows: added,
      firstTime: rows.length ? first : null, lastTime: rows.length ? last : null,
      hadToken: Boolean(params.page_token), tokenMatchesPrior: true, hasNext: this.nextPage,
    };
    this.lastPage = sample;
    if (this.samples.length < 8 || this.usage.pages === 100) this.samples.push(sample);
  }

  complete(rows: number): void {
    this.returnedBars = rows;
  }

  describe(reason: string): Diagnostic {
    const uniqueRows = this.seenTimestamps.size;
    return {
      ...this.query, kind: this.kind, stopReason: reason, pagesFetched: this.usage.pages,
      attempts: this.usage.attempts, rawRows: this.usage.rows, uniqueRows, duplicateRows: this.usage.rows - uniqueRows,
      receivedBytes: this.usage.bytes, returnedBars: this.returnedBars, hasMore: this.nextPage,
      emptyPages: this.emptyPages, requestsRecovered: this.requestsRecovered, calendarAttempts: this.calendarAttempts,
      queueMs: Math.round(this.queueMs), retryWaitMs: Math.round(this.retryWaitMs),
      host: this.lastAttempt?.host ?? null, endpoint: this.lastAttempt?.endpoint ?? null,
      requestKind: this.lastAttempt?.requestKind ?? null,
    };
  }

  report(reason: string): void {
    console.info("[AlpacaHistory] Range settled", {
      backtestId: this.run.backtestId, ...this.describe(reason),
      firstHttpFailure: this.firstHttpFailure, firstRateLimit: this.firstRateLimit, lastAttempt: this.lastAttempt,
      pageSamples: this.samples, lastPage: this.lastPage,
    });
  }
}
