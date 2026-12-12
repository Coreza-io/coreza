// Unified market event format - all sources normalize to this
// Uses short field names to match REST API format (t, o, h, l, c, v)
//
// "ticker" covers summary-style updates (e.g., Binance 24h ticker) that provide
// snapshot statistics instead of tick-level trades or quotes.
export type MarketEventType =
  | "trade"
  | "aggTrade"
  | "quote"
  | "chart"
  | "bar"
  | "kline"
  | "daily_bar"
  | "news"
  | "ticker"
  | "full"
  | "index"
  | "oi"
  | "prev_close"
  | "market_status"
  | "miniTicker"
  | "depth"
  | "order_update"
  | "bookTicker"
  | "24hrTicker"
  | "depthUpdate"
  | "markPriceUpdate"
  | "forceOrder"
  | "continuousKline"
  | "indexPriceUpdate"
  | "compositeIndex"
  | "account_update"
  | "account_config_update"
  | "margin_call"
  | "algo_update"
  | "listen_key_expired";

export type MarketSource =
  keyof typeof import("../marketGateways").GATEWAY_CONFIGS;
export type Timeframe = "tick" | "1m" | "5m" | "15m" | "1h" | "1d";

// Protected deliveries only. Wire contract mirrored in coreza-backend/src/live/eventLedger.ts.
export interface SourceBinding {
  readonly version: 1;
  readonly userId: string;
  readonly workflowId: string;
  readonly activationId: string;
  readonly generation: string;
  readonly streamKey: string;
}

export interface LiveSourceEnvelope {
  readonly provenance: SourceBinding;
  readonly data: Readonly<Record<string, unknown>>;
  readonly _timing?: CorezaMarketEvent["_timing"];
}

export interface CorezaMarketEvent {
  _timing?: import("../utils/liveTiming").LiveTimingEnvelope;
  _listenerUserId?: string;
  // Identification
  source: MarketSource;
  symbol: string; // Normalized: "AAPL", "BTCUSD", "RELIANCE"
  securityId?: string;
  exchange?: string;
  type: MarketEventType;

  // Timing (Unix timestamp ms or ISO string)
  t?: number | string;

  // Trade data (short names)
  p?: number; // price
  q?: number; // quantity
  x?: string; // exchange

  // Quote data (short names)
  b?: number; // bid price
  B?: number; // bid quantity
  a?: number; // ask price
  A?: number; // ask quantity

  // Bar/OHLCV data (short names)
  o?: number; // open
  h?: number; // high
  l?: number; // low
  c?: number; // close
  v?: number; // volume
  vw?: number; // vwap

  // Ticker data
  pc?: number; // price change
  pcp?: number; // price change percent

  // Depth data (order book)
  bids?: Array<{ p: number; q: number }>;
  asks?: Array<{ p: number; q: number }>;

  // AggTrade specific
  aggregateTradeId?: number;
  firstTradeId?: number;
  lastTradeId?: number;
  isBuyerMaker?: boolean;

  // Order update data (from trading WebSocket)
  orderEvent?: string; // fill, partial_fill, canceled, rejected, etc.
  orderId?: string;
  clientOrderId?: string; // Broker client order ID for idempotency/ownership checks
  side?: string; // buy, sell
  filledQty?: number; // Quantity of this execution only; absent if broker supplies only totals.
  cumulativeFilledQty?: number; // Broker-reported total filled for this order so far.
  lastFilledPrice?: number; // Price of this execution; filledAvgPrice remains the order average.
  filledAvgPrice?: number;
  orderStatus?: string; // filled, partially_filled, canceled, etc.
  orderSymbol?: string; // Original symbol from order
  requestedQty?: number; // Original requested order quantity
  positionQty?: number; // Broker-reported position quantity after the update
  executionId?: string; // Unique broker execution/fill identifier
  orderType?: string; // market, limit, stop, etc.
  assetClass?: string; // us_equity, crypto, etc.
  feeAmount?: number; // Broker-reported commission/fee amount for executions
  feeAsset?: string; // Asset/currency used to charge the commission
  accountId?: string;
  brokerAccountHash?: string;
  rawOrderData?: Record<string, any>; // Full broker payload for downstream consumers

  // Algo (Binance conditional) order lifecycle fields
  algoId?: string;
  clientAlgoId?: string;
  algoType?: string;
  algoStatus?: string;
  actualOrderType?: string;
  triggerPrice?: number;
  requestedPrice?: number;
  workingType?: string;
  priceMatchMode?: string;
  stpMode?: string;
  closeAll?: boolean;
  priceProtect?: boolean;
  reduceOnly?: boolean;
  engineOrderId?: string;
  engineAvgFillPrice?: number;
  engineExecutedQty?: number;
  triggerTime?: number;
  goodTillDate?: number;
  rejectReason?: string;

  // News data
  headline?: string;
  summary?: string;
  author?: string;
  url?: string;
  symbols?: string[];
  newsSource?: string;

  // Metadata
  timeframe?: string;
  contractType?: string;
  isClosed?: boolean;
  _seq?: number;
  _orderingDomain?: string;
}

export interface ControlMessage {
  action: "subscribe" | "unsubscribe";
  userId: string;
  sessionId?: string;
  stream: string[];
  source: MarketSource;
  timeframe?: Timeframe;
  contractType?: "perpetual" | "current_quarter" | "next_quarter";
}
