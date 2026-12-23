# Lead Desk

Lead Desk collects enquiries from the contact forms on client websites, lists them for the sales and accounts teams, and emails the sales head a summary of the previous day's leads every morning.

## Requirements

- Node.js 22.13 or later (the app uses the built-in `node:sqlite` module)
- npm

No accounts, API keys or paid services are needed.

## Setup

```bash
npm install
npm run seed      # creates data/lead-desk.db with sample users and leads (applies all migrations)
npm run migrate   # optional: applies pending migrations (004–006) to an existing database
```

Run the API and the web app in two terminals:

```bash
npm run server    # API on http://localhost:4000
npm run web       # web app on http://localhost:5173
```

Run the tests and frontend build:

```bash
npm test              # runs all test suites via `node --test` (works on Windows, macOS, Linux)
TZ=UTC npm test       # optional: verify IST timezone independence (PowerShell: $env:TZ='UTC'; npm test)
npm run build         # builds the React app into dist/
```

All 24 tests across 7 `*.test.js` files pass (bare `node --test` also counts `test/helpers.js` as a passing module, reporting `25/25`).

## Using the app

There is no login screen. Pick a user from the "Signed in as" menu at the top; the web app sends that user's id in the `x-user-id` header.

| User | Role | Team |
|---|---|---|
| Asha Rao | admin | sales |
| Ravi Menon | manager | sales |
| Meera Shah | manager | accounts |
| Kabir Singh | member | sales |
| Neha Iyer | member | accounts |

The "Enquiry form" page is the same form that is embedded on client websites.

Emails are not really sent. They are written to the `outbox` table, so you can see them with any SQLite viewer or with:

```bash
node -e "const {DatabaseSync}=require('node:sqlite');console.table(new DatabaseSync('data/lead-desk.db').prepare('select * from outbox order by id desc limit 10').all())"
```

## Project layout

```
server/
  app.js              routes
  db.js               database connection and migration runner
  migrate.js          applies pending migrations (npm run migrate)
  seed.js             sample data
  lib/access.js       who can see which leads
  lib/digest.js       daily lead summary
  lib/mailer.js       email sending
  migrations/         SQL migrations, applied in name order
web/src/              React app
test/                 tests (node:test)
INCIDENTS.md          root-cause write-ups and before/after verification for all 6 bugs
```

## Database changes

Add a new numbered file to `server/migrations/`. The runner records each applied file in `schema_migrations` and never runs it again, so a migration that has already run in production must not be edited.

Migrations `004`–`006` were added without modifying `001`–`003`:
- `004_backfill_notes_content.sql` — copies `notes.body` into `notes.content` where `content IS NULL`
- `005_indexes.sql` — adds `idx_notes_lead_id` and `idx_leads_created_at`
- `006_unique_submission_id.sql` — adds partial unique index `idx_leads_submission_id` (`WHERE submission_id IS NOT NULL`)

## Summary of fixes

See [`INCIDENTS.md`](INCIDENTS.md) for full root-cause analysis, trade-offs, and before/after test output for each bug:

1. **Daily summary missing late-night/early-morning IST leads** — explicit `+05:30` half-open `[start, end)` window in `server/lib/digest.js`.
2. **"Leads today" counter resetting to zero** — derived from SQLite over the current IST day instead of in-memory state (`server/app.js`, `server/lib/digest.js`).
3. **Slow leads list** — replaced N+1 queries with a single parameterized SQL query plus `005_indexes.sql` (400 leads: 669 → 2 queries).
4. **Sales manager seeing Accounts leads** — fixed `leadScope()` for `manager` and enforced `leadScope()` on `GET /api/leads/:id` and `POST /api/leads/:id/notes`.
5. **Empty lead notes after migration `003`** — added `004_backfill_notes_content.sql` and updated `server/seed.js` to populate `content`.
6. **Duplicate leads and thank-you emails** — added `006_unique_submission_id.sql`, atomic `INSERT ... ON CONFLICT DO NOTHING` before `mailer.send` (gated on `changes === 1`), and an in-flight submit guard in `web/src/EnquiryForm.jsx`.

## Production

- The API runs on AWS Lambda in the Mumbai region (ap-south-1), so the server clock is in IST.
- Lambda runs several copies of the API at the same time and routes each request to any of them. Copies that sit idle are frozen and later shut down.
- The database is a hosted SQLite service. Every query is a network round trip of about 10 ms.
- A scheduler calls `POST /api/internal/digest` every day at 9:00 AM IST.
- The enquiry form is embedded on several client websites. Mobile users on slow connections often tap Send more than once.
- Migrations `001` to `003` have all been applied in production.
