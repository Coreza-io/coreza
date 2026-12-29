import { isCanonicalUuid, parseRedisEntryId } from "../live/eventIdentity";

export function decodeReferenceCheckpointMarker(value: string) {
  const runId = value.slice(0, 36);
  const entry = value[36] === ":" ? parseRedisEntryId(value.slice(37)) : null;
  return isCanonicalUuid(runId) && entry ? { runId, entry } : null;
}

export function encodeReferenceCheckpointMarker(runId: string, entry: string): string {
  const value = runId + ":" + entry;
  const decoded = decodeReferenceCheckpointMarker(value);
  if (!decoded || decoded.runId !== runId || decoded.entry !== entry) {
    throw new Error("Invalid reference checkpoint identity");
  }
  return value;
}

// Lua checks the same canonical UUID and unsigned 64-bit decimal components
// without converting Redis stream entry IDs to floating-point numbers.
export const referenceCheckpointMarkerLua = `
  local function validEntry(entry)
    local ms, seq = string.match(entry, '^(%d+)%-(%d+)$')
    local function uint64(value)
      return #value <= 20 and (#value == 1 or string.sub(value, 1, 1) ~= '0')
        and (#value < 20 or value <= '18446744073709551615')
    end
    return ms and seq and entry ~= '0-0' and uint64(ms) and uint64(seq)
  end
  local function decodeReferenceMarker(marker)
    if #marker < 40 or #marker > 78 then return nil end
    local run, entry = string.match(marker, '^([0-9a-f%-]+):(.+)$')
    if not run or #run ~= 36 or #string.gsub(run, '%-', '') ~= 32
      or string.sub(run, 9, 9) ~= '-' or string.sub(run, 14, 14) ~= '-'
      or string.sub(run, 19, 19) ~= '-' or string.sub(run, 24, 24) ~= '-'
      or not validEntry(entry) then return nil end
    return run, entry
  end
  local function validPendingRun(value)
    return value == 'pending' or (value and string.sub(value, 1, 8) == 'pending:'
      and validEntry(string.sub(value, 9)))
  end
`;
