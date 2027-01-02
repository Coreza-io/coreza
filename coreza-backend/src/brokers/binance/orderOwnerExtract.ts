export function binanceOrderId(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value)) value = String(value);
  return typeof value === "string" && /^(?:0|[1-9]\d{0,19})$/.test(value) ? value : undefined;
}

export function extractBinanceOrderOwnerIds(data: unknown) {
  if (!data || typeof data !== "object") return {};
  const order = data as Record<string, unknown>;
  return {
    clientOrderId: typeof order.clientOrderId === "string" ? order.clientOrderId.trim() || undefined : undefined,
    orderId: binanceOrderId(order.orderId ?? order.order_id),
    clientAlgoId: typeof order.clientAlgoId === "string" ? order.clientAlgoId.trim() || undefined : undefined,
    algoId: binanceOrderId(order.algoId),
  };
}
