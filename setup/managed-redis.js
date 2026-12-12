// Only a private, checkout-bound, pre-provisioned profile authorizes a start.
// A project .env file can select a connection, never an executable or command.
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const net = require("node:net");
const { createHash } = require("node:crypto");
const { spawn, execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { assertPrivateDirectory, assertPrivateSetupFile, readFileSnapshot } = require("./private-files");
const exec = promisify(execFile);
const { setTimeout: delay } = require("node:timers/promises");
const { VERSION, openRedis, inspectRedis } = require("../coreza-backend/market-stream-service/redis-market.cjs");
const { redisTargets, verifyRedis } = require("./service-startup");

const sha = value => createHash("sha256").update(value).digest("hex");
const unavailable = "Configured Redis unavailable. Provision or start the configured service. See docs/redis.md.";
const invalid = "Managed Redis profile or server identity not verified. Check docs/redis.md.";

// Windows-hosted Coreza can start one previously provisioned local Docker Desktop
// container. No Docker install, build, pull, create, exec, remove or service changes.
const dockerArgs = ["redis-server", "--bind", "0.0.0.0", "--protected-mode", "yes",
  "--port", "6379", "--dir", "/data", "--aclfile", "/data/users.acl",
  "--appendonly", "yes", "--appendfsync", "always", "--no-appendfsync-on-rewrite", "no",
  "--aof-load-truncated", "no", "--maxmemory-policy", "noeviction"];
const dockerHost = "npipe:////./pipe/dockerDesktopLinuxEngine";

function windowsProfile(root, options) {
  const { host, port, password, username } = options;
  if (options.sentinels || options.tls || host !== "127.0.0.1" || !Number.isInteger(port) ||
      port < 1024 || port > 65535 || port === 6380 || !password || (username && username !== "default") ||
      !process.env.LOCALAPPDATA) return;
  const dir = path.join(process.env.LOCALAPPDATA, "Coreza", "redis", String(port));
  const file = path.join(dir, "profile.json");
  if (!fs.existsSync(file)) return;
  try {
    assertPrivateDirectory(dir);
    const profile = JSON.parse(readFileSnapshot(file, assertPrivateSetupFile, 16384).contents);
    const binary = profile.executable;
    const project = fs.realpathSync(root);
    if (profile.kind !== "docker-desktop" || profile.project !== project || profile.port !== port ||
        profile.version !== VERSION || !/^[a-f0-9]{64}$/.test(profile.containerId) ||
        !/^sha256:[a-f0-9]{64}$/.test(profile.imageId) || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(profile.volume) ||
        !path.isAbsolute(binary) || path.basename(binary).toLowerCase() !== "docker.exe" ||
        fs.realpathSync(binary) !== binary || !fs.lstatSync(binary).isFile() ||
        binary.toLowerCase().startsWith(project.toLowerCase() + path.sep) ||
        sha(fs.readFileSync(binary)) !== profile.sha256) throw new Error();
    return { ...profile, kind: "docker-desktop", dir, port, binary };
  } catch { throw new Error(invalid); }
}

async function dockerCommand(profile, args, signal) {
  // Use only the local Linux-engine pipe, never ambient Docker context/host.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(SystemRoot|WINDIR|USERPROFILE|LOCALAPPDATA|APPDATA|HOME|TEMP|TMP|PATH|PATHEXT)$/i.test(key)));
  try {
    const { stdout } = await exec(profile.binary, ["--host", dockerHost, ...args], {
      env, shell: false, windowsHide: true, timeout: 10000, maxBuffer: 512 * 1024, signal,
    });
    return stdout;
  } catch { throw new Error("Approved local Docker Desktop Redis unavailable. Start Docker Desktop and verify the provisioned profile."); }
}

// Inspect only the exact approved immutable container identity. Exported port
// must be loopback-only and cannot be 6380. Reject unexpected mounts/privilege.
function verifyDockerContainer(profile, container) {
  const cfg = container?.Config;
  const host = container?.HostConfig;
  const bindings = host?.PortBindings;
  const mapped = bindings?.["6379/tcp"];
  const mounts = container?.Mounts;
  if (!Number.isInteger(profile.port) || profile.port < 1024 || profile.port > 65535 || profile.port === 6380 ||
      container?.Id !== profile.containerId || container.Image !== profile.imageId ||
      cfg?.Image !== "redis:" + VERSION + "-alpine" ||
      JSON.stringify(cfg.Cmd) !== JSON.stringify(dockerArgs) ||
      JSON.stringify(cfg.Entrypoint) !== JSON.stringify(["docker-entrypoint.sh"]) ||
      cfg.Labels?.["com.coreza.managed-redis"] !== "true" ||
      host?.Privileged || host?.PublishAllPorts || !["default", "bridge"].includes(host?.NetworkMode) ||
      (host?.CapAdd || []).length || (host?.Devices || []).length || (host?.DeviceRequests || []).length ||
      Object.keys(bindings || {}).length !== 1 || mapped?.length !== 1 ||
      mapped[0].HostIp !== "127.0.0.1" || mapped[0].HostPort !== String(profile.port) ||
      mounts?.length !== 1 || mounts[0].Type !== "volume" || mounts[0].Name !== profile.volume ||
      mounts[0].Destination !== "/data" || !mounts[0].RW) throw new Error(invalid);
  if (typeof container.State?.Running !== "boolean" || container.State.Paused || container.State.Restarting) throw new Error(invalid);
  return container.State.Running;
}

async function inspectDocker(profile, signal) {
  const raw = await dockerCommand(profile, ["container", "inspect", profile.containerId], signal);
  let rows;
  try { rows = JSON.parse(raw); } catch { throw new Error(invalid); }
  if (!Array.isArray(rows) || rows.length !== 1) throw new Error(invalid);
  return verifyDockerContainer(profile, rows[0]);
}

function profileFor(root, options) {
  if (process.platform === "win32") return windowsProfile(root, options);
  const { host, port, password, username } = options;
  if (!["linux", "darwin"].includes(process.platform) || options.sentinels || options.tls ||
      host !== "127.0.0.1" || !Number.isInteger(port) ||
      port < 1024 || port > 65535 || port === 6380) return;
  const dir = path.join(os.homedir(), ".config", "coreza", "redis", String(port));
  const file = path.join(dir, "profile.json");
  if (!fs.existsSync(file)) return;
  try {
    const project = fs.realpathSync(root);
    const uid = process.getuid();
    const check = (name, folder = false, binary = false) => {
      const stat = fs.lstatSync(name);
      if (!uid || fs.realpathSync(name) !== name || name.startsWith(project + path.sep) || name === project ||
          (folder ? !stat.isDirectory() : !stat.isFile()) ||
          (binary ? (![0, uid].includes(stat.uid) || stat.mode & 0o6022) : (stat.uid !== uid || stat.mode & 0o077))) {
        throw new Error();
      }
    };
    const config = path.join(dir, "redis.conf");
    const data = path.join(dir, "data");
    const acl = path.join(dir, "users.acl");
    check(dir, true);
    check(file);
    check(config);
    check(data, true);
    check(acl);
    fs.accessSync(data, fs.constants.W_OK | fs.constants.X_OK);
    const profile = JSON.parse(fs.readFileSync(file, "utf8"));
    const binary = profile.executable;
    if (profile.project !== project || profile.port !== port || profile.version !== VERSION ||
        !path.isAbsolute(binary) || !password || (username && username !== "default")) throw new Error();
    check(binary, false, true);
    fs.accessSync(binary, fs.constants.X_OK);
    const rules = fs.readFileSync(acl, "utf8");
    if (sha(fs.readFileSync(binary)) !== profile.sha256 || sha(rules) !== profile.aclSha256 ||
        !rules.startsWith("user default on #" + sha(password) + " ") ||
        /[\r\n]|\bnopass\b/i.test(rules.trim())) throw new Error();
    // Reject includes, modules, alternate listeners, and overrides of any managed directive.
    const lines = fs.readFileSync(config, "utf8").split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    const expected = ["bind 127.0.0.1", "protected-mode yes", "port " + port, "daemonize no",
      'dir "' + data + '"', 'aclfile "' + acl + '"', "appendonly yes", "appendfsync always",
      "no-appendfsync-on-rewrite no", "aof-load-truncated no", "maxmemory-policy noeviction"];
    if (/["\\\r\n]/.test(dir) || lines.sort().join("\n") !== expected.sort().join("\n")) throw new Error();
    return { dir, port, binary, config, data };
  } catch { throw new Error(invalid); }
}

async function probe(endpoint, profile, pid) {
  if (profile?.kind === "docker-desktop" && !await inspectDocker(profile)) return false;
  const { Redis, values, usage } = endpoint;
  const client = openRedis(Redis, values, usage);
  let timer;
  async function inspect() {
    await client.connect();
    if (await client.ping() !== "PONG") return false;
    if (!profile) return true;
    const report = await inspectRedis(client);
    const info = await client.info("server");
    const field = key => info.match(new RegExp("^" + key + ":(.*)$", "m"))?.[1];
    const [, dir] = await client.config("GET", "dir");
    const [, truncated] = await client.config("GET", "aof-load-truncated");
    if (!report.pinned || !report.candidate || truncated !== "no") throw new Error(invalid);
    if (profile.kind === "docker-desktop") {
      if (dir !== "/data" || Number(field("tcp_port")) !== 6379 ||
          Number(field("process_id")) !== 1 || !await inspectDocker(profile)) throw new Error(invalid);
    } else if (dir !== profile.data || field("config_file") !== profile.config ||
        field("executable") !== profile.binary || Number(field("tcp_port")) !== profile.port ||
        !(Number(field("process_id")) > 0) || (pid && Number(field("process_id")) !== pid)) throw new Error(invalid);
    return true;
  }
  try {
    return await Promise.race([inspect(), new Promise(resolve => { timer = setTimeout(() => resolve(false), 5000); })]);
  } catch (error) {
    if (error.message === invalid) throw error;
    return false;
  } finally { clearTimeout(timer); client.disconnect(); }
}

async function lockProfile(profile, signal) {
  const file = path.join(profile.dir, "startup.lock");
  for (let i = 0; i < 150; i++) {
    signal?.throwIfAborted();
    try {
      fs.mkdirSync(file, { mode: 0o700 });
      return () => fs.rmdirSync(file);
    } catch (error) {
      if (error.code !== "EEXIST") throw new Error(invalid);
      await delay(150, undefined, { signal });
    }
  }
  throw new Error("Managed Redis startup lock busy. Confirm the other launcher has exited before clearing startup.lock.");
}

async function startRedis(endpoint, signal) {
  const profile = profileFor(this.projectRoot, endpoint.options);
  if (!profile) throw new Error(unavailable);
  const ensureFreePort = () => new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", () => reject(new Error("Managed Redis port occupied. Verify its owner and credentials.")));
    server.listen({ host: "127.0.0.1", port: profile.port, exclusive: true }, () => server.close(resolve));
  });
  signal?.throwIfAborted();
  if (profile.kind === "docker-desktop") {
    // A running container can already own its published port while Redis is
    // loading the AOF. Wait for that exact container instead of treating its
    // own port as a conflict. Check a free port only before starting a stopped
    // container; recheck identity after the port probe.
    if (!await inspectDocker(profile, signal)) {
      await ensureFreePort();
      signal?.throwIfAborted();
      if (!await inspectDocker(profile, signal)) {
        await dockerCommand(profile, ["container", "start", profile.containerId], signal);
      }
    }
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      signal?.throwIfAborted();
      if (await probe(endpoint, profile)) return;
      await delay(200, undefined, { signal });
    }
    throw new Error("Managed Docker Redis readiness unverified. Check the approved container; no Coreza services launched.");
  }
  await ensureFreePort();
  signal?.throwIfAborted();
  let child;
  try {
    child = spawn(profile.binary, [profile.config], {
      cwd: profile.dir, shell: false, detached: true, stdio: "ignore", env: {},
    });
  } catch { throw new Error("Unable to start the approved Redis executable."); }
  let exited = false;
  child.once("error", () => { exited = true; });
  child.once("exit", () => { exited = true; });
  child.unref();
  const deadline = Date.now() + 15000;
  try {
    while (child.pid && !exited && Date.now() < deadline) {
      await delay(200, undefined, { signal });
      if (!exited && await probe(endpoint, profile, child.pid) && !exited) return;
    }
    throw new Error("Managed Redis startup failed or timed out. Check the private configuration and persistence.");
  } catch (error) {
    // Foreground-only configuration. Never signal a PID obtained from a listener or lock file.
    if (child.pid && !exited) child.kill("SIGTERM");
    throw error;
  }
}

async function startRedisInstances(endpoints, { signal, progress = console.log } = {}) {
  // Collapse identical role configurations before reading and hashing the approved binary.
  // The final service check still validates every independently configured client.
  const unique = new Map();
  for (const endpoint of endpoints) {
    const { host, port, username, password, db, tls, sentinels, name, sentinelPassword } = endpoint.options;
    unique.set(sha(JSON.stringify([host, port, username, password, db, tls, sentinels, name, sentinelPassword])), endpoint);
  }
  const missing = new Map();
  await Promise.all([...unique.values()].map(async endpoint => {
    const profile = profileFor(this.projectRoot, endpoint.options);
    if (await probe(endpoint, profile)) return;
    if (!profile) throw new Error(unavailable);
    missing.set(profile.port, { endpoint, profile });
  }));
  let started = 0;
  for (const { endpoint, profile } of missing.values()) {
    const release = await lockProfile(profile, signal);
    try {
      if (await probe(endpoint, profile)) continue;
      progress("Starting Coreza-managed Redis…");
      await this.startRedis(endpoint, signal);
      started++;
    } finally { release(); }
  }
  if (!started) progress("Redis already running — reused.");
  return { started, checked: unique.size };
}

async function checkAndStartRedis({ signal, ids, overrides = {}, progress = console.log } = {}) {
  if (this.options.noStart) return { skipped: true };
  signal?.throwIfAborted();
  const targets = redisTargets(this.projectRoot, ids, overrides);
  const endpoints = targets.flatMap(({ Redis, values, stream }) =>
    [...new Set(["queue", "cache", stream])].map(usage => {
      const client = openRedis(Redis, values, usage); // lazy, no socket
      return { Redis, values, usage, options: client.options };
    }));
  const result = await this.startRedisInstances(endpoints, { signal, progress });
  await verifyRedis(this.projectRoot, signal, ids, overrides);
  progress("Redis ready for service startup.");
  return result;
}

module.exports = { checkAndStartRedis, startRedisInstances, startRedis, verifyDockerContainer, dockerArgs };
