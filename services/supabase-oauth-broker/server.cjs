"use strict";

const http = require("node:http");
const { mkdirSync, chmodSync, lstatSync } = require("node:fs");
const { resolve } = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { randomBytes, createHash, createCipheriv, createDecipheriv, timingSafeEqual } = require("node:crypto");

const prefix = "/v1/supabase/connect";
const provider = "https://api.supabase.com/v1/oauth";
const ttl = 10 * 60_000;
const random = () => randomBytes(32).toString("base64url");
const digest = value => createHash("sha256").update(value).digest();
const capability = value => typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
const token = value => typeof value === "string" && /^[\x21-\x7e]{1,4096}$/.test(value);
const orgSlug = value => typeof value === "string" && /^[\w-]{1,256}$/.test(value);

const base = new URL(process.env.COREZA_OAUTH_PUBLIC_ORIGIN ?? "");
const local = process.env.COREZA_OAUTH_LOCAL_MODE === "true";
const localCapability = process.env.COREZA_OAUTH_LOCAL_CAPABILITY;
const port = Number(process.env.COREZA_OAUTH_PORT ?? 8787);
const clientId = process.env.SUPABASE_OAUTH_CLIENT_ID;
const clientSecret = process.env.SUPABASE_OAUTH_CLIENT_SECRET;
const encryptionKey = Buffer.from(process.env.COREZA_OAUTH_SESSION_KEY ?? "", "base64");
if ((local ? base.origin !== "http://localhost:8787" || port !== 8787 || !capability(localCapability) || !process.send
    : base.protocol !== "https:") || base.href !== base.origin + "/" || base.username || base.password ||
    !/^[\da-f-]{36}$/i.test(clientId ?? "") || !token(clientSecret) || encryptionKey.length !== 32) {
  throw new Error("Invalid OAuth broker origin, local capability, app credentials or session key.");
}
const redirectUri = base.origin + prefix + "/callback";
const basic = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");

// Local handoffs are transient; keep them in memory and avoid POSIX-only
// filesystem permission checks on Windows. Hosted storage is unchanged.
function openSessions() {
  if (local) return new DatabaseSync(":memory:");
  process.umask(0o077);
  const dataDir = resolve(process.env.COREZA_OAUTH_DATA_DIR || resolve(__dirname, "data"));
  mkdirSync(dataDir, { mode: 0o700, recursive: true });
  const dbPath = resolve(dataDir, "sessions.sqlite");
  const dirStat = lstatSync(dataDir);
  const fileStat = lstatSync(dbPath, { throwIfNoEntry: false });
  if (!dirStat.isDirectory() || dirStat.uid !== process.getuid() || (dirStat.mode & 0o077) !== 0 ||
      (fileStat && (!fileStat.isFile() || fileStat.uid !== process.getuid() || (fileStat.mode & 0o077) !== 0))) {
    throw new Error("Use a private, non-symlink session directory owned by the broker account.");
  }
  const database = new DatabaseSync(dbPath);
  chmodSync(dbPath, 0o600);
  return database;
}
const db = openSessions();
db.exec(`
  PRAGMA secure_delete = ON;
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY, state TEXT UNIQUE, secret BLOB NOT NULL, verifier TEXT,
    org TEXT, expires INTEGER NOT NULL, stage TEXT NOT NULL, result TEXT
  ) STRICT;
  CREATE TABLE IF NOT EXISTS attempted_refresh (digest TEXT PRIMARY KEY, expires INTEGER NOT NULL) STRICT;
`);
const purge = () => {
  const now = Date.now();
  db.prepare("DELETE FROM sessions WHERE expires <= ?").run(now);
  db.prepare("DELETE FROM attempted_refresh WHERE expires <= ?").run(now);
};
purge();
setInterval(purge, 30_000).unref();

function seal(bundle, id) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey, iv);
  cipher.setAAD(Buffer.from(id));
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(bundle)), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64");
}

function unseal(value, id) {
  const packed = Buffer.from(value, "base64");
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey, packed.subarray(0, 12));
  decipher.setAAD(Buffer.from(id));
  decipher.setAuthTag(packed.subarray(12, 28));
  return JSON.parse(Buffer.concat([decipher.update(packed.subarray(28)), decipher.final()]));
}

function send(res, status, data, html = false) {
  res.writeHead(status, {
    "Content-Type": html ? "text/html; charset=utf-8" : "application/json; charset=utf-8",
    "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    ...(!local && { "Strict-Transport-Security": "max-age=31536000" }),
  });
  res.end(html ? `<!doctype html><meta charset="utf-8"><title>Coreza setup</title><p>${data}</p>` : JSON.stringify(data));
}

function returnToWizard(res, connected) {
  const page = connected ? "connected" : "declined";
  res.writeHead(303, { Location: `${prefix}/${page}`, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  res.end();
}

async function body(req) {
  if (req.headers["content-type"] !== "application/json") return null;
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 8192) return null;
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks));
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

async function exchange(fields) {
  const response = await fetch(provider + "/token", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(15_000),
    headers: { Authorization: `Basic ${basic}`, "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams(fields),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  const data = await response.json();
  if (!token(data?.access_token) || !token(data.refresh_token) || data.token_type !== "Bearer" ||
      !Number.isSafeInteger(data.expires_in) || data.expires_in < 1 || data.expires_in > 86_400 ||
      typeof data.scope !== "string" || !/^[a-z:_ .\-]{1,2048}$/.test(data.scope) ||
      !(data.project_refs === null || (Array.isArray(data.project_refs) &&
        data.project_refs.length <= 100 && data.project_refs.every(ref => typeof ref === "string" && /^[a-z]{20}$/.test(ref)))) ||
      (data.organization_slug != null && !orgSlug(data.organization_slug))) return null;
  return { accessToken: data.access_token, refreshToken: data.refresh_token, expiresAt: Date.now() + data.expires_in * 1000,
    scope: data.scope, projects: data.project_refs, org: data.organization_slug ?? null };
}

// Aggregate endpoint limits also apply when all traffic arrives through one TLS proxy.
const limits = new Map();
function limited(route, cap) {
  const minute = Math.floor(Date.now() / 60_000);
  const previous = limits.get(route);
  const count = previous?.minute === minute ? previous.count + 1 : 1;
  limits.set(route, { minute, count });
  return count > cap;
}

async function callback(url, res) {
  const state = url.searchParams.get("state");
  if (!capability(state) || url.searchParams.getAll("state").length !== 1) {
    return send(res, 400, "Invalid or expired Coreza authorization. Return to setup and reconnect.", true);
  }
  const session = db.prepare("SELECT * FROM sessions WHERE state = ? AND stage = 'pending' AND expires > ?")
    .get(digest(state).toString("hex"), Date.now());
  if (!session) return send(res, 400, "Invalid or expired Coreza authorization. Return to setup and reconnect.", true);
  // Consume the callback state before making any asynchronous request.
  const claimed = db.prepare(
    "UPDATE sessions SET state = NULL, verifier = NULL, stage = 'exchanging' WHERE id = ? AND state = ? AND stage = 'pending' AND expires > ?",
  ).run(session.id, digest(state).toString("hex"), Date.now());
  if (claimed.changes !== 1) return send(res, 400, "This Coreza authorization is no longer available.", true);
  const code = url.searchParams.get("code");
  let bundle;
  if (!url.searchParams.has("error") && token(code) && url.searchParams.getAll("code").length === 1) {
    bundle = await exchange({ grant_type: "authorization_code", code, redirect_uri: redirectUri,
      code_verifier: session.verifier }).catch(() => null);
  }
  const result = bundle && (!session.org || !bundle.org || session.org === bundle.org);
  const updated = db.prepare("UPDATE sessions SET stage = ?, result = ? WHERE id = ? AND stage = 'exchanging' AND expires > ?")
    .run(result ? "ready" : "failed", result ? seal(bundle, session.id) : null, session.id, Date.now());
  return returnToWizard(res, result && updated.changes === 1);
}

async function handle(req, res) {
  const url = new URL(req.url, base.origin);
  const route = url.pathname;
  if (req.method === "GET" && route === "/health") return send(res, 200, { ok: true });
  if (req.headers.host !== base.host) return send(res, 400, { error: "invalid_host" });
  if (req.method === "GET" && route === prefix + "/connected") {
    return send(res, 200, "Supabase connected. Return to the Coreza setup tab.", true);
  }
  if (req.method === "GET" && route === prefix + "/declined") {
    return send(res, 200, "Supabase authorization did not complete. Return to Coreza setup to reconnect.", true);
  }
  if (req.method === "GET" && route === prefix + "/callback") {
    if (limited(route, 90)) return send(res, 429, { error: "rate_limited" });
    return callback(url, res);
  }
  const action = route.startsWith(prefix + "/") ? route.slice(prefix.length + 1) : "";
  const caps = { start: 60, result: 3600, cancel: 120, refresh: 60 };
  if (req.method !== "POST" || !Object.hasOwn(caps, action) || url.search) return send(res, 404, { error: "not_found" });
  if (local && (!capability(req.headers["x-coreza-local-broker"]) ||
      !timingSafeEqual(digest(req.headers["x-coreza-local-broker"]), digest(localCapability)))) {
    return send(res, 403, { error: "invalid_local_capability" });
  }
  if (limited(action, caps[action])) return send(res, 429, { error: "rate_limited" });
  const input = await body(req);
  if (!input) return send(res, 400, { error: "invalid_request" });
  if (action === "refresh") {
    if (!token(input.refreshToken)) return send(res, 400, { error: "invalid_request" });
    const claimed = db.prepare("INSERT OR IGNORE INTO attempted_refresh (digest, expires) VALUES (?, ?)")
      .run(digest(input.refreshToken).toString("hex"), Date.now() + ttl);
    if (claimed.changes !== 1) return send(res, 409, { error: "reconnect_required" });
    const result = await exchange({ grant_type: "refresh_token", refresh_token: input.refreshToken }).catch(() => null);
    return result ? send(res, 200, result) : send(res, 401, { error: "reconnect_required" });
  }
  if (!capability(input.secret)) return send(res, 400, { error: "invalid_request" });
  if (action === "start") {
    if (input.org != null && !orgSlug(input.org)) return send(res, 400, { error: "invalid_request" });
    const id = random();
    const state = random();
    const verifier = random();
    const expiresAt = Date.now() + ttl;
    db.prepare("INSERT INTO sessions (id, state, secret, verifier, org, expires, stage) VALUES (?, ?, ?, ?, ?, ?, 'pending')")
      .run(id, digest(state).toString("hex"), digest(input.secret), verifier, input.org ?? null, expiresAt);
    const authorizationUrl = new URL(provider + "/authorize");
    authorizationUrl.search = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirectUri,
      state, code_challenge: digest(verifier).toString("base64url"), code_challenge_method: "S256" });
    if (input.org) authorizationUrl.searchParams.set("organization_slug", input.org);
    return send(res, 200, { id, authorizationUrl: authorizationUrl.href, expiresAt });
  }
  if (!capability(input.id)) return send(res, 400, { error: "invalid_request" });
  const session = db.prepare("SELECT * FROM sessions WHERE id = ? AND expires > ?").get(input.id, Date.now());
  if (!session || !timingSafeEqual(digest(input.secret), Buffer.from(session.secret))) {
    return send(res, 404, { error: "session_unavailable" });
  }
  if (action === "cancel" || (input.ack === true && session.stage === "ready")) {
    db.prepare("DELETE FROM sessions WHERE id = ?").run(session.id);
    return send(res, 200, { status: "closed" });
  }
  if (session.stage === "ready") return send(res, 200, { status: "ready", bundle: unseal(session.result, session.id) });
  return send(res, 200, { status: session.stage === "failed" ? "failed" : "pending" });
}

const server = http.createServer({ requestTimeout: 25_000, headersTimeout: 10_000, maxHeaderSize: 8192 }, (req, res) => {
  handle(req, res).catch(() => {
    if (!res.headersSent) send(res, 503, { error: "temporarily_unavailable" });
    else res.end();
  });
});
if (local) process.once("disconnect", () => process.exit(0));
server.listen(port, "127.0.0.1", () => {
  if (local) process.send("coreza-oauth-ready");
});
