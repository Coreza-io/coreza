const { randomBytes } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");

const connectPath = "/v1/supabase/connect";
const baseScopes = ["organizations:read", "projects:read", "database:read", "secrets:read"];
const token = value => typeof value === "string" && /^[\x21-\x7e]{1,4096}$/.test(value);

function brokerOrigin(value = process.env.COREZA_SETUP_OAUTH_BROKER_URL) {
  let url;
  try { url = new URL(value); } catch { /* Explain the public configuration below. */ }
  if (!url || url.protocol !== "https:" || url.href !== url.origin + "/" || url.username || url.password) {
    throw new Error("Set COREZA_SETUP_OAUTH_BROKER_URL to the trusted Coreza HTTPS broker origin, or use Advanced setup with a PAT.");
  }
  return url.origin;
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

module.exports = { brokerOrigin, connectSupabase, createOAuthAuth, validateBundle, assertGrant };
