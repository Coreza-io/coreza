import { randomUUID } from "node:crypto";
import { statfs } from "node:fs/promises";
import type { Socket } from "node:net";
import type { TLSSocket } from "node:tls";
import Redis from "ioredis";
import { appendScript, confirmAppendScript, CONTROL_BYTES, FIELD, MAX_BYTES, orderedProvenanceDigest, orderedSourceKeys,
  type PublisherIdentity } from "../../ordered-source.cjs";
import { hasExactFields, isBoundedIdentityString, isCanonicalUuid, isStreamProvenance,
  parseRedisEntryId, sameStreamProvenance } from "./eventIdentity";
import type { RedisEntryId, StreamProvenance } from "./eventWire";
import { readProtectedEnvelope } from "./protectedJson";

const { openRedis, inspectRedis, requireLocalFsync, verifyAuthenticationRequired } = require("../../redis-market.cjs") as {
  openRedis(redis: typeof Redis, route: { REDIS_MARKET_STREAM_URL: string }, usage: "market_stream"): Redis;
  inspectRedis(redis: Redis): Promise<{
    version: string | null; runId: string | null; processId: string | null; selectedDb: number | null;
    durabilityCandidate: boolean; credentialsConfigured: boolean; capabilities: Record<string, boolean | null>;
    maxmemory: string | null; usedMemory: string | null;
  }>;
  requireLocalFsync(reply: unknown): void;
  verifyAuthenticationRequired(redis: typeof Redis, peer: { address: string; port: number; socket: Socket },
    tls: Redis["options"]["tls"]): Promise<string>;
};

type Pause = "capacity" | "age" | "gap" | "inactive" | "invalid" | "uncertain";
type AppendResult = Readonly<{ kind: "appended"; id: RedisEntryId } |
  { kind: "paused"; reason: Pause } | { kind: "uncertain" }>;
type Options = Readonly<{
  marketUrl: string;
  target: Readonly<{
    version: string; runId: string; processId: number; database: number; principal: string; dataDirectory: string;
    memoryReserveBytes: number; diskReserveBytes: number;
  }>;
  provenance: StreamProvenance;
  control: string;
  manifest: string;
  journalId: string;
  journalIdentity: string;
  authorize: (identity: PublisherIdentity) => Promise<Readonly<{ connectionId: string }> | null>;
  requestPause: (evidence: Readonly<{ reason: Pause; connectionId: string; entryId: RedisEntryId | null }>) => void | Promise<void>;
}>;

const UNCONFIRMED = { kind: "uncertain" } as const;

function socketOf(client: Redis): Socket | undefined {
  const socket = (client as unknown as { connector?: { stream?: Socket } }).connector?.stream;
  if (client.status !== "ready" || !socket || socket.destroyed || socket.remoteAddress !== "127.0.0.1" ||
      socket.remotePort !== client.options.port || (client.options.tls && (socket as TLSSocket).authorized !== true)) return undefined;
  return socket;
}

/** Inactive synthetic publisher. The authority must consume independent authorization for this connection. */
export async function openOrderedSourcePublisher(options: Options) {
  const { marketUrl, control, manifest, journalId, journalIdentity, authorize, requestPause } = options;
  const target = { ...options.target };
  if (!isStreamProvenance(options.provenance) || typeof control !== "string" ||
      !control.length || Buffer.byteLength(control) > CONTROL_BYTES) throw new Error("Invalid ordered publisher registration");
  const provenance = { ...options.provenance, activation: { ...options.provenance.activation } };
  const { tenantId, workflowId, reportingActivationId } = provenance.activation;
  const root = `coreza:live:v1:activation:${tenantId}:${workflowId}:${reportingActivationId}`;
  const keys = orderedSourceKeys(root, provenance.generation);
  let record: unknown;
  try {
    record = JSON.parse(control);
  } catch {
    throw new Error("Invalid ordered publisher control");
  }
  if (!hasExactFields(record, ["version", "manifest", "reservation", "registration", "stream", "group", "generation",
      "epoch", "database", "maxEntries", "maxAgeMs", "consumers", "producerSession", "revision", "lifecycle",
      "producerFence", "expiresAtMs", "gap"]) || record.version !== 1 || record.manifest !== manifest ||
      record.stream !== keys.stream || keys.stream !== provenance.streamKey || record.group !== provenance.consumerGroup ||
      record.generation !== provenance.generation || record.database !== target.database || record.lifecycle !== "publishing" ||
      record.revision !== "3" || record.producerFence !== "1" || record.gap !== null || !isCanonicalUuid(record.producerSession) ||
      !isCanonicalUuid(journalId) || !isCanonicalUuid(record.reservation) || !/^[0-9a-f]{64}$/.test(manifest)) {
    throw new Error("Unapproved ordered publisher control");
  }
  const endpoint = new URL(marketUrl);
  if (endpoint.hostname !== "127.0.0.1" || !endpoint.password || Number(endpoint.port) < 1024 || endpoint.port === "6379" ||
      !Number.isSafeInteger(target.memoryReserveBytes) || target.memoryReserveBytes < 1 ||
      !Number.isSafeInteger(target.diskReserveBytes) || target.diskReserveBytes < target.memoryReserveBytes) {
    throw new Error("Unsafe isolated publisher target");
  }
  const connectionId = randomUUID();
  const identity = Object.freeze({ connectionId, provenanceSha256: orderedProvenanceDigest(provenance),
    manifest, journalIdentity, journalId, control, runId: target.runId,
    processId: target.processId, database: target.database, port: Number(endpoint.port), principal: target.principal });
  const client = openRedis(Redis, { REDIS_MARKET_STREAM_URL: marketUrl }, "market_stream");
  let stopped: Pause | undefined;
  let pending = false;
  let attempted = false;
  let authorized = false;
  let entryId: RedisEntryId | null = null;
  let writingSocket: Socket | undefined;
  const pause = (reason: Pause) => {
    if (stopped) return;
    stopped = reason;
    client.disconnect();
    if (attempted) {
      try {
        void Promise.resolve(requestPause({ reason, connectionId, entryId })).catch(() => {
          // A requested pause is never reported as a confirmed control transition.
        });
      } catch {
        // The connection stays latched even when the control authority is unavailable.
      }
    }
  };
  const verify = async () => {
    if (!writingSocket || socketOf(client) !== writingSocket || stopped) throw new Error("Ordered publisher socket changed");
    const [report, directory, space] = await Promise.all([
      inspectRedis(client), client.config("GET", "dir"), statfs(target.dataDirectory, { bigint: true }),
    ]);
    if (!report.durabilityCandidate || !report.credentialsConfigured || report.runId !== target.runId ||
        report.version !== target.version || report.processId !== String(target.processId) || report.selectedDb !== target.database ||
        !Array.isArray(directory) || directory.length !== 2 || directory[0] !== "dir" || directory[1] !== target.dataDirectory ||
        space.bavail * space.bsize < BigInt(target.diskReserveBytes) || report.capabilities.eval !== true || report.capabilities.waitaof !== true ||
        (await client.call("ACL", "WHOAMI")) !== target.principal || !/^[1-9]\d{0,20}$/.test(report.maxmemory ?? "") ||
        !/^\d{1,21}$/.test(report.usedMemory ?? "") ||
        BigInt(report.maxmemory!) - BigInt(report.usedMemory!) < BigInt(target.memoryReserveBytes) ||
        socketOf(client) !== writingSocket || stopped) throw new Error("Ordered publisher target changed");
  };

  client.on("error", () => {});
  client.on("close", () => pause("uncertain"));
  client.on("end", () => pause("uncertain"));
  const openDeadline = performance.now() + 10_000;
  const openTimer = setTimeout(() => pause("uncertain"), 10_000);
  try {
    await client.connect();
    writingSocket = socketOf(client);
    await verify();
    if (!writingSocket || await verifyAuthenticationRequired(Redis, { address: "127.0.0.1",
      port: Number(endpoint.port), socket: writingSocket }, client.options.tls) !== "verified") {
      throw new Error("Ordered publisher authentication unverified");
    }
    const permissions = client.pipeline();
    const required = [
      ["EVAL", "return 1", 2, keys.control, keys.stream], ["GET", keys.control],
      ["XADD", keys.stream, "NOMKSTREAM", "*", FIELD, "fixture"], ["WAITAOF", 1, 0, 1500],
    ] as const;
    const forbidden = [
      ["SET", keys.control, "fixture"], ["HSET", root, "state", "fixture"], ["DEL", keys.stream],
      ["XGROUP", "CREATE", keys.stream, provenance.consumerGroup, "0-0", "MKSTREAM"],
      ["XGROUP", "SETID", keys.stream, provenance.consumerGroup, "0-0"],
      ["XGROUP", "DESTROY", keys.stream, provenance.consumerGroup], ["XSETID", keys.stream, "1-0"],
      ["DEL", keys.control], ["PEXPIRE", keys.control, 1], ["PEXPIRE", keys.stream, 1],
      ["XREADGROUP", "GROUP", provenance.consumerGroup, "fixture", "STREAMS", keys.stream, ">"],
      ["XAUTOCLAIM", keys.stream, provenance.consumerGroup, "fixture", 1000, "0-0"],
      ["XTRIM", keys.stream, "MINID", "1-0"], ["XACK", keys.stream, provenance.consumerGroup, "1-0"], ["XDEL", keys.stream, "1-0"],
    ] as const;
    for (const args of [...required, ...forbidden]) permissions.call("ACL", "DRYRUN", target.principal, ...args);
    const replies = await permissions.exec();
    if (!replies || replies.length !== required.length + forbidden.length ||
        replies.slice(0, required.length).some(([error, result]) => error || result !== "OK") ||
        replies.slice(required.length).some(([error]) => !error || !/^ERR (?:This user|User)/.test(error.message))) {
      throw new Error("Ordered publisher permissions unverified");
    }
    attempted = true;
    const grant = await authorize(identity);
    if (!hasExactFields(grant, ["connectionId"]) || grant.connectionId !== connectionId) throw new Error("Ordered publisher not authorized");
    await verify();
    if (performance.now() >= openDeadline) throw new Error("Ordered publisher opening expired");
    authorized = true;
  } catch {
    pause("uncertain");
    throw new Error("Ordered publisher unavailable");
  } finally {
    clearTimeout(openTimer);
  }

  return Object.freeze({
    get status() { return stopped ?? "ready"; },
    continuity() {
      return authorized && !stopped && socketOf(client) === writingSocket ? identity : null;
    },
    close() { pause(pending ? "uncertain" : "inactive"); },
    async append(raw: Uint8Array): Promise<AppendResult> {
      if (stopped) return stopped === "uncertain" ? UNCONFIRMED : { kind: "paused", reason: stopped };
      // No queue: a concurrent attempt can be the first missed source event.
      if (pending) {
        pause("uncertain");
        return UNCONFIRMED;
      }
      if (!(raw instanceof Uint8Array) || !raw.length || raw.length > MAX_BYTES) {
        pause("invalid");
        return { kind: "paused", reason: "invalid" };
      }
      const bytes = Buffer.from(raw);
      const decoded = readProtectedEnvelope(bytes);
      if (decoded.kind !== "valid" || !sameStreamProvenance(provenance, decoded.envelope.provenance)) {
        pause("invalid");
        return { kind: "paused", reason: "invalid" };
      }
      const { payload } = decoded.envelope;
      if (!(hasExactFields(payload, ["data"]) || hasExactFields(payload, ["data", "_timing"])) ||
          !hasExactFields(payload.data, ["kind", "id"]) || payload.data.kind !== "synthetic_admission" ||
          !isBoundedIdentityString(payload.data.id) || payload.data.id.length > 64) {
        pause("invalid");
        return { kind: "paused", reason: "invalid" };
      }
      pending = true;
      entryId = null;
      const deadline = performance.now() + 10_000;
      const timer = setTimeout(() => pause("uncertain"), 10_000);
      try {
        await verify();
        if (performance.now() >= deadline) throw new Error("Ordered append deadline elapsed");
        const reply: unknown = await client.call("EVAL", appendScript, 2, keys.control, keys.stream, control, bytes);
        entryId = Array.isArray(reply) && reply.length === 2 && reply[0] === "appended" ? parseRedisEntryId(reply[1]) : null;
        if (stopped || socketOf(client) !== writingSocket || performance.now() >= deadline) {
          throw new Error("Ordered append reply unconfirmed");
        }
        if (reply === "inactive" || reply === "capacity" || reply === "age" || reply === "gap" || reply === "invalid") {
          pause(reply);
          return { kind: "paused", reason: reply };
        }
        if (!entryId) throw new Error("Unknown ordered append reply");
        requireLocalFsync(await client.call("WAITAOF", 1, 0, 1500));
        await verify();
        const confirmed = await client.call("EVAL", confirmAppendScript, 2, keys.control, keys.stream, control, entryId, bytes);
        if (confirmed !== 1 || stopped || socketOf(client) !== writingSocket || performance.now() >= deadline) {
          throw new Error("Ordered append unconfirmed");
        }
        return { kind: "appended", id: entryId };
      } catch {
        pause("uncertain");
        return UNCONFIRMED;
      } finally {
        clearTimeout(timer);
        pending = false;
        // The ID is useful only for an uncertain or unconfirmed append.
        entryId = null;
      }
    },
  });
}
