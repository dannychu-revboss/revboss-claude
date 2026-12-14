# Content Idea Bank: card schema and scoring rubric

The Content Idea Bank is a searchable store of content ideas (LinkedIn and newsletter), one
**card** per idea. It lives in the database of the "Content idea bank" Claude Artifact
(collection `cards`), and it is kept current by `client-brain-miner` (Step 4c). Every card
is built from a client's Second Brain (`RevBoss Second Brain/<Company>/`), and every claim on
a card points back to a brain file.

This file is the single source of truth for what a card holds and how it is scored. The
miner, the app and anyone scoring by hand use it as written.

---

## 1. Card schema

Path: `cards/<card_id>`. Card id: `<client-slug>-<4 digits>`, e.g. `justfund-0007`. Ids are
never reused.

| Field | Type | Notes |
|---|---|---|
| `id` | string | Same as the document id. |
| `client` | string | Company name, exactly as the brain folder (`JustFund`). |
| `voice` | string | The person whose voice the post is in (`Iara Peng`). Multi-seat companies: one card per voice. |
| `title` | string | The idea in one line, under 120 characters. Written as the post's claim, not a topic ("A fund doesn't have to outlive its moment", not "Pop-up funds"). |
| `angle` | string | 2-3 sentences: the specific take, why it is this client's to tell, and the turn toward the reader. |
| `channels` | string[] | `linkedin`, `newsletter`, or both. |
| `pillar` | string | Four Angles: `Playbook`, `Proof`, `Stance`, `Human`. JustFund only: `Playbook`, `Product Marketing`, `FOMO`, `Influencers`, `Thought Leadership`. |
| `topics` | string[] | 2-5 lowercase tags, each five words or fewer. |
| `asset` | object | `{type, alt, why}`. `type` and `alt` come from: `Text`, `Image`, `Photo`, `Quote card`, `Infographic`, `Carousel`, `Video`, `Poll`, `Article`. `why` is one line on why this format suits this material (e.g. "she says it on camera at 14:02, so it can be clipped"). |
| `sources` | object[] | Each `{file, url, kind, date, grade}`: the brain filename, its Drive link, the content type (`call_transcript`, `newsletter`, `interview`...), the content date and the A/B/C grade. The first source is the main one. |
| `quotes` | object[] | Each `{text, speaker, file, at}`: verbatim, never paraphrased. `at` is a timestamp or section if known. Client's own words first. 1-6 quotes. |
| `facts` | object[] | Each `{text, file}`: numbers, names and dates the post would use, with the file they came from. |
| `links` | object[] | Each `{label, url}`: outside articles, reports, case-study pages, Demandbird drafts. https only. |
| `signal` | object | `{mentions, files[], note}`: how many separate brain files carry this idea (counting the sources), and which. An idea the client raises unprompted in 3+ places is strong material. |
| `scores` | object | `originality`, `icp`, `completeness`: each `{score 1-5, why}`. See §2. |
| `override` | object | Optional `{originality, icp, completeness, by, at, note}`: a person's scores. The app shows the override when present and keeps the model score beside it. The miner never writes or clears this. |
| `questions` | object[] | Each `{dim, q, why, status, answer}` for every dimension scoring below 4 (after override). `dim` is `originality`, `icp` or `completeness`; `status` is `open` or `answered`; `answer` is what the client said (typed in the app, or filled by the miner with the brain file it came from). See §3. |
| `team_notes` | string | Free text from the team, written in the app. The miner never touches it. |
| `timing` | object | `{kind, use_by, note}`: `kind` is `evergreen` or `timely`; `use_by` is an ISO date for timely ideas (the date after which the hook goes stale). |
| `sensitivity` | object | `{flags[], note}`. Flags: `named_client` (a customer or grantee is named and has not approved), `third_party` (the story is someone else's), `numbers_check` (figures need confirming), `confidential` (internal or private info), `client_said_no` (the client has pushed back on this before). Empty when clear. |
| `status` | string | `new`, `proposed`, `on-board`, `picked`, `drafted`, `posted`, `killed`. The miner sets only `new`, `drafted`, `posted`, `killed`; never moves a card a person has moved. |
| `kill_reason` | string | When `killed`. |
| `legacy_id` | string | The old `_idea-bank.md` row id (`JF-15`), if any. |
| `draft` | object | Optional `{id, url, state}`: the Demandbird draft. |
| `performance` | object | Optional `{url, posted, engagements, typical, multiple, as_of}`, filled after posting. `multiple` = engagements / typical. |
| `created` / `updated` | string | ISO timestamps. |
| `updated_by` | string | `client-brain-miner`, `pilot-backfill` or `app` (a person in the app, whose opaque user id goes in `updated_by_id`). |
| `log` | object[] | Short history: `{at, by, by_id, what}` (`by_id` set for a person, resolved to a name in the app) (e.g. "completeness 3 -> 4: Dec 12 call answered the cost question"). Keep the last 20. |

The app adds nothing else to a card. Anything a person types in the app (status, override,
notes on a question) writes the same fields.

---

## 2. Scoring rubric

Score from the brain and the client's ICP guide only. Each score gets a one-line `why` that
names the evidence ("only she was in that room", "no number yet for the before"). When unsure
between two scores, pick the lower and ask the question that would settle it.

### Originality (1-5): could only this client tell it?

| Score | Anchor |
|---|---|
| 5 | Only this person could tell it: a first-hand story, a decision they made, a number from their own work, or a view they hold against the grain, in their own words, with detail no one else has. |
| 4 | Clearly theirs, but some of the specifics or the personal stake are thin, or the view is shared by a few peers. |
| 3 | Their take on a common idea; the substance is a peer's or the industry's, and their own experience is only partly in it. |
| 2 | A widely held view or someone else's story, with the client's name on it. |
| 1 | Generic: anyone in the industry could post it unchanged. |

Outside material (a report, an article, a guest's story) tops out at 3 unless the brain holds the
client's own take on it in their words; with that take, score the take.

### ICP fit (1-5): does it give the client's buyer something they value?

Read the client's ICP (the `## Audience (ICP)` block of `_idea-bank.md`, the post-writer's
`icp-guide.md` if there is one, else the kickoff call). Score for the buyer, not the client's
whole network.

| Score | Anchor |
|---|---|
| 5 | Speaks straight to the bullseye buyer's situation, problem or decision, and they leave with something they can use or a belief the client wants them to hold. |
| 4 | Clearly for the buyer, but one step removed (a peer's story they will map to their own, or a useful point that needs one line turning it toward them). |
| 3 | Of interest to the buyer, but told from another side (grantees, employees, the client's own company) or aimed at a secondary audience. |
| 2 | Mainly for people who will not buy: peers, job seekers, the general public. |
| 1 | No value to the buyer. |

Where the old bank has a 1-10 ICP score, map it: 9-10 -> 5, 8 -> 4, 6-7 -> 3, 4-5 -> 2, 1-3 -> 1,
then check it against the anchors.

### Completeness (1-5): how close is this to a finished, ideal post?

Count what a writer has in hand from the brain alone.

| Score | Anchor |
|---|---|
| 5 | Ready to write: the story or argument end to end, the client's own quotable lines, the specifics (names, numbers, dates) confirmed, approval cleared for anything sensitive, and the asset is available or easy to make. Or a finished draft exists. |
| 4 | One piece missing: one number to confirm, a tag approval, or the asset to make. |
| 3 | The core is there but two or more pieces are missing, such as the outcome, the client's view in their own words, or the specifics. |
| 2 | A promising seed: one line or one mention, with no story, proof or view behind it yet. |
| 1 | A topic with nothing behind it. |

A card with a `sensitivity` flag cannot score 5 on completeness until the flag is cleared.

---

## 3. Questions to improve a score

Every dimension scoring below 4 gets 1-3 questions to ask the client. They live on the card only.

A good question:

- is specific to this card and could not be pasted onto another one;
- names what we already have, so the client can answer in one go ("You said the Haven Fund
  raised $250K in 36 days. What did Lisa tell you the week the pot was empty?");
- asks for the missing piece the rubric names: a first-hand moment or decision (originality), the
  buyer's version of the problem or what a funder should do differently (ICP), or the number,
  outcome, approval or asset (completeness);
- is answerable in a two-minute conversation.

Each question gets a one-line `why`: which score it should move and how.

When a later brain file answers a question, the miner marks it `answered`, adds the new quote or
fact, re-scores, and logs the change.

---

## 4. Signal and clustering

Before creating a card, look for an existing card on the same idea (same client and voice, same
claim). If there is one, add the new file to its `sources`, add the new quotes or facts, raise
`signal.mentions`, and re-score; never make a second card. Two ideas are the same when a writer
would write one post from both.
