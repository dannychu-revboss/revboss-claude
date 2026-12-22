"""Dry run: turn exported artifact cards into the new Idea Bank's ideas CSV, without loading anything.

Usage: python3 cards_to_import_csv.py cards.json [--out ideas.csv]

Reads a JSON array of cards (the format RUBRIC.md defines and validate_cards.py checks) and
writes a CSV in the ideas import template's columns, plus a report of what maps, what is
dropped and why. It never contacts the app or the artifact. The CSV is then previewed in the
app's Imports screen (or POST /imports with dry_run: true), and only committed after a person
approves the preview.

What is deliberately not carried over:
- quotes and facts: verbatim client text needs a source with confirmed rights. Upload the
  source file, then link evidence in the app; the CSV import never creates passages.
- status: imports arrive as candidates; "picked"/"drafted" cannot approve an idea. Killed
  cards are skipped.
- sensitivity flags become a note so a reviewer sees them; they do not grant or deny rights.
- drive links stay out of the CSV (sources are linked when the file is uploaded).
Keep the input and output out of git: they contain client content.
"""
import csv, io, json, sys

COLUMNS = ["external_id", "title", "claim", "angle", "pillar", "format", "author", "interview_question",
           "evidence_gap", "notes", "originality", "icp_fit", "completeness"]


def score(card, dim):
    o = card.get("override") or {}
    if isinstance(o.get(dim), int):
        return o[dim]
    s = (card.get("scores") or {}).get(dim) or {}
    return s.get("score") if isinstance(s.get("score"), int) else ""


def convert(cards):
    rows, report = [], {"cards": len(cards), "rows": 0, "skipped": [], "quotes_not_carried": 0,
                        "facts_not_carried": 0, "flagged": [], "authors": set()}
    for c in cards:
        cid = c.get("id") or ""
        if not cid or not c.get("title"):
            report["skipped"].append((cid or "?", "missing id or title")); continue
        if c.get("status") == "killed":
            report["skipped"].append((cid, f"killed: {c.get('kill_reason') or 'no reason given'}")); continue
        open_qs = [q for q in c.get("questions") or [] if q.get("status") != "answered" and q.get("q")]
        flags = (c.get("sensitivity") or {}).get("flags") or []
        notes = []
        if flags:
            notes.append("Sensitivity: " + ", ".join(flags) + (f" ({c['sensitivity'].get('note')})" if c["sensitivity"].get("note") else ""))
            report["flagged"].append((cid, flags))
        if c.get("team_notes"):
            notes.append(c["team_notes"])
        if c.get("status") in ("picked", "drafted", "posted"):
            notes.append(f"Artifact status was {c['status']}; record the post in the app if it was published.")
        quotes, facts = len(c.get("quotes") or []), len(c.get("facts") or [])
        report["quotes_not_carried"] += quotes
        report["facts_not_carried"] += facts
        gap = []
        if quotes or facts:
            gap.append(f"{quotes} quote(s) and {facts} fact(s) in the old card need a source with confirmed rights before they can be evidence.")
        gap += [f"{q.get('dim')}: {q.get('why')}" for q in open_qs[1:] if q.get("why")]
        voice = c.get("voice") or ""
        report["authors"].add(voice)
        rows.append({
            "external_id": cid,
            "title": c["title"][:300],
            "claim": c.get("angle", "").split(". ")[0][:1000],
            "angle": c.get("angle", "")[:2000],
            "pillar": c.get("pillar", "")[:100],
            "format": (c.get("asset") or {}).get("type", ""),
            "author": voice,
            "interview_question": open_qs[0]["q"] if open_qs else "",
            "evidence_gap": " ".join(gap)[:2000],
            "notes": " ".join(notes)[:4000],
            "originality": score(c, "originality"),
            "icp_fit": score(c, "icp"),
            "completeness": score(c, "completeness"),
        })
    report["rows"] = len(rows)
    report["authors"] = sorted(a for a in report["authors"] if a)
    return rows, report


def to_csv(rows):
    buf = io.StringIO()
    w = csv.DictWriter(buf, fieldnames=COLUMNS, lineterminator="\r\n")
    w.writeheader()
    w.writerows(rows)
    return buf.getvalue()


def main(argv):
    if not argv or argv[0].startswith("-"):
        print(__doc__); return 2
    out = argv[argv.index("--out") + 1] if "--out" in argv else None
    cards = json.load(open(argv[0]))
    rows, rep = convert(cards)
    text = to_csv(rows)
    if out:
        open(out, "w", newline="").write(text)
    print(f"{rep['cards']} cards -> {rep['rows']} rows" + (f" written to {out}" if out else " (no --out: nothing written)"))
    for cid, why in rep["skipped"]:
        print(f"  skipped {cid}: {why}")
    print(f"  authors to match in the app: {', '.join(rep['authors']) or 'none'} (create them first, or the preview reports unknown authors)")
    print(f"  not carried: {rep['quotes_not_carried']} quotes, {rep['facts_not_carried']} facts (need sources with confirmed rights)")
    for cid, flags in rep["flagged"]:
        print(f"  flagged {cid}: {', '.join(flags)} (kept as a note for review)")
    print("Dry run only. Preview the CSV in the app's Imports screen; nothing loads until someone approves the preview.")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
