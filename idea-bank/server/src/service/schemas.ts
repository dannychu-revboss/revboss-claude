// Input contracts. Every request body is parsed here; unknown keys are rejected, so a field that
// would grant approval or widen access cannot slip in.
import { z } from 'zod';
import { invalid } from './errors.ts';

const text = (max = 4000) => z.string().trim().max(max);
const opt = (max = 4000) => text(max).nullish();
const score = z.number().int().min(1).max(5).nullish();
const list = z.array(text(300).min(1)).max(50);
const ts = z.iso.datetime({ offset: true });
const https = z.string().url().max(2000).refine((u) => u.startsWith('https://'), 'must be an https URL');

export const SOURCE_KINDS = ['interview', 'article', 'newsletter', 'social_post', 'note', 'report', 'web_page', 'other'] as const;
export const USES = ['quote', 'paraphrase', 'internal', 'off_record', 'unknown'] as const;
export const STATES = ['candidate', 'held', 'ready', 'archived', 'rejected', 'merged'] as const;
export const SUPPORT = ['supported', 'qualify', 'conflicting', 'unsupported'] as const;
export const POST_STATUS = ['planned', 'drafted', 'client_approved', 'published'] as const;

export const AuthorInput = z.object({
  name: text(200).min(1),
  kind: z.enum(['person', 'company']).default('person'),
  speaker_key: z.string().trim().regex(/^[a-z0-9_-]{1,40}$/).nullish(),
  headline: opt(300),
}).strict();

export const BriefInput = z.object({
  reader_segments: list.default([]),
  buyer_decisions: list.default([]),
  positioning: opt(),
  pillars: list.default([]),
  exclusions: list.default([]),
  approved_sources: list.default([]),
  goals: list.default([]),
  effective_date: z.iso.date().optional(),
}).strict();

const ideaFields = {
  title: text(300).min(1),
  claim: opt(),
  claim_kind: z.enum(['observation', 'measured_outcome', 'opinion', 'advice', 'open_question']).nullish(),
  reader: opt(300),
  reader_decision: opt(1000),
  takeaway: opt(),
  angle: opt(1000),
  audience: opt(300),
  pillar: opt(100),
  format: opt(100),
  channel: z.enum(['linkedin', 'newsletter', 'article']).optional(),
  author_id: z.uuid().nullish(),
  rationale: opt(),
  evidence_gap: opt(),
  interview_question: opt(1000),
  ask_next_interview: z.boolean().optional(),
  notes: opt(8000),
  originality: score,
  icp_fit: score,
  completeness: score,
  legacy_id: opt(100),
};
export const IdeaCreate = z.object(ideaFields).strict();
export const IdeaPatch = z.object({
  ...Object.fromEntries(Object.entries(ideaFields).map(([k, v]) => [k, (v as z.ZodType).optional()])),
  title: text(300).min(1).optional(),
  expected_revision: z.number().int().min(1),
}).strict();

export const ReviewInput = z.object({
  action: z.enum(['ready', 'hold', 'reject', 'archive', 'reopen']),
  reason: opt(1000),
  expected_revision: z.number().int().min(1),
}).strict();

export const EvidenceInput = z.object({
  passage_id: z.uuid(),
  claim: text(1000).min(1),
  excerpt: opt(4000),
  paraphrase: opt(2000),
  support: z.enum(SUPPORT),
}).strict();

export const EvidencePatch = z.object({
  support: z.enum(SUPPORT).optional(),
  paraphrase: opt(2000),
  verified: z.literal(true).optional(),
}).strict();

const PassageInput = z.object({
  label: z.string().trim().max(40).nullish(),
  speaker: z.string().trim().regex(/^[a-z0-9_-]{1,40}$/).nullish(),
  locator: opt(100),
  allowed_use: z.enum(USES),
  text: text(20000).min(1),
}).strict();

export const SourceMeta = z.object({
  kind: z.enum(SOURCE_KINDS),
  title: text(300).min(1),
  external_id: opt(200),
  canonical_url: https.nullish(),
  publisher: opt(200),
  published_at: ts.nullish(),
  embargo_until: ts.nullish(),
  sensitivity: z.enum(['normal', 'sensitive']).optional(),
  permissions: z.object({
    may_process_externally: z.boolean().nullish(),
    may_use_internal_research: z.boolean().nullish(),
    may_paraphrase: z.boolean().nullish(),
    may_quote: z.boolean().nullish(),
    may_name_subject: z.boolean().nullish(),
  }).strict().default({}),
  default_use: z.enum(USES).optional(),
  // Queue a suggestion run (fixture extractor unless live extraction is configured and allowed).
  extract: z.boolean().optional(),
});

export const SourceInput = SourceMeta.extend({
  // Either structured passages or pasted text split on blank lines ("Speaker: text" and a
  // leading [hh:mm:ss] are recognised). Pasted text takes one allowed use for every passage.
  passages: z.array(PassageInput).min(1).max(2000).optional(),
  text: text(500000).min(1).optional(),
}).strict().refine((s) => !!s.passages !== !!s.text, 'give passages or text, not both');

export const PostInput = z.object({
  channel: z.enum(['linkedin', 'newsletter', 'article']).default('linkedin'),
  external_id: opt(200),
  author_id: z.uuid().nullish(),
  status: z.enum(POST_STATUS),
  published_at: ts.nullish(),
  url: https.nullish(),
  text: opt(20000),
  summary: opt(2000),
  idea_ids: z.array(z.uuid()).max(20).optional(),
}).strict();

export const LinkInput = z.object({ idea_ids: z.array(z.uuid()).min(1).max(20) }).strict();

export const CoverageInput = z.object({
  channel: z.enum(['linkedin', 'newsletter', 'article']).default('linkedin'),
  author_id: z.uuid().nullish(),
  starts_at: ts,
  ends_at: ts,
  note: opt(1000),
}).strict();

export const AdaptInput = z.object({ author_id: z.uuid().nullish(), notes: opt(8000) }).strict();

export const SearchInput = z.object({
  query: text(500).default(''),
  author_id: z.uuid().nullish(),
  reader: opt(300),
  pillars: z.array(text(100)).max(20).nullish(),
  states: z.array(z.enum(STATES)).min(1).max(6).default(['ready']),
  evidence_kinds: z.array(z.enum(SOURCE_KINDS)).max(8).nullish(),
  exclude_published_months: z.number().int().min(1).max(60).nullish(),
  usage_scope: z.enum(['client', 'author']).default('client'),
  require_confirmed_history: z.boolean().default(true),
  include_shared: z.boolean().default(false),
  ask_next_interview: z.boolean().nullish(),
  limit: z.number().int().min(1).max(200).default(10),
  cursor: z.string().max(500).nullish(),
}).strict();

export type SourceInputT = z.infer<typeof SourceInput>;

// A file upload: base64 content in a JSON body (keeps the same-origin JSON guard).
export const UploadInput = SourceMeta.extend({
  file: z.object({ name: z.string().trim().min(1).max(255), content_base64: z.string().max(35_000_000) }).strict(),
}).strict();

export const SavedSearchInput = z.object({
  name: text(80).min(1),
  author_id: z.uuid().nullish(),
  filters: z.record(z.string(), z.unknown()),
}).strict();
export const ShortlistInput = z.object({ name: text(80).min(1) }).strict();
export const ShortlistItemInput = z.object({
  idea_id: z.uuid(),
  decision: z.enum(['shortlisted', 'accepted', 'held', 'rejected']).default('shortlisted'),
  reason: opt(1000),
}).strict();
export const RevokeInput = z.object({ reason: text(1000).min(1) }).strict();
export const ImportInput = z.object({
  kind: z.enum(['ideas', 'posts']),
  filename: opt(255),
  csv: z.string().min(1).max(5_000_000),
  mapping: z.record(z.string().max(100), z.string().max(100)).optional(),
  dry_run: z.boolean().default(true),
  commit_token: z.string().max(200).optional(),
}).strict();
export type SearchFilters = z.infer<typeof SearchInput>;

export function parse<T extends z.ZodType>(schema: T, input: unknown): z.infer<T> {
  const r = schema.safeParse(input ?? {});
  if (!r.success) throw invalid('Invalid input', r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
  return r.data;
}
