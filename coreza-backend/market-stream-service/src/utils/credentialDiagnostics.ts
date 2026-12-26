// Only finite transport metadata may cross a diagnostic boundary.
const transportCodes = new Set([
  'ECONNABORTED', 'ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN',
  'ETIMEDOUT', 'ERR_BAD_REQUEST', 'ERR_BAD_RESPONSE', 'ERR_CANCELED',
  'ERR_NETWORK', 'ERR_INVALID_URL', 'ERR_FR_TOO_MANY_REDIRECTS', 'RESOURCE_LIMIT',
]);

function ownValue(value: unknown, key: string): unknown {
  return value && typeof value === 'object'
    ? Object.getOwnPropertyDescriptor(value, key)?.value
    : undefined;
}

export function getErrorStatus(error: unknown): number | undefined {
  try {
    const status = ownValue(ownValue(error, 'response'), 'status') ?? ownValue(error, 'statusCode') ?? ownValue(error, 'httpStatus');
    return typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599
      ? status : undefined;
  } catch {
    return undefined;
  }
}

export function safeTransportError(error: unknown) {
  try {
    const code = ownValue(error, 'code');
    return {
      type: 'Error',
      code: typeof code === 'string' && transportCodes.has(code) ? code : undefined,
      httpStatus: getErrorStatus(error),
    };
  } catch {
    return { type: 'Error' };
  }
}

const privateField = /authorization|apikey|password|secret|token|cookie|signature|privatekey|listenkey|credential|servicerole|encryptionkey/;
const privateContainer = /^(request|response|config|headers|params|query|body|payload|data|url|uri|path|href|stack|cause|raw|msg|reason|message|command|rpcmessage|details|hint)$/;

export function safeLogFields(fields: Record<string, unknown>): Record<string, unknown> {
  let remaining = 80;
  const seen = new WeakSet<object>();
  function project(value: unknown, depth: number): unknown {
    if (--remaining < 0 || depth > 4) return undefined;
    if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
    if (typeof value === 'string') {
      return /:\/\/|\b(?:Bearer|Basic)\s|\b(?:token|password|secret|api[-_]?key|signature)\s*[:=]/i.test(value)
        ? undefined : value.slice(0, 256);
    }
    if (typeof value === 'boolean' || value === null) return value;
    if (!value || typeof value !== 'object') return undefined;
    if (value instanceof Error) return safeTransportError(value);
    if (seen.has(value)) return undefined;
    seen.add(value);
    if (Array.isArray(value)) {
      return Array.from({ length: Math.min(value.length, 16) }, (_, index) =>
        project(ownValue(value, String(index)), depth + 1));
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== null && prototype !== Object.prototype) return undefined;
    const output: Record<string, unknown> = Object.create(null);
    for (const key in value) {
      if (remaining <= 0) break;
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
      if (!/^[a-z][a-z0-9_-]{0,47}$/i.test(key)) continue;
      const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
      if (privateField.test(normalized) || privateContainer.test(normalized)) continue;
      const child = ownValue(value, key);
      if (normalized === 'error' || normalized === 'err') {
        if (child && typeof child === 'object') output[key] = safeTransportError(child);
      } else {
        output[key] = project(child, depth + 1);
      }
    }
    return output;
  }

  try {
    return (project(fields, 0) as Record<string, unknown> | undefined) ?? {};
  } catch {
    return {};
  }
}
