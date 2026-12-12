const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");
const { validVerificationCode } = require("./supabase-cli-login-prompt");

const random = () => randomBytes(32).toString("base64url");
const assets = {
  "/": ["index.html", "text/html"],
  "/setup.css": ["setup.css", "text/css"],
  "/setup-client.js": ["setup-client.js", "text/javascript"],
};
const cancelled = "Setup cancelled. Any confirmed or pending cloud creation is saved for the next run.";

async function readBody(req) {
  if (req.headers["content-type"] !== "application/json") return null;
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 8192) return null;
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks)); } catch { return null; }
}

function openBrowser(url) {
  const args = process.platform === "win32" ? ["rundll32.exe", "url.dll,FileProtocolHandler", url]
    : process.platform === "darwin" ? ["open", url] : ["xdg-open", url];
  const env = require("./setup-secrets").environmentWithoutSupabaseSetupSecrets(process.env);
  for (const name of Object.keys(env)) {
    if (/^(?:VITE_)?(?:SUPABASE_SECRET_KEY|COREZA_ENCRYPTION_KEY)$/i.test(name)) delete env[name];
  }
  const child = spawn(args[0], args.slice(1), {
    // An installer launched with Advanced credentials must not pass them into the browser.
    env,
    stdio: "ignore", windowsHide: true, detached: true,
  });
  child.on("error", () => {});
  child.unref();
}

async function startSetupUi() {
  let bootstrap = random();
  const session = random();
  const controller = new AbortController();
  const status = { step: 1, message: "Preparing dependency installation…", dependencyCompleted: 0, prompt: null, finished: false };
  let answer;
  let origin;
  let host;
  function cancel() {
    controller.abort(new Error(cancelled));
    answer?.reject(controller.signal.reason);
    answer = undefined;
    status.prompt = null;
  }

  const server = http.createServer({ requestTimeout: 15_000, headersTimeout: 10_000, maxHeaderSize: 8192 }, async (req, res) => {
    const send = (code, value, type = "application/json", headers = {}) => {
      res.writeHead(code, {
        "Content-Type": `${type}; charset=utf-8`, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff", "Cross-Origin-Resource-Policy": "same-origin",
        "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
        ...headers,
      });
      res.end(type === "application/json" ? JSON.stringify(value) : value);
    };
    try {
      if (req.headers.host !== host) return send(403, {});
      if (req.method === "GET" && Object.hasOwn(assets, req.url)) {
        const [name, type] = assets[req.url];
        return send(200, fs.readFileSync(path.join(__dirname, "ui", name)), type);
      }
      const authenticated = !bootstrap && req.headers["x-coreza-setup"] === session;
      if (req.method === "GET" && req.url === "/state") return authenticated ? send(200, status) : send(403, {});
      if (req.method !== "POST" || req.headers.origin !== origin) return send(403, {});
      if (req.url === "/bootstrap") {
        const data = await readBody(req);
        if (!bootstrap || data?.token !== bootstrap) return send(403, {});
        bootstrap = undefined;
        // Browser cookies are shared across ports on 127.0.0.1. Keep this capability in the wizard tab instead.
        return send(200, { session });
      }
      if (!authenticated) return send(403, {});
      if (req.url === "/close" && status.finished) {
        send(200, {});
        server.close();
        return;
      }
      if (req.url === "/cancel" && !status.finished) {
        cancel();
        status.message = cancelled;
        return send(200, {});
      }
      if (req.url !== "/answer") return send(404, {});
      const data = await readBody(req);
      if (!answer || data?.id !== status.prompt?.id ||
          (typeof data.value !== "string" && typeof data.value !== "boolean") ||
          (typeof data.value === "string" && data.value.length > 4096)) return send(400, {});
      if (status.prompt.kind === "verification" && !validVerificationCode(data.value)) return send(400, {});
      if (status.prompt.kind === "select" && !status.prompt.options?.some(option => option.value === data.value)) return send(400, {});
      if (status.prompt.kind === "redis-confirm" && typeof data.value !== "boolean") return send(400, {});
      const current = answer;
      answer = undefined;
      status.prompt = null;
      send(200, {});
      current.resolve(data.value);
    } catch {
      if (!res.headersSent) send(500, {});
      else res.end();
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  host = `127.0.0.1:${server.address().port}`;
  origin = `http://${host}`;
  const url = `${origin}/#${bootstrap}`;
  if (process.stdout.isTTY) console.log(`One-time setup link (open locally if your browser did not open): ${url}`);
  openBrowser(url);
  const timeout = setTimeout(cancel, 60 * 60_000);
  timeout.unref();
  return {
    signal: controller.signal,
    showConnection(url) {
      status.prompt = { id: random(), kind: "connect", label: "Authorize Coreza in Supabase, then return to this tab.", url };
    },
    clearPrompt() { status.prompt = null; },
    dismissPrompt() {
      const current = answer;
      answer = undefined;
      status.prompt = null;
      current?.reject(new Error("The Supabase CLI login prompt closed."));
    },
    showTokenRevocation(name, url) {
      status.tokenRevocation ??= { names: [], url };
      status.tokenRevocation.names.push(name);
    },
    progress(step, message, dependencyCompleted) {
      if (!Number.isInteger(step) || step < 1 || step > 5) throw new Error("Invalid setup step.");
      if (dependencyCompleted !== undefined) {
        if (step !== 1 || !Number.isInteger(dependencyCompleted) ||
            dependencyCompleted < 0 || dependencyCompleted > 4) throw new Error("Invalid dependency progress.");
        status.dependencyCompleted = dependencyCompleted;
      }
      // Existing callers retain logical steps 1–5; Redis occupies visual step 2.
      status.step = step === 1 ? 1 : step + 1;
      status.message = message;
    },
    redisChoice(error) {
      status.step = 2;
      status.message = "Choose how Coreza should obtain Redis.";
      status.redisError = error || null;
      status.redisLog ??= [];
      status.redisCompleted ??= 0;
    },
    redisProgress(message, reset = false, completed) {
      status.step = 2;
      status.message = message;
      if (reset) { status.redisLog = []; status.redisError = null; status.redisCompleted = 0; }
      if (Number.isInteger(completed) && completed >= 0 && completed <= 5) {
        status.redisCompleted = Math.max(status.redisCompleted || 0, completed);
      }
      status.redisLog ??= [];
      if (status.redisLog.at(-1) !== message) status.redisLog.push(message);
      status.redisLog = status.redisLog.slice(-15);
    },
    ask(label, { kind = "text", options, url, placeholder } = {}) {
      controller.signal.throwIfAborted();
      status.prompt = { id: random(), kind, label, options, url, placeholder };
      return new Promise((resolve, reject) => { answer = { resolve, reject }; });
    },
    async finish(message, success, autoClose = false) {
      clearTimeout(timeout);
      status.message = message;
      status.finished = true;
      status.success = success;
      status.autoClose = autoClose;
      status.prompt = null;
      if (server.listening) {
        await Promise.race([new Promise(resolve => server.once("close", resolve)), delay(15_000, undefined, { ref: false })]);
        server.close();
      }
      server.closeAllConnections();
      bootstrap = undefined;
    },
  };
}

module.exports = { startSetupUi };
