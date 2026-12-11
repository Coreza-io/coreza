const fs = require("node:fs");
const path = require("node:path");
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
  return !!editor && editor.version === 1 && typeof record.batch === "string" && uuid.test(record.batch) &&
    Number.isSafeInteger(record.createdAt) && now >= record.createdAt && now - record.createdAt <= TTL &&
    Number.isSafeInteger(editor.callerPid) && editor.callerPid > 0 &&
    Array.isArray(editor.terminalPids) && editor.terminalPids.length > 0 && editor.terminalPids.length <= 24 &&
    editor.terminalPids.every(pid => Number.isSafeInteger(pid) && pid > 0 && pid !== editor.callerPid) &&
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
function activate(context) {
  const vscode = require("vscode");
  // Only local desktop, trusted workspaces. Never open a window, switch a
  // workspace, run a shell command in an existing terminal, or bypass trust.
  if (vscode.env.remoteName) return;
  let busy = false;
  const seen = new Map();
  async function scan() {
    if (busy || !vscode.workspace.isTrusted || !vscode.workspace.workspaceFolders?.length) return;
    busy = true;
    try {
      for (const [key, expires] of seen) if (expires < Date.now()) seen.delete(key);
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
        const runner = path.join(root, "setup", "launch-services.js");
        try {
          if (!fs.lstatSync(runner).isFile() || !fs.statSync(record.editor.node).isFile()) continue;
        } catch { continue; }
        for (const [id, title] of ids) {
          const key = root + "\0" + record.batch + "\0" + id;
          if (seen.has(key)) continue;
          const current = read(marker);
          const request = read(path.join(root, ".coreza-service-request-" + id));
          if (!validEditorRequest(current, pids) || current.batch !== record.batch ||
              !alive(current.editor.callerPid) || request?.batch !== record.batch ||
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
  const interval = setInterval(() => void scan(), 750);
  context.subscriptions.push({ dispose() { clearInterval(interval); } });
  void scan();
}
module.exports = { activate, validEditorRequest, terminalEnv };
