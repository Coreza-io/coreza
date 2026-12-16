import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { access, realpath, stat, statfs } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { Socket } from "node:net";
import type { TLSSocket } from "node:tls";
import Redis from "ioredis";
import { appendScript, confirmAppendScript, CONTROL_BYTES, FIELD, MAX_BYTES, MAX_RENEWALS, MAX_CONTINUOUS_COUNT, orderedProvenanceDigest, orderedRetentionKey, orderedSourceKeys, publisherTimeScript,
  ISOLATED_FINANCIAL_TIMING, ISOLATED_FINANCIAL_RENEWAL_MS,
  isolatedFinancialHasRunway, isolatedFinancialSuccessorHasRunway, isolatedFinancialRenewalDelay,
  ISOLATED_FINANCIAL_IDLE_RUNWAY_MS, ORDERED_TIMING, orderedLeaseCeiling,
  type ProducerRenewal, type ProducerMaintenance, type PublisherIdentity, type PublisherTarget, type SourceGap } from "../../ordered-source.cjs";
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
  target: PublisherTarget;
  principal: string;
  provenance: StreamProvenance;
  control: string;
  manifest: string;
  journalId: string;
  journalIdentity: string;
  authorize: (identity: PublisherIdentity) => Promise<Readonly<{ connectionId: string }> | null>;
  requestPause: (evidence: Readonly<{
    reason: SourceGap; localReason: Pause; publisher: PublisherIdentity; openingControl?: string; entryId: RedisEntryId | null;
  }>) => void | Promise<void>;
}>;

const UNCONFIRMED = { kind: "uncertain" } as const;
const CLOCK_TOLERANCE_MS = ORDERED_TIMING.clockToleranceMs;
type PublisherClock = Readonly<{ now: number; started: number; ended: number }>;

function socketOf(client: Redis): Socket | undefined {
  const socket = (client as unknown as { connector?: { stream?: Socket } }).connector?.stream;
  if (client.status !== "ready" || !socket || socket.destroyed || socket.remoteAddress !== "127.0.0.1" ||
      socket.remotePort !== client.options.port || (client.options.tls && (socket as TLSSocket).authorized !== true)) return undefined;
  return socket;
}

async function verifyPublisherExecutable(target: PublisherTarget): Promise<void> {
  const proc = "/proc/" + target.processId;
  const executable = proc + "/exe";
  if (process.platform !== "linux" || (await stat(proc)).uid !== process.getuid?.() ||
      await realpath(executable) !== target.executable || await realpath(proc + "/cwd") !== target.dataDirectory ||
      await realpath(target.dataDirectory) !== target.dataDirectory) throw new Error("Ordered publisher target is not local");
  const info = await stat(executable);
  if (!info.isFile() || info.size < 1 || info.size > 256 * 1024 * 1024) throw new Error("Invalid ordered publisher executable");
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(executable, { end: info.size - 1 })) digest.update(chunk);
  if (digest.digest("hex") !== target.executableSha256) throw new Error("Unapproved ordered publisher executable");
}

/** Inactive synthetic publisher. The authority must consume independent authorization for this connection. */
export async function openOrderedSourcePublisher(options: Options) {
  const { marketUrl, manifest, journalId, journalIdentity, authorize, requestPause, principal } = options;
  let control = options.control;
  if (!hasExactFields(options.target, ["host", "port", "version", "runId", "processId", "database",
    "executable", "executableSha256", "dataDirectory", "memoryBudgetBytes", "diskReserveBytes"])) {
    throw new Error("Invalid ordered publisher target");
  }
  const target = Object.freeze({ ...options.target });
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
  const continuous = !!record && typeof record === "object" && "version" in record && record.version === 3;
  const financialTiming = !!record && typeof record === "object" && "timingProfile" in record;
  if (!hasExactFields(record, ["version", ...(continuous ? ["retentionBinding"] : []), ...(financialTiming ? ["timingProfile"] : []), "manifest", "reservation", "registration", "stream", "group", "generation",
      "epoch", "database", "maxEntries", "maxAgeMs", "consumers", "producerSession", "revision", "lifecycle",
      "producerFence", "expiresAtMs", "gap"]) || (record.version !== 1 && record.version !== 2 && record.version !== 3) ||
      (continuous && (typeof record.retentionBinding !== "string" || !/^[0-9a-f]{64}$/.test(record.retentionBinding))) ||
      (financialTiming && (record.version === 1 || record.timingProfile !== ISOLATED_FINANCIAL_TIMING ||
        !orderedLeaseCeiling(record.timingProfile, record.maxAgeMs))) ||
      record.manifest !== manifest ||
      record.stream !== keys.stream || keys.stream !== provenance.streamKey || record.group !== provenance.consumerGroup ||
      record.generation !== provenance.generation || record.database !== target.database || record.lifecycle !== "publishing" ||
      record.revision !== "3" || record.producerFence !== "1" || record.gap !== null || !isCanonicalUuid(record.producerSession) ||
      typeof record.expiresAtMs !== "number" || !Number.isSafeInteger(record.expiresAtMs) || record.expiresAtMs <= 0 ||
      !isCanonicalUuid(journalId) || !isCanonicalUuid(record.reservation) || !/^[0-9a-f]{64}$/.test(manifest)) {
    throw new Error("Unapproved ordered publisher control");
  }
  const leaseCeiling = orderedLeaseCeiling(financialTiming ? ISOLATED_FINANCIAL_TIMING : undefined, record.maxAgeMs);
  let grantExpiry = record.expiresAtMs;
  let lease: { revision: number; binding: string } | undefined;
  const initial = record;
  const sourceVersion = record.version;
  const projection = continuous ? orderedRetentionKey(root, provenance.generation) : undefined;
  const redisKeys = [keys.control, keys.stream, ...(projection ? [projection] : [])];
  const endpoint = new URL(marketUrl);
  if (target.host !== "127.0.0.1" || endpoint.hostname !== target.host || !endpoint.password ||
      !Number.isSafeInteger(target.port) || Number(endpoint.port) !== target.port || target.port < 1024 || target.port === 6379 ||
      typeof target.version !== "string" || !/^\d+\.\d+\.\d+$/.test(target.version) ||
      typeof target.runId !== "string" || !/^[a-f0-9]{40}$/.test(target.runId) ||
      !Number.isSafeInteger(target.processId) || target.processId <= 1 ||
      !Number.isSafeInteger(target.database) || target.database < 0 ||
      !isBoundedIdentityString(principal) || principal.length > 128 ||
      typeof target.executable !== "string" || !isAbsolute(target.executable) ||
      typeof target.executableSha256 !== "string" || !/^[a-f0-9]{64}$/.test(target.executableSha256) ||
      typeof target.dataDirectory !== "string" || !isAbsolute(target.dataDirectory) ||
      !Number.isSafeInteger(target.memoryBudgetBytes) || target.memoryBudgetBytes < 1 ||
      !Number.isSafeInteger(target.diskReserveBytes) || target.diskReserveBytes < target.memoryBudgetBytes) {
    throw new Error("Unsafe isolated publisher target");
  }
  const connectionId = randomUUID();
  const opening = Object.freeze({ connectionId, provenanceSha256: orderedProvenanceDigest(provenance),
    manifest, journalIdentity, journalId, control, target, principal });
  let identity = opening;
  let renewal: Promise<void> | undefined;
  let renew: ProducerRenewal | undefined;
  let renewalDue = false;
  let financialDemand: { deadline: number; resolve: (control: string | null) => void; timer: ReturnType<typeof setTimeout> } | undefined;
  const settleFinancialDemand = (control: string | null) => {
    const demand = financialDemand;
    financialDemand = undefined;
    if (!demand) return;
    clearTimeout(demand.timer);
    demand.resolve(performance.now() < demand.deadline ? control : null);
  };
  let draining = false;
  let wake: ReturnType<typeof setTimeout> | undefined;
  const lifetime = new AbortController();
  const client = openRedis(Redis, { REDIS_MARKET_STREAM_URL: marketUrl }, "market_stream");
  let stopped: Pause | undefined;
  let pending = false;
  let appendSettled: (() => void) | undefined;
  let attempted = false;
  let authorized = false;
  let entryId: RedisEntryId | null = null;
  let lastConfirmedEntryId: RedisEntryId | null = null;
  let writingSocket: Socket | undefined;
  let storageIdentity: Readonly<{ dev: bigint; ino: bigint }> | undefined;
  let firstClock: PublisherClock | undefined;
  let lastClock: PublisherClock | undefined;
  const observeClock = (reply: unknown, started: number, ended: number) => {
    if (typeof reply !== "string" || !/^[1-9]\d{0,15}$/.test(reply) || !Number.isSafeInteger(Number(reply))) {
      throw new Error("Ordered publisher clock unverified");
    }
    const now = Number(reply);
    for (const anchor of [firstClock, lastClock]) {
      if (!anchor) continue;
      const elapsed = now - anchor.now;
      if (elapsed < 0 || elapsed < started - anchor.ended - CLOCK_TOLERANCE_MS ||
          elapsed > ended - anchor.started + CLOCK_TOLERANCE_MS) throw new Error("Ordered publisher clock changed");
    }
    const sample = { now, started, ended };
    firstClock ??= sample;
    lastClock = sample;
  };
  const remainingGrant = () => !firstClock || !lastClock ? 0 : grantExpiry - Math.max(
    firstClock.now + performance.now() - firstClock.started + CLOCK_TOLERANCE_MS,
    lastClock.now + performance.now() - lastClock.started + CLOCK_TOLERANCE_MS,
  );
  const withinGrant = () => remainingGrant() > 0;
  const pause = (reason: Pause, report = true) => {
    if (stopped) return;
    stopped = reason;
    clearTimeout(wake);
    settleFinancialDemand(null);
    lifetime.abort();
    client.disconnect();
    if (attempted && report) {
      try {
        const durableReason = reason === "inactive" || reason === "invalid" ? "uncertain" : reason;
        void Promise.resolve(requestPause(Object.freeze({ reason: durableReason, localReason: reason, publisher: identity, ...(lease && { openingControl: opening.control }), entryId }))).catch(() => {
          // A requested pause is never reported as a confirmed control transition.
        });
      } catch {
        // The connection stays latched even when the control authority is unavailable.
      }
    }
  };
  const verify = async () => {
    if (!writingSocket || socketOf(client) !== writingSocket || stopped) throw new Error("Ordered publisher socket changed");
    const [report, directory, space, storage, processDirectory, actualPrincipal] = await Promise.all([
      inspectRedis(client), client.config("GET", "dir"), statfs(target.dataDirectory, { bigint: true }),
      stat(target.dataDirectory, { bigint: true }), stat("/proc/" + target.processId + "/cwd", { bigint: true }),
      client.call("ACL", "WHOAMI"), access(target.dataDirectory, constants.W_OK),
    ] as const);
    const uid = process.getuid?.();
    if (uid === undefined || !storage.isDirectory() || storage.uid !== BigInt(uid) || (storage.mode & 0o077n) ||
        processDirectory.dev !== storage.dev || processDirectory.ino !== storage.ino ||
        (storageIdentity && (storage.dev !== storageIdentity.dev || storage.ino !== storageIdentity.ino)) ||
        await realpath(target.dataDirectory) !== target.dataDirectory) throw new Error("Ordered publisher storage changed");
    if (!report.durabilityCandidate || !report.credentialsConfigured || report.runId !== target.runId ||
        report.version !== target.version || report.processId !== String(target.processId) || report.selectedDb !== target.database ||
        !Array.isArray(directory) || directory.length !== 2 || directory[0] !== "dir" || directory[1] !== target.dataDirectory ||
        space.bavail * space.bsize < BigInt(target.diskReserveBytes) || report.capabilities.eval !== true || report.capabilities.waitaof !== true ||
        actualPrincipal !== principal || !/^[1-9]\d{0,20}$/.test(report.maxmemory ?? "") ||
        !/^\d{1,21}$/.test(report.usedMemory ?? "") ||
        BigInt(report.maxmemory!) - BigInt(report.usedMemory!) < BigInt(target.memoryBudgetBytes) ||
        socketOf(client) !== writingSocket || stopped) throw new Error("Ordered publisher target changed");
    storageIdentity ??= { dev: storage.dev, ino: storage.ino };
  };

  const readClock = async () => {
    const started = performance.now();
    const reply: unknown = await client.call("EVAL", publisherTimeScript, redisKeys.length, ...redisKeys, control);
    observeClock(reply, started, performance.now());
  };

  client.on("error", () => {});
  client.on("close", () => pause("uncertain"));
  client.on("end", () => pause("uncertain"));
  const openDeadline = performance.now() + 10_000;
  const openTimer = setTimeout(() => pause("uncertain"), 10_000);
  try {
    await verifyPublisherExecutable(target);
    if (stopped || performance.now() >= openDeadline) throw new Error("Ordered publisher opening expired");
    await client.connect();
    writingSocket = socketOf(client);
    await verify();
    if (!writingSocket || await verifyAuthenticationRequired(Redis, { address: "127.0.0.1",
      port: target.port, socket: writingSocket }, client.options.tls) !== "verified") {
      throw new Error("Ordered publisher authentication unverified");
    }
    const permissions = client.pipeline();
    const required = [
      ["EVAL", "return 1", redisKeys.length, ...redisKeys], ["GET", keys.control],
      ["XADD", keys.stream, "NOMKSTREAM", "*", FIELD, "fixture"], ["WAITAOF", 1, 0, 1500],
      ...(projection ? [["GET", projection], ["TYPE", projection], ["PTTL", projection], ["STRLEN", projection],
        ["TYPE", keys.stream], ["PTTL", keys.stream], ["XINFO", "STREAM", keys.stream],
        ["XINFO", "GROUPS", keys.stream], ["XINFO", "CONSUMERS", keys.stream, provenance.consumerGroup],
        ["XPENDING", keys.stream, provenance.consumerGroup], ["XPENDING", keys.stream, provenance.consumerGroup, "-", "+", 1],
        ["XRANGE", keys.stream, "-", "+", "COUNT", 1]] : []),
    ] as const;
    const forbidden = [
      ["SET", keys.control, "fixture"], ["HSET", root, "state", "fixture"], ["DEL", keys.stream],
      ...(projection ? [["GET", root], ["HMGET", root, "ledger"], ["HGETALL", root], ["HGET", root, "ledger"],
        ["HSCAN", root, 0], ["HSTRLEN", root, "ledger"], ["HLEN", root], ["HKEYS", root], ["HVALS", root],
        ["SET", projection, "probe"], ["DEL", projection], ["PEXPIRE", projection, 1], ["GETSET", projection, "probe"],
        ["APPEND", projection, "probe"], ["MSET", projection, "probe"], ["SETRANGE", projection, 0, "probe"],
        ["GETDEL", projection], ["RESTORE", projection, 0, "probe", "REPLACE"], ["RENAME", projection, projection]] : []),
      ["XGROUP", "CREATE", keys.stream, provenance.consumerGroup, "0-0", "MKSTREAM"],
      ["XGROUP", "SETID", keys.stream, provenance.consumerGroup, "0-0"],
      ["XGROUP", "DESTROY", keys.stream, provenance.consumerGroup], ["XSETID", keys.stream, "1-0"],
      ["DEL", keys.control], ["PEXPIRE", keys.control, 1], ["PEXPIRE", keys.stream, 1],
      ["XREADGROUP", "GROUP", provenance.consumerGroup, "fixture", "STREAMS", keys.stream, ">"],
      ["XAUTOCLAIM", keys.stream, provenance.consumerGroup, "fixture", 1000, "0-0"],
      ["XTRIM", keys.stream, "MINID", "1-0"], ["XACK", keys.stream, provenance.consumerGroup, "1-0"], ["XDEL", keys.stream, "1-0"],
    ] as const;
    for (const args of [...required, ...forbidden]) permissions.call("ACL", "DRYRUN", principal, ...args);
    const replies = await permissions.exec();
    // Redis ACL DRYRUN reports permission denials as bulk strings, not errors.
    const prefix = `User ${principal} has no permissions to `;
    if (!replies || replies.length !== required.length + forbidden.length ||
        replies.slice(0, required.length).some(([error, result]) => error || result !== "OK") ||
        replies.slice(required.length).some(([error, result]) =>
          error || typeof result !== "string" || !result.startsWith(prefix) ||
          !/^(?:run the '[^\r\n]+' command|access the '[^\r\n]+' key)$/.test(result.slice(prefix.length)))) {
      throw new Error("Ordered publisher permissions unverified");
    }
    await readClock();
    if (!withinGrant() || stopped || socketOf(client) !== writingSocket || performance.now() >= openDeadline) {
      throw new Error("Ordered publisher opening expired");
    }
    attempted = true;
    const grant = await authorize(identity);
    if (!hasExactFields(grant, ["connectionId"]) || grant.connectionId !== connectionId) throw new Error("Ordered publisher not authorized");
    await verify();
    await readClock();
    if (!withinGrant() || stopped || socketOf(client) !== writingSocket || performance.now() >= openDeadline) {
      throw new Error("Ordered publisher opening expired");
    }
    authorized = true;
  } catch {
    pause("uncertain");
    throw new Error("Ordered publisher unavailable");
  } finally {
    clearTimeout(openTimer);
  }

  // Keep one connection and at most one waiting append. The old grant remains
  // the cutoff until the independently confirmed successor is read on this socket.
  const schedule = (delay: number): void => {
    if (stopped || draining) return;
    clearTimeout(wake);
    wake = setTimeout(beginRenewal, delay);
    wake.unref();
  };
  // The real isolated workflow envelope is 23 s; maintain that runway,
  // rather than spending a lease revision at an arbitrary fixed cadence.
  const renewalMs = financialTiming ? ISOLATED_FINANCIAL_RENEWAL_MS : ORDERED_TIMING.ordinaryRenewalMs;
  const nextRenewalDelay = () => financialTiming ? (financialDemand ? 0 : isolatedFinancialRenewalDelay(remainingGrant())) :
    continuous ? Math.max(250, Math.floor(remainingGrant() - 23_000 - CLOCK_TOLERANCE_MS)) : 4_000;
  const beginRenewal = (): void => {
    const request = renew;
    if (stopped || draining || !request || renewal) return;
    if (!withinGrant()) return pause("inactive");
    if (pending) {
      renewalDue = true;
      return;
    }
    renewalDue = false;
    const demand = financialTiming ? financialDemand : undefined;
    const demanded = !!demand;
    if (lease?.revision === (continuous ? MAX_CONTINUOUS_COUNT : MAX_RENEWALS)) return pause("capacity");
    const now = performance.now();
    const conservativeNow = Math.max(firstClock!.now + now - firstClock!.started,
      lastClock!.now + now - lastClock!.started) + CLOCK_TOLERANCE_MS;
    const deadline = Math.min(now + Math.min(renewalMs, grantExpiry - conservativeNow), demand?.deadline ?? Infinity);
    if (deadline <= now) {
      settleFinancialDemand(null);
      return schedule(nextRenewalDelay());
    }
    const timeout = setTimeout(() => pause("uncertain"), Math.max(0, deadline - now));
    renewal = (async () => {
      await verify();
      if (stopped || !withinGrant()) return pause("inactive");
      let adopted: string | undefined;
      let adopting = false;
      const original = control;
      // Adoption must occur inside the reader's maintenance callback. A
      // confirmed Redis grant alone must not release that gate.
      const adopt = async (bytes: string, signal?: AbortSignal): Promise<string> => {
        signal?.throwIfAborted();
        if (adopting || adopted || control !== original || performance.now() >= deadline ||
            !withinGrant() || stopped || socketOf(client) !== writingSocket) throw new Error("Producer adoption unavailable");
        adopting = true;
        if (typeof bytes !== "string" || Buffer.byteLength(bytes) > CONTROL_BYTES) throw new Error("Invalid producer grant");
        const next: unknown = JSON.parse(bytes);
        if (!hasExactFields(next, [...Object.keys(initial), "lease"]) ||
            !hasExactFields(next.lease, ["revision", "binding"]) ||
            typeof next.lease.revision !== "number" || next.lease.revision !== (lease?.revision ?? 0) + 1 ||
            next.lease.revision > (continuous ? MAX_CONTINUOUS_COUNT : MAX_RENEWALS) || typeof next.lease.binding !== "string" ||
            !/^[a-f0-9]{64}$/.test(next.lease.binding) || (lease && next.lease.binding !== lease.binding) ||
            typeof next.expiresAtMs !== "number" || !Number.isSafeInteger(next.expiresAtMs) ||
            next.expiresAtMs <= grantExpiry ||
            JSON.stringify({ ...initial, expiresAtMs: next.expiresAtMs, lease: next.lease }) !== bytes)
          throw new Error("Invalid producer successor");
        const started = performance.now();
        const reply: unknown = await client.call("EVAL", publisherTimeScript, redisKeys.length, ...redisKeys, bytes);
        observeClock(reply, started, performance.now());
        signal?.throwIfAborted();
        if (performance.now() >= deadline || !withinGrant() || stopped || socketOf(client) !== writingSocket ||
            next.expiresAtMs - Number(reply) > leaseCeiling) throw new Error("Unconfirmed producer adoption");
        // Idle renewal needs continuity only. An unread event's requested
        // renewal must also leave the full admission runway. A late demanded
        // candidate is retained for recovery, never replaced by another one.
        if (financialTiming) {
          const sampledNow = performance.now();
          const successorRemaining = next.expiresAtMs - Math.max(
            firstClock!.now + sampledNow - firstClock!.started,
            lastClock!.now + sampledNow - lastClock!.started,
          ) - CLOCK_TOLERANCE_MS;
          if (!isolatedFinancialSuccessorHasRunway(successorRemaining, demanded))
            throw new Error("Financial renewal lacks required successor runway");
        }
        lease = { revision: next.lease.revision, binding: next.lease.binding };
        grantExpiry = next.expiresAtMs;
        control = bytes;
        identity = Object.freeze({ ...opening, control });
        adopted = bytes;
        return bytes;
      };
      const bytes = await request(opening, identity, lifetime.signal, deadline, adopt, demanded);
      if (performance.now() >= deadline || !withinGrant() || stopped || socketOf(client) !== writingSocket)
        return pause("uncertain");
      if (bytes === null && !adopting && !adopted) return schedule(250);
      if (!adopted || bytes !== adopted || control !== adopted) return pause("uncertain");
      // A request arriving during idle renewal can use the adopted grant if
      // ready, or receive one demand renewal. A demanded late grant fails
      // above, so it cannot spin through revisions.
      if (financialTiming && financialDemand &&
          (demanded || isolatedFinancialHasRunway(remainingGrant()))) settleFinancialDemand(adopted);
      schedule(nextRenewalDelay());
    })().catch(() => pause("uncertain")).finally(() => {
      clearTimeout(timeout);
      renewal = undefined;
    });
  };

  return Object.freeze({
    get status() { return stopped ?? "ready"; },
    startRenewal(request: ProducerRenewal) {
      if (renew || sourceVersion === 1 || stopped || draining || !withinGrant()) throw new Error("Producer cannot renew");
      renew = request;
      // Idle continuity is independent of unused financial admission runway.
      // The normal route is unchanged.
      schedule(financialTiming ? nextRenewalDelay() : 0);
    },
    /** The reader requests renewal only for an independently observed unread row. */
    requestFinancialRenewal(deadline: number): Promise<string | null> | null {
      if (!financialTiming || !renew || !authorized || stopped || draining || !withinGrant() || financialDemand ||
          !Number.isFinite(deadline) || performance.now() >= deadline) return null;
      const completion = new Promise<string | null>(resolve => {
        const timer = setTimeout(() => {
          settleFinancialDemand(null);
          if (!renewal && !stopped) schedule(nextRenewalDelay());
        }, Math.max(0, deadline - performance.now()));
        financialDemand = { deadline, resolve, timer };
      });
      if (!renewal) schedule(0);
      return completion;
    },
    /** The same lane gates appends, renewal and reclamation. At most one
     * input may wait in the existing append path; overflow is a source gap. */
    async requestMaintenance(request: ProducerMaintenance, signal?: AbortSignal): Promise<"reclaimed" | "deferred" | "uncertain"> {
      if (!continuous || !projection || !authorized || stopped || draining || !renew || pending || renewal || signal?.aborted)
        return "deferred";
      // Reserve the next existing 10 s renewal watchdog, without extending
      // the current grant. Renew first if the remaining interval is too short.
      if (remainingGrant() <= Math.max(10_000 + renewalMs + CLOCK_TOLERANCE_MS,
          financialTiming ? ISOLATED_FINANCIAL_IDLE_RUNWAY_MS : 0) || financialDemand) {
        schedule(0);
        return "deferred";
      }
      clearTimeout(wake);
      renewalDue = false;
      const deadline = performance.now() + Math.min(10_000, remainingGrant() - renewalMs - CLOCK_TOLERANCE_MS);
      const combined = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
      const timeout = setTimeout(() => pause("uncertain"), Math.max(0, deadline - performance.now()));
      let result: "reclaimed" | "deferred" | "uncertain" = "uncertain";
      const original = control;
      renewal = (async () => {
        await verify();
        combined.throwIfAborted();
        let adopted: string | undefined;
        let adopting = false;
        const adopt = async (bytes: string, cancellation?: AbortSignal) => {
          combined.throwIfAborted();
          cancellation?.throwIfAborted();
          if (adopting || adopted || control !== original || stopped || !withinGrant() ||
              socketOf(client) !== writingSocket || performance.now() >= deadline) throw new Error("Retention adoption unavailable");
          adopting = true;
          const started = performance.now();
          const reply: unknown = await client.call("EVAL", publisherTimeScript, redisKeys.length, ...redisKeys, original, bytes);
          observeClock(reply, started, performance.now());
          combined.throwIfAborted();
          cancellation?.throwIfAborted();
          if (stopped || !withinGrant() || socketOf(client) !== writingSocket || performance.now() >= deadline)
            throw new Error("Unconfirmed retention adoption");
          adopted = bytes;
          return bytes;
        };
        const bytes = await request(opening, identity, combined, deadline, adopt);
        combined.throwIfAborted();
        if (stopped || !withinGrant() || performance.now() >= deadline) throw new Error("Retention deadline elapsed");
        if (bytes === null && !adopting && !adopted) result = "deferred";
        else if (adopted && bytes === adopted) result = "reclaimed";
        else throw new Error("Unadopted retention projection");
      })().catch(() => { pause("uncertain"); }).finally(() => {
        clearTimeout(timeout);
        renewal = undefined;
        if (!stopped) schedule(nextRenewalDelay());
      });
      await renewal;
      return result;
    },
    continuity() {
      if (!authorized || stopped || socketOf(client) !== writingSocket) return null;
      if (withinGrant()) return identity;
      pause(pending ? "uncertain" : "inactive");
      return null;
    },
    close() { pause(pending ? "uncertain" : "inactive"); },
    /** Freeze the confirmed frontier without ending the original publisher continuity. */
    async beginDrain() {
      if (sourceVersion === 1 || !authorized || stopped || draining || renewal ||
          socketOf(client) !== writingSocket || !withinGrant()) return null;
      draining = true;
      settleFinancialDemand(null);
      clearTimeout(wake);
      renewalDue = false;
      const deadline = performance.now() + remainingGrant();
      // No queue or new input: at most the already accepted append may settle.
      if (pending) {
        await new Promise<void>(resolve => {
          const done = () => {
            clearTimeout(timer);
            lifetime.signal.removeEventListener("abort", done);
            appendSettled = undefined;
            resolve();
          };
          const timer = setTimeout(done, Math.max(0, deadline - performance.now()));
          appendSettled = done;
          lifetime.signal.addEventListener("abort", done, { once: true });
        });
      }
      if (pending || stopped || renewal || !withinGrant() || performance.now() >= deadline ||
          socketOf(client) !== writingSocket) return null;
      return Object.freeze({ publisher: opening, control, lastEntryId: lastConfirmedEntryId, deadline });
    },
    /** The caller must have fenced upstream input before requesting a clean stop. */
    stopAtBoundary() {
      if (sourceVersion === 1 || !authorized || stopped || pending || renewal ||
          socketOf(client) !== writingSocket || !withinGrant()) return null;
      const evidence = Object.freeze({ publisher: opening, control, lastEntryId: lastConfirmedEntryId });
      pause("inactive", false);
      return evidence;
    },
    async append(raw: Uint8Array): Promise<AppendResult> {
      if (stopped) return stopped === "uncertain" ? UNCONFIRMED : { kind: "paused", reason: stopped };
      if (draining) {
        // Unexpected input invalidates the frozen frontier rather than being silently dropped.
        pause("uncertain");
        return UNCONFIRMED;
      }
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
      if (sourceVersion === 1 && (!(hasExactFields(payload, ["data"]) || hasExactFields(payload, ["data", "_timing"])) ||
          !hasExactFields(payload.data, ["kind", "id"]) || payload.data.kind !== "synthetic_admission" ||
          !isBoundedIdentityString(payload.data.id) || payload.data.id.length > 64)) {
        pause("invalid");
        return { kind: "paused", reason: "invalid" };
      }
      pending = true;
      entryId = null;
      // An already running isolated renewal can have a longer watchdog than
      // the ordinary append. Bound the wait plus append separately; neither
      // extends the old grant and the append still has its original 10 s limit.
      const waiting = renewal;
      let deadline = performance.now() + 10_000 + (financialTiming && waiting ? renewalMs : 0);
      let timer = setTimeout(() => pause("uncertain"), Math.max(0, deadline - performance.now()));
      try {
        if (waiting) {
          await new Promise<void>(resolve => {
            const done = () => {
              lifetime.signal.removeEventListener("abort", done);
              resolve();
            };
            lifetime.signal.addEventListener("abort", done, { once: true });
            void waiting.then(done, done);
          });
          if (financialTiming) {
            if (stopped || performance.now() >= deadline) throw new Error("Ordered renewal wait expired");
            deadline = Math.min(deadline, performance.now() + 10_000);
            clearTimeout(timer);
            timer = setTimeout(() => pause("uncertain"), Math.max(0, deadline - performance.now()));
          }
        }
        await verify();
        if (performance.now() >= deadline) throw new Error("Ordered append deadline elapsed");
        if (!withinGrant()) {
          pause("inactive");
          return { kind: "paused", reason: "inactive" };
        }
        const started = performance.now();
        const reply: unknown = await client.call("EVAL", appendScript, redisKeys.length, ...redisKeys, control, bytes);
        const ended = performance.now();
        const appended = Array.isArray(reply) && reply.length === 3 && reply[0] === "appended" ? reply : null;
        entryId = appended ? parseRedisEntryId(appended[1]) : null;
        if (stopped || socketOf(client) !== writingSocket || performance.now() >= deadline) {
          throw new Error("Ordered append reply unconfirmed");
        }
        if (reply === "inactive" || reply === "capacity" || reply === "age" || reply === "gap" || reply === "invalid") {
          pause(reply);
          return { kind: "paused", reason: reply };
        }
        if (!appended || !entryId) throw new Error("Unknown ordered append reply");
        observeClock(appended[2], started, ended);
        requireLocalFsync(await client.call("WAITAOF", 1, 0, 1500));
        await verify();
        const beforeConfirm = performance.now();
        const confirmed: unknown = await client.call("EVAL", confirmAppendScript, redisKeys.length, ...redisKeys, control, entryId, bytes);
        observeClock(confirmed, beforeConfirm, performance.now());
        if (!withinGrant() || stopped || socketOf(client) !== writingSocket || performance.now() >= deadline) {
          throw new Error("Ordered append unconfirmed");
        }
        lastConfirmedEntryId = entryId;
        return { kind: "appended", id: entryId };
      } catch {
        pause("uncertain");
        return UNCONFIRMED;
      } finally {
        clearTimeout(timer);
        pending = false;
        appendSettled?.();
        if (renewalDue) beginRenewal();
        // The ID is useful only for an uncertain or unconfirmed append.
        entryId = null;
      }
    },
  });
}
