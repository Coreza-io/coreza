// Redis built with MSYS2 can report a virtual executable path and a POSIX PID.
// Neither identifies a Win32 process. Bind identity to the actual TCP connection
// and its loopback listener, then verify the approved executable on disk.
const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { createHash } = require("node:crypto");
const exec = promisify(execFile);

function windowsReportedPath(value) {
  if (typeof value !== "string" || /[\0\r\n]/.test(value)) return null;
  const converted = value.replace(/^\/cygdrive\/([a-zA-Z])\//i, "$1:/")
    .replace(/^\/([a-zA-Z])\//, "$1:/");
  // Never resolve a virtual mount such as /bin or a relative path against cwd.
  if (!/^[a-zA-Z]:[\\/]/.test(converted)) return null;
  return path.win32.normalize(converted).toLowerCase();
}
function identityError(check) {
  const error = new Error("Managed Redis server identity not verified: " + check + ". See docs/redis.md.");
  error.code = "COREZA_REDIS_IDENTITY";
  return error;
}
function verifyWindowsOwner(owner, profile, pid, { canonical = fs.realpathSync, digest = file =>
  createHash("sha256").update(fs.readFileSync(file)).digest("hex") } = {}) {
  if (!owner || !Number.isSafeInteger(owner.pid) || owner.pid <= 0 ||
      (pid !== undefined && owner.pid !== pid)) throw identityError("Windows listener process ID mismatch");
  const expected = windowsReportedPath(profile.binary);
  // Do not accept an MSYS mount alias as proof of executable ownership.
  if (!expected || typeof owner.executable !== "string" || !/^[a-zA-Z]:[\\/]/.test(owner.executable)) {
    throw identityError("Windows executable path unavailable");
  }
  try {
    if (windowsReportedPath(canonical(owner.executable)) !== expected ||
        digest(owner.executable) !== profile.sha256) throw identityError("Windows listener executable mismatch");
  } catch (err) {
    if (err.code === "COREZA_REDIS_IDENTITY") throw err;
    throw identityError("Windows listener executable could not be verified");
  }
}
// netstat -ano is a local OS query and avoids slow CIM TCP enumeration.
// Use numeric endpoints, not localized state labels. With -a (not -q),
// a TCP row with a zero foreign endpoint represents a listener. The live
// client must independently have passed PING and retain its exact tuple.
function tcpOwnerFromTable(table, port, peer, clientPid) {
  const rows = String(table).split(/\r?\n/).flatMap(line => {
    const match = /^\s*TCP\s+(\S+)\s+(\S+)\s+\S+\s+(\d+)\s*$/i.exec(line);
    if (!match) return [];
    const [, local, remote, pid] = match;
    return [{ local, remote, pid: Number(pid) }];
  });
  const suffix = ":" + port;
  const listeners = rows.filter(row => row.local.endsWith(suffix) && /^(?:0\.0\.0\.0|\[::\]):0$/.test(row.remote));
  const sessions = rows.filter(row => row.local === "127.0.0.1:" + port && row.remote === "127.0.0.1:" + peer);
  if (listeners.length !== 1 || listeners[0].local !== "127.0.0.1:" + port ||
      sessions.length !== 1 || !Number.isSafeInteger(listeners[0].pid) || listeners[0].pid <= 0 ||
      sessions[0].pid !== listeners[0].pid) throw identityError("Windows TCP listener or established connection ownership mismatch");
  // The OS must also identify the reverse tuple as this Node process's socket.
  if (clientPid !== undefined) {
    const clients = rows.filter(row => row.local === "127.0.0.1:" + peer && row.remote === "127.0.0.1:" + port);
    if (clients.length !== 1 || clients[0].pid !== clientPid) throw identityError("Windows Redis client connection ownership mismatch");
  }
  return listeners[0].pid;
}
const ownerScript = [
  "$ErrorActionPreference = 'Stop'",
  "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
  "$owner = [int]$env:COREZA_REDIS_OWNER_PID",
  "if ($owner -le 0) { exit 2 }",
  "$proc = Get-Process -Id $owner -ErrorAction Stop",
  "if (!$proc -or !$proc.Path) { exit 3 }",
  "@{pid=$proc.Id; executable=$proc.Path} | ConvertTo-Json -Compress",
  "exit 0",
].join("\n");
async function windowsConnectionOwner(port, socket, signal) {
  const peer = socket?.localPort;
  // MSYS2 Redis can answer PING while Node exposes an empty remote address
  // and no remote port. Reject conflicting values; verify both endpoints
  // and their owners in the OS TCP table even when these fields are absent.
  if (!socket || socket.destroyed ||
      (socket.remoteAddress != null && socket.remoteAddress !== "" && socket.remoteAddress !== "127.0.0.1") ||
      (socket.remotePort != null && socket.remotePort !== port) || socket.localAddress !== "127.0.0.1" ||
      !Number.isInteger(peer) || peer < 1 || peer > 65535 ||
      !Number.isInteger(port) || port < 1 || port > 65535) throw identityError("Windows Redis connection tuple unavailable");
  const systemRoot = process.env.SystemRoot || "C:\\Windows";
  const powershell = path.win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(SystemRoot|WINDIR|USERPROFILE|LOCALAPPDATA|APPDATA|HOME|TEMP|TMP|PATH|PATHEXT|COMSPEC|ProgramFiles|ProgramData|SystemDrive|HOMEDRIVE|HOMEPATH)$/i.test(key)));
  const netstat = path.win32.join(systemRoot, "System32", "netstat.exe");
  const readOwner = async () => {
    const { stdout } = await exec(netstat, ["-a", "-n", "-o"], {
      shell: false, windowsHide: true, timeout: 5000, maxBuffer: 8 * 1024 * 1024, env, signal,
    });
    return tcpOwnerFromTable(stdout, port, peer, process.pid);
  };
  try {
    const pid = await readOwner();
    const { stdout } = await exec(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand",
      Buffer.from(ownerScript, "utf16le").toString("base64")], {
      shell: false, windowsHide: true, timeout: 20000, maxBuffer: 65536, signal,
      env: { ...env, COREZA_REDIS_OWNER_PID: String(pid) },
    });
    const owner = JSON.parse(stdout.replace(/^\uFEFF/, "").trim());
    if (owner.pid !== pid || await readOwner() !== pid) throw identityError("Windows TCP connection owner changed during verification");
    return owner;
  } catch (err) {
    if (err.code === "COREZA_REDIS_IDENTITY") throw err;
    if (signal?.aborted || err.killed || err.code === "ETIMEDOUT") throw identityError("Windows process verification timed out");
    if (err.code === 3) throw identityError("Windows process executable is unavailable");
    throw identityError("Windows TCP listener and connection owner could not be verified");
  }
}

module.exports = { windowsReportedPath, identityError, verifyWindowsOwner, windowsConnectionOwner, tcpOwnerFromTable };
