import { isTerminalOrderSlot } from "../orderIdentity";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, opendir, realpath, stat, statfs, unlink } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import { hasExactFields, isBoundedIdentityString, isCanonicalUuid } from "../eventIdentity";
import type { SourceBinding } from "../eventLedger";
import { copySourceBinding, isSourceBinding, sameSourceBinding } from "../protectedDelivery";
import { activationRootKey, initialBootstrapByteLength, type BootstrapRegistrationEvidence } from "./activationBootstrap";
import { readInitialCheckpointBinding } from "./inlineRecords";
import { CONTROL_BYTES, MAX_BYTES, MAX_CONSUMERS, MAX_RENEWALS, MAX_ROWS, MAX_CONTINUOUS_COUNT, RETENTION_BYTES, ISOLATED_FINANCIAL_TIMING, ISOLATED_FINANCIAL_MAX_AGE_MS, orderedRetentionKey, orderedSourceKeys, type OrderedEnrollment } from "../../../market-stream-service/ordered-source.cjs";
import { ROOT_LIMIT, RECOVERY_RESERVE, OUTCOME_CHECKPOINT_LIMIT, fitsOutcomeBootstrapQuota } from "./ownershipTransitions";
import { FINANCIAL_ROOT, snapshotFinancialEnrollment, type FinancialEnrollment } from "./orderIntentState";

type AdmissionRegistration = OrderedEnrollment | Readonly<{
  kind: "exclusive_synthetic_v1";
  registrationRef: string;
  groupStart: "0-0";
}>;

export type HistoryEnrollment = Readonly<{ generation: string; spool: string; fence: string }>;

export type IsolatedOwnershipManifest = Readonly<{
  journalId: string;
  authorityEpoch: string;
  database: number;
  authorityBudgetBytes: number;
  tenantBudgetBytes: number;
  scopes: readonly Readonly<{ evidence: BootstrapRegistrationEvidence; quotaBytes: number; admission?: AdmissionRegistration; history?: HistoryEnrollment }>[];
  financial?: FinancialEnrollment;
}>;

export type RegisteredScope = Readonly<{
  root: string;
  evidence: BootstrapRegistrationEvidence;
  quotaBytes: number;
  admission?: AdmissionRegistration;
  history?: HistoryEnrollment;
}>;

type JournalSlot = "source" | "producer" | "publisher" | "reader" | "reporting" | "terminal" | "stop" | "financial" |
  `financial_recovery_${1 | 2 | 3 | 4}` | `financial_attempt_${string}` | `financial_abort_${string}` | `financial_abort_release_${string}` | `financial_abort_link_${string}` | `outcome_${number}` | `lease_${number}` | `trim_${number}`;
type RenewalIntent = Readonly<{ version: 1; previous: string; previousSha256: string; candidate: string; frontier: string }>;
type Attempt = { id: string; bootstrapSha256: string; renewal?: RenewalIntent; reclamation?: string; stop?: string };
const TRIM_RECORD_BYTES = 64 * 1024;
const TRIM_INTENT_BYTES = 32 * 1024;
const LEASE_RECORD_BYTES = 32 * 1024;

function renewalIntent(value: unknown): RenewalIntent | null {
  if (!hasExactFields(value, ["version", "previous", "previousSha256", "candidate", "frontier"]) || value.version !== 1 ||
      typeof value.previous !== "string" || typeof value.candidate !== "string" ||
      typeof value.frontier !== "string" || !/^[a-f0-9]{64}$/.test(value.frontier)) return null;
  for (const encoded of [value.previous, value.candidate]) {
    if (!encoded.length || encoded.length > 4 * Math.ceil(CONTROL_BYTES / 3)) return null;
    const raw = Buffer.from(encoded, "base64");
    if (!raw.length || raw.length > CONTROL_BYTES || raw.toString("base64") !== encoded) return null;
  }
  const previousSha256 = sha256(Buffer.from(value.previous, "base64"));
  if (value.previousSha256 !== previousSha256) return null;
  return { version: 1, previous: value.previous, previousSha256, candidate: value.candidate, frontier: value.frontier };
}
export type JournalState =
  | { kind: "fresh" }
  | { kind: "attempted"; attempt: Attempt }
  | { kind: "known"; attempt: Attempt };

const digestPattern = /^[0-9a-f]{64}$/;
export const MAX_SCOPES = 32;
const MAX_MANIFEST_BYTES = 512 * 1024;
const sha256 = (bytes: string | Buffer): string => createHash("sha256").update(bytes).digest("hex");

function snapshotManifest(input: IsolatedOwnershipManifest) {
  if (!isCanonicalUuid(input.journalId) || !isBoundedIdentityString(input.authorityEpoch) ||
      !Number.isSafeInteger(input.database) || input.database < 0 ||
      !Number.isSafeInteger(input.authorityBudgetBytes) || input.authorityBudgetBytes < 1 ||
      !Number.isSafeInteger(input.tenantBudgetBytes) || input.tenantBudgetBytes < 1 ||
      !Array.isArray(input.scopes) || input.scopes.length < 1 || input.scopes.length > MAX_SCOPES) {
    throw new Error("Invalid isolated ownership manifest");
  }
  const scopes = new Map<string, RegisteredScope>();
  const tenants = new Map<string, number>();
  let allocated = 0;
  for (const { evidence, quotaBytes, admission, history } of input.scopes) {
    if (!hasExactFields(evidence, ["source", "evidenceRef", "initialCheckpoint"]) ||
        !isSourceBinding(evidence.source) || !isBoundedIdentityString(evidence.evidenceRef)) {
      throw new Error("Invalid isolated registration");
    }
    const source = copySourceBinding(evidence.source);
    const initialCheckpoint = readInitialCheckpointBinding(evidence.initialCheckpoint);
    const root = activationRootKey(source.provenance.activation);
    if (!root || scopes.has(root) || !initialCheckpoint || source.authority.epoch !== input.authorityEpoch ||
        source.authority.database !== input.database || !Number.isSafeInteger(quotaBytes) ||
        quotaBytes <= RECOVERY_RESERVE || quotaBytes > ROOT_LIMIT) throw new Error("Invalid isolated allocation");
    const bootstrapEvidence = { source, evidenceRef: evidence.evidenceRef, initialCheckpoint };
    let registration: AdmissionRegistration | undefined;
    if (admission?.kind === "ordered_synthetic_v1" || admission?.kind === "ordered_synthetic_v2") {
      const continuous = admission.kind === "ordered_synthetic_v2" && admission.profile === "continuous_v1";
      const financialTiming = admission.timingProfile === ISOLATED_FINANCIAL_TIMING;
      if (!hasExactFields(admission, ["kind", "registrationRef", "groupStart", "producerSession", "consumers",
          "maxEntries", "maxAgeMs", "sourceBudgetBytes", ...(continuous ? ["profile"] : []), ...(financialTiming ? ["timingProfile"] : [])]) ||
          (financialTiming && (admission.kind !== "ordered_synthetic_v2" || admission.maxAgeMs !== ISOLATED_FINANCIAL_MAX_AGE_MS)) ||
          !isCanonicalUuid(admission.producerSession) || !Array.isArray(admission.consumers) ||
          admission.consumers.length < 1 || admission.consumers.length > MAX_CONSUMERS ||
          !admission.consumers.every(isCanonicalUuid) || new Set(admission.consumers).size !== admission.consumers.length ||
          !Number.isSafeInteger(admission.maxEntries) || admission.maxEntries < (continuous ? 2 : 1) || admission.maxEntries > MAX_ROWS ||
          !Number.isSafeInteger(admission.maxAgeMs) || admission.maxAgeMs < 1 || admission.maxAgeMs > 3_600_000 ||
          !Number.isSafeInteger(admission.sourceBudgetBytes) ||
          admission.sourceBudgetBytes < admission.maxEntries * (MAX_BYTES + 1024) + RECOVERY_RESERVE + (continuous ? RETENTION_BYTES + 1024 : 0) ||
          orderedSourceKeys(root, source.provenance.generation).stream !== source.provenance.streamKey) {
        throw new Error("Invalid ordered source allocation");
      }
      const { kind, registrationRef, groupStart, producerSession, consumers, maxEntries, maxAgeMs, sourceBudgetBytes } = admission;
      if (kind === "ordered_synthetic_v2" && (initialCheckpoint.state.byteLength > OUTCOME_CHECKPOINT_LIMIT ||
          !fitsOutcomeBootstrapQuota(root, quotaBytes, initialBootstrapByteLength(bootstrapEvidence)) || initialCheckpoint.variableRevision !== "0" ||
          !/^(0|[1-9][0-9]{0,15})$/.test(source.provenance.activation.graphRevision) ||
          String(Number(source.provenance.activation.graphRevision)) !== source.provenance.activation.graphRevision ||
          !Number.isSafeInteger(Number(source.provenance.activation.graphRevision)))) {
        throw new Error("Invalid protected outcome allocation");
      }
      registration = { kind, registrationRef, groupStart, producerSession, consumers: [...consumers], maxEntries, maxAgeMs, sourceBudgetBytes,
        ...(continuous && { profile: "continuous_v1" as const }),
        ...(financialTiming && { timingProfile: ISOLATED_FINANCIAL_TIMING }) };
    } else if (admission !== undefined) {
      if (!hasExactFields(admission, ["kind", "registrationRef", "groupStart"]) ||
          admission.kind !== "exclusive_synthetic_v1") throw new Error("Invalid isolated admission registration");
      registration = { kind: admission.kind, registrationRef: admission.registrationRef, groupStart: admission.groupStart };
    }
    if (registration && (registration.groupStart !== "0-0" || !isBoundedIdentityString(registration.registrationRef))) {
      throw new Error("Invalid isolated stream registration");
    }
    const tenant = source.provenance.activation.tenantId;
    const allocation = quotaBytes + (registration && "sourceBudgetBytes" in registration ? registration.sourceBudgetBytes : 0);
    const tenantBytes = (tenants.get(tenant) ?? 0) + allocation;
    allocated += allocation;
    if (allocated > input.authorityBudgetBytes || tenantBytes > input.tenantBudgetBytes) {
      throw new Error("Isolated ownership allocation exceeds manifest");
    }
    tenants.set(tenant, tenantBytes);
    if (history !== undefined && (input.scopes.length !== 1 || registration?.kind !== "ordered_synthetic_v2" ||
        !hasExactFields(history, ["generation", "spool", "fence"]) ||
        !isCanonicalUuid(history.generation) || !isCanonicalUuid(history.spool) || !isCanonicalUuid(history.fence) ||
        history.generation === source.provenance.generation || history.generation === source.authority.epoch ||
        history.generation === source.provenance.activation.reportingActivationId)) {
      throw new Error("Invalid live history enrollment");
    }
    const scope = { root, quotaBytes, evidence: bootstrapEvidence,
      ...(history && { history: Object.freeze({ ...history }) }),
      ...(registration && { admission: registration }) };
    if (registration?.kind === "ordered_synthetic_v2") {
      Object.freeze(source.provenance.activation);
      Object.freeze(source.provenance);
      Object.freeze(source.authority);
      Object.freeze(source);
      Object.freeze(initialCheckpoint.state);
      Object.freeze(initialCheckpoint);
      Object.freeze(registration.consumers);
      Object.freeze(registration);
      Object.freeze(scope.evidence);
      Object.freeze(scope);
    }
    scopes.set(root, scope);
  }
  const reservedKeys = new Set(scopes.keys());
  for (const { root, admission, evidence: { source } } of scopes.values()) {
    if (admission && "sourceBudgetBytes" in admission) {
      const control = orderedSourceKeys(root, source.provenance.generation).control;
      if (reservedKeys.has(control)) throw new Error("Colliding ordered control");
      reservedKeys.add(control);
      if (admission.profile === "continuous_v1") {
        const projection = orderedRetentionKey(root, source.provenance.generation);
        if (reservedKeys.has(projection)) throw new Error("Colliding retention projection");
        reservedKeys.add(projection);
      }
    }
  }
  for (const { admission, evidence: { source } } of scopes.values()) {
    const stream = source.provenance.streamKey;
    if (admission && (reservedKeys.has(stream) ||
        [...scopes.values()].filter((scope) => scope.evidence.source.provenance.streamKey === stream).length !== 1)) {
      throw new Error("Isolated admission requires an exclusive stream");
    }
  }
  const financial = input.financial === undefined ? undefined : snapshotFinancialEnrollment(input.financial, scopes);
  if (financial) {
    const participants = new Set<string>();
    for (const { activationRoot, slots } of financial.allocations) {
      const scope = scopes.get(activationRoot)!;
      if (scope.admission?.kind !== "ordered_synthetic_v1" &&
          (scope.admission?.kind !== "ordered_synthetic_v2" || financial.version !== 2 ||
            slots.length !== 1 || !isTerminalOrderSlot(slots[0]))) {
        throw new Error("Financial enrollment requires an approved ordered profile");
      }
      participants.add(scope.evidence.source.provenance.activation.tenantId);
    }
    if (allocated + financial.quotaBytes > input.authorityBudgetBytes ||
        [...participants].some((tenant) => tenants.get(tenant)! + financial.quotaBytes > input.tenantBudgetBytes) ||
        [...scopes.values()].some(({ evidence }) => evidence.source.provenance.streamKey === FINANCIAL_ROOT)) {
      throw new Error("Isolated financial allocation exceeds manifest");
    }
  }
  // The longer timing contract is only enrollable for a version-2 protected
  // terminal Broker slot, never for normal, legacy or arbitrary synthetic graphs.
  for (const scope of scopes.values()) {
    if (scope.admission?.kind === "ordered_synthetic_v2" && scope.admission.timingProfile === ISOLATED_FINANCIAL_TIMING &&
        (financial?.version !== 2 || !financial.allocations.some(allocation => allocation.activationRoot === scope.root &&
          allocation.slots.length === 1 && isTerminalOrderSlot(allocation.slots[0])))) {
      throw new Error("Isolated financial timing requires approved terminal financial enrollment");
    }
  }
  const bytes = Buffer.from(JSON.stringify({
    journalId: input.journalId, authorityEpoch: input.authorityEpoch, database: input.database,
    authorityBudgetBytes: input.authorityBudgetBytes, tenantBudgetBytes: input.tenantBudgetBytes,
    scopes: [...scopes.values()].sort((a, b) => a.root < b.root ? -1 : a.root > b.root ? 1 : 0),
    ...(financial && { financial }),
  }));
  if (bytes.length > MAX_MANIFEST_BYTES) throw new Error("Isolated ownership manifest too large");
  return { bytes, scopes, financial };
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

async function readPrivate(path: string, max: number, durable = false): Promise<Buffer | null> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error) => {
    if (isMissing(error)) return null;
    throw error;
  });
  if (!handle) return null;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) || info.nlink !== 1 ||
        info.size < 1 || info.size > max) throw new Error("Untrusted isolated journal record");
    const buffer = Buffer.alloc(info.size + 1);
    let total = 0;
    while (total < buffer.length) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
      if (!bytesRead) break;
      total += bytesRead;
    }
    const after = await handle.stat();
    if (total !== info.size || info.ctimeMs !== after.ctimeMs) throw new Error("Changed isolated journal record");
    if (durable) await handle.sync();
    return buffer.subarray(0, total);
  } finally {
    await handle.close();
  }
}

async function writeExclusive(directory: string, path: string, bytes: Buffer, expectedIdentity?: string): Promise<boolean> {
  const dir = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const pinned = await dir.stat({ bigint: true });
    const current = await stat(directory, { bigint: true });
    if ((expectedIdentity && pinned.dev + ":" + pinned.ino !== expectedIdentity) ||
        current.dev !== pinned.dev || current.ino !== pinned.ino) throw new Error("Changed journal directory");
    const handle = await open("/proc/self/fd/" + dir.fd + "/" + basename(path), "wx", 0o600).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return null;
      throw error;
    });
    if (!handle) return false;
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await dir.sync();
    const after = await stat(directory, { bigint: true });
    if (after.dev !== pinned.dev || after.ino !== pinned.ino) throw new Error("Changed journal directory");
    return true;
  } finally {
    await dir.close();
  }
}

/** Explicit harness enrollment. Opening a session never creates or replaces an enrollment. */
export async function enrollIsolatedOwnershipJournal(directory: string, manifest: IsolatedOwnershipManifest): Promise<string> {
  const { bytes } = snapshotManifest(manifest);
  if (process.platform !== "linux" || !isAbsolute(directory) || resolve(directory) !== directory ||
      await realpath(join(directory, "..")) !== join(directory, "..")) {
    throw new Error("Expected a canonical Linux isolated journal directory");
  }
  await mkdir(directory, { mode: 0o700 });
  if (await realpath(directory) !== directory ||
      !await writeExclusive(directory, join(directory, "manifest.json"), bytes)) {
    throw new Error("Isolated journal enrollment failed");
  }
  const parent = await open(join(directory, ".."), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    await parent.sync();
  } finally {
    await parent.close();
  }
  return sha256(bytes);
}

export class IsolatedOwnershipJournal {
  private readonly observed = new Map<string, Exclude<JournalState, { kind: "fresh" }>>();
  private readonly observedHeads = new Map<string, number>();
  private readonly durableReleases = new Map<string, number>();

  private constructor(private readonly directory: string, private readonly bytes: Buffer,
    private readonly scopes: Map<string, RegisteredScope>, readonly identity: string,
    readonly manifestSha256: string, readonly financial: FinancialEnrollment | undefined) {}

  /** Scheduling only. Each pass still opens and verifies the enrolled journal. */
  static reportingRoots(manifest: IsolatedOwnershipManifest, digest: string) {
    const { scopes, bytes } = snapshotManifest(manifest);
    if (sha256(bytes) !== digest) throw new Error("Unapproved reporting inventory");
    return [...scopes.values()].filter(scope => scope.admission?.kind === "ordered_synthetic_v2").map(scope => scope.root);
  }

  static async open(directory: string, manifest: IsolatedOwnershipManifest,
    expectedDigest: string): Promise<IsolatedOwnershipJournal> {
    const { bytes, scopes, financial } = snapshotManifest(manifest);
    if (!digestPattern.test(expectedDigest) || sha256(bytes) !== expectedDigest) {
      throw new Error("Unapproved isolated journal manifest");
    }
    const identity = await IsolatedOwnershipJournal.directoryIdentity(directory);
    const journal = new IsolatedOwnershipJournal(directory, bytes, scopes, identity, expectedDigest, financial);
    const enrolled = await journal.openEnrollment();
    await enrolled.close();
    return journal;
  }

  private static async directoryIdentity(directory: string): Promise<string> {
    const info = await stat(directory, { bigint: true });
    if (!isAbsolute(directory) || await realpath(directory) !== directory ||
        !info.isDirectory() || info.uid !== BigInt(process.getuid?.() ?? -1) || (info.mode & 0o077n)) {
      throw new Error("Untrusted isolated journal directory");
    }
    return info.dev + ":" + info.ino;
  }

  private async openEnrollment() {
    const dir = await open(this.directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const pinned = await dir.stat({ bigint: true });
      if (pinned.dev + ":" + pinned.ino !== this.identity ||
          pinned.uid !== BigInt(process.getuid?.() ?? -1) || (pinned.mode & 0o077n) ||
          !(await readPrivate("/proc/self/fd/" + dir.fd + "/manifest.json", MAX_MANIFEST_BYTES))?.equals(this.bytes)) {
        throw new Error("Missing or changed isolated journal enrollment");
      }
      return dir;
    } catch (error) {
      await dir.close();
      throw error;
    }
  }

  lookup(source: SourceBinding): RegisteredScope | undefined {
    const root = activationRootKey(source.provenance.activation);
    const scope = root ? this.scopes.get(root) : undefined;
    return scope && sameSourceBinding(scope.evidence.source, source) ? scope : undefined;
  }

  get roots(): readonly string[] {
    return [...this.scopes.keys()];
  }

  scopeByRoot(root: string): RegisteredScope | undefined {
    return this.scopes.get(root);
  }

  get financialJournalScope(): RegisteredScope | undefined {
    const first = this.financial?.allocations[0];
    return first && this.scopes.get(first.activationRoot);
  }

  private paths(scope: RegisteredScope, slot?: JournalSlot) {
    const name = sha256(scope.root) + (slot ? "." + slot : "");
    return {
      attempt: join(this.directory, name + ".attempt"),
      confirmed: join(this.directory, name + ".confirmed"),
      released: join(this.directory, name + ".released"),
    };
  }

  private encode(scope: RegisteredScope, attempt: Attempt, slot?: JournalSlot): Buffer {
    return Buffer.from(JSON.stringify({
      manifest: this.manifestSha256, root: scope.root, evidenceRef: scope.evidence.evidenceRef,
      id: attempt.id, bootstrapSha256: attempt.bootstrapSha256, ...(slot && { slot }),
      ...(attempt.renewal && { renewal: attempt.renewal }), ...(attempt.reclamation && { reclamation: attempt.reclamation }),
      ...(attempt.stop && { stop: attempt.stop }),
    }));
  }

  private async readSlot(scope: RegisteredScope, slot?: JournalSlot, durable = false): Promise<JournalState> {
    const admission = scope.admission;
    const kind = admission?.kind;
    const outcomeSlot = slot?.startsWith("outcome_");
    const continuous = kind === "ordered_synthetic_v2" && admission.profile === "continuous_v1";
    const outcomeOrdinal = slot && /^outcome_([1-9][0-9]{0,15})$/.exec(slot);
    const lease = slot && /^lease_([1-9][0-9]{0,15})$/.exec(slot);
    const trim = slot && /^trim_([1-9][0-9]{0,15})$/.exec(slot);
    const financialSlot = slot === "financial" || /^financial_(?:recovery_[1-4]|(?:attempt|abort|abort_release|abort_link)_[a-f0-9]{64})$/.test(slot ?? "");
    const enrolledSlot = !slot || (financialSlot && !!this.financial && scope === this.financialJournalScope) || (slot.startsWith("trim_") ? !!trim && continuous && Number(trim[1]) <= MAX_CONTINUOUS_COUNT :
      slot.startsWith("lease_") ? !!lease && kind === "ordered_synthetic_v2" &&
      Number(lease[1]) <= (continuous ? MAX_CONTINUOUS_COUNT : MAX_RENEWALS) : outcomeSlot ? !!outcomeOrdinal && admission?.kind === "ordered_synthetic_v2" &&
      Number(outcomeOrdinal[1]) <= (continuous ? MAX_CONTINUOUS_COUNT : admission.maxEntries) :
      slot === "reporting" || slot === "terminal" || slot === "stop" ? kind === "ordered_synthetic_v2" :
      kind === "ordered_synthetic_v1" || (kind === "ordered_synthetic_v2" &&
        (slot === "source" || slot === "producer" || slot === "publisher" || slot === "reader")));
    if (this.scopes.get(scope.root) !== scope || !enrolledSlot ||
        (slot?.startsWith("financial") && (!financialSlot || scope !== this.financialJournalScope))) throw new Error("Unenrolled ownership scope");
    const dir = await this.openEnrollment();
    let attempt: Buffer | null;
    let confirmed: Buffer | null;
    try {
      const paths = this.paths(scope, slot);
      const root = "/proc/self/fd/" + dir.fd + "/";
      const limit = trim || slot === "stop" ? TRIM_RECORD_BYTES : lease ? LEASE_RECORD_BYTES : 8192;
      attempt = await readPrivate(root + basename(paths.attempt), limit, durable);
      confirmed = await readPrivate(root + basename(paths.confirmed), limit, durable);
      if (durable) await dir.sync();
      if (await IsolatedOwnershipJournal.directoryIdentity(this.directory) !== this.identity) {
        throw new Error("Changed journal directory");
      }
    } finally {
      await dir.close();
    }
    const key = this.paths(scope, slot).attempt;
    const previous = this.observed.get(key);
    if (!attempt && !confirmed && !previous) return { kind: "fresh" };
    if (!attempt || (confirmed && !confirmed.equals(attempt))) throw new Error("Inconsistent ownership journal");
    const value: unknown = JSON.parse(attempt.toString("utf8"));
    const fields = ["manifest", "root", "evidenceRef", "id", "bootstrapSha256", ...(slot ? ["slot"] as const : [])] as const;
    const versioned = hasExactFields(value, [...fields, "renewal"]);
    const reclaim = hasExactFields(value, [...fields, "reclamation"]);
    const stopping = hasExactFields(value, [...fields, "stop"]);
    if (!hasExactFields(value, versioned ? [...fields, "renewal"] : reclaim ? [...fields, "reclamation"] :
        stopping ? [...fields, "stop"] : fields))
      throw new Error("Invalid ownership reservation");
    const stop = stopping ? value.stop : null;
    const stopRaw = typeof stop === "string" && stop.length <= 4 * Math.ceil(TRIM_INTENT_BYTES / 3)
      ? Buffer.from(stop, "base64") : null;
    if ((slot === "stop") !== stopping || (stopping && (!stopRaw || !stopRaw.length ||
        stopRaw.length > TRIM_INTENT_BYTES || stopRaw.toString("base64") !== stop ||
        sha256(stopRaw) !== value.bootstrapSha256))) throw new Error("Invalid stop reservation");
    const intent = versioned ? renewalIntent(value.renewal) : null;
    const encoded = reclaim ? value.reclamation : null;
    const raw = typeof encoded === "string" && encoded.length <= 4 * Math.ceil(TRIM_INTENT_BYTES / 3)
      ? Buffer.from(encoded, "base64") : null;
    if ((versioned && (!lease || !intent)) || (trim && (!reclaim || !raw || !raw.length || raw.length > TRIM_INTENT_BYTES ||
        raw.toString("base64") !== encoded || sha256(raw) !== value.bootstrapSha256)) || (reclaim && !trim) ||
        !isCanonicalUuid(value.id) || typeof value.bootstrapSha256 !== "string" ||
        !digestPattern.test(value.bootstrapSha256) ||
        (intent && sha256(Buffer.from(intent.candidate, "base64")) !== value.bootstrapSha256))
      throw new Error("Invalid ownership reservation");
    const parsed: Attempt = { id: value.id, bootstrapSha256: value.bootstrapSha256, ...(intent && { renewal: intent }),
      ...(typeof encoded === "string" && { reclamation: encoded }), ...(typeof stop === "string" && { stop }) };
    if (!attempt.equals(this.encode(scope, parsed, slot))) throw new Error("Ownership reservation binding changed");
    if (previous && (!this.encode(scope, previous.attempt, slot).equals(this.encode(scope, parsed, slot)) ||
        (previous.kind === "known" && !confirmed))) throw new Error("Ownership journal history moved backwards");
    const observed = { kind: confirmed ? "known" : "attempted", attempt: parsed } as const;
    this.observed.set(key, observed);
    return observed;
  }

  /** Immutable sequence records provide cross-process prepare exclusion (O_EXCL).
   * Never replace a head: select the highest confirmed exact sequence and retain
   * it until a strictly newer confirmed record is durable. Scan only bounded
   * inventory; unexpected growth blocks instead of allocating lifetime history. */
  private async rollingFiles(scope: RegisteredScope, family: "trim" | "lease" | "outcome") {
    if (this.scopes.get(scope.root) !== scope || scope.admission?.kind !== "ordered_synthetic_v2" ||
        scope.admission.profile !== "continuous_v1") throw new Error("Continuous journal scope required");
    const dir = await this.openEnrollment();
    const prefix = sha256(scope.root) + "." + family + "_";
    const records = new Map<number, { attempt: boolean; confirmed: boolean; released: boolean }>();
    let scanned = 0;
    try {
      const listing = await opendir("/proc/self/fd/" + dir.fd);
      for await (const entry of listing) {
        if (++scanned > MAX_SCOPES * (2 * MAX_ROWS + 2 * MAX_RENEWALS + 40) + 1)
          throw new Error("Journal inventory exceeds enrolled bound");
        if (!entry.name.startsWith(prefix)) continue;
        const match = /^([1-9][0-9]{0,15})\.(attempt|confirmed|released)$/.exec(entry.name.slice(prefix.length));
        if (!match || !entry.isFile() || Number(match[1]) > MAX_CONTINUOUS_COUNT || (match[2] === "released" && family !== "trim"))
          throw new Error("Invalid continuous journal filename");
        const ordinal = Number(match[1]);
        const value = records.get(ordinal) ?? { attempt: false, confirmed: false, released: false };
        if (match[2] === "attempt") value.attempt = true;
        else if (match[2] === "confirmed") value.confirmed = true;
        else value.released = true;
        records.set(ordinal, value);
      }
      if (records.size > (family === "outcome" ? MAX_ROWS + 1 : 4))
        throw new Error("Continuous journal working set exceeded");
      return [...records].sort((a, b) => a[0] - b[0]);
    } finally {
      await dir.close();
    }
  }

  private observeHead(scope: RegisteredScope, family: "trim" | "lease", sequence: number) {
    const key = scope.root + ":" + family;
    if (sequence < (this.observedHeads.get(key) ?? 0)) throw new Error("Continuous journal head moved backwards");
    this.observedHeads.set(key, sequence);
  }

  async leaseHead(scope: RegisteredScope) {
    const files = await this.rollingFiles(scope, "lease");
    const revision = files.filter(([, file]) => file.confirmed).at(-1)?.[0] ?? 0;
    this.observeHead(scope, "lease", revision);
    const pending = files.filter(([n, file]) => n > revision && file.attempt && !file.confirmed);
    if (pending.length > 1 || (pending.length && pending[0][0] !== revision + 1))
      throw new Error("Conflicting renewal sequence");
    if (revision && (await this.readSlot(scope, `lease_${revision}`)).kind !== "known")
      throw new Error("Missing lease head");
    return { revision, pending: pending.length > 0 };
  }

  async trimHead(scope: RegisteredScope, durable = false) {
    const files = await this.rollingFiles(scope, "trim");
    const sequence = files.filter(([, file]) => file.confirmed).at(-1)?.[0] ?? 0;
    this.observeHead(scope, "trim", sequence);
    if (files.some(([n, file]) => n >= sequence && file.released && !file.confirmed)) throw new Error("Orphaned trim release");
    const pending = files.filter(([n, file]) => n > sequence && file.attempt && !file.confirmed);
    if (pending.length > 1 || (pending.length && pending[0][0] !== sequence + 1))
      throw new Error("Conflicting trim sequence");
    const head = sequence ? await this.readSlot(scope, `trim_${sequence}`, durable) : null;
    if (head && head.kind !== "known") throw new Error("Missing confirmed trim head");
    const next = pending.length ? await this.readSlot(scope, `trim_${sequence + 1}`, durable) : null;
    if (next && next.kind === "fresh") throw new Error("Missing prepared trim");
    let released = sequence === 0;
    if (head?.kind === "known" && files.find(([n]) => n === sequence)?.[1].released) {
      const dir = await this.openEnrollment();
      try {
        const slot = `trim_${sequence}` as const;
        const bytes = await readPrivate("/proc/self/fd/" + dir.fd + "/" + basename(this.paths(scope, slot).released),
          TRIM_RECORD_BYTES, durable || this.durableReleases.get(scope.root) !== sequence);
        if (!bytes?.equals(this.encode(scope, head.attempt, slot))) throw new Error("Changed trim release receipt");
        if (durable || this.durableReleases.get(scope.root) !== sequence) await dir.sync();
        this.durableReleases.set(scope.root, sequence);
        released = true;
      } finally { await dir.close(); }
    }
    if (pending.length && !released) throw new Error("Prepared trim follows unreleased head");
    return { sequence, head: head?.kind === "known" ? head.attempt : null, released,
      pending: next && next.kind !== "fresh" ? next.attempt : null };
  }

  /** A missing witness at/below a confirmed frontier is never a fresh slot.
   * Old exact records can still be read until the final release prunes them. */
  async status(scope: RegisteredScope, slot?: JournalSlot, durable = false): Promise<JournalState> {
    const result = await this.readSlot(scope, slot, durable);
    if (scope.admission?.kind !== "ordered_synthetic_v2" || scope.admission.profile !== "continuous_v1" || !slot) return result;
    if (slot.startsWith("lease_") && result.kind === "fresh") {
      const { revision: latest } = await this.leaseHead(scope);
      if (Number(slot.slice(6)) !== latest + 1) throw new Error("Renewal sequence moved backwards or skipped");
    }
    if (slot.startsWith("outcome_") && result.kind === "fresh") {
      const { head, released } = await this.trimHead(scope);
      if (!released) throw new Error("Unreleased outcome frontier");
      const proof = head?.reclamation && JSON.parse(Buffer.from(head.reclamation, "base64").toString("utf8"));
      const floor = proof ? proof.removed : 0;
      if (!Number.isSafeInteger(floor) || floor < 0 || Number(slot.slice(8)) <= floor ||
          Number(slot.slice(8)) > floor + scope.admission.maxEntries) throw new Error("Outcome ordinal outside retained window");
    }
    return result;
  }

  async reserveTrim(scope: RegisteredScope, sequence: number, evidence: Buffer): Promise<Attempt | null> {
    const head = await this.trimHead(scope, true);
    if (sequence !== head.sequence + 1 || !head.released || head.pending || evidence.length < 1 || evidence.length > TRIM_INTENT_BYTES)
      return null;
    const slot = `trim_${sequence}` as const;
    if ((await this.readSlot(scope, slot)).kind !== "fresh") return null;
    const attempt: Attempt = { id: randomUUID(), bootstrapSha256: sha256(evidence), reclamation: evidence.toString("base64") };
    const bytes = this.encode(scope, attempt, slot);
    const space = await statfs(this.directory, { bigint: true });
    if (bytes.length > TRIM_RECORD_BYTES || space.bavail * space.bsize < BigInt(this.roots.length) *
        (BigInt(8 * TRIM_RECORD_BYTES + 12 * LEASE_RECORD_BYTES + 4 * MAX_ROWS * 8192) + 32n * space.bsize)) return null;
    if (!await writeExclusive(this.directory, this.paths(scope, slot).attempt, bytes, this.identity)) return null;
    this.observed.set(this.paths(scope, slot).attempt, { kind: "attempted", attempt });
    return attempt;
  }

  async confirmTrim(scope: RegisteredScope, sequence: number, attempt: Attempt): Promise<void> {
    const slot = `trim_${sequence}` as const;
    const current = await this.readSlot(scope, slot, true);
    const bytes = this.encode(scope, attempt, slot);
    if (current.kind === "fresh" || !this.encode(scope, current.attempt, slot).equals(bytes))
      throw new Error("Changed trim reservation");
    if (current.kind === "attempted")
      await writeExclusive(this.directory, this.paths(scope, slot).confirmed, bytes, this.identity);
    const final = await this.readSlot(scope, slot, true);
    if (final.kind !== "known" || !this.encode(scope, final.attempt, slot).equals(bytes))
      throw new Error("Unconfirmed trim reservation");
  }

  async confirmTrimRelease(scope: RegisteredScope, sequence: number, attempt: Attempt): Promise<void> {
    const head = await this.trimHead(scope, true);
    const slot = `trim_${sequence}` as const;
    const bytes = this.encode(scope, attempt, slot);
    if (head.sequence !== sequence || !head.head || !this.encode(scope, head.head, slot).equals(bytes) || head.pending)
      throw new Error("Unconfirmed trim release");
    if (!head.released) await writeExclusive(this.directory, this.paths(scope, slot).released, bytes, this.identity);
    const final = await this.trimHead(scope, true);
    if (final.sequence !== sequence || !final.released || !final.head ||
        !this.encode(scope, final.head, slot).equals(bytes)) throw new Error("Unconfirmed trim release receipt");
  }

  /** Bound this authority's cache only after a newer independent head is
   * verified. The underlying immutable evidence is not changed here. */
  forgetContinuous(scope: RegisteredScope, family: "trim" | "lease" | "outcome", through: number): void {
    if (through < 1) return;
    const prefix = sha256(scope.root) + "." + family + "_";
    for (const key of this.observed.keys()) {
      const name = basename(key);
      if (!name.startsWith(prefix)) continue;
      const match = /^([1-9][0-9]{0,15})\.attempt$/.exec(name.slice(prefix.length));
      if (match && Number(match[1]) <= through) this.observed.delete(key);
    }
  }

  /** Only called after confirmed Redis ready projection. Delete obsolete exact
   * files, never the latest head or a pending successor. Directory sync makes
   * interrupted cleanup repeatable; missing older halves cannot authorize work. */
  async pruneContinuous(scope: RegisteredScope, family: "trim" | "lease" | "outcome", through: number): Promise<void> {
    if (!Number.isSafeInteger(through) || through < 0) throw new Error("Invalid prune frontier");
    const files = await this.rollingFiles(scope, family);
    const latest = files.filter(([, file]) => file.confirmed).at(-1)?.[0] ?? 0;
    if (family === "trim" && through >= latest || family === "lease" && through >= latest - 1)
      throw new Error("Cannot prune current or predecessor head");
    if (family === "outcome") {
      const head = await this.trimHead(scope, true);
      const proof = head.head?.reclamation && JSON.parse(Buffer.from(head.head.reclamation, "base64").toString("utf8"));
      if (!head.released || !proof || !Number.isSafeInteger(proof.removed) || through > proof.removed) throw new Error("Unconfirmed outcome prune");
    }
    if (family === "trim" && !(await this.trimHead(scope, true)).released) throw new Error("Unreleased trim head");
    const dir = await this.openEnrollment();
    try {
      for (const [n] of files) {
        if (n > through) continue;
        const slot = `${family}_${n}` as JournalSlot;
        const paths = this.paths(scope, slot);
        // Delete confirmation first: an interrupted obsolete deletion cannot
        // look confirmed. Never remove a retained/pending current operation.
        for (const path of family === "trim" ? [paths.released, paths.confirmed, paths.attempt] : [paths.confirmed, paths.attempt]) {
          await unlink("/proc/self/fd/" + dir.fd + "/" + basename(path)).catch(error => { if (!isMissing(error)) throw error; });
        }
        this.observed.delete(paths.attempt);
      }
      await dir.sync();
    } finally { await dir.close(); }
    this.forgetContinuous(scope, family, through);
  }

  async reserve(scope: RegisteredScope, bootstrap: Buffer, slot?: JournalSlot): Promise<Attempt | null> {
    if (slot === "stop" || (await this.status(scope, slot)).kind !== "fresh") return null;
    const attempt = { id: randomUUID(), bootstrapSha256: sha256(bootstrap) };
    if (!await writeExclusive(this.directory, this.paths(scope, slot).attempt, this.encode(scope, attempt, slot), this.identity)) return null;
    this.observed.set(this.paths(scope, slot).attempt, { kind: "attempted", attempt });
    return attempt;
  }

  /** One immutable post-drain witness per enrolled activation; never an execution permit. */
  async reserveStop(scope: RegisteredScope, evidence: Buffer): Promise<Attempt | null> {
    if (!evidence.length || evidence.length > TRIM_INTENT_BYTES ||
        (await this.status(scope, "stop")).kind !== "fresh") return null;
    const attempt = { id: randomUUID(), bootstrapSha256: sha256(evidence), stop: evidence.toString("base64") };
    const bytes = this.encode(scope, attempt, "stop");
    const space = await statfs(this.directory, { bigint: true });
    const required = BigInt(this.roots.length * 2) * (BigInt(TRIM_RECORD_BYTES) + 2n * space.bsize);
    if (bytes.length > TRIM_RECORD_BYTES || space.bavail * space.bsize < required ||
        !await writeExclusive(this.directory, this.paths(scope, "stop").attempt, bytes, this.identity)) return null;
    this.observed.set(this.paths(scope, "stop").attempt, { kind: "attempted", attempt });
    return attempt;
  }

  async reserveRenewal(scope: RegisteredScope, slot: `lease_${number}`, previous: string, candidate: string,
    frontier: string): Promise<Attempt | null> {
    if ((await this.status(scope, slot)).kind !== "fresh") return null;
    const intent = renewalIntent({ version: 1, previous: Buffer.from(previous).toString("base64"),
      previousSha256: sha256(previous), candidate: Buffer.from(candidate).toString("base64"), frontier });
    if (!intent) return null;
    const attempt = { id: randomUUID(), bootstrapSha256: sha256(candidate), renewal: intent };
    const bytes = this.encode(scope, attempt, slot);
    // Bound the finite lease journal, including allocation overhead, for every enrolled root.
    const space = await statfs(this.directory, { bigint: true });
    const retained = scope.admission?.kind === "ordered_synthetic_v2" && scope.admission.profile === "continuous_v1" ? 4 : MAX_RENEWALS;
    const required = BigInt(this.roots.length * retained * 2) *
      (BigInt(LEASE_RECORD_BYTES) + 2n * space.bsize);
    if (bytes.length > LEASE_RECORD_BYTES || space.bavail * space.bsize < required) return null;
    if (!await writeExclusive(this.directory, this.paths(scope, slot).attempt, bytes, this.identity)) return null;
    this.observed.set(this.paths(scope, slot).attempt, { kind: "attempted", attempt });
    return attempt;
  }

  /** Only exact renewal evidence is idempotent; generic one-use confirmations stay strict. */
  async confirmRenewal(scope: RegisteredScope, slot: `lease_${number}`, attempt: Attempt): Promise<void> {
    const bytes = this.encode(scope, attempt, slot);
    const current = await this.status(scope, slot);
    if (current.kind === "fresh" || !this.encode(scope, current.attempt, slot).equals(bytes))
      throw new Error("Changed renewal reservation");
    // A newly created confirmation is synced by writeExclusive. A retained
    // confirmation (including a concurrent exact confirmer) needs a new sync.
    const written = current.kind === "attempted" &&
      await writeExclusive(this.directory, this.paths(scope, slot).confirmed, bytes, this.identity);
    const final = await this.status(scope, slot, !written);
    if (final.kind !== "known" || !this.encode(scope, final.attempt, slot).equals(bytes))
      throw new Error("Unconfirmed renewal reservation");
  }

  /** Read-only bridge for the outcome principal; it never creates release proof. */
  async verifiedPreparedAbortLink(actionId: string, digest: string): Promise<boolean> {
    const scope = this.financialJournalScope;
    if (!scope || !/^[a-f0-9]{64}$/.test(actionId) || !/^[a-f0-9]{64}$/.test(digest))
      throw new Error("Invalid prepared abort link");
    const link = await this.status(scope, `financial_abort_link_${actionId}`, true);
    if (link.kind === "fresh") return false;
    if (link.attempt.bootstrapSha256 !== digest) throw new Error("Changed prepared abort link");
    if (link.kind !== "known") return false;
    const staged = await this.status(scope, `financial_abort_${actionId}`, true);
    const released = await this.status(scope, `financial_abort_release_${actionId}`, true);
    if (staged.kind !== "known" || released.kind !== "known") throw new Error("Incomplete prepared abort proof");
    return true;
  }

  /** Exact prepared-abort evidence is idempotent after a newly durable
   * terminal observation; never use this to confirm a dispatch attempt. */
  async confirmPreparedAbort(scope: RegisteredScope, slot: `financial_abort_${string}`, evidence: Buffer): Promise<void> {
    const digest = sha256(evidence);
    let current = await this.status(scope, slot, true);
    if (current.kind === "fresh") {
      const reserved = await this.reserve(scope, evidence, slot);
      if (!reserved) throw new Error("Prepared abort reservation unavailable");
      current = await this.status(scope, slot, true);
    }
    if (current.kind === "fresh" || current.attempt.bootstrapSha256 !== digest)
      throw new Error("Changed prepared abort evidence");
    if (current.kind === "attempted") {
      await writeExclusive(this.directory, this.paths(scope, slot).confirmed, this.encode(scope, current.attempt, slot), this.identity);
    }
    const final = await this.status(scope, slot, true);
    if (final.kind !== "known" || final.attempt.bootstrapSha256 !== digest ||
        final.attempt.id !== current.attempt.id) throw new Error("Unconfirmed prepared abort");
  }

  async confirm(scope: RegisteredScope, attempt: Attempt, slot?: JournalSlot): Promise<void> {
    const current = await this.status(scope, slot);
    if (current.kind !== "attempted" || current.attempt.id !== attempt.id ||
        current.attempt.bootstrapSha256 !== attempt.bootstrapSha256 ||
        !await writeExclusive(this.directory, this.paths(scope, slot).confirmed, this.encode(scope, attempt, slot), this.identity)) {
      throw new Error("Ownership reservation confirmation failed");
    }
    this.observed.set(this.paths(scope, slot).attempt, { kind: "known", attempt });
  }
}
