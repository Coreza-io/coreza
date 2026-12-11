const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { setTimeout: sleep } = require("node:timers/promises");
const { createSupabaseManagement, orgSlug, validRef } = require("./supabase-management");
const { question } = require("./setup-secrets");

const filename = ".coreza-supabase-provisioning.json";
const interactive = () => process.stdin.isTTY && process.stdout.isTTY;
const nameValid = value => typeof value === "string" && /^[^\x00-\x1f\x7f]{1,256}$/.test(value) && value.trim() === value;
const regionValid = value => typeof value === "string" && /^[a-z]{2}(?:-[a-z]+)+-\d+$/.test(value);
const keyIdValid = value => typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
const keyTypes = ["publishable", "secret"];
const services = ["db", "auth", "rest", "realtime", "storage"];

function validRecord(state) {
  if (!state || state.version !== 1 || typeof state.id !== "string" ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(state.id)) return false;
  if (state.org !== undefined && !orgSlug(state.org)) return false;
  if (state.project !== undefined && (!state.org || !validRef(state.project))) return false;
  if (state.project && (!nameValid(state.name) || !regionValid(state.region))) return false;
  if (state.adopted !== undefined && (state.adopted !== true || !state.project)) return false;
  if (state.keys !== undefined && (!state.project || !state.keys || Array.isArray(state.keys) ||
      typeof state.keys !== "object" || Object.entries(state.keys).some(([type, id]) =>
        !keyTypes.includes(type) || !keyIdValid(id)))) return false;
  const intent = state.intent;
  if (intent === undefined) return true;
  if (!intent || !nameValid(intent.name) || !Array.isArray(intent.before)) return false;
  if (intent.type === "organization") return !state.org && intent.before.every(orgSlug);
  if (intent.type === "project") return state.org && !state.project && regionValid(intent.region) &&
    Number.isSafeInteger(intent.started) && intent.before.every(validRef);
  return intent.type === "key" && state.project && keyTypes.includes(intent.keyType) && intent.before.every(keyIdValid);
}

function readProvisioning(root) {
  const { readFileSnapshot, assertPrivateSetupFile } = require("./backendEnv");
  const snapshot = readFileSnapshot(path.join(root, filename), assertPrivateSetupFile);
  if (!snapshot.stat) return { snapshot };
  let state;
  try { state = JSON.parse(snapshot.contents); } catch { /* Invalid record is handled below. */ }
  if (!validRecord(state)) throw new Error("Invalid Supabase provisioning record. Review it before running setup again.");
  return { snapshot, state };
}

function writeProvisioning(root, current, state) {
  const { publishPrivateEnv, assertPrivateSetupFile } = require("./backendEnv");
  if (!validRecord(state)) throw new Error("Refusing to save an invalid Supabase provisioning record.");
  publishPrivateEnv(path.join(root, filename), current.snapshot, JSON.stringify(state) + "\n", { beforeRead: assertPrivateSetupFile });
  return readProvisioning(root);
}

async function confirm(message) {
  if (!/^y(es)?$/i.test((await question(`${message} [y/N] `)).trim())) {
    throw new Error("Supabase setup cancelled before the proposed operation.");
  }
}

async function waitUntilReady(api, ref, org, signal) {
  const deadline = Date.now() + 5 * 60_000;
  let delay = 2_000;
  do {
    signal?.throwIfAborted();
    try {
      const project = await api.getProject(ref);
      if (project.ref !== ref || project.organization_slug !== org) throw new Error("The confirmed Supabase project or organization changed.");
      if (["INACTIVE", "INIT_FAILED", "REMOVED", "RESTORE_FAILED"].includes(project.status)) {
        throw new Error(`Supabase project ${ref} is not ready (${project.status}). Check the dashboard and rerun setup for this project.`);
      }
      if (project.status === "ACTIVE_HEALTHY") {
        const health = await api.serviceHealth(ref, services);
        if (services.every(service => health.some(row => row.name === service && row.status === "ACTIVE_HEALTHY"))) return;
      }
    } catch (error) {
      // The project and its service endpoints may appear at different times.
      if (![404, 500, 502, 503, 504].includes(error.status)) throw error;
    }
    await sleep(Math.min(delay, Math.max(0, deadline - Date.now())), undefined, { signal });
    delay = Math.min(delay * 2, 12_000);
  } while (Date.now() < deadline);
  throw new Error(`Supabase project ${ref} is still starting. Rerun setup to check the same project.`);
}

function selectKey(keys, type, id) {
  const matching = keys.filter(key => key.type === type);
  if (id) return matching.find(key => key.id === id);
  if (matching.length === 1) return matching[0];
  const defaults = matching.filter(key => key.name === "default");
  if (defaults.length === 1) return defaults[0];
  if (matching.length) throw new Error(`Several Supabase ${type} keys are available. Use Advanced for this project to supply the intended key.`);
}

async function provisionSupabase(root, record, config, persistCredentials, {
  auth, ui, organizations, collectPassword, checkExistingProject,
} = {}) {
  const api = createSupabaseManagement(auth ?? config.supabaseAccessToken, { signal: ui?.signal });
  const env = process.env;
  const noninteractive = !ui && !interactive();
  const ask = (label, options) => ui ? ui.ask(label, options) : question(label);
  const approve = async (message, kind = "confirm") => {
    if (!ui) return confirm(message);
    if (await ui.ask(message, { kind }) !== true) throw new Error("Supabase setup cancelled before the proposed operation.");
  };
  const orgInput = auth?.org ?? env.COREZA_SETUP_ORG_SLUG;
  if (auth && env.COREZA_SETUP_ORG_SLUG && env.COREZA_SETUP_ORG_SLUG !== auth.org) {
    throw new Error("The requested organization differs from the authorized Supabase organization.");
  }
  const newOrgName = env.COREZA_SETUP_ORG_NAME;
  const regionInput = env.COREZA_SETUP_REGION;
  const nameInput = env.COREZA_SETUP_PROJECT_NAME ?? "Coreza";

  if ((orgInput !== undefined && !orgSlug(orgInput)) ||
      (newOrgName !== undefined && !nameValid(newOrgName)) || (orgInput && newOrgName) ||
      (regionInput !== undefined && !regionValid(regionInput)) || !nameValid(nameInput)) {
    throw new Error("Check the Supabase organization, project name and region setup inputs.");
  }

  function save(changes) {
    record = writeProvisioning(root, record, { version: 1, id: record.state?.id ?? randomUUID(), ...record.state, ...changes });
  }

  function approveBeforeCreation() {
    if (noninteractive && (env.COREZA_SETUP_APPROVE_CREATE !== "true" || env.COREZA_SETUP_APPROVE_COST !== "dashboard-verified")) {
      throw new Error("Noninteractive creation requires COREZA_SETUP_APPROVE_CREATE=true and COREZA_SETUP_APPROVE_COST=dashboard-verified after checking the Supabase dashboard.");
    }
  }

  async function mutate(intent, call, verify) {
    ui?.signal.throwIfAborted();
    save({ intent });
    let result;
    try {
      result = await call();
    } catch (error) {
      if (error.requestNotSent || [400, 401, 402, 403, 404, 409, 422].includes(error.status)) {
        save({ intent: undefined });
        throw error;
      }
      throw new Error(`${error.message} Creation could not be confirmed. Keep the local intent and follow dashboard reconciliation in docs/SETUP.md.`);
    }
    try {
      save({ ...verify(result), intent: undefined });
    } catch (error) {
      throw new Error(`${error.message} Keep the local intent and follow dashboard reconciliation in docs/SETUP.md.`);
    }
  }

  async function reconcile(intent) {
    const requireCandidate = (candidate, id, variable) => {
      if (!candidate || intent.before.includes(id)) {
        throw new Error(`Supabase ${intent.type} creation is unconfirmed. Verify the resource in the dashboard and set ${variable} to its confirmed ID before rerunning. Setup will not create a replacement.`);
      }
    };
    if (intent.type === "organization") {
      const id = env.COREZA_SETUP_RECONCILE_ORG_SLUG;
      if (auth && id && id !== auth.org) {
        throw new Error("The reconciled organization must match the OAuth grant.");
      }
      const org = id && (organizations ?? await api.listOrganizations()).find(row => row.slug === id && row.name === intent.name);
      requireCandidate(org, id, "COREZA_SETUP_RECONCILE_ORG_SLUG");
      save({ org: id, intent: undefined });
    } else if (intent.type === "project") {
      const id = env.COREZA_SETUP_RECONCILE_PROJECT_REF;
      const project = validRef(id) && await api.getProject(id);
      const matches = project && project.ref === id && project.name === intent.name &&
        project.organization_slug === record.state.org && project.region === intent.region &&
        Date.parse(project.created_at) >= intent.started - 5 * 60_000;
      requireCandidate(matches, id, "COREZA_SETUP_RECONCILE_PROJECT_REF");
      save({ project: id, name: intent.name, region: intent.region, intent: undefined });
    } else {
      const id = env.COREZA_SETUP_RECONCILE_KEY_ID;
      const key = id && (await api.listApiKeys(record.state.project)).find(row => row.id === id &&
        row.type === intent.keyType && row.name === intent.name);
      requireCandidate(key, id, "COREZA_SETUP_RECONCILE_KEY_ID");
      save({ keys: { ...record.state.keys, [intent.keyType]: id }, intent: undefined });
    }
  }

  if (record.state?.intent) await reconcile(record.state.intent);
  if (orgInput && record.state?.org && orgInput !== record.state.org) {
    throw new Error("The requested organization conflicts with this installation's provisioning record.");
  }
  if (!record.state?.project && noninteractive && !regionInput) {
    throw new Error("Set COREZA_SETUP_REGION to an available Supabase region for noninteractive creation.");
  }
  if (!record.state?.org) {
    organizations ??= await api.listOrganizations();
    let slug = orgInput;
    const createOption = "!create";
    if (!slug && !newOrgName && ui) {
      const options = organizations.map(org => ({
        value: org.slug,
        label: `${org.name} (${org.slug})${typeof org.plan === "string" ? ` · ${org.plan}` : ""}`,
      }));
      options.push({ value: createOption, label: "Create a Supabase organization" });
      slug = await ask(organizations.length ? "Choose a Supabase organization."
        : "This PAT can see no organizations. Verify its scope before creating one.",
      { kind: "select", options, placeholder: "Select an organization or creation" });
    }
    if (!slug && !newOrgName && organizations.length && !noninteractive) {
      for (const org of organizations) console.log(`Supabase organization: ${org.slug} (${JSON.stringify(org.name)})`);
      if (organizations.length === 1) {
        slug = organizations[0].slug;
        await approve(`Use Supabase organization ${slug}?`);
      } else {
        slug = (await ask("Supabase organization slug: ")).trim();
      }
    }
    if (slug === createOption || (!slug && (newOrgName || !organizations.length))) {
      if (auth) throw new Error("Use the Supabase organization covered by your OAuth grant.");
      const name = newOrgName ?? (await ask("Name for a new Supabase organization: ")).trim();
      if (!nameValid(name)) throw new Error("Enter a valid Supabase organization name.");
      approveBeforeCreation();
      if (!noninteractive) await approve(`Create Supabase organization "${name}" after reviewing dashboard pricing?`);
      if (!record.state) save({});
      await persistCredentials(record.state.id);
      await mutate({ type: "organization", name, before: organizations.map(org => org.slug) }, () => api.createOrganization(name), result => {
        if (result.name !== name || organizations.some(org => org.slug === result.slug)) {
          throw new Error("Supabase returned an organization that does not match the approved creation.");
        }
        return { org: result.slug };
      });
    } else {
      if (!organizations.some(org => org.slug === slug)) throw new Error("Choose an organization visible to your Supabase authorization.");
      save({ org: slug });
    }
  }

  const slug = record.state.org;
  let projects;
  let existingProjectChecked = false;
  if (!record.state.project && ui) {
    projects = await api.listProjects(slug);
    const eligible = projects.filter(project => !project.is_branch);
    const target = await ask(`Choose a project in ${slug}.`, {
      kind: "select", placeholder: "Select a project or creation",
      options: [...eligible.map(project => ({
        label: `${project.name} (${project.ref}, ${project.region})`, value: project.ref,
      })), { label: "Create a Supabase project", value: "create" }],
    });
    if (target !== "create") {
      const listed = eligible.find(project => project.ref === target);
      if (!listed) throw new Error("Choose a project from the selected organization.");
      const confirmed = await api.getProject(listed.ref);
      if (confirmed.ref !== listed.ref || confirmed.organization_slug !== slug ||
          confirmed.name !== listed.name || confirmed.region !== listed.region) {
        throw new Error("The selected Supabase project changed. Review the current project in the dashboard.");
      }
      ui.progress(2, `Checking selected Supabase project ${confirmed.ref}…`);
      await waitUntilReady(api, confirmed.ref, slug, ui.signal);
      await checkExistingProject?.(confirmed.ref);
      ui.signal.throwIfAborted();
      save({ project: confirmed.ref, name: confirmed.name, region: confirmed.region, adopted: true });
      existingProjectChecked = true;
    }
  }
  let passwordCollected = false;
  if (!record.state.project) {
    projects ??= await api.listProjects(slug);
    const plan = await api.organizationPlan(slug).catch(error => {
      if (error.status !== 403) throw error;
      // Some tokens can create projects without seeing organization billing details.
      return undefined;
    });
    const computeSizes = await api.computeEntitlement(slug).catch(error => {
      if ([403, 404].includes(error.status)) return [];
      throw error;
    });
    const regions = await api.availableRegions(slug);
    if (!regions.length) throw new Error("Supabase reports no available regions for this organization.");
    if (!regionInput && !noninteractive) {
      for (const { code, name } of regions) console.log(`Supabase region: ${code} (${JSON.stringify(name)})`);
    }
    const region = regionInput ?? (await ask("Supabase region", {
      kind: "select", options: regions.map(({ code, name }) => ({ label: `${name} (${code})`, value: code })),
    })).trim();
    if (!regions.some(row => row.code === region)) throw new Error("Choose a region Supabase lists as available.");
    const name = noninteractive || env.COREZA_SETUP_PROJECT_NAME !== undefined ? nameInput
      : (await ask("Supabase project name [Coreza]: ")).trim() || nameInput;
    if (!nameValid(name)) throw new Error("Enter a valid Supabase project name.");
    if (projects.some(project => project.name === name)) {
      throw new Error("A project with that name already exists in the organization. Choose a unique name or use Advanced to verify a specific project.");
    }
    const planLabel = ["free", "pro", "team", "enterprise", "platform"].includes(plan) ? plan : "unknown";
    console.log(`Organization ${slug} has a ${planLabel} plan and ${projects.filter(row => !row.is_branch).length} visible projects. Check quota and pricing in the Supabase dashboard. Setup requests the plan's smallest default compute.`);
    if (computeSizes.length) console.log(`The organization reports these compute options: ${computeSizes.join(", ")}.`);
    await collectPassword?.(true);
    passwordCollected = true;
    approveBeforeCreation();
    if (!noninteractive) {
      await approve(`Create "${name}" in ${slug}/${region} on the ${planLabel} plan? Review costs and quota in Supabase before approving. Setup requests the plan's smallest default compute.`, "project");
    }
    await persistCredentials(record.state.id);
    ui?.progress(4, "Creating the approved Supabase project…");
    await mutate({ type: "project", name, region, started: Date.now(), before: projects.map(row => row.ref) },
      () => api.createProject({ slug, name, region, password: config.supabaseDbPassword }), result => {
        if (result.organization_slug !== slug || result.name !== name || result.region !== region ||
            projects.some(project => project.ref === result.ref)) {
          throw new Error("Supabase returned a project that does not match the approved target.");
        }
        return { project: result.ref, name, region };
      });
  }

  const ref = record.state.project;
  config.projectId = ref;
  config.supabaseUrl = `https://${ref}.supabase.co`;
  await persistCredentials(record.state.id, ref);
  if (!existingProjectChecked) {
    console.log(`Waiting for Supabase project ${ref} to be ready.`);
    ui?.progress(4, `Waiting for Supabase project ${ref} to be ready…`);
    await waitUntilReady(api, ref, slug, ui?.signal);
    if (record.state.adopted) await checkExistingProject?.(ref);
  }
  if (!passwordCollected) await collectPassword?.(false);
  ui?.progress(4, `Retrieving API keys for ${ref}…`);
  for (const type of keyTypes) {
    ui?.signal.throwIfAborted();
    const field = type === "publishable" ? "supabasePublishableKey" : "supabaseSecretKey";
    if (config[field]) continue;
    let keys;
    try {
      keys = await api.listApiKeys(ref);
    } catch (error) {
      throw new Error(`${error.message} To enter keys manually for ${ref}, rerun with COREZA_SETUP_SUPABASE_MODE=advanced.`);
    }
    const confirmedId = record.state.keys?.[type];
    let key = selectKey(keys, type, confirmedId);
    if (!key && !confirmedId) {
      auth?.requireKeyWrite();
      approveBeforeCreation();
      if (!noninteractive) await approve(`Create the missing ${type} API key for Supabase project ${ref}?`);
      if (auth) await persistCredentials(record.state.id, ref, true);
      const name = `coreza_${type}_${record.state.id.replace(/-/g, "")}`;
      await mutate({ type: "key", name, keyType: type, before: keys.flatMap(row => keyIdValid(row.id) ? [row.id] : []) },
        () => api.createApiKey(ref, type, name),
        result => ({ keys: { ...record.state.keys, [type]: result.id } }));
      key = selectKey(await api.listApiKeys(ref), type, record.state.keys[type]);
    }
    if (!key?.api_key) {
      throw new Error(`Supabase did not reveal the ${type} key for ${ref}. Supply the intended key using Advanced for this same project.`);
    }
    config[field] = key.api_key;
  }
}

module.exports = { readProvisioning, provisionSupabase, waitUntilReady };
