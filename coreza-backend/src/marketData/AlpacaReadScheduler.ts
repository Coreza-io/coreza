import { createHmac, randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { brotliDecompress, gunzip, inflate } from "node:zlib";
import axios, { AxiosHeaders, type AxiosRequestConfig, type AxiosResponse } from "axios";
import { NodeResultError } from "../contracts/nodeResult";
import { ALPACA_HISTORY_LIMITS as limits, AlpacaHistoricalRange, alpacaHistoryError, historicalBudgetError } from "./AlpacaHistoricalFetch";

const MINUTE = 60_000;
const MAX_PROVIDER_DELAY = 24 * 60 * MINUTE;
const RETRYABLE_STATUS = new Set([502, 503, 504]);
const RETRYABLE_NETWORK = new Set(["ECONNRESET", "ECONNABORTED", "ETIMEDOUT", "EAI_AGAIN", "ERR_NETWORK", "EPIPE"]);
const REFRESH_CREDENTIAL = Symbol("Refresh Alpaca history credential");
const decoders = new Map<string, (body: Buffer, options: { maxOutputLength: number }) => Promise<Buffer>>([
  ["gzip", promisify(gunzip)], ["deflate", promisify(inflate)], ["br", promisify(brotliDecompress)],
]);

type Quota = {
  interval: number; lastStart: number; cooldown: number; active: number;
  remaining?: { count: number; until: number };
};

type Waiter = {
  quota: Quota;
  userId: string;
  deadline: number;
  signal: AbortSignal;
  start: (state: { queueDepth: number; inflight: number }) => Promise<unknown>;
  reject: (reason: unknown) => void;
  detach: () => void;
};

type Authorization = {
  isFresh: () => boolean;
  verify: (signal: AbortSignal) => Promise<void>;
};

const integerHeader = (value: unknown): number | undefined => {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const text = String(value);
  const parsed = Number(text);
  return /^\d{1,16}$/.test(text) && Number.isSafeInteger(parsed) ? parsed : undefined;
};

function responseHeader(response: AxiosResponse | undefined, name: string): unknown {
  const headers = response?.headers;
  if (headers instanceof AxiosHeaders) return headers.get(name);
  if (!headers) return undefined;
  const key = Object.keys(headers).find(candidate => candidate.toLowerCase() === name);
  return key === undefined ? undefined : headers[key];
}

function quotaHeaders(response: AxiosResponse | undefined) {
  const now = Date.now();
  const retry = responseHeader(response, "retry-after");
  const seconds = integerHeader(retry);
  const date = typeof retry === "string" && /^[A-Z][a-z]{2}, .+ GMT$/.test(retry) ? Date.parse(retry) : NaN;
  const retryMs = seconds === undefined ? date - now : seconds * 1000;
  // Alpaca's X-RateLimit-Reset is an absolute Unix timestamp in seconds.
  const resetMs = (integerHeader(responseHeader(response, "x-ratelimit-reset")) ?? NaN) * 1000 - now;
  const validDelay = (ms: number) => Number.isFinite(ms) && ms >= 0 && ms <= MAX_PROVIDER_DELAY ? ms : null;
  const limit = integerHeader(responseHeader(response, "x-ratelimit-limit"));
  const remaining = integerHeader(responseHeader(response, "x-ratelimit-remaining"));
  return {
    retryAfterMs: validDelay(retryMs), resetInMs: validDelay(resetMs),
    rateLimit: limit != null && limit > 0 ? limit : null, rateLimitRemaining: remaining ?? null,
  };
}

function rateExhausted(cooldownMs: number): NodeResultError {
  return alpacaHistoryError("BROKER_RATE_LIMIT_EXHAUSTED", "rate_limit", "Alpaca is rate limited for this historical request.", {
    status: 429, recoverable: true, response: { cooldownMs: Math.max(0, Math.ceil(cooldownMs)) },
  });
}

function requestDeadline(): NodeResultError {
  return alpacaHistoryError("HISTORICAL_FETCH_DEADLINE", "request_deadline", "The Alpaca historical request deadline expired.");
}

async function boundedBody(response: AxiosResponse<unknown>): Promise<Buffer> {
  if (!Buffer.isBuffer(response.data)) {
    throw alpacaHistoryError("HISTORICAL_PAGINATION_INVALID", "response_body", "Alpaca returned an invalid historical response body.");
  }
  if (response.data.length > limits.responseBytes) throw historicalBudgetError("response", "encoded bytes", limits.responseBytes);
  const encoding = responseHeader(response, "content-encoding");
  if (encoding == null || encoding === "identity") return response.data;
  const decode = typeof encoding === "string" ? decoders.get(encoding.toLowerCase()) : undefined;
  if (!decode) {
    throw alpacaHistoryError("HISTORICAL_PAGINATION_INVALID", "response_encoding", "Alpaca returned an unsupported historical response encoding.");
  }
  try {
    return await decode(response.data, { maxOutputLength: limits.responseBytes });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ERR_BUFFER_TOO_LARGE") {
      throw historicalBudgetError("response", "decoded bytes", limits.responseBytes);
    }
    throw alpacaHistoryError("HISTORICAL_PAGINATION_INVALID", "response_encoding", "Alpaca returned a malformed compressed historical response.");
  }
}

class AlpacaReadScheduler {
  private readonly key = randomBytes(32);
  private readonly quotas = new Map<string, Quota>();
  private readonly queue: Waiter[] = [];
  private active = 0;
  private timer?: ReturnType<typeof setTimeout>;

  fingerprint(apiKey: string): string {
    return createHmac("sha256", this.key).update(apiKey.trim()).digest("hex");
  }

  quota(fingerprint: string): Quota {
    const existing = this.quotas.get(fingerprint);
    if (existing) return existing;
    const now = performance.now();
    for (const [key, quota] of this.quotas) {
      if (!quota.active && !this.queue.some(waiter => waiter.quota === quota) &&
          now >= Math.max(quota.cooldown, quota.lastStart + Math.max(MINUTE, quota.interval))) {
        this.quotas.delete(key);
      }
    }
    if (this.quotas.size >= 128) throw this.busy("quota_registry");

    const configured = integerHeader(process.env.COREZA_ALPACA_HISTORY_VERIFIED_RPM);
    if (process.env.COREZA_ALPACA_HISTORY_VERIFIED_RPM !== undefined &&
        (configured === undefined || configured < 1 || configured > 10_000)) {
      throw alpacaHistoryError("HISTORICAL_FETCH_COORDINATION_UNAVAILABLE", "invalid_quota_policy",
        "The local Alpaca historical quota configuration is invalid.");
    }
    const quota = { interval: Math.ceil(MINUTE / (configured ?? 150)), lastStart: -Infinity, cooldown: 0, active: 0 };
    this.quotas.set(fingerprint, quota);
    return quota;
  }

  private busy(reason: string): NodeResultError {
    return alpacaHistoryError("HISTORICAL_FETCH_BUSY", reason, "The local Alpaca historical request queue is full.", { recoverable: true });
  }

  enqueue<T>(
    quota: Quota, userId: string, deadline: number, signal: AbortSignal,
    send: (state: { queueDepth: number; inflight: number }) => Promise<T>,
  ): Promise<T> {
    signal.throwIfAborted();
    if (this.queue.length >= 64 || this.queue.filter(waiter => waiter.userId === userId).length >= 8 ||
        this.queue.filter(waiter => waiter.quota === quota).length >= 16) throw this.busy("request_queue");
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        const index = this.queue.indexOf(waiter);
        if (index >= 0) this.queue.splice(index, 1);
        reject(signal.reason);
        this.dispatch();
      };
      const waiter: Waiter = {
        quota, userId, deadline, signal, reject,
        detach: () => signal.removeEventListener("abort", onAbort),
        start: async state => {
          try { resolve(await send(state)); }
          catch (error) { reject(error); }
        },
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.queue.push(waiter);
      this.dispatch();
    });
  }

  private dispatch(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    let next = Infinity;
    for (let index = 0; index < this.queue.length;) {
      const waiter = this.queue[index];
      const { quota, deadline, signal } = waiter;
      const now = performance.now();
      const readyAt = Math.max(quota.lastStart + quota.interval, quota.cooldown);
      const rejection = signal.aborted ? signal.reason
        : quota.cooldown >= deadline ? rateExhausted(quota.cooldown - now)
        : now >= deadline || readyAt >= deadline ? requestDeadline() : undefined;
      const canSend = this.active < 8 && quota.active < 2;
      if (rejection === undefined && (!canSend || readyAt > now)) {
        next = Math.min(next, canSend ? readyAt : deadline);
        index++;
        continue;
      }
      this.queue.splice(index, 1);
      waiter.detach();
      if (rejection !== undefined) {
        waiter.reject(rejection);
        continue;
      }

      this.active++;
      quota.active++;
      // start() invokes the authorized transport synchronously, without handing out future permits.
      void waiter.start({ queueDepth: this.queue.length, inflight: quota.active }).finally(() => {
        this.active--;
        quota.active--;
        this.dispatch();
      });
    }
    if (Number.isFinite(next)) this.timer = setTimeout(() => this.dispatch(), Math.max(1, Math.ceil(next - performance.now())));
  }
}

let localScheduler: AlpacaReadScheduler | undefined;

function readEndpoint(config: AxiosRequestConfig) {
  const url = new URL(config.url ?? "");
  const bars = url.origin === "https://data.alpaca.markets" &&
    (url.pathname === "/v2/stocks/bars" || url.pathname === "/v1beta3/crypto/us/bars");
  const calendar = (url.origin === "https://api.alpaca.markets" || url.origin === "https://paper-api.alpaca.markets") &&
    url.pathname === "/v2/calendar";
  if (config.method?.toLowerCase() !== "get" || config.data != null || url.username || url.password || url.search || url.hash ||
      (!bars && !calendar)) {
    throw alpacaHistoryError("HISTORICAL_FETCH_COORDINATION_UNAVAILABLE", "read_endpoint", "The Alpaca historical read endpoint is unavailable.");
  }
  return { host: url.hostname, endpoint: url.pathname, bars };
}

export function scheduleAlpacaHistory(
  measured: typeof axios, apiKey: string, authorization: Authorization, range: AlpacaHistoricalRange,
): typeof axios {
  const scheduler = localScheduler ??= new AlpacaReadScheduler();
  const fingerprint = scheduler.fingerprint(apiKey);
  let calendarRequests = 0;

  const request = async (config: AxiosRequestConfig): Promise<AxiosResponse<unknown>> => {
    const { host, endpoint, bars } = readEndpoint(config);
    const requestKind = bars ? "bars" : ++calendarRequests === 1 ? "calendar" : "calendar_fallback";
    const deadline = Math.min(range.deadline, performance.now() + limits.requestMs);
    const signal = AbortSignal.any([range.signal, AbortSignal.timeout(Math.max(1, Math.ceil(deadline - performance.now())))]);
    const page = bars ? range.usage.pages + 1 : null;
    let attempt = 0;
    try {
      while (attempt < limits.attemptsPerRequest) {
        range.check();
        if (signal.aborted || performance.now() >= deadline) throw requestDeadline();
        if (!authorization.isFresh()) await authorization.verify(signal);
        const queuedAt = performance.now();
        // A long retry wait can outlive an idle entry. Use the currently registered state on every admission.
        const quota = scheduler.quota(fingerprint);
        try {
          return await scheduler.enqueue(quota, range.run.userId, deadline, signal, async state => {
            range.check();
            signal.throwIfAborted();
            if (!authorization.isFresh()) throw REFRESH_CREDENTIAL;
            range.run.reserve(limits.responseWorkingBytes);
            try {
              const waitMs = performance.now() - queuedAt;
              const started = performance.now();
              const timeout = Math.min(30_000, Math.floor(deadline - started));
              if (timeout < 1) throw requestDeadline();
              const headers = { ...config.headers, "Accept-Encoding": "gzip, deflate, br" };
              range.charge("attempts", 1);
              attempt++;
              const diagnostics = (response: AxiosResponse | undefined, feedback: ReturnType<typeof quotaHeaders>, failed: boolean) =>
                range.attempted({ operation: "get_candle", requestKind, host, endpoint, page, attempt,
                  hadToken: bars && Boolean(config.params?.page_token), completedPages: range.usage.pages,
                  status: response?.status ?? null, durationMs: Math.round(performance.now() - started),
                  waitMs: Math.round(waitMs), cooldownMs: Math.max(0, Math.ceil(quota.cooldown - performance.now())),
                  ...state, ...feedback }, failed, waitMs);
              const feedbackFor = (response?: AxiosResponse) => {
                const feedback = quotaHeaders(response);
                if (feedback.rateLimit !== null) quota.interval = Math.max(quota.interval, Math.ceil(MINUTE / feedback.rateLimit));
                const providerDelay = Math.max(feedback.retryAfterMs ?? 0, feedback.resetInMs ?? 0);
                const now = performance.now();
                if (feedback.rateLimitRemaining !== null) {
                  const prior = quota.remaining && quota.remaining.until > now ? quota.remaining : undefined;
                  // A concurrent attempt can already have used one of the provider's reported slots.
                  const count = Math.max(0, feedback.rateLimitRemaining - (quota.active - 1));
                  const until = providerDelay
                    ? Math.max(prior?.until ?? 0, now + providerDelay)
                    : prior?.until ?? now + MINUTE;
                  quota.remaining = { count: Math.min(prior?.count ?? count, count), until };
                  if (quota.remaining.count === 0) quota.cooldown = Math.max(quota.cooldown, until);
                }
                if (response?.status === 429) {
                  quota.cooldown = Math.max(quota.cooldown, now + (providerDelay || MINUTE + Math.random() * 1_000));
                }
                return feedback;
              };
              let response: AxiosResponse<unknown>;
              try {
                quota.lastStart = performance.now();
                if (quota.remaining && quota.remaining.until > quota.lastStart && --quota.remaining.count === 0) {
                  quota.cooldown = Math.max(quota.cooldown, quota.remaining.until);
                }
                response = await measured({
                  ...config, headers, timeout, signal, adapter: "http", maxRedirects: 0,
                  maxContentLength: limits.responseBytes, decompress: false, responseType: "arraybuffer", transformResponse: [],
                  validateStatus: status => status >= 200 && status < 300,
                });
              } catch (error) {
                const reply = axios.isAxiosError(error) ? error.response : undefined;
                diagnostics(reply, feedbackFor(reply), true);
                throw error;
              }
              diagnostics(response, feedbackFor(response), false);
              const body = await boundedBody(response);
              range.check();
              signal.throwIfAborted();
              range.charge("bytes", body.length);
              range.run.reserve(body.length * 3);
              let data: unknown;
              try { data = JSON.parse(body.toString("utf8")); }
              catch {
                throw alpacaHistoryError("HISTORICAL_PAGINATION_INVALID", "invalid_json", "Alpaca returned malformed historical JSON.");
              }
              if (attempt > 1) range.recovered();
              return { ...response, data };
            } finally {
              range.run.release(limits.responseWorkingBytes);
            }
          });
        } catch (error) {
          range.check();
          if (error === REFRESH_CREDENTIAL) continue;
          if (error instanceof NodeResultError) throw error;
          if (signal.aborted) throw requestDeadline();
          if (!axios.isAxiosError(error)) throw error;
          const status = error.response?.status;
          if (status === 429) {
            if (attempt >= limits.attemptsPerRequest || quota.cooldown >= deadline) throw rateExhausted(quota.cooldown - performance.now());
            continue;
          }
          if (status === undefined && error.code === "ERR_BAD_RESPONSE" && error.message.startsWith("maxContentLength size of ")) {
            throw historicalBudgetError("response", "encoded bytes", limits.responseBytes);
          }
          if (!bars && (status === 401 || status === 403)) throw error; // Existing calendar host fallback.
          if (status === 401 || status === 403) {
            throw alpacaHistoryError("BROKER_CREDENTIALS_UNAVAILABLE", "provider_authorization",
              "Alpaca did not authorize the historical request.", { status });
          }
          const retryable = status === undefined ? RETRYABLE_NETWORK.has(error.code ?? "") : RETRYABLE_STATUS.has(status);
          if (!retryable || attempt >= limits.attemptsPerRequest) {
            throw alpacaHistoryError("HISTORICAL_FETCH_FAILED", status === 400 && config.params?.page_token ? "cursor_request_rejected" : "provider_request",
              "Alpaca could not complete the historical request.", { status, recoverable: retryable });
          }
          const retryMs = quotaHeaders(error.response).retryAfterMs ?? Math.random() * Math.min(MINUTE, 1_000 * 2 ** (attempt - 1));
          if (performance.now() + retryMs >= deadline) throw requestDeadline();
          const waitStarted = performance.now();
          try { await delay(retryMs, undefined, { signal }); }
          finally { range.waited(performance.now() - waitStarted); }
        }
      }
      throw requestDeadline();
    } catch (error) {
      range.check();
      if (signal.aborted && !(error instanceof NodeResultError)) throw requestDeadline();
      if (error instanceof NodeResultError && error.result.details) {
        const details = error.result.details;
        const prior = details.response;
        details.response = { ...range.describe(details.reason ?? "request_failed"), ...prior, host, endpoint, requestKind, attempt };
      }
      throw error;
    }
  };

  // The existing paginator calls axios(config); the calendar helper calls axios.get(url, config).
  return Object.assign(request, {
    get: (url: string, config: AxiosRequestConfig) => request({ ...config, method: "get", url }),
  }) as typeof axios;
}
