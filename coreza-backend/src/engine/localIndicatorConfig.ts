/** Fixed, bounded calculation parameters for isolated incremental execution.
 * Ordinary indicator callers retain their existing parameter resolution. */
export type LocalIndicator = "ema" | "sma" | "rsi" | "atr" | "macd" | "bollinger bands" | "obv" |
  "vwap" | "volume-oscillator" | "adx" | "stochastic" | "ichimoku" | "support-resistance";
export type LocalIndicatorParams = Record<string, number | string>;
export const LOCAL_INDICATOR_PERIOD_LIMIT = 500;

export function localIndicatorType(name: string): LocalIndicator | null {
  switch (name.trim().toLowerCase()) {
    case "ema": return "ema";
    case "sma": return "sma";
    case "rsi": return "rsi";
    case "atr": return "atr";
    case "macd": return "macd";
    case "bb": case "bollinger": case "bollinger bands": return "bollinger bands";
    case "obv": return "obv";
    case "vwap": return "vwap";
    case "volumeoscillator": case "volume-oscillator": return "volume-oscillator";
    case "adx": return "adx";
    case "stoch": case "stochastic": return "stochastic";
    case "ichimoku": case "ichimoku cloud": return "ichimoku";
    case "supportresistance": case "support & resistance": case "support-resistance": return "support-resistance";
    default: return null;
  }
}

function exact(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every(key => Object.prototype.hasOwnProperty.call(value, key));
}

function number(value: unknown): number | null {
  if (typeof value !== "number" && (typeof value !== "string" || !/^\d+(?:\.\d+)?$/.test(value))) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && (!Number.isInteger(n) || Number.isSafeInteger(n)) ? n : null;
}

export function readLocalIndicatorParams(indicator: LocalIndicator, raw: unknown): LocalIndicatorParams | null {
  if (!raw || typeof raw !== "object" || Object.getPrototypeOf(raw) !== Object.prototype) return null;
  const value = raw as Record<string, unknown>;
  const period = (key: string, limit = LOCAL_INDICATOR_PERIOD_LIMIT) => {
    const n = number(value[key]);
    return n !== null && Number.isInteger(n) && n > 0 && n <= limit ? n : null;
  };
  const periods = (keys: readonly string[]) => {
    const result: LocalIndicatorParams = {};
    for (const key of keys) {
      const n = period(key);
      if (n === null) return null;
      result[key] = n;
    }
    return result;
  };
  if (indicator === "ema" || indicator === "sma" || indicator === "rsi") {
    const key = exact(value, ["period"]) ? "period" : exact(value, ["window"]) ? "window" : null;
    return key ? periods([key]) : null;
  }
  if (indicator === "atr") {
    const p = period("period");
    if (p === null) return null;
    if (exact(value, ["period"])) return { period: p };
    return exact(value, ["period", "smoothing"]) && (value.smoothing === "wilders" || value.smoothing === "simple")
      ? { period: p, smoothing: value.smoothing } : null;
  }
  if (indicator === "macd") {
    const keys = ["fastPeriod", "slowPeriod", "signalPeriod"];
    return exact(value, keys) ? periods(keys) : null;
  }
  if (indicator === "bollinger bands") {
    const key = exact(value, ["period", "stdDev"]) ? "stdDev" : exact(value, ["period", "std_dev_multiplier"]) ? "std_dev_multiplier" : null;
    const p = period("period");
    const stdDev = key && number(value[key]);
    return key && p !== null && typeof stdDev === "number" && stdDev > 0 ? { period: p, [key]: stdDev } : null;
  }
  if (indicator === "obv") return exact(value, []) ? {} : null;
  // The existing incremental VWAP only defines a daily reset, not weekly/custom.
  if (indicator === "vwap") return exact(value, []) ? {} :
    exact(value, ["session_type"]) && value.session_type === "daily" ? { session_type: "daily" } : null;
  if (indicator === "volume-oscillator") {
    const short = period("short_period"), long = period("long_period");
    return exact(value, ["short_period", "long_period", "type"]) && short !== null && long !== null && short < long &&
      (value.type === "percentage" || value.type === "absolute") ? { short_period: short, long_period: long, type: value.type } : null;
  }
  if (indicator === "adx") return exact(value, ["period"]) ? periods(["period"]) : null;
  // An extra smoothing parameter is not implemented by the shared incremental updater.
  if (indicator === "stochastic") return exact(value, ["k_period", "d_period"]) ? periods(["k_period", "d_period"]) : null;
  if (indicator === "ichimoku") {
    const keys = ["conversion_period", "base_period", "leading_span_b_period", "displacement"];
    return exact(value, keys) ? periods(keys) : null;
  }
  if (indicator === "support-resistance") {
    const lookback = period("lookback_period"), levels = period("num_levels", 5), sensitivity = number(value.sensitivity);
    if (!exact(value, ["method", "lookback_period", "sensitivity", "num_levels"]) ||
        (value.method !== "pivot" && value.method !== "historical" && value.method !== "swing") ||
        lookback === null || levels === null || sensitivity === null || (value.method === "pivot" && levels > 3)) return null;
    return { method: value.method, lookback_period: lookback, sensitivity, num_levels: levels };
  }
  return null;
}

export function localIndicatorArraySlots(indicator: LocalIndicator, params: LocalIndicatorParams): number {
  switch (indicator) {
    case "sma": return Number(params.period ?? params.window);
    case "atr": return params.smoothing === "simple" ? Number(params.period) : 0;
    case "bollinger bands": return Number(params.period);
    case "stochastic": return 2 * Number(params.k_period) + Number(params.d_period);
    case "ichimoku": return 2 * Math.max(Number(params.conversion_period), Number(params.base_period),
      Number(params.leading_span_b_period)) + 3 * Number(params.displacement);
    case "support-resistance": return 2 * Number(params.lookback_period);
    default: return 0;
  }
}
