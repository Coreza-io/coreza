import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TrialArchive } from "../../scripts/live-history/TrialArchive";
import { TrialJournal } from "../../scripts/live-history/TrialJournal";
import { buildLivePack, readLiveDetails, readLiveIndex, verifyLivePack } from "../../src/live/history/LiveArchivePack";
import { encodeLiveRecord, MiB, MAX_FRAME, readLiveRecord, type LiveOutcome, type LiveScope } from "../../src/live/history/LiveHistoryCodec";
import { readAuthorityFixtureArgs, startOwnedAuthorityRedis } from "./fixtures/ownedAuthorityRedis";

const trial: LiveScope = {
  sink: "linked-trial/v1", generation: "70000000-0000-4000-8000-000000000001",
  source: { authority: { epoch: "fixture", database: 0 }, provenance: {
    generation: "70000000-0000-4000-8000-000000000002", streamKey: "fixture:stream", consumerGroup: "fixture",
    activation: { tenantId: "70000000-0000-4000-8000-000000000003",
      workflowId: "70000000-0000-4000-8000-000000000004", reportingActivationId: "70000000-0000-4000-8000-000000000005",
      workflowVersionId: "70000000-0000-4000-8000-000000000006", graphRevision: "1" },
  } },
};

function outcome(entry: string): LiveOutcome {
  return { entry, status: "failed", started_at: "2026-01-01T00:00:00.000Z", completed_at: "2026-01-01T00:00:00.000Z",
    node_count: 2, edge_count: 1, variable_revision: "0", error_message: "é".repeat(300) + entry, result: null };
}

function barrier() {
  let release!: () => void;
  const reached = new Promise<void>(resolve => { release = resolve; });
  return { reached, release };
}

test("reads each selected block once and retains repeated locators and tied timestamp ordering", async () => {
  const frames = ["1", "2"].map(s => encodeLiveRecord(trial, s, outcome(s + "-0")));
  const { metadata, bytes } = await buildLivePack(trial, "1", frames, 1);
  const read = jest.fn(async (offset: number, length: number) => bytes.subarray(offset, offset + length));
  const [first, second] = await readLiveIndex(trial, metadata, read);
  read.mockClear();
  const locators = [second, first, second];
  const messages = await readLiveDetails(trial, metadata, locators, read, detail => detail.data.error_message);
  expect(messages).toEqual(["2-0", "1-0", "2-0"].map(entry => outcome(entry).error_message));
  expect(read).toHaveBeenCalledTimes(1);
  expect(second.error_message).toBeNull();

  const foreign = { ...trial, generation: "70000000-0000-4000-8000-000000000007" };
  await expect(readLiveDetails(foreign, metadata, locators, read, detail => detail)).rejects.toThrow();
  await expect(readLiveDetails(trial, metadata, locators,
    async (offset, length) => bytes.subarray(offset, offset + length - 1), detail => detail)).rejects.toThrow();
});

test("runtime records preserve exact bytes and bind nonconsecutive Redis entries to independent bigint slots", () => {
  const scope: LiveScope = { ...trial, sink: "linked-runtime/v1" };
  const raw = Buffer.from('{ "decimal":"123.45678901234567890", "executionOrder":["Loop","Loop"], "text":"é" }');
  const input = { ...outcome("18446744073709551615-99"), result: raw };
  const slot = "9007199254740993";
  const frame = encodeLiveRecord(scope, slot, input);
  expect(readLiveRecord(scope, slot, frame).result).toEqual(raw);
  expect(() => readLiveRecord(trial, slot, frame)).toThrow();
  const absent = encodeLiveRecord(scope, "9007199254740994", { ...outcome("18446744073709551615-102"), result: undefined });
  expect(readLiveRecord(scope, "9007199254740994", absent).result).toBeUndefined();
});

test("large incompressible output round-trips exact result bytes and rejects corruption", async () => {
  const scope: LiveScope = { ...trial, sink: "linked-runtime/v1" };
  const result = Buffer.from(JSON.stringify({ blob: randomBytes(4 * MiB).toString("base64"), text: "é" }));
  const frame = encodeLiveRecord(scope, "1", { ...outcome("1-0"), result });
  expect(frame.length).toBeGreaterThan(4 * MiB);
  const { metadata, bytes } = await buildLivePack(scope, "1", [frame], 1);
  expect(metadata.count).toBe(1);
  const read = async (offset: number, length: number) => bytes.subarray(offset, offset + length);
  const locators = await readLiveIndex(scope, metadata, read);
  const [detail] = await readLiveDetails(scope, metadata, locators, read, row => row.result);
  expect(detail?.equals(result)).toBe(true);
  const corrupt = Buffer.from(bytes);
  corrupt[0] ^= 0xff;
  await expect(verifyLivePack(scope, metadata, corrupt)).rejects.toThrow();
  const oversize = Buffer.from(JSON.stringify({ blob: "x".repeat(MAX_FRAME - 30) }));
  expect(oversize.length).toBeLessThan(MAX_FRAME);
  expect(() => encodeLiveRecord(scope, "2", { ...outcome("2-0"), result: oversize })).toThrow();
});

const redisArgs = process.env.L5_FIXTURE_ARGS;
const qualifiedTest = redisArgs && process.platform === "linux" ? test : test.skip;

qualifiedTest("capture advances while upload is blocked and stale cleanup cannot release the new tail", async () => {
  const args: unknown = JSON.parse(redisArgs ?? "[]");
  if (!Array.isArray(args) || !args.every((value): value is string => typeof value === "string")) {
    throw new Error("Expected L5_FIXTURE_ARGS as a JSON array of strings");
  }
  const { port, approval } = readAuthorityFixtureArgs(args);
  const directory = await mkdtemp(join(await realpath(tmpdir()), "l5-prefix-"));
  const data = join(directory, "redis");
  await mkdir(data, { mode: 0o700 });
  const redis = await startOwnedAuthorityRedis(directory, data, port, approval, ["fixture:unused"], "fixture:stream", 16 * 1024 * 1024);
  const scope: LiveScope = { ...trial, generation: randomUUID(), source: { ...trial.source,
    authority: { epoch: redis.target.runId, database: 0 } } };
  const uploaded = barrier();
  const resumeUpload = barrier();
  let inFlight: Promise<void> | undefined;
  try {
    const journal = new TrialJournal(redis.oracle, scope, "blocked-upload");
    await journal.open(false);
    await journal.append(outcome("1-0"), 0);
    const archive = new TrialArchive(journal, directory, 1, 15_000, async () => {
      uploaded.release();
      await resumeUpload.reached;
    });
    inFlight = archive.tick(15_000);
    await Promise.race([uploaded.reached, inFlight]);
    await journal.append(outcome("2-0"), 15_001);
    expect(journal.state).toMatchObject({ captured: "2", sealed: "1", reclaimed: "0" });

    const current = new TrialJournal(redis.oracle, scope, "blocked-upload");
    await current.open(true);
    const recovered = new TrialArchive(current, directory, 1, 15_000);
    await recovered.recover();
    resumeUpload.release();
    await expect(inFlight).rejects.toThrow();
    expect(current.state).toMatchObject({ captured: "2", published: "1", reclaimed: "1" });
    const next = await current.describe("2");
    expect(await current.frames("2", "2", next.bytes)).toHaveLength(1);
    await recovered.tick(15_002, true);
    expect(await recovered.history()).toMatchObject({ complete: true, total: 2, watermark: "2" });
  } finally {
    resumeUpload.release();
    await inFlight?.catch(() => undefined);
    await redis.stop();
    await rm(directory, { recursive: true, force: true });
  }
});
