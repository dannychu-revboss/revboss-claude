# Content listener

A weekday routine that catches the funny or sharp things Danny says on calls and
emails them back as short LinkedIn blurbs in his own words. It never posts anything.

## Files

| File | What it is |
|---|---|
| `ROUTINE.md` | The step-by-step playbook each run follows |
| `PROMPT.md` | The prompt for the scheduled task |
| `taste.md` | The rulebook: brief, what performed, how Danny is funny, banned phrases, never-publish list, and the feedback log the routine appends to |
| `sent-log.md` | Every line already sent, so nothing repeats |
| `config.json` | Email, Demandbird workspace, RB App company ID, skip/rank keywords, limits |
| `outbox/` | Only used if the email fails to send |

## Each run

1. Skips weekends.
2. Reads `taste.md` and `sent-log.md`.
3. Folds Danny's replies to recent "Blurbs" emails into the taste file.
4. Pulls conversations since the previous weekday from Riverside, Descript and
   Granola (deduped), skips HR/legal/finance, ranks
   chatty 1:1s and standup edges highest, onboarding and pitches lowest.
5. A subagent reads up to 8 transcripts and pulls only Danny's verbatim lines.
   Client, money, and HR talk is excluded; credentials are flagged, never quoted.
6. LinkedIn week from Demandbird (posts, reactions, comments; impressions on
   Mondays). Notices when Danny posted one of its blurbs and logs it as POSTED.
   Harvest (RB App) adds commenter names when a logged-in browser is available.
7. Writes 5-8 blurbs, up to 120 words each, tagged ENTERTAIN / HELP / PROVOKE
   (at least half ENTERTAIN or PROVOKE). Added sentences are marked `[added]`,
   real names are flagged.
8. Sends one email and logs what it sent.

## Feedback loops

- **Reply to the email**: "use #3", "this is off", "more PROVOKE". Next run turns it
  into a dated line in `taste.md`.
- **Post a blurb**: the next run sees it in Demandbird and logs it as POSTED, the
  strongest signal.

## Setup checklist

- Riverside, Descript, Granola, Gmail, and Demandbird connectors connected (all are on this account).
- `config.json` → `rbAppCompanyId`: your RB App company ID, for Harvest commenter
  names. Leave `null` to skip Harvest. Harvest needs a logged-in browser, so it only
  runs on the Mac.
- A weekday scheduled task using `PROMPT.md`.
