import { randomUUID } from "node:crypto";
import type Redis from "ioredis";
import { getRedisCache, marketStreamRoute } from "../config/redis";
import { RedisKeys } from "../infra/redisKeys";
import { streamHistoryRedisIdentity, STOP_RETIREMENT_FIELD } from "./streamHistoryGate";

interface StopRetirement {
  userId: string;
  workflowId: string;
  activationId: string;
  graph: string;
  stopToken: string;
  route: string;
  // Provided by the joined reader for a batch it never admitted. Otherwise
  // only the unread tail of an independently stopped producer/reader is eligible.
  pending?: { ids: readonly string[]; binding: string };
}

const MAX_STOP_ENTRIES = 128;

// Explicit deactivation is not an execution or a successful history receipt.
// Retain the stream rows; advance only the exact activation's delivery state.
// All checks precede any mutation. Never retire a trading update, unknown
// payload, claimed delivery, or an entry for which admission was attempted.
export async function retireUnexecutedMarketData(client: Redis, stop: StopRetirement): Promise<number> {
  const { userId, workflowId, activationId, graph, stopToken, route, pending } = stop;
  const ids = pending ? [...pending.ids].sort() : [];
  if (pending && (!ids.length || ids.length > MAX_STOP_ENTRIES || new Set(ids).size !== ids.length)) {
    throw new Error("Unexecuted market batch exceeds stop retirement bounds");
  }
  const cache = getRedisCache();
  const database = client.options.db ?? 0;
  const server = (await cache.info("server")).match(/^run_id:([a-f0-9]{40})\r?$/m)?.[1];
  if (!server || (cache.options.db ?? 0) !== database || route !== marketStreamRoute()) {
    throw new Error("Stop retirement requires a verified common Redis target");
  }
  const clientId = String(await client.call("CLIENT", "ID"));
  const evaluate = (mode: "pending" | "tail" | "clear", proof = "") => client.eval(`
    local stream, gate = KEYS[1], KEYS[2]
    local server, database, graph, token, route, group, owner, mode, binding =
      ARGV[1], tonumber(ARGV[2]), ARGV[3], ARGV[4], ARGV[5], ARGV[6], ARGV[7], ARGV[8], ARGV[9]
    local limit, marker, nonce = tonumber(ARGV[10]), ARGV[11], ARGV[12]
    if not server or ${streamHistoryRedisIdentity} ~= server or
       redis.call('TYPE', stream).ok ~= 'stream' or redis.call('TYPE', gate).ok ~= 'hash' then return -1 end
    if token == '' or redis.call('HGET', gate, 'server') ~= server or
       redis.call('HGET', gate, 'phase') ~= 'closed' or redis.call('HGET', gate, 'stopOwner') ~= token or
       redis.call('HGET', gate, 'graph') ~= graph or not redis.call('HGET', gate, 'startupOwner') or
       redis.call('HEXISTS', gate, 'beforeRegistration') == 1 then return -1 end
    for _, field in ipairs({'journalReservation', 'journalReceipt', 'referenceDelivery', 'checkpointUnconfirmed'}) do
      if redis.call('HEXISTS', gate, field) == 1 then return -1 end
    end
    local saved = redis.call('HGET', gate, 'readerSource')
    if not saved or (mode == 'pending' and saved ~= binding) then return -1 end
    local ok, source = pcall(cjson.decode, saved)
    if not ok or type(source) ~= 'table' or source.server ~= server or source.database ~= database or
       source.route ~= route or source.stream ~= stream or source.group ~= group then return -1 end
    local groups = redis.call('XINFO', 'GROUPS', stream)
    if #groups ~= 1 then return -1 end
    local fields = {}
    for i = 1, #groups[1], 2 do fields[groups[1][i]] = groups[1][i+1] end
    local cursor = fields['last-delivered-id']
    if fields.name ~= group or not cursor or
       (cursor ~= '0-0' and #redis.call('XRANGE', stream, cursor, cursor, 'COUNT', 1) ~= 1) then return -1 end
    local owned, runner, producer = false, false, false
    for _, entry in ipairs(redis.call('XINFO', 'CONSUMERS', stream, group)) do
      for i = 1, #entry, 2 do
        if entry[i] == 'name' then
          if entry[i+1] == owner then owned = true
          elseif entry[i+1] == 'coreza:runner-stopped' then runner = true
          elseif entry[i+1] == 'coreza:producer-stopped' then producer = true
          else return -1 end
        end
      end
    end
    if not owned then return -1 end
    local function marketOnly(row)
      local values = row[2]
      if #values ~= 2 or values[1] ~= 'event' or #values[2] > 1048576 then return false end
      local parsed, event = pcall(cjson.decode, values[2])
      if not parsed or type(event) ~= 'table' or type(event.data) ~= 'table' or
         event.order ~= nil or event.data.order ~= nil then return false end
      local data = event.data
      local kind = data.type
      if kind == 'bar' or kind == 'daily_bar' or kind == 'kline' or kind == 'continuousKline' then
        local series = data.BarSeries
        return type(series) == 'table' and #series > 0 and type(series[1]) == 'table' and
          type(series[1].symbol) == 'string' and type(series[1].bars) == 'table' and #series[1].bars > 0
      end
      if kind == 'trade' or kind == 'quote' or kind == 'ticker' then
        return type(data.symbol) == 'string' and type(data[kind]) == 'table'
      end
      return false
    end
    local count = redis.call('XPENDING', stream, group)[1]
    local raw = redis.call('HGET', gate, marker)
    local receipt
    if raw then
      local decoded
      decoded, receipt = pcall(cjson.decode, raw)
      if not decoded or type(receipt) ~= 'table' or
         (receipt.mode ~= 'pending' and receipt.mode ~= 'tail') then return -1 end
    end
    if mode == 'clear' then
      -- Only a positively fsynced exact tail receipt may be removed. Its cursor
      -- must still be current; a later batch can then retire the next prefix.
      if not runner or not producer or count ~= 0 or not receipt or receipt.mode ~= 'tail' or
         raw ~= binding or cursor ~= receipt.to then return -1 end
      return redis.call('HDEL', gate, marker)
    end
    local persistence = redis.call('INFO', 'persistence')
    if not string.match(persistence, 'aof_enabled:1[%c]') or
       not string.match(persistence, 'aof_last_write_status:ok[%c]') then return -1 end
    if mode == 'pending' then
      local n = #ARGV - 12
      if runner or n < 1 or n > limit or (count ~= n and count ~= 0) then return -1 end
      local ack = {}
      for i = 13, #ARGV do
        local id = ARGV[i]
        local pel = redis.call('XPENDING', stream, group, id, id, 1)
        local rows = redis.call('XRANGE', stream, id, id, 'COUNT', 1)
        if #rows ~= 1 or not marketOnly(rows[1]) then return -1 end
        if count == n and (#pel ~= 1 or pel[1][1] ~= id or pel[1][2] ~= owner or pel[1][4] ~= 1) then return -1 end
        if count == 0 and #pel ~= 0 then return -1 end
        ack[#ack+1] = id
      end
      local exact = cjson.encode(ack)
      if receipt then
        if receipt.mode ~= 'pending' or receipt.ids ~= exact or receipt.to ~= cursor then return -1 end
      elseif count ~= n then return -1 end
      -- Record the exact retirement before mutation, so a lost XACK reply can
      -- be retried only for this same batch. Refresh a unique write on every
      -- attempt so WAITAOF also covers the prior attempt's mutation.
      local proof = cjson.encode({mode='pending', ids=exact, to=cursor, nonce=nonce})
      redis.call('HSET', gate, marker, proof)
      if count == n and redis.call('XACK', stream, group, unpack(ack)) ~= n then return -1 end
      return {n, proof}
    end
    if not runner or not producer or count ~= 0 then return -1 end
    local from, to, rows = cursor, cursor, {}
    if receipt and receipt.mode == 'tail' then
      from, to = receipt.from, receipt.to
      if type(from) ~= 'string' or type(to) ~= 'string' or (cursor ~= from and cursor ~= to) then return -1 end
      if from ~= to then rows = redis.call('XRANGE', stream, '(' .. from, to, 'COUNT', limit + 1) end
      if #rows ~= receipt.count or #rows > limit or (#rows > 0 and rows[#rows][1] ~= to) then return -1 end
    else
      -- The runner marker is written only after its pending retirement is
      -- confirmed. Keep the pending receipt until it can be replaced atomically.
      if receipt and receipt.to ~= cursor then return -1 end
      rows = redis.call('XRANGE', stream, '(' .. cursor, '+', 'COUNT', limit)
      if #rows > 0 then to = rows[#rows][1] end
      if #rows == 0 and not receipt then return 0 end
    end
    for _, row in ipairs(rows) do if not marketOnly(row) then return -1 end end
    local proof = cjson.encode({mode='tail', from=from, to=to, count=#rows, nonce=nonce})
    redis.call('HSET', gate, marker, proof)
    if cursor ~= to then redis.call('XGROUP', 'SETID', stream, group, to) end
    return {#rows, proof}
  `, 2, RedisKeys.strategyStream(userId, workflowId), RedisKeys.streamHistoryGate(userId, workflowId, activationId),
  server, String(database), graph, stopToken, route, "strategy-group:" + activationId, "consumer-" + workflowId + "-" + activationId,
  mode, mode === "clear" ? proof : pending?.binding ?? "", String(MAX_STOP_ENTRIES), STOP_RETIREMENT_FIELD, randomUUID(), ...ids);
  const confirmSource = async () => {
    if (route !== marketStreamRoute() || String(await client.call("CLIENT", "ID")) !== clientId ||
        (await client.info("server")).match(/^run_id:([a-f0-9]{40})\r?$/m)?.[1] !== server ||
        route !== marketStreamRoute()) {
      throw new Error("Stop retirement source changed");
    }
  };
  const retired = await evaluate(pending ? "pending" : "tail");
  if (retired === 0 && !pending) {
    await confirmSource();
    return 0;
  }
  if (!Array.isArray(retired) || retired.length !== 2 || !Number.isInteger(retired[0]) ||
      retired[0] < 0 || retired[0] > MAX_STOP_ENTRIES || typeof retired[1] !== "string" ||
      (pending && retired[0] !== ids.length)) {
    throw new Error("Stream entries are not proven unexecuted market data");
  }
  const durable = await client.call("WAITAOF", 1, 0, 1000);
  if (!Array.isArray(durable) || durable[0] !== 1) throw new Error("Stop retirement durability unconfirmed");
  await confirmSource();
  // Pending evidence remains until the adapter sees both stop markers. A tail
  // receipt can be cleared after fsync; a lost clear reply is harmless.
  if (!pending) {
    if (await evaluate("clear", retired[1]) !== 1) throw new Error("Stop retirement receipt changed");
    await confirmSource();
  }
  return retired[0];
}
