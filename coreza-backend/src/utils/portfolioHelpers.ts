/**
 * Coreza - Open-source trading workflow automation platform
 * Copyright (C) 2026 Coreza-io
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License v3.0.
 *
 * See the LICENSE file for details.
 */

import type { Position, SimBroker } from "../backtest/simBroker";
import { toPercent } from "./barParser";

export interface FormattedPosition extends Position {
  unrealizedPnlPct: number;
  realizedPnlPct: number;
}

export interface PositionQueryPayload {
  positions: FormattedPosition[];
  has_position: boolean;
  count: number;
  /** @deprecated Use positions[0] instead. */
  position: FormattedPosition | null;
}

/**
 * Format a position with PnL percentages as separate fields.
 * Does NOT overwrite the original unrealizedPnl / realizedPnl (keeps them as currency values).
 */
export function formatPositionWithPnlPercent(position: Position): FormattedPosition {
  const costBasis = Math.abs(position.avgFillPrice * position.quantity);
  return {
    ...position,
    unrealizedPnlPct: toPercent(position.unrealizedPnl, costBasis),
    realizedPnlPct: toPercent(position.realizedPnl, costBasis),
  };
}

/** Build the stable get_position response shared by backtest and broker modes. */
export function shapePositionQuery(
  positions: readonly Position[],
): PositionQueryPayload {
  const formattedPositions = positions.map(formatPositionWithPnlPercent);

  return {
    positions: formattedPositions,
    has_position: formattedPositions.length > 0,
    count: formattedPositions.length,
    position: formattedPositions[0] ?? null,
  };
}

/** Format the common valuation fields using the equity supplied by the caller. */
export function buildPortfolioSnapshot<Cash extends number | Record<string, number>>(state: {
  cash: Cash;
  positions: readonly Position[];
  cumulativeRealizedPnl: number;
  totalEquity: number;
  peakEquity: number;
}) {
  const positions: FormattedPosition[] = [];
  let positionsValue = 0;
  let unrealizedPnl = 0;
  for (const position of state.positions) {
    positions.push(formatPositionWithPnlPercent(position));
    positionsValue += position.marketValue;
    unrealizedPnl += position.unrealizedPnl;
  }

  return {
    cash: state.cash,
    positions,
    positions_count: positions.length,
    positions_value: positionsValue,
    unrealized_pnl: unrealizedPnl,
    realized_pnl: state.cumulativeRealizedPnl,
    total_equity: state.totalEquity,
    peak_equity: state.peakEquity,
  };
}

export function getBacktestPortfolioSnapshot(simBroker: SimBroker) {
  const state = simBroker.getPortfolioState();
  const positions = Object.values(state.positions);
  const initialCapital = simBroker.getConfig().initialCapital;
  const totalEquity = state.cash + positions.reduce((sum, position) => sum + position.marketValue, 0);
  const snapshot = buildPortfolioSnapshot({ ...state, positions, totalEquity });
  return {
    ...snapshot,
    initial_capital: initialCapital,
    unrealized_pnl_pct: toPercent(snapshot.unrealized_pnl, initialCapital),
    realized_pnl_pct: toPercent(snapshot.realized_pnl, initialCapital),
    drawdown_pct: state.peakEquity > 0
      ? ((state.peakEquity - totalEquity) / state.peakEquity) * 100
      : 0,
    net_profit: state.cumulativeRealizedPnl,
  };
}
