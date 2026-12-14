# client-brain-miner: Step 4c, keep the Content Idea Bank current

Drop-in section for `client-brain-miner/SKILL.md`, placed after Step 4b (`_idea-bank.md`)
and before Step 5 (`_brain-index.md`). Also add `references/idea-bank-rubric.md`: a copy of
`idea-bank/RUBRIC.md` from this repo.

---

## Step 4c: Keep the Content Idea Bank current

The Content Idea Bank is a Claude Artifact app with its own database. Every card is one content
idea (LinkedIn or newsletter) built from a brain file, with three scores and questions for the
client. Schema and scoring rubric: `references/idea-bank-rubric.md`. Follow it exactly.

- Artifact slug: `db923fb0-0cfa-4f6a-a0fe-783e1509d6b5` (title "Content idea bank").
- Collection: `cards`. One document per card, `cards/<client-slug>-<4 digits>`.
- Tools: `db_query`, `db_get` and `db_write` from the claude-artifacts connector (load them with
  ToolSearch `select:mcp__claude-artifacts__db_query,mcp__claude-artifacts__db_get,mcp__claude-artifacts__db_write`).
- Its own error boundary. A failure here never blocks the index, the watermarks, `_idea-bank.md`
  or the digest. Report it in the digest as `idea cards: ⚠ <reason>`.
- Dry run: do everything except `db_write`; list the cards it would create or change.

### Nightly, for each brain that filed a new A or B item this run

1. **Load the client's cards once.** `db_query` collection `cards`, where `client == <Company>`,
   limit 1000, `as_file: true`. Keep each card's `version`; every write to an existing card
   needs it as `ifVersion`.
2. **Find the ideas.** For each new A or B file, find the post ideas it holds. Use the same test as
   Step 4b: an idea in the client's own words, or outside material the client pointed at
   (score that by the client's take, per the rubric). At most three ideas per file.
3. **Match before you create** (rubric §4). For each idea, look for an open card for the same
   voice whose claim is the same (a writer would write one post from both).
   - **Match:** add the file to `sources`, add any new verbatim quotes and facts, raise
     `signal.mentions`, re-score all three dimensions, and update `questions` (below). Write with
     `update` and the card's `ifVersion`.
   - **No match:** create a card. Its id is the client slug plus the next unused number (read the
     highest id from step 1). Fill every field in rubric §1 from the brain file and the client's
     ICP. Status `new`; `updated_by` `client-brain-miner`.
4. **Answer open questions.** For each card with `open` questions, check whether the new file
   answers one (the client gives the missing story, number, approval or view). If it does, set
   that question to `answered` with `answer` (one line, plus the filename), add the new quote or
   fact, re-score, and drop or rewrite any question the new score no longer needs.
5. **Keep the questions true to the scores.** Every dimension under 4 (after `override`) has 1-3
   `open` questions; a dimension at 4 or 5 has none open from the miner. Never delete a question
   a person added (`why` is "Added by the team"); leave it as it is.
6. **Status from Demandbird.** When a published LinkedIn post or a new draft clearly comes from a
   card (same claim, or its `legacy_id` / draft number), set `draft` and status `drafted`, or
   `posted` once published. Never move a card that a person has set to `proposed`, `on-board`,
   `picked` or `killed`.
7. **Log every change** in `log` as one short line (`completeness 3 -> 4: Dec 12 call gave the
   $1.8M figure`), keeping the last 20, and set `updated` and `updated_by`.

Write in batches of up to 50 ops in one `db_write`, one call at a time, waiting 2 seconds
after a large batch. If a write is refused for a stale version, re-read that card and redo
only that card. A person may have edited it in the app, and their fields win: `status`,
`override`, `team_notes`, `kill_reason`, and questions marked answered or added by the team.

### Rules that always hold

- Never write or clear `override`, `team_notes` or `kill_reason`; those belong to people.
- Quotes are verbatim, and the client's own words come first. Never invent a quote, number or
  name. Facts carry the file they came from.
- A card with a `sensitivity` flag scores no higher than 4 on completeness.
- Never create a second card for an idea that already has one. Strengthen the first.
- Links only `https://`.

### Sunday night, for every brain (with the weekly bank refresh)

1. **Performance loop.** For each card with status `posted` and a post link (or one found through
   `draft`), read the post's engagements (`get_post_analytics`, or the `list_top_posts` result
   already fetched for Winners, passing `workspace`). Write
   `performance {url, posted, engagements, typical, multiple, as_of}`, where `typical` is the
   voice's typical figure from the recap draft (as in Step 4b). Refresh it for 30 days after
   posting, then leave it.
2. **Timing.** A `timely` card whose `use_by` has passed, still `new`, goes to `killed` with
   `kill_reason` "use-by date passed". A person-set status is left alone.
3. **Snapshot.** Write all of the client's cards as JSON to the brain folder root as
   `_idea-cards.json` (create the new file, then trash the previous one, as with the index).
   This is the backup.
4. **Mirror for the writers.** Until the writer and ideation skills read the app, keep
   `_idea-bank.md` in step: every open card with all three scores at 4 or more appears in the
   bank's "Unused: in the Second Brain" table (id = card id, note = "idea card"), so nothing
   downstream misses it.

### Digest line

One line per brain whose cards changed, after the `idea bank:` line, for example
`idea cards: +3 new, 2 strengthened, 1 question answered (justfund-0004 now 4/5/4)`.

### Calibration (monthly)

Once a month, on the first Sunday, compare `performance.multiple` against the three scores for
cards posted in the last 90 days. Put one line in the digest saying which score best tracked
performance and any card whose scores were badly wrong (e.g. 5/5/5 at 0.4x). This is how the
rubric gets tuned. Change the rubric only when a person asks.
