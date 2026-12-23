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

## Bug #5: Empty lead notes after migration 003

### Reported symptom
"After the latest database migration, the notes on every lead show up empty."

### How I found it
I traced the full notes path from `server/migrations/001`–`003` through `data/lead-desk.db`, `server/seed.js`, `server/app.js`, and `web/src/LeadDetail.jsx`. Querying `data/lead-desk.db` confirmed that all `399` note rows still had intact text in `body`, while `content` was `NULL` on every row:
- Sample row (`id: 1`, `lead_id: 2`): `body: 'Follow-up 1: called, waiting on a reply.'`, `content: null`
- Counts: `total: 399`, `with_body: 399`, `with_content: 0`
- `schema_migrations`: `001_init.sql`, `002_notes.sql`, `003_notes_content.sql`

### Root cause
Two issues caused `notes.content` to be `NULL`:
1. **`server/migrations/003_notes_content.sql:4`:** Immediately after `ALTER TABLE notes ADD COLUMN content TEXT;` (line 3), every existing row has `content IS NULL`. Line 4 ran `UPDATE notes SET content = body WHERE content IS NOT NULL;`, which matched **0 rows** because of the inverted `NULL` check. `GET /api/leads/:id` (`server/app.js:87`) selects `notes.content AS text`, and `web/src/LeadDetail.jsx:41` renders `{n.text}`, so every note appeared empty.
2. **`server/seed.js:35` and `:54`:** The seed script still inserted into `(lead_id, author_id, body, created_at)` without `content`, so newly seeded databases also produced `content = NULL` (since `seed.js` runs `migrate(db)` before inserting sample rows).

`POST /api/leads/:id/notes` (`server/app.js:102-104`) already wrote both `body` and `content`, and `web/src/LeadDetail.jsx` already mapped `{ text }`, so neither required changes.

### Fix
1. Added a new migration **`server/migrations/004_backfill_notes_content.sql`**:
   ```sql
   UPDATE notes SET content = body WHERE content IS NULL;
   ```
   Migrations `001`–`003` were **not** modified.
2. Updated **`server/seed.js`** (`insertNote`) to populate both `body` and `content`.

**Why this approach over alternatives:**
- Because `schema_migrations` records applied filenames and never re-runs them, editing `003_notes_content.sql` would never repair databases where `003` already ran in production. A new `004` migration repairs existing databases safely on deploy and is recorded once in `schema_migrations`.
- Filtering `WHERE content IS NULL` ensures any note whose `content` was already written after `003` is never overwritten.
- Leaving `GET /api/leads/:id` reading `notes.content AS text` (rather than adding a `COALESCE` fallback) keeps the schema migration as the single source of truth instead of masking unmigrated rows.

### Verification
- **Migration check (`npm run migrate` against a temporary copy of `data/lead-desk.db`):**
  - Before: `id: 1` had `content: null`; `total: 399, with_content: 0`.
  - First run: `Applied: 004_backfill_notes_content.sql`
  - Second run: `Nothing to apply` (idempotent)
  - After: `id: 1` had `content: 'Follow-up 1: called, waiting on a reply.'`; `total: 399, with_content: 399, mismatched: 0`; `schema_migrations` contains `001_init.sql` through `004_backfill_notes_content.sql`.
- **Tests (`test/notes-migration.test.js`):**
  - Note: `npm test` still fails on Windows Node `v24.11.1` (`node --test test/` directory-arg error in untouched `package.json`). Ran `node --test test/leads.test.js test/access.test.js test/notes-migration.test.js`.
  - **Before fix (`5f698fd`):** `ℹ tests 13 | pass 11 | fail 2`
    - `pending migrations backfill existing notes from body without overwriting non-empty content` — failed (`actual: null`, `expected: 'Called customer, awaiting PO.'`)
    - `freshly seeded database populates note content` — failed (`actual: null`, `expected: 'Follow-up 1: called, waiting on a reply.'`)
  - **After fix:** `ℹ tests 13 | pass 13 | fail 0` (`815.7979ms`).

