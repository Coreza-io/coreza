const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const { spawn, spawnSync } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");
const { editorTarget, ensureBridge } = require("./vscode-terminal-bridge");
const { processIdentity, groupStopped } = require("./supabase-cli-home");
const { stopTree, waitForGroup } = require("./setup-child-process");
const { queueRequests, consumeRequest, clearRequests, requestActive, acquireServiceLock, recoverServiceLock, verifyRedis, waitForServices, acknowledged, serviceReadiness } = require("./service-startup");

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

function startupMode(env = process.env) {
  // Select based on the actual calling terminal, not merely whether Code is installed.
  return env.TERM_PROGRAM?.toLowerCase() === "vscode" ? "vscode" : "external";
}
function windowsLaunchSpec(service, systemRoot = process.env.SystemRoot ?? "C:\\Windows") {
  return {
    executable: path.join(systemRoot, "System32", "cmd.exe"),
    args: ["/d", "/s", "/c", '"start "' + service.title + '" cmd.exe /d /k "node setup/launch-services.js --requested-service ' + service.id + '""'],
  };
}
function shortLaunch(executable, args, options) {
  const result = spawnSync(executable, args, { ...options, stdio: "ignore", timeout: 10_000 });
  if (result.error || result.status !== 0) throw new Error("Terminal or browser launch request failed.");
}
function detachedLaunch(executable, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { ...options, detached: true, stdio: "ignore", windowsHide: true });
    child.once("error", () => reject(new Error("Could not open terminal or browser.")));
    child.once("spawn", () => { child.unref(); resolve(); });
  });
}
function linuxTerminal(env) {
  const candidates = [["x-terminal-emulator", ["-e"]], ["gnome-terminal", ["--"]], ["konsole", ["-e"]], ["xterm", ["-hold", "-e"]], ["xfce4-terminal", ["-x"]]];
  for (const [name, args] of candidates) {
    for (const directory of (env.PATH || "").split(path.delimiter).filter(p => path.isAbsolute(p))) {
      const executable = path.join(directory, name);
      try { fs.accessSync(executable, fs.constants.X_OK); if (fs.statSync(executable).isFile()) return { executable, args }; } catch { /* next */ }
    }
  }
  throw new Error("No supported Linux desktop terminal found. Run the services manually.");
}
const quoteShell = value => "'" + value.replace(/'/g, "'\\''") + "'";
async function externalTerminals(root, env, signal) {
  const linux = process.platform === "linux" ? linuxTerminal(env) : undefined;
  for (const service of services) {
    signal?.throwIfAborted();
    if (process.platform === "win32") {
      const { executable, args } = windowsLaunchSpec(service);
      shortLaunch(executable, args, { cwd: root, env, windowsVerbatimArguments: true, windowsHide: true });
    } else if (process.platform === "darwin") {
      const command = [process.execPath, __filename, "--requested-service", service.id].map(quoteShell).join(" ");
      shortLaunch("/usr/bin/osascript", ["-e", "on run argv", "-e", 'tell application "Terminal" to do script (item 1 of argv)', "-e", "end run", command], { cwd: root, env });
    } else if (linux) {
      await detachedLaunch(linux.executable, [...linux.args, process.execPath, __filename, "--requested-service", service.id], { cwd: root, env });
    } else throw new Error("External terminal startup is unsupported on this platform.");
    console.log("Terminal requested: " + service.title);
  }
}
async function openFrontend(port, root, env) {
  const url = "http://localhost:" + port;
  if (process.platform === "win32") {
    const executable = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "rundll32.exe");
    shortLaunch(executable, ["url.dll,FileProtocolHandler", url], { cwd: root, env, windowsHide: true });
  } else {
    shortLaunch(process.platform === "darwin" ? "/usr/bin/open" : "xdg-open", [url], { cwd: root, env });
  }
}

function portsForService(ports, id) {
  return id === "frontend" ? ports.slice(0, 1) : id === "backend" ? ports.slice(1, 3) : ports.slice(3);
}

async function confirmStoppedInTerminal(id, details) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
  const { question, closeQuestions } = require("./setup-secrets");
  try {
    return /^y(?:es)?$/i.test((await question(
      `Previous ${id} runner PID ${details.pid} and recorded child ${details.childPid ?? "unknown"} are gone; ports ${details.ports.join(", ")} are free. Confirm ALL previous service descendants have stopped [y/N]: `
    )).trim());
  } finally { closeQuestions(); }
}

async function launchServices(root, { signal, progress = () => {}, confirmStopped = confirmStoppedInTerminal } = {}) {
  const { validateStartup } = require("./setup-state");
  const env = launchEnvironment();
  validateStartup(root, env);
  signal?.throwIfAborted();
  const ports = servicePorts(root);
  for (const [name, port] of ports) await ensureFreePort(name, port);
  for (const { id } of services) {
    await recoverServiceLock(root, id, portsForService(ports, id).map(([, port]) => port), {
      checkPort: ensureFreePort, confirm: confirmStopped, signal,
    });
  }
  const mode = startupMode();
  const executable = mode === "vscode" ? resolveCode() : undefined;
  const editor = mode === "vscode" ? await editorTarget() : undefined;
  progress("Checking configured Redis queue and cache connections…");
  await verifyRedis(root, signal);
  signal?.throwIfAborted();
  if (editor) await ensureBridge(executable, root, env, { signal, progress });
  signal?.throwIfAborted();
  const request = queueRequests(root, Date.now(), editor);
  const controller = new AbortController();
  const upstream = signal;
  const relayAbort = () => controller.abort(upstream.reason);
  upstream?.addEventListener("abort", relayAbort, { once: true });
  if (upstream?.aborted) relayAbort();
  signal = controller.signal;
  let monitoring = true;
  try {
    if (editor) {
      // The installed bridge sees this batch in the exact existing window.
      // Start frontend in the current terminal only after both new terminal
      // runners acknowledge their startup; no code --new-window/reuse-window.
      progress("Opening backend and market-stream terminals in the original VS Code window…");
      const deadline = Date.now() + 120_000;
      while (!["backend", "market-stream"].every(id => acknowledged(root, id, request.batch))) {
        signal?.throwIfAborted();
        if (Date.now() >= deadline) throw new Error("The original VS Code window did not acknowledge both service terminals. Check Workspace Trust in VS Code, or enable the local Coreza Terminal Bridge in the current profile and run Coreza: Activate Terminal Bridge. If necessary use Install from VSIX (see setup guide). Stop any partial startup before retrying. No new window was opened.");
        await delay(500, undefined, { signal });
      }
      signal?.throwIfAborted();
      console.log("Starting Coreza frontend in this terminal. Use Ctrl+C to stop it.");
      // Keep this process attached to the frontend for its entire lifetime.
      // The UI/readiness monitor finishes independently of the service.
      void runService("frontend", true).then(() => {
        if (monitoring) controller.abort(new Error("Frontend stopped before startup was confirmed. Check the original terminal."));
      }, error => {
        console.error("Frontend startup failed: " + error.message);
        process.exitCode = 1;
        if (monitoring) controller.abort(new Error("Frontend failed to start. Check the original terminal."));
      });
    } else await externalTerminals(root, env, signal);
    await waitForServices(root, ports, request.batch, { signal, progress });
    signal?.throwIfAborted();
    // Recheck the actual saved Redis endpoints after all services acknowledge startup.
    await verifyRedis(root, signal);
    const finalHealth = await serviceReadiness(ports);
    const missing = services.filter(service => !finalHealth[service.id] || !acknowledged(root, service.id, request.batch));
    if (missing.length) throw new Error("Service readiness changed before opening the browser: " + missing.map(service => service.title).join(", ") + ".");
    signal?.throwIfAborted();
    await openFrontend(ports[0][1], root, env);
    return { mode, frontendPort: ports[0][1], ready: true };
  } finally {
    // Do not replay an expired/cancelled/failed request on a later workspace open.
    // Already running services are not killed on a monitor failure.
    monitoring = false;
    upstream?.removeEventListener("abort", relayAbort);
    clearRequests(root, request);
  }
}

async function runService(id, requested) {
  const service = services.find(item => item.id === id);
  if (!service) throw new Error("Unknown Coreza service.");
  const root = path.resolve(__dirname, "..");
  const env = launchEnvironment();
  // Validate the installation and configured ports before recovery. A manual
  // start uses the same guarded recovery policy as the automatic launcher.
  require("./setup-state").validateStartup(root, env);
  const selected = portsForService(servicePorts(root), id);
  const portNumbers = selected.map(([, port]) => port);
  if (!requested) {
    await recoverServiceLock(root, id, portNumbers, {
      checkPort: ensureFreePort, confirm: confirmStoppedInTerminal,
    });
  }
  // Automatic tasks without a request must not start anything.
  const lock = acquireServiceLock(root, id, portNumbers);
  let child;
  let release = true;
  try {
    const pending = consumeRequest(root, id);
    if (requested && !pending) {
      console.log("No current Coreza launch request. Run node setup/setup.js --start-services to start the services.");
      return;
    }
    require("./setup-state").validateStartup(root, env);
    if (JSON.stringify(portsForService(servicePorts(root), id)) !== JSON.stringify(selected)) {
      throw new Error("Service port configuration changed during startup. Retry with the current configuration.");
    }
    if (id !== "frontend") await verifyRedis(root, undefined, [id]);
    for (const [name, port] of selected) await ensureFreePort(name, port);
    // A claimed request can be cancelled while Redis/ports are checked. Do
    // not turn a cancelled automatic request into a standalone launch.
    if (pending && !requestActive(root, pending)) {
      console.log("The startup request was cancelled or expired before launch. Run the service task again to start explicitly.");
      return;
    }
    const windows = process.platform === "win32";
    const command = windows ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe") : "npm";
    const npmArgs = id === "frontend" ? ["run", "dev", "--", "--strictPort"] : ["run", "dev"];
    const args = windows ? ["/d", "/s", "/c", '"npm.cmd ' + npmArgs.join(" ") + '"'] : npmArgs;
    lock.starting();
    // Preserve the uncertain phase if spawn throws before its outcome is known.
    release = false;
    child = spawn(command, args, { cwd: path.resolve(root, service.directory), env,
      // POSIX owns a separate service process group, with logs in the visible
      // terminal. Ctrl+C is forwarded by the runner. No job-control stdin.
      stdio: windows ? "inherit" : ["ignore", "inherit", "inherit"],
      detached: !windows, windowsVerbatimArguments: windows, windowsHide: true });
    const result = await new Promise(resolve => {
      let interruption = false;
      let spawnFailed = false;
      let stopConfirmed = false;
      let identity;
      let timer;
      let settled = false;
      const finish = (code, signal, closed) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        process.removeListener("SIGINT", interrupt);
        process.removeListener("SIGTERM", interrupt);
        resolve({ code, signal, closed, interruption, spawnFailed, stopConfirmed });
      };
      const interrupt = () => {
        if (interruption || settled) return;
        interruption = true;
        if (child.pid) {
          if (windows) {
            // Windows has no POSIX process groups. Only target the recorded,
            // identity-checked process tree. An uncertain result retains lock.
            stopConfirmed = stopTree(child.pid, identity);
          } else {
            try { process.kill(-child.pid, "SIGTERM"); }
            catch (error) { if (error.code === "ESRCH") stopConfirmed = true; }
          }
        }
        timer = setTimeout(() => {
          if (!windows && child.pid && !groupStopped(child.pid)) {
            try { process.kill(-child.pid, "SIGKILL"); } catch { /* verify below */ }
          }
          // Do not hang forever on a failed or ambiguous shutdown.
          child.unref();
          finish(null, "interrupted", false);
        }, 10_000);
      };
      process.on("SIGINT", interrupt);
      process.on("SIGTERM", interrupt);
      child.once("error", () => { spawnFailed = !child.pid; });
      child.once("spawn", () => {
        if (windows) identity = processIdentity(child.pid);
        try { lock.started(child.pid, pending?.batch); console.log("Starting " + service.title); }
        catch { console.error("Could not acknowledge service startup; stopping owned process."); interrupt(); }
      });
      child.once("close", (code, signal) => finish(code, signal, true));
    });
    if (result.spawnFailed) release = true;
    else if (result.closed) {
      // Normal POSIX shutdown (including Ctrl+C) can safely release once the
      // entire owned process group is gone. Windows interrupted shutdown
      // additionally requires a successful identity-checked tree stop.
      const stopped = windows
        ? (result.interruption ? result.stopConfirmed : result.code !== null && !result.signal)
        : await waitForGroup(child.pid);
      if (stopped) {
        try { for (const [name, port] of selected) await ensureFreePort(name, port); release = true; }
        catch { /* retain */ }
      }
    }
    process.exitCode = result.code ?? 1;
  } finally {
    if (release) { lock.stopped(); lock.release(); }
    else console.error("Service lock retained. Confirm this service and all descendants have stopped before removing .coreza-service-lock-" + id + ".");
  }
}

if (require.main === module) {
  const [mode, id, ...extra] = process.argv.slice(2);
  if (extra.length || !["--service", "--requested-service"].includes(mode)) {
    console.error("Use node setup/setup.js --start-services to launch Coreza.");
    process.exitCode = 1;
  } else runService(id, mode === "--requested-service").catch(error => { console.error(error.message); process.exitCode = 1; });
}
module.exports = { launchServices, launchEnvironment, services, startupMode, windowsLaunchSpec, resolveCode };
