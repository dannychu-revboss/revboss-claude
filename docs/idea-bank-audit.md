# Idea Bank: audit against the spec, and the build plan

Spec: [RevBoss-Idea-Bank-Spec.md](RevBoss-Idea-Bank-Spec.md) (v1.0, December 22, 2026).
Progress tracker: [idea-bank-progress.md](idea-bank-progress.md).
Audit date: 2026-12-22.

## 1. What exists today

This repo is mostly playbooks and notes, not an application. It has no server, database, auth, job runner or test setup. What the idea bank already has:

| Piece | Where | What it does |
|---|---|---|
| Content idea bank artifact | `idea-bank/app/` (Claude artifact `db923fb0-…`) | Single-page search UI over 22 JustFund cards stored in the artifact's own database. Search, filters, team edits, CSV export. Access is all-or-nothing per artifact share. |
| Card schema and rubric | `idea-bank/RUBRIC.md` | Originality, ICP fit and completeness scores (1-5) with reasons; questions for every score under 4; verbatim quotes; sources; timing; sensitivity flags; status; legacy Demandbird ids; performance. |
| Nightly miner step | `idea-bank/MINER-STEP-4C.md` | Instructions for the `client-brain-miner` skill to create and re-score cards from each client's Drive "Second Brain" every night. |
| Card validator | `idea-bank/tools/validate_cards.py` | Schema and rubric checks before cards are loaded. |
| Outside the repo | Skills and connectors | `client-brain-miner` (graded brain files in Drive), per-author `*-post-writer` skills (the "author-specific writing project" the spec hands off to), `client-icp-doc` and `pillar-themes-builder` (client briefs), `linkedin-content-sourcer` (public article discovery), Demandbird (the real post history). |

The repo root also holds the unrelated Ordinal comment agent. It was left untouched.

## 2. Requirement map

E = exists, X = extend, N = new. "Built" marks what this session added (milestone 1).

| Spec area | Today | Verdict | Status |
|---|---|---|---|
| Client boundaries, roles, RLS (§3) | Artifact sharing only | N | **Built**: Postgres row-level security on every table, collection-bound foreign keys, opaque 404s, roles (viewer, strategist, curator), admins need an explicit assignment |
| Shared collections and adaptation (§3) | None | N | **Built**: adapt a shared idea into a client; notes stay private; usage is per client |
| Editorial permissions (§3) | `sensitivity.flags` on cards | X | **Built**: five per-source permissions where unknown blocks; per-passage allowed use; off-record text kept in a restricted table |
| Revocation (§3, §9) | None | N | **Built (M2)**: endpoint deletes text and uploads, withholds evidence, holds ideas, cancels jobs, audits |
| Data contract (§4) | Card JSON in the artifact | X | **Built**: workspaces, clients, collections, memberships, authors, brief versions, sources, versions, passages, ideas, idea versions, evidence, posts, post links, coverage windows, search documents, audit, idempotency. Not yet: jobs, provider usage, watches, saved searches, shortlists, feedback |
| Idea states and readiness (§4) | `status` (new…posted) | X | **Built**: candidate, held, ready, archived, rejected and merged. Ready needs an author, checked evidence, no conflicts and confirmed rights. This is enforced in the service and again in a database trigger |
| Evidence and TRACE (§4, §8) | `quotes[]` and `sources[]` | X | **Built**: excerpts must exactly match the passage, attribution must match the speaker, internal and off-record passages are refused, and verbatim paraphrases of passages that cannot be quoted are refused. TRACE shows neighbouring passages |
| Usage and coverage (§4, §6) | `status: posted`, Demandbird ids | X | **Built**: only published posts count; the six-month cutoff uses calendar months in the client's time zone; coverage windows confirm history; unknown history goes to a labelled review queue |
| Capture (§5) | Nightly miner via Drive | X | **Partly built**: quick ideas and pasted sources with speaker and timestamp parsing, idempotency keys, content-hash dedupe and versions. M2 added file uploads, CSV import, the job worker, fixture extraction and the Inbox |
| Search (§6) | Client-side substring search | X | **Built**: weighted full-text search, hard filters applied before ranking, match reasons from the actual fields, held count, deterministic cursor, never padded. Not yet (M3): natural-language filter interpretation, embeddings, hybrid ranking, recommendations |
| Discovery (§7) | `linkedin-content-sourcer` skill | X | Not yet (M4) |
| Writer handoff (§8) | Manual | N | **Built**: copyable Markdown brief that rechecks rights, carries only the author's permitted material and is audited but never marks an idea as used. Not yet: PLAN shortlist export |
| API and operations (§9) | None | N | **Built**: the §9 routes for M1, revision checks (409), JSON-only writes, same-origin check, rate limit, logs that carry only ids. Not yet: job leases, retries, cost ledger |
| UI (§1) | Artifact (search-first) | X | **Built**: Bank (search, filter chips, ranked list with reasons, detail panel, keyboard navigation), Capture, Client setup. Not yet: Inbox, Sources screen, Discover, saved searches, shortlist, compare |

## 3. What to reuse

- **Card fields.** The rubric maps onto the new tables almost one-to-one: `quotes` become evidence, `sources` become sources, `questions` become `interview_question` and the interview list, and `legacy_id`/`draft` become posts. The three 1-5 scores are kept as optional idea fields because the original brief asked for them. The spec has no equivalent.
- **The 22 JustFund cards.** They load in M2 through an import preview: a mapping table, then a dry run, then a reversible batch. They load as candidate or held, never ready, because their evidence has not been checked against passages.
- **The brain miner's output.** Graded brain files and transcripts become *sources* through `POST /sources`. Building a second, competing miner is not needed.
- **Client briefs** already exist as Google Docs (`client-icp-doc`, `pillar-themes-builder`). Import them into `brief_versions` instead of retyping them.
- **Demandbird post history** can feed `posts` and confirm coverage windows: CSV first (M2), then the connector.
- **The artifact's search-first design**: same palette, list-plus-detail layout and keyboard model.

## 4. Architectural concerns

1. **Hosting is undecided, and the artifact cannot meet the spec.** A Claude artifact has no server-side code, secrets, row-level security or workers. The spec needs a hosted Postgres with auth plus a web host, which is a new monthly cost and needs an owner. This must be decided before M5. My recommendation is Supabase for the database, auth (Google Workspace sign-in) and storage, plus one small Node host.
2. **There are two banks until cutover.** The nightly miner still writes to the artifact. Plan: keep the artifact live and untouched, import its cards in M2, point the miner at the new API, then freeze the artifact. Never run a destructive conversion.
3. **There would be two extraction pipelines.** The spec's M2 extractor would duplicate `client-brain-miner`. Pick one owner for extraction. Recommendation: the server extractor, because it is schema-validated, checks permissions and can be replayed, with the miner reduced to collecting sources.
4. **Scores versus states.** The spec drops originality, ICP and completeness scoring, which was the core of the original request. They are kept as fields for now. The team needs to decide whether they drive ranking (M3) or stay informational.
5. **Complexity worth questioning at RevBoss scale** (about 16 clients, tens to hundreds of ideas each, a handful of strategists):
   - Three-list reciprocal rank fusion, approximate vector indexes and shadow reindexing: exact pgvector search over a few thousand rows is enough. Ship hybrid search with exact distances only.
   - Voyage adds a second AI vendor and key just for embeddings. Worth confirming that the team accepts that.
   - The per-run cost-reservation ledger across concurrent workers: with a few runs a day, a single per-client monthly cap checked before each call does the job.
   - Web discovery (M4) needs a hardened outbound fetcher. Consider feeding links from `linkedin-content-sourcer` and only reading those, rather than building open-ended crawling.
   - Shared collections: built because they were cheap, but expect light use.
6. **Spec gaps.** The spec doesn't say who confirms post-history coverage; recommend Demandbird as the source. It treats "author project" handoff as copy and paste only, and there is no feedback path from published performance (the artifact's Sunday performance loop) into ranking.

## 5. Phased plan

| Phase | Scope | Exit check |
|---|---|---|
| M0 Inspect | This audit, the requirement map and the tracker | Done |
| **M1 Searchable bank** | Built this session (see the tracker). Follow-ups: saved searches, shortlist, the revocation endpoint and a basic Sources screen | M1 demo and tests 01, 03 and 06 pass. Tests 02, 09 and 11 pass in part |
| M2 Source mining and migration | Uploads (TXT, VTT, SRT, MD, DOCX, PDF), CSV templates and import preview, leased Postgres jobs, typed Claude extractor (fixture first), Inbox, revocation, artifact-card import with mapping | Same interview imported twice gives one set of suggestions; speaker mismatch and restricted passage both reviewed; fixtures only until approved |
| M3 Search by meaning | pgvector (exact), embeddings adapter (fixture plus Voyage), hybrid ranking, natural-language filter chips, recommendations, merge review, coverage gaps | Paraphrase query finds the setup idea in the top 5; lexical versus hybrid compared on labelled queries; fallback works when embeddings are off |
| M4 Discovery | Feeds plus web-search adapter, bounded watches, outbound fetcher, citation checks, dedupe | Running a watch twice gives one suggestion; the locked URL stays a lead; no private text leaves |
| M5 Pilot | Hosting decision, Supabase Auth, permissions audit, export and delete, cost dashboard, three live provider paths with budgets | Live checks with authorised inputs; production deploy kept separate |
