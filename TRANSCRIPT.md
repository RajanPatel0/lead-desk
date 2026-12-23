# AI Chat Transcript
 
Tool used: Gemini
 
## Ground rules
 
**Me:**
> We'll fix six bugs, one at a time. For each: check the code and tell me the root cause before changing anything. Then write a failing test (temp DB, never data/lead-desk.db), show me it fails, and commit just the test. Then make the smallest fix, get tests green, add an INCIDENTS.md entry (Reported symptom, How I found it, Root cause with file/line, Fix and why, Verification before/after) and commit. No unrelated edits, no push. Show me the log and diff stat, then stop. If you disagree with my guess, say so.

 
## Bug 4: Cross-team lead access
 
**Me:**
> A sales manager can see Accounts leads. I suspect the manager role isn't team-scoped on the server. Check every route that reads or changes leads, not just the list, including direct ID lookup and ?team= overrides. Admins still see everything, members stay restricted. Don't fix it in React.
 
 
## Bug 5: Empty notes
 
**Me:**
> Notes show empty on every lead since the last migration. I doubt the data is gone; it's more likely a missed backfill or a column name mismatch. Check the actual DB first and trace it through to the UI. 001–003 already ran in prod, so don't touch them. If a repair is needed, add 004, and test it from a prod-like old state.
 
 
 
## Bug 1: Late-night leads missing
 
**Me:**
> Late-night leads are missing from the 9 AM summary. Smells like UTC vs IST. The README says the server clock is IST, but Lambda defaults to UTC, so don't rely on host time. "Yesterday" means the full IST day. Check how created_at is stored, and test the midnight edges under both TZ=UTC and TZ=Asia/Kolkata.


 
## Bug 2: "Leads today" resets to zero
 
**Me:**
> "Leads today" drops to zero in prod but works locally. My bet is it's counted in memory, which breaks with multiple or cold Lambda instances. Confirm that, then count from the DB using the IST day. Test with a fresh app instance on the same DB.
 

 
## Bug 3: Slow leads list
 
**Me:**
> The leads list takes seconds with a few hundred leads, and each query costs about 10 ms here. Looks like N+1. Measure the query count first and have the test assert on that, not on timing. Keep the response shape the same, and add an index (new migration) only if the query plan justifies it.
 

 
## Bug 6: Duplicate leads and emails
 
**Me:**
> Some people get two thank-you emails and show up twice, probably from double taps on slow mobile. Disabling the button isn't enough; I want this enforced in the DB with an idempotency key, and the email queued only for a new row. Test retries and concurrent requests. The same person enquiring again later must still go through.
 