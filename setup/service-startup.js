const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const { randomUUID } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");

const IDS = ["frontend", "backend", "market-stream"];
const REQUEST_TTL = 10 * 60_000;
const requestFile = (root, id) => path.join(root, ".coreza-service-request-" + id);
const lockFile = (root, id) => path.join(root, ".coreza-service-lock-" + id);
const batchFile = root => path.join(root, ".coreza-service-request-batch");
const validId = id => IDS.includes(id);
const validUuid = value => typeof value === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value);
function readRecord(file) {
  let stat;
  try { stat = fs.lstatSync(file); } catch (error) { if (error.code === "ENOENT") return null; throw error; }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) throw new Error("Invalid startup record: " + path.basename(file));
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch { throw new Error("Invalid startup record: " + path.basename(file)); }
}
function sameRecord(file, expected) {
  try { return JSON.stringify(readRecord(file)) === JSON.stringify(expected); }
  catch { return false; }
}
function removeOwned(file, expected) {
  if (!sameRecord(file, expected)) return;
  try { fs.unlinkSync(file); } catch (error) { if (error.code !== "ENOENT") throw error; }
}
function validRequest(record) {
  return record && validUuid(record.batch) && Number.isSafeInteger(record.createdAt);
}
function requestActive(root, record, now = Date.now()) {
  if (!validRequest(record)) return false;
  const age = now - record.createdAt;
  return age >= 0 && age <= REQUEST_TTL && sameRecord(batchFile(root), record) &&
    (!record.editor || pidAlive(record.editor.callerPid));
}
function queueRequests(root, now = Date.now(), editor) {
  const record = { batch: randomUUID(), createdAt: now, ...(editor ? { editor } : {}) };
  const created = [];
  const marker = batchFile(root);
  // Publish the exclusive batch marker before queueing any requests. An
  // interrupted launch is deliberately not reclaimed while still current.
  const oldBatch = readRecord(marker);
  if (oldBatch) {
    if (!validRequest(oldBatch)) throw new Error("Invalid startup batch record.");
    if (now - oldBatch.createdAt <= REQUEST_TTL) throw new Error("An earlier startup request is pending. Finish that startup or wait for it to expire.");
    removeOwned(marker, oldBatch);
  }
  try { fs.writeFileSync(marker, JSON.stringify(record), { flag: "wx", mode: 0o600 }); }
  catch (error) { if (error.code === "EEXIST") throw new Error("Another Coreza startup is pending."); throw error; }
  try {
    for (const id of IDS) {
      if (fs.existsSync(lockFile(root, id))) throw new Error("A Coreza service lock already exists for " + id + ". Stop existing services and inspect the lock before retrying.");
      const file = requestFile(root, id);
      const old = readRecord(file);
      if (old) {
        if (!validRequest(old)) throw new Error("Invalid startup request: " + path.basename(file));
        if (now - old.createdAt <= REQUEST_TTL) throw new Error("An earlier startup request is pending. Run the existing workspace task or wait for the request to expire.");
        removeOwned(file, old);
      }
      fs.writeFileSync(file, JSON.stringify(record), { flag: "wx", mode: 0o600 });
      created.push(file);
    }
    return record;
  } catch (error) {
    removeOwned(marker, record);
    for (const file of created) removeOwned(file, record);
    throw error;
  }
}
function clearRequests(root, record) {
  // Invalidate already claimed requests before removing remaining files.
  removeOwned(batchFile(root), record);
  for (const id of IDS) removeOwned(requestFile(root, id), record);
}
function consumeRequest(root, id, now = Date.now()) {
  if (!validId(id)) throw new Error("Unknown service.");
  // Caller holds the per-service lock. Rename claims the request once, even
  // when two editor windows have scheduled the same automatic task.
  const file = requestFile(root, id);
  const claimed = file + ".claim-" + randomUUID();
  try { fs.renameSync(file, claimed); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
  try {
    const record = readRecord(claimed);
    if (!validRequest(record)) throw new Error("Invalid startup request.");
    return requestActive(root, record, now) ? record : null;
  } finally { fs.unlinkSync(claimed); }
}
function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== "ESRCH"; }
}
function acquireServiceLock(root, id) {
  if (!validId(id)) throw new Error("Unknown service.");
  const file = lockFile(root, id);
  let owner = { nonce: randomUUID(), pid: process.pid, createdAt: Date.now(), phase: "starting" };
  try { fs.writeFileSync(file, JSON.stringify(owner), { flag: "wx", mode: 0o600 }); }
  catch (error) {
    if (error.code !== "EEXIST") throw error;
    throw new Error("Service " + id + " already has a startup lock. If interrupted, confirm its runner and all descendants have stopped before removing " + path.basename(file) + ".");
  }
  return {
    started(childPid, batch) {
      if (!sameRecord(file, owner)) throw new Error("Service startup lock changed.");
      const next = { ...owner, phase: "started", childPid, batch: batch ?? null };
      // Write a complete record atomically; the exclusive lock path always exists.
      const temp = file + "." + owner.nonce + ".tmp";
      try {
        fs.writeFileSync(temp, JSON.stringify(next), { flag: "wx", mode: 0o600 });
        fs.renameSync(temp, file);
        owner = next;
      } finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
    },
    release() {
      if (!sameRecord(file, owner)) throw new Error("Service lock changed; inspect it before retrying.");
      fs.unlinkSync(file);
    },
  };
}
function acknowledged(root, id, batch) {
  try {
    const record = readRecord(lockFile(root, id));
    return !!record && record.phase === "started" && record.batch === batch &&
      pidAlive(record.pid) && pidAlive(record.childPid);
  } catch { return false; }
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
async function pingRedis(Redis, values, usage) {
  let client;
  let timer;
  try {
    client = new Redis(...redisOptions(values, usage));
    client.on("error", () => {}); // no credential-bearing error messages
    const check = async () => { await client.connect(); return await client.ping() === "PONG"; };
    return await Promise.race([check(), new Promise(resolve => { timer = setTimeout(() => resolve(false), 4500); })]);
  } catch { return false; }
  finally { clearTimeout(timer); client?.disconnect(); }
}
async function verifyRedis(root, signal, ids = ["backend", "market-stream"]) {
  const { readRuntimeEnv } = require("./backendEnv");
  const locations = { backend: "coreza-backend", "market-stream": "coreza-backend/market-stream-service" };
  const targets = ids.map(id => {
    const directory = path.join(root, locations[id]);
    const values = readRuntimeEnv(path.join(directory, ".env")).values;
    const Redis = require(require.resolve("ioredis", { paths: [directory] }));
    return { id, Redis, values };
  });
  const deadline = Date.now() + 20_000;
  let failed;
  do {
    signal?.throwIfAborted();
    const checks = await Promise.all(targets.flatMap(({ id, Redis, values }) => ["queue", "cache"].map(async usage =>
      ({ name: id + " " + usage, ok: await pingRedis(Redis, values, usage) }))));
    signal?.throwIfAborted();
    failed = checks.filter(check => !check.ok).map(check => check.name);
    if (!failed.length) return;
    if (Date.now() < deadline) await delay(750, undefined, { signal });
  } while (Date.now() < deadline);
  throw new Error("Redis PING failed for " + failed.join(", ") + ". Start or configure the saved Redis endpoints before launching services.");
}

async function httpReady(port, route, predicate) {
  try {
    const response = await fetch("http://localhost:" + port + route, { redirect: "error", signal: AbortSignal.timeout(2000) });
    if (!response.ok) { await response.body?.cancel(); return false; }
    // Bound responses, including large health metrics. Never display their content.
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > 1024 * 1024) return false;
        chunks.push(Buffer.from(value));
      }
      return predicate(Buffer.concat(chunks).toString("utf8"), response.headers);
    } finally { await reader.cancel().catch(() => {}); }
  } catch { return false; }
}
function tcpReady(port) {
  return new Promise(resolve => {
    const socket = net.connect({ host: "localhost", port });
    const finish = value => { socket.destroy(); resolve(value); };
    socket.setTimeout(1500);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}
async function serviceReadiness(ports) {
  const [frontend, backend, websocket, market] = ports.map(([, port]) => port);
  const [html, vite, backendOk, ws, streamOk] = await Promise.all([
    httpReady(frontend, "/", (body, headers) => /text\/html/i.test(headers.get("content-type") || "") && /\/@vite\/client/.test(body)),
    httpReady(frontend, "/@vite/client", (_, headers) => /javascript/i.test(headers.get("content-type") || "")),
    httpReady(backend, "/health", body => { const health = JSON.parse(body); return health.status === "ok" && !!health.redis && Object.values(health.redis.circuitBreaker || {}).length === 3 && Object.values(health.redis.circuitBreaker).every(value => value === "CLOSED"); }),
    tcpReady(websocket),
    httpReady(market, "/health", body => { const health = JSON.parse(body); return health.status === "healthy" && health.service === "market-stream-service"; }),
  ]);
  return { frontend: html && vite, backend: backendOk && ws, "market-stream": streamOk };
}
async function waitForServices(root, ports, batch, { signal, progress = () => {}, timeout = 120_000 } = {}) {
  const deadline = Date.now() + timeout;
  let missing = IDS;
  do {
    signal?.throwIfAborted();
    const started = IDS.filter(id => acknowledged(root, id, batch));
    const health = started.length ? await serviceReadiness(ports) : {};
    missing = IDS.filter(id => !started.includes(id) || !health[id]);
    if (!missing.length) return;
    progress("Waiting for Coreza readiness: " + missing.join(", ") + "…");
    if (Date.now() < deadline) await delay(1000, undefined, { signal });
  } while (Date.now() < deadline);
  throw new Error("Startup not confirmed for " + missing.join(", ") + ". Check the service terminals; the frontend was not opened.");
}
module.exports = { queueRequests, consumeRequest, clearRequests, requestActive, acquireServiceLock, acknowledged, verifyRedis, redisOptions, serviceReadiness, waitForServices };
