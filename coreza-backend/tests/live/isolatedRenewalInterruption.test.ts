// Exercise manager orchestration only; actual Redis/journal and publisher
// failure boundaries are covered by the independently provisioned scenarios.
jest.mock("../../src/variables/ActivationRegistry", () => ({}));
jest.mock("../../src/repositories/LiveStrategiesRepository", () => ({}));
jest.mock("../../src/workers/FillSyncWorker", () => ({}));
jest.mock("../../src/services/WorkflowRunner", () => ({}));
jest.mock("../../src/workers/RunSyncService", () => ({
  RunSyncService: { getInstance: () => ({ requestProtectedPass: mockRequestPass }) },
}));
jest.mock("../../src/live/redis/redisOwnershipAuthority", () => ({
  openIsolatedRedisOwnershipAuthority: jest.fn(),
}));

import type { PublisherIdentity, ProducerRenewal } from "../../market-stream-service/ordered-source.cjs";
import type { SourceBinding } from "../../src/live/eventLedger";
import { openIsolatedRedisOwnershipAuthority, type IsolatedOwnershipOptions,
  type IsolatedRedisOwnershipAuthority } from "../../src/live/redis/redisOwnershipAuthority";
import { WorkflowRunnerManager } from "../../src/services/workflowRunnerManager";

const mockRequestPass = jest.fn();
const open = jest.mocked(openIsolatedRedisOwnershipAuthority);
type RenewalResult = Awaited<ReturnType<IsolatedRedisOwnershipAuthority["renewProducerGrant"]>>;

function fixture(result: RenewalResult) {
  const source: SourceBinding = {
    provenance: { activation: { tenantId: "tenant", workflowId: "workflow", reportingActivationId: "activation",
      workflowVersionId: "version", graphRevision: "1" }, streamKey: "stream", generation: "generation", consumerGroup: "group" },
    authority: { epoch: "epoch", database: 0 },
  };
  const opening = { control: JSON.stringify({ version: 2 }) } as PublisherIdentity;
  const closeReader = jest.fn();
  const closeAuthority = jest.fn();
  const renew = jest.fn().mockResolvedValue(result);
  open.mockResolvedValue({ close: closeAuthority, renewProducerGrant: renew } as unknown as IsolatedRedisOwnershipAuthority);
  const reader = { status: "ready", ownerId: "reader", close: closeReader,
    withOutcomeMaintenance: (_source: SourceBinding, work: () => Promise<string | null>) => work(),
  } as unknown as IsolatedRedisOwnershipAuthority;
  let request!: ProducerRenewal;
  const publisher = { continuity: () => opening, startRenewal: (callback: ProducerRenewal) => { request = callback; } };
  const adopt = jest.fn(async (candidate: string) => candidate);
  new WorkflowRunnerManager().startIsolatedProducerRenewal({} as IsolatedOwnershipOptions, source, reader, publisher);
  const run = () => request(opening, opening, new AbortController().signal, performance.now() + 10_000, adopt);
  return { source, run, renew, adopt, closeReader, closeAuthority };
}

beforeEach(() => { jest.clearAllMocks(); });

test.each([
  { kind: "uncertain" } as const,
  { kind: "no_write", reason: "pre_send" } as const,
  { kind: "no_write", reason: "script_conflict" } as const,
])("an unconfirmed renewal ($kind) closes the reader without another grant or adoption", async result => {
  const f = fixture(result);
  await expect(f.run()).rejects.toThrow("Producer renewal remains unconfirmed");
  expect(open).toHaveBeenCalledTimes(1);
  expect(f.renew).toHaveBeenCalledTimes(1);
  expect(f.adopt).not.toHaveBeenCalled();
  expect(f.closeReader).toHaveBeenCalledTimes(1);
  expect(f.closeAuthority).toHaveBeenCalledTimes(1);
  expect(mockRequestPass).toHaveBeenCalledWith(f.source);
});

test("a confirmed healthy renewal is adopted once", async () => {
  const f = fixture({ kind: "confirmed", control: "successor" });
  await expect(f.run()).resolves.toBe("successor");
  expect(open).toHaveBeenCalledTimes(1);
  expect(f.adopt).toHaveBeenCalledWith("successor", undefined);
  expect(f.closeReader).not.toHaveBeenCalled();
});

test("a proven no-write deferral does not close or adopt", async () => {
  const f = fixture({ kind: "deferred" });
  await expect(f.run()).resolves.toBeNull();
  expect(open).toHaveBeenCalledTimes(1);
  expect(f.adopt).not.toHaveBeenCalled();
  expect(f.closeReader).not.toHaveBeenCalled();
});

test("failed adoption interrupts without retrying renewal", async () => {
  const f = fixture({ kind: "confirmed", control: "successor" });
  f.adopt.mockRejectedValueOnce(new Error("lost adoption"));
  await expect(f.run()).rejects.toThrow("lost adoption");
  expect(open).toHaveBeenCalledTimes(1);
  expect(f.closeReader).toHaveBeenCalledTimes(1);
  expect(mockRequestPass).toHaveBeenCalledWith(f.source);
});
