const { setTimeout: delay } = require("node:timers/promises");
const { projectRef } = require("./supabase-management");
const { baselineVersion, retirementVersion, liveGraphVersion, queuedLiveGraphVersion, streamHistoryVersion, livePacksVersion, liveJournalVersion, backtestArchiveParentVersion, backtestHistoryRetirementVersion, sharedHistorySegmentsVersion, ordinaryLiveJournalVersion } = require("./bootstrap-manifest");

const HISTORY_READINESS = [
  [backtestHistoryRetirementVersion, "backtest_history_retirement_ready", "Backtest history retirement"],
  [retirementVersion, "protected_live_retirement_ready", "Protected live retirement"],
  [liveGraphVersion, "live_graph_references_ready", "Live graph references"],
  [queuedLiveGraphVersion, "queued_live_graph_references_ready", "Queued live graph references"],
  [streamHistoryVersion, "stream_history_lifecycle_ready", "Stream history lifecycle"],
  [livePacksVersion, "live_history_packs_ready", "Live history packs"],
  [liveJournalVersion, "live_journal_ready", "Live journal storage"],
];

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

  async function request(route, label, headers, method = "GET", expectedStatus = 200, retryNotFound = false) {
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
      if (retryNotFound && status === 404 && attempt < 2) {
        await sleep(250 * 2 ** attempt);
        continue;
      }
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
    async verifyContractAccess(versions = []) {
      await request("/rest/v1/users?select=id&limit=0", "Backend read-only Data API check", backend, "HEAD");
      const consolidated = versions.includes(baselineVersion);
      for (const [version, rpc, label] of HISTORY_READINESS) {
        if (!consolidated && !versions.includes(version)) continue;
        if (version === livePacksVersion && (consolidated || versions.includes(ordinaryLiveJournalVersion))) continue;
        // These stable RPCs are granted to service_role. PostgREST may still
        // be reloading its schema cache immediately after the migrations.
        const response = await request(`/rest/v1/rpc/${rpc}`, `${label} verification`, backend, "GET", 200, true);
        if (await response.json().catch(() => null) !== true) {
          throw new Error(`${label} readiness check failed. Review the database schema before rerunning setup.`);
        }
      }
      if (consolidated || versions.includes(sharedHistorySegmentsVersion)) {
        await request("/rest/v1/history_backtest_segments?select=segment_index&limit=0",
          "Shared history segment reader", backend, "HEAD", 200, true);
      }
      if (consolidated || versions.includes(backtestArchiveParentVersion)) {
        const nil = "00000000-0000-0000-0000-000000000000";
        const params = new URLSearchParams({ p_run_id: nil, p_workflow_id: nil, p_user_id: nil });
        const response = await request("/rest/v1/rpc/list_backtest_archive_parent_v2?" + params,
          "Backtest archive parent reader", backend, "GET", 200, true);
        if (await response.json().catch(() => undefined) !== null) {
          throw new Error("Backtest archive parent reader returned an unexpected readiness response.");
        }
      }
      await verifySettings("Frontend Auth connectivity check", { apikey: publishableKey });
    },
  };
}

module.exports = { createRuntimeVerifier };
