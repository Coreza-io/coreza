const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const { spawn, spawnSync } = require("node:child_process");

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

const quoteShell = value => "'" + value.replace(/'/g, "'\\''") + "'";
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

function windowsLaunchSpec(service, root = process.env.SystemRoot ?? "C:\\Windows") {
  // The command contains only fixed service titles and npm command. Checkout
  // paths travel via spawn.cwd, never through cmd.exe string interpolation.
  return {
    executable: path.join(root, "System32", "cmd.exe"),
    args: ["/d", "/s", "/c", '"start "' + service.title + '" cmd.exe /d /k "npm run dev""'],
  };
}

function runShort(executable, args, options) {
  const result = spawnSync(executable, args, { ...options, stdio: "ignore", timeout: 10_000 });
  if (result.error || result.status !== 0) throw new Error("Terminal launch request failed.");
}

function spawnTerminal(executable, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { ...options, detached: true, stdio: "ignore" });
    child.once("error", () => reject(new Error("Terminal launcher is unavailable.")));
    child.once("spawn", () => { child.unref(); resolve(); });
  });
}

function linuxTerminal(env) {
  // Detect one supported desktop terminal before starting any service.
  const candidates = [
    ["x-terminal-emulator", ["-e"]],
    ["gnome-terminal", ["--"]],
    ["konsole", ["-e"]],
    ["xterm", ["-hold", "-e"]],
    ["xfce4-terminal", ["-x"]],
  ];
  for (const [name, args] of candidates) {
    for (const directory of (env.PATH || "").split(path.delimiter).filter(p => path.isAbsolute(p))) {
      const executable = path.join(directory, name);
      try { fs.accessSync(executable, fs.constants.X_OK); if (fs.statSync(executable).isFile()) return { executable, args }; } catch { /* next */ }
    }
  }
  throw new Error("No supported desktop terminal found. Start the services manually or install a supported terminal emulator.");
}

async function launchServices(root) {
  const { validateStartup } = require("./setup-state");
  validateStartup(root);
  const env = launchEnvironment();
  const ports = servicePorts(root);
  for (const [name, port] of ports) await ensureFreePort(name, port);
  const platform = process.platform;
  if (!["win32", "darwin", "linux"].includes(platform)) throw new Error("Automatic terminal launch is unsupported on this platform.");
  const linux = platform === "linux" ? linuxTerminal(env) : undefined;
  const launched = [];
  for (const service of services) {
    const cwd = path.resolve(root, service.directory);
    try {
      if (platform === "win32") {
        const { executable, args } = windowsLaunchSpec(service);
        runShort(executable, args, { cwd, env, windowsVerbatimArguments: true, windowsHide: true });
      } else if (platform === "darwin") {
        // AppleScript receives the command as an argument, not source.
        // The child runner also strips shell-inherited setup credentials.
        const command = [process.execPath, __filename, "--service", service.id].map(quoteShell).join(" ");
        runShort("/usr/bin/osascript", ["-e", "on run argv", "-e", 'tell application "Terminal" to do script (item 1 of argv)', "-e", "end run", command], { cwd, env });
      } else {
        await spawnTerminal(linux.executable, [...linux.args, process.execPath, __filename, "--service", service.id], { cwd, env });
      }
      launched.push(service.title);
      console.log("  → " + service.title + " terminal launch requested");
    } catch {
      // A failed/ambiguous launcher may have opened a console. Never retry
      // automatically or kill unrelated processes, and preserve installation.
      throw new Error("Could not confirm launch of " + service.title + ". Previously requested: " + (launched.join(", ") || "none") + ". Check open terminals and start only missing services.");
    }
  }
  return { launched, frontendPort: ports[0][1] };
}

// POSIX terminals may inherit additional shell environment. Start npm using
// the restricted environment again, and keep its output visible.
function runService(id) {
  const service = services.find(item => item.id === id);
  if (!service) throw new Error("Unknown Coreza service.");
  const root = path.resolve(__dirname, "..");
  const child = spawn("npm", ["run", "dev"], { cwd: path.resolve(root, service.directory), env: launchEnvironment(), stdio: "inherit" });
  console.log("Starting " + service.title);
  child.once("error", () => { console.error("Could not start npm for " + service.title); process.exitCode = 1; });
  child.once("close", code => { process.exitCode = code ?? 1; });
}

if (require.main === module) {
  if (process.platform === "win32" || process.argv.length !== 4 || process.argv[2] !== "--service") {
    console.error("Use node setup/setup.js --start-services to launch Coreza.");
    process.exitCode = 1;
  } else {
    try { runService(process.argv[3]); } catch (error) { console.error(error.message); process.exitCode = 1; }
  }
}
module.exports = { launchServices, launchEnvironment, windowsLaunchSpec, services };
