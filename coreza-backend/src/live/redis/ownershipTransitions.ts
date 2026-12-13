import { MAX_CHECKPOINT_BYTES } from "./inlineRecords";
import { inlineRecordByteLimit } from "./recordBytes";

export const ROOT_LIMIT = 3 * 1024 * 1024;
export const RECOVERY_RESERVE = 64 * 1024;
export const LEASE_MS = 30_000;
export const RENEW_MS = 10_000;
export const CLOCK_TOLERANCE_MS = 250;
export const FSYNC_MS = 1_500;
export const COMMAND_MS = 3_000;

const fields = ["schema", "bootstrap", "state", "reaffirm", "clockMs", "usedBytes"] as const;
const bootstrapLimit = inlineRecordByteLimit(MAX_CHECKPOINT_BYTES);
const limits = [1, bootstrapLimit, bootstrapLimit + 64 * 1024, 167, 16, 7] as const;
type Fields = [Buffer, Buffer, Buffer, Buffer, Buffer, Buffer];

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
local function loadRoot()
  local kind = redis.call('TYPE', key).ok
  if kind == 'none' then return nil end
  if kind ~= 'hash' or redis.call('PTTL', key) ~= -1 or redis.call('HLEN', key) ~= #fields then return false end
  local used = #key + limits[6]
  for i, field in ipairs(fields) do
    local len = redis.call('HSTRLEN', key, field)
    if len < 1 or len > limits[i] then return false end
    used = used + #field
    if i ~= 6 then used = used + len end
  end
  if used > quota then return false end
  local row = redis.call('HMGET', key, unpack(fields))
  if row[1] ~= '1' or not positive(row[5], 16, '9007199254740991') or row[6] ~= tostring(used) then return false end
  return row
end
`;

export const readOwnershipScript = common + `
local row = loadRoot()
local now = clock()
if row == false or now <= 0 or now > 9007199254740991 or (row and now < tonumber(row[5])) then return false end
local time = string.format('%.0f', now)
if not row then return {time} end
return {time, unpack(row)}
`;

const transition = `
-- ARGV: quota, sampled time, six prior fields, bootstrap bytes, state bytes, marker, owner UUID.
local now = clock()
if not positive(ARGV[2], 16, '9007199254740991') then return 'uncertain' end
local sample = tonumber(ARGV[2])
if now < sample or now > 9007199254740991 - ${LEASE_MS} then return 'uncertain' end
if now - sample > 1000 then return 'rejected' end
local row = loadRoot()
if row == false or (row and now < tonumber(row[5])) then return 'uncertain' end
if op == 'bootstrap' then
  if row then return 'rejected' end
else
  if not row then return 'uncertain' end
  for i = 1, #fields do if row[i] ~= ARGV[i+2] then return 'conflict' end end
end
local bootstrap, nextBytes, marker, ownerId = ARGV[9], ARGV[10], ARGV[11], ARGV[12]
if #bootstrap > limits[2] or #nextBytes > limits[3] or #marker < 1 or #marker > limits[4] then return 'uncertain' end
local function same(a, b)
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
local nextRecord = cjson.decode(nextBytes)
local next = nextRecord.state
local null = cjson.null
local recovery = false
local clockMs = string.format('%.0f', now)
if nextRecord.version ~= 1 or not positive(next.revision, 32)
  or next.progress.admittedOrDisposedThrough ~= null or next.progress.appliedThrough ~= null
  or next.oldestUnresolved ~= null or next.checkpoint.appliedThrough ~= null then return 'uncertain' end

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
  if previous.version ~= 1 or nextRecord.bootstrapEvidenceRef ~= previous.bootstrapEvidenceRef
    or not same(old.source, next.source) or not same(old.checkpoint, next.checkpoint)
    or not same(old.progress, next.progress) or old.oldestUnresolved ~= next.oldestUnresolved then return 'uncertain' end
  local blocked = old.recoveryBlock ~= null
  local firstRecoveryBlock = op == 'recoverAcquire' and not blocked
  if op ~= 'mark' and not firstRecoveryBlock and not same(old.recoveryBlock, next.recoveryBlock) then return 'uncertain' end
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
        if type(block) ~= 'table' or block.reason ~= 'unverified_authority' or block.blockingDelivery ~= null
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
      if op == 'renew' then
        if lease.expiresAtMs - now > ${RENEW_MS} then return 'rejected' end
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
        if old.lifecycle ~= 'draining' and not (old.lifecycle == 'recovery_required' and lease.status == 'draining') then
          return 'rejected'
        end
        local released = next.ownership
        if released == null or released.kind ~= 'released' or released.fence ~= lease.fence
          or next.lifecycle ~= 'stopped' then return 'uncertain' end
      elseif op == 'mark' then
        if blocked then return 'rejected' end
        if next.recoveryBlock == null or next.recoveryBlock.recordedAtMs ~= sample
          or next.lifecycle ~= 'recovery_required' or not same(next.ownership, prior) then return 'uncertain' end
        local delivery = next.recoveryBlock.blockingDelivery
        if delivery ~= null and not same(delivery.source, old.source) then return 'uncertain' end
      end
      recovery = blocked or op == 'mark'
    end
  end
end
local values = {'1', bootstrap, nextBytes, marker, clockMs}
local used = #key + limits[6]
for i, field in ipairs(fields) do
  used = used + #field
  if i ~= 6 then used = used + #values[i] end
end
if used > quota then
  if recovery then return 'uncertain' end
  return 'rejected'
end
if not recovery and used > quota - ${RECOVERY_RESERVE} then return 'rejected' end
local result = {'changed', clockMs}
if op == 'bootstrap' then
  redis.call('HSET', key, 'schema', '1', 'bootstrap', bootstrap, 'state', nextBytes,
    'reaffirm', marker, 'clockMs', clockMs, 'usedBytes', tostring(used))
elseif op == 'reaffirm' then
  redis.call('HSET', key, 'reaffirm', marker, 'clockMs', clockMs, 'usedBytes', tostring(used))
else
  redis.call('HSET', key, 'state', nextBytes, 'clockMs', clockMs, 'usedBytes', tostring(used))
end
return result
`;

export type OwnershipOperation = "bootstrap" | "acquire" | "recoverAcquire" | "renew" | "drain" | "release" | "mark" | "reaffirm";

export const ownershipScripts: Readonly<Record<OwnershipOperation, string>> = {
  bootstrap: "local op = 'bootstrap'\n" + common + transition,
  acquire: "local op = 'acquire'\n" + common + transition,
  recoverAcquire: "local op = 'recoverAcquire'\n" + common + transition,
  renew: "local op = 'renew'\n" + common + transition,
  drain: "local op = 'drain'\n" + common + transition,
  release: "local op = 'release'\n" + common + transition,
  mark: "local op = 'mark'\n" + common + transition,
  reaffirm: "local op = 'reaffirm'\n" + common + transition,
};

export function readAuthorityTime(bytes: Buffer): number {
  const text = bytes.toString("ascii");
  if (!/^[1-9]\d{0,15}$/.test(text) || !bytes.equals(Buffer.from(text)) || !Number.isSafeInteger(Number(text))) {
    throw new Error("Invalid ownership authority time");
  }
  return Number(text);
}

export function decodeOwnershipSnapshot(reply: unknown): OwnershipSnapshot {
  if (!Array.isArray(reply) || (reply.length !== 1 && reply.length !== 7) ||
      !reply.every((field) => Buffer.isBuffer(field)) || reply[0].length > 16) {
    throw new Error("Invalid ownership snapshot reply");
  }
  const now = readAuthorityTime(reply[0]);
  const row = reply.slice(1) as Buffer[];
  if (!row.length) return { now, fields: null };
  if (row.some((field, i) => !field.length || field.length > limits[i]) ||
      !row[0].equals(Buffer.from("1")) || readAuthorityTime(row[4]) > now) {
    throw new Error("Invalid ownership snapshot fields");
  }
  return { now, fields: row as Fields };
}
