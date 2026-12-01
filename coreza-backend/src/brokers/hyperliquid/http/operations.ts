import { RestClient } from "@siebly/hyperliquid-api";
import type { Candle } from "@siebly/hyperliquid-api";
import { Bar, BrokerOperation, toBarSeries } from "../../types";

type HyperliquidInterval = Candle["i"];

const INTERVAL_MS: Record<HyperliquidInterval, number> = {
  "1m": 60_000,
  "3m": 180_000,
  "5m": 300_000,
  "15m": 900_000,
  "30m": 1_800_000,
  "1h": 3_600_000,
  "2h": 7_200_000,
  "4h": 14_400_000,
  "8h": 28_800_000,
  "12h": 43_200_000,
  "1d": 86_400_000,
  "3d": 259_200_000,
  "1w": 604_800_000,
  "1M": 2_592_000_000,
};

/** Hyperliquid returns at most 5000 candles per request. */
const MAX_CANDLES = 5000;
const DEFAULT_LIMIT = 100;

const clients = new Map<string, RestClient>();

/**
 * Returns a cached public client per environment. Testnet is the default;
 * only environment "live" uses mainnet.
 */
function getClient(input: any): RestClient {
  const testnet = input?.environment !== "live";
  const key = testnet ? "testnet" : "live";
  let client = clients.get(key);
  if (!client) {
    client = new RestClient({ testnet });
    clients.set(key, client);
  }
  return client;
}

/** Parses a node date field (epoch ms or date string) to epoch ms. */
function toTimestamp(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const ms = typeof value === "number" ? value : new Date(String(value)).getTime();
  if (!Number.isFinite(ms)) throw new Error(`${field} is not a valid date`);
  return ms;
}

/** Maps a Hyperliquid candle to the shared Bar shape. */
export function fromHyperliquidCandle(c: Candle): Bar {
  return {
    time: c.t,
    open: Number(c.o),
    high: Number(c.h),
    low: Number(c.l),
    close: Number(c.c),
    volume: Number(c.v),
    trades: c.n,
    closeTime: c.T,
  };
}

export const hyperliquidOperations: Record<string, BrokerOperation> = {
  get_candle: {
    method: "post",
    path: "/info",
    /**
     * Spot candles via the Hyperliquid info endpoint. The symbol is a spot
     * pair such as "HYPE/USDC"; the SDK resolves it to the pair's coin id
     * (for example "@107" on mainnet), which differs between environments.
     */
    execute: async ({ input }) => {
      const symbol = String(input?.symbol ?? "").trim().toUpperCase();
      if (!symbol) throw new Error("symbol is required for get_candle");
      if (!symbol.includes("/")) {
        throw new Error("Hyperliquid get_candle supports spot pairs only, e.g. HYPE/USDC");
      }

      const interval = (input?.interval || "1h") as HyperliquidInterval;
      const intervalMs = INTERVAL_MS[interval];
      if (!intervalMs) throw new Error(`Unsupported Hyperliquid interval: ${interval}`);

      const limit = Math.min(Math.max(Number(input?.limit) || DEFAULT_LIMIT, 1), MAX_CANDLES);
      const endTime = toTimestamp(input?.endTime, "endTime");
      const startTime =
        toTimestamp(input?.startTime, "startTime") ??
        (endTime ?? Date.now()) - limit * intervalMs;

      const client = getClient(input);
      const asset = await client.resolveAsset(symbol);
      if (asset.kind !== "spot") {
        throw new Error(`${symbol} is not a Hyperliquid spot pair`);
      }

      const candles = await client.getCandles({
        coin: asset.canonicalName,
        interval,
        startTime,
        endTime,
      });

      const bars = candles.slice(-limit).map(fromHyperliquidCandle);
      return toBarSeries(symbol, interval, bars);
    },
  },
};
