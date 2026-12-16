import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { enrollIsolatedOwnershipJournal, IsolatedOwnershipJournal } from "../../src/live/redis/isolatedOwnershipJournal";
import { controlRecord, decodeControl, orderedScope } from "../../src/live/redis/orderedSourceRecovery";
import { financialTimingEnrollment } from "./fixtures/isolatedFinancialTimingEnrollment";
import {
  ORDERED_LEASE_MS, ISOLATED_FINANCIAL_TIMING, ISOLATED_FINANCIAL_LEASE_MS,
  ISOLATED_FINANCIAL_MAX_AGE_MS, ISOLATED_FINANCIAL_RUNWAY_MS, ISOLATED_FINANCIAL_RENEWAL_MS,
  ISOLATED_FINANCIAL_SCHEDULING_MS, ORDERED_ADOPTION_MS, ORDERED_TIMING, OUTCOME_ACK_BUDGET_MS,
  ISOLATED_FINANCIAL_IDLE_RUNWAY_MS, ISOLATED_FINANCIAL_SUCCESSOR_WINDOW_MS, isolatedFinancialSuccessorHasRunway,
  isolatedFinancialCandidateCutoff, isolatedFinancialDemandDeadline,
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
  test("idle renewal does not consume revisions merely to maintain unused admission runway", () => {
    const runway = ISOLATED_FINANCIAL_RUNWAY_MS;
    const idle = ISOLATED_FINANCIAL_IDLE_RUNWAY_MS;
    expect(idle).toBe(ISOLATED_FINANCIAL_RENEWAL_MS + ISOLATED_FINANCIAL_SCHEDULING_MS + CLOCK_TOLERANCE_MS);
    expect(idle).toBe(25_500);
    expect(isolatedFinancialRenewalDelay(120_000)).toBe(94_500);
    expect(isolatedFinancialRenewalDelay(idle + 1)).toBe(1);
    expect(isolatedFinancialRenewalDelay(idle)).toBe(0);
    for (const remaining of [0, -1, Infinity, NaN]) expect(isolatedFinancialRenewalDelay(remaining)).toBe(0);
    expect(isolatedFinancialHasRunway(runway + 1)).toBe(true);
    for (const remaining of [runway, runway - 1, 0, -1, Infinity, NaN])
      expect(isolatedFinancialHasRunway(remaining)).toBe(false);
    expect(isolatedFinancialSuccessorHasRunway(111_000, false)).toBe(true);
    expect(isolatedFinancialSuccessorHasRunway(111_000, true)).toBe(false);
    expect(isolatedFinancialSuccessorHasRunway(runway, true)).toBe(false);
    expect(isolatedFinancialSuccessorHasRunway(runway + 1, true)).toBe(true);
    expect(isolatedFinancialSuccessorHasRunway(idle, false)).toBe(false);
    // At admission's clock sample, already elapsed work is not reserved twice.
    expect(isolatedFinancialHasRunway(runway - 1_999, PUBLISHER_TIMING.totalMs - 2_000)).toBe(true);
    expect(isolatedFinancialHasRunway(runway - 2_000, PUBLISHER_TIMING.totalMs - 2_000)).toBe(false);
    expect(isolatedFinancialHasRunway(runway + 1, PUBLISHER_TIMING.totalMs + 1)).toBe(false);
    expect(isolatedFinancialHasRunway(runway + 1, -1)).toBe(false);
    const remainingAfterFullEventAndAck = runway - PUBLISHER_TIMING.totalMs - OUTCOME_ACK_BUDGET_MS;
    expect(remainingAfterFullEventAndAck).toBeGreaterThan(ISOLATED_FINANCIAL_RENEWAL_MS);
  });
  test("renewal demand reserves a complete new attempt inside original event freshness", () => {
    const ageNeeded = PUBLISHER_TIMING.totalMs + ISOLATED_FINANCIAL_IDLE_RUNWAY_MS;
    expect(ageNeeded).toBe(95_500);
    expect(isolatedFinancialDemandDeadline(10_000, 80_000)).toBeNull();
    expect(isolatedFinancialDemandDeadline(10_000, ageNeeded)).toBeNull();
    expect(isolatedFinancialDemandDeadline(10_000, ageNeeded + 1)).toBe(35_500);
    expect(isolatedFinancialDemandDeadline(10_000, 120_000)).toBe(35_500);
    expect(isolatedFinancialDemandDeadline(10_000, Infinity)).toBeNull();
    expect(isolatedFinancialDemandDeadline(NaN, 120_000)).toBeNull();
  });
  test("a demanded successor has a fixed post-sample cutoff, not a second full renewal budget", () => {
    expect(ISOLATED_FINANCIAL_SUCCESSOR_WINDOW_MS).toBe(8_500);
    const cutoff = isolatedFinancialCandidateCutoff(10_000, 120_000 - CLOCK_TOLERANCE_MS);
    expect(cutoff).toBe(15_000);
    // Same immutable expiry sampled later: the absolute cutoff is unchanged.
    expect(isolatedFinancialCandidateCutoff(12_000, 118_000 - CLOCK_TOLERANCE_MS)).toBe(cutoff);
    expect(isolatedFinancialCandidateCutoff(20_000, 110_000 - CLOCK_TOLERANCE_MS)).toBe(cutoff);
  });
});

const linuxTest = process.platform === "linux" ? test : test.skip;
linuxTest("the real journal binds the timing marker to exact financial enrollment and source control", async () => {
  const { manifest, source } = financialTimingEnrollment();
  const parent = await mkdtemp(join(await realpath(tmpdir()), "coreza-timing-test-"));
  try {
    await expect(enrollIsolatedOwnershipJournal(join(parent, "missing-financial"), { ...manifest, financial: undefined }))
      .rejects.toThrow("Isolated financial timing requires approved terminal financial enrollment");
    const directory = join(parent, "journal");
    const digest = await enrollIsolatedOwnershipJournal(directory, manifest);
    const journal = await IsolatedOwnershipJournal.open(directory, manifest, digest);
    const scope = journal.lookup(source);
    if (!scope || !orderedScope(scope)) throw new Error("Missing enrolled timing scope");
    const base = controlRecord(scope, digest, randomUUID());
    expect(base.timingProfile).toBe(ISOLATED_FINANCIAL_TIMING);
    const granted = { ...base, revision: "3" as const, lifecycle: "publishing" as const,
      producerFence: "1" as const, expiresAtMs: Date.now() + ISOLATED_FINANCIAL_LEASE_MS };
    expect(decodeControl(JSON.stringify(granted), base)).toEqual(granted);
    const { timingProfile, ...stripped } = granted;
    expect(decodeControl(JSON.stringify(stripped), base)).toBeNull();
    expect(decodeControl(JSON.stringify({ ...granted, maxAgeMs: 120_001 }), base)).toBeNull();
    const ordinary = financialTimingEnrollment(false);
    const ordinaryDir = join(parent, "ordinary");
    const ordinaryDigest = await enrollIsolatedOwnershipJournal(ordinaryDir, ordinary.manifest);
    const ordinaryJournal = await IsolatedOwnershipJournal.open(ordinaryDir, ordinary.manifest, ordinaryDigest);
    const ordinaryScope = ordinaryJournal.lookup(ordinary.source);
    if (!ordinaryScope || !orderedScope(ordinaryScope)) throw new Error("Missing ordinary scope");
    const ordinaryBase = controlRecord(ordinaryScope, ordinaryDigest, randomUUID());
    expect(ordinaryBase.timingProfile).toBeUndefined();
    expect(orderedLeaseCeiling(ordinaryBase.timingProfile, ordinaryBase.maxAgeMs)).toBe(30_000);
    expect(decodeControl(JSON.stringify({ ...ordinaryBase, timingProfile }), ordinaryBase)).toBeNull();
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});
