/**
 * Coreza - Open-source trading workflow automation platform
 * Copyright (C) 2026 Coreza-io
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License v3.0.
 *
 * See the LICENSE file for details.
 */

import axios, { AxiosRequestConfig, LookupAddressEntry } from 'axios';
import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { createError } from '../../middleware/errorHandler';

const blockedAddresses = new BlockList();
blockedAddresses.addSubnet('0.0.0.0', 8);
blockedAddresses.addSubnet('10.0.0.0', 8);
blockedAddresses.addSubnet('100.64.0.0', 10);
blockedAddresses.addSubnet('127.0.0.0', 8);
blockedAddresses.addSubnet('169.254.0.0', 16);
blockedAddresses.addSubnet('172.16.0.0', 12);
blockedAddresses.addSubnet('192.0.0.0', 24);
blockedAddresses.addSubnet('192.168.0.0', 16);
blockedAddresses.addSubnet('198.18.0.0', 15);
blockedAddresses.addSubnet('224.0.0.0', 3);
blockedAddresses.addSubnet('2001::', 23, 'ipv6');
blockedAddresses.addSubnet('2002::', 16, 'ipv6');

const globalIpv6 = new BlockList();
globalIpv6.addSubnet('2000::', 3, 'ipv6');

function isPublicAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) return !blockedAddresses.check(address);
  return version === 6 && globalIpv6.check(address, 'ipv6') && !blockedAddresses.check(address, 'ipv6');
}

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

      const requestUrl = new URL(url);
      if (requestUrl.protocol !== 'http:' && requestUrl.protocol !== 'https:') {
        throw createError('URL must use HTTP or HTTPS', 400);
      }
      if (requestUrl.username || requestUrl.password) {
        throw createError('URL must not include credentials', 400);
      }

      const hostname = requestUrl.hostname.replace(/^\[|\]$/g, '');
      const addresses = isIP(hostname) ? [{ address: hostname }] : await lookup(hostname, { all: true });
      if (addresses.length === 0 || addresses.some(({ address }) => !isPublicAddress(address))) {
        throw createError('URL must resolve to a public address', 400);
      }
      const validatedAddresses = addresses.map(({ address }) => ({ address }));

      // Build request configuration
      const config: AxiosRequestConfig = {
        method: method.toLowerCase(),
        url: requestUrl.toString(),
        maxRedirects: 0,
        proxy: false,
        // Reuse the checked addresses when opening the socket.
        lookup: async (): Promise<[LookupAddressEntry[]]> => [validatedAddresses],
        timeout: timeout * 1000,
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
