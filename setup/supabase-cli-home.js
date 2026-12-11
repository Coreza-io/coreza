const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { openPrivateTemp, assertPrivateSetupFile, readFileSnapshot, createPrivateDirectory, assertPrivateDirectory, syncParentDirectory } = require("./private-files");

const TOKEN_DASHBOARD = "https://supabase.com/dashboard/account/tokens";
const windows = process.platform === "win32";
const UUID = "[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}";
const OPERATIONS = ["version", "login", "link", "list", "push"];
const validPid = pid => Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff;

function processExists(pid) {
  try { process.kill(pid, 0); } catch (error) { return error.code !== "ESRCH"; }
  return true;
}

function processIdentity(pid) {
  if (process.platform === "linux") {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
      return start ? `${fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()}:${start}` : null;
    } catch { return null; }
  }
  if (!windows) {
    const ps = spawnSync("/bin/ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8", timeout: 1_000, env: { LC_ALL: "C" } });
    return ps.status === 0 ? ps.stdout.trim() || null : null;
  }
  const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
  const ps = spawnSync(path.join(systemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`],
    { encoding: "utf8", timeout: 1_500, windowsHide: true, env: { SystemRoot: systemRoot } });
  return ps.status === 0 && /^\d+$/.test(ps.stdout.trim()) ? ps.stdout.trim() : null;
}

// A killed child may be a zombie until its reaper runs. Zombies cannot write to the home.
function groupStopped(pid) {
  if (!processExists(-pid)) return true;
  const ps = spawnSync("/bin/ps", ["-A", "-o", "pgid=,stat="], { encoding: "utf8", timeout: 1_000, env: { LC_ALL: "C" } });
  return ps.status === 0 && !ps.stdout.split("\n").some(line => {
    const [group, state] = line.trim().split(/\s+/);
    return Number(group) === pid && !state?.startsWith("Z");
  });
}

function cliTempBase() {
  const temp = windows ? path.join(os.homedir(), "AppData", "Local") : "/tmp";
  const base = fs.realpathSync(temp);
  if (windows && (base.toLowerCase() !== temp.toLowerCase() || !/^[a-z]:\\/i.test(base))) {
    throw new Error("The Supabase CLI needs a local AppData directory without redirects.");
  }
  return base;
}

function recoveryError(directory, tokenName, reason, treeUnconfirmed = true) {
  const revoke = tokenName ? ` Revoke ${tokenName} at ${TOKEN_DASHBOARD} if it was created.` : "";
  const error = new Error(`${reason} Keep "${directory}" until you confirm the recorded setup and CLI processes have stopped, then remove that exact directory.${revoke}`);
  error.cliCleanupFailed = true;
  error.cliTreeUnconfirmed = treeUnconfirmed;
  return error;
}

function readOwner(directory) {
  assertPrivateDirectory(directory);
  const { contents } = readFileSnapshot(path.join(directory, "owner.json"), (file, stat) => {
    if (stat.nlink !== 1n) throw new Error("Unexpected CLI owner record link.");
    assertPrivateSetupFile(file, stat);
  }, 4096);
  return JSON.parse(contents);
}

function writeOwner(directory, owner) {
  assertPrivateDirectory(directory);
  const destination = path.join(directory, "owner.json");
  const temporary = path.join(directory, "owner.next");
  const fd = openPrivateTemp(temporary);
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify(owner));
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(temporary, destination);
    syncParentDirectory(destination);
  } catch (error) {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    throw error;
  }
}

function removeHome(directory, tokenName) {
  try {
    assertPrivateDirectory(directory);
    // Remove entries via lstat. A symlink/junction is removed as an entry and never recursed into.
    fs.rmSync(directory, { recursive: true });
  } catch {
    throw recoveryError(directory, tokenName, "Could not remove the isolated Supabase CLI home.", false);
  }
}

function recoverHomes(base, prefix) {
  const pattern = new RegExp(`^${prefix}([1-9]\\d{0,9})-(${UUID})(?:-(${OPERATIONS.join("|")}))?$`);
  for (const name of fs.readdirSync(base)) {
    const match = pattern.exec(name);
    if (!match) continue;
    const [, setupPidText, id, operation] = match;
    const setupPid = Number(setupPidText);
    const directory = path.join(base, name);
    const tokenName = operation === "login" || !operation ? `Coreza-${id}` : undefined;
    let owner;
    try { owner = readOwner(directory); } catch {
      throw recoveryError(directory, tokenName, "Could not verify ownership of an interrupted Supabase CLI home.");
    }
    const child = owner?.childPid;
    if (owner?.version !== 1 || owner.id !== id || owner.operation !== operation ||
        owner.setupPid !== setupPid || !validPid(setupPid) || owner.tokenName !== tokenName ||
        !Number.isSafeInteger(owner.createdAt) || owner.createdAt <= 0 ||
        (owner.setupIdentity !== null && typeof owner.setupIdentity !== "string") ||
        !["prepared", "starting", "running", "stopped"].includes(owner.phase) ||
        (owner.phase === "running" && (!validPid(child) || owner.processGroup !== (windows ? null : child) ||
          (owner.childIdentity !== null && typeof owner.childIdentity !== "string")))) {
      throw recoveryError(directory, tokenName, "Could not verify ownership of an interrupted Supabase CLI home.");
    }
    if (processExists(setupPid)) {
      const active = owner.setupIdentity && processIdentity(setupPid) === owner.setupIdentity;
      throw recoveryError(directory, tokenName, active ? "An earlier setup process is still running."
        : "The recorded setup PID is in use and its identity could not be confirmed.");
    }
    if (owner.phase === "running" && processExists(child)) {
      const active = owner.childIdentity && processIdentity(child) === owner.childIdentity;
      throw recoveryError(directory, tokenName, active ? "An earlier Supabase CLI process is still running."
        : "The recorded CLI PID is in use and its identity could not be confirmed.");
    }
    // Windows cannot query a tree after its root exits. Preserve work whose stop was never confirmed.
    if (owner.phase === "starting" || (owner.phase === "running" &&
        (windows || !groupStopped(child)))) {
      throw recoveryError(directory, tokenName, "An interrupted Supabase CLI process may still be running.");
    }
    removeHome(directory, tokenName);
    if (tokenName) console.log(`Cleaned up an interrupted CLI login. Revoke ${tokenName} at ${TOKEN_DASHBOARD} if it was created.`);
  }
}

async function withCliHome(root, operation, run) {
  if (!OPERATIONS.includes(operation)) throw new Error("Unknown Supabase CLI operation.");
  const base = cliTempBase();
  const checkout = fs.realpathSync(root);
  const prefix = `coreza-supabase-${createHash("sha256").update(checkout).digest("hex").slice(0, 16)}-`;
  recoverHomes(base, prefix);

  const id = randomUUID();
  const directory = path.join(base, `${prefix}${process.pid}-${id}-${operation}`);
  const tokenName = operation === "login" ? `Coreza-${id}` : undefined;
  let owner = {
    version: 1, id, operation, setupPid: process.pid, setupIdentity: processIdentity(process.pid),
    createdAt: Date.now(), tokenName, phase: "prepared",
  };
  let failure;
  const mark = (phase, details) => {
    const next = { ...owner, phase, ...details };
    writeOwner(directory, next);
    owner = next;
  };
  try { createPrivateDirectory(directory); } catch {
    throw recoveryError(directory, tokenName, "Could not create and verify a private Supabase CLI home.", false);
  }
  try {
    writeOwner(directory, owner);
    return await run({
      directory, tokenName,
      starting: () => mark("starting"),
      running(pid) {
        const childIdentity = processIdentity(pid);
        mark("running", { childPid: pid, childIdentity, processGroup: windows ? null : pid });
        return childIdentity;
      },
      stopped: () => mark("stopped"),
    });
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    if (owner.phase === "starting" || owner.phase === "running") {
      const reason = failure?.cliStopReason;
      const detail = "Could not confirm that the owned Supabase CLI process tree stopped.";
      throw recoveryError(directory, tokenName, reason ? `${reason} ${detail}` : detail);
    }
    removeHome(directory, tokenName);
  }
}

module.exports = { TOKEN_DASHBOARD, groupStopped, processIdentity, withCliHome };
