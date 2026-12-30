import { reconcileRetainedAlpacaOrder } from "../../brokers/alpaca/managedOrder";
import { countLive, observeLive, liveStage } from "../../utils/liveTiming";
import { isCanonicalUuid } from "../eventIdentity";
import { compactNativeFinancialArchive, listNativeReconciliationCandidates, nativeFinancialUnderPressure, type NativeReconciliationHint } from "./nativeFinancialAuthority";

const hints = new Map<string, NativeReconciliationHint>();
const retry = new Map<string, { due: number; delay: number; touched: number }>();
let timer: NodeJS.Timeout | undefined;
let controller: AbortController | undefined;
let tick: Promise<void> | undefined;

// Stream events only affect priority. The authenticated, retained account
// and exact broker order must still be confirmed by REST.
export function hintNativeTradeUpdate(userId: string, workflowId: string, data: unknown) {
  if (hints.size >= 256 || !data || typeof data !== "object" || !("type" in data) ||
      data.type !== "trade_updates" || !("order" in data)) return;
  const order = data.order;
  if (!order || typeof order !== "object" || !("source" in order) || order.source !== "alpaca" ||
      !("orderId" in order) || !isCanonicalUuid(order.orderId)) return;
  hints.set(`${userId}:${order.orderId}`, { userId, workflowId, orderId: order.orderId });
}

async function maintain(signal: AbortSignal) {
  const started = performance.now();
  await compactNativeFinancialArchive().catch(() => countLive("native_financial_retirement", "unconfirmed"));
  if (nativeFinancialUnderPressure()) {
    await compactNativeFinancialArchive().catch(() => countLive("native_financial_retirement", "unconfirmed"));
  }
  const pending = [...hints.values()].slice(0, 8);
  for (const { userId, orderId } of pending) hints.delete(`${userId}:${orderId}`);
  const candidates = await listNativeReconciliationCandidates(pending);
  const now = Date.now();
  for (const [id, timing] of retry) if (now - timing.touched > 20 * 60_000) retry.delete(id);
  const keys = new Set(pending.map(({ userId, orderId }) => `${userId}:${orderId}`));
  const prioritized = candidates.filter(item => keys.has(`${item.userId}:${item.orderId}`));
  const hinted = new Set(prioritized.map(item => item.id));
  const accounts = new Set<string>();
  for (const item of [...prioritized, ...candidates.filter(item => !hinted.has(item.id))]) {
    if (signal.aborted || accounts.size >= 4) break;
    if (accounts.has(item.accountKey) || (retry.get(item.id)?.due ?? 0) > now) continue;
    accounts.add(item.accountKey);
    const outcome = await reconcileRetainedAlpacaOrder(item, signal).catch(() => "unconfirmed");
    const delay = outcome === "settled" ? 30_000 : Math.min(600_000, (retry.get(item.id)?.delay ?? 15_000) * 2);
    const touched = Date.now();
    retry.set(item.id, { delay, due: touched + delay, touched });
    const disposition = outcome === "settled" || outcome === "open" ? outcome : "unconfirmed";
    countLive("native_financial_maintenance", disposition);
    observeLive(liveStage, { stage: "native_financial_reconciliation_lag", outcome: disposition },
      Math.max(0, touched - Number(item.entry.split("-", 1)[0])) / 1000);
    if (outcome === "settled") await compactNativeFinancialArchive().catch(() => countLive("native_financial_retirement", "unconfirmed"));
  }
  observeLive(liveStage, { stage: "native_financial_maintenance", outcome: "complete" }, (performance.now() - started) / 1000);
}

export function startNativeFinancialMaintenance() {
  if (timer) return;
  const active = controller = new AbortController();
  timer = setInterval(() => {
    if (!tick) tick = maintain(active.signal).catch(() => countLive("native_financial_maintenance", "unavailable"))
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
