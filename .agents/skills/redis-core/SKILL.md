---
name: redis-core
description: Core Redis modeling guidance — choose the right data structure (String, Hash, List, Set, Sorted Set, JSON, Stream, Vector Set) and use consistent colon-separated key names. Use when designing a Redis data model, caching objects, deciding between Hash and JSON, building counters, leaderboards, membership sets, or session stores, or when reviewing/cleaning up Redis key naming. Also use when reviewing Coreza Redis Streams, BullMQ, atomic state transitions, ownership/fencing, retention, or persistence and recovery semantics.
license: MIT
metadata:
  author: Redis, Inc.
  version: "0.1.0"
---

# Redis Core

## Coreza integration (local addition)

Upstream: https://github.com/redis/agent-skills/tree/74708dab4b3f81a9845803c3f642a4f7d443af69/skills/redis-core (MIT; see LICENSE). Follow applicable AGENTS.md and compatible user instructions. This section adds Coreza-specific constraints to the upstream modeling guidance; it does not authorize changing runtime behavior.

- Inspect the current Redis client, deployed Redis version/topology, key builders, data lifecycle, and relevant architecture/implementation plan before recommending a change. Reuse canonical helpers and existing queue/stream contracts; don't rename keys, alter serialization, migrate data or replace BullMQ solely for style or generic data-structure advice. Confirm command, module and client support (including field expiration, JSON, vector types and Redis Functions) before proposing them.
- Distinguish cache, ephemeral session state, queue, event log, durable checkpoint and authoritative trading state. Preserve existing AGENTS.md scope and lifecycle rules, including the explicit $vars isolation and no-checkpoint/handoff constraints. Bound memory/retention by workload and correctness requirements; never apply an arbitrary TTL or trimming rule to pending work, authoritative state, deduplication receipts or fencing state. Key names and prefixes are not authorization: derive tenant/workflow/activation identity from trusted context, use existing canonical encoding, and verify cross-tenant isolation.
- For concurrency-sensitive operations, identify the actual atomic boundary and ownership invariant. Use the existing qualified atomic primitive (e.g. Lua, transaction with WATCH, or conditional command) only when supported and appropriate; compare owner and fencing epoch at the protected write, not merely lock acquisition. Never treat pipelining as atomicity, a lease as proof of current ownership, or retries as exactly-once delivery. In cluster deployments verify all keys of an atomic operation share the required hash slot; avoid hot-slot concentration and preserve existing key compatibility. Design expiry/release to reject stale owners.
- For Streams and BullMQ, inspect consumer/group topology, ordering, pending/reclaim policy, duplicate/retry handling, backpressure, acknowledgment and retention. Acknowledge only after the required durable effect or explicitly defined safe boundary; distinguish acceptance, execution and persistence. Do not trim unread/pending required events or substitute Pub/Sub for replayable work. Avoid modifying BullMQ internal keys or bypassing its API. Treat Redis persistence, replication and failover guarantees as deployment-dependent; atomic execution or a successful write alone does not establish crash durability. Verify configured persistence and recovery behavior before claiming a guarantee. Preserve required execution and financial semantics.
- Use existing performance and security skills when relevant. Measure Redis round trips, command latency, memory, queue/stream lag and recovery behavior before and after changes. Test normal, duplicate, concurrent, stale-owner, timeout, reconnect, crash and failover scenarios as relevant on isolated local/test instances; report unverified cases. Avoid KEYS or unbounded scans in hot paths; use bounded iteration and existing observability without leaking secrets or payloads.
- Review-only tasks are read-only. Do not connect to production Redis, execute destructive commands (including FLUSH*, broad deletes or unsafe trimming), change Redis configuration, install packages, enable external MCP services, or run live broker workflows as part of this skill. Use synthetic data and approved isolated test environments. Report evidence, version/topology assumptions, exact checks, missing guarantees and smallest effective changes; no claims of production readiness without verification.

Foundational guidance for modeling data in Redis. Covers data-type selection and key-name conventions — the two decisions that most directly drive memory, performance, and maintainability.

## When to apply

- Caching objects, sessions, or per-user state.
- Counters, leaderboards, recent-items lists, unique-membership sets.
- Reviewing or refactoring Redis key names.
- Deciding between a Redis Hash and a JSON document for an entity.

## 1. Choose the right data structure

Pick the type that matches the *access pattern*, not just the shape of the data.

| Use case | Recommended type | Why |
|---|---|---|
| Simple values, counters | String | Atomic `INCR`/`DECR`, `SET`/`GET` |
| Object with independently updated fields | Hash | Per-field reads/writes, no whole-object rewrite |
| Queue, recent-N items | List | O(1) push/pop at ends |
| Unique items, membership checks | Set | O(1) `SADD`/`SISMEMBER`/`SCARD` |
| Rankings, score-based ranges | Sorted Set | Score-ordered; `ZADD`/`ZRANGE`/`ZRANK` |
| Nested / hierarchical data | JSON | Path-level updates, nested arrays, RQE indexing |
| Event log, fan-out messaging | Stream | Persistent, consumer groups |
| Vector similarity | Vector Set | Native vector storage with HNSW |

**Common anti-pattern:** stuffing a flat object into a serialized string. Updating one field means fetch + parse + mutate + rewrite. Use a Hash instead.

See [references/choose-data-structure.md](references/choose-data-structure.md) for full rationale and Python/Java examples.

## 2. Use consistent key names

Use `colon-separated` segments with a stable hierarchy:

```
{entity}:{id}:{attribute}
user:1001:profile
user:1001:settings
order:2024:items
session:abc123
article:987:likes
game:space-invaders:leaderboard
```

Rules of thumb:

- **Lowercase, colon-separated.** No spaces, no mixed casing (`User_1001_Profile` is bad).
- **Keep keys short but readable** — keys live in memory and appear in every command.
- **Don't use full URLs or long strings as keys.** Extract a short identifier, or use a hash digest of the URL.
- **Prefix for multi-tenancy** (`tenant:42:user:7:cart`) so scans and ACLs can target a tenant cleanly.
- **Be consistent.** Pick one convention per service and apply it across all keys.

See [references/key-naming.md](references/key-naming.md) for cleanup examples and edge cases.

## References

- [Redis: Choosing the right data type](https://redis.io/docs/latest/develop/data-types/compare-data-types/)
- [Redis: Keys](https://redis.io/docs/latest/develop/use/keyspace/)
