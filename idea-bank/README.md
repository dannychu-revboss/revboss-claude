# Content Idea Bank

A searchable bank of content ideas (LinkedIn and newsletter) for every RevBoss client, built
from each client's Second Brain. One card per idea, each with:

- the client and voice;
- the source brain files, with Drive links;
- verbatim quotes, facts and outside links;
- the best asset type and why;
- three 1-5 scores (originality, ICP fit, completeness), each with its reason;
- questions to ask the client for any score below 4;
- pillar, channels, timing (use-by date), sensitivity flags;
- signal: how many brain files carry the idea;
- performance once the post is live.

App: "Content idea bank" Claude Artifact (slug `db923fb0-0cfa-4f6a-a0fe-783e1509d6b5`),
https://claude.ai/artifact/U7b9PLoVLQ4UTsV1Bn5xZA. It is private to its owner until shared from
its Share menu; teammates need **Contributor** access to edit cards.

| File | What it is |
|---|---|
| `RUBRIC.md` | Card schema and the scoring rubric. The single source of truth. |
| `MINER-STEP-4C.md` | Drop-in Step 4c for `client-brain-miner`: nightly card creation and re-scoring, Sunday performance loop, snapshot backup, monthly calibration. |
| `app/src.html` | The app source (search-first, RevBoss brand). Edit this, then run `python3 tools/build_app.py`. |
| `app/index.html` | Built app (logo inlined). Publish with `publish_files` to the slug above; it declares `db`, `user` (profile) and `downloads`. |
| `app/logo.svg` | RevBoss logo, inlined by the build. |
| `tools/validate_cards.py` | Checks cards against the rubric before they are loaded. |

## Data

- Database collection `cards`, one document per card (`cards/<client-slug>-<NNNN>`).
- Limits: 25,000 documents and 100 MB per artifact. Queries scan the collection, so the bank
  stays fast into the low thousands of cards. Archive `posted` and `killed` cards older than
  6 months to the weekly `_idea-cards.json` snapshot if it grows past that.
- Read and write from Claude with `db_query` / `db_get` / `db_write` (or `db_write_files` for bulk
  loads), using the slug above.

## Pilot

JustFund (Iara Peng), 2026-12-14: 22 cards from ten A/B brain files (founder voice interview,
content sync, January interview run sheet, four Reset newsletters, the Jen Ching Reset
conversation, the Ashley Lukens interview, the HouseUS case study). Each card maps to its
old `_idea-bank.md` row where there is one (`legacy_id`).

## Next version: the Idea Bank service

`server/` holds the spec-driven rebuild: PostgreSQL with per-client row-level security,
evidence-checked ideas, post-history usage checks and copyable briefs. It is local-only for now
and runs on synthetic data, and it does not touch the artifact or its cards. See
`docs/idea-bank-audit.md` (audit and plan) and `docs/idea-bank-progress.md` (status, commands,
walkthrough).
