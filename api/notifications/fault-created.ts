import type { VercelRequest, VercelResponse } from '@vercel/node';
import { verifyUserRequest } from '../_lib/firebase-admin.js';
import { runInstantFaultNotification } from '../_lib/fault-notification-runner.js';
import { json, parseBody } from '../_lib/http.js';

function publicError(summary: {
  results?: { error?: string; skipped?: string; status?: number }[];
}) {
  const entry = summary.results?.[0];
  return {
    status: entry?.status ?? 500,
    error: entry?.error || 'לא נשלח מייל לנמען המתאים',
    alreadySent: entry?.skipped === 'already_sent',
  };
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    return json(res, 405, { error: 'Method not allowed' });
  }

  const auth = await verifyUserRequest(req);
  if (!auth.ok) {
    return json(res, auth.status, { error: auth.error });
  }

  const body = parseBody<{ faultId?: unknown }>(req);
  const faultId = typeof body.faultId === 'string' ? body.faultId.trim() : '';
  if (!faultId) {
    return json(res, 400, { error: 'faultId is required' });
  }

  try {
    const summary = await runInstantFaultNotification(faultId, { uid: auth.uid });
    if ((summary.sent ?? 0) === 0) {
      const outcome = publicError(summary);
      if (outcome.alreadySent) {
        return json(res, 200, { ok: true });
      }
      return json(res, outcome.status, { error: outcome.error });
    }
    return json(res, 200, { ok: true });
  } catch (error) {
    console.error('Instant fault notification failed:', error instanceof Error ? error.message : 'unknown error');
    return json(res, 500, { error: 'Internal server error' });
  }
}

export const config = {
  maxDuration: 30,
};
