import { controlProof, coverageProof, MAX_ROWS, ORDERED_LEASE_MS, ORDERED_TIMING } from "../../../market-stream-service/ordered-source.cjs";
import {
  ADMISSION_FIELD, claimIndex, MAX_ADMISSION_BYTES, MAX_CLAIM_BYTES, MAX_CLAIM_REF_BYTES, MIN_CLAIM_REF_BYTES,
} from "./admissionClaim";
import { MAX_CHECKPOINT_BYTES } from "./inlineRecords";
import { inlineRecordByteLimit } from "./recordBytes";
import { FINANCIAL_LIMIT, FINANCIAL_RECOVERY_RESERVE, INITIAL_FINANCIAL_STATE, INITIAL_RECOVERY_STATE, NATIVE_FINANCIAL_INITIAL,
  MAX_FINANCIAL_ACTIONS } from "./orderIntentState";
import { MAX_RECOVERY_EVENTS, MAX_RECOVERY_GRANTS, MAX_SETTLED_ORDERS, RECOVERY_LEASE_MS } from "./orderRecovery";
import { BINANCE_SPLIT_CHILD_LIMIT, BINANCE_SPLIT_PREPARE_BYTES, BINANCE_SPLIT_SLOT_BYTES } from "./nativeBinanceSplit";
import { EMPTY_OUTCOME_LEDGER, EMPTY_OUTCOME_STATE, OUTCOME_CHECKPOINT_LIMIT, OUTCOME_COMPLETION_RESERVE,
  OUTCOME_RECORD_LIMIT, OUTCOME_ROOT_LIMIT, OUTCOME_STATE_LIMIT } from "./outcomeLedger";
export { EMPTY_OUTCOME_LEDGER, EMPTY_OUTCOME_STATE, OUTCOME_CHECKPOINT_LIMIT, OUTCOME_ROOT_LIMIT } from "./outcomeLedger";

export const ROOT_LIMIT = 3 * 1024 * 1024;
export const RECOVERY_RESERVE = 64 * 1024;
export const LEASE_MS = ORDERED_LEASE_MS;
export const RENEW_MS = ORDERED_TIMING.ordinaryRenewalMs;
export const CLOCK_TOLERANCE_MS = ORDERED_TIMING.clockToleranceMs;
export const FSYNC_MS = 1_500;
export const COMMAND_MS = ORDERED_TIMING.commandMs;
export const OWNERSHIP_QUEUE_MS = ORDERED_TIMING.queueMs;
export const OWNERSHIP_SAMPLE_MS = ORDERED_TIMING.sampleMs;
// EVAL, WAITAOF and post-read share one admission deadline. Consumption has two
// reads. Target verification and ACL checks also spend the corresponding deadline.
export const ADMISSION_WORK_MS = OWNERSHIP_SAMPLE_MS + 3 * COMMAND_MS;
export const CONSUMPTION_WORK_MS = 2 * COMMAND_MS;
export const CONSUMPTION_MARGIN_MS = OWNERSHIP_QUEUE_MS + CONSUMPTION_WORK_MS + CLOCK_TOLERANCE_MS;
export const ADMISSION_LEASE_BUDGET_MS = ADMISSION_WORK_MS + CONSUMPTION_MARGIN_MS;
export const ADMISSION_RENEW_MS = Math.max(RENEW_MS, ADMISSION_LEASE_BUDGET_MS);

export const OUTCOME_WORKFLOW_MS = ORDERED_TIMING.workflowMs;
export { FINANCIAL_OUTCOME_TIMING } from "../../../market-stream-service/ordered-source.cjs";

const fields = ["schema", "bootstrap", "state", "reaffirm", "clockMs", "usedBytes"] as const;
const bootstrapLimit = inlineRecordByteLimit(MAX_CHECKPOINT_BYTES);
const limits = [1, bootstrapLimit, bootstrapLimit + 64 * 1024, 167, 16, 7] as const;
type BaseFields = [Buffer, Buffer, Buffer, Buffer, Buffer, Buffer];
type Fields = BaseFields | [...BaseFields, Buffer] | [...BaseFields, Buffer, Buffer, Buffer];

export type OwnershipSnapshot = { now: number; fields: Fields | null };

export function fitsBootstrapQuota(root: string, quota: number, bootstrap: Buffer, state: Buffer): boolean {
  // Reserve the full clock and accounting widths when no authority sample is available yet.
  const lengths = [1, bootstrap.length, state.length, 1, limits[4], limits[5]];
  const used = fields.reduce((total, field, i) => total + field.length + lengths[i], Buffer.byteLength(root));
  return lengths.every((length, i) => length > 0 && length <= limits[i]) && used <= quota - RECOVERY_RESERVE;
}

const common = `
local key = KEYS[1]
local quota = tonumber(ARGV[1])
local fields = {'${fields.join("','")}'}
local limits = {${limits.join(",")}}
local function positive(s, digits, max)
  return type(s) == 'string' and #s <= digits and s:match('^[1-9]%d*$')
    and (not max or #s < #max or (#s == #max and s <= max))
end
local function clock()
  local t = redis.call('TIME')
  return tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
end
local function entryId(id)
  local a, b = id:match('^(%d+)%-(%d+)$')
  local max = '18446744073709551615'
  return a and id ~= '0-0' and (a == '0' or positive(a, 20, max)) and (b == '0' or positive(b, 20, max))
end
local function claimNames(ref)
  local id, event = ref:match('^([^:]+):([a-f0-9]+)$')
  if not id or #event ~= 64 or not entryId(id) then return nil end
  return 'claim:' .. id, 'event:' .. event, id, event
end
local function loadRoot()
  local kind = redis.call('TYPE', key).ok
  if kind == 'none' then return nil end
  if kind ~= 'hash' or redis.call('PTTL', key) ~= -1 then return false end
  local count = redis.call('HLEN', key)
  if count ~= 6 and count ~= 9 then return false end
  local names = {unpack(fields)}
  local used = #key + limits[6]
  for i, field in ipairs(fields) do
    local len = redis.call('HSTRLEN', key, field)
    if len < 1 or len > limits[i] then return false end
    used = used + #field
    if i ~= 6 then used = used + len end
  end
  if count == 9 then
    local refLength = redis.call('HSTRLEN', key, 'claimRef')
    if refLength < ${MIN_CLAIM_REF_BYTES} or refLength > ${MAX_CLAIM_REF_BYTES} then return false end
    local ref = redis.call('HMGET', key, 'claimRef')[1]
    local claim, index = claimNames(ref)
    if not claim then return false end
    local len = redis.call('HSTRLEN', key, claim)
    if len < 1 or len > ${MAX_CLAIM_BYTES} or redis.call('HSTRLEN', key, index) ~= #claim then return false end
    names[7], names[8], names[9] = 'claimRef', claim, index
    used = used + #names[7] + refLength + #claim + len + #index + #claim
  end
  if used > quota then return false end
  local row = redis.call('HMGET', key, unpack(names))
  if (count == 6 and row[1] ~= '1' and row[1] ~= '3') or (count == 9 and row[1] ~= '2') or (count == 9 and row[9] ~= names[8])
    or not positive(row[5], 16, '9007199254740991') or row[6] ~= tostring(used) then return false end
  return row
end
`;

const streamProof = `
local function metadata(pairs)
  local values = {}
  for i = 1, #pairs, 2 do values[pairs[i]] = pairs[i+1] end
  return values
end
local function firstPending(stream, group, consumer, entry)
  if stream == key or not entryId(entry) or #group < 1 or #group > 1024 or #consumer < 1 or #consumer > 1024
    or redis.call('TYPE', stream).ok ~= 'stream' or redis.call('PTTL', stream) ~= -1 then return nil end
  -- The enrolled exclusive producer bounds each value before XADD. COUNT only bounds rows.
  local info = metadata(redis.call('XINFO', 'STREAM', stream))
  if info.groups ~= 1 or info.length > 9007199254740991 or info['entries-added'] ~= info.length
    or info['max-deleted-entry-id'] ~= '0-0' then return nil end
  local groups = redis.call('XINFO', 'GROUPS', stream)
  if #groups ~= 1 then return nil end
  local state = metadata(groups[1])
  if state.name ~= group or state.consumers > 1 then return nil end
  if state.pending == 0 and state['last-delivered-id'] == '0-0'
    and (not state['entries-read'] or state['entries-read'] == 0) then return nil, 'ineligible' end
  local original = info['recorded-first-entry-id']
  if info.length < 1 or type(original) ~= 'string' or not entryId(original)
    or state['last-delivered-id'] ~= original or state.pending ~= 1 or state['entries-read'] ~= 1
    or state.consumers ~= 1 then return nil end
  -- The summary iterates consumers even when only one entry is pending.
  local pending = redis.call('XPENDING', stream, group)
  if pending[1] ~= 1 or pending[2] ~= original or pending[3] ~= original then return nil end
  local detail = redis.call('XPENDING', stream, group, original, original, 1)
  if #detail ~= 1 or detail[1][1] ~= original or detail[1][2] ~= consumer or detail[1][4] < 1 then return nil end
  local first = redis.call('XRANGE', stream, '-', '+', 'COUNT', 1)
  if #first ~= 1 or first[1][1] ~= original then return nil end
  local data = first[1][2]
  if #data ~= 2 or data[1] ~= '${ADMISSION_FIELD}' or #data[2] < 1 or #data[2] > ${MAX_ADMISSION_BYTES} then
    return nil
  end
  if original ~= entry then return nil, 'ineligible' end
  return data[2]
end
`;

const orderedProof = controlProof + coverageProof + `
local function orderedPending(stream, control, expected, group, consumer, entry)
  if not controlMatches(control, expected) then return nil, 'source_changed' end
  local source = publishing(control, stream, expected)
  if not source or source.version ~= 1 then return nil, 'ineligible' end
  if source.group ~= group or not enrolledConsumer(source, consumer) then return nil end
  local rows, pending = sourceCoverage(stream, source)
  if not rows then return nil end
  if #pending == 0 or pending[1][1] ~= entry or pending[1][2] ~= consumer then return nil, 'ineligible' end
  local now = sourceTime()
  if now >= source.expiresAtMs or aged(entry, now, source.maxAgeMs) then return nil, 'ineligible' end
  return orderedRaw(rows[1][2])
end
`;

export const readOrderedAdmissionScript = common + orderedProof + `
local raw, result = orderedPending(KEYS[2], KEYS[3], ARGV[5], ARGV[2], ARGV[3], ARGV[4])
if raw then return {raw} end
return result or false
`;

const orderedReader = common + orderedProof + `
-- ARGV: quota, prior time, nine root slots, source control, consumer, cursor or confirmation count, then ID/raw pairs.
local function readerReply(tag, now, ...)
  if not now then return false end
  return {tag, string.format('%.0f', now), ...}
end
local function readerTime(previous)
  local now = clock()
  if now < previous or now > 9007199254740991 then return nil end
  return now
end
local function readerEligibility(recovery, confirming)
  if not positive(ARGV[2], 16, '9007199254740991') then return nil end
  local sample = tonumber(ARGV[2])
  local row = loadRoot()
  if not row then return nil end
  local now = readerTime(math.max(sample, tonumber(row[5])))
  if not now then return nil end
  for i = 1, 9 do
    if (row[i] or '') ~= ARGV[i+2] then return nil, 'conflict', nil, now end
  end
  if not confirming and now - sample >= ${OWNERSHIP_SAMPLE_MS} then return nil, 'inactive', nil, now end

  local state = cjson.decode(row[3]).state
  if state.ownership == cjson.null or state.ownership.kind ~= 'held' or state.oldestUnresolved ~= cjson.null then
    return nil, 'inactive', nil, now
  end
  local leaseEnd = state.ownership.lease.expiresAtMs
  if leaseEnd <= now then return nil, 'inactive', nil, now end
  local source
  if recovery then
    if state.lifecycle ~= 'recovery_required' or state.ownership.lease.status ~= 'draining'
      or state.recoveryBlock == cjson.null or not controlMatches(KEYS[3], ARGV[12]) then return nil, 'inactive', nil, now end
    source = cjson.decode(ARGV[12])
    if source.stream ~= KEYS[2] or source.lifecycle == 'reserved' then return nil, 'inactive', nil, now end
  else
    if state.lifecycle ~= 'running' or state.ownership.lease.status ~= 'active'
      or state.recoveryBlock ~= cjson.null then return nil, 'inactive', nil, now end
    source = publishing(KEYS[3], KEYS[2], ARGV[12], now)
    if not source then return nil, 'source_inactive', nil, now end
  end
  if source.version ~= 1 or state.source.provenance.streamKey ~= KEYS[2] or state.source.provenance.consumerGroup ~= source.group
    or not enrolledConsumer(source, ARGV[13]) then return nil, 'inactive', nil, now end
  local rows, pending = sourceCoverage(KEYS[2], source)
  now = readerTime(now)
  if not now then return nil end
  if not rows then return nil, 'gap', nil, now end
  if leaseEnd <= now or (not confirming and now - sample >= ${OWNERSHIP_SAMPLE_MS}) then return nil, 'inactive', nil, now end
  if not recovery and source.expiresAtMs <= now then return nil, 'source_inactive', nil, now end
  if not recovery and #rows > 0 and aged(rows[1][1], now, source.maxAgeMs) then return nil, 'age', nil, now end
  return source, rows, pending, now, leaseEnd
end
`;

function reclaimPending(recovery: boolean): string {
  return `
    local source, rows, pending, now = readerEligibility(${recovery}, false)
    if not source then return readerReply(rows, now) end
    if #pending == 0 or pending[1][2] == ARGV[13] then return readerReply('waiting', now) end
    local claimed = redis.call('XAUTOCLAIM', KEYS[2], source.group, ARGV[13], 1000, ARGV[14], 'COUNT', 10)
    if #claimed ~= 3 or #claimed[2] > 10 or #claimed[3] > 100 then return false end
    local projected = {}
    for i, row in ipairs(claimed[2]) do projected[i] = {row[1], orderedRaw(row[2]) or false} end
    return readerReply('reclaimed', now, {claimed[1], projected, claimed[3]})
  `;
}

function confirmPending(recovery: boolean): string {
  return `
    local source, rows, pending, now, leaseEnd = readerEligibility(${recovery}, true)
    if not source then return false end
    local consumers = {}
    for _, item in ipairs(pending) do consumers[item[1]] = item[2] end
    local count = tonumber(ARGV[14])
    if not count or count < 0 or count > 10 or #ARGV ~= 14 + count * 2 then return false end
    for i = 1, count do
      local id, raw = ARGV[13 + i * 2], ARGV[14 + i * 2]
      if consumers[id] ~= ARGV[13] then return false end
      local row = redis.call('XRANGE', KEYS[2], id, id, 'COUNT', 1)
      if #row ~= 1 or (orderedRaw(row[1][2]) or '') ~= raw then return false end
    end
    now = readerTime(now)
    if not now or now >= leaseEnd or (not ${recovery} and now >= source.expiresAtMs) then return false end
    return readerReply('confirmed', now)
  `;
}

export const orderedReaderScripts = {
  oldest: orderedReader + `
    local source, rows, pending, now = readerEligibility(false, false)
    if not source then return readerReply(rows, now) end
    if #pending == 0 or pending[1][2] ~= ARGV[13] then return readerReply('waiting', now) end
    return readerReply('oldest', now, {rows[1][1], orderedRaw(rows[1][2]) or false})
  `,
  fresh: orderedReader + `
    local source, rows, pending, now = readerEligibility(false, false)
    if not source then return readerReply(rows, now) end
    if #pending ~= 0 or #rows == 0 then return readerReply('waiting', now) end
    local delivery = redis.call('XREADGROUP', 'GROUP', source.group, ARGV[13], 'COUNT', 1, 'STREAMS', KEYS[2], '>')
    if not delivery or #delivery ~= 1 or delivery[1][1] ~= KEYS[2] or #delivery[1][2] ~= 1 then return false end
    local row = delivery[1][2][1]
    return readerReply('read', now, {row[1], orderedRaw(row[2]) or false}, rows[1][1])
  `,
  reclaim: orderedReader + reclaimPending(false),
  recoverPending: orderedReader + reclaimPending(true),
  confirm: orderedReader + confirmPending(false),
  confirmRecovery: orderedReader + confirmPending(true),
} as const;

export const readAdmissionStreamScript = common + streamProof + `
local raw, result = firstPending(KEYS[2], ARGV[2], ARGV[3], ARGV[4])
if raw then return {raw} end
return result or false
`;

const readRoot = `
local row = loadRoot()
local now = clock()
if row == false or now <= 0 or now > 9007199254740991 or (row and now < tonumber(row[5])) then return false end
local time = string.format('%.0f', now)
if not row then return {time} end
return {time, unpack(row)}
`;

export const readOwnershipScript = common + readRoot;

const outcomeFields = [...fields, "ledger"];
const outcomeLimits = [1, inlineRecordByteLimit(OUTCOME_CHECKPOINT_LIMIT), OUTCOME_STATE_LIMIT, 1, 16, 7, OUTCOME_ROOT_LIMIT];
const outcomeBootstrapWidths = [1, outcomeLimits[1], EMPTY_OUTCOME_STATE.length, 1, 16, 7, EMPTY_OUTCOME_LEDGER.length];
export function fitsOutcomeBootstrapQuota(root: string, quota: number, bootstrapBytes: number): boolean {
  const used = outcomeFields.reduce((total, name, i) => total + name.length + (i === 1 ? bootstrapBytes : outcomeBootstrapWidths[i]),
    Buffer.byteLength(root));
  return bootstrapBytes > 0 && bootstrapBytes <= outcomeLimits[1] && quota <= OUTCOME_ROOT_LIMIT && used <= quota - RECOVERY_RESERVE;
}

const initialOutcomeRoot = common + `
local names = {'${outcomeFields.join("','")}'}
local widths = {${outcomeLimits.join(",")}}
local function outcomeSize(row)
  local used = #key + widths[6]
  for i, name in ipairs(names) do
    if #row[i] < 1 or #row[i] > widths[i] then return nil end
    used = used + #name + (i == 6 and 0 or #row[i])
  end
  if not quota or quota > ${OUTCOME_ROOT_LIMIT} or used > quota - ${RECOVERY_RESERVE} then return nil end
  return tostring(used)
end
`;

const loadOutcome = initialOutcomeRoot + `
local function loadOutcome(now)
local kind = redis.call('TYPE', key).ok
if kind == 'none' then return nil end
if kind ~= 'hash' or redis.call('PTTL', key) ~= -1 or redis.call('HLEN', key) ~= #names then return false end
for i, name in ipairs(names) do
  local length = redis.call('HSTRLEN', key, name)
  if length < 1 or length > widths[i] then return false end
end
local expiry = redis.call('HPTTL', key, 'FIELDS', #names, unpack(names))
if #expiry ~= #names then return false end
for _, ttl in ipairs(expiry) do if ttl ~= -1 then return false end end
local row = redis.call('HMGET', key, unpack(names))
if row[1] ~= '4' or row[4] ~= '-'
  or not positive(row[5], 16, '9007199254740991') or tonumber(row[5]) > now or row[6] ~= outcomeSize(row) then return false end
return row
end
`;

/** Schema 4 initialization is isolated from all legacy ownership mutations. */
export const outcomeBootstrapScript = loadOutcome + `
if #KEYS ~= 1 or (#ARGV ~= 4 and #ARGV ~= 11) or not positive(ARGV[2], 16, '9007199254740991')
  or not positive(ARGV[3], 16, '9007199254740991') then return false end
local now = clock()
if now < tonumber(ARGV[2]) or now > 9007199254740991 then return false end
if now >= tonumber(ARGV[3]) or now - tonumber(ARGV[2]) >= ${OWNERSHIP_SAMPLE_MS} then return 'rejected' end
if #ARGV == 11 then
  local existing = loadOutcome(now)
  if not existing or existing[2] ~= ARGV[4] or existing[3] ~= '${EMPTY_OUTCOME_STATE}' or
    existing[7] ~= '${EMPTY_OUTCOME_LEDGER}' then return 'rejected' end
  for i, value in ipairs(existing) do if value ~= ARGV[4+i] then return 'rejected' end end
elseif redis.call('EXISTS', key) ~= 0 then return 'rejected' end
local clockMs = string.format('%.0f', now)
local row = {'4', ARGV[4], '${EMPTY_OUTCOME_STATE}', '-', clockMs, '0', '${EMPTY_OUTCOME_LEDGER}'}
local size = outcomeSize(row)
if not size then return 'rejected' end
redis.call('HSET', key, 'schema', row[1], 'bootstrap', row[2], 'state', row[3], 'reaffirm', row[4],
  'clockMs', row[5], 'usedBytes', size, 'ledger', row[7])
return clockMs
`;

export const readOutcomeOwnershipScript = loadOutcome + `
local now = clock()
if now < 1 or now > 9007199254740991 then return false end
local clockMs = string.format('%.0f', now)
local row = loadOutcome(now)
if row == false then return false end
if not row then return {clockMs} end
return {clockMs, unpack(row)}
`;

export function decodeOutcomeSnapshot(reply: unknown, root: string, quota: number): OwnershipSnapshot {
  if (!Array.isArray(reply) || (reply.length !== 1 && reply.length !== 8) || !reply.every(Buffer.isBuffer) || reply[0].length > 16) {
    throw new Error("Invalid outcome snapshot reply");
  }
  const [time, ...row] = reply as Buffer[];
  const now = readAuthorityTime(time);
  if (!row.length) return { now, fields: null };
  const used = outcomeFields.reduce((total, name, i) => total + name.length + (i === 5 ? outcomeLimits[5] : row[i].length),
    Buffer.byteLength(root));
  if (row.some((field, i) => !field.length || field.length > outcomeLimits[i]) || quota > OUTCOME_ROOT_LIMIT ||
      used > quota - RECOVERY_RESERVE || !row[0].equals(Buffer.from("4")) ||
      !row[3].equals(Buffer.from("-")) || readAuthorityTime(row[4]) > now || !row[5].equals(Buffer.from(String(used))))
    throw new Error("Invalid outcome snapshot fields");
  return { now, fields: row as [...BaseFields, Buffer] };
}

const outcomeSource = loadOutcome + controlProof + coverageProof + `
local function outcomeSource(control, trim)
  if not controlMatches(KEYS[3], control) then return nil end
  local source = cjson.decode(control)
  if (source.version ~= 2 and source.version ~= 3) or source.stream ~= KEYS[2] or sourceLeaseCeiling(source) == 0 then return nil end
  if source.version == 3 and (trim or cjson.decode(redis.call('HMGET', KEYS[1], 'state')[1]).maintenance or not rootRetentionMatches(KEYS[2], source, cjson.decode(redis.call('HMGET', KEYS[1], 'ledger')[1]))) then return nil end
  if trim and source.lifecycle ~= 'retired' then return nil end
  local rows, pending, disposed = sourceCoverage(KEYS[2], source)
  if trim then
    if rows then
      if trim.phase ~= 'intent' or #rows ~= trim.before or #pending ~= 0 or disposed ~= #rows then return nil end
    else
      rows, pending, disposed = sourceCoverage(KEYS[2], source, trim.count, trim.lastRemoved)
      if not rows or #rows ~= trim.before - trim.count or #pending ~= 0 or disposed ~= #rows or
        not rows[1] or rows[1][1] ~= trim.boundary then return nil end
      return source, rows, pending, disposed, trim.count
    end
  end
  if not rows then return nil end
  return source, rows, pending, disposed, 0
end
`;

export const readOutcomeSourceScript = outcomeSource + `
local now = clock()
if now < 1 or now > 9007199254740991 then return false end
local root = loadOutcome(now)
if not root then return false end
local state = cjson.decode(root[3])
local source, rows, pending, disposed, removed = outcomeSource(ARGV[2], state.trim)
if not source then return false end
if #ARGV > 2 then
  if not state.trim or #ARGV ~= 2 + removed + #rows then return false end
  local ledger = cjson.decode(root[7])
  local prefix, records = ledger.entries, ledger.records
  if not prefix or not records or #prefix + #records ~= removed + #rows then return false end
  for i, row in ipairs(rows) do
    local position = removed + i
    local record = prefix[position] or records[position - #prefix]
    if not record or row[1] ~= record.entry or orderedRaw(row[2]) ~= ARGV[2+position] then return false end
  end
end
local first = rows[disposed+1]
return {string.format('%.0f', now), first and first[1] or '', first and orderedRaw(first[2]) or '', tostring(#pending), tostring(#rows)}
`;

const structuralComparison = `local function same(a, b)
  if type(a) ~= 'table' or type(b) ~= 'table' then return a == b end
  for k, v in pairs(a) do if not same(v, b[k]) then return false end end
  for k in pairs(b) do if a[k] == nil then return false end end
  return true
end
local function increment(s)
  for i = #s, 1, -1 do
    local c = string.byte(s, i)
    if c < 57 then return s:sub(1, i-1) .. string.char(c+1) .. string.rep('0', #s-i) end
  end
  if #s < 32 then return '1' .. string.rep('0', #s) end
end
`;

export type OutcomeOperation = "admit" | "commit" | "commitClosed" | "reaffirmClosed" | "reaffirm" | "ack" | "confirmReceipt" | "orphan" | "block" |
  "confirmBlockedOutcome" | "confirmOrphanOutcome" | "confirmHistory" | "publish" | "clean" | "compact" | "trimIntent" | "trim";

/** The exact prior root binds the scope, predecessor and revision validated by the authority. */
export const changeOutcomeScript = outcomeSource + structuralComparison + `
if #ARGV < 20 or #ARGV > 20 + ${MAX_ROWS} or (#KEYS ~= 3 and #KEYS ~= 4) then return false end
local started = clock()
local prior = loadOutcome(started)
if prior == false then return false end
if not prior then return 'conflict' end
for i = 1, #names do if prior[i] ~= ARGV[i+1] then return 'conflict' end end
local op, control, entry, raw, consumer, expectedOwner = ARGV[9], ARGV[10], ARGV[11], ARGV[12], ARGV[13], ARGV[14]
local state, wire = cjson.decode(prior[3]), cjson.decode(prior[7])
local nextState, nextWire = cjson.decode(ARGV[15]), cjson.decode(ARGV[16])
if state.trim and op ~= 'trim' and (op ~= 'trimIntent' or state.trim.phase ~= 'intent') then return 'conflict' end
local source, rows, pending, disposed, removed = outcomeSource(control, state.trim)
if not source then return 'conflict' end
-- Once sealed, no recovery action may change the terminal row/disposition evidence.
if source.lifecycle == 'retired' and (op == 'admit' or op == 'commit' or op == 'commitClosed' or op == 'reaffirmClosed' or op == 'reaffirm' or op == 'ack' or
   op == 'confirmReceipt' or op == 'orphan' or op == 'block' or op == 'confirmBlockedOutcome' or op == 'confirmOrphanOutcome') then
  return 'conflict'
end
disposed = disposed + removed
local prefix, records = wire.entries or {}, wire.records or wire
local nextPrefix, nextRecords = nextWire.entries or {}, nextWire.records or nextWire
if source.version == 3 then
  if not rootRetentionMatches(KEYS[2], source, nextWire) then return 'conflict' end
  if (wire.anchor and not nextWire.anchor) or (nextWire.anchor and not wire.anchor) or
    (wire.anchor and (wire.anchor.sequence ~= nextWire.anchor.sequence or wire.anchor.count ~= nextWire.anchor.count or
      wire.anchor.digest ~= nextWire.anchor.digest or wire.anchor.source ~= nextWire.anchor.source or
      wire.anchor.lastRemoved ~= nextWire.anchor.lastRemoved or wire.anchor.fence ~= nextWire.anchor.fence or
      wire.anchor.owner ~= nextWire.anchor.owner or wire.anchor.at ~= nextWire.anchor.at or
      wire.anchor.checkpoint.state.digest ~= nextWire.anchor.checkpoint.state.digest or
      wire.anchor.checkpoint.state.base64 ~= nextWire.anchor.checkpoint.state.base64 or
      wire.anchor.checkpoint.appliedThrough ~= nextWire.anchor.checkpoint.appliedThrough or
      wire.anchor.checkpoint.stateRevision ~= nextWire.anchor.checkpoint.stateRevision or
      wire.anchor.checkpoint.variableRevision ~= nextWire.anchor.checkpoint.variableRevision)) then return 'conflict' end
elseif wire.anchor or nextWire.anchor then return 'conflict' end
local current = records[#records]
local next = nextRecords[#nextRecords]
if #records > ${OUTCOME_RECORD_LIMIT} or #nextRecords > ${OUTCOME_RECORD_LIMIT} or (not next and op ~= 'orphan') or
   #prefix + #records > ${MAX_ROWS} or #nextPrefix + #nextRecords > ${MAX_ROWS} then return false end
local publishedIndex = tonumber(ARGV[20])
local action = publishedIndex and records[publishedIndex]
local retention = op == 'compact' or op == 'trimIntent' or op == 'trim'
local reporting = op == 'confirmHistory' or op == 'publish' or op == 'clean' or retention
for i, compacted in ipairs(prefix) do
  local candidate = nextPrefix[i]
  local physical = rows[i-removed]
  if (i > removed and (not physical or physical[1] ~= compacted.entry or orderedRaw(physical[2]) ~= ARGV[20+i])) or not candidate or
    candidate.entry ~= compacted.entry or candidate.raw ~= compacted.raw or candidate.fence ~= compacted.fence or
    candidate.at ~= compacted.at or candidate.owner ~= compacted.owner or candidate.publication ~= compacted.publication or
    candidate.witness ~= compacted.witness then return 'conflict' end
end
if op ~= 'compact' and (#prefix ~= #nextPrefix or (#prefix > 0 and
   (nextWire.checkpoint.appliedThrough ~= wire.checkpoint.appliedThrough or
    nextWire.checkpoint.state.base64 ~= wire.checkpoint.state.base64 or
    nextWire.checkpoint.state.digest ~= wire.checkpoint.state.digest))) then return 'conflict' end
local disposedCount = #prefix
for i, record in ipairs(records) do
  local position = #prefix + i
  local physical = rows[position-removed]
  if record.ack ~= cjson.null then
    if position ~= disposedCount + 1 or not physical or physical[1] ~= record.entry or orderedRaw(physical[2]) ~= ARGV[20+position] then
      return 'conflict'
    end
    disposedCount = position
  end
  if reporting then
    if record.status ~= 'committed' or record.ack == cjson.null or state.block ~= cjson.null or
       (retention and (type(record.completion.full) ~= 'string' or record.completion.full ~= record.publication)) or
       (publishedIndex and i < publishedIndex and record.publication == cjson.null) then return 'conflict' end
  end
end
local first = rows[disposedCount+1-removed]
local firstMatches = first and first[1] == entry and orderedRaw(first[2]) == raw
local owner = state.owner
local deadline, observed, margin = tonumber(ARGV[17]), tonumber(ARGV[18]), tonumber(ARGV[19])
if not deadline or not observed or not margin or margin < 0 then return false end
if not positive(nextState.revision, 32) or not positive(state.revision, 32) or #nextState.revision < #state.revision or
   (#nextState.revision == #state.revision and nextState.revision <= state.revision) then return false end
if op ~= 'admit' and op ~= 'orphan' and (not owner or not nextState.owner or nextState.owner.id ~= owner.id or
    nextState.owner.fence ~= owner.fence or nextState.owner.expiresAtMs ~= owner.expiresAtMs or
    (op ~= 'compact' and #records ~= #nextRecords) or (op ~= 'commit' and op ~= 'commitClosed' and nextState.checkpoint ~= state.checkpoint)) then return false end
if op == 'admit' then
  local ceiling = sourceLeaseCeiling(source)
  local entryMs = tonumber(string.match(entry, '^(%d+)%-'))
  if ceiling == 0 or not entryMs or
      (source.timingProfile ~= nil and type(next.financialNode) ~= 'string') or
      not nextState.owner or type(nextState.owner.expiresAtMs) ~= 'number' or
      nextState.owner.expiresAtMs > math.min(observed + ceiling, source.expiresAtMs, entryMs + source.maxAgeMs) then return 'conflict' end
  if source.lifecycle ~= 'publishing' or not enrolledConsumer(source, consumer) or not firstMatches or #pending ~= 0 or
     disposed ~= disposedCount or (state.block and state.block ~= cjson.null) or (current and current.ack == cjson.null) or
     (owner and owner.id ~= expectedOwner and owner.expiresAtMs > started) or
     #nextRecords ~= #records + 1 or next.entry ~= entry or next.status ~= 'executing' or next.owner ~= expectedOwner or
     nextState.owner.id ~= expectedOwner or nextState.owner.fence ~= nextState.revision or
     next.fence ~= nextState.owner.fence or nextState.checkpoint ~= state.checkpoint then return 'conflict' end
elseif op == 'commit' or op == 'commitClosed' or op == 'reaffirmClosed' then
  if not current or not next or not same(current.journalReservation, next.journalReservation) or
      (current.journalReservation and not next.journalReceipt) or
      (current.journalReceipt and not same(current.journalReceipt, next.journalReceipt)) then return 'conflict' end
  if not owner or not firstMatches or #pending ~= 1 or pending[1][1] ~= entry or pending[1][2] ~= consumer or
     disposed ~= disposedCount or state.block ~= cjson.null or not current or current.status ~= 'executing' or
     current.entry ~= entry or current.owner ~= owner.id or current.fence ~= owner.fence then return 'conflict' end
  local closed = type(current.completion) == 'table' and current.completion.noEffect
  if op == 'commit' then
    if source.lifecycle ~= 'publishing' or owner.id ~= expectedOwner then return 'conflict' end
  elseif not closed or owner.expiresAtMs > started or source.expiresAtMs > started then return 'conflict' end
  if op == 'reaffirmClosed' then
    if ARGV[16] ~= prior[7] or nextState.revision ~= increment(state.revision) then return 'conflict' end
  else
    if next.fence ~= current.fence or next.owner ~= current.owner or next.admittedAt ~= current.admittedAt or
       next.raw ~= current.raw or next.graph ~= current.graph or next.financialNode ~= current.financialNode or
       nextState.checkpoint ~= entry or next.entry ~= entry or next.status ~= 'committed' or next.ack ~= cjson.null then return 'conflict' end
    if closed then
      if not current.financialNode or not same(current.completion, next.completion) or next.ackIntent ~= cjson.null or
          next.publication ~= cjson.null or nextState.revision ~= increment(state.revision) then return 'conflict' end
      for i = 1, #records - 1 do if not same(records[i], nextRecords[i]) then return 'conflict' end end
    elseif next.completion.noEffect or (current.financialNode and (not next.completion.effect or
        next.completion.effect.nodeId ~= current.financialNode)) or (not current.financialNode and next.completion.effect) then
      return 'conflict'
    end
  end
elseif op == 'orphan' then
  if (state.block and state.block ~= cjson.null) or not firstMatches or disposed ~= disposedCount or disposed ~= #prefix + #records or
    #pending ~= 1 or pending[1][1] ~= entry or pending[1][2] ~= consumer or ARGV[16] ~= prior[7] or
    nextState.checkpoint ~= state.checkpoint or nextState.block.reason ~= 'source_gap' or nextState.block.entry ~= entry then return 'conflict' end
elseif op == 'confirmReceipt' then
  if not current or current.entry ~= entry or current.ack == cjson.null or disposed ~= #prefix + #records or disposed ~= disposedCount or
    #pending ~= 0 or ARGV[16] ~= prior[7] then return 'conflict' end
elseif op == 'confirmBlockedOutcome' then
  local block, nextBlock = state.block, nextState.block
  if type(block) ~= 'table' or type(nextBlock) ~= 'table' or block.reason ~= 'ack_unverified' or block.entry ~= entry or
    nextBlock.reason ~= block.reason or nextBlock.entry ~= block.entry or nextBlock.at ~= block.at or
    not current or current.status ~= 'committed' or current.entry ~= entry or current.ack ~= cjson.null or
    not firstMatches or #pending ~= 0 or disposed ~= disposedCount + 1 or ARGV[16] ~= prior[7] then return 'conflict' end
elseif op == 'confirmOrphanOutcome' then
  local block, nextBlock = state.block, nextState.block
  if type(block) ~= 'table' or type(nextBlock) ~= 'table' or block.reason ~= 'source_gap' or block.entry ~= entry or
    nextBlock.reason ~= block.reason or nextBlock.entry ~= block.entry or nextBlock.at ~= block.at or
    nextBlock.rawDigest ~= block.rawDigest or nextBlock.byteLength ~= block.byteLength or #raw ~= block.byteLength or
    not current or current.status ~= 'committed' or current.ack == cjson.null or
    not firstMatches or #pending ~= 1 or pending[1][1] ~= entry or pending[1][2] ~= consumer or
    disposed ~= disposedCount or disposed ~= #prefix + #records or ARGV[16] ~= prior[7] then return 'conflict' end
elseif op == 'reaffirm' or op == 'ack' or op == 'block' then
  if not current or not next or not same(current.journalReservation, next.journalReservation) or
      not same(current.journalReceipt, next.journalReceipt) then return 'conflict' end
  if not current or current.entry ~= entry or current.ack ~= cjson.null or state.block ~= cjson.null or not firstMatches then return 'conflict' end
  if op == 'reaffirm' or op == 'ack' then
    if disposed ~= disposedCount or #pending ~= 1 or pending[1][1] ~= entry or pending[1][2] ~= consumer or
       current.status ~= 'committed' or next.ackIntent == cjson.null or next.ackIntent.owner ~= expectedOwner then return 'conflict' end
    if op == 'ack' and (current.ackIntent == cjson.null or current.ackIntent.owner ~= expectedOwner or
       next.ack == cjson.null or next.ack.owner ~= expectedOwner) then return 'conflict' end
  else
    local block = nextState.block
    if type(block) ~= 'table' or block.entry ~= entry or ARGV[16] ~= prior[7] then return 'conflict' end
    if current.status == 'executing' then
      if current.completion ~= cjson.null or block.reason ~= 'interrupted_execution' or not owner or owner.expiresAtMs > started or disposed ~= disposedCount or
        #pending ~= 1 or pending[1][1] ~= entry or pending[1][2] ~= consumer then return 'conflict' end
    elseif current.status ~= 'committed' or block.reason ~= 'ack_unverified' or #pending ~= 0 or
      disposed ~= disposedCount + 1 then return 'conflict' end
  end
elseif op == 'compact' then
  if disposed ~= disposedCount or #pending ~= 0 or #records < 2 or #nextRecords ~= 1 or next.entry ~= current.entry or
     #nextPrefix ~= #prefix + #records - 1 then return 'conflict' end
  for i = 1, #records - 1 do
    local record, tombstone = records[i], nextPrefix[#prefix+i]
    if type(record.completion.full) ~= 'string' or record.publication ~= record.completion.full or
       tombstone.entry ~= record.entry or tombstone.raw ~= record.raw or tombstone.fence ~= record.fence or
       tombstone.owner ~= record.ack.owner or tombstone.at ~= record.ack.at or tombstone.publication ~= record.publication or
       (source.version == 3 and (type(tombstone.witness) ~= 'string' or #tombstone.witness ~= 64 or tombstone.witness:find('[^0-9a-f]'))) then return 'conflict' end
  end
  local anchor = records[#records-1]
  if not nextWire.checkpoint or nextWire.checkpoint.appliedThrough ~= anchor.entry or
     nextWire.checkpoint.state.digest ~= anchor.completion.checkpoint.digest or
     nextWire.checkpoint.state.base64 ~= anchor.completion.checkpoint.base64 then return 'conflict' end
elseif op == 'trimIntent' or op == 'trim' then
  local trim = nextState.trim
  if source.lifecycle ~= 'retired' or source.producerFence ~= '1' or source.expiresAtMs ~= 0 or
     not owner or owner.expiresAtMs > started or #prefix == 0 or not trim or ARGV[16] ~= prior[7] or
     #pending ~= 0 or disposed ~= #rows + removed or disposed ~= #prefix + #records or
     trim.count ~= #prefix or trim.before ~= disposed or trim.boundary ~= records[1].entry or
     trim.lastRemoved ~= prefix[#prefix].entry or not entryId(trim.boundary) then return 'conflict' end
  if state.trim and (state.trim.count ~= trim.count or state.trim.before ~= trim.before or
    state.trim.boundary ~= trim.boundary or state.trim.lastRemoved ~= trim.lastRemoved) then return 'conflict' end
  if (op == 'trimIntent' and trim.phase ~= 'intent') or
     (op == 'trim' and (not state.trim or trim.phase ~= 'confirmed' or
       (state.trim.phase == 'confirmed' and removed ~= trim.count))) then return 'conflict' end
elseif reporting then
  if not action or action.entry ~= entry or disposed ~= disposedCount or #pending ~= 0 then return 'conflict' end
  local nextAction = nextRecords[publishedIndex]
  local full = action.completion.full
  if type(full) ~= 'table' or nextAction.entry ~= entry then return 'conflict' end
  if op == 'confirmHistory' and (ARGV[16] ~= prior[7] or
     (action.publication ~= cjson.null and action.publication ~= full.digest)) then return 'conflict' end
  if op ~= 'confirmHistory' and nextAction.publication ~= full.digest then return 'conflict' end
  if op == 'publish' and action.publication ~= cjson.null then return 'conflict' end
  if op == 'clean' and (action.financialNode or action.publication ~= full.digest or nextAction.completion.full ~= full.digest) then return 'conflict' end
else return false end
local now = clock()
if now < started or now < observed or now - observed >= ${OWNERSHIP_SAMPLE_MS} or now + margin >= deadline then return 'rejected' end
if op == 'admit' or op == 'commit' then
  if now + margin >= source.expiresAtMs or aged(entry, now + margin, source.maxAgeMs) or
     now + margin >= nextState.owner.expiresAtMs then return 'rejected' end
end
if op == 'block' or op == 'orphan' then
  if source.expiresAtMs > now or (owner and owner ~= cjson.null and owner.expiresAtMs > now) then return 'rejected' end
end
local row = {prior[1], prior[2], ARGV[15], prior[4], string.format('%.0f', now), '0', ARGV[16]}
local used = outcomeSize(row)
if not used or (op == 'admit' and tonumber(used) + ${OUTCOME_COMPLETION_RESERVE} > quota - ${RECOVERY_RESERVE}) then
  return 'rejected'
end
local write = {'HSET', key, 'state', row[3], 'clockMs', row[5], 'usedBytes', used}
if row[7] ~= prior[7] then
  table.insert(write, 'ledger')
  table.insert(write, row[7])
end
if not redis.acl_check_cmd(unpack(write)) then return false end
local final = clock()
if final < now or final - observed >= ${OWNERSHIP_SAMPLE_MS} or final + margin >= deadline then return 'rejected' end
if (op == 'admit' or op == 'commit') and (final + margin >= source.expiresAtMs or
   final + margin >= nextState.owner.expiresAtMs or aged(entry, final + margin, source.maxAgeMs)) then return 'rejected' end
if op == 'admit' then
  local delivery = redis.call('XREADGROUP', 'GROUP', source.group, consumer, 'COUNT', 1, 'STREAMS', KEYS[2], '>')
  if not delivery or #delivery ~= 1 or #delivery[1][2] ~= 1 or delivery[1][2][1][1] ~= entry or
     orderedRaw(delivery[1][2][1][2]) ~= raw then return false end
elseif op == 'ack' and redis.call('XACK', KEYS[2], source.group, entry) ~= 1 then return false end
if op == 'trim' and removed == 0 then
  local trim = nextState.trim
  if not redis.acl_check_cmd('XTRIM', KEYS[2], 'MINID', '=', trim.boundary) then return false end
  if redis.call('XTRIM', KEYS[2], 'MINID', '=', trim.boundary) ~= trim.count then return false end
  local survivors, waiting, count = sourceCoverage(KEYS[2], source, trim.count, trim.lastRemoved)
  if not survivors or #survivors ~= #records or #waiting ~= 0 or count ~= #records then return false end
  for i, survivor in ipairs(survivors) do
    if survivor[1] ~= records[i].entry or orderedRaw(survivor[2]) ~= ARGV[20+#prefix+i] then return false end
  end
  local afterTrim = clock()
  if afterTrim < final or afterTrim + margin >= deadline then return false end
end
redis.call(unpack(write))
return row[5]
`;
// Active trim is the only transition allowed to change the cumulative anchor.
// The independent journal binds the exact arguments before this script runs.
const activeRetention = loadOutcome + controlProof + coverageProof + `
local function sameValue(a, b)
  if type(a) ~= 'table' or type(b) ~= 'table' then return a == b end
  for k, v in pairs(a) do if not sameValue(v, b[k]) then return false end end
  for k in pairs(b) do if a[k] == nil then return false end end
  return true
end
local function anchorMatches(wire, projection, source)
  if not wire.anchor then return projection.sequence == 0 and projection.removed == 0 and projection.prefixDigest == source.retentionBinding end
  return wire.version == 3 and wire.anchor.sequence == projection.sequence and wire.anchor.count == projection.removed and
    wire.anchor.lastRemoved == projection.lastRemoved and wire.anchor.digest == projection.prefixDigest
end
local function retentionContext(control, oldRaw, maintenanceRaw, nextRaw)
  if #KEYS ~= 4 or not controlMatches(KEYS[3], control) then return nil end
  local source = cjson.decode(control)
  if source.version ~= 3 or source.stream ~= KEYS[2] then return nil end
  local projection, actual = readRetentionProjection(KEYS[2], KEYS[4], source)
  if not projection or (actual ~= oldRaw and actual ~= maintenanceRaw and actual ~= nextRaw) then return nil end
  local old, maintenance, next = cjson.decode(oldRaw), cjson.decode(maintenanceRaw), cjson.decode(nextRaw)
  if old.version ~= 1 or next.version ~= 1 or maintenance.version ~= 1 or old.binding ~= source.retentionBinding or
    next.binding ~= old.binding or maintenance.binding ~= old.binding or old.phase ~= 'ready' or
    maintenance.phase ~= 'maintenance' or next.phase ~= 'ready' or old.operation ~= cjson.null or next.operation ~= cjson.null or
    type(maintenance.operation) ~= 'string' or #maintenance.operation ~= 36 or
    next.sequence ~= old.sequence + 1 or next.removed <= old.removed or next.removed - old.removed >= ${MAX_ROWS} or
    next.maxDeletedEntryId ~= old.maxDeletedEntryId or not retentionIdBefore(old.lastRemoved, next.lastRemoved) then return nil end
  for k, v in pairs(old) do
    if k ~= 'phase' and k ~= 'operation' and not sameValue(v, maintenance[k]) then return nil end
  end
  local rows, pending, disposed = sourceCoverage(KEYS[2], source, nil, nil, old)
  local phase = 'pre'
  if not rows then rows, pending, disposed = sourceCoverage(KEYS[2], source, nil, nil, next); phase = 'post' end
  if not rows or #pending ~= 0 or #rows < 1 then return nil end
  return {source=source, actual=actual, old=old, maintenance=maintenance, next=next, rows=rows, disposed=disposed, phase=phase}
end
`;

export const readActiveRetentionScript = activeRetention + `
if #ARGV ~= 5 then return false end
local now = clock()
if not loadOutcome(now) then return false end
local proof = retentionContext(ARGV[2], ARGV[3], ARGV[4], ARGV[5])
if not proof then return false end
local result = {proof.phase, tostring(proof.disposed)}
for _, row in ipairs(proof.rows) do
  local raw = orderedRaw(row[2])
  if not raw then return false end
  table.insert(result, row[1]); table.insert(result, raw)
end
return result
`;

// ARGV: quota, exact 7 root fields, operation, control, old/frozen/new
// projections, desired state/ledger, deadline/observed, removed batch,
// survivor boundary, physical phase, disposed count, recovery flag, row pairs.
export const changeActiveRetentionScript = activeRetention + `
if #ARGV < 24 or #ARGV > 22 + 2 * ${MAX_ROWS} then return 'conflict' end
local now = clock()
local prior = loadOutcome(now)
if not prior then return 'conflict' end
for i, value in ipairs(prior) do if value ~= ARGV[i+1] then return 'conflict' end end
local op, control, oldRaw, frozenRaw, nextRaw = ARGV[9], ARGV[10], ARGV[11], ARGV[12], ARGV[13]
local proof = retentionContext(control, oldRaw, frozenRaw, nextRaw)
if not proof or proof.phase ~= ARGV[20] or tostring(proof.disposed) ~= ARGV[21] or #ARGV ~= 22 + 2 * #proof.rows then return 'conflict' end
for i, row in ipairs(proof.rows) do
  if row[1] ~= ARGV[21+2*i] or orderedRaw(row[2]) ~= ARGV[22+2*i] then return 'conflict' end
end
local state, wire = cjson.decode(prior[3]), cjson.decode(prior[7])
local desired, candidate = cjson.decode(ARGV[14]), cjson.decode(ARGV[15])
local batch, boundary = tonumber(ARGV[18]), ARGV[19]
local old, next, source = proof.old, proof.next, proof.source
local marker = proof.maintenance.operation
local wasOld, wasNew = anchorMatches(wire, old, source), anchorMatches(wire, next, source)
local prefix, records = wire.entries or {}, wire.records or wire
if not batch or batch ~= next.removed - old.removed or batch < 1 or not state.owner or state.block ~= cjson.null or
  state.trim or #records < 1 or #records > ${OUTCOME_RECORD_LIMIT} or (not wasOld and not wasNew) or
  not sameValue(state.owner, desired.owner) or state.checkpoint ~= desired.checkpoint or desired.block ~= cjson.null or desired.trim then return 'conflict' end
local function matchingMarker(value)
  return type(value) == 'table' and value.operation == marker and value.sequence == next.sequence
end
local function laterRevision()
  return positive(desired.revision, 32) and positive(state.revision, 32) and
    (#desired.revision > #state.revision or (#desired.revision == #state.revision and desired.revision >= state.revision))
end
if not laterRevision() then return 'conflict' end
for _, record in ipairs(records) do
  if record.status ~= 'committed' or record.ack == cjson.null or record.publication == cjson.null or
    type(record.completion.full) ~= 'string' or record.completion.full ~= record.publication then return 'conflict' end
end
if wasOld then
  if #prefix ~= batch or prefix[#prefix].entry ~= next.lastRemoved or records[1].entry ~= boundary then return 'conflict' end
  for _, row in ipairs(prefix) do
    if type(row.witness) ~= 'string' or #row.witness ~= 64 or row.witness:find('[^0-9a-f]') then return 'conflict' end
  end
elseif #prefix ~= 0 or records[1].entry ~= boundary or proof.phase ~= 'post' then return 'conflict' end
local offset = proof.phase == 'pre' and batch or 0
if proof.disposed ~= offset + #records then return 'conflict' end
if proof.phase == 'pre' then
  for i, row in ipairs(prefix) do if proof.rows[i][1] ~= row.entry then return 'conflict' end end
end
for i, record in ipairs(records) do if proof.rows[offset+i][1] ~= record.entry then return 'conflict' end end
if op == 'prepare' then
  if not wasOld or proof.phase ~= 'pre' or proof.actual == nextRaw or
    (state.maintenance and not matchingMarker(state.maintenance)) or not matchingMarker(desired.maintenance) or ARGV[15] ~= prior[7] then return 'conflict' end
elseif op == 'apply' then
  if proof.actual ~= frozenRaw or not matchingMarker(state.maintenance) or not matchingMarker(desired.maintenance) or
    not anchorMatches(candidate, next, source) or candidate.version ~= 3 or #(candidate.entries or {}) ~= 0 or
    not sameValue(candidate.records, records) then return 'conflict' end
  if wasOld then
    local last = prefix[#prefix]
    if not sameValue(candidate.checkpoint, wire.checkpoint) or not sameValue(candidate.anchor.checkpoint, wire.checkpoint) or
      candidate.anchor.fence ~= last.fence or candidate.anchor.owner ~= last.owner or candidate.anchor.at ~= last.at then return 'conflict' end
  elseif ARGV[15] ~= prior[7] then return 'conflict' end
elseif op == 'release' then
  if not wasNew or proof.phase ~= 'post' or proof.actual == oldRaw or
    (state.maintenance and not matchingMarker(state.maintenance)) or desired.maintenance or ARGV[15] ~= prior[7] then return 'conflict' end
else return 'conflict' end
local cutoff, observed = tonumber(ARGV[16]), tonumber(ARGV[17])
local margin = ${FSYNC_MS + CLOCK_TOLERANCE_MS}
local function allowed(t)
  if not cutoff or not observed or t < observed or t + margin >= cutoff then return false end
  if ARGV[22] == 'recovery' then
    return (source.lifecycle == 'retired' or source.expiresAtMs <= t) and state.owner.expiresAtMs <= t
  end
  return ARGV[22] == 'live' and source.lifecycle == 'publishing' and source.gap == cjson.null and t + margin < source.expiresAtMs
end
local final = clock()
if final < now or final <= tonumber(prior[5]) or not allowed(final) then return 'conflict' end
local row = {prior[1], prior[2], ARGV[14], prior[4], string.format('%.0f', final), '0', ARGV[15]}
local size = outcomeSize(row)
local write = {'HSET', KEYS[1], 'state', row[3], 'clockMs', row[5], 'usedBytes', size or '', 'ledger', row[7]}
local projection = op == 'release' and nextRaw or frozenRaw
if not size or not redis.acl_check_cmd(unpack(write)) or not redis.acl_check_cmd('SET', KEYS[4], projection, 'XX') or
   (op == 'apply' and proof.phase == 'pre' and not redis.acl_check_cmd('XTRIM', KEYS[2], 'MINID', '=', boundary)) then return 'conflict' end
local beforeWrite = clock()
if beforeWrite < final or not allowed(beforeWrite) then return 'conflict' end
if op == 'prepare' then
  -- Gate first. A partial script cannot leave append enabled with an intent.
  redis.call('SET', KEYS[4], frozenRaw, 'XX')
elseif op == 'apply' and proof.phase == 'pre' then
  if redis.call('XTRIM', KEYS[2], 'MINID', '=', boundary) ~= batch then return false end
  local survivors, pending, disposed = sourceCoverage(KEYS[2], source, nil, nil, next)
  if not survivors or #pending ~= 0 or disposed ~= proof.disposed - batch or #survivors ~= #proof.rows - batch then return false end
  for i, survivor in ipairs(survivors) do
    local original = proof.rows[batch+i]
    if survivor[1] ~= original[1] or orderedRaw(survivor[2]) ~= orderedRaw(original[2]) then return false end
  end
  local afterTrim = clock()
  if afterTrim < beforeWrite or not allowed(afterTrim) then return false end
end
redis.call(unpack(write))
-- Clear the root intent first; projection stays frozen until this final SET.
if op == 'release' then redis.call('SET', KEYS[4], nextRaw, 'XX') end
return row[5]
`;

export const readConfirmedAdmissionScript = common + streamProof + `
local raw = firstPending(KEYS[2], ARGV[2], ARGV[3], ARGV[4])
if not raw or raw ~= ARGV[5] then return false end
` + readRoot;

export const readConfirmedOrderedAdmissionScript = common + orderedProof + `
local raw = orderedPending(KEYS[2], KEYS[3], ARGV[6], ARGV[2], ARGV[3], ARGV[4])
if not raw or raw ~= ARGV[5] then return false end
` + readRoot;


const transition = `
-- ARGV: quota, sample, nine prior slots, bootstrap, state, marker, owner, new claim ref/bytes, group, consumer, entry and raw.
local now = clock()
if not positive(ARGV[2], 16, '9007199254740991') then return 'uncertain' end
local sample = tonumber(ARGV[2])
if now < sample or now > 9007199254740991 - ${LEASE_MS} then return 'uncertain' end
if now - sample > ${OWNERSHIP_SAMPLE_MS} then return 'rejected' end
local row = loadRoot()
if row == false or (row and now < tonumber(row[5])) then return 'uncertain' end
if op == 'bootstrap' then
  if row then return 'rejected' end
else
  if not row then return 'uncertain' end
  for i = 1, 9 do if (row[i] or '') ~= ARGV[i+2] then return 'conflict' end end
end
local bootstrap, nextBytes, marker, ownerId = ARGV[12], ARGV[13], ARGV[14], ARGV[15]
if #bootstrap > limits[2] or #nextBytes > limits[3] or #marker < 1 or #marker > limits[4] then return 'uncertain' end
${structuralComparison}local nextRecord = cjson.decode(nextBytes)
local next = nextRecord.state
local null = cjson.null
local recovery = false
local clockMs = string.format('%.0f', now)
local nextVersion = op == 'admit' and 2 or (op == 'quarantine' and 3 or (row and tonumber(row[1]) or 1))
if nextRecord.version ~= nextVersion or not positive(next.revision, 32)
  or next.progress.appliedThrough ~= null or next.checkpoint.appliedThrough ~= null then return 'uncertain' end
if nextVersion ~= 2 and (next.progress.admittedOrDisposedThrough ~= null or next.oldestUnresolved ~= null) then
  return 'uncertain'
end
local claimField, eventField
if op == 'admit' or op == 'admissionBlock' then
  local source = next.source.provenance
  if source.streamKey ~= KEYS[2] or source.consumerGroup ~= ARGV[18] then return 'uncertain' end
  local raw, disposition
  if #KEYS == 3 then
    raw, disposition = orderedPending(KEYS[2], KEYS[3], ARGV[22], ARGV[18], ARGV[19], ARGV[20])
    if disposition == 'ineligible' or disposition == 'source_changed' then return 'rejected' end
  else
    raw = firstPending(KEYS[2], ARGV[18], ARGV[19], ARGV[20])
  end
  if not raw or raw ~= ARGV[21] then return 'uncertain' end
end

if op == 'bootstrap' then
  local anchor = cjson.decode(bootstrap)
  if anchor.version ~= 1 or nextRecord.bootstrapEvidenceRef ~= anchor.registrationEvidenceRef
    or not same(anchor.state, next) or next.revision ~= '1' or next.lifecycle ~= 'ready'
    or next.ownership ~= null or next.recoveryBlock ~= null or marker ~= '-' then return 'uncertain' end
else
  if #bootstrap ~= 0 then return 'uncertain' end
  bootstrap = row[2]
  local previous = cjson.decode(row[3])
  local old = previous.state
  if previous.version ~= tonumber(row[1]) or nextRecord.bootstrapEvidenceRef ~= previous.bootstrapEvidenceRef
    or not same(old.source, next.source) or not same(old.checkpoint, next.checkpoint) then return 'uncertain' end
  local hasClaim = row[1] == '2'
  if op ~= 'admit' and (not same(old.progress, next.progress) or not same(old.oldestUnresolved, next.oldestUnresolved)
    or nextRecord.claimDigest ~= previous.claimDigest) then return 'uncertain' end
  local blocked = old.recoveryBlock ~= null
  local firstRecoveryBlock = (op == 'recoverAcquire' or (op == 'acquire' and hasClaim)) and not blocked
  if op ~= 'mark' and op ~= 'admissionBlock' and op ~= 'quarantine' and not firstRecoveryBlock and not same(old.recoveryBlock, next.recoveryBlock) then return 'uncertain' end
  local prior = old.ownership
  local lease = prior ~= null and prior.kind == 'held' and prior.lease or nil
  local held = next.ownership ~= null and next.ownership.kind == 'held' and next.ownership.lease or nil
  if op == 'reaffirm' then
    local attempt, rev, fence, digest = marker:match('^([a-f0-9%-]+):(%d+):(%d+):([a-f0-9]+)$')
    if not lease or lease.ownerId ~= ownerId or lease.expiresAtMs <= now then return 'stale' end
    if not blocked or not attempt or #attempt ~= 36 or rev ~= old.revision or fence ~= lease.fence
      or #digest ~= 64 or marker == row[4] or nextBytes ~= row[3] then return 'rejected' end
    recovery = true
  else
    if next.revision ~= increment(old.revision) or marker ~= row[4] then return 'uncertain' end
    if op == 'acquire' or op == 'recoverAcquire' then
      if lease and lease.expiresAtMs > now then return 'rejected' end
      if firstRecoveryBlock then
        if not lease or lease.expiresAtMs > sample or (old.lifecycle ~= 'running' and old.lifecycle ~= 'draining') then
          return 'rejected'
        end
        local block = next.recoveryBlock
        local reason = hasClaim and 'interrupted_execution' or 'unverified_authority'
        local delivery = hasClaim and old.oldestUnresolved or null
        if type(block) ~= 'table' or block.reason ~= reason or not same(block.blockingDelivery, delivery)
          or block.recordedAtMs ~= sample or type(block.blockId) ~= 'string' or #block.blockId ~= 36 then
          return 'uncertain'
        end
        local a, b, c, d, e = block.blockId:match('^([a-f0-9]+)%-([a-f0-9]+)%-([a-f0-9]+)%-([a-f0-9]+)%-([a-f0-9]+)$')
        if not a or #a ~= 8 or #b ~= 4 or #c ~= 4 or #d ~= 4 or #e ~= 12 then return 'uncertain' end
      end
      local fence = '1'
      if lease then fence = increment(lease.fence)
      elseif prior ~= null then fence = increment(prior.fence) end
      recovery = blocked or firstRecoveryBlock
      local lifecycle = recovery and 'recovery_required' or 'running'
      local status = recovery and 'draining' or 'active'
      if not held or held.ownerId ~= ownerId or held.fence ~= fence or held.status ~= status
        or not same(held.source, old.source) or held.expiresAtMs ~= sample + ${LEASE_MS}
        or next.lifecycle ~= lifecycle then return 'uncertain' end
    else
      if not lease or lease.ownerId ~= ownerId or lease.expiresAtMs <= now then return 'stale' end
      if op == 'renew' or op == 'renewAdmission' then
        local window = ${RENEW_MS}
        if op == 'renewAdmission' and old.lifecycle == 'running' and lease.status == 'active' and not blocked and not hasClaim then
          window = ${ADMISSION_RENEW_MS}
        end
        if lease.expiresAtMs - now > window then return 'rejected' end
        if not held or held.ownerId ~= ownerId or held.fence ~= lease.fence or held.status ~= lease.status
          or not same(held.source, lease.source) or held.expiresAtMs ~= sample + ${LEASE_MS}
          or held.expiresAtMs <= lease.expiresAtMs or next.lifecycle ~= old.lifecycle then return 'uncertain' end
      elseif op == 'drain' then
        local lifecycle
        if old.lifecycle == 'running' and not blocked then lifecycle = 'draining'
        elseif old.lifecycle == 'recovery_required' and blocked then lifecycle = 'recovery_required' end
        if not lifecycle or lease.status ~= 'active' then return 'rejected' end
        if not held or held.ownerId ~= ownerId or held.fence ~= lease.fence or held.status ~= 'draining'
          or not same(held.source, lease.source) or held.expiresAtMs ~= lease.expiresAtMs
          or next.lifecycle ~= lifecycle then return 'uncertain' end
      elseif op == 'release' then
        if hasClaim and not blocked then return 'rejected' end
        if old.lifecycle ~= 'draining' and not (old.lifecycle == 'recovery_required' and lease.status == 'draining') then
          return 'rejected'
        end
        local released = next.ownership
        if released == null or released.kind ~= 'released' or released.fence ~= lease.fence
          or next.lifecycle ~= 'stopped' then return 'uncertain' end
      elseif op == 'admit' then
        if hasClaim or blocked or old.lifecycle ~= 'running' or lease.status ~= 'active'
          or lease.expiresAtMs - now < ${ADMISSION_LEASE_BUDGET_MS} then return 'rejected' end
        local anchor = cjson.decode(bootstrap)
        if anchor.version ~= 1 or anchor.registrationEvidenceRef ~= nextRecord.bootstrapEvidenceRef
          or not same(old.checkpoint, anchor.state.checkpoint) or old.progress.admittedOrDisposedThrough ~= null
          or old.oldestUnresolved ~= null or old.progress.appliedThrough ~= null
          or not same(next.ownership, prior) or next.lifecycle ~= 'running' then
          return 'uncertain'
        end
        local id, event
        claimField, eventField, id, event = claimNames(ARGV[16])
        if not claimField or id ~= ARGV[20] or #ARGV[17] < 1 or #ARGV[17] > ${MAX_CLAIM_BYTES}
          or type(nextRecord.claimDigest) ~= 'string' or #nextRecord.claimDigest ~= 64
          or not nextRecord.claimDigest:match('^[a-f0-9]+$') then return 'uncertain' end
        local claim = cjson.decode(ARGV[17])
        local delivery = {source = old.source, entryId = id}
        if claim.version ~= 1 or not same(claim.input.delivery, delivery) or claim.input.identity.eventId ~= event
          or claim.ownerId ~= ownerId or claim.fence ~= lease.fence or claim.revision ~= next.revision
          or claim.admittedAtMs ~= sample or next.progress.admittedOrDisposedThrough ~= id
          or not same(next.oldestUnresolved, delivery) then return 'uncertain' end
      elseif op == 'mark' or op == 'admissionBlock' or op == 'quarantine' then
        if blocked then return 'rejected' end
        if next.recoveryBlock == null or next.recoveryBlock.recordedAtMs ~= sample
          or next.lifecycle ~= 'recovery_required' or not same(next.ownership, prior) then return 'uncertain' end
        local delivery = next.recoveryBlock.blockingDelivery
        if delivery ~= null and not same(delivery.source, old.source) then return 'uncertain' end
        if op == 'quarantine' then
          local source = publishing(KEYS[3], KEYS[2], ARGV[22])
          if hasClaim or row[1] ~= '1' or not source or source.version ~= 1
            or source.group ~= ARGV[18] or not enrolledConsumer(source, ARGV[19])
            or old.source.provenance.streamKey ~= KEYS[2] or old.source.provenance.consumerGroup ~= source.group
            or next.recoveryBlock.reason ~= 'source_gap' or next.recoveryBlock.quarantine == nil
            or delivery == null or delivery.entryId ~= ARGV[20] then return 'rejected' end
          local rows, pending = sourceCoverage(KEYS[2], source)
          if not rows or #pending == 0 or pending[1][1] ~= ARGV[20] or pending[1][2] ~= ARGV[19]
            or (orderedRaw(rows[1][2]) or '') ~= ARGV[21] then return 'rejected' end
        end
        if op == 'admissionBlock' and (not hasClaim or not same(delivery, old.oldestUnresolved)
          or delivery.entryId ~= ARGV[20] or (next.recoveryBlock.reason ~= 'identity_conflict'
          and next.recoveryBlock.reason ~= 'interrupted_execution')) then return 'uncertain' end
      end
      recovery = blocked or op == 'mark' or op == 'admissionBlock' or op == 'quarantine'
    end
  end
end
if op == 'admit' or op == 'admissionBlock' or op == 'quarantine' then
  -- Recheck expiry and sample freshness after stream proof and record validation.
  local beforeWrite = clock()
  if beforeWrite < now or beforeWrite > 9007199254740991 - ${LEASE_MS} then return 'uncertain' end
  if beforeWrite - sample > ${OWNERSHIP_SAMPLE_MS} then return 'rejected' end
  local remaining = next.ownership.lease.expiresAtMs - beforeWrite
  if remaining <= 0 then return 'stale' end
  if #KEYS == 3 then
    local producer = publishing(KEYS[3], KEYS[2], ARGV[22], beforeWrite)
    if not producer or (op == 'admit' and producer.expiresAtMs - beforeWrite < ${ADMISSION_LEASE_BUDGET_MS}) then
      return 'rejected'
    end
  end
  if op == 'admit' and remaining < ${ADMISSION_LEASE_BUDGET_MS} then return 'rejected' end
  clockMs = string.format('%.0f', beforeWrite)
end
local values = {tostring(nextVersion), bootstrap, nextBytes, marker, clockMs}
local used = #key + limits[6]
for i, field in ipairs(fields) do
  used = used + #field
  if i ~= 6 then used = used + #values[i] end
end
if nextVersion == 2 then
  local ref, claim, index
  if op == 'admit' then
    ref, claim, index = ARGV[16], ARGV[17], claimField
  else
    ref, claim, index = row[7], row[8], row[9]
    claimField, eventField = claimNames(ref)
  end
  used = used + #'claimRef' + #ref + #claimField + #claim + #eventField + #index
end
if used > quota then
  if recovery then return 'uncertain' end
  return 'rejected'
end
if not recovery and used > quota - ${RECOVERY_RESERVE} then return 'rejected' end
if op == 'acquire' and #KEYS == 3 and not publishing(KEYS[3], KEYS[2], ARGV[18]) then return 'rejected' end
local result = {'changed', clockMs}
if op == 'bootstrap' then
  redis.call('HSET', key, 'schema', '1', 'bootstrap', bootstrap, 'state', nextBytes,
    'reaffirm', marker, 'clockMs', clockMs, 'usedBytes', tostring(used))
elseif op == 'admit' then
  redis.call('HSET', key, 'schema', '2', 'state', nextBytes, 'clockMs', clockMs, 'usedBytes', tostring(used),
    'claimRef', ARGV[16], claimField, ARGV[17], eventField, claimField)
elseif op == 'quarantine' then
  redis.call('HSET', key, 'schema', '3', 'state', nextBytes, 'clockMs', clockMs, 'usedBytes', tostring(used))
elseif op == 'reaffirm' then
  redis.call('HSET', key, 'reaffirm', marker, 'clockMs', clockMs, 'usedBytes', tostring(used))
else
  redis.call('HSET', key, 'state', nextBytes, 'clockMs', clockMs, 'usedBytes', tostring(used))
end
return result
`;

export type OwnershipOperation = "bootstrap" | "acquire" | "recoverAcquire" | "renew" | "renewAdmission" | "drain" | "release" | "mark" | "reaffirm" | "admit" | "admissionBlock" | "quarantine" | "acquireOrdered" | "recoverAcquireOrdered";

export const ownershipScripts: Readonly<Record<OwnershipOperation, string>> = {
  bootstrap: "local op = 'bootstrap'\n" + common + transition,
  acquireOrdered: "local op = 'acquire'\n" + common + orderedProof + `
    local source = publishing(KEYS[3], KEYS[2], ARGV[18])
    if not source or source.version ~= 1 or not sourceCoverage(KEYS[2], source) then return 'rejected' end
  ` + transition,
  recoverAcquireOrdered: "local op = 'recoverAcquire'\n" + common + controlProof + `
    if not controlMatches(KEYS[3], ARGV[18]) then return 'rejected' end
  ` + transition,
  acquire: "local op = 'acquire'\n" + common + transition,
  recoverAcquire: "local op = 'recoverAcquire'\n" + common + transition,
  renew: "local op = 'renew'\n" + common + transition,
  renewAdmission: "local op = 'renewAdmission'\n" + common + transition,
  drain: "local op = 'drain'\n" + common + transition,
  release: "local op = 'release'\n" + common + transition,
  quarantine: "local op = 'quarantine'\n" + common + orderedProof + transition,
  mark: "local op = 'mark'\n" + common + transition,
  reaffirm: "local op = 'reaffirm'\n" + common + transition,
  admit: "local op = 'admit'\n" + common + streamProof + orderedProof + transition,
  admissionBlock: "local op = 'admissionBlock'\n" + common + streamProof + orderedProof + transition,
};

export function readAuthorityTime(bytes: Buffer): number {
  const text = bytes.toString("ascii");
  if (!/^[1-9]\d{0,15}$/.test(text) || !bytes.equals(Buffer.from(text)) || !Number.isSafeInteger(Number(text))) {
    throw new Error("Invalid ownership authority time");
  }
  return Number(text);
}

export function decodeOwnershipSnapshot(reply: unknown): OwnershipSnapshot {
  if (!Array.isArray(reply) || (reply.length !== 1 && reply.length !== 7 && reply.length !== 10) ||
      !reply.every((field) => Buffer.isBuffer(field)) || reply[0].length > 16) {
    throw new Error("Invalid ownership snapshot reply");
  }
  const now = readAuthorityTime(reply[0]);
  const row = reply.slice(1) as Buffer[];
  if (!row.length) return { now, fields: null };
  const version = row.length === 9 ? "2" : row[0].equals(Buffer.from("3")) ? "3" : "1";
  const names = row.length === 9 ? claimIndex(row[6]) : null;
  if (row.slice(0, 6).some((field, i) => !field.length || field.length > limits[i]) ||
      !row[0].equals(Buffer.from(version)) || readAuthorityTime(row[4]) > now
      || (version === "2" && (!names || !row[8].equals(Buffer.from(names.claimField)) || !row[7].length
        || row[7].length > MAX_CLAIM_BYTES))) {
    throw new Error("Invalid ownership snapshot fields");
  }
  return { now, fields: row as Fields };
}

const financialRoot = (keyIndex = "#KEYS", native = false) => `
local financial = KEYS[${keyIndex}]
local financialQuota, anchor = tonumber(ARGV[2]), ARGV[3]
local financialSchema = ARGV[#ARGV]
local financialFields = {'schema', 'anchor', 'state', 'revision', 'clockMs', 'usedBytes'}
local function digest(value)
  return type(value) == 'string' and #value == 64 and not value:find('[^a-f0-9]')
end
local function usedBytes(stateLength, revisionLength, timeLength)
  -- Reserve six decimal digits for the usedBytes value itself.
  local used = #financial + 6 + 1 + 64 + stateLength + revisionLength + ((financialSchema == '4' or financialSchema == '5' or financialSchema == '6' or financialSchema == '7') and 16 or timeLength)
  for _, field in ipairs(financialFields) do used = used + #field end
  return used
end
local function preparedAbortView(view)
  return view and view.released and view.completion and digest(view.completion.abortWitness) and
    view.terminal ~= cjson.null and view.terminal.status == 'not_submitted' and view.block == cjson.null and
    view.nativeOrderId == cjson.null and #view.remaining == 0 and #view.fills == 0
end
local function hasRecoveryCapacity(state, action)
  local slots = {}
  if not preparedAbortView(state.recovery.orders[action]) then slots[action] = true end
  for id, view in pairs(state.recovery.orders) do if not preparedAbortView(view) then slots[id] = true end end
  for id, item in pairs(state.actions) do if item.attempt ~= cjson.null then slots[id] = true end end
  local count = 0
  for _ in pairs(slots) do count = count + 1 end
  return count <= ${MAX_SETTLED_ORDERS}
end
local function loadFinancial()
  if not financialQuota or financialQuota < 1 or financialQuota > ${FINANCIAL_LIMIT} or not digest(anchor)
      or ${native ? "(financialSchema ~= '3' and financialSchema ~= '4' and financialSchema ~= '5' and financialSchema ~= '6' and financialSchema ~= '7')" : "(financialSchema ~= '1' and financialSchema ~= '2')"} then return false end
  local kind = redis.call('TYPE', financial).ok
  if kind == 'none' then return nil end
  if kind ~= 'hash' or redis.call('PTTL', financial) ~= -1 or redis.call('HLEN', financial) ~= 6 then return false end
  local widths = {1, 64, financialQuota, 32, 16, 6}
  local lengths = {}
  for i, field in ipairs(financialFields) do
    lengths[i] = redis.call('HSTRLEN', financial, field)
    if lengths[i] < 1 or lengths[i] > widths[i] then return false end
  end
  local used = usedBytes(lengths[3], lengths[4], lengths[5])
  if used > financialQuota then return false end
  local expiry = redis.call('HPTTL', financial, 'FIELDS', #financialFields, unpack(financialFields))
  if #expiry ~= #financialFields then return false end
  for _, value in ipairs(expiry) do if value ~= -1 then return false end end
  local row = redis.call('HMGET', financial, unpack(financialFields))
  if row[1] ~= financialSchema or row[2] ~= anchor or not positive(row[4], 32) or
      not positive(row[5], 16, '9007199254740991') or row[6] ~= tostring(used) then return false end
  return row
end
local financialRow = loadFinancial()
local now = clock()
if financialRow == false or now < 1 or now > 9007199254740991 or
    (financialRow and now < tonumber(financialRow[5])) then return false end
`;

export const readFinancialScript = common + financialRoot() + `
if #KEYS ~= 1 or #ARGV ~= 4 then return false end
local time = string.format('%.0f', now)
if not financialRow then return {time} end
return {time, unpack(financialRow)}
`;

// Native orders share the financial root. The ordinary gate and its exact PEL
// entry replace the isolated producer proof, on this same Redis server and DB.
export const nativeFinancialOrderScript = common + structuralComparison + financialRoot("1", true) + `
local function resourceUnits(value)
  if type(value) ~= 'string' then return nil end
  local whole, fraction = value:match('^(%d+)%.(%d+)$')
  if not whole then whole, fraction = value:match('^(%d+)$'), '' end
  if not whole or #whole > 30 or #fraction > 18 then return nil end
  return string.rep('0', 31 - #whole) .. whole .. fraction .. string.rep('0', 18 - #fraction)
end
local function entryAtMost(left, right)
  if type(left) ~= 'string' or type(right) ~= 'string' or not entryId(left) or not entryId(right) then return false end
  local ltime, lseq = left:match('^(%d+)%-(%d+)$')
  local rtime, rseq = right:match('^(%d+)%-(%d+)$')
  if ltime ~= rtime then return #ltime < #rtime or (#ltime == #rtime and ltime < rtime) end
  return #lseq < #rseq or (#lseq == #rseq and lseq <= rseq)
end
local op, expected, before, after, action = ARGV[4], ARGV[5], ARGV[6], ARGV[7], ARGV[8]
local server = string.match(redis.call('INFO','server'), 'run_id:(%w+)')
if #ARGV ~= 24 or not server or server ~= ARGV[9] or (#KEYS ~= 4 and #KEYS ~= 6) then return false end
local keyCount = #KEYS - 3
local buckets = {'records', 'indexes', 'fences'}
local archiveKeys = {records = KEYS[keyCount + 1], indexes = KEYS[keyCount + 2], fences = KEYS[keyCount + 3]}
local state = financialRow and cjson.decode(financialRow[3])
local manifest = state and state.archive
if (financialSchema == '3' and manifest) or (financialSchema ~= '3' and state and not manifest) then return false end
for _, bucket in ipairs(buckets) do
  local key = archiveKeys[bucket]
  local kind = redis.call('TYPE', key).ok
  if manifest then
    if kind ~= 'hash' or type(manifest[bucket]) ~= 'number' or manifest[bucket] < 0 or
      redis.call('HLEN', key) ~= manifest[bucket] + 1 or redis.call('PTTL', key) ~= -1 or
      redis.call('HGET', key, '@anchor') ~= anchor or redis.call('HPTTL', key, 'FIELDS', 1, '@anchor')[1] ~= -1 then return 'archive_integrity' end
  elseif kind ~= 'none' then return 'archive_integrity' end
end
local function knownRejection(item)
  return (financialSchema == '6' or financialSchema == '7') and item.phase == 'settled' and item.attempt and not item.target and not item.observation and
    not item.intent.reservation and item.intent.operation == 'submit' and item.body and
    ((item.body.broker == 'binance' and (item.rejection == 'BINANCE_INVALID_MESSAGE' or item.rejection == 'BINANCE_NEW_ORDER_REJECTED')) or
     (item.body.broker == 'dhan' and (item.rejection == 'DHAN_INPUT_EXCEPTION' or item.rejection == 'DHAN_ORDER_ERROR')))
end
local function credentialAction(item)
  local scope, source, credential = item.account, item.source, item.credential
  return scope and scope.kind == 'credential-v1' and scope.accountId == nil and
    ((scope.broker == 'alpaca' and (scope.environment == 'paper' or scope.environment == 'live')) or
      ((financialSchema == '6' or financialSchema == '7') and digest(scope.routeKey) and item.body and item.body.broker == scope.broker and
        ((scope.broker == 'binance' and (scope.environment == 'live' or scope.environment == 'testnet') and
          (scope.market == 'spot' or scope.market == 'futures') and type(scope.instrument) == 'string' and
          #scope.instrument <= 32 and scope.instrument:match('^[A-Z0-9_]+$') and item.body.symbol == scope.instrument and
          item.body.path == (scope.market == 'spot' and '/api/v3/order' or '/fapi/v1/order') and
          item.body.fields.symbol == scope.instrument and item.body.fields.newClientOrderId == item.body.providerClientOrderId) or
         (scope.broker == 'dhan' and scope.environment == 'live' and scope.market == 'orders' and scope.instrument == '' and
          item.body.path == '/orders' and item.body.fields.correlationId == item.body.providerClientOrderId)))) and
    source and type(source.userId) == 'string' and #source.userId == 36 and not source.userId:find('[^0-9a-f%-]') and
    credential and type(credential.id) == 'string' and #credential.id == 36 and not credential.id:find('[^0-9a-f%-]') and
    scope.userId == source.userId and scope.credentialId == credential.id and
    type(credential.updatedAt) == 'string' and #credential.updatedAt > 0 and item.intent.requestVersion == 3
end
local function archivedAction(id)
  return redis.call('HEXISTS', archiveKeys.records, id) == 1 or
    redis.call('HEXISTS', archiveKeys.fences, 'action-conflict:' .. id) == 1
end
local function openCancelTarget(candidate, actions)
  local target = candidate.target and actions[candidate.target.actionId]
  return target and target.phase == 'open' and not target.target and target.observation and
    target.observation.orderId == candidate.target.orderId and target.accountKey == candidate.accountKey and
    target.source.userId == candidate.source.userId and same(target.account, candidate.account) and
    same(target.credential, candidate.credential) and same(target.body, candidate.body) and
    not archivedAction(candidate.target.actionId)
end
local zeroUnits = resourceUnits('0')
local function addUnits(left, right)
  local result, carry = '', 0
  for index = #left, 1, -1 do
    local sum = left:byte(index) + right:byte(index) - 96 + carry
    result = string.char(48 + sum % 10) .. result
    carry = math.floor(sum / 10)
  end
  if carry ~= 0 then return nil end
  return result
end
local function splitAllowed(candidate, actions)
  local split, identity = candidate.split, candidate.intent.action
  if not split then return identity.effectSlot == 0 end
  if financialSchema ~= '7' or type(split) ~= 'table' or not digest(split.firstActionId) or
    type(split.childLimit) ~= 'number' or split.childLimit % 1 ~= 0 or
    split.childLimit < 2 or split.childLimit > ${BINANCE_SPLIT_CHILD_LIMIT} or
    type(identity.effectSlot) ~= 'number' or identity.effectSlot % 1 ~= 0 or
    identity.effectSlot < 0 or identity.effectSlot >= split.childLimit or
    type(identity.invocationPath) ~= 'table' or #identity.invocationPath ~= 1 or
    identity.invocationPath[1].nodeId ~= identity.nodeId or
    type(identity.invocationPath[1].ordinal) ~= 'number' or
    identity.invocationPath[1].ordinal < 0 or identity.invocationPath[1].ordinal > 9007199254740991 or
    identity.invocationPath[1].ordinal % 1 ~= 0 or
    not digest(identity.eventId) or not credentialAction(candidate) or candidate.target or
    candidate.account.broker ~= 'binance' or candidate.account.market ~= 'spot' or
    candidate.intent.operation ~= 'submit' or not same(candidate.body.fields, {
      side = 'SELL', type = 'MARKET', newOrderRespType = 'FULL', symbol = candidate.body.symbol,
      quantity = candidate.body.fields.quantity, newClientOrderId = candidate.body.providerClientOrderId
    }) then return false end
  local target, requested = resourceUnits(split.executableQuantity), resourceUnits(candidate.body.fields.quantity)
  if not target or not requested or requested <= zeroUnits or requested > target then return false end
  local slot = identity.effectSlot
  if (slot == 0) ~= (identity.actionId == split.firstActionId) then return false end
  if slot == 0 then
    local minimum, maximum = resourceUnits(split.initialMinimum), resourceUnits(split.initialMaximum)
    if not minimum or not maximum or requested < minimum or requested > maximum then return false end
  end
  local first = actions[split.firstActionId]
  if slot ~= 0 and (not first or not first.split or first.intent.action.effectSlot ~= 0) then return false end
  local slots, filled = {}, zeroUnits
  for id, item in pairs(actions) do
    if item.split and item.split.firstActionId ~= split.firstActionId and item.account.routeKey == candidate.account.routeKey and
      item.account.instrument == candidate.account.instrument and
      item.phase ~= 'settled' and item.phase ~= 'retired' then return false end
    if id ~= identity.actionId and item.split and item.split.firstActionId == split.firstActionId then
      local previous = item.intent.action
      if previous.effectSlot < 0 or previous.effectSlot >= slot or slots[previous.effectSlot] or
        previous.nodeId ~= identity.nodeId or previous.eventId ~= identity.eventId or
        not same(previous.invocationPath, identity.invocationPath) or
        not same(item.split, split) or not same(item.source, candidate.source) or
        item.accountKey ~= candidate.accountKey or not same(item.account, candidate.account) or
        not same(item.credential, candidate.credential) or item.phase ~= 'settled' or
        not item.observation or item.observation.terminal ~= true or item.observation.status == 'canceled' then return false end
      local quantity = resourceUnits(item.observation.filledQuantity)
      local ordered = resourceUnits(item.body.fields.quantity)
      if not quantity or not ordered or quantity <= zeroUnits or quantity > ordered then return false end
      slots[previous.effectSlot] = true
      filled = addUnits(filled, quantity)
      if not filled or filled >= target then return false end
    end
  end
  for index = 0, slot - 1 do if not slots[index] then return false end end
  local total = addUnits(filled, requested)
  return total and total <= target
end

local function splitReservedSlots(actions, run)
  local reserved, groups = 0, {}
  for id, item in pairs(actions) do
    if item.split and (not run or item.source.runId == run) then
      local parent = item.split.firstActionId
      local first = actions[parent]
      if first and first.split then
        local group = groups[parent] or { remaining = first.split.childLimit, stopped = false }
        group.remaining = group.remaining - 1
        group.stopped = group.stopped or item.phase == 'retired' or item.phase == 'conflict' or
          (item.phase == 'settled' and (item.rejection or (item.observation and
            (item.observation.filledQuantity == '0' or item.observation.status == 'canceled'))))
        groups[parent] = group
      end
    end
  end
  for _, group in pairs(groups) do
    if not group.stopped then reserved = reserved + math.max(0, group.remaining) end
  end
  return reserved
end

local writes, initializeArchive = {}, false
if op == 'broker_cutover' or op == 'split_cutover' then
  if financialSchema ~= (op == 'broker_cutover' and '5' or '6') or keyCount ~= 1 or not state or financialRow[4] ~= expected or
    financialRow[3] ~= before or ARGV[22] ~= '' or ARGV[23] ~= '' then return false end
  local nextState = cjson.decode(after)
  if nextState.revision ~= increment(expected) then return false end
  nextState.revision = expected
  if not same(state, nextState) then return false end
  financialSchema = op == 'broker_cutover' and '6' or '7'
elseif op == 'credential_cutover' then
  if financialSchema ~= '4' or keyCount ~= 1 or not state or financialRow[4] ~= expected or
    financialRow[3] ~= before or ARGV[22] ~= '' or ARGV[23] ~= '' then return false end
  local nextState = cjson.decode(after)
  if nextState.revision ~= increment(expected) then return false end
  nextState.revision = expected
  if not same(state, nextState) then return false end
  for _, item in pairs(state.actions) do
    if not item.account or item.account.kind or not item.account.accountId or item.intent.requestVersion == 3 or
      (item.phase ~= 'retired' and item.phase ~= 'settled') or
      (item.phase == 'settled' and item.intent.reservation and #item.intent.reservation.debits > 0 and
        (not item.observation or item.observation.filledQuantity ~= '0')) then return false end
  end
  financialSchema = '5'
elseif op == 'migrate' or op == 'archive' or op == 'archive_conflict' then
  if keyCount ~= 1 or not state or financialRow[4] ~= expected or financialRow[3] ~= before or not digest(ARGV[22]) then return false end
  local nextState = cjson.decode(after)
  local nextManifest = nextState.archive
  if nextState.revision ~= increment(expected) or not nextManifest or nextManifest.commitment ~= ARGV[22] or nextState.acknowledged then return false end
  local baseline = manifest or {records = 0, indexes = 0, fences = 0, bytes = 0}
  local batch = cjson.decode(ARGV[23])
  if type(batch) ~= 'table' or #ARGV[23] > 524288 then return false end
  local expectedWrites, delivery = {}, {}
  local function expect(bucket, field, previous, value)
    local name = bucket .. '/' .. field
    if expectedWrites[name] then return false end
    expectedWrites[name] = {previous or cjson.null, value}
    return true
  end
  if op == 'migrate' then
    if financialSchema ~= '3' or keyCount ~= 1 or not same(state.actions, nextState.actions) then return false end
    for scope, entry in pairs(state.acknowledged or {}) do
      if not digest(scope) or not entryId(entry) or not expect('fences', scope, nil, entry) then return false end
    end
    initializeArchive = true
  elseif op == 'archive' then
    if financialSchema == '3' or type(batch.retired) ~= 'table' or #batch.retired < 1 or #batch.retired > 16 then return false end
    local removed = {}
    for _, row in ipairs(batch.retired) do
      local id, raw = row[1], row[2]
      local item = state.actions[id]
      if not digest(id) or not item or removed[id] or nextState.actions[id] or type(raw) ~= 'string' or #raw > 32768 then return false end
      local record = cjson.decode(raw)
      local proof = record.settlement
      if item.split and item.split.firstActionId ~= id and state.actions[item.split.firstActionId] then return false end
      if record.version ~= 1 or not digest(record.digest) or not same(record.action, item) or
        item.intent.action.actionId ~= id or item.intent.reservation or not item.attempt or
        not ((item.intent.requestVersion == 2 and item.account.accountId and not item.account.kind) or
          ((financialSchema == '5' or financialSchema == '6' or financialSchema == '7') and credentialAction(item))) or
        item.phase ~= 'settled' or (not knownRejection(item) and (not item.observation or item.observation.terminal ~= true)) or
        not proof or proof.version ~= 1 or proof.state ~= 'confirmed' or not same(proof.source, item.source) or
        proof.mode ~= (item.source.reservation == '' and 'reference' or 'journal') or
        not digest(proof.digest) or type(proof.receipt) ~= 'string' then return false end
      local receipt = cjson.decode(proof.receipt)
      if proof.mode == 'journal' then
        local reservation = cjson.decode(item.source.reservation)
        if receipt.run ~= item.source.runId or receipt.event ~= reservation.event or receipt.binding ~= reservation.binding or
          receipt.sequence ~= reservation.sequence or not digest(receipt.hash) then return false end
      elseif receipt.marker ~= item.source.runId .. ':' .. item.source.entry or
        (receipt.status ~= 'success' and receipt.status ~= 'failed') or type(receipt.digest) ~= 'string' or
        #receipt.digest ~= 40 or receipt.digest:find('[^a-f0-9]') then return false end
      if not expect('records', id, nil, raw) then return false end
      local source = item.source
      if not item.target then
        local clientId = item.body.client_order_id or item.body.providerClientOrderId or (item.observation and item.observation.providerClientOrderId)
        if type(clientId) ~= 'string' or not digest(item.accountKey) or
          not expect('indexes', 'client:' .. source.userId .. ':' .. item.accountKey .. ':' .. clientId, nil, id) then return false end
        if not knownRejection(item) then
          local orderId = item.observation.orderId
          if type(orderId) ~= 'string' then return false end
          local ownerIndex = item.account.broker == 'alpaca' and ('owner:' .. source.userId .. ':' .. source.workflowId .. ':' .. orderId)
            or ('owner-client:' .. source.userId .. ':' .. source.workflowId .. ':' .. item.account.broker .. ':' .. clientId)
          if not expect('indexes', 'order:' .. source.userId .. ':' .. item.accountKey .. ':' .. orderId, nil, id) or
            not expect('indexes', ownerIndex, nil, id) then return false end
        end
      elseif state.actions[item.target.actionId] and state.actions[item.target.actionId].phase ~= 'settled' then return false end
      local field = 'delivery:' .. source.userId .. ':' .. source.workflowId .. ':' .. source.activationId .. ':' .. source.runId
      local ids = delivery[field] or {}
      ids[#ids + 1] = id
      delivery[field] = ids
      removed[id] = true
    end
    for id, item in pairs(state.actions) do
      if item.target and removed[item.target.actionId] and item.phase ~= 'settled' and item.phase ~= 'retired' then return false end
      if not removed[id] and not same(item, nextState.actions[id]) then return false end
    end
    for id in pairs(nextState.actions) do if not state.actions[id] then return false end end
    for field, ids in pairs(delivery) do
      local previous = redis.call('HGET', archiveKeys.indexes, field)
      local all = previous and cjson.decode(previous) or {}
      for _, id in ipairs(ids) do all[#all + 1] = id end
      if #all > 256 or not expect('indexes', field, previous, cjson.encode(all)) then return false end
    end
  else
    if financialSchema == '3' or not same(state.actions, nextState.actions) or not digest(action) or
      not digest(ARGV[18]) or #batch.writes ~= 2 then return false end
    local original = redis.call('HGET', archiveKeys.records, action)
    local correction = batch.writes[1][4]
    if not original or type(correction) ~= 'string' or #correction > 1024 then return false end
    local record, observation = cjson.decode(original), cjson.decode(correction)
    if record.action.accountKey ~= ARGV[18] or record.action.source.userId ~= ARGV[20] or
      record.action.observation.orderId ~= observation.orderId or
      record.action.observation.providerClientOrderId ~= observation.providerClientOrderId then return false end
    local fenceField = (financialSchema == '5' or financialSchema == '6' or financialSchema == '7') and 'action-conflict:' .. action or 'conflict:' .. ARGV[18]
    local previous = redis.call('HGET', archiveKeys.fences, fenceField)
    if (financialSchema == '5' or financialSchema == '6' or financialSchema == '7') and previous and previous ~= action then return false end
    local correctionField = batch.writes[1][2]
    local prefix = 'conflict:' .. action .. ':'
    if type(correctionField) ~= 'string' or correctionField:sub(1, #prefix) ~= prefix or
      not digest(correctionField:sub(#prefix + 1)) then return false end
    local saved = redis.call('HGET', archiveKeys.indexes, correctionField)
    if saved and ((financialSchema ~= '5' and financialSchema ~= '6' and financialSchema ~= '7') or saved ~= correction) then return false end
    if not expect('indexes', correctionField, saved, correction) or
      not expect('fences', fenceField, previous, action) then return false end
  end
  local counts = {records = baseline.records, indexes = baseline.indexes, fences = baseline.fences}
  local bytes = baseline.bytes
  for _, write in ipairs(batch.writes) do
    local bucket, field, previous, value = unpack(write)
    if not archiveKeys[bucket] or type(field) ~= 'string' or type(value) ~= 'string' or field == '@anchor' then return false end
    local key = archiveKeys[bucket]
    local name = bucket .. '/' .. field
    if not same(expectedWrites[name], {previous, value}) then return false end
    expectedWrites[name] = nil
    local stored = redis.call('HGET', key, field)
    if previous == cjson.null then
      if stored then return false end
      counts[bucket] = counts[bucket] + 1
      bytes = bytes + #field
    elseif stored ~= previous or redis.call('HPTTL', key, 'FIELDS', 1, field)[1] ~= -1 then return false end
    bytes = bytes + #value - (stored and #stored or 0)
    writes[#writes + 1] = {key, field, value}
  end
  if next(expectedWrites) or nextManifest.records ~= counts.records or nextManifest.indexes ~= counts.indexes or
    nextManifest.fences ~= counts.fences or nextManifest.bytes ~= bytes then return false end
  if op == 'migrate' then financialSchema = '4' end
elseif op == 'initialize' and financialSchema == '5' then
  initializeArchive = true
end
if op == 'read' then
  if not financialRow then return {'0', ''} end
  return {financialRow[4], financialRow[3]}
end
if op == 'reaffirm' then
  if keyCount ~= 1 or not financialRow or financialRow[4] ~= expected or financialRow[3] ~= before then return false end
  local time = string.format('%.0f', now)
  local size = usedBytes(#before, #expected, #time)
  if size > financialQuota then return false end
  redis.call('HSET', financial, 'clockMs', time, 'usedBytes', tostring(size))
  return 1
end
if op == 'initialize' then
  if keyCount ~= 1 or financialSchema ~= '5' or financialRow or expected ~= '0' or before ~= '' or
    after ~= '${NATIVE_FINANCIAL_INITIAL}' then return false end
elseif op ~= 'migrate' and op ~= 'credential_cutover' and op ~= 'broker_cutover' and op ~= 'split_cutover' and op ~= 'archive' and op ~= 'archive_conflict' then
  if not financialRow or financialRow[4] ~= expected or financialRow[3] ~= before or not digest(action) then return false end
  local owner, graph, run, entry = ARGV[10], ARGV[11], ARGV[16], ARGV[15]
  local retirement = op == 'retire' or op == 'retire_closed'
  if op ~= 'recover' and op ~= 'contradict' and op ~= 'correct_conflict' then
    if keyCount ~= 3 or not entryId(entry) then return false end
    local gate, stream, binding, group, consumer, reservation =
      KEYS[2], KEYS[3], ARGV[12], ARGV[13], ARGV[14], ARGV[17]
    local phase = redis.call('HGET',gate,'phase')
    if (phase ~= 'open' and not ((op == 'observe' or retirement) and phase == 'closed'))
      or (op == 'retire_closed' and (phase ~= 'closed' or redis.call('HEXISTS',gate,'stopOwner') == 0))
      or redis.call('HGET',gate,'server') ~= server or redis.call('HGET',gate,'startupOwner') ~= owner
      or redis.call('HGET',gate,'graph') ~= graph or redis.call('HGET',gate,'readerSource') ~= binding
      or (not retirement and redis.call('HEXISTS',gate,'checkpointUnconfirmed') == 1)
      or (op ~= 'observe' and not retirement and redis.call('HEXISTS',gate,'stopOwner') == 1) then return false end
    if reservation ~= '' then
      if redis.call('HGET',gate,'pending') ~= '1' or redis.call('HGET',gate,'journalReservation') ~= reservation
        or (not retirement and redis.call('HEXISTS',gate,'journalReceipt') == 1) then return false end
    elseif redis.call('HGET',gate,'referenceDelivery') ~= run .. ':' .. entry
      or redis.call('HGET',gate,'run:' .. run) ~= 'pending:' .. entry then return false end
    do
      local pending = redis.call('XPENDING',stream,group,entry,entry,1)
      if #pending ~= 1 or pending[1][1] ~= entry or pending[1][2] ~= consumer or pending[1][4] ~= 1 then return false end
    end
    local source = redis.call('XRANGE',stream,entry,entry,'COUNT',1)
    if #source ~= 1 or source[1][1] ~= entry or not same(source[1][2], cjson.decode(ARGV[19])) then return false end
  elseif keyCount ~= 1 then return false end
  local state = cjson.decode(before)
  local priorAction = state.actions[action]
  if priorAction and priorAction.source.userId ~= ARGV[20] then return false end
  local function sameDelivery(item)
    return item.intent.action.actionId == action and item.source.userId == ARGV[20] and item.source.runId == run and
      item.source.entry == entry and item.source.owner == owner and item.source.server == server and item.source.graph == graph and
      item.source.binding == ARGV[12] and item.source.stream == KEYS[3] and item.source.group == ARGV[13] and
      item.source.consumer == ARGV[14] and item.source.reservation == ARGV[17]
  end
  if op == 'check' then
    if (financialSchema ~= '5' and financialSchema ~= '6' and financialSchema ~= '7') or not priorAction or not credentialAction(priorAction) or priorAction.phase ~= 'attempted' or
      not sameDelivery(priorAction) or not priorAction.attempt or not digest(priorAction.attempt.attemptId) or
      priorAction.attempt.actionId ~= action or priorAction.attempt.fingerprint ~= priorAction.intent.fingerprint or
      priorAction.attempt.owner.ownerId ~= owner or priorAction.attempt.owner.fence ~= expected or
      (priorAction.intent.operation == 'cancel' and not openCancelTarget(priorAction, state.actions)) or
      archivedAction(action) or (priorAction.split and not splitAllowed(priorAction, state.actions)) then return false end
    return 1
  end
  local nextState = cjson.decode(after)
  if nextState.revision ~= increment(expected) then return false end
  do
    if not same(nextState.acknowledged, state.acknowledged) or not same(nextState.archive, state.archive) then return false end
    local candidate = nextState.actions[action]
    if not candidate or not digest(candidate.accountKey) or candidate.accountKey ~= ARGV[18] then return false end
    if op == 'prepare' and ((financialSchema ~= '5' and financialSchema ~= '6' and financialSchema ~= '7') or not credentialAction(candidate)) then return false end
    for id, item in pairs(state.actions) do
      if id ~= action and not same(item, nextState.actions[id]) then return false end
    end
    for id in pairs(nextState.actions) do if id ~= action and state.actions[id] == nil then return false end end
    if op == 'prepare' then
      if priorAction or candidate.phase ~= 'prepared' or not sameDelivery(candidate) or
        ((financialSchema == '7' or candidate.split) and not splitAllowed(candidate, state.actions)) then return false end
      if candidate.split and #after - #before > ${BINANCE_SPLIT_PREPARE_BYTES} then return false end
      local acknowledged = state.acknowledged and state.acknowledged[ARGV[21]]
      if manifest then
        if archivedAction(action) then return false end
        acknowledged = redis.call('HGET', archiveKeys.fences, ARGV[21])
      end
      if not digest(ARGV[21]) or candidate.source.replayScope ~= ARGV[21] or
        (acknowledged and entryAtMost(entry, acknowledged)) or
        candidate.source.allocationPolicy ~= 'broker-managed-v1' or
        candidate.intent.reservation or candidate.balance or not digest(candidate.intent.fingerprint) then return false end
      if candidate.intent.operation == 'cancel' then
        if not openCancelTarget(candidate, state.actions) then return false end
        for _, item in pairs(state.actions) do
          if item.target and item.target.actionId == candidate.target.actionId and item.phase ~= 'retired' and
            item.phase ~= 'settled' then return false end
        end
      elseif (candidate.intent.operation == 'submit' or candidate.intent.operation == 'close') and not candidate.target then
        if candidate.intent.operation == 'submit' then
          local clientId = candidate.body.client_order_id or candidate.body.providerClientOrderId
          local clientLength = candidate.account.broker == 'dhan' and 22 or (candidate.account.broker == 'binance' and 32 or 40)
          if clientId ~= 'cz-' .. action:sub(1, clientLength) or candidate.intent.clientOrderId ~= clientId or
            redis.call('HEXISTS', archiveKeys.indexes,
              'client:' .. candidate.source.userId .. ':' .. candidate.accountKey .. ':' .. clientId) == 1 then return false end
          for _, item in pairs(state.actions) do
            if not item.target and item.accountKey == candidate.accountKey and
              (item.body.client_order_id or item.body.providerClientOrderId or (item.observation and item.observation.providerClientOrderId)) == clientId then return false end
          end
        end
        if candidate.intent.operation == 'close' and (candidate.account.broker ~= 'alpaca' or candidate.body.client_order_id or
          type(candidate.body.symbol) ~= 'string' or #candidate.body.symbol > 32 or
          not candidate.body.symbol:match('^[A-Za-z0-9][A-Za-z0-9%.%-]*$') or
          candidate.body.path ~= '/v2/positions/' .. candidate.body.symbol) then return false end
      else return false end
    elseif op == 'authorize' then
      if (financialSchema ~= '5' and financialSchema ~= '6' and financialSchema ~= '7') or not priorAction or not credentialAction(priorAction) or
        priorAction.phase ~= 'prepared' or candidate.phase ~= 'attempted'
        or not sameDelivery(priorAction) or priorAction.source.allocationPolicy ~= 'broker-managed-v1'
        or not candidate.attempt or not digest(candidate.attempt.attemptId)
        or candidate.attempt.actionId ~= action or candidate.attempt.fingerprint ~= priorAction.intent.fingerprint
        or candidate.attempt.owner.ownerId ~= owner or candidate.attempt.owner.fence ~= nextState.revision
        or (priorAction.intent.operation == 'cancel' and not openCancelTarget(priorAction, state.actions))
        or archivedAction(action) or (priorAction.split and not splitAllowed(priorAction, state.actions)) then return false end
      candidate.phase = 'prepared'
      candidate.attempt = nil
      if not same(candidate, priorAction) then return false end
    elseif retirement then
      if not priorAction or priorAction.phase ~= 'prepared' or priorAction.attempt or priorAction.observation
        or candidate.phase ~= 'retired' or priorAction.source.runId ~= run or priorAction.source.entry ~= entry
        or priorAction.source.owner ~= owner or priorAction.source.server ~= server then return false end
      candidate.phase = 'prepared'
      if not same(candidate, priorAction) then return false end
    elseif op == 'contradict' then
      if not priorAction or (priorAction.phase ~= 'prepared' and priorAction.phase ~= 'retired')
        or priorAction.attempt or priorAction.observation or candidate.phase ~= 'conflict' or not candidate.observation then return false end
      candidate.phase = priorAction.phase
      candidate.observation = nil
      if not same(candidate, priorAction) then return false end
    elseif op == 'correct_conflict' then
      if not priorAction or (priorAction.phase ~= 'open' and priorAction.phase ~= 'settled') or not priorAction.observation or
        candidate.phase ~= 'conflict' or not candidate.correction or
        candidate.correction.orderId ~= priorAction.observation.orderId or
        candidate.correction.providerClientOrderId ~= priorAction.observation.providerClientOrderId then return false end
      candidate.phase = priorAction.phase
      candidate.correction = nil
      if not same(candidate, priorAction) then return false end
    elseif op == 'observe' and candidate.rejection then
      -- Only a single attempted placement may settle without a provider order ID.
      if not priorAction or priorAction.phase ~= 'attempted' or priorAction.observation or priorAction.rejection or
        not knownRejection(candidate) or not sameDelivery(priorAction) or not credentialAction(priorAction) then return false end
      candidate.phase = priorAction.phase
      candidate.rejection = nil
      if not same(candidate, priorAction) then return false end
    elseif op == 'observe' or op == 'recover' then
      if not priorAction or (priorAction.phase ~= 'attempted' and priorAction.phase ~= 'open')
        or (candidate.phase ~= 'open' and candidate.phase ~= 'settled')
        or priorAction.accountKey ~= ARGV[18] or not candidate.observation
        or candidate.observation.terminal ~= (candidate.phase == 'settled') then return false end
      if priorAction.intent.operation == 'close' and not candidate.observation.providerClientOrderId then return false end
      if priorAction.body.providerClientOrderId and candidate.observation.providerClientOrderId ~= priorAction.body.providerClientOrderId then return false end
      if priorAction.split then
        local filled = resourceUnits(candidate.observation.filledQuantity)
        local requested = resourceUnits(priorAction.body.fields.quantity)
        if not filled or not requested or filled > requested then return false end
      end
      local cancelClientId = candidate.observation.cancelClientOrderId
      if cancelClientId and not priorAction.target then
        if priorAction.body.broker ~= 'binance' or priorAction.body.path ~= '/api/v3/order' or
          candidate.observation.status ~= 'canceled' or not candidate.observation.terminal or not priorAction.observation then return false end
        local verified = priorAction.observation.cancelClientOrderId == cancelClientId
        for cancelId, cancel in pairs(state.actions) do
          if cancel.phase == 'attempted' and cancel.target and cancel.target.actionId == action and
            cancel.target.orderId == candidate.observation.orderId and cancel.accountKey == priorAction.accountKey and
            cancelClientId == 'cx-' .. cancelId:sub(1, 32) then verified = true end
        end
        if not verified then return false end
      end
      if priorAction.observation then
        local previous, observed = priorAction.observation, candidate.observation
        local oldFill, newFill = resourceUnits(previous.filledQuantity), resourceUnits(observed.filledQuantity)
        if previous.orderId ~= observed.orderId or previous.providerClientOrderId ~= observed.providerClientOrderId or
          not oldFill or not newFill or newFill < oldFill then return false end
      end
      if priorAction.target then
        local target = state.actions[priorAction.target.actionId]
        if candidate.phase ~= 'settled' or not target or target.phase ~= 'settled' or
          target.accountKey ~= priorAction.accountKey or target.source.userId ~= ARGV[20] or
          candidate.observation.orderId ~= priorAction.target.orderId or not same(candidate.observation, target.observation)
          or candidate.settledDebit then return false end
      elseif candidate.phase == 'settled' and priorAction.intent.reservation and #priorAction.intent.reservation.debits > 0 then
        local settled = resourceUnits(candidate.settledDebit)
        local reserved = resourceUnits(priorAction.intent.reservation.debits[1].quantity)
        local noFill = candidate.observation.filledQuantity == '0'
        if not settled or not reserved or settled > reserved or (settled == resourceUnits('0')) ~= noFill then return false end
      elseif candidate.settledDebit then return false
      end
      candidate.phase = priorAction.phase
      candidate.observation = priorAction.observation
      candidate.settledDebit = priorAction.settledDebit
      if not same(candidate, priorAction) then return false end
    else return false end
  end
end
local revision = op == 'initialize' and '1' or increment(expected)
local time = string.format('%.0f',now)
local size = usedBytes(#after,#revision,#time)
if op == 'prepare' then
  local unresolved, inDelivery, hasSplit = 0, 0, false
  local actions = cjson.decode(after).actions
  for _, item in pairs(actions) do
    if item.phase ~= 'retired' and (item.phase ~= 'settled' or financialSchema == '7') then unresolved = unresolved + 1 end
    if item.source.runId == ARGV[16] then
      inDelivery = inDelivery + 1
      hasSplit = hasSplit or item.split ~= nil
    end
  end
  if financialSchema == '7' then
    size = size + splitReservedSlots(actions) * ${BINANCE_SPLIT_SLOT_BYTES}
    if hasSplit and inDelivery + splitReservedSlots(actions, ARGV[16]) > 256 then return false end
  end
  if size > financialQuota - 4096 - unresolved * 768 then return false end
  size = usedBytes(#after,#revision,#time)
elseif size > financialQuota or (financialSchema == '7' and
    size + splitReservedSlots(cjson.decode(after).actions) * ${BINANCE_SPLIT_SLOT_BYTES} > financialQuota) then return false end
if initializeArchive then
  for _, bucket in ipairs(buckets) do redis.call('HSET', archiveKeys[bucket], '@anchor', anchor) end
end
for _, write in ipairs(writes) do redis.call('HSET', unpack(write)) end
redis.call('HSET',financial,'schema',financialSchema,'anchor',anchor,'state',after,
  'revision',revision,'clockMs',time,'usedBytes',tostring(size))
return 1
`;

const financialOrderTransition = `
if op ~= 'check' and not initializing then
  if not digest(id) or not digest(account) or key ~= activationRoot or #nextBytes < 1 or #nextBytes > financialQuota or
      revision ~= increment(financialRow[4]) or evidenceTime ~= sampleBytes then return false end
  local before, next = cjson.decode(financialRow[3]), cjson.decode(nextBytes)
  local function count(object)
    local n = 0
    for _ in pairs(object) do n = n + 1 end
    return n
  end
  local function others(a, b, except)
    for k, v in pairs(a) do if k ~= except and not same(v, b[k]) then return false end end
    for k in pairs(b) do if k ~= except and a[k] == nil then return false end end
    return true
  end
  if count(next) ~= (financialSchema == '1' and 3 or 4) or not same(before.recovery, next.recovery) or
      next.revision ~= revision or before.revision ~= financialRow[4] or
      count(next.actions) > ${MAX_FINANCIAL_ACTIONS} or count(next.blocks) > 2 or
      not others(before.actions, next.actions, id) or not others(before.blocks, next.blocks, account) then return false end
  local old, order, block = before.actions[id], next.actions[id], next.blocks[account]
  local previousBlock = before.blocks[account]
  if not order or count(order) ~= (financialNode and 8 or 7) or order.activationRoot ~= key or order.accountKey ~= account or
      order.entryId ~= entry or order.intent.action.eventId ~= eventId or order.intent.action.actionId ~= id or
      (financialNode and (order.intent.action.nodeId ~= financialNode or order.intent.action.effectSlot ~= 0 or
        #order.intent.action.invocationPath ~= 0)) then return false end
  if op == 'prepare' or op == 'authorize' then
    if block or previousBlock then return false end
    if financialNode then
      local link = order.settledBefore
      if type(link) ~= 'table' or #link >= ${MAX_SETTLED_ORDERS} or count(link) ~= #link or
          not hasRecoveryCapacity(before, id) or before.recovery.orders[id] then return 'rejected' end
      local predecessors = 0
      for otherId, retained in pairs(before.actions) do
        if otherId ~= id and retained.accountKey == account then
          local view = before.recovery.orders[otherId]
          if retained.intent.clientOrderId == order.intent.clientOrderId then return 'rejected' end
          if not (retained.attempt == cjson.null and preparedAbortView(view)) then
            local predecessor = retained.settledBefore and link[#retained.settledBefore+1]
            if retained.attempt == cjson.null or not predecessor or count(predecessor) ~= 2 or predecessor.actionId ~= otherId or
                not view or not view.released or view.terminal == cjson.null or view.block ~= cjson.null or
                #view.remaining ~= 0 or not view.completion or predecessor.digest ~= view.completion.digest or
                (#view.fills > 0 and not view.allocation) then return 'rejected' end
            predecessors = predecessors + 1
          end
        end
      end
      if predecessors ~= #link then return 'rejected' end
    else
      if before.recovery then
        for _, item in pairs(before.recovery.orders) do
          if item.accountKey == account then return 'rejected' end
        end
        if op == 'authorize' and not hasRecoveryCapacity(before, id) then return 'rejected' end
      end
      for _, retained in pairs(before.actions) do
        if retained.accountKey == account and (retained.attempt ~= cjson.null or
            (op == 'prepare' and retained.intent.clientOrderId == order.intent.clientOrderId)) then return false end
      end
    end
  end
  if op == 'prepare' then
    if old or order.preparedAtMs ~= sample or order.attempt ~= cjson.null or order.unknown ~= cjson.null then return false end
  else
    if not old or not others(old, order, op == 'authorize' and 'attempt' or 'unknown') then return false end
    if op == 'authorize' then
      local attempt = order.attempt
      if old.attempt ~= cjson.null or type(attempt) ~= 'table' or count(attempt) ~= 6 or not digest(attempt.attemptId) or
          attempt.actionId ~= id or attempt.fingerprint ~= order.intent.fingerprint or attempt.revision ~= activationRevision or
          attempt.authorizedAtMs ~= sample or attempt.owner.ownerId ~= ownerId or attempt.owner.fence ~= fence or
          not same(attempt.owner.source, lease.source) then return false end
    elseif op == 'conflict' or op == 'unknown' then
      if op == 'conflict' then
        if not same(old, order) or previousBlock then return false end
      else
        if type(old.attempt) ~= 'table' or old.attempt.owner.ownerId ~= ownerId or old.attempt.owner.fence ~= fence or
            old.attempt.revision ~= activationRevision or old.unknown ~= cjson.null or type(order.unknown) ~= 'table' or
            count(order.unknown) ~= 2 or not digest(order.unknown.evidence) or order.unknown.recordedAtMs ~= sample then return false end
      end
      if previousBlock then
        if not same(previousBlock, block) then return false end
      elseif type(block) ~= 'table' or count(block) ~= 4 or block.actionId ~= id or block.recordedAtMs ~= sample or
          not digest(block.evidence) or (op == 'conflict' and block.reason ~= 'identity_conflict') or
          (op == 'unknown' and (block.reason ~= 'unknown_effect' or block.evidence ~= order.unknown.evidence)) then return false end
    else return false end
  end
end

local final = clock()
if final < now or final > 9007199254740991 then return false end
if lease and (final >= cutoff or final >= math.min(lease.expiresAtMs, source.expiresAtMs) - margin or
    aged(entry, final, source.maxAgeMs - margin)) then
  return 'rejected'
end
local time = string.format('%.0f', final)
if op == 'check' then return {time, unpack(financialRow)} end
if final - sample > ${OWNERSHIP_SAMPLE_MS} then return 'rejected' end
local used = usedBytes(#nextBytes, #revision, #time)
if used > financialQuota - (op == 'prepare' and ${FINANCIAL_RECOVERY_RESERVE} or 0) then return 'rejected' end
redis.call('HSET', financial, 'schema', financialSchema, 'anchor', anchor, 'state', nextBytes, 'revision', revision,
  'clockMs', time, 'usedBytes', tostring(used))
return {'changed', time, tostring(used)}
`;

export const financialOrderScript = common + orderedProof + structuralComparison + financialRoot() + `
-- ARGV 1..3: activation quota, financial quota, financial anchor
-- 4..13: authority sample and nine exact activation hash slots
-- 14..22: ordered group, consumer, entry, raw, source control, owner, fence, revision, event ID
-- 23..26: prior financial state, revision, clock, size
-- 27..35: operation, candidate bytes/revision, action ID, account, activation root, evidence time, remaining margin, schema
if #ARGV ~= 35 then return false end
local op, nextBytes, revision, id, account = ARGV[27], ARGV[28], ARGV[29], ARGV[30], ARGV[31]
local initializing = op == 'initialize'
local sample, margin = tonumber(ARGV[4]), tonumber(ARGV[34])
if not positive(ARGV[4], 16, '9007199254740991') or now < sample or
    not margin or margin < 0 or margin > ${ADMISSION_LEASE_BUDGET_MS} then return false end
if op ~= 'check' and now - sample > ${OWNERSHIP_SAMPLE_MS} then return 'rejected' end
local entry, ownerId, fence, activationRevision, eventId = ARGV[16], ARGV[19], ARGV[20], ARGV[21], ARGV[22]
local activationRoot, evidenceTime, sampleBytes = ARGV[32], ARGV[33], ARGV[4]
local cutoff = 9007199254740991
local lease, source, financialNode
if initializing then
  if #KEYS ~= 1 or financialRow then return 'conflict' end
  local initial = financialSchema == '1' and '${JSON.stringify(INITIAL_FINANCIAL_STATE)}'
    or '${JSON.stringify(INITIAL_RECOVERY_STATE)}'
  if nextBytes ~= initial or revision ~= '1' then return false end
else
  if #KEYS ~= 4 or not financialRow or key == financial or KEYS[2] == financial or KEYS[3] == financial then return false end
  for i = 3, 6 do if financialRow[i] ~= ARGV[20+i] then return 'conflict' end end
  local row = loadRoot()
  if not row or #row ~= 9 or now < tonumber(row[5]) then return false end
  for i = 1, 9 do if row[i] ~= ARGV[4+i] then return 'conflict' end end
  local state = cjson.decode(row[3]).state
  local _, _, entry, event = claimNames(row[7])
  lease = state.ownership ~= cjson.null and state.ownership.kind == 'held' and state.ownership.lease or nil
  if entry ~= ARGV[16] or event ~= ARGV[22] or state.revision ~= ARGV[21] or
      state.lifecycle ~= 'running' or state.recoveryBlock ~= cjson.null or not lease or
      lease.ownerId ~= ARGV[19] or lease.fence ~= ARGV[20] or lease.status ~= 'active' or
      state.source.provenance.streamKey ~= KEYS[2] or state.source.provenance.consumerGroup ~= ARGV[14] then return 'rejected' end
  local raw, disposition = orderedPending(KEYS[2], KEYS[3], ARGV[18], ARGV[14], ARGV[15], entry)
  if disposition == 'ineligible' or disposition == 'source_changed' then return 'rejected' end
  if not raw or raw ~= ARGV[17] then return false end
  source = publishing(KEYS[3], KEYS[2], ARGV[18])
  if not source then return 'rejected' end
end
` + financialOrderTransition;

/** Schema 4 uses its own exact seven-field proof. The projection, when present, is the last key. */
export const outcomeFinancialOrderScript = outcomeSource + structuralComparison +
  financialRoot("4") + `
-- quota, financial quota/anchor, sample; seven exact root fields; control, group, consumer,
-- entry, raw, raw base64, owner, fence, revision, event, graph; four exact financial fields;
-- projection, cutoff, operation, candidate, revision, action, account, margin, disposed rows, schema.
if #ARGV < 35 or #ARGV > 35 + ${MAX_ROWS} or (#KEYS ~= 4 and #KEYS ~= 5) or financialSchema ~= '2' or not financialRow then return false end
for i, name in ipairs(KEYS) do
  for j = 1, i-1 do if name == KEYS[j] then return false end end
end
for i = 3, 6 do if financialRow[i] ~= ARGV[21+i] then return 'conflict' end end
local sampleBytes = ARGV[4]
local sample, cutoff = tonumber(sampleBytes), tonumber(ARGV[28])
local op, nextBytes, revision, id, account = ARGV[29], ARGV[30], ARGV[31], ARGV[32], ARGV[33]
local margin = tonumber(ARGV[34])
if not positive(sampleBytes, 16, '9007199254740991') or not cutoff or now < sample or
    not margin or margin < 0 or margin > ${ADMISSION_LEASE_BUDGET_MS} or op == 'initialize' then return false end
if now >= cutoff or (op ~= 'check' and now - sample > ${OWNERSHIP_SAMPLE_MS}) then return 'rejected' end
local root = loadOutcome(now)
if not root then return 'conflict' end
for i = 1, 7 do if root[i] ~= ARGV[4+i] then return 'conflict' end end
local control, group, consumer, entry, raw = ARGV[12], ARGV[13], ARGV[14], ARGV[15], ARGV[16]
local ownerId, fence, activationRevision, eventId, graph = ARGV[18], ARGV[19], ARGV[20], ARGV[21], ARGV[22]
local activationRoot, evidenceTime, initializing = key, sampleBytes, false
local state, wire = cjson.decode(root[3]), cjson.decode(root[7])
if state.trim or state.maintenance or (state.block and state.block ~= cjson.null) then return 'conflict' end
local source, rows, pending, disposed = outcomeSource(control)
if not source or source.lifecycle ~= 'publishing' or source.group ~= group or not enrolledConsumer(source, consumer) then return 'conflict' end
if source.version == 3 then
  local projection, rawProjection = readRetentionProjection(KEYS[2], KEYS[5], source)
  if #KEYS ~= 5 or not projection or rawProjection ~= ARGV[27] then return 'conflict' end
elseif #KEYS ~= 4 or ARGV[27] ~= '' then return 'conflict' end
local lease = state.owner
local provenance = cjson.decode(root[2]).state.source
local prefix, records = wire.entries or {}, wire.records or wire
local current = records[#records]
local first = rows[disposed+1]
if #ARGV ~= 35 + #prefix + #records - 1 then return 'conflict' end
for i = 1, disposed do
  local prior = prefix[i] or records[i - #prefix]
  if not prior or rows[i][1] ~= prior.entry or orderedRaw(rows[i][2]) ~= ARGV[34+i] then return 'conflict' end
end
if not lease or lease.id ~= ownerId or lease.fence ~= fence or state.revision ~= activationRevision or
    provenance.provenance.streamKey ~= KEYS[2] or provenance.provenance.consumerGroup ~= group or
    disposed ~= #prefix + #records - 1 or
    #pending ~= 1 or pending[1][1] ~= entry or pending[1][2] ~= consumer or not first or first[1] ~= entry or
    orderedRaw(first[2]) ~= raw or not current or current.entry ~= entry or current.raw ~= ARGV[17] or
    current.owner ~= ownerId or current.fence ~= fence or current.graph ~= graph or not current.financialNode or current.status ~= 'executing' then return 'conflict' end
local financialNode = current.financialNode
if current.completion ~= cjson.null then return 'conflict' end
if op == 'closeNoEffect' or op == 'closePreparedAbort' then
  local financialState = cjson.decode(financialRow[3])
  if not digest(id) then return 'conflict' end
  local retained = financialState.actions[id]
  if op == 'closeNoEffect' then
    if retained then return 'conflict' end
  else
    -- The exact financial CAS and pending event are checked above. A staged
    -- FULL permanently closes this execution capability without authorizing
    -- a send. The independent financial release remains separately gated.
    if not retained or not retained.settledBefore or retained.attempt ~= cjson.null or
        retained.unknown ~= cjson.null or financialState.blocks[retained.accountKey] or
        retained.activationRoot ~= key or retained.entryId ~= entry or
        retained.preparedAtMs < current.admittedAt or retained.preparedAtMs > sample or
        retained.intent.action.actionId ~= id or retained.intent.action.eventId ~= eventId or
        retained.intent.action.nodeId ~= financialNode or retained.intent.action.effectSlot ~= 0 or
        #retained.intent.action.invocationPath ~= 0 then return 'conflict' end
    local view = financialState.recovery.orders[id]
    if view and (view.block ~= cjson.null or view.nativeOrderId ~= cjson.null or #view.fills ~= 0) then return 'conflict' end
  end
  if #nextBytes < 1 or #nextBytes > quota or #revision > ${OUTCOME_STATE_LIMIT} then return false end
  local closedState, closedWire = cjson.decode(revision), cjson.decode(nextBytes)
  if closedState.revision ~= increment(state.revision) then return 'conflict' end
  closedState.revision = state.revision
  local closedRecords = closedWire.records or closedWire
  local closed = closedRecords[#closedRecords]
  if not closed or type(closed.completion) ~= 'table' or not closed.completion.noEffect or
      closed.completion.noEffect.actionId ~= id or closed.completion.noEffect.nodeId ~= financialNode or
      closed.completion.noEffect.financialRevision ~= financialRow[4] or closed.completion.failed ~= true or
      closed.completion.effect then return 'conflict' end
  local evidence = closed.completion.noEffect
  if op == 'closePreparedAbort' then
    if evidence.reason ~= 'prepared_aborted' or not digest(evidence.preparedAbort) or
        not digest(evidence.financialRootDigest) or
        evidence.fingerprint ~= retained.intent.fingerprint then return 'conflict' end
  elseif evidence.preparedAbort ~= nil or evidence.reason == 'prepared_aborted' then return 'conflict' end
  if not same(current.journalReservation, closed.journalReservation) or
      (current.journalReservation and not closed.journalReceipt) then return 'conflict' end
  closed.completion = cjson.null
  closed.journalReceipt = current.journalReceipt
  if not same(state, closedState) or not same(wire, closedWire) then return 'conflict' end
  local final = clock()
  if final < now or final - sample > ${OWNERSHIP_SAMPLE_MS} or final >= cutoff or
      final + margin >= math.min(lease.expiresAtMs, source.expiresAtMs) or aged(entry, final + margin, source.maxAgeMs) then
    return 'rejected'
  end
  root[3], root[5], root[7] = revision, string.format('%.0f', final), nextBytes
  local size = outcomeSize(root)
  if not size then return 'rejected' end
  local write = {'HSET', key, 'state', root[3], 'clockMs', root[5], 'usedBytes', size, 'ledger', root[7]}
  if not redis.acl_check_cmd(unpack(write)) then return false end
  redis.call(unpack(write))
  return root[5]
end
lease.source = provenance
` + financialOrderTransition;

export const financialRecoveryScript = common + structuralComparison + financialRoot() + `
-- KEYS: financial root only. ARGV: root parameters and clock, four prior hash
-- slots, operation and candidate, owner/fence, action, approval, journal, prior digest, schema.
if #KEYS ~= 1 or #ARGV ~= 18 or financialSchema ~= '2' or not financialRow then return false end
local sample = tonumber(ARGV[4])
if not positive(ARGV[4], 16, '9007199254740991') or now < sample then return false end
if now - sample > ${OWNERSHIP_SAMPLE_MS} then return 'rejected' end
for i = 3, 6 do if financialRow[i] ~= ARGV[2+i] then return 'conflict' end end
local op, nextBytes, revision, owner, fence, id, approval, journal = unpack(ARGV, 9, 16)
if not digest(id) or not digest(approval) or not digest(ARGV[17]) or #owner ~= 36 or #journal ~= 36 or #nextBytes < 1 or
    #nextBytes > financialQuota or revision ~= increment(financialRow[4]) then return false end
local before, next = cjson.decode(financialRow[3]), cjson.decode(nextBytes)
if next.revision ~= revision or not same(before.actions, next.actions) or not same(before.blocks, next.blocks) then return false end
local old, book, order = before.recovery, next.recovery, before.actions[id]
if not order or not book or #book.events ~= #old.events + 1 or #book.events > ${MAX_RECOVERY_EVENTS} then return false end
local evaluated, projections = {}, {}
for i, event in ipairs(old.events) do
  if not same(event, book.events[i]) then return false end
  if event.kind == 'grant' then
    evaluated, projections = {}, {}
  elseif event.kind == 'observe' and event.digest then
    evaluated[event.digest] = event.observation
  elseif event.kind == 'project' then
    projections[event.head .. event.digest] = true
  end
end
for action, view in pairs(old.orders) do
  if action ~= id and not same(view, book.orders[action]) then return false end
end
for action in pairs(book.orders) do if action ~= id and not old.orders[action] then return false end end
local grant, event, view = book.grant, book.events[#book.events], book.orders[id]
local beforeView = old.orders[id]
if not grant or not view or view.accountKey ~= order.accountKey or grant.actionId ~= id or grant.ownerId ~= owner or
    grant.accountKey ~= order.accountKey or grant.activationRoot ~= order.activationRoot or
    grant.attemptId ~= (order.attempt ~= cjson.null and order.attempt.attemptId or cjson.null) or
    tostring(grant.fence) ~= fence or grant.approval ~= approval or grant.journalId ~= journal or event.kind ~= op then return false end
local function width(value)
  if type(value) ~= 'table' then return -1 end
  local n = 0
  for _ in pairs(value) do n = n + 1 end
  return n
end
if width(next) ~= 4 or width(book) ~= 3 or width(grant) ~= 12 or
    width(book.orders) < 1 or width(book.orders) > ${MAX_RECOVERY_GRANTS} then return false end
local economicOrders = 0
for _, item in pairs(book.orders) do if not preparedAbortView(item) then economicOrders = economicOrders + 1 end end
if economicOrders > ${MAX_SETTLED_ORDERS} then return false end
local proof = grant.proof
if width(proof) ~= 3 or proof.version ~= 1 or not digest(proof.priorRootDigest) then return false end
local approved = proof.approval
if width(approved) ~= 6 or approved.actionId ~= id or approved.attemptId ~= grant.attemptId or
    approved.generation ~= grant.generation or not digest(approved.operatorEvidence) or not digest(approved.oldSenderIsolated) or
    type(approved.observations) ~= 'table' or width(approved.observations) ~= #approved.observations or
    #approved.observations > ${MAX_RECOVERY_EVENTS} then return false end
local allowed = {}
for _, evidence in ipairs(approved.observations) do
  if not digest(evidence) or allowed[evidence] then return false end
  allowed[evidence] = true
end
if op == 'grant' then
  local previousFence = old.grant ~= cjson.null and old.grant.fence or 0
  if not hasRecoveryCapacity(before, id) then return 'rejected' end
  if order.settledBefore and order.attempt == cjson.null then
    if order.unknown ~= cjson.null or before.blocks[order.accountKey] or #approved.observations ~= 1 then return 'rejected' end
    if beforeView and beforeView.released and
        (not preparedAbortView(beforeView) or approved.observations[1] ~= beforeView.completion.terminal) then return 'rejected' end
  end
  if width(event) ~= 2 or not same(event.grant, grant) or proof.priorRootDigest ~= ARGV[17] or
      grant.fence ~= previousFence + 1 or grant.fence > ${MAX_RECOVERY_GRANTS} or
      grant.openedAtMs ~= sample or grant.expiresAtMs ~= sample + ${RECOVERY_LEASE_MS} or
      (old.grant ~= cjson.null and (not old.grant.proof or sample < old.grant.expiresAtMs)) or
      (old.orders[id] and not same(old.orders[id], view)) then return false end
else
  if not same(grant, old.grant) or event.actionId ~= id or event.at ~= sample or not old.orders[id] or
      (op ~= 'observe' and op ~= 'capacity' and op ~= 'project' and op ~= 'complete') then return false end
  if beforeView.block ~= cjson.null then return false end
  -- Restore each allowed field only on the decoded candidate for comparison.
  -- The final HSET uses the original, untouched nextBytes.
  if op == 'capacity' then
    if preparedAbortView(beforeView) then return 'rejected' end
    if width(event) ~= 4 or view.block.reason ~= 'fill_capacity' or not allowed[event.evidence] or
        view.block.evidence ~= event.evidence then return false end
    view.block = cjson.null
    if not same(beforeView, view) then return false end
  elseif op == 'project' then
    if width(event) ~= 5 or not digest(event.digest) or not digest(event.head) or
        projections[event.head .. event.digest] or #beforeView.fills < 1 or
        (beforeView.projection ~= cjson.null and not same(beforeView.projection, view.projection)) or
        view.projection.digest ~= event.digest or view.projection.head ~= event.head then return false end
    view.projection = beforeView.projection
    if not same(beforeView, view) then return false end
  elseif op == 'complete' then
    local receipt, projection = event.receipt, beforeView.projection
    local preparedAbort = order.settledBefore and order.attempt == cjson.null
    if preparedAbort then
      local terminal = beforeView.terminal
      if before.blocks[order.accountKey] or order.unknown ~= cjson.null or not terminal or terminal == cjson.null or
          terminal.status ~= 'not_submitted' or terminal.clientOrderId ~= order.intent.clientOrderId or
          terminal.nativeOrderId ~= cjson.null or beforeView.nativeOrderId ~= cjson.null or
          terminal.quantity ~= '0' or terminal.notional ~= '0' or terminal.fee ~= '0' or
          beforeView.totals.quantity ~= '0' or beforeView.totals.notional ~= '0' or beforeView.totals.fee ~= '0' or
          beforeView.risk.base ~= '0' or beforeView.risk.quote ~= '0' or #beforeView.fills ~= 0 or
          beforeView.allocation or projection ~= cjson.null or #approved.observations ~= 1 or
          type(receipt) ~= 'table' or not digest(receipt.abortWitness) then return 'rejected' end
    elseif type(receipt) ~= 'table' or receipt.abortWitness ~= nil then return false end
    if width(event) ~= 4 or width(receipt) ~= (preparedAbort and 6 or 5) or receipt.version ~= 1 or not digest(receipt.digest) or
        not same(view.completion, receipt) or not allowed[receipt.terminal] then return false end
    if beforeView.released or not view.released or #view.remaining ~= 0 or beforeView.terminal == cjson.null or
        not same(evaluated[receipt.terminal], beforeView.terminal) then return false end
    for _, link in ipairs(order.settledBefore or {}) do
      local predecessor = old.orders[link.actionId]
      local retained = before.actions[link.actionId]
      if not retained or retained.attempt == cjson.null or not predecessor or not predecessor.completion or
          predecessor.completion.digest ~= link.digest or
          not predecessor.released or predecessor.terminal == cjson.null or predecessor.block ~= cjson.null or
          #predecessor.remaining ~= 0 then return false end
    end
    for evidence in pairs(allowed) do if not evaluated[evidence] then return false end end
    for evidence in pairs(evaluated) do if not allowed[evidence] then return false end end
    local lastFill = beforeView.fills[#beforeView.fills]
    if lastFill then
      if projection == cjson.null or not same(projection, receipt.projection) or
          not projections[projection.head .. projection.digest] or receipt.fillHead ~= lastFill.obligation then return false end
    elseif receipt.fillHead ~= cjson.null or receipt.projection ~= cjson.null or projection ~= cjson.null then return false end
    view.released, view.remaining, view.completion = beforeView.released, beforeView.remaining, beforeView.completion
    if not same(beforeView, view) then return false end
  else
    if width(event) ~= (event.positionRealized and 6 or 5) or
        not allowed[event.digest] or evaluated[event.digest] or type(event.observation) ~= 'table' or
        not same(view.completion, beforeView.completion) or
        view.released ~= beforeView.released or #view.fills < #beforeView.fills or #view.fills > #beforeView.fills + 1 or
        (beforeView.nativeOrderId ~= cjson.null and beforeView.nativeOrderId ~= view.nativeOrderId) then return false end
    if order.settledBefore and order.attempt == cjson.null and
        (before.blocks[order.accountKey] or event.observation.kind ~= 'terminal' or
          event.observation.status ~= 'not_submitted' or event.observation.nativeOrderId ~= cjson.null or
          event.observation.clientOrderId ~= order.intent.clientOrderId or event.observation.quantity ~= '0' or
          event.observation.notional ~= '0' or event.observation.fee ~= '0') then return 'rejected' end
    if order.settledBefore and event.observation.kind == 'fill' then
      if event.positionRealized ~= 1 then return false end
    elseif event.positionRealized ~= nil then return false end
    for i, fill in ipairs(beforeView.fills) do if not same(fill, view.fills[i]) then return false end end
    if #view.fills == #beforeView.fills then
      if not same(beforeView.allocation, view.allocation) then return false end
    elseif beforeView.allocation or view.allocation then
      if width(view.allocation) ~= 6 or view.allocation.generation ~= grant.generation or
          view.allocation.fillHead ~= view.fills[#view.fills].obligation then return false end
    end
    if view.block ~= cjson.null then
      view.block = cjson.null
      if not same(beforeView, view) then return false end
    elseif beforeView.released and not same(beforeView, view) then return false end
  end
end
local final = clock()
if final < now or final > 9007199254740991 then return false end
if final - sample > ${OWNERSHIP_SAMPLE_MS} or final >= grant.expiresAtMs then return 'rejected' end
local time = string.format('%.0f', final)
local used = usedBytes(#nextBytes, #revision, #time)
if used > financialQuota then return 'rejected' end
redis.call('HSET', financial, 'schema', financialSchema, 'anchor', anchor, 'state', nextBytes, 'revision', revision,
  'clockMs', time, 'usedBytes', tostring(used))
return {'changed', time, tostring(used)}
`;
