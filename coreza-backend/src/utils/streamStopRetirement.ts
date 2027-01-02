import { randomUUID } from "node:crypto";
import type Redis from "ioredis";
import { getRedisCache, marketStreamRoute } from "../config/redis";
import { RedisKeys } from "../infra/redisKeys";
import { streamHistoryRedisIdentity, STOP_RETIREMENT_FIELD } from "./streamHistoryGate";
import { FINANCIAL_ROOT } from "../live/redis/orderIntentState";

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
  // Derived only from the immutable, pinned activation graph.
  nonFinancial?: boolean;
}

const MAX_STOP_ENTRIES = 128;

// Recover only an already published, blocked delivery at an explicit closed
// cutoff. Never execute the old event or restore its indicator state.
export async function retireStoppedJournalCheckpoint(stop: StopRetirement): Promise<void> {
  const { userId, workflowId, activationId, graph, stopToken, route } = stop;
  const gate = RedisKeys.streamHistoryGate(userId, workflowId, activationId);
  const cache = getRedisCache();
  const [marker, reader, owner, admitted, published] = await cache.hmget(gate,
    "checkpointUnconfirmed", "readerSource", "startupOwner", "journalReservation", "journalReceipt");
  if (!marker || !admitted || !published || (marker !== admitted && marker !== "delivery:" + admitted)) return;
  const checkpoint = marker === admitted;
  const { ordinaryLiveJournal } = await import("../live/history/LiveJournal");
  const journal = ordinaryLiveJournal();
  const { reservation, receipt, source } = await journal.verifyCheckpointStop(userId, workflowId, activationId, graph, checkpoint);
  const exact = JSON.stringify(reservation), record = JSON.stringify(receipt);
  const stream = RedisKeys.strategyStream(userId, workflowId);
  const group = "strategy-group:" + activationId, consumer = "consumer-" + workflowId + "-" + activationId;
  if (admitted !== exact || published !== record || !reader || !owner || source.provenance.streamKey !== stream ||
      source.provenance.consumerGroup !== group || route !== marketStreamRoute()) {
    throw new Error("Checkpoint stop source changed");
  }
  const { withVerifiedNativeCheckpointStop } = await import("../live/redis/nativeFinancialAuthority");
  await withVerifiedNativeCheckpointStop({
    userId, workflowId, activationId, graph, owner, server: source.authority.epoch, binding: reader,
    stream, group, consumer, entry: reservation.entry, runId: reservation.run, reservation: exact,
  }, source.authority.database, record, async (redis, root, anchor, financial) => {
    const nonce = randomUUID();
    const evaluate = (finish: boolean) => redis.eval(`
      local stream, gate, root = KEYS[1], KEYS[2], KEYS[3]
      local server, db, graph, token, route, group, consumer, owner, reader, reservation, receipt, entry, nonce, mode =
        ARGV[1], tonumber(ARGV[2]), ARGV[3], ARGV[4], ARGV[5], ARGV[6], ARGV[7], ARGV[8], ARGV[9],
        ARGV[10], ARGV[11], ARGV[12], ARGV[13], ARGV[14]
      local schema = ARGV[16] ~= '' and redis.call('HGET', root, 'schema')
      if ${streamHistoryRedisIdentity} ~= server or redis.call('TYPE', stream).ok ~= 'stream' or
         redis.call('TYPE', gate).ok ~= 'hash' or
         (ARGV[16] == '' and redis.call('EXISTS', root) ~= 0) or
         (ARGV[16] ~= '' and (redis.call('HGET', root, 'state') ~= ARGV[15] or
          redis.call('HGET', root, 'anchor') ~= ARGV[16] or
          (schema ~= '3' and schema ~= '4' and schema ~= '5' and schema ~= '6'))) or
         token == '' or redis.call('HGET', gate, 'server') ~= server or
         redis.call('HGET', gate, 'phase') ~= 'closed' or redis.call('HGET', gate, 'stopOwner') ~= token or
         redis.call('HGET', gate, 'graph') ~= graph or redis.call('HGET', gate, 'startupOwner') ~= owner or
         redis.call('HGET', gate, 'readerSource') ~= reader or redis.call('HGET', gate, 'pending') ~= '1' or
         redis.call('HGET', gate, 'journalReservation') ~= reservation or
         redis.call('HGET', gate, 'journalReceipt') ~= receipt or
         redis.call('HGET', gate, 'checkpointUnconfirmed') ~= ARGV[17] or
         redis.call('HEXISTS', gate, 'beforeRegistration') == 1 or
         redis.call('HEXISTS', gate, 'referenceDelivery') == 1 or
         redis.call('HEXISTS', gate, '${STOP_RETIREMENT_FIELD}') == 1 then return 0 end
      local ok, source = pcall(cjson.decode, reader)
      if not ok or type(source) ~= 'table' or source.server ~= server or source.database ~= db or
         source.route ~= route or source.stream ~= stream or source.group ~= group then return 0 end
      local groups = redis.call('XINFO', 'GROUPS', stream)
      if #groups ~= 1 then return 0 end
      local g = {}
      for i = 1, #groups[1], 2 do g[groups[1][i]] = groups[1][i+1] end
      local cursor = g['last-delivered-id']
      if g.name ~= group or not cursor or #redis.call('XRANGE', stream, cursor, cursor, 'COUNT', 1) ~= 1 then return 0 end
      -- The immutable published result and independently verified financial
      -- obligations establish stop eligibility, not the event or failed node type.
      local rows = redis.call('XRANGE', stream, entry, entry, 'COUNT', 1)
      if #rows ~= 1 or #rows[1][2] ~= 2 or rows[1][2][1] ~= 'event' or #rows[1][2][2] > 1048576 then return 0 end
      local original, producer, runner = false, false, false
      for _, fields in ipairs(redis.call('XINFO', 'CONSUMERS', stream, group)) do
        for i = 1, #fields, 2 do
          if fields[i] == 'name' then
            if fields[i+1] == consumer then original = true
            elseif fields[i+1] == 'coreza:producer-stopped' then producer = true
            elseif fields[i+1] == 'coreza:runner-stopped' then runner = true
            else return 0 end
          end
        end
      end
      if not original or not producer then return 0 end
      local prior = redis.call('HGET', gate, 'checkpointStop')
      local proof = nonce .. ':' .. cursor
      local pending = redis.call('XPENDING', stream, group)[1]
      if mode == 'finish' then
        if pending ~= 0 or prior ~= proof then return 0 end
        redis.call('XGROUP', 'CREATECONSUMER', stream, group, 'coreza:runner-stopped')
        redis.call('HSET', gate, 'pending', '0')
        redis.call('HDEL', gate, 'checkpointStop', 'checkpointUnconfirmed', 'journalReservation', 'journalReceipt')
        return 1
      end
      local ack, siblings, admitted = {}, {}, false
      if pending > 0 and pending <= ${MAX_STOP_ENTRIES} and not runner then
        -- The closed gate and published local journal prove exactly one
        -- admission. Other entries in the original batch must be unadmitted.
        local pel = redis.call('XPENDING', stream, group, '-', '+', ${MAX_STOP_ENTRIES})
        if #pel ~= pending then return 0 end
        for _, item in ipairs(pel) do
          local id = item[1]
          if item[2] ~= consumer or item[4] ~= 1 or
             #redis.call('XRANGE', stream, id, id, 'COUNT', 1) ~= 1 then return 0 end
          ack[#ack + 1] = id
          if id == entry then admitted = true else siblings[id] = true end
        end
        if not admitted then return 0 end
        if ARGV[16] ~= '' then
          local ledger = cjson.decode(ARGV[15])
          for _, order in pairs(ledger.actions) do
            if order.source.stream == stream and order.source.group == group and siblings[order.source.entry] then return 0 end
          end
        end
      elseif pending ~= 0 or not prior then return 0 end
      -- Bind retries to the original group cursor. An older, single-entry
      -- checkpoint marker from the previous stop implementation is also valid.
      if prior and string.match(prior, '^[a-f0-9%-]+:(%d+%-%d+)$') ~= cursor and
         not (cursor == entry and string.match(prior, '^[a-f0-9%-]+$')) then return 0 end
      -- Record stop abandonment, not a successful execution. All raw source
      -- rows remain available under the existing retention policy.
      redis.call('HSET', gate, 'checkpointStop', proof)
      if pending > 0 and redis.call('XACK', stream, group, unpack(ack)) ~= pending then return 0 end
      return 1
    `, 3, stream, gate, FINANCIAL_ROOT, source.authority.epoch, String(source.authority.database), graph, stopToken,
      route, group, consumer, owner, reader, exact, record, reservation.entry, nonce, finish ? "finish" : "ack", root, anchor, marker);
    const durable = async () => {
      const result = await redis.call("WAITAOF", 1, 0, 2500);
      if (!Array.isArray(result) || result[0] !== 1 || route !== marketStreamRoute()) {
        throw new Error("Checkpoint stop durability unconfirmed");
      }
    };
    if (await evaluate(false) !== 1) throw new Error("Checkpoint stop delivery is unverified");
    await durable();
    await journal.retireStoppedCheckpoint(reservation, receipt, checkpoint, financial);
    if (await evaluate(true) !== 1) throw new Error("Checkpoint stop settlement changed");
    await durable();
  }, stop.nonFinancial === true);
}

// Explicit deactivation is not an execution or a successful history receipt.
// Retain the stream rows; advance only the exact activation's delivery state.
// All ownership and admission checks precede mutation. Unadmitted deliveries
// are abandoned, not processed (including broker updates); retain the raw rows.
export async function retireUnexecutedMarketData(client: Redis, stop: StopRetirement): Promise<number> {
  const { userId, workflowId, activationId, graph, stopToken, route, pending } = stop;
  const ids = pending ? [...pending.ids].sort() : [];
  if (pending && (!ids.length || ids.length > MAX_STOP_ENTRIES || new Set(ids).size !== ids.length)) {
    throw new Error("Unexecuted stream batch exceeds stop retirement bounds");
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
    local function streamEvent(row)
      local values = row[2]
      if #values ~= 2 or values[1] ~= 'event' or #values[2] > 1048576 then return false end
      local parsed, event = pcall(cjson.decode, values[2])
      return parsed and type(event) == 'table' and type(event.data) == 'table'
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
        if #rows ~= 1 or not streamEvent(rows[1]) then return -1 end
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
    for _, row in ipairs(rows) do if not streamEvent(row) then return -1 end end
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
    throw new Error("Stream entries are not proven unexecuted deliveries");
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
