import BigNumber from "bignumber.js";
import { OrderSubmissionUnknownError, type BrokerOperationExecuteContext } from "../types";
import { decimal } from "../../portfolio/decimal";
import { getBinanceTimestamp } from "../../utils/binanceTimeSync";
import { signHmacSha256 } from "../../utils/crypto";

const Amount = BigNumber.clone({ DECIMAL_PLACES: 72, ROUNDING_MODE: BigNumber.ROUND_DOWN });
const present = (value: unknown) => value !== undefined && value !== null && value !== "";
const positive = (value: unknown, label: string) => {
  const amount = new Amount(decimal(typeof value === "number" ? value : String(value).trim()).toString());
  if (!amount.isFinite() || amount.lte(0)) throw new Error(`${label} must be positive`);
  return amount;
};
const gcd = (a: bigint, b: bigint): bigint => {
  while (b !== 0n) [a, b] = [b, a % b];
  return a;
};

function filterQuantity(value: unknown): BigNumber {
  try {
    if (typeof value === "string" || typeof value === "number") {
      const amount = new Amount(decimal(value).toString());
      if (amount.gte(0)) return amount;
    }
  } catch { /* Use a stable diagnostic for invalid broker metadata. */ }
  throw new Error("Invalid Binance quantity rules");
}

async function readBinanceSpotCloseSnapshot({ input, creds, baseUrl, headers, request, requestForRole }: BrokerOperationExecuteContext,
  signal?: AbortSignal) {
  const market = input.marketType ?? input.asset_type ?? input.assetType;
  if (market !== undefined && market !== "spot" && market !== "crypto") throw new Error("Close Position supports Binance Spot only");
  const symbol = typeof input.symbol === "string" ? input.symbol.trim().toUpperCase() : "";
  if (!/^[A-Z0-9]+$/.test(symbol)) throw new Error("Close Position requires a Binance pair such as ETHUSDT");
  const hasQty = present(input.qty), hasPercentage = present(input.percentage);
  if (hasQty && hasPercentage) throw new Error("Provide either quantity or percentage, not both");
  const requested = hasQty ? positive(input.qty, "Quantity") : undefined;
  const percentage = hasPercentage ? positive(input.percentage, "Percentage") : new Amount(100);
  if (percentage.gt(100)) throw new Error("Percentage must be greater than 0 and at most 100");
  const environment = input.environment === "live" ? "live" : "testnet";
  const signed = (params: Record<string, unknown>) => signHmacSha256(params, creds.secret_key);
  const timestamp = () => getBinanceTimestamp(environment, "spot");
  const { data: exchange } = await (requestForRole?.("instrument_metadata") ?? request)
    .get(`${baseUrl}/api/v3/exchangeInfo`, { params: { symbol }, timeout: 15000, ...(signal && { signal }) });
  const symbols: unknown = exchange?.symbols;
  const instrument = Array.isArray(symbols) ? symbols.find(item => item?.symbol === symbol) : undefined;
  if (!instrument || instrument.status !== "TRADING" || instrument.isSpotTradingAllowed === false ||
      !Array.isArray(instrument.orderTypes) || !instrument.orderTypes.includes("MARKET") ||
      typeof instrument.baseAsset !== "string" || !instrument.baseAsset) {
    throw new Error("This pair is not available for Spot market orders");
  }
  const precision: unknown = instrument.baseAssetPrecision;
  const rawFilters: unknown[] = Array.isArray(instrument.filters) ? instrument.filters : [];
  const filters = rawFilters.flatMap(filter => {
    if (!filter || typeof filter !== "object" || !("filterType" in filter) ||
        (filter.filterType !== "LOT_SIZE" && filter.filterType !== "MARKET_LOT_SIZE")) return [];
    if (!("stepSize" in filter) || !("minQty" in filter) || !("maxQty" in filter)) {
      throw new Error("Invalid Binance quantity rules");
    }
    return [{ filterType: filter.filterType, stepSize: filterQuantity(filter.stepSize),
      minQty: filterQuantity(filter.minQty), maxQty: filterQuantity(filter.maxQty) }];
  });
  if (!filters.some(filter => filter.filterType === "LOT_SIZE") || typeof precision !== "number" ||
      !Number.isInteger(precision) || precision < 0 || precision > 30) {
    throw new Error("Missing Binance quantity rules for this pair");
  }
  const { data: account } = await (requestForRole?.("account_balance") ?? request).get(`${baseUrl}/api/v3/account`, {
    headers, params: signed({ recvWindow: 60000, timestamp: timestamp() }), timeout: 15000, ...(signal && { signal }),
  });
  if (account.canTrade === false) throw new Error("Trading is disabled for this Binance account");
  const balance = account.balances?.find((item: any) => item.asset === instrument.baseAsset);
  const available = new Amount(decimal(String(balance?.free ?? "0")).toString());
  if (available.lte(0)) throw new Error(`No available ${instrument.baseAsset} balance to close`);
  if (requested?.gt(available)) throw new Error("Close quantity exceeds the available Spot balance");
  const rawRequested = requested ?? available.times(percentage).shiftedBy(-2);
  return { environment, symbol, rawRequested, available, precision, filters } as const;
}

/** Plan quantities only. A child limit bounds planning and does not authorize dispatch. */
export async function planBinanceSpotClose(context: BrokerOperationExecuteContext, maxChildren: number, signal?: AbortSignal) {
  if (!Number.isSafeInteger(maxChildren) || maxChildren < 1) throw new Error("Invalid Binance close child limit");
  const { environment, symbol, rawRequested, available, precision, filters } = await readBinanceSpotCloseSnapshot(context, signal);
  // A common increment satisfies LOT_SIZE, MARKET_LOT_SIZE and asset precision.
  const steps = filters.map(filter => filter.stepSize).filter(step => step.gt(0));
  const scale = steps.reduce((largest, step) => Math.max(largest, step.decimalPlaces()!), precision);
  let increment = 10n ** BigInt(scale - precision);
  for (const step of steps) {
    const units = BigInt(step.shiftedBy(scale).toFixed(0));
    increment = increment / gcd(increment, units) * units;
  }
  const step = new Amount(increment.toString()).shiftedBy(-scale);
  const targetUnits = rawRequested.dividedToIntegerBy(step);
  const executable = targetUnits.times(step);
  if (targetUnits.isZero()) throw new Error("Available close quantity is below the pair's permitted increment");

  let minimum = new Amount(0);
  let maximumFilter: (typeof filters)[number] | undefined;
  for (const filter of filters) {
    if (executable.lt(filter.minQty)) {
      throw new Error(`Close quantity violates Binance ${filter.filterType} limits (below minimum)`);
    }
    minimum = Amount.max(minimum, filter.minQty);
    if (filter.maxQty.gt(0) && (!maximumFilter || filter.maxQty.lt(maximumFilter.maxQty))) {
      maximumFilter = filter;
    }
  }
  if (maxChildren === 1 && maximumFilter && executable.gt(maximumFilter.maxQty)) {
    throw new Error(`Close quantity violates Binance ${maximumFilter.filterType} limits (above maximum)`);
  }
  const minimumUnits = Amount.max(1, minimum.dividedToIntegerBy(step).plus(minimum.modulo(step).isZero() ? 0 : 1));
  const maximumUnits = maximumFilter?.maxQty.dividedToIntegerBy(step) ?? targetUnits;
  if (maximumUnits.lt(minimumUnits)) throw new Error("Binance quantity minimum exceeds the aligned maximum");
  const count = targetUnits.minus(1).dividedToIntegerBy(maximumUnits).plus(1);
  if (count.times(minimumUnits).gt(targetUnits)) throw new Error("Close quantity cannot be split within Binance quantity limits");
  if (count.gt(maxChildren)) throw new Error("Close quantity exceeds the supported Binance close child limit");

  const childCount = count.toNumber();
  return {
    environment, symbol, childCount,
    rawRequestedQuantity: rawRequested.toFixed(), executableQuantity: executable.toFixed(),
    roundingDust: rawRequested.minus(executable).toFixed(),
    availableQuantity: available.toFixed(), commonIncrement: step.toFixed(),
    minimumChildQuantity: minimumUnits.times(step).toFixed(), maximumChildQuantity: maximumUnits.times(step).toFixed(),
    *childQuantities() {
      let remaining = targetUnits;
      for (let childrenLeft = childCount - 1; childrenLeft >= 0; childrenLeft--) {
        // Leave enough units for every later child to meet the minimum.
        const units = Amount.min(maximumUnits, remaining.minus(minimumUnits.times(childrenLeft)));
        remaining = remaining.minus(units);
        yield units.times(step).toFixed();
      }
    },
  } as const;
}

/** Spot has balances, not position-close orders: sell only available base inventory. */
export function binanceSpotCloseFields(symbol: string, quantity: string, clientOrderId: string) {
  return { symbol, side: "SELL", type: "MARKET", quantity,
    newOrderRespType: "FULL", newClientOrderId: clientOrderId } as const;
}

export async function prepareBinanceSpotClose(context: BrokerOperationExecuteContext) {
  const { _idempotencyKey } = context.input;
  const clientOrderId = typeof _idempotencyKey === "string" ? _idempotencyKey.trim() : "";
  if (!/^[A-Za-z0-9_-]{1,36}$/.test(clientOrderId)) throw new Error("Close Position requires a client order ID");
  const { environment, symbol, executableQuantity } = await planBinanceSpotClose(context, 1);
  return { environment, params: binanceSpotCloseFields(symbol, executableQuantity, clientOrderId) } as const;
}

export async function closeBinanceSpotPosition(context: BrokerOperationExecuteContext) {
  const { baseUrl, headers, request, requestForRole, creds } = context;
  const { environment, params } = await prepareBinanceSpotClose(context);
  // Submit once. Binance remains authoritative for notional and other dynamic filters.
  try {
    const { data } = await (requestForRole?.("order_submit") ?? request).post(`${baseUrl}/api/v3/order`, null, {
      headers, timeout: 15000,
      params: signHmacSha256({ ...params, recvWindow: 60000, timestamp: getBinanceTimestamp(environment, "spot") }, creds.secret_key),
    });
    return data;
  } catch (error) {
    const response = (error as { response?: { status?: number; data?: { code?: number } } })?.response;
    // No response, HTTP 5xx and Binance timeout/message-bus errors do not prove rejection.
    if (!response || !response.status || response.status >= 500 || [-1000, -1006, -1007].includes(Number(response.data?.code))) {
      throw new OrderSubmissionUnknownError(params.newClientOrderId, error);
    }
    throw error;
  }
}
