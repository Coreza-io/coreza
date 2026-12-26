/**
 * Coreza - Open-source trading workflow automation platform
 * Copyright (C) 2026 Coreza-io
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License v3.0.
 *
 * See the LICENSE file for details.
 */

/** Server error extraction stays outside the portable result contract. */
import axios from "axios";
import { safeTransportError } from "./credentialDiagnostics";
import { createErrorOutput as baseErrorOutput } from "../contracts/resultHelpers";
import { type NormalizeContext, type NodeResult } from "../contracts/nodeResult";
export * from "../contracts/resultHelpers";
export function createErrorOutput(error: unknown, context: NormalizeContext = {}): NodeResult {
  if (!axios.isAxiosError(error)) return baseErrorOutput(error, context);
  const { code, httpStatus } = safeTransportError(error);
  const output = baseErrorOutput("Provider request failed", context);
  return { ...output, details: { code, status: httpStatus } };
}
