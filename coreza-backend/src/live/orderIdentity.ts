import { createHash } from "node:crypto";
import { encodeIdentity, hasExactFields, isIdentityOrdinal, readIdentityList } from "./eventIdentity";
import type { ActionIdentity, ActionId, DurableArtifact, EventId, PhysicalBrokerAccount, Sha256Digest } from "./eventLedger";
import { decimal } from "../portfolio/decimal";

export const MAX_ORDER_REQUEST_BYTES = 8 * 1024;
export type OrderSlot = Pick<ActionIdentity, "nodeId" | "invocationPath" | "effectSlot">;
export function isTerminalOrderSlot(slot: OrderSlot): boolean {
  return slot.effectSlot === 0 && slot.invocationPath.length === 0;
}

export type IsolatedSubmission = Readonly<{
  status: "simulated_submission";
  actionId: ActionId;
  clientOrderId: string;
  attemptId: string;
}>;

export const FINANCIAL_REJECTIONS = {
  invalid_request: "Invalid isolated order request",
  unsupported_order: "Unsupported isolated order",
  insufficient_reservation: "Insufficient isolated order balance",
  capacity: "Isolated financial capacity reached",
  account_blocked: "Isolated account has unresolved obligations",
  prepared_aborted: "Prepared isolated order aborted before submission",
} as const;
export type FinancialRejectionReason = keyof typeof FINANCIAL_REJECTIONS;
export type IsolatedOrderResult = IsolatedSubmission | Readonly<{ status: "no_effect"; reason: FinancialRejectionReason }>;
export type FinancialNoEffect = Readonly<{
  nodeId: string;
  actionId: ActionId;
  reason: FinancialRejectionReason;
  fingerprint: Sha256Digest | null;
  financialRevision: string;
  financialRootDigest: Sha256Digest;
  /** Exact prepared identity; finalization requires independent release proof. */
  preparedAbort?: Sha256Digest;
}>;
export type FinancialOutcomeEffect = Readonly<{
  nodeId: string;
  actionId: ActionId;
  fingerprint: Sha256Digest;
  attemptId: string;
  attemptWitness: Sha256Digest;
  financialRevision: string;
  financialRootDigest: Sha256Digest;
}>;

type Selector = Readonly<{ account: PhysicalBrokerAccount; route: string; routeVersion: string }>;
export type SyntheticOrderRequest = Selector & Readonly<{
  operation: "submit" | "cancel" | "replace";
  targetOrderId: string | null;
  instrument: string;
  venue: string;
  segment: string;
  side: "buy" | "sell";
  orderType: string;
  quantityKind: string;
  requestedQuantity: string;
  quantity: string;
  limitPrice: string;
  timeInForce: string;
  feeCap: string;
}>;

type InlineRequest = Extract<DurableArtifact, { kind: "inline" }>;
export type ResolvedOrder = Readonly<{ request: SyntheticOrderRequest; artifact: InlineRequest; fingerprint: Sha256Digest }>;
const ACCOUNT_FIELDS = ["broker", "environment", "accountId"] as const;
const REQUEST_FIELDS = [
  "account", "route", "routeVersion", "operation", "targetOrderId", "instrument", "venue", "segment", "side",
  "orderType", "quantityKind", "requestedQuantity", "quantity", "limitPrice", "timeInForce", "feeCap",
] as const;

export const orderDigest = (bytes: Buffer | string): Sha256Digest =>
  createHash("sha256").update(bytes).digest("hex") as Sha256Digest;

export function isOrderDigest(value: unknown): value is Sha256Digest {
  return typeof value === "string" && value.length === 64 && !/[^0-9a-f]/.test(value);
}

/** Durable order identities use bounded, non-secret aliases. */
export function isOrderAlias(value: unknown): value is string {
  return typeof value === "string" && value.length <= 128 && /^[a-zA-Z0-9]/.test(value) && !/[^-a-zA-Z0-9_.:]/.test(value);
}

export function readOrderAccount(value: unknown): PhysicalBrokerAccount {
  if (!hasExactFields(value, ACCOUNT_FIELDS) || !isOrderAlias(value.broker) ||
      !isOrderAlias(value.environment) || !isOrderAlias(value.accountId)) throw new TypeError("Invalid order account");
  return { broker: value.broker, environment: value.environment, accountId: value.accountId };
}

export function orderAccountKey(account: PhysicalBrokerAccount): string {
  return orderDigest(encodeIdentity("coreza.live.order.account", [account.broker, account.environment, account.accountId]));
}

export function readOrderSlot(value: unknown): OrderSlot {
  if (!hasExactFields(value, ["nodeId", "invocationPath", "effectSlot"]) || !isOrderAlias(value.nodeId) ||
      typeof value.effectSlot !== "number" || !isIdentityOrdinal(value.effectSlot)) throw new TypeError("Invalid order effect slot");
  const path = readIdentityList(value.invocationPath);
  if (path.length > 8) throw new TypeError("Order invocation path exceeds limit");
  const invocationPath = path.map((frame) => {
    if (!hasExactFields(frame, ["nodeId", "ordinal"]) || !isOrderAlias(frame.nodeId) ||
        typeof frame.ordinal !== "number" || !isIdentityOrdinal(frame.ordinal)) throw new TypeError("Invalid order invocation frame");
    return { nodeId: frame.nodeId, ordinal: frame.ordinal };
  });
  return { nodeId: value.nodeId, invocationPath, effectSlot: value.effectSlot };
}

export function deriveOrderAction(eventId: EventId, value: unknown): ActionIdentity {
  if (!isOrderDigest(eventId)) throw new TypeError("Invalid order event identity");
  const slot = readOrderSlot(value);
  const encoded = encodeIdentity("coreza.live.order.action", [
    eventId, slot.nodeId, slot.invocationPath.map(({ nodeId, ordinal }) => [nodeId, ordinal]), slot.effectSlot,
  ]);
  const actionId = createHash("sha256").update(encoded).digest("hex") as ActionId;
  return { version: 1, actionId, eventId, ...slot };
}

export function deriveOrderAttemptId(actionId: ActionId): string {
  return orderDigest("coreza.live.order.attempt.v1/" + actionId);
}

export function orderAmount(input: unknown, allowZero = false): string {
  if (typeof input !== "string" || input.length > 72 || /[^0-9.eE+-]/.test(input)) throw new TypeError("Expected exact order amount");
  const amount = decimal(input);
  if (amount.compare("0") < (allowZero ? 0 : 1)) throw new TypeError("Invalid order amount");
  const canonical = amount.toString();
  const [integer, fraction = ""] = canonical.split(".");
  if (integer.length > 30 || fraction.length > 18) throw new TypeError("Order amount exceeds bounds");
  return canonical;
}

export function resolveOrderRequest(value: unknown): ResolvedOrder {
  if (!hasExactFields(value, REQUEST_FIELDS)) throw new TypeError("Invalid order request fields");
  const { route, routeVersion, operation, targetOrderId, instrument, venue, segment, side,
    orderType, quantityKind, timeInForce } = value;
  if (!isOrderAlias(route) || !isOrderAlias(routeVersion) || !isOrderAlias(instrument) || !isOrderAlias(venue) ||
      !isOrderAlias(segment) || !isOrderAlias(orderType) || !isOrderAlias(quantityKind) || !isOrderAlias(timeInForce) ||
      (side !== "buy" && side !== "sell") ||
      (operation !== "submit" && operation !== "cancel" && operation !== "replace") ||
      (operation === "submit" ? targetOrderId !== null : !isOrderAlias(targetOrderId))) throw new TypeError("Invalid order request");
  const account = readOrderAccount(value.account);
  const request: SyntheticOrderRequest = { account, route, routeVersion, operation,
    targetOrderId: typeof targetOrderId === "string" ? targetOrderId : null, instrument, venue, segment, side,
    orderType, quantityKind, requestedQuantity: orderAmount(value.requestedQuantity), quantity: orderAmount(value.quantity),
    limitPrice: orderAmount(value.limitPrice), timeInForce, feeCap: orderAmount(value.feeCap, true) };
  const bytes = Buffer.from(JSON.stringify(request));
  if (bytes.length > MAX_ORDER_REQUEST_BYTES) throw new TypeError("Order request exceeds byte limit");
  const { broker, environment, accountId } = account;
  // Frame the fixed scalar fields and encode target presence separately from its value.
  const fingerprint = orderDigest(encodeIdentity("coreza.live.order.request", [
    broker, environment, accountId, route, routeVersion, operation, request.targetOrderId === null ? [] : [request.targetOrderId],
    instrument, venue, segment, side, orderType, quantityKind, request.requestedQuantity, request.quantity, request.limitPrice,
    timeInForce, request.feeCap,
  ]));
  return { request, fingerprint,
    artifact: { kind: "inline", version: account.broker === "synthetic" ? "synthetic-order-v1" : "native-order-v1", byteLength: bytes.length, digest: orderDigest(bytes),
      base64: bytes.toString("base64") } };
}
