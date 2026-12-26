import { resultFailure } from "../contracts/nodeResult";
/**
 * Coreza - Open-source trading workflow automation platform
 * Copyright (C) 2026 Coreza-io
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License v3.0.
 *
 * See the LICENSE file for details.
 */

import express from 'express';
import { executeHttpRequest } from '../nodes/executors/HttpRequestExecutor';
import { requireAuth } from '../middleware/jwtAuth';
import CredentialManager from '../utils/credentialManager';
import { HTTP_CREDENTIAL_SERVICE } from '../workflow/httpCredentialPolicy';

const router = express.Router();

// Apply JWT authentication to all routes
router.use(requireAuth);

router.post('/auth', async (req, res) => {
  const userId = req.user?.id;
  if (!userId) return res.status(401).json({ error: 'Unauthorized' });
  const { credential_name, origin, username, secret } = req.body ?? {};
  if (typeof credential_name !== 'string' || !credential_name.trim() || credential_name.length > 100 ||
      typeof origin !== 'string' || typeof secret !== 'string' || !secret ||
      (username !== undefined && typeof username !== 'string')) {
    return res.status(400).json({ error: 'Credential label, provider origin and secret are required' });
  }

  let provider: URL;
  try {
    provider = new URL(origin);
    if (provider.protocol !== 'https:' || provider.username || provider.password ||
        provider.pathname !== '/' || provider.search || provider.hash) throw new Error();
  } catch {
    return res.status(400).json({ error: 'Enter an HTTPS origin without a path, query or credentials' });
  }

  try {
    const credentialId = await CredentialManager.storeCredentials(userId, HTTP_CREDENTIAL_SERVICE,
      credential_name.trim(), { origin: provider.origin, username, secret });
    return res.json({ success: true, credential_id: credentialId });
  } catch {
    return res.status(500).json({ error: 'Failed to store the HTTP credential' });
  }
});

// HTTP Request handler
router.post('/request', async (req, res) => {
  try {
    const result = await executeHttpRequest(req.body, req.user?.id);

    const providerStatus = result.details?.status;
    const errorStatus = providerStatus && providerStatus >= 400 ? providerStatus : providerStatus ? 502 : 500;
    res.status(result.status === "success" ? 200 : errorStatus).json(result);
  } catch {
    res.status(500).json(resultFailure("Failed to make HTTP request"));
  }
});

export default router;