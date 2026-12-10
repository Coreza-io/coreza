#!/usr/bin/env node

const readline = require("readline");
const fs = require("fs");
const path = require("path");
const { execSync, spawn, spawnSync } = require("child_process");
const crypto = require("crypto");
const os = require("os");

// Pin the CLI target/flag contract used by this installer.
const SUPABASE_CLI = "npx --yes supabase@3.0.0";

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
});

function question(query) {
  return new Promise((resolve) => rl.question(query, resolve));
}

function mask(value) {
  if (!value || typeof value !== "string") return "";
  if (value.length <= 8) return "****";
  return `${value.slice(0, Math.min(14, value.length - 4))}****${value.slice(-4)}`;
}

class CorezaSetup {
  constructor() {
    this.config = {};
    this.npmEnv = process.env;
    this.npmRetryCache = undefined;
    this.status = {
      linked: false,
      migrated: false,
      schemaVerified: false,
    };
    this.projectRoot = path.resolve(__dirname, "..");
  }

  async run() {
    console.log("\n🚀 Welcome to Coreza Trading Platform Setup");
    console.log("==========================================\n");

    try {
      await this.checkPrerequisites();
      await this.installDependencies();
      await this.collectSupabaseCredentials();
      await this.generateEncryptionKey();
      await this.setupEnvironmentFiles();
      await this.runSupabaseCli();
      await this.checkAndStartRedis();
      await this.validateSetup();
      await this.showCompletionMessage();
    } catch (error) {
      console.error("\n❌ Setup failed:", error.message);
      process.exitCode = 1;
    } finally {
      this.cleanupNpmCache();
      rl.close();
    }
  }

  async installDependencies() {
    console.log("\n📦 Installing dependencies...");

    const targets = [
      ["frontend", this.projectRoot],
      ["backend", path.join(this.projectRoot, "coreza-backend")],
      [
        "market-stream-service",
        path.join(this.projectRoot, "coreza-backend", "market-stream-service"),
      ],
    ];

    for (const [name, cwd] of targets) {
      console.log(`Installing ${name} dependencies...`);
      const result = await this.runNpmWithCacheRetry("npm install", cwd);
      if (result.code !== 0) {
        const status = result.signal ? `signal ${result.signal}` : `exit code ${result.code}`;
        throw new Error(`Dependency installation failed for ${name} (npm ${status}). See the npm error above.`);
      }
    }
    console.log("✅ Dependencies installed successfully");
  }

  async runNpmWithCacheRetry(command, cwd = this.projectRoot) {
    let result = await this.runNpmCommand(command, cwd, this.npmEnv);
    if (!this.npmRetryCache && result.code !== 0 && result.cacheFileMissing) {
      console.warn("npm could not read a cached package. Retrying with a fresh temporary cache...");
      this.npmRetryCache = fs.mkdtempSync(path.join(os.tmpdir(), "coreza-npm-cache-"));
      this.npmEnv = { ...process.env };
      for (const key of Object.keys(this.npmEnv)) {
        if (key.toLowerCase() === "npm_config_cache") delete this.npmEnv[key];
      }
      this.npmEnv.npm_config_cache = this.npmRetryCache;
      result = await this.runNpmCommand(command, cwd, this.npmEnv);
    }
    return result;
  }

  cleanupNpmCache() {
    if (!this.npmRetryCache) return;
    try {
      fs.rmSync(this.npmRetryCache, { recursive: true, force: true });
    } catch (error) {
      console.warn(`Could not remove temporary npm cache at ${this.npmRetryCache}: ${error.message}`);
    }
    this.npmRetryCache = undefined;
    this.npmEnv = process.env;
  }

  runNpmCommand(command, cwd, env) {
    return new Promise((resolve, reject) => {
      const npm = spawn(command, {
        cwd,
        env,
        shell: true,
        stdio: ["inherit", "inherit", "pipe"],
      });

      let stderrTail = "";
      npm.stderr.setEncoding("utf8");
      npm.stderr.on("data", (chunk) => {
        process.stderr.write(chunk);
        stderrTail = (stderrTail + chunk).slice(-16384);
      });
      npm.once("error", reject);
      npm.once("close", (code, signal) => {
        const cacheFileMissing =
          /npm (?:error|ERR!) code ENOENT\b/i.test(stderrTail) &&
          /npm (?:error|ERR!) (?:path|enoent) [^\r\n]*[\\/]_cacache[\\/]/i.test(stderrTail);
        resolve({ code, signal, cacheFileMissing });
      });
    });
  }

  async checkPrerequisites() {
    console.log("🔍 Checking prerequisites...");

    const nodeVersion = process.version;
    const majorVersion = parseInt(nodeVersion.slice(1).split(".")[0]);
    if (majorVersion < 18) {
      throw new Error("Node.js 18 or higher is required");
    }

    const backendPath = path.join(this.projectRoot, "coreza-backend");
    if (!fs.existsSync(backendPath)) {
      throw new Error(
        "Missing ./coreza-backend directory. Clone https://github.com/Coreza-io/coreza-backend into ./coreza-backend and rerun setup.",
      );
    }

    const result = await this.runNpmWithCacheRetry(`${SUPABASE_CLI} --version`);
    if (result.code !== 0) {
      throw new Error("Supabase CLI 3.0.0 is unavailable. See the npm error above and check npm/network access.");
    }

    console.log("✅ Prerequisites check passed");
  }

  parseEnvFile(filePath) {
    if (!fs.existsSync(filePath)) return {};
    const env = {};
    const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const equalsIndex = trimmed.indexOf("=");
      if (equalsIndex === -1) continue;
      const key = trimmed.slice(0, equalsIndex).trim();
      let value = trimmed.slice(equalsIndex + 1).trim();
      if (value.startsWith('"') && value.endsWith('"')) {
        value = value.slice(1, -1);
      }
      env[key] = value;
    }
    return env;
  }

  loadExistingCredentials() {
    if (this.loadedExistingCredentials) return;

    const { readEnv } = require("./backendEnv");
    const { values: frontendEnv } = readEnv(path.join(this.projectRoot, ".env"), false);
    this.backendEnvSnapshot = readEnv(
      path.join(this.projectRoot, "coreza-backend", ".env"),
    );
    const backendEnv = this.backendEnvSnapshot.values;
    const setupLocal = this.parseEnvFile(
      path.join(this.projectRoot, ".env.setup.local"),
    );

    const pick = (...candidates) =>
      candidates.find((c) => typeof c === "string" && c.trim().length > 0);

    this.config.supabaseUrl = pick(
      backendEnv.SUPABASE_URL,
      frontendEnv.VITE_SUPABASE_URL,
      process.env.SUPABASE_URL,
    );
    this.config.supabasePublishableKey = pick(
      backendEnv.SUPABASE_PUBLISHABLE_KEY,
      frontendEnv.VITE_SUPABASE_PUBLISHABLE_KEY,
      process.env.SUPABASE_PUBLISHABLE_KEY,
    );
    this.config.supabaseSecretKey = pick(
      backendEnv.SUPABASE_SECRET_KEY,
      process.env.SUPABASE_SECRET_KEY,
    );
    this.config.supabaseAccessToken = pick(
      setupLocal.SUPABASE_ACCESS_TOKEN,
      process.env.SUPABASE_ACCESS_TOKEN,
    );
    this.config.supabaseDbPassword = pick(
      setupLocal.SUPABASE_DB_PASSWORD,
      process.env.SUPABASE_DB_PASSWORD,
    );
    this.config.projectId = pick(
      setupLocal.SUPABASE_PROJECT_ID,
      backendEnv.SUPABASE_PROJECT_ID,
      frontendEnv.VITE_SUPABASE_PROJECT_ID,
      process.env.SUPABASE_PROJECT_ID,
    );
    this.config.encryptionKey = pick(
      backendEnv.COREZA_ENCRYPTION_KEY,
      process.env.COREZA_ENCRYPTION_KEY,
    );

    this.loadedExistingCredentials = true;
  }

  async collectSupabaseCredentials() {
    console.log("\n🔑 Supabase Configuration");
    console.log("Provide your Supabase project credentials.");
    console.log(
      "Note: Do not paste anon, service_role, publishable, or secret keys as SUPABASE_ACCESS_TOKEN.",
    );
    console.log(
      "      The access token must start with sbp_ and is created from Supabase Account → Access Tokens.\n",
    );

    this.loadExistingCredentials();

    // 1. Project ID (also accept a full project URL for compatibility)
    const existingProject = this.config.supabaseUrl || this.config.projectId;
    const projectInput = existingProject
      ? existingProject.trim()
      : (await question("Supabase Project ID: ")).trim();
    const urlMatch = projectInput.match(
      /^https:\/\/([a-z0-9]+)\.supabase\.co\/?$/,
    );
    const projectId = urlMatch ? urlMatch[1] : projectInput;
    if (!/^[a-z0-9]{20}$/.test(projectId)) {
      throw new Error(
        "Invalid Supabase Project ID. Enter the 20-character project ref or https://<project-ref>.supabase.co",
      );
    }
    this.config.projectId = projectId;
    this.config.supabaseUrl = `https://${projectId}.supabase.co`;
    console.log(`✅ Project ID: ${this.config.projectId}`);
    console.log(`✅ Project URL: ${this.config.supabaseUrl}`);

    // 2. Publishable key
    if (this.config.supabasePublishableKey) {
      console.log(
        `Using existing Publishable Key: ${mask(this.config.supabasePublishableKey)}`,
      );
    } else {
      this.config.supabasePublishableKey = (
        await question("Supabase Publishable Key (sb_publishable_...): ")
      ).trim();
    }
    if (!this.config.supabasePublishableKey.startsWith("sb_publishable_")) {
      throw new Error(
        "Invalid publishable key. Expected key starting with sb_publishable_.",
      );
    }

    // 3. Secret key
    if (this.config.supabaseSecretKey) {
      console.log("Using existing Secret Key: ********");
    } else {
      this.config.supabaseSecretKey = (
        await question("Supabase Secret Key [backend only]: ")
      ).trim();
    }
    if (!this.config.supabaseSecretKey?.trim()) {
      throw new Error("Missing Supabase secret key.");
    }
    console.warn(
      "⚠️  SUPABASE_SECRET_KEY is backend-only. Never expose it in frontend files.",
    );

    // 4. Access token
    if (this.config.supabaseAccessToken) {
      console.log("Using existing Access Token: ********");
    } else {
      this.config.supabaseAccessToken = (
        await question("Supabase Access Token (sbp_...) [CLI setup only]: ")
      ).trim();
    }
    if (!this.config.supabaseAccessToken.startsWith("sbp_")) {
      throw new Error(
        "Invalid Supabase access token. Expected personal access token starting with sbp_.\n" +
          "Do not use publishable, secret, anon, or service-role keys here.",
      );
    }

    // 5. DB password
    if (this.config.supabaseDbPassword) {
      console.log("Using existing Supabase DB password: ********");
    } else {
      this.config.supabaseDbPassword = (
        await question(
          "Supabase DB Password (postgres role) [used for db push]: ",
        )
      ).trim();
    }
    if (!this.config.supabaseDbPassword) {
      throw new Error(
        "Missing SUPABASE_DB_PASSWORD. This is required for non-interactive db push.",
      );
    }
  }

  async generateEncryptionKey() {
    console.log("\n🔐 Setting up encryption key...");
    if (this.config.encryptionKey) {
      console.log("✅ Using existing encryption key from environment files.");
      return;
    }
    this.config.encryptionKey = crypto.randomBytes(32).toString("base64");
    console.log("✅ Encryption key generated");
  }

  async setupEnvironmentFiles() {
    console.log("\n📝 Setting up environment files...");

    const frontendTemplate = `# === React App Config ===
# Format: http://host:port or https://host; backend HTTP base URL.
VITE_BACKEND_URL=http://localhost:8000
# Format: https://<project-ref>.supabase.co; your public Supabase project URL.
VITE_SUPABASE_URL=
# Format: Supabase project reference from its URL/dashboard; public project identifier.
VITE_SUPABASE_PROJECT_ID=
# Format: sb_publishable_... (or a legacy anon JWT); public key only, never a secret/service_role key.
VITE_SUPABASE_PUBLISHABLE_KEY=
# Format: ws://host:port or wss://host; backend WebSocket URL.
VITE_WS_URL=ws://localhost:8081
# Format: positive integer in milliseconds (600000 = 10 minutes); legacy setting, current frontend does not read it.
VITE_INACTIVITY_TIMEOUT=600000
`;

    const { readEnv, renderEnv, renderServiceEnv, renderBackendEnv, publishBackendEnv, validateHistory } = require("./backendEnv");
    const { provisionHistory } = require("./historyProvisioning");
    const frontendFile = path.join(this.projectRoot, ".env");
    const { contents: existingFrontendEnv } = readEnv(frontendFile, false);
    const frontendEnv = renderEnv(existingFrontendEnv || frontendTemplate, {
      VITE_SUPABASE_URL: this.config.supabaseUrl,
      VITE_SUPABASE_PROJECT_ID: this.config.projectId,
      VITE_SUPABASE_PUBLISHABLE_KEY: this.config.supabasePublishableKey,
    }, false);

    const backendRoot = path.join(this.projectRoot, "coreza-backend");
    const backendEnvFile = path.join(backendRoot, ".env");
    const snapshot = this.backendEnvSnapshot ?? readEnv(backendEnvFile);
    const backendUpdates = {
      SUPABASE_URL: this.config.supabaseUrl,
      SUPABASE_PROJECT_ID: this.config.projectId,
      SUPABASE_PUBLISHABLE_KEY: this.config.supabasePublishableKey,
      SUPABASE_SECRET_KEY: this.config.supabaseSecretKey,
      COREZA_ENCRYPTION_KEY: this.config.encryptionKey,
    };
    // Retain installations using the legacy shared Redis URL.
    for (const key of ["REDIS_QUEUE_URL", "REDIS_CACHE_URL"]) {
      if (!snapshot.values[key] && snapshot.values.REDIS_URL) {
        backendUpdates[key] = snapshot.values.REDIS_URL;
      }
    }
    validateHistory(snapshot.contents, snapshot.values, { ...snapshot.values, ...backendUpdates });
    const history = await provisionHistory(backendRoot, snapshot.values, this.config.projectId, question, process.stdin.isTTY);
    const backendTemplate = fs.readFileSync(path.join(backendRoot, ".env.example"), "utf8");
    const backendEnv = renderBackendEnv(snapshot, backendTemplate, { ...backendUpdates, ...history?.history }, Boolean(history));

    const streamRoot = path.join(backendRoot, "market-stream-service");
    const streamFile = path.join(streamRoot, ".env");
    const streamSnapshot = readEnv(streamFile);
    const streamUpdates = {
      SUPABASE_URL: this.config.supabaseUrl,
      SUPABASE_SECRET_KEY: this.config.supabaseSecretKey,
      COREZA_ENCRYPTION_KEY: this.config.encryptionKey,
    };
    for (const key of ["REDIS_QUEUE_URL", "REDIS_CACHE_URL"]) {
      if (!streamSnapshot.values[key] && streamSnapshot.values.REDIS_URL) {
        streamUpdates[key] = streamSnapshot.values.REDIS_URL;
      }
    }
    const streamEnv = renderServiceEnv(
      streamSnapshot,
      fs.readFileSync(path.join(streamRoot, ".env.example"), "utf8"),
      streamUpdates,
    );

    const setupLocalEnv = `# Setup/CI-only — never commit
# Used by Supabase CLI for non-interactive login, link, and db push.
# Format: your Supabase project reference from its URL/dashboard; required, no default.
SUPABASE_PROJECT_ID=${this.config.projectId}
# Format: sbp_... personal access token; setup/CLI only, not a project API key.
SUPABASE_ACCESS_TOKEN=${this.config.supabaseAccessToken}
# Format: the project postgres role password; required for CLI database changes, no default.
SUPABASE_DB_PASSWORD=${this.config.supabaseDbPassword}
`;

    publishBackendEnv(backendEnvFile, snapshot, backendEnv);
    history?.complete();
    this.status.historyProvisioned = Boolean(history);
    if (frontendEnv !== existingFrontendEnv) fs.writeFileSync(frontendFile, frontendEnv);
    if (streamEnv !== streamSnapshot.contents) fs.writeFileSync(streamFile, streamEnv);
    fs.writeFileSync(
      path.join(this.projectRoot, ".env.setup.local"),
      setupLocalEnv,
    );

    this.ensureGitignoreEntry(".env.setup.local");

    console.log("✅ Environment files created (secrets redacted in logs)");
  }

  ensureGitignoreEntry(entry) {
    const gitignorePath = path.join(this.projectRoot, ".gitignore");
    let contents = "";
    if (fs.existsSync(gitignorePath)) {
      contents = fs.readFileSync(gitignorePath, "utf8");
    }
    const lines = contents.split(/\r?\n/).map((l) => l.trim());
    if (lines.includes(entry)) return;
    const updated =
      (contents.endsWith("\n") || contents.length === 0
        ? contents
        : contents + "\n") + `${entry}\n`;
    fs.writeFileSync(gitignorePath, updated);
  }

  supabaseEnv() {
    return {
      ...this.npmEnv,
      SUPABASE_ACCESS_TOKEN: this.config.supabaseAccessToken,
      SUPABASE_DB_PASSWORD: this.config.supabaseDbPassword,
    };
  }

  runOrThrow(label, command, friendlyError, cwd = this.projectRoot) {
    console.log(`\n▶  ${label}`);
    const result = spawnSync(command, {
      shell: true,
      cwd,
      env: this.supabaseEnv(),
      stdio: "inherit",
    });
    if (result.status !== 0) {
      console.error(`\n❌ ${friendlyError}`);
      throw new Error(`${label} failed`);
    }
  }

  async inspectDatabase() {
    const query = fs.readFileSync(path.join(this.projectRoot, "setup", "database-contract.sql"), "utf8");
    const response = await fetch(
      `https://api.supabase.com/v1/projects/${this.config.projectId}/database/query/read-only`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.config.supabaseAccessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ query }),
        signal: AbortSignal.timeout(30000),
      },
    );
    if (!response.ok) {
      throw new Error(`Database preflight failed (HTTP ${response.status}). Check project access; no schema changes were attempted by this check.`);
    }
    const rows = await response.json();
    const state = Array.isArray(rows) ? rows[0] : undefined;
    if (!state || !Number.isInteger(state.public_objects) || typeof state.history_present !== "boolean" || !Array.isArray(state.missing) || !Array.isArray(state.archive_missing)) {
      throw new Error("Unrecognized database preflight response; refusing schema changes.");
    }
    return state;
  }

  verifyDatabaseContract(state) {
    if (state.missing.length) {
      throw new Error(`Database schema is not current: ${state.missing.join(", ")}. Follow docs/SETUP.md for an existing-project upgrade. Migration history was not repaired or rewritten.`);
    }
    if ((this.status.historyProvisioned || this.status.migrated) && state.archive_missing.length) {
      throw new Error(`Database history archive contract is missing: ${state.archive_missing.join(", ")}. See docs/SETUP.md for the explicit archive upgrade.`);
    }
    this.status.schemaVerified = true;
    console.log("✅ Current database contract verified");
  }

  async runSupabaseCli() {
    console.log("\n🏗️  Configuring Supabase...");
    const template = fs.readFileSync(path.join(this.projectRoot, "supabase", "config.template.toml"), "utf8");
    const config = template.replace(/\{\{PROJECT_ID\}\}/g, this.config.projectId);
    fs.writeFileSync(path.join(this.projectRoot, "supabase", "config.toml"), config);
    this.runOrThrow(
      "Link Supabase project",
      `${SUPABASE_CLI} link --project-ref ${this.config.projectId}`,
      "Supabase project linking failed. Check project ref, access token and database password.",
    );
    this.status.linked = true;

    const state = await this.inspectDatabase();
    if (state.public_objects > 0 || state.history_present) {
      this.verifyDatabaseContract(state);
      console.log("Existing project: schema and migration history left unchanged. See docs/SETUP.md for upgrades.");
      return;
    }

    // Only an empty project receives the bootstrap and the current archive contract.
    // Existing projects are checked without replaying their migrations.
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "coreza-setup-"));
    try {
      const stagedSupabase = path.join(workDir, "supabase");
      const migrationsDir = path.join(stagedSupabase, "migrations");
      fs.mkdirSync(migrationsDir, { recursive: true });
      fs.writeFileSync(path.join(stagedSupabase, "config.toml"), config);
      fs.copyFileSync(
        path.join(this.projectRoot, "setup", "database-schema.sql"),
        path.join(migrationsDir, "00000000000000_coreza_initial_schema.sql"),
      );
      const archiveMigration = "20261209090000_backtest_history_archive.sql";
      fs.copyFileSync(
        path.join(this.projectRoot, "supabase", "migrations", archiveMigration),
        path.join(migrationsDir, archiveMigration),
      );
      const beforePush = await this.inspectDatabase();
      if (beforePush.public_objects > 0 || beforePush.history_present) {
        throw new Error("Project changed during setup; refusing to apply the fresh-install schema. Rerun setup to inspect the existing project.");
      }
      this.runOrThrow(
        "Apply current fresh-install schema",
        `${SUPABASE_CLI} db push --remote=${this.config.projectId} --yes --skip-vault`,
        "Fresh schema application failed. Inspect the error and docs/SETUP.md; setup will not repair migration history or retry DDL automatically.",
        workDir,
      );
      this.status.migrated = true;
      this.verifyDatabaseContract(await this.inspectDatabase());
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }

  async validateSetup() {
    console.log("\n🔍 Validating setup...");
    const errors = [];
    const warnings = [];

    const requiredFiles = [
      { path: ".env", description: "Frontend environment file" },
      { path: "coreza-backend/.env", description: "Backend environment file" },
      { path: "supabase/config.toml", description: "Supabase configuration" },
      { path: "setup/database-schema.sql", description: "Database schema" },
      { path: "setup/database-contract.sql", description: "Database contract" },
    ];

    for (const file of requiredFiles) {
      const fullPath = path.join(this.projectRoot, file.path);
      if (!fs.existsSync(fullPath)) {
        errors.push(`Missing ${file.description}: ${file.path}`);
      }
    }

    const { readEnv } = require("./backendEnv");
    const frontendFile = path.join(this.projectRoot, ".env");
    if (fs.existsSync(frontendFile)) {
      const { values } = readEnv(frontendFile, false);
      for (const v of [
        "VITE_SUPABASE_URL",
        "VITE_SUPABASE_PROJECT_ID",
        "VITE_SUPABASE_PUBLISHABLE_KEY",
      ]) {
        if (!Object.hasOwn(values, v)) errors.push(`Missing frontend var: ${v}`);
      }
    }

    const backendEnvFile = path.join(this.projectRoot, "coreza-backend", ".env");
    if (fs.existsSync(backendEnvFile)) {
      const { values } = readEnv(backendEnvFile);
      for (const v of [
        "SUPABASE_URL",
        "SUPABASE_PROJECT_ID",
        "SUPABASE_PUBLISHABLE_KEY",
        "SUPABASE_SECRET_KEY",
        "COREZA_ENCRYPTION_KEY",
      ]) {
        if (!Object.hasOwn(values, v)) errors.push(`Missing backend var: ${v}`);
      }
    }

    if (this.status.historyProvisioned) {
      const { validateConfiguredHistory } = require("./historyProvisioning");
      validateConfiguredHistory(path.dirname(backendEnvFile), readEnv(backendEnvFile).values, false);
    }

    if (!this.status.schemaVerified) {
      errors.push("Current database contract has not been verified");
    }

    if (errors.length > 0) {
      console.log("\n❌ Setup validation failed:");
      errors.forEach((e) => console.log(`  • ${e}`));
      throw new Error("Setup validation failed");
    }
    if (warnings.length > 0) {
      console.log("\n⚠️  Setup warnings:");
      warnings.forEach((w) => console.log(`  • ${w}`));
    }
    console.log("\n✅ Setup validation passed");
  }

  async showCompletionMessage() {
    console.log("\n🎉 Coreza Trading Platform Setup Complete!");
    console.log("=========================================");
    console.log("\n📋 Setup Summary:");
    console.log("  ✅ Dependencies installed");
    console.log("  ✅ Environment files configured");
    if (this.status.linked) console.log("  ✅ Supabase project linked");
    if (this.status.migrated) console.log("  ✅ Fresh database schema applied");
    if (this.status.schemaVerified) console.log("  ✅ Current database schema verified");

    console.log("\n🚀 Next Steps:");
    console.log("1. Start the frontend: npm run dev");
    console.log("2. Start the backend: cd coreza-backend && npm run dev");
    console.log(
      "3. Start market-stream-service: cd coreza-backend/market-stream-service && npm run dev",
    );
    console.log("4. Open http://localhost:5173 to access the platform");

    console.log("\n🔐 Security Notes:");
    console.log(
      "• .env.setup.local contains your access token + DB password — keep it private (gitignored).",
    );
    console.log(
      "• SUPABASE_SECRET_KEY is in coreza-backend/.env only — never expose to frontend.",
    );
    console.log(
      "• If a secret was pasted into logs/chat, rotate it from the Supabase dashboard.",
    );
  }

  async checkAndStartRedis() {
    console.log("\n🟥 Checking for Redis...");
    const check = spawnSync("redis-server", ["--version"], {
      shell: true,
      encoding: "utf8",
    });

    if (check.status === 0 && /Redis/i.test(check.stdout)) {
      console.log("✅ Redis is installed.");
      try {
        this.startRedisInstances("redis-server");
        return;
      } catch {
        console.log(
          "⚠️ Failed to start Redis automatically. Please start manually on port 6379.",
        );
        return;
      }
    }

    console.log("⚠️ Redis is not installed on this system.");
    if (os.platform() === "win32") {
      console.log("👉 Windows: https://github.com/tporadowski/redis/releases");
    } else if (os.platform() === "linux") {
      console.log("👉 Linux (Debian/Ubuntu): sudo apt install redis-server -y");
    } else if (os.platform() === "darwin") {
      console.log("👉 macOS: brew install redis");
    }
  }

  startRedisInstances(binaryPath) {
    console.log("🚀 Starting Redis in background...");
    this.startRedis(binaryPath, 6379);
    console.log("✅ Redis started on port 6379");
  }

  startRedis(binaryPath, port) {
    const { spawn } = require("child_process");
    const redis = spawn(binaryPath, ["--port", String(port)], {
      detached: true,
      stdio: "ignore",
      shell: true,
    });
    redis.unref();
    console.log(`✅ Redis server started on port ${port} (detached)`);
  }
}

if (require.main === module) {
  const setup = new CorezaSetup();
  setup.run();
}

module.exports = CorezaSetup;
