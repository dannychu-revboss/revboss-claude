# Idea Bank progress

Spec: [RevBoss-Idea-Bank-Spec.md](RevBoss-Idea-Bank-Spec.md) · Audit and plan: [idea-bank-audit.md](idea-bank-audit.md)
Code: `idea-bank/server/` · Last updated: 2026-12-22

**State:** M0 is done. M1 is runnable locally with synthetic fixtures; a few follow-ups are listed below. Nothing is deployed, no remote database has been touched, no provider is called, and no schedule is active. **This is not production-ready.** Every result below comes from fixture tests.

## Milestones

- [x] **M0 Inspect.** Audit, requirement map and this tracker.
- [ ] **M1 Searchable bank.** Core flow built and tested. Follow-ups:
  - [ ] Saved searches and shortlist stored on the server (filters are saved per client and author in the browser today)
  - [ ] `POST /sources/{id}/revoke` (the schema already hides revoked sources and their passages)
  - [ ] A Sources screen (sources can be added, and passages are picked while linking evidence)
  - [ ] Admin screen for memberships (seed and SQL only today)
- [ ] M2 Source mining and migration of the 22 artifact cards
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

Then open http://127.0.0.1:3007.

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

## Checks actually run (2026-12-22, this container)

| Check | Result |
|---|---|
| `npm test`: 16 tests in 4 files against real PostgreSQL 16 with RLS | 16 pass, 0 fail |
| `npm run typecheck` | Clean |
| Browser run-through of the walkthrough (Playwright, Chromium), at 1360px and 400px | Passes. The only console error is the expected 401 before the fixture sign-in. No horizontal scroll at 400px |
| Live providers, Supabase, deploy | **Not run**: none exist yet |

### Acceptance tests (§11)

| # | Status | Covered (all with fixtures) |
|---|---|---|
| 01 Attribution | **Pass** | p1 supports, p3 qualifies and is kept in the brief, the interviewer's p2 and off-record p4 are refused as evidence, no verbatim p1 or p3 in the brief, one-chapter scope kept |
| 02 Confidentiality | **Partial pass** | A North-only user gets 404s and empty results for CEDAR-927 through every API route, direct ids, cross-client links, counts and direct SQL as that user. PINE-481 never appears in search documents, passages, trace, brief, source view or audit; only the restricted reviewer can read it, and that read is audited. *Not yet testable:* providers, vectors and file requests (M2, M3) |
| 03 Multiple clients | **Pass** | A dual-assigned strategist's North search excludes South. A shared framework adapted for North keeps private notes and North use; South sees the original with its own empty history |
| 04 Replay and revision | **Partial pass** | Replaying a source by key or by content creates no duplicate rows; reusing a key for a different body gets 409; a changed source becomes version 2 with the affected ideas listed for re-review; stale idea edits get 409. *Not yet:* concurrent job retries (M2) and repeated watches (M4) |
| 05 Meaning | Not started | M3 |
| 06 Usage | **Pass** | Published exactly at 2026-06-22T17:00:00Z counts as used, one second earlier does not. Planned, drafted, approved, future-dated and briefed items do not count. South's unconfirmed history fails the strict filter and goes to the review queue; confirming the gap fixes it |
| 07 Discovery | Not started | M4 |
| 08 Failure | Not started | M2 (no providers or workers yet) |
| 09 Untrusted input | **Partial pass** | An instruction inside a passage changes nothing. A `javascript:` URL, an unknown `state` field and non-JSON bodies are refused. Stored HTML is returned as data and the UI renders it as text. *Not yet:* uploads, redirects and outbound fetches (M2, M4) |
| 10 Revocation | Not started | M2 |
| 11 Editorial quality | **Partial pass** | Asking for 10 when 3 are eligible returns 3, held ideas are counted separately, and the cursor is tied to the filters. *Not yet:* headline-change and same-topic checks (M3 merge review) |
| 12 Full journey | **Partial pass** | The M1 slice (capture, verify, find, brief, publish, drop out of North's unused search only). Import, mining, discovery and paraphrase search arrive in M2 to M4 |

## Deviations from the spec (all M1)

- **Stack:** Node, TypeScript, Hono and plain PostgreSQL, with a vanilla-JS page instead of Next.js and Supabase.
  - Reason: there is no Docker daemon here for the Supabase CLI, and the team asked for something lean.
  - The SQL keeps Supabase's conventions (an `authenticated` role and `auth.uid()`), so the migrations should run on Supabase unchanged. **That is not yet verified.**
  - The service layer doesn't depend on the web framework, so Next.js can wrap it later if hosting calls for it.
- **Auth:** fixture sign-in with a signed, HttpOnly, SameSite=Strict cookie. Supabase Auth or Google SSO replaces it before any deploy.
- **`POST /sources`** returns 201 synchronously. It becomes 202 plus a job in M2.
- **Usage scope:** only client-wide coverage windows prove "unused" at client scope; author windows count only with `usage_scope: "author"`.
- **Off-record text** lives in `restricted_passages`. The passage row keeps its locator and a null text.
- **Ordering:** search loads every row matching the hard filters and ranks them in memory. That is fine at current scale; it needs measuring against the spec's target (p95 under 1 second at 10,000 ideas) in M3.
- **Rate limiting** is in memory, per process.

## Prerequisites still missing

- A hosting decision: Supabase project or another Postgres, plus a web host. This blocks M5.
- An Anthropic API key and budget (M2 extraction), a Voyage key (M3), and web search enabled (M4). All need explicit approval and spend limits.
- Decisions:
  - Do the originality, ICP and completeness scores stay, and do they affect ranking?
  - Is the server extractor or the `client-brain-miner` skill the single extraction owner?
  - Is Demandbird the source of post history and coverage?

## Next action

M1 follow-ups (revocation endpoint, server-side saved searches and shortlist), then M2. Start M2 with the CSV templates and import preview, using the 22 artifact cards as the first real import. That import is a dry run, the artifact itself stays untouched, and nothing goes to a provider.
