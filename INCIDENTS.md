# Incidents

## Bug #4: Cross-team lead access for managers (and direct-ID bypass)

### Reported symptom
"A sales manager says she can see leads that belong to the Accounts team."

### How I found it
I read the authorization helper in `server/lib/access.js` alongside every route in `server/app.js` that returns or modifies lead data (`GET /api/leads`, `GET /api/leads/:id`, `POST /api/leads/:id/notes`). I then reproduced the leak with isolated in-memory SQLite tests in `test/access.test.js` covering all 5 seeded user roles/teams (`admin/sales`, `manager/sales`, `manager/accounts`, `member/sales`, `member/accounts`), query-param overrides (`?team=accounts`), direct-ID reads/note writes, and missing/invalid `x-user-id` headers.

### Root cause
Two server-side authorization bugs:
1. **`server/lib/access.js:6`:** `leadScope(user)` returned `{ where: '1 = 1', params: [] }` for both `admin` **and** `manager`, contradicting its own documented rule on line 3 (`manager - every lead in their team`). As a result, `GET /api/leads` returned leads from all teams to any manager.
2. **`server/app.js:81-106`:** `GET /api/leads/:id` and `POST /api/leads/:id/notes` only checked `requireUser` and queried `leads` by `id` without applying `leadScope(req.user)`, allowing managers and members to read or add notes to unauthorized leads by ID.

### Fix
1. Updated `server/lib/access.js` so `admin` receives `{ where: '1 = 1', params: [] }`, `manager` receives `{ where: 'leads.team = ?', params: [user.team] }`, and `member` remains restricted to `leads.team = ? AND (leads.owner_id = ? OR leads.owner_id IS NULL)`.
2. Applied `leadScope(req.user)` with parameterized SQL in both `GET /api/leads/:id` and `POST /api/leads/:id/notes` using `WHERE id = ? AND (${scope.where})`, returning `404 { error: 'Lead not found' }` for out-of-scope leads.

**Why this approach over alternatives:**
- Enforcing scope in `leadScope()` and on every single-lead route fixes the leak at the single authoritative server-side boundary rather than duplicating checks per route or relying on frontend filtering.
- Returning `404` instead of `403` matches the existing `{ error: 'Lead not found' }` convention in `server/app.js` and avoids confirming whether an out-of-scope lead ID exists.
- `GET /api/leads` ignores query parameters like `?team=accounts`, so no extra query-param filtering logic was needed.

### Verification
Test file: `test/access.test.js` (isolated `:memory:` SQLite via `startTestServer()`).

Note: `npm test` fails on Windows Node `v24.11.1` because `package.json` invokes `node --test test/` (a directory path, throwing `MODULE_NOT_FOUND` for `test`). Running the test files directly with `node --test test/leads.test.js test/access.test.js` executes the full suite without modifying `package.json`.

**Before fix (`c25a3b7`):** `ℹ tests 11 | pass 6 | fail 5`
- `sales manager only sees sales leads in the list` — failed (`actual: [ 1, 2, 3, 4, 5, 6 ]`, `expected: [ 1, 2, 3 ]`)
- `sales manager cannot bypass team scoping via query params` — failed (`6 !== 3`)
- `sales manager cannot read or annotate an accounts lead by direct id` — failed (`200 !== 404`)
- `accounts manager only sees accounts leads and cannot read sales leads by id` — failed (`actual: [ 1, 2, 3, 4, 5, 6 ]`, `expected: [ 4, 5, 6 ]`)
- `members only see their own or unassigned leads in their team` — failed (`200 !== 404`)
- Passing before fix: `admin still sees leads from both teams`, `missing or invalid x-user-id returns 401 on lead routes`, and all 4 tests in `test/leads.test.js`.

**After fix:** `ℹ tests 11 | pass 11 | fail 0` (`472.9518ms`).
- All 7 tests in `test/access.test.js` pass.
- All 4 tests in `test/leads.test.js` pass.
