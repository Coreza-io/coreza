const { strict: assert } = require("node:assert");
const test = require("node:test");
const { connectSupabase, createOAuthAuth, assertGrant } = require("../supabase-oauth");
const { createSupabaseManagement } = require("../supabase-management");

const origin = "https://broker.example";
const ref = "abcdefghijklmnopqrst";
const baseScopes = "organizations:read projects:read projects:write database:read secrets:read";
function bundle(overrides = {}) {
  return {
    accessToken: "sbp_oauth_" + "a".repeat(40), refreshToken: "fixture-refresh",
    expiresAt: Date.now() + 300_000, scope: baseScopes, projects: null, org: "example-org",
    ...overrides,
  };
}

test("only organization-wide grants can create a project", () => {
  assert.doesNotThrow(() => assertGrant(bundle()));
  assert.throws(() => assertGrant(bundle({ projects: [ref] })), /does not cover/);
  assert.doesNotThrow(() => assertGrant(bundle({ projects: [ref] }), ref));
  assert.throws(() => assertGrant(bundle({ scope: "projects:read" }), ref), /missing required/);
});

test("OAuth broker handoff reuses the local capability to acknowledge delivery", async () => {
  const requests = [];
  const id = "a".repeat(43);
  const callback = origin + "/v1/supabase/connect/callback";
  const provider = new URL("https://api.supabase.com/v1/oauth/authorize");
  provider.search = new URLSearchParams({ response_type: "code", redirect_uri: callback,
    client_id: "12345678-1234-1234-1234-123456789abc", organization_slug: "example-org",
    state: "b".repeat(43), code_challenge: "c".repeat(43), code_challenge_method: "S256" });
  const calls = [];
  const fetchImpl = async (url, { body, redirect }) => {
    assert.equal(redirect, "error");
    const action = new URL(url).pathname.split("/").pop();
    requests.push({ action, input: JSON.parse(body) });
    if (action === "start") return Response.json({ id, authorizationUrl: provider.href, expiresAt: Date.now() + 60_000 });
    if (requests.at(-1).input.ack) return Response.json({ status: "closed" });
    return Response.json({ status: "ready", bundle: bundle() });
  };
  const handoff = await connectSupabase(origin, {
    signal: new AbortController().signal, showConnection: url => calls.push(url), clearPrompt() {},
  }, "example-org", fetchImpl);
  await handoff.acknowledge();
  assert.deepEqual(calls, [provider.href]);
  assert.deepEqual(requests.map(row => row.action), ["start", "result", "result"]);
  assert.equal(requests[1].input.id, id);
  assert.equal(requests[2].input.ack, true);
  assert.equal(new Set(requests.map(row => row.input.secret)).size, 1);
});

test("refresh is single flight and persists the attempt before rotation", async () => {
  const events = [];
  const updated = bundle({ accessToken: "sbp_oauth_" + "b".repeat(40) });
  const auth = createOAuthAuth({
    origin, bundle: bundle(), org: "example-org", canRefresh: () => true,
    beforeRefresh: () => events.push("pending"),
    onRefresh: () => events.push("saved"),
    fetchImpl: async () => { events.push("exchange"); return Response.json(updated); },
  });
  const tokens = await Promise.all([auth.getAccessToken({ refresh: true }), auth.getAccessToken({ refresh: true })]);
  assert.deepEqual(tokens, [updated.accessToken, updated.accessToken]);
  assert.deepEqual(events, ["pending", "exchange", "saved"]);
});

test("a 401 refreshes one read but does not replay project creation", async () => {
  let refreshed = 0;
  let writes = 0;
  const auth = { mode: "oauth", getAccessToken: async options => {
    if (options?.refresh) refreshed++;
    return "fixture-token";
  } };
  const api = createSupabaseManagement(auth, { fetchImpl: async (_url, options) => {
    if (options.method === "POST") { writes++; return new Response(null, { status: 401 }); }
    return refreshed ? Response.json([{ slug: "example-org", name: "Example" }]) : new Response(null, { status: 401 });
  } });
  assert.equal((await api.listOrganizations()).length, 1);
  await assert.rejects(api.createProject({ slug: "example-org", name: "Coreza", region: "us-east-1", password: "fixture" }), /HTTP 401/);
  assert.equal(refreshed, 1);
  assert.equal(writes, 1);
});

test("cancellation while acquiring OAuth credentials is classified before a mutation is sent", async () => {
  const controller = new AbortController();
  const api = createSupabaseManagement({
    mode: "oauth",
    async getAccessToken() {
      controller.abort(new Error("Setup was cancelled"));
      return "fixture-token";
    },
  }, {
    signal: controller.signal,
    fetchImpl: async () => { assert.fail("A cancelled mutation must not reach the provider"); },
  });
  await assert.rejects(
    api.createProject({ slug: "example-org", name: "Coreza", region: "us-east-1", password: "fixture" }),
    { message: "Setup was cancelled", requestNotSent: true },
  );
});

test("a transient handoff failure polls the existing session again", async () => {
  const id = "a".repeat(43);
  const provider = new URL("https://api.supabase.com/v1/oauth/authorize");
  provider.search = new URLSearchParams({ response_type: "code",
    redirect_uri: origin + "/v1/supabase/connect/callback",
    client_id: "12345678-1234-1234-1234-123456789abc",
    state: "b".repeat(43), code_challenge: "c".repeat(43), code_challenge_method: "S256" });
  const requests = [];
  const handoff = await connectSupabase(origin, {
    signal: new AbortController().signal, showConnection() {}, clearPrompt() {},
  }, undefined, async (url, { body }) => {
    const action = new URL(url).pathname.split("/").pop();
    requests.push({ action, ...JSON.parse(body) });
    if (action === "start") {
      return Response.json({ id, authorizationUrl: provider.href, expiresAt: Date.now() + 60_000 });
    }
    if (requests.length === 2) return new Response(null, { status: 503 });
    return Response.json({ status: "ready", bundle: bundle() });
  });
  assert.equal(handoff.bundle.org, "example-org");
  assert.deepEqual(requests.map(row => row.action), ["start", "result", "result"]);
  assert.deepEqual(requests.slice(1).map(row => row.id), [id, id]);
  assert.equal(new Set(requests.map(row => row.secret)).size, 1);
});
