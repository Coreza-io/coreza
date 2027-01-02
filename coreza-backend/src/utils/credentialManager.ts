/**
 * Coreza - Open-source trading workflow automation platform
 * Copyright (C) 2026 Coreza-io
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License v3.0.
 *
 * See the LICENSE file for details.
 */

/**
 * Enhanced Credential Manager with envelope encryption support
 * Provides dual-read capability and secure migration path
 */

import crypto from "crypto";
import { supabase } from "../config/supabase";
import ClientEncryption from "./ClientEncryption";
import CredentialCache, { reportCredentialLookup } from "./credentialCache";
import type { CredentialLookupEvent } from "./credentialCache";
import { performance } from "perf_hooks";

export interface UserCredential {
  id: string;
  name: string;
  service_type: string;
  created_at: string;
  updated_at: string;
  is_encrypted: boolean;
  enc_version?: number;
  key_ref?: string;
}

export interface DecryptedCredential extends UserCredential {
  credentials: Record<string, any>;
}

export type CredentialVersion = Readonly<{ id: string; updatedAt: string }>;

export interface CredentialPayload {
  service_type: string;
  name: string;
  client: Record<string, any>;
  token: Record<string, any>;
  scopes?: string;
  meta?: {
    migrated_from_plaintext?: boolean;
    migrated_at?: string;
    created_with_envelope?: boolean;
  };
}

class CredentialManager {
  // --------------------------------------
  // Helpers
  // --------------------------------------

  /** Convert Supabase bytea (\\xHEX) or Buffer object → base64 string */
  private static bufferToBase64(buffer: any): string {
    if (!buffer) return "";

    if (typeof buffer === "string") {
      // bytea style: "\xDEADBEEF..."
      if (buffer.startsWith("\\x")) {
        const hex = buffer.slice(2);
        return Buffer.from(hex, "hex").toString("base64");
      }
      return buffer; // already a base64 or plain string
    }

    if (buffer?.type === "Buffer" && Array.isArray(buffer.data)) {
      // Some clients return { type: 'Buffer', data: [...] }
      const bytes = Buffer.from(buffer.data);
      const str = bytes.toString("utf8");
      if (str.startsWith("\\x")) {
        const hex = str.slice(2);
        return Buffer.from(hex, "hex").toString("base64");
      }
      // If it was raw binary, return base64
      return bytes.toString("base64");
    }

    // Fallback
    return String(buffer);
  }

  /** base64 → Postgres bytea hex literal */
  private static b64ToPgHex(b64: string): string {
    return `\\x${Buffer.from(b64, "base64").toString("hex")}`;
    // Note: store in a BYTEA column
  }

  /** HKDF-SHA256 derive 32-byte key from master (base64) and user scope */
  private static async deriveUserKey(
    masterKey: string,
    userId: string,
    context: string,
  ): Promise<Buffer> {
    const salt = Buffer.from(`coreza-salt-${userId}`, "utf8");
    const info = Buffer.from(`coreza-${context}-v1`, "utf8");
    const keyMaterial = Buffer.from(masterKey, "base64");
    const derivedKey = crypto.hkdfSync(
      "sha256",
      keyMaterial,
      salt,
      info,
      32,
    ) as Buffer | ArrayBuffer;
    return Buffer.isBuffer(derivedKey) ? derivedKey : Buffer.from(derivedKey);
  }

  /** Decrypt enc_version=2 (separate base64 fields) using HKDF-derived user key */
  private static async decryptData(
    userId: string,
    encPayloadB64: string,
    ivB64: string,
    tagB64: string,
  ): Promise<any> {
    try {
      const masterKey = process.env.COREZA_ENCRYPTION_KEY;
      if (!masterKey) throw new Error("Encryption key not available");

      const keyBuffer = await this.deriveUserKey(
        masterKey,
        userId,
        "credentials",
      );
      if (keyBuffer.byteLength !== 32) {
        throw new Error(
          `Invalid derived key length: ${keyBuffer.byteLength} (expected 32)`,
        );
      }

      const iv = Buffer.from(ivB64, "base64");
      const tag = Buffer.from(tagB64, "base64");
      const ciphertext = Buffer.from(encPayloadB64, "base64");

      if (iv.length !== 12) throw new Error(`Invalid IV length: ${iv.length}`);
      if (tag.length !== 16)
        throw new Error(`Invalid auth tag length: ${tag.length}`);
      if (ciphertext.length < 1) throw new Error("Ciphertext too short");

      const decipher = crypto.createDecipheriv("aes-256-gcm", keyBuffer, iv);
      decipher.setAuthTag(tag);
      const out = Buffer.concat([
        decipher.update(ciphertext),
        decipher.final(),
      ]);
      return JSON.parse(out.toString("utf8"));
    } catch (err: any) {
      throw new Error(
        `Failed to decrypt frontend data: ${err?.message ?? "Unknown error"}`,
      );
    }
  }

  // --------------------------------------
  // Reads
  // --------------------------------------

  /**
   * Get decrypted credentials (single). Use when executing a service.
   */
  static async getDecryptedCredentials(
    userId: string,
    serviceType: string,
    credentialName?: string,
    options?: {
      useCache?: boolean;
      lookupById?: boolean;
      includeVersion?: boolean;
      signal?: AbortSignal;
    },
  ): Promise<{ credentials?: any; created_at?: string; version?: CredentialVersion; error?: string }> {
    try {
      let query = supabase
        .from("user_credentials")
        .select("*")
        .eq("user_id", userId)
        .eq("service_type", serviceType)
        .order("updated_at", { ascending: false });

      if (credentialName) query = query.eq(options?.lookupById ? "id" : "name", credentialName);

      const { data, error } = await (options?.signal ? query.abortSignal(options.signal) : query);
      if (error)
        return { error: "Failed to fetch credentials" };
      if (!data || data.length === 0) return { error: "Credentials not found" };
      if ((!credentialName || options?.includeVersion) && data.length > 1) {
        return { error: "Multiple credentials found; specify credentialName" };
      }

      const credential = data[0] as any;
      const version = options?.includeVersion && typeof credential.id === "string" &&
        typeof credential.updated_at === "string" && Number.isFinite(Date.parse(credential.updated_at))
        ? { id: credential.id, updatedAt: credential.updated_at } : undefined;
      if (options?.includeVersion && !version) return { error: "Credential version unavailable" };
      let credentials: any | null = null;
      // Frontend v2 format (separate bytea/base64 fields)
      credential.is_encrypted &&
        credential.enc_version === 2 &&
        credential.key_ref === "user:v2";
      try {
        const encPayload = this.bufferToBase64(credential.enc_payload);
        const iv = this.bufferToBase64(credential.iv);
        const authTag = this.bufferToBase64(credential.auth_tag);
        credentials = await this.decryptData(userId, encPayload, iv, authTag);
      } catch (e: any) {
        console.error("Failed to decrypt frontend data:");
        return { error: "Frontend decryption failed" };
      }

      if (!credentials) return { error: "No valid credential data found" };
      if (!options?.lookupById && (options?.useCache ?? true)) {
        const cache = CredentialCache.getInstance();
        await cache.set(userId, serviceType, credentialName, credentials);
      }
      return { credentials, created_at: credential.created_at, ...(version && { version }) };
    } catch (error: any) {
      return { error: "Credential lookup failed" };
    }
  }

  /**
   * Retrieve and decrypt multiple records (for management UI).
   */
  static async getCredentialRecords(
    userId: string,
    serviceType: string,
    credentialName?: string,
  ): Promise<DecryptedCredential[]> {
    try {
      let query = supabase
        .from("user_credentials")
        .select("*")
        .eq("user_id", userId)
        .eq("service_type", serviceType)
        .order("updated_at", { ascending: false });

      if (credentialName) query = query.eq("name", credentialName);

      const { data, error } = await query;
      if (error) throw new Error("Failed to fetch credentials");
      if (!data || data.length === 0) return [];

      const out: DecryptedCredential[] = [];

      for (const item of data) {
        const record = item as any;
        try {
          let credentials: Record<string, any>;

          // Envelope or v2 (decide by version)
          console.log(
            "🔓 Decrypting v2 (frontend)",
          );
          const encPayload = this.bufferToBase64(record.enc_payload);
          const iv = this.bufferToBase64(record.iv);
          const tag = this.bufferToBase64(record.auth_tag);
          credentials = await this.decryptData(userId, encPayload, iv, tag);
          out.push({
            id: record.id,
            name: record.name,
            service_type: record.service_type,
            created_at: record.created_at,
            updated_at: record.updated_at,
            is_encrypted: !!record.is_encrypted,
            enc_version: record.enc_version,
            key_ref: record.key_ref,
            credentials,
          });
        } catch (e) {
          console.error("Failed to decrypt credential");
          // continue to next
        }
      }

      return out;
    } catch (e) {
      console.error("Error in getCredentialRecords:");
      throw e;
    }
  }

  /**
   * Retrieve a specific credential pair in unified shape.
   */
  static async getCredentials(
    userId: string,
    serviceType: string,
    credentialName: string,
    options?: {
      useCache?: boolean;
      requireVersion?: boolean;
      onLookup?: (event: CredentialLookupEvent) => void;
      signal?: AbortSignal;
    },
  ): Promise<{
    bot_token: any;
    credentials: {
      client_json: Record<string, any>;
      token_json: Record<string, any>;
    } | null;
    created_at?: string;
    version?: CredentialVersion;
  }> {
    try {
      const useCache = !options?.requireVersion && (options?.useCache ?? true);

      if (useCache) {
        const cache = CredentialCache.getInstance();
        const cached = options?.onLookup
          ? await cache.get(userId, serviceType, credentialName, options.onLookup)
          : await cache.get(userId, serviceType, credentialName);
        if (cached !== null) {
          console.log("📦 Cache HIT");
          return {
            bot_token: null,
            credentials: { client_json: cached, token_json: {} },
          };
        }
      } else {
        reportCredentialLookup(options?.onLookup, { source: "l1_memory", outcome: "bypass", stage: "cache_lookup", durationMs: 0 });
        reportCredentialLookup(options?.onLookup, { source: "l2_redis", outcome: "bypass", stage: "cache_lookup", durationMs: 0 });
        console.log("📦 Cache BYPASS");
      }

      console.log("📦 Cache MISS");
      const databaseStarted = options?.onLookup ? performance.now() : 0;
      const result = await this.getDecryptedCredentials(
        userId,
        serviceType,
        credentialName,
        { useCache, includeVersion: options?.requireVersion, ...(options?.signal && { signal: options.signal }) },
      );

      if (options?.onLookup) reportCredentialLookup(options.onLookup, {
        source: "database",
        outcome: result.credentials ? "hit" : result.error === "Credentials not found" ? "miss" : "error",
        stage: "load_decrypt_and_cache",
        durationMs: +(performance.now() - databaseStarted).toFixed(3),
      });

      if (result.error || !result.credentials) {
        return { bot_token: null, credentials: null };
      }

      return {
        bot_token: null,
        credentials: { client_json: result.credentials, token_json: {} },
        created_at: result.created_at,
        ...(result.version && { version: result.version }),
      };
    } catch (e: any) {
      throw new Error(
        "Failed to get credentials",
      );
    }
  }

  static async matchesCredentialVersion(userId: string, serviceType: string, name: string | undefined, version: CredentialVersion, signal?: AbortSignal): Promise<boolean> {
    const query = supabase.from("user_credentials").select("id")
      .eq("user_id", userId).eq("service_type", serviceType)
      .eq("id", version.id).eq("updated_at", version.updatedAt);
    const selected = name === undefined ? query : query.eq("name", name);
    const { data, error } = await (signal ? selected.abortSignal(signal) : selected).maybeSingle();
    return !error && Boolean(data);
  }

  // --------------------------------------
  // Writes / Admin
  // --------------------------------------

  /**
   * Store credentials (v2, user-scoped AES-256-GCM via HKDF).
   * Expects ClientEncryption.encrypt(userId, credentials) -> { enc_payload, iv, auth_tag } (base64 strings)
   */
  static async storeCredentials(
    userId: string,
    serviceType: string,
    credentialName: string,
    credentials: any,
    scopes?: string,
  ): Promise<void> {
    if (!userId || !serviceType || !credentialName || !credentials) {
      throw new Error("Missing required parameters");
    }

    const sanitizedServiceType = serviceType.replace(/[^a-zA-Z0-9_-]/g, "");
    const sanitizedCredentialName = credentialName.substring(0, 100);

    try {
      console.log(
        "🔐 Encrypting credentials",
      );

      const encrypted = await ClientEncryption.encrypt(userId, credentials);
      const { enc_payload, iv, auth_tag } = encrypted;

      const payload = {
        user_id: userId,
        service_type: sanitizedServiceType,
        name: sanitizedCredentialName,
        enc_payload: this.b64ToPgHex(enc_payload),
        iv: this.b64ToPgHex(iv),
        auth_tag: this.b64ToPgHex(auth_tag),
        is_encrypted: true,
        enc_version: 2,
        key_ref: "user:v2",
        key_algo: "AES-256-GCM",
        scopes: scopes?.substring(0, 255),
        updated_at: new Date().toISOString(),
      };

      const { error } = await supabase
        .from("user_credentials")
        .upsert(payload as any, {
          onConflict: "user_id,service_type,name",
        });

      if (error) {
        throw new Error("Failed to store credentials");
      }

      // Invalidate cache after successful store
      await CredentialCache.getInstance().invalidate(
        userId,
        sanitizedServiceType,
        sanitizedCredentialName,
      );
      console.log(
        "✅ Successfully stored encrypted credentials",
      );
    } catch (e) {
      console.error("Error storing credentials:");
      throw e;
    }
  }

  /**
   * Backwards compatible helper that stores credentials and returns the row id.
   * Some legacy routes expect a credential_id back after saving.
   */
  static async saveCredentials(
    userId: string,
    serviceType: string,
    credentialName: string,
    credentials: any,
    scopes?: string,
  ): Promise<string> {
    await this.storeCredentials(
      userId,
      serviceType,
      credentialName,
      credentials,
      scopes,
    );

    const { data, error } = await supabase
      .from("user_credentials")
      .select("id")
      .eq("user_id", userId)
      .eq("service_type", serviceType)
      .eq("name", credentialName)
      .single();

    const credential = data as { id: string } | null;

    if (error || !credential) {
      throw new Error("Failed to retrieve credential id after saving");
    }

    return credential.id;
  }

  static async deleteCredential(
    userId: string,
    credentialId: string,
  ): Promise<void> {
    try {
      const { error } = await supabase
        .from("user_credentials")
        .delete()
        .eq("user_id", userId)
        .eq("id", credentialId);

      if (error) throw new Error("Failed to delete credential");

      // Invalidate all cache for user after delete
      await CredentialCache.getInstance().invalidate(userId);
      console.log("Deleted credential");
    } catch (e) {
      console.error("Error in deleteCredential:");
      throw e;
    }
  }

  static async listCredentials(
    userId: string,
    serviceType?: string,
  ): Promise<UserCredential[]> {
    try {
      let q = supabase
        .from("user_credentials")
        .select(
          "id, name, service_type, created_at, updated_at, is_encrypted, enc_version, key_ref",
        )
        .eq("user_id", userId)
        .order("created_at", { ascending: false });

      if (serviceType) q = q.eq("service_type", serviceType);

      const { data, error } = await q;
      if (error) throw new Error("Failed to list credentials");
      return data || [];
    } catch (e) {
      console.error("Error in listCredentials:");
      throw e;
    }
  }
}

export default CredentialManager;

