const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { createHash, randomUUID } = require("node:crypto");
const { spawn, spawnSync } = require("node:child_process");
const { openPrivateTemp, assertPrivateSetupFile, readFileSnapshot, createPrivateDirectory, assertPrivateDirectory } = require("./private-files");
const { isPersonalAccessToken } = require("./supabase-management");
const { closeQuestions } = require("./setup-secrets");

const CLI_PACKAGE = "supabase@3.0.0";
const CLI_ARGS = ["--yes", CLI_PACKAGE];
const SUPABASE_CLI = ["npx", ...CLI_ARGS].join(" ");
const CACHED_SUPABASE_CLI = `npx --no ${CLI_PACKAGE}`;
const TOKEN_DASHBOARD = "https://supabase.com/dashboard/account/tokens";
const LOGIN_TIMEOUT = 5 * 60_000;
const windows = process.platform === "win32";
const uuid = "[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}";

function cliEnvironment(directory) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|USERPROFILE|LOCALAPPDATA|APPDATA|HOME|LANG|LC_ALL|TERM|COLORTERM|NO_PROXY|NODE_EXTRA_CA_CERTS|NODE_USE_SYSTEM_CA|SSL_CERT_FILE|SSL_CERT_DIR)$/i.test(key)));
  for (const [key, value] of Object.entries(process.env)) {
    if (!/^(?:HTTPS?|ALL)_PROXY$/i.test(key)) continue;
    let url;
    try { url = new URL(value); } catch { continue; }
    if (/^https?:$/.test(url.protocol) && url.href === url.origin + "/") env[key] = value;
  }
  return {
    ...env,
    ...(windows ? { TEMP: directory, TMP: directory } : { TMPDIR: directory }),
    npm_config_userconfig: path.join(directory, "user.npmrc"),
    npm_config_globalconfig: path.join(directory, "global.npmrc"),
    npm_config_strict_ssl: "true",
    npm_config_ignore_scripts: "true",
    SUPABASE_HOME: directory,
    SUPABASE_NO_KEYRING: "1",
    SUPABASE_TELEMETRY_DISABLED: "1",
  };
}

function processExists(pid) {
  try { process.kill(pid, 0); } catch (error) { return error.code !== "ESRCH"; }
  return true;
}

function cleanupError(directory, tokenName) {
  const revoke = tokenName ? ` Revoke ${tokenName} at ${TOKEN_DASHBOARD} if it was created.` : "";
  const error = new Error(`Could not remove the isolated CLI directory "${directory}". After its setup and CLI processes have stopped, remove that directory.${revoke}`);
  error.cliCleanupFailed = true;
  return error;
}

function removeDirectory(directory, tokenName) {
  try {
    assertPrivateDirectory(directory);
    fs.rmSync(directory, { recursive: true });
  } catch {
    throw cleanupError(directory, tokenName);
  }
}

function privateFile(file, stat) {
  if (stat.nlink !== 1n || (!windows && (stat.mode & 0o777n) !== 0o600n)) {
    throw new Error("Supabase CLI credential storage is not private.");
  }
  assertPrivateSetupFile(file, stat);
}

function recoverDirectories(base, prefix) {
  const ownedName = new RegExp(`^${prefix}([1-9]\\d{0,9})-(${uuid})$`);
  for (const name of fs.readdirSync(base)) {
    const match = ownedName.exec(name);
    if (!match || processExists(Number(match[1]))) continue;
    const directory = path.join(base, name);
    try { assertPrivateDirectory(directory); } catch {
      throw new Error(`Could not verify the interrupted CLI directory "${directory}". Inspect it before retrying CLI login. Revoke Coreza-${match[2]} at ${TOKEN_DASHBOARD} if it was created.`);
    }
    let marker;
    try { marker = readFileSnapshot(path.join(directory, "login-pid"), privateFile, 12); } catch {
      throw cleanupError(directory, `Coreza-${match[2]}`);
    }
    if (!/^[1-9]\d{0,9}$/.test(marker.contents)) {
      throw new Error(`Could not verify ownership of interrupted CLI login "${directory}". After confirming no login is running, remove that directory and revoke Coreza-${match[2]} at ${TOKEN_DASHBOARD}.`);
    }
    const pid = Number(marker.contents);
    if (processExists(pid) || (!windows && processExists(-pid))) {
      throw cleanupError(directory, `Coreza-${match[2]}`);
    }
    removeDirectory(directory, `Coreza-${match[2]}`);
    console.log(`Cleaned up an interrupted CLI login. Revoke Coreza-${match[2]} at ${TOKEN_DASHBOARD} if it was created.`);
  }
}

function runLogin(directory, tokenName, owner, signal) {
  signal?.throwIfAborted();
  const args = [...CLI_ARGS, "--profile", "supabase", "--workdir", ".", "login", "--no-browser", "--name", tokenName];
  const env = cliEnvironment(directory);
  // The CLI's verification prompt can leave the terminal in raw mode after a forced stop.
  const terminalMode = windows ? undefined : spawnSync("stty", ["-g"], {
    cwd: directory, env, encoding: "utf8", stdio: ["inherit", "pipe", "ignore"], timeout: 2_000,
  });
  if (terminalMode && (terminalMode.status !== 0 || !terminalMode.stdout?.trim())) {
    throw new Error("Could not read the terminal settings for CLI login. Choose manual PAT.");
  }
  const system32 = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32");
  // cmd.exe is required for npx.cmd. Every argument is fixed or generated here.
  const child = spawn(windows ? path.join(system32, "cmd.exe") : "npx", windows
    ? ["/d", "/s", "/c", `"npx ${args.join(" ")}"`]
    : args, {
    cwd: directory, env, stdio: "inherit", detached: !windows,
    windowsVerbatimArguments: windows,
  });
  return new Promise((resolve, reject) => {
    let failure;
    function stop(error) {
      if (failure) return;
      failure = error;
      if (!child.pid) return;
      try {
        if (!windows) process.kill(-child.pid, "SIGKILL");
        else if (spawnSync(path.join(system32, "taskkill.exe"), ["/pid", String(child.pid), "/t", "/f"], {
          env, stdio: "ignore", windowsHide: true, timeout: 5000,
        }).status !== 0 && child.exitCode === null) {
          failure = cleanupError(directory, tokenName);
          child.kill();
        }
      } catch (cause) {
        if (cause.code !== "ESRCH") {
          failure = cleanupError(directory, tokenName);
          child.kill();
        }
      }
    }
    const abort = () => stop(signal.reason);
    const interrupt = () => stop(new Error("Supabase CLI login interrupted."));
    const timer = setTimeout(() => stop(new Error("Supabase CLI login timed out.")), LOGIN_TIMEOUT);
    child.once("error", () => stop(new Error("Could not launch Supabase CLI 3.0.0.")));
    child.once("close", code => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      process.removeListener("SIGINT", interrupt);
      process.removeListener("SIGTERM", interrupt);
      if (terminalMode && spawnSync("stty", [terminalMode.stdout.trim()], {
        cwd: directory, env, stdio: ["inherit", "ignore", "ignore"], timeout: 2_000,
      }).status !== 0) {
        console.warn("Could not restore terminal settings. Run stty sane in the terminal if input is affected.");
      }
      if (failure || code !== 0) reject(failure ?? new Error("Supabase CLI login failed. Check the terminal."));
      else resolve();
    });
    signal?.addEventListener("abort", abort, { once: true });
    process.on("SIGINT", interrupt);
    process.on("SIGTERM", interrupt);
    try {
      if (child.pid) fs.writeFileSync(owner, String(child.pid));
    } catch {
      stop(new Error("Could not record ownership of the Supabase CLI login."));
    }
  });
}

function cliTempBase() {
  const temp = windows ? path.join(os.homedir(), "AppData", "Local") : "/tmp";
  const base = fs.realpathSync(temp);
  if (windows && (base.toLowerCase() !== temp.toLowerCase() || !/^[a-z]:\\/i.test(base))) {
    throw new Error("A local AppData directory without redirects is required. Choose manual PAT.");
  }
  return base;
}

async function withCliHome(run) {
  const directory = path.join(cliTempBase(), `coreza-cli-${randomUUID()}`);
  createPrivateDirectory(directory);
  try {
    return await run(cliEnvironment(directory));
  } finally {
    removeDirectory(directory);
  }
}

async function loginWithSupabaseCli(root, signal, verify, announce) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error("Supabase CLI login needs an interactive terminal. Choose manual PAT or rerun --wizard from a terminal.");
  }
  const base = cliTempBase();
  const checkout = fs.realpathSync(root);
  const prefix = `coreza-supabase-${createHash("sha256").update(checkout).digest("hex").slice(0, 16)}-`;
  recoverDirectories(base, prefix);

  const id = randomUUID();
  const tokenName = `Coreza-${id}`;
  const directory = path.join(base, `${prefix}${process.pid}-${id}`);
  const file = path.join(directory, "access-token");
  let owner;
  let keepDirectory = false;
  try {
    createPrivateDirectory(directory);
    // Keep npm in the private directory even if an ancestor contains a package or .npmrc.
    fs.writeFileSync(path.join(directory, "package.json"), "{}\n", { flag: "wx", mode: 0o600 });
    // Reserve an owner-only token file, including on Windows where Node's mode is ignored.
    fs.closeSync(openPrivateTemp(file));
    privateFile(file, fs.lstatSync(file, { bigint: true }));
    owner = openPrivateTemp(path.join(directory, "login-pid"));
    closeQuestions();
    announce(tokenName);
    console.log(`Open the official Supabase link printed below and paste the verification code into this terminal. Revoke ${tokenName} at ${TOKEN_DASHBOARD} after setup or if login fails.`);
    await runLogin(directory, tokenName, owner, signal);
    signal?.throwIfAborted();
    assertPrivateDirectory(directory);
    const { contents } = readFileSnapshot(file, privateFile, 4096);
    const token = contents.trim();
    if (!isPersonalAccessToken(token)) throw new Error("Supabase CLI did not save a valid PAT. Choose manual PAT to continue.");
    return { token, organizations: await verify(token) };
  } catch (error) {
    keepDirectory = error.cliCleanupFailed === true;
    throw error;
  } finally {
    if (owner !== undefined) fs.closeSync(owner);
    if (!keepDirectory && fs.existsSync(directory)) removeDirectory(directory, tokenName);
  }
}

module.exports = { SUPABASE_CLI, CACHED_SUPABASE_CLI, TOKEN_DASHBOARD, loginWithSupabaseCli, withCliHome };
