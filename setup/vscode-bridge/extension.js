const fs = require("node:fs");
const path = require("node:path");
const { parentPids, validPid } = require("./process-ancestry");
const TTL = 10 * 60_000;
const ids = [["backend", "Coreza Backend"], ["market-stream", "Coreza Market Stream"]];
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
function read(file) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) return null;
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch { return null; }
}
function validEditorRequest(record, pids, now = Date.now()) {
  const editor = record?.editor;
  return !!editor && editor.version === 2 && typeof record.batch === "string" && uuid.test(record.batch) &&
    Number.isSafeInteger(record.createdAt) && now >= record.createdAt && now - record.createdAt <= TTL &&
    validPid(editor.callerPid) &&
    Array.isArray(editor.terminalPids) && editor.terminalPids.length > 0 && editor.terminalPids.length <= 24 &&
    editor.terminalPids.every(pid => validPid(pid) && pid !== editor.callerPid) &&
    editor.terminalPids.some(pid => pids.includes(pid)) &&
    typeof editor.node === "string" && path.isAbsolute(editor.node) &&
    /^node(?:\.exe)?$/i.test(path.basename(editor.node));
}
function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
function terminalEnv(node, source = process.env) {
  const env = Object.fromEntries(Object.entries(source).filter(([key]) =>
    /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|USERPROFILE|LOCALAPPDATA|APPDATA|HOME|TEMP|TMP|TMPDIR|LANG|LC_ALL|LC_CTYPE|TERM|COLORTERM|DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|XDG_RUNTIME_DIR|DBUS_SESSION_BUS_ADDRESS|NODE_EXTRA_CA_CERTS|NODE_USE_SYSTEM_CA|SSL_CERT_FILE|SSL_CERT_DIR|PROGRAMFILES(?:\(X86\))?|PROGRAMDATA|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS|SHELL|USER|LOGNAME)$/i.test(key)));
  const key = Object.keys(env).find(key => key.toUpperCase() === "PATH") || "PATH";
  env[key] = path.dirname(node) + path.delimiter + (env[key] || "");
  return env;
}
function activate(context) { startBridge(context, require("vscode")); }
function startBridge(context, vscode, { getParents = parentPids, poll = true } = {}) {
  // Only local desktop, trusted workspaces. Never open a window, switch a
  // workspace, run a shell command in an existing terminal, or bypass trust.
  if (vscode.env.remoteName) return;
  let busy = false;
  const seen = new Map();
  const declined = new Map();
  const verified = new Map();
  async function scan() {
    if (busy || !vscode.workspace.isTrusted || !vscode.workspace.workspaceFolders?.length) return;
    busy = true;
    try {
      for (const map of [seen, declined]) for (const [key, expires] of map) if (expires < Date.now()) map.delete(key);
      for (const [key, value] of verified) if (value.expires < Date.now()) verified.delete(key);
      const folders = vscode.workspace.workspaceFolders.filter(folder => folder.uri.scheme === "file");
      const pids = (await Promise.all(vscode.window.terminals.map(async terminal => {
        try { return await Promise.race([terminal.processId, new Promise(resolve => setTimeout(resolve, 500))]); }
        catch { return undefined; }
      }))).filter(Number.isSafeInteger);
      for (const folder of folders) {
        const root = folder.uri.fsPath;
        const marker = path.join(root, ".coreza-service-request-batch");
        const record = read(marker);
        if (!validEditorRequest(record, pids) || !alive(record.editor.callerPid)) continue;
        const keyForBatch = root + "\0" + record.batch;
        if (declined.has(keyForBatch)) continue;
        // Workspace records are not authoritative process identity. Independently
        // resolve the live caller's ancestry and compare against this window.
        let verification = verified.get(keyForBatch);
        if (!verification || verification.until < Date.now()) {
          const liveParents = await getParents(record.editor.callerPid);
          verification = { liveParents, until: Date.now() + 3000, expires: record.createdAt + TTL };
          verified.set(keyForBatch, verification);
        }
        const matches = verification.liveParents.filter(pid => pids.includes(pid) && record.editor.terminalPids.includes(pid));
        if (matches.length !== 1 || !alive(record.editor.callerPid)) continue;
        const runner = path.join(root, "setup", "launch-services.js");
        try {
          if (!fs.lstatSync(runner).isFile() || !fs.statSync(record.editor.node).isFile()) continue;
        } catch { continue; }
        // Installation approval is not permission to execute marker files in
        // every trusted folder. Authorize this exact workspace and Node path
        // once in the originating VS Code window, using extension-owned state.
        const approvalKey = "coreza-terminal-approval-v2:" + root;
        if (context.workspaceState.get(approvalKey) !== record.editor.node) {
          const choice = await vscode.window.showWarningMessage(
            "Allow Coreza to launch backend and market-stream terminals in this workspace using " + record.editor.node + "?",
            { modal: true, detail: root }, "Allow this workspace");
          if (choice !== "Allow this workspace") {
            declined.set(keyForBatch, record.createdAt + TTL);
            continue;
          }
          // The user may have responded after the installer timed out.
          const fresh = read(marker);
          if (!validEditorRequest(fresh, pids) || fresh.batch !== record.batch ||
              !alive(fresh.editor.callerPid) || fresh.editor.callerPid !== record.editor.callerPid || fresh.editor.node !== record.editor.node) continue;
          await context.workspaceState.update(approvalKey, record.editor.node);
        }
        for (const [id, title] of ids) {
          const key = root + "\0" + record.batch + "\0" + id;
          if (seen.has(key)) continue;
          const current = read(marker);
          const request = read(path.join(root, ".coreza-service-request-" + id));
          if (!validEditorRequest(current, pids) || current.batch !== record.batch ||
              !alive(current.editor.callerPid) || current.editor.node !== record.editor.node ||
              current.editor.callerPid !== record.editor.callerPid || !current.editor.terminalPids.includes(matches[0]) || request?.batch !== record.batch ||
              fs.existsSync(path.join(root, ".coreza-service-lock-" + id))) continue;
          // This window owns an ancestor terminal PID of the requesting Node
          // process. Fixed executable/arguments; no shell text interpolation.
          const terminal = vscode.window.createTerminal({
            name: title, cwd: root, shellPath: current.editor.node,
            shellArgs: [runner, "--requested-service", id],
            env: terminalEnv(current.editor.node), strictEnv: true,
          });
          seen.set(key, record.createdAt + TTL);
          terminal.show(true);
        }
      }
    } catch {
      // No secrets or raw exceptions are emitted. The installer reports the
      // bounded acknowledgement timeout if an editor cannot create terminals.
    } finally { busy = false; }
  }
  const interval = poll ? setInterval(() => void scan(), 750) : undefined;
  context.subscriptions.push({ dispose() { clearInterval(interval); } },
    vscode.commands.registerCommand("corezaTerminalBridge.activate", async () => {
      if (!vscode.workspace.isTrusted) return;
      await scan();
      vscode.window.showInformationMessage("Coreza Terminal Bridge is active in this window. Run node setup/setup.js --start-services from its integrated terminal.");
    }));
  if (poll) void scan();
  return { scan };
}
module.exports = { activate, startBridge, validEditorRequest, terminalEnv };
