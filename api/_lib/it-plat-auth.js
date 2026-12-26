import { createHash, timingSafeEqual } from 'node:crypto';

function hashValue(value) {
  return createHash('sha256').update(String(value), 'utf8').digest();
}

export function timingSafeEqualString(left, right) {
  return timingSafeEqual(hashValue(left), hashValue(right));
}

export function applyNoStore(res) {
  res.setHeader('Cache-Control', 'no-store');
}

export function verifyItPlatRequest(req) {
  const expected = process.env.IT_PLAT_API_KEY;
  if (!expected) {
    return { ok: false, status: 503, error: 'Service unavailable' };
  }

  const authHeader = req.headers?.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return { ok: false, status: 401, error: 'Unauthorized' };
  }

  const provided = authHeader.slice('Bearer '.length);
  if (!provided || !timingSafeEqualString(provided, expected)) {
    return { ok: false, status: 401, error: 'Unauthorized' };
  }

  return { ok: true };
}
