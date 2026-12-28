import { createHmac, timingSafeEqual } from "node:crypto";
import client from "prom-client";
import { protectedHistorySourceDigest } from "../protectedDelivery";
import { isCanonicalUuid } from "../eventIdentity";
import { createError } from "../../middleware/errorHandler";
import { readVerifiedObject } from "../../infra/history/VerifiedStorage";
import { readDirectory, readLiveDetails, readLiveIndex, type LiveDirectory, type LiveDetail } from "./LiveArchivePack";
import { scopeDigest, type LiveScope, type LiveSummary } from "./LiveHistoryCodec";
import { catalog, membership, objectKey, resolveJournal, type Owner, type Progress } from "./JournalCatalog";

type Pack = Pick<LiveScope, "generation" | "source"> & { directory: LiveDirectory; key: string; epoch: number; name: string; protectedSource?: string | null };
type Page = {
  status?: string; ascending?: string; dateFrom?: string; dateTo?: string;
  barFrom?: string; barTo?: string; barSymbol?: string; hideWarmup?: string;
  snapshot?: string; continuation?: string; afterTime?: string; afterId?: string; afterToken?: string;
};
const missing = () => createError("Live history unavailable", 404);
const stale = () => Object.assign(createError("Live history changed. Refresh and retry.", 409),
  { code: "HISTORY_SNAPSHOT_RESTART" });
const latency = new client.Histogram({ name: "coreza_live_journal_read_seconds", help: "Published live history read latency" });
let active = 0;
async function bounded<T>(action: () => Promise<T>) {
  if (active >= 3) throw createError("Live history busy", 429);
  const done = latency.startTimer();
  active++;
  try { return await action(); } finally { active--; done(); }
}

function openPack(pack: Pack, owner: string, signal: AbortSignal) {
  const scope: LiveScope = { source: pack.source, generation: pack.generation, sink: "linked-runtime/v1" };
  const d = readDirectory(scope, JSON.stringify(pack.directory));
  const member = membership(scope);
  if (member.owner !== owner || pack.key !== objectKey(scope.generation, d) ||
      (pack.protectedSource && pack.protectedSource !== protectedHistorySourceDigest(scope.source))) throw stale();
  const read = async (offset: number, length: number) => {
    const part = [d.index, ...d.blocks].find(p => p.offset === offset && p.bytes === length);
    if (!part) throw stale();
    const payload = Buffer.alloc(length);
    await readVerifiedObject("live-history/" + pack.key, length, part.hash, signal, payload, { offset, total: d.bytes });
    return payload;
  };
  return { scope, member, d, read };
}

function compare(a: LiveSummary, b: LiveSummary) {
  return a.started_at.localeCompare(b.started_at) || a.id.localeCompare(b.id);
}

function signToken(payload: string, context: readonly unknown[]) {
  const key = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) throw stale();
  const mac = createHmac("sha256", key).update(JSON.stringify(["live-history/v1", ...context, payload])).digest("base64url");
  return payload + "." + mac;
}

function verifyToken(token: string, context: readonly unknown[]) {
  // Page boundaries contain the fractional seconds of an ISO timestamp.
  const separator = token.lastIndexOf(".");
  if (separator < 1) throw stale();
  const payload = token.slice(0, separator);
  const expected = Buffer.from(signToken(payload, context));
  if (expected.length !== Buffer.byteLength(token) || !timingSafeEqual(expected, Buffer.from(token))) throw stale();
  return payload;
}

function visibilityContext(owner: Owner, generation: Progress) {
  return ["detail", owner, generation.generation, generation.epoch];
}

export function journalPage(owner: Owner, q: Page, signal: AbortSignal) {
  return bounded(async () => {
    const g = await resolveJournal(owner, signal);
    if (!g || g.state === "cleared") throw missing();
    const { snapshot, continuation, afterId, afterTime, afterToken, ...filters } = q;
    const context = [owner, g.generation, g.epoch, filters];
    const cutoff = snapshot ? verifyToken(snapshot, [...context, "snapshot"]) : g.published;
    if (BigInt(cutoff) > BigInt(g.published)) throw stale();
    if (afterId && (!afterToken || verifyToken(afterToken, [...context, "page", cutoff]) !== afterTime + "/" + afterId)) throw stale();
    const scanContext = [...context, "scan", afterTime, afterId];
    const [boundary, offset] = continuation ? verifyToken(continuation, scanContext).split(":") : [cutoff, "0"];
    if (boundary !== cutoff) throw stale();
    const skip = Number(offset);
    const ascending = q.ascending === "1";
    let { dateFrom: from, dateTo: to } = q;
    if (afterTime) {
      const afterMs = Date.parse(afterTime);
      if (ascending && (!from || afterMs > Date.parse(from))) from = afterTime;
      // Pack timestamps carry milliseconds. Retain ties at the boundary.
      if (!ascending && (!to || afterMs < Date.parse(to))) to = new Date(afterMs + 1).toISOString();
    }
    const canMatch = !q.barFrom && !q.barTo && !q.barSymbol && q.status !== "pending" && q.status !== "running";
    const packs = canMatch ? await catalog<Pack[]>("packs", { ...owner, ascending, cutoff, skip, from, to }, signal) : [];
    const rows: LiveSummary[] = [];
    for (const pack of packs.slice(0, 4)) {
      const { scope, d, read } = openPack(pack, owner.owner, signal);
      if (pack.generation !== g.generation || scopeDigest(scope) !== g.binding || pack.epoch !== g.epoch) throw stale();
      for (const row of await readLiveIndex(scope, d, read)) {
        if ((q.status && q.status !== "all" && q.status !== row.status) || q.barFrom || q.barTo || q.barSymbol ||
            (q.dateFrom && Date.parse(row.started_at) < Date.parse(q.dateFrom)) ||
            (q.dateTo && Date.parse(row.started_at) >= Date.parse(q.dateTo))) continue;
        const delta = afterTime ? Date.parse(row.started_at) - Date.parse(afterTime) || row.id.localeCompare(afterId!) : undefined;
        if (delta === undefined || (ascending ? delta > 0 : delta < 0)) rows.push(row);
      }
    }
    if (canMatch && !packs.length && cutoff !== "0" && !skip && !from && !to) throw stale();
    const current = await resolveJournal(owner, signal);
    if (current?.generation !== g.generation || current.epoch !== g.epoch || current.state === "cleared" ||
        (g.binding !== null && current.binding !== g.binding)) throw stale();
    rows.sort((a, b) => ascending ? compare(a, b) : compare(b, a));
    return {
      rows: rows.slice(0, 20).map(row => ({ ...row,
        live_cursor: signToken(row.started_at + "/" + row.id, [...context, "page", cutoff]) })),
      snapshot: signToken(cutoff, [...context, "snapshot"]),
      detailSnapshot: signToken(cutoff, visibilityContext(owner, g)),
      readSource: "remote",
      more: packs[4] && { token: signToken(cutoff + ":" + (skip + 4), scanContext),
        nextBound: ascending ? packs[4].directory.startedMin : packs[4].directory.startedMax } };
  });
}

function unpackDetail(pack: Pack, scope: LiveScope, { data, result, summary }: LiveDetail) {
  const member = membership(scope);
  let value = result ? JSON.parse(result.toString()) : result;
  let errorMessage = data.error_message;
  if (pack.protectedSource) {
    const activation = scope.source.provenance.activation;
    if (!value || value.version !== "live-full/v1" || value.sourceDigest !== pack.protectedSource ||
        value.tenantId !== activation.tenantId || value.workflowId !== activation.workflowId ||
        value.activationId !== activation.reportingActivationId || value.workflowVersionId !== activation.workflowVersionId ||
        value.runId !== data.run || value.eventId !== data.event || value.entryId !== data.entry ||
        value.startedAt !== data.started_at || value.completedAt !== data.completed_at || value.status !== data.status ||
        (value.errorMessage !== null && typeof value.errorMessage !== "string")) throw stale();
    errorMessage = value.errorMessage;
    value = value.result;
  }
  return {
    ...summary, error_message: errorMessage, variable_revision: data.variable_revision,
    result: value,
    workflow_version_id: scope.source.provenance.activation.workflowVersionId,
    source_workflow_revision: Number(scope.source.provenance.activation.graphRevision),
    nodes: null, edges: null, node_clusters: [], scope_kind: "workflow", scope_cluster_id: null,
    scope_snapshot: { streamHistoryActivationId: member.activation },
  };
}

export function journalDetail(owner: string, run: string, workflow?: string, activation?: string,
  signal = AbortSignal.timeout(25_000), detailSnapshot?: string) {
  return bounded(async () => {
    if (!isCanonicalUuid(owner) || !isCanonicalUuid(run)) throw missing();
    let cutoff: string | undefined;
    if (detailSnapshot) {
      if (!workflow || !activation) throw stale();
      const member = { owner, workflow, activation };
      const generation = await resolveJournal(member, signal);
      if (!generation || generation.state === "cleared") throw missing();
      cutoff = verifyToken(detailSnapshot, visibilityContext(member, generation));
      if (BigInt(cutoff) > BigInt(generation.published)) throw stale();
    }
    const packs = await catalog<Pack[]>("packs", { owner, workflow, activation, run, cutoff, limit: 2 }, signal);
    if (!packs.length) return null;
    if (packs.length !== 1) throw stale();
    const pack = packs[0];
    const { scope, member, d, read } = openPack(pack, owner, signal);
    if ((workflow && workflow !== member.workflow) || (activation && activation !== member.activation)) throw stale();
    const locator = (await readLiveIndex(scope, d, read)).find(row => row.id === run);
    if (!locator) throw stale();
    const [event] = await readLiveDetails(scope, d, [locator], read,
      detail => unpackDetail(pack, scope, detail), { signal });
    const current = await resolveJournal(member, signal);
    if (current?.generation !== scope.generation || current.binding !== d.scope || current.epoch !== pack.epoch || current.state === "cleared" ||
        (current.protectedSource ?? null) !== (pack.protectedSource ?? null)) throw stale();
    return event;
  });
}

type RecentRun = { id: string; started_at: string; status: string; completed_at: string | null;
  error_message: string | null; workflows: { name: string } };
type DashboardCounts = { total: number; success: number };

function recentOrder(a: RecentRun, b: RecentRun) {
  const milliseconds = Date.parse(b.started_at) - Date.parse(a.started_at);
  // SQL timestamps retain microseconds. Pack dates already have millisecond precision.
  const micros = (time: string) => Number((/\.(\d+)/.exec(time)?.[1] ?? "").padEnd(6, "0").slice(3, 6));
  return milliseconds || micros(b.started_at) - micros(a.started_at) || b.id.localeCompare(a.id);
}

// Each omitted pack has at least 50 distinct runs ahead of it, including ties.
async function readRecentPacks(owner: string, packs: Pack[], signal: AbortSignal, workflow?: string) {
  const newest: RecentRun[] = [];
  for (const pack of packs) {
    if (newest.length === 50 && newest[49].started_at > pack.directory.startedMax) break;
    const { scope, d, read } = openPack(pack, owner, signal);
    for (const row of await readLiveIndex(scope, d, read)) newest.push({ ...row, workflows: { name: pack.name } });
    newest.sort(recentOrder);
    newest.splice(50);
  }
  if (packs.length) {
    // Recheck this snapshot's membership without invalidating it on a concurrent append.
    const keys = packs.map(p => p.key);
    const current = await catalog<Pack[]>("packs", { owner, workflow, limit: 50, keys }, signal);
    if (current.length !== keys.length || current.some((p, i) => p.key !== keys[i] || p.epoch !== packs[i].epoch)) throw stale();
  }
  return newest;
}

export function recentJournal(owner: string, workflow?: string) {
  return bounded(async () => {
    const signal = AbortSignal.timeout(25_000);
    const packs = await catalog<Pack[]>("packs", { owner, workflow, limit: 50 }, signal);
    return readRecentPacks(owner, packs, signal, workflow);
  });
}

export function recentDashboard(owner: string, signal: AbortSignal) {
  return bounded(async () => {
    const { total, success, runs, packs } = await catalog<DashboardCounts & { runs: RecentRun[]; packs: Pack[] }>(
      "dashboardSnapshot", { owner }, signal);
    const journal = await readRecentPacks(owner, packs, signal);
    return { total, success, runs: [...runs, ...journal].sort(recentOrder).slice(0, 50) };
  });
}

type ExportWindow = { from?: string; to?: string };
type ExportHead = { generation: string; activation: string; epoch: number; cutoff: string };
type ExportState = ExportWindow & {
  asOf: string;
  heads: ExportHead[];
  sql: { time: string; id: string } | null;
  journal: { index: number; after: string } | null;
};

export async function exportState(owner: string, workflow: string, window: ExportWindow, token: string | undefined, signal: AbortSignal) {
  const context = ["export", owner, workflow];
  const encode = (state: ExportState) => signToken(Buffer.from(JSON.stringify(state)).toString("base64url"), context);
  if (token) {
    const state = JSON.parse(Buffer.from(verifyToken(token, context), "base64url").toString("utf8")) as ExportState;
    return { state, encode };
  }
  const { asOf, heads } = await catalog<{ asOf: string; heads: ExportHead[] }>("exportHeads", { owner, workflow, ...window }, signal);
  if (heads.length > 128) throw createError("Export spans too many activations. Select a shorter date range.", 413);
  const state: ExportState = { ...window, asOf, heads, sql: null, journal: null };
  return { state, encode };
}

export function archiveExportPage(owner: string, workflow: string, state: ExportState, signal: AbortSignal) {
  return bounded(async () => {
    if (!state.journal) throw stale();
    const { index, after } = state.journal;
    const head = state.heads[index];
    if (!head) return { runs: [], next: null };
    const member = { owner, workflow, activation: head.activation };
    const requireHead = async () => {
      const g = await resolveJournal(member, signal);
      if (!g || g.generation !== head.generation || g.epoch !== head.epoch || g.state === "cleared" ||
          BigInt(g.published) < BigInt(head.cutoff)) throw stale();
      return g;
    };
    const g = await requireHead();
    const nextHead = state.heads[index + 1] ? { index: index + 1, after: "0" } : null;
    const [pack] = await catalog<Pack[]>("packs", { ...member, limit: 1, cutoff: head.cutoff,
      afterSeq: after, from: state.from, to: state.to }, signal);
    if (!pack) {
      if (!state.from && !state.to && after !== head.cutoff) throw stale();
      await requireHead();
      return { runs: [], next: nextHead };
    }
    const { scope, d, read } = openPack(pack, owner, signal);
    if (pack.generation !== head.generation || pack.epoch !== head.epoch || d.scope !== g.binding ||
        (!state.from && !state.to && BigInt(d.first) > BigInt(after) + 1n)) throw stale();
    // One decoded result block per response. Advance past filtered rows without losing the next block.
    const rows = (await readLiveIndex(scope, d, read)).filter(row =>
      BigInt(row.sequence) > BigInt(after) &&
      (!state.from || Date.parse(row.started_at) >= Date.parse(state.from)) &&
      (!state.to || Date.parse(row.started_at) < Date.parse(state.to)));
    const locators = rows.filter(row => row.block === rows[0]?.block).slice(0, 20);
    const runs = await readLiveDetails(scope, d, locators, read, detail => unpackDetail(pack, scope, detail), { signal });
    const through = rows.length > locators.length ? locators[locators.length - 1].sequence : d.last;
    await requireHead();
    return { runs, next: through === head.cutoff ? nextHead : { index, after: through } };
  });
}
