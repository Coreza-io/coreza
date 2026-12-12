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
const ownerScript = [
  "$ErrorActionPreference = 'Stop'",
  "$port = [int]$env:COREZA_REDIS_PROBE_PORT",
  "$peer = [int]$env:COREZA_REDIS_PROBE_PEER",
  "$rows = @(Get-NetTCPConnection -LocalPort $port -ErrorAction Stop)",
  "$listeners = @($rows | Where-Object { $_.State -eq 'Listen' })",
  "$sessions = @($rows | Where-Object { $_.State -eq 'Established' -and $_.LocalAddress -eq '127.0.0.1' -and $_.RemoteAddress -eq '127.0.0.1' -and $_.RemotePort -eq $peer })",
  "if ($listeners.Count -ne 1 -or $listeners[0].LocalAddress -ne '127.0.0.1' -or $sessions.Count -ne 1 -or $sessions[0].OwningProcess -ne $listeners[0].OwningProcess) { exit 2 }",
  "$owner = [int]$listeners[0].OwningProcess",
  "$proc = Get-CimInstance Win32_Process -Filter ('ProcessId = ' + $owner)",
  "if (!$proc -or !$proc.ExecutablePath) { exit 3 }",
  "@{pid=$owner; executable=$proc.ExecutablePath} | ConvertTo-Json -Compress",
].join("\n");
async function windowsConnectionOwner(port, socket) {
  const peer = socket?.localPort;
  if (socket?.destroyed || socket?.remoteAddress !== "127.0.0.1" ||
      socket?.remotePort !== port || socket?.localAddress !== "127.0.0.1" ||
      !Number.isInteger(peer) || peer < 1 || peer > 65535 ||
      !Number.isInteger(port) || port < 1 || port > 65535) throw identityError("Windows Redis connection tuple unavailable");
  const systemRoot = process.env.SystemRoot || "C:\\Windows";
  const powershell = path.win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(SystemRoot|WINDIR|USERPROFILE|LOCALAPPDATA|APPDATA|HOME|TEMP|TMP|PATH|PATHEXT|COMSPEC|ProgramFiles|ProgramData|SystemDrive|HOMEDRIVE|HOMEPATH)$/i.test(key)));
  try {
    const { stdout } = await exec(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand",
      Buffer.from(ownerScript, "utf16le").toString("base64")], {
      shell: false, windowsHide: true, timeout: 12000, maxBuffer: 65536,
      env: { ...env, COREZA_REDIS_PROBE_PORT: String(port), COREZA_REDIS_PROBE_PEER: String(peer) },
    });
    return JSON.parse(stdout.replace(/^\uFEFF/, "").trim());
  } catch {
    throw identityError("Windows TCP listener and connection owner could not be verified");
  }
}
module.exports = { windowsReportedPath, identityError, verifyWindowsOwner, windowsConnectionOwner };
