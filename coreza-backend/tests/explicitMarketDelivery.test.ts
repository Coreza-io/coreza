const mockReader = {
  options: { db: 0 },
  connect: jest.fn(), xgroup: jest.fn().mockResolvedValue(1), xpending: jest.fn().mockResolvedValue([0]),
  disconnect: jest.fn(), xack: jest.fn(), xreadgroup: jest.fn(),
};
const mockMarket = { eval: jest.fn() };
const mockGate = jest.fn();
jest.mock("../src/utils/streamHistoryGate", () => ({ streamHistoryGate: mockGate }));
const mockEngine = {
  initialize: jest.fn(),
  getGraph: () => ({ entryNodeIds: [], getOutgoingEdges: () => [] }),
  resetForNextBar: jest.fn(), clearNodeTiming: jest.fn(), setRunId: jest.fn(), setLiveTiming: jest.fn(),
  setVariableEventId: jest.fn(), preloadResults: jest.fn(), executeFromEntries: jest.fn(), destroy: jest.fn(),
};
const mockOutcome = jest.fn();
jest.mock("../src/config/redis", () => ({
  hasMarketStream: true, marketGeneration: () => 1, marketStreamRoute: () => "fixture",
  verifyMarketReader: jest.fn(), getRedisQueue: () => ({ scan: async () => ["0", []] }),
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
  mockEngine.executeFromEntries.mockImplementation(async (_input, _entries, reportCheckpoint) => {
    reportCheckpoint?.("no_write_needed");
    return { success: true };
  });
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
  mockEngine.executeFromEntries.mockImplementationOnce(async (_input, _entries, reportCheckpoint) => {
    reportCheckpoint?.("confirmed");
    return { success: false, error: { message: "failed" } };
  });
  mockOutcome.mockResolvedValueOnce(true);
  const runner: any = new WorkflowRunner("workflow", "owner", [], [], "activation");
  await runner.executeMessage(item);
  expect(mockReader.xack).toHaveBeenCalledTimes(1);
});

test.each(["missing", "lost reply"])("a recorded outcome with an unconfirmed ACK (%s) requires reconciliation", async mode => {
  mockOutcome.mockResolvedValueOnce(true);
  if (mode === "lost reply") mockReader.xack.mockRejectedValueOnce(new Error("timeout"));
  else mockReader.xack.mockResolvedValueOnce(0);
  const runner = new WorkflowRunner("workflow", "owner", [], [], "activation");
  const internal = runner as unknown as { executeMessage(input: typeof item): Promise<unknown> };
  await expect(internal.executeMessage(item)).rejects.toThrow("Live acknowledgement uncertain");
  expect(mockOutcome).toHaveBeenCalledTimes(1);
  expect(mockReader.xack).toHaveBeenCalledTimes(1);
  expect(runner.requiresRecovery).toBe(true);
});

test.each(["confirmed", "no_write_needed"])("a %s checkpoint and recorded outcome ACK once", async checkpoint => {
  mockEngine.executeFromEntries.mockImplementationOnce(async (_input, _entries, reportCheckpoint) => {
    reportCheckpoint?.(checkpoint);
    return { success: true };
  });
  mockOutcome.mockResolvedValueOnce(true);
  const runner = new WorkflowRunner("workflow", "owner", [], [], "activation");
  const internal = runner as unknown as { executeMessage(input: typeof item): Promise<void> };
  await internal.executeMessage(item);
  expect(mockReader.xack).toHaveBeenCalledTimes(1);
  expect(runner.requiresRecovery).toBe(false);
});

test.each<[string, string[]]>([
  ["missing", []],
  ["unconfirmed", ["unconfirmed"]],
  ["inapplicable", ["not_applicable"]],
  ["invalid", ["unknown"]],
  ["duplicate", ["unconfirmed", "confirmed"]],
])("a %s checkpoint report preserves the outcome and does not ACK", async (_case, reports) => {
  mockEngine.executeFromEntries.mockImplementationOnce(async (_input, _entries, reportCheckpoint) => {
    for (const report of reports) reportCheckpoint?.(report);
    return { success: true };
  });
  mockOutcome.mockResolvedValueOnce(true);
  const runner = new WorkflowRunner("workflow", "owner", [], [], "activation");
  const internal = runner as unknown as { executeMessage(input: typeof item): Promise<void> };
  await expect(internal.executeMessage(item)).rejects.toThrow("Indicator checkpoint unconfirmed");
  expect(mockOutcome).toHaveBeenCalledWith("owner", expect.any(String), "success", { success: true },
    expect.objectContaining({ checkpointUnconfirmedEntry: item.messageId }));
  expect(mockReader.xack).not.toHaveBeenCalled();
  expect(runner.requiresRecovery).toBe(true);
});

test("a thrown execution cannot use its earlier checkpoint report to ACK", async () => {
  mockEngine.executeFromEntries.mockImplementationOnce(async (_input, _entries, reportCheckpoint) => {
    reportCheckpoint?.("confirmed");
    throw new Error("Execution rejected");
  });
  const runner = new WorkflowRunner("workflow", "owner", [], [], "activation");
  const internal = runner as unknown as { executeMessage(input: typeof item): Promise<void> };
  await expect(internal.executeMessage(item)).rejects.toThrow("Indicator checkpoint unconfirmed");
  expect(mockOutcome).not.toHaveBeenCalled();
  expect(mockReader.xack).not.toHaveBeenCalled();
});

test("local route check requires no per-event Redis request", () => {
  const runner: any = new WorkflowRunner("workflow", "owner", [], [], "activation");
  expect(() => runner.verifyRoute("42-0")).not.toThrow();
  expect(mockReader.xreadgroup).not.toHaveBeenCalled();
});

const reference = { workflow_version_id: "version", source_workflow_revision: "7" };

test("an initialized idle owner confirms the guarded runner marker before its first read", async () => {
  const runner = new WorkflowRunner("workflow", "owner", [], [], "activation", reference);
  mockGate.mockResolvedValue("closed");
  mockMarket.eval.mockResolvedValueOnce(1);
  await runner.initialize();
  await runner.stop("token");
  expect(mockReader.xgroup).toHaveBeenCalledWith("CREATECONSUMER", expect.any(String),
    "strategy-group:activation", "consumer-workflow-activation");
  expect(mockReader.xreadgroup).not.toHaveBeenCalled();
  expect(mockGate).toHaveBeenCalledWith("owner", "workflow", "activation", "verifyStop", "token", "version:7");
  expect(mockMarket.eval).toHaveBeenCalledWith(expect.stringMatching(/XINFO[\s\S]*XPENDING[\s\S]*CREATECONSUMER.*coreza:runner-stopped/),
    1, expect.any(String), "strategy-group:activation", "consumer-workflow-activation", "write");
  expect(runner.requiresRecovery).toBe(false);
});

test("an interrupted read requires reconciliation and cannot publish a marker", async () => {
  const runner = new WorkflowRunner("workflow", "owner", [], [], "activation", reference);
  mockGate.mockResolvedValue("open");
  await expect(runner.start()).rejects.toThrow("Live group read uncertain");
  mockGate.mockResolvedValue("closed");
  await expect(runner.stop("token")).rejects.toThrow("reconciliation");
  expect(runner.requiresRecovery).toBe(true);
  expect(mockMarket.eval).not.toHaveBeenCalled();
});

test.each(["active", "not-started"])("local stop cannot attest a cutoff (%s)", async mode => {
  const runner = new WorkflowRunner("workflow", "owner", [], [], "activation", reference);
  if (mode === "active") {
    await runner.initialize();
    mockGate.mockResolvedValue("open");
    Object.assign(runner, { running: true, activeMessage: Promise.resolve() });
  }
  await runner.stop();
  expect(mockMarket.eval).not.toHaveBeenCalled();
});
