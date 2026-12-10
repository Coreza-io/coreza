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
const windows = process.platform === "win32";

function envKey(key, caseInsensitive) {
  return caseInsensitive ? key.toUpperCase() : key;
}

function parseEnv(contents, caseInsensitive) {
  const values = parse(contents);
  if (!caseInsensitive) return values;

  // dotenv parses exact names first, then populates the case-insensitive
  // Windows process environment without overriding an already loaded key.
  const folded = new Map();
  for (const [name, value] of Object.entries(values)) {
    const key = envKey(name, true);
    if (!folded.has(key)) folded.set(key, value);
  }
  return Object.fromEntries(folded);
}

function readEnv(file, caseInsensitive = windows) {
  try {
    const stat = fs.lstatSync(file, { bigint: true });
    if (!stat.isFile()) throw new Error("Setup environment files must be regular files.");
    const contents = fs.readFileSync(file, "utf8");
    return { stat, contents, values: parseEnv(contents, caseInsensitive) };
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
  for (const [line, , name] of normalize(contents).matchAll(assignment)) {
    const key = envKey(name, windows);
    if (!historyKeys.includes(key)) continue;
    const value = parse(line)[name];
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
    if (!previous.SUPABASE_URL && !previous.SUPABASE_PROJECT_ID) {
      throw new Error("The retained history spool has no backend project setting. Verify its original project before rerunning setup.");
    }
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
  // Validate the persisted settings as well, since standalone launch may have
  // a different environment from the installer.
  resolveHistoryAdmission(rendered.BACKTEST_HISTORY_SINK ?? "database", process.platform, rendered);
  if (admission.mode !== "journal_archive" && !directory && !spoolId) return;

  const { journalUuid } = loadTs(path.join(historyRoot, "JournalFormat.ts"), __filename);
  const absoluteDirectory = windows ? /^[a-z]:[\\/]/i.test(directory ?? "") : Boolean(directory && path.isAbsolute(directory));
  if (!absoluteDirectory || !journalUuid(spoolId) ||
      directory !== rendered.BACKTEST_HISTORY_SPOOL_DIR || spoolId !== rendered.BACKTEST_HISTORY_SPOOL_ID) {
    throw new Error("Set the original absolute BACKTEST_HISTORY_SPOOL_DIR and BACKTEST_HISTORY_SPOOL_ID in backend .env before rerunning setup.");
  }
  const maxSpool = Number(rendered.BACKTEST_HISTORY_MAX_SPOOL_BYTES);
  const maxRun = Number(rendered.BACKTEST_HISTORY_MAX_RUN_BYTES);
  const minFree = Number(rendered.BACKTEST_HISTORY_MIN_FREE_BYTES);
  const archiveQuota = Number(rendered.BACKTEST_HISTORY_MAX_USER_ARCHIVE_BYTES);
  if (![maxSpool, maxRun, minFree].every((limit) => Number.isSafeInteger(limit) && limit > 0)
    || maxRun > maxSpool || (windows && maxSpool < 1024 * 1024)) {
    throw new Error("Set valid backend history spool, run and free-space byte limits before rerunning setup.");
  }
  if (!Number.isSafeInteger(archiveQuota) || archiveQuota < 1) {
    throw new Error("Set BACKTEST_HISTORY_MAX_USER_ARCHIVE_BYTES in backend .env so the retained spool can recover pending history.");
  }
}

function renderEnv(contents, updates, caseInsensitive) {
  const present = parseEnv(contents, caseInsensitive);
  const expected = { ...present, ...updates };
  let rendered = normalize(contents).replace(assignment, (line, prefix, name, suffix) => {
    const key = envKey(name, caseInsensitive);
    if (!Object.hasOwn(updates, key) || parse(line)[name] === updates[key]) return line;
    return prefix + encode(name, updates[key]) + suffix;
  });
  for (const [key, value] of Object.entries(updates)) {
    if (Object.hasOwn(present, key)) continue;
    if (rendered && !rendered.endsWith("\n")) rendered += "\n";
    rendered += encode(key, value) + "\n";
  }

  const parsed = parseEnv(rendered, caseInsensitive);
  if (Object.keys(parsed).length !== Object.keys(expected).length ||
      Object.entries(expected).some(([key, value]) => parsed[key] !== value)) {
    throw new Error("An environment file did not round-trip through dotenv. Review its formatting before rerunning setup.");
  }
  if (normalize(contents) === rendered) return contents;
  if (contents.includes("\r\n")) return rendered.replace(/\n/g, "\r\n");
  return rendered;
}

function renderServiceEnv(snapshot, template, updates) {
  const missingDefaults = Object.fromEntries(
    Object.entries(parseEnv(template, windows)).filter(([key]) => !Object.hasOwn(snapshot.values, key)),
  );
  return renderEnv(snapshot.contents || template, { ...missingDefaults, ...updates }, windows);
}

function renderBackendEnv(snapshot, template, updates) {
  const rendered = renderServiceEnv(snapshot, template, updates);
  validateHistory(snapshot.contents, snapshot.values, parseEnv(rendered, windows));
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
    env: { SystemRoot: process.env.SystemRoot ?? "C:\\Windows", COREZA_SETUP_PRIVATE_TEMP: file },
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

function assertBackendEnvUnchanged(file, snapshot) {
  const current = readEnv(file);
  if (current.contents !== snapshot.contents || current.stat?.dev !== snapshot.stat?.dev
    || current.stat?.ino !== snapshot.stat?.ino
    || current.stat?.mtimeNs !== snapshot.stat?.mtimeNs || current.stat?.ctimeNs !== snapshot.stat?.ctimeNs) {
    throw new Error("Backend .env changed during setup. Rerun setup to use the latest file.");
  }
}

function publishBackendEnv(file, snapshot, rendered) {
  if (snapshot.stat && rendered === snapshot.contents) {
    assertBackendEnvUnchanged(file, snapshot);
    return;
  }

  // The exclusive staging file also serializes setup writers.
  const temp = file + ".setup.tmp";
  let fd;
  let ownsTemp = false;
  try {
    fd = openPrivateTemp(temp);
    ownsTemp = true;
    fs.writeFileSync(fd, rendered);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;

    assertBackendEnvUnchanged(file, snapshot);
    fs.renameSync(temp, file);
    ownsTemp = false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (ownsTemp) fs.unlinkSync(temp);
  }
}

module.exports = { readEnv, renderEnv, renderServiceEnv, renderBackendEnv, publishBackendEnv };
