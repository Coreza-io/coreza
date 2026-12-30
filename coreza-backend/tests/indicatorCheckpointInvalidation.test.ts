import { IndicatorStateManager } from "../src/engine/indicatorStateManager";

const mockRedis = { del: jest.fn(), scan: jest.fn(), get: jest.fn(), set: jest.fn() };
jest.mock("../src/config/redis", () => ({ getRedisCache: () => mockRedis }));

beforeEach(() => {
  jest.resetAllMocks();
});

test("a rejected DEL remains an unresolved checkpoint after local state is gone", async () => {
  const manager = new IndicatorStateManager();
  manager.warmUpSync("indicator", "sma", { period: 2 }, []);
  mockRedis.del.mockRejectedValueOnce(new Error("Reply lost"));
  await expect(manager.invalidate("indicator")).rejects.toThrow("Reply lost");
  expect(manager.getStateSync("indicator")).toBeNull();
  expect(manager.hasPendingInvalidations).toBe(true);
  expect(manager.checkpointUncertainties).toBe(1);
  await expect(manager.flushToRedis()).resolves.toBe("pending");
  await expect(manager.getState("indicator")).rejects.toThrow("unresolved");
  expect(mockRedis.get).not.toHaveBeenCalled();
});

test.each([0, 1])("DEL %d confirms a deletion-only checkpoint", async reply => {
  const manager = new IndicatorStateManager();
  mockRedis.del.mockResolvedValueOnce(reply);
  await manager.invalidate("indicator");
  expect(manager.checkpointChanges).toBe(1);
  expect(manager.hasPendingInvalidations).toBe(false);
  await expect(manager.flushToRedis()).resolves.toBe("empty");
});

test("an empty-L1 scope clear keeps its obligation after a malformed SCAN", async () => {
  const manager = new IndicatorStateManager();
  mockRedis.scan.mockResolvedValueOnce(["not-a-cursor", []]);
  await expect(manager.clearExecutionScope("user", "workflow", "run")).rejects.toThrow("scan was not confirmed");
  expect(manager.hasPendingInvalidations).toBe(true);
  expect(mockRedis.del).not.toHaveBeenCalled();
  await expect(manager.flushToRedis()).resolves.toBe("pending");
});

test("a delayed DEL does not clear a newer write generation", async () => {
  const manager = new IndicatorStateManager();
  let confirmDelete!: (count: number) => void;
  mockRedis.del.mockReturnValueOnce(new Promise<number>(resolve => { confirmDelete = resolve; }));
  const removing = manager.invalidate("indicator");
  const replacement = manager.warmUpSync("indicator", "sma", { period: 2 }, []);
  mockRedis.set.mockResolvedValueOnce("OK");
  const writing = manager.setState("indicator", replacement);
  expect(manager.hasPendingInvalidations).toBe(true);
  confirmDelete(1);
  await removing;
  await expect(writing).resolves.toBe("confirmed");
  expect(manager.getStateSync("indicator")).toBe(replacement);
  expect(mockRedis.del.mock.invocationCallOrder[0]).toBeLessThan(mockRedis.set.mock.invocationCallOrder[0]);
});

test("a partial scope DEL retains the scope and prevents stale reads", async () => {
  const manager = new IndicatorStateManager();
  const prefix = "indicator:userId:user:workflowId:workflow:executionId:run:";
  mockRedis.scan.mockResolvedValueOnce(["12", [prefix + "one"]])
    .mockResolvedValueOnce(["0", [prefix + "two"]]);
  mockRedis.del.mockResolvedValueOnce(1).mockResolvedValueOnce(undefined);
  await expect(manager.clearExecutionScope("user", "workflow", "run")).rejects.toThrow("deletion was not confirmed");
  await expect(manager.flushToRedis()).resolves.toBe("pending");
  await expect(manager.getState(prefix + "two")).rejects.toThrow("scope invalidation is unresolved");
  expect(mockRedis.get).not.toHaveBeenCalled();
});
