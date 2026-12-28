const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { setTimeout: sleep } = require("node:timers/promises");
const { groupStopped, processIdentity } = require("./supabase-cli-home");
const { createCliDiagnostics } = require("./supabase-cli-diagnostics");

const windows = process.platform === "win32";
const STOP_TIMEOUT = 5_000;
const system32 = () => path.join(process.env.SystemRoot ?? "C:\\Windows", "System32");

function stopTree(pid, identity) {
  if (windows && !identity) return false;
  if (identity && processIdentity(pid) !== identity) return false;
  if (windows) {
    // Never use a broad process-name kill or fall back to stopping only the root PID.
    return spawnSync(path.join(system32(), "taskkill.exe"), ["/pid", String(pid), "/t", "/f"], {
      env: { SystemRoot: path.dirname(system32()) }, stdio: "ignore", windowsHide: true, timeout: STOP_TIMEOUT,
    }).status === 0;
  }
  try {
    process.kill(-pid, "SIGKILL");
    return true;
  } catch (error) {
    return error.code === "ESRCH";
  }
}

async function waitForGroup(pid) {
  const deadline = Date.now() + STOP_TIMEOUT;
  while (!groupStopped(pid)) {
    if (Date.now() >= deadline) return false;
    await sleep(100);
  }
  return true;
}

function safeNpxCommand(args) {
  // These arguments consist only of public fixed flags, a pin, a validated ref or an installer UUID.
  if (!args.every(arg => /^[-a-zA-Z0-9.@=/]+$/.test(arg))) {
    throw new Error("Unsafe Supabase CLI argument.");
  }
  return windows ? [path.join(system32(), "cmd.exe"), ["/d", "/s", "/c", `"npx.cmd ${args.join(" ")}"`]] : ["npx", args];
}

async function runSetupCli(args, { home, label, cwd, env, signal, timeout, interactive = false, onDiagnostic, stagedVersions }) {
  signal?.throwIfAborted();
  const [executable, argv] = safeNpxCommand(args);
  const terminal = interactive && !windows ? spawnSync("stty", ["-g"], {
    cwd, env, encoding: "utf8", stdio: ["inherit", "pipe", "ignore"], timeout: 2_000,
  }) : undefined;
  if (terminal && (terminal.status !== 0 || !terminal.stdout?.trim())) {
    throw new Error("Could not read the terminal settings for CLI login. Choose manual PAT.");
  }

  home.starting();
  let child;
  const diagnostics = interactive ? undefined : createCliDiagnostics(stagedVersions);
  try {
    signal?.throwIfAborted();
    child = spawn(executable, argv, {
      cwd, env, stdio: interactive ? "inherit" : ["ignore", "pipe", "pipe"],
      detached: !windows, windowsVerbatimArguments: windows, windowsHide: !interactive,
    });
  } catch (error) {
    home.stopped();
    if (signal?.aborted) throw signal.reason;
    throw new Error(`Could not launch Supabase CLI for ${label}.`);
  }

  child.stdout?.on("data", chunk => diagnostics.stdout(chunk));
  child.stderr?.on("data", chunk => diagnostics.stderr(chunk));
  try {
    const result = await new Promise(resolve => {
      let identity;
      let failure;
      let stopConfirmed = true;
      let stopTimer;
      let settled = false;
      function finish(ended, code) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(stopTimer);
        signal?.removeEventListener("abort", abort);
        process.removeListener("SIGINT", interrupt);
        process.removeListener("SIGTERM", interrupt);
        resolve({ ended, code, failure, stopConfirmed });
      }
      function stop(reason) {
        if (settled || stopTimer) return;
        failure = reason;
        // Pipes can remain open after a wrapper exits if a descendant is still alive.
        // Keep shutdown bounded and preserve the home when the tree cannot be confirmed.
        if (child.pid && child.exitCode === null && child.signalCode === null) {
          stopConfirmed = stopTree(child.pid, identity);
        } else if (child.pid && windows) {
          stopConfirmed = false;
        }
        stopTimer = setTimeout(() => finish(false), STOP_TIMEOUT);
      }
      const abort = () => stop(signal.reason);
      const interrupt = () => stop(new Error(`Supabase CLI ${label} was interrupted.`));
      const timer = setTimeout(() => stop(new Error(`Supabase CLI ${label} timed out after ${timeout / 60_000} minutes.`)), timeout);
      signal?.addEventListener("abort", abort, { once: true });
      process.on("SIGINT", interrupt);
      process.on("SIGTERM", interrupt);
      child.on("error", () => {
        failure ??= new Error(`Could not launch Supabase CLI for ${label}.`);
      });
      child.once("close", code => finish(true, code));
      try {
        if (child.pid) identity = home.running(child.pid);
      } catch {
        stop(new Error("Could not record ownership of the Supabase CLI process."));
      }
      if (signal?.aborted) abort();
    });

    if (!result.ended || (windows && !result.stopConfirmed) ||
        (!windows && child.pid && !await waitForGroup(child.pid))) {
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
      const error = new Error(`The Supabase CLI process for ${label} may still be running.`);
      error.cliStopReason = result.failure?.message;
      throw error;
    }
    home.stopped();
    if (result.failure) throw result.failure;
    signal?.throwIfAborted();
    if (result.code !== 0 && diagnostics) onDiagnostic?.(diagnostics.finish());
    return result.code;
  } finally {
    diagnostics?.finish();
    if (terminal && spawnSync("stty", [terminal.stdout.trim()], {
      cwd, env, stdio: ["inherit", "ignore", "ignore"], timeout: 2_000,
    }).status !== 0) {
      console.warn("Could not restore terminal settings. Run stty sane if terminal input is affected.");
    }
  }
}

module.exports = { runSetupCli, safeNpxCommand, stopTree, waitForGroup };
