const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 100;
const ALLOWED_STATUSES = new Set(['open', 'in_progress', 'fixed']);
const IMAGE_MIME_TYPES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp']);

export function parseLimit(raw) {
  if (raw == null || raw === '') return { ok: true, limit: DEFAULT_LIMIT };
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!/^\d+$/.test(String(value))) {
    return { ok: false, error: 'Invalid limit' };
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    return { ok: false, error: 'Invalid limit' };
  }
  return { ok: true, limit: Math.min(parsed, MAX_LIMIT) };
}

export function parseSince(raw) {
  if (raw == null || raw === '') return { ok: true, since: null };
  const value = Array.isArray(raw) ? raw[0] : String(raw);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|\+00:00)$/.test(value)) {
    return { ok: false, error: 'Invalid since' };
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return { ok: false, error: 'Invalid since' };
  }
  return { ok: true, since: date };
}

export function parseFaultId(raw) {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(value)) {
    return { ok: false };
  }
  return { ok: true, id: value };
}

export function timestampToIsoUtc(value) {
  if (!value) return null;
  if (typeof value.toDate === 'function') {
    const date = value.toDate();
    return date instanceof Date && !Number.isNaN(date.getTime()) ? date.toISOString() : null;
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (typeof value === 'string') {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  const seconds = value.seconds ?? value._seconds;
  if (typeof seconds === 'number') {
    return new Date(seconds * 1000).toISOString();
  }
  return null;
}

function asString(value, fallback = '') {
  return typeof value === 'string' ? value : fallback;
}

function faultHasInlineImage(data) {
  return data?.hasImage === true || (typeof data?.imageUrl === 'string' && data.imageUrl.length > 0);
}

export function serializeComputerFault(id, data, imageDocIds) {
  const status = ALLOWED_STATUSES.has(data.status) ? data.status : 'open';
  return {
    id,
    title: asString(data.title),
    description: asString(data.description),
    location: asString(data.location),
    reporterName: asString(data.reporterName),
    status,
    category: 'computer',
    treatmentNote: asString(data.treatmentNote),
    createdAt: timestampToIsoUtc(data.createdAt),
    updatedAt: timestampToIsoUtc(data.updatedAt),
    hasImage: faultHasInlineImage(data) || imageDocIds.has(id),
  };
}

async function loadExistingImageDocIds(db, faultIds) {
  const existing = new Set();
  if (faultIds.length === 0) return existing;

  const refs = faultIds.map((id) => db.doc(`fault_images/${id}`));
  const snapshots = await db.getAll(...refs, { fieldMask: ['kind'] });
  for (const snap of snapshots) {
    if (snap.exists) existing.add(snap.id);
  }
  return existing;
}

export async function listComputerFaults(db, { since, limit }) {
  let query = db.collection('faults').where('category', '==', 'computer');
  if (since) {
    query = query.where('updatedAt', '>=', since);
  }

  const snapshot = await query.orderBy('updatedAt', 'asc').limit(limit + 1).get();
  const hasMore = snapshot.docs.length > limit;
  const page = hasMore ? snapshot.docs.slice(0, limit) : snapshot.docs;

  const idsNeedingImageCheck = page
    .filter((docSnap) => !faultHasInlineImage(docSnap.data()))
    .map((docSnap) => docSnap.id);
  const imageDocIds = await loadExistingImageDocIds(db, idsNeedingImageCheck);

  return {
    faults: page.map((docSnap) => serializeComputerFault(docSnap.id, docSnap.data() || {}, imageDocIds)),
    hasMore,
  };
}

export function decodeImagePayload(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return null;

  const dataUrlMatch = raw.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/);
  let mime = 'image/jpeg';
  let base64 = raw;

  if (dataUrlMatch) {
    mime = dataUrlMatch[1].toLowerCase();
    base64 = dataUrlMatch[2];
  } else if (!/^[A-Za-z0-9+/=\s]+$/.test(raw)) {
    return null;
  }

  if (mime === 'image/jpg') mime = 'image/jpeg';
  if (!IMAGE_MIME_TYPES.has(mime)) return null;

  try {
    const buffer = Buffer.from(base64.replace(/\s+/g, ''), 'base64');
    if (!buffer.length) return null;
    return { mime, buffer };
  } catch {
    return null;
  }
}

export async function getComputerFaultImage(db, faultId) {
  const faultSnap = await db.doc(`faults/${faultId}`).get();
  if (!faultSnap.exists) return null;

  const fault = faultSnap.data() || {};
  if (fault.category !== 'computer') return null;

  const imageSnap = await db.doc(`fault_images/${faultId}`).get();
  const fromCollection = imageSnap.exists ? imageSnap.data()?.data : null;
  const decodedFromCollection = decodeImagePayload(fromCollection);
  if (decodedFromCollection) return decodedFromCollection;

  return decodeImagePayload(fault.imageUrl);
}
