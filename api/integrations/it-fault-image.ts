import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getAdminDb } from '../_lib/firebase-admin.js';
import { json } from '../_lib/http.js';
import { applyNoStore, verifyItPlatRequest } from '../_lib/it-plat-auth.js';
import { getComputerFaultImage, parseFaultId } from '../_lib/it-faults.js';

export default async function handler(req: VercelRequest, res: VercelResponse) {
  applyNoStore(res);

  if (req.method !== 'GET') {
    return json(res, 405, { error: 'Method not allowed' });
  }

  const auth = verifyItPlatRequest(req);
  if (!auth.ok) {
    return json(res, auth.status, { error: auth.error });
  }

  const parsedId = parseFaultId(req.query.id);
  if (!parsedId.ok) {
    return json(res, 404, { error: 'Not found' });
  }

  try {
    const image = await getComputerFaultImage(getAdminDb(), parsedId.id);
    if (!image) {
      return json(res, 404, { error: 'Not found' });
    }

    res.setHeader('Content-Type', image.mime);
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).send(image.buffer);
  } catch (error) {
    console.error('IT fault image failed:', error instanceof Error ? error.message : 'unknown error');
    return json(res, 500, { error: 'Internal server error' });
  }
}

export const config = {
  maxDuration: 30,
};
