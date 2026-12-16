import {
  ORDERED_LEASE_MS, ISOLATED_FINANCIAL_TIMING, ISOLATED_FINANCIAL_LEASE_MS,
  ISOLATED_FINANCIAL_MAX_AGE_MS, ISOLATED_FINANCIAL_RUNWAY_MS, ISOLATED_FINANCIAL_RENEWAL_MS,
  ISOLATED_FINANCIAL_SCHEDULING_MS, ORDERED_ADOPTION_MS, ORDERED_TIMING, OUTCOME_ACK_BUDGET_MS,
  FINANCIAL_OUTCOME_TIMING as PUBLISHER_TIMING, isolatedFinancialHasRunway, isolatedFinancialRenewalDelay, orderedLeaseCeiling,
} from "../../market-stream-service/ordered-source.cjs";
import {
  LEASE_MS, RENEW_MS, CLOCK_TOLERANCE_MS, OWNERSHIP_QUEUE_MS, ADMISSION_WORK_MS, FINANCIAL_OUTCOME_TIMING,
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
    expect(timing).toBe(PUBLISHER_TIMING);
    expect(OUTCOME_ACK_BUDGET_MS).toBe(16_000);
    expect(RENEW_MS).toBe(10_000);
    expect(ISOLATED_FINANCIAL_RENEWAL_MS - ORDERED_ADOPTION_MS)
      .toBeGreaterThanOrEqual(3 * ORDERED_TIMING.commandMs + OWNERSHIP_QUEUE_MS + ADMISSION_WORK_MS);
    expect(ISOLATED_FINANCIAL_RUNWAY_MS).toBe(timing.totalMs + OUTCOME_ACK_BUDGET_MS +
      ISOLATED_FINANCIAL_RENEWAL_MS + ISOLATED_FINANCIAL_SCHEDULING_MS + CLOCK_TOLERANCE_MS);
    expect(ISOLATED_FINANCIAL_RUNWAY_MS).toBeLessThan(ISOLATED_FINANCIAL_LEASE_MS);
  });
  test("admission and renewal use the same strict boundary", () => {
    const runway = ISOLATED_FINANCIAL_RUNWAY_MS;
    expect(isolatedFinancialHasRunway(runway + 1)).toBe(true);
    expect(isolatedFinancialRenewalDelay(runway + 1)).toBe(1);
    for (const remaining of [runway, runway - 1, 0, -1, Infinity, NaN]) {
      expect(isolatedFinancialHasRunway(remaining)).toBe(false);
      expect(isolatedFinancialRenewalDelay(remaining)).toBe(0);
    }
    expect(isolatedFinancialRenewalDelay(120_000)).toBe(120_000 - runway);
    const remainingAfterFullEventAndAck = runway - PUBLISHER_TIMING.totalMs - OUTCOME_ACK_BUDGET_MS;
    expect(remainingAfterFullEventAndAck).toBeGreaterThan(ISOLATED_FINANCIAL_RENEWAL_MS);
  });
});
