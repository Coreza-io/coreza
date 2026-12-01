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
import { createError } from '../../middleware/errorHandler';

export interface HttpInput {
  method?: string;
  url: string;
  auth_type?: string;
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
      throw createError('Invalid URL', 400);
    }

    if (!['http:', 'https:'].includes(parsed.protocol)) {
      throw createError('Only HTTP/HTTPS URLs are allowed', 400);
    }

    if (parsed.username || parsed.password) {
      throw createError('URL credentials are not allowed', 400);
    }

    const hostname = parsed.hostname.trim().toLowerCase();
    if (!hostname || hostname === 'localhost') {
      throw createError('Target host is not allowed', 400);
    }

    const directIpType = net.isIP(hostname);
    if (directIpType === 4 && this.isPrivateIPv4(hostname)) {
      throw createError('Target host is not allowed', 400);
    }
    if (directIpType === 6 && this.isPrivateIPv6(hostname)) {
      throw createError('Target host is not allowed', 400);
    }

    const records = await dns.lookup(hostname, { all: true });
    if (!records.length) {
      throw createError('Unable to resolve target host', 400);
    }

    for (const record of records) {
      if ((record.family === 4 && this.isPrivateIPv4(record.address)) ||
          (record.family === 6 && this.isPrivateIPv6(record.address))) {
        throw createError('Target host is not allowed', 400);
      }
    }

    return parsed.toString();
  }

  static async makeRequest(input: HttpInput): Promise<HttpResult> {
    try {
      const {
        method = 'GET',
        url,
        auth_type = 'none',
        bearer_token,
        basic_username,
        basic_password,
        api_key_location,
        api_key_name,
        api_key_value,
        headers = [],
        body_type = 'none',
        json_body,
        form_data = [],
        raw_body,
        timeout = 30
      } = input;

      if (!url) {
        throw createError('URL is required', 400);
      }

      const validatedUrl = await this.validateOutboundUrl(url);

      // Build request configuration
      const config: AxiosRequestConfig = {
        method: method.toLowerCase(),
        url: validatedUrl,
        timeout: timeout * 1000,
        maxRedirects: 0,
        headers: {}
      };

      // Add custom headers
      if (Array.isArray(headers)) {
        headers.forEach((header: any) => {
          if (header.key && header.value) {
            config.headers![header.key] = header.value;
          }
        });
      }

      // Handle authentication
      switch (auth_type) {
        case 'bearer':
          if (bearer_token) {
            config.headers!['Authorization'] = `Bearer ${bearer_token}`;
          }
          break;
        case 'basic':
          if (basic_username && basic_password) {
            const auth = Buffer.from(`${basic_username}:${basic_password}`).toString('base64');
            config.headers!['Authorization'] = `Basic ${auth}`;
          }
          break;
        case 'api_key':
          if (api_key_name && api_key_value) {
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
              config.data = typeof json_body === 'string' ? JSON.parse(json_body) : json_body;
              config.headers!['Content-Type'] = 'application/json';
            }
            break;
          case 'form':
            if (Array.isArray(form_data)) {
              const formData = new URLSearchParams();
              form_data.forEach((field: any) => {
                if (field.key && field.value) {
                  formData.append(field.key, field.value);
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

      // Make the HTTP request
      const response = await axios(config);

      return {
        success: true,
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
        data: response.data
      };

    } catch (error: any) {
      console.error('HTTP request error:', error);
      
      if (axios.isAxiosError(error)) {
        return {
          success: false,
          status: error.response?.status,
          statusText: error.response?.statusText,
          data: error.response?.data,
          error: error.message
        };
      } else {
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error'
        };
      }
    }
  }

  static async execute(input: HttpInput): Promise<HttpResult> {
    return this.makeRequest(input);
  }
}