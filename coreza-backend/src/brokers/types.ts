import type { AxiosStatic } from "axios";
import type { InventoryQuantityResolver } from "../portfolio/fillAccounting";

export interface PaginationConfig {
  enabled: boolean;
  /** Preferred page size for internal historical-data callers. */
  pageSize?: number;
  tokenField: string;       // Response field containing next token (e.g., 'next_page_token')
  paramField: string;       // Request param to send token (e.g., 'page_token')
  dataField: string;        // Response field containing data (e.g., 'bars')
  mergeStrategy: 'concat' | 'merge'; // How to merge pages
}

export interface BrokerHttpResponse {
  headers?: Record<string, unknown>;
}

/** The request may have reached the exchange; retain its intent until reconciled. */
export class OrderSubmissionUnknownError extends Error {
  constructor(readonly clientOrderId: string, cause: unknown) {
    super("Order submission status is unknown", { cause });
    this.name = "OrderSubmissionUnknownError";
  }
}

export type BrokerHttpRole = "instrument_metadata" | "account_balance" | "position" | "order_submit" | "reconciliation" | "other";

export interface BrokerOperationExecuteContext {
  input: any;
  creds: any;
  baseUrl: string;
  headers: Record<string, string>;
  request: AxiosStatic;
  requestForRole?: (role: BrokerHttpRole) => AxiosStatic;
}

export interface BrokerOperation {
  method: 'get' | 'post' | 'put' | 'delete';
  path: string | ((input: any, creds?: any) => string);
  makeParams?: (input: any, creds?: any) => Record<string, any>;
  makeBody?: (input: any, creds?: any) => any | Promise<any>;
  transformResult?: (data: any, input: any, response?: BrokerHttpResponse) => any;
  supportsCancellation?: boolean;
  validateResponse?: (data: unknown, input: any, requestBody?: unknown) => void | "confirmed_rejection";
  pagination?: PaginationConfig;
  execute?: (ctx: BrokerOperationExecuteContext) => Promise<any>;
  finalizeResult?: (data: any, ctx: BrokerOperationExecuteContext) => Promise<any>;
  /** Custom operation submits _idempotencyKey as the broker client order ID. */
  preRegisterOrderOwner?: boolean;
}

export interface HistoricalCandlePage {
  start: string | Date;
  end: string | Date;
  interval: string;
  limit?: number;
  parameters?: Record<string, unknown>;
}

export interface HistoricalCandleAdapter {
  timezone?: (assetType?: string) => string;
  reportingDefaults?: (request: {
    assetType?: string;
    interval: string;
    includeExtendedHours?: boolean | string;
  }) => {
    assetType: string;
    portfolioCurrency: string;
    quoteCurrency: string;
    adjustment: string;
    includeExtendedHours: boolean | null;
  } | undefined;
  /** Offset from the provider's close timestamp to the first available instant. */
  closeTimeOffsetMs?: number;
  fetchRange?: (
    range: { symbol: string; start: string | Date; end: string | Date; interval: string },
    fetchPage: (page: HistoricalCandlePage) => Promise<HistoricalBar[]>,
  ) => Promise<HistoricalBar[]>;
}

export interface BrokerConfig {
  toolContract?: import('../nodes/logic/toolInputContract').ToolInputContract;
  normalizeInput?: (input: Record<string, any>) => Record<string, any>;
  authType: 'api_key' | 'oauth';
  baseUrl: string | ((creds: any, input?: any) => string);
  makeAuthHeaders: (creds: any) => Record<string, string> | Promise<Record<string, string>>;
  operations: Record<string, BrokerOperation>;
  historicalCandles?: HistoricalCandleAdapter;
  resolvePortfolioInventoryQuantity?: InventoryQuantityResolver;
}

export interface Bar {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  trades?: number;
  vwap?: number;
  quoteVolume?: number;
  takerBuyBaseVolume?: number;
  takerBuyQuoteVolume?: number;
  closeTime?: number;
}

export type HistoricalBar = Omit<Bar, "time"> & { time?: number; t?: number };

export interface BarSeriesItem {
  symbol: string;
  interval: string;
  bars: Bar[];
}

export interface BarSeriesOutput {
  BarSeries: BarSeriesItem[];
  next_page_token?: string | null;
  has_more?: boolean;
}

export function toBarSeries(
  symbol: string,
  interval: string,
  bars: Bar[],
  pagination?: { next_page_token?: string | null },
): BarSeriesOutput {
  return {
    BarSeries: [{ symbol, interval, bars }],
    next_page_token: pagination?.next_page_token ?? null,
    has_more: !!pagination?.next_page_token,
  };
}
