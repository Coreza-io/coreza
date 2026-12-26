import { createHmac, timingSafeEqual } from "node:crypto";
import client from "prom-client";
import { isCanonicalUuid } from "../eventIdentity";
import { createError } from "../../middleware/errorHandler";
import { readVerifiedObject } from "../../infra/history/VerifiedStorage";
import { readDirectory, readLiveDetails, readLiveIndex, type LiveDirectory } from "./LiveArchivePack";
import { scopeDigest, type LiveScope, type LiveSummary } from "./LiveHistoryCodec";
import { catalog, membership, objectKey, resolveJournal, type Owner } from "./JournalCatalog";

type Pack = Pick<LiveScope, "generation" | "source"> & { directory: LiveDirectory; key: string; epoch: number; name: string };
type Page = {
  status?: string; ascending?: string; dateFrom?: string; dateTo?: string;
  barFrom?: string; barTo?: string; barSymbol?: string; hideWarmup?: string;
  snapshot?: string; continuation?: string; afterTime?: string; afterId?: string;
};
const missing = () => createError("Live history unavailable", 404);
const stale = () => createError("Live history changed. Refresh and retry.", 409);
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
  if (member.owner !== owner || pack.key !== objectKey(scope.generation, d)) throw stale();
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

export function journalPage(owner: Owner, q: Page, signal: AbortSignal) {
  return bounded(async () => {
    const g = await resolveJournal(owner);
    if (!g) throw missing();
    const key = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!key) throw stale();
    const { snapshot, continuation, afterId, afterTime, ...filters } = q;
    const signed = (payload: string, kind: "snapshot" | "scan") => {
      const mac = createHmac("sha256", key).update(JSON.stringify(["live-history/v1", owner, g.generation, g.epoch,
        filters, kind, kind === "scan" ? [afterTime, afterId] : null, payload])).digest("base64url");
      return payload + "." + mac;
    };
    const verify = (token: string, kind: "snapshot" | "scan") => {
      const payload = token.split(".")[0];
      const expected = Buffer.from(signed(payload, kind));
      if (expected.length !== Buffer.byteLength(token) || !timingSafeEqual(expected, Buffer.from(token))) throw stale();
      return payload;
    };
    const cutoff = snapshot ? verify(snapshot, "snapshot") : g.published;
    if (BigInt(cutoff) > BigInt(g.published)) throw stale();
    const [boundary, offset] = continuation ? verify(continuation, "scan").split(":") : [cutoff, "0"];
    if (boundary !== cutoff) throw stale();
    const skip = Number(offset);
    const ascending = q.ascending === "1";
    const packs = await catalog<Pack[]>("packs", { ...owner, ascending, cutoff, skip, from: q.dateFrom, to: q.dateTo }, signal);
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
    if (!packs.length && cutoff !== "0" && !skip && !q.dateFrom && !q.dateTo) throw stale();
    const current = await resolveJournal(owner);
    if (current?.generation !== g.generation || current.epoch !== g.epoch) throw stale();
    rows.sort((a, b) => ascending ? compare(a, b) : compare(b, a));
    return { rows: rows.slice(0, 20), snapshot: signed(cutoff, "snapshot"), readSource: "remote",
      more: packs[4] && { token: signed(cutoff + ":" + (skip + 4), "scan"),
        nextBound: ascending ? packs[4].directory.startedMin : packs[4].directory.startedMax } };
  });
}

export function journalDetail(owner: string, run: string, workflow?: string, activation?: string,
  signal = AbortSignal.timeout(25_000), cutoff?: string) {
  return bounded(async () => {
    if (!isCanonicalUuid(owner) || !isCanonicalUuid(run)) throw missing();
    const packs = await catalog<Pack[]>("packs", { owner, workflow, activation, run, cutoff, limit: 2 }, signal);
    if (!packs.length) return null;
    if (packs.length !== 1) throw stale();
    const pack = packs[0];
    const { scope, member, d, read } = openPack(pack, owner, signal);
    if ((workflow && workflow !== member.workflow) || (activation && activation !== member.activation)) throw stale();
    const locator = (await readLiveIndex(scope, d, read)).find(row => row.id === run);
    if (!locator) throw stale();
    const [event] = await readLiveDetails(scope, d, [locator], read, ({ data, result, summary }) => ({
      ...summary, error_message: data.error_message, variable_revision: data.variable_revision,
      result: result ? JSON.parse(result.toString()) : result,
      workflow_version_id: scope.source.provenance.activation.workflowVersionId,
      source_workflow_revision: Number(scope.source.provenance.activation.graphRevision),
      nodes: null, edges: null, node_clusters: [], scope_kind: "workflow", scope_cluster_id: null,
      scope_snapshot: { streamHistoryActivationId: member.activation },
    }), { signal });
    const current = await resolveJournal(member);
    if (current?.generation !== scope.generation || current.binding !== d.scope || current.epoch !== pack.epoch) throw stale();
    return event;
  });
}

// SQL orders by each pack's newest (time, UUID). Every omitted pack has
// at least 50 distinct runs ahead of it, even when all timestamps tie.
export function recentJournal(owner: string, workflow?: string) {
  return bounded(async () => {
    const signal = AbortSignal.timeout(25_000);
    const query = { owner, workflow, limit: 50 };
    const packs = await catalog<Pack[]>("packs", query, signal);
    const newest: (LiveSummary & { workflows: { name: string } })[] = [];
    for (const pack of packs) {
      if (newest.length === 50 && newest[49].started_at > pack.directory.startedMax) break;
      const { scope, d, read } = openPack(pack, owner, signal);
      for (const row of await readLiveIndex(scope, d, read)) newest.push({ ...row, workflows: { name: pack.name } });
      newest.sort((a, b) => compare(b, a));
      newest.splice(50);
    }
    if (packs.length) {
      // Recheck this snapshot's membership without invalidating it on a concurrent append.
      const keys = packs.map(p => p.key);
      const current = await catalog<Pack[]>("packs", { ...query, keys }, signal);
      if (current.length !== keys.length || current.some((p, i) => p.key !== keys[i])) throw stale();
    }
    return newest;
  });
}
