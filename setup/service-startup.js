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
      if (fs.existsSync(lockFile(root, id)) || fs.existsSync(recoveryFile(root, id))) throw new Error("A Coreza service lock already exists for " + id + ". Stop existing services and inspect the lock before retrying.");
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
const validPid = pid => Number.isSafeInteger(pid) && pid > 0 && pid <= 0x7fffffff;
const recoveryFile = (root, id) => lockFile(root, id) + ".recovery";
function validServiceLock(record) {
  if (!record || !validUuid(record.nonce) || !validPid(record.pid) ||
      !Number.isSafeInteger(record.createdAt) || record.createdAt <= 0) return false;
  if (record.version === undefined) {
    return record.phase === "starting" && record.childPid === undefined ||
      record.phase === "started" && validPid(record.childPid) &&
        (record.batch === null || validUuid(record.batch));
  }
  return record.version === 2 &&
    Array.isArray(record.ports) && record.ports.length > 0 && record.ports.length <= 4 &&
    record.ports.every(port => Number.isInteger(port) && port >= 1 && port <= 65535) &&
    (["prepared", "starting"].includes(record.phase) && record.childPid === undefined ||
      ["started", "stopped"].includes(record.phase) &&
        (record.phase === "stopped" && record.childPid === undefined || validPid(record.childPid)) &&
        (record.batch === undefined || record.batch === null || validUuid(record.batch)));
}

function serviceLockRecoveryState(record, { platform = process.platform, isAlive = pidAlive,
  groupStopped = require("./supabase-cli-home").groupStopped } = {}) {
  if (!validServiceLock(record)) return "invalid";
  if (isAlive(record.pid) || (record.childPid !== undefined && isAlive(record.childPid))) return "active";
  if (record.version === 2 && ["prepared", "stopped"].includes(record.phase)) return "safe";
  if (platform !== "win32" && record.phase === "started") {
    return groupStopped(record.childPid) ? "safe" : "active";
  }
  // Windows cannot prove a dead wrapper's orphaned descendants are gone.
  // A legacy or pre-acknowledgement lock has the same uncertainty.
  return "uncertain";
}

// A dead npm wrapper and free ports alone are not enough on Windows.
// Inspect remaining processes, including children with a dead parent and
// orphaned Node/npm/tsx/ts-node/Vite processes using the service entrypoints.
// Command lines are inspected locally and never included in diagnostics.
function windowsServiceProcessAssessment(rows, root, record, self = process.pid) {
  const blocked = (reason, row) => ({ clear: false, reason, ...(row ? { pid: row.ProcessId } : {}) });
  if (!Array.isArray(rows) || !rows.length || !rows.every(row =>
      row && (row.ProcessId === 0 || validPid(row.ProcessId)) &&
      (row.ParentProcessId === 0 || validPid(row.ParentProcessId)) && typeof row.Name === "string" &&
      (row.CommandLine === null || typeof row.CommandLine === "string") &&
      (row.CreatedAt === undefined || row.CreatedAt === null ||
        Number.isSafeInteger(row.CreatedAt) && row.CreatedAt > 0))) return blocked("invalid process inventory");
  const table = new Map(rows.map(row => [row.ProcessId, row]));
  if (table.size !== rows.length || !table.has(self)) return blocked("incomplete process inventory");
  const previous = new Set([record.pid, record.childPid].filter(validPid));
  for (const pid of previous) if (table.has(pid)) return blocked("recorded service process still present", table.get(pid));
  const checkout = root.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const ownPath = checkout + "/";
  const createdAt = record.createdAt;
  const predates = row => Number.isSafeInteger(createdAt) && Number.isSafeInteger(row.CreatedAt) &&
    // Leave a small margin for clock precision rather than guessing at equality.
    row.CreatedAt < createdAt - 2000;
  const runtime = /^(?:node(?:64)?|npm|npx|cmd|tsx|ts-node|vite)(?:\.exe)?$/i;
  const serviceCommand = /(?:launch-services\.js|\/node_modules\/(?:vite|tsx|ts-node)\/|(?:^|[\s/"'])(?:tsx|ts-node|vite)(?:\.cmd|\.exe)?(?=$|[\s"'])|(?:src|dist)\/index\.(?:ts|js)(?=$|[\s"'])|(?:npm(?:\.cmd|\.exe|-cli\.js)?|npx(?:\.cmd|\.exe|-cli\.js)?)["']?\s+(?:run\s+dev|start)\b)/i;
  // Recognize explicit service script paths, not a generic node.exe path or
  // arbitrary workspace argument. A clearly foreign service can coexist.
  const absoluteEntrypoint = /^(?:[a-z]:\/|\/\/).+\/(?:node_modules\/(?:\.bin\/(?:vite|tsx|ts-node)(?:\.cmd)?|(?:vite|tsx|ts-node)\/[^"']+)|setup\/launch-services\.js|(?:src|dist)\/index\.(?:ts|js))$/i;
  for (const row of rows) {
    if (row.ProcessId === self) continue;
    let parent = row.ParentProcessId;
    let child = row;
    const visited = new Set([row.ProcessId]);
    let unrelatedTree = predates(row);
    while (parent && !visited.has(parent)) {
      // A surviving direct/indirect child of the recorded wrapper is evidence
      // of old work, even if its executable is not a recognized Node tool.
      if (previous.has(parent)) return blocked("surviving service descendant", row);
      visited.add(parent);
      const ancestor = table.get(parent);
      if (!ancestor) break;
      // Windows may recycle a PID; a newer process cannot be this child's
      // parent. Without birth times do not infer unrelated ownership.
      if (!Number.isSafeInteger(child.CreatedAt) || !Number.isSafeInteger(ancestor.CreatedAt) ||
          ancestor.CreatedAt > child.CreatedAt) break;
      if (predates(ancestor)) unrelatedTree = true;
      child = ancestor;
      parent = ancestor.ParentProcessId;
    }
    if (!runtime.test(row.Name)) continue;
    const command = row.CommandLine?.replace(/\\/g, "/").toLowerCase();
    if (!command) {
      if (!unrelatedTree) return blocked("unidentified possible service process", row);
      continue;
    }
    if (!serviceCommand.test(command)) continue;
    if (command.includes(ownPath)) return blocked("service command references this checkout", row);
    const entrypoints = (command.match(/"[^"]*"|'[^']*'|[^\s"']+/g) ?? [])
      .map(token => token.replace(/^["']|["']$/g, ""))
      .filter(token => absoluteEntrypoint.test(token));
    // A foreign absolute service entrypoint is positive evidence, but do not
    // dismiss commands containing this checkout or an ambiguous relative path
    // on the basis of the Node executable path alone.
    if (entrypoints.length && entrypoints.every(entry => !entry.includes(ownPath))) continue;
    if (unrelatedTree) continue;
    return blocked("unattributed possible orphaned service process", row);
  }
  return { clear: true };
}

function windowsServiceProcessesClear(rows, root, record, self = process.pid) {
  return windowsServiceProcessAssessment(rows, root, record, self).clear;
}

async function inspectWindowsServiceProcesses(root, record) {
  const { execFile } = require("node:child_process");
  const { promisify } = require("node:util");
  const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
  try {
    const { stdout } = await promisify(execFile)(
      path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-Command",
        "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); $p=@(Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine,@{Name='CreatedAt';Expression={if ($_.CreationDate) { [DateTimeOffset]::new($_.CreationDate).ToUnixTimeMilliseconds() } else { $null }}}); ConvertTo-Json -InputObject $p -Compress"],
      { encoding: "utf8", timeout: 12000, maxBuffer: 8 * 1024 * 1024, windowsHide: true,
        env: { SystemRoot: systemRoot } });
    return windowsServiceProcessAssessment(JSON.parse(stdout), root, record);
  } catch {
    return { clear: false, reason: "Windows process inventory unavailable" };
  }
}

async function recoverServiceLock(root, id, ports, { checkPort, signal,
  platform = process.platform, inspectProcesses = inspectWindowsServiceProcesses } = {}) {
  if (!validId(id) || typeof checkPort !== "function" || !Array.isArray(ports) || !ports.length) {
    throw new Error("Invalid service lock recovery request.");
  }
  const file = lockFile(root, id);
  const guard = recoveryFile(root, id);
  const blocked = "Service " + id + " has a live or uncertain startup lock. Stop its runner and all descendants before retrying.";
  if (fs.existsSync(guard)) throw new Error("Service " + id + " has an interrupted lock recovery. Inspect " + path.basename(guard) + " before retrying.");
  const old = readRecord(file);
  if (!old) return false;
  const classify = record => serviceLockRecoveryState(record, { platform });
  const state = classify(old);
  if (state === "invalid" || state === "active") throw new Error(blocked);
  const checkedPorts = [...new Set([...ports, ...(old.ports ?? [])])];
  const verifyPorts = async () => {
    for (const port of checkedPorts) {
      signal?.throwIfAborted();
      await checkPort(id, port);
    }
  };
  await verifyPorts();
  const verifyStopped = async () => {
    if (state !== "uncertain") return;
    const result = platform === "win32" ? await inspectProcesses(root, old) : false;
    if (result === true || result?.clear === true) return;
    const detail = typeof result?.reason === "string" ? " Reason: " + result.reason +
      (validPid(result.pid) ? " (PID " + result.pid + ")" : "") + "." : "";
    throw new Error(blocked + " Automatic recovery could not rule out orphaned service processes." + detail + " Close old service terminals and retry.");
  };
  await verifyStopped();
  signal?.throwIfAborted();
  // Serialize deletion. Recheck the exact record and process state after
  // any asynchronous port or process check. Do not delete a
  // replacement lock or allow two recoverers to unlink each other's locks.
  let fd;
  try { fd = fs.openSync(guard, "wx", 0o600); }
  catch (error) { if (error.code === "EEXIST") throw new Error(blocked); throw error; }
  try {
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, nonce: randomUUID() }));
    const current = readRecord(file);
    if (!current) return false;
    if (JSON.stringify(current) !== JSON.stringify(old) ||
        classify(current) !== state) throw new Error(blocked);
    await verifyStopped();
    await verifyPorts();
    signal?.throwIfAborted();
    if (!sameRecord(file, old) || classify(old) !== state) throw new Error(blocked);
    fs.unlinkSync(file);
    console.log("Recovered stale Coreza service lock for " + id + ".");
    return true;
  } finally {
    fs.closeSync(fd);
    fs.unlinkSync(guard);
  }
}

function acquireServiceLock(root, id, ports) {
  if (!validId(id)) throw new Error("Unknown service.");
  const file = lockFile(root, id);
  const busy = "Service " + id + " already has a startup lock. Stop its runner and descendants before retrying.";
  if (fs.existsSync(recoveryFile(root, id))) throw new Error(busy);
  // New records distinguish a runner which has not spawned anything from
  // a crash in the window between spawning npm and recording its PID.
  let owner = { nonce: randomUUID(), pid: process.pid, createdAt: Date.now(), phase: "starting" };
  if (ports !== undefined) {
    if (!Array.isArray(ports) || !ports.length || ports.length > 4 ||
        !ports.every(port => Number.isInteger(port) && port >= 1 && port <= 65535)) throw new Error("Invalid service ports.");
    owner = { ...owner, version: 2, phase: "prepared", ports: [...ports] };
  }
  try { fs.writeFileSync(file, JSON.stringify(owner), { flag: "wx", mode: 0o600 }); }
  catch (error) {
    if (error.code !== "EEXIST") throw error;
    throw new Error(busy);
  }
  const update = next => {
    if (!sameRecord(file, owner)) throw new Error("Service startup lock changed.");
    const temp = file + "." + owner.nonce + ".tmp";
    let ownsTemp = false;
    try {
      fs.writeFileSync(temp, JSON.stringify(next), { flag: "wx", mode: 0o600 });
      ownsTemp = true;
      fs.renameSync(temp, file);
      owner = next;
    } finally { if (ownsTemp && fs.existsSync(temp)) fs.unlinkSync(temp); }
  };
  return {
    starting() {
      if (owner.version !== 2 || owner.phase !== "prepared") throw new Error("Invalid service spawn phase.");
      update({ ...owner, phase: "starting" });
    },
    started(childPid, batch) {
      if (!validPid(childPid) || owner.phase !== "starting") throw new Error("Invalid service startup acknowledgement.");
      update({ ...owner, phase: "started", childPid, batch: batch ?? null });
    },
    stopped() {
      if (owner.version === 2) update({ ...owner, phase: "stopped" });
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

const { redisOptions, streamConfigured, openRedis, inspectRedis, streamIdentity } =
  require("../coreza-backend/market-stream-service/redis-market.cjs");

async function pingRedis(Redis, values, usage, audit) {
  let client;
  let timer;
  let reachable = false;
  try {
    client = openRedis(Redis, values, usage);
    const check = async () => {
      await client.connect();
      if (await client.ping() !== "PONG") return false;
      reachable = true;
      if (!audit) return true;
      return await inspectRedis(client).catch(() => ({}));
    };
    return await Promise.race([check(), new Promise(resolve => { timer = setTimeout(() => resolve(reachable ? {} : false), 4500); })]);
  } catch { return false; }
  finally { clearTimeout(timer); client?.disconnect(); }
}
function redisTargets(root, ids = ["backend", "market-stream"], overrides = {}) {
  const { readRuntimeEnv } = require("./backendEnv");
  const locations = { backend: "coreza-backend", "market-stream": "coreza-backend/market-stream-service" };
  const targets = ids.map(id => {
    const directory = path.join(root, locations[id]);
    const values = { ...readRuntimeEnv(path.join(directory, ".env")).values, ...overrides };
    const Redis = require(require.resolve("ioredis", { paths: [directory] }));
    const explicit = streamConfigured(values);
    return { id, Redis, values, explicit, stream: explicit ? "market_stream" : id === "backend" ? "queue" : "cache" };
  });
  if (targets.some(target => target.explicit !== targets[0].explicit)) {
    throw new Error("Configure the market stream on both services before cutover.");
  }
  return targets;
}
async function verifyRedis(root, signal, ids, overrides) {
  const targets = redisTargets(root, ids, overrides);
  const deadline = Date.now() + 20_000;
  let failed;
  do {
    signal?.throwIfAborted();
    const checks = await Promise.all(targets.flatMap(({ id, Redis, values, stream }) =>
      [...new Set(["queue", "cache", stream])].map(async usage => ({
        name: id + " " + usage, stream: usage === stream,
        ok: await pingRedis(Redis, values, usage, true),
      }))));
    signal?.throwIfAborted();
    failed = checks.filter(check => !check.ok).map(check => check.name);
    if (!failed.length) {
      if (checks.some(c => c.ok.version && !c.ok.compatibleVersion)) {
        process.stderr.write("Legacy Redis detected. Modern readiness requires Redis 7.2+ and verified capabilities. See docs/redis.md before upgrading.\n");
      }
      const streams = checks.filter(c => c.stream);
      const [a, b] = streams.map(c => c.ok);
      if (targets[0].explicit) streams.forEach(({ ok }) => streamIdentity(ok));
      const mismatch = streams.some(({ ok }) => ok.selectedDb != null && ok.selectedDb !== ok.db) ||
        (b && (a.db !== b.db || a.masterId !== b.masterId || (a.runId && b.runId && a.runId !== b.runId)));
      if (mismatch && targets[0].explicit) throw new Error("Market stream primary, database or Sentinel master mismatch.");
      if (mismatch || !targets[0].explicit || streams.some(c => !c.ok.candidate)) {
        console.warn("Redis: " + (mismatch ? "split market stream detected" : "market durability unverified") +
          ". Protected trading disabled. See docs/redis.md.");
      }
      if (targets.some(t => t.values.LOG_LEVEL === "debug")) {
        console.log(JSON.stringify(streams));
      }
      return;
    }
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
module.exports = { windowsServiceProcessAssessment, windowsServiceProcessesClear, recoverServiceLock, serviceLockRecoveryState, queueRequests, consumeRequest, clearRequests, requestActive, acquireServiceLock, acknowledged, redisTargets, verifyRedis, redisOptions, serviceReadiness, waitForServices };
