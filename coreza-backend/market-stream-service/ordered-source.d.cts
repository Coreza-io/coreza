export const MAX_RENEWALS: number;
export const MAX_ROWS: number;
export const MAX_BYTES: number;
export const MAX_CONSUMERS: number;
export const CONTROL_BYTES: number;
export const RETENTION_BYTES: number;
export const MAX_CONTINUOUS_COUNT: number;
export function orderedRetentionKey(root: string, generation: string): string;
export const retentionProof: string;
export type RetentionProjection = Readonly<{
  version: 1; binding: string; sequence: number; phase: "ready" | "maintenance";
  removed: number; lastRemoved: string; maxDeletedEntryId: string; prefixDigest: string; operation: string | null;
}>;
export function decodeRetentionProjection(raw: string, binding: string): RetentionProjection | null;
export const FIELD: string;
export const ORDERED_LEASE_MS: 30000;
export const ISOLATED_FINANCIAL_TIMING: "isolated_financial_v1";
export const ISOLATED_FINANCIAL_LEASE_MS: 120000;
export const ISOLATED_FINANCIAL_MAX_AGE_MS: 120000;
export const ORDERED_TIMING: Readonly<{
  commandMs: number; clockToleranceMs: number; queueMs: number; sampleMs: number;
  workflowMs: number; outcomeFollowupMs: number; ordinaryRenewalMs: number;
}>;
export const FINANCIAL_OUTCOME_TIMING: Readonly<{
  admissionMs: number; prepareMs: number; authorizeMs: number; consumeMs: number; closureMs: number;
  completionMs: number; afterAdmissionMs: number; beforePrepareMs: number; afterPrepareMs: number; totalMs: number;
}>;
export const OUTCOME_ACK_BUDGET_MS: number;
export const ORDERED_ADOPTION_MS: number;
export const ISOLATED_FINANCIAL_RENEWAL_MS: number;
export const ISOLATED_FINANCIAL_SCHEDULING_MS: number;
export const ISOLATED_FINANCIAL_RUNWAY_MS: number;
export function isolatedFinancialHasRunway(remainingMs: number, remainingExecutionMs?: number): boolean;
export const ISOLATED_FINANCIAL_IDLE_RUNWAY_MS: number;
export const ISOLATED_FINANCIAL_SUCCESSOR_WINDOW_MS: number;
export function isolatedFinancialSuccessorHasRunway(remainingMs: number, demand: boolean): boolean;
export function isolatedFinancialRenewalDelay(remainingMs: number): number;
export function isolatedFinancialCandidateCutoff(now: number, remainingMs: number): number;
export function isolatedFinancialDemandDeadline(now: number, ageRemainingMs: number): number | null;
export function orderedLeaseCeiling(timingProfile: unknown, maxAgeMs: unknown): number;
export function orderedSourceKeys(root: string, generation: string): { control: string; stream: string };
export function orderedProvenanceDigest(provenance: Readonly<{
  activation: Readonly<{ tenantId: string; workflowId: string; reportingActivationId: string;
    workflowVersionId: string; graphRevision: string }>;
  streamKey: string; generation: string; consumerGroup: string;
}>): string;
export const controlProof: string;
export const coverageProof: string;
export const publisherTimeScript: string;
export const appendScript: string;
export const confirmAppendScript: string;

export type OrderedEnrollment = Readonly<{
  kind: "ordered_synthetic_v1" | "ordered_synthetic_v2";
  profile?: "continuous_v1";
  timingProfile?: typeof ISOLATED_FINANCIAL_TIMING;
  registrationRef: string;
  groupStart: "0-0";
  producerSession: string;
  consumers: readonly string[];
  maxEntries: number;
  maxAgeMs: number;
  sourceBudgetBytes: number;
}>;

export type SourceControl = Readonly<{
  version: 1 | 2 | 3;
  retentionBinding?: string;
  timingProfile?: typeof ISOLATED_FINANCIAL_TIMING;
  manifest: string;
  reservation: string;
  registration: string;
  stream: string;
  group: string;
  generation: string;
  epoch: string;
  database: number;
  maxEntries: number;
  maxAgeMs: number;
  consumers: readonly string[];
  producerSession: string;
  revision: "1" | "2" | "3" | "4" | "5";
  lifecycle: "reserved" | "ready" | "publishing" | "paused" | "retired";
  lease?: Readonly<{ revision: number; binding: string }>;
  producerFence: "0" | "1";
  expiresAtMs: number;
  gap: Readonly<{ reason: "capacity" | "age" | "gap" | "uncertain"; recordedAtMs: number; entryId: string | null }> | null;
}>;

export type PublisherTarget = Readonly<{
  host: "127.0.0.1";
  port: number;
  version: string;
  runId: string;
  processId: number;
  database: number;
  executable: string;
  executableSha256: string;
  dataDirectory: string;
  memoryBudgetBytes: number;
  diskReserveBytes: number;
}>;

export type SourceGap = NonNullable<SourceControl["gap"]>["reason"];

export type PublisherIdentity = Readonly<{
  connectionId: string;
  provenanceSha256: string;
  manifest: string;
  journalIdentity: string;
  journalId: string;
  control: string;
  target: PublisherTarget;
  principal: string;
}>;

export type ProducerRenewal = (opening: PublisherIdentity, current: PublisherIdentity,
  signal: AbortSignal, deadline: number, adopt: (candidate: string, signal?: AbortSignal) => Promise<string>,
  financialDemand?: boolean) => Promise<string | null>;

export type ProducerMaintenance = (opening: PublisherIdentity, current: PublisherIdentity,
  signal: AbortSignal, deadline: number, adopt: (projection: string, signal?: AbortSignal) => Promise<string>) => Promise<string | null>;
