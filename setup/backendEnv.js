const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { createRequire } = require("node:module");

const backendRoot = path.resolve(__dirname, "../coreza-backend");
const backendRequire = createRequire(path.join(backendRoot, "package.json"));
const { parse } = backendRequire("dotenv");
const retiredHistoryKeys = [
  "BACKTEST_HISTORY_SINK", "BACKTEST_HISTORY_UNSUPPORTED_FALLBACK",
  "BACKTEST_HISTORY_BATCH_PROFILE", "BACKTEST_HISTORY_ADMISSION",
];
const historyKeys = [
  ...retiredHistoryKeys,
  "BACKTEST_HISTORY_WINDOWS_JOURNAL",
  "BACKTEST_HISTORY_SPOOL_DIR",
  "BACKTEST_HISTORY_SPOOL_ID",
  "BACKTEST_HISTORY_MAX_SPOOL_BYTES",
  "BACKTEST_HISTORY_MAX_RUN_BYTES",
  "BACKTEST_HISTORY_MIN_FREE_BYTES",
  "BACKTEST_HISTORY_MAX_USER_ARCHIVE_BYTES",
  "BACKTEST_HISTORY_ARCHIVE_CLEANUP",
  "BACKTEST_HISTORY_RETENTION_DAYS",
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

  for (const key of historyKeys) {
    const override = process.env[key];
    if (Object.hasOwn(rendered, key) && override !== undefined && override !== rendered[key]) {
      throw new Error(`Process environment conflicts with the backend .env value for ${key}. Resolve it before rerunning setup.`);
    }
  }

  if (rendered.BACKTEST_HISTORY_SPOOL_DIR || rendered.BACKTEST_HISTORY_SPOOL_ID) {
    for (const key of ["SUPABASE_URL", "SUPABASE_PROJECT_ID"]) {
      const oldValue = previous[key]?.replace(/\/$/, "");
      const override = process.env[key]?.replace(/\/$/, "");
      const newValue = rendered[key]?.replace(/\/$/, "");
      if ((oldValue && oldValue !== newValue) || (newValue && override !== undefined && override !== newValue)) {
        throw new Error("Backend project settings conflict with the retained history spool. Verify its original project before rerunning setup.");
      }
    }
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
  if (!sameAssignments(expected, parsed)) {
    throw new Error("An environment file did not round-trip through dotenv. Review its formatting before rerunning setup.");
  }
  if (normalize(contents) === rendered) return contents;
  if (contents.includes("\r\n")) return rendered.replace(/\n/g, "\r\n");
  return rendered;
}

function sameAssignments(expected, actual) {
  return Object.keys(actual).length === Object.keys(expected).length &&
    Object.entries(expected).every(([key, value]) => Object.hasOwn(actual, key) && actual[key] === value);
}

function renderServiceEnv(snapshot, template, updates) {
  const missingDefaults = Object.fromEntries(
    Object.entries(parseEnv(template, windows)).filter(([key]) => !Object.hasOwn(snapshot.values, key)),
  );
  return renderEnv(snapshot.contents || template, { ...missingDefaults, ...updates }, windows);
}

function renderBackendEnv(snapshot, template, updates, removeRetired) {
  let source = snapshot;
  if (removeRetired) {
    const contents = normalize(snapshot.contents).replace(assignment, (line, prefix, name, suffix) =>
      retiredHistoryKeys.includes(envKey(name, windows)) ? prefix + suffix : line);
    const values = parseEnv(contents, windows);
    const expected = { ...snapshot.values };
    for (const key of retiredHistoryKeys) delete expected[key];
    if (!sameAssignments(expected, values)) {
      throw new Error("Could not preserve backend settings when removing retired history keys. Review .env formatting.");
    }
    source = { contents: snapshot.contents.includes("\r\n") ? contents.replace(/\n/g, "\r\n") : contents,
      values };
  }
  const rendered = renderServiceEnv(source, template, updates);
  if (removeRetired && retiredHistoryKeys.some(key => Object.hasOwn(parseEnv(rendered, windows), key))) {
    throw new Error("Could not remove retired history settings from backend .env. Review its formatting.");
  }
  validateHistory(snapshot.contents, snapshot.values, parseEnv(rendered, windows));
  return rendered;
}

function openPrivateTemp(file) {
  if (fs.existsSync(file)) {
    throw new Error("A private setup staging file already exists. If setup was interrupted, remove it after all setup instances have stopped.");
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
  if (result.status !== 0) throw new Error("Could not create a private setup staging file. Check permissions and whether another setup is running.");
  try {
    return fs.openSync(file, "r+");
  } catch (error) {
    fs.unlinkSync(file);
    throw error;
  }
}

function assertEnvUnchanged(file, snapshot) {
  const current = readEnv(file);
  if (current.contents !== snapshot.contents || current.stat?.dev !== snapshot.stat?.dev
    || current.stat?.ino !== snapshot.stat?.ino
    || current.stat?.mtimeNs !== snapshot.stat?.mtimeNs || current.stat?.ctimeNs !== snapshot.stat?.ctimeNs) {
    throw new Error("An environment file changed during setup. Rerun setup to use the latest file.");
  }
}

function publishPrivateEnv(file, snapshot, rendered, { replaceUnchanged = false } = {}) {
  if (!replaceUnchanged && snapshot.stat && rendered === snapshot.contents) {
    assertEnvUnchanged(file, snapshot);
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

    assertEnvUnchanged(file, snapshot);
    fs.renameSync(temp, file);
    ownsTemp = false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (ownsTemp) fs.unlinkSync(temp);
  }
}

module.exports = {
  readEnv, renderEnv, renderServiceEnv, renderBackendEnv, publishBackendEnv: publishPrivateEnv, publishPrivateEnv, validateHistory,
  openPrivateTemp, assertEnvUnchanged, retiredHistoryKeys,
};
