const { randomBytes } = require("node:crypto");
const { fork } = require("node:child_process");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");

const connectPath = "/v1/supabase/connect";
const localOrigin = "http://localhost:8787";
const baseScopes = ["organizations:read", "projects:read", "database:read", "secrets:read"];
const token = value => typeof value === "string" && /^[\x21-\x7e]{1,4096}$/.test(value);

function brokerOrigin(value = process.env.COREZA_SETUP_OAUTH_BROKER_URL || localOrigin) {
  let url;
  try { url = new URL(value); } catch { /* Explain the public configuration below. */ }
  if (!url || (url.protocol !== "https:" && url.origin !== localOrigin) ||
      url.href !== url.origin + "/" || url.username || url.password) {
    throw new Error("Use the local OAuth broker at http://localhost:8787 or set COREZA_SETUP_OAUTH_BROKER_URL to a trusted HTTPS broker origin.");
  }
  return url.origin;
}

// A local confidential OAuth app is configured by its owner, never shipped with Coreza.
async function startLocalBroker(origin, { ask, signal } = {}) {
  if (origin !== localOrigin) return undefined;
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 13)) {
    throw new Error("The local OAuth wizard requires Node.js 22.13 or higher. Use terminal PAT setup otherwise.");
  }
  let { SUPABASE_OAUTH_CLIENT_ID: clientId, SUPABASE_OAUTH_CLIENT_SECRET: clientSecret } = process.env;
  const validClientId = value => typeof value === "string" && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value);
  // Browser prompts are local, password-masked and pasteable. Keep values in
  // memory only; never assign prompted secrets to the parent environment.
  const promptCredential = async (label, secret, valid) => {
    let message = label;
    while (true) {
      signal?.throwIfAborted();
      const answer = await ask(message, secret);
      const value = typeof answer === "string" ? answer.trim() : "";
      if (valid(value)) return value;
      message = "Invalid value. " + label;
    }
  };
  if (!clientId && ask) {
    clientId = await promptCredential("Paste the Supabase Management OAuth Client ID (register your app with callback http://localhost:8787/v1/supabase/connect/callback).", false, validClientId);
  }
  if (!clientSecret && ask) {
    clientSecret = await promptCredential("Paste the Supabase Management OAuth Client Secret (hidden, not saved).", true, token);
  }
  if (!validClientId(clientId) || !token(clientSecret)) {
    throw new Error("Register a local Supabase OAuth app and run --wizard to enter its Client ID and Client Secret, or privately supply valid SUPABASE_OAUTH_CLIENT_ID and SUPABASE_OAUTH_CLIENT_SECRET environment variables. See the broker README.");
  }
  signal?.throwIfAborted();
  const capability = randomBytes(32).toString("base64url");
  // The broker needs OS/TLS settings, not the user's database or trading credentials.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    /^(?:PATH|SYSTEMROOT|WINDIR|TEMP|TMP|TMPDIR|HOME|USERPROFILE|NODE_EXTRA_CA_CERTS|NODE_USE_SYSTEM_CA|SSL_CERT_FILE|SSL_CERT_DIR)$/i.test(name)));
  const child = fork(path.join(__dirname, "..", "services", "supabase-oauth-broker", "server.cjs"), [], {
    execArgv: [],
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    env: {
      ...env,
      COREZA_OAUTH_PUBLIC_ORIGIN: localOrigin,
      COREZA_OAUTH_PORT: "8787",
      COREZA_OAUTH_LOCAL_MODE: "true",
      COREZA_OAUTH_LOCAL_CAPABILITY: capability,
      COREZA_OAUTH_SESSION_KEY: randomBytes(32).toString("base64"),
      SUPABASE_OAUTH_CLIENT_ID: clientId,
      SUPABASE_OAUTH_CLIENT_SECRET: clientSecret,
    },
  });
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
    await new Promise((resolve, reject) => {
      const finish = error => {
        clearTimeout(timer);
        child.removeListener("exit", exited);
        child.removeListener("error", failed);
        if (error) reject(error);
        else resolve();
      };
      const exited = () => finish();
      const failed = () => {
        // Closing IPC also asks the broker to exit; do not strand setup cleanup.
        try { if (child.connected) child.disconnect(); } catch { /* Already closing. */ }
        child.unref();
        finish(new Error("Could not stop the local OAuth broker."));
      };
      const timer = setTimeout(failed, 5000);
      child.once("exit", exited);
      child.once("error", failed);
      // Terminate only our own child; parent IPC disconnect is the crash fallback.
      try { child.kill(); } catch { failed(); }
    });
  };
  // Keep a listener for late child-process errors after the readiness handshake.
  child.on("error", () => {});
  try {
    await new Promise((resolve, reject) => {
      const finish = error => {
        clearTimeout(timer);
        child.removeListener("message", ready);
        child.removeListener("error", failed);
        child.removeListener("exit", failed);
        if (error) reject(error);
        else resolve();
      };
      const failed = () => finish(new Error("Could not start the local OAuth broker. Check Node.js 22.13+ and whether port 8787 is already in use."));
      const ready = message => { if (message === "coreza-oauth-ready") finish(); };
      const timer = setTimeout(failed, 10_000);
      child.on("message", ready);
      child.once("error", failed);
      child.once("exit", failed);
    });
  } catch (error) {
    await stop().catch(() => {});
    throw error;
  }
  return {
    stop,
    fetch(url, options) {
      if (!child.connected || new URL(url).origin !== localOrigin) {
        throw new Error("The local OAuth broker is unavailable.");
      }
      return fetch(url, {
        ...options,
        headers: { ...options.headers, "X-Coreza-Local-Broker": capability },
      });
    },
  };
}

function validateBundle(value) {
  if (!value || !token(value.accessToken) || !token(value.refreshToken) ||
      !Number.isSafeInteger(value.expiresAt) || value.expiresAt <= 0 || value.expiresAt > Date.now() + 86_400_000 ||
      typeof value.scope !== "string" || !/^[a-z:_ .\-]{1,2048}$/.test(value.scope) ||
      !(value.projects === null || (Array.isArray(value.projects) && value.projects.length <= 100 &&
        value.projects.every(ref => typeof ref === "string" && /^[a-z]{20}$/.test(ref)))) ||
      (value.org != null && (typeof value.org !== "string" || !/^[\w-]{1,256}$/.test(value.org)))) {
    throw new Error("The Supabase OAuth grant response was not recognized. Reconnect or use a PAT.");
  }
  return value;
}

function assertGrant(bundle, project) {
  const scopes = new Set(bundle.scope.split(/\s+/));
  const required = project ? baseScopes : [...baseScopes, "projects:write"];
  if (required.some(scope => !scopes.has(scope))) {
    throw new Error("The Supabase OAuth grant is missing required setup permissions. Reconnect with the appropriate grant or use a PAT.");
  }
  if (bundle.projects !== null && (!project || !bundle.projects.includes(project))) {
    throw new Error("This OAuth grant does not cover the target. Choose all current and future projects for a new install, or authorize the existing project.");
  }
  // Pinned CLI 3.0.0 validates this shape before link and migration operations.
  if (!/^sbp_(?:oauth_|v0_)?[a-f0-9]{40}$/.test(bundle.accessToken)) {
    throw new Error("The received OAuth token format is unsupported by Supabase CLI 3.0.0. Use the PAT setup path.");
  }
}

async function post(origin, action, payload, fetchImpl = fetch) {
  let response;
  try {
    response = await fetchImpl(origin + connectPath + "/" + action, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(20_000),
      headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
    });
  } catch {
    const error = new Error("The Coreza OAuth broker is unavailable. Try again or use PAT setup.");
    error.transient = true;
    throw error;
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    const error = new Error(action === "refresh" ? "OAuth refresh failed. Reconnect to the same Supabase project using --wizard."
      : `The OAuth broker could not complete ${action} (HTTP ${response.status}). Reconnect using --wizard.`);
    error.transient = response.status === 429 || response.status >= 500;
    throw error;
  }
  return response.json().catch(() => { throw new Error("Invalid OAuth broker response. Reconnect using --wizard."); });
}

async function connectSupabase(origin, ui, org, fetchImpl = fetch) {
  ui.signal.throwIfAborted();
  const secret = randomBytes(32).toString("base64url");
  const result = await post(origin, "start", { secret, org }, fetchImpl);
  const credentials = { id: result?.id, secret };
  if (typeof credentials.id !== "string" || !/^[\w-]{43}$/.test(credentials.id) ||
      !Number.isSafeInteger(result.expiresAt) || result.expiresAt <= Date.now() || result.expiresAt > Date.now() + 11 * 60_000) {
    throw new Error("Invalid OAuth connection session from the Coreza broker.");
  }
  try {
    const authorization = new URL(result.authorizationUrl);
    const query = authorization.searchParams;
    const allowed = new Set(["response_type", "client_id", "redirect_uri", "state", "code_challenge",
      "code_challenge_method", "organization_slug"]);
    if (authorization.origin !== "https://api.supabase.com" || authorization.pathname !== "/v1/oauth/authorize" ||
        authorization.username || authorization.password || authorization.hash ||
        [...query.keys()].some(key => !allowed.has(key) || query.getAll(key).length !== 1) ||
        !/^[\da-f-]{36}$/i.test(query.get("client_id") ?? "") ||
        query.get("organization_slug") !== (org ?? null) ||
        query.get("redirect_uri") !== origin + connectPath + "/callback" ||
        query.get("response_type") !== "code" || query.get("code_challenge_method") !== "S256" ||
        !/^[\w-]{43}$/.test(query.get("state") ?? "") || !/^[\w-]{43}$/.test(query.get("code_challenge") ?? "")) {
      throw new Error("Invalid Supabase authorization URL from the Coreza broker.");
    }
    ui.showConnection(authorization.href);
    let interrupted = 0;
    while (Date.now() < result.expiresAt) {
      ui.signal.throwIfAborted();
      let reply;
      try {
        reply = await post(origin, "result", credentials, fetchImpl);
        interrupted = 0;
      } catch (error) {
        if (!error.transient || ++interrupted > 3) throw error;
        // The broker retains an unacknowledged result for this same session.
        await delay(2000, undefined, { signal: ui.signal });
        continue;
      }
      ui.signal.throwIfAborted();
      if (reply.status === "ready") {
        return {
          bundle: validateBundle(reply.bundle),
          acknowledge: () => post(origin, "result", { ...credentials, ack: true }, fetchImpl),
          cancel: () => post(origin, "cancel", credentials, fetchImpl),
        };
      }
      if (reply.status !== "pending") throw new Error("Supabase authorization was denied or could not be verified. Reconnect to retry.");
      await delay(2000, undefined, { signal: ui.signal });
    }
    throw new Error("Supabase authorization expired. Reconnect to retry.");
  } catch (error) {
    await post(origin, "cancel", credentials, fetchImpl).catch(() => {});
    throw error;
  } finally {
    ui.clearPrompt();
  }
}

function createOAuthAuth({ origin, bundle, org, project, canRefresh, beforeRefresh, onRefresh, fetchImpl = fetch }) {
  bundle = validateBundle(bundle);
  assertGrant(bundle, project);
  let refreshing;
  let unusable = false;
  return {
    mode: "oauth",
    org,
    get bundle() { return bundle; },
    requireKeyWrite() {
      if (!bundle.scope.split(/\s+/).includes("secrets:write")) {
        throw new Error("The OAuth grant cannot create a missing API key. Reconnect with key-write access or use Advanced for this project.");
      }
    },
    async getAccessToken({ refresh = false } = {}) {
      if (refreshing) return refreshing;
      if (!unusable && !refresh && Date.now() + 30_000 < bundle.expiresAt) return bundle.accessToken;
      if (!canRefresh(bundle) || unusable) throw new Error("Reconnect using --wizard to refresh Supabase authorization for the same project.");
      refreshing = (async () => {
        unusable = true;
        // Record the attempt before rotating a saved token so a lost response cannot be replayed.
        beforeRefresh();
        const updated = validateBundle(await post(origin, "refresh", { refreshToken: bundle.refreshToken }, fetchImpl));
        assertGrant(updated, project);
        if ((updated.org && updated.org !== org) ||
            JSON.stringify(updated.projects?.slice().sort() ?? null) !== JSON.stringify(bundle.projects?.slice().sort() ?? null)) {
          throw new Error("The refreshed Supabase grant changed. Reconnect to the same organization and project.");
        }
        onRefresh(updated);
        bundle = updated;
        unusable = false;
        return bundle.accessToken;
      })();
      try { return await refreshing; } finally { refreshing = undefined; }
    },
  };
}

module.exports = { brokerOrigin, startLocalBroker, connectSupabase, createOAuthAuth, validateBundle, assertGrant };
