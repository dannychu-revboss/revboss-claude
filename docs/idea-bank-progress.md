# Idea Bank progress

Spec: [RevBoss-Idea-Bank-Spec.md](RevBoss-Idea-Bank-Spec.md) · Audit and plan: [idea-bank-audit.md](idea-bank-audit.md)
Code: `idea-bank/server/` · Last updated: 2026-12-22

**State:** M0 and M1 are done; M2 is built and tested locally with synthetic fixtures. Two items wait on you: loading the real artifact cards (dry run ready, needs your approval) and turning on live extraction (needs a key, a model choice and a budget). Nothing is deployed, no remote database has been touched, no provider has been called, and no schedule is active. **This is not production-ready.** Every result below comes from fixture tests.

## Milestones

- [x] **M0 Inspect.** Audit, requirement map and this tracker.
- [x] **M1 Searchable bank.** Core flow, plus the follow-ups:
  - [x] Saved searches and shortlists stored on the server, private to their owner; shortlist decisions with reasons; one-click plan export (a brief per ready item, blocked items listed with reasons)
  - [x] `POST /sources/{id}/revoke`: deletes source text and restricted passages, purges the uploaded file, withholds evidence excerpts, holds dependent ideas, cancels running jobs, audits
  - [x] Sources screen (upload, suggest ideas, revoke)
  - [ ] Admin screen for memberships (seed and SQL only today; deferred to M5, when real users exist)
- [ ] **M2 Source mining and migration.** Built and tested in fixture mode:
  - [x] Private uploads (TXT, MD, VTT, SRT, DOCX, PDF; 25 MB; type checked by file signature) parsed into passages with speakers and timestamps or page numbers; blank PDF pages flagged for OCR
  - [x] Postgres job queue: deduplicated by file hash and source version, leases for crashed workers, backoff that respects Retry-After, manual retry for transient and blocked failures
  - [x] Typed extractor with server-side validation (only passage ids that were sent, exact excerpts, the real speaker, no internal or off-record support, no word-for-word repeats of non-quotable text, never padded)
  - [x] Inbox of suggestions with evidence, speaker problems and next action
  - [x] CSV templates, preview with row errors and duplicates, commit bound to the previewed file, revert that keeps edited rows
  - [x] Dry-run converter for the artifact cards (`idea-bank/tools/cards_to_import_csv.py`)
  - [ ] **Waiting on you:** export the 22 JustFund cards, run the converter, preview, and approve the import
  - [ ] **Waiting on you:** live extraction (key, model, prices, monthly budget, and `may process externally` set per source)
- [ ] M3 Search by meaning
- [ ] M4 Web discovery
- [ ] M5 Pilot

## Run it locally

You need Node 20 or later and PostgreSQL 16 server binaries (`brew install postgresql@16` on a Mac). Alternatively, set `ADMIN_DATABASE_URL` and `DATABASE_URL` to any Postgres 15 or later, such as local Supabase.

```bash
cd idea-bank/server
```

```bash
npm install
```

```bash
npm run db:start
```

```bash
npm run db:reset
```

```bash
npm test
```

```bash
npm run dev
```

Then open http://127.0.0.1:3007. In the dev server, uploaded files are parsed and suggestions are made right after each request. To process jobs separately instead, start the server with `JOBS_INLINE=0` and run the worker yourself:

```bash
npm run worker -- --watch
```

- `db:start` starts a throwaway cluster in `./.pgdata` on port 54329 with databases `idea_bank` and `idea_bank_test`.
- `db:reset` drops and re-applies the migrations, then loads the synthetic fixtures. It refuses non-local hosts.
- `npm run typecheck` runs TypeScript. `npm run db:stop` stops Postgres.

## Strategist walkthrough (the M1 demo)

1. Open the app. The orange badge says *Fixture mode · synthetic data · clock 2026-12-22*. Pick **Nora (North only)** in the user menu, client **North Association** and author **Casey**.
2. **Capture → Quick idea.** Title "Check onboarding before rewriting the renewal email", reader "Association membership director", decision "Which step should we investigate first?", pillar Retention, and a research question. It saves as a candidate and opens.
3. **Link evidence.** Source *Interview with Casey (I-01)*:
   - Passage p1, *Supports*, with a paraphrase in your own words.
   - Passage p3, *Qualifies or limits*.
   - The interviewer's p2 and the off-record p4 are not offered.
   - Pasting p1 word for word is refused, because I-01 is paraphrase-only.
4. **Mark checked** on both, then **Mark ready**. If anything is missing, the panel lists exactly what.
5. **Bank.** Turn on **Unused 6 months** and search `renewal setup`. The idea is first, with the reason "Matches … Not published in the past 6 months (history confirmed)" and the line "History confirmed 2026-06-22 to 2026-12-22".
6. **Copy brief.** You get Markdown in the spec's format. It contains no verbatim p1 text and keeps p3's limitation. The copy is audited but does not count as a use.
7. **Record a post that used this idea.** Mark it published on 2026-12-20. The idea drops out of the unused search, but a plain search still finds it ("Last published 2026-12-20").
8. Switch to **Sam (South only)**. North is not in the client list. In South, the unused search shows "History not confirmed" and puts the pricing idea in the review queue.

## M2 walkthrough (uploads, Inbox, imports, plans)

1. **Sources → Upload a file.** Choose a VTT transcript, title it, set *May paraphrase* to Yes and keep *Suggest ideas after parsing* ticked. The file is stored privately, parsed into passages (speaker turns and timestamps), and the fixture extractor runs.
2. **Inbox.** Each suggestion shows its passages, speakers and support, plus what to do next. With the spec interview, the setup idea arrives as a candidate. The "20 percent lift" idea is **held** because the extractor credited Casey with the interviewer's question. Nothing in the Inbox is approved: open it, check the evidence and mark it ready as usual.
3. **Imports.** Download a template, then preview a CSV. The preview shows row errors, duplicates and evidence links, and saves nothing. **Import** commits exactly the previewed file. **Revert** removes what that batch created and keeps anything edited since.
4. **Plans.** Create a shortlist, then add ideas from the Bank's detail panel. **Export plan** copies one document with a brief per ready idea and lists the blocked ones with reasons.
5. **Bank → Save search** keeps the current filters on the server; the *Saved searches* menu re-applies them.
6. **Sources → Revoke.** Give a reason. The source's text is deleted, its ideas are held, running jobs are cancelled, and briefs that used it are blocked.

### Moving the 22 artifact cards (dry run, then your approval)

1. Export the cards from the artifact's `cards` collection to a JSON file outside the repository.
2. Run the converter. It writes a CSV and a report, and loads nothing:
   ```bash
   python3 idea-bank/tools/cards_to_import_csv.py cards.json --out ideas.csv
   ```
3. Add the client and its author to your local database (there is no client admin screen yet; `db:reset` wipes it, so run this again after a reset):
   ```bash
   npm run client:add -- "JustFund" "Iara Peng" --tz America/Los_Angeles
   ```
   Pick **Me (local)** in the user menu and **JustFund** in the client menu, then preview `ideas.csv` under **Imports**.
4. Approve and import only after reviewing the preview. Quotes and facts are not carried over. They need the source files uploaded with confirmed rights, and are then linked as evidence. The artifact itself is never changed.

## Checks actually run (2026-12-22, this container)

| Check | Result |
|---|---|
| `npm test`: 35 tests in 7 files against real PostgreSQL 16 with RLS | 35 pass, 0 fail |
| `npm run typecheck` | Clean |
| Browser run-through of the M1 walkthrough (Playwright, Chromium), at 1360px and 400px | Passes. The only console error is the expected 401 before the fixture sign-in. No horizontal scroll at 400px |
| Browser run-through of the M2 walkthrough (upload, Inbox, CSV import, shortlist export, saved search) | Passes at 1300px. Same single expected 401 |
| Card converter on a synthetic card file, then the app's import preview | 1 valid row, 0 errors; killed card skipped; quotes and facts reported as not carried |
| Live providers, Supabase, deploy | **Not run**: none are configured. The live extractor path is tested only with a stub that proves it is blocked or reached under the right conditions |

### Acceptance tests (§11)

| # | Status | Covered (all with fixtures) |
|---|---|---|
| 01 Attribution | **Pass** | p1 supports, p3 qualifies and is kept in the brief, the interviewer's p2 and off-record p4 are refused as evidence, no verbatim p1 or p3 in the brief, one-chapter scope kept |
| 02 Confidentiality | **Partial pass** | A North-only user gets 404s and empty results for CEDAR-927 through every API route, direct ids, cross-client links, counts and direct SQL as that user. PINE-481 never appears in search documents, passages, trace, brief, source view or audit; only the restricted reviewer can read it, and that read is audited. *Not yet testable:* providers, vectors and file requests (M2, M3) |
| 03 Multiple clients | **Pass** | A dual-assigned strategist's North search excludes South. A shared framework adapted for North keeps private notes and North use; South sees the original with its own empty history |
| 04 Replay and revision | **Partial pass** | Replaying a source by key or by content creates no duplicate rows; the same file uploaded twice is one job and one source; asking for suggestions again on the same version is the same job; a crashed worker's job is re-run after its lease with no duplicate ideas; a changed source becomes version 2 with the affected ideas listed for re-review; stale edits get 409. *Not yet:* repeated watches (M4) |
| 05 Meaning | Not started | M3 |
| 06 Usage | **Pass** | Published exactly at 2026-06-22T17:00:00Z counts as used, one second earlier does not. Planned, drafted, approved, future-dated and briefed items do not count. South's unconfirmed history fails the strict filter and goes to the review queue; confirming the gap fixes it |
| 07 Discovery | Not started | M4 |
| 08 Failure | **Pass (fixtures)** | Timeout, malformed output and an error inside a 200 retry with backoff, up to 3 attempts, then can be retried by hand; a rate limit waits at least Retry-After; a refusal fails permanently; none saves anything. Live mode without a key, model, price, budget or source permission is blocked before any call. A failed paid call keeps its estimate against the budget |
| 09 Untrusted input | **Partial pass** | An instruction inside a source yields no ideas and changes nothing. Files are checked by signature and size; mismatched or binary files are refused. Off-record and unknown-rights passages are never sent to the extractor; internal passages are sent only as labelled context and are rejected as evidence. Extractor output citing unknown ids or non-exact excerpts is rejected. Imports cannot set state, rights or access, or name another client. *Not yet:* redirects and outbound fetches (M4) |
| 10 Revocation | **Pass** | Revoking the interview while extraction runs cancels the job and discards the late result; dependent ideas are held, briefs are blocked, passage text and restricted text are deleted, the trace shows no source text, and a new extraction is refused. Viewers and other clients cannot revoke |
| 11 Editorial quality | **Partial pass** | Asking for 10 when 3 are eligible returns 3, held ideas are counted separately, and the cursor is tied to the filters. *Not yet:* headline-change and same-topic checks (M3 merge review) |
| 12 Full journey | **Partial pass** | Capture, upload, mining, Inbox review, verify, find, brief, shortlist plan, publish, and dropping out of North's unused search only; CSV import of ideas and post history. Discovery and paraphrase search arrive in M3 and M4 |

## Deviations from the spec

- **Stack:** Node, TypeScript, Hono and plain PostgreSQL, with a vanilla-JS page instead of Next.js and Supabase.
  - Reason: there is no Docker daemon here for the Supabase CLI, and the team asked for something lean.
  - The SQL keeps Supabase's conventions (an `authenticated` role and `auth.uid()`), so the migrations should run on Supabase unchanged. **That is not yet verified.**
  - The service layer doesn't depend on the web framework, so Next.js can wrap it later if hosting calls for it.
- **Auth:** fixture sign-in with a signed, HttpOnly, SameSite=Strict cookie. Supabase Auth or Google SSO replaces it before any deploy.
- **`POST /sources`** with pasted text still returns 201 synchronously. With `extract: true` or a file it returns 202 and a job id.
- **Uploads** arrive as base64 inside JSON, which keeps the same-origin JSON guard on every write; the body limit is 36 MB to fit a 25 MB file. A hosted version should switch to signed direct uploads to storage.
- **CSV import** runs inside the request instead of as a job. At 5,000 rows a file that is fast enough; move it to the queue if real files are slower.
- **Extraction** is all-or-nothing per source version: a retry repeats the whole run, and a unique key per version and prompt version prevents double saves.
- **Live model and price** come from configuration. There is no built-in default model, and the budget check blocks when no price is set.
- **Recurring jobs** do not exist. The worker runs only when started, and the dev server runs jobs right after the request that queued them.
- **Usage scope:** only client-wide coverage windows prove "unused" at client scope; author windows count only with `usage_scope: "author"`.
- **Off-record text** lives in `restricted_passages`. The passage row keeps its locator and a null text.
- **Ordering:** search loads every row matching the hard filters and ranks them in memory. That is fine at current scale; it needs measuring against the spec's target (p95 under 1 second at 10,000 ideas) in M3.
- **Rate limiting** is in memory, per process.

## Prerequisites still missing

- A hosting decision: Supabase project or another Postgres, plus a web host. This blocks M5.
- **Your approval to load the artifact cards**: export the cards, run the converter, and review the preview (steps above).
- **Live extraction** (optional; fixtures cover the tests): an Anthropic API key, the model name and its prices, a monthly budget per client, and *May be processed by an outside AI provider* set to Yes on each source. The live path asks for server-side fallbacks on refusals, so a refused request can be answered by another model.
- A Voyage key and about 30 labelled searches (M3 test 05), and web search enabled (M4). All need explicit approval and spend limits.
- Decisions:
  - Do the originality, ICP and completeness scores stay, and do they affect ranking?
  - Is the server extractor or the `client-brain-miner` skill the single extraction owner?
  - Is Demandbird the source of post history and coverage?

## Next action

You: export the artifact cards and approve the import preview when ready. Build: M3, search by meaning. First an embeddings provider interface with a fixture mode, exact vector search in Postgres, and hybrid ranking. Then the merge review for near-duplicates, and test 05 once a Voyage key and the labelled search set exist.
