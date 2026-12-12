const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { parentPids } = require("./vscode-bridge/process-ancestry");
const { processIdentity } = require("./supabase-cli-home");
const { stopTree, waitForGroup } = require("./setup-child-process");
const { buildVsix } = require("./vscode-bridge/build-vsix");
const pkg = require("./vscode-bridge/package.json");
const extensionId = pkg.publisher + "." + pkg.name;
const windows = process.platform === "win32";

async function editorTarget() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("VS Code startup needs the original interactive installation terminal.");
  const terminalPids = await parentPids(process.pid);
  if (!terminalPids.length) throw new Error("Could not identify the original VS Code terminal. No new editor window was opened.");
  return { version: 2, callerPid: process.pid, terminalPids, node: process.execPath };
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
    let stopTimer;
    let interrupted = false;
    let identity;
    let stopConfirmed = false;
    const child = spawn(spec.executable, spec.args, { cwd, env: clean, stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true, detached: !windows, windowsVerbatimArguments: spec.windowsVerbatimArguments });
    function finish(error, value) {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      clearTimeout(stopTimer);
      signal?.removeEventListener("abort", abort);
      if (error) reject(error); else resolve(value);
    }
    function uncertain() {
      const error = new Error("VS Code extension CLI termination could not be confirmed. Inspect the extension installation before retrying.");
      error.bridgeCliUnconfirmed = true;
      return error;
    }
    function abort() {
      if (ended || interrupted) return;
      interrupted = true;
      if (child.pid) stopConfirmed = stopTree(child.pid, identity);
      stopTimer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
        finish(uncertain());
      }, 6000);
    }
    timer = setTimeout(abort, 30_000);
    signal?.addEventListener("abort", abort, { once: true });
    child.stdout.on("data", chunk => { output = (output + chunk.toString()).slice(-65536); });
    child.stderr.resume(); // never log CLI diagnostics that could contain local data
    child.once("spawn", () => { if (windows) identity = processIdentity(child.pid); });
    child.once("error", () => finish(new Error("Could not invoke the VS Code extension CLI.")));
    child.once("close", async code => {
      if (!windows && child.pid && !await waitForGroup(child.pid)) return finish(uncertain());
      if (interrupted) return finish(windows && !stopConfirmed ? uncertain() :
        new Error("VS Code extension CLI interrupted; inspect extension installation before retrying."));
      finish(code === 0 ? null : new Error("VS Code extension CLI failed. Check extension policy and installation."), output);
    });
    if (signal?.aborted) abort();
  });
}
async function ensureBridge(code, root, env, { signal, progress = () => {}, runCli = cliRun } = {}) {
  const listing = await runCli(code, ["--list-extensions", "--show-versions"], root, env, signal);
  if (listing.split(/\r?\n/).some(line => line.trim().toLowerCase() === (extensionId + "@" + pkg.version).toLowerCase())) return;
  // Auto-start is the default for the wizard and an explicit --start-services
  // command. Install only the bundled extension if needed; the originating-terminal checks
  // and VS Code trust/extension policies remain enforced independently.
  signal?.throwIfAborted();
  progress("Installing the local Coreza VS Code terminal bridge…");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "coreza-vsix-"));
  let preserve = false;
  try {
    buildVsix(path.join(directory, "coreza-terminal-bridge.vsix"));
    await runCli(code, ["--install-extension", "coreza-terminal-bridge.vsix"], directory, env, signal);
    signal?.throwIfAborted();
    const confirmed = await runCli(code, ["--list-extensions", "--show-versions"], root, env, signal);
    if (!confirmed.split(/\r?\n/).some(line => line.trim().toLowerCase() === (extensionId + "@" + pkg.version).toLowerCase())) throw new Error("The local VS Code bridge installation could not be confirmed.");
  } catch (error) {
    preserve = error.bridgeCliUnconfirmed === true;
    if (preserve) console.warn("Keep the local VSIX directory until the extension CLI stops: " + directory);
    throw error;
  } finally {
    if (!preserve) fs.rmSync(directory, { recursive: true, force: true });
  }
}
module.exports = { editorTarget, ensureBridge, parentPids };
