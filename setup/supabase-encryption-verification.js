const { createDecipheriv, hkdfSync } = require("node:crypto");

const MAX_CREDENTIALS = 256;
const MAX_CIPHERTEXT_TEXT = 32 * 1024;
const MAX_CREDENTIAL_RESPONSE = MAX_CREDENTIALS * (MAX_CIPHERTEXT_TEXT + 512);
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const utf8 = new TextDecoder("utf-8", { fatal: true });

function decodeBase64(value, limit) {
  if (typeof value !== "string" || value.length > limit) return undefined;
  const normalized = value.replace(/[ \t\r\n]/g, "").replace(/-/g, "+").replace(/_/g, "/");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)) return undefined;
  const bytes = Buffer.from(normalized, "base64");
  const canonical = bytes.toString("base64");
  if (normalized === canonical || normalized === canonical.replace(/=+$/, "")) return bytes;
  bytes.fill(0);
}

function validMasterKey(value) {
  const key = decodeBase64(value, 128);
  const valid = key?.length === 32;
  key?.fill(0);
  return valid;
}

// Runtime credential encryption historically used Node's permissive Base64
// decoder. Mirror that behavior only for recovery against existing ciphertext;
// do not treat a malformed or short candidate as a valid new master key.
function decodeLegacyMasterKey(value) {
  if (typeof value !== "string" || !value.trim() || value.length > 128) return undefined;
  const bytes = Buffer.from(value, "base64");
  if (bytes.length) return bytes;
  bytes.fill(0);
}

function isLegacyMasterKey(value) {
  if (validMasterKey(value)) return false;
  const key = decodeLegacyMasterKey(value);
  const valid = !!key?.length;
  key?.fill(0);
  return valid;
}

function decodeTripletField(value, limit) {
  if (typeof value !== "string" || value.length > limit) return undefined;
  if (value.startsWith("\\x")) {
    const hex = value.slice(2);
    return /^(?:[0-9a-f]{2})+$/i.test(hex) ? Buffer.from(hex, "hex") : undefined;
  }
  return decodeBase64(value, limit);
}

function validateCredentialRows(rows) {
  if (!Array.isArray(rows) || rows.length > MAX_CREDENTIALS) {
    throw new Error(`Cannot verify the project's encrypted credentials within the ${MAX_CREDENTIALS}-record setup limit. Use a supported recovery procedure.`);
  }
  let prior;
  for (const row of rows) {
    if (!row || Object.keys(row).length !== 11 ||
        typeof row.id !== "string" || !uuid.test(row.id) || (prior && row.id <= prior) ||
        typeof row.user_id !== "string" || !uuid.test(row.user_id) || row.oversized !== false || row.wrapped !== false ||
        row.is_encrypted !== true || row.enc_version !== 2 ||
        row.key_ref !== "user:v2" || row.key_algo !== "AES-256-GCM" ||
        !decodeTripletField(row.enc_payload, MAX_CIPHERTEXT_TEXT)?.length ||
        decodeTripletField(row.iv, 64)?.length !== 12 || decodeTripletField(row.auth_tag, 64)?.length !== 16) {
      throw new Error("The project contains malformed or unsupported encrypted credentials. Restore compatible records through your credential recovery procedure before rerunning setup.");
    }
    prior = row.id;
  }
  return rows;
}

function authenticates(row, master) {
  const key = Buffer.from(hkdfSync("sha256", master, `coreza-salt-${row.user_id}`, "coreza-credentials-v1", 32));
  let plaintext;
  let final;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, decodeTripletField(row.iv, 64), { authTagLength: 16 });
    decipher.setAuthTag(decodeTripletField(row.auth_tag, 64));
    plaintext = decipher.update(decodeTripletField(row.enc_payload, MAX_CIPHERTEXT_TEXT));
    try { final = decipher.final(); } catch { return false; }
    // GCM emits all plaintext from update(). Require a valid credential object after tag verification.
    try {
      const payload = JSON.parse(utf8.decode(plaintext));
      if (final.length === 0 && payload && typeof payload === "object" && !Array.isArray(payload)) return true;
    } catch { /* Report a fixed message without plaintext or parser diagnostics. */ }
    throw new Error("An encrypted credential contains an unsupported payload. Restore a valid record before rerunning setup.");
  } finally {
    key.fill(0);
    plaintext?.fill(0);
    final?.fill(0);
  }
}

function verifyCredentialKey(rows, value, { allowLegacy = false } = {}) {
  const legacyRecovery = allowLegacy && rows.length > 0;
  const master = decodeBase64(value, 128) ?? (legacyRecovery ? decodeLegacyMasterKey(value) : undefined);
  try {
    if (master?.length !== 32 && !(legacyRecovery && master?.length)) return false;
    let verified = 0;
    for (const row of rows) {
      if (authenticates(row, master)) verified++;
    }
    if (verified > 0 && verified < rows.length) {
      throw new Error("The project contains encrypted credentials with mixed keys or corrupted data. Restore a consistent set before rerunning setup.");
    }
    return verified === rows.length;
  } finally {
    master?.fill(0);
  }
}

module.exports = {
  MAX_CREDENTIALS, MAX_CIPHERTEXT_TEXT, MAX_CREDENTIAL_RESPONSE,
  validateCredentialRows, validMasterKey, isLegacyMasterKey, verifyCredentialKey,
};
