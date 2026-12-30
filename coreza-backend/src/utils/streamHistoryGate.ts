import type Redis from "ioredis";
import { getRedisCache } from "../config/redis";
import { createError } from "../middleware/errorHandler";
import { decodeReferenceCheckpointMarker, referenceCheckpointMarkerLua } from "./streamCheckpointMarker";
import { RedisKeys } from "../infra/redisKeys";
import { journalReservation } from "../live/history/JournalHandoff";

export const streamHistoryRedisIdentity = "string.match(redis.call('INFO', 'server'), 'run_id:(%w+)')";
// A closed-gate retirement proof must be cleared before the gate can drain.
export const STOP_RETIREMENT_FIELD = "stopRetirement";
type Action = "readerSource" | "referenceUnadmitted" | "journalUnadmitted" | "referenceAck" | "referenceCheckpointUnconfirmed" | "journalAdmit" | "journalRecord" | "journalAck" | "journalCheckpointUnconfirmed" | "journalDeliveryUnresolved" | "prepare" | "reserve" | "register" | "open" | "phase" | "verifyStop" | "close" | "abort" | "drained" | "unlock";
export type NativeSettlementStamp = { run: string; digest: string; owner: string; binding: string };

export async function streamHistoryGate(
  userId: string,
  workflowId: string,
  activationId: string,
  action: Action,
  token = "",
  graph = "",
  receipt = "",
  checkpointUnconfirmed = false,
  redis?: Redis,
  knownFinancialFailure = false,
  financial?: NativeSettlementStamp,
): Promise<string> {
  const gate = RedisKeys.streamHistoryGate(userId, workflowId, activationId);
  const referenceProof = action === "referenceAck" || action === "referenceUnadmitted";
  const delivery = referenceProof ? decodeReferenceCheckpointMarker(token) : undefined;
  if (referenceProof && !delivery) throw createError("Invalid streaming delivery settlement", 409);
  const keys = delivery ? [gate, RedisKeys.userRun(userId, delivery.runId)] : [gate];
  if (financial) {
    const run = action === "referenceAck" ? delivery?.runId
      : action === "journalAck" ? journalReservation.parse(JSON.parse(token)).run : undefined;
    if (!redis || run !== financial.run || !/^[a-f0-9]{64}$/.test(financial.digest)) {
      throw createError("Invalid financial delivery settlement", 409);
    }
    keys.push(RedisKeys.nativeFinancialSettlement(financial.run));
  }
  // The runner's phase probe needs only the same atomic server and phase checks.
  const client = redis ?? getRedisCache();
  const evaluate = (verifyOnly: boolean) => action === "phase" ? client.eval(`
    local server = ${streamHistoryRedisIdentity}
    if server and redis.call('HGET', KEYS[1], 'server') == server then
      local phase = redis.call('HGET', KEYS[1], 'phase')
      if phase == 'open' and redis.call('HEXISTS', KEYS[1], 'checkpointUnconfirmed') == 1 then return 'recoveryRequired' end
      return phase
    end
    return false
  `, 1, gate) : client.eval(`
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
    ${financial ? `
    local settlementKey = KEYS[#KEYS]
    if redis.call('EXISTS', settlementKey) ~= 0 or redis.call('HGET', key, 'startupOwner') ~= ARGV[12]
      or redis.call('HGET', key, 'readerSource') ~= ARGV[13]
      or not redis.acl_check_cmd('SET', settlementKey, ARGV[11]) then return false end
    ` : ""}
    ${action === "journalUnadmitted" || action === "referenceUnadmitted" ? `
    -- A closed gate cannot admit new events. Confirm that the exact reader's
    -- attempted admission left no obligation before allowing local retirement.
    if action == 'journalUnadmitted' or action == 'referenceUnadmitted' then
      if phase ~= 'closed' or redis.call('HEXISTS', key, 'beforeRegistration') == 1
        or not redis.call('HGET', key, 'readerSource')
        or redis.call('HEXISTS', key, 'journalReservation') == 1
        or redis.call('HEXISTS', key, 'journalReceipt') == 1
        or redis.call('HEXISTS', key, 'referenceDelivery') == 1
        or redis.call('HEXISTS', key, 'checkpointUnconfirmed') == 1
        or redis.call('HEXISTS', key, '${STOP_RETIREMENT_FIELD}') == 1 then return false end
      if action == 'journalUnadmitted' then
        if token == '' or redis.call('HGET', key, 'startupOwner') ~= token
          or redis.call('HGET', key, 'readerSource') ~= ARGV[5]
          or redis.call('HGET', key, 'pending') ~= '0' then return false end
        return phase
      end
      ${action === "referenceUnadmitted" ? `${referenceCheckpointMarkerLua}
      local run, entry = decodeReferenceMarker(token)
      if not run or ARGV[5] == '' or redis.call('HGET', key, 'startupOwner') ~= ARGV[5]
        or redis.call('HEXISTS', key, 'run:' .. run) == 1 or redis.call('EXISTS', KEYS[2]) ~= 0 then return false end
      return phase
      ` : "return false"}
    end
    ` : ""}
    ${action === "referenceCheckpointUnconfirmed" || action === "referenceAck" ? `${referenceCheckpointMarkerLua}
    if action == 'referenceCheckpointUnconfirmed' or action == 'referenceAck' then
      local run, entry = decodeReferenceMarker(token)
      if not run or (phase ~= 'open' and phase ~= 'closed')
        or redis.call('HEXISTS', key, 'journalReservation') == 1
        or redis.call('HEXISTS', key, 'journalReceipt') == 1
        or redis.call('HGET', key, 'referenceDelivery') ~= token
        or redis.call('HGET', key, 'run:' .. run) ~= 'pending:' .. entry then return false end
      local saved = redis.call('HGET', key, 'checkpointUnconfirmed')
      if action == 'referenceCheckpointUnconfirmed' then
        if saved and saved ~= token then return false end
        redis.call('HSET', key, 'checkpointUnconfirmed', token)
      else
        local data = KEYS[2]
        local version = redis.call('HGET', data, 'workflow_version_id')
        local revision = redis.call('HGET', data, 'source_workflow_revision')
        if saved or not version or not revision or version .. ':' .. revision ~= graph
          or redis.call('HGET', data, 'id') ~= run
          or redis.call('HGET', data, 'initiated_by') ~= ARGV[7]
          or redis.call('HGET', data, 'workflow_id') ~= ARGV[8]
          or redis.call('HGET', data, 'execution_id') ~= ARGV[9]
          or redis.call('HGET', data, 'history_activation_id') ~= ARGV[9]
          or redis.call('HGET', data, 'status') ~= (ARGV[10] == '1' and 'failed' or 'success')
          or redis.call('HEXISTS', data, 'completed_at') ~= 1
          or redis.call('HEXISTS', data, 'result') ~= 1
          or (ARGV[5] ~= '' and redis.sha1hex(redis.call('HGET', data, 'result')) ~= ARGV[5]) then return false end
        redis.call('HDEL', key, 'referenceDelivery')
        ${financial ? "redis.call('SET', settlementKey, ARGV[11])" : ""}
      end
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
        ${financial ? "redis.call('SET', settlementKey, ARGV[11])" : ""}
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
  `, keys.length, ...keys, action, token, graph, verifyOnly ? "verify" : "", receipt, checkpointUnconfirmed ? "1" : "0",
  userId, workflowId, activationId, knownFinancialFailure ? "1" : "0", financial?.digest ?? "",
  financial?.owner ?? "", financial?.binding ?? "");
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
      or not redis.call('HGET', key, 'startupOwner')
      or (phase == 'open' and (redis.call('HEXISTS', key, 'readerSource') == 0 or redis.call('HEXISTS', key, 'stopOwner') == 1))
      or (phase ~= 'open' and phase ~= 'closed' and phase ~= 'prepared' and phase ~= 'drained') then return 0 end
    local marker = redis.call('HGET', key, 'checkpointUnconfirmed')
    local reservation = redis.call('HGET', key, 'journalReservation')
    if reservation then
      if redis.call('HGET', key, 'pending') == '1' then
        if not marker then return {'journal_awaiting', reservation} end
        if marker == reservation then return {'journal', reservation} end
        if marker == 'delivery:' .. reservation then return {'journal_delivery_unresolved', reservation} end
      end
      return 0
    end
    local delivery = redis.call('HGET', key, 'referenceDelivery')
    if not marker and not delivery then return {'phase', phase} end
    if marker and delivery and marker ~= delivery then return 0 end
    ${referenceCheckpointMarkerLua}
    local run, entry = decodeReferenceMarker(marker or delivery)
    if not run or redis.call('HGET', key, 'run:' .. run) ~= 'pending:' .. entry then return 0 end
    return marker and {'reference', marker} or {'reference_awaiting', delivery}
  `, 1, RedisKeys.streamHistoryGate(userId, workflowId, activationId), graph);

  if (Array.isArray(reply) && reply.length === 2 && typeof reply[1] === "string") {
    if (reply[0] === "phase") return { state: "phase", phase: reply[1] } as const;
    if (reply[0] === "journal" || reply[0] === "journal_delivery_unresolved" || reply[0] === "journal_awaiting") {
      return { state: "journal", reservation: reply[1],
        reason: reply[0] === "journal" ? "checkpoint_unconfirmed" :
          reply[0] === "journal_awaiting" ? "awaiting_settlement" : "delivery_unresolved" } as const;
    }
    if (reply[0] === "reference" || reply[0] === "reference_awaiting") {
      const marker = decodeReferenceCheckpointMarker(reply[1]);
      if (marker) return { state: "reference", marker,
        reason: reply[0] === "reference" ? "checkpoint_unconfirmed" : "awaiting_settlement" } as const;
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
