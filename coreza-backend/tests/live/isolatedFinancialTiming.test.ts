import {
  ORDERED_LEASE_MS, ISOLATED_FINANCIAL_TIMING, ISOLATED_FINANCIAL_LEASE_MS,
  ISOLATED_FINANCIAL_MAX_AGE_MS, ISOLATED_FINANCIAL_RUNWAY_MS, orderedLeaseCeiling,
} from "../../market-stream-service/ordered-source.cjs";
import {
  LEASE_MS, RENEW_MS, CLOCK_TOLERANCE_MS, OWNERSHIP_QUEUE_MS, FINANCIAL_OUTCOME_TIMING,
} from "../../src/live/redis/ownershipTransitions";

describe("isolated financial timing contract", () => {
  test("normal and unmarked grants retain 30 seconds, even with a long event-age bound", () => {
    expect(LEASE_MS).toBe(30_000);
    expect(ORDERED_LEASE_MS).toBe(30_000);
    expect(orderedLeaseCeiling(undefined, 120_000)).toBe(30_000);
  });
  test("only the explicit fixed synthetic profile provides the extended lease", () => {
    expect(orderedLeaseCeiling(ISOLATED_FINANCIAL_TIMING, ISOLATED_FINANCIAL_MAX_AGE_MS)).toBe(120_000);
    expect(ISOLATED_FINANCIAL_LEASE_MS).toBe(120_000);
    expect(ISOLATED_FINANCIAL_MAX_AGE_MS).toBe(120_000);
    for (const age of [30_000, 119_999, 120_001, NaN, "120000", undefined]) {
      expect(orderedLeaseCeiling(ISOLATED_FINANCIAL_TIMING, age)).toBe(0);
    }
    for (const profile of [null, "", "continuous_v1", "isolated_financial_v2", 120_000]) {
      expect(orderedLeaseCeiling(profile, 120_000)).toBe(0);
    }
  });
  test("longest branch and independent ACK/renewal fit the approved grant", () => {
    const timing = FINANCIAL_OUTCOME_TIMING;
    expect(timing.afterAdmissionMs).toBe(59_000);
    expect(timing.totalMs).toBe(70_000);
    expect(timing.afterAdmissionMs).toBeGreaterThan(LEASE_MS);
    expect(timing.totalMs + OWNERSHIP_QUEUE_MS + 15_000 + RENEW_MS + CLOCK_TOLERANCE_MS)
      .toBeLessThan(ISOLATED_FINANCIAL_RUNWAY_MS);
    expect(ISOLATED_FINANCIAL_RUNWAY_MS).toBeLessThan(ISOLATED_FINANCIAL_LEASE_MS);
  });
});
