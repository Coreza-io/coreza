import { closeBinanceSpotPosition } from "../closeSpotPosition";
import { getBinanceTimestamp } from "../../../utils/binanceTimeSync";
import { signHmacSha256 } from "../../../utils/crypto";
import { BrokerOperation, toBarSeries } from "../../types";
import { fromBinanceBar, parseBinanceKline } from "../helpers";
import { validateFuturesOrder } from "../orderValidation";
import { binanceOrderId, extractBinanceOrderOwnerIds } from "../orderOwnerExtract";

function getMarketType(input: any): "spot" | "futures" {
  const marketType = input?.marketType ?? input?.asset_type ?? input?.assetType;
  return marketType === "futures" ? "futures" : "spot";
}

function getEnvironment(input: any): "live" | "testnet" {
  return input?.environment === "live" ? "live" : "testnet";
}

function signParams(creds: any, params: Record<string, any>) {
  return signHmacSha256(params, creds.secret_key);
}

const restOrderIds = new Set(['"orderId"', '"order_id"', '"algoId"', '"actualOrderId"']);

export function preserveBinanceOrderIds(data: unknown): unknown {
  if (typeof data !== "string") return data;
  // Consume complete JSON string tokens so quoted text is never rewritten as an ID.
  return data.replace(/"(?:[^"\\]|\\.)*"(?:\s*:\s*(\d{16,})(?=\s*[,}]))?/g, (token, digits?: string) => {
    if (!digits || !restOrderIds.has(token.slice(0, token.indexOf(":")).trim()) || Number.isSafeInteger(Number(digits))) return token;
    return `${token.slice(0, -digits.length)}"${digits}"`;
  });
}

function standardOrderPath(market: "spot" | "futures") {
  return market === "futures" ? "/fapi/v1/order" : "/api/v3/order";
}

function exactOrderQuery(input: Record<string, unknown>, algo: boolean): { symbol: string; params: Record<string, string> } {
  const market = input.marketType ?? input.asset_type;
  if (input.environment !== "live" && input.environment !== "testnet") {
    throw new Error("Binance exact order lookup requires an explicit environment");
  }
  const symbol = typeof input.symbol === "string" ? input.symbol.trim().toUpperCase() : "";
  if ((market !== "spot" && market !== "futures") ||
      (input.asset_type !== undefined && input.asset_type !== market) ||
      (input.assetType !== undefined && input.assetType !== "crypto" && input.assetType !== market) ||
      !/^[A-Z0-9_]{1,32}$/.test(symbol) || (algo && market !== "futures")) {
    throw new Error("Binance exact order lookup requires a symbol and matching market");
  }
  const idKey = algo ? "algoId" : "orderId";
  const clientKey = algo ? "clientAlgoId" : "origClientOrderId";
  const id = binanceOrderId(input[idKey]);
  const clientId = input[clientKey];
  if (input[idKey] !== undefined) {
    if (!id || clientId !== undefined) throw new Error("Binance exact order lookup requires one valid ID");
    return { symbol, params: { [idKey]: id } };
  }
  if (typeof clientId !== "string" || !/^[A-Za-z0-9._:/-]{1,36}$/.test(clientId)) {
    throw new Error("Binance exact order lookup requires a valid client ID");
  }
  return { symbol, params: { [clientKey]: clientId } };
}

function exactOrderLookup(algo: boolean): BrokerOperation {
  return {
    method: "get",
    path: input => algo ? "/fapi/v1/algoOrder" : standardOrderPath(getMarketType(input)),
    makeParams: (input, creds) => {
      const { symbol, params } = exactOrderQuery(input, algo);
      const market = getMarketType(input);
      const environment = getEnvironment(input);
      if ((creds?.environment && creds.environment !== environment) ||
          (creds?.marketType && creds.marketType !== market)) {
        throw new Error("Binance exact order lookup does not match the saved credential destination");
      }
      return signParams(creds, {
        ...(!algo && { symbol }), ...params, recvWindow: 60000,
        timestamp: getBinanceTimestamp(environment, market),
      });
    },
    validateResponse: (data, input) => {
      const { symbol, params } = exactOrderQuery(input, algo);
      const ids = extractBinanceOrderOwnerIds(data);
      const id = algo ? ids.algoId : ids.orderId;
      const clientId = algo ? ids.clientAlgoId : ids.clientOrderId;
      const expectedId = params.algoId ?? params.orderId;
      const expectedClientId = params.clientAlgoId ?? params.origClientOrderId;
      if (!data || typeof data !== "object" || !("symbol" in data) || data.symbol !== symbol || !id || !clientId ||
          (expectedId !== undefined && id !== expectedId) || (expectedClientId !== undefined && clientId !== expectedClientId)) {
        throw new Error("Binance exact order lookup returned a different identity");
      }
    },
  };
}

const ALGO_TYPES = new Set([
  "STOP",
  "TAKE_PROFIT",
  "STOP_MARKET",
  "TAKE_PROFIT_MARKET",
  "TRAILING_STOP_MARKET",
]);
const STANDARD_FUTURES_TYPES = new Set(["LIMIT", "MARKET"]);

function normalizePriceMatch(value: any) {
  if (!value || value === "NONE") return undefined;
  return value;
}

function isAlgoCancel(input: any): boolean {
  return Boolean(
    String(input?.algoId ?? input?.algo_id ?? "").trim() ||
    String(input?.clientAlgoId ?? input?.client_algo_id ?? "").trim(),
  );
}

function cancelOrderId(value: unknown): string | undefined {
  const id = typeof value === "string" ? value.trim() : value;
  if (id === undefined || id === null || id === "") return;
  const exact = binanceOrderId(id);
  if (!exact) throw new Error("Binance cancellation requires an exact numeric order ID");
  return exact;
}

function assertNoConflictingFields(input: any) {
  if (input.closePosition === true && input.quantity) {
    throw new Error("quantity cannot be sent when closePosition=true");
  }

  if (input.closePosition === true && input.reduceOnly === true) {
    throw new Error("reduceOnly cannot be sent when closePosition=true");
  }

  if (input.price && input.priceMatch && input.priceMatch !== "NONE") {
    throw new Error("price cannot be sent together with priceMatch");
  }
}

function resolveGoodTillDateTimestamp(rawValue: any) {
  if (!rawValue) return null;
  const parsed = new Date(rawValue).getTime();
  if (Number.isNaN(parsed)) {
    throw new Error("goodTillDate must be a valid datetime");
  }
  return parsed;
}

function validateGoodTillDate(input: any, timeInForceValue: string) {
  if (timeInForceValue !== "GTD") {
    if (input.goodTillDate) {
      throw new Error("goodTillDate is only supported when timeInForce=GTD");
    }
    return null;
  }

  const goodTillDate = resolveGoodTillDateTimestamp(input.goodTillDate);
  if (!goodTillDate) {
    throw new Error("goodTillDate is required when timeInForce=GTD");
  }
  const now = Date.now();
  if (goodTillDate <= now + 600_000) {
    throw new Error("goodTillDate must be at least 600 seconds in the future");
  }
  return goodTillDate;
}

function buildStandardFuturesPayload(
  input: any,
  baseParams: Record<string, any>,
) {
  assertNoConflictingFields(input);

  const params: Record<string, any> = { ...baseParams };
  const orderType = String(input.type).toUpperCase();
  const priceMatch = normalizePriceMatch(input.priceMatch);

  if (!STANDARD_FUTURES_TYPES.has(orderType)) {
    throw new Error(`Unsupported futures standard order type: ${orderType}`);
  }

  if (input.closePosition === true) {
    throw new Error(
      "closePosition is only supported for STOP_MARKET/TAKE_PROFIT_MARKET",
    );
  }

  if (!input.quantity) {
    throw new Error("quantity is required for place_order");
  }
  params.quantity = String(input.quantity);

  if (orderType === "LIMIT") {
    const tif = input.timeInForce || "GTC";
    params.timeInForce = tif;
    const goodTillDate = validateGoodTillDate(input, tif);
    if (goodTillDate) params.goodTillDate = goodTillDate;
    const hasPrice = Boolean(input.price);
    if (!hasPrice && !priceMatch) {
      throw new Error("price or priceMatch is required for this order type");
    }
    if (hasPrice) params.price = String(input.price);
    if (priceMatch) params.priceMatch = priceMatch;
  } else {
    if (input.price)
      throw new Error("price is not supported for MARKET orders");
    if (priceMatch)
      throw new Error("priceMatch is not supported for MARKET orders");
    if (input.timeInForce)
      throw new Error("timeInForce is not supported for MARKET orders");
    if (input.goodTillDate) {
      throw new Error("goodTillDate is only supported when timeInForce=GTD");
    }
  }

  if (input.positionSide) params.positionSide = input.positionSide;
  // false is Binance's default; omit it so Hedge Mode orders remain valid.
  if (input.reduceOnly !== undefined && input.reduceOnly !== false && input.reduceOnly !== "false") {
    params.reduceOnly = input.reduceOnly;
  }
  if (input.selfTradePreventionMode)
    params.selfTradePreventionMode = input.selfTradePreventionMode;

  if (input._idempotencyKey) params.newClientOrderId = input._idempotencyKey;
  return params;
}

function buildAlgoFuturesPayload(input: any, baseParams: Record<string, any>) {
  assertNoConflictingFields(input);

  const params: Record<string, any> = {
    ...baseParams,
    algoType: "CONDITIONAL",
  };
  const orderType = String(input.type).toUpperCase();
  const priceMatch = normalizePriceMatch(input.priceMatch);

  if (!ALGO_TYPES.has(orderType)) {
    throw new Error(`Unsupported futures algo order type: ${orderType}`);
  }

  if (input.positionSide) params.positionSide = input.positionSide;
  if (input.workingType) params.workingType = input.workingType;
  if (input.closePosition !== true && input.reduceOnly !== undefined && input.reduceOnly !== false && input.reduceOnly !== "false") {
    params.reduceOnly = input.reduceOnly;
  }
  if (input.selfTradePreventionMode) {
    params.selfTradePreventionMode = input.selfTradePreventionMode;
  }

  if (
    ["STOP", "TAKE_PROFIT", "STOP_MARKET", "TAKE_PROFIT_MARKET"].includes(
      orderType,
    )
  ) {
    if (!input.stopPrice) {
      throw new Error("stopPrice is required for this order type");
    }
    params.triggerPrice = String(input.stopPrice);
  }

  if (orderType === "STOP" || orderType === "TAKE_PROFIT") {
    if (input.closePosition === true) {
      throw new Error(
        "closePosition is only supported for STOP_MARKET/TAKE_PROFIT_MARKET",
      );
    }
    if (!input.quantity)
      throw new Error("quantity is required for this order type");
    params.quantity = String(input.quantity);

    const hasPrice = Boolean(input.price);
    if (hasPrice === Boolean(priceMatch)) {
      throw new Error(
        "Exactly one of price or priceMatch is required for this order type",
      );
    }
    if (hasPrice) params.price = String(input.price);
    if (priceMatch) params.priceMatch = priceMatch;

    const tif = input.timeInForce || "GTC";
    params.timeInForce = tif;
    const goodTillDate = validateGoodTillDate(input, tif);
    if (goodTillDate) params.goodTillDate = goodTillDate;
    if (input.priceProtect !== undefined) {
      throw new Error(
        "priceProtect is only supported for STOP_MARKET/TAKE_PROFIT_MARKET",
      );
    }
  }

  if (orderType === "STOP_MARKET" || orderType === "TAKE_PROFIT_MARKET") {
    if (input.price || priceMatch) {
      throw new Error(
        "price and priceMatch are not supported for this order type",
      );
    }
    if (input.timeInForce) {
      throw new Error("timeInForce is not supported for this order type");
    }
    if (input.goodTillDate) {
      throw new Error("goodTillDate is not supported for this order type");
    }
    const hasQuantity = Boolean(input.quantity);
    const isClosePosition = input.closePosition === true;
    if (hasQuantity === isClosePosition) {
      throw new Error(
        "Exactly one of quantity or closePosition=true is required for this order type",
      );
    }
    if (hasQuantity) params.quantity = String(input.quantity);
    if (isClosePosition) params.closePosition = true;
    if (input.priceProtect !== undefined)
      params.priceProtect = input.priceProtect;
  }

  if (orderType === "TRAILING_STOP_MARKET") {
    if (input.closePosition === true) {
      throw new Error(
        "closePosition is not supported for TRAILING_STOP_MARKET",
      );
    }
    if (!input.callbackRate) {
      throw new Error("callbackRate is required for TRAILING_STOP_MARKET");
    }
    if (input.stopPrice) {
      throw new Error("stopPrice is not supported for TRAILING_STOP_MARKET");
    }
    if (input.price || priceMatch) {
      throw new Error(
        "price and priceMatch are not supported for TRAILING_STOP_MARKET",
      );
    }
    if (input.timeInForce || input.goodTillDate) {
      throw new Error(
        "timeInForce and goodTillDate are not supported for TRAILING_STOP_MARKET",
      );
    }
    if (input.priceProtect !== undefined) {
      throw new Error(
        "priceProtect is only supported for STOP_MARKET/TAKE_PROFIT_MARKET",
      );
    }
    params.callbackRate = String(input.callbackRate);
    if (input.activationPrice)
      params.activatePrice = String(input.activationPrice);
    params.quantity = String(input.quantity);
  }

  if (input.clientAlgoId) {
    params.clientAlgoId = input.clientAlgoId;
  } else if (input._idempotencyKey) {
    params.clientAlgoId = input._idempotencyKey;
  }

  return params;
}

export function prepareBinancePlacement(input: Record<string, unknown>) {
  const {
    symbol,
    side,
    type,
    quantity,
    quoteOrderQty,
    price,
    stopPrice,
    timeInForce,
    icebergQty,
    newOrderRespType,
  } = input;

  if (typeof symbol !== "string" || !symbol) throw new Error("symbol is required for place_order");
  if (typeof side !== "string" || !side) throw new Error("side is required for place_order");
  if (!type) throw new Error("type is required for place_order");

  const marketType = getMarketType(input);
  const orderType = String(type).toUpperCase();

  const baseParams: Record<string, any> = {
    symbol: symbol.toUpperCase(),
    side: side.toUpperCase(),
    type: orderType,
    newOrderRespType: newOrderRespType || "ACK",
  };

  if (marketType === "futures") {
    if (quoteOrderQty) throw new Error("quoteOrderQty is supported for Binance Spot market orders only");
    validateFuturesOrder(input);
    return ALGO_TYPES.has(orderType)
      ? buildAlgoFuturesPayload(input, baseParams)
      : buildStandardFuturesPayload(input, baseParams);
  }

  if (quoteOrderQty && (quantity || orderType !== "MARKET")) {
    throw new Error("quoteOrderQty requires a Binance Spot market order without quantity");
  }
  if (!quoteOrderQty && !quantity) throw new Error("quantity is required for place_order");

  const params: Record<string, any> = {
    ...baseParams,
    ...(quoteOrderQty ? { quoteOrderQty: String(quoteOrderQty) } : { quantity: String(quantity) }),
  };

  const spotLimitLikeTypes = [
    "LIMIT",
    "STOP_LOSS_LIMIT",
    "TAKE_PROFIT_LIMIT",
  ];
  const limitLikeTypes = spotLimitLikeTypes;

  if (limitLikeTypes.includes(orderType)) {
    params.timeInForce = timeInForce || "GTC";
  }

  const needsPrice = [
    "LIMIT",
    "STOP_LOSS_LIMIT",
    "TAKE_PROFIT_LIMIT",
  ].includes(orderType);
  if (needsPrice) {
    if (!price) throw new Error("price is required for this order type");
    params.price = String(price);
  }

  const needsStopPrice = [
    "STOP_LOSS",
    "STOP_LOSS_LIMIT",
    "TAKE_PROFIT",
    "TAKE_PROFIT_LIMIT",
  ].includes(orderType);
  if (needsStopPrice) {
    if (!stopPrice)
      throw new Error("stopPrice is required for this order type");
    params.stopPrice = String(stopPrice);
  }

  if (icebergQty) params.icebergQty = String(icebergQty);

  if (input._idempotencyKey)
    params.newClientOrderId = input._idempotencyKey;

  return params;
}

export const binanceOperations: Record<string, BrokerOperation> = {
  get_order: exactOrderLookup(false),
  get_algo_order: exactOrderLookup(true),
  close_position: {
    method: "post",
    path: "/api/v3/order",
    execute: closeBinanceSpotPosition,
    preRegisterOrderOwner: true,
  },
  start_user_data_stream: {
    method: "post",
    path: (input: any) => {
      const marketType = getMarketType(input);
      if (marketType !== "futures") {
        throw new Error(
          "start_user_data_stream is only supported for futures accounts",
        );
      }
      return "/fapi/v1/listenKey";
    },
  },
  keepalive_user_data_stream: {
    method: "put",
    path: (input: any) => {
      const marketType = getMarketType(input);
      if (marketType !== "futures") {
        throw new Error(
          "keepalive_user_data_stream is only supported for futures accounts",
        );
      }
      return "/fapi/v1/listenKey";
    },
  },
  close_user_data_stream: {
    method: "delete",
    path: (input: any) => {
      const marketType = getMarketType(input);
      if (marketType !== "futures") {
        throw new Error(
          "close_user_data_stream is only supported for futures accounts",
        );
      }
      return "/fapi/v1/listenKey";
    },
  },
  get_account: {
    method: "get",
    path: (input: any) => {
      const marketType = getMarketType(input);
      return marketType === "futures" ? "/fapi/v2/account" : "/api/v3/account";
    },
    makeParams: (input: any, creds: any) => {
      const timestamp = getBinanceTimestamp(
        getEnvironment(input),
        getMarketType(input),
      );
      return signParams(creds, { recvWindow: 60000, timestamp });
    },
  },
  get_positions: {
    method: "get",
    path: () => "/fapi/v2/positionRisk",
    makeParams: (input: any, creds: any) => {
      const marketType = getMarketType(input);
      if (marketType !== "futures") {
        throw new Error("get_positions is only supported for futures accounts");
      }

      const params: Record<string, any> = {
        recvWindow: 60000,
        timestamp: getBinanceTimestamp(getEnvironment(input), marketType),
      };

      if (input.symbol) params.symbol = input.symbol;
      return signParams(creds, params);
    },
    transformResult: (raw: any) => ({
      positions: raw,
    }),
  },
  get_orders: {
    method: "get",
    path: (input: any) => {
      const marketType = getMarketType(input);
      return marketType === "futures"
        ? "/fapi/v1/allOrders"
        : "/api/v3/allOrders";
    },
    makeParams: (input: any, creds: any) => {
      if (!input.symbol) throw new Error("symbol is required for get_orders");

      const params: Record<string, any> = {
        symbol: input.symbol,
        recvWindow: 60000,
        timestamp: getBinanceTimestamp(
          getEnvironment(input),
          getMarketType(input),
        ),
      };

      if (input.limit) params.limit = input.limit;
      if (input.startTime)
        params.startTime = new Date(input.startTime).getTime();
      if (input.endTime) params.endTime = new Date(input.endTime).getTime();

      return signParams(creds, params);
    },
    transformResult: (raw: any) => ({
      orders: raw,
    }),
  },
  get_open_algo_orders: {
    method: "get",
    path: () => "/fapi/v1/openAlgoOrders",
    makeParams: (input: any, creds: any) => {
      const marketType = getMarketType(input);
      if (marketType !== "futures") {
        throw new Error(
          "get_open_algo_orders is only supported for futures accounts",
        );
      }
      const params: Record<string, any> = {
        recvWindow: 60000,
        timestamp: getBinanceTimestamp(getEnvironment(input), marketType),
      };
      if (input.symbol) params.symbol = input.symbol;
      if (input.algoType) params.algoType = input.algoType;
      return signParams(creds, params);
    },
  },
  get_all_algo_orders: {
    method: "get",
    path: () => "/fapi/v1/allAlgoOrders",
    makeParams: (input: any, creds: any) => {
      const marketType = getMarketType(input);
      if (marketType !== "futures") {
        throw new Error(
          "get_all_algo_orders is only supported for futures accounts",
        );
      }
      if (!input.symbol)
        throw new Error("symbol is required for get_all_algo_orders");
      const params: Record<string, any> = {
        symbol: input.symbol,
        recvWindow: 60000,
        timestamp: getBinanceTimestamp(getEnvironment(input), marketType),
      };
      if (input.algoType) params.algoType = input.algoType;
      if (input.startTime)
        params.startTime = new Date(input.startTime).getTime();
      if (input.endTime) params.endTime = new Date(input.endTime).getTime();
      if (input.limit) params.limit = input.limit;
      return signParams(creds, params);
    },
  },
  get_trades: {
    method: "get",
    path: (input: any) => {
      const marketType = getMarketType(input);
      return marketType === "futures"
        ? "/fapi/v1/userTrades"
        : "/api/v3/myTrades";
    },
    makeParams: (input: any, creds: any) => {
      if (!input.symbol) throw new Error("symbol is required for get_trades");

      const params: Record<string, any> = {
        symbol: input.symbol,
        recvWindow: 60000,
        timestamp: getBinanceTimestamp(
          getEnvironment(input),
          getMarketType(input),
        ),
      };

      if (input.orderId) params.orderId = input.orderId;
      if (input.startTime)
        params.startTime = new Date(input.startTime).getTime();
      if (input.endTime) params.endTime = new Date(input.endTime).getTime();
      if (input.fromId) params.fromId = input.fromId;
      if (input.limit) params.limit = input.limit;

      return signParams(creds, params);
    },
    transformResult: (raw: any) => ({
      trades: raw,
    }),
  },
  // Real normal order exists
  // DELETE /fapi/v1/order
  // required: symbol + timestamp + signature
  // identity: orderId OR origClientOrderId
  //
  // Algo order still pending trigger
  // DELETE /fapi/v1/algoOrder
  // required: timestamp + signature
  // identity: algoId OR clientAlgoId
  cancel_order: {
    method: "delete",
    path: (input: any) => {
      const marketType = getMarketType(input);
      return marketType === "futures" && isAlgoCancel(input) ? "/fapi/v1/algoOrder" : standardOrderPath(marketType);
    },
    makeParams: (input: any, creds: any) => {
      const marketType = getMarketType(input);
      const algo = marketType === "futures" && isAlgoCancel(input);

      const params: Record<string, any> = {
        recvWindow: 60000,
        timestamp: getBinanceTimestamp(getEnvironment(input), marketType),
      };

      // symbol: required for normal cancel, optional/ignored for algo cancel
      if (!algo) {
        if (!input.symbol)
          throw new Error("symbol is required for cancel_order");
        params.symbol = input.symbol;
      } else if (input.symbol) {
        params.symbol = input.symbol;
      }
      const clientAlgoId = String(
        input?.clientAlgoId ?? input?.client_algo_id ?? "",
      ).trim();
      const origClientOrderId = String(
        input?.origClientOrderId ?? input?.orig_client_order_id ?? "",
      ).trim();

      if (algo) {
        const algoId = cancelOrderId(input?.algoId ?? input?.algo_id);
        if (algoId) params.algoId = algoId;
        if (clientAlgoId) params.clientAlgoId = clientAlgoId;
        if (!params.algoId && !params.clientAlgoId) {
          throw new Error(
            "algoId or clientAlgoId is required for algo cancel_order",
          );
        }
      } else {
        const orderId = cancelOrderId(input?.orderId ?? input?.order_id);
        if (orderId) params.orderId = orderId;
        if (origClientOrderId) params.origClientOrderId = origClientOrderId;
        if (marketType === "spot" && input.newClientOrderId !== undefined) {
          if (typeof input.newClientOrderId !== "string" || !/^cx-[a-f0-9]{32}$/.test(input.newClientOrderId))
            throw new Error("Invalid native cancellation client ID");
          params.newClientOrderId = input.newClientOrderId;
        }
        if (!params.orderId && !params.origClientOrderId) {
          throw new Error(
            "orderId or origClientOrderId is required for cancel_order",
          );
        }
      }

      return signParams(creds, params);
    },
  },
  // get_open_algo_orders: {
  //   method: "get",
  //   path: () => "/fapi/v1/openAlgoOrders",
  //   makeParams: (input: any, creds: any) => {
  //     const marketType = getMarketType(input);
  //     if (marketType !== "futures") {
  //       throw new Error("get_open_algo_orders is only supported for futures accounts");
  //     }
  //     const params: Record<string, any> = {
  //       recvWindow: 60000,
  //       timestamp: getBinanceTimestamp(getEnvironment(input), marketType),
  //     };
  //     if (input.symbol) params.symbol = input.symbol;
  //     return signParams(creds, params);
  //   },
  //   transformResult: (raw: any) => ({ algoOrders: raw }),
  // },
  // get_all_algo_orders: {
  //   method: "get",
  //   path: () => "/fapi/v1/allAlgoOrders",
  //   makeParams: (input: any, creds: any) => {
  //     const marketType = getMarketType(input);
  //     if (marketType !== "futures") {
  //       throw new Error("get_all_algo_orders is only supported for futures accounts");
  //     }
  //     const params: Record<string, any> = {
  //       recvWindow: 60000,
  //       timestamp: getBinanceTimestamp(getEnvironment(input), marketType),
  //     };
  //     if (input.symbol) params.symbol = input.symbol;
  //     if (input.startTime) params.startTime = new Date(input.startTime).getTime();
  //     if (input.endTime) params.endTime = new Date(input.endTime).getTime();
  //     if (input.limit) params.limit = input.limit;
  //     return signParams(creds, params);
  //   },
  //   transformResult: (raw: any) => ({ algoOrders: raw }),
  // },
  get_candle: {
    method: "get",
    path: (input: any) => {
      const marketType = getMarketType(input);
      return marketType === "futures" ? "/fapi/v1/klines" : "/api/v3/klines";
    },
    makeParams: (input: any) => {
      if (!input.symbol) throw new Error("symbol is required for get_candle");

      const params: Record<string, any> = {
        symbol: input.symbol,
        interval: input.interval || "1h",
      };

      if (input.limit) params.limit = input.limit;
      if (input.startTime)
        params.startTime = new Date(input.startTime).getTime();
      if (input.endTime) params.endTime = new Date(input.endTime).getTime();

      return params;
    },
    transformResult: (raw: any, input: any) => {
      if (!Array.isArray(raw)) {
        return toBarSeries(input.symbol, input.interval || "1h", []);
      }

      const bars = raw.map((k: any) => fromBinanceBar(parseBinanceKline(k)));
      return toBarSeries(input.symbol, input.interval || "1h", bars);
    },
  },
  get_ticker: {
    method: "get",
    path: (input: any) => {
      const marketType = getMarketType(input);
      return marketType === "futures"
        ? "/fapi/v1/ticker/24hr"
        : "/api/v3/ticker/24hr";
    },
    makeParams: (input: any) => {
      const params: any = {};
      if (input.symbol) params.symbol = input.symbol;
      return params;
    },
  },
  place_order: {
    method: "post",
    path: (input: any) => {
      const market = getMarketType(input);
      const orderType = String(input?.type || "").toUpperCase();
      return market === "futures" && ALGO_TYPES.has(orderType) ? "/fapi/v1/algoOrder" : standardOrderPath(market);
    },
    makeParams: (input, creds) => signParams(creds, {
      ...prepareBinancePlacement(input),
      recvWindow: 60000,
      timestamp: getBinanceTimestamp(getEnvironment(input), getMarketType(input)),
    }),
  },
};
