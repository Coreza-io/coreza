import { createHash } from "node:crypto";
import { CONTROL_BYTES, MAX_BYTES, MAX_RENEWALS, MAX_CONTINUOUS_COUNT, controlProof, coverageProof, orderedRetentionKey, orderedSourceKeys,
  type OrderedEnrollment, type SourceControl } from "../../../market-stream-service/ordered-source.cjs";
import { compareRedisEntryIds, hasExactFields, parseRedisEntryId } from "../eventIdentity";
import type { ActivationState, RedisEntryId, SourceRetention } from "../eventLedger";
import { OUTCOME_STATE_LIMIT } from "./outcomeLedger";
import { CLOCK_TOLERANCE_MS, FSYNC_MS } from "./ownershipTransitions";
import type { RegisteredScope } from "./isolatedOwnershipJournal";

export type OrderedScope = RegisteredScope & { admission: OrderedEnrollment };
export type OrderedProof = Readonly<{ control: string; bytes: string } & (
  { live: () => boolean; expiresAtMs: number } | { live?: never; expiresAtMs?: never }
)>;
export type SourceGap = NonNullable<SourceControl["gap"]>["reason"];

export function orderedScope(scope: RegisteredScope): scope is OrderedScope {
  return scope.admission?.kind === "ordered_synthetic_v1" || scope.admission?.kind === "ordered_synthetic_v2";
}

export function controlRecord(scope: OrderedScope, manifest: string, reservation: string): SourceControl {
  const { provenance, authority } = scope.evidence.source;
  const enrollment = scope.admission;
  const continuous = enrollment.kind === "ordered_synthetic_v2" && enrollment.profile === "continuous_v1";
  const binding = continuous ? createHash("sha256").update(JSON.stringify(["coreza/retention/v1", manifest, reservation,
    scope.root, provenance.streamKey, provenance.generation, provenance.consumerGroup, authority.epoch, authority.database])).digest("hex") : undefined;
  return { version: continuous ? 3 : enrollment.kind === "ordered_synthetic_v2" ? 2 : 1,
    ...(binding && { retentionBinding: binding }), ...(enrollment.timingProfile && { timingProfile: enrollment.timingProfile }),
    manifest, reservation, registration: enrollment.registrationRef,
    stream: provenance.streamKey, group: provenance.consumerGroup, generation: provenance.generation,
    epoch: authority.epoch, database: authority.database, maxEntries: enrollment.maxEntries, maxAgeMs: enrollment.maxAgeMs,
    consumers: enrollment.consumers, producerSession: enrollment.producerSession,
    revision: "1", lifecycle: "reserved", producerFence: "0", expiresAtMs: 0, gap: null };
}

export function decodeControl(raw: string, base: SourceControl): SourceControl | null {
  if (!raw.length || Buffer.byteLength(raw) > CONTROL_BYTES) return null;
  try {
    const value: unknown = JSON.parse(raw);
    const fields = Object.keys(base);
    const renewed = base.version !== 1 && hasExactFields(value, [...fields, "lease"]);
    if (!hasExactFields(value, renewed ? [...fields, "lease"] : fields)) return null;
    let lease: SourceControl["lease"];
    if (renewed) {
      const grant = value.lease;
      if (!hasExactFields(grant, ["revision", "binding"]) || typeof grant.revision !== "number" ||
          !Number.isSafeInteger(grant.revision) || grant.revision < 1 || grant.revision > (base.version === 3 ? MAX_CONTINUOUS_COUNT : MAX_RENEWALS) ||
          typeof grant.binding !== "string" || !/^[a-f0-9]{64}$/.test(grant.binding) || value.producerFence !== "1") return null;
      lease = { revision: grant.revision, binding: grant.binding };
    }
    const { lifecycle, revision, producerFence, expiresAtMs, gap } = value;
    if ((lifecycle !== "reserved" && lifecycle !== "ready" && lifecycle !== "publishing" &&
        lifecycle !== "paused" && lifecycle !== "retired") ||
        (revision !== "1" && revision !== "2" && revision !== "3" && revision !== "4" && revision !== "5") ||
        (producerFence !== "0" && producerFence !== "1") ||
        typeof expiresAtMs !== "number" || !Number.isSafeInteger(expiresAtMs) || expiresAtMs < 0) return null;
    let evidence: SourceControl["gap"] = null;
    if (gap !== null) {
      if (!hasExactFields(gap, ["reason", "recordedAtMs", "entryId"]) ||
          (gap.reason !== "capacity" && gap.reason !== "age" && gap.reason !== "gap" && gap.reason !== "uncertain") ||
          typeof gap.recordedAtMs !== "number" || !Number.isSafeInteger(gap.recordedAtMs) || gap.recordedAtMs <= 0 ||
          (gap.entryId !== null && !parseRedisEntryId(gap.entryId))) return null;
      evidence = { reason: gap.reason, recordedAtMs: gap.recordedAtMs, entryId: parseRedisEntryId(gap.entryId) };
    }
    const record: SourceControl = { ...base, lifecycle, revision, producerFence, expiresAtMs, gap: evidence, ...(lease && { lease }) };
    const initial = (lifecycle === "reserved" && revision === "1") || (lifecycle === "ready" && revision === "2");
    const granted = lifecycle === "publishing" && revision === "3" && producerFence === "1" && expiresAtMs > 0 && gap === null;
    const stopped = (lifecycle === "paused" && revision === "4" && producerFence === "1" && gap !== null) ||
      (lifecycle === "retired" && ((revision === "5" && producerFence === "1" && (gap !== null || base.version !== 1)) ||
       ((revision === "2" || revision === "3") && producerFence === "0" && gap === null)));
    if (!(initial && producerFence === "0" && expiresAtMs === 0 && gap === null) && !granted &&
        !(stopped && expiresAtMs === 0)) return null;
    return JSON.stringify(record) === raw ? record : null;
  } catch {
    return null;
  }
}

export function sourceKeys(scope: OrderedScope) {
  const generation = scope.evidence.source.provenance.generation;
  return { ...orderedSourceKeys(scope.root, generation), ...(scope.admission.profile === "continuous_v1" && { projection: orderedRetentionKey(scope.root, generation) }) };
}

export type Coverage = Readonly<{
  oldestPending: RedisEntryId | null;
  oldestUnread: RedisEntryId | null;
  pendingConsumer: string | null;
  count: number;
  oldest: RedisEntryId | null;
}>;

export function decodeCoverage(reply: unknown): Coverage | null {
  if (!Array.isArray(reply) || reply.length !== 5 || !Number.isSafeInteger(reply[4]) || reply[4] < 0) return null;
  const [pending, unread, consumer, first, count] = reply;
  const oldestPending = parseRedisEntryId(pending);
  const oldestUnread = parseRedisEntryId(unread);
  const oldest = parseRedisEntryId(first);
  if ((!oldestPending && pending !== "") || (!oldestUnread && unread !== "") ||
      (!oldest && first !== "") || typeof consumer !== "string" || !!consumer !== !!oldestPending ||
      (oldestPending && oldestPending !== oldest) || (!oldestPending && oldest !== oldestUnread) ||
      (oldestPending && oldestUnread && compareRedisEntryIds(oldestPending, oldestUnread) >= 0)) return null;
  return { oldestPending, oldestUnread, pendingConsumer: consumer || null, oldest, count };
}

export function retention(state: ActivationState, coverage: Coverage, capacity: number, possibleGap: RedisEntryId | null) {
  const references = [state.oldestUnresolved?.entryId, state.recoveryBlock?.blockingDelivery?.entryId, possibleGap]
    .filter((id): id is RedisEntryId => id != null).sort(compareRedisEntryIds);
  const oldestRecoveryReference = references[0] ?? null;
  const assessment: SourceRetention = { source: state.source, oldestPending: coverage.oldestPending,
    oldestUnread: coverage.oldestUnread, oldestRecoveryReference, trimBefore: null };
  const candidate = [coverage.oldestPending, coverage.oldestUnread, oldestRecoveryReference]
    .filter((id): id is RedisEntryId => id !== null).sort(compareRedisEntryIds)[0] ?? null;
  return { assessment, candidate, count: coverage.count, payloadByteCeiling: coverage.count * MAX_BYTES,
    atCapacity: coverage.count >= capacity };
}

const readControl = `
local kind = redis.call('TYPE', KEYS[3]).ok
if kind == 'none' then return '' end
if kind ~= 'string' or redis.call('PTTL', KEYS[3]) ~= -1
  or redis.call('STRLEN', KEYS[3]) > ${CONTROL_BYTES} then return false end
return redis.call('GET', KEYS[3])
`;

const sourceRoot = `
local function bootstrapMatches(allowLedger, extraProof, renewing)
  if not (redis.call('TYPE', KEYS[1]).ok == 'hash' and redis.call('PTTL', KEYS[1]) == -1
    and redis.call('HSTRLEN', KEYS[1], 'bootstrap') == #ARGV[3]
    and redis.call('HMGET', KEYS[1], 'bootstrap')[1] == ARGV[3]
    and (renewing or (redis.call('HSTRLEN', KEYS[1], 'state') == #ARGV[4]
      and redis.call('HMGET', KEYS[1], 'state')[1] == ARGV[4]))) then return false end
  local schema = redis.call('HMGET', KEYS[1], 'schema')[1]
  if schema ~= '4' then return #ARGV == 4 and (schema == '1' or schema == '2' or schema == '3') end
  local fields = {'schema', 'bootstrap', 'state', 'reaffirm', 'clockMs', 'usedBytes', 'ledger'}
  if (extraProof and #ARGV < 13 or not extraProof and #ARGV ~= 13) or (not allowLedger and ARGV[11] ~= '[]') or redis.call('HLEN', KEYS[1]) ~= #fields then return false end
  local ttl = redis.call('HPTTL', KEYS[1], 'FIELDS', #fields, unpack(fields))
  if #ttl ~= #fields then return false end
  for i, value in ipairs(ttl) do
    local length = redis.call('HSTRLEN', KEYS[1], fields[i])
    if value ~= -1 or length < 1 then return false end
    if renewing then
      if i == 3 and length > ${OUTCOME_STATE_LIMIT} then return false end
    elseif length ~= #ARGV[4+i] then return false end
  end
  if renewing then
    local root = redis.call('HMGET', KEYS[1], 'state', 'reaffirm')
    if root[2] ~= ARGV[8] then return false end
    local current = cjson.decode(root[1])
    local prior = cjson.decode(ARGV[4])
    if current.trim or current.maintenance or (current.block and current.block ~= cjson.null) or current.checkpoint ~= prior.checkpoint then return false end
    local owner, previous = current.owner, prior.owner
    if owner == nil or owner == cjson.null then return previous == nil or previous == cjson.null end
    return previous ~= nil and previous ~= cjson.null and owner.id == previous.id and
      owner.fence == previous.fence and owner.expiresAtMs == previous.expiresAtMs
  end
  local row = redis.call('HMGET', KEYS[1], unpack(fields))
  for i, value in ipairs(row) do if value ~= ARGV[4+i] then return false end end
  return true
end
local function withinSourceDeadline(verifying)
  if #ARGV == 4 then return true end
  local observed, cutoff = tonumber(ARGV[12]), tonumber(ARGV[13])
  if not observed or not cutoff or observed < 1 or cutoff <= observed or cutoff > 9007199254740991 then return false end
  local t = redis.call('TIME')
  local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
  local margin = verifying and 0 or ${FSYNC_MS + CLOCK_TOLERANCE_MS}
  return now >= observed and now + margin < cutoff
end
`;

// Bind the entire bounded stream, including any unread suffix, on both
// sides of a grant change or terminal confirmation. Never advance the group.
const sourceInventory = controlProof + coverageProof + sourceRoot + `
local function inventory(control, state, renewing, sealing)
  if not controlMatches(KEYS[3], control) then return nil end
  local source = cjson.decode(control)
  if (source.version ~= 2 and source.version ~= 3) or source.stream ~= KEYS[2] then return nil end
  if renewing then
    if state.trim or state.maintenance or (state.block and state.block ~= cjson.null) or source.lifecycle ~= 'publishing' or
      source.expiresAtMs <= sourceTime() then return nil end
  elseif (sealing and source.lifecycle ~= 'publishing' and source.lifecycle ~= 'paused') or
    (not sealing and (source.lifecycle ~= 'retired' or source.expiresAtMs ~= 0)) or source.expiresAtMs > sourceTime() or
    (state.owner and state.owner ~= cjson.null and state.owner.expiresAtMs > sourceTime()) then return nil end
  if state.trim and state.trim.phase ~= 'confirmed' then return nil end
  if source.version == 3 and not rootRetentionMatches(KEYS[2], source, cjson.decode(redis.call('HMGET', KEYS[1], 'ledger')[1])) then return nil end
  if source.revision == '2' and redis.call('EXISTS', KEYS[2]) == 0 then return {'0', ''} end
  local rows, pending, disposed = sourceCoverage(KEYS[2], source, state.trim and state.trim.count, state.trim and state.trim.lastRemoved)
  if not rows or #pending > 1 then return nil end
  if renewing and (#pending ~= 0 or (rows[disposed+1] and aged(rows[disposed+1][1], sourceTime(), source.maxAgeMs))) then return nil end
  local proof = {tostring(disposed), pending[1] and pending[1][2] or ''}
  for _, row in ipairs(rows) do
    local raw = orderedRaw(row[2])
    if not raw then return nil end
    table.insert(proof, row[1])
    table.insert(proof, raw)
  end
  return proof
end
`;
const inventoryProof = sourceInventory + `
  local renewing = ARGV[1] ~= ARGV[2]
  if ARGV[5] ~= '4' or not bootstrapMatches(true, true, renewing) then return 'conflict' end
  local proof = inventory(ARGV[1], cjson.decode(ARGV[4]), renewing)
  if not proof or #ARGV ~= 13 + #proof then return 'conflict' end
  for i, value in ipairs(proof) do if value ~= ARGV[13+i] then return 'conflict' end end
`;

export const sourceScripts = {
  sourceRows: sourceInventory + "return inventory(ARGV[1], cjson.decode(ARGV[2]), ARGV[3] == 'renew', ARGV[3] == 'seal') or false",
  terminal: inventoryProof + "if ARGV[1] ~= ARGV[2] or not withinSourceDeadline() then return 'conflict' end return redis.call('SET', KEYS[3], ARGV[1], 'XX').ok",
  verifyTerminal: inventoryProof + "return ARGV[1] == ARGV[2] and withinSourceDeadline(true) and 'OK' or 'conflict'",
  absent: "return redis.call('EXISTS', unpack(KEYS))",
  streamExists: "return redis.call('EXISTS', KEYS[2])",
  projectionRead: `if #KEYS ~= 4 or redis.call('TYPE', KEYS[4]).ok ~= 'string' or redis.call('PTTL', KEYS[4]) ~= -1 or redis.call('STRLEN', KEYS[4]) > 4096 then return false end return redis.call('GET', KEYS[4])`,
  control: readControl,
  reserve: sourceRoot + `
    if not bootstrapMatches() or redis.call('EXISTS', KEYS[2], KEYS[3]) ~= 0 or (#KEYS == 4 and redis.call('EXISTS', KEYS[4]) ~= 0) or not withinSourceDeadline() then return 'conflict' end
    return redis.call('SET', KEYS[3], ARGV[2], 'NX').ok
  `,
  projection: controlProof + coverageProof + sourceRoot + `
    if #KEYS ~= 4 or not bootstrapMatches() or not controlMatches(KEYS[3], ARGV[1]) or
      redis.call('EXISTS', KEYS[2]) ~= 0 or not withinSourceDeadline() then return 'conflict' end
    local record = cjson.decode(ARGV[1])
    local proposed = cjson.decode(ARGV[2])
    if record.version ~= 3 or record.lifecycle ~= 'reserved' or KEYS[4] ~= KEYS[2] .. ':retention' or
      proposed.version ~= 1 or proposed.binding ~= record.retentionBinding or proposed.sequence ~= 0 or
      proposed.phase ~= 'ready' or proposed.removed ~= 0 or proposed.lastRemoved ~= '0-0' or
      proposed.maxDeletedEntryId ~= '0-0' or proposed.prefixDigest ~= record.retentionBinding or proposed.operation ~= cjson.null then return 'conflict' end
    if redis.call('EXISTS', KEYS[4]) ~= 0 then
      if not controlMatches(KEYS[4], ARGV[2]) then return 'conflict' end
      return redis.call('SET', KEYS[4], ARGV[2], 'XX').ok
    end
    return redis.call('SET', KEYS[4], ARGV[2], 'NX').ok
  `,
  initialize: controlProof + coverageProof + sourceRoot + `
    if not bootstrapMatches() or not controlMatches(KEYS[3], ARGV[1])
      or redis.call('EXISTS', KEYS[2]) ~= 0 then return 'conflict' end
    local record = cjson.decode(ARGV[1])
    if record.lifecycle ~= 'reserved' or record.stream ~= KEYS[2] or not withinSourceDeadline() or
      (record.version == 3 and not rootRetentionMatches(KEYS[2], record, {})) then return 'conflict' end
    return redis.call('XGROUP', 'CREATE', KEYS[2], record.group, '0-0', 'MKSTREAM').ok
  `,
  ready: controlProof + coverageProof + sourceRoot + `
    if not bootstrapMatches() or not controlMatches(KEYS[3], ARGV[1]) then return 'conflict' end
    local prior = cjson.decode(ARGV[1])
    if (prior.lifecycle ~= 'reserved' and not (prior.lifecycle == 'ready' and ARGV[1] == ARGV[2]))
      or prior.stream ~= KEYS[2] then return 'conflict' end
    local rows = sourceCoverage(KEYS[2], prior)
    if not rows or #rows ~= 0 or (prior.version == 3 and not rootRetentionMatches(KEYS[2], prior, {})) or
      (prior.version ~= 1 and #redis.call('XINFO', 'CONSUMERS', KEYS[2], prior.group) ~= 0) or
      not withinSourceDeadline() then return 'conflict' end
    local next = cjson.decode(ARGV[2])
    if sourceLeaseCeiling(prior) == 0 or next.timingProfile ~= prior.timingProfile or next.maxAgeMs ~= prior.maxAgeMs or
        next.version ~= prior.version then return 'conflict' end
    return redis.call('SET', KEYS[3], ARGV[2], 'XX').ok
  `,
  grant: controlProof + coverageProof + sourceRoot + `
    if not bootstrapMatches() or not controlMatches(KEYS[3], ARGV[1]) then return 'conflict' end
    local prior = cjson.decode(ARGV[1])
    if (prior.version ~= 1 and not ((prior.version == 2 or prior.version == 3) and #ARGV == 13 and ARGV[5] == '4'))
      or prior.lifecycle ~= 'ready' or prior.producerFence ~= '0' or prior.stream ~= KEYS[2] then return 'conflict' end
    local rows = sourceCoverage(KEYS[2], prior)
    local next = cjson.decode(ARGV[2])
    local now = sourceTime()
    if not rows or #rows ~= 0 or (prior.version == 3 and not rootRetentionMatches(KEYS[2], prior, {})) or next.expiresAtMs <= now or next.expiresAtMs - now > sourceLeaseCeiling(prior) or sourceLeaseCeiling(prior) == 0 or
      next.timingProfile ~= prior.timingProfile or next.maxAgeMs ~= prior.maxAgeMs
      or next.version ~= prior.version or next.lifecycle ~= 'publishing' or next.revision ~= '3'
      or next.producerFence ~= '1' or not withinSourceDeadline() then return 'conflict' end
    return redis.call('SET', KEYS[3], ARGV[2], 'XX').ok
  `,
  renew: inventoryProof + `
    local prior = publishing(KEYS[3], KEYS[2], ARGV[1], nil, true)
    if not prior or (prior.version ~= 2 and prior.version ~= 3) then return 'conflict' end
    local candidate = cjson.decode(ARGV[2])
    local sequence = prior.lease and prior.lease.revision or 0
    for name, value in pairs(prior) do
      if name ~= 'lease' and name ~= 'expiresAtMs' then
        if type(value) == 'table' then
          if cjson.encode(value) ~= cjson.encode(candidate[name]) then return 'conflict' end
        elseif candidate[name] ~= value then return 'conflict' end
      end
    end
    for name in pairs(candidate) do
      if name ~= 'lease' and prior[name] == nil then return 'conflict' end
    end
    local now = sourceTime()
    if not candidate.lease or candidate.lease.revision ~= sequence + 1 or
      candidate.lease.revision > (prior.version == 3 and ${MAX_CONTINUOUS_COUNT} or ${MAX_RENEWALS}) or
      (prior.lease and prior.lease.binding ~= candidate.lease.binding) or
      candidate.expiresAtMs <= prior.expiresAtMs or candidate.expiresAtMs - now > sourceLeaseCeiling(prior) or
      now + ${FSYNC_MS + CLOCK_TOLERANCE_MS} >= prior.expiresAtMs or not withinSourceDeadline() then return 'conflict' end
    return redis.call('SET', KEYS[3], ARGV[2], 'XX').ok
  `,
  pause: controlProof + sourceRoot + `
    if not bootstrapMatches(true) or not controlMatches(KEYS[3], ARGV[1])
      or cjson.decode(ARGV[1]).lifecycle ~= 'publishing' or not withinSourceDeadline() then return 'conflict' end
    return redis.call('SET', KEYS[3], ARGV[2], 'XX').ok
  `,
  retire: controlProof + coverageProof + sourceRoot + `
    if not bootstrapMatches() or not controlMatches(KEYS[3], ARGV[1]) then return 'conflict' end
    local prior = cjson.decode(ARGV[1])
    local state = prior.lifecycle
    if state ~= 'paused' and state ~= 'ready' and state ~= 'reserved' then return 'conflict' end
    if prior.version ~= 1 then
      if prior.stream ~= KEYS[2] or prior.producerFence ~= '0' or state == 'paused' then return 'conflict' end
      if state ~= 'reserved' or redis.call('EXISTS', KEYS[2]) ~= 0 then
        local rows = sourceCoverage(KEYS[2], prior)
        if not rows or #rows ~= 0 then return 'conflict' end
      end
    end
    if not withinSourceDeadline() then return 'conflict' end
    return redis.call('SET', KEYS[3], ARGV[2], 'XX').ok
  `,
  sealOutcome: sourceInventory + `
    if not bootstrapMatches(true, true) then return 'conflict' end
    local prior, next = cjson.decode(ARGV[1]), cjson.decode(ARGV[2])
    local state = cjson.decode(ARGV[4])
    if (prior.version ~= 2 and prior.version ~= 3) or prior.stream ~= KEYS[2] or prior.producerFence ~= '1' or
      (prior.lifecycle ~= 'publishing' and prior.lifecycle ~= 'paused') or
      next.lifecycle ~= 'retired' or next.revision ~= '5' or next.expiresAtMs ~= 0 then return 'conflict' end
    local proof = inventory(ARGV[1], state, false, true)
    if not proof or #ARGV ~= 13 + #proof or state.trim or state.maintenance then return 'conflict' end
    for i, value in ipairs(proof) do if value ~= ARGV[13+i] then return 'conflict' end end
    local wire = cjson.decode(ARGV[11])
    local records = wire.records or wire
    local last = records[#records]
    local block = state.block and state.block ~= cjson.null
    if next.gap == cjson.null then
      if prior.lifecycle ~= 'publishing' or prior.gap ~= cjson.null or block or proof[2] ~= '' or
        #proof ~= 2 + 2 * tonumber(proof[1]) then return 'conflict' end
    elseif (proof[2] ~= '' or (last and last.ack == cjson.null)) and not block then return 'conflict' end
    if not withinSourceDeadline() then return 'conflict' end
    return redis.call('SET', KEYS[3], ARGV[2], 'XX').ok
  `,
  inspect: controlProof + coverageProof + `
    if not controlMatches(KEYS[3], ARGV[1]) then return 'conflict' end
    local record = cjson.decode(ARGV[1])
    if record.version ~= 1 and record.stream == KEYS[2] and record.lifecycle == 'retired'
      and record.revision == '2' and record.producerFence == '0' and redis.call('EXISTS', KEYS[2]) == 0 then
      return {'', '', '', '', 0}
    end
    local rows, pending, disposed, delivered = sourceCoverage(KEYS[2], record)
    if not rows or #ARGV ~= 1 + 2 * disposed or (record.version == 1 and disposed ~= 0) then return 'gap' end
    for i = 1, disposed do
      if rows[i][1] ~= ARGV[2*i] or orderedRaw(rows[i][2]) ~= ARGV[2*i+1] then return 'gap' end
    end
    return {pending[1] and pending[1][1] or '', rows[delivered+1] and rows[delivered+1][1] or '',
      pending[1] and pending[1][2] or '', rows[disposed+1] and rows[disposed+1][1] or '', #rows}
  `,
  eligible: controlProof + "return publishing(KEYS[3], KEYS[2], ARGV[1]) and 1 or 0",
  eligibleTime: controlProof + coverageProof + `
    local now = sourceTime()
    local source = publishing(KEYS[3], KEYS[2], ARGV[1], now, ARGV[2] == '4')
    if now <= 0 or now > 9007199254740991 or not source or (source.version == 3 and not sourceCoverage(KEYS[2], source)) then return false end
    return string.format('%.0f', now)
  `,
  blockedRaw: controlProof + coverageProof + `
    if not controlMatches(KEYS[3], ARGV[1]) then return false end
    local record = cjson.decode(ARGV[1])
    if record.version ~= 1 then return false end
    local rows, pending = sourceCoverage(KEYS[2], record)
    if not rows or #pending == 0 or pending[1][1] ~= ARGV[2] then return false end
    return {orderedRaw(rows[1][2]) or ''}
  `,
  time: controlProof + "return sourceTime()",
} as const;
