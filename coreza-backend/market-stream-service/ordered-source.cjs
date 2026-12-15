// Shared by the two CommonJS packages. All Redis keys used by these scripts are supplied in KEYS.
const { createHash } = require("node:crypto");
const MAX_ROWS = 128;
const MAX_RENEWALS = 32;
const MAX_BYTES = 8192;
const MAX_CONSUMERS = 4;
const CONTROL_BYTES = 8192;
const FIELD = "data";

function orderedSourceKeys(root, generation) {
  const control = root + ":ordered:v1";
  return { control, stream: control + ":stream:" + generation };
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
local function publishing(control, stream, expected, now, allowVersionTwo)
  if not controlMatches(control, expected) then return nil end
  local record = cjson.decode(expected)
  if (record.version ~= 1 and (not allowVersionTwo or record.version ~= 2))
    or record.stream ~= stream or record.lifecycle ~= 'publishing'
    or (record.lease and (record.version ~= 2 or type(record.lease) ~= 'table'
      or type(record.lease.revision) ~= 'number' or record.lease.revision % 1 ~= 0
      or record.lease.revision < 1 or record.lease.revision > ${MAX_RENEWALS}))
    or record.gap ~= cjson.null or record.expiresAtMs <= (now or sourceTime()) then return nil end
  return record
end
`;

const coverageProof = `
local function orderedMetadata(values)
  local out = {}
  for i = 1, #values, 2 do out[values[i]] = values[i+1] end
  return out
end
local function enrolledConsumer(record, name)
  for _, consumer in ipairs(record.consumers) do if consumer == name then return true end end
  return false
end
local function sourceCoverage(stream, record, removed, lastRemoved)
  removed = removed or 0
  if record.version ~= 1 and record.version ~= 2 then return nil end
  if removed > 0 and (record.version ~= 2 or record.lifecycle ~= 'retired' or
    removed % 1 ~= 0 or removed >= ${MAX_ROWS} or not lastRemoved) then return nil end
  if type(record.maxEntries) ~= 'number' or record.maxEntries % 1 ~= 0
    or record.maxEntries < 1 or record.maxEntries > ${MAX_ROWS} then return nil end
  if redis.call('TYPE', stream).ok ~= 'stream' or redis.call('PTTL', stream) ~= -1 then return nil end
  local info = orderedMetadata(redis.call('XINFO', 'STREAM', stream))
  if info.groups ~= 1 or info.length + removed > record.maxEntries or info['entries-added'] ~= info.length + removed
    or (info['max-deleted-entry-id'] ~= '0-0' and (removed == 0 or info['max-deleted-entry-id'] ~= lastRemoved)) then return nil end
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
  if removed > 0 then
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
  elseif info['last-generated-id'] ~= '0-0' or info['recorded-first-entry-id'] ~= '0-0' then return nil end
  if #pending > 0 and (summary[2] ~= pending[1][1] or summary[3] ~= pending[#pending][1]) then return nil end
  for i, item in ipairs(pending) do
    if rows[disposed + i][1] ~= item[1] or not enrolledConsumer(record, item[2]) or item[4] < 1 then return nil end
  end
  -- XRANGE response size additionally depends on the exclusive, bounded publisher principal.
  return rows, pending, disposed, delivered
end
local function orderedRaw(fields)
  if #fields == 2 and fields[1] == '${FIELD}' and #fields[2] > 0 and #fields[2] <= ${MAX_BYTES} then return fields[2] end
end
local function aged(id, now, maxAge)
  local ms = tonumber(id:match('^(%d+)%-'))
  return not ms or ms > now or now - ms >= maxAge
end
`;

const publisherTimeScript = controlProof + `
local now = sourceTime()
if now <= 0 or now > 9007199254740991 or not publishing(KEYS[1], KEYS[2], ARGV[1], now, true) then return false end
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
if #rows >= source.maxEntries then return 'capacity' end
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

module.exports = { MAX_ROWS, MAX_RENEWALS, MAX_BYTES, MAX_CONSUMERS, CONTROL_BYTES, FIELD, orderedSourceKeys, orderedProvenanceDigest,
  controlProof, coverageProof, publisherTimeScript, appendScript, confirmAppendScript };
