export const PSR_DESCRIPTION = "Confidence that the strategy’s Sharpe ratio exceeds the annual benchmark of 1, estimated from the backtest returns.";

const fiatCurrencies = new Set(
  (Intl as typeof Intl & { supportedValuesOf?: (key: "currency") => string[] })
    .supportedValuesOf?.("currency") ?? ["USD"],
);

export function createBacktestMoneyFormatter(
  currency?: string | null,
  maximumFractionDigits = 2,
  notation: "standard" | "compact" = "standard",
) {
  const code = currency?.trim().toUpperCase();
  const options: Intl.NumberFormatOptions = { maximumFractionDigits, notation };
  const fiat = code && fiatCurrencies.has(code);
  const formatter = new Intl.NumberFormat(undefined, fiat ? { ...options, style: "currency", currency: code } : options);
  return (value?: number | null) => {
    if (value == null || !Number.isFinite(value)) return "—";
    const amount = formatter.format(value);
    return code && !fiat ? `${amount} ${code}` : amount;
  };
}
