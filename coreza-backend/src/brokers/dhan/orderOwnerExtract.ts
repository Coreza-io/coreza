function toRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : undefined;
}

function exactId(value: unknown): string | undefined {
  if (typeof value === "string") return value || undefined;
  if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
}

/** A Dhan placement acknowledgement can omit the correlation ID. */
export function agreesWithDhanCorrelationId(data: unknown, expected: string): boolean {
  const order = toRecord(data);
  return !!order && [order.correlationId, order.CorrelationId].every(value =>
    value === undefined || value === null || value === "" || value === expected);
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
