import type Redis from "ioredis";
import { retireUnexecutedMarketData } from "../src/utils/streamStopRetirement";

const server = "a".repeat(40);
const mockCache = { options: { db: 0 }, info: jest.fn() };
jest.mock("../src/config/redis", () => ({
  getRedisCache: () => mockCache,
  marketStreamRoute: () => "fixture",
}));
jest.mock("../src/utils/streamHistoryGate", () => ({
  streamHistoryRedisIdentity: "string.match(redis.call('INFO', 'server'), 'run_id:(%w+)')",
  STOP_RETIREMENT_FIELD: "stopRetirement",
}));

const stop = {
  userId: "user", workflowId: "workflow", activationId: "activation",
  graph: "version:1", stopToken: "stop-owner", route: "fixture",
};

function fixture() {
  const connection = {
    options: { db: 0 },
    eval: jest.fn(),
    info: jest.fn().mockResolvedValue(`run_id:${server}\r\n`),
    call: jest.fn(async (command: string) => command === "CLIENT" ? 1 : [1, 0]),
  };
  return { connection, client: connection as unknown as Redis };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockCache.info.mockResolvedValue(`run_id:${server}\r\n`);
});

test("pending retirement retries the same batch after an unconfirmed fsync", async () => {
  const { connection, client } = fixture();
  const pending = { ...stop, pending: { ids: ["2-0", "1-0"], binding: "reader" } };
  connection.eval.mockResolvedValueOnce([2, "attempt-1"]).mockResolvedValueOnce([2, "attempt-2"]);
  connection.call.mockImplementationOnce(async () => 1).mockImplementationOnce(async () => [0, 0]);
  await expect(retireUnexecutedMarketData(client, pending)).rejects.toThrow("durability unconfirmed");
  await expect(retireUnexecutedMarketData(client, { ...pending, stopToken: "retry-owner" })).resolves.toBe(2);
  expect(connection.eval).toHaveBeenCalledTimes(2);
  const [first, retry] = connection.eval.mock.calls;
  expect(first.slice(16)).toEqual(["1-0", "2-0"]);
  expect(retry.slice(16)).toEqual(first.slice(16));
  expect(retry[15]).not.toBe(first[15]);
  // Pending evidence is never cleared by the reader.
  expect(first[11]).toBe("pending");
  expect(retry[11]).toBe("pending");
});

test("unread retirement clears its exact receipt only after a successful fsync", async () => {
  const { connection, client } = fixture();
  connection.eval.mockResolvedValueOnce([1, "tail-1"]).mockResolvedValueOnce([1, "tail-2"]).mockResolvedValueOnce(1);
  connection.call.mockImplementationOnce(async () => 1).mockImplementationOnce(async () => [0, 0]);
  await expect(retireUnexecutedMarketData(client, stop)).rejects.toThrow("durability unconfirmed");
  expect(connection.eval).toHaveBeenCalledTimes(1);
  await expect(retireUnexecutedMarketData(client, { ...stop, stopToken: "retry-owner" })).resolves.toBe(1);
  expect(connection.eval).toHaveBeenCalledTimes(3);
  expect(connection.eval.mock.calls[1][11]).toBe("tail");
  expect(connection.eval.mock.calls[2][11]).toBe("clear");
  expect(connection.eval.mock.calls[2][12]).toBe("tail-2");
});

test("a zero-row pending-receipt handoff is fsynced before clearing", async () => {
  const { connection, client } = fixture();
  connection.eval.mockResolvedValueOnce([0, "handoff"]).mockResolvedValueOnce(1);
  await expect(retireUnexecutedMarketData(client, stop)).resolves.toBe(0);
  expect(connection.call).toHaveBeenCalledWith("WAITAOF", 1, 0, 1000);
  expect(connection.eval.mock.calls[1][12]).toBe("handoff");
});

test("a rejected proof performs no durability or clear operation", async () => {
  const { connection, client } = fixture();
  connection.eval.mockResolvedValueOnce(-1);
  await expect(retireUnexecutedMarketData(client, stop)).rejects.toThrow("not proven");
  expect(connection.call).not.toHaveBeenCalledWith("WAITAOF", 1, 0, 1000);
  expect(connection.eval).toHaveBeenCalledTimes(1);
});

test("a changed connection cannot clear a tail receipt", async () => {
  const { connection, client } = fixture();
  connection.eval.mockResolvedValueOnce([1, "tail"]);
  connection.call.mockImplementationOnce(async () => 1)
    .mockImplementationOnce(async () => [1, 0])
    .mockImplementationOnce(async () => 2);
  await expect(retireUnexecutedMarketData(client, stop)).rejects.toThrow("source changed");
  expect(connection.eval).toHaveBeenCalledTimes(1);
});

test("a split Redis database cannot mutate retirement state", async () => {
  const { connection, client } = fixture();
  connection.options.db = 1;
  await expect(retireUnexecutedMarketData(client, stop)).rejects.toThrow("common Redis target");
  expect(connection.eval).not.toHaveBeenCalled();
});
