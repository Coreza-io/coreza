const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const run = promisify(execFile);
const validPid = value => Number.isInteger(value) && value > 0 && value <= 0x7fffffff;
function ancestorsFromTable(pid, rows) {
  const parents = new Map();
  for (const row of rows.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(row);
    if (match) parents.set(Number(match[1]), Number(match[2]));
  }
  const seen = new Set([pid]);
  const result = [];
  let current = pid;
  for (let i = 0; i < 24; i++) {
    const parent = parents.get(current);
    if (!validPid(parent) || seen.has(parent)) break;
    result.push(parent);
    seen.add(parent);
    current = parent;
  }
  return result;
}
async function parentPids(pid) {
  if (!validPid(pid)) return [];
  try {
    const windows = process.platform === "win32";
    const root = process.env.SystemRoot ?? "C:\\Windows";
    const executable = windows ? path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : "/bin/ps";
    // Query the table once rather than performing up to 24 blocking CIM calls.
    const args = windows ? ["-NoProfile", "-NonInteractive", "-Command",
      "Get-CimInstance Win32_Process -ErrorAction Stop | ForEach-Object { '{0} {1}' -f $_.ProcessId,$_.ParentProcessId }"] : ["-axo", "pid=,ppid="];
    const { stdout } = await run(executable, args, { encoding: "utf8", timeout: 8000,
      maxBuffer: 2 * 1024 * 1024, windowsHide: true, env: windows ? { SystemRoot: root } : { LC_ALL: "C" } });
    return ancestorsFromTable(pid, stdout);
  } catch { return []; }
}
module.exports = { parentPids, ancestorsFromTable, validPid };
