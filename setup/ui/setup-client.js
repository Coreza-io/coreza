"use strict";

const status = document.querySelector("#status");
const heading = document.querySelector("#heading");
const form = document.querySelector("#prompt");
const cancel = document.querySelector("#cancel");
const steps = [...document.querySelectorAll("ol li")];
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
  form.hidden = !prompt;
  if (!prompt) return;
  const label = document.createElement("label");
  label.textContent = prompt.label;
  form.append(label);
  if (prompt.kind === "connect") {
    const link = document.createElement("a");
    link.className = "action";
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.href = prompt.url;
    link.textContent = "Connect Supabase";
    form.append(link);
    return;
  }
  let input;
  if (prompt.kind === "password" || prompt.kind === "text" || prompt.kind === "select") {
    input = document.createElement(prompt.kind === "select" ? "select" : "input");
    input.id = "answer";
    label.htmlFor = input.id;
    if (prompt.kind === "select") {
      for (const option of prompt.options) input.add(new Option(option.label, option.value));
    } else {
      input.type = prompt.kind;
      input.autocomplete = "off";
    }
    form.append(input);
  }
  const submit = document.createElement("button");
  submit.textContent = prompt.kind === "project" ? "Create Coreza Project" : prompt.kind === "confirm" ? "Approve" : "Continue";
  form.append(submit);
  form.onsubmit = async event => {
    event.preventDefault();
    submit.disabled = true;
    const value = input ? input.value : true;
    if (input?.type === "password") input.value = "";
    try {
      if (!(await post("/answer", { id: prompt.id, value })).ok) throw new Error();
    } catch {
      submit.disabled = false;
      status.textContent = "Could not submit to the installer. Try again or cancel setup.";
    }
  };
}

async function poll() {
  if (stopped) return;
  try {
    const response = await fetch("/state", { cache: "no-store", headers: { "X-Coreza-Setup": session } });
    if (!response.ok) throw new Error();
    const state = await response.json();
    heading.textContent = state.finished ? (state.success ? "Setup complete" : "Setup stopped")
      : steps[state.step - 1].textContent;
    steps.forEach((step, i) => i === state.step - 1 ? step.setAttribute("aria-current", "step") : step.removeAttribute("aria-current"));
    status.textContent = state.message;
    renderPrompt(state.prompt);
    if (state.finished) {
      stopped = true;
      cancel.textContent = "Close setup";
      cancel.onclick = () => post("/close").then(() => { cancel.disabled = true; }).catch(() => {});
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
