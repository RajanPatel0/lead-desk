# Incidents

*Investigation and fix order in git history: Bug #4, Bug #5, Bug #1, Bug #2, Bug #3, Bug #6. Entries below are ordered numerically for readability.*

## Bug #1: Missing late-night / early-morning IST leads in daily summary

### Reported symptom
"Leads that come in late at night are missing from the next morning's summary."

### How I found it
I inspected `server/lib/digest.js`, the `POST /api/internal/digest` handler in `server/app.js:109-111`, and stored `created_at` values in SQLite (`server/migrations/001_init.sql:19`, `server/seed.js:43`, and `data/lead-desk.db`), which all use UTC ISO-8601 strings ending in `Z` (e.g. `2026-12-23T11:33:44.664Z`). I then wrote deterministic boundary and multi-timezone tests in `test/digest.test.js` using a fixed clock at `2026-12-23T09:00:00+05:30` (`2026-12-23T03:30:00.000Z`).

### Root cause
**`server/lib/digest.js:7-9`:** `digestWindow()` computed the start of "yesterday" without an explicit timezone offset:
```js
const start = new Date(`${ymd}T00:00:00`);
const end = new Date(`${ymd}T23:59:59.999+05:30`);
```
The comment assumed AWS Lambda in `ap-south-1` has an IST system clock, whereas Node parses an offset-less ISO string in the host OS's local timezone (Lambda containers default to UTC). For digest run time `2026-12-23T09:00:00+05:30` (`ymd = 2026-12-22`):
- **Intended IST window:** `[2026-12-22T00:00:00+05:30, 2026-12-23T00:00:00+05:30)` = **`[2026-12-21T18:30:00.000Z, 2026-12-22T18:30:00.000Z)`**
- **Actual window under `TZ=UTC`:** `[2026-12-22T00:00:00.000Z, 2026-12-22T18:29:59.999Z]`
- **Dropped leads:** every lead from `2026-12-21T18:30:00.000Z` through `2026-12-21T23:59:59.999Z` (late night in UTC / `00:00:00`–`05:29:59.999 IST` on `2026-12-22`, a 5h30m gap).

On a developer machine set to `Asia/Calcutta` (UTC+05:30), `new Date(\`${ymd}T00:00:00\`)` happened to match IST midnight, masking the bug locally.

### Fix
Updated **`server/lib/digest.js`** to:
1. Explicitly parse `start` with `+05:30`: `new Date(\`${ymd}T00:00:00+05:30\`)`.
2. Compute `end` as exact next IST midnight (`new Date(start.getTime() + DAY_MS)` — valid because IST has no DST).
3. Query with a half-open interval (`created_at >= ? AND created_at < ?`) using UTC `.toISOString()` bounds matching the format stored in SQLite.

No historical timestamps or database migrations were modified.

### Verification
Test file: `test/digest.test.js` (covers `23:59:59 IST` two days ago, `00:00 IST` yesterday, `00:01 IST` yesterday, `23:30 IST` yesterday, `23:59:59 IST` yesterday, `00:00 IST` today, subprocess checks under `TZ=UTC` / `TZ=Asia/Kolkata` / `TZ=America/New_York`, and the Dec 31 → Jan 1 year boundary).

Note: `npm test` failed on Windows Node `v24.11.1` (`node --test test/` directory-arg error in `package.json`), so tests were executed with `node --test` at the time of this fix (fixed subsequently by changing `package.json` to `node --test`).

- **Before fix (`7fa256d`):**
  - Default TZ (`Asia/Calcutta`): `ℹ tests 16 | pass 14 | fail 2` (`digestWindow` returned `start: '2026-12-22T00:00:00.000Z'`, `end: '2026-12-22T18:29:59.999Z'` under `TZ=UTC`).
  - `TZ=UTC node --test test/digest.test.js`: `ℹ tests 3 | pass 0 | fail 3` — `POST /api/internal/digest` returned only `['Yesterday Late 23:30', 'Yesterday Late 23:59']`, dropping `'Yesterday Start'` and `'Yesterday Early IST'`.
- **After fix:**
  - Default TZ (`Asia/Calcutta`): `ℹ tests 16 | pass 16 | fail 0` (`866.752ms`).
  - `TZ=UTC`: `ℹ tests 16 | pass 16 | fail 0` (`868.1955ms`).

## Bug #2: "Leads today" counter resets to zero on production

### Reported symptom
"The Leads today counter sometimes drops back to zero on the live site. It works fine on the developer's laptop."

### How I found it
I searched `server/` for module- and closure-level mutable state (`let`, `var`, `leadsToday`, `counterDay`, `toDateString`). The only hits were the in-memory counter in `server/app.js`. I then reproduced the multi-instance / cold-start reset in `test/stats.test.js` by creating leads through one `createApp({ db })` instance and querying `GET /api/stats` from a second instance sharing the same SQLite database.

### Root cause
**`server/app.js:12-14`, `:53-57`, `:62-64`:** `leadsToday` and `counterDay` were stored in process memory inside `createApp()`:
```js
let leadsToday = 0;
let counterDay = clock().toDateString();
```
- **Why it worked locally:** On a developer laptop, a single long-running Node process handles every `POST /api/leads` and `GET /api/stats`, so the counter increments and persists in RAM until restart.
- **Why it failed on AWS Lambda:** Lambda runs multiple concurrent instances and freezes/shuts down idle copies. Each instance has its own `leadsToday` starting at `0`, so hitting a different or newly started container returned `0` (or only the subset of leads handled by that container).
- **Secondary boundary bugs:** `clock().toDateString()` used the host OS timezone rather than IST (`+05:30`), and `GET /api/stats` never checked for day rollover between writes.

### Fix
1. Extracted **`istDayWindow(now)`** in **`server/lib/digest.js`** (reusing the exact explicit `+05:30` half-open `[start, end)` calculation from Bug #1) and updated `digestWindow(now)` to call it for yesterday.
2. Removed `leadsToday`, `counterDay`, and the dead increment/reset logic from **`server/app.js`**, and updated `GET /api/stats` to derive the count directly from SQLite:
   ```sql
   SELECT COUNT(*) AS count FROM leads WHERE created_at >= ? AND created_at < ?
   ```
   bound to `start.toISOString()` and `end.toISOString()` for `istDayWindow(clock())`.

### Verification
Test file: `test/stats.test.js` (isolated `:memory:` SQLite shared across multiple `createApp({ db })` instances).

Note: `npm test` failed on Windows Node `v24.11.1` (`node --test test/` directory-arg error in `package.json`), so tests were executed with `node --test` at the time of this fix (fixed subsequently by changing `package.json` to `node --test`).

- **Before fix (`215ff72`):** `ℹ tests 18 | pass 16 | fail 2`
  - `leads today count stays accurate across fresh app instances sharing the same DB` — failed (`0 !== 2`)
  - `leads today count uses explicit IST [start, end) bounds and rolls over on GET` — failed (`0 !== 2`)
- **After fix:**
  - Default TZ (`Asia/Calcutta`): `ℹ tests 18 | pass 18 | fail 0` (`889.5556ms`).
  - `TZ=UTC node --test test/stats.test.js`: `ℹ tests 2 | pass 2 | fail 0` (`450.8596ms`).

## Bug #3: Slow leads list due to N+1 queries and missing indexes

### Reported symptom
"The leads list takes several seconds to load now that we have a few hundred leads."

### How I found it
I inspected `GET /api/leads` in `server/app.js:60-73`, checked `sqlite_master` indexes in `data/lead-desk.db`, and ran `EXPLAIN QUERY PLAN` on each query. I then wrote a deterministic query-counting test in `test/leads-perf.test.js` (wrapping `db.prepare` in a `Proxy`) comparing 50 vs. 250 leads without relying on wall-clock sleeps.

### Root cause
**`server/app.js:60-73`:** Classic **N+1 query pattern** compounded by missing indexes:
1. 1 query for `requireUser` (`SELECT * FROM users WHERE id = ?`)
2. 1 query for `SELECT * FROM leads WHERE ... ORDER BY created_at DESC` (`SCAN leads` + `USE TEMP B-TREE FOR ORDER BY`)
3. For **each** lead with `owner_id`: `SELECT name FROM users WHERE id = ?`
4. For **each** lead: `SELECT COUNT(*) AS count FROM notes WHERE lead_id = ?` (`SCAN notes` — full table scan on every single lead because `notes(lead_id)` had no index)

Measured query counts and estimated hosted-SQLite latency (~10 ms/query round trip per README):

| Dataset | Before (queries) | Est. latency (before) | After (queries) | Est. latency (after) |
|---|---|---|---|---|
| 50 leads (34 owned) | 86 | ~0.86 s | 2 | ~20 ms |
| 250 leads (167 owned) | 419 | ~4.19 s | 2 | ~20 ms |
| 400 seeded leads (267 owned) | 669 | ~6.69 s | 2 | ~20 ms |

### Fix
1. Replaced the per-lead loop in **`server/app.js`** (`GET /api/leads`) with a single parameterized SQL query using `LEFT JOIN users` and a correlated scalar subquery for `notes_count`, preserving the exact response JSON shape (`owner_name`, `notes_count`, `created_at DESC` ordering) and server-side `leadScope(req.user)`.
2. Added **`server/migrations/005_indexes.sql`** (without touching `001`–`004`):
   ```sql
   CREATE INDEX IF NOT EXISTS idx_notes_lead_id ON notes(lead_id);
   CREATE INDEX IF NOT EXISTS idx_leads_created_at ON leads(created_at DESC);
   ```

**Why this query + indexes over `LEFT JOIN notes ... GROUP BY leads.id`:**
Testing `EXPLAIN QUERY PLAN` empirically showed that `GROUP BY leads.id` still required `USE TEMP B-TREE FOR ORDER BY` even with `idx_leads_created_at`, whereas `LEFT JOIN users` + correlated scalar subquery uses both indexes cleanly:
- **Before (per-lead queries):** `SCAN leads` + `USE TEMP B-TREE FOR ORDER BY`, plus `SCAN notes` repeated once per lead.
- **After (`005_indexes.sql` + single query):**
  - `SCAN leads USING INDEX idx_leads_created_at` (no temp B-tree sort)
  - `SEARCH users USING INTEGER PRIMARY KEY (rowid=?) LEFT-JOIN`
  - `SEARCH notes USING COVERING INDEX idx_notes_lead_id (lead_id=?)` (no table scan, no automatic covering index)

Because total SQL round trips are now fixed at **2** (1 auth + 1 list query), network latency stays **O(1)** as lead count grows.

### Verification
Test file: `test/leads-perf.test.js`.

Note: `npm test` failed on Windows Node `v24.11.1` (`node --test test/` directory-arg error in `package.json`), so tests were executed with `node --test` at the time of this fix (fixed subsequently by changing `package.json` to `node --test`).

- **Before fix (`3935be4`):** `ℹ tests 20 | pass 19 | fail 1`
  - `GET /api/leads uses a constant bounded query count independent of lead count` — failed: `expected constant <= 3 queries, got 86 for 50 leads and 419 for 250 leads`.
- **After fix:** `ℹ tests 20 | pass 20 | fail 0` (`980.6875ms`).
- **Migration check (`npm run migrate` against a temporary copy of `data/lead-desk.db`):** `Applied: 004_backfill_notes_content.sql, 005_indexes.sql`; `schema_migrations` lists `001`–`005`.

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

Note: `npm test` failed on Windows Node `v24.11.1` because `package.json` invoked `node --test test/` (a directory path, throwing `MODULE_NOT_FOUND` for `test`). Running the test files directly with `node --test test/leads.test.js test/access.test.js` executed the suite at the time of this fix (fixed subsequently by changing `package.json` to `node --test`).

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
  - Note: `npm test` failed on Windows Node `v24.11.1` (`node --test test/` directory-arg error in `package.json`). Ran `node --test test/leads.test.js test/access.test.js test/notes-migration.test.js` at the time of this fix (fixed subsequently by changing `package.json` to `node --test`).
  - **Before fix (`5f698fd`):** `ℹ tests 13 | pass 11 | fail 2`
    - `pending migrations backfill existing notes from body without overwriting non-empty content` — failed (`actual: null`, `expected: 'Called customer, awaiting PO.'`)
    - `freshly seeded database populates note content` — failed (`actual: null`, `expected: 'Follow-up 1: called, waiting on a reply.'`)
  - **After fix:** `ℹ tests 13 | pass 13 | fail 0` (`815.7979ms`).

## Bug #6: Duplicate leads and duplicate thank-you emails on retries

### Reported symptom
"Some people get our thank-you message twice, and their lead shows up twice in the list."

### How I found it
I inspected `POST /api/leads` (`server/app.js:32-50`), `server/lib/mailer.js`, the `leads` schema (`server/migrations/001_init.sql:9-20`), `data/lead-desk.db` (`400` leads, `0` non-null `submission_id` values), and `web/src/EnquiryForm.jsx`. I then wrote sequential and concurrent (`Promise.all`) retry tests in `test/enquiries-idempotency.test.js`.

### Root cause
Three reinforcing gaps allowed duplicate submissions:
1. **No uniqueness constraint or deduplication on `submission_id`:** `EnquiryForm.jsx:8` already generates a UUID per attempt and sends it as `submission_id`, and `leads` already stores the column (`001_init.sql:18`), but there was no `UNIQUE` index and `POST /api/leads` never checked for an existing row.
2. **Thank-you email sent *before* the insert (`server/app.js:39-47`):** `await mailer.send(...)` ran prior to `INSERT INTO leads`. Under concurrent retries (during the async mail delay) or even with a unique constraint in place, both requests would send thank-you emails before either insert resolved.
3. **No in-flight guard on the form (`web/src/EnquiryForm.jsx:13-24`, `:39`):** Clicking Send again on a slow mobile connection fired duplicate `POST /api/leads` requests with the same `submission_id`.

### Fix
1. Added **`server/migrations/006_unique_submission_id.sql`** (without editing `001`–`005`):
   ```sql
   CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_submission_id
     ON leads(submission_id)
     WHERE submission_id IS NOT NULL;
   ```
   Using a partial unique index keeps omitted/`NULL` `submission_id` callers backwards compatible. *(Operational note: confirm no pre-existing duplicate non-null `submission_id` values exist in production before applying `006`.)*
2. Updated **`POST /api/leads` (`server/app.js`)** to normalize optional `submission_id` (blank strings → `null`), execute **`INSERT ... ON CONFLICT(submission_id) WHERE submission_id IS NOT NULL DO NOTHING`** first, return `200 { id: existing.id, duplicate: true }` when `result.changes === 0`, and call `await mailer.send(...)` **only** when `result.changes === 1`.
3. Added a `submitting` state guard and `disabled={submitting}` button state in **`web/src/EnquiryForm.jsx`** (preserving the existing behavior of keeping `submissionId` across failed requests and rotating it only after confirmed success).

**Why frontend disabling alone is not enough:**
Mobile network retries, browser reloads, concurrent Lambda instances, and direct API calls from embedded forms can still send the same request twice even when the button is disabled. Enforcing uniqueness atomically in SQLite and gating `mailer.send` strictly on `result.changes === 1` guarantees at-most-one lead and at-most-one thank-you email without holding a SQLite write lock across the async email call.

*(Trade-off: if the email provider transiently fails after the lead row commits, a retry with the same `submission_id` treats the lead as already processed and will not resend automatically; an outbox/retry worker would be needed for at-least-once delivery if required later.)*

### Verification
Test file: `test/enquiries-idempotency.test.js`.

Note: `npm test` failed on Windows Node `v24.11.1` (`node --test test/` directory-arg error in `package.json`), so tests were executed with `node --test` at the time of this fix (fixed subsequently by changing `package.json` to `node --test`).

- **Before fix (`5a42470`):** `ℹ tests 24 | pass 22 | fail 2`
  - `sequential retries with the same submission_id create one lead and send one email` — failed (`201 !== 200`)
  - `concurrent duplicate submissions with the same submission_id create one lead and send one email` — failed (`actual: [ 201, 201 ]`, `expected: [ 200, 201 ]`)
- **After fix:**
  - `node --test`: `ℹ tests 24 | pass 24 | fail 0` (`1398.28ms`).
  - `npm run build` (Vite): succeeded in `1.43s`.
  - `npm run migrate` on a temporary copy of `data/lead-desk.db`: `Applied: 004_backfill_notes_content.sql, 005_indexes.sql, 006_unique_submission_id.sql`; rerun: `Nothing to apply`.

## Out-of-scope observations
`POST /api/internal/digest` and `GET /api/stats` are unauthenticated by existing design (matching the README/app contract). They were intentionally left unchanged to keep changes strictly scoped to the 6 reported bugs.
