// Optional local runtime providers. Called only after explicit setup selection
// and approval. Never install Docker Desktop, WSL or a Linux distribution.
const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomBytes } = require("node:crypto");
const { spawn } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");
const { compatibleVersion, VERSION } = require("../coreza-backend/market-stream-service/redis-market.cjs");
const { createPrivateDirectory, assertPrivateDirectory } = require("./private-files");
const sha = value => createHash("sha256").update(value).digest("hex");
const image = "redis:" + VERSION + "-alpine@sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe";
const dockerArgs = ["redis-server", "--bind", "0.0.0.0", "--protected-mode", "yes",
  "--port", "6379", "--dir", "/data", "--aclfile", "/data/users.acl", "--appendonly", "yes",
  "--appendfsync", "always", "--no-appendfsync-on-rewrite", "no", "--aof-load-truncated", "no", "--maxmemory-policy", "noeviction"];
const windows = process.platform === "win32";
const dockerHost = windows ? "npipe:////./pipe/dockerDesktopLinuxEngine" : "unix:///var/run/docker.sock";
const invalid = () => new Error("Managed Redis runtime identity or configuration could not be verified.");
function osEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(SystemRoot|WINDIR|USERPROFILE|LOCALAPPDATA|APPDATA|HOME|TEMP|TMP|PATH|PATHEXT|LANG|SystemDrive)$/i.test(key)));
}
function executable(name, root) {
  const candidates = windows && name === "wsl.exe" ?
    [path.join(process.env.SystemRoot || "C:\\Windows", "System32", name)] :
    [...(process.env.PATH || "").split(path.delimiter).filter(p => path.isAbsolute(p)).map(p => path.join(p, name)),
     ...(windows && process.env.ProgramFiles ? [path.join(process.env.ProgramFiles, "Docker", "Docker", "resources", "bin", name)] : [])];
  for (const candidate of candidates) {
    try {
      const file = fs.realpathSync(candidate);
      if (!fs.statSync(file).isFile() || file.toLowerCase().startsWith(fs.realpathSync(root).toLowerCase() + path.sep)) continue;
      return file;
    } catch {}
  }
  throw new Error(name.startsWith("docker") ? "Docker is not installed. Choose another Redis method or install Docker yourself." : "WSL2 is unavailable. Choose another Redis method.");
}
function command(binary, args, { signal, input, timeout = 20000, encoding = "utf8" } = {}) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { shell: false, windowsHide: true, env: osEnv(), stdio: ["pipe", "pipe", "pipe"], signal });
    const chunks = [];
    let length = 0;
    const timer = setTimeout(() => child.kill(), timeout);
    child.stdout.on("data", data => {
      if ((length += data.length) > 1024 * 1024) child.kill();
      else chunks.push(data);
    });
    child.stderr.resume();
    child.stdin.on("error", () => {});
    child.on("error", () => { clearTimeout(timer); reject(new Error("Selected runtime command failed.")); });
    child.on("close", code => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error("Selected runtime command failed. Check its installation, permissions and network connection."));
      else resolve(Buffer.concat(chunks).toString(encoding).replace(/^\uFEFF/, "").trim());
    });
    child.stdin.end(input);
  });
}
const docker = (profile, args, options) => command(profile.executable, ["--host", dockerHost, ...args], options);
const wsl = (profile, args, options) => command(profile.executable, ["--distribution", profile.distro, "--exec", ...args], options);
function parseDistros(raw) {
  return raw.replace(/\0/g, "").split(/\r?\n/).map(line => line.trim().replace(/^\*\s*/, ""))
    .map(line => /^(.*?)\s{2,}\S+\s+2$/.exec(line)).filter(Boolean).map(m => m[1].trim())
    .filter(name => name && !/^docker-desktop(?:-data)?$/i.test(name) && !/[\r\n\0]/.test(name));
}
async function detect(method, root, options = {}) {
  if (method === "docker") {
    const binary = executable(windows ? "docker.exe" : "docker", root);
    const profile = { kind: "docker-desktop", executable: binary, sha256: sha(fs.readFileSync(binary)) };
    let type;
    try { type = await docker(profile, ["info", "--format", "{{.OSType}}"], options); }
    catch { options.signal?.throwIfAborted(); throw new Error("Docker is installed but its local Linux engine is not running or accessible. Start Docker or choose another Redis method."); }
    if (type !== "linux") throw new Error("Docker must be running a local Linux engine. Choose another Redis method.");
    return profile;
  }
  if (method === "wsl") {
    if (!windows) throw new Error("WSL2 is available only on Windows. Choose another Redis method.");
    const binary = executable("wsl.exe", root);
    let names;
    try { names = parseDistros(await command(binary, ["--list", "--verbose"], { ...options, encoding: "utf16le" })); }
    catch { options.signal?.throwIfAborted(); throw new Error("WSL2 is not installed or accessible. Choose another Redis method."); }
    if (!names.length) throw new Error("No existing WSL2 Linux distribution was found. Choose another Redis method.");
    const distro = names.length === 1 ? names[0] : await options.chooseDistro?.(names);
    if (!names.includes(distro)) throw new Error("Select an existing WSL2 distribution.");
    return { kind: "wsl", executable: binary, sha256: sha(fs.readFileSync(binary)), distro };
  }
  throw new Error("Unknown Redis installation method.");
}
function verifyDockerContainer(profile, row) {
  const cfg = row?.Config, host = row?.HostConfig, bindings = host?.PortBindings, mounts = row?.Mounts;
  const mapped = bindings?.["6379/tcp"];
  if (row?.Id !== profile.containerId || row.Image !== profile.imageId ||
      ![image, "redis:" + VERSION + "-alpine"].includes(cfg?.Image) ||
      JSON.stringify(cfg.Cmd) !== JSON.stringify(dockerArgs) ||
      JSON.stringify(cfg.Entrypoint) !== JSON.stringify(["docker-entrypoint.sh"]) ||
      cfg.Labels?.["com.coreza.managed-redis"] !== "true" || host?.Privileged || host?.PublishAllPorts ||
      !["default", "bridge"].includes(host?.NetworkMode) || (host?.CapAdd || []).length ||
      (host?.Devices || []).length || (host?.DeviceRequests || []).length ||
      Object.keys(bindings || {}).length !== 1 || mapped?.length !== 1 ||
      mapped[0].HostIp !== "127.0.0.1" || mapped[0].HostPort !== String(profile.port) ||
      mounts?.length !== 1 || mounts[0].Type !== "volume" || mounts[0].Name !== profile.volume ||
      mounts[0].Destination !== "/data" || !mounts[0].RW ||
      typeof row.State?.Running !== "boolean" || row.State.Paused || row.State.Restarting) throw invalid();
  return row.State.Running;
}
async function inspectDocker(profile, signal) {
  const rows = JSON.parse(await docker(profile, ["container", "inspect", profile.containerId], { signal }));
  if (!Array.isArray(rows) || rows.length !== 1) throw invalid();
  return verifyDockerContainer(profile, rows[0]);
}
async function provisionDocker(profile, port, password, options) {
  const { signal, progress = console.log } = options;
  const name = "coreza-redis-" + randomBytes(12).toString("hex");
  let volume, container;
  try {
    progress("Downloading the approved Redis container image…");
    await docker(profile, ["pull", image], { signal, timeout: 180000 });
    const imageId = await docker(profile, ["image", "inspect", "--format", "{{.Id}}", image], { signal });
    if (!/^sha256:[a-f0-9]{64}$/.test(imageId)) throw invalid();
    progress("Creating a private persistent Redis volume and authentication…");
    volume = await docker(profile, ["volume", "create", "--label", "com.coreza.managed-redis=true", name], { signal });
    if (volume !== name) throw invalid();
    await docker(profile, ["run", "--rm", "-i", "--network", "none", "--user", "0:0",
      "--mount", "source=" + volume + ",target=/data,type=volume", "--entrypoint", "sh", image,
      "-c", "umask 077; cat > /data/users.acl && chown redis:redis /data/users.acl && chmod 600 /data/users.acl"],
      { signal, input: "user default on #" + sha(password) + " ~* &* +@all\n" });
    container = await docker(profile, ["container", "create", "--name", name, "--label", "com.coreza.managed-redis=true",
      "--publish", "127.0.0.1:" + port + ":6379", "--mount", "source=" + volume + ",target=/data,type=volume",
      image, ...dockerArgs], { signal });
    if (!/^[a-f0-9]{64}$/.test(container)) throw invalid();
    const result = { ...profile, port, version: VERSION, containerId: container, imageId, volume };
    if (await inspectDocker(result, signal)) throw invalid();
    return result;
  } catch (err) {
    // Only remove objects created by this attempt; never delete a published profile.
    if (container && /^[a-f0-9]{64}$/.test(container)) await docker(profile, ["container", "rm", container]).catch(() => {});
    if (volume === name) await docker(profile, ["volume", "rm", volume]).catch(() => {});
    throw err;
  }
}
const WSL_PROVISION = "set -eu\numask 077\ntest \"$(id -u)\" -ne 0\nport=\"$1\"; token=\"$2\"\ncase \"$port\" in *[!0-9]*|\"\") exit 1;; esac\nbase=\"$HOME/.local/share/coreza/redis\"\nmkdir -p \"$base\"\ndir=\"$base/$port-$token\"\nmkdir \"$dir\"\ntrap 'rm -rf -- \"$dir\"' EXIT\nmkdir \"$dir/data\" \"$dir/pkg\"\nbin=\"$(command -v redis-server || true)\"\nif [ -n \"$bin\" ]; then\n  v=\"$(\"$bin\" --version | sed -n 's/.* v=\\([0-9.]*\\).*/\\1/p')\"\nelse v=0; fi\nif ! dpkg --compare-versions \"$v\" ge 7.4.12; then\n  command -v apt-get >/dev/null\n  cd \"$dir/pkg\"\n  # Resolve the full package transaction first. Do not run maintainer scripts,\n  # install system services or replace the existing distro's packages.\n  apt-get --simulate --no-install-recommends install redis-server > \"$dir/pkg/plan\"\n  packages=\"$(awk '$1==\"Inst\" {print $2}' \"$dir/pkg/plan\")\"\n  for package in $packages; do case \"$package\" in libc6|libc6:*|libc-bin|libc-bin:*|base-files|base-files:*) echo \"System runtime upgrade required\" >&2; exit 1;; esac; done\n  # Fetch server/tools even when apt thinks one is already installed.\n  # Missing dependency packages are extracted into the same private prefix.\n  apt-get download redis-server redis-tools $packages >&2\n  for package in ./*.deb; do dpkg-deb -x \"$package\" \"$dir/pkg\"; done\n  bin=\"$dir/pkg/usr/bin/redis-server\"\n  # Do not mix a second glibc/loader with the existing distro runtime.\n  test -z \"$(find \"$dir/pkg\" -name libc.so.6 -print -quit)\"\n  test -z \"$(find \"$dir/pkg\" -name 'ld-linux*.so*' -print -quit)\"\n  libdirs=\"$(find \"$dir/pkg\" -type f -name '*.so*' -printf '%h\\n' | sort -u | paste -sd: -)\"\n  if [ -n \"$libdirs\" ]; then export LD_LIBRARY_PATH=\"$libdirs\"; fi\n  printf '%s' \"$libdirs\" > \"$dir/library-path\"\n  # Redis and extracted user-space dependencies must actually run on this distro.\n  # Fail safely rather than upgrading the distro runtime.\n  if ! \"$bin\" --version >/dev/null 2>&1; then\n    echo 'Redis package dependencies are not satisfied in this distribution; install compatible Redis using its package manager.' >&2\n    exit 1\n  fi\nfi\nresolved=\"$(readlink -f \"$bin\")\"\ntest -x \"$bin\"\ntest -x \"$resolved\"\ntest \"${bin##*/}\" = redis-server\nif [ ! -f \"$dir/library-path\" ]; then : > \"$dir/library-path\"; fi\nv=\"$(\"$bin\" --version | sed -n 's/.* v=\\([0-9.]*\\).*/\\1/p')\"\ndpkg --compare-versions \"$v\" ge 7.4.12\ncase \"$dir$bin$resolved\" in *'\"'*|*'\\'*) exit 1;; esac\ncat > \"$dir/users.acl\"\nchmod 600 \"$dir/users.acl\"\nprintf '%s\\n' \"bind 127.0.0.1\" \"protected-mode yes\" \"port $port\" \"daemonize yes\" \"pidfile \\\"$dir/redis.pid\\\"\" \"logfile \\\"$dir/redis.log\\\"\" \"dir \\\"$dir/data\\\"\" \"aclfile \\\"$dir/users.acl\\\"\" \"appendonly yes\" \"appendfsync always\" \"no-appendfsync-on-rewrite no\" \"aof-load-truncated no\" \"maxmemory-policy noeviction\" > \"$dir/redis.conf\"\nprintf '%s\\n' \"$dir\" \"$bin\" \"$v\" \"$(sha256sum \"$bin\" | cut -d ' ' -f1)\" \"$(sha256sum \"$dir/redis.conf\" | cut -d ' ' -f1)\" \"$(sha256sum \"$dir/users.acl\" | cut -d ' ' -f1)\" \"$(sha256sum \"$dir/library-path\" | cut -d ' ' -f1)\" \"$resolved\"\ntrap - EXIT";
async function provisionWsl(profile, port, options) {
  options.progress?.("Checking Redis in the selected WSL2 distribution; downloading its package if needed…");
  const token = randomBytes(12).toString("hex");
  let output;
  try {
    output = await wsl(profile, ["sh", "-c", WSL_PROVISION, "coreza", String(port), token], {
      signal: options.signal, timeout: 180000, input: "user default on nopass ~* &* +@all\n",
    });
  } catch { options.signal?.throwIfAborted(); throw new Error("WSL2 Redis provisioning failed. The distribution needs a non-root account and a compatible Redis binary or available Debian/Ubuntu package with its dependencies. Choose another method."); }
  const [wslDir, redisBinary, version, redisSha256, configSha256, aclSha256, libraryPathSha256, redisResolvedBinary] = output.split(/\r?\n/);
  if (!safeLinuxPath(wslDir) || !wslDir.endsWith("/" + port + "-" + token) || !safeLinuxPath(redisBinary) ||
      path.posix.basename(redisBinary) !== "redis-server" || !safeLinuxPath(redisResolvedBinary) ||
      !compatibleVersion(version) || ![redisSha256, configSha256, aclSha256, libraryPathSha256].every(validHash)) throw invalid();
  return { ...profile, port, version, wslDir, redisBinary, redisResolvedBinary, redisSha256, configSha256, aclSha256, libraryPathSha256 };
}
const validHash = value => /^[a-f0-9]{64}$/.test(value || "");
const safeLinuxPath = value => typeof value === "string" && value.startsWith("/") && !/[\0\r\n"\\]/.test(value) && !value.split("/").includes("..");
function validateProfile(profile, root, port, dir) {
  if (profile.project !== fs.realpathSync(root) || profile.port !== port || !compatibleVersion(profile.version) ||
      !path.isAbsolute(profile.executable) || fs.realpathSync(profile.executable) !== profile.executable ||
      !fs.statSync(profile.executable).isFile() || sha(fs.readFileSync(profile.executable)) !== profile.sha256 ||
      profile.executable.toLowerCase().startsWith(fs.realpathSync(root).toLowerCase() + path.sep)) throw invalid();
  if (profile.kind === "docker-desktop") {
    if (!/^[a-f0-9]{64}$/.test(profile.containerId) || !/^sha256:[a-f0-9]{64}$/.test(profile.imageId) ||
        !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(profile.volume) ||
        !/^docker(?:\.exe)?$/i.test(path.basename(profile.executable))) throw invalid();
  } else if (profile.kind === "wsl") {
    if (!windows || path.basename(profile.executable).toLowerCase() !== "wsl.exe" ||
        typeof profile.distro !== "string" || /[\r\n\0]/.test(profile.distro) ||
        !safeLinuxPath(profile.wslDir) || !safeLinuxPath(profile.redisBinary) ||
        path.posix.basename(profile.redisBinary) !== "redis-server" ||
        !safeLinuxPath(profile.redisResolvedBinary || profile.redisBinary) ||
        ![profile.redisSha256, profile.configSha256, profile.aclSha256, profile.libraryPathSha256].every(validHash)) throw invalid();
  } else throw invalid();
  return { ...profile, dir };
}
const WSL_START = [
  'set -eu; dir="$1"; bin="$2"; test "$(id -u)" -ne 0',
  'test -d "$dir" && test ! -L "$dir" && test "$(stat -c %u "$dir")" = "$(id -u)" && test "$(stat -c %a "$dir")" = 700',
  'test -d "$dir/data" && test ! -L "$dir/data"',
  // Preserve argv[0]: Debian/Ubuntu may link redis-server to redis-check-rdb.
  'test "${bin##*/}" = redis-server && test "$(readlink -f "$bin")" = "$7"',
  'test "$(sha256sum "$bin" | cut -d " " -f1)" = "$3"',
  'test "$(sha256sum "$dir/redis.conf" | cut -d " " -f1)" = "$4"',
  'test "$(sha256sum "$dir/users.acl" | cut -d " " -f1)" = "$5"',
  'test "$(sha256sum "$dir/library-path" | cut -d " " -f1)" = "$6"',
  'libdirs="$(cat "$dir/library-path")"; if [ -n "$libdirs" ]; then oldIFS="$IFS"; IFS=:; for lib in $libdirs; do case "$lib" in "$dir/pkg/"*) test -d "$lib";; *) exit 1;; esac; done; IFS="$oldIFS"; export LD_LIBRARY_PATH="$libdirs"; fi',
  'exec "$bin" "$dir/redis.conf"',
].join("\n");
async function startProvider(profile, probe, ensureFreePort, signal) {
  if (profile.kind === "docker-desktop") {
    if (!await inspectDocker(profile, signal)) {
      await ensureFreePort();
      if (!await inspectDocker(profile, signal)) await docker(profile, ["container", "start", profile.containerId], { signal });
    }
  } else {
    await ensureFreePort();
    await wsl(profile, ["sh", "-c", WSL_START, "coreza", profile.wslDir, profile.redisBinary,
      profile.redisSha256, profile.configSha256, profile.aclSha256, profile.libraryPathSha256, profile.redisResolvedBinary || profile.redisBinary], { signal });
  }
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    if (await probe()) return;
    await delay(250, undefined, { signal });
  }
  throw new Error("Selected Redis runtime did not become ready. Check the configured instance and local port before retrying.");
}
function matchesServer(profile, dir, field) {
  if (profile.kind === "docker-desktop") return dir === "/data" && Number(field("tcp_port")) === 6379 && Number(field("process_id")) === 1;
  return dir === profile.wslDir + "/data" && field("config_file") === profile.wslDir + "/redis.conf" &&
    [profile.redisBinary, profile.redisResolvedBinary || profile.redisBinary].includes(field("executable")) && Number(field("tcp_port")) === profile.port && Number(field("process_id")) > 0;
}
async function provisionProvider(root, port, provider, options) {
  const { profileDirectory, writePrivate, freePort } = require("./redis-install");
  const dir = profileDirectory(port);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const lock = dir + ".install.lock";
  try { fs.mkdirSync(lock, { mode: 0o700 }); } catch { throw new Error("Redis installation is already in progress."); }
  const stage = dir + ".stage-" + randomBytes(12).toString("hex");
  let created = false, profile, published = false;
  try {
    if (fs.existsSync(dir) || !await freePort(port)) throw new Error("The configured Redis port or private profile is already in use. Reconcile the existing installation before changing methods.");
    createPrivateDirectory(stage); created = true;
    // Docker clients reach Redis through the container network. Native and WSL
    // Redis can bind directly to loopback with protected mode enabled.
    const password = provider.kind === "docker-desktop" ? randomBytes(32).toString("hex") : "";
    const url = "redis://" + (password ? "default:" + password + "@" : "") + "127.0.0.1:" + port + "/0";
    profile = provider.kind === "docker-desktop" ? await provisionDocker(provider, port, password, options) :
      await provisionWsl(provider, port, options);
    profile = { ...profile, project: fs.realpathSync(root) };
    writePrivate(path.join(stage, "connection.url"), url);
    writePrivate(path.join(stage, "profile.json"), JSON.stringify(profile, null, 2));
    options.signal?.throwIfAborted();
    if (!await freePort(port)) throw new Error("Redis port became occupied during provisioning.");
    fs.renameSync(stage, dir); created = false; published = true;
    options.onCreated?.({ dir, profile, url });
    assertPrivateDirectory(dir);
    return url;
  } catch (error) {
    if (profile && !published) {
      try { await cleanupProvider(profile, { beforeStart: true }); }
      catch { throw new Error("Redis provisioning failed and cleanup could not be confirmed. The new resources were retained for operator review."); }
    }
    throw error;
  } finally {
    if (created) fs.rmSync(stage, { recursive: true, force: true });
    fs.rmdirSync(lock);
  }
}

async function cleanupProvider(profile, { beforeStart = false } = {}) {
  if (profile.kind === "docker-desktop") {
    // A fresh attempt owns this exact container, never any name-matched service.
    if (await inspectDocker(profile)) {
      if (beforeStart) throw invalid();
      await docker(profile, ["container", "stop", "--time", "5", profile.containerId]);
    }
    if (await inspectDocker(profile)) throw invalid();
    await docker(profile, ["container", "rm", profile.containerId]);
    // Preserve persistent data once startup may have happened.
    if (beforeStart) {
      const owner = await docker(profile, ["volume", "inspect", "--format", '{{index .Labels "com.coreza.managed-redis"}}', profile.volume]);
      if (owner !== "true") throw invalid();
      await docker(profile, ["volume", "rm", profile.volume]);
    }
    return;
  }
  if (profile.kind === "wsl") {
    // A failed guest start or forwarding failure is ambiguous. Do not kill
    // a guest process by PID or remove its data. Confirm no live PID/port
    // before allowing the host profile to be archived.
    const script = 'set -eu; d="$1"; p="$2"; test -d "$d"; test ! -L "$d"; test "$(stat -c %u "$d")" = "$(id -u)"; if test -s "$d/redis.pid"; then pid="$(cat "$d/redis.pid")"; case "$pid" in *[!0-9]*|"") exit 1;; esac; test ! -d "/proc/$pid"; fi; command -v ss >/dev/null; test -z "$(ss -H -ltn "sport = :$p")"';
    await wsl(profile, ["sh", "-c", script, "coreza", profile.wslDir, String(profile.port)]);
    // Keep the private guest directory for inspection; it contains no shared service files.
    return;
  }
  throw invalid();
}

module.exports = { cleanupProvider, detect, parseDistros, provisionProvider, validateProfile, inspectDocker, verifyDockerContainer, startProvider, matchesServer, dockerArgs };
