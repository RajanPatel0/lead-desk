import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createMailer } from '../server/lib/mailer.js';
import { addUser } from './helpers.js';

const MIGRATIONS_DIR = join(process.cwd(), 'server', 'migrations');

function applyMigration(db, name) {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
  db.exec(readFileSync(join(MIGRATIONS_DIR, name), 'utf8'));
  db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(name, new Date().toISOString());
}

async function startWithDb(db) {
  const app = createApp({ db, mailer: createMailer(db, { delayMs: 0 }) });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  async function request(path, { method = 'GET', body, userId } = {}) {
    const res = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', ...(userId ? { 'x-user-id': String(userId) } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  }
  return { request, close: () => new Promise((r) => server.close(r)) };
}

test('pending migrations backfill existing notes from body without overwriting non-empty content', async () => {
  const db = openDb(':memory:');
  applyMigration(db, '001_init.sql');
  applyMigration(db, '002_notes.sql');

  addUser(db, { id: 1, role: 'admin', team: 'sales' });
  const leadId = Number(
    db.prepare('INSERT INTO leads (name, email, message, team) VALUES (?, ?, ?, ?)').run(
      'Acme Co',
      'acme@mail.example',
      'Need proposal',
      'sales',
    ).lastInsertRowid,
  );
  // Pre-003 note row
  db.prepare('INSERT INTO notes (lead_id, author_id, body, created_at) VALUES (?, ?, ?, ?)').run(
    leadId,
    1,
    'Called customer, awaiting PO.',
    '2026-12-20T10:00:00.000Z',
  );

  // Production already ran 003
  applyMigration(db, '003_notes_content.sql');

  // Note whose content is already populated must not be overwritten
  db.prepare('INSERT INTO notes (lead_id, author_id, body, content, created_at) VALUES (?, ?, ?, ?, ?)').run(
    leadId,
    1,
    'Old body',
    'Already updated content',
    '2026-12-21T10:00:00.000Z',
  );

  // Run pending migrations and verify idempotency
  migrate(db);
  assert.deepEqual(migrate(db), []);

  const server = await startWithDb(db);
  try {
    const before = await server.request(`/api/leads/${leadId}`, { userId: 1 });
    assert.equal(before.status, 200);
    assert.equal(before.body.notes.length, 2);
    assert.equal(before.body.notes[0].text, 'Called customer, awaiting PO.');
    assert.equal(before.body.notes[1].text, 'Already updated content');

    const created = await server.request(`/api/leads/${leadId}/notes`, {
      method: 'POST',
      userId: 1,
      body: { text: 'Sent revised quote.' },
    });
    assert.equal(created.status, 201);

    const after = await server.request(`/api/leads/${leadId}`, { userId: 1 });
    assert.equal(after.status, 200);
    assert.equal(after.body.notes.length, 3);
    assert.equal(after.body.notes[2].text, 'Sent revised quote.');
  } finally {
    await server.close();
  }
});

test('freshly seeded database populates note content', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lead-desk-seed-'));
  const dbPath = join(dir, 'test.db');
  try {
    execFileSync(process.execPath, ['server/seed.js'], {
      cwd: process.cwd(),
      env: { ...process.env, DB_PATH: dbPath },
      stdio: 'pipe',
    });

    const db = openDb(dbPath);
    const server = await startWithDb(db);
    try {
      const sample = db.prepare('SELECT lead_id, body FROM notes ORDER BY id LIMIT 1').get();
      assert.ok(sample, 'expected seed.js to create notes');

      const res = await server.request(`/api/leads/${sample.lead_id}`, { userId: 1 });
      assert.equal(res.status, 200);
      assert.ok(res.body.notes.length > 0);
      assert.equal(res.body.notes[0].text, sample.body);
    } finally {
      await server.close();
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
