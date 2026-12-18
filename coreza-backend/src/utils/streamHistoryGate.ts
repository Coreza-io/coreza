import { getRedisCache } from "../config/redis";
import { createError } from "../middleware/errorHandler";
import { RedisKeys } from "../infra/redisKeys";

export const streamHistoryRedisIdentity = "string.match(redis.call('INFO', 'server'), 'run_id:(%w+)')";
type Action = "prepare" | "open" | "phase" | "close" | "abort" | "drained" | "unlock";

export async function streamHistoryGate(
  userId: string,
  workflowId: string,
  activationId: string,
  action: Action,
  token = "",
  graph = "",
): Promise<string> {
  const result = await getRedisCache().eval(`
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
      redis.call('HSET', key, 'server', server, 'phase', 'prepared', 'pending', '0', 'graph', graph, 'startupOwner', token)
      return 'prepared'
    end
    if redis.call('HGET', key, 'server') ~= server then return false end
    local phase = redis.call('HGET', key, 'phase')
    if action == 'phase' then return phase end
    if action == 'open' and (phase == 'prepared' or phase == 'open') then
      redis.call('HSET', key, 'phase', 'open')
      return 'open'
    end
    if (action == 'close' and (phase == 'open' or phase == 'closed' or phase == 'drained'))
        or (action == 'abort' and phase == 'prepared' and redis.call('HGET', key, 'startupOwner') == token) then
      local owner = redis.call('HGET', key, 'stopOwner')
      if token == '' or (owner and owner ~= token) then return false end
      if phase ~= 'drained' then redis.call('HSET', key, 'phase', 'closed') end
      redis.call('HSET', key, 'stopOwner', token)
      return phase == 'drained' and 'drained' or 'closed'
    end
    if token == '' or redis.call('HGET', key, 'stopOwner') ~= token then return false end
    if action == 'drained' and (phase == 'closed' or phase == 'drained')
        and redis.call('HGET', key, 'pending') == '0' then
      redis.call('HSET', key, 'phase', 'drained')
      return 'drained'
    end
    if action == 'unlock' then
      redis.call('HDEL', key, 'stopOwner')
      return phase
    end
    return false
  `, 1, RedisKeys.streamHistoryGate(userId, workflowId, activationId), action, token, graph);
  if (typeof result !== "string") throw createError("Streaming history state could not be confirmed", 409);
  return result;
}

export async function removeDrainedStreamHistoryGate(userId: string, workflowId: string, activationId: string, token: string): Promise<void> {
  await getRedisCache().eval(`
    if redis.call('HGET', KEYS[1], 'server') == ${streamHistoryRedisIdentity}
      and redis.call('HGET', KEYS[1], 'phase') == 'drained'
      and redis.call('HGET', KEYS[1], 'pending') == '0'
      and redis.call('HGET', KEYS[1], 'stopOwner') == ARGV[1] then redis.call('DEL', KEYS[1]) end
  `, 1, RedisKeys.streamHistoryGate(userId, workflowId, activationId), token);
}
