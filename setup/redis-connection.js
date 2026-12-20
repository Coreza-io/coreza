// Redis clients used by setup. Keep the runtime topology on queue and cache.
const { createHash, randomUUID } = require("node:crypto");
const VERSION = "7.4.12";

function compatibleVersion(value) {
  const version = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(value);
  return !!version && version.slice(1).every(n => Number.isSafeInteger(Number(n))) &&
    (+version[1] > 7 || (+version[1] === 7 && (+version[2] > 4 || (+version[2] === 4 && +version[3] >= 12))));
}

function redisOptions(values, usage) {
  const base = { lazyConnect: true, family: 4, connectTimeout: 3000,
    commandTimeout: 3000, maxRetriesPerRequest: 0, retryStrategy: () => null,
    sentinelRetryStrategy: () => null, enableOfflineQueue: false };
  const tls = { rejectUnauthorized: values.REDIS_TLS_REJECT_UNAUTHORIZED !== "false" };
  if (values.REDIS_SENTINEL_HOSTS) {
    const sentinels = values.REDIS_SENTINEL_HOSTS.split(",").map(host => {
      const [hostname, port] = host.trim().split(":");
      return { host: hostname, port: parseInt(port, 10) || 26379 };
    });
    return [{ ...base, sentinels, name: values["REDIS_SENTINEL_MASTER_" + usage.toUpperCase()] || "mymaster-" + usage,
      sentinelPassword: values.REDIS_SENTINEL_PASSWORD, password: values.REDIS_PASSWORD,
      ...(values.REDIS_TLS === "true" ? { tls, enableTLSForSentinelMode: true } : {}) }];
  }
  const normalize = raw => {
    const normalized = (raw || "").replace(/%20/g, " ").trim();
    return { url: normalized.match(/(rediss?:\/\/\S+)/)?.[1] || normalized, flag: /(^|\s)--tls(\s|$)/.test(normalized) };
  };
  const primary = normalize(values["REDIS_" + usage.toUpperCase() + "_URL"]);
  const selected = primary.url ? primary : normalize(values.REDIS_URL);
  if (!selected.url || !/^rediss?:\/\//.test(selected.url)) throw new Error("Missing or invalid Redis URL.");
  return [selected.url, { ...base, ...(values.REDIS_TLS === "true" || selected.flag || selected.url.startsWith("rediss://") ? { tls } : {}) }];
}
function openRedis(Redis, values, usage) {
  const client = new Redis(...redisOptions(values, usage));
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

module.exports = { VERSION, compatibleVersion, redisOptions, openRedis, inspectRedis };
