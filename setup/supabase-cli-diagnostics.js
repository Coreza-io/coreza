// Never expose untrusted CLI text: it can contain database URLs, passwords, API keys,
// bearer tokens, SQL or npm configuration. Only return static diagnostic categories.
const LIMIT = 16 * 1024;
const RULES = [
  ["cli-cache", /npx.*(?:cancel(?:l)?ed|missing packages)|npm (?:error|err!).*(?:cancel(?:l)?ed|enoent)|missing packages and no yes option|no matching supabase cli binary package|could not determine executable to run|npm (?:error|err!) code (?:enotcached|e404)/i,
    "Pinned Supabase CLI could not be launched from npm's local package/cache. Check npm availability and rerun setup to prepare CLI 3.0.0."],
  ["cli-launch", /is not recognized as an internal or external command|command not found|cannot find module|spawn .*enoent|unsupported (?:platform|architecture)/i,
    "CLI executable or platform dependency could not be found. Check Node.js, npm, PATH and the pinned Supabase CLI."],
  ["database-auth", /password authentication failed|sqlstate\s*28p01|\b28p01\b|invalid password|no password supplied|sasl authentication failed/i,
    "PostgreSQL authentication was rejected. Verify the current database password for this project."],
  ["api-auth", /authorization failed for the access token|invalid access token|access token not provided|invalid jwt|unauthorized|forbidden|insufficient (?:scope|permissions)|(?:http|status(?: code)?)\s*[:=( ]*\s*(?:401|403)\b/i,
    "Supabase authorization was rejected. Verify account permissions and reauthenticate if needed; do not reset the database password."],
  ["project-state", /project is paused|project not found|project.*not active|anon key not found/i,
    "Supabase reported an unavailable project or missing project API keys. Verify project readiness and keys in the dashboard."],
  ["migration-history", /remote migration versions not found in local migrations directory/i,
    "The project has migration history entries without matching local files. Restore the matching migration files and review the existing-project upgrade in docs/SETUP.md."],
  ["network", /econnrefused|econnreset|etimedout|enotfound|eai_again|certificate (?:has expired|verify failed)|unable to verify.*certificate|self.signed certificate|failed to fetch|network error|network request failed|connection refused|connection timed out|could not resolve host|tls handshake|socket hang up|ipv6 is not supported on your current network/i,
    "A network, DNS or TLS error was reported. Check connectivity, firewall, proxy and trusted certificates; do not disable TLS verification."],
  ["local-files", /permission denied|access is denied|eacces|eperm|enospc|cannot create|failed to write|failed to read|read.only file system|file is being used by another process/i,
    "The CLI reported a local file or permission error. Check checkout access, available disk space and file locks."],
  ["cli-config", /unknown (?:flag|option|argument)|unrecognized (?:flag|option|argument)|unexpected argument|invalid (?:config|toml)|failed to (?:parse|load).*config|config.*(?:parse error|validation failed)|(?:flag|option).*not recognized/i,
    "The CLI rejected an argument or configuration. Check the pinned CLI version and Coreza's Supabase configuration."],
  ["api-response", /unexpected error retrieving remote project status|failed to retrieve remote project status|unexpected.*(?:api|response)|schemaerror|schema error|failed to decode|invalid response|(?:http|status(?: code)?)\s*[:=( ]*\s*(?:429|5\d\d)\b/i,
    "The Supabase Management API returned an unexpected response or was unavailable. Check project status and retry later if appropriate."],
];
function createCliDiagnostics() {
  let stdout = Buffer.alloc(0);
  let stderr = Buffer.alloc(0);
  const append = (prior, chunk) => {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (bytes.length >= LIMIT) return Buffer.from(bytes.subarray(bytes.length - LIMIT));
    const keep = Math.min(prior.length, LIMIT - bytes.length);
    return Buffer.concat([prior.subarray(prior.length - keep), bytes], keep + bytes.length);
  };
  return {
    stdout(chunk) { stdout = append(stdout, chunk); },
    stderr(chunk) { stderr = append(stderr, chunk); },
    finish() {
      // Strip terminal color escapes only for matching; never return or print input text.
      const output = (stderr.toString("utf8") + "\n" + stdout.toString("utf8"))
        .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
      stdout.fill(0);
      stderr.fill(0);
      stdout = stderr = Buffer.alloc(0);
      for (const [category, pattern, message] of RULES) {
        if (pattern.test(output)) return { category, message };
      }
      return { category: "unknown", message: "CLI returned an unclassified error. Raw output is withheld because it may contain credentials. Check the selected project and CLI installation; report this diagnostic category to Coreza." };
    },
  };
}
module.exports = { createCliDiagnostics };
