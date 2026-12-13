# Coreza encryption and credential lifecycle review

These are review targets, not a certification or mandate to redesign. Reconfirm
paths and behavior at the actual task ref.

## Source anchors

Inspect coreza-backend/src/utils/ClientEncryption.ts, credentialManager.ts,
credentialCache.ts, crypto.ts, oauthTokenManager.ts, oauthTokenLifecycle.ts,
coreza-backend/src/routes/credentials.ts, broker.ts and oauth.ts, services/oauthService.ts,
setup/supabase-encryption-verification.js, setup/setup-secrets.js, setup/backendEnv.js,
relevant Supabase migrations/RLS, frontend forms/API clients, market-stream-service
and worker callsites. Discover alternate readers/writers; names are not exhaustive.

Previously observed design: application AES-256-GCM, HKDF-SHA256 per-user keys
derived from COREZA_ENCRYPTION_KEY, random 96-bit IVs, 128-bit tags, encrypted
user_credentials triplets (enc_payload, iv, auth_tag), enc_version=2 and
key_ref=user:v2. CredentialCache uses plaintext L1 memory and separately derived
encryption for Redis L2. HMAC signing and OAuth refresh have separate purposes.
This does not establish security, deployment, rotation support or separately
wrapped data encryption keys.

## Controls

- Master key: verify CSPRNG generation, entropy (prefer 32 random bytes for new keys), decoding/validation and consistent configuration across authorized services. Preserve compatibility with existing valid keys. Do not reject recoverable legacy keys or regenerate missing keys over existing ciphertext. Trace setup, backup, deployment, container and Vite build boundaries. Never expose the master key via public environment prefixes, client code or API responses. Root compromise affects derived keys.
- HKDF: verify input material, salt, info, output size, context encoding and consistency. Bind authenticated user identity and separate credential/cache/signing purposes. HKDF salt need not be secret; password-salt rules do not directly apply.
- AEAD: check AES-GCM key/IV/tag lengths, CSPRNG nonce generation, per-key uniqueness and aggregate usage limits, tag verification before plaintext use, strict parsing and bounded inputs. Fail closed on crypto errors; no plaintext or silent key fallback. Use independent known-answer vectors where applicable.
- Identity binding: evaluate ciphertext authentication against intended user, service, stable credential ID, format/version and Redis cache identity. Consider AAD and same-user substitution. Adding AAD requires compatible versioned migration; absence alone does not confirm exploitability.
- Supabase: trace all writers/readers, owner predicates, RLS, service-role bypass and metadata-only responses; include direct APIs, OAuth upserts, exports and backups. App encryption and database at-rest encryption do not replace authorization.
- Redis/memory: verify L2 encryption, key separation/binding, TTL, cache namespaces, update/delete/refresh invalidation across instances, stale repopulation races and failure handling. Minimize L1 plaintext lifetime/access; JavaScript cannot guarantee zeroization. Inspect queues, streams and crash diagnostics.
- OAuth/brokers: check refresh persistence, ownership, concurrent refresh, scope, revoke/reconnect, cache invalidation, TLS verification and provider-specific HMAC canonicalization. Signing is not encryption. Use synthetic signing vectors; preserve paper/live behavior and never test against real accounts.
- Leakage: trace node config, workflow persistence, history, pins, outputs, errors, exports, telemetry, logs, AI prompts/tool outputs, browser bundles and responses. Prefer credential references and metadata, never plaintext diagnostic fixtures.
- Rotation/recovery: distinguish format version, key identity and provider credential rotation. Verify key inventory, legacy read compatibility, write version, secure retention, resumable/idempotent migration, concurrency with refresh/delete, invalidation, rollout, restore, rollback and retirement gates. Keep old decrypt capability until recovery/migration verified. Compromised master keys may require provider credential rotation too. No automatic rotation or hosted operations.
- Verification: synthetic wrong-key, cross-user/record substitution, tampered IV/tag/ciphertext/AAD, malformed/truncated/oversized records, unknown versions, restart, upgrade/rollback, cache and OAuth races as relevant. Verify integration across all readers/writers and existing v2 fixture compatibility. Report missing deployed evidence.

## Authoritative guidance

- OWASP Cryptographic Storage: https://cheatsheetseries.owasp.org/cheatsheets/Cryptographic_Storage_Cheat_Sheet.html
- OWASP Key Management: https://cheatsheetseries.owasp.org/cheatsheets/Key_Management_Cheat_Sheet.html
- OWASP Secrets Management: https://cheatsheetseries.owasp.org/cheatsheets/Secrets_Management_Cheat_Sheet.html
- NIST SP 800-38D: https://csrc.nist.gov/pubs/sp/800/38/d/final
- RFC 5869: https://www.rfc-editor.org/rfc/rfc5869
- Node.js crypto: https://nodejs.org/api/crypto.html
- Supabase RLS: https://supabase.com/docs/guides/database/postgres/row-level-security

Consult applicable published guidance; do not claim compliance. Prefer minimal
evidence-based improvements. Consider KMS, envelope encryption or a vault only
if the threat model and operational tradeoffs justify them.
