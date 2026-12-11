const { setTimeout: delay } = require("node:timers/promises");

const ORIGIN = "https://api.supabase.com";
const TRANSIENT = new Set([429, 502, 503, 504]);
const MAX_ATTEMPTS = 3;
const MAX_RETRY_DELAY_MS = 5_000;

function projectRef(input) {
  const value = input.trim();
  const ref = /^https:\/\/([a-z0-9]{20})\.supabase\.co\/?$/.exec(value)?.[1] ?? value;
  if (!/^[a-z0-9]{20}$/.test(ref)) {
    throw new Error("Invalid Supabase Project ID. Enter the 20-character project ref or its hosted Supabase URL.");
  }
  return ref;
}

function isPersonalAccessToken(token) {
  return typeof token === "string" && token.trim() === token && /^sbp_[\x21-\x7e]+$/.test(token);
}

function retryDelay(value, attempt, now, random) {
  if (value && /^\d+$/.test(value)) return Number(value) * 1000;
  const delayMs = value && Date.parse(value) - now();
  return Number.isFinite(delayMs) ? Math.max(0, delayMs) : 250 * 2 ** attempt + Math.floor(random() * 100);
}

function preflightError(status) {
  switch (status) {
    case 401: return new Error("Database preflight failed. The Supabase personal access token is invalid or expired (HTTP 401).");
    case 402: return new Error("Database preflight failed. Check Supabase billing for the selected project (HTTP 402).");
    case 403: return new Error("Database preflight failed. Check the token scope and your access to this project (HTTP 403).");
    case 429: return new Error("Database preflight is rate limited (HTTP 429). Wait before rerunning setup.");
    default: return new Error(`Database preflight failed (HTTP ${status}). Check the Supabase project and workspace status.`);
  }
}

function invalidPreflightResponse() {
  return new Error("Unrecognized database preflight response; refusing schema changes.");
}

function createSupabaseManagement(accessToken, { fetchImpl = fetch, sleep = delay, now = Date.now, random = Math.random } = {}) {
  if (!isPersonalAccessToken(accessToken)) throw new Error("A Supabase personal access token starting with sbp_ is required.");

  async function queryDatabase(ref, query) {
    if (typeof query !== "string" || !query.trim()) throw new Error("Missing read-only database preflight query.");
    const endpoint = `${ORIGIN}/v1/projects/${projectRef(ref)}/database/query/read-only`;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      let response;
      let rows;
      try {
        response = await fetchImpl(endpoint, {
          method: "POST",
          redirect: "manual",
          headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ query }),
          signal: AbortSignal.timeout(30_000),
        });
        if (response.ok) rows = await response.json();
      } catch (error) {
        if (error instanceof SyntaxError) throw invalidPreflightResponse();
        if (attempt === MAX_ATTEMPTS - 1) {
          throw new Error("Database preflight could not reach the Supabase Management API.");
        }
        await sleep(retryDelay(null, attempt, now, random));
        continue;
      }

      if (!response.ok) {
        // The server response may contain SQL or credentials. Report only its status.
        const wait = retryDelay(response.headers.get("Retry-After"), attempt, now, random);
        await response.body?.cancel().catch(() => {});
        if (!TRANSIENT.has(response.status) || attempt === MAX_ATTEMPTS - 1 || wait > MAX_RETRY_DELAY_MS) {
          throw preflightError(response.status);
        }
        await sleep(wait);
        continue;
      }

      return rows;
    }
  }

  return {
    async inspectDatabase(ref, query) {
      const rows = await queryDatabase(ref, query);
      const state = Array.isArray(rows) && rows.length === 1 ? rows[0] : undefined;
      const names = value => Array.isArray(value) && value.every(name => typeof name === "string" && name.length > 0);
      if (!state || !Number.isSafeInteger(state.public_objects) || state.public_objects < 0 ||
          typeof state.history_present !== "boolean" || !names(state.missing) || !names(state.archive_missing)) {
        throw invalidPreflightResponse();
      }
      return state;
    },
    async migrationVersions(ref) {
      const rows = await queryDatabase(ref, "SELECT version FROM supabase_migrations.schema_migrations ORDER BY version");
      if (!Array.isArray(rows) || rows.some(row => !row || Object.keys(row).length !== 1 ||
          typeof row.version !== "string" || !/^\d{1,64}$/.test(row.version))) {
        throw new Error("Unrecognized Supabase migration ledger response. Review migration history before retrying setup.");
      }
      const versions = rows.map(row => row.version);
      if (new Set(versions).size !== versions.length) throw invalidPreflightResponse();
      return versions;
    },
  };
}

module.exports = { createSupabaseManagement, isPersonalAccessToken, projectRef };
