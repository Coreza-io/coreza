// Native local Redis provisioning is an installation step, never a normal launch step.
// The Windows archive is a community build, not an official Redis distribution.
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const net = require("node:net");
const { createHash, randomBytes } = require("node:crypto");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { createPrivateDirectory, assertPrivateDirectory, assertPrivateSetupFile, openPrivateTemp, readFileSnapshot } = require("./private-files");
const { compatibleVersion, openRedis, inspectRedis } = require("./redis-connection");
const exec = promisify(execFile);
const windows = process.platform === "win32";
const RELEASE = Object.freeze({
  version: "8.4.7",
  url: "https://github.com/redis-windows/redis-windows/releases/download/8.4.7/Redis-8.4.7-Windows-x64-msys2.zip",
  sha256: "3a42871a878976ea372db25f8f04190e82403854255a44aa39c349dceec6aea3",
});
const roles = ["REDIS_URL", "REDIS_QUEUE_URL", "REDIS_CACHE_URL"];
const defaultUrl = "redis://127.0.0.1:6379/0";
const sha = value => createHash("sha256").update(value).digest("hex");
const envForRedis = () => Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(SystemRoot|WINDIR|USERPROFILE|LOCALAPPDATA|APPDATA|HOME|TEMP|TMP|PATH|PATHEXT|LANG)$/i.test(key)));
function profileDirectory(port) {
  if (windows && !process.env.LOCALAPPDATA) throw new Error("LOCALAPPDATA is unavailable.");
  return path.join(windows ? path.join(process.env.LOCALAPPDATA, "Coreza") : path.join(os.homedir(), ".config", "coreza"), "redis", String(port));
}
function privateText(file) {
  return readFileSnapshot(file, assertPrivateSetupFile, 1024 * 1024).contents;
}
function writePrivate(file, content) {
  const fd = openPrivateTemp(file);
  try { fs.writeFileSync(fd, content, "utf8"); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function confPath(value) {
  if (/["\r\n\0]/.test(value) || (!windows && value.includes("\\"))) throw new Error("Unsupported Redis profile path.");
  return windows ? value.replace(/\\/g, "/") : value;
}
function configLines(dir, port) {
  return ["bind 127.0.0.1", "protected-mode yes", "port " + port, "daemonize no",
    'dir "' + confPath(path.join(dir, "data")) + '"',
    'aclfile "' + confPath(path.join(dir, "users.acl")) + '"',
    "appendonly yes", "appendfsync always", "no-appendfsync-on-rewrite no",
    "aof-load-truncated no", "maxmemory-policy noeviction"];
}
function nativePath(value, cwd) {
  if (typeof value !== "string" || !value) return null;
  if (!windows) return path.resolve(cwd, value);
  const converted = value.replace(/^\/(?:cygdrive\/)?([a-zA-Z])\//, "$1:/");
  return path.resolve(cwd, converted).toLowerCase();
}
function bundleDigest(dir) {
  const entries = [];
  let bytes = 0;
  function visit(current) {
    for (const name of fs.readdirSync(current).sort()) {
      const file = path.join(current, name);
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink() || fs.realpathSync(file) !== file) throw new Error("Unexpected Redis package link.");
      if (stat.isDirectory()) visit(file);
      else {
        if (!stat.isFile() || (bytes += stat.size) > 256 * 1024 * 1024 || entries.length >= 2048) {
          throw new Error("Invalid Redis package contents.");
        }
        entries.push([path.relative(dir, file).split(path.sep).join("/"), sha(fs.readFileSync(file))]);
      }
    }
  }
  visit(dir);
  return sha(JSON.stringify(entries));
}
async function versionOf(binary, signal) {
  try {
    const { stdout } = await exec(binary, ["--version"], { cwd: path.dirname(binary),
      env: envForRedis(), shell: false, windowsHide: true, timeout: 10000, maxBuffer: 65536, signal });
    return stdout.match(/\bv=(\d+\.\d+\.\d+)\b/)?.[1] || null;
  } catch { signal?.throwIfAborted(); return null; }
}
async function findInstalled(root, signal) {
  for (const folder of (process.env.PATH || "").split(path.delimiter)) {
    if (!path.isAbsolute(folder)) continue;
    try {
      const binary = fs.realpathSync(path.join(folder, windows ? "redis-server.exe" : "redis-server"));
      if (!fs.statSync(binary).isFile() || nativePath(binary, root).startsWith(nativePath(root, root) + path.sep)) continue;
      const version = await versionOf(binary, signal);
      if (compatibleVersion(version)) return { binary, version };
    } catch { signal?.throwIfAborted(); }
  }
  return null;
}
async function downloadRelease(file, signal) {
  // Only the reviewed release and GitHub asset delivery hosts are allowed.
  const timeout = AbortSignal.timeout(180000);
  const abort = signal && typeof AbortSignal.any === "function" ? AbortSignal.any([signal, timeout]) : timeout;
  let url = new URL(RELEASE.url);
  const allowed = new Set(["github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com"]);
  let response;
  for (let i = 0; i < 5; i++) {
    if (url.protocol !== "https:" || !allowed.has(url.hostname) || url.username || url.password || url.port) throw new Error("Unexpected Redis download destination.");
    signal?.throwIfAborted();
    response = await fetch(url, { redirect: "manual", signal: abort });
    if (![301, 302, 303, 307, 308].includes(response.status)) break;
    const target = response.headers.get("location");
    await response.body?.cancel();
    if (!target) throw new Error("Invalid Redis release redirect.");
    url = new URL(target, url);
  }
  if (!response?.ok || !response.body) throw new Error("Native Redis download failed.");
  const fd = openPrivateTemp(file);
  const hash = createHash("sha256");
  const reader = response.body.getReader();
  let size = 0;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      if ((size += value.length) > 128 * 1024 * 1024) throw new Error("Redis archive exceeds size limit.");
      hash.update(value);
      fs.writeFileSync(fd, value);
    }
    fs.fsyncSync(fd);
    if (hash.digest("hex") !== RELEASE.sha256) throw new Error("Redis archive SHA-256 mismatch. Nothing extracted.");
  } finally { fs.closeSync(fd); await reader.cancel().catch(() => {}); }
}
async function installWindows(stage, signal, progress = console.log) {
  if (process.arch !== "x64") throw new Error("Automatic native Windows Redis installation currently supports x64 only.");
  const archive = path.join(stage, "redis.zip");
  const bundle = path.join(stage, "bin");
  await downloadRelease(archive, signal);
  progress("Redis archive checksum verified. Extracting Windows binaries…");
  const powershell = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const script = "$ErrorActionPreference = 'Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory($env:COREZA_REDIS_ZIP, $env:COREZA_REDIS_BIN)";
  try {
    await exec(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
      env: { ...envForRedis(), COREZA_REDIS_ZIP: archive, COREZA_REDIS_BIN: bundle },
      timeout: 60000, maxBuffer: 65536, windowsHide: true, signal, shell: false,
    });
  } catch (err) {
    signal?.throwIfAborted();
    throw new Error(err.killed ? "Windows Redis archive extraction timed out." : "Windows Redis archive extraction failed. Check local disk space and permissions.");
  }
  progress("Windows Redis archive extracted. Checking package files and executable version…");
  fs.unlinkSync(archive);
  const digest = bundleDigest(bundle);
  const candidates = [];
  function visit(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const name = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(name);
      else if (entry.name.toLowerCase() === "redis-server.exe") candidates.push(name);
    }
  }
  visit(bundle);
  if (candidates.length !== 1 || await versionOf(candidates[0], signal) !== RELEASE.version) throw new Error("Native Redis release executable or version did not match the manifest.");
  return { binary: candidates[0], version: RELEASE.version, bundleDigest: digest };
}
function parseLocal(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "redis:" || !["127.0.0.1", "localhost"].includes(url.hostname) || url.search || url.hash ||
        !/^\/?(?:0)?$/.test(url.pathname)) return null;
    url.hostname = "127.0.0.1";
    url.port ||= "6379";
    url.pathname = "/0";
    return url;
  } catch { return null; }
}
function endpointPlan(a, b, hasSavedConnection = () => false) {
  const all = [a, b];
  const values = all.flatMap(env => ["queue", "cache"].map(role => env["REDIS_" + role.toUpperCase() + "_URL"] || env.REDIS_URL || defaultUrl));
  const local = values.map(parseLocal);
  const customTransport = all.some(env => env.REDIS_SENTINEL_HOSTS || env.REDIS_TLS === "true");
  const sameManagedAddress = !customTransport && local.every(url => url && url.port === local[0]?.port &&
    (!url.username || url.username === "default")) && hasSavedConnection(Number(local[0].port));
  if (!sameManagedAddress && (customTransport || local.some(url => !url) || new Set(local.map(url => url.href)).size !== 1)) {
    // Keep the queue/cache topology and credentials selected by the operator.
    return { external: true, updates: all.map(env => env.REDIS_SENTINEL_HOSTS ? {} : {
      REDIS_QUEUE_URL: env.REDIS_QUEUE_URL || env.REDIS_URL || defaultUrl,
      REDIS_CACHE_URL: env.REDIS_CACHE_URL || env.REDIS_URL || defaultUrl,
    }) };
  }
  return { local: local[0], port: Number(local[0].port), existing: all.some(env => roles.some(key => env[key])) };
}
function updatesFor(url) {
  return [0, 1].map(() => Object.fromEntries(roles.map(key => [key, url])));
}
async function freePort(port) {
  return new Promise(resolve => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen({ host: "127.0.0.1", port, exclusive: true }, () => server.close(() => resolve(true)));
  });
}
async function audit(root, url) {
  const Redis = require(require.resolve("ioredis", { paths: [path.join(root, "coreza-backend")] }));
  const client = openRedis(Redis, { REDIS_URL: url }, "queue");
  try {
    await client.connect();
    if (await client.ping() !== "PONG") return null;
    return await inspectRedis(client);
  }
  catch { return null; }
  finally { client.disconnect(); }
}
async function provision(root, port, { signal, progress = console.log, onCreated, findBinary = findInstalled } = {}) {
  const dir = profileDirectory(port);
  const parent = path.dirname(dir);
  fs.mkdirSync(parent, { recursive: true });
  const lock = dir + ".install.lock";
  try { fs.mkdirSync(lock, { mode: 0o700 }); }
  catch { throw new Error("Redis provisioning lock is busy. Verify the previous installation before retrying."); }
  const stage = dir + ".stage-" + randomBytes(12).toString("hex");
  let created = false;
  try {
    if (fs.existsSync(dir)) throw new Error("An existing Redis profile must be reconciled; setup will not overwrite it.");
    if (!await freePort(port)) throw new Error("Redis port is occupied. Stop only the reconciled Coreza-owned old instance before retrying.");
    progress("Creating private Redis installation directory…");
    createPrivateDirectory(stage);
    created = true;
    progress("Checking installed native Redis executable versions…");
    let installed = await findBinary(root, signal);
    if (!installed) {
      if (!windows) throw new Error("Install or upgrade Redis to 7.4.12+ using your OS package manager, then choose Manual or retry native Redis.");
      progress("Downloading checksum-pinned native Windows Redis…");
      installed = await installWindows(stage, signal, progress);
    }
    signal?.throwIfAborted();
    const finalBinary = installed.bundleDigest ? path.join(dir, path.relative(stage, installed.binary)) : installed.binary;
    progress("Preparing private Redis configuration and persistent storage…");
    const rules = "user default on nopass ~* &* +@all\n";
    const url = "redis://127.0.0.1:" + port + "/0";
    const profile = { kind: "native", project: fs.realpathSync(root), port, version: installed.version,
      executable: finalBinary, sha256: sha(fs.readFileSync(installed.binary)), aclSha256: sha(rules),
      ...(installed.bundleDigest ? { bundleDigest: installed.bundleDigest } : {}) };
    createPrivateDirectory(path.join(stage, "data"));
    progress("Writing private Redis configuration and ACL…");
    writePrivate(path.join(stage, "redis.conf"), configLines(dir, port).join("\n") + "\n");
    writePrivate(path.join(stage, "users.acl"), rules);
    progress("Saving private Redis connection and startup profile…");
    writePrivate(path.join(stage, "connection.url"), url);
    writePrivate(path.join(stage, "profile.json"), JSON.stringify(profile, null, 2));
    signal?.throwIfAborted();
    if (!await freePort(port)) throw new Error("Redis port became occupied before publication.");
    fs.renameSync(stage, dir);
    created = false;
    onCreated?.({ dir, profile, url });
    assertPrivateDirectory(dir);
    progress("Native Redis configured; startup will verify the server before launching Coreza.");
    return url;
  } finally {
    if (created) fs.rmSync(stage, { recursive: true, force: true });
    fs.rmdirSync(lock);
  }
}
async function provisionSelectedPort(root, port, method, options) {
  const provider = ["docker", "wsl"].includes(method)
    ? await require("./redis-providers").detect(method, root, options) : null;
  if (!options.approveInstall || !await options.approveInstall(method, provider)) {
    throw new Error("Redis installation was not approved. Choose another method.");
  }
  return updatesFor(provider
    ? await require("./redis-providers").provisionProvider(root, port, provider, options)
    : await provision(root, port, options));
}

async function prepareRedis(root, backend, stream, options = {}, {
  auditEndpoint = audit, portIsFree = freePort, directoryForPort = profileDirectory,
} = {}) {
  const method = options.method || "native";
  const plan = endpointPlan(backend, stream, port => {
    const dir = directoryForPort(port);
    if (method === "manual" || !fs.existsSync(path.join(dir, "connection.url"))) return false;
    assertPrivateDirectory(dir);
    const profile = JSON.parse(privateText(path.join(dir, "profile.json")));
    return profile.project === fs.realpathSync(root);
  });
  if (method === "manual") {
    return plan.external ? plan.updates : updatesFor(plan.local.href);
  }
  if (!["auto", "native", "docker", "wsl"].includes(method)) throw new Error("Unknown Redis method.");
  if (plan.external) {
    if (method === "auto") return plan.updates;
    throw new Error("Custom Redis endpoints are configured. Choose Manual to preserve and verify them.");
  }
  const { port, local } = plan;
  options.progress?.("Checking configured Redis endpoint and saved installation…");
  const dir = directoryForPort(port);
  if (fs.existsSync(dir)) {
    assertPrivateDirectory(dir);
    const profile = JSON.parse(privateText(path.join(dir, "profile.json")));
    // The selected method is a provisioning preference, not an ownership change.
    if (["native", "docker-desktop", "wsl"].includes(profile.kind || "native") &&
        profile.project === fs.realpathSync(root) && profile.port === port && compatibleVersion(profile.version)) {
      const connectionFile = path.join(dir, "connection.url");
      const saved = fs.existsSync(connectionFile) ? parseLocal(privateText(connectionFile)) : local;
      // Do not let a malformed connection record bypass the managed verifier.
      if (!saved || Number(saved.port) !== port || port < 1024 ||
          (saved.username && saved.username !== "default")) throw new Error("Invalid private Redis connection record.");
      if (!await portIsFree(port)) {
        const report = await auditEndpoint(root, saved.href);
        if (!report?.candidate) throw new Error("Existing managed Redis failed readiness; reconcile before retrying.");
      }
      // The managed startup verifier still validates the recorded provider,
      // executable, credentials and server identity before reuse or startup.
      options.progress?.("Existing Coreza-managed Redis profile found; using its original installation method.");
      return updatesFor(saved.href);
    }
    if (profile.project === fs.realpathSync(root)) {
      throw new Error("This checkout’s Redis profile is incompatible. Preserve its data and reconcile the existing installation, or configure Manual.");
    }
    if (method === "auto" && await auditEndpoint(root, local.href)) return updatesFor(local.href);
    if (method === "auto" || !options.choosePort) {
      throw new Error("Redis port " + port + " is reserved by another Coreza checkout. Choose a managed installation method to use a separate port, or select Manual to connect to a running Redis server.");
    }
    const selected = String(await options.choosePort(port)).trim();
    const alternate = Number(selected);
    if (!/^\d{4,5}$/.test(selected) || alternate < 1024 || alternate > 65535 || alternate === port) {
      throw new Error("Choose a different Redis port between 1024 and 65535.");
    }
    if (fs.existsSync(directoryForPort(alternate)) || !await portIsFree(alternate)) {
      throw new Error("Redis port " + alternate + " is in use or has an existing profile. Choose another port.");
    }
    return provisionSelectedPort(root, alternate, method, options);
  }
  const occupied = !await portIsFree(port);
  const existing = occupied ? await auditEndpoint(root, local.href) : null;
  if (existing?.candidate) {
    options.progress?.("Compatible existing Redis verified; no installation required.");
    return updatesFor(local.href);
  }
  // Show the reason for unqualified Redis before prompting for a method.
  if (existing?.compatibleVersion) {
    if (method !== "auto" && Object.values(existing.capabilities || {}).length && Object.values(existing.capabilities).every(Boolean) && await options.approveReuse?.(existing.version)) {
      options.progress?.("Compatible existing Redis selected without configuration changes; durability remains unverified.");
      return updatesFor(local.href);
    }
    throw new Error("Existing Redis version is compatible, but durability or ACL checks did not pass. Choose Manual to verify the existing server, or have its owner configure AOF always, noeviction and required permissions, then retry. Coreza will not rewrite an unowned server.");
  }
  // A listener disappearing during its audit is not permission to replace it.
  if (occupied || !await portIsFree(port)) {
    throw new Error(existing?.version ? "Existing Redis " + existing.version + " is below 7.4.12. Reconcile workflows and orders, preserve the old data, and stop the old Redis through its own service manager. Then retry the selected method on the same port. No running process was changed." : "The configured Redis port is occupied or credentials are incorrect. Verify its owner and connection settings; retry or choose Manual. No running process was changed.");
  }
  if (method === "auto") return null;
  if (plan.existing && !(await options.approveFresh?.())) {
    throw new Error("Existing Redis state has not been approved for a fresh installation. Preserve or migrate the data first.");
  }
  return provisionSelectedPort(root, port, method, options);
}
module.exports = { RELEASE, endpointPlan, updatesFor, profileDirectory, privateText, configLines, nativePath,
  bundleDigest, envForRedis, prepareRedis, provision, versionOf, freePort, writePrivate };
