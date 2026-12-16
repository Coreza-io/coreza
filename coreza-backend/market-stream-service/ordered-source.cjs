// Shared by the two CommonJS packages. All Redis keys used by these scripts are supplied in KEYS.
const { createHash } = require("node:crypto");
const MAX_ROWS = 128;
const MAX_RENEWALS = 32;
const MAX_BYTES = 8192;
const MAX_CONSUMERS = 4;
const CONTROL_BYTES = 8192;
const RETENTION_BYTES = 4096;
const MAX_CONTINUOUS_COUNT = Number.MAX_SAFE_INTEGER - MAX_ROWS - 1;
const FIELD = "data";
const ORDERED_LEASE_MS = 30_000;
const ISOLATED_FINANCIAL_TIMING = "isolated_financial_v1";
const ISOLATED_FINANCIAL_LEASE_MS = 120_000;
const ISOLATED_FINANCIAL_MAX_AGE_MS = 120_000;
// The publisher and authority must derive the same branch and runway budgets.
// Keep the ordinary command, queue, sample, and workflow limits unchanged.
const ORDERED_TIMING = Object.freeze({
  commandMs: 3_000, clockToleranceMs: 250, queueMs: 1_000, sampleMs: 1_000,
  workflowMs: 4_000, outcomeFollowupMs: 15_000, ordinaryRenewalMs: 10_000,
});
const admissionWorkMs = ORDERED_TIMING.sampleMs + 3 * ORDERED_TIMING.commandMs;
const mutationMs = ORDERED_TIMING.queueMs + admissionWorkMs;
const consumeMs = ORDERED_TIMING.queueMs + 2 * ORDERED_TIMING.commandMs;
const completionMs = 2 * ORDERED_TIMING.queueMs + 8 * ORDERED_TIMING.commandMs;
const afterPrepareMs = Math.max(mutationMs + consumeMs, mutationMs);
const beforePrepareMs = mutationMs + afterPrepareMs;
const afterAdmissionMs = ORDERED_TIMING.workflowMs + beforePrepareMs + completionMs;
const FINANCIAL_OUTCOME_TIMING = Object.freeze({
  admissionMs: mutationMs, prepareMs: mutationMs, authorizeMs: mutationMs,
  consumeMs, closureMs: mutationMs, completionMs, afterAdmissionMs,
  beforePrepareMs, afterPrepareMs, totalMs: mutationMs + afterAdmissionMs,
});
const OUTCOME_ACK_BUDGET_MS = ORDERED_TIMING.queueMs + ORDERED_TIMING.outcomeFollowupMs;
const ORDERED_ADOPTION_MS = ORDERED_TIMING.commandMs + ORDERED_TIMING.clockToleranceMs;
// Isolated candidate only: one publisher verification command allowance, two
// authority-opening command allowances, the existing full writer queue/work,
// and publisher adoption. Recovery/reaffirmation share this same hard cutoff;
// they do not each receive a new budget. Requires runtime qualification.
const ISOLATED_FINANCIAL_RENEWAL_MS = 3 * ORDERED_TIMING.commandMs +
  ORDERED_TIMING.queueMs + admissionWorkMs + ORDERED_ADOPTION_MS;
// Allow the existing 250 ms retry and bounded scheduling/clock headroom.
// This is a configured margin, not a measured event-loop latency guarantee.
const ISOLATED_FINANCIAL_SCHEDULING_MS = 2_000;
const ISOLATED_FINANCIAL_RUNWAY_MS = FINANCIAL_OUTCOME_TIMING.totalMs + OUTCOME_ACK_BUDGET_MS +
  ISOLATED_FINANCIAL_RENEWAL_MS + ISOLATED_FINANCIAL_SCHEDULING_MS + ORDERED_TIMING.clockToleranceMs;
function isolatedFinancialHasRunway(remainingMs, remainingExecutionMs = FINANCIAL_OUTCOME_TIMING.totalMs) {
  return Number.isFinite(remainingMs) && Number.isFinite(remainingExecutionMs) &&
    remainingExecutionMs >= 0 && remainingExecutionMs <= FINANCIAL_OUTCOME_TIMING.totalMs &&
    remainingMs > ISOLATED_FINANCIAL_RUNWAY_MS - FINANCIAL_OUTCOME_TIMING.totalMs + remainingExecutionMs;
}
// Idle continuity does not need to reserve a financial event that has not
// arrived. Admission still reserves execution, independent ACK and renewal.
const ISOLATED_FINANCIAL_IDLE_RUNWAY_MS = ISOLATED_FINANCIAL_RENEWAL_MS +
  ISOLATED_FINANCIAL_SCHEDULING_MS + ORDERED_TIMING.clockToleranceMs;
// Renewal demand must leave a full NEW execution attempt on the original row age.
// A delayed callback/deferral shares the same absolute request deadline.
function isolatedFinancialDemandDeadline(now, ageRemainingMs) {
  if (!Number.isFinite(now) || !Number.isFinite(ageRemainingMs) ||
      ageRemainingMs <= FINANCIAL_OUTCOME_TIMING.totalMs + ISOLATED_FINANCIAL_IDLE_RUNWAY_MS) return null;
  return now + Math.min(ISOLATED_FINANCIAL_IDLE_RUNWAY_MS, ageRemainingMs - FINANCIAL_OUTCOME_TIMING.totalMs);
}
const ISOLATED_FINANCIAL_SUCCESSOR_WINDOW_MS = ISOLATED_FINANCIAL_LEASE_MS - ISOLATED_FINANCIAL_RUNWAY_MS;
function isolatedFinancialSuccessorHasRunway(remainingMs, demand) {
  return Number.isFinite(remainingMs) && remainingMs >
    (demand ? ISOLATED_FINANCIAL_RUNWAY_MS : ISOLATED_FINANCIAL_IDLE_RUNWAY_MS);
}
function isolatedFinancialRenewalDelay(remainingMs) {
  return Number.isFinite(remainingMs) ? Math.max(0, Math.floor(remainingMs - ISOLATED_FINANCIAL_IDLE_RUNWAY_MS)) : 0;
}
// Reserve adoption and clock uncertainty after the immutable candidate's
// sample. This is a hard eligibility cutoff, not a claim that the work fits.
function isolatedFinancialCandidateCutoff(now, remainingMs) {
  return now + remainingMs - ISOLATED_FINANCIAL_RUNWAY_MS - ORDERED_ADOPTION_MS;
}
function orderedLeaseCeiling(timingProfile, maxAgeMs) {
  if (timingProfile === undefined) return ORDERED_LEASE_MS;
  return timingProfile === ISOLATED_FINANCIAL_TIMING && maxAgeMs === ISOLATED_FINANCIAL_MAX_AGE_MS
    ? ISOLATED_FINANCIAL_LEASE_MS : 0;
}

function orderedSourceKeys(root, generation) {
  const control = root + ":ordered:v1";
  return { control, stream: control + ":stream:" + generation };
}

function orderedRetentionKey(root, generation) {
  return orderedSourceKeys(root, generation).stream + ":retention";
}

// Canonical projection bytes for the authority. The Lua reader below is
// structural only: it cannot replace exact independent head verification.
function decodeRetentionProjection(raw, binding) {
  if (typeof raw !== "string" || !raw.length || Buffer.byteLength(raw) > RETENTION_BYTES ||
      typeof binding !== "string" || !/^[0-9a-f]{64}$/.test(binding)) return null;
  const entry = value => {
    if (typeof value !== "string" || value.length > 41 || !/^(0|[1-9][0-9]{0,19})-(0|[1-9][0-9]{0,19})$/.test(value) ||
        value === "0-0") return false;
    return value.split("-").every(part => BigInt(part) <= 18446744073709551615n);
  };
  try {
    const value = JSON.parse(raw);
    if (!value || Object.getPrototypeOf(value) !== Object.prototype || Object.keys(value).length !== 9 ||
        value.version !== 1 || value.binding !== binding ||
        !Number.isSafeInteger(value.sequence) || !Number.isSafeInteger(value.removed) ||
        value.sequence < 0 || value.removed < 0 || value.removed > MAX_CONTINUOUS_COUNT ||
        value.sequence > value.removed || ((value.sequence === 0) !== (value.removed === 0)) ||
        typeof value.prefixDigest !== "string" || !/^[0-9a-f]{64}$/.test(value.prefixDigest)) return null;
    if (value.phase === "ready" ? value.operation !== null :
        value.phase !== "maintenance" || typeof value.operation !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value.operation)) return null;
    if (value.removed === 0 ? value.lastRemoved !== "0-0" || value.maxDeletedEntryId !== "0-0" :
        !entry(value.lastRemoved) || (value.maxDeletedEntryId !== "0-0" && value.maxDeletedEntryId !== value.lastRemoved)) return null;
    const canonical = { version: 1, binding, sequence: value.sequence, phase: value.phase,
      removed: value.removed, lastRemoved: value.lastRemoved, maxDeletedEntryId: value.maxDeletedEntryId,
      prefixDigest: value.prefixDigest, operation: value.operation };
    return JSON.stringify(canonical) === raw ? Object.freeze(canonical) : null;
  } catch {
    return null;
  }
}

function orderedProvenanceDigest(provenance) {
  const { activation, streamKey, generation, consumerGroup } = provenance;
  const { tenantId, workflowId, reportingActivationId, workflowVersionId, graphRevision } = activation;
  return createHash("sha256").update(JSON.stringify([
    tenantId, workflowId, reportingActivationId, workflowVersionId, graphRevision, streamKey, generation, consumerGroup,
  ])).digest("hex");
}

const controlProof = `
local function sourceTime()
  local t = redis.call('TIME')
  return tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
end
local function controlMatches(control, expected)
  return #expected > 0 and #expected <= ${CONTROL_BYTES}
    and redis.call('TYPE', control).ok == 'string' and redis.call('PTTL', control) == -1
    and redis.call('STRLEN', control) == #expected and redis.call('GET', control) == expected
end
local function sourceLeaseCeiling(record)
  if record.timingProfile == nil then return ${ORDERED_LEASE_MS} end
  if (record.version == 2 or record.version == 3) and record.timingProfile == '${ISOLATED_FINANCIAL_TIMING}' and
      record.maxAgeMs == ${ISOLATED_FINANCIAL_MAX_AGE_MS} then return ${ISOLATED_FINANCIAL_LEASE_MS} end
  return 0
end
local function publishing(control, stream, expected, now, allowVersionTwo)
  if not controlMatches(control, expected) then return nil end
  local record = cjson.decode(expected)
  local sampled = now or sourceTime()
  local ceiling = sourceLeaseCeiling(record)
  if ceiling == 0 or type(record.expiresAtMs) ~= 'number' or record.expiresAtMs - sampled > ceiling or
    (record.version ~= 1 and (not allowVersionTwo or (record.version ~= 2 and record.version ~= 3)))
    or record.stream ~= stream or record.lifecycle ~= 'publishing'
    or (record.lease and ((record.version ~= 2 and record.version ~= 3) or type(record.lease) ~= 'table'
      or type(record.lease.revision) ~= 'number' or record.lease.revision % 1 ~= 0
      or record.lease.revision < 1 or record.lease.revision > (record.version == 3 and ${MAX_CONTINUOUS_COUNT} or ${MAX_RENEWALS})))
    or record.gap ~= cjson.null or record.expiresAtMs <= sampled then return nil end
  return record
end
`;

// Structural coverage only; root and independent journal confirmation are
// separate authority requirements. Existing finite scripts never opt in.
const retentionProof = `
local function retentionDigest(value)
  return type(value) == 'string' and #value == 64 and not value:find('[^0-9a-f]')
end
local function retentionEntry(value)
  if type(value) ~= 'string' or #value > 41 then return false end
  local ms, seq = value:match('^(%d+)%-(%d+)$')
  if not ms or not seq then return false end
  for _, part in ipairs({ms, seq}) do
    if (#part > 1 and part:sub(1,1) == '0') or #part > 20 or
      (#part == 20 and part > '18446744073709551615') then return false end
  end
  return value ~= '0-0'
end
local function readRetentionProjection(stream, projection, source)
  if source.version ~= 3 or projection ~= stream .. ':retention' or
    not retentionDigest(source.retentionBinding) or redis.call('TYPE', projection).ok ~= 'string' or
    redis.call('PTTL', projection) ~= -1 or redis.call('STRLEN', projection) > ${RETENTION_BYTES} then return nil end
  local raw = redis.call('GET', projection)
  local ok, value = pcall(cjson.decode, raw)
  if not ok or type(value) ~= 'table' then return nil end
  local count = 0
  for name in pairs(value) do
    if name ~= 'version' and name ~= 'binding' and name ~= 'sequence' and name ~= 'phase' and
      name ~= 'removed' and name ~= 'lastRemoved' and name ~= 'maxDeletedEntryId' and
      name ~= 'prefixDigest' and name ~= 'operation' then return nil end
    count = count + 1
  end
  if count ~= 9 or value.version ~= 1 or value.binding ~= source.retentionBinding or
    not retentionDigest(value.prefixDigest) or type(value.sequence) ~= 'number' or value.sequence % 1 ~= 0 or
    value.sequence < 0 or value.sequence > ${MAX_CONTINUOUS_COUNT} or
    type(value.removed) ~= 'number' or value.removed % 1 ~= 0 or
    value.removed < 0 or value.removed > ${MAX_CONTINUOUS_COUNT} or value.sequence > value.removed or ((value.sequence == 0) ~= (value.removed == 0)) then return nil end
  if value.phase == 'ready' then
    if value.operation ~= cjson.null then return nil end
  elseif value.phase == 'maintenance' then
    if type(value.operation) ~= 'string' or #value.operation ~= 36 or
      not value.operation:match('^[0-9a-f]+%-[0-9a-f]+%-[0-9a-f]+%-[0-9a-f]+%-[0-9a-f]+$') then return nil end
  else return nil end
  if value.removed == 0 then
    if value.lastRemoved ~= '0-0' or value.maxDeletedEntryId ~= '0-0' then return nil end
  elseif not retentionEntry(value.lastRemoved) or
    (value.maxDeletedEntryId ~= '0-0' and value.maxDeletedEntryId ~= value.lastRemoved) then return nil end
  return value, raw
end
`;

const coverageProof = retentionProof + `
local function orderedMetadata(values)
  local out = {}
  for i = 1, #values, 2 do out[values[i]] = values[i+1] end
  return out
end
local function enrolledConsumer(record, name)
  for _, consumer in ipairs(record.consumers) do if consumer == name then return true end end
  return false
end
local function retentionIdBefore(a, b)
  if type(a) ~= 'string' or type(b) ~= 'string' then return false end
  local am, as = a:match('^(%d+)%-(%d+)$')
  local bm, bs = b:match('^(%d+)%-(%d+)$')
  if not am or not bm then return false end
  if #am ~= #bm then return #am < #bm end
  if am ~= bm then return am < bm end
  if #as ~= #bs then return #as < #bs end
  return as < bs
end
local function sourceCoverage(stream, record, removed, lastRemoved, anchor)
  removed = removed or 0
  local continuous = record.version == 3
  if continuous then
    anchor = anchor or readRetentionProjection(stream, KEYS[#KEYS], record)
    if not anchor or anchor.phase ~= 'ready' or anchor.binding ~= record.retentionBinding or
      type(anchor.removed) ~= 'number' or anchor.removed % 1 ~= 0 or anchor.removed < 0 or
      anchor.removed > ${MAX_CONTINUOUS_COUNT} then return nil end
    removed, lastRemoved = anchor.removed, anchor.lastRemoved
  elseif record.version ~= 1 and record.version ~= 2 then return nil
  elseif removed > 0 and (record.version ~= 2 or record.lifecycle ~= 'retired' or
    removed % 1 ~= 0 or removed >= ${MAX_ROWS} or not lastRemoved) then return nil end
  if type(record.maxEntries) ~= 'number' or record.maxEntries % 1 ~= 0
    or record.maxEntries < 1 or record.maxEntries > ${MAX_ROWS} then return nil end
  if redis.call('TYPE', stream).ok ~= 'stream' or redis.call('PTTL', stream) ~= -1 then return nil end
  local info = orderedMetadata(redis.call('XINFO', 'STREAM', stream))
  if info.groups ~= 1 or info['entries-added'] ~= info.length + removed then return nil end
  if continuous then
    if type(info.length) ~= 'number' or info.length % 1 ~= 0 or info.length < 0 or
      info.length > record.maxEntries or info['entries-added'] > ${MAX_CONTINUOUS_COUNT} or
      info['max-deleted-entry-id'] ~= anchor.maxDeletedEntryId or (removed > 0 and info.length == 0) then return nil end
  elseif info.length + removed > record.maxEntries or
    (info['max-deleted-entry-id'] ~= '0-0' and (removed == 0 or info['max-deleted-entry-id'] ~= lastRemoved)) then return nil end
  local groups = redis.call('XINFO', 'GROUPS', stream)
  if #groups ~= 1 then return nil end
  local group = orderedMetadata(groups[1])
  if group.name ~= record.group or group.consumers > ${MAX_CONSUMERS} or group.pending > info.length then return nil end
  local people = redis.call('XINFO', 'CONSUMERS', stream, record.group)
  if #people ~= group.consumers then return nil end
  for _, item in ipairs(people) do
    if not enrolledConsumer(record, orderedMetadata(item).name) then return nil end
  end
  local rows = redis.call('XRANGE', stream, '-', '+', 'COUNT', record.maxEntries + 1)
  local summary = redis.call('XPENDING', stream, record.group)
  local pending = redis.call('XPENDING', stream, record.group, '-', '+', record.maxEntries + 1)
  if #rows ~= info.length or group.pending ~= #pending or summary[1] ~= #pending then return nil end
  local delivered = #pending
  local entriesRead, lastDelivered = group['entries-read'], group['last-delivered-id']
  if continuous then
    if lastDelivered == '0-0' and (not entriesRead or entriesRead == 0) and removed == 0 and #pending == 0 then
      entriesRead = 0
    elseif type(entriesRead) ~= 'number' or entriesRead % 1 ~= 0 or
      entriesRead < removed or entriesRead > info['entries-added'] then return nil end
    entriesRead = entriesRead - removed
    if removed > 0 and entriesRead < 1 then return nil end
  elseif removed > 0 then
    if type(entriesRead) ~= 'number' or entriesRead < removed then return nil end
    entriesRead = entriesRead - removed
  end
  if record.version == 1 then
    -- Version 1 retains every delivered row in the PEL.
    if (entriesRead or 0) ~= delivered then return nil end
  elseif lastDelivered == '0-0' and (not entriesRead or entriesRead == 0) then
    if #pending ~= 0 then return nil end
    delivered = 0
  else
    if type(entriesRead) ~= 'number' or entriesRead % 1 ~= 0 or entriesRead < 1
      or entriesRead < #pending or entriesRead > #rows then return nil end
    delivered = entriesRead
  end
  if lastDelivered ~= (delivered > 0 and rows[delivered][1] or '0-0') then return nil end
  -- This prefix is structural evidence only. Authority callers must verify durable receipts.
  local disposed = delivered - #pending
  if #rows > 0 then
    if info['recorded-first-entry-id'] ~= rows[1][1] or info['last-generated-id'] ~= rows[#rows][1] then return nil end
    if continuous and removed > 0 and not retentionIdBefore(lastRemoved, rows[1][1]) then return nil end
  elseif info['last-generated-id'] ~= '0-0' or info['recorded-first-entry-id'] ~= '0-0' then return nil end
  if #pending > 0 and (summary[2] ~= pending[1][1] or summary[3] ~= pending[#pending][1]) then return nil end
  for i, item in ipairs(pending) do
    if rows[disposed + i][1] ~= item[1] or not enrolledConsumer(record, item[2]) or item[4] < 1 then return nil end
  end
  -- XRANGE response size additionally depends on the exclusive, bounded publisher principal.
  return rows, pending, disposed, delivered
end
-- The small projection is never authoritative by itself. Root writers
-- bind it to the exact cumulative ledger anchor.
local function rootRetentionMatches(stream, source, ledger)
  if source.version ~= 3 then return true end
  local anchor = readRetentionProjection(stream, KEYS[#KEYS], source)
  if not anchor or anchor.phase ~= 'ready' then return false end
  local removed = ledger.anchor
  if not removed then
    return anchor.sequence == 0 and anchor.removed == 0 and anchor.prefixDigest == source.retentionBinding
  end
  return ledger.version == 3 and removed.sequence == anchor.sequence and removed.count == anchor.removed and
    removed.lastRemoved == anchor.lastRemoved and removed.digest == anchor.prefixDigest
end
local function orderedRaw(fields)
  if #fields == 2 and fields[1] == '${FIELD}' and #fields[2] > 0 and #fields[2] <= ${MAX_BYTES} then return fields[2] end
end
local function aged(id, now, maxAge)
  local ms = tonumber(id:match('^(%d+)%-'))
  return not ms or ms > now or now - ms >= maxAge
end
`;

const publisherTimeScript = controlProof + coverageProof + `
local now = sourceTime()
local source = publishing(KEYS[1], KEYS[2], ARGV[1], now, true)
if now <= 0 or now > 9007199254740991 or not source or
  (source.version == 3 and not sourceCoverage(KEYS[2], source)) or
  (#ARGV == 2 and (source.version ~= 3 or not controlMatches(KEYS[3], ARGV[2]))) then return false end
return string.format('%.0f', now)
`;

const appendScript = controlProof + coverageProof + `
local started = sourceTime()
if started <= 0 or started > 9007199254740991 then return false end
local source = publishing(KEYS[1], KEYS[2], ARGV[1], started, true)
if not source then return 'inactive' end
local rows, _, disposed = sourceCoverage(KEYS[2], source)
if not rows then return 'gap' end
if #ARGV[2] == 0 or #ARGV[2] > ${MAX_BYTES} then return 'invalid' end
if #rows >= source.maxEntries or (source.version == 3 and orderedMetadata(redis.call('XINFO', 'STREAM', KEYS[2]))['entries-added'] >= ${MAX_CONTINUOUS_COUNT}) then return 'capacity' end
local now = sourceTime()
if now < started or now > 9007199254740991 then return false end
if now >= source.expiresAtMs then return 'inactive' end
local oldestUnresolved = rows[disposed + 1]
if oldestUnresolved and aged(oldestUnresolved[1], now, source.maxAgeMs) then return 'age' end
return {'appended', redis.call('XADD', KEYS[2], 'NOMKSTREAM', '*', '${FIELD}', ARGV[2]), string.format('%.0f', now)}
`;

const confirmAppendScript = controlProof + coverageProof + `
local started = sourceTime()
if started <= 0 or started > 9007199254740991 then return false end
local source = publishing(KEYS[1], KEYS[2], ARGV[1], started, true)
if not source or not sourceCoverage(KEYS[2], source) then return false end
local rows = redis.call('XRANGE', KEYS[2], ARGV[2], ARGV[2], 'COUNT', 1)
if #rows ~= 1 or rows[1][1] ~= ARGV[2] or orderedRaw(rows[1][2]) ~= ARGV[3] then return false end
local now = sourceTime()
if now < started or now >= source.expiresAtMs or now > 9007199254740991 then return false end
return string.format('%.0f', now)
`;

module.exports = { MAX_ROWS, MAX_RENEWALS, MAX_BYTES, MAX_CONSUMERS, CONTROL_BYTES, RETENTION_BYTES, MAX_CONTINUOUS_COUNT, FIELD, orderedSourceKeys, orderedRetentionKey, decodeRetentionProjection, orderedProvenanceDigest,
  ORDERED_LEASE_MS, ORDERED_TIMING, FINANCIAL_OUTCOME_TIMING, OUTCOME_ACK_BUDGET_MS, ORDERED_ADOPTION_MS,
  ISOLATED_FINANCIAL_TIMING, ISOLATED_FINANCIAL_LEASE_MS, ISOLATED_FINANCIAL_MAX_AGE_MS, ISOLATED_FINANCIAL_RENEWAL_MS,
  ISOLATED_FINANCIAL_SCHEDULING_MS, ISOLATED_FINANCIAL_RUNWAY_MS, ISOLATED_FINANCIAL_IDLE_RUNWAY_MS, ISOLATED_FINANCIAL_SUCCESSOR_WINDOW_MS,
  isolatedFinancialHasRunway, isolatedFinancialSuccessorHasRunway, isolatedFinancialRenewalDelay, isolatedFinancialCandidateCutoff,
  isolatedFinancialDemandDeadline, orderedLeaseCeiling,
  controlProof, retentionProof, coverageProof, publisherTimeScript, appendScript, confirmAppendScript };
