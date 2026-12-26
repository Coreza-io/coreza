/**
 * Coreza - Open-source trading workflow automation platform
 * Copyright (C) 2026 Coreza-io
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License v3.0.
 *
 * See the LICENSE file for details.
 */

import pinoHttp from 'pino-http';
import logger from '../utils/logger';
import { LOG } from '../utils/logging';
import { safeTransportError } from '../utils/credentialDiagnostics';

export const requestLogger = pinoHttp({
  logger,
  autoLogging: LOG,
  wrapSerializers: false,
  serializers: {
    req: (req) => ({ method: req.method }),
    res: (res) => ({ statusCode: res.statusCode }),
    err: safeTransportError,
  },
  customLogLevel: (req, res, err) => {
    if (res.statusCode >= 500 || err) return 'error';
    if (res.statusCode >= 400) return 'warn';
    return 'info';
  },
  customSuccessObject: (_req, res, { responseTime }) => ({ statusCode: res.statusCode, responseTime }),
  customErrorObject: (_req, res, err, { responseTime }) => ({
    statusCode: res.statusCode,
    responseTime,
    err: safeTransportError(err),
  }),
  customSuccessMessage: () => "Request completed",
  customErrorMessage: () => "Request failed"
});