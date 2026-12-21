// Disposable, single-source trial only. This namespace grants no admission, ACK or L1 cleanup rights.
import { randomUUID } from "node:crypto";
import type Redis from "ioredis";
import { z } from "zod";
import { deriveEventIdentity, parseRedisEntryId } from "../../src/live/eventIdentity";
import { DATA, MAX_ROWS } from "../../src/live/history/LiveArchivePack";
import {
  digest, encodeLiveRecord, MAX_FRAME, MiB, scopeDigest, sequence, sha256, type LiveOutcome, type LiveScope,
} from "../../src/live/history/LiveHistoryCodec";

const { requireLocalFsync }: { requireLocalFsync(reply: unknown): void } =
  require("../../market-stream-service/redis-market.cjs");

const watermark = z.union([z.literal("0"), sequence]);
const size = z.number().int().min(0).max(DATA);
const checkpoint = z.object({
  scope: digest, policy: digest, revision: z.string().uuid(), captured: watermark, sealed: watermark,
  published: watermark, confirmed: watermark, reclaimed: watermark,
  pendingBytes: size, openBytes: size, oldest: z.number().int().nonnegative(), opened: z.number().int().nonnegative(),
  closed: z.boolean(), claim: z.string().max(16384).nullable(),
}).strict();
type State = z.infer<typeof checkpoint>;
const descriptor = z.object({ hash: digest, bytes: size.positive(), event: digest, run: z.string().uuid() }).strict();

// Compare the complete previous state (including a fresh fence) and perform just one mutating command.
// A process restarting after a lost reply must take a fresh durability barrier, even on a duplicate.
const change = `
local previous = redis.call('HGET', KEYS[1], 'state')
if (previous or '') ~= ARGV[1] or (not previous and redis.call('EXISTS', KEYS[1]) ~= 0)
  or redis.call('PTTL', KEYS[1]) >= 0 then return 0 end
redis.call('HSET', KEYS[1], 'state', ARGV[2], unpack(ARGV, 3))
return 1`;

function validate(state: State) {
  checkpoint.parse(state);
  const stages = [state.reclaimed, state.confirmed, state.published, state.sealed, state.captured].map(s => BigInt(s));
  if (stages.some((n, i) => i > 0 && n < stages[i - 1]) || stages[4] - stages[0] > BigInt(MAX_ROWS) ||
      state.openBytes > state.pendingBytes || (state.closed && state.sealed !== state.captured) ||
      (state.captured === state.reclaimed) !== (state.pendingBytes === 0)) throw new Error("Invalid live trial checkpoints");
}

export class TrialJournal {
  private readonly key: string;
  private previous = "";
  private current: State;

  constructor(private readonly client: Redis, readonly scope: LiveScope, policy: string) {
    const binding = scopeDigest(scope);
    this.key = "live-history:trial:{" + binding + "}";
    this.current = { scope: binding, policy: sha256(policy), revision: randomUUID(),
      captured: "0", sealed: "0", published: "0", confirmed: "0", reclaimed: "0",
      pendingBytes: 0, openBytes: 0, opened: 0, oldest: 0, closed: false, claim: null };
  }

  get state(): Readonly<State> { return this.current; }

  async open(resume: boolean) {
    if (resume) {
      const raw = await this.client.hget(this.key, "state");
      if (!raw || raw.length > 32768) throw new Error("Missing trial state");
      const stored = checkpoint.parse(JSON.parse(raw));
      if (stored.scope !== this.current.scope || stored.policy !== this.current.policy) throw new Error("Trial mismatch");
      validate(stored);
      this.current = stored;
      this.previous = raw;
    }
    await this.commit({});
  }

  private async commit(update: Partial<State>, fields: (string | Buffer)[] = []) {
    const next = { ...this.current, ...update, revision: randomUUID() };
    validate(next);
    const raw = JSON.stringify(next);
    if (await this.client.eval(change, 1, this.key, this.previous, raw, ...fields) !== 1) {
      throw new Error("Trial ownership changed");
    }
    requireLocalFsync(await this.client.call("WAITAOF", 1, 0, 2000));
    if (await this.client.hget(this.key, "state") !== raw) throw new Error("Unconfirmed trial transition");
    this.current = next;
    this.previous = raw;
  }

  async append(input: LiveOutcome, now: number) {
    const s = this.state;
    const mapped = await this.client.hget(this.key, "entry:" + input.entry);
    const slot = mapped === null ? String(BigInt(s.captured) + 1n) : sequence.parse(mapped);
    const frame = encodeLiveRecord(this.scope, slot, input);
    const hash = sha256(frame);
    if (mapped !== null) {
      if (BigInt(mapped) > BigInt(s.captured) || (await this.describe(slot)).hash !== hash) {
        throw new Error("Conflicting trial redelivery");
      }
      await this.commit({});
      return slot;
    }
    // Only the contiguous mock trace uses ordinal-0 IDs. Never assume this on a real Redis stream.
    if (s.closed || input.entry !== slot + "-0" || s.claim || s.published !== s.reclaimed ||
        s.pendingBytes + frame.length > DATA || (s.pendingBytes && frame.length > 4 * MiB)) {
      throw new Error("Trial capture blocked");
    }
    const entry = parseRedisEntryId(input.entry);
    if (!entry) throw new Error("Missing trial entry");
    const { eventId, runId } = deriveEventIdentity(this.scope.source.provenance, entry);
    const meta = JSON.stringify({ hash, bytes: frame.length, event: eventId, run: runId });
    await this.commit({ captured: slot, pendingBytes: s.pendingBytes + frame.length, openBytes: s.openBytes + frame.length,
      oldest: s.pendingBytes ? s.oldest : now, opened: s.openBytes ? s.opened : now },
    ["entry:" + entry, slot, "meta:" + slot, meta, "full:" + slot, frame]);
    return slot;
  }

  async describe(slot: string) {
    const entry = parseRedisEntryId(sequence.parse(slot) + "-0");
    if (!entry) throw new Error("Invalid mock source entry");
    const [value, mapped] = await this.client.hmget(this.key, "meta:" + slot, "entry:" + entry);
    if (!value || value.length > 512) throw new Error("Missing live trial descriptor");
    const meta = descriptor.parse(JSON.parse(value));
    const identity = deriveEventIdentity(this.scope.source.provenance, entry);
    if (identity.eventId !== meta.event || identity.runId !== meta.run || mapped !== slot) throw new Error("Trial source mapping lost");
    return meta;
  }

  async frames(first: string, last: string) {
    const frames: Buffer[] = [];
    let remaining = DATA;
    for (let i = BigInt(first); i <= BigInt(last); i++) {
      const meta = await this.describe(String(i));
      if (frames.length >= MAX_ROWS || meta.bytes > MAX_FRAME || meta.bytes > remaining) throw new Error("Trial over budget");
      const field = "full:" + i;
      if (await this.client.hstrlen(this.key, field) !== meta.bytes) throw new Error("Invalid trial length");
      const frame = await this.client.hgetBuffer(this.key, field);
      if (!frame || frame.length !== meta.bytes || sha256(frame) !== meta.hash) throw new Error("Invalid trial FULL");
      frames.push(frame);
      remaining -= frame.length;
    }
    if (DATA - remaining !== this.state.pendingBytes) throw new Error("Trial staging mismatch");
    return frames;
  }

  async seal(close: boolean) {
    const s = this.state;
    await this.commit({ sealed: s.captured, openBytes: 0, closed: close || s.closed });
  }

  async claim(json: string) {
    await this.commit({ claim: json });
  }

  async publish(first: string, last: string, json: string) {
    if (this.state.claim !== json || BigInt(first) !== BigInt(this.state.published) + 1n ||
        last !== this.state.sealed) throw new Error("Stale trial publication");
    await this.commit({ published: last }, ["pack:" + first, json]);
  }

  async published(first: string) {
    const raw = await this.client.hget(this.key, "pack:" + sequence.parse(first));
    if (!raw) throw new Error("Missing trial catalog entry");
    return raw;
  }

  async confirm(first: string, json: string) {
    if (this.state.claim !== json || await this.published(first) !== json) throw new Error("Trial receipt mismatch");
    await this.commit({ confirmed: this.state.published }, ["receipt:" + first, sha256(json)]);
  }

  async checkReceipt(first: string, json: string) {
    if (await this.published(first) !== json || await this.client.hget(this.key, "receipt:" + first) !== sha256(json)) {
      throw new Error("Unconfirmed trial receipt");
    }
  }

  async reclaim(first: string, json: string) {
    if (this.state.claim !== json || this.state.confirmed !== this.state.captured) throw new Error("Trial still pending");
    await this.checkReceipt(first, json);
    while (this.state.reclaimed !== this.state.confirmed) {
      let end = BigInt(this.state.reclaimed);
      let pendingBytes = this.state.pendingBytes;
      const fields: string[] = [];
      while (end < BigInt(this.state.confirmed) && fields.length < 128) {
        const slot = String(++end);
        pendingBytes -= (await this.describe(slot)).bytes;
        fields.push("full:" + slot, "");
      }
      // Retain compact mappings and descriptors. Release only these already receipted payloads.
      await this.commit({ reclaimed: String(end), pendingBytes, ...(pendingBytes === 0 && { claim: null }) }, fields);
    }
  }
}
