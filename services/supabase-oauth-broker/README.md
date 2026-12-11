# Coreza Supabase OAuth broker

This setup-only service runs locally on Windows or POSIX, or on a hosted POSIX
server, with Node.js 22.13+ and built-in SQLite. Trading
processes do not use it. It holds the OAuth client secret, exchanges and refreshes
tokens, and hands them back to the local installer. It never receives the database
password or project runtime keys.

The setup wizard defaults directly to the official Supabase CLI browser sign-in.
To use this broker, explicitly set `COREZA_SETUP_SUPABASE_AUTH_MODE=oauth`
before launching the wizard. The normal wizard does not display an authentication-method selector.
See the [setup guide](../../docs/SETUP.md) for CLI login and manual PAT setup.

## Single-user local setup

Register your own Supabase Management OAuth app with the exact redirect URL:

```text
http://localhost:8787/v1/supabase/connect/callback
```

Use the literal hostname `localhost` in the callback: the Supabase
authorization endpoint rejected HTTP with `127.0.0.1` during local validation.
The broker still listens only on 127.0.0.1. Use the scopes below and register
with owner approval and **All projects** for new project creation. **Let them
choose** can block authorization of an empty organization and cannot be switched
back to All projects on the same app. A GitHub repository URL can be used as
the application website. No website hosting or cloud broker is needed.
Leave `COREZA_SETUP_OAUTH_BROKER_URL` unset and run:

```sh
node setup/setup.js --wizard
```

Paste the Client ID and Client Secret into the local browser wizard. The
secret field is masked and the prompted app credentials are not written to disk
or the parent environment. To skip prompts, optionally supply
`SUPABASE_OAUTH_CLIENT_ID` and `SUPABASE_OAUTH_CLIENT_SECRET` privately in the
setup process environment (not a runtime `.env`, frontend, source or artifact).
Use the same credentials for later maintenance; non-wizard OAuth maintenance
still requires them in the environment.

The installer automatically starts its broker on 127.0.0.1:8787 (must be free),
authenticates local POST requests with a per-process capability and keeps session
SQLite data in memory. It stops the broker on completion, failure or parent exit.
The existing setup-only token retention and refresh logic is unchanged; supply
the same app credentials for explicit maintenance of a local OAuth installation.
Normal Coreza startup needs neither the broker nor its credentials. Do not share
or distribute a local confidential client secret. Hosted mode remains available
for future public distribution.

## Register the apps for hosted mode

Register separate staging and production apps under Supabase **Organization
Settings → OAuth Apps**. Configure the authorization-code grant with PKCE S256,
confidential client authentication, and this exact callback on each app:

```text
https://<coreza-oauth-host>/v1/supabase/connect/callback
```

Use the Supabase dashboard's publishing and approval process for users outside
the registering organization. Choose the option that permits all current and
future projects for Automatic setup. A grant restricted to an existing project
is suitable only if that exact project is selected. The installer verifies the
returned scopes and project list and checks the authorized organization through
the Management API.

| Scope | Installer use |
| --- | --- |
| `organizations:read` | Authorized organization, plan, regions and entitlements |
| `projects:read` | Project identity, listing and service health |
| `projects:write` | Explicitly approved project creation. Supabase bundles other project writes with this scope. |
| `secrets:read` | List and reveal project API keys |
| `secrets:write` | Create an approved missing key. Supabase bundles other key writes with this scope. |
| `database:read` | Read-only schema and ledger checks and CLI pooler metadata |

No storage or Auth writes, Edge Function privileges, or resource deletion are
requested. Check the actual Management API status for each operation during
staging. The pinned CLI can perform optional configuration probes, and API
access for those probes must be verified with the real grant.
[Supabase OAuth integration](https://supabase.com/docs/guides/integrations/build-a-supabase-oauth-integration)
[Scope reference](https://supabase.com/docs/guides/integrations/build-a-supabase-oauth-integration/oauth-scopes)

## Deploy

1. Choose a Coreza-controlled HTTPS host. Run one broker instance behind a TLS
   reverse proxy that forwards the registered public Host header to the local
   listener. Set the host as `COREZA_OAUTH_PUBLIC_ORIGIN`. Serve HTTPS only and
   configure route limits at the proxy as well as the broker's aggregate limits.
2. Use the hosting secret manager to inject `SUPABASE_OAUTH_CLIENT_SECRET` and
   `COREZA_OAUTH_SESSION_KEY`. The latter is 32 cryptographically random bytes in
   base64. Set the public client ID and use a private writable disk for
   `COREZA_OAUTH_DATA_DIR` outside the checkout. Run the process as a dedicated
   non-root user. See the environment example for names.
3. Start `node services/supabase-oauth-broker/server.cjs` and probe `GET /health`.
   The process listens on loopback and expects the reverse proxy for TLS. Use an
   origin-only URL in `COREZA_SETUP_OAUTH_BROKER_URL` for local installer runs.
4. Disable callback query-string logging and body/header logging throughout the
   proxy, app host, and monitoring services. Use aggregate route, status, and
   latency metrics. Keep the transient SQLite directory out of backups and
   artifacts. Encrypted handoffs expire after ten minutes and are deleted after
   acknowledgement or cancellation.

Assign an owner for the DNS, hosting, app registration, and rotation. Review
actual provider pricing before deployment. Rotate broker secrets in staging
first. Changing the encryption key invalidates existing encrypted handoffs.
After a client-secret change, verify exchange and refresh against the registered
app. A lost or rejected refresh requires the user to reconnect.

The configured app, hosted broker, provider authorization, CLI migration
compatibility, and disposable-project verification are release prerequisites.
No hosting or app registration is included in this repository. The offline
OAuth client fixtures can be run with `node --test setup/test/supabase-oauth.test.js`.
