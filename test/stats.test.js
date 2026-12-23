import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createMailer } from '../server/lib/mailer.js';

async function startInstance(db, { clock } = {}) {
  const app = createApp({ db, mailer: createMailer(db, { delayMs: 0 }), clock });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  async function request(path, { method = 'GET', body } = {}) {
    const res = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  }
  return { request, close: () => new Promise((r) => server.close(r)) };
}

test('leads today count stays accurate across fresh app instances sharing the same DB', async () => {
  const db = openDb(':memory:');
  migrate(db);

  const instanceA = await startInstance(db);
  const instanceB = await startInstance(db);
  try {
    await instanceA.request('/api/leads', {
      method: 'POST',
      body: { name: 'Lead One', email: 'one@mail.example', message: 'Hi' },
    });
    await instanceA.request('/api/leads', {
      method: 'POST',
      body: { name: 'Lead Two', email: 'two@mail.example', message: 'Hi' },
    });

    // Fresh/other Lambda instance must read the real count from SQLite, not 0.
    const statsB = await instanceB.request('/api/stats');
    assert.equal(statsB.status, 200);
    assert.equal(statsB.body.leadsToday, 2);

    // A lead created on instance B must be visible to instance A too.
    await instanceB.request('/api/leads', {
      method: 'POST',
      body: { name: 'Lead Three', email: 'three@mail.example', message: 'Hi' },
    });
    const statsA = await instanceA.request('/api/stats');
    assert.equal(statsA.status, 200);
    assert.equal(statsA.body.leadsToday, 3);
  } finally {
    await instanceA.close();
    await instanceB.close();
    db.close();
  }
});

test('leads today count uses explicit IST [start, end) bounds and rolls over on GET', async () => {
  const db = openDb(':memory:');
  migrate(db);

  const insert = db.prepare(
    'INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)',
  );
  insert.run('Yesterday Late IST', 'y@mail.example', 'Old', 'sales', '2026-12-22T18:29:59.000Z'); // 2026-12-22 23:59:59 IST
  insert.run('Today Start IST', 't1@mail.example', 'New', 'sales', '2026-12-22T18:30:00.000Z'); // 2026-12-23 00:00:00 IST
  insert.run('Today Early IST', 't2@mail.example', 'New', 'accounts', '2026-12-22T20:00:00.000Z'); // 2026-12-23 01:30:00 IST
  insert.run('Tomorrow Start IST', 'n@mail.example', 'Next', 'sales', '2026-12-23T18:30:00.000Z'); // 2026-12-24 00:00:00 IST

  let now = new Date('2026-12-23T02:00:00+05:30');
  const instance = await startInstance(db, { clock: () => now });
  try {
    const day1 = await instance.request('/api/stats');
    assert.equal(day1.status, 200);
    assert.equal(day1.body.leadsToday, 2);

    // Advance past IST midnight with no new POST requests
    now = new Date('2026-12-24T00:05:00+05:30');
    const day2 = await instance.request('/api/stats');
    assert.equal(day2.status, 200);
    assert.equal(day2.body.leadsToday, 1);
  } finally {
    await instance.close();
    db.close();
  }
});
