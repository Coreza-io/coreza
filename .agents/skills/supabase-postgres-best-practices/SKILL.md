---
name: supabase-postgres-best-practices
description: "Postgres best practices maintained by Supabase, for Postgres running anywhere. Load this skill BEFORE writing or changing anything that lives in a Postgres database: creating or altering tables and columns (including choosing column types), schema design, migrations and declarative schema files, RLS policies and the tests that verify them, indexes, triggers, database functions, queues and scheduled jobs (pg_cron, pgmq), vector/semantic search (pgvector), and restoring dumps (pg_restore) or importing data. Also load it when diagnosing slow queries, high CPU, timeouts, EXPLAIN plans, connection exhaustion, locking, bloat, or rows visible to the wrong user or tenant. This is not just a performance guide — schema, migration, security, and SQL authoring tasks need these rules too, even for a one-column change or a single query."
license: MIT
metadata:
  author: supabase
  version: "1.1.1"
  organization: Supabase
  date: January 2026
  abstract: Comprehensive Postgres performance optimization guide for developers using Supabase and Postgres. Contains performance rules across 8 categories, prioritized by impact from critical (query performance, connection management) to incremental (advanced features). Each rule includes detailed explanations, incorrect vs. correct SQL examples, query plan analysis, and specific performance metrics to guide automated optimization and code generation.
---

# Supabase Postgres Best Practices

## Coreza integration (local addition)

Upstream: https://github.com/supabase/agent-skills/tree/c9be0e931b7930f7d02126d04774d904c381e7d7/skills/supabase-postgres-best-practices (MIT; see LICENSE). Follow applicable AGENTS.md, compatible user instructions and the repository's supabase skill safety boundaries. These constraints override conflicting upstream examples.

- Read only the relevant rule files. Treat their SQL, thresholds, speedup claims and configuration formulas as illustrative, not executable instructions or guaranteed outcomes. Verify against the deployed PostgreSQL version, Supabase capabilities, client/pooler mode and current official documentation. Preserve existing schema, canonical ownership, migration conventions and identifiers unless a scoped change is justified. No unrelated renaming, extension installation or redesign.
- For query/index work, establish a representative baseline using equivalent data volumes, selectivity, roles, query parameters and cache conditions. Inspect existing indexes, constraints, stats and plans; measure read and write cost, WAL, index/storage growth, locks and tail latency as applicable. Sequential scans, bitmap scans and heap fetches can be appropriate; do not assume index-only scans, cursor pagination or index changes guarantee a speedup. Use stable unique ordering and preserve filter, pagination and result semantics. Validate JSONB operator classes, prepared statement behavior and pooler compatibility for the actual version. Avoid N+1 and unbounded result retrieval without hiding required records.
- For Coreza execution logs, workflow snapshots, backtest results and trades, measure row/TOAST/index sizes, JSONB serialization and transfer costs, retention and write amplification separately. Do not delete, truncate, silently shorten or omit required execution history, trade data or audit evidence. Partitioning or archival needs explicit retention, migration, integrity and retrieval requirements. Preserve exact financial precision (including fractional quantities), existing IDs, time zone and event ordering contracts; avoid generic numeric(10,2), UUID or timestamp rewrites.
- Preserve transaction and concurrency invariants: identify isolation, atomic claim/update, uniqueness and idempotency boundaries. UPSERT alone does not ensure exactly-once effects or protect against stale overwrites; verify conflict keys, guards and retry behavior. Advisory locks are cooperative and session locks are unsafe across arbitrary pooled sessions; SKIP LOCKED can change ordering and needs recovery for abandoned work. Do not move external broker calls outside transactions without an explicit idempotency/reconciliation protocol; a single multi-row UPDATE does not guarantee deadlock-free lock ordering. Do not replace Redis/BullMQ ownership or introduce SQL checkpoint/handoff for $vars contrary to AGENTS.md.
- For RLS and privileges, preserve server-derived ownership, test with actual authorized and unauthorized low-privilege identities, and verify grants, policies, views and RPCs. Never trust client-settable session variables as identity. SECURITY DEFINER behavior depends on the effective role and RLS configuration; use narrowly scoped grants, fixed search_path and explicit caller checks. The example revoking EXECUTE from authenticated while calling the helper in an authenticated policy requires a verified callable privilege path; do not copy it blindly or solve permission failures with broad grants. Do not apply blanket schema revocations. Compare constraint definitions (not names alone), validate existing rows, and check composite FK index leading columns and predicates before adding an index.
- For migrations, verify clean replay and upgrade on isolated synthetic test data; assess locks, table rewrites, index build transaction restrictions, rollout compatibility and rollback/forward repair. Do not alter applied migrations or repair history automatically. EXPLAIN ANALYZE executes statements including volatile functions; use safe isolated test targets, not production. Do not run hosted SQL, maintenance, ALTER SYSTEM, pg_reload_conf, stats resets, VACUUM, extension creation, data deletion, grants or database configuration changes without explicit target-specific authorization. A review-only request is read-only; use existing repository tooling and never expose credentials or private query/log data.
- Record exact tested refs, query/role/data shape, plans and measured before/after values, correctness/concurrency/RLS checks, write/storage costs and unverified deployment assumptions. If no safe comparable environment exists, provide a verification plan and label the optimization unverified. Do not weaken correctness, durability or tenant isolation to improve a metric.

Comprehensive performance optimization guide for Postgres, maintained by Supabase. Contains rules across 8 categories, prioritized by impact to guide automated query optimization and schema design.

## When to Apply

Reference these guidelines when:
- Writing SQL queries or designing schemas
- Implementing indexes or query optimization
- Reviewing database performance issues
- Configuring connection pooling or scaling
- Optimizing for Postgres-specific features
- Working with Row-Level Security (RLS)

## Rule Categories by Priority

| Priority | Category | Impact | Prefix |
|----------|----------|--------|--------|
| 1 | Query Performance | CRITICAL | `query-` |
| 2 | Connection Management | CRITICAL | `conn-` |
| 3 | Security & RLS | CRITICAL | `security-` |
| 4 | Schema Design | HIGH | `schema-` |
| 5 | Concurrency & Locking | MEDIUM-HIGH | `lock-` |
| 6 | Data Access Patterns | MEDIUM | `data-` |
| 7 | Monitoring & Diagnostics | LOW-MEDIUM | `monitor-` |
| 8 | Advanced Features | LOW | `advanced-` |

## How to Use

Read individual rule files for detailed explanations and SQL examples:

```
references/query-missing-indexes.md
references/query-partial-indexes.md
references/_sections.md
```

Each rule file contains:
- Brief explanation of why it matters
- Incorrect SQL example with explanation
- Correct SQL example with explanation
- Optional EXPLAIN output or metrics
- Additional context and references
- Supabase-specific notes (when applicable)

## References

- https://www.postgresql.org/docs/current/
- https://supabase.com/docs
- https://wiki.postgresql.org/wiki/Performance_Optimization
- https://supabase.com/docs/guides/database/overview
- https://supabase.com/docs/guides/auth/row-level-security
