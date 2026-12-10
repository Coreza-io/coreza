import { formatDurationMs, formatExecutionElapsed } from "@/utils/executionDuration";

describe("execution duration formatting", () => {
  it.each([[0, "<1 µs"], [0.0002, "<1 µs"], [0.0012, "1.2 µs"], [0.0142, "14.2 µs"],
    [0.218, "218 µs"], [1.234, "1.23 ms"], [1000, "1.0 s"]])("formats %s without premature rounding", (value, expected) => {
    expect(formatDurationMs(value)).toBe(expected);
  });

  it.each([undefined, null, NaN, Infinity, -1, "0.1"])("rejects missing or invalid timing %s", value => {
    expect(formatDurationMs(value)).toBe("—");
  });

  const started_at = "2026-12-10T12:00:00.000Z";
  const completed_at = started_at;
  it("prefers monotonic timing over identical wall-clock timestamps", () => {
    expect(formatExecutionElapsed({ started_at, completed_at, elapsed_ms: 0.218 })).toBe("218 µs");
    expect(formatExecutionElapsed({ started_at, completed_at, elapsed_ms: 0 })).toBe("<1 µs");
  });
  it("does not invent microsecond precision for legacy history", () => {
    expect(formatExecutionElapsed({ started_at, completed_at })).toBe("<1 ms (approx.)");
    expect(formatExecutionElapsed({ started_at, completed_at: "2026-12-10T12:00:00.012Z" })).toBe("12 ms");
    expect(formatExecutionElapsed({ started_at, completed_at: null })).toBe("—");
    expect(formatExecutionElapsed({ started_at, completed_at: "invalid" })).toBe("—");
    expect(formatExecutionElapsed({ started_at, completed_at: "2026-12-10T11:59:59.999Z" })).toBe("—");
  });
});
