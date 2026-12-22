'use strict';
{
const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const day = (d) => d ? new Date(d).toISOString().slice(0, 10) : '';
const label = (s) => String(s ?? '').replace(/_/g, ' ');

const S = { me: null, client: null, ov: null, author: '', results: [], sel: 0, open: null, ctl: null, limit: 25,
  f: { states: new Set(['ready']), unused: false, ask: false, shared: false, pillar: '', kind: '' } };

async function api(method, path, body, headers = {}) {
  if (body === undefined && (method === 'POST' || method === 'PATCH')) body = {};
  const r = await fetch(path, { method, credentials: 'same-origin', signal: S.ctl?.signal,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined });
  const data = await r.json().catch(() => null);
  if (!r.ok) { const e = new Error(data?.error?.message || `Request failed (${r.status})`); e.status = r.status; e.data = data?.error; throw e; }
  return data;
}
const C = () => `/api/clients/${S.client}`;
const flash = (form, text, err = false) => { const m = form.querySelector('.msg'); if (m) { m.textContent = text; m.className = 'msg' + (err ? ' err' : ''); } };
const errText = (e) => e.data?.details?.problems ? `${e.message}: ${e.data.details.problems.join(' ')}`
  : Array.isArray(e.data?.details) ? `${e.message}: ${e.data.details.map((d) => `${d.path} ${d.message}`).join('; ')}` : e.message;

// ------------------------------------------------------------------ session (fixture mode)
async function boot() {
  const h = await api('GET', '/api/health');
  if (h.provider_mode === 'fixture' || h.auth_mode === 'fixture') {
    $('mode').hidden = false;
    $('mode').textContent = `Fixture mode · synthetic data${h.frozen_clock ? ` · clock ${day(h.frozen_clock)}` : ''}`;
  }
  if (h.auth_mode === 'fixture') {
    const users = await api('GET', '/api/dev/users');
    $('who').innerHTML = users.map((u) => `<option value="${esc(u.id)}">${esc(u.name)}</option>`).join('');
    $('who-wrap').hidden = false;
    $('who').onchange = async () => { await api('POST', '/api/dev/session', { user_id: $('who').value }); localStorage.setItem('ib:who', $('who').value); start(); };
    const want = localStorage.getItem('ib:who');
    try { S.me = await api('GET', '/api/me'); } catch { S.me = null; }
    if (!S.me || (want && S.me.user.id !== want)) {
      const id = users.some((u) => u.id === want) ? want : users[0]?.id;
      await api('POST', '/api/dev/session', { user_id: id });
    }
  }
  start();
}

async function start() {
  S.me = await api('GET', '/api/me');
  if ($('who').options.length) $('who').value = S.me.user.id;
  $('client').innerHTML = S.me.clients.map((c) => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('') || '<option value="">No clients assigned</option>';
  const last = localStorage.getItem('ib:client');
  const pick = S.me.clients.find((c) => c.id === last)?.id ?? S.me.clients[0]?.id ?? '';
  $('client').value = pick;
  await switchClient(pick);
}

// Switching clients clears results, selection and in-flight requests.
async function switchClient(id) {
  S.ctl?.abort(); S.ctl = new AbortController();
  S.client = id; S.results = []; S.open = null; S.sel = 0;
  closeDetail(); $('list').innerHTML = ''; $('queue').hidden = true; $('bounds').textContent = '';
  if (!id) { $('author').innerHTML = ''; showEmpty('No clients assigned', 'Ask a workspace admin to assign you to a client.'); return; }
  localStorage.setItem('ib:client', id);
  S.ov = await api('GET', C());
  $('author').innerHTML = '<option value="">All authors</option>' + S.ov.authors.map((a) => `<option value="${esc(a.id)}">${esc(a.name)}</option>`).join('');
  const lastA = localStorage.getItem(`ib:author:${id}`) ?? '';
  $('author').value = S.ov.authors.some((a) => a.id === lastA) ? lastA : '';
  S.author = $('author').value;
  const pillars = [...new Set(S.ov.authors.flatMap((a) => a.brief?.pillars ?? []))];
  $('f-pillar').innerHTML = '<option value="">Any pillar</option>' + pillars.map((p) => `<option>${esc(p)}</option>`).join('');
  $('pillars').innerHTML = pillars.map((p) => `<option value="${esc(p)}">`).join('');
  loadFilters();
  renderSetup();
  search();
  loadSaved();
  inboxCount();
}

// ------------------------------------------------------------------ filters (saved per client and author)
const fkey = () => `ib:filters:${S.client}:${S.author}`;
function saveFilters() { localStorage.setItem(fkey(), JSON.stringify({ ...S.f, states: [...S.f.states] })); }
function loadFilters() {
  const s = JSON.parse(localStorage.getItem(fkey()) || 'null');
  S.f = s ? { ...s, states: new Set(s.states.length ? s.states : ['ready']) } : { states: new Set(['ready']), unused: false, ask: false, shared: false, pillar: '', kind: '' };
  syncChips();
}
function syncChips() {
  document.querySelectorAll('[data-state]').forEach((b) => b.setAttribute('aria-pressed', S.f.states.has(b.dataset.state)));
  $('f-unused').setAttribute('aria-pressed', S.f.unused); $('f-ask').setAttribute('aria-pressed', S.f.ask); $('f-shared').setAttribute('aria-pressed', S.f.shared);
  $('f-pillar').value = S.f.pillar; $('f-kind').value = S.f.kind;
}
function filterBody(extra = {}) {
  return { query: $('q').value.trim(), states: [...S.f.states], author_id: S.author || null,
    pillars: S.f.pillar ? [S.f.pillar] : null, evidence_kinds: S.f.kind ? [S.f.kind] : null,
    exclude_published_months: S.f.unused ? 6 : null, include_shared: S.f.shared, ask_next_interview: S.f.ask ? true : null,
    limit: S.limit, ...extra };
}

// ------------------------------------------------------------------ search
let timer;
async function search() {
  if (!S.client) return;
  saveFilters();
  try {
    const r = await api('POST', `${C()}/search`, filterBody());
    S.results = r.results; S.next = r.next_cursor; S.sel = Math.min(S.sel, Math.max(0, r.results.length - 1));
    renderResults(r);
  } catch (e) { if (e.name !== 'AbortError') showEmpty('Search failed', errText(e)); }
}

function card(x, i) {
  const meta = [x.author?.name, x.pillar, x.evidence_kinds.length ? `evidence: ${x.evidence_kinds.map(label).join(', ')}` : 'no evidence',
    x.last_used ? `last used ${day(x.last_used)}` : null, x.shared ? 'shared framework' : null].filter(Boolean);
  return `<li class="res" role="option" data-i="${i}" aria-selected="${i === S.sel}">
    <div class="t">${esc(x.title)}</div>
    ${x.reader_decision ? `<div class="d">${esc(x.reader_decision)}</div>` : ''}
    <div class="m"><span class="st ${esc(x.state)}">${esc(label(x.state))}</span>${x.usage === 'unknown' || x.usage === 'used_recently' ? `<span class="st ${esc(x.usage)}">${x.usage === 'unknown' ? 'use unknown' : 'used recently'}</span>` : ''}${meta.map((m) => `<span>${esc(m)}</span>`).join('')}</div>
    <div class="r">${esc(x.reason)}</div></li>`;
}

function renderResults(r) {
  const b = r.date_bounds;
  $('bounds').innerHTML = [
    `${r.total} result${r.total === 1 ? '' : 's'}`,
    r.held_count ? `<button type="button" class="btn" id="show-held">${r.held_count} held idea${r.held_count > 1 ? 's also match' : ' also matches'}</button>` : '',
    b ? (b.coverage_confirmed ? `History confirmed ${day(b.cutoff)} to ${day(b.now)} (${esc(b.time_zone)})`
          : `<span class="warn">History not confirmed ${day(b.cutoff)} to ${day(b.now)}</span>`) : '',
  ].filter(Boolean).join(' · ');
  $('show-held')?.addEventListener('click', () => { S.f.states.add('held'); syncChips(); search(); });
  $('list').innerHTML = r.results.map(card).join('');
  $('more').hidden = !r.next_cursor;
  if (!r.results.length) {
    const active = [];
    if (S.f.unused) active.push(['unused', 'Unused 6 months']);
    if (S.f.ask) active.push(['ask', 'Interview list']);
    if (S.f.pillar) active.push(['pillar', `Pillar: ${S.f.pillar}`]);
    if (S.f.kind) active.push(['kind', `Evidence: ${S.f.kind}`]);
    if (S.author) active.push(['author', 'This author only']);
    if (!S.f.states.has('candidate')) active.push(['states', 'Include candidates']);
    showEmpty(r.total === 0 && $('q').value ? 'Nothing matches' : 'No ideas here yet',
      active.length ? 'These filters narrow the results. Clear one:' : 'Capture an idea or add a source to start.', active);
  } else $('empty').hidden = true;
  const q = r.review_queue;
  $('queue').hidden = !q.count;
  $('queue').innerHTML = q.count ? `<h3>${esc(q.label)} (${q.count})</h3><p class="hint">These have no linked post in the window, but nobody has confirmed the post history, so they might have been used. Confirm coverage in Client setup.</p><ol class="list">${q.results.map((x, i) => card(x, 1000 + i)).join('')}</ol>` : '';
  $('queue').querySelectorAll('.res').forEach((el, i) => el.addEventListener('click', () => openIdea(q.results[i].id)));
}

function showEmpty(title, text, clears = []) {
  $('empty').hidden = false;
  $('empty').innerHTML = `<b>${esc(title)}</b><p>${esc(text)}</p>${clears.map(([k, l]) => `<button type="button" class="btn" data-clear="${k}">${esc(l)}</button>`).join(' ')}`;
}
$('empty').addEventListener('click', (e) => {
  const k = e.target.closest('[data-clear]')?.dataset.clear; if (!k) return;
  if (k === 'unused') S.f.unused = false; else if (k === 'ask') S.f.ask = false; else if (k === 'pillar') S.f.pillar = '';
  else if (k === 'kind') S.f.kind = ''; else if (k === 'states') { S.f.states.add('candidate'); S.f.states.add('ready'); }
  else if (k === 'author') { S.author = ''; $('author').value = ''; }
  syncChips(); search();
});

// ------------------------------------------------------------------ detail
function closeDetail() { $('det').hidden = true; $('split').classList.remove('open'); S.open = null; }

async function openIdea(id) {
  S.open = id;
  const [x, tr] = await Promise.all([api('GET', `${C()}/ideas/${id}`), api('GET', `${C()}/ideas/${id}/trace`)]);
  if (S.open !== id) return;
  const kinds = [...new Set(x.evidence.map((e) => e.source_kind).filter(Boolean))];
  const used = x.posts.filter((p) => p.status === 'published').map((p) => p.published_at).sort().pop();
  const edit = S.ov.role === 'strategist' && !x.shared;
  $('det').hidden = false; $('split').classList.add('open');
  $('det').innerHTML = `
    <div class="acts" style="justify-content:space-between;margin:0"><span class="hint">${esc(S.ov.client.name)}${x.shared ? ' · shared framework' : ''}</span><button type="button" class="btn" id="x">Close</button></div>
    <h2>${esc(x.title)}</h2>
    <dl class="facts">
      <dt>Reader decision</dt><dd>${esc(x.reader_decision || '—')}</dd>
      <dt>Author</dt><dd>${esc(x.author?.name || '—')}</dd>
      <dt>Evidence</dt><dd>${kinds.length ? esc(kinds.map(label).join(', ')) : 'None linked'} (${x.evidence.filter((e) => e.checked_at).length} of ${x.evidence.length} checked)</dd>
      <dt>Last use</dt><dd>${used ? day(used) : 'No linked publication'}${x.posts.some((p) => p.status !== 'published') ? ' · also planned or drafted' : ''}</dd>
      <dt>Status</dt><dd><span class="st ${esc(x.state)}">${esc(label(x.state))}</span>${x.state_reason ? ` ${esc(x.state_reason)}` : ''} · revision ${x.revision}</dd>
    </dl>
    ${x.claim ? `<p><b>Claim.</b> ${esc(x.claim)}</p>` : ''}${x.takeaway ? `<p><b>Takeaway.</b> ${esc(x.takeaway)}</p>` : ''}
    ${x.interview_question || x.evidence_gap ? `<p><b>Open question.</b> ${esc(x.interview_question || x.evidence_gap)}</p>` : ''}
    ${x.notes ? `<p class="hint"><b>Team notes.</b> ${esc(x.notes)}</p>` : ''}
    <div class="acts">
      ${x.shared ? (S.ov.role === 'strategist' ? '<button type="button" class="btn pri" id="adapt">Adapt for this client</button>' : '')
        : `<button type="button" class="btn pri" id="brief">Copy brief</button>
           ${edit ? `<button type="button" class="btn" id="ask" aria-pressed="${x.ask_next_interview}">${x.ask_next_interview ? '✓ On interview list' : 'Ask in next interview'}</button>
           ${x.state !== 'ready' ? '<button type="button" class="btn" data-review="ready">Mark ready</button>' : ''}
           ${x.state !== 'held' ? '<button type="button" class="btn" data-review="hold">Hold</button>' : ''}
           ${x.state !== 'rejected' ? '<button type="button" class="btn" data-review="reject">Reject</button>' : ''}
           ${['held', 'rejected', 'archived', 'ready'].includes(x.state) ? '<button type="button" class="btn" data-review="reopen">Back to candidate</button>' : ''}` : ''}`}
    </div>
    ${!x.shared ? `<div class="row3"><label>Shortlist<select id="sl-pick"><option value="">Add to shortlist…</option></select></label></div>` : ''}
    <div id="out" role="status"></div>
    ${!x.shared && x.readiness_problems.length && x.state !== 'rejected' ? `<div class="prob"><b>Before this can be briefed</b><ul>${x.readiness_problems.map((p) => `<li>${esc(p)}</li>`).join('')}</ul></div>` : ''}
    <h3>Evidence</h3>
    ${tr.rows.map((r) => `<div class="ev">
      <div><span class="st ${r.support === 'supported' ? 'ready' : r.support === 'qualify' ? 'held' : 'rejected'}">${esc(r.support)}</span> <b>${esc(r.claim)}</b></div>
      <div class="hint">${esc(r.source.title)}${r.source.ref ? ` (${esc(r.source.ref)})` : ''} · ${esc(r.speaker)} · ${esc(r.locator || '')} · ${esc(r.passage)} · ${r.may_quote ? 'quotable' : r.may_paraphrase ? 'paraphrase only' : 'no confirmed permission'} · ${r.checked ? `checked by ${esc(r.reviewer)}` : 'not checked'}</div>
      ${r.paraphrase ? `<div>Paraphrase: ${esc(r.paraphrase)}</div>` : ''}${r.excerpt ? `<div>Excerpt: “${esc(r.excerpt)}”</div>` : ''}
      <ul class="ctx">${r.context.map((c) => `<li class="${c.is_evidence ? 'hit' : ''}">${esc(c.label)} · ${esc(c.speaker)}${c.locator ? ` · ${esc(c.locator)}` : ''}: ${c.note ? `<span class="note">${esc(c.note)}</span> ` : ''}${esc(c.text ?? '')}</li>`).join('')}</ul>
      ${edit && !r.checked ? `<button type="button" class="btn" data-check="${esc(r.evidence_id)}">Mark checked</button>` : ''}
      ${edit ? `<button type="button" class="btn" data-unlink="${esc(r.evidence_id)}">Remove</button>` : ''}
    </div>`).join('') || '<p class="hint">No evidence linked.</p>'}
    ${edit ? `<details><summary>Link evidence</summary><form id="f-ev">
      <label>Source<select name="source"><option value="">Choose a source</option></select></label>
      <label>Passage<select name="passage_id" required></select></label>
      <label>Claim this passage supports<input name="claim" required></label>
      <label>Support<select name="support"><option value="supported">Supports</option><option value="qualify">Qualifies or limits</option><option value="conflicting">Conflicts</option><option value="unsupported">Does not support</option></select></label>
      <label>Paraphrase in your own words<textarea name="paraphrase" rows="2"></textarea></label>
      <label>Exact excerpt (only if quoting is allowed)<input name="excerpt"></label>
      <button class="btn pri">Link</button> <span class="msg" role="status"></span></form></details>
      <details><summary>Record a post that used this idea</summary><form id="f-use" class="row3">
        <label>Status<select name="status"><option value="published">Published</option><option value="planned">Planned</option><option value="drafted">Drafted</option></select></label>
        <label>Date<input type="date" name="date"></label><label>Post ID<input name="external_id"></label>
        <button class="btn">Record</button> <span class="msg" role="status"></span></form></details>` : ''}
    <h3>Posts</h3><ul class="plain">${x.posts.map((p) => `<li>${esc(label(p.status))} ${day(p.published_at)} ${esc(p.external_id || '')} ${esc(p.author || '')}</li>`).join('') || '<li class="hint">None linked</li>'}</ul>`;
  wireDetail(x);
}

function wireDetail(x) {
  const out = $('out');
  if ($('sl-pick')) {
    api('GET', `${C()}/shortlists`).then((ls) => {
      $('sl-pick').innerHTML = '<option value="">Add to shortlist…</option>' + ls.map((l) => `<option value="${esc(l.id)}">${esc(l.name)}${l.items.some((i) => i.idea_id === x.id) ? ' ✓' : ''}</option>`).join('')
        + (ls.length ? '' : '<option value="" disabled>Create one under Plans</option>');
    }).catch(() => {});
    $('sl-pick').onchange = async (e) => {
      if (!e.target.value) return;
      try { await api('POST', `${C()}/shortlists/${e.target.value}/items`, { idea_id: x.id }); out.innerHTML = '<p class="msg">Added to the shortlist.</p>'; }
      catch (err) { out.textContent = errText(err); }
      e.target.value = '';
    };
  }
  const reload = async () => { await openIdea(x.id); search(); };
  $('x').onclick = closeDetail;
  $('brief')?.addEventListener('click', async () => {
    try {
      const b = await api('POST', `${C()}/ideas/${x.id}/brief`);
      await navigator.clipboard?.writeText(b.markdown).catch(() => {});
      out.innerHTML = `<p class="msg">Brief copied. It is not marked as used until a published post is recorded.</p><pre class="brief">${esc(b.markdown)}</pre>`;
    } catch (e) { out.innerHTML = `<div class="prob"><b>${esc(e.message)}</b><ul>${(e.data?.details?.problems ?? []).map((p) => `<li>${esc(p)}</li>`).join('')}</ul></div>`; }
  });
  $('adapt')?.addEventListener('click', async () => {
    const r = await api('POST', `${C()}/ideas/${x.id}/adapt`, { author_id: S.author || null });
    await openIdea(r.id); search();
  });
  $('ask')?.addEventListener('click', async () => {
    try { await api('PATCH', `${C()}/ideas/${x.id}`, { ask_next_interview: !x.ask_next_interview, expected_revision: x.revision }); reload(); }
    catch (e) { out.textContent = errText(e); }
  });
  $('det').querySelectorAll('[data-review]').forEach((b) => b.addEventListener('click', async () => {
    const action = b.dataset.review;
    const reason = action === 'ready' || action === 'reopen' ? null : prompt(`Reason to ${action} this idea`);
    if (reason === '' ) return;
    try { await api('POST', `${C()}/ideas/${x.id}/review`, { action, reason, expected_revision: x.revision }); reload(); }
    catch (e) { out.innerHTML = `<div class="prob"><b>${esc(e.message)}</b><ul>${(e.data?.details?.problems ?? []).map((p) => `<li>${esc(p)}</li>`).join('')}</ul></div>`; }
  }));
  $('det').querySelectorAll('[data-check]').forEach((b) => b.addEventListener('click', async () => {
    await api('PATCH', `${C()}/ideas/${x.id}/evidence/${b.dataset.check}`, { verified: true }); reload();
  }));
  $('det').querySelectorAll('[data-unlink]').forEach((b) => b.addEventListener('click', async () => {
    if (!confirm('Remove this evidence link?')) return;
    await api('DELETE', `${C()}/ideas/${x.id}/evidence/${b.dataset.unlink}`); reload();
  }));
  const fe = $('f-ev');
  if (fe) {
    api('GET', `${C()}/sources`).then((list) => {
      fe.source.innerHTML += list.map((s) => `<option value="${esc(s.id)}">${esc(s.title)}${s.external_id ? ` (${esc(s.external_id)})` : ''}</option>`).join('');
    });
    fe.source.onchange = async () => {
      if (!fe.source.value) return;
      const s = await api('GET', `${C()}/sources/${fe.source.value}`);
      fe.passage_id.innerHTML = s.passages.filter((p) => !['off_record', 'internal'].includes(p.allowed_use))
        .map((p) => `<option value="${esc(p.id)}">${esc(p.label)} · ${esc(p.speaker || 'unknown')} · ${esc((p.text || '').slice(0, 80))}</option>`).join('');
    };
    fe.onsubmit = async (e) => {
      e.preventDefault();
      try {
        await api('POST', `${C()}/ideas/${x.id}/evidence`, { passage_id: fe.passage_id.value, claim: fe.claim.value, support: fe.support.value,
          paraphrase: fe.paraphrase.value || null, excerpt: fe.excerpt.value || null });
        reload();
      } catch (err) { flash(fe, errText(err), true); }
    };
  }
  const fu = $('f-use');
  if (fu) fu.onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api('POST', `${C()}/posts`, { status: fu.status.value, external_id: fu.external_id.value || null, author_id: x.author?.id ?? null,
        published_at: fu.date.value ? new Date(`${fu.date.value}T12:00:00Z`).toISOString() : null, idea_ids: [x.id] });
      reload();
    } catch (err) { flash(fu, errText(err), true); }
  };
}

// ------------------------------------------------------------------ capture and setup
$('f-idea').onsubmit = async (e) => {
  e.preventDefault();
  const f = e.target, v = Object.fromEntries(new FormData(f));
  for (const k of Object.keys(v)) if (!v[k]) delete v[k];
  try {
    const r = await api('POST', `${C()}/ideas`, { ...v, author_id: S.author || null });
    f.reset(); flash(f, 'Saved as a candidate.');
    S.f.states.add('candidate'); syncChips(); await search(); openIdea(r.id);
  } catch (err) { flash(f, errText(err), true); }
};
$('f-source').onsubmit = async (e) => {
  e.preventDefault();
  const f = e.target, v = Object.fromEntries(new FormData(f));
  const tri = (s) => (s === '' ? null : s === 'true');
  try {
    const r = await api('POST', `${C()}/sources`, { kind: v.kind, title: v.title, external_id: v.external_id || null, text: v.text,
      default_use: v.default_use, permissions: { may_paraphrase: tri(v.may_paraphrase), may_quote: tri(v.may_quote), may_name_subject: tri(v.may_name_subject) } },
      { 'idempotency-key': `ui-${crypto.randomUUID()}` });
    flash(f, r.status === 'duplicate' ? 'This exact source already exists.' : `Saved ${r.passages?.length ?? 0} passages.`);
    $('src-out').innerHTML = (r.passages ?? []).map((p) => `<li>${esc(p.label)} · ${esc(p.speaker || 'unknown speaker')}${p.locator ? ` · ${esc(p.locator)}` : ''} · ${esc(label(p.allowed_use))}</li>`).join('');
    if (r.status !== 'duplicate') f.reset();
  } catch (err) { flash(f, errText(err), true); }
};

async function renderSetup() {
  const ov = S.ov;
  $('authors').innerHTML = ov.authors.map((a) => `<li><b>${esc(a.name)}</b>${a.speaker_key ? ` · speaker “${esc(a.speaker_key)}”` : ''}${a.brief ? `<div class="hint">Readers: ${esc(a.brief.reader_segments.join(', ') || '—')} · Pillars: ${esc(a.brief.pillars.join(', ') || '—')}</div>` : '<div class="hint">No brief yet: recommendations will need one.</div>'}</li>`).join('') || '<li class="hint">No authors yet.</li>';
  $('coverage').innerHTML = ov.coverage.map((w) => `<li>${esc(w.channel)} ${day(w.starts_at)} to ${day(w.ends_at)} · confirmed by ${esc(w.confirmed_by)}${w.note ? ` · ${esc(w.note)}` : ''}</li>`).join('') || '<li class="hint">No confirmed history: "unused" searches will send everything to review.</li>';
  const posts = await api('GET', `${C()}/posts`);
  $('posts').innerHTML = posts.map((p) => `<li>${esc(label(p.status))} ${day(p.published_at)} · ${esc(p.external_id || 'no ID')} · ${esc(p.author || '')}${p.ideas.length ? ` · ideas: ${p.ideas.map((i) => esc(i.title)).join('; ')}` : ' · <span class="hint">no linked idea</span>'}</li>`).join('') || '<li class="hint">No posts recorded.</li>';
  const ro = ov.role !== 'strategist';
  for (const id of ['f-author', 'f-cov', 'f-post', 'f-idea', 'f-source']) $(id).querySelectorAll('input,select,textarea,button').forEach((el) => { el.disabled = ro; });
}
$('f-author').onsubmit = async (e) => {
  e.preventDefault(); const f = e.target;
  try { await api('POST', `${C()}/authors`, { name: f.name.value, speaker_key: f.speaker_key.value || null }); f.reset(); switchClient(S.client); }
  catch (err) { flash(f, errText(err), true); }
};
$('f-cov').onsubmit = async (e) => {
  e.preventDefault(); const f = e.target;
  try {
    await api('POST', `${C()}/coverage`, { starts_at: new Date(`${f.from.value}T00:00:00Z`).toISOString(), ends_at: new Date(`${f.to.value}T23:59:59Z`).toISOString() });
    S.ov = await api('GET', C()); renderSetup(); flash(f, 'Confirmed.');
  } catch (err) { flash(f, errText(err), true); }
};
$('f-post').onsubmit = async (e) => {
  e.preventDefault(); const f = e.target;
  try {
    await api('POST', `${C()}/posts`, { status: f.status.value, external_id: f.external_id.value || null, url: f.url.value || null, author_id: S.author || null,
      published_at: f.date.value ? new Date(`${f.date.value}T12:00:00Z`).toISOString() : null });
    f.reset(); renderSetup(); flash(f, 'Recorded.');
  } catch (err) { flash(f, errText(err), true); }
};


// ------------------------------------------------------------------ saved searches
async function loadSaved() {
  const list = await api('GET', `${C()}/saved-searches`).catch(() => []);
  S.saved = list;
  $('saved').innerHTML = '<option value="">Saved searches</option>' + list.map((x) => `<option value="${esc(x.id)}">${esc(x.name)}</option>`).join('');
}
$('save-search').onclick = async () => {
  const name = prompt('Name this search');
  if (!name) return;
  const { limit: _l, ...filters } = filterBody();
  try { await api('POST', `${C()}/saved-searches`, { name, author_id: S.author || null, filters }); loadSaved(); }
  catch (e) { alert(errText(e)); }
};
$('saved').onchange = () => {
  const x = S.saved?.find((v) => v.id === $('saved').value);
  if (!x) return;
  const f = x.filters;
  $('q').value = f.query ?? '';
  S.f = { states: new Set(f.states?.length ? f.states : ['ready']), unused: !!f.exclude_published_months, ask: !!f.ask_next_interview,
    shared: !!f.include_shared, pillar: f.pillars?.[0] ?? '', kind: f.evidence_kinds?.[0] ?? '' };
  if (x.author_id && S.ov.authors.some((a) => a.id === x.author_id)) { $('author').value = x.author_id; S.author = x.author_id; }
  syncChips(); search(); $('saved').value = '';
};

// ------------------------------------------------------------------ inbox
async function inboxCount() {
  const r = await api('GET', `${C()}/inbox`).catch(() => null);
  const n = r?.suggestions.length ?? 0;
  $('inbox-n').hidden = !n; $('inbox-n').textContent = n;
  return r;
}
async function renderInbox() {
  const r = await inboxCount();
  if (!r) return;
  $('inbox-mode').textContent = r.provider_mode === 'fixture' ? 'Fixture mode: suggestions come from synthetic test fixtures, not a live model.' : '';
  $('inbox').innerHTML = r.suggestions.map((x) => `<li class="sug">
    <div class="t">${esc(x.title)} <span class="st ${esc(x.state)}">${esc(x.state)}</span></div>
    ${x.claim ? `<div>${esc(x.claim)}</div>` : ''}
    <div class="hint">${x.origin === 'import' ? 'Imported' : `From ${esc(x.source_title || 'a source')}`} · ${x.evidence.length} passage${x.evidence.length === 1 ? '' : 's'}: ${x.evidence.map((e) => `${esc(e.label)} ${esc(e.attribution || 'unknown')} ${esc(e.locator || '')} (${esc(e.support)})`).join(', ') || 'none'}</div>
    ${x.state_reason ? `<div class="prob">${esc(x.state_reason)}</div>` : ''}
    ${x.next_action ? `<div class="hint">Next: ${esc(x.next_action)}</div>` : ''}
    <button type="button" class="btn" data-open="${esc(x.id)}">Open</button></li>`).join('') || '<li class="hint">Nothing waiting.</li>';
  $('jobs').innerHTML = r.jobs.map((j) => `<li>${esc(label(j.kind))} · <span class="st ${j.status === 'failed' ? 'rejected' : j.status === 'succeeded' ? 'ready' : 'candidate'}">${esc(j.status)}</span>
    attempt ${j.attempt}/${j.max_attempts}${j.error ? ` · ${esc(j.error)}` : ''}
    ${j.status === 'failed' && ['transient', 'blocked'].includes(j.error_kind) ? `<button type="button" class="btn" data-retry="${esc(j.id)}">Retry</button>` : ''}</li>`).join('') || '<li class="hint">No recent jobs.</li>';
}
$('inbox').addEventListener('click', (e) => {
  const id = e.target.closest('[data-open]')?.dataset.open;
  if (!id) return;
  document.querySelector('.tabs [data-tab="bank"]').click();
  openIdea(id);
});
$('jobs').addEventListener('click', async (e) => {
  const id = e.target.closest('[data-retry]')?.dataset.retry;
  if (!id) return;
  try { await api('POST', `${C()}/jobs/${id}/retry`); setTimeout(renderInbox, 600); } catch (err) { alert(errText(err)); }
});

// ------------------------------------------------------------------ shortlists and plans
async function renderPlans() {
  const ls = await api('GET', `${C()}/shortlists`);
  $('lists').innerHTML = ls.map((l) => `<div class="ev"><b>${esc(l.name)}</b>
    <ul class="plain">${l.items.map((i) => `<li><span class="st ${esc(i.state)}">${esc(i.state)}</span> ${esc(i.title)}
      <select data-dec="${esc(l.id)}" data-idea="${esc(i.idea_id)}" aria-label="Decision">${['shortlisted', 'accepted', 'held', 'rejected'].map((d) => `<option ${d === i.decision ? 'selected' : ''}>${d}</option>`).join('')}</select>
      ${i.reason ? `<span class="hint">${esc(i.reason)}</span>` : ''}
      <button type="button" class="btn" data-rm="${esc(l.id)}" data-idea="${esc(i.idea_id)}">Remove</button></li>`).join('') || '<li class="hint">Empty.</li>'}</ul>
    ${S.ov.role === 'strategist' ? `<button type="button" class="btn pri" data-export="${esc(l.id)}">Export plan</button>` : ''}</div>`).join('') || '<p class="hint">No shortlists yet.</p>';
}
$('f-list').onsubmit = async (e) => {
  e.preventDefault(); const f = e.target;
  try { await api('POST', `${C()}/shortlists`, { name: f.name.value }); f.reset(); renderPlans(); } catch (err) { flash(f, errText(err), true); }
};
$('lists').addEventListener('change', async (e) => {
  const sel = e.target.closest('[data-dec]'); if (!sel) return;
  const reason = ['held', 'rejected'].includes(sel.value) ? prompt(`Reason to mark this ${sel.value}`) : null;
  try { await api('POST', `${C()}/shortlists/${sel.dataset.dec}/items`, { idea_id: sel.dataset.idea, decision: sel.value, reason }); } catch (err) { alert(errText(err)); }
  renderPlans();
});
$('lists').addEventListener('click', async (e) => {
  const rm = e.target.closest('[data-rm]'), ex = e.target.closest('[data-export]');
  if (rm) { await api('DELETE', `${C()}/shortlists/${rm.dataset.rm}/items/${rm.dataset.idea}`); renderPlans(); }
  if (ex) {
    try {
      const r = await api('POST', `${C()}/shortlists/${ex.dataset.export}/export`);
      await navigator.clipboard?.writeText(r.markdown).catch(() => {});
      $('plan-out').innerHTML = `<p class="msg">${r.briefs} brief${r.briefs === 1 ? '' : 's'} copied.${r.blocked.length ? ` ${r.blocked.length} blocked.` : ''}</p>
        ${r.blocked.length ? `<div class="prob"><b>Left out</b><ul>${r.blocked.map((b) => `<li>${esc(b.title)}: ${esc(b.problems.join(' '))}</li>`).join('')}</ul></div>` : ''}
        <pre class="brief">${esc(r.markdown)}</pre>`;
    } catch (err) { $('plan-out').textContent = errText(err); }
  }
});

// ------------------------------------------------------------------ sources and uploads
const b64 = (file) => new Promise((ok, bad) => { const r = new FileReader(); r.onload = () => ok(String(r.result).split(',')[1] ?? ''); r.onerror = bad; r.readAsDataURL(file); });
async function renderSources() {
  const list = await api('GET', `${C()}/sources`);
  const edit = S.ov.role === 'strategist';
  $('sources').innerHTML = list.map((x) => `<li><b>${esc(x.title)}</b>${x.external_id ? ` (${esc(x.external_id)})` : ''}
    <div class="hint">${esc(label(x.kind))} · ${x.passages} passages · ${x.may_quote ? 'quotable' : x.may_paraphrase ? 'paraphrase only' : 'use not confirmed'}
      · outside AI ${x.may_process_externally === true ? 'allowed' : x.may_process_externally === false ? 'not allowed' : 'unknown'}${x.processing_state === 'needs_ocr' ? ' · <span class="st held">some pages need OCR</span>' : ''}</div>
    ${edit ? `<button type="button" class="btn" data-extract="${esc(x.id)}">Suggest ideas</button> <button type="button" class="btn" data-revoke="${esc(x.id)}">Revoke</button>` : ''}</li>`).join('') || '<li class="hint">No sources yet.</li>';
  for (const id of ['f-upload', 'f-import']) $(id).querySelectorAll('input,select,button').forEach((el) => { el.disabled = !edit; });
}
$('sources').addEventListener('click', async (e) => {
  const ex = e.target.closest('[data-extract]'), rv = e.target.closest('[data-revoke]');
  try {
    if (ex) { const r = await api('POST', `${C()}/sources/${ex.dataset.extract}/extract`); ex.textContent = r.deduplicated ? 'Already requested' : 'Queued'; setTimeout(inboxCount, 800); }
    if (rv) {
      const reason = prompt('Why is this source being revoked? Its text is deleted, linked ideas are held, and running jobs are cancelled. Briefs already copied cannot be recalled.');
      if (!reason) return;
      const r = await api('POST', `${C()}/sources/${rv.dataset.revoke}/revoke`, { reason });
      alert(`Revoked. ${r.held_idea_ids.length} idea(s) held, ${r.cancelled_jobs} job(s) cancelled.`);
      renderSources(); search();
    }
  } catch (err) { alert(errText(err)); }
});
$('f-upload').onsubmit = async (e) => {
  e.preventDefault(); const f = e.target;
  const file = f.file.files[0];
  if (!file) return;
  if (file.size > 25 * 1024 * 1024) { flash(f, 'Files are limited to 25 MB.', true); return; }
  const tri = (s) => (s === '' ? null : s === 'true');
  flash(f, 'Uploading…');
  try {
    const r = await api('POST', `${C()}/sources`, { kind: f.kind.value, title: f.title.value, external_id: f.external_id.value || null,
      default_use: f.default_use.value, extract: f.extract.checked,
      permissions: { may_paraphrase: tri(f.may_paraphrase.value), may_quote: tri(f.may_quote.value), may_process_externally: tri(f.may_process_externally.value) },
      file: { name: file.name, content_base64: await b64(file) } }, { 'idempotency-key': `ui-${crypto.randomUUID()}` });
    flash(f, r.duplicate ? 'This exact file was already uploaded.' : 'Uploaded. Parsing now; suggestions will appear in the Inbox.');
    f.reset(); setTimeout(() => { renderSources(); inboxCount(); }, 1200);
  } catch (err) { flash(f, errText(err), true); }
};

// ------------------------------------------------------------------ CSV imports
async function renderImports() {
  const list = await api('GET', `${C()}/imports`);
  $('batches').innerHTML = list.map((b) => `<li>${esc(b.kind)} · ${esc(b.filename || 'file')} · ${b.created_count} created, ${b.skipped_count} skipped · ${day(b.created_at)} · ${esc(b.by || '')}
    · <span class="st ${b.status === 'reverted' ? 'rejected' : 'ready'}">${esc(b.status)}</span>
    ${b.status === 'committed' && S.ov.role === 'strategist' ? `<button type="button" class="btn" data-revert="${esc(b.id)}">Revert</button>` : ''}</li>`).join('') || '<li class="hint">No imports yet.</li>';
}
document.querySelectorAll('[data-tpl]').forEach((a) => a.addEventListener('click', (e) => { e.preventDefault(); location.href = `${C()}/imports/templates/${a.dataset.tpl}`; }));
$('batches').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-revert]'); if (!b) return;
  if (!confirm('Remove the ideas and posts this import created? Anything edited since is kept.')) return;
  try { const r = await api('POST', `${C()}/imports/${b.dataset.revert}/revert`); alert(`Removed ${r.removed}. Kept ${r.kept?.length ?? 0} edited idea(s).`); renderImports(); }
  catch (err) { alert(errText(err)); }
});
$('f-import').onsubmit = async (e) => {
  e.preventDefault(); const f = e.target;
  const file = f.file.files[0]; if (!file) return;
  const csv = await file.text();
  const body = { kind: f.kind.value, filename: file.name, csv };
  try {
    const p = await api('POST', `${C()}/imports`, body);
    const issues = [...p.file_errors.map((m) => `<li>${esc(m)}</li>`), ...p.errors.map((x) => `<li>Row ${x.row}: ${esc(x.messages.join('; '))}</li>`)];
    $('imp-out').innerHTML = `<p>${p.rows} rows · <b>${p.valid} ready to import</b> · ${p.duplicates} already here${p.already_imported_batch ? ' · this exact file was imported before' : ''}</p>
      ${issues.length ? `<div class="prob"><b>Problems (these rows are skipped)</b><ul>${issues.join('')}</ul></div>` : ''}
      ${p.warnings.length ? `<details><summary>${p.warnings.length} warning(s)</summary><ul>${p.warnings.map((x) => `<li>Row ${x.row}: ${esc(x.messages.join('; '))}</li>`).join('')}</ul></details>` : ''}
      ${p.sample.length ? `<table class="tbl"><tr><th>Row</th><th>${p.kind === 'ideas' ? 'Title' : 'Post'}</th><th>${p.kind === 'ideas' ? 'Evidence' : 'Links'}</th></tr>${p.sample.map((r) => `<tr><td>${r.row}</td><td>${esc(r.title ?? `${r.status} ${r.external_id ?? ''}`)}</td><td>${p.kind === 'ideas' ? (r.evidence_linked ? 'linked, unchecked' : 'none') : r.linked_ideas}</td></tr>`).join('')}</table>` : ''}
      ${p.suggested_links?.length ? `<p class="hint">${p.suggested_links.length} post(s) look related to existing ideas; link them from the idea after import.</p>` : ''}
      ${p.commit_token ? `<button type="button" class="btn pri" id="imp-go">Import ${p.valid} row${p.valid === 1 ? '' : 's'}</button>` : ''}`;
    $('imp-go')?.addEventListener('click', async () => {
      try {
        const c = await api('POST', `${C()}/imports`, { ...body, dry_run: false, commit_token: p.commit_token });
        $('imp-out').innerHTML = `<p class="msg">Imported ${c.created}. ${p.kind === 'ideas' ? 'They are in the Inbox for review.' : ''}</p>`;
        f.reset(); renderImports(); inboxCount();
      } catch (err) { flash(f, errText(err), true); }
    });
  } catch (err) { flash(f, errText(err), true); }
};

const TABS = ['bank', 'inbox', 'plans', 'sources', 'capture', 'imports', 'setup'];
const RENDER = { inbox: renderInbox, plans: renderPlans, sources: renderSources, imports: renderImports };

// ------------------------------------------------------------------ wiring
$('client').onchange = () => switchClient($('client').value);
$('author').onchange = () => { S.author = $('author').value; localStorage.setItem(`ib:author:${S.client}`, S.author); loadFilters(); search(); };
$('q').addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => { S.sel = 0; search(); }, 150); });
document.querySelectorAll('[data-state]').forEach((b) => b.addEventListener('click', () => {
  const s = b.dataset.state; S.f.states.has(s) ? S.f.states.delete(s) : S.f.states.add(s);
  if (!S.f.states.size) S.f.states.add('ready');
  syncChips(); search();
}));
for (const [id, k] of [['f-unused', 'unused'], ['f-ask', 'ask'], ['f-shared', 'shared']]) $(id).addEventListener('click', () => { S.f[k] = !S.f[k]; syncChips(); search(); });
$('f-pillar').onchange = () => { S.f.pillar = $('f-pillar').value; search(); };
$('f-kind').onchange = () => { S.f.kind = $('f-kind').value; search(); };
$('more').onclick = async () => {
  const r = await api('POST', `${C()}/search`, filterBody({ cursor: S.next }));
  S.results.push(...r.results); S.next = r.next_cursor;
  $('list').innerHTML = S.results.map(card).join(''); $('more').hidden = !S.next;
};
$('list').addEventListener('click', (e) => { const r = e.target.closest('.res'); if (r) { S.sel = +r.dataset.i; mark(); openIdea(S.results[S.sel].id); } });
function mark() { document.querySelectorAll('#list .res').forEach((r) => r.setAttribute('aria-selected', String(+r.dataset.i === S.sel))); document.querySelector(`#list .res[data-i="${S.sel}"]`)?.scrollIntoView({ block: 'nearest' }); }
document.querySelectorAll('.tabs button').forEach((b) => b.addEventListener('click', () => {
  document.querySelectorAll('.tabs button').forEach((x) => x.removeAttribute('aria-current')); b.setAttribute('aria-current', 'page');
  for (const t of TABS) $(`tab-${t}`).hidden = t !== b.dataset.tab;
  const r = RENDER[b.dataset.tab]; if (r && S.client) r().catch((e) => console.warn(errText(e)));
}));
document.addEventListener('keydown', (e) => {
  const typing = ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName) && document.activeElement.id !== 'q';
  if (typing) return;
  if (e.key === '/' && document.activeElement.id !== 'q') { e.preventDefault(); $('q').focus(); return; }
  if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && S.results.length) { e.preventDefault(); S.sel = Math.max(0, Math.min(S.results.length - 1, S.sel + (e.key === 'ArrowDown' ? 1 : -1))); mark(); if (S.open) openIdea(S.results[S.sel].id); }
  else if (e.key === 'Enter' && document.activeElement.id === 'q' && S.results[S.sel]) openIdea(S.results[S.sel].id);
  else if (e.key === 'Escape') { if (S.open) closeDetail(); else if ($('q').value) { $('q').value = ''; search(); } }
});

boot().catch((e) => showEmpty('Could not start', errText(e)));
}
