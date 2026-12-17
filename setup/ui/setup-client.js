"use strict";

const status = document.querySelector("#status");
const heading = document.querySelector("#heading");
const form = document.querySelector("#prompt");
const cancel = document.querySelector("#cancel");
const tokenRevocation = document.querySelector("#token-revocation");
const steps = [...document.querySelectorAll('ol[aria-label="Setup steps"] li')];
const supabaseStage = document.querySelector("#supabase-stage");
const dependencyProgress = document.querySelector("#dependency-progress");
const dependencyMeter = document.querySelector("#dependency-meter");
const dependencyCount = document.querySelector("#dependency-count");
const dependencyTasks = [...document.querySelectorAll("#dependency-tasks li")];
const redisProgress = document.querySelector("#redis-progress");
const redisError = document.querySelector("#redis-error");
const redisLog = document.querySelector("#redis-log");
const redisMeter = document.querySelector("#redis-meter");
const redisCount = document.querySelector("#redis-count");
const redisTasks = [...document.querySelectorAll("#redis-tasks li")];
let session;
let promptId;
let stopped = false;

function post(route, data = {}) {
  return fetch(route, { method: "POST", headers: { "Content-Type": "application/json",
    "X-Coreza-Setup": session ?? "" }, body: JSON.stringify(data) });
}

function renderPrompt(prompt) {
  if (promptId === prompt?.id) return;
  promptId = prompt?.id;
  form.replaceChildren();
  form.onsubmit = null;
  form.hidden = !prompt;
  if (!prompt) return;
  const label = document.createElement("label");
  label.textContent = prompt.label;
  form.append(label);
  if (prompt.kind === "connect" || prompt.kind === "verification") {
    const link = document.createElement("a");
    link.className = "action";
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.href = prompt.url;
    link.textContent = prompt.kind === "verification" ? "Sign in to Supabase" : "Connect Supabase";
    if (prompt.kind === "verification") {
      let url;
      try { url = new URL(prompt.url); } catch { return; }
      if (url.origin !== "https://supabase.com" || url.pathname !== "/dashboard/cli/login") return;
    }
    if (prompt.kind === "verification") {
      // Place the sign-in action before the code label and input.
      link.classList.add("verification-link");
      form.insertBefore(link, label);
    } else {
      form.append(link);
      return;
    }
  }
  let input;
  if (prompt.kind === "password" || prompt.kind === "verification" || prompt.kind === "text" || prompt.kind === "select") {
    input = document.createElement(prompt.kind === "select" ? "select" : "input");
    input.id = "answer";
    label.htmlFor = input.id;
    if (prompt.kind === "select") {
      if (prompt.placeholder) {
        const placeholder = new Option(prompt.placeholder, "", true, true);
        placeholder.disabled = true;
        input.add(placeholder);
        input.required = true;
      }
      for (const option of prompt.options) input.add(new Option(option.label, option.value));
    } else {
      input.type = prompt.kind === "verification" ? "password" : prompt.kind;
      input.autocomplete = "off";
      if (prompt.kind === "verification") {
        input.required = true;
        input.maxLength = 32;
        input.pattern = "[A-Za-z0-9]{1,32}";
        input.placeholder = "Paste verification code";
        input.spellcheck = false;
      }
    }
    form.append(input);
  }
  const submit = document.createElement("button");
  submit.textContent = { project: "Create project", confirm: "Approve", "redis-confirm": "Approve and continue", consent: "Approve Supabase sign-in", verification: "Verify and continue" }[prompt.kind] ?? "Continue";
  form.append(submit);
  const decline = ["consent", "redis-confirm"].includes(prompt.kind) ? document.createElement("button") : undefined;
  if (decline) {
    decline.className = "secondary";
    decline.textContent = prompt.kind === "redis-confirm" ? "Choose another method" : "Cancel sign-in";
    form.append(" ", decline);
  }
  form.onsubmit = async event => {
    event.preventDefault();
    submit.disabled = true;
    if (decline) decline.disabled = true;
    const value = input ? (prompt.kind === "verification" ? input.value.trim() : input.value) : event.submitter !== decline;
    if (input?.type === "password") input.value = "";
    try {
      if (!(await post("/answer", { id: prompt.id, value })).ok) throw new Error();
    } catch {
      submit.disabled = false;
      if (decline) decline.disabled = false;
      status.textContent = "Could not submit to the installer. Try again or cancel setup.";
    }
  };
}

function renderRevocation(revocation) {
  if (!revocation) return;
  tokenRevocation.hidden = false;
  tokenRevocation.firstChild.textContent = `After setup, revoke any of these tokens that were created: ${revocation.names.join(", ")}. `;
  tokenRevocation.querySelector("a").href = revocation.url;
}

function renderDependencies(state) {
  dependencyProgress.hidden = state.step !== 1;
  if (dependencyProgress.hidden) return;
  const completed = Number.isInteger(state.dependencyCompleted) ?
    Math.max(0, Math.min(dependencyTasks.length, state.dependencyCompleted)) : 0;
  dependencyMeter.value = completed;
  dependencyCount.textContent = `${completed} of ${dependencyTasks.length} tasks completed`;
  dependencyTasks.forEach((task, i) => {
    const phase = i < completed ? "complete" : i === completed ?
      (state.finished ? "stopped" : "running") : "pending";
    task.dataset.phase = phase;
    task.querySelector("span").textContent = {
      complete: "Done", running: "In progress", pending: "Pending", stopped: "Stopped",
    }[phase];
  });
}

function renderRedis(state) {
  redisProgress.hidden = state.step !== 2;
  if (redisProgress.hidden) return;
  redisError.hidden = !state.redisError;
  redisError.textContent = state.redisError || "";
  const completed = Math.max(0, Math.min(redisTasks.length, state.redisCompleted || 0));
  redisMeter.value = completed;
  redisCount.textContent = `${completed} of ${redisTasks.length} milestones completed`;
  redisTasks.forEach((task, index) => {
    const phase = index < completed ? "complete" : index === completed ? (state.redisError || state.finished ? "stopped" : "running") : "pending";
    task.dataset.phase = phase;
    task.querySelector("span").textContent = { complete: "Done", running: "In progress", pending: "Pending", stopped: "Stopped" }[phase];
  });
  const rows = (state.redisLog || []).map(message => {
    const item = document.createElement("li");
    item.textContent = message;
    return item;
  });
  redisLog.replaceChildren(...rows);
}

function renderStep(state) {
  // The installer retains its six internal states; group the three
  // Supabase states into a single navigation item without changing prompts.
  const index = [0, 1, 2, 2, 2, 3][state.step - 1];
  if (!Number.isInteger(state.step) || index === undefined || !steps[index]) {
    throw new Error("Invalid setup step.");
  }
  const substage = { 3: "Connect account", 4: "Choose project", 5: "Configure database" }[state.step];
  heading.textContent = state.finished ? (state.success ? "Setup complete" : "Setup stopped") : steps[index].textContent;
  steps.forEach((step, i) => i === index ? step.setAttribute("aria-current", "step") : step.removeAttribute("aria-current"));
  // Retain the failed/cancelled substage so the stopped screen identifies
  // which part of Supabase setup was interrupted.
  supabaseStage.hidden = !substage || Boolean(state.finished && state.success);
  supabaseStage.textContent = substage || "";
}

async function poll() {
  if (stopped) return;
  try {
    const response = await fetch("/state", { cache: "no-store", headers: { "X-Coreza-Setup": session } });
    if (!response.ok) throw new Error();
    const state = await response.json();
    renderStep(state);
    status.textContent = state.message;
    renderDependencies(state);
    renderRedis(state);
    renderRevocation(state.tokenRevocation);
    renderPrompt(state.prompt);
    if (state.finished) {
      stopped = true;
      cancel.textContent = "Close setup";
      cancel.onclick = () => post("/close").then(() => { cancel.disabled = true; }).catch(() => {});
      if (state.success && state.autoClose) {
        // Browser-opened tabs are not always script-closeable. Close the
        // local server regardless, then attempt to close only this tab.
        try { await post("/close"); } catch { /* server may already have exited */ }
        cancel.hidden = true;
        window.close();
        status.textContent = state.message + " You can close this tab if your browser keeps it open.";
      }
    }
  } catch {
    status.textContent = "The local installer is unavailable. Check the terminal for the latest result.";
  } finally { if (!stopped) setTimeout(poll, 600); }
}

(async () => {
  const token = location.hash.slice(1);
  history.replaceState(null, "", "/");
  try {
    if (!token) throw new Error();
    const response = await post("/bootstrap", { token });
    if (!response.ok) throw new Error();
    ({ session } = await response.json());
  } catch {
    status.textContent = "This setup tab has no active connection. Restart the wizard to open a new tab.";
    cancel.disabled = true;
    return;
  }
  cancel.onclick = () => { form.reset(); post("/cancel").catch(() => {}); };
  await poll();
})();
