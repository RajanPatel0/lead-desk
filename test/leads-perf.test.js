import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createMailer } from '../server/lib/mailer.js';
import { addUser } from './helpers.js';

function trackQueries(db) {
  const counter = { count: 0 };
  const proxy = new Proxy(db, {
    get(target, prop) {
      if (prop === 'prepare') {
        return (sql) => {
          const stmt = target.prepare(sql);
          return new Proxy(stmt, {
            get(s, key) {
              if (key === 'get' || key === 'all' || key === 'run') {
                return (...args) => {
                  counter.count += 1;
                  return s[key](...args);
                };
              }
              const value = s[key];
              return typeof value === 'function' ? value.bind(s) : value;
            },
          });
        };
      }
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { db: proxy, counter };
}

function seedLeads(db, count, startIndex = 0) {
  const insertLead = db.prepare(
    'INSERT INTO leads (name, email, phone, message, team, owner_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  const insertNote = db.prepare('INSERT INTO notes (lead_id, author_id, body, content, created_at) VALUES (?, ?, ?, ?, ?)');
  const baseMs = Date.parse('2026-12-23T12:00:00.000Z');

  for (let i = startIndex; i < startIndex + count; i++) {
    const team = i % 3 === 0 ? 'accounts' : 'sales';
    const ownerId = i % 3 === 0 ? 3 : i % 3 === 1 ? 2 : null;
    const createdAt = new Date(baseMs - i * 60_000).toISOString();
    const leadId = Number(
      insertLead.run(`Lead ${i}`, `lead${i}@mail.example`, `9800000${i}`, `Msg ${i}`, team, ownerId, createdAt)
        .lastInsertRowid,
    );
    const noteTotal = i % 3; // 0, 1, or 2 notes
    for (let n = 0; n < noteTotal; n++) {
      insertNote.run(leadId, team === 'sales' ? 2 : 3, `Note ${n}`, `Note ${n}`, createdAt);
    }
  }
}

async function startTrackedServer(db) {
  const { db: trackedDb, counter } = trackQueries(db);
  const app = createApp({ db: trackedDb, mailer: createMailer(db, { delayMs: 0 }) });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  async function request(path, { userId } = {}) {
    const res = await fetch(base + path, {
      headers: { 'x-user-id': String(userId) },
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  }
  return { counter, request, close: () => new Promise((r) => server.close(r)) };
}

test('GET /api/leads uses a constant bounded query count independent of lead count', async () => {
  const db = openDb(':memory:');
  migrate(db);
  addUser(db, { id: 1, role: 'admin', team: 'sales' });
  addUser(db, { id: 2, role: 'manager', team: 'sales' });
  addUser(db, { id: 3, role: 'manager', team: 'accounts' });

  const server = await startTrackedServer(db);
  try {
    seedLeads(db, 50, 0);
    server.counter.count = 0;
    const res50 = await server.request('/api/leads', { userId: 1 });
    const count50 = server.counter.count;
    assert.equal(res50.status, 200);
    assert.equal(res50.body.length, 50);

    seedLeads(db, 200, 50);
    server.counter.count = 0;
    const res250 = await server.request('/api/leads', { userId: 1 });
    const count250 = server.counter.count;
    assert.equal(res250.status, 200);
    assert.equal(res250.body.length, 250);

    assert.ok(
      count250 <= 3 && count250 === count50,
      `expected constant <= 3 queries, got ${count50} for 50 leads and ${count250} for 250 leads`,
    );
  } finally {
    await server.close();
    db.close();
  }
});

test('GET /api/leads preserves response shape, ordering, owner_name, and notes_count', async () => {
  const db = openDb(':memory:');
  migrate(db);
  addUser(db, { id: 1, role: 'admin', team: 'sales' });
  addUser(db, { id: 2, role: 'manager', team: 'sales' });
  addUser(db, { id: 3, role: 'manager', team: 'accounts' });
  seedLeads(db, 3, 0);

  const server = await startTrackedServer(db);
  try {
    const res = await server.request('/api/leads', { userId: 1 });
    assert.equal(res.status, 200);
    assert.deepEqual(
      res.body.map((l) => l.name),
      ['Lead 0', 'Lead 1', 'Lead 2'],
    );
    assert.deepEqual(Object.keys(res.body[0]).sort(), [
      'created_at',
      'email',
      'id',
      'message',
      'name',
      'notes_count',
      'owner_id',
      'owner_name',
      'phone',
      'source',
      'submission_id',
      'team',
    ]);
    assert.equal(res.body[0].owner_name, 'User 3');
    assert.equal(res.body[0].notes_count, 0);
    assert.equal(res.body[1].owner_name, 'User 2');
    assert.equal(res.body[1].notes_count, 1);
    assert.equal(res.body[2].owner_name, null);
    assert.equal(res.body[2].notes_count, 2);
  } finally {
    await server.close();
    db.close();
  }
});
