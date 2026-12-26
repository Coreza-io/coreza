/**
 * Coreza - Open-source trading workflow automation platform
 * Copyright (C) 2026 Coreza-io
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License v3.0.
 *
 * See the LICENSE file for details.
 */

import { Request, Response, NextFunction } from 'express';

export interface AppError extends Error {
  statusCode?: number;
  status?: string;
  isOperational?: boolean;
  code?: string;
  details?: Record<string, unknown>;
}

export const errorHandler = (
  err: AppError,
  req: Request,
  res: Response,
  next: NextFunction
) => {
  const statusCode = Number.isInteger(err.statusCode) && err.statusCode! >= 400 && err.statusCode! <= 599
    ? err.statusCode! : 500;
  console.error('Request error', { statusCode, method: req.method });
  res.status(statusCode).json({
    status: 'error',
    message: err.isOperational ? err.message : 'Request failed',
    ...(err.isOperational && err.code ? { code: err.code } : {}),
    ...(err.isOperational && err.details ? { details: err.details } : {})
  });
};

export const createError = (message: string, statusCode: number = 500): AppError => {
  const error = new Error(message) as AppError;
  error.statusCode = statusCode;
  error.isOperational = true;
  return error;
};
