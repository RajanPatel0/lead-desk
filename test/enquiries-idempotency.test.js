import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer } from './helpers.js';

test('sequential retries with the same submission_id create one lead and send one email', async () => {
  const t = await startTestServer();
  try {
    const payload = {
      name: 'Priya Nair',
      email: 'priya@mail.example',
      message: 'Please share pricing.',
      submission_id: 'sub-seq-001',
    };

    const first = await t.request('/api/leads', { method: 'POST', body: payload });
    const second = await t.request('/api/leads', { method: 'POST', body: payload });

    assert.equal(first.status, 201);
    assert.equal(second.status, 200);
    assert.equal(second.body.id, first.body.id);
    assert.equal(second.body.duplicate, true);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  } finally {
    await t.close();
  }
});

test('concurrent duplicate submissions with the same submission_id create one lead and send one email', async () => {
  const t = await startTestServer();
  try {
    const payload = {
      name: 'Rohan Desai',
      email: 'rohan@mail.example',
      message: 'Call me back.',
      submission_id: 'sub-race-001',
    };

    const [a, b] = await Promise.all([
      t.request('/api/leads', { method: 'POST', body: payload }),
      t.request('/api/leads', { method: 'POST', body: payload }),
    ]);

    const statuses = [a.status, b.status].sort((x, y) => x - y);
    assert.deepEqual(statuses, [200, 201]);
    assert.equal(a.body.id, b.body.id);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  } finally {
    await t.close();
  }
});

test('new submission from the same person with a new submission_id creates a second lead and email', async () => {
  const t = await startTestServer();
  try {
    const base = { name: 'Aarav Bose', email: 'aarav@mail.example', message: 'Project enquiry.' };
    const first = await t.request('/api/leads', { method: 'POST', body: { ...base, submission_id: 'sub-new-1' } });
    const second = await t.request('/api/leads', { method: 'POST', body: { ...base, submission_id: 'sub-new-2' } });

    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    assert.notEqual(second.body.id, first.body.id);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 2);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 2);
  } finally {
    await t.close();
  }
});

test('submissions omitting submission_id remain backwards compatible', async () => {
  const t = await startTestServer();
  try {
    const first = await t.request('/api/leads', {
      method: 'POST',
      body: { name: 'Caller One', email: 'one@mail.example', message: 'Hello' },
    });
    const second = await t.request('/api/leads', {
      method: 'POST',
      body: { name: 'Caller One', email: 'one@mail.example', message: 'Hello again', submission_id: '' },
    });

    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    assert.notEqual(second.body.id, first.body.id);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 2);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 2);
  } finally {
    await t.close();
  }
});
