import { usesLocalAlpacaHistory } from "../src/marketData/AlpacaHistoricalFetch";

describe("Alpaca backtest history activation", () => {
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
  const originalMode = process.env.COREZA_ALPACA_HISTORY_MODE;

  afterEach(() => {
    Object.defineProperty(process, "platform", platformDescriptor);
    if (originalMode === undefined) delete process.env.COREZA_ALPACA_HISTORY_MODE;
    else process.env.COREZA_ALPACA_HISTORY_MODE = originalMode;
  });

  it.each(["win32", "linux", "darwin"])("enables Alpaca by default on %s", platform => {
    Object.defineProperty(process, "platform", { ...platformDescriptor, value: platform });
    delete process.env.COREZA_ALPACA_HISTORY_MODE;

    expect(usesLocalAlpacaHistory("alpaca")).toBe(true);
  });

  it.each(["windows-single-process-verified", "single-process", "disabled"])(
    "ignores obsolete mode setting %s",
    mode => {
      process.env.COREZA_ALPACA_HISTORY_MODE = mode;
      expect(usesLocalAlpacaHistory("alpaca")).toBe(true);
    },
  );

  it.each(["binance", "dhan", "schwab", ""])("does not enroll other providers: %s", provider => {
    expect(usesLocalAlpacaHistory(provider)).toBe(false);
  });
});
