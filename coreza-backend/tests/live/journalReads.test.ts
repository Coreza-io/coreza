import { buildLivePack } from "../../src/live/history/LiveArchivePack";
import { encodeLiveRecord, scopeDigest, type LiveScope } from "../../src/live/history/LiveHistoryCodec";
import { catalog, membership, objectKey, resolveJournal, type Progress } from "../../src/live/history/JournalCatalog";
import { archiveExportPage, exportState, journalDetail, journalPage, recentDashboard } from "../../src/live/history/JournalReads";
import { readVerifiedObject } from "../../src/infra/history/VerifiedStorage";

jest.mock("../../src/live/history/JournalCatalog", () => ({
  ...jest.requireActual("../../src/live/history/JournalCatalog"),
  catalog: jest.fn(),
  resolveJournal: jest.fn(),
}));
jest.mock("../../src/config/supabase", () => ({ supabase: {} }));
jest.mock("../../src/infra/history/VerifiedStorage", () => ({ readVerifiedObject: jest.fn() }));

const scope: LiveScope = {
  sink: "linked-runtime/v1", generation: "70000000-0000-4000-8000-000000000001",
  source: { authority: { epoch: "fixture", database: 0 }, provenance: {
    generation: "70000000-0000-4000-8000-000000000002", streamKey: "fixture:stream", consumerGroup: "fixture",
    activation: { tenantId: "70000000-0000-4000-8000-000000000003",
      workflowId: "70000000-0000-4000-8000-000000000004", reportingActivationId: "70000000-0000-4000-8000-000000000005",
      workflowVersionId: "70000000-0000-4000-8000-000000000006", graphRevision: "1" },
  } },
};
const owner = membership(scope);
const progress: Progress = { generation: scope.generation, version: scope.source.provenance.activation.workflowVersionId,
  mode: "journal_storage_v1", published: "2", cutoff: null, nodes: 2, edges: 1,
  epoch: 0, state: "open", binding: scopeDigest(scope), drained: false };
const readCatalog = jest.mocked(catalog);
const resolve = jest.mocked(resolveJournal);
const storage = jest.mocked(readVerifiedObject);
const time = "2026-01-01T00:00:00.000Z";
const originalKey = process.env.SUPABASE_SECRET_KEY;
const signal = () => new AbortController().signal;

beforeEach(() => {
  process.env.SUPABASE_SECRET_KEY = "isolated-test-key";
  jest.resetAllMocks();
  resolve.mockResolvedValue(progress);
});

afterAll(() => {
  if (originalKey === undefined) delete process.env.SUPABASE_SECRET_KEY;
  else process.env.SUPABASE_SECRET_KEY = originalKey;
});

async function packFixture() {
  const frames = ["1", "2"].map(sequence => encodeLiveRecord(scope, sequence, {
    entry: sequence + "-0", status: "failed", started_at: time, completed_at: time, node_count: 2, edge_count: 1,
    variable_revision: "0", error_message: "synthetic fixture", result: Buffer.from(JSON.stringify({ sequence })),
  }));
  const { metadata, bytes } = await buildLivePack(scope, "1", frames, 1);
  storage.mockImplementation(async (_path, len, _hash, _signal, target, range) => {
    if (!target || !range) throw new Error("Fixture expected a bounded read");
    bytes.copy(target, 0, range.offset, range.offset + len);
  });
  return { generation: scope.generation, source: scope.source, epoch: 0, name: "Fixture", directory: metadata,
    key: objectKey(scope.generation, metadata) };
}

test("signs the sort boundary and holds list and detail at the observed archive cutoff", async () => {
  const pack = await packFixture();
  readCatalog.mockResolvedValue([pack]);
  const first = await journalPage(owner, {}, signal());
  const [last] = first.rows;
  const query = { snapshot: first.snapshot, afterTime: last.started_at, afterId: last.id, afterToken: last.live_cursor };
  await expect(journalPage(owner, query, signal())).resolves.toMatchObject({ rows: [expect.objectContaining({ id: first.rows[1].id })] });
  await expect(journalPage(owner, { ...query, afterId: first.rows[1].id }, signal())).rejects.toMatchObject({ statusCode: 409 });
  await expect(journalPage(owner, { ...query, ascending: "1" }, signal())).rejects.toMatchObject({ statusCode: 409 });

  resolve.mockResolvedValue({ ...progress, published: "3" });
  await expect(journalDetail(owner.owner, last.id, owner.workflow, owner.activation, signal(), first.detailSnapshot))
    .resolves.toMatchObject({ id: last.id, execution_id: owner.activation });
  expect(readCatalog).toHaveBeenLastCalledWith("packs", expect.objectContaining({ cutoff: "2", run: last.id }), expect.anything());
  resolve.mockResolvedValue({ ...progress, state: "cleared", epoch: 1 });
  await expect(journalDetail(owner.owner, last.id, owner.workflow, owner.activation, signal(), first.detailSnapshot))
    .rejects.toMatchObject({ statusCode: 404 });
});

test("merges dashboard rows in exact time order and preserves the matching counts", async () => {
  const pack = await packFixture();
  const sql = { id: "10000000-0000-4000-8000-000000000001", started_at: "2026-01-01T00:00:00.000001+00:00",
    status: "success", completed_at: null, error_message: null, workflows: { name: "Fixture" } };
  readCatalog.mockResolvedValueOnce({ total: 3, success: 1, runs: [sql], packs: [pack] }).mockResolvedValueOnce([pack]);
  const response = await recentDashboard(owner.owner, signal());
  expect(response).toMatchObject({ total: 3, success: 1 });
  expect(response.runs.map(row => row.id)[0]).toBe(sql.id);
  expect(response.runs).toHaveLength(3);
});

test("exports archived results at a signed activation cutoff and rejects cursor reuse by another owner", async () => {
  const pack = await packFixture();
  readCatalog.mockResolvedValueOnce({ asOf: time,
    heads: [{ generation: scope.generation, activation: owner.activation, epoch: 0, cutoff: "2" }] }).mockResolvedValue([pack]);
  const { state, encode } = await exportState(owner.owner, owner.workflow, {}, undefined, signal());
  const cursor = encode({ ...state, journal: { index: 0, after: "0" } });
  const decoded = await exportState(owner.owner, owner.workflow, {}, cursor, signal());
  await expect(archiveExportPage(owner.owner, owner.workflow, decoded.state, signal())).resolves.toMatchObject({
    runs: [{ result: { sequence: "1" } }, { result: { sequence: "2" } }], next: null,
  });
  await expect(exportState("70000000-0000-4000-8000-000000000099", owner.workflow, {}, cursor, signal()))
    .rejects.toMatchObject({ statusCode: 409 });
});
