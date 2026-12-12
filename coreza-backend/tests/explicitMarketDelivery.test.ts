const mockReader = { disconnect: jest.fn(), xack: jest.fn(), xreadgroup: jest.fn() };
const mockMarket = { xgroup: jest.fn() };
const mockEngine = {
  getGraph: () => ({ entryNodeIds: [], getOutgoingEdges: () => [] }),
  resetForNextBar: jest.fn(), clearNodeTiming: jest.fn(), setRunId: jest.fn(), setLiveTiming: jest.fn(),
  setVariableEventId: jest.fn(), preloadResults: jest.fn(), executeFromEntries: jest.fn(), destroy: jest.fn(),
};
const mockOutcome = jest.fn();
jest.mock("../src/config/redis", () => ({
  hasMarketStream: true, marketGeneration: () => 1, marketStreamRoute: () => "fixture",
  createDedicatedStreamConnection: () => mockReader, getMarketStreamRedis: () => mockMarket,
}));
jest.mock("../src/engine", () => ({ WorkflowEngine: class { constructor() { return mockEngine; } } }));
jest.mock("../src/workers/FillSyncWorker", () => ({ FillSyncWorker: { flushWorkflow: jest.fn().mockResolvedValue(undefined) } }));
jest.mock("../src/repositories/LiveStrategiesRepository", () => ({ LiveStrategiesRepository: {} }));
jest.mock("../src/simulation/PortfolioManager", () => ({ PortfolioManager: { retireInstance: jest.fn() } }));
jest.mock("../src/utils/redisRunStorage", () => ({
  createRunInRedis: async () => true, updateRunStatusInRedis: mockOutcome,
}));
import { WorkflowRunner } from "../src/services/WorkflowRunner";

const item = { messageId: "42-0", payload: { status: "valid", envelope: { data: {} } } };
beforeEach(() => {
  jest.clearAllMocks();
  mockReader.xack.mockResolvedValue(1);
  mockReader.xreadgroup.mockRejectedValue(new Error("Unexpected extra read"));
  mockEngine.executeFromEntries.mockResolvedValue({ success: true });
});

test.each(["false", "throw"])("unconfirmed outcome (%s) leaves the batch pending", async mode => {
  if (mode === "throw") mockOutcome.mockRejectedValueOnce(new Error("timeout"));
  else mockOutcome.mockResolvedValueOnce(false);
  const runner: any = new WorkflowRunner("workflow", "owner", [], [], "activation");
  runner.running = true;
  const fields = ["event", JSON.stringify(item.payload.envelope)];
  mockReader.xreadgroup.mockResolvedValueOnce([["stream", [["42-0", fields], ["43-0", fields]]]]);
  await expect(runner.pollLoop()).rejects.toThrow("Terminal outcome unconfirmed");
  expect(mockEngine.executeFromEntries).toHaveBeenCalledTimes(1);
  expect(mockReader.xack).not.toHaveBeenCalled();
});

test("a recorded workflow failure can be acknowledged", async () => {
  mockEngine.executeFromEntries.mockResolvedValueOnce({ success: false, error: { message: "failed" } });
  mockOutcome.mockResolvedValueOnce(true);
  const runner: any = new WorkflowRunner("workflow", "owner", [], [], "activation");
  await runner.executeMessage(item);
  expect(mockReader.xack).toHaveBeenCalledTimes(1);
});

test("local route check requires no per-event Redis request", () => {
  const runner: any = new WorkflowRunner("workflow", "owner", [], [], "activation");
  expect(() => runner.verifyRoute("42-0")).not.toThrow();
  expect(mockReader.xreadgroup).not.toHaveBeenCalled();
});

test.each(["idle", "active", "interrupted", "not-started"])("clean stop evidence is conservative (%s)", async mode => {
  const runner: any = new WorkflowRunner("workflow", "owner", [], [], "activation");
  runner.running = mode !== "not-started";
  runner.interrupted = mode === "interrupted";
  if (mode === "active") runner.activeMessage = Promise.resolve();
  runner.cleanupRunnerKeys = jest.fn().mockResolvedValue(undefined);
  await runner.stop();
  if (mode === "idle") {
    expect(mockMarket.xgroup).toHaveBeenCalledWith("CREATECONSUMER", expect.any(String), "strategy-group:activation", "coreza:runner-stopped");
  } else expect(mockMarket.xgroup).not.toHaveBeenCalled();
});
