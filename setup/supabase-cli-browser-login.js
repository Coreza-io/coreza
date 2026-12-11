const path = require("node:path");
const { safeNpxCommand, stopTree, waitForGroup } = require("./setup-child-process");
const { createLoginPromptParser, validVerificationCode } = require("./supabase-cli-login-prompt");

const windows = process.platform === "win32";
const STOP_TIMEOUT = 5_000;
function loadPty() {
  try {
    // Do not accidentally load an incompatible copy from an ancestor project.
    const local = path.join(__dirname, "node_modules", "node-pty");
    if (require(path.join(local, "package.json")).version !== "1.1.0") throw new Error();
    const module = require(local);
    if (typeof module.spawn !== "function") throw new Error();
    return module;
  }
  catch { throw new Error("Browser code entry is unavailable on this system. Choose Supabase CLI terminal login instead."); }
}

// Keep the actual authorization, key exchange and PAT persistence in the official
// CLI. The PTY merely provides its interactive terminal and forwards a code.
async function runBrowserLogin(ptyModule, args, { home, cwd, env, signal, timeout, requestCode, dismissPrompt, progress }) {
  signal?.throwIfAborted();
  const [executable, argv] = safeNpxCommand(args);
  const parser = createLoginPromptParser(home.tokenName);
  home.starting();
  let terminal;
  try {
    if (signal?.aborted) {
      home.stopped(); // no process was spawned
      throw signal.reason;
    }
    // Windows node-pty accepts a verbatim command line string. All args are
    // fixed or validated by safeNpxCommand; no secrets appear in the command.
    terminal = ptyModule.spawn(executable, windows ? argv.join(" ") : argv, {
      name: "xterm", cols: 512, rows: 30, cwd, env,
      ...(windows ? { useConpty: true } : {}),
    });
  } catch (error) {
    // Native spawn can fail after allocating a process. Do not falsely mark
    // it stopped; withCliHome retains the ambiguous ownership record.
    if (signal?.aborted && !terminal) throw signal.reason;
    throw new Error("Could not start the interactive CLI bridge. Check the reported private home before retrying with terminal login.");
  }

  let identity;
  let settled = false;
  let failure;
  let stopTimer;
  let timer;
  let promptTimer;
  let dataSubscription;
  let exitSubscription;
  let stopConfirmed = true;
  let pending = false;
  let exitObserved = false;
  try {
    const result = await new Promise(resolve => {
      function finish(ended, code) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(promptTimer);
        clearTimeout(stopTimer);
        signal?.removeEventListener("abort", abort);
        process.removeListener("SIGINT", interrupt);
        process.removeListener("SIGTERM", interrupt);
        dataSubscription?.dispose();
        exitSubscription?.dispose();
        parser.clear();
        dismissPrompt();
        resolve({ ended, code });
      }
      function stop(reason) {
        if (settled || stopTimer) return;
        failure = reason;
        if (!exitObserved) stopConfirmed = stopTree(terminal.pid, identity);
        stopTimer = setTimeout(() => finish(false), STOP_TIMEOUT);
      }
      const abort = () => stop(signal.reason);
      const interrupt = () => stop(new Error("Supabase CLI browser login was interrupted."));
      timer = setTimeout(() => stop(new Error("Supabase CLI browser login timed out. Retry sign-in.")), timeout);
      // Do not leave the wizard on a spinner for five minutes if the PTY or
      // pinned CLI text contract fails. The entire login still has its own limit.
      promptTimer = setTimeout(() => stop(new Error("The interactive CLI did not present the expected sign-in prompt. Choose terminal login.")), Math.min(90_000, timeout));
      signal?.addEventListener("abort", abort, { once: true });
      process.on("SIGINT", interrupt);
      process.on("SIGTERM", interrupt);
      exitSubscription = terminal.onExit(event => {
        exitObserved = true;
        finish(true, event.exitCode);
      });
      dataSubscription = terminal.onData(chunk => {
        if (settled || failure || pending) return;
        const prompt = parser.feed(chunk);
        if (!prompt) return;
        clearTimeout(promptTimer);
        pending = true;
        (async () => {
          let value;
          do {
            value = await requestCode(prompt.url, prompt.attempt);
            if (settled || failure || signal?.aborted) return;
          } while (!validVerificationCode(value));
          // Reset the parser before writing: the PTY may echo the input.
          parser.submitted();
          pending = false;
          progress("Verifying your Supabase code…");
          terminal.write(value.trim() + "\r");
          // A valid code can take time for the official CLI to verify. The
          // overall login timeout still applies, including subsequent retries.
          value = undefined;
        })().catch(() => {
          if (!settled && !failure) stop(new Error("Supabase verification-code entry was interrupted."));
        });
      });
      try { identity = home.running(terminal.pid); }
      catch { stop(new Error("Could not record ownership of the interactive CLI process.")); }
      if (signal?.aborted) abort();
    });
    if (!result.ended || (windows && !stopConfirmed) ||
        (!windows && !await waitForGroup(terminal.pid))) {
      const error = new Error("The interactive Supabase CLI process tree may still be running.");
      error.cliStopReason = failure?.message;
      throw error;
    }
    home.stopped();
    if (failure) throw failure;
    signal?.throwIfAborted();
    return result.code;
  } finally {
    // On an ambiguous shutdown, withCliHome preserves the owner record and
    // setup lock. Do not issue an unverified PID kill or delete its home.
    parser.clear();
  }
}
module.exports = { loadPty, runBrowserLogin };
