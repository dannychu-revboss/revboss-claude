#!/usr/bin/env node
// Renders approvals/data/<client>.json into approvals/out/<client>/index.html:
// the RevBoss-branded page a client opens from a text or email to see which
// Demandbird posts need their OK, and when. Dependency-free.
//
//   node approvals/generate.mjs justfund
//
// Media files listed in the data (media/<file>) are copied from
// approvals/data/<client>/media/ next to the page, so publish the whole
// approvals/out/<client>/ folder.

import { readFileSync, writeFileSync, mkdirSync, copyFileSync, existsSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const slug = process.argv[2];
if (!slug) { console.error('usage: node approvals/generate.mjs <client>'); process.exit(1); }

const config = JSON.parse(readFileSync(join(here, 'config.json'), 'utf8'));
const client = config.clients[slug];
if (!client) { console.error(`no client "${slug}" in approvals/config.json`); process.exit(1); }
const data = JSON.parse(readFileSync(join(here, 'data', `${slug}.json`), 'utf8'));
const contact = config.contact;
const lead = config.approveLeadBusinessDays ?? 2;

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---- dates: work on the calendar date as written in the post's own offset ----
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const ymd = (s) => { const [y, m, d] = s.slice(0, 10).split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)); };
const fmtDay = (d) => `${DOW[d.getUTCDay()]}, ${MON[d.getUTCMonth()]} ${d.getUTCDate()}`;
const fmtShort = (d) => `${MON[d.getUTCMonth()]} ${d.getUTCDate()}`;
const addDays = (d, n) => new Date(d.getTime() + n * 864e5);
const minusBusinessDays = (d, n) => { let x = d; while (n > 0) { x = addDays(x, -1); if (x.getUTCDay() % 6) n--; } return x; };
const fmtTime = (iso) => {
  const m = iso.match(/T(\d\d):(\d\d)/); if (!m) return '';
  let h = +m[1]; const ap = h < 12 ? 'AM' : 'PM'; h = h % 12 || 12;
  return `${h}:${m[2]} ${ap}`;
};

const today = ymd(data.generatedAt);
const posts = data.posts.map((p, i) => {
  const live = p.scheduledAt ? ymd(p.scheduledAt) : null;
  const due = live ? minusBusinessDays(live, lead) : null;
  const firstLine = p.content.split('\n').find((l) => l.trim()) ?? '';
  return { ...p, n: i + 1, live, due, firstLine,
    overdue: due && due <= today,
    hook: firstLine.length > 90 ? firstLine.slice(0, 88).trimEnd() + '…' : firstLine };
}).sort((a, b) => (a.live ?? 9e15) - (b.live ?? 9e15));
posts.forEach((p, i) => { p.n = i + 1; });

const dated = posts.filter((p) => p.live);
const undated = posts.filter((p) => !p.live);
const next = dated[0];

// ---- timeline (the picture): today -> last go-live, at least 3 weeks ----
function timeline() {
  if (!dated.length) return '';
  const end = new Date(Math.max(addDays(today, 21), addDays(dated.at(-1).live, 3)));
  const span = end - today;
  const pct = (d) => Math.max(0, Math.min(100, ((d - today) / span) * 100)).toFixed(2);
  const ticks = [];
  for (let d = today; d <= end; d = addDays(d, 7)) ticks.push(`<span style="left:${pct(d)}%">${fmtShort(d)}</span>`);
  const rows = dated.map((p) => `
    <li class="tl-row${p.overdue ? ' hot' : ''}">
      <a class="tl-name" href="#post-${p.id}"><b>${p.n}</b><span>${esc(p.hook)}</span></a>
      <div class="tl-track">
        <i class="tl-win" style="left:${pct(p.due)}%;width:${(pct(p.live) - pct(p.due)).toFixed(2)}%"></i>
        <i class="tl-due" style="left:${pct(p.due)}%" title="Reply by ${fmtDay(p.due)}"></i>
        <i class="tl-live" style="left:${pct(p.live)}%" title="Goes live ${fmtDay(p.live)}"></i>
        <em style="left:${pct(p.live)}%">${fmtShort(p.live)}</em>
      </div>
    </li>`).join('');
  return `
  <div class="tl" aria-label="When each post needs your reply and goes live">
    <div class="tl-axis"><span class="today" style="left:0">Today</span>${ticks.slice(1).join('')}</div>
    <ol>${rows}</ol>
    <p class="tl-key"><span><i class="k-due"></i>Reply by</span><span><i class="k-live"></i>Goes live</span></p>
  </div>`;
}

// ---- one post, shown the way it will look on LinkedIn ----
const body = (text) => esc(text).replace(/(^|\s)(#[\w]+)/g, '$1<span class="tag">$2</span>');
const initials = (data.author ?? client.name).split(/\s+/).map((w) => w[0]).slice(0, 2).join('');
function card(p) {
  const status = p.reviewStatus === 'changes_requested'
    ? `<p class="flag">You asked for changes on this one. ${esc(p.teamNote || 'This is the updated version.')}</p>`
    : p.teamNote ? `<p class="flag soft">${esc(p.teamNote)}</p>` : '';
  const when = p.live
    ? `<dl class="when">
        <div class="${p.overdue ? 'hot' : ''}"><dt>Reply by</dt><dd>${p.overdue ? 'Today, please' : fmtDay(p.due)}</dd></div>
        <div><dt>Goes live</dt><dd>${fmtDay(p.live)}${p.scheduledAt ? `, ${fmtTime(p.scheduledAt)} ${esc(data.tz ?? '')}` : ''}</dd></div>
       </dl>`
    : `<dl class="when"><div><dt>Goes live</dt><dd>Date not set yet. We'll schedule it once you approve.</dd></div></dl>`;
  const media = (p.media ?? []).map((m) => /\.(mp4|webm)$/i.test(m.file)
    ? `<video src="${esc(m.file)}" controls playsinline preload="metadata"></video>`
    : `<img src="${esc(m.file)}" alt="${esc(m.alt || 'Image that goes with this post')}" loading="lazy">`).join('');
  const long = p.content.length > 420;
  return `
  <article class="post" id="post-${p.id}" data-id="${p.id}" data-hook="${esc(p.hook)}">
    <header class="post-head">
      <span class="num">${p.n}</span>
      <div>
        <h2>${esc(p.hook)}</h2>
        <p class="meta">${esc((p.platforms ?? ['linkedin']).map((x) => x[0].toUpperCase() + x.slice(1)).join(' + '))} post · ref #${p.id}</p>
      </div>
    </header>
    ${status}
    ${when}
    <div class="li">
      <div class="li-head"><span class="av">${esc(initials)}</span><div><b>${esc(data.author ?? client.name)}</b><small>Preview · how it will look</small></div></div>
      <div class="li-body${long ? ' clamp' : ''}">${body(p.content)}</div>
      ${long ? '<button class="more" type="button">See the whole post</button>' : ''}
      ${media}
    </div>
    <div class="acts">
      <button class="ok" type="button" data-act="approve">Approve</button>
      <button class="chg" type="button" data-act="changes">Request changes</button>
    </div>
    <p class="sent" hidden></p>
  </article>`;
}

const logo = `data:image/png;base64,${readFileSync(join(here, 'assets', 'revboss-logo.png')).toString('base64')}`;
const logoDark = `data:image/png;base64,${readFileSync(join(here, 'assets', 'revboss-logo-white.png')).toString('base64')}`;

const headline = posts.length === 0
  ? `${esc(client.greetName)}, you're all caught up`
  : `${esc(client.greetName)}, ${posts.length === 1 ? 'one post needs' : `${posts.length} posts need`} your OK`;
const sub = posts.length === 0
  ? `Nothing is waiting on you right now. We'll send a new link when the next posts are ready.`
  : next
    ? `The first one goes live ${fmtDay(next.live)}. Read each post below, then tap Approve or Request changes. Your reply goes straight to ${esc(contact.name)}.`
    : `Read each post below, then tap Approve or Request changes. Your reply goes straight to ${esc(contact.name)}.`;

const reach = [contact.sms && `text ${esc(contact.sms)}`, contact.email && `email ${esc(contact.email)}`].filter(Boolean).join(' or ');

const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(client.name)} content approvals</title>
<meta name="claude:search" content="A content approval page for upcoming LinkedIn posts. Each post shows a preview of how it will look, the date a reply is needed and the date it goes live, with buttons to approve it or request changes by text or email. A timeline at the top shows every post's reply-by and go-live dates. Similar to a client review portal or approval queue.">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Figtree:wght@400;500;600;700;800&display=swap" rel="stylesheet">
<style>
:root{color-scheme:light dark;
 --bg:light-dark(#ffffff,#1a1917);--ink:light-dark(#33312e,#f3eee7);--mute:light-dark(#6b7280,#a8a29a);
 --cream:light-dark(#fff4e5,#2a2621);--line:light-dark(#efe0cc,#3d362e);--or:#ff920a;--or-ink:light-dark(#b85f00,#ffb04d);
 --navy:light-dark(#0b2267,#9db2f2);--card:light-dark(#ffffff,#22201d);--tag:light-dark(#0a66c2,#70b5f9);--hot:light-dark(#c2410c,#ff9a5c)}
:root[data-theme=light]{color-scheme:light}:root[data-theme=dark]{color-scheme:dark}
*{box-sizing:border-box;min-width:0}
html{scroll-padding-top:24px}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.55 Figtree,"Proxima Nova",Arial,sans-serif;overflow-x:clip}
.band{padding:clamp(24px,4vw,56px) max(5vw,16px)}
.wrap{max-width:1040px;margin:0 auto}
img{max-width:100%;display:block}
button{font:inherit;cursor:pointer}
:focus-visible{outline:3px solid var(--or);outline-offset:2px}

.top{background:var(--cream);border-bottom:1px solid var(--line)}
.bar{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap;margin-bottom:clamp(20px,3vw,36px)}
.bar img{height:32px;width:auto}
.logo-d{display:none}
@media(prefers-color-scheme:dark){:root:not([data-theme=light]) .logo-l{display:none}:root:not([data-theme=light]) .logo-d{display:block}}
:root[data-theme=dark] .logo-l{display:none}:root[data-theme=dark] .logo-d{display:block}
.bar p{margin:0;color:var(--mute);font-size:14px}
h1{font-size:clamp(32px,5.4vw,50px);line-height:1.05;font-weight:800;margin:0 0 12px;color:var(--ink);letter-spacing:-.01em}
.lede{font-size:clamp(16px,1.9vw,19px);max-width:60ch;margin:0 0 clamp(20px,3vw,32px)}

.tl{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:18px clamp(14px,2.4vw,24px) 14px}
.tl ol{list-style:none;margin:0;padding:0}
.tl-axis,.tl-row{display:grid;grid-template-columns:minmax(0,38%) minmax(0,1fr);gap:14px;align-items:center}
.tl-axis{position:relative;height:22px;font-size:13px;color:var(--mute);margin-bottom:6px}
.tl-axis::before{content:"";grid-column:1}
.tl-axis span{position:absolute;transform:translateX(-50%);white-space:nowrap}
.tl-axis{grid-template-columns:none;margin-left:calc(38% + 14px)}
.tl-axis .today{transform:none;color:var(--or-ink);font-weight:700}
.tl-row{padding:7px 0;border-top:1px solid var(--line)}
.tl-name{display:flex;gap:10px;align-items:center;color:var(--ink);text-decoration:none;font-size:14px;line-height:1.3}
.tl-name span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tl-name:hover span{text-decoration:underline}
.tl-name b,.num{flex:none;display:grid;place-items:center;width:26px;height:26px;border-radius:50%;background:var(--or);color:#fff;font-size:13px;font-weight:800}
.tl-track{position:relative;height:34px;background:linear-gradient(var(--line),var(--line)) 0 50%/100% 2px no-repeat}
.tl-track i{position:absolute;top:50%;transform:translate(-50%,-50%)}
.tl-track .tl-win{transform:translateY(-50%);height:8px;background:var(--or);opacity:.28;border-radius:4px}
.tl-due{width:12px;height:12px;border-radius:50%;border:3px solid var(--or);background:var(--card)}
.tl-live{width:16px;height:16px;border-radius:50%;background:var(--navy)}
.tl-track em{position:absolute;top:-2px;transform:translateX(-50%);font-style:normal;font-size:13px;font-weight:700;color:var(--navy);white-space:nowrap;line-height:1}
.tl-track em{top:auto;bottom:-4px}
.hot .tl-due{border-color:var(--hot)}
.tl-key{display:flex;gap:18px;margin:10px 0 0;font-size:13px;color:var(--mute)}
.tl-key span{display:flex;align-items:center;gap:6px}
.tl-key i{display:inline-block;width:12px;height:12px;border-radius:50%}
.k-due{border:3px solid var(--or)}.k-live{background:var(--navy)}
@media(max-width:560px){.tl-row{grid-template-columns:1fr;gap:4px}.tl-axis{margin-left:0}.tl-name span{white-space:normal}}

.posts{display:grid;gap:clamp(20px,3vw,32px)}
.post{background:var(--card);border:1px solid var(--line);border-radius:18px;padding:clamp(16px,2.6vw,28px);display:grid;gap:16px}
.post-head{display:flex;gap:12px;align-items:flex-start}
.num{width:34px;height:34px;font-size:16px;margin-top:2px}
.post h2{font-size:clamp(19px,2.3vw,23px);line-height:1.25;margin:0;font-weight:700}
.meta{margin:2px 0 0;color:var(--mute);font-size:14px}
.flag{margin:0;padding:10px 14px;border-radius:10px;background:var(--cream);color:var(--ink);font-weight:600;font-size:15px}
.flag.soft{font-weight:500}
.when{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,200px),1fr));gap:10px;margin:0}
.when div{background:var(--cream);border-radius:12px;padding:10px 14px}
.when dt{font-size:13px;color:var(--mute)}
.when dd{margin:0;font-weight:700;font-size:17px}
.when .hot dd{color:var(--hot)}
.li{border:1px solid var(--line);border-radius:12px;padding:14px 16px;background:var(--bg)}
.li-head{display:flex;gap:10px;align-items:center;margin-bottom:10px}
.li-head b{display:block;line-height:1.2}
.li-head small{color:var(--mute);font-size:13px}
.av{flex:none;width:40px;height:40px;border-radius:50%;display:grid;place-items:center;background:var(--navy);color:var(--bg);font-weight:800;font-size:15px}
.li-body{white-space:pre-wrap;overflow-wrap:anywhere;font-size:15.5px;line-height:1.5}
.li-body.clamp{max-height:15.5em;overflow:hidden;-webkit-mask:linear-gradient(#000 70%,transparent)}
.tag{color:var(--tag);font-weight:600}
.more{background:none;border:0;padding:10px 0;color:var(--or-ink);font-weight:700;min-height:44px}
.li img,.li video{margin-top:12px;border-radius:8px;max-height:560px;width:auto;max-width:100%;display:block;background:#000}
.acts{display:flex;gap:10px;flex-wrap:wrap}
.acts button{min-height:48px;padding:0 22px;border-radius:999px;font-weight:700;font-size:16px;flex:1 1 180px}
.ok{background:var(--or);color:#fff;border:2px solid var(--or)}
.ok:hover{background:#e98100}
.chg{background:transparent;color:var(--ink);border:2px solid var(--ink)}
.sent{margin:0;font-size:14px;color:var(--mute)}

.how{background:var(--cream);border-top:1px solid var(--line)}
.how h2{font-size:22px;margin:0 0 14px}
.steps{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,220px),1fr));gap:14px;margin:0;padding:0;list-style:none;counter-reset:s}
.steps li{background:var(--card);border-radius:14px;padding:14px 16px;counter-increment:s}
.steps li::before{content:counter(s);display:grid;place-items:center;width:26px;height:26px;border-radius:50%;background:var(--or);color:#fff;font-weight:800;font-size:13px;margin-bottom:8px}
.foot{color:var(--mute);font-size:14px;margin:18px 0 0}
.empty{padding:40px 0;text-align:center;color:var(--mute)}

dialog{border:0;border-radius:18px;padding:0;width:min(520px,calc(100vw - 24px));background:var(--card);color:var(--ink);box-shadow:0 20px 60px rgba(0,0,0,.35)}
dialog::backdrop{background:rgba(20,18,16,.55)}
.dlg{padding:22px;display:grid;gap:14px}
.dlg h3{margin:0;font-size:21px;line-height:1.25}
.dlg label{font-weight:600;font-size:15px}
.dlg textarea{width:100%;min-height:110px;font:16px/1.45 inherit;font-family:inherit;padding:10px 12px;border-radius:10px;border:1.5px solid var(--line);background:var(--bg);color:var(--ink)}
.msg{background:var(--cream);border-radius:10px;padding:10px 12px;font-size:14px;white-space:pre-wrap;overflow-wrap:anywhere;margin:0}
.send{display:grid;gap:8px}
.send a,.send button{display:flex;align-items:center;justify-content:center;min-height:48px;border-radius:999px;font-weight:700;text-decoration:none;font-size:16px}
.send .p{background:var(--or);color:#fff;border:0}
.send .s{background:transparent;color:var(--ink);border:2px solid var(--line)}
.addr{margin:0;font-size:14px;color:var(--mute)}
.x{justify-self:end;background:none;border:0;color:var(--mute);min-height:44px;padding:0 6px;font-weight:600}
@media(prefers-reduced-motion:no-preference){.acts button,.send a{transition:background .15s}}
</style>
</head>
<body>
<header class="top band">
  <div class="wrap">
    <div class="bar">
      <img class="logo-l" src="${logo}" alt="RevBoss">
      <img class="logo-d" src="${logoDark}" alt="RevBoss">
      <p>${esc(client.name)} · updated ${fmtDay(today)}</p>
    </div>
    <h1>${headline}</h1>
    <p class="lede">${sub}</p>
    ${timeline()}
  </div>
</header>

<main class="band">
  <div class="wrap posts">
    ${posts.length ? posts.map(card).join('') : '<p class="empty">No posts are waiting on you.</p>'}
  </div>
</main>

<section class="how band">
  <div class="wrap">
    <h2>How approvals work</h2>
    <ol class="steps">
      <li>Read the preview. It's the exact copy and image that will post.</li>
      <li>Tap Approve, or Request changes and say what to change.</li>
      <li>Send the text or email that opens. ${esc(contact.name)} updates the post and confirms with you.</li>
    </ol>
    <p class="foot">Can't use the buttons? Just ${reach} with the post's ref number. ${undated.length ? `Posts without a date get scheduled once you approve.` : ''} Need a reply ${lead} business days before a post goes live.</p>
  </div>
</section>

<dialog id="dlg">
  <form class="dlg" method="dialog" id="dlg-form">
    <h3 id="dlg-title"></h3>
    <div id="dlg-note" hidden>
      <label for="dlg-text">What should change?</label>
      <textarea id="dlg-text" placeholder="For example: soften the second paragraph, and drop the last hashtag."></textarea>
    </div>
    <p class="msg" id="dlg-msg"></p>
    <div class="send" id="dlg-send"></div>
    <p class="addr" id="dlg-addr"></p>
    <button class="x" value="close">Close</button>
  </form>
</dialog>

<script>
{
const C = ${JSON.stringify({ name: contact.name, email: contact.email, sms: contact.sms, client: client.name }).replace(/</g, '\\u003c')};
const dlg = document.getElementById('dlg');
const $ = (id) => document.getElementById(id);
let cur = null;

const KEY = 'rb-approvals-' + C.client;
const load = () => { try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch { return {}; } };
const save = (o) => { try { localStorage.setItem(KEY, JSON.stringify(o)); } catch {} };

function message() {
  const note = $('dlg-text').value.trim();
  return cur.act === 'approve'
    ? 'APPROVED: ' + C.client + ' post #' + cur.id + '\\n"' + cur.hook + '"'
    : 'CHANGES: ' + C.client + ' post #' + cur.id + '\\n"' + cur.hook + '"\\n\\n' + (note || '(say what to change)');
}
function draw() {
  const m = message();
  $('dlg-msg').textContent = m;
  const subj = (cur.act === 'approve' ? 'Approved' : 'Changes') + ': ' + C.client + ' post #' + cur.id;
  const send = $('dlg-send');
  send.replaceChildren();
  const add = (cls, text, href) => {
    const a = document.createElement('a'); a.className = cls; a.textContent = text; a.href = href;
    a.addEventListener('click', () => mark(cur)); send.append(a);
  };
  if (C.sms) add('p', 'Text ' + C.name, 'sms:' + C.sms + '?&body=' + encodeURIComponent(m));
  if (C.email) add(C.sms ? 's' : 'p', 'Email ' + C.name, 'mailto:' + C.email + '?subject=' + encodeURIComponent(subj) + '&body=' + encodeURIComponent(m));
  const cp = document.createElement('button'); cp.type = 'button'; cp.className = 's'; cp.textContent = 'Copy message';
  cp.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(m); cp.textContent = 'Copied. Paste it into a text or email.'; mark(cur); }
    catch { cp.textContent = 'Copy blocked here. Select the message above.'; }
  });
  send.append(cp);
  $('dlg-addr').textContent = 'Goes to ' + C.name + (C.sms ? ' · ' + C.sms : '') + (C.email ? ' · ' + C.email : '');
}
function mark(c) {
  const s = load(); s[c.id] = { act: c.act, at: new Date().toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) }; save(s);
  show(c.id);
}
function show(id) {
  const s = load()[id]; if (!s) return;
  const el = document.querySelector('.post[data-id="' + id + '"] .sent');
  if (!el) return;
  el.hidden = false;
  el.textContent = (s.act === 'approve' ? 'You started an approval' : 'You started a change request') + ' on ' + s.at + '. ' + C.name + ' will confirm once it is in.';
}
document.querySelectorAll('.post').forEach((post) => {
  show(post.dataset.id);
  post.querySelector('.more')?.addEventListener('click', (e) => {
    post.querySelector('.li-body').classList.remove('clamp'); e.currentTarget.remove();
  });
  post.querySelectorAll('.acts button').forEach((b) => b.addEventListener('click', () => {
    cur = { id: post.dataset.id, hook: post.dataset.hook, act: b.dataset.act };
    $('dlg-title').textContent = cur.act === 'approve' ? 'Approve post ' + cur.id + '?' : 'What should change on post ' + cur.id + '?';
    $('dlg-note').hidden = cur.act === 'approve';
    $('dlg-text').value = '';
    draw();
    if (dlg.showModal) dlg.showModal(); else dlg.setAttribute('open', '');
    if (cur.act !== 'approve') $('dlg-text').focus();
  }));
});
$('dlg-text').addEventListener('input', draw);
}
</script>
</body>
</html>
`;

const out = join(here, 'out', slug);
rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, 'media'), { recursive: true });
for (const p of posts) for (const m of p.media ?? []) {
  const src = join(here, 'data', slug, m.file);
  if (!existsSync(src)) { console.error(`missing media ${src}`); process.exit(1); }
  copyFileSync(src, join(out, m.file));
}
writeFileSync(join(out, 'index.html'), html);
console.log(`wrote ${join(out, 'index.html')} (${posts.length} posts)`);
