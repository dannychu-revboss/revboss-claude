"""Validate idea cards against RUBRIC.md before loading them into the app's database.

Usage: python3 validate_cards.py cards1.json [cards2.json ...]
Prints one line per problem; exit code 1 if any card fails.
"""
import json, re, sys

ASSETS = {"Text", "Image", "Photo", "Quote card", "Infographic", "Carousel", "Video", "Poll", "Article"}
PILLARS = {"Playbook", "Proof", "Stance", "Human", "Product Marketing", "FOMO", "Influencers", "Thought Leadership"}
STATUS = {"new", "proposed", "on-board", "picked", "drafted", "posted", "killed"}
FLAGS = {"named_client", "third_party", "numbers_check", "confidential", "client_said_no"}
DIMS = ("originality", "icp", "completeness")

def problems(c):
    p = []
    req = ["id", "client", "voice", "title", "angle", "channels", "pillar", "asset", "sources", "quotes", "scores", "status"]
    p += [f"missing {k}" for k in req if not c.get(k)]
    if not re.fullmatch(r"[a-z0-9-]+-\d{4}", c.get("id", "")): p.append("bad id")
    if len(c.get("title", "")) > 140: p.append("title over 140 chars")
    if c.get("pillar") not in PILLARS: p.append(f"pillar {c.get('pillar')!r}")
    a = c.get("asset") or {}
    if a.get("type") not in ASSETS: p.append(f"asset {a.get('type')!r}")
    if a.get("alt") and a["alt"] not in ASSETS: p.append(f"asset alt {a['alt']!r}")
    if not set(c.get("channels", [])) <= {"linkedin", "newsletter"}: p.append("channels")
    if c.get("status") not in STATUS: p.append("status")
    flags = (c.get("sensitivity") or {}).get("flags", [])
    if not set(flags) <= FLAGS: p.append(f"flags {flags}")
    sc = c.get("scores") or {}
    for d in DIMS:
        s = (sc.get(d) or {}).get("score")
        if s not in (1, 2, 3, 4, 5): p.append(f"{d} score {s!r}"); continue
        if not (sc[d].get("why") or "").strip(): p.append(f"{d} no why")
        open_q = [q for q in c.get("questions", []) if q.get("dim") == d and q.get("status") != "answered"]
        if s < 4 and not open_q: p.append(f"{d}={s} but no question")
        if len(open_q) > 3: p.append(f"{d} has {len(open_q)} questions")
    if flags and (sc.get("completeness") or {}).get("score") == 5: p.append("flagged card at completeness 5")
    for s in c.get("sources", []):
        if not str(s.get("url", "")).startswith("https://"): p.append(f"source url {s.get('file')}")
    for l in c.get("links", []):
        if not str(l.get("url", "")).startswith("https://"): p.append(f"link url {l.get('label')}")
    for q in c.get("quotes", []):
        if not q.get("text") or not q.get("speaker"): p.append("quote missing text/speaker")
    t = c.get("timing") or {}
    if t.get("kind") == "timely" and not re.fullmatch(r"\d{4}-\d{2}-\d{2}", str(t.get("use_by", ""))): p.append("timely without use_by")
    return p

bad = 0; seen = set()
for path in sys.argv[1:]:
    for c in json.load(open(path)):
        cid = c.get("id", "?")
        if cid in seen: print(f"{cid}: duplicate id"); bad += 1
        seen.add(cid)
        for pr in problems(c): print(f"{cid}: {pr}"); bad += 1
print(f"{len(seen)} cards, {bad} problems")
sys.exit(1 if bad else 0)
