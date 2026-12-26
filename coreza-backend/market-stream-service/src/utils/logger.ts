import { LOG } from './logging';
import pino from 'pino';
import { safeLogFields, safeTransportError } from './credentialDiagnostics';

const logger = pino({
  enabled: LOG,
  level: LOG ? 'debug' : 'silent',
  transport: LOG && process.env.NODE_ENV === 'development' 
    ? { 
        target: 'pino-pretty', 
        options: { 
          colorize: true,
          translateTime: 'yyyy-mm-dd HH:MM:ss',
          ignore: 'pid,hostname'
        } 
      }
    : undefined,
  serializers: {
    req: (req) => ({ method: req?.method }),
    res: (res) => ({ statusCode: res?.statusCode }),
    err: safeTransportError,
    error: safeTransportError
  },
  redact: {
    paths: ['password', 'token', 'authorization', 'apiKey', 'secretKey', 'credentials.apiKey', 'credentials.secretKey'],
    remove: true
  },
  hooks: {
    logMethod(args, method) {
      const [first, message] = args;
      if (typeof first === "string") return method.call(this, first);
      const fields = first instanceof Error ? { err: safeTransportError(first) }
        : first && typeof first === "object" ? safeLogFields(first as Record<string, unknown>) : {};
      return method.call(this, fields, typeof message === "string" ? message : undefined);
    },
  },
  formatters: {
    level: (label) => ({ level: label })
  }
});

export function createLogger(module: string) {
  return logger.child({ module });
}

export default logger;
