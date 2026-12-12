// Shared by the two separately packaged services and the setup launcher.
// No connection is created at import. Always use the calling service's ioredis.
const { createHash, randomUUID } = require("node:crypto");
const VERSION = "7.4.12";

function compatibleVersion(value) {
  const version = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(value);
  return !!version && version.slice(1).every(n => Number.isSafeInteger(Number(n))) &&
    (+version[1] > 7 || (+version[1] === 7 && +version[2] >= 2));
}

function streamConfigured(values) {
  return !!(values.REDIS_MARKET_STREAM_URL || values.REDIS_SENTINEL_MASTER_MARKET_STREAM);
}

const net = require("node:net");
const dns = require("node:dns").promises;
const os = require("node:os");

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

// Resolve before creating a socket and use the checked address, including on reconnect.
// Never hand a checked hostname back to the resolver a second time.
async function destination({ host, port, family, password, tls }) {
  if (Number(port) !== 6380) return { host, port, family };
  if (!host || !password || /^localhost\.?$/i.test(host)) throw new Error("Excluded or unauthenticated Redis endpoint.");
  const local = new net.BlockList();
  local.addSubnet("127.0.0.0", 8);
  local.addAddress("0.0.0.0");
  local.addAddress("::", "ipv6");
  local.addAddress("::1", "ipv6");
  for (const addr of Object.values(os.networkInterfaces()).flat()) {
    if (addr) local.addAddress(addr.address.split("%")[0], addr.family.toLowerCase());
  }
  let timer;
  const addresses = await Promise.race([
    dns.lookup(host, { all: true }),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Redis host unresolved.")), 2500); }),
  ]).finally(() => clearTimeout(timer));
  const selected = addresses.find(a => !family || a.family === family) || addresses[0];
  if (!selected || addresses.some(a => local.check(a.address.split("%")[0], "ipv" + a.family))) {
    throw new Error("Excluded local or unresolved Redis endpoint.");
  }
  return { host: selected.address, port, family: selected.family,
    ...(tls && !net.isIP(host) ? { servername: host } : {}) };
}

function connectorOptions(Redis, options) {
  if (!options.sentinels && Number(options.port) !== 6380) return {};
  class CheckedSocket extends Redis.AbstractConnector {
    constructor(opts) { super(opts.disconnectTimeout); this.options = opts; }
    async connect() {
      this.connecting = true;
      const address = await destination(this.options);
      if (!this.connecting) throw new Error("Redis connection cancelled.");
      const tls = this.options.tls;
      this.stream = tls ? require("node:tls").connect({ ...tls, ...address }) : net.createConnection(address);
      this.stream.once("error", err => { this.firstError = err; });
      return this.stream;
    }
  }
  if (!options.sentinels) return { Connector: CheckedSocket };
  // ioredis makes independent connections to Sentinel peers and discovered primaries.
  class CheckedSentinel extends Redis.SentinelConnector {
    connectToSentinel(peer, extra) {
      return super.connectToSentinel(peer, { ...extra, ...(Number(peer.port) === 6380 ? { Connector: CheckedSocket } : {}) });
    }
    async resolve(peer) {
      const target = await super.resolve(peer);
      if (!target || Number(target.port) !== 6380) return target;
      return destination({ ...target, password: this.options.password, tls: this.options.tls });
    }
  }
  return { Connector: CheckedSentinel };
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
  const target = typeof args[0] === "string" ? checkEndpoint(args[0]) : options;
  Object.assign(options, connectorOptions(Redis, target));
  if (!options.sentinels && !runtime) options.enableReadyCheck = false;
  // A blocking connection owns pending deliveries. Never silently reconnect it.
  if (blocking) options.commandTimeout = 10000; // WorkflowRunner blocks for 5 seconds.
  else if (runtime) options.retryStrategy = options.sentinelRetryStrategy = n => Math.min(n * 200, 3000);
  const client = new Redis(...args);
  if (Number(client.options.port) === 6380 && !options.Connector) throw new Error("Redis endpoint mismatch.");
  // ioredis can emit a failed SELECT without closing the connection.
  client.on("error", error => {
    if (error.command?.name?.toLowerCase() === "select") client.disconnect();
  });
  return client;
}

const commands = ["xadd", "xreadgroup", "xack", "xgroup", "xpending", "xautoclaim", "waitaof", "eval", "multi", "exec"];
const settings = ["appendonly", "appendfsync", "no-appendfsync-on-rewrite", "save", "dir", "maxmemory-policy", "maxmemory"];
const fingerprint = text => createHash("sha256").update(text).digest("hex").slice(0, 16);

// Read-only and allowlisted. Denied commands and absent fields remain unknown.
async function inspectRedis(client) {
  const pipeline = client.pipeline().info().call("COMMAND", "INFO", ...commands);
  for (const name of settings) pipeline.config("GET", name);
  pipeline.client("INFO").acl("WHOAMI");
  const [infoReply, commandReply, ...config] = await pipeline.exec();
  const [, username] = config.pop();
  const [clientError, clientInfo] = config.pop();
  const selected = clientInfo?.match(/(?:^| )db=(\d+)/)?.[1];
  let acl = null;
  if (username) {
    const checks = client.pipeline();
    // COMMAND INFO only proves availability. DRYRUN also checks command and key permissions.
    const key = `strategy:userId:${randomUUID()}:workflowId:${randomUUID()}:stream`;
    const group = "strategy-group:" + randomUUID();
    const reply = "md:delivery:" + randomUUID();
    for (const args of [
      ["EXISTS", key], ["XADD", key, "*", "event", "{}"], ["XLEN", key], ["XINFO", "GROUPS", key],
      ["XRANGE", key, "1-0", "1-0"], ["XTRIM", key, "MINID", "1-0"], ["EVALSHA", "0".repeat(40), 1, key],
      ["XGROUP", "CREATE", key, group, "0", "MKSTREAM"], ["XGROUP", "CREATECONSUMER", key, group, "consumer"],
      ["RPUSH", reply, "ready"], ["EXPIRE", reply, 5], ["BLPOP", reply, 2],
      ["XREADGROUP", "GROUP", group, "consumer", "BLOCK", 5000, "COUNT", 10, "STREAMS", key, ">"],
      ["XPENDING", key, group], ["XAUTOCLAIM", key, group, "consumer", 60000, "0-0", "COUNT", 10],
      ["XACK", key, group, "1-0"], ["DEL", key], ["EVAL", "return 1", 1, key],
      ["WAITAOF", 1, 0, 1000], ["MULTI"], ["EXEC"],
    ]) {
      checks.acl("DRYRUN", username, ...args);
    }
    const replies = await checks.exec();
    acl = replies.length === checks.length && replies.every(([err, reply]) => !err && reply === "OK") ? "verified" : "unverified";
  }
  const info = Object.fromEntries((infoReply[1] || "").split("\r\n").map(line => line.split(":")));
  const setting = Object.fromEntries(settings.map((name, i) => [name, config[i]?.[1]?.[1] ?? null]));
  const field = (name, pattern = /^\d+$/) => pattern.test(info[name] ?? "") ? info[name] : null;
  const capabilities = Object.fromEntries(commands.map((name, i) =>
    [name, commandReply[0] ? null : commandReply[1]?.[i]?.[0] === name]));
  const options = client.options;
  const status = /^(ok|err)$/;
  const report = {
    version: field("redis_version", /^\d+(\.\d+){2,3}$/), runId: field("run_id", /^[a-f0-9]{40}$/),
    mode: field("redis_mode", /^(standalone|cluster|sentinel)$/), role: field("role", /^(master|slave)$/),
    replicas: field("connected_slaves"), sentinel: !!options.sentinels,
    masterId: options.name ? fingerprint(options.name) : null, db: Number(options.db),
    selectedDb: selected === undefined ? null : Number(selected), acl,
    tls: !!options.tls, credentialsConfigured: !!options.password, capabilities,
    restricted: !!(clientError || infoReply[0] || commandReply[0] || config.some(([error]) => error)),
    aof: field("aof_enabled"), fsync: setting.appendfsync, skipRewriteFsync: setting["no-appendfsync-on-rewrite"],
    write: field("aof_last_write_status", status), rewrite: field("aof_last_bgrewrite_status", status),
    rewriting: field("aof_rewrite_in_progress"), pendingFsync: field("aof_pending_bio_fsync"),
    aofBytes: field("aof_current_size"), rdbSchedule: setting.save,
    directoryId: setting.dir ? fingerprint(setting.dir) : null, persistentVolume: null, diskFree: null,
    eviction: setting["maxmemory-policy"], maxmemory: setting.maxmemory,
    usedMemory: field("used_memory"), evictions: field("evicted_keys"), loading: field("loading"),
  };
  report.compatibleVersion = compatibleVersion(report.version);
  report.pinned = report.version === VERSION;
  report.candidate = Boolean(report.compatibleVersion && report.runId && report.mode === "standalone" &&
    report.role === "master" && !report.sentinel && report.replicas === "0" && !report.restricted &&
    report.acl === "verified" && report.db === report.selectedDb && Object.values(capabilities).every(Boolean) &&
    setting.appendonly === "yes" && report.aof === "1" &&
    report.fsync === "always" && report.skipRewriteFsync === "no" && report.write === "ok" &&
    report.rewrite === "ok" && report.eviction === "noeviction" && report.loading === "0" &&
    report.maxmemory !== null && report.usedMemory !== null && report.rewriting === "0" &&
    (report.maxmemory === "0" || BigInt(report.usedMemory) < BigInt(report.maxmemory)) &&
    (!options.tls || options.tls.rejectUnauthorized !== false) && report.directoryId);
  report.protectedReady = false; // Capacity, volume continuity and integrated recovery remain external gates.
  return report;
}

function streamIdentity(report) {
  if (!report?.runId || report.role !== "master" || report.selectedDb == null ||
      report.db !== report.selectedDb || (report.sentinel && !report.masterId)) {
    throw new Error("Market Redis primary or database unverified.");
  }
  return [report.runId, report.selectedDb, report.masterId].join(":");
}

module.exports = { compatibleVersion, streamIdentity, VERSION, redisOptions, streamConfigured, openRedis, inspectRedis, connectorOptions, checkEndpoint, sentinelHost, destination };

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
    if (!report?.candidate) process.stderr.write("Market Redis capabilities unverified. Protected trading disabled.\n");
    if (process.env.LOG_LEVEL === "debug") console.log("Market Redis", report);
  }
  return {
    configured, get, initialize, route, verifyReader, generation: () => generation,
    blocking: () => openRedis(Redis, process.env, "market_stream", true, true),
    close() { shared?.disconnect(); shared = undefined; },
  };
};

// Explicit operator command in each service's environment. Never run at startup.
async function probe(action, token) {
  const Redis = require("node:module").createRequire(process.cwd() + "/package.json")("ioredis");
  const role = action === "audit" && ["queue", "cache"].includes(token) ? token : "market_stream";
  const connect = async () => {
    const client = openRedis(Redis, process.env, role);
    try {
      if (action !== "audit" && (client.options.sentinels ||
          (client.options.port === 6379 && client.options.host !== "redis-durable"))) throw new Error();
      await client.connect();
      const report = await inspectRedis(client);
      if (action !== "audit" && (report.db !== report.selectedDb || !report.runId || report.role !== "master" || report.mode !== "standalone")) throw new Error();
      return { client, report };
    } catch (error) { client.disconnect(); throw error; }
  };
  const { client, report } = await connect();
  try {
    if (action === "audit") return report;
    const id = action === "produce" ? randomUUID() : token?.split(":")[0];
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)) throw new Error();
    const key = "coreza:probe:" + id;
    const prefix = [id, report.runId, report.db].join(":") + ":";
    if (action === "produce") {
      const entry = await client.eval(`
        if redis.call('exists', KEYS[1]) ~= 0 or not redis.acl_check_cmd('expire', KEYS[1], '120') then return false end
        local entry = redis.call('xadd', KEYS[1], '*', 'nonce', ARGV[1])
        redis.call('expire', KEYS[1], 120)
        return entry`, 1, key, id);
      if (!entry) throw new Error();
      // This connection cannot reconnect or resend. A timeout cannot issue a challenge.
      const [local] = await client.call("WAITAOF", 1, 0, 1500);
      if (local !== 1) throw new Error();
      return { challenge: prefix + entry };
    }
    if (action !== "consume" || !token.startsWith(prefix)) throw new Error();
    const entry = token.slice(prefix.length);
    const expected = [[entry, ["nonce", id]]];
    if (JSON.stringify(await client.xrange(key, "-", "+", "COUNT", 2)) !== JSON.stringify(expected)) throw new Error();
    await client.xgroup("CREATE", key, id, "0");
    const read = await client.xreadgroup("GROUP", id, id, "COUNT", 1, "STREAMS", key, ">");
    if (JSON.stringify(read) !== JSON.stringify([[key, expected]])) throw new Error();
    client.disconnect();
    const next = await connect();
    try {
      if (next.report.runId !== report.runId || next.report.db !== report.db) throw new Error();
      const reclaimed = await next.client.call("XAUTOCLAIM", key, id, id, 0, "0-0");
      if (JSON.stringify(reclaimed) !== JSON.stringify(["0-0", expected, []])) throw new Error();
      if (await next.client.xack(key, id, entry) !== 1) throw new Error();
      const deleted = await next.client.eval(`
        local rows = redis.call('xrange', KEYS[1], '-', '+', 'COUNT', 2)
        if #rows == 1 and rows[1][1] == ARGV[1] and #rows[1][2] == 2 and rows[1][2][1] == 'nonce' and rows[1][2][2] == ARGV[2] then
          return redis.call('del', KEYS[1])
        end
        return 0`, 1, key, entry, id);
      if (deleted !== 1) throw new Error();
      return { probeTransport: "verified", runId: report.runId, db: report.db, entry };
    } finally { next.client.disconnect(); }
  } finally { client.disconnect(); }
}

if (require.main === module) {
  const deadline = setTimeout(() => process.exit(1), 20000);
  probe(process.argv[2], process.argv[3]).then(result => console.log(JSON.stringify(result)), () => {
    console.error("Market Redis probe failed. Verify the role, primary, database, ACL and challenge lifetime.");
    process.exitCode = 1;
  }).finally(() => clearTimeout(deadline));
}
