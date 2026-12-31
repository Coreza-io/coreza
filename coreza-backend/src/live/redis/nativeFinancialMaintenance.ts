import { reconcileRetainedAlpacaOrder } from "../../brokers/alpaca/managedOrder";
import { isAlpacaClientOrderId } from "../../brokers/alpaca/http/operations";
import { countLive, measureLiveStage, observeLive, liveStage } from "../../utils/liveTiming";
import { isCanonicalUuid } from "../eventIdentity";
import { orderAmount } from "../orderIdentity";
import { listNativeReconciliationCandidates, sweepNativeFinancialArchive, type NativeReconciliationHint } from "./nativeFinancialAuthority";

const hints = new Map<string, NativeReconciliationHint>();
const retry = new Map<string, { due: number; delay: number; touched: number }>();
let timer: NodeJS.Timeout | undefined;
let controller: AbortController | undefined;
let tick: Promise<void> | undefined;
const terminalStatuses = new Set(["filled", "canceled", "expired", "rejected"]);
const hintKey = ({ userId, workflowId, orderId }: NativeReconciliationHint) => `${userId}:${workflowId}:${orderId}`;

// Stream events can prioritize an exact lookup. Only the authenticated REST
// response can confirm a retained action's outcome.
export function hintNativeTradeUpdate(userId: string, workflowId: string, data: unknown) {
  if (hints.size >= 256 || !data || typeof data !== "object" || !("type" in data) ||
      data.type !== "trade_updates" || !("order" in data)) return;
  const order = data.order;
  if (!order || typeof order !== "object" || !("source" in order) || order.source !== "alpaca" ||
      !("orderId" in order) || !isCanonicalUuid(order.orderId)) return;
  const status = "orderStatus" in order ? order.orderStatus : undefined;
  const clientId = "clientOrderId" in order ? order.clientOrderId : undefined;
  const raw = "rawOrderData" in order ? order.rawOrderData : undefined;
  const rawOrder = raw && typeof raw === "object" && "order" in raw ? raw.order : undefined;
  const quantity = rawOrder && typeof rawOrder === "object" && "filled_qty" in rawOrder ? rawOrder.filled_qty
    : "cumulativeFilledQty" in order ? order.cumulativeFilledQty : undefined;
  const price = rawOrder && typeof rawOrder === "object" && "filled_avg_price" in rawOrder ? rawOrder.filled_avg_price
    : undefined;
  const hint: NativeReconciliationHint = { userId, workflowId, orderId: order.orderId,
    clientOrderId: isAlpacaClientOrderId(clientId) ? clientId : undefined,
    terminalStatus: typeof status === "string" && terminalStatuses.has(status) ? status : undefined,
  };
  if (typeof quantity === "number" || typeof quantity === "string") {
    try { hint.filledQuantity = orderAmount(String(quantity), true); }
    catch { /* An unusable quantity provides no reconciliation hint. */ }
  }
  if (typeof price === "number" || typeof price === "string") {
    try { hint.averagePrice = orderAmount(String(price)); }
    catch { /* An unusable price provides no reconciliation hint. */ }
  }
  hints.set(hintKey(hint), hint);
}

async function maintain(signal: AbortSignal) {
  await sweepNativeFinancialArchive();
  const pending = [...hints.values()].slice(0, 8);
  const candidates = await measureLiveStage("native_financial_reconciliation_candidates", () => listNativeReconciliationCandidates(pending));
  const archiveHints = new Map(candidates.flatMap(({ id, account, workflowId, identity, archived }) =>
    archived && identity.orderId ? [[id, hintKey({ userId: account.userId, workflowId, orderId: identity.orderId })] as const] : []));
  const deferred = new Set(archiveHints.values());
  const now = Date.now();
  for (const [id, timing] of retry) if (now - timing.touched > 20 * 60_000) retry.delete(id);
  let processed = 0;
  for (const item of candidates) {
    if (signal.aborted || processed >= 4) break;
    if ((retry.get(item.id)?.due ?? 0) > now) continue;
    processed++;
    const key = archiveHints.get(item.id);
    const outcome = await reconcileRetainedAlpacaOrder(item, signal).catch(() => "unconfirmed");
    if (key !== undefined && (outcome === "settled" || outcome === "conflict")) deferred.delete(key);
    const delay = outcome === "settled" ? 30_000 : Math.min(600_000, (retry.get(item.id)?.delay ?? 15_000) * 2);
    const touched = Date.now();
    retry.set(item.id, { delay, due: touched + delay, touched });
    const disposition = outcome === "settled" || outcome === "open" ? outcome : "unconfirmed";
    countLive("native_financial_maintenance", disposition);
    observeLive(liveStage, { stage: "native_financial_reconciliation_lag", outcome: disposition },
      Math.max(0, touched - Number(item.entry.split("-", 1)[0])) / 1000);
  }
  for (const hint of pending) {
    const key = hintKey(hint);
    if (hints.get(key) !== hint) continue;
    hints.delete(key);
    // Requeue archive hints deferred by the cycle cap, backoff or an unconfirmed lookup.
    if (deferred.has(key)) hints.set(key, hint);
  }
}

export function startNativeFinancialMaintenance() {
  if (timer) return;
  const active = controller = new AbortController();
  timer = setInterval(() => {
    if (!tick) tick = measureLiveStage("native_financial_maintenance", () => maintain(active.signal),
      () => active.signal.aborted ? "cancelled" : "complete", active.signal)
      .catch(() => countLive("native_financial_maintenance", "unavailable"))
      .finally(() => { tick = undefined; });
  }, 15_000);
  timer.unref();
}

export async function stopNativeFinancialMaintenance() {
  clearInterval(timer);
  timer = undefined;
  controller?.abort();
  await tick;
  retry.clear();
  hints.clear();
}
