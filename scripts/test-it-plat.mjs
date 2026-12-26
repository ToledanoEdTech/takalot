import assert from 'node:assert/strict';
import { pathToFileURL, fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const { verifyItPlatRequest } = await import(pathToFileURL(path.join(root, 'api/_lib/it-plat-auth.js')).href);
const {
  listComputerFaults,
  getComputerFaultImage,
  parseSince,
  parseLimit,
} = await import(pathToFileURL(path.join(root, 'api/_lib/it-faults.js')).href);
const { runInstantFaultNotification } = await import(
  pathToFileURL(path.join(root, 'api/_lib/fault-notification-runner.js')).href
);

const TINY_JPEG =
  'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';

class FakeDocRef {
  constructor(db, docPath) {
    this.db = db;
    this.path = docPath;
    this.id = docPath.split('/').pop();
  }
  get() {
    return Promise.resolve(this.db.snapshot(this.path));
  }
  set(data) {
    this.db.store.set(this.path, { ...data });
    return Promise.resolve();
  }
  delete() {
    this.db.store.delete(this.path);
    return Promise.resolve();
  }
}

class FakeQuery {
  constructor(db, collectionName, filters = [], order = null, limitCount = null) {
    this.db = db;
    this.collectionName = collectionName;
    this.filters = filters;
    this.order = order;
    this.limitCount = limitCount;
  }
  where(field, op, value) {
    return new FakeQuery(this.db, this.collectionName, [...this.filters, { field, op, value }], this.order, this.limitCount);
  }
  orderBy(field, direction = 'asc') {
    return new FakeQuery(this.db, this.collectionName, this.filters, { field, direction }, this.limitCount);
  }
  limit(count) {
    return new FakeQuery(this.db, this.collectionName, this.filters, this.order, count);
  }
  async get() {
    let rows = [...this.db.store.entries()]
      .filter(([docPath]) => docPath.startsWith(`${this.collectionName}/`) && docPath.split('/').length === 2)
      .map(([docPath, data]) => ({ id: docPath.split('/')[1], data }));

    for (const filter of this.filters) {
      rows = rows.filter((row) => {
        const current = row.data[filter.field];
        if (filter.op === '==') return current === filter.value;
        if (filter.op === '>=') return toMillis(current) >= toMillis(filter.value);
        throw new Error(`Unsupported operator ${filter.op}`);
      });
    }

    if (this.order) {
      const dir = this.order.direction === 'desc' ? -1 : 1;
      rows.sort((a, b) => (toMillis(a.data[this.order.field]) - toMillis(b.data[this.order.field])) * dir);
    }

    if (this.limitCount != null) rows = rows.slice(0, this.limitCount);

    return {
      docs: rows.map((row) => ({
        id: row.id,
        data: () => row.data,
      })),
    };
  }
}

class FakeDb {
  constructor() {
    this.store = new Map();
  }
  collection(name) {
    return new FakeQuery(this, name);
  }
  doc(docPath) {
    return new FakeDocRef(this, docPath);
  }
  snapshot(docPath) {
    const data = this.store.get(docPath);
    return {
      id: docPath.split('/').pop(),
      exists: data != null,
      data: () => data,
    };
  }
  async getAll(...args) {
    const refs = args.filter((arg) => arg && typeof arg.path === 'string');
    return refs.map((ref) => this.snapshot(ref.path));
  }
  async runTransaction(fn) {
    const tx = {
      get: (ref) => ref.get(),
      set: (ref, data) => {
        this.store.set(ref.path, { ...data });
      },
    };
    return fn(tx);
  }
}

function toMillis(value) {
  if (!value) return 0;
  if (value instanceof Date) return value.getTime();
  if (typeof value.toDate === 'function') return value.toDate().getTime();
  if (typeof value === 'string') return new Date(value).getTime();
  return 0;
}

function ts(iso) {
  const date = new Date(iso);
  return {
    toDate: () => date,
    seconds: Math.floor(date.getTime() / 1000),
  };
}

function createRes() {
  return {
    statusCode: 200,
    headers: {},
    body: undefined,
    setHeader(name, value) {
      this.headers[name.toLowerCase()] = value;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    send(payload) {
      this.body = payload;
      return this;
    },
  };
}

const results = [];
function record(name, ok, detail = '') {
  results.push({ name, ok, detail });
  const mark = ok ? 'PASS' : 'FAIL';
  console.log(`${mark}  ${name}${detail ? ` — ${detail}` : ''}`);
}

async function run(name, fn) {
  try {
    await fn();
    record(name, true);
  } catch (error) {
    record(name, false, error instanceof Error ? error.message : String(error));
  }
}

function seedFaults(db) {
  db.store.set('faults/comp-old', {
    title: 'מקרן כבוי',
    description: 'לא נדלק',
    location: 'כיתה א',
    reporterName: 'בודק',
    status: 'open',
    category: 'computer',
    createdBy: 'user-1',
    createdAt: ts('2026-12-20T08:00:00.000Z'),
    updatedAt: ts('2026-12-20T08:00:00.000Z'),
    imageUrl: TINY_JPEG,
  });
  db.store.set('faults/comp-new', {
    title: 'רשת איטית',
    description: '',
    location: 'מחשבים',
    reporterName: 'בודק',
    status: 'in_progress',
    category: 'computer',
    treatmentNote: 'בודקים סוויץ',
    createdBy: 'user-1',
    createdAt: ts('2026-12-23T08:00:00.000Z'),
    updatedAt: ts('2026-12-23T09:00:00.000Z'),
  });
  db.store.set('faults/comp-fixed', {
    title: 'מסך כבוי',
    description: 'טופל',
    location: 'ספריה',
    reporterName: 'בודק',
    status: 'fixed',
    category: 'computer',
    createdBy: 'user-1',
    createdAt: ts('2026-12-21T08:00:00.000Z'),
    updatedAt: ts('2026-12-24T10:00:00.000Z'),
  });
  db.store.set('faults/gen-1', {
    title: 'ברז דולף',
    description: 'מטפטף',
    location: 'שירותים',
    reporterName: 'בודק',
    status: 'open',
    category: 'general',
    createdBy: 'user-1',
    createdAt: ts('2026-12-22T08:00:00.000Z'),
    updatedAt: ts('2026-12-22T08:00:00.000Z'),
  });
  db.store.set('faults/moved-1', {
    title: 'מחשב תקוע',
    description: 'הועבר',
    location: 'כיתה ב',
    reporterName: 'בודק',
    status: 'open',
    category: 'computer',
    createdBy: 'user-1',
    createdAt: ts('2026-12-10T08:00:00.000Z'),
    updatedAt: ts('2026-12-24T11:00:00.000Z'),
  });
  db.store.set('faults/comp-image-doc', {
    title: 'מדפסת',
    description: 'תקועה',
    location: 'משרד',
    reporterName: 'בודק',
    status: 'open',
    category: 'computer',
    hasImage: false,
    createdBy: 'user-1',
    createdAt: ts('2026-12-24T07:00:00.000Z'),
    updatedAt: ts('2026-12-24T07:30:00.000Z'),
  });
  db.store.set('fault_images/comp-image-doc', { data: TINY_JPEG });
  db.store.set('faults/comp-no-image', {
    title: 'עכבר',
    description: 'לא עובד',
    location: 'כיתה ג',
    reporterName: 'בודק',
    status: 'open',
    category: 'computer',
    createdBy: 'user-1',
    createdAt: ts('2026-12-24T06:00:00.000Z'),
    updatedAt: ts('2026-12-24T06:00:00.000Z'),
  });
}

await run('parseSince rejects invalid values', async () => {
  assert.equal(parseSince('yesterday').ok, false);
  assert.equal(parseSince('2026-12-24').ok, false);
  assert.equal(parseSince('2026-12-24T08:12:30.000Z').ok, true);
});

await run('parseLimit defaults and caps at 100', async () => {
  assert.equal(parseLimit(undefined).limit, 100);
  assert.equal(parseLimit('2').limit, 2);
  assert.equal(parseLimit('250').limit, 100);
  assert.equal(parseLimit('0').ok, false);
});

await run('missing IT_PLAT_API_KEY returns 503', async () => {
  const previous = process.env.IT_PLAT_API_KEY;
  delete process.env.IT_PLAT_API_KEY;
  const result = verifyItPlatRequest({ headers: { authorization: 'Bearer anything' } });
  if (previous) process.env.IT_PLAT_API_KEY = previous;
  assert.equal(result.status, 503);
});

await run('missing or wrong key returns 401', async () => {
  process.env.IT_PLAT_API_KEY = 'test-it-plat-key-not-for-production';
  assert.equal(verifyItPlatRequest({ headers: {} }).status, 401);
  assert.equal(verifyItPlatRequest({ headers: { authorization: 'Bearer wrong-key' } }).status, 401);
  assert.equal(
    verifyItPlatRequest({ headers: { authorization: 'Bearer test-it-plat-key-not-for-production' } }).ok,
    true
  );
});

await run('handler rejects missing and wrong keys with 401 and no fault data', async () => {
  process.env.IT_PLAT_API_KEY = 'test-it-plat-key-not-for-production';
  const { default: handler } = await import(pathToFileURL(path.join(root, 'api/integrations/it-faults.ts')).href);

  const missing = createRes();
  await handler({ method: 'GET', headers: {}, query: {} }, missing);
  assert.equal(missing.statusCode, 401);
  assert.equal(missing.body?.faults, undefined);
  assert.equal(missing.headers['cache-control'], 'no-store');

  const wrong = createRes();
  await handler({ method: 'GET', headers: { authorization: 'Bearer nope' }, query: {} }, wrong);
  assert.equal(wrong.statusCode, 401);
  assert.equal(wrong.body?.faults, undefined);
});

await run('invalid since returns 400', async () => {
  process.env.IT_PLAT_API_KEY = 'test-it-plat-key-not-for-production';
  const { default: handler } = await import(pathToFileURL(path.join(root, 'api/integrations/it-faults.ts')).href);
  const res = createRes();
  await handler(
    {
      method: 'GET',
      headers: { authorization: 'Bearer test-it-plat-key-not-for-production' },
      query: { since: 'not-a-date' },
    },
    res
  );
  assert.equal(res.statusCode, 400);
});

const db = new FakeDb();
seedFaults(db);

await run('computer faults appear and general faults do not', async () => {
  const result = await listComputerFaults(db, { since: null, limit: 100 });
  const ids = result.faults.map((fault) => fault.id);
  assert.ok(ids.includes('comp-old'));
  assert.ok(ids.includes('comp-new'));
  assert.equal(ids.includes('gen-1'), false);
  for (const fault of result.faults) {
    assert.equal(fault.category, 'computer');
    assert.equal('createdBy' in fault, false);
    assert.equal('imageUrl' in fault, false);
  }
});

await run('transferred general fault appears when since is before the transfer', async () => {
  const result = await listComputerFaults(db, {
    since: new Date('2026-12-24T10:30:00.000Z'),
    limit: 100,
  });
  const ids = result.faults.map((fault) => fault.id);
  assert.ok(ids.includes('moved-1'));
  assert.equal(ids.includes('comp-old'), false);
});

await run('closed fault appears as fixed with a newer updatedAt', async () => {
  const result = await listComputerFaults(db, {
    since: new Date('2026-12-24T09:00:00.000Z'),
    limit: 100,
  });
  const closed = result.faults.find((fault) => fault.id === 'comp-fixed');
  assert.ok(closed);
  assert.equal(closed.status, 'fixed');
  assert.equal(closed.updatedAt, '2026-12-24T10:00:00.000Z');
});

await run('limit smaller than result set returns hasMore=true', async () => {
  const result = await listComputerFaults(db, { since: null, limit: 2 });
  assert.equal(result.faults.length, 2);
  assert.equal(result.hasMore, true);
  assert.ok(result.faults[0].updatedAt <= result.faults[1].updatedAt);
});

await run('hasImage is true for imageUrl or fault_images without returning image bytes', async () => {
  const result = await listComputerFaults(db, { since: null, limit: 100 });
  const withUrl = result.faults.find((fault) => fault.id === 'comp-old');
  const withDoc = result.faults.find((fault) => fault.id === 'comp-image-doc');
  const without = result.faults.find((fault) => fault.id === 'comp-no-image');
  assert.equal(withUrl.hasImage, true);
  assert.equal(withDoc.hasImage, true);
  assert.equal(without.hasImage, false);
});

await run('image endpoint returns bytes for computer faults and 404 otherwise', async () => {
  const fromUrl = await getComputerFaultImage(db, 'comp-old');
  const fromDoc = await getComputerFaultImage(db, 'comp-image-doc');
  const missing = await getComputerFaultImage(db, 'comp-no-image');
  const general = await getComputerFaultImage(db, 'gen-1');
  assert.equal(fromUrl.mime, 'image/jpeg');
  assert.ok(fromUrl.buffer.length > 0);
  assert.equal(fromDoc.mime, 'image/jpeg');
  assert.equal(missing, null);
  assert.equal(general, null);
});

const sent = [];
const fakeSettings = {
  enabled: true,
  instantOnCreate: true,
  minThreshold: 1,
  recipients: [
    { id: 'role-house-father', name: 'אב הבית', email: 'house@example.test', categories: ['general'] },
    { id: 'role-computer-tech', name: 'איש מחשבים', email: 'tech@example.test', categories: ['computer'] },
  ],
};

await run('instant email still routes general and computer faults, using Firestore data only', async () => {
  sent.length = 0;
  const general = await runInstantFaultNotification('gen-1', {
    uid: 'user-1',
    db,
    getSettings: async () => fakeSettings,
    sendMail: async (input) => {
      sent.push({ to: input.to, subject: input.subject, html: input.html });
      return { ok: true };
    },
  });
  const computer = await runInstantFaultNotification('comp-new', {
    uid: 'user-1',
    db,
    getSettings: async () => fakeSettings,
    sendMail: async (input) => {
      sent.push({ to: input.to, subject: input.subject, html: input.html });
      return { ok: true };
    },
  });
  assert.equal(general.sent, 1);
  assert.equal(computer.sent, 1);
  assert.equal(sent[0].to, 'house@example.test');
  assert.equal(sent[1].to, 'tech@example.test');
  assert.match(sent[0].html, /ברז דולף/);
  assert.match(sent[1].html, /רשת איטית/);
  assert.equal(general.results[0].recipientEmail, '');
  assert.equal(computer.results[0].recipientEmail, '');
});

await run('instant email rejects a different user and ignores fabricated client fields', async () => {
  const forbidden = await runInstantFaultNotification('comp-old', {
    uid: 'other-user',
    db,
    getSettings: async () => fakeSettings,
    sendMail: async () => {
      throw new Error('should not send');
    },
  });
  assert.equal(forbidden.results[0].status, 403);

  const resent = await runInstantFaultNotification('gen-1', {
    uid: 'user-1',
    db,
    getSettings: async () => fakeSettings,
    sendMail: async () => {
      throw new Error('should not resend');
    },
  });
  assert.equal(resent.results[0].skipped, 'already_sent');
});

await run('fault-created handler requires a Firebase token', async () => {
  const { default: handler } = await import(
    pathToFileURL(path.join(root, 'api/notifications/fault-created.ts')).href
  );
  const res = createRes();
  await handler({ method: 'POST', headers: {}, body: { faultId: 'gen-1', fault: { title: 'מזויף' } } }, res);
  assert.equal(res.statusCode, 401);
  assert.equal(res.body?.summary, undefined);
});

const failed = results.filter((item) => !item.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
