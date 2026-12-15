// Shared by the two separately packaged services and the setup launcher.
// No connection is created at import. Always use the calling service's ioredis.
const { createHash, randomUUID } = require("node:crypto");
const { isIP } = require("node:net");
const { isDeepStrictEqual } = require("node:util");
const VERSION = "7.4.12";

function compatibleVersion(value) {
  const version = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(value);
  return !!version && version.slice(1).every(n => Number.isSafeInteger(Number(n))) &&
    (+version[1] > 7 || (+version[1] === 7 && (+version[2] > 4 || (+version[2] === 4 && +version[3] >= 12))));
}

function streamConfigured(values) {
  return !!(values.REDIS_MARKET_STREAM_URL || values.REDIS_SENTINEL_MASTER_MARKET_STREAM);
}

function checkEndpoint(raw) {
  let url;
  try { url = new URL(raw); }
  catch { throw new Error("Invalid Redis endpoint."); }
  if (!["redis:", "rediss:"].includes(url.protocol) || !url.hostname || raw.includes("\\") ||
      [...url.searchParams.keys()].some(k => !["db", "family"].includes(k))) {
    throw new Error("Use a Redis URL without connection option overrides.");
  }
  return url;
}

function sentinelHost(value) {
  const match = /^(?:\[([^\]]+)\]|([^:\s]+))(?::(\d+))?$/.exec(value.trim());
  if (!match || Number(match[3]) > 65535 || Number(match[3]) === 0) throw new Error("Invalid Sentinel endpoint.");
  return { host: match[1] || match[2], port: Number(match[3] || 26379) };
}

function redisOptions(values, usage) {
  const market = usage === "market_stream";
  if (market && (values.REDIS_SENTINEL_HOSTS
    ? !values.REDIS_SENTINEL_MASTER_MARKET_STREAM?.trim() || values.REDIS_MARKET_STREAM_URL
    : !values.REDIS_MARKET_STREAM_URL?.trim() || values.REDIS_SENTINEL_MASTER_MARKET_STREAM)) {
    throw new Error("Configure exactly one matching market stream URL or Sentinel master.");
  }
  const base = { autoResendUnfulfilledCommands: false, lazyConnect: true, family: 4, connectTimeout: 3000,
    commandTimeout: 3000, maxRetriesPerRequest: 0, retryStrategy: () => null,
    sentinelRetryStrategy: () => null, enableOfflineQueue: false };
  const tls = { rejectUnauthorized: values.REDIS_TLS_REJECT_UNAUTHORIZED !== "false" };
  if (values.REDIS_SENTINEL_HOSTS) {
    const sentinels = values.REDIS_SENTINEL_HOSTS.split(",").map(sentinelHost);
    return [{ ...base, sentinels, name: values["REDIS_SENTINEL_MASTER_" + usage.toUpperCase()] || "mymaster-" + usage,
      sentinelPassword: values.REDIS_SENTINEL_PASSWORD, password: values.REDIS_PASSWORD,
      ...(values.REDIS_TLS === "true" ? { tls, sentinelTLS: tls, enableTLSForSentinelMode: true } : {}) }];
  }
  const normalize = raw => {
    const normalized = (raw || "").replace(/%20(?=--tls(?:\s|$))/g, " ").trim();
    return { url: normalized.match(/(rediss?:\/\/\S+)/)?.[1] || normalized, flag: /(^|\s)--tls(\s|$)/.test(normalized) };
  };
  if (market) {
    // Parse explicitly. URL query options must never override bounded client settings.
    try {
      const url = new URL(values.REDIS_MARKET_STREAM_URL);
      if (!["redis:", "rediss:"].includes(url.protocol) || !url.hostname || url.search || url.hash ||
          !/^\/?\d*$/.test(url.pathname)) throw new Error();
      const db = Number(url.pathname.slice(1));
      if (!Number.isSafeInteger(db)) throw new Error();
      return [{ ...base, host: url.hostname.replace(/^\[|\]$/g, ""), port: Number(url.port || 6379), db,
        username: decodeURIComponent(url.username) || undefined, password: decodeURIComponent(url.password) || undefined,
        ...(values.REDIS_TLS === "true" || url.protocol === "rediss:" ? { tls } : {}) }];
    } catch { throw new Error("Invalid REDIS_MARKET_STREAM_URL."); }
  }
  const primary = normalize(values["REDIS_" + usage.toUpperCase() + "_URL"]);
  const selected = primary.url ? primary : normalize(values.REDIS_URL);
  if (!selected.url || !/^rediss?:\/\//.test(selected.url)) throw new Error("Missing or invalid Redis URL.");
  return [selected.url, { ...base, ...(values.REDIS_TLS === "true" || selected.flag || selected.url.startsWith("rediss://") ? { tls } : {}) }];
}

function openRedis(Redis, values, usage, runtime = false, blocking = false) {
  const args = redisOptions(values, usage);
  const options = args.at(-1);
  if (typeof args[0] === "string") checkEndpoint(args[0]);
  if (!options.sentinels && !runtime) options.enableReadyCheck = false;
  // A blocking connection owns pending deliveries. Never silently reconnect it.
  if (blocking) options.commandTimeout = 10000; // WorkflowRunner blocks for 5 seconds.
  else if (runtime) options.retryStrategy = options.sentinelRetryStrategy = n => Math.min(n * 200, 3000);
  const client = new Redis(...args);
  // ioredis can emit a failed SELECT without closing the connection.
  client.on("error", error => {
    if (error.command?.name?.toLowerCase() === "select") client.disconnect();
  });
  return client;
}

const commands = ["xadd", "xreadgroup", "xack", "xgroup", "xpending", "xautoclaim", "waitaof", "eval", "multi", "exec"];
const settings = ["appendonly", "appendfsync", "no-appendfsync-on-rewrite", "aof-load-truncated",
  "save", "dir", "maxmemory-policy", "maxmemory"];
const fingerprint = text => createHash("sha256").update(text).digest("hex").slice(0, 16);

function commandCapabilities(reply, names) {
  const [error, metadata] = reply ?? [];
  return Object.fromEntries(names.map((name, i) =>
    [name, error || !Array.isArray(metadata) || i >= metadata.length ? null
      : metadata[i] === null ? false : Array.isArray(metadata[i]) && metadata[i][0] === name ? true : null]));
}

// Read-only and allowlisted. Denied commands and absent fields remain unknown.
async function inspectRedis(client, expectedTarget) {
  const pipeline = client.pipeline().info().call("COMMAND", "INFO", ...commands);
  for (const name of settings) pipeline.config("GET", name);
  pipeline.client("INFO").acl("WHOAMI");
  const [infoReply, commandReply, ...config] = await pipeline.exec() ?? [];
  const [aclError, username] = config.pop() ?? [];
  const [clientError, clientInfo] = config.pop() ?? [];
  const selected = !clientError && typeof clientInfo === "string" ? clientInfo.match(/(?:^| )db=(\d+)/)?.[1] : undefined;
  let acl = null;
  if (!aclError && typeof username === "string" && username) {
    const checks = client.pipeline();
    // COMMAND INFO only proves availability. DRYRUN also checks command and key permissions.
    const key = `strategy:userId:${randomUUID()}:workflowId:${randomUUID()}:stream`;
    const group = "strategy-group:" + randomUUID();
    for (const args of [
      ["EXISTS", key], ["XADD", key, "*", "event", "{}"], ["XLEN", key], ["XINFO", "GROUPS", key],
      ["XRANGE", key, "1-0", "1-0"], ["XTRIM", key, "MINID", "1-0"], ["EVALSHA", "0".repeat(40), 1, key],
      ["XINFO", "CONSUMERS", key, group],
      ["XGROUP", "CREATE", key, group, "0", "MKSTREAM"], ["XGROUP", "CREATECONSUMER", key, group, "consumer"],
      ["XGROUP", "DESTROY", key, group],
      ["XREADGROUP", "GROUP", group, "consumer", "BLOCK", 5000, "COUNT", 10, "STREAMS", key, ">"],
      ["XPENDING", key, group], ["XAUTOCLAIM", key, group, "consumer", 60000, "0-0", "COUNT", 10],
      ["XACK", key, group, "1-0"], ["DEL", key], ["EVAL", "return 1", 1, key],
      ["WAITAOF", 1, 0, 1000], ["MULTI"], ["EXEC"],
    ]) {
      checks.acl("DRYRUN", username, ...args);
    }
    const replies = await checks.exec();
    acl = replies?.length === checks.length && replies.every(([err, reply]) => !err && reply === "OK") ? "verified" : "unverified";
  }
  const info = !infoReply?.[0] && typeof infoReply?.[1] === "string" ? parseInfo(infoReply[1]) : {};
  const setting = Object.fromEntries(settings.map((name, i) => {
    const [error, value] = config[i] ?? [];
    return [name, !error && Array.isArray(value) && value.length === 2 && value[0] === name &&
      typeof value[1] === "string" ? value[1] : null];
  }));
  const field = (name, pattern = /^\d+$/) => pattern.test(info[name] ?? "") ? info[name] : null;
  const capabilities = commandCapabilities(commandReply, commands);
  const options = client.options;
  const status = /^(ok|err)$/;
  const report = {
    version: field("redis_version", /^\d+(\.\d+){2,3}$/), runId: field("run_id", /^[a-f0-9]{40}$/),
    processId: field("process_id"),
    mode: field("redis_mode", /^(standalone|cluster|sentinel)$/), role: field("role", /^(master|slave)$/),
    replicas: field("connected_slaves"), sentinel: !!options.sentinels,
    masterId: options.name ? fingerprint(options.name) : null, db: Number(options.db),
    selectedDb: selected === undefined ? null : Number(selected), acl,
    tls: !!options.tls, credentialsConfigured: !!options.password, capabilities,
    restricted: Boolean(clientError || infoReply?.[0] || commandReply?.[0] || config.some(([error]) => error)),
    aof: field("aof_enabled"), fsync: setting.appendfsync, skipRewriteFsync: setting["no-appendfsync-on-rewrite"],
    loadTruncatedAof: setting["aof-load-truncated"],
    write: field("aof_last_write_status", status), rewrite: field("aof_last_bgrewrite_status", status),
    rewriting: field("aof_rewrite_in_progress"), pendingFsync: field("aof_pending_bio_fsync"),
    aofBytes: field("aof_current_size"), rdbSchedule: setting.save,
    directoryId: setting.dir ? fingerprint(setting.dir) : null, persistentVolume: null, diskFree: null,
    eviction: setting["maxmemory-policy"], maxmemory: setting.maxmemory,
    usedMemory: field("used_memory"), evictions: field("evicted_keys"), loading: field("loading"),
  };
  report.compatibleVersion = compatibleVersion(report.version);
  report.pinned = report.version === VERSION;
  report.durabilityCandidate = Boolean(report.compatibleVersion && report.runId && report.mode === "standalone" &&
    report.role === "master" && !report.sentinel && report.replicas === "0" && !report.restricted &&
    report.db === report.selectedDb &&
    setting.appendonly === "yes" && report.aof === "1" &&
    report.fsync === "always" && report.skipRewriteFsync === "no" && report.loadTruncatedAof === "no" && report.write === "ok" &&
    report.rewrite === "ok" && report.eviction === "noeviction" && report.loading === "0" &&
    /^\d+$/.test(report.maxmemory ?? "") && report.usedMemory !== null && report.rewriting === "0" &&
    (report.maxmemory === "0" || BigInt(report.usedMemory) < BigInt(report.maxmemory)) &&
    (!options.tls || options.tls.rejectUnauthorized !== false) && report.directoryId &&
    (!expectedTarget || (setting.dir === expectedTarget.dataDirectory && !aclError && username === expectedTarget.principal)));
  report.candidate = report.durabilityCandidate && report.acl === "verified" && Object.values(capabilities).every(Boolean);
  report.protectedReady = false; // Capacity, volume continuity and integrated recovery remain external gates.
  return report;
}

function parseInfo(raw) {
  return Object.fromEntries(raw.split(/\r?\n/).flatMap(line => {
    const delimiter = line.indexOf(":");
    return delimiter > 0 ? [[line.slice(0, delimiter), line.slice(delimiter + 1)]] : [];
  }));
}

function streamIdentity(report) {
  if (!report?.runId || report.role !== "master" || report.selectedDb == null ||
      report.db !== report.selectedDb || (report.sentinel && !report.masterId)) {
    throw new Error("Market Redis primary or database unverified.");
  }
  return [report.runId, report.selectedDb, report.masterId].join(":");
}

function requireLocalFsync(reply) {
  if (!Array.isArray(reply) || reply.length !== 2 || reply[0] !== 1 || reply[1] !== 0) {
    throw Object.assign(new Error("Local Redis fsync unconfirmed."), { code: "REDIS_LOCAL_FSYNC_UNCONFIRMED" });
  }
}

module.exports = { compatibleVersion, streamIdentity, VERSION, redisOptions, streamConfigured, openRedis, inspectRedis,
  checkEndpoint, sentinelHost, requireLocalFsync };

// Legacy installations retain their existing routes until both roles are explicitly
// switched. An unreachable explicit role must never send traffic to another store.
module.exports.marketRole = function marketRole(Redis) {
  let shared, identity, verified = false;
  let generation = 0;
  const configured = streamConfigured(process.env);
  function route() {
    if (!configured) return identity;
    if (!verified || shared?.status !== "ready") throw new Error("Market Redis route unavailable.");
    return identity;
  }
  function get(legacy) {
    if (!configured) return legacy();
    route();
    return shared;
  }
  async function verifyReader(client) {
    if (!configured) return;
    const [info, connection] = await Promise.all([client.info(), client.client("INFO")]);
    const reader = streamIdentity({
      runId: info.match(/^run_id:([a-f0-9]{40})/m)?.[1],
      role: info.match(/^role:(\w+)/m)?.[1],
      db: Number(client.options.db), selectedDb: Number(connection.match(/(?:^| )db=(\d+)/)?.[1]),
      sentinel: !!client.options.sentinels, masterId: client.options.name ? fingerprint(client.options.name) : null,
    });
    if (client.status !== "ready" || reader !== route()) throw new Error("Market Redis reader route mismatch.");
  }
  async function initialize(legacy) {
    if (!configured) {
      // Compare the actual legacy producer (cache) and reader (queue) at registration.
      // A provider that denies INFO can still use an identical configured endpoint.
      const client = legacy();
      const { host, port, db, name, sentinels } = client.options;
      const fallback = fingerprint(JSON.stringify([sentinels || [host, port], name, db]));
      identity = "legacy:" + fallback;
      const refresh = async () => {
        const current = generation;
        const info = await client.info("server").catch(() => "");
        const id = info.match(/^run_id:([a-f0-9]{40})/m)?.[1];
        if (current === generation) identity = "legacy:" + (id ? id + ":" + db : fallback);
      };
      client.on("close", () => { generation++; identity = "legacy:" + fallback; });
      client.on("ready", refresh);
      if (client.status === "ready") await Promise.race([refresh(), new Promise(resolve => setTimeout(resolve, 1500))]);
      if (process.env.REDIS_SENTINEL_HOSTS || process.env.REDIS_QUEUE_URL !== process.env.REDIS_CACHE_URL) {
        process.stderr.write("Legacy market stream routes may differ. Verify both Redis endpoints before live use.\n");
      }
      return;
    }
    const client = shared = openRedis(Redis, process.env, "market_stream", true);
    client.on("close", () => { generation++; verified = false; });
    let timer;
    try {
      await Promise.race([
        client.connect(),
        new Promise((_, reject) => { timer = setTimeout(reject, 6000); }),
      ]);
      if (await client.ping() !== "PONG") throw new Error();
    } catch {
      client.disconnect();
      throw new Error("Configured market Redis unavailable.");
    } finally { clearTimeout(timer); }
    async function verify() {
      const current = generation;
      const report = await inspectRedis(client);
      const next = streamIdentity(report);
      if (current !== generation || client.status !== "ready" || (identity && next !== identity)) {
        throw new Error("Market Redis route changed. Reconcile before restarting.");
      }
      identity = next;
      verified = true;
      return report;
    }
    const report = await verify().catch(() => {
      client.disconnect();
      throw new Error("Market Redis primary or database unverified.");
    });
    client.on("ready", () => {
      verify().catch(() => process.stderr.write("Market Redis reconnect unverified. Live delivery blocked.\n"));
    });
    if (!report?.compatibleVersion) { client.disconnect(); throw new Error("Redis 7.4.12 or newer is required."); }
    if (!report?.candidate) process.stderr.write("Market Redis capabilities unverified. Protected trading disabled.\n");
    if (process.env.LOG_LEVEL === "debug") console.log("Market Redis", report);
  }
  return {
    configured, get, initialize, route, verifyReader, generation: () => generation,
    blocking: () => openRedis(Redis, process.env, "market_stream", true, true),
    close() { shared?.disconnect(); shared = undefined; },
  };
};

const uuid = "[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}";
const primaryDb = "[a-f0-9]{40}:(?:0|[1-9][0-9]{0,15})";
const primaryDbPattern = new RegExp("^" + primaryDb + "$");
const challengePattern = new RegExp("^(" + uuid + "):(" + primaryDb + "):((?:0|[1-9][0-9]{0,19})-(?:0|[1-9][0-9]{0,19}))$");
const rootPattern = new RegExp("^coreza:live:v1:activation:" + uuid + ":" + uuid + ":" + uuid + "$");

class ProbeRejection extends Error {}

function assertDisposableRoute(report, expected) {
  if (!report.runId || report.db !== report.selectedDb || !report.credentialsConfigured ||
      report.mode !== "standalone" || report.role !== "master" || report.replicas !== "0" ||
      expected !== report.runId + ":" + report.selectedDb) {
    throw new ProbeRejection("route_unverified");
  }
}

function connectedPeer(client) {
  const socket = client.connector?.stream;
  if (client.status !== "ready" || !isIP(socket?.remoteAddress ?? "") ||
      socket.remotePort !== client.options.port || socket.destroyed) throw new Error("Disposable Redis peer unverified.");
  return { address: socket.remoteAddress, port: socket.remotePort, socket };
}

async function verifyAuthenticationRequired(Redis, peer, tls) {
  const anonymous = new Redis({ host: peer.address, port: peer.port, db: 0, username: null, password: null, tls,
    lazyConnect: true, enableReadyCheck: false, connectTimeout: 2000, commandTimeout: 2000,
    retryStrategy: () => null, autoResendUnfulfilledCommands: false, enableOfflineQueue: false, maxRetriesPerRequest: 0 });
  anonymous.on("error", () => {});
  try {
    await anonymous.connect();
    const connected = connectedPeer(anonymous);
    if (connected.address !== peer.address || connected.port !== peer.port) return "unknown";
    try { await anonymous.ping(); }
    catch (error) {
      return /^NOAUTH\b/.test(error.message) ? "verified" : "unknown";
    }
    return "denied";
  } catch {
    return "unknown";
  } finally {
    anonymous.disconnect();
  }
}
module.exports.verifyAuthenticationRequired = verifyAuthenticationRequired;
module.exports.aclEvidence = aclEvidence;

async function verifyProbeSession(client, peer, expected) {
  const [[serverError, server], [roleError, replication], [connectionError, connection]] =
    await client.pipeline().info("server").info("replication").client("INFO").exec();
  if (serverError || roleError || connectionError || typeof server !== "string" ||
      typeof replication !== "string" || typeof connection !== "string") throw new Error("Disposable Redis session unverified.");
  const info = parseInfo(server);
  const role = parseInfo(replication);
  const selected = connection.match(/(?:^| )db=(\d+)/)?.[1];
  if (info.redis_mode !== "standalone" || role.role !== "master" || role.connected_slaves !== "0" ||
      expected !== info.run_id + ":" + selected || connectedPeer(client).socket !== peer.socket) {
    throw new Error("Disposable Redis session changed.");
  }
}

function aclEvidence(reply) {
  if (!reply || reply[0]) return "unknown";
  if (reply[1] === "OK") return "verified";
  // Redis DRYRUN returns a bulk string for a denied command or key. An error reply
  // can mean DRYRUN itself was denied or the server did not recognize the command.
  return typeof reply[1] === "string" ? "denied" : "unknown";
}

// Minimum Q1 inventory. Repeat with the final scripts and their exact arguments once available.
async function inspectAuthorityAcl(client, report, [root, stream, group]) {
  const operations = [
    ["TYPE", root], ["EXISTS", root], ["PTTL", root], ["HLEN", root], ["HSTRLEN", root, "state"],
    ["HGET", root, "state"], ["HMGET", root, "bootstrap", "state"], ["HSET", root, "state", "fixture"],
    ["TIME"], ["EVAL", "return 1", 2, root, stream], ["WAITAOF", 1, 0, 1500],
    ["XRANGE", stream, "-", "+", "COUNT", 1], ["XPENDING", stream, group, "-", "+", 1],
    ["XINFO", "GROUPS", stream], ["INFO"], ["CLIENT", "INFO"], ["COMMAND", "INFO", "eval"],
    ...settings.map(name => ["CONFIG", "GET", name]), ["ACL", "WHOAMI"],
    ...(report.selectedDb ? [["SELECT", report.selectedDb]] : []),
  ];
  const nameOf = args => /^(XINFO|CLIENT|COMMAND|CONFIG|ACL)$/.test(args[0])
    ? args.slice(0, 2).join("|").toLowerCase() : args[0].toLowerCase();
  const names = [...new Set(operations.map(nameOf))];
  const [metadata, [, username]] = await client.pipeline()
    .call("COMMAND", "INFO", ...names).acl("WHOAMI").exec();
  const capabilities = commandCapabilities(metadata, names);
  const acl = Object.fromEntries(names.map(name => [name, "unknown"]));
  if (username) {
    const pipeline = client.pipeline();
    for (const args of operations) pipeline.acl("DRYRUN", username, ...args);
    const replies = await pipeline.exec();
    for (const name of names) {
      const checks = operations.flatMap((args, i) => nameOf(args) === name ? [aclEvidence(replies?.[i])] : []);
      if (checks.includes("denied")) acl[name] = "denied";
      else if (checks.every(result => result === "verified")) acl[name] = "verified";
    }
  }
  const minimumAuthorityAcl = Object.values(capabilities).every(Boolean) && Object.values(acl).every(value => value === "verified");
  return { runId: report.runId, db: report.selectedDb, authenticationRequired: true, capabilities, acl, minimumAuthorityAcl,
    durabilityCandidate: report.durabilityCandidate, protectedReady: report.protectedReady };
}

// Only the transport probe creates keys in this disposable namespace. Redis checks
// the exact field bytes without returning a mismatched stream entry to the client.
const matchProbeStream = [
  "local ttl = redis.call('pttl', KEYS[1])",
  "if ttl <= 0 or ttl > 120000 or redis.call('type', KEYS[1]).ok ~= 'stream' then return 0 end",
  "if redis.call('xlen', KEYS[1]) ~= 1 then return 0 end",
  "local rows = redis.call('xrange', KEYS[1], ARGV[1], ARGV[1], 'COUNT', 1)",
  "if #rows ~= 1 or rows[1][1] ~= ARGV[1] then return 0 end",
  "local fields = rows[1][2]",
  "if #fields ~= 2 or fields[1] ~= 'nonce' or fields[2] ~= ARGV[2] then return 0 end",
].join("\n");

const inspectProbeGroups = [
  "local info = redis.call('xinfo', 'STREAM', KEYS[1])",
  "local groups",
  "for i = 1, #info, 2 do if info[i] == 'groups' then groups = info[i+1] end end",
].join("\n");

const matchProbePending = [
  "if groups ~= 1 then return 0 end",
  "local pending = redis.call('xpending', KEYS[1], ARGV[2], '-', '+', 2)",
  "if #pending ~= 1 or pending[1][1] ~= ARGV[1] or pending[1][2] ~= ARGV[3] then return 0 end",
].join("\n");

// Explicit operator command in each service's environment. Never run at startup.
async function probe(action, args) {
  const [token, ...rest] = args;
  const write = action === "produce" || action === "consume";
  const authorityAudit = action === "audit-authority";
  const expected = action === "consume" ? rest[0] : token;
  const challenge = action === "consume" && challengePattern.exec(token ?? "");
  const role = action === "audit" && ["queue", "cache"].includes(token) ? token : "market_stream";
  const validAudit = action === "audit" && (args.length === 0 || (args.length === 1 && role !== "market_stream"));
  const validProduce = action === "produce" && args.length === 1;
  const validConsume = action === "consume" && args.length === 2 && challenge && challenge[2] === expected;
  const validAuthorityAudit = authorityAudit && args.length === 4 && rootPattern.test(rest[0]) &&
    rest.slice(1).every(value => value.length > 0 && value.length <= 1024 &&
      !/[\uD800-\uDFFF]/u.test(value) && Buffer.byteLength(value) <= 1024) && rest[0] !== rest[1];
  if (!validAudit && (!(validProduce || validConsume || validAuthorityAudit) || !primaryDbPattern.test(expected))) {
    throw new ProbeRejection("invalid_arguments");
  }

  const Redis = require("node:module").createRequire(process.cwd() + "/package.json")("ioredis");
  const connect = async (previousPeer) => {
    const client = openRedis(Redis, process.env, role);
    client.on("error", () => {}); // Keep transport and authentication errors out of CLI evidence.
    try {
      if ((write || authorityAudit) && (client.options.sentinels ||
          client.options.tls?.rejectUnauthorized === false ||
          (!isIP(client.options.host) && (client.options.host !== "redis-durable" || client.options.tls)) ||
          (client.options.port === 6379 && client.options.host !== "redis-durable"))) throw new Error();
      await client.connect();
      const report = await inspectRedis(client);
      if (write || authorityAudit) assertDisposableRoute(report, expected);
      if (write && !report.durabilityCandidate) throw new Error("Disposable Redis durability settings unverified.");
      if (validAudit) return { client, report };
      const peer = connectedPeer(client);
      if (previousPeer && (peer.address !== previousPeer.address || peer.port !== previousPeer.port)) throw new Error();
      const authentication = await verifyAuthenticationRequired(Redis, peer, client.options.tls);
      if (authentication !== "verified") {
        throw Object.assign(new Error("Disposable Redis authentication unverified."), { authentication });
      }
      await verifyProbeSession(client, peer, expected);
      return { client, report, peer };
    } catch (error) { client.disconnect(); throw error; }
  };
  const { client, report, peer } = await connect();
  try {
    if (action === "audit") return report;
    if (authorityAudit) return await inspectAuthorityAcl(client, report, rest);
    const id = action === "produce" ? randomUUID() : challenge[1];
    const key = "coreza:probe:" + id;
    const prefix = [id, report.runId, report.db].join(":") + ":";
    if (action === "produce") {
      const entry = await client.eval(`
        if redis.call('exists', KEYS[1]) ~= 0 or
           not redis.acl_check_cmd('expire', KEYS[1], '120') or
           not redis.acl_check_cmd('waitaof', '1', '0', '1500') or
           not redis.acl_check_cmd('pttl', KEYS[1]) then return false end
        local entry = redis.call('xadd', KEYS[1], '*', 'nonce', ARGV[1])
        redis.call('expire', KEYS[1], 120)
        return entry`, 1, key, id);
      if (!entry) throw new Error();
      // This connection cannot reconnect or resend. A timeout cannot issue a challenge.
      requireLocalFsync(await client.call("WAITAOF", 1, 0, 1500));
      if (await client.pttl(key) <= 0) throw new Error();
      return { challenge: prefix + entry, runId: report.runId, db: report.selectedDb, authentication: "verified" };
    }
    const entry = challenge[3];
    const recoveryConsumer = id + ":recovery";
    const expectedRows = [[Buffer.from(entry), [Buffer.from("nonce"), Buffer.from(id)]]];
    // Check the candidate and establish the first pending delivery in one script.
    const read = await client.callBuffer("EVAL", `
      ${matchProbeStream}
      ${inspectProbeGroups}
      if groups ~= 0 then return 0 end
      if not redis.acl_check_cmd('xreadgroup', 'GROUP', ARGV[2], ARGV[2], 'COUNT', '1', 'STREAMS', KEYS[1], '>') or
         not redis.acl_check_cmd('xpending', KEYS[1], ARGV[2], '-', '+', '2') or
         not redis.acl_check_cmd('xautoclaim', KEYS[1], ARGV[2], ARGV[3], '0', '0-0', 'COUNT', '1') or
         not redis.acl_check_cmd('xack', KEYS[1], ARGV[2], ARGV[1]) or
         not redis.acl_check_cmd('del', KEYS[1]) then return 0 end
      redis.call('xgroup', 'CREATE', KEYS[1], ARGV[2], '0')
      return redis.call('xreadgroup', 'GROUP', ARGV[2], ARGV[2], 'COUNT', '1', 'STREAMS', KEYS[1], '>')
    `, 1, key, entry, id, recoveryConsumer);
    if (read === 0) throw new ProbeRejection("probe_state_unverified");
    if (!isDeepStrictEqual(read, [[Buffer.from(key), expectedRows]])) throw new Error();
    client.disconnect();
    const next = await connect(peer);
    try {
      const reclaimed = await next.client.callBuffer("EVAL", `
        ${matchProbeStream}
        ${inspectProbeGroups}
        ${matchProbePending}
        return redis.call('xautoclaim', KEYS[1], ARGV[2], ARGV[4], '0', '0-0', 'COUNT', '1')
      `, 1, key, entry, id, id, recoveryConsumer);
      if (!isDeepStrictEqual(reclaimed, [Buffer.from("0-0"), expectedRows, []])) throw new Error();
      await verifyProbeSession(next.client, next.peer, expected);
      const deleted = await next.client.eval(`
        ${matchProbeStream}
        ${inspectProbeGroups}
        ${matchProbePending}
        if not redis.acl_check_cmd('del', KEYS[1]) then return 0 end
        if redis.call('xack', KEYS[1], ARGV[2], ARGV[1]) ~= 1 then return 0 end
        return redis.call('del', KEYS[1])`, 1, key, entry, id, recoveryConsumer);
      if (deleted !== 1) throw new Error();
      return { probeTransport: "verified", runId: report.runId, db: report.db, authenticationRequired: true,
        recovery: { runId: next.report.runId, db: next.report.db, authentication: "verified" }, entry };
    } finally { next.client.disconnect(); }
  } finally { client.disconnect(); }
}

if (require.main === module) {
  const deadline = setTimeout(() => process.exit(1), 20000);
  probe(process.argv[2], process.argv.slice(3)).then(result => {
    console.log(JSON.stringify(result));
    if ("minimumAuthorityAcl" in result && (!result.minimumAuthorityAcl || !result.durabilityCandidate)) process.exitCode = 1;
  }, error => {
    if (error instanceof ProbeRejection) console.error(JSON.stringify({ rejection: error.message }));
    if (error.authentication === "denied" || error.authentication === "unknown") {
      console.error(JSON.stringify({ authentication: error.authentication }));
    }
    console.error("Market Redis probe failed. Verify the arguments, disposable primary, database, ACL and challenge lifetime.");
    process.exitCode = 1;
  }).finally(() => clearTimeout(deadline));
}
