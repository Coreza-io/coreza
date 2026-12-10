const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { createRequire } = require("node:module");

const backendRoot = path.resolve(__dirname, "../coreza-backend");
const backendRequire = createRequire(path.join(backendRoot, "package.json"));
const { parse } = backendRequire("dotenv");
const historyKeys = [
  "BACKTEST_HISTORY_SINK",
  "BACKTEST_HISTORY_WINDOWS_JOURNAL",
  "BACKTEST_HISTORY_UNSUPPORTED_FALLBACK",
  "BACKTEST_HISTORY_SPOOL_DIR",
  "BACKTEST_HISTORY_SPOOL_ID",
  "BACKTEST_HISTORY_MAX_SPOOL_BYTES",
  "BACKTEST_HISTORY_MAX_RUN_BYTES",
  "BACKTEST_HISTORY_MIN_FREE_BYTES",
  "BACKTEST_HISTORY_MAX_USER_ARCHIVE_BYTES",
  "BACKTEST_HISTORY_ARCHIVE_CLEANUP",
  "BACKTEST_HISTORY_RETENTION_DAYS",
  "BACKTEST_HISTORY_BATCH_PROFILE",
  "BACKTEST_HISTORY_ADMISSION",
  "BACKTEST_BENCHMARK_DATASET_DIGEST",
];

// Match dotenv 16's assignment spans, including multiline values, so that
// unchanged assignments retain their original quoting and escaping.
const assignment = /^(\s*)(?:export\s+)?([\w.-]+)(?:\s*=\s*?|:\s+?)(?:\s*'(?:\\'|[^'])*'|\s*"(?:\\"|[^"])*"|\s*`(?:\\`|[^`])*`|[^#\n]+)?(\s*(?:#.*)?)$/gm;
const normalize = (contents) => contents.replace(/\r\n?/g, "\n");

function readBackendEnv(file) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile()) throw new Error("Backend .env must be a regular file.");
    const contents = fs.readFileSync(file, "utf8");
    return { stat, contents, values: parse(contents) };
  } catch (error) {
    if (error.code === "ENOENT") return { contents: "", values: {} };
    throw error;
  }
}

function encode(key, value) {
  if (!value.includes("\0")) {
    for (const quote of ["'", "`", '"', ""]) {
      if (quote && (value.includes(quote) || value.endsWith("\\"))) continue;
      if (!quote && /[\r\n]/.test(value)) continue;
      const line = `${key}=${quote}${value}${quote}`;
      if (parse(line)[key] === value) return line;
    }
  }
  throw new Error(`Could not encode ${key} for the backend environment.`);
}

function validateHistory(contents, previous, rendered) {
  const seen = new Map();
  for (const [line, , key] of normalize(contents).matchAll(assignment)) {
    if (!historyKeys.includes(key)) continue;
    const value = parse(line)[key];
    if (seen.has(key) && seen.get(key) !== value) {
      throw new Error(`Conflicting ${key} assignments in backend .env. Resolve them before rerunning setup.`);
    }
    seen.set(key, value);
  }

  const effective = {};
  for (const key of historyKeys) {
    const override = process.env[key];
    if (Object.hasOwn(rendered, key) && override !== undefined && override !== rendered[key]) {
      throw new Error(`Process environment conflicts with the backend .env value for ${key}. Resolve it before rerunning setup.`);
    }
    effective[key] = override ?? rendered[key];
  }

  const mode = effective.BACKTEST_HISTORY_SINK ?? "database";
  const directory = effective.BACKTEST_HISTORY_SPOOL_DIR;
  const spoolId = effective.BACKTEST_HISTORY_SPOOL_ID;
  if (directory || spoolId) {
    for (const key of ["SUPABASE_URL", "SUPABASE_PROJECT_ID"]) {
      const oldValue = previous[key]?.replace(/\/$/, "");
      const override = process.env[key]?.replace(/\/$/, "");
      if ((oldValue && oldValue !== rendered[key]) || (override !== undefined && override !== rendered[key])) {
        throw new Error("Backend project settings conflict with the retained history spool. Verify its original project before rerunning setup.");
      }
    }
  }

  if (mode === "database" && effective.BACKTEST_HISTORY_UNSUPPORTED_FALLBACK === undefined && !directory && !spoolId) return;

  const historyRoot = path.join(backendRoot, "src/backtest/session/history");
  const { require: loadTs } = backendRequire("tsx/cjs/api");
  const { resolveHistoryAdmission } = loadTs(path.join(historyRoot, "HistoryArchiveConfig.ts"), __filename);
  const admission = resolveHistoryAdmission(mode, process.platform, effective);
  if (admission.mode !== "journal_archive" && !directory && !spoolId) return;

  const { journalUuid } = loadTs(path.join(historyRoot, "JournalFormat.ts"), __filename);
  if (!directory || !path.isAbsolute(directory) || !journalUuid(spoolId)) {
    throw new Error("Set the original absolute BACKTEST_HISTORY_SPOOL_DIR and BACKTEST_HISTORY_SPOOL_ID before rerunning setup.");
  }
  const maxSpool = Number(effective.BACKTEST_HISTORY_MAX_SPOOL_BYTES);
  const maxRun = Number(effective.BACKTEST_HISTORY_MAX_RUN_BYTES);
  const minFree = Number(effective.BACKTEST_HISTORY_MIN_FREE_BYTES);
  if (![maxSpool, maxRun, minFree].every((limit) => Number.isSafeInteger(limit) && limit > 0)
    || maxRun > maxSpool || (process.platform === "win32" && maxSpool < 1024 * 1024)) {
    throw new Error("Set valid backend history spool, run and free-space byte limits before rerunning setup.");
  }
}

function renderBackendEnv(snapshot, template, updates) {
  const { contents, values } = snapshot;
  const defaults = parse(template);
  const expected = { ...defaults, ...values, ...updates };
  const source = normalize(contents || template);
  const present = parse(source);
  let rendered = source.replace(assignment, (line, prefix, key, suffix) => {
    if (!Object.hasOwn(updates, key) || parse(line)[key] === updates[key]) return line;
    return prefix + encode(key, updates[key]) + suffix;
  });
  for (const [key, value] of Object.entries(expected)) {
    if (Object.hasOwn(present, key)) continue;
    if (rendered && !rendered.endsWith("\n")) rendered += "\n";
    rendered += encode(key, value) + "\n";
  }

  const parsed = parse(rendered);
  if (Object.keys(parsed).length !== Object.keys(expected).length ||
      Object.entries(expected).some(([key, value]) => parsed[key] !== value)) {
    throw new Error("Backend .env did not round-trip through dotenv. Review its formatting before rerunning setup.");
  }
  validateHistory(contents, values, parsed);
  if ((contents || template).includes("\r\n")) return rendered.replace(/\n/g, "\r\n");
  return rendered;
}

function openPrivateTemp(file) {
  if (fs.existsSync(file)) {
    throw new Error("Backend env staging file coreza-backend/.env.setup.tmp already exists. If setup was interrupted, remove it after all setup instances have stopped.");
  }
  if (process.platform !== "win32") return fs.openSync(file, "wx", 0o600);

  // Windows ignores the POSIX mode passed to open. Apply the DACL at creation.
  const powershell = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32/WindowsPowerShell/v1.0/powershell.exe");
  const script = `
    $ErrorActionPreference = 'Stop'
    $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl = [System.Security.AccessControl.FileSecurity]::new()
    $acl.SetOwner($sid)
    $acl.SetAccessRuleProtection($true, $false)
    $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'Allow'))
    $file = [System.IO.FileStream]::new($env:COREZA_SETUP_PRIVATE_TEMP, 'CreateNew', 'Write', 'None', 4096, 'None', $acl)
    $file.Dispose()
  `;
  const result = spawnSync(powershell, ["-NoProfile", "-NonInteractive", "-EncodedCommand",
    Buffer.from(script, "utf16le").toString("base64")], {
    env: { ...process.env, COREZA_SETUP_PRIVATE_TEMP: file },
    timeout: 10_000,
    windowsHide: true,
    stdio: "ignore",
  });
  if (result.status !== 0) throw new Error("Could not create a private backend env staging file. Check permissions and whether another setup is running.");
  try {
    return fs.openSync(file, "r+");
  } catch (error) {
    fs.unlinkSync(file);
    throw error;
  }
}

function publishBackendEnv(file, snapshot, rendered) {
  // The exclusive staging file also serializes setup writers.
  const temp = file + ".setup.tmp";
  let fd;
  let ownsTemp = false;
  try {
    fd = openPrivateTemp(temp);
    ownsTemp = true;
    const unchanged = snapshot.stat && rendered === snapshot.contents;
    if (!unchanged) {
      fs.writeFileSync(fd, rendered);
      fs.fsyncSync(fd);
    }
    fs.closeSync(fd);
    fd = undefined;

    const current = readBackendEnv(file);
    if (current.contents !== snapshot.contents || current.stat?.dev !== snapshot.stat?.dev
      || current.stat?.ino !== snapshot.stat?.ino
      || current.stat?.mtimeMs !== snapshot.stat?.mtimeMs || current.stat?.ctimeMs !== snapshot.stat?.ctimeMs) {
      throw new Error("Backend .env changed during setup. Rerun setup to use the latest file.");
    }
    if (unchanged) return;
    fs.renameSync(temp, file);
    ownsTemp = false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (ownsTemp) fs.unlinkSync(temp);
  }
}

module.exports = { readBackendEnv, renderBackendEnv, publishBackendEnv };
