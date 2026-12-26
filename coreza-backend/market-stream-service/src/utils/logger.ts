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
  formatters: {
    log: safeLogFields,
    level: (label) => ({ level: label })
  }
});

export function createLogger(module: string) {
  return logger.child({ module });
}

export default logger;
