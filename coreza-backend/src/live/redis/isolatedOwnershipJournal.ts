import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, realpath, stat, statfs } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import { hasExactFields, isBoundedIdentityString, isCanonicalUuid } from "../eventIdentity";
import type { SourceBinding } from "../eventLedger";
import { copySourceBinding, isSourceBinding, sameSourceBinding } from "../protectedDelivery";
import { activationRootKey, initialBootstrapByteLength, type BootstrapRegistrationEvidence } from "./activationBootstrap";
import { readInitialCheckpointBinding } from "./inlineRecords";
import { CONTROL_BYTES, MAX_BYTES, MAX_CONSUMERS, MAX_RENEWALS, MAX_ROWS, orderedSourceKeys, type OrderedEnrollment } from "../../../market-stream-service/ordered-source.cjs";
import { ROOT_LIMIT, RECOVERY_RESERVE, OUTCOME_CHECKPOINT_LIMIT, fitsOutcomeBootstrapQuota } from "./ownershipTransitions";
import { FINANCIAL_ROOT, snapshotFinancialEnrollment, type FinancialEnrollment } from "./orderIntentState";

type AdmissionRegistration = OrderedEnrollment | Readonly<{
  kind: "exclusive_synthetic_v1";
  registrationRef: string;
  groupStart: "0-0";
}>;

export type IsolatedOwnershipManifest = Readonly<{
  journalId: string;
  authorityEpoch: string;
  database: number;
  authorityBudgetBytes: number;
  tenantBudgetBytes: number;
  scopes: readonly Readonly<{ evidence: BootstrapRegistrationEvidence; quotaBytes: number; admission?: AdmissionRegistration }>[];
  financial?: FinancialEnrollment;
}>;

export type RegisteredScope = Readonly<{
  root: string;
  evidence: BootstrapRegistrationEvidence;
  quotaBytes: number;
  admission?: AdmissionRegistration;
}>;

type JournalSlot = "source" | "producer" | "publisher" | "reader" | "reporting" | "terminal" | "financial" |
  `financial_recovery_${1 | 2 | 3 | 4}` | `outcome_${number}` | `lease_${number}`;
type RenewalIntent = Readonly<{ version: 1; previous: string; previousSha256: string; candidate: string; frontier: string }>;
type Attempt = { id: string; bootstrapSha256: string; renewal?: RenewalIntent };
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
  for (const { evidence, quotaBytes, admission } of input.scopes) {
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
      if (!hasExactFields(admission, ["kind", "registrationRef", "groupStart", "producerSession", "consumers",
          "maxEntries", "maxAgeMs", "sourceBudgetBytes"]) ||
          !isCanonicalUuid(admission.producerSession) || !Array.isArray(admission.consumers) ||
          admission.consumers.length < 1 || admission.consumers.length > MAX_CONSUMERS ||
          !admission.consumers.every(isCanonicalUuid) || new Set(admission.consumers).size !== admission.consumers.length ||
          !Number.isSafeInteger(admission.maxEntries) || admission.maxEntries < 1 || admission.maxEntries > MAX_ROWS ||
          !Number.isSafeInteger(admission.maxAgeMs) || admission.maxAgeMs < 1 || admission.maxAgeMs > 3_600_000 ||
          !Number.isSafeInteger(admission.sourceBudgetBytes) ||
          admission.sourceBudgetBytes < admission.maxEntries * (MAX_BYTES + 1024) + RECOVERY_RESERVE ||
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
      registration = { kind, registrationRef, groupStart, producerSession, consumers: [...consumers], maxEntries, maxAgeMs, sourceBudgetBytes };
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
    const scope = { root, quotaBytes, evidence: bootstrapEvidence,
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
      reservedKeys.add(orderedSourceKeys(root, source.provenance.generation).control);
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
    for (const { activationRoot } of financial.allocations) {
      const scope = scopes.get(activationRoot)!;
      if (scope.admission?.kind !== "ordered_synthetic_v1") throw new Error("Financial enrollment requires ordered admission");
      participants.add(scope.evidence.source.provenance.activation.tenantId);
    }
    if (allocated + financial.quotaBytes > input.authorityBudgetBytes ||
        [...participants].some((tenant) => tenants.get(tenant)! + financial.quotaBytes > input.tenantBudgetBytes) ||
        [...scopes.values()].some(({ evidence }) => evidence.source.provenance.streamKey === FINANCIAL_ROOT)) {
      throw new Error("Isolated financial allocation exceeds manifest");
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
    };
  }

  private encode(scope: RegisteredScope, attempt: Attempt, slot?: JournalSlot): Buffer {
    return Buffer.from(JSON.stringify({
      manifest: this.manifestSha256, root: scope.root, evidenceRef: scope.evidence.evidenceRef,
      id: attempt.id, bootstrapSha256: attempt.bootstrapSha256, ...(slot && { slot }),
      ...(attempt.renewal && { renewal: attempt.renewal }),
    }));
  }

  async status(scope: RegisteredScope, slot?: JournalSlot, durable = false): Promise<JournalState> {
    const admission = scope.admission;
    const kind = admission?.kind;
    const outcomeSlot = slot?.startsWith("outcome_");
    const outcomeOrdinal = slot && /^outcome_([1-9][0-9]{0,2})$/.exec(slot);
    const lease = slot && /^lease_([1-9][0-9]?)$/.exec(slot);
    const enrolledSlot = !slot || (slot.startsWith("lease_") ? !!lease && kind === "ordered_synthetic_v2" &&
      Number(lease[1]) <= MAX_RENEWALS : outcomeSlot ? !!outcomeOrdinal && admission?.kind === "ordered_synthetic_v2" &&
      Number(outcomeOrdinal[1]) <= admission.maxEntries :
      slot === "reporting" || slot === "terminal" ? kind === "ordered_synthetic_v2" :
      kind === "ordered_synthetic_v1" || (kind === "ordered_synthetic_v2" &&
        (slot === "source" || slot === "producer" || slot === "publisher" || slot === "reader")));
    if (this.scopes.get(scope.root) !== scope || !enrolledSlot ||
        (slot?.startsWith("financial") && scope !== this.financialJournalScope)) throw new Error("Unenrolled ownership scope");
    const dir = await this.openEnrollment();
    let attempt: Buffer | null;
    let confirmed: Buffer | null;
    try {
      const paths = this.paths(scope, slot);
      const root = "/proc/self/fd/" + dir.fd + "/";
      const limit = lease ? LEASE_RECORD_BYTES : 8192;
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
    if (!hasExactFields(value, versioned ? [...fields, "renewal"] : fields))
      throw new Error("Invalid ownership reservation");
    const intent = versioned ? renewalIntent(value.renewal) : null;
    if ((versioned && (!lease || !intent)) ||
        !isCanonicalUuid(value.id) || typeof value.bootstrapSha256 !== "string" ||
        !digestPattern.test(value.bootstrapSha256) ||
        (intent && sha256(Buffer.from(intent.candidate, "base64")) !== value.bootstrapSha256))
      throw new Error("Invalid ownership reservation");
    const parsed: Attempt = { id: value.id, bootstrapSha256: value.bootstrapSha256, ...(intent && { renewal: intent }) };
    if (!attempt.equals(this.encode(scope, parsed, slot))) throw new Error("Ownership reservation binding changed");
    if (previous && (!this.encode(scope, previous.attempt, slot).equals(this.encode(scope, parsed, slot)) ||
        (previous.kind === "known" && !confirmed))) throw new Error("Ownership journal history moved backwards");
    const observed = { kind: confirmed ? "known" : "attempted", attempt: parsed } as const;
    this.observed.set(key, observed);
    return observed;
  }

  async reserve(scope: RegisteredScope, bootstrap: Buffer, slot?: JournalSlot): Promise<Attempt | null> {
    if ((await this.status(scope, slot)).kind !== "fresh") return null;
    const attempt = { id: randomUUID(), bootstrapSha256: sha256(bootstrap) };
    if (!await writeExclusive(this.directory, this.paths(scope, slot).attempt, this.encode(scope, attempt, slot), this.identity)) return null;
    this.observed.set(this.paths(scope, slot).attempt, { kind: "attempted", attempt });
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
    const required = BigInt(this.roots.length * MAX_RENEWALS * 2) *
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
