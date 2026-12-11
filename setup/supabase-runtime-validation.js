const { setTimeout: delay } = require("node:timers/promises");
const { projectRef } = require("./supabase-management");

function backendKeyHeaders(key) {
  if (/^sb_secret_[A-Za-z0-9_-]+$/.test(key)) return { apikey: key };
  if (/^[\w-]+\.[\w-]+\.[\w-]+$/.test(key)) {
    try {
      const claims = JSON.parse(Buffer.from(key.split(".")[1], "base64url"));
      if (claims.role === "service_role") return { apikey: key, Authorization: `Bearer ${key}` };
    } catch { /* The gateway must authenticate a well-formed service-role JWT. */ }
  }
  throw new Error("Use a Supabase secret key or a legacy service-role key for SUPABASE_SECRET_KEY.");
}

function createRuntimeVerifier(ref, publishableKey, secretKey, { fetchImpl = fetch, sleep = delay } = {}) {
  const origin = `https://${projectRef(ref)}.supabase.co`;
  if (!/^sb_publishable_[A-Za-z0-9_-]+$/.test(publishableKey)) {
    throw new Error("Use the project's Supabase publishable key for frontend access.");
  }
  const backend = backendKeyHeaders(secretKey);
  const settingsPath = "/auth/v1/settings";

  async function request(route, label, headers, method = "GET", expectedStatus = 200) {
    for (let attempt = 0; attempt < 3; attempt++) {
      let response;
      try {
        response = await fetchImpl(origin + route, {
          method, headers, redirect: "manual", signal: AbortSignal.timeout(8_000),
        });
      } catch { /* Never surface exception text or headers containing a key. */ }
      if (response?.status === expectedStatus) return response;
      const status = response?.status;
      await response?.body?.cancel().catch(() => {});
      if (!status || [429, 502, 503, 504].includes(status)) {
        if (attempt < 2) {
          await sleep(250 * 2 ** attempt);
          continue;
        }
        throw new Error(`${label}: Supabase is unavailable or rate limited. Check project readiness and retry setup.`);
      }
      if (status === 401 || status === 403) {
        throw new Error(`${label}: Supabase denied access (HTTP ${status}). Verify the key and permissions for this project.`);
      }
      throw new Error(`${label}: unexpected Supabase response (HTTP ${status}). Check project configuration.`);
    }
  }

  async function verifySettings(label, headers) {
    const response = await request(settingsPath, label, headers);
    const settings = await response.json().catch(() => null);
    if (!settings || typeof settings.disable_signup !== "boolean" || !settings.external ||
        typeof settings.external !== "object" || Array.isArray(settings.external)) {
      throw new Error(`${label}: Supabase Auth did not return recognizable project settings.`);
    }
  }

  return {
    async verifyKeys() {
      const anonymous = await request(settingsPath, "Supabase Auth API-key requirement", {}, "GET", 401);
      await anonymous.body?.cancel().catch(() => {});
      const invalid = await request(settingsPath, "Supabase Auth key rejection", { apikey: "invalid-coreza-setup-probe" }, "GET", 401);
      await invalid.body?.cancel().catch(() => {});
      await verifySettings("Publishable key verification", { apikey: publishableKey });
      await verifySettings("Backend key verification", backend);
    },
    async verifyContractAccess() {
      await request("/rest/v1/users?select=id&limit=0", "Backend read-only Data API check", backend, "HEAD");
      await verifySettings("Frontend Auth connectivity check", { apikey: publishableKey });
    },
  };
}

module.exports = { createRuntimeVerifier };
