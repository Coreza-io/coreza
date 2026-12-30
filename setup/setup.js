#!/usr/bin/env node

const fs = require("fs");
const path = require("path");
const { spawn, spawnSync } = require("child_process");
const crypto = require("crypto");
const os = require("os");
const { brokerOrigin, startLocalBroker, connectSupabase, createOAuthAuth, validateBundle, assertGrant } = require("./supabase-oauth");
const { readProvisioning, provisionSupabase, waitUntilReady } = require("./supabase-provisioning");
const { createRuntimeVerifier } = require("./supabase-runtime-validation");
const {
  bootstrapManifest, baselinePath, baselineVersion, legacyVersions, hasBootstrap,
  protectedHistoryVersion, retirementVersion, queuedLiveGraphVersion,
  backtestHistoryRetirementVersion, livePostgresPackRetirementVersion,
} = require("./bootstrap-manifest");
const { question, closeQuestions, environmentWithoutSupabaseSetupSecrets } = require("./setup-secrets");
const { createSupabaseManagement, isPersonalAccessToken, projectRef } = require("./supabase-management");
const { acquireSetupLock, readSetupState, writeSetupState, contractDigest, runtimeBinding, validateRuntimeEnvs, validateStartup, requiresArchiveContract, readFrontendOverrides } = require("./setup-state");
const { TOKEN_DASHBOARD, loginWithSupabaseCli, runSupabaseCommand } = require("./supabase-cli-auth");
const { readFileSnapshot } = require("./private-files");
const { validMasterKey, verifyCredentialKey } = require("./supabase-encryption-verification");

class CorezaSetup {
  constructor(options = {}) {
    this.options = options;
    this.config = {};
    this.npmEnv = environmentWithoutSupabaseSetupSecrets(process.env);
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

    let releaseLock;
    let keepLock = false;
    let outcome;
    try {
      const retain = process.env.COREZA_SETUP_RETAIN_SUPABASE_CREDENTIALS;
      if (retain !== undefined && retain !== "true" && retain !== "false") {
        throw new Error("Set COREZA_SETUP_RETAIN_SUPABASE_CREDENTIALS to true or false.");
      }
      this.retainCredentials = retain !== "false";
      releaseLock = acquireSetupLock(this.projectRoot);
      if (this.options.wizard) {
        this.ui = await require("./setup-ui").startSetupUi();
      }
      releaseLock.markPhase("work");
      this.ui?.progress(1, "Checking prerequisites…", 0);
      await this.checkPrerequisites();
      this.ui?.signal.throwIfAborted();
      this.ui?.progress(1, "Prerequisites checked.", 1);
      await this.installDependencies();
      this.ui?.signal.throwIfAborted();
      if (!this.options.replaceToken && !this.options.replacePassword) {
        await require("./redis-stage").configureRedisStage(this);
        this.ui?.signal.throwIfAborted();
      }
      this.ui?.progress(2, "Preparing Supabase authentication…");
      this.installation = readSetupState(this.projectRoot);
      this.provisioning = readProvisioning(this.projectRoot);
      await this.configureSupabase();
      this.ui?.signal.throwIfAborted();
      // Configuration/authentication has returned and its child commands stopped.
      // The next checks only read Supabase and local configuration.
      if (!this.oauth && !this.localBroker) releaseLock.markPhase("quiescent");
      this.ui?.progress(4, "Verifying the selected database and API keys…");
      const initialState = await this.inspectDatabase();
      if (this.provisioning.state?.project && !this.provisioning.state.adopted && !this.installation.state &&
          (initialState.public_objects > 0 || initialState.history_present) &&
          !hasBootstrap(initialState.versions)) {
        throw new Error("The newly provisioned project is no longer empty and has no Coreza bootstrap record. Review the database before continuing.");
      }
      const verifier = createRuntimeVerifier(this.config.projectId, this.config.supabasePublishableKey, this.config.supabaseSecretKey);
      await verifier.verifyKeys();
      await this.verifyProjectEncryption(this.config.projectId, initialState);
      releaseLock.markPhase("work");
      const environment = await this.prepareEnvironmentFiles(!this.installation.state && initialState.public_objects === 0 &&
        initialState.history_present === false && initialState.versions.length === 0);
      const { assertEnvUnchanged, parseEnv, publishPrivateEnv } = require("./backendEnv");
      const values = new Map(environment.files.map(([file, snapshot, contents]) => {
        assertEnvUnchanged(file, snapshot);
        const relative = path.relative(this.projectRoot, file).split(path.sep).join("/");
        return [relative, parseEnv(contents, relative !== ".env" && process.platform === "win32")];
      }));
      validateRuntimeEnvs(this.projectRoot, file => values.get(file));
      this.ui?.signal.throwIfAborted();
      this.ui?.progress(4, "Verifying the database login and checking migrations…");
      const versions = await this.runSupabaseCli(initialState, environment.requiresArchiveContract);
      await this.acknowledgeOAuth();
      this.ui?.signal.throwIfAborted();
      this.ui?.progress(4, "Checking schema and publishing local configuration…");
      await verifier.verifyContractAccess(versions);
      await this.verifyProjectEncryption(this.config.projectId, undefined, false);
      delete this.config.supabaseAccessToken;
      this.ui?.signal.throwIfAborted();
      for (const [file, snapshot] of environment.files) assertEnvUnchanged(file, snapshot);
      this.recordPhase("publishing");
      for (const [file, snapshot, contents] of environment.files) publishPrivateEnv(file, snapshot, contents);
      environment.completeHistory();
      await this.validateSetup();
      this.ui?.signal.throwIfAborted();
      this.recordPhase("complete", runtimeBinding(this.projectRoot));
      this.ui?.progress(5, "Supabase configuration verified. Finishing setup…");
      await this.showCompletionMessage();
      outcome = { success: true, message: `Supabase project ${this.config.projectId} is ready.` };
    } catch (error) {
      const message = this.ui?.signal.aborted && !error.cliCleanupFailed ? this.ui.signal.reason.message : error.message;
      const ref = this.config.projectId;
      keepLock = error.cliTreeUnconfirmed === true;
      const recovery = keepLock ? " The setup lock was kept. Confirm the recorded processes have stopped before clearing it." : "";
      const migration = error.migrationInterrupted ? " Bootstrap intent is saved. Inspect the schema and migration ledger before retrying." : "";
      const target = ref ? ` Supabase project ${ref}.` : "";
      outcome = { success: false, message: message + migration + recovery + target };
      console.error("\n❌ Setup failed:", outcome.message);
      process.exitCode = 1;
    } finally {
      await this.oauthHandoff?.cancel().catch(() => {});
      try { await this.localBroker?.stop(); } catch {
        keepLock = true;
        process.exitCode = 1;
        const message = "Could not stop the local OAuth broker. Close setup and check port 8787 before retrying.";
        console.error(message);
        outcome = { success: false, message };
      }
      this.oauth = undefined;
      this.cleanupNpmCache();
      delete this.config.supabaseAccessToken;
      delete this.config.supabaseDbPassword;
      delete this.config.encryptionKey;
      this.invalidEncryptionKeySources = undefined;
      this.setupLocalSnapshot = undefined;
      this.frontendEnvSnapshot = undefined;
      this.backendEnvSnapshot = undefined;
      this.streamEnvSnapshot = undefined;
      this.redisUpdates = undefined;
      this.redisSnapshots = undefined;
      this.loadedExistingCredentials = false;
      closeQuestions();
      try {
        if (!keepLock && releaseLock) {
          releaseLock.markPhase("quiescent");
          releaseLock();
        }
      } catch {
        process.exitCode = 1;
        const message = "Could not release the setup lock. Verify setup has stopped before removing .coreza-setup.lock.";
        console.error(message);
        outcome = { success: false, message };
      }
      // Launch only after verified publication, credential cleanup and lock release.
      // A launcher failure does not undo a successful database installation.
      if (outcome?.success && !this.ui && !this.options.noStart && !this.options.replaceToken && !this.options.replacePassword) {
        try { await this.checkAndStartRedis(); }
        catch (error) { console.error(error.message); process.exitCode = 1; }
      }
      if (outcome?.success && this.ui && !this.options.noStart && !this.ui.signal.aborted) {
        try {
          this.ui.progress(5, "Preparing Coreza services…");
          const started = await require("./launch-services").launchServices(this.projectRoot, {
            signal: this.ui.signal, progress: message => this.ui.progress(5, message),
          });
          outcome.message += ` All three services passed startup checks. Frontend browser launch requested at http://localhost:${started.frontendPort}.`;
        } catch (error) {
          outcome.message += ` Automatic launch incomplete: ${error.message} Setup remains installed. See the terminal for manual startup instructions.`;
          outcome.launchFailed = true;
          console.warn(outcome.message);
        }
      }
      if (this.ui) await this.ui.finish(outcome?.message ?? "Setup stopped.", outcome?.success, Boolean(outcome?.success && !outcome.launchFailed));
    }
  }

  async checkAndStartRedis(options) {
    return require("./managed-redis").checkAndStartRedis.call(this, options);
  }

  async startRedisInstances(endpoints, options) {
    return require("./managed-redis").startRedisInstances.call(this, endpoints, options);
  }

  async startRedis(endpoint, signal) {
    return require("./managed-redis").startRedis.call(this, endpoint, signal);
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

    for (const [index, [name, cwd]] of targets.entries()) {
      this.ui?.signal.throwIfAborted();
      this.ui?.progress(1, `Installing ${name} dependencies…`, index + 1);
      console.log(`Installing ${name} dependencies...`);
      let result = await this.runNpmWithCacheRetry("npm install", cwd);
      if (process.platform === "win32" && result.code !== 0 && result.permissionError && !result.signal) {
        console.warn(`npm encountered a Windows file access error for ${name}. Retrying once; close any running Coreza services or programs holding dependency files.`);
        this.ui?.progress(1, `Retrying ${name} dependencies after a Windows file access error…`, index + 1);
        this.ui?.signal.throwIfAborted();
        await new Promise(resolve => setTimeout(resolve, 1000));
        this.ui?.signal.throwIfAborted();
        result = await this.runNpmWithCacheRetry("npm install", cwd);
      }
      if (result.code === 0 && result.cleanupPermissionWarning) {
        console.warn(`npm installed ${name} successfully but Windows could not remove some old dependency files. Close running services before reinstalling if this recurs.`);
      }
      if (result.code !== 0) {
        const status = result.signal ? `signal ${result.signal}` : `exit code ${result.code}`;
        const hint = result.permissionError ? " Close running Coreza services and any programs holding dependency files, then retry. Check filesystem permissions if it persists." : "";
        throw new Error(`Dependency installation failed for ${name} (npm ${status}).${hint} See the npm error above.`);
      }
      this.ui?.progress(1, `${name} dependencies installed.`, index + 2);
      this.ui?.signal.throwIfAborted();
    }
    console.log("✅ Dependencies installed successfully");
  }

  async prepareBrowserLoginBridge() {
    const { loadPty } = require("./supabase-cli-browser-login");
    try { loadPty(); return; } catch { /* optional dependency not installed */ }
    this.ui.signal.throwIfAborted();
    this.ui.progress(2, "Preparing the optional interactive Supabase login bridge…");
    // Install only after the user chooses and approves browser login. Native
    // install scripts need ordinary OS/build variables, not Coreza credentials.
    const env = Object.fromEntries(Object.entries(this.npmEnv).filter(([key]) =>
      /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|USERPROFILE|LOCALAPPDATA|APPDATA|HOME|TEMP|TMP|TMPDIR|LANG|LC_ALL|TERM|PROGRAMFILES(?:\(X86\))?|PROGRAMDATA|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS|CC|CXX|MAKE|PYTHON|NODE_EXTRA_CA_CERTS|NODE_USE_SYSTEM_CA|SSL_CERT_FILE|SSL_CERT_DIR|npm_config_cache)$/i.test(key)));
    const result = await this.runNpmCommand("npm install --include=optional --no-audit --no-fund --package-lock=false", path.join(this.projectRoot, "setup"), env);
    this.ui.signal.throwIfAborted();
    if (result.code !== 0) throw new Error("Could not install the optional browser login bridge. Choose terminal login or manual PAT.");
    loadPty();
  }

  async runNpmWithCacheRetry(command, cwd = this.projectRoot) {
    let result = await this.runNpmCommand(command, cwd, this.npmEnv);
    if (!this.npmRetryCache && result.code !== 0 && result.cacheFileMissing) {
      console.warn("npm could not read a cached package. Retrying with a fresh temporary cache...");
      this.npmRetryCache = fs.mkdtempSync(path.join(os.tmpdir(), "coreza-npm-cache-"));
      this.npmEnv = environmentWithoutSupabaseSetupSecrets(process.env);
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
    this.npmEnv = environmentWithoutSupabaseSetupSecrets(process.env);
  }

  runNpmCommand(command, cwd, env) {
    return new Promise((resolve, reject) => {
      const npm = spawn(command, {
        cwd,
        env,
        shell: true,
        stdio: ["inherit", "ignore", "pipe"],
      });

      let stderrTail = "";
      npm.stderr.setEncoding("utf8");
      npm.stderr.on("data", (chunk) => {
        stderrTail = (stderrTail + chunk).slice(-16384);
      });
      npm.once("error", () => reject(new Error("Could not start npm")));
      npm.once("close", (code, signal) => {
        const cacheFileMissing =
          /npm (?:error|ERR!) code ENOENT\b/i.test(stderrTail) &&
          /npm (?:error|ERR!) (?:path|enoent) [^\r\n]*[\\/]_cacache[\\/]/i.test(stderrTail);
        const permissionError = /npm (?:error|ERR!) code (?:EPERM|EBUSY|EACCES)\\b/i.test(stderrTail);
        const cleanupPermissionWarning = /npm warn cleanup/i.test(stderrTail) && /\\b(?:EPERM|EBUSY|EACCES)\\b/i.test(stderrTail);
        resolve({ code, signal, cacheFileMissing, permissionError, cleanupPermissionWarning });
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

    let diagnostic;
    const result = await runSupabaseCommand(this.projectRoot, "version", ["--version"], {
      signal: this.ui?.signal, onDiagnostic: value => { diagnostic = value; },
    });
    if (result !== 0) {
      throw new Error(`Supabase CLI 3.0.0 is unavailable. ${diagnostic ? `[${diagnostic.category}] ${diagnostic.message}` : "Check npm and network access."}`);
    }

    console.log("✅ Prerequisites check passed");
  }

  loadExistingCredentials() {
    if (this.loadedExistingCredentials) return;

    const { readEnv, readRuntimeEnv } = require("./backendEnv");
    this.frontendEnvSnapshot = readRuntimeEnv(path.join(this.projectRoot, ".env"), false);
    const frontendEnv = this.frontendEnvSnapshot.values;
    const frontendOverrides = readFrontendOverrides(this.projectRoot);
    this.backendEnvSnapshot = this.redisSnapshots?.[0] ?? readRuntimeEnv(
      path.join(this.projectRoot, "coreza-backend", ".env"),
    );
    const backendEnv = this.backendEnvSnapshot.values;
    const { repairPrivateSetupFile, assertPrivateSetupFile } = require("./private-files");
    this.setupLocalSnapshot = readEnv(path.join(this.projectRoot, ".env.setup.local"), undefined,
      this.retainCredentials === false ? assertPrivateSetupFile : repairPrivateSetupFile);
    const setupLocal = this.setupLocalSnapshot.values;
    // Older installers wrote the password as an unquoted literal, including '#'.
    if (this.setupLocalSnapshot.contents.startsWith("# Setup/CI-only — never commit")) {
      const literal = /^SUPABASE_DB_PASSWORD=(.*)$/m.exec(this.setupLocalSnapshot.contents)?.[1]?.trim();
      if (literal) setupLocal.SUPABASE_DB_PASSWORD = literal.replace(/^"(.*)"$/, "$1");
    }
    this.streamEnvSnapshot = this.redisSnapshots?.[1] ?? readRuntimeEnv(path.join(this.projectRoot, "coreza-backend", "market-stream-service", ".env"));
    const streamEnv = this.streamEnvSnapshot.values;

    const pick = (...candidates) =>
      candidates.find((c) => typeof c === "string" && c.trim().length > 0);

    const pendingId = this.provisioning.state?.id;
    if (pendingId && setupLocal.COREZA_SETUP_PENDING_ID && setupLocal.COREZA_SETUP_PENDING_ID !== pendingId) {
      throw new Error("Saved setup credentials belong to a different Supabase provisioning record.");
    }
    if (pick(setupLocal.SUPABASE_ACCESS_TOKEN, setupLocal.SUPABASE_OAUTH_ACCESS_TOKEN, setupLocal.SUPABASE_DB_PASSWORD) && !pick(setupLocal.SUPABASE_PROJECT_ID) &&
        (!pendingId || setupLocal.COREZA_SETUP_PENDING_ID !== pendingId)) {
      throw new Error("Saved setup credentials have no verified project or matching provisioning record. Check .env.setup.local before reuse.");
    }

    const linkedRefFile = path.join(this.projectRoot, "supabase", ".temp", "project-ref");
    const linkedRef = fs.existsSync(linkedRefFile) ? fs.readFileSync(linkedRefFile, "utf8") : undefined;
    const cliConfigFile = path.join(this.projectRoot, "supabase", "config.toml");
    const cliConfig = fs.existsSync(cliConfigFile) ? fs.readFileSync(cliConfigFile, "utf8") : "";
    // A local CLI project name (such as the repository default) is not a hosted ref.
    const configuredRef = /^project_id\s*=\s*"([a-z0-9]{20})"\s*(?:#.*)?$/m.exec(cliConfig.split(/^\[/m, 1)[0])?.[1];
    const candidates = [
      ["frontend .env", frontendEnv.VITE_SUPABASE_PROJECT_ID, frontendEnv.VITE_SUPABASE_URL],
      ["Vite environment files", frontendOverrides.VITE_SUPABASE_PROJECT_ID, frontendOverrides.VITE_SUPABASE_URL],
      ["backend .env", backendEnv.SUPABASE_PROJECT_ID, backendEnv.SUPABASE_URL],
      ["market-stream .env", streamEnv.SUPABASE_PROJECT_ID, streamEnv.SUPABASE_URL],
      [".env.setup.local", setupLocal.SUPABASE_PROJECT_ID],
      ["process environment", process.env.SUPABASE_PROJECT_ID, process.env.SUPABASE_URL,
        process.env.VITE_SUPABASE_PROJECT_ID, process.env.VITE_SUPABASE_URL],
      ["Supabase CLI link", linkedRef],
      ["supabase/config.toml", configuredRef],
      ["setup state", this.installation?.state?.project],
      ["Supabase provisioning record", this.provisioning.state?.project],
    ];
    let selected;
    for (const [source, ...values] of candidates) {
      for (const value of values) {
        if (!pick(value)) continue;
        let ref;
        try { ref = projectRef(value); } catch {
          throw new Error(`Invalid hosted Supabase project reference in ${source}. Correct it before rerunning setup.`);
        }
        if (selected && selected.ref !== ref) {
          throw new Error(`Supabase project settings conflict between ${selected.source} and ${source}. Resolve them before rerunning setup.`);
        }
        selected ??= { ref, source };
      }
    }
    this.config.projectId = selected?.ref;
    this.config.supabasePublishableKey = pick(
      process.env.SUPABASE_PUBLISHABLE_KEY,
      process.env.VITE_SUPABASE_PUBLISHABLE_KEY,
      backendEnv.SUPABASE_PUBLISHABLE_KEY,
      frontendEnv.VITE_SUPABASE_PUBLISHABLE_KEY,
    );
    this.config.supabaseSecretKey = pick(
      process.env.SUPABASE_SECRET_KEY,
      backendEnv.SUPABASE_SECRET_KEY,
      streamEnv.SUPABASE_SECRET_KEY,
    );
    this.config.supabaseAccessToken = pick(
      process.env.SUPABASE_ACCESS_TOKEN,
      this.options.replaceToken || setupLocal.SUPABASE_SETUP_AUTH_MODE === "oauth" ? undefined : setupLocal.SUPABASE_ACCESS_TOKEN,
    );
    this.config.supabaseDbPassword = pick(
      process.env.SUPABASE_DB_PASSWORD,
      this.options.replacePassword ? undefined : setupLocal.SUPABASE_DB_PASSWORD,
    );
    // A process override persists into runtime and must never be silently ignored.
    const override = process.env.COREZA_ENCRYPTION_KEY;
    if (override !== undefined && !validMasterKey(override)) {
      throw new Error("Invalid COREZA_ENCRYPTION_KEY in the process environment. Remove the override or supply the original Base64 key (at least 32 decoded bytes, at most 128 encoded characters), then rerun setup.");
    }
    const localKeys = [
      ["coreza-backend/.env", backendEnv.COREZA_ENCRYPTION_KEY],
      ["coreza-backend/market-stream-service/.env", streamEnv.COREZA_ENCRYPTION_KEY],
    ];
    const invalidSources = localKeys.filter(([, value]) => pick(value) && !validMasterKey(value)).map(([source]) => source);
    this.invalidEncryptionKeySources = invalidSources;
    if (invalidSources.length) {
      console.warn(`Invalid COREZA_ENCRYPTION_KEY in ${invalidSources.join(" and ")}. Setup will verify the selected project's credential inventory before recovering configuration.`);
    }
    // Compare decoded key bytes, not padding or URL-safe spelling. Preserve an
    // explicit process override verbatim so runtime environment validation agrees.
    const encryptionKeys = [...localKeys.map(([, value]) => value), override].filter(validMasterKey);
    const identities = new Set(encryptionKeys.map(value => {
      const bytes = Buffer.from(value, "base64");
      try { return bytes.toString("base64"); } finally { bytes.fill(0); }
    }));
    if (identities.size > 1) throw new Error("Existing valid service encryption keys disagree. Restore the original shared key before setup.");
    this.config.encryptionKey = override ?? encryptionKeys[0];

    this.loadedExistingCredentials = true;
  }

  async configureSupabase() {
    console.log("\n🔑 Supabase Configuration");
    const retention = this.retainCredentials
      ? "Setup saves the database password and setup authorization as private local plaintext. A PAT or OAuth refresh token can grant broad access. Set COREZA_SETUP_RETAIN_SUPABASE_CREDENTIALS=false to opt out."
      : "Credential retention is disabled. The existing setup credential file is preserved.";
    this.loadExistingCredentials();

    const pending = this.provisioning.state;
    const configured = this.config.projectId;
    const requested = process.env.COREZA_SETUP_SUPABASE_MODE;
    if (requested !== undefined && !["automatic", "advanced"].includes(requested)) {
      throw new Error("Set COREZA_SETUP_SUPABASE_MODE to automatic or advanced.");
    }
    if (pending && !pending.project && configured) {
      throw new Error("Local configuration points to a project while cloud creation is unconfirmed. Reconcile the provisioning intent before continuing.");
    }
    if (requested === "automatic" && configured && (!pending?.project || this.installation.state?.phase === "complete")) {
      throw new Error("This installation already has a configured Supabase project. Use Advanced setup to verify it.");
    }
    if (requested === "advanced" && pending && (!pending.project || pending.intent)) {
      throw new Error("Automatic Supabase creation is pending. Resume and reconcile it before switching to Advanced.");
    }
    if (this.ui && requested === "advanced" && !configured) {
      throw new Error("Use terminal Advanced setup to specify an existing project before connecting with --wizard.");
    }
    let mode = requested ?? ((pending && this.installation.state?.phase !== "complete") ||
      (this.ui && !configured) ? "automatic" : "advanced");
    if (!this.ui && requested === undefined && !pending && !configured && process.stdin.isTTY && process.stdout.isTTY) {
      const answer = (await question("Supabase setup mode [advanced/automatic, default advanced]: ")).trim().toLowerCase();
      if (answer && !["advanced", "automatic"].includes(answer)) throw new Error("Enter advanced or automatic.");
      mode = answer || "advanced";
    }
    if (mode === "automatic" && !pending && (this.config.supabasePublishableKey || this.config.supabaseSecretKey)) {
      throw new Error("Runtime Supabase keys are already configured. Use Advanced setup to identify and verify their project.");
    }
    await this.configureAuthentication(retention, configured);
    this.ui?.progress(3, "Review your Supabase organization and project.");
    if (mode === "automatic") {
      if (!this.ui) await this.collectDatabasePassword(!pending?.project && pending?.intent?.type !== "project");
      await provisionSupabase(this.projectRoot, this.provisioning, this.config, async (id, project, beforeKeyCreation) => {
        if (!project) {
          this.retainSupabaseCredentials(id);
          await this.acknowledgeOAuth();
        } else if (beforeKeyCreation && this.oauth) {
          // Save the verified grant while keeping any previously verified database password.
          this.writeSetupCredentials({ ...this.oauthSettings(), SUPABASE_PROJECT_ID: project, COREZA_SETUP_PENDING_ID: id });
          await this.acknowledgeOAuth();
        } else if (this.setupLocalSnapshot.values.COREZA_SETUP_PENDING_ID === id &&
                   !this.setupLocalSnapshot.values.SUPABASE_PROJECT_ID) {
          this.writeSetupCredentials({ SUPABASE_PROJECT_ID: project });
        }
      }, {
        auth: this.oauth, ui: this.ui, organizations: this.verifiedOrganizations,
        collectPassword: this.ui && (newProject => this.collectDatabasePassword(newProject)),
        checkProject: async (ref, adopted) => {
          const state = await this.inspectDatabase(ref, adopted);
          if (adopted && (state.public_objects > 0 || state.history_present)) this.verifyDatabaseContract(state, false);
          await this.verifyProjectEncryption(ref, state);
        },
      });
      this.provisioning = readProvisioning(this.projectRoot);
      return;
    }
    await this.collectSupabaseCredentials();
    if (pending?.project && this.installation.state?.phase !== "complete") {
      const api = createSupabaseManagement(this.oauth ?? this.config.supabaseAccessToken);
      await waitUntilReady(api, pending.project, pending.org, this.ui?.signal);
    }
  }

  async configureAuthentication(retention, project, retryMode) {
    const explicit = process.env.COREZA_SETUP_SUPABASE_AUTH_MODE;
    const suppliedPat = Boolean(process.env.SUPABASE_ACCESS_TOKEN?.trim());
    const forcePat = suppliedPat || this.options.replaceToken;
    if (explicit !== undefined && !["cli", "cli-terminal", "pat", "oauth"].includes(explicit)) {
      throw new Error("Set COREZA_SETUP_SUPABASE_AUTH_MODE to cli, cli-terminal, pat or oauth.");
    }
    if (forcePat && explicit && explicit !== "pat") {
      throw new Error("A supplied PAT or --replace-supabase-token requires PAT authentication.");
    }
    const saved = this.setupLocalSnapshot.values.SUPABASE_SETUP_AUTH_MODE;
    // The wizard always defaults to browser CLI, not a saved PAT or OAuth
    // grant. Explicit overrides and terminal/headless precedence stay intact.
    const mode = retryMode ?? explicit ?? (forcePat ? "pat" : this.ui ? "cli"
      : !this.config.supabaseAccessToken && saved === "oauth" ? "oauth" : "pat");
    this.authMode = mode === "cli-terminal" ? "cli" : mode;
    if (mode === "cli" || mode === "cli-terminal") {
      if (!this.ui) throw new Error("CLI browser login requires --wizard. Use PAT for headless setup.");
      const browserLogin = mode === "cli";
      this.ui.progress(2, "Connect your Supabase account to continue.");
      const consent = await this.ui.ask(
        "Supabase CLI creates a setup token with broad access to your account, subject to your Supabase permissions. Approve Supabase sign-in?",
        { kind: "consent" },
      );
      if (consent !== true) throw new Error("Supabase sign-in declined. Setup stopped without starting CLI authentication.");
      try {
        if (browserLogin) await this.prepareBrowserLoginBridge();
        const login = await loginWithSupabaseCli(this.projectRoot, this.ui.signal,
          token => createSupabaseManagement(token, { signal: this.ui.signal }).listOrganizations(), name => {
            console.log(`After setup or failed sign-in, revoke ${name} at ${TOKEN_DASHBOARD} if created.`);
            this.ui.progress(2, browserLogin ? "Preparing the official Supabase sign-in link…" : "Open the official sign-in link printed in your terminal. Copy the code from Supabase, then paste it into the terminal and press Enter.");
          }, browserLogin ? {
            requestCode: async (url, attempt) => {
              this.ui.progress(2, attempt === 1 ? "Open Supabase in a new tab, authorize sign-in, then copy the verification code here." : "Supabase could not verify the previous code. Check the code and try again.");
              return this.ui.ask("Enter your Supabase verification code", { kind: "verification", url });
            },
            dismissPrompt: () => this.ui.dismissPrompt(),
            progress: message => this.ui.progress(2, message),
          } : undefined);
        this.config.supabaseAccessToken = login.token;
        this.verifiedOrganizations = login.organizations;
      } catch (error) {
        // Preserve cleanup errors and abort reasons. Do not silently switch
        // to a different account or authorization flow, or loop on failures.
        if (error.cliCleanupFailed) throw error;
        this.ui.signal.throwIfAborted();
        const fallback = " To retry, rerun setup. For terminal login, set COREZA_SETUP_SUPABASE_AUTH_MODE=cli-terminal before running --wizard; for manual PAT, set it to pat.";
        throw new Error(error.message + fallback, { cause: error });
      }
    } else if (mode === "oauth") {
      delete this.config.supabaseAccessToken;
      await this.configureOAuth(retention, project);
    } else if (mode === "pat") {
      console.log(retention);
      await this.collectPersonalAccessToken();
      if (this.ui && !project) {
        this.verifiedOrganizations = await createSupabaseManagement(this.config.supabaseAccessToken,
          { signal: this.ui.signal }).listOrganizations();
      }
    }
  }

  async configureOAuth(retention, project) {
    const saved = this.setupLocalSnapshot.values;
    const pendingOrg = this.provisioning.state?.org;
    const expectedOrg = pendingOrg ?? saved.SUPABASE_OAUTH_ORG_SLUG;
    const origin = this.oauthOrigin ?? brokerOrigin();
    if (!this.ui && saved.SUPABASE_OAUTH_BROKER_ORIGIN !== origin) {
      throw new Error("Reconnect to the same Supabase organization with --wizard before continuing.");
    }
    this.localBroker = await startLocalBroker(origin, this.ui && {
      ask: (label, secret) => this.ask(label, secret),
      signal: this.ui.signal,
    });
    const fetchImpl = this.localBroker?.fetch;
    let bundle;
    let org;
    if (this.ui) {
      this.ui.progress(2, retention);
      this.oauthHandoff = await connectSupabase(origin, this.ui, expectedOrg, fetchImpl);
      bundle = this.oauthHandoff.bundle;
      assertGrant(bundle, project);
      const api = createSupabaseManagement({ mode: "oauth", getAccessToken: async options => {
        if (options?.refresh) throw new Error("The new OAuth authorization could not be verified. Reconnect.");
        return bundle.accessToken;
      } });
      const organizations = await api.listOrganizations();
      this.verifiedOrganizations = organizations;
      org = bundle.org ?? (organizations.length === 1 ? organizations[0].slug : undefined);
      if (!org || !organizations.some(row => row.slug === org)) {
        throw new Error("Could not confirm the authorized organization. Create or select an organization in Supabase and reconnect.");
      }
    } else {
      if (saved.SUPABASE_OAUTH_BROKER_ORIGIN !== origin || saved.SUPABASE_OAUTH_REFRESH_PENDING === "true") {
        throw new Error("Reconnect to the same Supabase organization with --wizard before continuing.");
      }
      try {
        bundle = validateBundle({
          accessToken: saved.SUPABASE_OAUTH_ACCESS_TOKEN, refreshToken: saved.SUPABASE_OAUTH_REFRESH_TOKEN,
          expiresAt: Date.parse(saved.SUPABASE_OAUTH_EXPIRES_AT), scope: saved.SUPABASE_OAUTH_SCOPE,
          projects: JSON.parse(saved.SUPABASE_OAUTH_PROJECT_REFS ?? ""),
          org: saved.SUPABASE_OAUTH_ORG_SLUG,
        });
      } catch {
        throw new Error("Could not read the saved OAuth grant. Reconnect to the same organization with --wizard.");
      }
      org = bundle.org;
    }
    if (!org || (expectedOrg && org !== expectedOrg)) {
      throw new Error("Choose the same Supabase organization as the saved installation.");
    }
    this.oauthOrigin = origin;
    this.oauth = createOAuthAuth({
      origin, bundle, org, project, fetchImpl,
      canRefresh: current => this.retainCredentials &&
        this.setupLocalSnapshot.values.SUPABASE_OAUTH_REFRESH_TOKEN === current.refreshToken &&
        this.setupLocalSnapshot.values.SUPABASE_OAUTH_REFRESH_PENDING !== "true",
      beforeRefresh: () => this.writeSetupCredentials({ SUPABASE_OAUTH_REFRESH_PENDING: "true" }),
      onRefresh: updated => this.writeSetupCredentials(this.oauthSettings(updated)),
    });
    const api = createSupabaseManagement(this.oauth);
    if (project) {
      const selected = await api.getProject(project);
      if (selected.ref !== project || selected.organization_slug !== org) {
        throw new Error("The OAuth grant does not match the configured Supabase project and organization.");
      }
    }
    this.ui?.progress(3, `Supabase authorized for ${org}.`);
  }

  oauthSettings(bundle = this.oauth.bundle) {
    return {
      SUPABASE_SETUP_AUTH_MODE: "oauth",
      SUPABASE_OAUTH_ORG_SLUG: this.oauth.org,
      SUPABASE_OAUTH_BROKER_ORIGIN: this.oauthOrigin,
      SUPABASE_OAUTH_ACCESS_TOKEN: bundle.accessToken,
      SUPABASE_OAUTH_REFRESH_TOKEN: bundle.refreshToken,
      SUPABASE_OAUTH_EXPIRES_AT: new Date(bundle.expiresAt).toISOString(),
      SUPABASE_OAUTH_SCOPE: bundle.scope,
      SUPABASE_OAUTH_PROJECT_REFS: JSON.stringify(bundle.projects),
      SUPABASE_OAUTH_REFRESH_PENDING: "false",
    };
  }

  async acknowledgeOAuth() {
    if (!this.oauthHandoff) return;
    const handoff = this.oauthHandoff;
    this.oauthHandoff = undefined;
    await handoff.acknowledge().catch(() => {});
  }

  ask(label, secret = false) {
    return this.ui ? this.ui.ask(label.trim(), { kind: secret ? "password" : "text" }) : question(label, secret);
  }

  async verifyExistingProjectAuthorization(ref) {
    // This is an early, read-only gate for Advanced/existing project setup.
    // Do not change the selected project, runtime keys, password or encryption key.
    // OAuth handoff and automatic provisioning have their own lifecycle; do not
    // switch their authorization after a grant or provisioning intent is active.
    const canRecover = this.ui && !this.oauth && !process.env.SUPABASE_ACCESS_TOKEN?.trim();
    const maxAttempts = canRecover ? 3 : 1;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      this.ui?.signal.throwIfAborted();
      this.ui?.progress(3, `Checking database read access for Supabase project ${ref}…`);
      try {
        const api = createSupabaseManagement(this.oauth ?? this.config.supabaseAccessToken, { signal: this.ui?.signal });
        await api.verifyDatabaseAccess(ref);
        // A simple query alone does not prove access to schema or credential
        // tables. Exercise the same read-only preflight used by actual setup.
        const state = await this.inspectDatabase(ref);
        if (!state.missing.includes("table:public.user_credentials")) {
          await api.inspectEncryptedCredentials(ref);
        }
        return;
      } catch (error) {
        this.ui?.signal.throwIfAborted();
        if (!canRecover || ![401, 403].includes(error.status) || attempt + 1 === maxAttempts) throw error;
        const options = [
          ...(this.authMode === "cli" ? [{ value: "cli", label: "Sign in again with the correct Supabase account" }] : []),
          { value: "pat", label: "Enter a personal access token for this project" },
          { value: "stop", label: "Stop setup without changing credentials" },
        ];
        const choice = await this.ui.ask(
          `${error.message} Project ${ref}. Choose how to reconnect. For a PAT, use the Supabase access tokens dashboard and grant Database read for this project; your account must also have access.`,
          { kind: "select", options, url: TOKEN_DASHBOARD },
        );
        this.ui.signal.throwIfAborted();
        if (!options.some(option => option.value === choice) || choice === "stop") throw error;
        delete this.config.supabaseAccessToken;
        this.verifiedOrganizations = undefined;
        if (choice === "pat") {
          // Always prompt for a fresh token, never reuse the rejected one.
          this.authMode = "pat";
          this.ui.progress(2, "Reconnect your Supabase account with a personal access token.");
          await this.collectPersonalAccessToken();
        } else {
          await this.configureAuthentication("", ref, "cli");
        }
      }
    }
  }

  async collectSupabaseCredentials() {
    this.ui?.progress(3, "Identify the Supabase project for this installation.");
    // 1. Project ID (also accept a full project URL for compatibility)
    const projectId = this.config.projectId ?? projectRef(await this.ask("Supabase Project ID: "));
    this.config.projectId = projectId;
    this.config.supabaseUrl = `https://${projectId}.supabase.co`;
    console.log(`✅ Project ID: ${this.config.projectId}`);
    console.log(`✅ Project URL: ${this.config.supabaseUrl}`);

    await this.verifyExistingProjectAuthorization(projectId);
    this.ui?.progress(4, "Verify the runtime keys and database password for this project.");

    // 2. Publishable key
    if (this.config.supabasePublishableKey) {
      console.log("Using existing publishable key.");
    } else {
      this.config.supabasePublishableKey = (
        await this.ask("Supabase Publishable Key (sb_publishable_...) [hidden]: ", true)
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
        await this.ask("Supabase Secret Key [hidden, backend only]: ", true)
      ).trim();
    }
    if (!this.config.supabaseSecretKey?.trim()) {
      throw new Error("Missing Supabase secret key.");
    }
    console.warn(
      "⚠️  SUPABASE_SECRET_KEY is backend-only. Never expose it in frontend files.",
    );

    await this.collectDatabasePassword(false);
  }

  async collectPersonalAccessToken() {
    if (this.config.supabaseAccessToken) {
      console.log("Using existing Access Token: ********");
    } else {
      this.config.supabaseAccessToken = (
        await this.ask("Supabase Access Token (sbp_...) [hidden, setup only]: ", true)
      ).trim();
    }
    if (!isPersonalAccessToken(this.config.supabaseAccessToken)) {
      throw new Error(
        "Invalid Supabase access token. Expected personal access token starting with sbp_.\n" +
          "Do not use publishable, secret, anon, or service-role keys here.",
      );
    }
  }

  async collectDatabasePassword(newProject) {
    this.ui?.progress(4, this.retainCredentials
      ? "Setup saves the database password in your private .env.setup.local for future setup runs."
      : "Keep the database password in your password manager for future setup runs.");
    if (this.config.supabaseDbPassword) {
      console.log("Using existing Supabase DB password: ********");
    } else {
      this.config.supabaseDbPassword = await this.ask(newProject
        ? "Choose a new database password and save it in your password manager before continuing [hidden]: "
        : "Enter this project's existing database password (postgres role) [hidden]: ", true);
      if (newProject && await this.ask("Confirm database password [hidden]: ", true) !== this.config.supabaseDbPassword) {
        throw new Error("The database passwords did not match. Rerun setup to try again.");
      }
    }
    if (!this.config.supabaseDbPassword?.trim()) {
      throw new Error(
        "Missing SUPABASE_DB_PASSWORD. This is required for non-interactive db push.",
      );
    }
    if (/[\r\n\0]/.test(this.config.supabaseDbPassword)) {
      throw new Error("The Supabase database password must be a single line.");
    }
    if (newProject) {
      const password = this.config.supabaseDbPassword;
      const characterGroups = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^a-zA-Z0-9]/].filter(pattern => pattern.test(password));
      if (Array.from(password).length < 12 || characterGroups.length < 3) {
        throw new Error("Choose a new database password with at least 12 characters and three of uppercase, lowercase, number and symbol.");
      }
    }
  }

  async verifyProjectEncryption(ref, state, allowInput = true) {
    const management = createSupabaseManagement(this.oauth ?? this.config.supabaseAccessToken, { signal: this.ui?.signal });
    const unused = state?.public_objects === 0 && state.history_present === false &&
      state.missing.includes("table:public.user_credentials");
    const rows = unused ? [] : await management.inspectEncryptedCredentials(ref);
    const key = this.config.encryptionKey;
    if (key && verifyCredentialKey(rows, key)) return;

    if (!rows.length && !key && allowInput) {
      if (!unused || this.invalidEncryptionKeySources?.length) {
        const label = "No encrypted credentials were found in this project. Generate a new Coreza encryption key?";
        const approved = this.ui ? await this.ui.ask(label, { kind: "confirm" }) === true
          : process.stdin.isTTY && process.stdout.isTTY && /^y(es)?$/i.test((await question(`${label} [y/N] `)).trim());
        if (!approved) throw new Error("Supply COREZA_ENCRYPTION_KEY or approve key generation in interactive setup after confirming the project has no encrypted credentials.");
      }
      this.config.encryptionKey = crypto.randomBytes(32).toString("base64");
      return;
    }

    const failure = "Restore the original Base64 COREZA_ENCRYPTION_KEY for this project (at least 32 decoded bytes, at most 128 encoded characters). If the original key fails, recover the encrypted records before rerunning setup.";
    if (!allowInput || !rows.length || process.env.COREZA_ENCRYPTION_KEY?.trim() ||
        (!this.ui && !(process.stdin.isTTY && process.stdout.isTTY))) {
      throw new Error(failure);
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      const retry = key || attempt > 0 ? "Credential verification failed. " : "";
      const candidate = (await this.ask(`${retry}Enter the original COREZA_ENCRYPTION_KEY for this project (masked): `, true)).trim();
      if (verifyCredentialKey(rows, candidate)) {
        this.config.encryptionKey = candidate;
        return;
      }
    }
    throw new Error(failure);
  }

  async prepareEnvironmentFiles(freshProject = false) {
    console.log("\n📝 Preparing environment files...");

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

    const { readEnv, parseEnv, renderEnv, renderServiceEnv, renderBackendEnv, validateHistory } = require("./backendEnv");
    const { provisionHistory, provisionLiveHistory } = require("./historyProvisioning");
    const backendRoot = path.join(this.projectRoot, "coreza-backend");
    const frontendFile = path.join(this.projectRoot, ".env");
    const frontendSnapshot = this.frontendEnvSnapshot ?? readEnv(frontendFile, false);
    const frontendEnv = renderEnv(frontendSnapshot.contents || frontendTemplate, {
      VITE_SUPABASE_URL: this.config.supabaseUrl,
      VITE_SUPABASE_PROJECT_ID: this.config.projectId,
      VITE_SUPABASE_PUBLISHABLE_KEY: this.config.supabasePublishableKey,
    }, false);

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
    Object.assign(backendUpdates, this.redisUpdates?.[0]);
    validateHistory(snapshot.contents, snapshot.values, { ...snapshot.values, ...backendUpdates });
    const history = await provisionHistory(backendRoot, snapshot.values, this.config.projectId,
      label => this.ask(label), Boolean(this.ui || process.stdin.isTTY), { useDefaults: Boolean(this.ui) });
    const backendTemplate = fs.readFileSync(path.join(backendRoot, ".env.example"), "utf8");
    const liveHistory = await provisionLiveHistory(backendRoot, snapshot.values, this.config.projectId, {
      fresh: freshProject, runtime: { ...snapshot.values, ...backendUpdates },
      confirm: async label => this.ui ? await this.ui.ask(label, { kind: "confirm" }) === true
        : Boolean(process.stdin.isTTY && /^yes$/i.test((await this.ask(`${label} Type yes to confirm: `)).trim())),
    });
    const backendEnv = renderBackendEnv(snapshot, backendTemplate, { ...backendUpdates, ...history?.history, ...liveHistory }, Boolean(history));

    const streamRoot = path.join(backendRoot, "market-stream-service");
    const streamFile = path.join(streamRoot, ".env");
    const streamSnapshot = this.streamEnvSnapshot ?? readEnv(streamFile);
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
    Object.assign(streamUpdates, this.redisUpdates?.[1]);
    const streamEnv = renderServiceEnv(
      streamSnapshot,
      fs.readFileSync(path.join(streamRoot, ".env.example"), "utf8"),
      streamUpdates,
    );

    const files = [
      [backendEnvFile, snapshot, backendEnv],
      [frontendFile, frontendSnapshot, frontendEnv],
      [streamFile, streamSnapshot, streamEnv],
    ];
    const configuredHistory = parseEnv(backendEnv, process.platform === "win32");
    return {
      files,
      requiresArchiveContract: requiresArchiveContract(configuredHistory),
      completeHistory: () => {
        history?.complete();
        this.status.historyProvisioned = Boolean(history);
      },
    };
  }

  retainSupabaseCredentials(pendingId) {
    const authSettings = this.authMode === "cli" ? {} : this.oauth ? this.oauthSettings() : {
      SUPABASE_SETUP_AUTH_MODE: "pat",
      SUPABASE_ACCESS_TOKEN: this.config.supabaseAccessToken,
    };
    if (this.authMode === "cli" && !this.config.supabaseDbPassword) return;
    const updates = { ...authSettings };
    if (this.config.supabaseDbPassword) updates.SUPABASE_DB_PASSWORD = this.config.supabaseDbPassword;
    if (pendingId) updates.COREZA_SETUP_PENDING_ID = pendingId;
    else updates.SUPABASE_PROJECT_ID = this.config.projectId;
    this.writeSetupCredentials(updates);
  }

  writeSetupCredentials(updates) {
    if (!this.retainCredentials) return;
    const { readEnv, renderEnv, removeEnvKeys, publishPrivateEnv, assertPrivateSetupFile } = require("./backendEnv");
    const setupFile = path.join(this.projectRoot, ".env.setup.local");
    const snapshot = this.setupLocalSnapshot;
    try {
      let source = snapshot.contents || "# Coreza setup-only credentials — never commit\n";
      if (updates.SUPABASE_DB_PASSWORD && source.startsWith("# Setup/CI-only — never commit")) {
        source = source.replace(/^# Setup\/CI-only — never commit/, "# Coreza setup-only credentials — never commit")
          .replace(/^SUPABASE_DB_PASSWORD=.*\r?\n?/gm, "");
      }
      if (updates.COREZA_SETUP_PENDING_ID && !snapshot.values.SUPABASE_PROJECT_ID) {
        source = source.replace(/^[ \t]*(?:export[ \t]+)?SUPABASE_PROJECT_ID[ \t]*=[^\r\n]*(?:\r?\n|$)/gmi, "");
      }
      if (updates.SUPABASE_SETUP_AUTH_MODE === "oauth") {
        source = removeEnvKeys(source, ["SUPABASE_ACCESS_TOKEN"], process.platform === "win32");
      } else if (updates.SUPABASE_SETUP_AUTH_MODE === "pat") {
        const oauthFields = Object.keys(snapshot.values).filter(key => /^SUPABASE_OAUTH_/i.test(key));
        source = removeEnvKeys(source, oauthFields, process.platform === "win32");
      }
      const retained = renderEnv(source, updates, process.platform === "win32");
      publishPrivateEnv(setupFile, snapshot, retained, { beforeRead: assertPrivateSetupFile });
      this.setupLocalSnapshot = readEnv(setupFile, undefined, assertPrivateSetupFile);
    } catch {
      throw new Error("Could not save setup credentials privately. Check file ownership, staging files and permissions, or rerun with COREZA_SETUP_RETAIN_SUPABASE_CREDENTIALS=false.");
    }
  }

  async runOrThrow(label, operation, args, friendlyError, stage) {
    this.ui?.signal.throwIfAborted();
    const accessToken = this.oauth ? await this.oauth.getAccessToken() : this.config.supabaseAccessToken;
    this.ui?.signal.throwIfAborted();
    console.log(`\n▶  ${label}`);
    let diagnostic;
    const result = await runSupabaseCommand(this.projectRoot, operation, args, {
      signal: this.ui?.signal, accessToken, password: this.config.supabaseDbPassword, stage,
      onDiagnostic: value => { diagnostic = value; },
    });
    if (result !== 0) {
      const detail = diagnostic ? ` [${diagnostic.category}] ${diagnostic.message}` : "";
      const error = new Error(`${label} failed${result == null ? "" : ` (exit code ${result})`}.${detail}`);
      error.cliOperation = operation;
      error.cliDiagnostic = diagnostic?.category;
      console.error(`\n❌ ${friendlyError}\n${error.message}`);
      throw error;
    }
  }

  async inspectDatabase(ref = this.config.projectId, existingProject = this.usesExistingProject()) {
    const query = fs.readFileSync(path.join(this.projectRoot, "setup", "database-contract.sql"), "utf8");
    const management = createSupabaseManagement(this.oauth ?? this.config.supabaseAccessToken, { signal: this.ui?.signal });
    const state = await management.inspectDatabase(ref, query);
    if (existingProject && state.public_objects === 0 && !state.history_present && await management.hasExistingProjectData(ref)) {
      throw new Error(`Supabase project ${ref} already has Auth users, Storage buckets or custom schemas. Choose an unused project or an existing Coreza installation.`);
    }
    const versions = state.history_present ? await management.migrationVersions(ref) : [];
    if (versions.includes(retirementVersion) && !versions.includes(protectedHistoryVersion)) {
      throw new Error("Protected history migration missing before retirement.");
    }
    return { ...state, versions };
  }

  usesExistingProject() {
    const state = this.provisioning?.state;
    return !state?.project || state.adopted === true;
  }

  recordPhase(phase, details = {}) {
    this.installation = writeSetupState(this.projectRoot, this.installation, {
      phase,
      project: this.config.projectId,
      contract: contractDigest(this.projectRoot),
      ...this.lineage,
      ...details,
    });
  }

  verifyDatabaseContract(state, requiresArchiveContract, requiresProtectedHistory = state.versions?.includes(baselineVersion) || state.versions?.includes(protectedHistoryVersion), publish = true) {
    if (state.missing.length) {
      throw new Error(`Database schema is not current: ${state.missing.join(", ")}. Follow docs/SETUP.md for an existing-project upgrade. Migration history was not repaired or rewritten.`);
    }
    const archiveRetired = state.versions?.includes(baselineVersion) || state.versions?.includes(backtestHistoryRetirementVersion);
    if (Boolean(archiveRetired) !== state.archive_retirement_present) {
      throw new Error("Backtest history retirement does not match the migration ledger.");
    }
    if (requiresArchiveContract && !archiveRetired && state.archive_missing.length) {
      throw new Error(`Database history archive contract is missing: ${state.archive_missing.join(", ")}. See docs/SETUP.md for the explicit archive upgrade.`);
    }
    if (state.protected_history_missing.length && (requiresProtectedHistory || publish)) {
      const message = `Protected live history schema is incomplete: ${state.protected_history_missing.join(", ")}. Review the database contract in docs/SETUP.md.`;
      if (requiresProtectedHistory) throw new Error(message);
      console.warn(message);
    }
    if (publish) {
      this.status.schemaVerified = true;
      console.log("✅ Current database contract verified");
    }
  }

  async verifySupabaseConnection() {
    // CLI 3.0.0 link ignores the DB password; verify it only during database access.
    while (true) {
      try {
        await this.runOrThrow(
          "Link Supabase project",
          "link", ["link", "--project-ref", projectRef(this.config.projectId)],
          "Supabase project linking failed. Check the project ref, access token and connectivity.",
        );
        break;
      } catch (error) {
        if (!this.ui || this.ui.signal.aborted || error.cliOperation !== "link") throw error;
        const action = await this.ui.ask(
          `${error.message} Linking does not verify the database password. Retry the same project after checking the reported issue, or stop and rerun setup to reauthenticate.`,
          { kind: "select", options: [
            { value: "retry", label: "Retry linking the same project" },
            { value: "stop", label: "Stop setup" },
          ] },
        );
        if (action !== "retry") throw error;
      }
    }
    const linkedRef = fs.readFileSync(path.join(this.projectRoot, "supabase", ".temp", "project-ref"), "utf8").trim();
    if (linkedRef !== this.config.projectId) throw new Error("The linked Supabase project could not be confirmed.");

    while (true) {
      try {
        await this.runOrThrow(
          "Verify Supabase database connection",
          "list", ["migration", "list", `--remote=${linkedRef}`],
          "Could not connect to the linked database. Check network access or retry with the current database password.",
        );
        this.status.linked = true;
        return linkedRef;
      } catch (error) {
        if (!this.ui || this.ui.signal.aborted || error.cliOperation !== "list") throw error;
        const options = [{ value: "retry", label: "Retry database connection" }];
        if (!error.cliDiagnostic || ["unknown", "database-auth"].includes(error.cliDiagnostic)) {
          options.push({ value: "password", label: "Enter the current database password" });
        }
        options.push({ value: "stop", label: "Stop setup" });
        const action = await this.ui.ask(
          `${error.message} Retry the same database, correct its password if needed, or stop setup.`,
          { kind: "select", options },
        );
        if (action === "password" && options.some(option => option.value === "password")) {
          delete this.config.supabaseDbPassword;
          await this.collectDatabasePassword(false);
        } else if (action !== "retry") throw error;
      }
    }
  }

  async runSupabaseCli(initialState, requiresArchiveContract) {
    console.log("\n🏗️  Configuring Supabase...");
    const previous = this.installation.state;
    const empty = state => state.public_objects === 0 && !state.history_present;
    const fresh = previous?.lineage === "fresh-bootstrap" || hasBootstrap(initialState.versions) ||
      (!previous && empty(initialState));
    const legacy = previous?.manifest
      ? previous.manifest.versions[0] === legacyVersions[0]
      : !empty(initialState) && !initialState.versions.includes(baselineVersion);
    const manifest = bootstrapManifest(this.projectRoot, legacy);
    const bootstrapVersions = manifest.identity.versions;
    this.lineage = fresh ? { lineage: "fresh-bootstrap", manifest: previous?.manifest ?? manifest.identity }
      : { lineage: "existing-project" };

    const pendingFresh = ["migration-intent", "recovery-required"].includes(previous?.phase);
    const pendingPublication = previous?.phase === "publishing";
    const matches = identity => previous?.manifest?.digest === identity.digest &&
      previous.manifest.versions.join(",") === identity.versions.join(",");
    if (previous?.phase === "complete" && previous.manifest &&
        !matches(manifest.identity) && !manifest.legacyIdentities.some(matches)) {
      throw new Error("The recorded bootstrap manifest is unrecognized. Review the installed migration lineage before upgrading.");
    }
    if ((pendingFresh || pendingPublication || previous?.phase === "schema-verified") && previous?.manifest) {
      // An existing database can reach local publication with the earlier bootstrap manifests.
      const resumeLegacyPublication = pendingPublication && previous.project === this.config.projectId &&
        previous.contract === contractDigest(this.projectRoot) && !empty(initialState) &&
        manifest.legacyIdentities.some(identity => matches(identity) &&
          identity.versions.every(version => initialState.versions.includes(version)));
      if (!matches(manifest.identity) && !resumeLegacyPublication) {
        throw new Error("The bootstrap manifest changed during setup. Restore the original installer and review docs/SETUP.md.");
      }
    }
    if (empty(initialState) && previous &&
        (previous.phase !== "migration-intent" || process.env.COREZA_SETUP_RETRY_FRESH_BOOTSTRAP !== this.config.projectId)) {
      throw new Error("The previously configured project appears empty. Review the recovery instructions in docs/SETUP.md.");
    }
    if (empty(initialState) && previous && previous.contract !== contractDigest(this.projectRoot)) {
      throw new Error("The database contract changed since bootstrap intent was recorded. Restore the original installer before retrying.");
    }
    if (previous?.version === 1 && pendingPublication && !fresh &&
        !initialState.versions.some(version => !bootstrapVersions.includes(version))) {
      throw new Error("The previous publication has no verified migration lineage. Review the database and docs/SETUP.md before continuing.");
    }

    const template = fs.readFileSync(path.join(this.projectRoot, "supabase", "config.template.toml"), "utf8");
    const config = template.replace(/\{\{PROJECT_ID\}\}/g, this.config.projectId);
    fs.writeFileSync(path.join(this.projectRoot, "supabase", "config.toml"), config);
    const linkedRef = await this.verifySupabaseConnection();

    const stage = (files, appliedVersions = []) => workDir => {
      const stagedSupabase = path.join(workDir, "supabase");
      const migrationsDir = path.join(stagedSupabase, "migrations");
      const stagedLink = path.join(stagedSupabase, ".temp");
      const { contents: poolerUrl } = readFileSnapshot(
        path.join(this.projectRoot, "supabase", ".temp", "pooler-url"), undefined, 4096);
      fs.mkdirSync(migrationsDir, { recursive: true });
      fs.mkdirSync(stagedLink);
      fs.writeFileSync(path.join(stagedLink, "project-ref"), linkedRef);
      // Keep the connection route available in the isolated workspace, including on IPv4-only networks.
      if (poolerUrl) fs.writeFileSync(path.join(stagedLink, "pooler-url"), poolerUrl, { mode: 0o600 });
      fs.writeFileSync(path.join(stagedSupabase, "config.toml"), config);
      for (const [name, sql] of files) {
        // CLI 3.0.0 records the version in the same transaction only when it
        // owns the transaction. Remove the outer wrapper from the staged copy.
        const transaction = /^((?:[ \t]*(?:--[^\r\n]*)?\r?\n)*)BEGIN;[ \t]*\r?\n([\s\S]+)\r?\nCOMMIT;\s*$/.exec(sql);
        if (!transaction) throw new Error(`Installer migration ${name} must have a single outer BEGIN/COMMIT block.`);
        fs.writeFileSync(path.join(migrationsDir, name), `${transaction[1]}${transaction[2]}\n`);
      }
      // Match already-applied versions without ever replaying their SQL.
      for (const version of appliedVersions) {
        fs.writeFileSync(path.join(migrationsDir, `${version}_already_applied.sql`),
          "DO $$ BEGIN RAISE EXCEPTION 'An applied migration disappeared from the project ledger'; END $$;");
      }
      return files.map(([name]) => name.split("_", 1)[0]);
    };

    const verifyFresh = (state, exact) => {
      const missing = bootstrapVersions.filter(version => !state.versions.includes(version));
      try {
        if (missing.length) throw new Error(`Missing bootstrap migrations: ${missing.join(", ")}.`);
        if (exact && state.versions.length !== bootstrapVersions.length) throw new Error("Unexpected entries in the bootstrap migration ledger.");
        this.verifyDatabaseContract(state, true, true);
      } catch (error) {
        if (!pendingPublication && previous?.phase !== "complete") this.recordPhase("recovery-required");
        throw new Error(`${error.message} Review forward recovery in docs/SETUP.md before rerunning setup.`);
      }
    };

    if (!empty(initialState)) {
      let current = await this.inspectDatabase();
      if (current.versions.join(",") !== initialState.versions.join(",") ||
          fresh !== current.versions.includes(bootstrapVersions[0]) ||
          (current.versions.includes(baselineVersion) && current.versions.some(version => legacyVersions.includes(version)))) {
        throw new Error("The migration lineage changed during setup. Review the bootstrap ledger in docs/SETUP.md.");
      }
      const missing = bootstrapVersions.slice(1).filter(version => !current.versions.includes(version));
      if (missing.length) {
        if (!current.versions.length || (pendingFresh && current.versions.some(version => !bootstrapVersions.includes(version)))) {
          throw new Error("Review the existing migration ledger and recovery instructions in docs/SETUP.md before upgrading.");
        }
        const legacyArchiveInstalled = current.versions.includes(legacyVersions[1]);
        this.verifyDatabaseContract(current, !legacy || legacyArchiveInstalled, undefined, false);
        const management = createSupabaseManagement(this.oauth ?? this.config.supabaseAccessToken, { signal: this.ui?.signal });
        const hasActivationPins = !legacy || current.versions.includes(queuedLiveGraphVersion);
        const retiringArchive = missing.includes(backtestHistoryRetirementVersion);
        if (retiringArchive) {
          const label = "Confirm all Coreza writers are stopped, local and remote V1 history is drained, and backups are ready for backtest history retirement.";
          const approved = process.env.COREZA_SETUP_APPROVE_BACKTEST_RETIREMENT === linkedRef ||
            (this.ui ? await this.ui.ask(label, { kind: "confirm" }) === true :
              process.stdin.isTTY && process.stdout.isTTY && /^y(es)?$/i.test((await question(`${label} [y/N] `)).trim()));
          if (!approved) throw new Error("Backtest history retirement requires confirmed maintenance and drain. See docs/SETUP.md.");
          if (legacyArchiveInstalled) await management.verifyBacktestHistoryDrain(linkedRef);
        }
        await management.verifyMigrationUpgradeIdle(linkedRef, hasActivationPins);

        if (missing.includes(livePostgresPackRetirementVersion)) {
          console.log("This upgrade removes the PostgreSQL live pack tables and permanently deletes their archived runs.");
        }

        const files = manifest.files.filter(([name]) => missing.includes(name.split("_", 1)[0]));
        const stageUpgrade = stage(files, current.versions);
        const push = ["db", "push", `--remote=${linkedRef}`, "--include-all", "--skip-vault"];
        console.log(`Applying pending Coreza migrations to ${linkedRef}: ${missing.join(", ")}`);
        await this.runOrThrow("Preview pending Coreza migrations", "push", [...push, "--dry-run"],
          "Could not preview the upgrade. Review the migration ledger in docs/SETUP.md.", stageUpgrade);
        const beforePush = await this.inspectDatabase();
        if (beforePush.versions.join(",") !== current.versions.join(",")) {
          throw new Error("The migration ledger changed during setup. Rerun setup to recalculate pending migrations.");
        }
        await management.verifyMigrationUpgradeIdle(linkedRef, hasActivationPins);
        if (retiringArchive && legacyArchiveInstalled) await management.verifyBacktestHistoryDrain(linkedRef);
        await this.runOrThrow("Apply pending Coreza migrations", "push", [...push, "--yes"],
          "Could not apply the upgrade. Review which migrations applied before retrying setup.", stageUpgrade);
        current = await this.inspectDatabase();
        const remaining = missing.filter(version => !current.versions.includes(version));
        if (remaining.length) throw new Error(`Coreza migrations still pending: ${remaining.join(", ")}.`);
        this.status.migrated = true;
      }
      if (fresh) {
        verifyFresh(current, pendingFresh);
        this.lineage = { lineage: "fresh-bootstrap", manifest: manifest.identity };
      } else {
        this.verifyDatabaseContract(current, requiresArchiveContract || current.versions.includes(legacyVersions[1]));
      }
      this.retainSupabaseCredentials();
      console.log("Existing project: database schema verified.");
      return current.versions;
    }

    if (this.ui && this.usesExistingProject() &&
        await this.ui.ask(`Apply the initial Coreza schema to the unused Supabase project ${linkedRef}?`, { kind: "confirm" }) !== true) {
      throw new Error("Setup stopped before applying the Coreza schema.");
    }
    if (!empty(await this.inspectDatabase())) {
      throw new Error("Project changed during setup. Rerun setup to inspect the existing project.");
    }
    this.retainSupabaseCredentials();
    this.recordPhase("migration-intent");
    if (!empty(await this.inspectDatabase())) {
      this.recordPhase("recovery-required");
      throw new Error("Project changed after bootstrap intent was recorded. Review docs/SETUP.md before continuing.");
    }
    try {
      await this.runOrThrow(
        "Apply current fresh-install schema",
        "push", ["db", "push", `--remote=${linkedRef}`, "--yes", "--skip-vault"],
        "Fresh schema application failed. Inspect the database and docs/SETUP.md; verify what applied before retrying.",
        stage(manifest.files),
      );
    } catch (error) {
      error.migrationInterrupted = true;
      throw error;
    }
    this.status.migrated = true;
    const current = await this.inspectDatabase();
    verifyFresh(current, true);
    return current.versions;
  }

  async validateSetup() {
    console.log("\n🔍 Validating setup...");
    const errors = [];
    const warnings = [];

    const requiredFiles = [
      { path: ".env", description: "Frontend environment file" },
      { path: "coreza-backend/.env", description: "Backend environment file" },
      { path: "supabase/config.toml", description: "Supabase configuration" },
      { path: baselinePath, description: "Database schema" },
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
    console.log(`  Supabase dashboard: https://supabase.com/dashboard/project/${this.config.projectId}`);
    if (this.status.linked) console.log("  ✅ Supabase project linked");
    if (this.status.migrated) console.log("  ✅ Fresh database schema applied");
    if (this.status.schemaVerified) console.log("  ✅ Current database schema verified");

    console.log("\n🚀 Next Steps:");
    console.log("1. Start the frontend: npm run dev");
    console.log("2. Start the backend: cd coreza-backend && npm run dev");
    console.log(
      "3. Start market-stream-service: cd coreza-backend/market-stream-service && npm run dev",
    );
    console.log("4. Open http://localhost:8080 to access the platform (or the configured Vite port)");
    console.log("To start all three services and open the frontend: node setup/setup.js --start-services");

    console.log("\n🔐 Security Notes:");
    console.log(
      "• Keep any retained access token or database password in private setup-only storage.",
    );
    console.log("• Keep SUPABASE_SECRET_KEY in the backend and market-stream environment files.");
    console.log(
      "• If a secret was pasted into logs/chat, rotate it from the Supabase dashboard.",
    );
  }
}

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--startup") {
    const setup = new CorezaSetup();
    Promise.resolve().then(() => validateStartup(setup.projectRoot))
      .then(() => setup.checkAndStartRedis({ overrides: process.env })).catch(error => {
      console.error(`Startup validation failed: ${error.message}`);
      process.exitCode = 1;
    });
  } else if (args.length === 1 && args[0] === "--start-services") {
    const setup = new CorezaSetup();
    const launcher = require("./launch-services");
    Promise.resolve().then(() => validateStartup(setup.projectRoot, launcher.launchEnvironment())).then(() => launcher.launchServices(setup.projectRoot, { progress: console.log })).then(result => {
      console.log(`All three services passed startup checks. Frontend browser launch requested at http://localhost:${result.frontendPort}.`);
    }).catch(error => { console.error(`Startup failed: ${error.message}`); process.exitCode = 1; });
  } else if (args.every(arg => ["--wizard", "--no-start", "--replace-supabase-token", "--replace-supabase-password"].includes(arg))) {
    new CorezaSetup({ wizard: args.includes("--wizard"), noStart: args.includes("--no-start"), replaceToken: args.includes("--replace-supabase-token"), replacePassword: args.includes("--replace-supabase-password") }).run();
  } else {
    console.error("Use node setup/setup.js [--startup | --start-services | --wizard [--no-start] | --replace-supabase-token | --replace-supabase-password].");
    process.exitCode = 1;
  }
}

module.exports = CorezaSetup;
