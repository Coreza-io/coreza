const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const { spawn } = require("node:child_process");

const services = [
  { id: "frontend", title: "Coreza Frontend", directory: "." },
  { id: "backend", title: "Coreza Backend", directory: "coreza-backend" },
  { id: "market-stream", title: "Coreza Market Stream", directory: "coreza-backend/market-stream-service" },
];

// Runtime services read their own published .env files. Do not propagate
// the installer's Supabase PAT, database password, master key, service key,
// OAuth credentials, npm authentication or arbitrary project overrides.
function launchEnvironment(source = process.env) {
  return Object.fromEntries(Object.entries(source).filter(([key]) =>
    /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|USERPROFILE|LOCALAPPDATA|APPDATA|HOME|TEMP|TMP|TMPDIR|LANG|LC_ALL|LC_CTYPE|TERM|COLORTERM|DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|XDG_RUNTIME_DIR|DBUS_SESSION_BUS_ADDRESS|NODE_EXTRA_CA_CERTS|NODE_USE_SYSTEM_CA|SSL_CERT_FILE|SSL_CERT_DIR|PROGRAMFILES(?:\(X86\))?|PROGRAMDATA|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS|SHELL|USER|LOGNAME)$/i.test(key)));
}

function servicePorts(root) {
  const { readEnv } = require("./backendEnv");
  const backend = readEnv(path.join(root, "coreza-backend", ".env")).values;
  const stream = readEnv(path.join(root, "coreza-backend", "market-stream-service", ".env")).values;
  const vite = fs.readFileSync(path.join(root, "vite.config.ts"), "utf8");
  const ports = [
    ["Frontend", vite.match(/\bport\s*:\s*(\d+)/)?.[1] ?? "8080"],
    ["Backend", backend.PORT || "8000"],
    ["Backend WebSocket", backend.WEBSOCKET_PORT || "8081"],
    ["Market Stream", stream.MARKET_STREAM_PORT || "8090"],
  ].map(([name, raw]) => {
    if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > 65535) throw new Error("Invalid configured port for " + name + ".");
    return [name, Number(raw)];
  });
  if (new Set(ports.map(([, port]) => port)).size !== ports.length) throw new Error("Coreza services have conflicting configured ports.");
  return ports;
}

async function ensureFreePort(name, port) {
  async function probe(host) {
    const server = net.createServer();
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen({ port, host, exclusive: true }, () => server.close(error => error ? reject(error) : resolve()));
    });
  }
  try { await probe("::"); }
  catch (error) {
    if (error.code === "EAFNOSUPPORT" || error.code === "EADDRNOTAVAIL") {
      try { await probe("0.0.0.0"); return; } catch { /* report below */ }
    }
    throw new Error(name + " port " + port + " is not available. Stop the existing service or check its configuration before launching.");
  }
}

const WORKSPACE = "Coreza.code-workspace";
const REQUEST_TTL = 10 * 60_000;
const requestPath = (root, id) => path.join(root, ".coreza-vscode-start-" + id);

function resolveCode(env = process.env, platform = process.platform) {
  const candidates = [];
  const directories = (env.PATH || env.Path || "").split(path.delimiter).filter(p => path.isAbsolute(p));
  if (platform === "win32") {
    // Use the native executable rather than code.cmd to avoid command-shell
    // interpolation of checkout paths or opening an external CMD window.
    for (const directory of directories) {
      candidates.push(path.join(directory, "Code.exe"), path.resolve(directory, "..", "Code.exe"));
    }
    for (const directory of [env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "Programs"), env.ProgramFiles, env["ProgramFiles(x86)"]].filter(Boolean)) {
      candidates.push(path.join(directory, "Microsoft VS Code", "Code.exe"));
    }
  } else {
    for (const directory of directories) candidates.push(path.join(directory, "code"));
    if (platform === "darwin") candidates.push("/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code");
  }
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch { /* next */ }
  }
  throw new Error("VS Code was not found. Install VS Code or add it to PATH, then run --start-services again. No external terminals were opened.");
}

// Each automatic task consumes one bounded, non-secret launch request.
// Merely reopening the workspace must not start trading services.
function consumeRequest(root, id, now = Date.now()) {
  const file = requestPath(root, id);
  let stat;
  try { stat = fs.lstatSync(file); }
  catch (error) { if (error.code === "ENOENT") return false; throw error; }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 64) throw new Error("Invalid VS Code launch request. Inspect " + path.basename(file) + ".");
  const value = fs.readFileSync(file, "utf8");
  if (!/^\d{13}\n$/.test(value)) throw new Error("Invalid VS Code launch request timestamp.");
  try { fs.unlinkSync(file); }
  catch (error) { if (error.code === "ENOENT") return false; throw error; }
  const age = now - Number(value.trim());
  return age >= 0 && age <= REQUEST_TTL;
}
function queueRequests(root, now = Date.now()) {
  for (const service of services) {
    const file = requestPath(root, service.id);
    // Do not replace a pending request: the previous editor launch may still
    // be awaiting user trust / automatic task permission.
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 64) throw new Error("Invalid VS Code launch request.");
      const value = fs.readFileSync(file, "utf8");
      if (!/^\d{13}\n$/.test(value)) throw new Error("Invalid VS Code launch request timestamp.");
      const age = now - Number(value.trim());
      if (age >= 0 && age <= REQUEST_TTL) continue;
      fs.unlinkSync(file);
    } catch (error) { if (error.code !== "ENOENT") throw error; }
    try { fs.writeFileSync(file, String(now) + "\n", { flag: "wx", mode: 0o600 }); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
  }
}
function openWorkspace(executable, root, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ["--new-window", path.join(root, WORKSPACE)], {
      cwd: root, env, detached: true, stdio: "ignore", windowsHide: true,
    });
    child.once("error", () => reject(new Error("Could not launch VS Code. Open Coreza.code-workspace manually.")));
    child.once("spawn", () => { child.unref(); resolve(); });
  });
}

async function launchServices(root) {
  const { validateStartup } = require("./setup-state");
  validateStartup(root);
  const env = launchEnvironment();
  const ports = servicePorts(root);
  for (const [name, port] of ports) await ensureFreePort(name, port);
  const executable = resolveCode();
  if (!fs.statSync(path.join(root, WORKSPACE)).isFile()) throw new Error("Coreza VS Code workspace is missing.");
  queueRequests(root);
  await openWorkspace(executable, root, env);
  console.log("VS Code workspace launch requested. If automatic tasks are disabled, run Tasks: Run Task → Coreza: Start all services.");
  return { launched: services.map(service => service.title), frontendPort: ports[0][1] };
}

async function runService(id, requested) {
  const service = services.find(item => item.id === id);
  if (!service) throw new Error("Unknown Coreza service.");
  const root = path.resolve(__dirname, "..");
  // A manual task is explicit authorization; also consume a pending automatic
  // request so a later workspace reopen does not replay it.
  const pending = consumeRequest(root, id);
  if (requested && !pending) {
    console.log("No current Coreza launch request. Use Coreza: Start all services to start manually.");
    return;
  }
  require("./setup-state").validateStartup(root);
  const ports = servicePorts(root);
  const selected = id === "frontend" ? ports.slice(0, 1) : id === "backend" ? ports.slice(1, 3) : ports.slice(3);
  for (const [name, port] of selected) await ensureFreePort(name, port);
  const windows = process.platform === "win32";
  const command = windows ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe") : "npm";
  // CMD is only a child of this VS Code task on Windows; it does not open
  // an independent console. The command and arguments are fixed.
  const npmArgs = id === "frontend" ? ["run", "dev", "--", "--strictPort"] : ["run", "dev"];
  const args = windows ? ["/d", "/s", "/c", '"npm.cmd ' + npmArgs.join(" ") + '"'] : npmArgs;
  const child = spawn(command, args, { cwd: path.resolve(root, service.directory), env: launchEnvironment(),
    stdio: "inherit", windowsVerbatimArguments: windows, windowsHide: true });
  console.log("Starting " + service.title);
  child.once("error", () => { console.error("Could not start npm for " + service.title); process.exitCode = 1; });
  child.once("close", code => { process.exitCode = code ?? 1; });
}

if (require.main === module) {
  const [mode, id, ...extra] = process.argv.slice(2);
  if (extra.length || !["--service", "--requested-service"].includes(mode)) {
    console.error("Use node setup/setup.js --start-services to open the Coreza VS Code workspace.");
    process.exitCode = 1;
  } else {
    runService(id, mode === "--requested-service").catch(error => { console.error(error.message); process.exitCode = 1; });
  }
}
module.exports = { launchServices, launchEnvironment, services, queueRequests, consumeRequest, resolveCode };
