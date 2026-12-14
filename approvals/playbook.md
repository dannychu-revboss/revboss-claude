# Client approval pages (Demandbird)

One RevBoss-branded page per client that shows which Demandbird posts need the
client's OK, the date each reply is needed, and the date each post goes live.
Cortez texts or emails the client the link. The client taps **Approve** or
**Request changes**, which opens a pre-written text or email back to Cortez
(`APPROVED: JustFund post #6576`). Cortez, or Claude, then records it in Demandbird.

The page cannot record a click itself: clients open it from a link without
signing into Claude, and such viewers can only read a page. That is why the
reply goes by text or email.

## Files

| Path | Purpose |
|---|---|
| `config.json` | Cortez's contact details, reply lead time, and one entry per client (workspace id, greeting name, approvers, the page's artifact slug) |
| `data/<client>.json` | Snapshot of that client's posts awaiting approval (written by the refresh below) |
| `data/<client>/media/` | Post images, downloaded so the page can show them |
| `generate.mjs` | Renders a snapshot into `out/<client>/index.html` plus its `media/` folder |
| `assets/` | RevBoss logos (light and dark) |

`out/` is build output and is not committed.

## Refresh a client's page ("refresh JustFund's approval page")

1. Look up the client in `config.json`. If it's missing, add it: `name`,
   `workspaceId` (from Demandbird `list_workspaces`), `greetName` (who the
   page addresses), `approvers` (client-side reviewer names from `list_members`),
   and `artifactSlug: ""`.
2. Pull posts from Demandbird for that workspace: `list_drafts` with
   `editorial_status: client_review`, plus `list_drafts` with `status: draft`
   and with `status: scheduled` (limit 100 each). Keep a post if its editorial
   stage is `client_review`, OR its "Needs approval from" line names a client
   approver (anyone not `@revboss.com`) who hasn't approved yet. Drop
   `rejected` and `done` posts.
3. For each kept post call `get_post` for full copy, `scheduled_at`, and media
   URLs. Download each image into `data/<client>/media/<postId>-<n>.<ext>`
   (`curl -sSfL -o …`). Images: JPEG, PNG, GIF, WebP. Videos (MP4) are
   usually 80 MB+, over the 32 MB publish limit, so shrink them:
   `ffmpeg -i in.mp4 -map 0:v:0 -map 0:a:0? -vf scale=854:-2 -c:v libx264 -crf 28 -c:a aac -b:a 96k -movflags +faststart out.mp4`
   (about 3.5 MB for 2 minutes). PDFs (carousels) can't be shown: leave them
   out of `media` and say so in the client's `teamNote` only if Cortez asks.
   Media is not committed (`.gitignore`). It's re-downloaded on every refresh.
4. Write `data/<client>.json`:
   ```json
   {
     "generatedAt": "YYYY-MM-DD",          // today, local date
     "tz": "PT",                            // workspace posting time zone
     "author": "Iara Peng",                 // whose LinkedIn it posts on
     "posts": [{
       "id": 6576,
       "stage": "drafting",
       "reviewStatus": "pending | changes_requested",
       "scheduledAt": "2027-01-12T08:00:00-08:00",   // or null
       "platforms": ["linkedin"],
       "content": "…full copy…",
       "media": [{ "file": "media/6576-1.png", "alt": "" }],
       "teamNote": "Optional one line for the client, e.g. 'We tightened the opening per your note.'"
     }]
   }
   ```
   `teamNote` is only for a line Cortez gave you. Leave it out otherwise. Never write one yourself.
5. `node approvals/generate.mjs <client>`.
6. Publish `out/<client>/` with `publish_files` (`index.html` plus every file
   under `media/`). If `artifactSlug` is empty, create the artifact with title
   `<Client> content approvals` and icon `check`, then save the slug in
   `config.json`. Otherwise republish to that slug with `mode: "replace"`, so
   images of posts that dropped off are removed, and pass `shared_live`. The
   link stays the same across refreshes.
7. Commit `config.json` and `data/` and push.
8. Tell Cortez the link. The first time only: the page starts private.
   Open it on claude.ai, then **Share → anyone with the link**, so the client
   can open it from a text. After a republish, check the share menu says it
   is sharing the latest version.

## Apply a client's reply ("JustFund approved 6576", or a pasted text)

- `APPROVED … #<id>`: confirm the post id and workspace with `get_post`, then
  tell Cortez what you'll do and get a yes before you change Demandbird. The
  client is a Demandbird reviewer only if they're listed on the post. Their
  approval is theirs to click. What Cortez can do is move the post forward
  (for example to `ready_to_schedule`, or schedule it) in Demandbird.
- `CHANGES … #<id>`: post the client's note as a comment on the post
  (`comment_on_post`) so the writer sees it, and leave the copy alone.
- Then refresh the page, so the post drops off or shows as updated.

## Notes

- A public link shows unpublished copy to anyone who has it. Send it only to the client.
- The reply-by date is `approveLeadBusinessDays` (default 2) business days before go-live.
- Text and email buttons need `contact.sms` and `contact.email`. With no SMS
  number the page offers email and Copy.
