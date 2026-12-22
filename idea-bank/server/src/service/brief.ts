// TRACE (evidence with context) and the copyable drafting brief. Both recheck rights at read
// time. A brief only carries the selected author's permitted material: verbatim text only where
// quoting is allowed, otherwise the strategist's labelled paraphrase plus a locator.
import { type Client, type Ctx, audit, canQuote, canUse, notFoundIfNot, readinessProblems, repeatsVerbatim, requireClient, requireIdea, run } from './core.ts';
import { conflict } from './errors.ts';
import type { Db } from '../db/pool.ts';
import { coverageConfirmed, usageBounds } from './search.ts';

export async function trace(ctx: Ctx, clientId: string, ideaId: string) {
  return run(ctx, async (db) => {
    const client = await requireClient(db, clientId);
    const idea = await requireIdea(db, client, ideaId, { allowShared: true });
    const { rows: ev } = await db.query(
      `select e.id, e.claim, e.excerpt, e.paraphrase, e.attribution, e.support, e.checked_at, ru.name as reviewer,
              p.id as passage_id, p.source_version_id, p.seq, p.label, p.speaker, p.locator, p.allowed_use, p.text,
              s.id as source_id, s.title, s.kind, s.external_id, s.may_quote, s.may_paraphrase, s.may_name_subject
         from ib.idea_evidence e join ib.passages p on p.id = e.passage_id join ib.sources s on s.id = p.source_id
         left join ib.users ru on ru.id = e.reviewer_id
        where e.idea_id = $1 order by s.title, p.seq`, [idea.id]);
    const rows = [];
    for (const e of ev) {
      const { rows: ctxRows } = await db.query(
        `select seq, label, speaker, locator, allowed_use, text from ib.passages
          where source_version_id = $1 and seq between $2 - 1 and $2 + 1 order by seq`, [e.source_version_id, e.seq]);
      rows.push({
        evidence_id: e.id, claim: e.claim, support: e.support, checked: !!e.checked_at, reviewer: e.reviewer,
        source: { id: e.source_id, title: e.title, kind: e.kind, ref: e.external_id },
        speaker: e.attribution ?? 'unknown', locator: e.locator, passage: e.label, permission: e.allowed_use,
        may_quote: canQuote(e), may_paraphrase: canUse(e),
        excerpt: e.excerpt, paraphrase: e.paraphrase,
        context: ctxRows.map((c) => ({
          label: c.label, speaker: c.speaker ?? 'unknown', locator: c.locator, use: c.allowed_use,
          text: c.allowed_use === 'off_record' ? null : c.text,
          note: c.allowed_use === 'off_record' ? 'Off-record passage withheld' : c.allowed_use === 'internal' ? 'Internal context: not for publication' : null,
          is_evidence: c.seq === e.seq,
        })),
      });
    }
    return { idea_id: idea.id, title: idea.title, rows };
  });
}

export async function brief(ctx: Ctx, clientId: string, ideaId: string) {
  return run(ctx, async (db) => briefFor(db, ctx, await requireClient(db, clientId), ideaId));
}

// Builds one brief, or throws brief_blocked with the reasons. Used by the single-brief route and
// the shortlist export.
export async function briefFor(db: Db, ctx: Ctx, client: Client, ideaId: string) {
  {
    const idea = await requireIdea(db, client, ideaId);
    const problems = await readinessProblems(db, ctx, idea);
    if (idea.state !== 'ready') problems.unshift(`The idea is ${idea.state}; only ready ideas can be briefed.`);
    if (problems.length) throw conflict('brief_blocked', 'This idea cannot be briefed yet', { problems });

    const { rows: [author] } = await db.query('select name, speaker_key from ib.authors where id = $1', [idea.author_id]);
    notFoundIfNot(author);
    const { rows: ev } = await db.query(
      `select e.claim, e.excerpt, e.paraphrase, e.attribution, e.support, p.label, p.locator, p.text, p.allowed_use,
              s.title, s.kind, s.external_id, s.may_quote, s.may_paraphrase
         from ib.idea_evidence e join ib.passages p on p.id = e.passage_id join ib.sources s on s.id = p.source_id
        where e.idea_id = $1 and e.support in ('supported', 'qualify') order by s.title, p.seq`, [idea.id]);
    const speakerName = (k: string | null) => (k && k === author.speaker_key ? author.name : k ?? 'unknown speaker');

    const months = 6, channel = idea.channel ?? 'linkedin';
    const cutoff = await usageBounds(db, ctx, client, months);
    const covered = await coverageConfirmed(db, client, channel, cutoff, ctx.now, null);
    const { rows: posts } = await db.query(
      `select p.status, p.published_at, p.external_id, p.channel from ib.post_ideas pi join ib.posts p on p.id = pi.post_id
        where pi.idea_id = $1 order by p.published_at desc nulls last`, [idea.id]);
    const day = (d: Date) => new Date(d).toISOString().slice(0, 10);

    const evidenceLines = ev.map((e) => {
      const where = [`${kindLabel(e.kind)} ${e.external_id ?? e.title}`, speakerName(e.attribution), e.locator, `passage ${e.label}`]
        .filter(Boolean).join(', ');
      const quote = canQuote(e) && e.excerpt ? ` Quote permitted: “${e.excerpt}”.` : ' Paraphrase only.';
      const para = e.paraphrase ? ` Paraphrase: ${e.paraphrase}` : '';
      const limit = e.support === 'qualify' ? ' This passage limits the claim: keep the limitation.' : '';
      return `- ${where}. Supports: ${e.claim}.${quote}${para}${limit}`;
    });
    const published = posts.filter((p) => p.status === 'published' && new Date(p.published_at) <= ctx.now);
    const pipeline = posts.filter((p) => p.status !== 'published');
    const history = [
      covered ? `LinkedIn history confirmed from ${day(cutoff)} to ${day(ctx.now)}.`
              : `LinkedIn history between ${day(cutoff)} and ${day(ctx.now)} is NOT confirmed: check before drafting.`,
      published.length ? `Published before: ${published.map((p) => `${day(p.published_at)}${p.external_id ? ` (${p.external_id})` : ''}`).join(', ')}.`
                       : 'No linked published posts.',
      pipeline.length ? `Already planned or drafted: ${pipeline.map((p) => `${p.status}${p.external_id ? ` ${p.external_id}` : ''}`).join(', ')}.` : '',
    ].filter(Boolean).join(' ');

    const md = [
      `# Brief: ${idea.title}`,
      '',
      `**Assignment** — Draft one ${channel === 'linkedin' ? 'LinkedIn post' : channel} for ${author.name}${idea.reader ? `, aimed at ${lc(idea.reader)}s` : ''}. Use the approved voice guide and examples in this author's project.`,
      '',
      idea.reader_decision ? `**Reader decision** — ${idea.reader_decision}` : '',
      '',
      `**Supported point** — ${idea.claim ?? idea.title}${idea.takeaway ? ` Takeaway: ${idea.takeaway}` : ''}`,
      '',
      `**Evidence for the editor** (not for publication)`,
      ...evidenceLines,
      '',
      idea.interview_question || idea.evidence_gap ? `**Open question** — ${idea.interview_question ?? idea.evidence_gap}` : '',
      '',
      `**History** — ${history}`,
      '',
      `**Output** — One draft for human review. Keep editorial notes separate. Do not publish.`,
    ].filter((l, i, a) => !(l === '' && a[i - 1] === '')).join('\n');

    // Final guard: paraphrase-only passages must not leak verbatim into the brief.
    for (const e of ev) {
      if (!canQuote(e) && repeatsVerbatim(md, e.text)) {
        throw conflict('brief_blocked', 'The brief would repeat source text that may not be quoted', {
          problems: [`Rewrite the claim or paraphrase linked to ${e.title} ${e.label} in your own words.`] });
      }
    }
    await audit(db, ctx, client.collection_id, 'brief_copied', 'idea', idea.id, { evidence: ev.length });
    return { idea_id: idea.id, author: author.name, markdown: md, history: { coverage_confirmed: covered, cutoff, now: ctx.now } };
  }
}

const lc = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);
const kindLabel = (k: string) => ({ interview: 'Interview', article: 'Article', newsletter: 'Newsletter', social_post: 'Post',
  note: 'Note', report: 'Report', web_page: 'Web page', other: 'Source' } as Record<string, string>)[k] ?? 'Source';
