function toRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : undefined;
}

function exactId(value: unknown): string | undefined {
  if (typeof value === "string") return value || undefined;
  if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
}

export function extractDhanOrderOwnerIds(data: unknown) {
  const record = toRecord(data);
  if (!record) {
    return {};
  }

  const orderId = record.orderId ?? record.OrderNo ?? record.order_id;
  const clientOrderId = record.correlationId ?? record.CorrelationId;
  const exchangeOrderId = record.exchangeOrderId ?? record.ExchangeOrderId;

  return {
    orderId: exactId(orderId),
    clientOrderId: exactId(clientOrderId),
    exchangeOrderId: exactId(exchangeOrderId),
  };
}
