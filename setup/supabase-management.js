const { setTimeout: delay } = require("node:timers/promises");

const ORIGIN = "https://api.supabase.com";
const TRANSIENT = new Set([429, 500, 502, 503, 504]);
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
  return typeof token === "string" && token.trim() === token && !token.startsWith("sbp_oauth_") && /^sbp_[\x21-\x7e]+$/.test(token);
}

function retryDelay(value, attempt, now, random) {
  if (value && /^\d+$/.test(value)) return Number(value) * 1000;
  const delayMs = value && Date.parse(value) - now();
  return Number.isFinite(delayMs) ? Math.max(0, delayMs) : 250 * 2 ** attempt + Math.floor(random() * 100);
}

function managementError(status, operation, oauth = false) {
  const message = {
    401: oauth ? "The Supabase grant is invalid or expired. Reconnect to the same installation."
      : "The Supabase PAT is invalid or expired. Supply a valid PAT for the same installation.",
    402: "Check the organization's billing and plan in the Supabase dashboard.",
    403: oauth ? "The Supabase grant or account role lacks permission. Reauthorize the same organization or use Advanced."
      : "The PAT or account role lacks permission. Check its organization/project scopes in Supabase or use Advanced for an existing project.",
    409: "Supabase reports a conflict. Check existing resources in the dashboard.",
    422: "Supabase rejected the inputs. Check the password, available region and project quota in the dashboard.",
    429: "Supabase is rate limiting this operation. Wait before retrying.",
  }[status] ?? "Check the Supabase dashboard for project, region or quota issues.";
  const error = new Error(`${operation} failed (HTTP ${status}). ${message}`);
  error.status = status;
  return error;
}

const orgSlug = value => typeof value === "string" && /^[\w-]{1,256}$/.test(value);
const validRef = value => typeof value === "string" && /^[a-z]{20}$/.test(value);
const named = value => typeof value === "string" && value.trim().length > 0;
const validOrg = row => row && orgSlug(row.slug) && named(row.name);
const validProject = row => row && validRef(row.ref) && named(row.name) &&
  named(row.region) && orgSlug(row.organization_slug) && [
    "INACTIVE", "ACTIVE_HEALTHY", "ACTIVE_UNHEALTHY", "COMING_UP", "UNKNOWN", "GOING_DOWN",
    "INIT_FAILED", "REMOVED", "RESTORING", "UPGRADING", "PAUSING", "RESTORE_FAILED", "RESTARTING",
    "PAUSE_FAILED", "RESIZING",
  ].includes(row.status);

function validated(value, check, label) {
  if (!check(value)) throw new Error(`Unrecognized Supabase ${label} response. Check the dashboard before continuing.`);
  return value;
}

function arrayOf(check) {
  return value => Array.isArray(value) && value.every(check);
}

function organizationPath(slug) {
  if (!orgSlug(slug)) throw new Error("Invalid Supabase organization slug.");
  return `/v1/organizations/${slug}`;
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

function createSupabaseManagement(auth, { fetchImpl = fetch, sleep = delay, now = Date.now, random = Math.random, signal } = {}) {
  const oauth = auth?.mode === "oauth";
  if (!oauth && !isPersonalAccessToken(auth)) throw new Error("A Supabase personal access token starting with sbp_ is required.");

  async function request(path, { body, readOnly = body === undefined, operation } = {}) {
    const attempts = readOnly ? MAX_ATTEMPTS : 1;
    const endpoint = ORIGIN + path;
    let refreshed = false;
    for (let attempt = 0; attempt < attempts; attempt++) {
      let accessToken;
      try {
        signal?.throwIfAborted();
        accessToken = oauth ? await auth.getAccessToken() : auth;
        signal?.throwIfAborted();
      } catch (cause) {
        // The provider has not received this request. An intent can be cleared safely.
        const error = new Error(cause.message, { cause });
        error.requestNotSent = true;
        throw error;
      }
      let response;
      let rows;
      try {
        response = await fetchImpl(endpoint, {
          method: body === undefined ? "GET" : "POST",
          redirect: "manual",
          headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(30_000),
        });
        if (response.ok) rows = await response.json();
      } catch (error) {
        if (error instanceof SyntaxError) {
          if (!operation) throw invalidPreflightResponse();
          throw new Error(`${operation}: Supabase returned invalid JSON.`);
        }
        if (attempt === attempts - 1) {
          throw new Error(`${operation ?? "Database preflight"} could not reach the Supabase Management API.`);
        }
        await sleep(retryDelay(null, attempt, now, random));
        continue;
      }

      if (!response.ok) {
        // The server response may contain SQL or credentials. Report only its status.
        const wait = retryDelay(response.headers.get("Retry-After"), attempt, now, random);
        await response.body?.cancel().catch(() => {});
        if (oauth && readOnly && response.status === 401 && !refreshed) {
          refreshed = true;
          await auth.getAccessToken({ refresh: true });
          attempt--;
          continue;
        }
        if (oauth && [401, 403].includes(response.status)) {
          throw managementError(response.status, operation ?? "Database preflight", true);
        }
        if (!TRANSIENT.has(response.status) || attempt === attempts - 1 || wait > MAX_RETRY_DELAY_MS) {
          throw operation ? managementError(response.status, operation) : preflightError(response.status);
        }
        await sleep(wait);
        continue;
      }

      return rows;
    }
  }

  function queryDatabase(ref, query) {
    if (typeof query !== "string" || !query.trim()) throw new Error("Missing read-only database preflight query.");
    return request(`/v1/projects/${projectRef(ref)}/database/query/read-only`, { body: { query }, readOnly: true });
  }

  return {
    async listOrganizations() {
      return validated(await request("/v1/organizations", { operation: "Organization discovery" }),
        arrayOf(validOrg), "organization list");
    },
    async createOrganization(name) {
      return validated(await request("/v1/organizations", { body: { name }, operation: "Organization creation" }),
        validOrg, "new organization");
    },
    async organizationPlan(slug) {
      const data = await request(organizationPath(slug), { operation: "Organization information" });
      return validated(data, row => row && named(row.id) && named(row.name), "organization").plan;
    },
    async computeEntitlement(slug) {
      const result = await request(`${organizationPath(slug)}/entitlements`, { operation: "Organization entitlements" });
      const entries = validated(result?.entitlements, arrayOf(row => row && named(row.feature?.key) &&
        typeof row.hasAccess === "boolean"), "entitlements");
      const sizes = entries.find(row => row.feature.key === "instances.compute_update_available_sizes");
      return sizes?.hasAccess && Array.isArray(sizes.config?.set) && sizes.config.set.every(size => /^[a-z0-9_]+$/.test(size))
        ? sizes.config.set : [];
    },
    async availableRegions(slug) {
      const query = new URLSearchParams({ organization_slug: slug });
      const data = await request(`/v1/projects/available-regions?${query}`, { operation: "Region availability" });
      return validated(data?.all?.specific, arrayOf(row => row && row.type === "specific" &&
        named(row.name) && /^[a-z]{2}(?:-[a-z]+)+-\d+$/.test(row.code)), "regions")
        .filter(row => !row.status);
    },
    async listProjects(slug) {
      const projects = [];
      const seen = new Set();
      const limit = 100;
      for (let offset = 0; offset < 10_000; offset += limit) {
        const data = await request(`${organizationPath(slug)}/projects?limit=${limit}&offset=${offset}`,
          { operation: "Project discovery" });
        const page = validated(data?.projects, arrayOf(row => row && validRef(row.ref) &&
          named(row.name) && named(row.region) && typeof row.is_branch === "boolean"), "project list");
        const count = data.pagination?.count;
        if (data.pagination?.offset !== offset || !Number.isSafeInteger(count) || count < 0 ||
            page.length > limit || (offset + page.length < count && page.length !== limit)) {
          throw new Error("Invalid or changing Supabase project pagination. Retry project discovery.");
        }
        for (const project of page) {
          if (seen.has(project.ref)) throw new Error("Supabase project results changed during pagination. Retry discovery.");
          seen.add(project.ref);
          projects.push(project);
        }
        if (offset + page.length >= count) return projects;
      }
      throw new Error("Too many projects to reconcile safely. Use Advanced setup for an existing project.");
    },
    async createProject({ slug, name, region, password }) {
      return validated(await request("/v1/projects", {
        body: { organization_slug: slug, name, db_pass: password, region_selection: { type: "specific", code: region } },
        operation: "Project creation",
      }), validProject, "new project");
    },
    async getProject(ref) {
      return validated(await request(`/v1/projects/${projectRef(ref)}`, { operation: "Project information" }),
        validProject, "project");
    },
    async serviceHealth(ref, services) {
      const query = new URLSearchParams({ services: services.join(",") });
      const data = await request(`/v1/projects/${projectRef(ref)}/health?${query}`, { operation: "Project health" });
      return validated(data, rows => arrayOf(row => row && services.includes(row.name) &&
        ["COMING_UP", "ACTIVE_HEALTHY", "UNHEALTHY"].includes(row.status))(rows) &&
        new Set(rows.map(row => row.name)).size === rows.length, "service health");
    },
    async listApiKeys(ref) {
      const data = await request(`/v1/projects/${projectRef(ref)}/api-keys?reveal=true`, { operation: "API key discovery" });
      return validated(data, arrayOf(row => row && named(row.name) &&
        [undefined, null, "legacy", "publishable", "secret"].includes(row.type) &&
        (row.id == null || named(row.id)) && (row.api_key == null || typeof row.api_key === "string")), "API keys");
    },
    async createApiKey(ref, type, name) {
      if (!["publishable", "secret"].includes(type) || !/^[a-z_][a-z0-9_]{3,63}$/.test(name)) {
        throw new Error("Invalid Supabase API key request.");
      }
      const data = await request(`/v1/projects/${projectRef(ref)}/api-keys?reveal=true`, {
        body: { type, name },
        operation: "API key creation",
      });
      return validated(data, row => row && named(row.id) && row.name === name && row.type === type, "new API key");
    },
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
    async hasExistingProjectData(ref) {
      // The public schema and migration ledger are checked by the regular installer preflight.
      // A project can still contain an app in another schema or have Auth and Storage data.
      const rows = await queryDatabase(ref, `
        SELECT EXISTS (SELECT 1 FROM auth.users) OR EXISTS (SELECT 1 FROM storage.buckets)
          OR EXISTS (
            SELECT 1 FROM pg_catalog.pg_namespace
            WHERE left(nspname, 3) <> 'pg_' AND left(nspname, 13) <> '_timescaledb_'
              AND nspname NOT IN (
                'public', 'information_schema', 'auth', 'storage', 'extensions', 'pgbouncer',
                'realtime', '_realtime', 'supabase_functions', 'supabase_migrations', 'etl',
                'cron', 'dbdev', 'graphql', 'graphql_public', 'net', 'pgmq', 'pgsodium',
                'pgsodium_masks', 'pgtle', 'repack', 'tiger', 'tiger_data', 'topology', 'vault'
              )
          ) AS existing_data
      `);
      if (!Array.isArray(rows) || rows.length !== 1 || typeof rows[0]?.existing_data !== "boolean") {
        throw invalidPreflightResponse();
      }
      return rows[0].existing_data;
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

module.exports = { createSupabaseManagement, isPersonalAccessToken, orgSlug, projectRef, validRef };
