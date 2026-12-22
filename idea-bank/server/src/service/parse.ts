// File intake: check type by signature as well as name, cap size and pages, and turn the file
// into passages that keep speaker turns, timestamps, page and paragraph numbers. No macros,
// scripts or embedded instructions are ever executed; text is only read.
import { invalid } from './errors.ts';
import { splitPasted, type PassageIn } from './core.ts';

export const MAX_BYTES = 25 * 1024 * 1024;
export const MAX_PAGES = 250;
const MAX_PASSAGE_CHARS = 3200;   // about 800 tokens
export const FILE_TYPES = ['txt', 'md', 'vtt', 'srt', 'docx', 'pdf'] as const;
export type FileType = typeof FILE_TYPES[number];

export type Parsed = { passages: PassageIn[]; pages?: number; needs_ocr_pages: number[] };

export function detectType(filename: string, bytes: Buffer): FileType {
  const ext = (/\.([a-z0-9]+)$/i.exec(filename)?.[1] ?? '').toLowerCase();
  if (!FILE_TYPES.includes(ext as FileType)) throw invalid('Upload a TXT, MD, VTT, SRT, DOCX or text-based PDF file');
  if (bytes.length === 0) throw invalid('The file is empty');
  if (bytes.length > MAX_BYTES) throw invalid('Files are limited to 25 MB. Split the file or paste the relevant part.');
  const head = bytes.subarray(0, 8);
  if (ext === 'pdf' && head.toString('latin1', 0, 5) !== '%PDF-') throw invalid('This file is not a PDF');
  if (ext === 'docx' && !(head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04)) throw invalid('This file is not a DOCX document');
  if (['txt', 'md', 'vtt', 'srt'].includes(ext)) {
    if (bytes.includes(0)) throw invalid('This file has binary content. Upload plain text.');
    try { new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { throw invalid('Text files must be UTF-8'); }
  }
  return ext as FileType;
}

export async function parseFile(type: FileType, bytes: Buffer, use: string): Promise<Parsed> {
  switch (type) {
    case 'txt': case 'md':
      return { passages: chunk(splitPasted(text(bytes), use)), needs_ocr_pages: [] };
    case 'vtt': case 'srt':
      return { passages: chunk(cues(text(bytes), use)), needs_ocr_pages: [] };
    case 'docx': return docx(bytes, use);
    case 'pdf': return pdf(bytes, use);
  }
}

const text = (b: Buffer) => new TextDecoder('utf-8').decode(b).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
const speakerKey = (s: string) => s.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || null;
const hms = (t: string) => {
  const m = /(?:(\d{1,2}):)?(\d{1,2}):(\d{2})/.exec(t);
  return m ? `${(m[1] ?? '0').padStart(2, '0')}:${m[2].padStart(2, '0')}:${m[3]}` : null;
};

// WebVTT and SRT cues. Consecutive cues from the same speaker become one turn.
function cues(src: string, use: string): PassageIn[] {
  const out: PassageIn[] = [];
  for (const block of src.split(/\n\s*\n/)) {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    const ti = lines.findIndex((l) => l.includes('-->'));
    if (ti < 0) continue;
    const locator = hms(lines[ti].split('-->')[0]);
    let body = lines.slice(ti + 1).join(' ').trim();
    if (!body) continue;
    let speaker: string | null = null;
    const v = /^<v(?:\.[^ >]*)?\s+([^>]+)>/.exec(body);
    if (v) { speaker = speakerKey(v[1]); body = body.slice(v[0].length); }
    else {
      const s = /^([A-Za-z][A-Za-z0-9 ._-]{0,39}):\s+/.exec(body);
      if (s) { speaker = speakerKey(s[1]); body = body.slice(s[0].length); }
    }
    body = body.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    if (!body) continue;
    const last = out[out.length - 1];
    if (last && last.speaker === speaker && speaker !== null && last.text.length + body.length < MAX_PASSAGE_CHARS) {
      last.text += ' ' + body;
    } else {
      out.push({ label: `p${out.length + 1}`, speaker, locator, allowed_use: use, text: body });
    }
  }
  return out;
}

async function docx(bytes: Buffer, use: string): Promise<Parsed> {
  const mammoth = (await import('mammoth')).default;
  let value: string;
  try { ({ value } = await mammoth.extractRawText({ buffer: bytes })); } catch { throw invalid('This DOCX file could not be read'); }
  const paras = splitPasted(value.replace(/\r\n?/g, '\n'), use).map((p, i) => ({ ...p, locator: p.locator ?? `¶${i + 1}` }));
  return { passages: chunk(paras), needs_ocr_pages: [] };
}

async function pdf(bytes: Buffer, use: string): Promise<Parsed> {
  const { getDocumentProxy, extractText } = await import('unpdf');
  let pages: string[], total: number;
  try {
    const doc = await getDocumentProxy(new Uint8Array(bytes));
    if (doc.numPages > MAX_PAGES) throw invalid(`PDFs are limited to ${MAX_PAGES} pages. Split the file.`);
    const r = await extractText(doc, { mergePages: false });
    pages = r.text as string[];
    total = r.totalPages;
  } catch (e) {
    if ((e as { status?: number }).status === 422) throw e;
    throw invalid('This PDF could not be read. It may be damaged or password protected.');
  }
  const out: PassageIn[] = [];
  const blank: number[] = [];
  pages.forEach((pageText, i) => {
    const t = (pageText ?? '').replace(/\r\n?/g, '\n').trim();
    if (t.replace(/\s/g, '').length < 3) { blank.push(i + 1); return; }
    const paras = t.split(/\n\s*\n/).map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
    paras.forEach((p, j) => out.push({ label: null, speaker: null, locator: `page ${i + 1}${paras.length > 1 ? ` ¶${j + 1}` : ''}`, allowed_use: use, text: p }));
  });
  return { passages: chunk(out), pages: total, needs_ocr_pages: blank };
}

// Split anything longer than about 800 tokens at sentence boundaries. Pieces keep the locator.
function chunk(ps: PassageIn[]): PassageIn[] {
  const out: PassageIn[] = [];
  for (const p of ps) {
    if (p.text.length <= MAX_PASSAGE_CHARS) { out.push(p); continue; }
    const sentences = p.text.match(/[^.!?]+[.!?]+["')\]]*\s*|[^.!?]+$/g) ?? [p.text];
    let cur = '';
    let part = 1;
    for (const s of sentences) {
      if (cur && cur.length + s.length > MAX_PASSAGE_CHARS) {
        out.push({ ...p, locator: p.locator ? `${p.locator} (part ${part})` : `part ${part}`, text: cur.trim() });
        part++; cur = '';
      }
      cur += s;
      while (cur.length > MAX_PASSAGE_CHARS) {
        out.push({ ...p, locator: p.locator ? `${p.locator} (part ${part})` : `part ${part}`, text: cur.slice(0, MAX_PASSAGE_CHARS) });
        part++; cur = cur.slice(MAX_PASSAGE_CHARS);
      }
    }
    if (cur.trim()) out.push({ ...p, locator: part > 1 ? (p.locator ? `${p.locator} (part ${part})` : `part ${part}`) : p.locator, text: cur.trim() });
  }
  return out.map((p, i) => ({ ...p, label: `p${i + 1}` }));
}
