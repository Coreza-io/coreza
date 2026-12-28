const fs = require("node:fs");
const path = require("node:path");
const { openPrivateTemp, assertPrivateSetupFile, assertPrivateDirectory, readFileSnapshot } = require("./private-files");
const { isPersonalAccessToken } = require("./supabase-management");
const { closeQuestions } = require("./setup-secrets");
const { runSetupCli } = require("./setup-child-process");
const { loadPty, runBrowserLogin } = require("./supabase-cli-browser-login");
const { TOKEN_DASHBOARD, withCliHome } = require("./supabase-cli-home");

const CLI_PACKAGE = "supabase@3.0.0";
const windows = process.platform === "win32";
const COMMANDS = {
  version: { label: "version check", timeout: 3 * 60_000 },
  login: { label: "login", timeout: 5 * 60_000 },
  link: { label: "project link", timeout: 3 * 60_000 },
  list: { label: "migration list", timeout: 3 * 60_000 },
  push: { label: "migration push", timeout: 15 * 60_000 },
};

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

function cliArguments(operation, args) {
  const globals = operation === "version" ? [] : ["--profile", "supabase", "--workdir", "."];
  // npm-level consent only: --no changed command routing on Windows with CLI 3.0.0.
  // Supabase mutation approval remains separate from npm package installation.
  return ["--yes", CLI_PACKAGE, ...globals, ...args];
}

async function runSupabaseCommand(root, operation, args, { signal, accessToken, password, stage, onDiagnostic } = {}) {
  signal?.throwIfAborted();
  return withCliHome(root, operation, async home => {
    signal?.throwIfAborted();
    const env = cliEnvironment(home.directory);
    const cwd = stage || operation === "version" ? home.directory : root;
    if (cwd === home.directory) {
      fs.writeFileSync(path.join(cwd, "package.json"), "{}\n", { flag: "wx", mode: 0o600 });
    }
    const stagedVersions = stage?.(cwd);
    const npxArgs = cliArguments(operation, args);
    if (accessToken !== undefined) env.SUPABASE_ACCESS_TOKEN = accessToken;
    if ((operation === "list" || operation === "push") && password !== undefined) env.SUPABASE_DB_PASSWORD = password;
    return runSetupCli(npxArgs, { ...COMMANDS[operation], home, cwd, env, signal, onDiagnostic, stagedVersions });
  });
}

async function loginWithSupabaseCli(root, signal, verify, announce, browser) {
  const pty = browser ? loadPty() : undefined;
  if (!browser && (!process.stdin.isTTY || !process.stdout.isTTY)) {
    throw new Error("Supabase CLI login needs an interactive terminal. Choose manual PAT or rerun --wizard from a terminal.");
  }
  signal?.throwIfAborted();
  return withCliHome(root, "login", async home => {
    const { directory, tokenName } = home;
    fs.writeFileSync(path.join(directory, "package.json"), "{}\n", { flag: "wx", mode: 0o600 });
    const file = path.join(directory, "access-token");
    fs.closeSync(openPrivateTemp(file));
    const privateTokenFile = (name, stat) => {
      if (stat.nlink !== 1n || (!windows && (stat.mode & 0o777n) !== 0o600n)) {
        throw new Error("Supabase CLI credential storage is not private.");
      }
      assertPrivateSetupFile(name, stat);
    };
    privateTokenFile(file, fs.lstatSync(file, { bigint: true }));
    closeQuestions();
    announce(tokenName);
    if (!browser) console.log(`Open the official Supabase link printed below and paste the verification code into this terminal. Revoke ${tokenName} at ${TOKEN_DASHBOARD} after setup or if login fails.`);
    const args = cliArguments("login", ["login", "--no-browser", "--name", tokenName]);
    const options = { ...COMMANDS.login, home, cwd: directory, env: cliEnvironment(directory), signal };
    const status = browser
      ? await runBrowserLogin(pty, args, { ...options, ...browser })
      : await runSetupCli(args, { ...options, interactive: true });
    if (status !== 0) throw new Error(browser ? "Supabase CLI login failed. Retry browser sign-in or choose terminal login." : "Supabase CLI login failed. Check the terminal.");
    assertPrivateDirectory(directory);
    const { contents } = readFileSnapshot(file, privateTokenFile, 4096);
    const token = contents.trim();
    if (!isPersonalAccessToken(token)) throw new Error("Supabase CLI did not save a valid PAT. Choose manual PAT to continue.");
    return { token, organizations: await verify(token) };
  });
}

module.exports = { TOKEN_DASHBOARD, loginWithSupabaseCli, runSupabaseCommand, cliArguments };
