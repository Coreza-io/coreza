const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { createHash, randomBytes, randomUUID, webcrypto } = require("node:crypto");
const { setTimeout: sleep } = require("node:timers/promises");
const { validateCredentialRows, verifyCredentialKey } = require("../supabase-encryption-verification");
const { createSupabaseManagement } = require("../supabase-management");
const { runSetupCli } = require("../setup-child-process");
const { withCliHome } = require("../supabase-cli-home");

const project = "a".repeat(20);
const user = "00000000-0000-4000-8000-000000000001";

async function credential(master, index, asHex) {
  const key = await webcrypto.subtle.importKey("raw", master, "HKDF", false, ["deriveKey"]);
  const derived = await webcrypto.subtle.deriveKey({
    name: "HKDF", hash: "SHA-256", salt: Buffer.from(`coreza-salt-${user}`),
    info: Buffer.from("coreza-credentials-v1"),
  }, key, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
  const iv = randomBytes(12);
  const encrypted = Buffer.from(await webcrypto.subtle.encrypt({
    name: "AES-GCM", iv,
  }, derived, Buffer.from('{"apiKey":"synthetic"}')));
  const encode = value => asHex ? "\\x" + value.toString("hex") : value.toString("base64");
  return {
    id: `00000000-0000-4000-8000-00000000000${index}`, user_id: user,
    enc_payload: encode(encrypted.subarray(0, -16)), iv: encode(iv), auth_tag: encode(encrypted.subarray(-16)),
    enc_version: 2, key_ref: "user:v2", key_algo: "AES-256-GCM", is_encrypted: true,
    oversized: false, wrapped: false,
  };
}

test("verifies all Web Crypto credentials in hex and base64, and rejects wrong or mixed keys", async () => {
  const key = randomBytes(32);
  const other = randomBytes(32);
  const first = await credential(key, 1, true);
  const second = await credential(key, 2, false);
  const rows = validateCredentialRows([first, second]);
  assert.equal(verifyCredentialKey(rows, key.toString("base64")), true);
  assert.equal(verifyCredentialKey(rows, other.toString("base64")), false);
  assert.throws(() => verifyCredentialKey([first, { ...second, auth_tag: randomBytes(16).toString("base64") }],
    key.toString("base64")), /mixed keys or corrupted data/);
  assert.throws(() => validateCredentialRows([first, { ...second, is_encrypted: false }]), /malformed or unsupported/);
  assert.throws(() => validateCredentialRows([first, { ...second, enc_payload: "\\x1g" }]), /malformed or unsupported/);
  assert.throws(() => validateCredentialRows(Array(257).fill(first)), /setup limit/);
});

test("credential inventory projects ciphertext only and refuses RLS-filtered or oversized responses", async () => {
  let response = [{ all_rows_visible: false, credential_rows: [] }];
  const api = createSupabaseManagement("sbp_synthetic", { fetchImpl: async (url, request) => {
    assert.ok(url.endsWith("/database/query/read-only"));
    const { query } = JSON.parse(request.body);
    assert.match(query, /row_security_active/);
    assert.match(query, /ORDER BY id LIMIT 257/);
    assert.doesNotMatch(query, /client_json|token_json|service_type/);
    return Response.json(response);
  } });
  await assert.rejects(api.inspectEncryptedCredentials(project), /access to all encrypted/);
  response = [{ all_rows_visible: true, credential_rows: [] }];
  assert.deepEqual(await api.inspectEncryptedCredentials(project), []);
  response = "x".repeat(9 * 1024 * 1024);
  await assert.rejects(api.inspectEncryptedCredentials(project), /response limit/);
});

test("encryption policy verifies before accepting a replacement and blocks publication if rows change", async t => {
  const CorezaSetup = require("../setup");
  const key = randomBytes(32);
  const other = randomBytes(32);
  let rows = [await credential(key, 1, true)];
  t.mock.method(globalThis, "fetch", async () => Response.json([{ all_rows_visible: true, credential_rows: rows }]));
  const setup = new CorezaSetup();
  setup.config.supabaseAccessToken = "sbp_synthetic";
  const answers = [other.toString("base64"), key.toString("base64")];
  setup.ui = {
    signal: new AbortController().signal,
    ask: async (label, options) => {
      assert.equal(options.kind, "password");
      assert.ok(!label.includes(key.toString("base64")));
      return answers.shift();
    },
  };
  await setup.verifyProjectEncryption(project);
  assert.equal(answers.length, 0);
  assert.equal(setup.config.encryptionKey, key.toString("base64"));
  rows = [await credential(other, 1, true)];
  await assert.rejects(setup.verifyProjectEncryption(project, undefined, false), /Restore the original/);
  assert.equal(setup.config.encryptionKey, key.toString("base64"));
});

test("an interrupted bootstrap with a confirmed remote ledger does not push again", async t => {
  const CorezaSetup = require("../setup");
  const { bootstrapManifest } = require("../bootstrap-manifest");
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "coreza-resume-test-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  fs.mkdirSync(path.join(scratch, "setup"));
  fs.mkdirSync(path.join(scratch, "supabase", "migrations"), { recursive: true });
  fs.writeFileSync(path.join(scratch, "setup", "database-schema.sql"), "-- fixture");
  fs.writeFileSync(path.join(scratch, "supabase", "migrations", "20261209090000_backtest_history_archive.sql"), "-- fixture");
  fs.writeFileSync(path.join(scratch, "supabase", "config.template.toml"), 'project_id = "{{PROJECT_ID}}"');
  const manifest = bootstrapManifest(scratch).identity;
  const setup = new CorezaSetup();
  setup.projectRoot = scratch;
  setup.config.projectId = project;
  setup.installation = { state: { phase: "migration-intent", lineage: "fresh-bootstrap", manifest } };
  const confirmed = { public_objects: 1, history_present: true, versions: manifest.versions, missing: [], archive_missing: [] };
  setup.verifySupabaseConnection = async () => project;
  setup.inspectDatabase = async () => confirmed;
  setup.retainSupabaseCredentials = () => {};
  setup.runOrThrow = () => assert.fail("bootstrap attempted another push");
  await setup.runSupabaseCli(confirmed, true);
  assert.equal(setup.status.schemaVerified, true);
});

test("owned CLI homes clean up normal exits, timeouts and aborts", { skip: process.platform === "win32" }, async t => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "coreza-cli-safety-test-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  fs.writeFileSync(path.join(scratch, "npx"), '#!/bin/sh\ncase "$1" in\n  normal) exit 0 ;;\n  stall) /bin/sleep 30 & wait ;;\nesac\n', { mode: 0o700 });

  for (const scenario of ["normal", "timeout", "abort"]) {
    const abort = new AbortController();
    let directory;
    const run = withCliHome(scratch, "list", home => {
      directory = home.directory;
      return runSetupCli([scenario === "normal" ? "normal" : "stall"], {
        home, cwd: scratch, env: { PATH: scratch }, signal: abort.signal,
        label: "fixture", timeout: scenario === "timeout" ? 80 : 4_000,
      });
    });
    if (scenario === "normal") assert.equal(await run, 0);
    else if (scenario === "timeout") await assert.rejects(run, /timed out/);
    else {
      const rejected = assert.rejects(run, /fixture aborted/);
      await sleep(80);
      abort.abort(new Error("fixture aborted"));
      await rejected;
    }
    assert.ok(directory && !fs.existsSync(directory));
  }
  let launchDirectory;
  await assert.rejects(withCliHome(scratch, "list", home => {
    launchDirectory = home.directory;
    return runSetupCli(["noop"], { home, cwd: scratch, env: { PATH: path.join(scratch, "absent") }, label: "fixture", timeout: 100 });
  }), /Could not launch/);
  assert.ok(launchDirectory && !fs.existsSync(launchDirectory));
});

test("recovery removes verified inactive homes and preserves ambiguous or unrelated homes", { skip: process.platform === "win32" }, async t => {
  const base = fs.realpathSync("/tmp");
  const scratch = fs.mkdtempSync(path.join(base, "coreza-owner-test-"));
  const hash = createHash("sha256").update(scratch).digest("hex").slice(0, 16);
  const orphan = randomUUID();
  const ambiguousId = randomUUID();
  const unrelated = path.join(base, `coreza-cli-${randomUUID()}`);
  const deadPid = 0x7fffffff;
  const inactive = path.join(base, `coreza-supabase-${hash}-${deadPid}-${orphan}-list`);
  const ambiguous = path.join(base, `coreza-supabase-${hash}-${deadPid}-${ambiguousId}-login`);
  t.after(() => {
    for (const dir of [scratch, inactive, ambiguous, unrelated]) fs.rmSync(dir, { recursive: true, force: true });
  });
  for (const dir of [inactive, unrelated]) fs.mkdirSync(dir, { mode: 0o700 });
  fs.writeFileSync(path.join(inactive, "owner.json"), JSON.stringify({
    version: 1, id: orphan, operation: "list", setupPid: deadPid, setupIdentity: null,
    createdAt: 1, phase: "stopped",
  }), { mode: 0o600 });
  await withCliHome(scratch, "version", () => {});
  assert.equal(fs.existsSync(inactive), false);
  assert.equal(fs.existsSync(unrelated), true);
  fs.mkdirSync(ambiguous, { mode: 0o700 });
  await assert.rejects(withCliHome(scratch, "version", () => assert.fail("unexpected work")), /Could not verify ownership/);
  assert.ok(fs.existsSync(ambiguous));
});


test("CLI diagnostics return only fixed categories even when output contains secrets", () => {
  const { createCliDiagnostics } = require("../supabase-cli-diagnostics");
  for (const [output, category] of [
    ["npm error npx canceled due to missing packages and no YES option", "cli-cache"],
    ["Authorization failed for the access token and project ref pair", "api-auth"],
    ["password authentication failed for user postgres", "database-auth"],
    ["connect ECONNREFUSED", "network"],
    ["Access is denied.", "local-files"],
    ["Anon key not found.", "project-state"],
    ["unknown flag --workdir", "cli-config"],
    ["unrecognized provider response", "unknown"],
  ]) {
    const capture = createCliDiagnostics();
    capture.stderr(Buffer.from(output + " sbp_synthetic_secret postgres://user:password@host/db"));
    const result = capture.finish();
    assert.equal(result.category, category);
    assert.doesNotMatch(JSON.stringify(result), /sbp_synthetic_secret|postgres:\/\/user|user:password/);
  }
});

test("link failure does not prompt for a database password; list failure can", async t => {
  const CorezaSetup = require("../setup");
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "coreza-link-retry-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  fs.mkdirSync(path.join(scratch, "supabase", ".temp"), { recursive: true });
  fs.writeFileSync(path.join(scratch, "supabase", ".temp", "project-ref"), project);
  const setup = new CorezaSetup();
  setup.projectRoot = scratch;
  setup.config.projectId = project;
  let links = 0;
  let lists = 0;
  let passwords = 0;
  setup.runOrThrow = async (_label, operation) => {
    if (operation === "link" && ++links === 1) throw Object.assign(new Error("link failed"), { cliOperation: "link", cliDiagnostic: "api-auth" });
    if (operation === "list" && ++lists === 1) throw Object.assign(new Error("list failed"), { cliOperation: "list", cliDiagnostic: "database-auth" });
  };
  setup.collectDatabasePassword = async () => { passwords++; };
  setup.ui = { signal: new AbortController().signal, ask: async (_label, { options }) => {
    if (links === 1) {
      assert.ok(!options.some(option => option.value === "password"));
      return "retry";
    }
    assert.ok(options.some(option => option.value === "password"));
    return "password";
  } };
  assert.equal(await setup.verifySupabaseConnection(), project);
  assert.equal(links, 2);
  assert.equal(lists, 2);
  assert.equal(passwords, 1);
});


test("browser CLI prompt accepts only the pinned official login URL and handles chunked retries", () => {
  const { createLoginPromptParser, validVerificationCode } = require("../supabase-cli-login-prompt");
  const name = "Coreza-00000000-0000-4000-8000-000000000001";
  const url = "https://supabase.com/dashboard/cli/login?session_id=00000000-0000-4000-8000-000000000002&token_name=" + name + "&public_key=04" + "ab".repeat(64);
  const parser = createLoginPromptParser(name);
  assert.equal(parser.feed(url.slice(0, 100)), undefined);
  assert.equal(parser.feed(url.slice(100) + "\r\nEnter your verifi"), undefined);
  assert.deepEqual(parser.feed("\x1b[32mcation code:\x1b[0m"), { url, attempt: 1 });
  assert.equal(parser.feed("Enter your verification code:"), undefined);
  parser.submitted();
  assert.equal(parser.feed("Enter your verification code: 1234"), undefined);
  assert.deepEqual(parser.feed("\nRetry (1/2): Enter your verification code:"), { url, attempt: 2 });
  parser.submitted();
  assert.deepEqual(parser.feed("Retry (2/2): Enter your verification code:"), { url, attempt: 3 });
  parser.submitted();
  assert.equal(parser.feed("Retry (3/2): Enter your verification code:"), undefined);
  const untrusted = createLoginPromptParser(name);
  assert.equal(untrusted.feed(url.replace("supabase.com", "supabase.example") + "\nEnter your verification code:"), undefined);
  assert.equal(validVerificationCode(" 2673251e "), true);
  for (const bad of ["", "a\nb", "a;ls", "sbp_secret", "\x1b[31m", "a".repeat(33)]) assert.equal(validVerificationCode(bad), false);
});


test("all pinned CLI invocations use npm yes without adding Supabase mutation consent", () => {
  const { cliArguments } = require("../supabase-cli-auth");
  const commands = {
    version: ["--version"],
    login: ["login", "--no-browser"],
    link: ["link", "--project-ref", project],
    list: ["migration", "list", "--remote=" + project],
    push: ["db", "push", "--remote=" + project, "--yes", "--skip-vault"],
  };
  for (const [operation, args] of Object.entries(commands)) {
    assert.deepEqual(cliArguments(operation, args), ["--yes", "supabase@3.0.0",
      ...(operation === "version" ? [] : ["--profile", "supabase", "--workdir", "."]), ...args]);
  }
});

test("verification codes cannot contain trailing terminal controls", () => {
  const { validVerificationCode } = require("../supabase-cli-login-prompt");
  for (const value of ["abc\r", "abc\n", "\tabc", "abc\x00", "abc\x1b", " ".repeat(65) + "abc", true]) {
    assert.equal(validVerificationCode(value), false);
  }
});

test("browser PTY forwards only submitted codes, handles CLI retry and dismisses prompt at exit", async () => {
  const { runBrowserLogin } = require("../supabase-cli-browser-login");
  const tokenName = "Coreza-00000000-0000-4000-8000-000000000001";
  const url = "https://supabase.com/dashboard/cli/login?session_id=00000000-0000-4000-8000-000000000002&token_name=" + tokenName + "&public_key=04" + "ab".repeat(64);
  const writes = [];
  let data, exit, dismissed = 0, stopped = 0;
  const terminal = {
    pid: 0x7fffffff,
    onData(fn) { data = fn; return { dispose() {} }; },
    onExit(fn) { exit = fn; return { dispose() {} }; },
    write(value) {
      writes.push(value);
      queueMicrotask(() => {
        if (writes.length === 1) data("Retry (1/2): Enter your verification code:");
        else exit({ exitCode: 0 });
      });
    },
  };
  const attempts = [];
  const run = runBrowserLogin({ spawn: () => terminal }, ["--yes", "supabase@3.0.0", "login"], {
    home: { tokenName, starting() {}, running() { return null; }, stopped() { stopped++; } },
    cwd: process.cwd(), env: {}, timeout: 5000,
    signal: new AbortController().signal,
    requestCode: async (link, attempt) => { assert.equal(link, url); attempts.push(attempt); return attempt === 1 ? "1234abcd" : "5678abcd"; },
    dismissPrompt: () => { dismissed++; },
    progress() {},
  });
  data(url + "\r\nEnter your verification code:");
  assert.equal(await run, 0);
  assert.deepEqual(attempts, [1, 2]);
  assert.deepEqual(writes, ["1234abcd\r", "5678abcd\r"]);
  assert.equal(dismissed, 1);
  assert.equal(stopped, 1);
});


test("automatic service launch uses distinct service folders and an allowlisted environment", () => {
  const { services, launchEnvironment } = require("../launch-services");
  assert.deepEqual(services.map(service => service.directory), [".", "coreza-backend", "coreza-backend/market-stream-service"]);
  assert.deepEqual(launchEnvironment({
    PATH: "/bin", HOME: "/home/user", SUPABASE_ACCESS_TOKEN: "sbp_example",
    SUPABASE_DB_PASSWORD: "secret", SUPABASE_SECRET_KEY: "secret",
    COREZA_ENCRYPTION_KEY: "secret", VITE_SUPABASE_SECRET_KEY: "secret", NPM_TOKEN: "secret",
  }), { PATH: "/bin", HOME: "/home/user" });
  const workspace = JSON.parse(fs.readFileSync(path.join(__dirname, "../../Coreza.code-workspace"), "utf8"));
  const tasks = workspace.tasks.tasks;
  assert.deepEqual(tasks.find(task => task.label === "Coreza: Start all services").dependsOn, services.map(service => service.title));
  assert.equal(tasks.some(task => task.runOptions?.runOn === "folderOpen"), false);
  for (const service of services) {
    const manual = tasks.find(task => task.label === service.title);
    assert.deepEqual(manual.args.slice(-2), ["--service", service.id]);
    assert.equal(manual.presentation.panel, "dedicated");
    assert.equal(tasks.some(task => task.label === service.title + " (requested startup)"), false);
  }
});


test("wizard defaults directly to CLI consent even with saved alternative credentials", async () => {
  const CorezaSetup = require("../setup");
  const keys = ["COREZA_SETUP_SUPABASE_AUTH_MODE", "SUPABASE_ACCESS_TOKEN"];
  const previous = keys.map(key => process.env[key]);
  try {
    keys.forEach(key => delete process.env[key]);
    for (const saved of ["cli", "pat", "oauth", undefined]) {
      const setup = new CorezaSetup();
      setup.setupLocalSnapshot = { values: { SUPABASE_SETUP_AUTH_MODE: saved } };
      if (saved === "pat") setup.config.supabaseAccessToken = "sbp_example";
      const prompts = [];
      setup.ui = { signal: new AbortController().signal, progress() {},
        ask: async (label, options) => { prompts.push(options.kind); return false; } };
      setup.prepareBrowserLoginBridge = async () => assert.fail("Declining must not start native bridge installation");
      await assert.rejects(setup.configureAuthentication("", project), /sign-in declined/);
      assert.equal(setup.authMode, "cli");
      assert.deepEqual(prompts, ["consent"]);
    }
    const setup = new CorezaSetup();
    setup.setupLocalSnapshot = { values: {} };
    setup.ui = { signal: new AbortController().signal, progress() {},
      ask: async (_label, options) => { assert.equal(options.kind, "consent"); return true; } };
    let attempts = 0;
    setup.prepareBrowserLoginBridge = async () => { attempts++; throw new Error("Synthetic bridge failure"); };
    await assert.rejects(setup.configureAuthentication("", project), /COREZA_SETUP_SUPABASE_AUTH_MODE=cli-terminal/);
    assert.equal(attempts, 1);

    for (const mode of ["pat", "oauth"]) {
      process.env.COREZA_SETUP_SUPABASE_AUTH_MODE = mode;
      const advanced = new CorezaSetup();
      advanced.setupLocalSnapshot = { values: {} };
      advanced.ui = { ask: async () => assert.fail("Unexpected method selector") };
      let called = 0;
      advanced.collectPersonalAccessToken = async () => { assert.equal(mode, "pat"); called++; };
      advanced.configureOAuth = async () => { assert.equal(mode, "oauth"); called++; };
      await advanced.configureAuthentication("", project);
      assert.equal(advanced.authMode, mode);
      assert.equal(called, 1);
    }
  } finally {
    keys.forEach((key, i) => previous[i] === undefined ? delete process.env[key] : process.env[key] = previous[i]);
  }
});


test("launch requests are per-service, one-shot and expire", t => {
  const { queueRequests, consumeRequest, clearRequests, requestActive } = require("../service-startup");
  const { services } = require("../launch-services");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "coreza-service-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const now = Date.now();
  assert.equal(consumeRequest(root, "frontend", now), null);
  const first = queueRequests(root, now);
  assert.throws(() => queueRequests(root, now), /pending/);
  for (const service of services) {
    assert.deepEqual(consumeRequest(root, service.id, now + 1000), first);
    assert.equal(consumeRequest(root, service.id, now + 1000), null);
  }
  clearRequests(root, first);
  const second = queueRequests(root, now);
  assert.equal(consumeRequest(root, "backend", now + 11 * 60_000), null);
  const claimed = consumeRequest(root, "frontend", now);
  assert.deepEqual(claimed, second);
  assert.equal(requestActive(root, claimed, now), true);
  clearRequests(root, second);
  assert.equal(requestActive(root, claimed, now), false);
  assert.equal(consumeRequest(root, "frontend", now), null);
});

test("manual and automatic startup share a service lock and acknowledgement", t => {
  const { acquireServiceLock, acknowledged } = require("../service-startup");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "coreza-service-lock-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const lock = acquireServiceLock(root, "backend");
  assert.throws(() => acquireServiceLock(root, "backend"), /startup lock/);
  const batch = randomUUID();
  assert.equal(acknowledged(root, "backend", batch), false);
  lock.started(process.pid, batch);
  assert.equal(acknowledged(root, "backend", batch), true);
  assert.equal(acknowledged(root, "backend", randomUUID()), false);
  lock.release();
  acquireServiceLock(root, "backend").release();
});

test("terminal detection selects integrated tasks only when invoked in VS Code", () => {
  const { startupMode, windowsLaunchSpec, services } = require("../launch-services");
  assert.equal(startupMode({ TERM_PROGRAM: "vscode" }), "vscode");
  assert.equal(startupMode({ TERM_PROGRAM: "Windows_Terminal" }), "external");
  assert.equal(startupMode({}), "external");
  for (const service of services) assert.ok(windowsLaunchSpec(service).args[3].includes("--requested-service " + service.id));
});

test("Redis readiness uses dedicated and fallback URLs, TLS and Sentinel settings", () => {
  const { redisOptions } = require("../service-startup");
  const [queue, options] = redisOptions({ REDIS_QUEUE_URL: "redis://localhost:6380 --tls", REDIS_URL: "redis://localhost:6379" }, "queue");
  assert.equal(queue, "redis://localhost:6380");
  assert.equal(options.tls.rejectUnauthorized, true);
  assert.equal(redisOptions({ REDIS_URL: "redis://localhost:6379" }, "cache")[0], "redis://localhost:6379");
  const [sentinel] = redisOptions({ REDIS_SENTINEL_HOSTS: "localhost:26379", REDIS_SENTINEL_MASTER_QUEUE: "queue" }, "queue");
  assert.equal(sentinel.name, "queue");
  assert.deepEqual(sentinel.sentinels, [{ host: "localhost", port: 26379 }]);
});


test("local editor bridge accepts only a current request matching a terminal ancestor", () => {
  const { validEditorRequest, terminalEnv } = require("../vscode-bridge/extension");
  const record = { batch: randomUUID(), createdAt: 1000, editor: {
    version: 2, callerPid: 123, terminalPids: [456, 789], node: process.execPath,
  } };
  assert.equal(validEditorRequest(record, [456], 2000), true);
  assert.equal(validEditorRequest(record, [999], 2000), false);
  assert.equal(validEditorRequest(record, [456], 1000 + 11 * 60_000), false);
  assert.equal(validEditorRequest({ ...record, editor: { ...record.editor, node: path.resolve("malicious.exe") } }, [456], 2000), false);
  assert.equal(terminalEnv(process.execPath, { PATH: "/bin", SUPABASE_ACCESS_TOKEN: "secret" }).SUPABASE_ACCESS_TOKEN, undefined);
});

test("local VSIX contains only the fixed extension package and manifest entries", t => {
  const { buildVsix, crc32 } = require("../vscode-bridge/build-vsix");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "coreza-vsix-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "bridge.vsix");
  buildVsix(file);
  const bytes = fs.readFileSync(file);
  let offset = 0;
  const entries = [];
  while (bytes.readUInt32LE(offset) === 0x04034b50) {
    const size = bytes.readUInt32LE(offset + 18), length = bytes.readUInt16LE(offset + 26);
    const name = bytes.subarray(offset + 30, offset + 30 + length).toString();
    const data = bytes.subarray(offset + 30 + length, offset + 30 + length + size);
    assert.equal(crc32(data), bytes.readUInt32LE(offset + 14));
    entries.push(name);
    offset += 30 + length + size;
  }
  assert.deepEqual(entries, ["[Content_Types].xml", "extension.vsixmanifest", "extension/package.json", "extension/extension.js", "extension/process-ancestry.js"]);
  assert.equal(bytes.readUInt32LE(offset), 0x02014b50);
});


test("editor ancestry is derived from the live process table and bounded against cycles", () => {
  const { ancestorsFromTable } = require("../vscode-bridge/process-ancestry");
  assert.deepEqual(ancestorsFromTable(123, "123 456\n456 789\n789 0\n"), [456, 789]);
  assert.deepEqual(ancestorsFromTable(123, "123 456\n456 123\n"), [456]);
  assert.deepEqual(ancestorsFromTable(123, "999 456\n"), []);
});
test("editor startup records become inactive when their requesting process is gone", t => {
  const { queueRequests, requestActive, clearRequests } = require("../service-startup");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "coreza-editor-request-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const record = queueRequests(root, Date.now(), { callerPid: 0 });
  assert.equal(requestActive(root, record), false);
  clearRequests(root, record);
});


test("editor bridge creates exactly two terminals in the originating window and does not replay", async t => {
  const { startBridge } = require("../vscode-bridge/extension");
  const { queueRequests, clearRequests } = require("../service-startup");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "coreza-editor-bridge-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "setup"));
  fs.writeFileSync(path.join(root, "setup", "launch-services.js"), "");
  const terminalPid = process.pid === 456 ? 457 : 456;
  const record = queueRequests(root, Date.now(), {
    version: 2, callerPid: process.pid, terminalPids: [terminalPid], node: process.execPath,
  });
  const launches = [];
  const state = new Map();
  let prompts = 0;
  const context = { subscriptions: [], workspaceState: {
    get: key => state.get(key), update: async (key, value) => { state.set(key, value); },
  } };
  const vscode = {
    env: {},
    workspace: { isTrusted: true, workspaceFolders: [{ uri: { scheme: "file", fsPath: root } }] },
    window: { terminals: [{ processId: Promise.resolve(terminalPid) }],
      showWarningMessage: async () => { prompts++; return "Allow this workspace"; },
      createTerminal: options => { launches.push(options); return { show() {} }; },
    },
    commands: { registerCommand: () => ({ dispose() {} }) },
  };
  const wrong = startBridge(context, vscode, { poll: false, getParents: async () => [999] });
  await wrong.scan();
  assert.equal(launches.length, 0);
  assert.equal(prompts, 0);
  vscode.workspace.isTrusted = false;
  await startBridge(context, vscode, { poll: false, getParents: async () => [terminalPid] }).scan();
  assert.equal(launches.length, 0);
  vscode.workspace.isTrusted = true;
  const right = startBridge(context, vscode, { poll: false, getParents: async () => [terminalPid] });
  await right.scan();
  await right.scan();
  assert.equal(prompts, 0);
  assert.deepEqual(launches.map(item => item.name), ["Coreza Backend", "Coreza Market Stream"]);
  assert.deepEqual(launches.map(item => item.shellArgs.slice(-2)), [["--requested-service", "backend"], ["--requested-service", "market-stream"]]);
  assert.ok(launches.every(item => item.strictEnv && item.cwd === root));
  clearRequests(root, record);
  await right.scan();
  assert.equal(launches.length, 2);
});

test("editor bridge does not create terminals after launch batch cancellation during ancestry verification", async t => {
  const { startBridge } = require("../vscode-bridge/extension");
  const { queueRequests, clearRequests } = require("../service-startup");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "coreza-editor-cancel-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "setup"));
  fs.writeFileSync(path.join(root, "setup", "launch-services.js"), "");
  const terminalPid = process.pid === 456 ? 457 : 456;
  const record = queueRequests(root, Date.now(), {
    version: 2, callerPid: process.pid, terminalPids: [terminalPid], node: process.execPath,
  });
  const context = { subscriptions: [], workspaceState: { get: () => undefined, update: async () => assert.fail("Cancelled request must not persist approval") } };
  const vscode = { env: {}, workspace: { isTrusted: true, workspaceFolders: [{ uri: { scheme: "file", fsPath: root } }] },
    window: { terminals: [{ processId: Promise.resolve(terminalPid) }],
      showWarningMessage: async () => assert.fail("No approval prompt expected"),
      createTerminal: () => assert.fail("Cancelled request must not create terminal") },
    commands: { registerCommand: () => ({ dispose() {} }) } };
  await startBridge(context, vscode, { poll: false, getParents: async () => { clearRequests(root, record); return [terminalPid]; } }).scan();
});


test("local terminal bridge is installed automatically when missing and reused when present", async t => {
  const { ensureBridge } = require("../vscode-terminal-bridge");
  const pkg = require("../vscode-bridge/package.json");
  const installed = pkg.publisher + "." + pkg.name + "@" + pkg.version;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "coreza-auto-bridge-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const calls = [];
  let present = false;
  let temporary;
  const runCli = async (_code, args, cwd) => {
    calls.push(args[0]);
    if (args[0] === "--list-extensions") return present ? installed + "\n" : "";
    assert.deepEqual(args, ["--install-extension", "coreza-terminal-bridge.vsix"]);
    temporary = cwd;
    assert.ok(fs.statSync(path.join(cwd, args[1])).size > 0);
    present = true;
    return "";
  };
  await ensureBridge("mock-code", root, {}, { runCli });
  assert.deepEqual(calls, ["--list-extensions", "--install-extension", "--list-extensions"]);
  assert.equal(fs.existsSync(temporary), false);
  calls.length = 0;
  await ensureBridge("mock-code", root, {}, { runCli });
  assert.deepEqual(calls, ["--list-extensions"]);
});

test("automatic local bridge does not install after startup cancellation", async () => {
  const { ensureBridge } = require("../vscode-terminal-bridge");
  const controller = new AbortController();
  const calls = [];
  const runCli = async (_code, args) => {
    calls.push(args[0]);
    controller.abort(new Error("Startup cancelled"));
    return "";
  };
  await assert.rejects(ensureBridge("mock-code", process.cwd(), {}, { runCli, signal: controller.signal }), /Startup cancelled/);
  assert.deepEqual(calls, ["--list-extensions"]);
});


test("reinstall repairs only an owned regular retained setup file, preserves bytes and refreshes snapshot", t => {
  const { readFileSnapshot, repairPrivateSetupFile, assertPrivateSetupFile } = require("../private-files");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "coreza-private-reinstall-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, ".env.setup.local");
  const contents = "SUPABASE_DB_PASSWORD=synthetic-fixture\n";
  fs.writeFileSync(file, contents);
  if (process.platform === "win32") {
    // Ensure inheritance is enabled even when the CI temp directory is private.
    const script = `$ErrorActionPreference = 'Stop'; $acl = Get-Acl -LiteralPath $env:COREZA_TEST_FILE; $acl.SetOwner([System.Security.Principal.WindowsIdentity]::GetCurrent().User); $acl.SetAccessRuleProtection($false, $false); Set-Acl -LiteralPath $env:COREZA_TEST_FILE -AclObject $acl`;
    const result = require("node:child_process").spawnSync(
      path.join(process.env.SystemRoot ?? "C:\\Windows", "System32/WindowsPowerShell/v1.0/powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
      { env: { ...process.env, COREZA_TEST_FILE: file }, timeout: 10000, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  } else {
    fs.chmodSync(file, 0o644);
  }
  assert.throws(() => readFileSnapshot(file, assertPrivateSetupFile), /Restrict/);
  const repaired = readFileSnapshot(file, repairPrivateSetupFile);
  const strict = readFileSnapshot(file, assertPrivateSetupFile);
  assert.equal(repaired.contents, contents);
  assert.equal(strict.contents, contents);
  assert.equal(repaired.stat.ctimeNs, strict.stat.ctimeNs);
  if (process.platform !== "win32") assert.equal(strict.stat.mode & 0o777n, 0o600n);
  const repeated = readFileSnapshot(file, repairPrivateSetupFile);
  assert.equal(repeated.stat.ctimeNs, strict.stat.ctimeNs);
  const alias = path.join(root, "alias");
  fs.linkSync(file, alias);
  assert.throws(() => readFileSnapshot(file, repairPrivateSetupFile), /hard links/);
  assert.throws(() => readFileSnapshot(file, assertPrivateSetupFile), /hard links/);
  fs.unlinkSync(alias);
  if (process.platform !== "win32") {
    const target = path.join(root, "target");
    fs.renameSync(file, target);
    fs.symlinkSync(target, file);
    assert.throws(() => readFileSnapshot(file, repairPrivateSetupFile), /regular files/);
    assert.equal(fs.readFileSync(target, "utf8"), contents);
  }
});


test("ordinary setup-state permissions allow startup and repeated setup without weakening state validation", t => {
  const { readSetupState, writeSetupState, runtimeBinding, validateStartup } = require("../setup-state");
  const { readFileSnapshot, assertPrivateSetupFile } = require("../private-files");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "coreza-state-permissions-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, ".coreza-setup-state.json");
  fs.mkdirSync(path.join(root, "setup"));
  fs.mkdirSync(path.join(root, "supabase"));
  fs.mkdirSync(path.join(root, "coreza-backend", "market-stream-service"), { recursive: true });
  fs.writeFileSync(path.join(root, "setup", "database-contract.sql"), "select 1;\n");
  fs.writeFileSync(path.join(root, "supabase", "config.toml"), 'project_id = "' + project + '"\n');
  const url = "https://" + project + ".supabase.co";
  fs.writeFileSync(path.join(root, ".env"), [
    "VITE_SUPABASE_URL=" + url, "VITE_SUPABASE_PROJECT_ID=" + project,
    "VITE_SUPABASE_PUBLISHABLE_KEY=fixture-public",
  ].join("\n") + "\n");
  const serviceEnv = [
    "SUPABASE_URL=" + url, "SUPABASE_PROJECT_ID=" + project,
    "SUPABASE_PUBLISHABLE_KEY=fixture-public", "SUPABASE_SECRET_KEY=fixture-secret",
    "COREZA_ENCRYPTION_KEY=fixture-key", "REDIS_URL=redis://localhost:6379",
  ].join("\n") + "\n";
  fs.writeFileSync(path.join(root, "coreza-backend", ".env"), serviceEnv);
  fs.writeFileSync(path.join(root, "coreza-backend", "market-stream-service", ".env"), serviceEnv);
  const state = { version: 2, phase: "complete", lineage: "existing-project", ...runtimeBinding(root, 2, {}) };
  assert.deepEqual(readSetupState(root), {});
  assert.throws(() => validateStartup(root, {}), /publication is incomplete/);
  const fresh = writeSetupState(root, {}, state);
  assert.deepEqual(fresh.state, state);
  assert.doesNotThrow(() => validateStartup(root, {}));
  if (process.platform === "win32") {
    const script = `$ErrorActionPreference = 'Stop'; $acl = Get-Acl -LiteralPath $env:COREZA_TEST_FILE; $acl.SetAccessRuleProtection($false, $false); Set-Acl -LiteralPath $env:COREZA_TEST_FILE -AclObject $acl`;
    const result = require("node:child_process").spawnSync(
      path.join(process.env.SystemRoot ?? "C:\\Windows", "System32/WindowsPowerShell/v1.0/powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
      { env: { ...process.env, COREZA_TEST_FILE: file }, timeout: 10000, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  } else {
    fs.chmodSync(file, 0o644);
  }
  // Reproduce the old owner-only policy failure; the generic private-file policy remains strict.
  assert.throws(() => readFileSnapshot(file, assertPrivateSetupFile), /Restrict/);
  const original = readSetupState(root);
  assert.deepEqual(original.state, state);
  assert.doesNotThrow(() => validateStartup(root, {}));
  assert.doesNotThrow(() => validateStartup(root, {}));
  const unchanged = writeSetupState(root, original, state);
  assert.equal(unchanged.snapshot.stat.ctimeNs, original.snapshot.stat.ctimeNs);
  assert.throws(() => readFileSnapshot(file, assertPrivateSetupFile), /Restrict/);
  fs.appendFileSync(file, " ");
  assert.throws(() => writeSetupState(root, unchanged, { ...state, phase: "publishing" }), /changed during setup/);
  const pending = writeSetupState(root, readSetupState(root), { ...state, phase: "publishing" });
  assert.throws(() => validateStartup(root, {}), /publication is incomplete/);
  const completed = writeSetupState(root, pending, state);
  assert.doesNotThrow(() => validateStartup(root, {}));
  assert.throws(() => writeSetupState(root, completed, { ...state, contract: "invalid" }), /invalid local setup state/);
  const backendFile = path.join(root, "coreza-backend", ".env");
  const streamFile = path.join(root, "coreza-backend", "market-stream-service", ".env");
  const changedEnv = serviceEnv.replace("fixture-key", "different-key");
  fs.writeFileSync(backendFile, changedEnv);
  fs.writeFileSync(streamFile, changedEnv);
  assert.throws(() => validateStartup(root, {}), /contract or runtime binding has changed/);
  fs.writeFileSync(backendFile, serviceEnv);
  fs.writeFileSync(streamFile, serviceEnv);
  assert.doesNotThrow(() => validateStartup(root, {}));
  fs.appendFileSync(path.join(root, "setup", "database-contract.sql"), "select 2;\n");
  assert.throws(() => validateStartup(root, {}), /contract or runtime binding has changed/);

  const alias = path.join(root, "state-alias");
  fs.linkSync(file, alias);
  assert.throws(() => readSetupState(root), /hard links/);
  assert.throws(() => writeSetupState(root, completed, state), /hard links/);
  fs.unlinkSync(alias);
  if (process.platform !== "win32") {
    fs.renameSync(file, alias);
    fs.symlinkSync(alias, file);
    assert.throws(() => readSetupState(root), /regular files/);
    fs.unlinkSync(alias);
    assert.throws(() => readSetupState(root), /regular files/);
  }
});

test("reinstall invalid local keys defer to credential inventory, preserve valid originals, and never silently rotate", async t => {
  const CorezaSetup = require("../setup");
  const { validMasterKey } = require("../supabase-encryption-verification");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "coreza-key-reinstall-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stream = path.join(root, "coreza-backend", "market-stream-service");
  fs.mkdirSync(stream, { recursive: true });
  const backendFile = path.join(root, "coreza-backend", ".env");
  const streamFile = path.join(stream, ".env");
  const prior = process.env.COREZA_ENCRYPTION_KEY;
  delete process.env.COREZA_ENCRYPTION_KEY;
  t.after(() => prior === undefined ? delete process.env.COREZA_ENCRYPTION_KEY : process.env.COREZA_ENCRYPTION_KEY = prior);
  const original = randomBytes(48);
  const key = original.toString("base64");
  const wrong = randomBytes(32).toString("base64");
  let rows = [await credential(original, 1, true)];
  t.mock.method(globalThis, "fetch", async () => Response.json([{ all_rows_visible: true, credential_rows: rows }]));
  function load(a, b) {
    fs.writeFileSync(backendFile, `COREZA_ENCRYPTION_KEY=${a}\n`);
    fs.writeFileSync(streamFile, `COREZA_ENCRYPTION_KEY=${b}\n`);
    const setup = new CorezaSetup();
    setup.projectRoot = root;
    setup.provisioning = {};
    setup.loadExistingCredentials();
    setup.config.supabaseAccessToken = "sbp_synthetic";
    return setup;
  }
  const existing = load(key, key);
  existing.ui = { signal: new AbortController().signal, ask: async () => assert.fail("Matching 48-byte keys must not prompt") };
  await existing.verifyProjectEncryption(project);
  assert.equal(existing.config.encryptionKey, key);
  await existing.verifyProjectEncryption(project, undefined, false);
  const recovered = load("legacy-invalid", key);
  recovered.ui = { signal: new AbortController().signal, ask: async () => assert.fail("Original key should be reused") };
  await recovered.verifyProjectEncryption(project);
  assert.equal(recovered.config.encryptionKey, key);
  // Exercise the real environment renderer and publisher with synthetic
  // files, including preservation of unrelated settings.
  const { readRuntimeEnv, renderServiceEnv, publishPrivateEnv } = require("../backendEnv");
  for (const file of [backendFile, streamFile]) {
    fs.appendFileSync(file, "EXTRA_SETTING=preserve-me\n");
    const snapshot = readRuntimeEnv(file);
    const contents = renderServiceEnv(snapshot, "", { COREZA_ENCRYPTION_KEY: recovered.config.encryptionKey });
    publishPrivateEnv(file, snapshot, contents);
    const values = readRuntimeEnv(file).values;
    assert.equal(values.COREZA_ENCRYPTION_KEY, key);
    assert.equal(values.EXTRA_SETTING, "preserve-me");
  }
  const missing = load("legacy-invalid", "different-invalid");
  assert.equal(missing.config.encryptionKey, undefined);
  let prompts = 0;
  missing.ui = { signal: new AbortController().signal, ask: async (_label, options) => {
    assert.equal(options.kind, "password");
    return ++prompts === 1 ? wrong : key;
  }};
  await missing.verifyProjectEncryption(project);
  assert.equal(missing.config.encryptionKey, key);
  assert.equal(prompts, 2);
  const denied = load("legacy-invalid", "different-invalid");
  denied.ui = { signal: new AbortController().signal, ask: async () => assert.fail("Final verification cannot prompt") };
  await assert.rejects(denied.verifyProjectEncryption(project, undefined, false), /Restore the original/);
  // A hidden or unreadable inventory must not be treated as empty.
  t.mock.method(globalThis, "fetch", async () => Response.json([{ all_rows_visible: false, credential_rows: [] }]));
  await assert.rejects(denied.verifyProjectEncryption(project), /access to all encrypted/);
  assert.equal(denied.config.encryptionKey, undefined);
  t.mock.method(globalThis, "fetch", async () => Response.json([{ all_rows_visible: true, credential_rows: rows }]));
  rows = [];
  denied.ui.ask = async (_label, options) => { assert.equal(options.kind, "confirm"); return false; };
  await assert.rejects(denied.verifyProjectEncryption(project), /approve key generation/);
  assert.equal(denied.config.encryptionKey, undefined);
  denied.ui.ask = async () => true;
  await denied.verifyProjectEncryption(project);
  assert.ok(validMasterKey(denied.config.encryptionKey));
  assert.equal(Buffer.from(denied.config.encryptionKey, "base64").length, 32);
  assert.notEqual(denied.config.encryptionKey, key);
  assert.equal(fs.readFileSync(backendFile, "utf8"), "COREZA_ENCRYPTION_KEY=legacy-invalid\n");
  assert.throws(() => load(key, wrong), /valid service encryption keys disagree/);
  const equivalent = key.replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
  const sameKey = load(key, equivalent);
  assert.equal(sameKey.config.encryptionKey, key);
  process.env.COREZA_ENCRYPTION_KEY = equivalent;
  assert.equal(load(key, equivalent).config.encryptionKey, equivalent);
  for (const override of ["bad-override", "", "   "]) {
    process.env.COREZA_ENCRYPTION_KEY = override;
    assert.throws(() => load("legacy-invalid", key), /process environment/);
  }
  delete process.env.COREZA_ENCRYPTION_KEY;
  if (process.platform !== "win32") {
    const setupFile = path.join(root, ".env.setup.local");
    fs.writeFileSync(setupFile, "# synthetic fixture\n", { mode: 0o644 });
    fs.chmodSync(setupFile, 0o644);
    const optedOut = new CorezaSetup();
    optedOut.projectRoot = root;
    optedOut.provisioning = {};
    optedOut.retainCredentials = false;
    assert.throws(() => optedOut.loadExistingCredentials(), /Restrict/);
    assert.equal(fs.statSync(setupFile).mode & 0o777, 0o644);
  }
});

test("reinstall preserves a valid existing key and generates only for a genuinely unused project", async t => {
  const CorezaSetup = require("../setup");
  const { validMasterKey } = require("../supabase-encryption-verification");
  const original = randomBytes(32).toString("base64");
  const prior = process.env.COREZA_ENCRYPTION_KEY;
  delete process.env.COREZA_ENCRYPTION_KEY;
  t.after(() => prior === undefined ? delete process.env.COREZA_ENCRYPTION_KEY : process.env.COREZA_ENCRYPTION_KEY = prior);
  const unused = { public_objects: 0, history_present: false, missing: ["table:public.user_credentials"] };
  const setup = new CorezaSetup();
  setup.config.supabaseAccessToken = "sbp_synthetic";
  setup.ui = { signal: new AbortController().signal, ask: async () => assert.fail("No approval needed for an existing valid key or unused project") };
  setup.config.encryptionKey = original;
  await setup.verifyProjectEncryption(project, unused);
  assert.equal(setup.config.encryptionKey, original);
  delete setup.config.encryptionKey;
  await setup.verifyProjectEncryption(project, unused);
  const generated = setup.config.encryptionKey;
  assert.ok(validMasterKey(generated));
  assert.equal(Buffer.from(generated, "base64").length, 32);
  assert.notEqual(generated, original);
  await setup.verifyProjectEncryption(project, unused);
  assert.equal(setup.config.encryptionKey, generated);
});

test("master key shorter than 32 bytes cannot be accepted when encrypted records exist", async t => {
  const CorezaSetup = require("../setup");
  const master = randomBytes(24);
  const key = master.toString("base64");
  const rows = [await credential(master, 1, true)];
  const prior = process.env.COREZA_ENCRYPTION_KEY;
  delete process.env.COREZA_ENCRYPTION_KEY;
  t.after(() => prior === undefined ? delete process.env.COREZA_ENCRYPTION_KEY : process.env.COREZA_ENCRYPTION_KEY = prior);
  t.mock.method(globalThis, "fetch", async () => Response.json([{ all_rows_visible: true, credential_rows: rows }]));
  const setup = new CorezaSetup();
  setup.config.supabaseAccessToken = "sbp_synthetic";
  setup.ui = { signal: new AbortController().signal, ask: async (_label, options) => {
    assert.equal(options.kind, "password");
    return key;
  }};
  await assert.rejects(setup.verifyProjectEncryption(project), /Restore the original/);
  assert.equal(setup.config.encryptionKey, undefined);
});


test("project authorization probe uses a bounded read-only query and reports only safe permission identifiers", async () => {
  let response = Response.json([{ setup_access: 1 }]);
  const api = createSupabaseManagement("sbp_synthetic", { fetchImpl: async (url, options) => {
    assert.equal(url, `https://api.supabase.com/v1/projects/${project}/database/query/read-only`);
    assert.equal(options.method, "POST");
    assert.deepEqual(JSON.parse(options.body), { query: "SELECT 1 AS setup_access" });
    return response;
  }});
  await api.verifyDatabaseAccess(project);
  response = Response.json({ message: "do not echo secret abc", missing_permissions: ["database_read", "database_read", "secret abc", { bad: true }] }, { status: 403 });
  await assert.rejects(api.verifyDatabaseAccess(project), error => {
    assert.equal(error.status, 403);
    assert.match(error.message, /Missing permissions: database_read\./);
    assert.doesNotMatch(error.message, /secret abc/);
    return true;
  });
  response = new Response("x".repeat(9000), { status: 403 });
  await assert.rejects(api.verifyDatabaseAccess(project), error => error.status === 403 && !error.message.includes("xxxxx"));
  response = Response.json([{ setup_access: 0 }]);
  await assert.rejects(api.verifyDatabaseAccess(project), /Unrecognized database preflight/);
});

test("existing project wizard recovers denied database access with a new PAT and preserves runtime secrets", async t => {
  const CorezaSetup = require("../setup");
  const old = process.env.SUPABASE_ACCESS_TOKEN;
  delete process.env.SUPABASE_ACCESS_TOKEN;
  t.after(() => old === undefined ? delete process.env.SUPABASE_ACCESS_TOKEN : process.env.SUPABASE_ACCESS_TOKEN = old);
  const setup = new CorezaSetup();
  setup.authMode = "cli";
  setup.config = {
    projectId: project, supabaseAccessToken: "sbp_denied", supabaseDbPassword: "synthetic-db",
    supabaseSecretKey: "synthetic-secret", encryptionKey: "synthetic-master",
  };
  setup.verifiedOrganizations = [{ slug: "previous" }];
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const auth = options.headers.Authorization;
    requests.push({ url, auth, query: JSON.parse(options.body).query });
    assert.ok(url.endsWith(`/${project}/database/query/read-only`));
    if (auth === "Bearer sbp_denied") return Response.json({ missing_permissions: ["database_read"] }, { status: 403 });
    assert.equal(auth, "Bearer sbp_replacement");
    return requests.at(-1).query === "SELECT 1 AS setup_access"
      ? Response.json([{ setup_access: 1 }])
      : Response.json([{ all_rows_visible: true, credential_rows: [] }]);
  });
  let inspected = 0;
  setup.inspectDatabase = async ref => { assert.equal(ref, project); inspected++; return { missing: [] }; };
  const prompts = [], stages = [];
  setup.ui = { signal: new AbortController().signal, progress(step) { stages.push(step); }, ask: async (label, options) => {
    prompts.push(options.kind);
    assert.doesNotMatch(label, /sbp_denied|sbp_replacement|synthetic-secret/);
    if (options.kind === "select") {
      assert.match(label, /database_read/);
      return "pat";
    }
    assert.equal(options.kind, "password");
    assert.equal(stages.at(-1), 2, "PAT retry must display account connection stage");
    return "sbp_replacement";
  }};
  await setup.verifyExistingProjectAuthorization(project);
  assert.deepEqual(prompts, ["select", "password"]);
  assert.deepEqual(stages, [3, 2, 3]);
  assert.equal(inspected, 1);
  assert.equal(requests.length, 3);
  assert.equal(setup.authMode, "pat");
  assert.equal(setup.verifiedOrganizations, undefined);
  assert.equal(setup.config.supabaseAccessToken, "sbp_replacement");
  assert.equal(setup.config.projectId, project);
  assert.equal(setup.config.supabaseDbPassword, "synthetic-db");
  assert.equal(setup.config.supabaseSecretKey, "synthetic-secret");
  assert.equal(setup.config.encryptionKey, "synthetic-master");
});

test("existing project authorization recovery is bounded and never bypasses explicit tokens, cancellation or non-auth failures", async t => {
  const CorezaSetup = require("../setup");
  const previous = process.env.SUPABASE_ACCESS_TOKEN;
  delete process.env.SUPABASE_ACCESS_TOKEN;
  t.after(() => previous === undefined ? delete process.env.SUPABASE_ACCESS_TOKEN : process.env.SUPABASE_ACCESS_TOKEN = previous);
  let attempts = 0;
  let status = 403;
  t.mock.method(globalThis, "fetch", async () => { attempts++; return Response.json({}, { status }); });
  function create() {
    const setup = new CorezaSetup();
    setup.authMode = "cli";
    setup.config.supabaseAccessToken = "sbp_synthetic";
    setup.ui = { signal: new AbortController().signal, progress() {}, ask: async () => assert.fail("Unexpected prompt") };
    return setup;
  }
  const stopped = create();
  stopped.ui.ask = async () => "stop";
  await assert.rejects(stopped.verifyExistingProjectAuthorization(project), /HTTP 403/);
  assert.equal(stopped.config.supabaseAccessToken, "sbp_synthetic");
  const retry = create();
  let prompts = 0;
  retry.ui.ask = async () => { prompts++; return "cli"; };
  retry.configureAuthentication = async (_retention, ref, mode) => {
    assert.equal(ref, project); assert.equal(mode, "cli");
    retry.config.supabaseAccessToken = "sbp_new";
  };
  attempts = 0;
  await assert.rejects(retry.verifyExistingProjectAuthorization(project), /HTTP 403/);
  assert.equal(attempts, 3);
  assert.equal(prompts, 2);
  process.env.SUPABASE_ACCESS_TOKEN = "sbp_explicit";
  attempts = 0;
  await assert.rejects(create().verifyExistingProjectAuthorization(project), /HTTP 403/);
  assert.equal(attempts, 1);
  delete process.env.SUPABASE_ACCESS_TOKEN;
  status = 402;
  await assert.rejects(create().verifyExistingProjectAuthorization(project), /HTTP 402/);
  const cancelled = create();
  const controller = new AbortController();
  cancelled.ui.signal = controller.signal;
  controller.abort(new Error("Cancelled test"));
  await assert.rejects(cancelled.verifyExistingProjectAuthorization(project), /Cancelled test/);
});


test("master key policy accepts 32 through 96 decoded bytes with strict Base64 and verifies full key material", async () => {
  const { validMasterKey, verifyCredentialKey } = require("../supabase-encryption-verification");
  for (const length of [32, 33, 48, 64, 96]) {
    const master = randomBytes(length);
    const key = master.toString("base64");
    const rows = validateCredentialRows([await credential(master, 1, true), await credential(master, 2, false)]);
    const equivalent = key.replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
    assert.equal(validMasterKey(key), true);
    assert.equal(validMasterKey(equivalent), true);
    assert.equal(verifyCredentialKey(rows, key), true);
    assert.equal(verifyCredentialKey(rows, equivalent), true);
    assert.equal(verifyCredentialKey(rows, randomBytes(length).toString("base64")), false);
    if (length > 32) assert.equal(verifyCredentialKey(rows, master.subarray(0, 32).toString("base64")), false);
    // An otherwise decodable but noncanonical value must still fail.
    const malformed = key.slice(0, 4) + "!" + key.slice(4);
    assert.equal(validMasterKey(malformed), false);
    assert.equal(verifyCredentialKey(rows, malformed), false);
    const mixed = [rows[0], await credential(randomBytes(length), 2, false)];
    assert.throws(() => verifyCredentialKey(mixed, key), /mixed keys or corrupted data/);
  }
  for (const length of [0, 1, 24, 31, 97, 128]) {
    const key = randomBytes(length).toString("base64");
    assert.equal(validMasterKey(key), false);
    assert.equal(verifyCredentialKey([], key), false);
  }
});


test("setup lock recovers only a dead quiescent owner, never active or uncertain work", t => {
  const { acquireSetupLock } = require("../setup-state");
  const { openPrivateTemp } = require("../private-files");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "coreza-setup-lock-recovery-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, ".coreza-setup.lock");
  const lock = acquireSetupLock(root);
  assert.throws(() => acquireSetupLock(root), /already running/);
  lock.markPhase("work");
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).phase, "work");
  lock.markPhase("quiescent");
  lock();
  const deadPid = 2147483647;
  const realKill = process.kill.bind(process);
  t.mock.method(process, "kill", (pid, signal) => {
    if (pid === deadPid && signal === 0) throw Object.assign(new Error("No such process"), { code: "ESRCH" });
    return realKill(pid, signal);
  });
  function write(owner) {
    const fd = openPrivateTemp(file);
    try { fs.writeFileSync(fd, JSON.stringify(owner)); } finally { fs.closeSync(fd); }
  }
  for (const owner of [
    { pid: deadPid, nonce: randomUUID() },
    { version: 2, pid: deadPid, nonce: randomUUID(), phase: "work" },
    { version: 2, pid: process.pid, nonce: randomUUID(), phase: "quiescent" },
  ]) {
    write(owner);
    assert.throws(() => acquireSetupLock(root), /already running/);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), owner);
    fs.unlinkSync(file);
  }
  write({ version: 2, pid: deadPid, nonce: randomUUID(), phase: "quiescent" });
  const recovered = acquireSetupLock(root);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).pid, process.pid);
  recovered();
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(file + ".recovery"), false);
});


test("dependency install treats a cleanup permission warning with exit zero as nonfatal", async () => {
  const CorezaSetup = require("../setup");
  const setup = new CorezaSetup();
  let calls = 0;
  setup.runNpmWithCacheRetry = async () => {
    calls++;
    return { code: 0, cleanupPermissionWarning: true, permissionError: false };
  };
  await setup.installDependencies();
  assert.equal(calls, 3);
});

test("fatal Windows npm permission failure retries only once and still fails closed", { skip: process.platform !== "win32" }, async () => {
  const CorezaSetup = require("../setup");
  const setup = new CorezaSetup();
  let calls = 0;
  setup.runNpmWithCacheRetry = async () => {
    calls++;
    return { code: 1, permissionError: true };
  };
  await assert.rejects(setup.installDependencies(), /Dependency installation failed for frontend.*Close running Coreza services/);
  assert.equal(calls, 2);
});


test("service lock recovery distinguishes safe, live and uncertain records", () => {
  const { serviceLockRecoveryState } = require("../service-startup");
  const owner = { nonce: randomUUID(), pid: 12345, createdAt: Date.now() };
  const legacy = { ...owner, phase: "started", childPid: 12346, batch: null };
  const current = { ...owner, version: 2, phase: "prepared", ports: [8000, 8081] };
  const windows = { platform: "win32", isAlive: () => false };
  assert.equal(serviceLockRecoveryState(legacy, windows), "uncertain");
  assert.equal(serviceLockRecoveryState({ ...owner, phase: "starting" }, windows), "uncertain");
  assert.equal(serviceLockRecoveryState(current, windows), "safe");
  assert.equal(serviceLockRecoveryState({ ...current, phase: "starting" }, windows), "uncertain");
  assert.equal(serviceLockRecoveryState({ ...current, phase: "stopped" }, windows), "safe");
  assert.equal(serviceLockRecoveryState({ ...current, phase: "started", childPid: 12346, batch: null }, windows), "uncertain");
  assert.equal(serviceLockRecoveryState(legacy, { ...windows, isAlive: pid => pid === 12346 }), "active");
  assert.equal(serviceLockRecoveryState(legacy, { ...windows, isAlive: pid => pid === 12345 }), "active");
  assert.equal(serviceLockRecoveryState(legacy, { ...windows, platform: "linux", groupStopped: () => true }), "safe");
  assert.equal(serviceLockRecoveryState(legacy, { ...windows, platform: "linux", groupStopped: () => false }), "active");
  assert.equal(serviceLockRecoveryState({ ...legacy, childPid: -1 }, windows), "invalid");
});

test("stale service lock recovery checks configured and recorded ports and preserves live or changed locks", async t => {
  const { acquireServiceLock, recoverServiceLock } = require("../service-startup");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "coreza-service-recovery-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, ".coreza-service-lock-backend");
  const deadPid = 2147483647;
  const realKill = process.kill.bind(process);
  t.mock.method(process, "kill", (pid, signal) => {
    if (pid === deadPid && signal === 0) throw Object.assign(new Error("No such process"), { code: "ESRCH" });
    return realKill(pid, signal);
  });
  const owner = { version: 2, nonce: randomUUID(), pid: deadPid, createdAt: Date.now(), phase: "prepared", ports: [8001] };
  const write = record => fs.writeFileSync(file, JSON.stringify(record));
  write(owner);
  const checked = [];
  const options = { checkPort: async (id, port) => { assert.equal(id, "backend"); checked.push(port); } };
  await assert.rejects(recoverServiceLock(root, "backend", [8000, 8081], {
    checkPort: async () => { throw new Error("occupied port"); },
  }), /occupied port/);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), owner);
  assert.equal(await recoverServiceLock(root, "backend", [8000, 8081], options), true);
  assert.deepEqual(checked, [8000, 8081, 8001, 8000, 8081, 8001]);
  assert.equal(fs.existsSync(file), false);
  const lock = acquireServiceLock(root, "backend", [8000, 8081]);
  await assert.rejects(recoverServiceLock(root, "backend", [8000, 8081], options), /live or uncertain/);
  lock.starting();
  lock.started(process.pid, randomUUID());
  lock.stopped();
  lock.release();
  write({ ...owner, phase: "starting" });
  const windows = { ...options, platform: "win32" };
  await assert.rejects(recoverServiceLock(root, "backend", [8000], {
    ...windows, inspectProcesses: async () => false,
  }), /could not rule out orphaned/);
  assert.equal(fs.existsSync(file), true);
  await assert.rejects(recoverServiceLock(root, "backend", [8000], {
    ...windows, inspectProcesses: async () => { write({ ...owner, nonce: randomUUID(), pid: process.pid }); return true; },
  }), /live or uncertain/);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).pid, process.pid);
  write({ ...owner, phase: "starting" });
  let scans = 0;
  await assert.rejects(recoverServiceLock(root, "backend", [8000], {
    ...windows, inspectProcesses: async () => ++scans === 1,
  }), /could not rule out orphaned/);
  assert.equal(fs.existsSync(file), true);
  scans = 0;
  assert.equal(await recoverServiceLock(root, "backend", [8000], {
    ...windows, inspectProcesses: async () => { scans++; return true; },
  }), true);
  assert.equal(scans, 2);
  assert.equal(fs.existsSync(file + ".recovery"), false);
});

test("concurrent stale service recovery cannot remove a replacement lock", async t => {
  const { acquireServiceLock, recoverServiceLock } = require("../service-startup");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "coreza-service-race-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, ".coreza-service-lock-frontend");
  const deadPid = 2147483647;
  const realKill = process.kill.bind(process);
  t.mock.method(process, "kill", (pid, signal) => {
    if (pid === deadPid && signal === 0) throw Object.assign(new Error("No such process"), { code: "ESRCH" });
    return realKill(pid, signal);
  });
  fs.writeFileSync(file, JSON.stringify({ version: 2, nonce: randomUUID(), pid: deadPid, createdAt: Date.now(), phase: "prepared", ports: [8080] }));
  let unblock, entered;
  const paused = new Promise(resolve => { entered = resolve; });
  const resume = new Promise(resolve => { unblock = resolve; });
  let count = 0;
  const first = recoverServiceLock(root, "frontend", [8080], {
    checkPort: async () => { if (++count === 2) { entered(); await resume; } },
  });
  await paused;
  try {
    await assert.rejects(recoverServiceLock(root, "frontend", [8080], { checkPort: async () => {} }), /interrupted lock recovery/);
    assert.throws(() => acquireServiceLock(root, "frontend", [8080]), /startup lock/);
  } finally { unblock(); }
  assert.equal(await first, true);
  const next = acquireServiceLock(root, "frontend", [8080]);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).pid, process.pid);
  next.release();
});


test("dependency wizard progress advances only after successful npm operations", async () => {
  const CorezaSetup = require("../setup");
  const setup = new CorezaSetup();
  const events = [];
  setup.ui = { signal: new AbortController().signal, progress: (step, message, completed) => {
    events.push({ step, message, completed });
  }};
  let installed = 0;
  setup.runNpmWithCacheRetry = async (_command, cwd) => {
    assert.equal(events.at(-1).step, 1);
    assert.equal(events.at(-1).completed, installed + 1);
    const expected = [setup.projectRoot, path.join(setup.projectRoot, "coreza-backend"),
      path.join(setup.projectRoot, "coreza-backend", "market-stream-service")];
    assert.equal(cwd, expected[installed++]);
    return { code: 0 };
  };
  await setup.installDependencies();
  assert.equal(installed, 3);
  assert.deepEqual(events.map(e => e.completed), [1, 2, 2, 3, 3, 4]);
  assert.ok(events.every(e => e.step === 1));
});

test("failed or cancelled dependency installation does not advance to later packages", async () => {
  const CorezaSetup = require("../setup");
  for (const cancelled of [false, true]) {
    const setup = new CorezaSetup();
    const controller = new AbortController();
    const counts = [];
    setup.ui = { signal: controller.signal, progress: (_step, _message, completed) => counts.push(completed) };
    let calls = 0;
    setup.runNpmWithCacheRetry = async () => {
      calls++;
      if (cancelled) controller.abort(new Error("Synthetic cancellation"));
      return { code: cancelled ? 0 : 1 };
    };
    await assert.rejects(setup.installDependencies(), cancelled ? /Synthetic cancellation/ : /Dependency installation failed for frontend/);
    assert.equal(calls, 1);
    assert.deepEqual(counts, cancelled ? [1, 2] : [1]);
  }
});

test("setup page has four navigation steps with grouped Supabase stages and actual dependency task states", () => {
  const vm = require("node:vm");
  const html = fs.readFileSync(path.join(__dirname, "../ui/index.html"), "utf8");
  const client = fs.readFileSync(path.join(__dirname, "../ui/setup-client.js"), "utf8");
  const server = fs.readFileSync(path.join(__dirname, "../setup-ui.js"), "utf8");
  const installer = fs.readFileSync(path.join(__dirname, "../setup.js"), "utf8");
  // CLI-generated token cleanup guidance stays in the terminal, not in the
  // browser or its state payload. Remote revocation is still manual.
  assert.doesNotMatch(html, /token-revocation/);
  assert.doesNotMatch(client, /tokenRevocation|renderRevocation|token-revocation/);
  assert.doesNotMatch(server, /showTokenRevocation|tokenRevocation/);
  assert.doesNotMatch(installer, /showTokenRevocation/);
  assert.match(installer, /After setup or failed sign-in, revoke/);
  const nav = html.match(/<ol aria-label="Setup steps">([\s\S]*?)<\/ol>/)[1];
  assert.deepEqual([...nav.matchAll(/<li[^>]*>([^<]+)<\/li>/g)].map(match => match[1]),
    ["Install dependencies", "Install Redis", "Connect Supabase", "Finish setup"]);
  const navSteps = [...nav.matchAll(/<li[^>]*>([^<]+)<\/li>/g)].map(match => ({
    textContent: match[1],
    setAttribute(name, value) { this[name] = value; },
    removeAttribute(name) { delete this[name]; },
  }));
  const tasks = Array.from({ length: 4 }, () => {
    const span = {};
    return { dataset: {}, span, querySelector: () => span };
  });
  const elements = new Map();
  const context = vm.createContext({
    document: {
      querySelector: selector => {
        if (!elements.has(selector)) elements.set(selector, {});
        return elements.get(selector);
      },
      querySelectorAll: selector => selector === "#dependency-tasks li" ? tasks :
        selector === 'ol[aria-label="Setup steps"] li' ? navSteps : [],
    },
    location: { hash: "" },
    history: { replaceState() {} },
  });
  vm.runInContext(client, context);
  for (const [step, index, substage] of [
    [1, 0, ""], [2, 1, ""], [3, 2, "Connect account"], [4, 2, "Choose project"],
    [5, 2, "Configure database"], [6, 3, ""],
  ]) {
    context.renderStep({ step });
    assert.equal(elements.get("#heading").textContent, navSteps[index].textContent);
    assert.deepEqual(navSteps.map(item => item["aria-current"]), navSteps.map((_, i) => i === index ? "step" : undefined));
    assert.equal(elements.get("#supabase-stage").textContent, substage);
    assert.equal(elements.get("#supabase-stage").hidden, !substage);
  }
  // Reauthentication after project selection stays in the same top-level step.
  context.renderStep({ step: 4 });
  context.renderStep({ step: 3 });
  assert.equal(navSteps[2]["aria-current"], "step");
  assert.equal(elements.get("#supabase-stage").textContent, "Connect account");
  for (const [step, substage] of [[3, "Connect account"], [4, "Choose project"], [5, "Configure database"]]) {
    context.renderStep({ step, finished: true, success: false });
    assert.equal(elements.get("#heading").textContent, "Setup stopped");
    assert.equal(elements.get("#supabase-stage").hidden, false);
    assert.equal(elements.get("#supabase-stage").textContent, substage);
    assert.equal(navSteps[2]["aria-current"], "step");
  }
  for (const step of [0, 7, 2.5, "3", undefined]) {
    assert.throws(() => context.renderStep({ step }), /Invalid setup step/);
  }
  context.renderStep({ step: 6, finished: true, success: true });
  assert.equal(elements.get("#heading").textContent, "Setup complete");
  assert.equal(navSteps[3]["aria-current"], "step");
  context.renderDependencies({ step: 1, dependencyCompleted: 2, finished: false });
  assert.equal(elements.get("#dependency-meter").value, 2);
  assert.deepEqual(tasks.map(task => task.span.textContent), ["Done", "Done", "In progress", "Pending"]);
  context.renderDependencies({ step: 1, dependencyCompleted: 2, finished: true });
  assert.deepEqual(tasks.map(task => task.span.textContent), ["Done", "Done", "Stopped", "Pending"]);
  context.renderDependencies({ step: 2, dependencyCompleted: 4 });
  assert.equal(elements.get("#dependency-progress").hidden, true);
});


test("Windows automatic service recovery detects surviving descendants and orphaned service commands", () => {
  const { windowsServiceProcessesClear } = require("../service-startup");
  const root = "C:\\work\\coreza";
  const record = { pid: 100, childPid: 101 };
  const row = (ProcessId, ParentProcessId, Name, CommandLine) => ({ ProcessId, ParentProcessId, Name, CommandLine });
  const baseline = [
    row(0, 0, "System Idle Process", null),
    row(200, 201, "node.exe", 'node setup/setup.js --wizard'),
    row(201, 0, "powershell.exe", "powershell"),
    row(202, 0, "Code.exe", "Code.exe"),
    row(203, 202, "node.exe", "node unrelated-tool.js"),
  ];
  const clear = rows => windowsServiceProcessesClear(rows, root, record, 200);
  assert.equal(clear(baseline), true);
  for (const candidate of [
    row(100, 0, "node.exe", "node unrelated.js"),
    row(101, 0, "cmd.exe", "cmd"),
    row(300, 101, "custom-worker.exe", null),
    row(300, 999, "node.exe", 'node src/index.ts'),
    row(300, 999, "node.exe", 'node dist/index.js'),
    row(300, 999, "node.exe", '"C:\\Program Files\\nodejs\\node.exe" "' + root + '\\node_modules\\vite\\bin\\vite.js"'),
    row(300, 999, "cmd.exe", 'cmd /d /s /c "npm.cmd run dev"'),
    row(300, 999, "node.exe", null),
  ]) assert.equal(clear([...baseline, candidate]), false);
  assert.equal(clear([...baseline, row(300, 101, "helper.exe", ""), row(301, 300, "worker.exe", "")]), false);
  assert.equal(clear([]), false);
  assert.equal(clear(baseline.slice(2)), false);
  assert.equal(clear([...baseline, { ProcessId: 400 }]), false);
});


test("Windows recovery ignores verified foreign services and checkout tooling but retains ambiguous or owned work", () => {
  const { windowsServiceProcessAssessment: assess } = require("../service-startup");
  const root = "C:\\work\\coreza";
  const record = { pid: 100, childPid: 101, createdAt: 10000 };
  const row = (ProcessId, ParentProcessId, Name, CommandLine, CreatedAt) =>
    ({ ProcessId, ParentProcessId, Name, CommandLine, CreatedAt });
  const baseline = [
    row(0, 0, "System Idle Process", null, null),
    row(200, 201, "node.exe", 'node setup/setup.js --wizard', 20000),
    row(201, 202, "cmd.exe", "cmd", 1000),
    row(202, 0, "Code.exe", "Code.exe", 500),
    row(203, 202, "node.exe", 'node C:/work/coreza/node_modules/typescript/lib/tsserver.js', 15000),
    row(204, 202, "node.exe", null, 15000),
    row(205, 999, "cmd.exe", null, 1000),
    row(206, 999, "node.exe", 'node "C:/another project/node_modules/vite/bin/vite.js"', 15000),
    row(207, 202, "cmd.exe", 'cmd /c npm.cmd run dev', 15000),
    row(208, 202, "node.exe", 'node C:/work/coreza/coreza-backend/node_modules/typescript/lib/tsserver.js', 15000),
    row(209, 202, "node.exe", 'node C:/work/coreza/coreza-backend/market-stream-service/node_modules/typescript/lib/tsserver.js', 15000),
    row(210, 202, "node.exe", 'node config-tool.js C:/work/coreza/vite.config.ts', 15000),
  ];
  const result = rows => assess(rows, root, record, 200);
  assert.deepEqual(result(baseline), { clear: true });
  for (const [candidate, reason] of [
    [row(300, 999, "node.exe", 'node C:/work/coreza/node_modules/vite/bin/vite.js', 15000), "service command references this checkout"],
    [row(300, 202, "node.exe", 'node C:/work/coreza/coreza-backend/src/index.ts', 15000), "service command references this checkout"],
    [row(300, 999, "node.exe", 'C:/ProgramFiles/nodejs/node.exe ./src/index.ts', 15000), "unattributed possible orphaned service process"],
    [row(300, 999, "node.exe", null, 15000), "unidentified possible service process"],
    [row(300, 101, "helper.exe", null, 15000), "surviving service descendant"],
    [row(300, 200, "node.exe", 'node src/index.ts', 15000), "unattributed possible orphaned service process"],
    [row(300, 999, "node.exe", 'node C:/work/coreza/node_modules/tsx/dist/cli.mjs watch src/index.ts', 15000), "service command references this checkout"],
  ]) {
    assert.deepEqual(result([...baseline, candidate]), { clear: false, reason, pid: 300 });
  }
  assert.equal(result(baseline.filter(r => r.ProcessId !== 200)).reason, "incomplete process inventory");
  // A recorded PID still present is never ignored merely because it looks unrelated.
  assert.deepEqual(result([...baseline, row(101, 202, "cmd.exe", "cmd", 25000)]),
    { clear: false, reason: "recorded service process still present", pid: 101 });
});

test("automatic recovery reports safe blocker category and PID without deleting the lock", async t => {
  const { recoverServiceLock } = require("../service-startup");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "coreza-recovery-diagnostic-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, ".coreza-service-lock-frontend");
  const deadPid = 2147483647;
  const realKill = process.kill.bind(process);
  t.mock.method(process, "kill", (pid, signal) => {
    if (pid === deadPid && signal === 0) throw Object.assign(new Error("No such process"), { code: "ESRCH" });
    return realKill(pid, signal);
  });
  const owner = { nonce: randomUUID(), pid: deadPid, createdAt: Date.now(), phase: "starting" };
  fs.writeFileSync(file, JSON.stringify(owner));
  await assert.rejects(recoverServiceLock(root, "frontend", [8080], {
    platform: "win32", checkPort: async () => {},
    inspectProcesses: async () => ({ clear: false, reason: "unidentified possible service process", pid: 300 }),
  }), /Reason: unidentified possible service process \(PID 300\)/);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), owner);
});
