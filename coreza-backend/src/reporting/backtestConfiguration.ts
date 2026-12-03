import { DEFAULT_SIM_BROKER_CONFIG, type SimBrokerConfig } from "../backtest/simBroker/interfaces";
import type { BacktestStatisticsConfig } from "./backtestStatistics";

export interface BacktestConfigurationSnapshot {
  version: 1;
  initial_capital: number;
  start_date: string;
  end_date: string;
  data_timezone: string;
  asset_type: string | null;
  provider: string;
  feed: string | null;
  symbols: string[];
  interval: string;
  warmup_days: number;
  adjustment: string | null;
  include_extended_hours?: boolean | null;
  fill_model: SimBrokerConfig["fillModel"];
  commission_model: SimBrokerConfig["commissionModel"];
  commission_value: number;
  slippage_model: SimBrokerConfig["slippageModel"];
  slippage_value: number;
  allow_short: boolean;
  base_currency: string | null;
  quote_currency: string | null;
  statistics: BacktestStatisticsConfig;
}

function readNumber(input: unknown, fallback: number, label: string, minimum: "positive" | "nonnegative"): number {
  const value = typeof input === "string" ? input.trim() : input;
  if (value == null || value === "") return fallback;
  const parsed = typeof value === "number" || (typeof value === "string" && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value))
    ? Number(value) : NaN;
  if (!Number.isFinite(parsed) || parsed < 0 || (minimum === "positive" && parsed === 0)) {
    throw new Error(`${label} must be a finite ${minimum === "positive" ? "positive" : "nonnegative"} number`);
  }
  return parsed;
}

function readModel<T extends string>(input: unknown, fallback: T, models: readonly T[], label: string): T {
  if (input == null || (typeof input === "string" && input.trim() === "")) return fallback;
  const model = models.find(value => value === input);
  if (!model) throw new Error(`Invalid ${label}. Choose ${models.join(", ")}.`);
  return model;
}

export function resolveSimulatorCosts(params: Record<string, unknown>) {
  const defaults = DEFAULT_SIM_BROKER_CONFIG;
  const fillModel = readModel(params.fill_model, defaults.fillModel, ["immediate", "next_bar_open"], "fill model");
  const commissionModel = readModel(params.commission_model, defaults.commissionModel, ["none", "per_share", "percentage", "fixed"], "commission model");
  const slippageModel = readModel(params.slippage_model, defaults.slippageModel, ["none", "fixed", "percentage"], "slippage model");
  const commissionValue = readNumber(params.commission_value, defaults.commissionValue, "Commission", "nonnegative");
  const slippageValue = readNumber(params.slippage_value, defaults.slippageValue, "Slippage", "nonnegative");
  return {
    initialCapital: readNumber(params.initial_capital, defaults.initialCapital, "Initial capital", "positive"),
    fillModel,
    commissionModel,
    commissionValue: commissionModel === "none" ? 0 : commissionValue,
    slippageModel,
    slippageValue: slippageModel === "none" ? 0 : slippageValue,
    allowShort: params.allow_short === true || params.allow_short === "true",
  };
}
