# Idea Bank service

Local-first implementation of `docs/RevBoss-Idea-Bank-Spec.md`. Status, run commands, the demo
walkthrough and test results are in `docs/idea-bank-progress.md`.

| Path | What |
|---|---|
| `migrations/` | SQL: Supabase-compatible role shims, the schema, integrity triggers and row-level security; `0003` adds uploads, jobs, extractions, the provider budget ledger, CSV import batches, saved searches, shortlists and source revocation |
| `src/service/` | The service layer (one entry point for UI, API and any later CLI or MCP). `jobs.ts` is the Postgres job queue, `intake.ts` uploads and extraction, `parse.ts` file parsers, `imports.ts` CSV imports, `library.ts` revocation, saved searches and shortlists |
| `src/providers/` | The extractor: synthetic fixtures by default, a live Claude path that stays off until explicitly configured |
| `src/http/` | HTTP routes under `/api/clients/{clientId}` and the session cookie |
| `src/db/` | Config, connection pool (every request runs as `authenticated` under RLS), migrations, synthetic seed |
| `src/worker.ts` | `npm run worker` processes due jobs once; `npm run worker -- --watch` keeps polling until stopped |
| `fixtures/` | Synthetic extractor responses, including simulated timeouts, rate limits, malformed output and refusals |
| `public/` | The strategist UI (Bank, Inbox, Plans, Sources, Capture, Imports, Client setup) |
| `tests/` | Acceptance tests against real PostgreSQL |

Fixture mode by default: synthetic data, no external calls, frozen clock 2026-12-22T18:00:00Z.
Job timing (retries, leases) always uses the real clock.
