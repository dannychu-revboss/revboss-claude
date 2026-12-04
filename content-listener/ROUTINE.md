# Content listener: run playbook

Follow this on every scheduled run, or when Danny says "run the content listener".
All paths are relative to this folder (`content-listener/`).

**Running unattended.** Nobody is watching. Never wait on an approval prompt or ask a
question. If a step is blocked (tool missing, auth error, timeout), retry once, then
skip it, write one line into the run's `problems` list, and keep going.

**Never** post, schedule, draft, or save anything to LinkedIn, Demandbird, Ordinal,
HeyReach, or the RB App. The only outbound action is one email to Danny.

**Every weekday run ends with exactly one email**, even if it only says
"broken today, here's why". If you are about to stop early, jump to step 7.

---

## 0. Gate and load

1. Get today's date in `config.timezone`. If Saturday or Sunday: stop, no email.
2. Read `config.json`, `taste.md`, `sent-log.md`.
3. If this folder is a git checkout, `git pull --ff-only` first (ignore failure, note it).
4. Start an in-memory `problems` list.
5. Window start = 00:00 on the previous weekday (Monday's window starts Friday 00:00).

## 1. Fold in Danny's replies

1. Gmail `search_threads`: `subject:"<config.emailSubjectPrefix>" newer_than:10d`.
2. For each thread with more than one message, `get_thread`. A reply is any message
   after the routine's own email (the routine's emails end with the footer
   `-- content-listener`). Take only the new text the reply adds, not the quote.
3. Turn each reply into one dated line in the **Feedback log** at the bottom of
   `taste.md`, e.g. `- 2026-12-07 · REPLY · liked #3 (the LeadDeck line); called #5 "off, too salesy"`.
   Skip any reply already logged (match on date + gist).
4. If a reply asks to change a rule ("stop sending client stuff", "more PROVOKE"),
   also apply it to the relevant section of `taste.md` and say so in the log line.

## 2. Pull conversations (Riverside, Descript, Granola)

Most of Danny's conversations are content-interview sessions recorded in **Riverside**
(and imported into **Descript**). Granola has his internal and client syncs. Pull all
three for the window, then dedupe and rank.

1. **Riverside:** `platform_list_recordings` (no `projectId`, `limit: 50`), keep items
   with `createdAt` in the window and `danny` among `participants`. Skip empty
   "Untitled Recording" items with no participants. Source id = recording `id`.
2. **Descript:** `list_projects` with `created_after` = window start (also
   `updated_after`, to catch late imports). Source id = project `id`.
3. **Granola:** `search_meetings` with `from_date` = window start, `to_date` = today,
   `attended_only: true`. Page through `next_cursor`.
4. **Dedupe:** a Descript project and a Riverside recording with the same guest name
   within 2 days are the same session; always keep the Riverside one. Descript exports
   often have NO speaker labels (seen 2026-12-04), so use a Descript project only when
   no Riverside recording matches it. A Granola note of the same session is also a
   duplicate.
   Granola's `attended_only` also returns calls Danny was only invited to: if the notes
   or transcript show he wasn't on the call, drop it.
5. Drop anything whose title, folder or participants match `config.skipMeetingKeywords`
   (case-insensitive), or that the notes show is about HR, legal, or finance.
6. Rank what's left:
   - **High:** 1:1s, Riverside/Descript interview sessions (Danny's warm-up chat,
     asides, and his own stories while interviewing), internal team calls, and the
     casual start/end of standups and syncs (`config.rankHigh`).
   - **Medium:** client working sessions and strategy calls.
   - **Low:** onboarding, kickoffs, demos, and calls where Danny gives the standard
     RevBoss pitch (`config.rankLow`). Solo "danny" takes are low unless short.
7. Keep the top `config.maxTranscripts` (8). If there is nothing, note
   "no calls in window" and go to step 4.

## 3. Mine transcripts (subagent)

Launch one subagent (`Agent`, general-purpose) with the source list (type + id + title
+ date) and this brief:

> Read these transcripts in full. Granola: `get_meeting_transcript` (batch them,
> follow `next_offset`). Riverside: `platform_get_transcript` with the recording id as
> `sessionId`; Danny's speaker label is `danny`. Descript: `export_transcript` with
> `format: "txt"`, `include_speaker_labels: "changes"`, `timecodes: {on_speakers: true}`.
> Load each tool with ToolSearch first. Identify Danny by speaker label or clear
> context (on Granola he may not be the recorder); if unsure, skip the line.
> In interview sessions the guest's words belong to the guest's own content: NEVER
> return them. Return ONLY Danny's own verbatim lines that are:
> deadpan one-liners, short stories or anecdotes, contrarian takes, vivid metaphors
> or comparisons, honest confessions about what failed. Plain interview questions
> don't count unless the question itself is sharp or funny. Quote exactly (you may drop
> "um/uh/like/you know" fillers and false starts, nothing else). For each, return:
> source type, source id, title, date, timestamp, the verbatim line, 1-2 lines of
> paraphrased context, type (one-liner/story/take/metaphor/confession),
> and whether a near-identical idea appears in another of these calls (repeat = true).
> EXCLUDE anything about a specific client's results, deals, pricing, money,
> renewals, HR, legal, or anyone's personal situation, and anything someone else
> said. If you hear a password, API key, token, or login, do NOT quote it: return
> `CREDENTIAL HEARD in <meeting> at <time>` instead. Return 15-30 candidates max as
> JSON. Do not summarize the meetings.

If the subagent fails, mine the top 3 transcripts yourself with the same rules.
If one source's tool fails, keep going with the others and add a `problems` line.

## 4. LinkedIn week (Demandbird, then Harvest)

**Demandbird** (workspace `config.demandbirdWorkspace`; pass `workspace` on every call,
never `select_workspace`):
1. `list_recent_posts` / `list_posts_with_metrics` for Danny's LinkedIn posts in the
   last 14 days. For each post from the last 7 days, record date, first line,
   reactions, comments (and impressions if present).
2. Compare every post from the last 14 days against `sent-log.md`. If a post clearly
   uses a line the listener sent (same anecdote or 6+ words in common), append to
   the taste Feedback log:
   `- <date> · POSTED · blurb from <sent date> #<n> ("<first words>") · <reactions> reactions, <comments> comments`.
   Only log each post once.
3. Keep the full text of the last 14 days of posts for the duplicate check in step 5.

**Harvest (RB App)**, only if `config.rbAppCompanyId` is set and a logged-in browser
tool is available (Claude in Chrome or the built-in browser; read its skill first):
- `GET {rbAppBaseUrl}/api/companies/<id>/harvesting` for stage and event count, then
  `/harvesting/prospects` and `/engagements/activity` (fetch with
  `credentials:'include'`, save to a scratch file, only read the rows for the last
  14 days). Report commenters/reactors per post (names only, for Danny's eyes).
- `stage: blocked_sender` or no events: note "Harvest blocked" in `problems`.
- No browser available (cloud run): note "Harvest skipped: needs the Mac browser".

**Mondays only:** also try impressions for last week's posts (Demandbird
`get_post_analytics`; if that has none and a browser is available, LinkedIn's post
analytics page). If it fails, skip it silently except one `problems` line.

## 5. Write the blurbs

From the mined lines, pick the best 5-8 (`config.blurbs`). Order of preference:
lines that fit the taste file's "what performed" pattern, repeated lines
(repeat = true counts extra), POSTED/liked feedback themes, then everything else.

Drop a candidate if:
- it is in `sent-log.md` already (same line or same anecdote),
- it repeats something Danny posted in the last 14 days (step 4),
- it hits the **Never publish** list, or
- you can't make it work without inventing the point.

Each blurb:
- Danny's words first, ums cut, nothing smoothed or "improved". Keep his rhythm.
- Any sentence you add is wrapped as `[added] ... [/added]` so he can see it.
  Aim for zero or one added sentence per blurb.
- Up to `config.blurbs.maxWords` (120) words. Short lines, LinkedIn spacing.
- Tagged ENTERTAIN, HELP, or PROVOKE. At least half are ENTERTAIN or PROVOKE.
- Clients anonymized ("a client", "a founder I work with", "an agency owner").
- Any real person's name left in but flagged: `⚠ NAME: <name>, keep or cut?`.
- No banned LinkedIn-speak (taste.md). Run a final pass against that list.
- Under each blurb, one source line: `from: <meeting title>, <date> ~<time>`.

Unused but good lines go in "raw lines that didn't make it" (max 10), verbatim with
source.

## 6. Credentials

If the subagent reported `CREDENTIAL HEARD`, list it in the email's problems section
as "a credential was said out loud in <meeting> at <time>, consider rotating it".
Never include the credential itself.

## 7. Send the one email

Gmail `send_message` to `config.email` (and nobody else).
Subject: `<emailSubjectPrefix> · <Weekday Mon D> · <n> blurbs` (or `· broken today`).

Plain-text `body`, this layout:

```
<n> blurbs from <k> calls (<date range>). Reply with "use #3", "this is off", etc.

━━ #1 · ENTERTAIN ━━
<blurb, paste-ready>
from: <meeting>, <date> ~<time>

━━ #2 · PROVOKE ━━
...

━━ Raw lines that didn't make it ━━
- "<verbatim>" (<meeting>, <date>)

━━ Your LinkedIn week ━━
- <date> "<first line>" · <reactions> reactions · <comments> comments [· <impr> impressions]
  commenters: <names from Harvest, if any>
- Caught: you posted blurb #<n> from <date>. (only if step 4 found one)

━━ What broke ━━
- <each problems line, or "nothing">

-- content-listener
```

If the email fails to send, retry twice. If it still fails, write the full email to
`outbox/<date>.txt` so it isn't lost and record that in the log.

## 8. Log and save

1. Append each sent blurb to `sent-log.md` under `<!-- entries below -->`, newest first:
   `YYYY-MM-DD · #n · TAG · first ~12 words of the verbatim line · <meeting date>`.
2. Also log the raw lines that were included, prefixed `raw`, so they aren't re-sent
   as raw lines tomorrow (they may still become a blurb later if Danny asks).
3. If this folder is a git checkout: commit `taste.md`, `sent-log.md`, and any
   `outbox/` file with message `content-listener: <date> run`, then push to the
   current branch (retry with backoff up to 4 times). Never commit transcripts.
