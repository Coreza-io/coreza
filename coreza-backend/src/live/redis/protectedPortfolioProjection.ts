import { decimal } from "../../portfolio/decimal";
import { calculatePositionFill, cashAfterQuoteFill, type OpenCost } from "../../portfolio/fillAccounting";
import type { ProtectedPortfolioSettlement } from "../../simulation/PortfolioManager";
import { financialAllocation, hasRecoveryCapacity, MAX_FINANCIAL_ACTIONS, recoveryTerms, settledOrderPredecessors,
  type FinancialEnrollment, type FinancialScope, type FinancialState } from "./orderIntentState";
import { hasPreparedAbortDispute, isPreparedAbort, MAX_RECOVERY_EVENTS, MAX_RECOVERY_GRANTS } from "./orderRecovery";

type Economics = Pick<ProtectedPortfolioSettlement,
  "instrument" | "venue" | "base" | "quote" | "cash" | "position" | "realized" | "fees" | "ready" |
  "readinessReason" | "available" | "orders">;

/** Accepts only the full decoded book after the authority verifies its witnesses. */
export function projectProtectedPortfolio(enrollment: FinancialEnrollment, scope: FinancialScope,
  state: FinancialState): Economics | null {
  const allocation = financialAllocation(enrollment, scope);
  const book = state.recovery;
  if (!allocation || !book || allocation.account.routes.length !== 1 ||
      scope.admission?.kind !== "ordered_synthetic_v2") return null;
  const accountOrders = Object.values(state.actions).filter(order => order.accountKey === allocation.accountKey);
  const releasedAt = new Map(book.events.flatMap((event, index) =>
    event.kind === "complete" ? [[event.actionId, index] as const] : []));
  const orders = accountOrders.filter(order => order.activationRoot === scope.root).sort((left, right) => {
    const byPredecessor = left.settledBefore!.length - right.settledBefore!.length;
    if (byPredecessor) return byPredecessor;
    const leftId = left.intent.action.actionId, rightId = right.intent.action.actionId;
    const byRelease = (releasedAt.get(leftId) ?? book.events.length) - (releasedAt.get(rightId) ?? book.events.length);
    if (byRelease) return byRelease;
    return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
  });
  const economicOrder = orders.find(order => !isPreparedAbort(book.orders[order.intent.action.actionId]));
  const terms = economicOrder && recoveryTerms(enrollment, scope, economicOrder, state);
  if (economicOrder && !terms?.settlement) return null;
  const market = terms ? allocation.account.instruments.find(item =>
    item.instrument === terms.request.instrument && item.venue === terms.request.venue) :
    allocation.account.instruments.length === 1 ? allocation.account.instruments[0] : undefined;
  if (!market) return null;
  const { instrument, venue, base, quote } = market;
  if (allocation.owned.some(item => item.asset !== base && item.asset !== quote && item.quantity !== "0")) return null;
  const quantity = allocation.owned.find(item => item.asset === base)?.quantity ?? "0";
  const basis = allocation.openingBasis?.find(item => item.asset === base);
  if (quantity !== "0" && !basis) return null;
  let position: OpenCost | null = basis ? { quantity, cost: basis.cost, entryFees: basis.entryFees,
    entryOrderId: basis.entryOrderId, entryTime: basis.entryTime, realized: "0" } : null;
  let cash = allocation.owned.find(item => item.asset === quote)?.quantity ?? "0";
  let realized = decimal("0"), fees = decimal("0");
  for (const order of orders) {
    const view = book.orders[order.intent.action.actionId];
    if (!view?.fills.length) continue;
    if (!order.attempt || !view.allocation) return null;
    for (const { fill } of view.fills) {
      const { quantity, notional, fee } = fill.economics;
      const applied = calculatePositionFill(position ?? undefined, fill.side, quantity, notional, fee, fill.nativeOrderId,
        new Date(fill.executedAtMs).toISOString());
      position = applied.position ?? null;
      cash = cashAfterQuoteFill(cash, fill.side, notional, fee).toString();
      realized = realized.add(applied.realized);
      fees = fees.add(fee);
    }
    const receipt = view.allocation;
    // Legacy receipts can contain aggregate realized P&L on the open position.
    if (receipt.cash !== cash || receipt.realized !== realized.toString() || receipt.fees !== fees.toString() ||
        receipt.position?.quantity !== position?.quantity || receipt.position?.cost !== position?.cost ||
        receipt.position?.entryFees !== position?.entryFees || receipt.position?.entryOrderId !== position?.entryOrderId ||
        receipt.position?.entryTime !== position?.entryTime) return null;
  }

  const accountBlock = state.blocks[allocation.accountKey];
  const accountBlocked = !!accountBlock || hasPreparedAbortDispute(book, allocation.accountKey) || accountOrders.some(order =>
    order.unknown || book.orders[order.intent.action.actionId]?.block);
  const hold = (order: typeof accountOrders[number]) =>
    book.orders[order.intent.action.actionId]?.remaining ?? order.intent.reservation.debits;
  const residual = (asset: string, owned: string, risk: "base" | "quote") => {
    const balance = allocation.account.balances.find(item => item.asset === asset)!;
    let physical = decimal(balance.spendable), available = decimal(owned);
    for (const order of accountOrders) {
      const view = book.orders[order.intent.action.actionId];
      const reserved = hold(order).find(item => item.asset === asset)?.quantity ?? "0";
      physical = physical.add(view?.risk[risk] ?? "0").sub(reserved);
      if (order.activationRoot === scope.root) available = available.sub(reserved);
    }
    // Keep physical account balances private. An insufficient physical cap
    // makes allocation availability unknown to this reader.
    return available.compare("0") >= 0 && physical.compare(available) >= 0 ? available.toString() : null;
  };
  const baseAvailable = residual(base, position?.quantity ?? "0", "base");
  const quoteAvailable = residual(quote, cash, "quote");
  const available = accountBlocked || baseAvailable === null || quoteAvailable === null ? null :
    { base: baseAvailable, quote: quoteAvailable };
  const exhausted = Object.keys(state.actions).length >= MAX_FINANCIAL_ACTIONS || !hasRecoveryCapacity(state) ||
    (book.grant?.fence ?? 0) >= MAX_RECOVERY_GRANTS || book.events.length >= MAX_RECOVERY_EVENTS;
  const readinessReason = accountBlocked ? "account_blocked" : !available ? "allocation_unavailable" :
    exhausted ? "capacity_exhausted" : settledOrderPredecessors(state, allocation.accountKey) === null ? "reservation_pending" : null;

  return { instrument, venue, base, quote, cash, position, realized: realized.toString(), fees: fees.toString(),
    ready: readinessReason === null, readinessReason, available, orders: orders.map(order => {
      const { actionId } = order.intent.action;
      const view = book.orders[actionId];
      const blocked = !!view?.block || hasPreparedAbortDispute(book, allocation.accountKey, actionId) ||
        (accountBlock?.reason === "identity_conflict" && accountBlock.actionId === actionId);
      const status = blocked ? "blocked" : order.unknown ? "unknown" :
        isPreparedAbort(view) ? "not_submitted" : !order.attempt ? "prepared" : view?.lifecycle ?? "authorized";
      return { actionId, attemptId: order.attempt?.attemptId ?? null, clientOrderId: order.intent.clientOrderId,
        nativeOrderId: view?.nativeOrderId ?? null, status, released: view?.released ?? false, hold: hold(order),
        fills: view?.fills.map(({ id }) => id) ?? [], fillHead: view?.fills.at(-1)?.obligation ?? null,
        quantity: view?.totals.quantity ?? "0", notional: view?.totals.notional ?? "0", fee: view?.totals.fee ?? "0" };
    }) };
}
