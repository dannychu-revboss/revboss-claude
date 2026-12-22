# Idea Bank service

Local-first implementation of `docs/RevBoss-Idea-Bank-Spec.md`. Status, run commands, the demo
walkthrough and test results are in `docs/idea-bank-progress.md`.

| Path | What |
|---|---|
| `migrations/` | SQL: Supabase-compatible role shims, then the schema, integrity triggers and row-level security |
| `src/service/` | The service layer (one entry point for UI, API and any later CLI or MCP) |
| `src/http/` | HTTP routes under `/api/clients/{clientId}` and the session cookie |
| `src/db/` | Config, connection pool (every request runs as `authenticated` under RLS), migrations, synthetic seed |
| `public/` | The strategist UI (Bank, Capture, Client setup) |
| `tests/` | Acceptance tests against real PostgreSQL |

Fixture mode only: synthetic data, no external calls, frozen clock 2026-12-22T18:00:00Z.
