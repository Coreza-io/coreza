import { getRedisCache } from "../config/redis";
import { createError } from "../middleware/errorHandler";
import { decodeReferenceCheckpointMarker, referenceCheckpointMarkerLua } from "./streamCheckpointMarker";
import { RedisKeys } from "../infra/redisKeys";

export const streamHistoryRedisIdentity = "string.match(redis.call('INFO', 'server'), 'run_id:(%w+)')";
type Action = "readerSource" | "referenceCheckpointUnconfirmed" | "journalAdmit" | "journalRecord" | "journalAck" | "journalCheckpointUnconfirmed" | "journalDeliveryUnresolved" | "prepare" | "reserve" | "register" | "open" | "phase" | "verifyStop" | "close" | "abort" | "drained" | "unlock";

export async function streamHistoryGate(
  userId: string,
  workflowId: string,
  activationId: string,
  action: Action,
  token = "",
  graph = "",
  receipt = "",
  checkpointUnconfirmed = false,
): Promise<string> {
  const gate = RedisKeys.streamHistoryGate(userId, workflowId, activationId);
  // The runner's phase probe needs only the same atomic server and phase checks.
  const evaluate = (verifyOnly: boolean) => action === "phase" ? getRedisCache().eval(`
    local server = ${streamHistoryRedisIdentity}
    if server and redis.call('HGET', KEYS[1], 'server') == server then
      local phase = redis.call('HGET', KEYS[1], 'phase')
      if phase == 'open' and redis.call('HEXISTS', KEYS[1], 'checkpointUnconfirmed') == 1 then return 'recoveryRequired' end
      return phase
    end
    return false
  `, 1, gate) : getRedisCache().eval(`
    local key, action, token, graph = KEYS[1], ARGV[1], ARGV[2], ARGV[3]
    local server = ${streamHistoryRedisIdentity}
    if not server then return false end
    if action == 'prepare' then
      if token == '' or graph == '' then return false end
      if redis.call('EXISTS', key) ~= 0 then
        if redis.call('HGET', key, 'server') == server and redis.call('HGET', key, 'phase') == 'prepared'
          and redis.call('HGET', key, 'startupOwner') == token and redis.call('HGET', key, 'graph') == graph then return 'prepared' end
        return false
      end
      redis.call('HSET', key, 'server', server, 'phase', 'prepared', 'pending', '0', 'graph', graph, 'startupOwner', token, 'beforeRegistration', '1')
      return 'prepared'
    end
    if redis.call('HGET', key, 'server') ~= server then return false end
    local phase = redis.call('HGET', key, 'phase')
    if action ~= 'unlock' and (graph == '' or redis.call('HGET', key, 'graph') ~= graph) then return false end
    ${action === "referenceCheckpointUnconfirmed" ? `${referenceCheckpointMarkerLua}
    if action == 'referenceCheckpointUnconfirmed' then
      local run, entry = decodeReferenceMarker(token)
      local saved = redis.call('HGET', key, 'checkpointUnconfirmed')
      if not run or (phase ~= 'open' and phase ~= 'closed') or (saved and saved ~= token)
        or redis.call('HEXISTS', key, 'journalReservation') == 1
        or redis.call('HEXISTS', key, 'journalReceipt') == 1
        or redis.call('HGET', key, 'run:' .. run) ~= 'pending:' .. entry then return false end
      redis.call('HSET', key, 'checkpointUnconfirmed', token)
      return phase
    end
    ` : ""}
    if action == 'readerSource' then
      if phase ~= 'prepared' or token == '' or redis.call('HGET', key, 'startupOwner') ~= token
        or redis.call('HGET', key, 'pending') ~= '0' or redis.call('HLEN', key) ~= 6
        or redis.call('HEXISTS', key, 'stopOwner') == 1
        or redis.call('HEXISTS', key, 'checkpointUnconfirmed') == 1 then return false end
      return redis.call('HGET', key, 'readerSource')
    end
    -- One sequential journal delivery owns the gate until its ACK is durable.
    if action == 'journalAdmit' then
      if phase ~= 'open' or token == '' or redis.call('HGET', key, 'pending') ~= '0'
        or redis.call('HEXISTS', key, 'checkpointUnconfirmed') == 1
        or redis.call('HLEN', key) ~= 5 + redis.call('HEXISTS', key, 'readerSource') then return false end
      redis.call('HSET', key, 'pending', '1', 'journalReservation', token)
      return phase
    end
    if action == 'journalRecord' or action == 'journalAck'
      or action == 'journalCheckpointUnconfirmed' or action == 'journalDeliveryUnresolved' then
      if (phase ~= 'open' and phase ~= 'closed') or token == ''
        or redis.call('HGET', key, 'pending') ~= '1'
        or redis.call('HGET', key, 'journalReservation') ~= token then return false end
      if action == 'journalCheckpointUnconfirmed' or action == 'journalDeliveryUnresolved' then
        local unresolved = redis.call('HGET', key, 'checkpointUnconfirmed')
        local delivery = 'delivery:' .. token
        if unresolved and unresolved ~= token and unresolved ~= delivery then return false end
        if action == 'journalCheckpointUnconfirmed' then
          redis.call('HSET', key, 'checkpointUnconfirmed', token)
        elseif not unresolved then
          redis.call('HSET', key, 'checkpointUnconfirmed', delivery)
        end
        return phase
      end
      if ARGV[5] == '' then return false end
      local saved = redis.call('HGET', key, 'journalReceipt')
      if action == 'journalRecord' then
        if saved and saved ~= ARGV[5] then return false end
        redis.call('HSET', key, 'journalReceipt', ARGV[5])
        if ARGV[6] == '1' then redis.call('HSET', key, 'checkpointUnconfirmed', token) end
      else
        if saved ~= ARGV[5] or redis.call('HEXISTS', key, 'checkpointUnconfirmed') == 1 then return false end
        redis.call('HDEL', key, 'journalReservation', 'journalReceipt')
        redis.call('HSET', key, 'pending', '0')
      end
      return phase
    end
    -- Only the preparer may cross the boundary where a group or producer can exist.
    if action == 'reserve' or action == 'register' then
      if phase ~= 'prepared' or token == '' or redis.call('HGET', key, 'startupOwner') ~= token
        or redis.call('HGET', key, 'beforeRegistration') ~= '1' then return false end
      if action == 'register' then
        if ARGV[5] == '' then return false end
        redis.call('HSET', key, 'readerSource', ARGV[5])
        redis.call('HDEL', key, 'beforeRegistration')
      end
      return phase
    end
    local untouched = (phase == 'closed' or phase == 'drained') and redis.call('HGET', key, 'beforeRegistration') == '1'
    if (phase == 'drained' or action == 'drained') and
        (redis.call('HGET', key, 'pending') ~= '0' or redis.call('HEXISTS', key, 'startupOwner') ~= 1
          or redis.call('HEXISTS', key, 'checkpointUnconfirmed') == 1
          or redis.call('HLEN', key) ~= 5 + redis.call('HEXISTS', key, 'stopOwner') + (untouched and 1 or 0)
            + redis.call('HEXISTS', key, 'readerSource')) then return false end
    if ARGV[4] == 'verify' then
      if token == '' or redis.call('HGET', key, 'stopOwner') ~= token then return false end
      if action == 'verifyStop' and untouched then return phase == 'drained' and 'drainedSetup' or 'beforeRegistration' end
      if phase == 'drained' or (action ~= 'drained' and phase == 'closed') then return phase end
      return false
    end
    if action == 'open' and (phase == 'prepared' or phase == 'open') then
      if redis.call('HEXISTS', key, 'checkpointUnconfirmed') == 1 then return false end
      local owner = redis.call('HGET', key, 'startupOwner')
      if not owner or owner == '' or (token ~= '' and owner ~= token) or redis.call('HEXISTS', key, 'stopOwner') == 1 then return false end
      -- Duplicate starts may observe an open activation. Only its preparer may open it.
      if phase == 'open' then return 'open' end
      if token == '' or redis.call('HGET', key, 'pending') ~= '0' or redis.call('HLEN', key) ~= 5 + redis.call('HEXISTS', key, 'readerSource') then return false end
      redis.call('HSET', key, 'phase', 'open')
      return 'open'
    end
    if (action == 'close' and (phase == 'open' or phase == 'closed' or phase == 'drained'))
        or (action == 'abort' and phase == 'prepared' and redis.call('HGET', key, 'startupOwner') == token) then
      local owner = redis.call('HGET', key, 'stopOwner')
      if token == '' or (owner and owner ~= token) then return false end
      local nextPhase = phase == 'drained' and 'drained' or 'closed'
      redis.call('HSET', key, 'phase', nextPhase, 'stopOwner', token)
      return nextPhase
    end
    if token == '' or redis.call('HGET', key, 'stopOwner') ~= token then return false end
    if action == 'drained' and (phase == 'closed' or phase == 'drained') then
      redis.call('HSET', key, 'phase', 'drained')
      return 'drained'
    end
    if action == 'unlock' then
      redis.call('HDEL', key, 'stopOwner')
      return phase
    end
    return false
  `, 1, gate, action, token, graph, verifyOnly ? "verify" : "", receipt, checkpointUnconfirmed ? "1" : "0");
  const result = await evaluate(action === "verifyStop").catch(error => {
    // The reply can be lost after acquiring stop ownership. Never adopt a different owner's cutoff.
    if (action === "close" || action === "abort" || action === "drained") return evaluate(true);
    throw error;
  });
  if (typeof result !== "string") throw createError(`Streaming history ${action} could not be confirmed`, 409);
  return result;
}

// A read-only projection. Missing cache evidence cannot clear an incident.
export async function inspectStreamCheckpoint(userId: string, workflowId: string, activationId: string, graph: string) {
  const reply: unknown = await getRedisCache().eval(`
    local key = KEYS[1]
    local phase = redis.call('HGET', key, 'phase')
    if redis.call('HGET', key, 'server') ~= ${streamHistoryRedisIdentity}
      or redis.call('HGET', key, 'graph') ~= ARGV[1]
      or (phase ~= 'open' and phase ~= 'closed') then return 0 end
    local marker = redis.call('HGET', key, 'checkpointUnconfirmed')
    if not marker then return 1 end
    local reservation = redis.call('HGET', key, 'journalReservation')
    if reservation then
      if redis.call('HGET', key, 'pending') == '1' then
        if marker == reservation then return {'journal', reservation} end
        if marker == 'delivery:' .. reservation then return {'journal_delivery_unresolved', reservation} end
      end
      return 0
    end
    ${referenceCheckpointMarkerLua}
    local run, entry = decodeReferenceMarker(marker)
    if not run or redis.call('HGET', key, 'run:' .. run) ~= 'pending:' .. entry then return 0 end
    return {'reference', marker}
  `, 1, RedisKeys.streamHistoryGate(userId, workflowId, activationId), graph);

  if (reply === 1) return { state: "no_marker" } as const;
  if (Array.isArray(reply) && reply.length === 2 && typeof reply[1] === "string") {
    if (reply[0] === "journal" || reply[0] === "journal_delivery_unresolved") {
      return { state: "journal", reservation: reply[1],
        reason: reply[0] === "journal" ? "checkpoint_unconfirmed" : "delivery_unresolved" } as const;
    }
    if (reply[0] === "reference") {
      const marker = decodeReferenceCheckpointMarker(reply[1]);
      if (marker) return { state: "reference", marker } as const;
    }
  }
  return { state: "unavailable" } as const;
}

export async function removeDrainedStreamHistoryGate(userId: string, workflowId: string, activationId: string, token: string, graph: string): Promise<void> {
  await getRedisCache().eval(`
    if redis.call('HGET', KEYS[1], 'server') == ${streamHistoryRedisIdentity}
      and redis.call('HGET', KEYS[1], 'phase') == 'drained'
      and redis.call('HGET', KEYS[1], 'pending') == '0'
      and redis.call('HEXISTS', KEYS[1], 'checkpointUnconfirmed') == 0
      and redis.call('HLEN', KEYS[1]) == 6 + redis.call('HEXISTS', KEYS[1], 'beforeRegistration') + redis.call('HEXISTS', KEYS[1], 'readerSource')
      and redis.call('HEXISTS', KEYS[1], 'startupOwner') == 1
      and redis.call('HGET', KEYS[1], 'graph') == ARGV[2]
      and redis.call('HGET', KEYS[1], 'stopOwner') == ARGV[1] then redis.call('DEL', KEYS[1]) end
  `, 1, RedisKeys.streamHistoryGate(userId, workflowId, activationId), token, graph);
}
