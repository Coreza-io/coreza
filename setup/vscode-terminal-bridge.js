const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { buildVsix } = require("./vscode-bridge/build-vsix");
const pkg = require("./vscode-bridge/package.json");
const extensionId = pkg.publisher + "." + pkg.name;
const windows = process.platform === "win32";

function parentPids(pid = process.pid) {
  // Match the originating shell, not the focused editor or shared Code PID.
  // Windows CIM resolves the whole chain in one bounded process invocation.
  if (windows) {
    const executable = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const command = "$p=" + Number(pid) + "; for($i=0;$i -lt 24;$i++){ $r=Get-CimInstance Win32_Process -Filter ('ProcessId='+$p) -ErrorAction Stop; if(!$r -or !$r.ParentProcessId){break}; $p=[int]$r.ParentProcessId; $p }";
    const result = spawnSync(executable, ["-NoProfile", "-NonInteractive", "-Command", command], { encoding: "utf8", timeout: 8000, windowsHide: true });
    return result.status === 0 ? result.stdout.trim().split(/\s+/).map(Number).filter(n => Number.isSafeInteger(n) && n > 0) : [];
  }
  const pids = [];
  let current = pid;
  for (let i = 0; i < 24; i++) {
    const result = spawnSync("/bin/ps", ["-p", String(current), "-o", "ppid="], { encoding: "utf8", timeout: 500 });
    const parent = Number(result.stdout?.trim());
    if (result.status !== 0 || !Number.isSafeInteger(parent) || parent <= 0 || pids.includes(parent)) break;
    pids.push(parent);
    current = parent;
  }
  return pids;
}
function editorTarget() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("VS Code startup needs the original interactive installation terminal.");
  const terminalPids = parentPids();
  if (!terminalPids.length) throw new Error("Could not identify the original VS Code terminal. No new editor window was opened.");
  return { version: 1, callerPid: process.pid, terminalPids, node: process.execPath };
}
function cliSpec(code, args) {
  if (!windows) return { executable: code, args };
  const wrapper = path.join(path.dirname(code), "bin", "code.cmd");
  if (!fs.existsSync(wrapper) || /[%!^&|<>"\r\n]/.test(wrapper)) throw new Error("Could not locate a safe VS Code CLI wrapper.");
  // Only fixed arguments and a fixed filename, relative to our private temp cwd.
  if (!args.every(arg => /^[-a-zA-Z0-9.]+$/.test(arg))) throw new Error("Unsafe VS Code CLI argument.");
  return { executable: path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe"),
    args: ["/d", "/s", "/c", '""' + wrapper + '" ' + args.join(" ") + '"'], windowsVerbatimArguments: true };
}
function cliRun(code, args, cwd, env, signal) {
  signal?.throwIfAborted();
  const spec = cliSpec(code, args);
  const clean = { ...env };
  // Keep the editor's own local CLI routing, not general inherited variables.
  if (process.env.VSCODE_IPC_HOOK_CLI) clean.VSCODE_IPC_HOOK_CLI = process.env.VSCODE_IPC_HOOK_CLI;
  return new Promise((resolve, reject) => {
    let output = "";
    let ended = false;
    let timer;
    const child = spawn(spec.executable, spec.args, { cwd, env: clean, stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true, windowsVerbatimArguments: spec.windowsVerbatimArguments });
    function finish(error, value) {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (error) reject(error); else resolve(value);
    }
    function abort() {
      child.kill();
      finish(new Error("VS Code extension CLI interrupted; inspect its installation status before retrying."));
    }
    timer = setTimeout(abort, 30_000);
    signal?.addEventListener("abort", abort, { once: true });
    child.stdout.on("data", chunk => { output = (output + chunk.toString()).slice(-65536); });
    child.stderr.resume(); // never log CLI diagnostics that could contain local data
    child.once("error", () => finish(new Error("Could not invoke the VS Code extension CLI.")));
    child.once("close", code => finish(code === 0 ? null : new Error("VS Code extension CLI failed. Check extension policy and installation."), output));
    if (signal?.aborted) abort();
  });
}
async function ensureBridge(code, root, env, { signal, approve, progress }) {
  const listing = await cliRun(code, ["--list-extensions", "--show-versions"], root, env, signal);
  if (listing.split(/\r?\n/).some(line => line.trim().toLowerCase() === (extensionId + "@" + pkg.version).toLowerCase())) return;
  if (!approve || !await approve()) throw new Error("The local Coreza VS Code terminal bridge was not approved. Installation is complete; services can be started manually.");
  signal?.throwIfAborted();
  progress("Installing the local Coreza VS Code terminal bridge…");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "coreza-vsix-"));
  try {
    buildVsix(path.join(directory, "coreza-terminal-bridge.vsix"));
    await cliRun(code, ["--install-extension", "coreza-terminal-bridge.vsix"], directory, env, signal);
    const confirmed = await cliRun(code, ["--list-extensions", "--show-versions"], root, env, signal);
    if (!confirmed.split(/\r?\n/).some(line => line.trim().toLowerCase() === (extensionId + "@" + pkg.version).toLowerCase())) throw new Error("The local VS Code bridge installation could not be confirmed.");
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}
module.exports = { editorTarget, ensureBridge, parentPids };
