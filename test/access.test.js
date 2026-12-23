import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, addUser } from './helpers.js';

function seedTeamsAndLeads(db) {
  // Matches the 5 seeded users in server/seed.js
  addUser(db, { id: 1, role: 'admin', team: 'sales' }); // Asha Rao
  addUser(db, { id: 2, role: 'manager', team: 'sales' }); // Ravi Menon
  addUser(db, { id: 3, role: 'manager', team: 'accounts' }); // Meera Shah
  addUser(db, { id: 4, role: 'member', team: 'sales' }); // Kabir Singh
  addUser(db, { id: 5, role: 'member', team: 'accounts' }); // Neha Iyer

  const insertLead = db.prepare(
    'INSERT INTO leads (name, email, message, team, owner_id) VALUES (?, ?, ?, ?, ?)',
  );

  const ids = {
    salesRavi: Number(insertLead.run('Sales Ravi', 'sr@mail.example', 'Quote', 'sales', 2).lastInsertRowid),
    salesKabir: Number(insertLead.run('Sales Kabir', 'sk@mail.example', 'Quote', 'sales', 4).lastInsertRowid),
    salesUnassigned: Number(insertLead.run('Sales Open', 'so@mail.example', 'Quote', 'sales', null).lastInsertRowid),
    accountsMeera: Number(insertLead.run('Accounts Meera', 'am@mail.example', 'Invoice', 'accounts', 3).lastInsertRowid),
    accountsNeha: Number(insertLead.run('Accounts Neha', 'an@mail.example', 'Invoice', 'accounts', 5).lastInsertRowid),
    accountsUnassigned: Number(
      insertLead.run('Accounts Open', 'ao@mail.example', 'Invoice', 'accounts', null).lastInsertRowid,
    ),
  };

  return ids;
}

test('sales manager only sees sales leads in the list', async () => {
  const t = await startTestServer();
  try {
    const ids = seedTeamsAndLeads(t.db);
    const res = await t.request('/api/leads', { userId: 2 });
    assert.equal(res.status, 200);
    assert.deepEqual(
      res.body.map((l) => l.id).sort((a, b) => a - b),
      [ids.salesRavi, ids.salesKabir, ids.salesUnassigned].sort((a, b) => a - b),
    );
    assert.ok(res.body.every((l) => l.team === 'sales'));
  } finally {
    await t.close();
  }
});

test('sales manager cannot bypass team scoping via query params', async () => {
  const t = await startTestServer();
  try {
    seedTeamsAndLeads(t.db);
    const res = await t.request('/api/leads?team=accounts', { userId: 2 });
    assert.equal(res.status, 200);
    assert.equal(res.body.length, 3);
    assert.ok(res.body.every((l) => l.team === 'sales'));
  } finally {
    await t.close();
  }
});

test('sales manager cannot read or annotate an accounts lead by direct id', async () => {
  const t = await startTestServer();
  try {
    const ids = seedTeamsAndLeads(t.db);
    const detailRes = await t.request(`/api/leads/${ids.accountsMeera}`, { userId: 2 });
    assert.equal(detailRes.status, 404);

    const noteRes = await t.request(`/api/leads/${ids.accountsMeera}/notes`, {
      method: 'POST',
      userId: 2,
      body: { text: 'Should not be allowed' },
    });
    assert.equal(noteRes.status, 404);
    assert.equal(
      t.db.prepare('SELECT COUNT(*) AS n FROM notes WHERE lead_id = ?').get(ids.accountsMeera).n,
      0,
    );
  } finally {
    await t.close();
  }
});

test('accounts manager only sees accounts leads and cannot read sales leads by id', async () => {
  const t = await startTestServer();
  try {
    const ids = seedTeamsAndLeads(t.db);
    const listRes = await t.request('/api/leads', { userId: 3 });
    assert.equal(listRes.status, 200);
    assert.deepEqual(
      listRes.body.map((l) => l.id).sort((a, b) => a - b),
      [ids.accountsMeera, ids.accountsNeha, ids.accountsUnassigned].sort((a, b) => a - b),
    );
    assert.ok(listRes.body.every((l) => l.team === 'accounts'));

    const detailRes = await t.request(`/api/leads/${ids.salesRavi}`, { userId: 3 });
    assert.equal(detailRes.status, 404);
  } finally {
    await t.close();
  }
});

test('admin still sees leads from both teams', async () => {
  const t = await startTestServer();
  try {
    const ids = seedTeamsAndLeads(t.db);
    const listRes = await t.request('/api/leads', { userId: 1 });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.body.length, 6);

    const detailRes = await t.request(`/api/leads/${ids.accountsMeera}`, { userId: 1 });
    assert.equal(detailRes.status, 200);
    assert.equal(detailRes.body.id, ids.accountsMeera);
  } finally {
    await t.close();
  }
});

test('members only see their own or unassigned leads in their team', async () => {
  const t = await startTestServer();
  try {
    const ids = seedTeamsAndLeads(t.db);

    const kabirList = await t.request('/api/leads', { userId: 4 });
    assert.equal(kabirList.status, 200);
    assert.deepEqual(
      kabirList.body.map((l) => l.id).sort((a, b) => a - b),
      [ids.salesKabir, ids.salesUnassigned].sort((a, b) => a - b),
    );
    assert.equal((await t.request(`/api/leads/${ids.salesRavi}`, { userId: 4 })).status, 404);
    assert.equal((await t.request(`/api/leads/${ids.accountsNeha}`, { userId: 4 })).status, 404);

    const nehaList = await t.request('/api/leads', { userId: 5 });
    assert.equal(nehaList.status, 200);
    assert.deepEqual(
      nehaList.body.map((l) => l.id).sort((a, b) => a - b),
      [ids.accountsNeha, ids.accountsUnassigned].sort((a, b) => a - b),
    );
    assert.equal((await t.request(`/api/leads/${ids.accountsMeera}`, { userId: 5 })).status, 404);
    assert.equal((await t.request(`/api/leads/${ids.salesKabir}`, { userId: 5 })).status, 404);
  } finally {
    await t.close();
  }
});

test('missing or invalid x-user-id returns 401 on lead routes', async () => {
  const t = await startTestServer();
  try {
    const ids = seedTeamsAndLeads(t.db);
    assert.equal((await t.request('/api/leads')).status, 401);
    assert.equal((await t.request('/api/leads', { userId: 999 })).status, 401);
    assert.equal((await t.request(`/api/leads/${ids.salesRavi}`)).status, 401);
    assert.equal((await t.request(`/api/leads/${ids.salesRavi}`, { userId: 'abc' })).status, 401);
  } finally {
    await t.close();
  }
});
