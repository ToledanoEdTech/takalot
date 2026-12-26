import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getAdminDb } from '../_lib/firebase-admin.js';
import { json } from '../_lib/http.js';
import { applyNoStore, verifyItPlatRequest } from '../_lib/it-plat-auth.js';
import { listComputerFaults, parseLimit, parseSince } from '../_lib/it-faults.js';

export default async function handler(req: VercelRequest, res: VercelResponse) {
  applyNoStore(res);

  if (req.method !== 'GET') {
    return json(res, 405, { error: 'Method not allowed' });
  }

  const auth = verifyItPlatRequest(req);
  if (!auth.ok) {
    return json(res, auth.status, { error: auth.error });
  }

  const since = parseSince(req.query.since);
  if (!since.ok) {
    return json(res, 400, { error: since.error });
  }

  const limit = parseLimit(req.query.limit);
  if (!limit.ok) {
    return json(res, 400, { error: limit.error });
  }

  try {
    const result = await listComputerFaults(getAdminDb(), {
      since: since.since,
      limit: limit.limit,
    });
    return json(res, 200, result);
  } catch (error) {
    console.error('IT faults list failed:', error instanceof Error ? error.message : 'unknown error');
    return json(res, 500, { error: 'Internal server error' });
  }
}

export const config = {
  maxDuration: 30,
};
