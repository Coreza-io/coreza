// Only a private, checkout-bound native profile authorizes a start.
// A project .env file can select a connection, never an executable or command.
const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const { createHash } = require("node:crypto");
const { spawn } = require("node:child_process");
const { assertPrivateDirectory } = require("./private-files");
const { setTimeout: delay } = require("node:timers/promises");
const { compatibleVersion, openRedis, inspectRedis } = require("../coreza-backend/market-stream-service/redis-market.cjs");
const { redisTargets, verifyRedis } = require("./service-startup");
const { profileDirectory, privateText, configLines, nativePath, bundleDigest, envForRedis } = require("./redis-install");

const providers = require("./redis-providers");
const sha = value => createHash("sha256").update(value).digest("hex");
const unavailable = "Configured Redis unavailable. Provision or start the configured service. See docs/redis.md.";
const invalid = "Managed Redis profile or server identity not verified. Check docs/redis.md.";

function profileFor(root, options) {
  const { host, port, password, username } = options;
  if (options.sentinels || options.tls || host !== "127.0.0.1" || !Number.isInteger(port) ||
      port < 1024 || port > 65535 || !password || (username && username !== "default")) return;
  const dir = profileDirectory(port);
  const file = path.join(dir, "profile.json");
  if (!fs.existsSync(file)) return;
  try {
    assertPrivateDirectory(dir);
    const profile = JSON.parse(privateText(file));
    if (["docker-desktop", "wsl"].includes(profile.kind)) return providers.validateProfile(profile, root, port, password, dir);
    if (profile.kind && profile.kind !== "native") return;
    const project = fs.realpathSync(root);
    const binary = profile.executable;
    if (profile.project !== project || profile.port !== port || !compatibleVersion(profile.version) ||
        !path.isAbsolute(binary) || fs.realpathSync(binary) !== binary ||
        !fs.lstatSync(binary).isFile() ||
        nativePath(binary, project).startsWith(nativePath(project, project) + path.sep) ||
        sha(fs.readFileSync(binary)) !== profile.sha256) throw new Error();
    if (process.platform !== "win32") {
      const uid = process.getuid();
      const stat = fs.statSync(binary);
      if (!uid || ![uid, 0].includes(stat.uid) || stat.mode & 0o6022) throw new Error();
      fs.accessSync(binary, fs.constants.X_OK);
    }
    if (profile.bundleDigest) {
      const bundle = path.join(dir, "bin");
      if (!nativePath(binary, dir).startsWith(nativePath(bundle, dir) + path.sep) ||
          bundleDigest(bundle) !== profile.bundleDigest) throw new Error();
    }
    const config = path.join(dir, "redis.conf");
    const data = path.join(dir, "data");
    const acl = path.join(dir, "users.acl");
    assertPrivateDirectory(data);
    const rules = privateText(acl);
    if (sha(rules) !== profile.aclSha256 ||
        !rules.startsWith("user default on #" + sha(password) + " ") ||
        /[\r\n]|\bnopass\b/i.test(rules.trim())) throw new Error();
    const lines = privateText(config).split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    if (lines.sort().join("\n") !== configLines(dir, port).sort().join("\n")) throw new Error();
    return { dir, port, binary, config, data, version: profile.version };
  } catch { throw new Error(invalid); }
}

async function probe(endpoint, profile, pid) {
  if (profile?.kind === "docker-desktop" && !await providers.inspectDocker(profile)) return false;
  const { Redis, values, usage } = endpoint;
  const client = openRedis(Redis, values, usage);
  let timer;
  async function inspect() {
    await client.connect();
    if (await client.ping() !== "PONG") return false;
    const info = await client.info("server");
    if (!compatibleVersion(info.match(/^redis_version:(\d+\.\d+\.\d+)\r?$/m)?.[1])) {
      throw new Error("Redis 7.4.12 or newer is required. Rerun Coreza setup to upgrade.");
    }
    if (!profile) return true;
    const report = await inspectRedis(client);
    const field = key => info.match(new RegExp("^" + key + ":(.*)$", "m"))?.[1];
    const [, dir] = await client.config("GET", "dir");
    const [, truncated] = await client.config("GET", "aof-load-truncated");
    if (report.version !== profile.version || !report.candidate || truncated !== "no") throw new Error(invalid);
    // The Windows community build uses a POSIX runtime. Compare canonical
    // paths and selected port; its reported POSIX PID need not be the Win32 PID.
    if (["docker-desktop", "wsl"].includes(profile.kind)) {
      if (!providers.matchesServer(profile, dir, field)) throw new Error(invalid);
      return true;
    }
    if (nativePath(dir, profile.dir) !== nativePath(profile.data, profile.dir) ||
        nativePath(field("config_file"), profile.dir) !== nativePath(profile.config, profile.dir) ||
        nativePath(field("executable"), profile.dir) !== nativePath(profile.binary, profile.dir) ||
        Number(field("tcp_port")) !== profile.port || !(Number(field("process_id")) > 0) ||
        (process.platform !== "win32" && pid && Number(field("process_id")) !== pid)) throw new Error(invalid);
    return true;
  }
  try {
    return await Promise.race([inspect(), new Promise(resolve => { timer = setTimeout(() => resolve(false), 5000); })]);
  } catch (error) {
    if (error.message === invalid || error.message?.startsWith("Redis 7.4.12")) throw error;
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
  if (["docker-desktop", "wsl"].includes(profile.kind)) {
    return providers.startProvider(profile, () => probe(endpoint, profile), ensureFreePort, signal);
  }
  await ensureFreePort();
  signal?.throwIfAborted();
  let child;
  try {
    child = spawn(profile.binary, [process.platform === "win32" ? "./redis.conf" : profile.config], {
      cwd: profile.dir, shell: false, detached: true, stdio: "ignore", windowsHide: true, env: envForRedis(),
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
      if (!exited && await probe(endpoint, profile, child.pid) && !exited) return child;
    }
    throw new Error("Managed Redis startup failed or timed out. Check the private configuration and persistence.");
  } catch (error) {
    // Foreground-only configuration. Never signal a PID obtained from a listener or lock file.
    if (child.pid && !exited) {
      child.ref();
      child.kill("SIGTERM");
      const end = Date.now() + 5000;
      while (!exited && Date.now() < end) await delay(100);
      child.unref();
    }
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

module.exports = { checkAndStartRedis, startRedisInstances, startRedis, profileFor };
