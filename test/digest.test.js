import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { startTestServer } from './helpers.js';
import { digestWindow } from '../server/lib/digest.js';

const DIGEST_RUN_AT = new Date('2026-12-23T09:00:00+05:30'); // 2026-12-23T03:30:00.000Z

function seedBoundaryLeads(db) {
  const insert = db.prepare(
    'INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)',
  );
  const rows = [
    ['Two Days Ago Late', 'old@mail.example', 'Old', 'sales', '2026-12-21T18:29:59.000Z'], // 2026-12-21 23:59:59 IST
    ['Yesterday Start', 'start@mail.example', 'Start', 'sales', '2026-12-21T18:30:00.000Z'], // 2026-12-22 00:00:00 IST
    ['Yesterday Early IST', 'early@mail.example', 'Early', 'sales', '2026-12-21T18:31:00.000Z'], // 2026-12-22 00:01:00 IST
    ['Yesterday Late 23:30', 'late1@mail.example', 'Late', 'sales', '2026-12-22T18:00:00.000Z'], // 2026-12-22 23:30:00 IST
    ['Yesterday Late 23:59', 'late2@mail.example', 'Late', 'accounts', '2026-12-22T18:29:59.000Z'], // 2026-12-22 23:59:59 IST
    ['Today Midnight IST', 'today@mail.example', 'Today', 'sales', '2026-12-22T18:30:00.000Z'], // 2026-12-23 00:00:00 IST
  ];
  for (const row of rows) insert.run(...row);
}

test('POST /api/internal/digest summarizes exactly the previous IST day [00:00 IST, next 00:00 IST)', async () => {
  const t = await startTestServer({ clock: () => DIGEST_RUN_AT });
  try {
    seedBoundaryLeads(t.db);

    const res = await t.request('/api/internal/digest', { method: 'POST' });
    assert.equal(res.status, 200);
    assert.equal(res.body.date, '2026-12-22');
    assert.deepEqual(
      res.body.leads.map((l) => l.name),
      ['Yesterday Start', 'Yesterday Early IST', 'Yesterday Late 23:30', 'Yesterday Late 23:59'],
    );
    assert.equal(res.body.count, 4);

    const mail = t.db.prepare('SELECT to_addr, subject, body FROM outbox').get();
    assert.equal(mail.to_addr, 'sales-head@leaddesk.example');
    assert.equal(mail.subject, 'Lead summary for 2026-12-22');
    assert.match(mail.body, /Yesterday Early IST/);
    assert.match(mail.body, /Yesterday Late 23:30/);
    assert.match(mail.body, /Yesterday Late 23:59/);
    assert.doesNotMatch(mail.body, /Two Days Ago Late/);
    assert.doesNotMatch(mail.body, /Today Midnight IST/);
  } finally {
    await t.close();
  }
});

test('digestWindow returns identical half-open IST bounds regardless of server TZ', () => {
  const expected = {
    ymd: '2026-12-22',
    start: '2026-12-21T18:30:00.000Z',
    end: '2026-12-22T18:30:00.000Z',
  };

  for (const tz of ['UTC', 'Asia/Kolkata', 'America/New_York']) {
    const out = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { digestWindow } from './server/lib/digest.js';
         const w = digestWindow(new Date('${DIGEST_RUN_AT.toISOString()}'));
         console.log(JSON.stringify({ ymd: w.ymd, start: w.start.toISOString(), end: w.end.toISOString() }));`,
      ],
      { cwd: process.cwd(), env: { ...process.env, TZ: tz }, encoding: 'utf8' },
    );
    assert.deepEqual(JSON.parse(out.trim()), expected, `unexpected digestWindow under TZ=${tz}`);
  }
});

test('digestWindow works cleanly across month/year boundaries in IST', () => {
  const jan1Morning = new Date('2027-01-01T09:00:00+05:30');
  const w = digestWindow(jan1Morning);
  assert.equal(w.ymd, '2026-12-31');
  assert.equal(w.start.toISOString(), '2026-12-30T18:30:00.000Z');
  assert.equal(w.end.toISOString(), '2026-12-31T18:30:00.000Z');
});
