/**
 * Coreza - Open-source trading workflow automation platform
 * Copyright (C) 2026 Coreza-io
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License v3.0.
 *
 * See the LICENSE file for details.
 */

import axios, { AxiosRequestConfig } from 'axios';
import dns from 'node:dns/promises';
import net from 'node:net';
import { STATUS_CODES } from 'node:http';
import { getErrorStatus } from '../../utils/credentialDiagnostics';
import CredentialManager from '../../utils/credentialManager';
import { HTTP_CREDENTIAL_SERVICE, isHttpCredentialField } from '../../workflow/httpCredentialPolicy';

class HttpInputError extends Error {}

const responseHeaders = ['content-type', 'content-length', 'content-language', 'cache-control', 'retry-after'];
const commonMediaTypes = new Set(['application/json', 'application/xml', 'application/x-www-form-urlencoded', 'text/plain', 'text/html', '*/*']);

function projectHttpData(value: unknown, secrets: ReadonlySet<string>, depth = 0): unknown {
  if (depth > 64) return null;
  if (typeof value === 'string') {
    for (const secret of secrets) {
      if (value.includes(secret)) return '[REDACTED]';
    }
    return value;
  }
  if (typeof value === 'number' && secrets.has(String(value))) return null;
  if (Array.isArray(value)) return value.map(item => projectHttpData(item, secrets, depth + 1));
  if (value && typeof value === 'object') {
    if (Object.getPrototypeOf(value) !== Object.prototype) return null;
    return Object.fromEntries(Object.entries(value)
      .filter(([key]) => !isHttpCredentialField(key) && projectHttpData(key, secrets) === key)
      .map(([key, item]) => [key, projectHttpData(item, secrets, depth + 1)]));
  }
  return value;
}

export interface HttpInput {
  method?: string;
  url: string;
  auth_type?: string;
  credential_id?: string;
  bearer_token?: string;
  basic_username?: string;
  basic_password?: string;
  api_key_location?: string;
  api_key_name?: string;
  api_key_value?: string;
  headers?: Array<{ key: string; value: string }>;
  body_type?: string;
  json_body?: any;
  form_data?: Array<{ key: string; value: string }>;
  raw_body?: string;
  timeout?: number;
}

export interface HttpResult {
  success: boolean;
  status?: number;
  statusText?: string;
  headers?: any;
  data?: any;
  error?: string;
}

export class HttpService {
  private static isPrivateIPv4(ip: string): boolean {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some(p => Number.isNaN(p) || p < 0 || p > 255)) return true;
    return (
      parts[0] === 10 ||
      parts[0] === 127 ||
      (parts[0] === 169 && parts[1] === 254) ||
      (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
      (parts[0] === 192 && parts[1] === 168) ||
      parts[0] === 0
    );
  }

  private static isPrivateIPv6(ip: string): boolean {
    const normalized = ip.toLowerCase();
    return (
      normalized === '::1' ||
      normalized.startsWith('fc') ||
      normalized.startsWith('fd') ||
      normalized.startsWith('fe80:')
    );
  }

  private static async validateOutboundUrl(rawUrl: string): Promise<string> {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new HttpInputError('Invalid URL');
    }

    if (!['http:', 'https:'].includes(parsed.protocol)) {
      throw new HttpInputError('Only HTTP/HTTPS URLs are allowed');
    }

    if (parsed.username || parsed.password) {
      throw new HttpInputError('URL credentials are not allowed');
    }

    const hostname = parsed.hostname.trim().toLowerCase();
    if (!hostname || hostname === 'localhost') {
      throw new HttpInputError('Target host is not allowed');
    }

    const directIpType = net.isIP(hostname);
    if (directIpType === 4 && this.isPrivateIPv4(hostname)) {
      throw new HttpInputError('Target host is not allowed');
    }
    if (directIpType === 6 && this.isPrivateIPv6(hostname)) {
      throw new HttpInputError('Target host is not allowed');
    }

    const records = await dns.lookup(hostname, { all: true });
    if (!records.length) {
      throw new HttpInputError('Unable to resolve target host');
    }

    for (const record of records) {
      if ((record.family === 4 && this.isPrivateIPv4(record.address)) ||
          (record.family === 6 && this.isPrivateIPv6(record.address))) {
        throw new HttpInputError('Target host is not allowed');
      }
    }

    return parsed.toString();
  }

  static async makeRequest(input: HttpInput, userId?: string, signal?: AbortSignal): Promise<HttpResult> {
    try {
      const {
        method = 'GET',
        url,
        auth_type = 'none',
        api_key_location,
        api_key_name,
        headers = [],
        body_type = 'none',
        json_body,
        form_data = [],
        raw_body,
        timeout = 30
      } = input;

      if (typeof url !== 'string' || !url) {
        throw new HttpInputError('URL is required');
      }

      const validatedUrl = await this.validateOutboundUrl(url);
      if (!['none', 'bearer', 'basic', 'api_key'].includes(auth_type)) {
        throw new HttpInputError('Unsupported HTTP authentication method');
      }
      if (auth_type === 'api_key' && (!api_key_name || !['header', 'query', 'body'].includes(api_key_location ?? ''))) {
        throw new HttpInputError('Set the name and location of the HTTP API key');
      }
      const { credential_id } = input;
      let { bearer_token, basic_username, basic_password, api_key_value } = input;
      if (!credential_id && (
        (auth_type === 'bearer' && !bearer_token) ||
        (auth_type === 'basic' && (!basic_username || !basic_password)) ||
        (auth_type === 'api_key' && !api_key_value)
      )) {
        throw new HttpInputError('Select an HTTP credential for this authentication method');
      }
      if (credential_id && auth_type !== 'none') {
        if (!userId || typeof credential_id !== 'string') throw new HttpInputError('HTTP credential is unavailable');
        const { credentials } = await CredentialManager.getDecryptedCredentials(
          userId, HTTP_CREDENTIAL_SERVICE, credential_id, { lookupById: true },
        );
        if (!credentials || credentials.origin !== new URL(validatedUrl).origin) {
          throw new HttpInputError('HTTP credential is unavailable for this origin');
        }
        if (typeof credentials.secret !== 'string' || !credentials.secret ||
            (auth_type === 'basic' && !credentials.username)) {
          throw new HttpInputError('HTTP credential or authentication settings are incomplete');
        }
        bearer_token = basic_password = api_key_value = credentials.secret;
        basic_username = credentials.username;
      }

      const secrets = new Set<string>();
      const rememberSecret = (value: unknown) => {
        if (typeof value !== 'string' || !value) return;
        secrets.add(value);
        secrets.add(new URLSearchParams({ value }).toString().slice('value='.length));
        try {
          secrets.add(encodeURIComponent(value));
        } catch { /* URL encoding may reject malformed UTF-16. */ }
      };
      for (const [key, value] of new URL(validatedUrl).searchParams) {
        if (isHttpCredentialField(key)) rememberSecret(value);
      }

      // Build request configuration
      const config: AxiosRequestConfig = {
        method: method.toLowerCase(),
        url: validatedUrl,
        timeout: timeout * 1000,
        maxRedirects: 0,
        signal,
        headers: {}
      };

      // Add custom headers
      if (Array.isArray(headers)) {
        headers.forEach((header: any) => {
          const name = header.key ?? header.name;
          if (name && header.value) {
            config.headers![name] = header.value;
            const mediaTypeHeader = ['accept', 'content-type'].includes(String(name).toLowerCase());
            if (!mediaTypeHeader || !commonMediaTypes.has(header.value)) rememberSecret(header.value);
            if (typeof header.value === 'string' && /^(?:Bearer|Basic) /i.test(header.value)) {
              rememberSecret(header.value.slice(header.value.indexOf(' ') + 1));
            }
          }
        });
      }

      // Handle authentication
      switch (auth_type) {
        case 'bearer':
          if (bearer_token) {
            rememberSecret(bearer_token);
            config.headers!['Authorization'] = `Bearer ${bearer_token}`;
          }
          break;
        case 'basic':
          if (basic_username && basic_password) {
            const auth = Buffer.from(`${basic_username}:${basic_password}`).toString('base64');
            rememberSecret(basic_username);
            rememberSecret(basic_password);
            rememberSecret(auth);
            config.headers!['Authorization'] = `Basic ${auth}`;
          }
          break;
        case 'api_key':
          if (api_key_name && api_key_value) {
            rememberSecret(api_key_value);
            if (api_key_location === 'header') {
              config.headers![api_key_name] = api_key_value;
            } else if (api_key_location === 'query') {
              config.params = { ...config.params, [api_key_name]: api_key_value };
            }
          }
          break;
      }

      // Handle request body for methods that support it
      if (['post', 'put', 'patch'].includes(method.toLowerCase())) {
        switch (body_type) {
          case 'json':
            if (json_body) {
              try {
                config.data = typeof json_body === 'string' ? JSON.parse(json_body) : json_body;
              } catch {
                throw new HttpInputError('Invalid JSON body');
              }
              config.headers!['Content-Type'] = 'application/json';
            }
            break;
          case 'form':
            if (Array.isArray(form_data)) {
              const formData = new URLSearchParams();
              form_data.forEach((field: any) => {
                const name = field.key ?? field.name;
                if (name && field.value) {
                  formData.append(name, field.value);
                  if (isHttpCredentialField(name)) rememberSecret(field.value);
                }
              });
              config.data = formData;
              config.headers!['Content-Type'] = 'application/x-www-form-urlencoded';
            }
            break;
          case 'raw':
            if (raw_body) {
              config.data = raw_body;
              config.headers!['Content-Type'] = 'text/plain';
            }
            break;
        }
      }

      if (body_type === 'json' && config.data && typeof config.data === 'object') {
        const rememberBodySecrets = (value: unknown, sensitive = false, depth = 0): void => {
          if (depth > 64) throw new HttpInputError('JSON body nesting is too deep');
          if (value && typeof value === 'object') {
            for (const [key, entry] of Object.entries(value)) {
              rememberBodySecrets(entry, sensitive || isHttpCredentialField(key), depth + 1);
            }
          } else if (sensitive) {
            rememberSecret(typeof value === 'number' ? String(value) : value);
          }
        };
        rememberBodySecrets(config.data);
      }

      if (auth_type === 'api_key' && api_key_location === 'body') {
        if (!credential_id || !api_key_name || !api_key_value || !['post', 'put', 'patch'].includes(method.toLowerCase())) {
          throw new HttpInputError('Body authentication requires a saved credential and a request body');
        }
        if (body_type === 'form' && config.data instanceof URLSearchParams) {
          config.data.set(api_key_name, api_key_value);
        } else if (body_type === 'json' && config.data && Object.getPrototypeOf(config.data) === Object.prototype) {
          config.data = { ...config.data, [api_key_name]: api_key_value };
        } else {
          throw new HttpInputError('Body authentication requires a JSON object or form body');
        }
      }

      // Make the HTTP request
      const response = await axios(config);

      return {
        success: true,
        status: response.status,
        statusText: STATUS_CODES[response.status],
        headers: Object.fromEntries(responseHeaders
          .filter(header => typeof response.headers[header] === 'string')
          .map(header => [header, projectHttpData(response.headers[header], secrets)])),
        data: projectHttpData(response.data, secrets)
      };

    } catch (error) {
      const status = getErrorStatus(error);
      console.error('HTTP request failed', { status });
      return {
        success: false,
        status: error instanceof HttpInputError ? 400 : status,
        error: error instanceof HttpInputError ? error.message : 'HTTP request failed'
      };
    }
  }

  static async execute(input: HttpInput, userId?: string, signal?: AbortSignal): Promise<HttpResult> {
    return this.makeRequest(input, userId, signal);
  }
}