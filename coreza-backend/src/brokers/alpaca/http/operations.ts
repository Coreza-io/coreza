import { ALPACA_DEFAULT_BAR_PAGE_SIZE, validateAlpacaMarketData } from "../marketDataContract";
import { normalizeCandles } from "../../../marketData/normalizeCandles";
import { convertToISO8601 } from "../../../utils/dates";
import { BrokerOperation } from "../../types";
import { filterAlpacaRegularHours, fromAlpacaBar, parseAlpacaRawBar } from "../helpers";
import { validateAlpacaCryptoSymbol } from "../cryptoOrderSymbol";
import { parseTimeframe } from "../../../utils/timeframe";
import { isCanonicalUuid } from "../../../live/eventIdentity";
import { decimal } from "../../../portfolio/decimal";

function validateBarsResponse(raw: any, input: any): void {
  if (!raw?.bars || typeof raw.bars !== 'object' || Array.isArray(raw.bars)) {
    const error = new Error('Missing or malformed bars container');
    Object.assign(error, { code: 'INVALID_OUTPUT' });
    throw error;
  }
  if (raw.next_page_token != null && typeof raw.next_page_token !== 'string') {
    throw Object.assign(new Error('Malformed continuation token'), { code: 'INVALID_OUTPUT' });
  }
  for (const value of Object.values(raw.bars)) {
    if ((input.operation === 'get_candle' ? !Array.isArray(value) : Array.isArray(value)) || !value || typeof value !== 'object') {
      const error = new Error('Malformed bars series');
      Object.assign(error, { code: 'INVALID_OUTPUT' });
      throw error;
    }
    try { normalizeCandles(Array.isArray(value) ? value : [value]); }
    catch { throw Object.assign(new Error('Invalid bars in provider response'), { code: 'INVALID_OUTPUT' }); }
  }
}

export const alpacaManagedOrderTypes = ["market", "limit", "stop", "stop_limit", "trailing_stop"] as const;
export const normalizeAlpacaOrderSymbol = (value: unknown) => typeof value === "string" ? value.replace("/", "").toUpperCase() : "";
export const isAlpacaClientOrderId = (value: unknown): value is string => typeof value === "string" && /^[a-zA-Z0-9_.:-]{1,48}$/.test(value);

const alpacaOrderStates = new Set([
  "accepted", "accepted_for_bidding", "pending_new", "new", "partially_filled", "filled",
  "done_for_day", "pending_cancel", "pending_replace", "canceled", "expired", "replaced",
  "stopped", "suspended", "calculated", "held", "rejected",
]);

export function readAlpacaOrder(data: unknown): Record<string, unknown> {
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Alpaca order response unavailable");
  const order = data as Record<string, unknown>;
  if (!isCanonicalUuid(order.id) || typeof order.client_order_id !== "string" ||
      typeof order.status !== "string" || !alpacaOrderStates.has(order.status)) {
    throw new Error("Alpaca order identity or disposition unconfirmed");
  }
  return order;
}

export function validateAlpacaSubmission(data: unknown, _input: unknown, request: unknown) {
  const order = readAlpacaOrder(data);
  if (!request || typeof request !== "object" || Array.isArray(request)) throw new Error("Alpaca order request unavailable");
  const body = request as Record<string, unknown>;
  if (typeof body.client_order_id !== "string" || order.client_order_id !== body.client_order_id ||
      !normalizeAlpacaOrderSymbol(body.symbol) || normalizeAlpacaOrderSymbol(order.symbol) !== normalizeAlpacaOrderSymbol(body.symbol) ||
      order.side !== body.side ||
      (order.type ?? order.order_type) !== body.type || order.time_in_force !== body.time_in_force ||
      (body.extended_hours === true && order.extended_hours !== true)) {
    throw new Error("Alpaca order acknowledgement does not match the submitted intent");
  }
  for (const field of ["qty", "notional", "limit_price", "stop_price", "trail_percent", "trail_price"]) {
    const expected = body[field];
    if (expected === undefined) continue;
    const amount = order[field];
    if (typeof expected !== "string" || (typeof amount !== "string" && typeof amount !== "number") ||
        decimal(amount).compare(expected) !== 0) throw new Error("Alpaca order amounts do not match the submitted intent");
  }
  if (order.status === "rejected") {
    const filled = order.filled_qty;
    if ((typeof filled !== "string" && typeof filled !== "number") || decimal(filled).compare("0") !== 0) {
      throw new Error("Alpaca rejection has unconfirmed fills");
    }
    return "confirmed_rejection" as const;
  }
}

const KNOWN_CRYPTO_QUOTES = ["USD", "USDT", "USDC", "BTC"];
const ALPACA_BAR_ADJUSTMENTS = new Set([
  "raw",
  "split",
  "dividend",
  "spin-off",
  "all",
]);
const getAssetType = (input: any) => input?.assetType ?? input?.asset_type;

function normalizeBarAdjustment(value: unknown): string {
  const adjustment = String(value ?? "raw")
    .split(",")
    .map((token) => token.trim())
    .filter(Boolean);
  const invalidToken = adjustment.find(
    (token) => !ALPACA_BAR_ADJUSTMENTS.has(token),
  );
  if (invalidToken) {
    throw new Error(
      `Invalid Alpaca bar adjustment "${invalidToken}". Expected a comma-separated combination of raw, split, dividend, spin-off, or all.`,
    );
  }
  return adjustment.length > 0 ? adjustment.join(",") : "raw";
}
function toCanonicalCryptoSymbol(symbol: string): string {
  const fallbackSymbol = symbol;
  if (!symbol || typeof symbol !== "string") return fallbackSymbol;

  const upperSymbol = symbol.toUpperCase().replace(/\s+/g, "");
  if (upperSymbol.includes("/")) {
    const [base, quote] = upperSymbol.split("/");
    if (base && quote) return `${base}/${quote}`;
    return fallbackSymbol;
  }

  const quote = KNOWN_CRYPTO_QUOTES.find(
    (q) => upperSymbol.endsWith(q) && upperSymbol.length > q.length,
  );
  if (!quote) return fallbackSymbol;

  return `${upperSymbol.slice(0, -quote.length)}/${quote}`;
}

function normalizeCryptoSymbolsInPayload(payload: any): any {
  if (!payload || typeof payload !== "object") return payload;
  if (Array.isArray(payload)) {
    return payload.map((item) => normalizeCryptoSymbolsInPayload(item));
  }

  return Object.entries(payload).reduce(
    (acc, [key, value]) => {
      if (key === "symbol" && typeof value === "string") {
        acc[key] = toCanonicalCryptoSymbol(value);
        return acc;
      }

      if (key === "symbols" && typeof value === "string") {
        acc[key] = value
          .split(",")
          .map((s) => toCanonicalCryptoSymbol(s))
          .join(",");
        return acc;
      }

      if (key === "symbols" && Array.isArray(value)) {
        acc[key] = value.map((v) =>
          typeof v === "string" ? toCanonicalCryptoSymbol(v) : v,
        );
        return acc;
      }

      acc[key] = normalizeCryptoSymbolsInPayload(value);
      return acc;
    },
    {} as Record<string, any>,
  );
}

export const alpacaOperations: Record<string, BrokerOperation> = {
  get_account: {
    method: "get",
    path: "/v2/account",
  },
  get_positions: {
    method: "get",
    path: "/v2/positions",
    transformResult: (raw: any, input: any) => {
      const result = {
        positions: raw,
      };
      return getAssetType(input) === "crypto"
        ? normalizeCryptoSymbolsInPayload(result)
        : result;
    },
  },
  get_orders: {
    method: "get",
    path: "/v2/orders",
    makeParams: (input: any) => ({
      status: input.status || "all",
      limit: "100",
    }),
    transformResult: (raw: any, input: any) => {
      const result = {
        orders: raw,
      };
      return getAssetType(input) === "crypto"
        ? normalizeCryptoSymbolsInPayload(result)
        : result;
    },
  },
  get_order: {
    method: "get",
    path: (input: any) => {
      if (input.client_order_id != null && input.client_order_id !== "") {
        if (input.order_id || !isAlpacaClientOrderId(input.client_order_id) ||
            (input.environment !== "paper" && input.environment !== "live")) {
          throw new Error("Alpaca client order lookup requires one client order ID and an explicit paper or live environment");
        }
        return "/v2/orders:by_client_order_id";
      }
      if (!input.order_id)
        throw new Error("order_id is required for get_order");
      return `/v2/orders/${encodeURIComponent(String(input.order_id))}`;
    },
    makeParams: input => input.client_order_id ? { client_order_id: input.client_order_id } : {},
    validateResponse: (data, input) => {
      if (input.client_order_id && readAlpacaOrder(data).client_order_id !== input.client_order_id) {
        throw new Error("Alpaca client order lookup returned a different order");
      }
      if (input.order_id && readAlpacaOrder(data).id !== input.order_id) {
        throw new Error("Alpaca order lookup returned a different order");
      }
    },
    transformResult: (raw: any, input: any) =>
      getAssetType(input) === "crypto"
        ? normalizeCryptoSymbolsInPayload(raw)
        : raw,
  },
  cancel_orders: {
    method: "delete",
    path: "/v2/orders",
  },
  cancel_all_orders: {
    method: "delete",
    path: "/v2/orders",
  },
  cancel_order: {
    method: "delete",
    path: (input: any) => {
      if (!input.order_id) {
        throw new Error(
          "order_id is required for cancel_order. Alpaca cancel by client_order_id is not supported directly.",
        );
      }
      return `/v2/orders/${encodeURIComponent(String(input.order_id))}`;
    },
  },
  get_trades: {
    method: "get",
    path: "/v2/account/activities/FILL",
    makeParams: (input: any) => {
      const params: Record<string, any> = {};
      if (input.date) params.date = input.date;
      if (input.page_size) params.page_size = input.page_size;
      if (input.page_token) params.page_token = input.page_token;
      if (input.direction) params.direction = input.direction;
      return params;
    },
    transformResult: (raw: any) => ({
      trades: Array.isArray(raw) ? raw : [],
    }),
  },
  get_candle: {
    supportsCancellation: true,
    method: "get",
    path: (input: any) =>
      getAssetType(input) === "crypto"
        ? "/v1beta3/crypto/us/bars"
        : "/v2/stocks/bars",
    makeParams: (input: any) => {
      input = validateAlpacaMarketData({ ...input, operation: 'get_candle' });
      const params: Record<string, any> = {
        symbols: input.symbol,
        timeframe: input.interval,
        start: input.start,
        sort: input.sort || "asc",
        limit: input.limit,
      };
      if (getAssetType(input) !== "crypto") {
        params.adjustment = normalizeBarAdjustment(input.adjustment);
        if (input.feed) params.feed = input.feed;
        if (input.currency) params.currency = input.currency;
      }
      if (input.end) params.end = input.end;
      if (input.page_token) params.page_token = input.page_token;
      return params;
    },
    validateResponse: (raw, input) => validateBarsResponse(raw, { ...input, operation: 'get_candle' }),
    pagination: {
      enabled: true,
      pageSize: ALPACA_DEFAULT_BAR_PAGE_SIZE,
      tokenField: "next_page_token",
      paramField: "page_token",
      dataField: "bars",
      mergeStrategy: "concat",
    },

    transformResult: (raw: any, input: any) => {
      validateBarsResponse(raw, { ...input, operation: 'get_candle' });
      const barsObj = raw.bars;

      const BarSeries = Object.entries(barsObj).map(
        ([symbol, b]: [string, any]) => {
          const arr = Array.isArray(b) ? b : [b];

          const bars = arr
            .filter(Boolean)
            .map((x: any) => fromAlpacaBar(parseAlpacaRawBar(x)));

          return {
            symbol:
              getAssetType(input) === "crypto"
                ? toCanonicalCryptoSymbol(symbol)
                : symbol,
            interval: input.interval,
            bars,
          };
        },
      );

      return {
        BarSeries: BarSeries,
        next_page_token: raw.next_page_token || null,
        has_more: !!raw.next_page_token,
      };
    },
    finalizeResult: async (output, context) => {
      const { input } = context;
      return input.include_extended_hours === false
        ? filterAlpacaRegularHours(output, parseTimeframe(input.interval).milliseconds, context)
        : output;
    },
  },
  get_latest_bar: {
    supportsCancellation: true,
    method: "get",
    path: (input: any) =>
      getAssetType(input) === "crypto"
        ? "/v1beta3/crypto/us/latest/bars"
        : "/v2/stocks/bars/latest",
    makeParams: (input: any) => {
      input = validateAlpacaMarketData({ ...input, operation: 'get_latest_bar' });
      const params: any = { symbols: input.symbol };
      if (getAssetType(input) !== "crypto") {
        if (input.feed) params.feed = input.feed;
        if (input.currency) params.currency = input.currency;
      }
      return params;
    },
    transformResult: (raw: any, input: any) => {
      validateBarsResponse(raw, { ...input, operation: 'get_latest_bar' });
      const barsObj = raw.bars;

      const BarSeries = Object.entries(barsObj).map(
        ([symbol, b]: [string, any]) => {
          const arr = Array.isArray(b) ? b : [b];

          const bars = arr
            .filter(Boolean)
            .map((x: any) => fromAlpacaBar(parseAlpacaRawBar(x)));

          return {
            symbol:
              getAssetType(input) === "crypto"
                ? toCanonicalCryptoSymbol(symbol)
                : symbol,
            interval: "1Min",
            bars,
          };
        },
      );

      return {
        BarSeries,
      };
    },
  },
  fetch_news: {
    method: "get",
    path: "/v1beta1/news",
    makeParams: (input: any) => {
      const params: any = {};

      if (input.symbols) {
        const symbolArray =
          typeof input.symbols === "string"
            ? input.symbols
                .split(",")
                .map((s: string) => s.trim())
                .filter(Boolean)
            : Array.isArray(input.symbols)
              ? input.symbols
              : [];
        if (symbolArray.length > 0) {
          params.symbols = symbolArray.join(",");
        }
      }

      if (input.start && input.start.trim() !== "") {
        params.start = convertToISO8601(input.start);
      }
      if (input.end && input.end.trim() !== "") {
        params.end = convertToISO8601(input.end);
      }

      if (input.limit && input.limit.toString().trim() !== "") {
        const limitNum = Number(input.limit);
        if (!isNaN(limitNum) && limitNum > 0) {
          params.limit = limitNum;
        }
      }

      if (input.sort && input.sort.trim() !== "") {
        params.sort = input.sort.trim();
      }

      if (input.page_token && input.page_token.trim() !== "") {
        params.page_token = input.page_token.trim();
      }

      if (input.include_content !== undefined && input.include_content !== "") {
        params.include_content =
          input.include_content === "true" || input.include_content === true;
      }

      return params;
    },
    transformResult: (data: any) => ({
      news: data.news || [],
      count: data.news?.length || 0,
      next_page_token: data.next_page_token || null,
    }),
  },
  place_order: {
    method: "post",
    path: "/v2/orders",
    validateResponse: validateAlpacaSubmission,
    makeBody: (input: any) => {
      const {
        symbol,
        qty,
        notional,
        side,
        type,
        time_in_force,
        limit_price,
        stop_price,
        stop_limit_price,
        trail_percent,
        trail_price,
        extended_hours,
      } = input;

      const resolvedSymbol = getAssetType(input) === "crypto"
        ? validateAlpacaCryptoSymbol(input.crypto_base ?? input.symbol)
        : symbol;

      if (!resolvedSymbol)
        throw new Error("Symbol is required for place_order");
      if (!qty && !notional)
        throw new Error("Either qty or notional must be provided");

      const body: any = { symbol: resolvedSymbol, side, type, time_in_force };

      if (type === "limit") {
        if (!limit_price) throw new Error("Limit orders require a limit_price");
        body.limit_price = String(limit_price);
      } else if (type === "stop") {
        if (!stop_price) throw new Error("Stop orders require a stop_price");
        body.stop_price = String(stop_price);
      } else if (type === "stop_limit") {
        if (!stop_price || !stop_limit_price) {
          throw new Error(
            "Stop limit orders require both stop_price and limit_price",
          );
        }
        body.stop_price = String(stop_price);
        body.limit_price = String(stop_limit_price);
      } else if (type === "trailing_stop") {
        if (!trail_percent && !trail_price) {
          throw new Error(
            "Either trail percent or trail price must be provided",
          );
        }
        if (trail_percent) body.trail_percent = String(trail_percent);
        else body.trail_price = String(trail_price);
      }

      if (notional) body.notional = String(notional);
      else body.qty = String(qty);

      if (extended_hours === "true" || extended_hours === true) {
        body.extended_hours = true;
      }

      if (input._idempotencyKey) {
        body.client_order_id = input._idempotencyKey;
      }

      return body;
    },
    transformResult: (raw: any, input: any) =>
      getAssetType(input) === "crypto"
        ? normalizeCryptoSymbolsInPayload(raw)
        : raw,
  },
  close_position: {
    method: "delete",

    path: (input: any) => {
      const resolvedSymbol = getAssetType(input) === "crypto"
        ? validateAlpacaCryptoSymbol(input.crypto_base ?? input.symbol)
        : input.symbol;
      if (!resolvedSymbol) {
        throw new Error("close_position requires input.symbol");
      }

      const normalizedSymbol =
        getAssetType(input) === "crypto"
          ? String(resolvedSymbol).replace("/", "")
          : String(resolvedSymbol);

      return `/v2/positions/${encodeURIComponent(normalizedSymbol)}`;
    },

    makeParams: (input: any) => {
      const hasQty = input.qty !== undefined && input.qty !== null;
      const hasPercentage =
        input.percentage !== undefined && input.percentage !== null;

      if (hasQty && hasPercentage) {
        throw new Error("Provide either qty or percentage, not both");
      }

      if (hasPercentage) {
        const percentage = Number(input.percentage);

        if (
          !Number.isFinite(percentage) ||
          percentage < 0 ||
          percentage > 100
        ) {
          throw new Error("percentage must be between 0 and 100");
        }
      }

      const params: Record<string, string> = {};

      if (hasQty) params.qty = String(input.qty);
      if (hasPercentage) params.percentage = String(input.percentage);

      return params;
    },

    transformResult: (raw: any, input: any) =>
      getAssetType(input) === "crypto"
        ? normalizeCryptoSymbolsInPayload(raw)
        : raw,
  },
};
