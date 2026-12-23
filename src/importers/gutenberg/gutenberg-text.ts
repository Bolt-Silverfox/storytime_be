import { AllowListEntry } from './allowlist.types';

export const MAX_IMPORT_WORDS = 8000;

export const GUTENBERG_REFERENCE =
  /gutenberg|\bpgdp\b|distributed\s+proofreading/i;

export type ProcessFailure =
  | 'no-start-marker'
  | 'no-end-marker'
  | 'header-mismatch'
  | 'unlisted-translator'
  | 'copyright-signal'
  | 'transcriber-note-unbracketed'
  | 'transcriber-note-unclosed'
  | 'boilerplate-mid-body'
  | 'boilerplate-ambiguous'
  | 'table-of-contents-ambiguous'
  | 'residual-reference'
  | 'empty-after-clean'
  | 'heading-ambiguous'
  | 'title-page-ambiguous'
  | 'illustration-unclosed'
  | 'oversized'
  | 'marker-ambiguous';

export type ProcessResult =
  | { ok: true; content: string; wordCount: number; notes: string[] }
  | { ok: false; reason: ProcessFailure };

export interface ProcessOptions {
  maxWords?: number;
}

const START =
  /^[ \t]*\*{3}[ \t]*START OF (?:THE|THIS) PROJECT GUTENBERG EBOOK\b(.*)\*{3}[ \t]*$/i;
const END =
  /^[ \t]*\*{3}[ \t]*END OF (?:THE|THIS) PROJECT GUTENBERG EBOOK\b(.*)\*{3}[ \t]*$/i;

const markerLabel = (line: string, marker: RegExp): string =>
  matchForm((marker.exec(line)?.[1] ?? '').replace(/\*+$/, ''))
    .trim()
    .toLowerCase();

const BOM = new RegExp('^\\ufeff');
const INVISIBLE = new RegExp('[\\u00ad\\u200b-\\u200d\\u2060\\ufeff]', 'g');
const ODD_SPACE = new RegExp('[\\u00a0\\t]', 'g');

const normalise = (raw: string): string =>
  raw
    .replace(BOM, '')
    .replace(/\r\n?/g, '\n')
    .replace(INVISIBLE, '')
    .replace(ODD_SPACE, ' ')
    .normalize('NFC');

const CONFUSABLE: Record<string, string> = {
  а: 'a',
  с: 'c',
  е: 'e',
  о: 'o',
  р: 'p',
  х: 'x',
  у: 'y',
  і: 'i',
  ј: 'j',
  ѕ: 's',
  ԁ: 'd',
  һ: 'h',
  ԛ: 'q',
  ԝ: 'w',
  к: 'k',
  т: 't',
  н: 'h',
  м: 'm',
  п: 'n',
  г: 'r',
  α: 'a',
  ο: 'o',
  ε: 'e',
  ν: 'v',
  υ: 'u',
  ρ: 'p',
  τ: 't',
  ι: 'i',
  κ: 'k',
  η: 'n',
  ս: 'u',
  ո: 'n',
  օ: 'o',
  ց: 'g',
  ɡ: 'g',
  ԍ: 'g',
  β: 'b',
  ᴜ: 'u',
  ɢ: 'g',
  ʙ: 'b',
  ᴇ: 'e',
  ɴ: 'n',
  ʀ: 'r',
  ᴛ: 't',
};

const NON_ASCII = /[^ -~\t\r\n]/;
const matchForm = (s: string): string =>
  NON_ASCII.test(s) ? s.normalize('NFKC') : s;

const CONFUSABLE_RE = new RegExp(`[${Object.keys(CONFUSABLE).join('')}]`, 'g');
const NOT_ALNUM = /[^\p{L}\p{N}]+/gu;

const MARKS = /\p{M}+/gu;

function probe(s: string): string {
  return s
    .normalize('NFKD')
    .toLowerCase()
    .replace(MARKS, '')
    .replace(CONFUSABLE_RE, (c) => CONFUSABLE[c])
    .replace(NOT_ALNUM, '');
}

const MICHAEL_HART = /michael\s+(?:s\.?\s+)?hart/i;
const PGDP = /\bpgdp\b/i;
const EBOOK_NUMBER_TEST = /\be-?(?:book|text)\s*(?:(?:no\.?|number|#)\s*)?\d+/i;

export function hasSourceReference(s: string): boolean {
  const m = matchForm(s);
  if (PGDP.test(m) || MICHAEL_HART.test(m)) return true;
  const p = probe(s);
  return p.includes('gutenberg') || p.includes('distributedproofread');
}

const BOILERPLATE_START = new RegExp(
  '^(?:' +
    [
      'this\\s+(?:e-?book|e-?text|file)\\s+(?:was|is|should)\\b',
      '(?:e-?text\\s+)?(?:produced|prepared|transcribed|scanned|proofread|proofed|digitized|digitised|converted)\\s+(?:by|from)\\b',
      '(?:e-?text|e-?book)\\s*(?:(?:no\\.?|number|#)\\s*)?\\d+',
      '(?:this\\s+)?pg\\s+(?:edition|version)\\b',
      '(?:the\\s+)?project\\s+gutenberg\\b',
      'end\\s+of\\s+(?:the\\s+)?project\\b',
      'updated\\s+editions\\b',
      'online\\s+distributed\\b',
      'distributed\\s+proofread',
      'michael\\s+(?:s\\.?\\s+)?hart\\b',
    ].join('|') +
    ')',
  'i',
);

const lineValues = (lines: string[], field: string): string[] => {
  const label = `${field.toLowerCase()}:`;
  const values: string[] = [];
  for (const l of lines) {
    const t = l.normalize('NFKC').trimStart();
    if (t.slice(0, label.length).toLowerCase() !== label) continue;
    const v = t.slice(label.length).trim();
    if (v) values.push(v);
  }
  return values;
};

const SPACED_FIELD_LABEL =
  /^\s*(?:title|author|translator|illustrator|editor|contributor|copyright\s+status)\s+:/i;

const lineValue = (lines: string[], field: string): string | null =>
  lineValues(lines, field)[0] ?? null;

const COPYRIGHT_SIGNAL =
  /copyrighted\s+project\s+gutenberg|all\s+rights\s+reserved|^contributor:|©|\(c\)\s*\d{4}|\bcopyright(?:ed)?\s+(?:\(c\)\s*)?(?:\d{4}|by\b)/i;
const COPYRIGHT_STATUS = /^copyright\s+status:[ \t]*(.*)$/i;
const NOT_COPYRIGHTED =
  /^(?:not\s+copyrighted(?:\s+in\s+the\s+united\s+states)?|public\s+domain(?:\s+in\s+the\s+united\s+states)?)\.?$/i;
const TRANSLATION_CREDIT =
  /\b(?:translated|translation|revised|english\s+version)\b[\s\S]{0,100}?\bby\b/gi;
const CREDIT_END = /^[ \t]*[.)\]]*[ \t]*(?:\n|$)/;
const CREDIT_CONTINUED = /^[ \t]*[.)\]]*[ \t]*\n[ \t]*(?:and|&|with)(?:\s|$)/;

function hasCopyrightSignal(head: string[], entry: AllowListEntry): boolean {
  const translator = entry.translator
    ? matchForm(entry.translator.name).toLowerCase()
    : null;
  const lower = head
    .map((raw) => matchForm(raw).trim())
    .join('\n')
    .toLowerCase();
  for (const m of lower.matchAll(TRANSLATION_CREDIT)) {
    let pos = m.index + m[0].length;
    while (pos < lower.length && /\s/.test(lower[pos])) pos++;
    if (translator === null || !lower.startsWith(translator, pos)) return true;
    const tailStart = pos + translator.length;
    const tail = lower.slice(tailStart, tailStart + 40);
    const end = CREDIT_END.exec(tail);
    const atHeadEnd = tailStart + tail.length === lower.length;
    if (!end || (!end[0].endsWith('\n') && !atHeadEnd)) return true;
    if (CREDIT_CONTINUED.test(tail)) return true;
  }
  return head.some((raw) => {
    const l = matchForm(raw).trim();
    if (COPYRIGHT_SIGNAL.test(l)) return true;
    const status = COPYRIGHT_STATUS.exec(l);
    if (status && !NOT_COPYRIGHTED.test(status[1].trim())) return true;
    return false;
  });
}

const titleCase = (s: string): string =>
  s
    .toLowerCase()
    .split(' ')
    .map((w) =>
      w.replace(
        /^([^\p{L}]*)(\p{L})/u,
        (_m, a: string, b: string) => a + b.toUpperCase(),
      ),
    )
    .join(' ');

const UNCLOSED_NOTE = {
  ok: false,
  reason: 'transcriber-note-unclosed',
} as const;
const MID_BODY_BOILERPLATE = {
  ok: false,
  reason: 'boilerplate-mid-body',
} as const;
const BOILERPLATE_AMBIGUOUS = {
  ok: false,
  reason: 'boilerplate-ambiguous',
} as const;
const NOTE_TAIL = /^[.,;:!?)”"'’]*\s*$/;
const MAX_NOTE_PARAGRAPHS = 3;

const AMBIGUOUS_CONTENTS = {
  ok: false,
  reason: 'table-of-contents-ambiguous',
} as const;

const MAX_CONTENTS_HEADING_CHARS = 100;
const CONTENTS_HEADING = [
  /^(?:table\s+of\s+)?contents[.:]?$/i,
  /^contents\s+of\s+(?:volume|vol\.?|book|part)\b/i,
  /^list\s+of\s+illustrations[.:]?$/i,
  /^illustrations[.:]?$/i,
  /^index(?:\s*[.:\u2026]+.*|\s+of\b.*)?$/i,
];
const ROMAN_NUMERAL =
  '(?=[ivxlcdm])m{0,3}(?:cm|cd|d?c{0,3})(?:xc|xl|l?x{0,3})(?:ix|iv|v?i{0,3})';
const TRAILING_PAGE_LABEL = new RegExp(
  `(?:\\s+(?:page|pp?\\.)|[\\s.\\u2026\\u00b7\\u2013\\u2014-]+(?:${ROMAN_NUMERAL}|\\d+))\\s*$`,
  'i',
);
const CONTENTS_LABELLED = /^contents:\s*\S/i;
const PAGE_REFERENCE = /[\s.\u2026\u00b7]+[ivxlcdm\d]+\s*$/i;
const CONTENTS_FAMILY =
  /^(?:tableof)?(?:contents?|listof|illustrations?|index|plates|colou?redplates)/;

const CONTENTS_WORD = /contents|illustrations|index|plates|list\s+of/i;
const CONTENTS_FAMILY_LINE =
  /^(?:tableof)?(?:contents?|listof\p{L}{1,40}|illustrations?|index|(?:colou?red)?plates)$/u;
const HEADING_INITIAL = /^[^\p{L}\p{N}]*[CLITP]/iu;

const mayBeContentsHeading = (line: string): boolean =>
  CONTENTS_WORD.test(line) ||
  NON_ASCII.test(line) ||
  (line.length <= MAX_CONTENTS_HEADING_CHARS &&
    HEADING_INITIAL.test(line) &&
    !/\p{Ll}/u.test(line.replace(PAGE_REFERENCE, '')));

const isContentsHeading = (line: string): boolean => {
  if (!mayBeContentsHeading(line)) return false;
  const h = matchForm(line).trim();
  if (CONTENTS_LABELLED.test(h)) return true;
  if (h.length > MAX_CONTENTS_HEADING_CHARS) return false;
  const bare = h.replace(TRAILING_PAGE_LABEL, '');
  if (CONTENTS_HEADING.some((re) => re.test(h) || re.test(bare))) return true;
  if (CONTENTS_FAMILY_LINE.test(probe(bare))) return true;
  return (
    !/\p{Ll}/u.test(h.replace(PAGE_REFERENCE, '')) &&
    CONTENTS_FAMILY.test(probe(h))
  );
};

const HEADING = /^(chapter|book|part)\s+([ivxlcdm\d]+)\b\.?\s*(.*)$/i;
const ILLUSTRATION_UNCLOSED = {
  ok: false,
  reason: 'illustration-unclosed',
} as const;
const HEADING_AMBIGUOUS = {
  ok: false,
  reason: 'heading-ambiguous',
} as const;
const TITLE_PAGE_AMBIGUOUS = {
  ok: false,
  reason: 'title-page-ambiguous',
} as const;

const BYLINE = /^[Bb][Yy]\s+(.+)$/;
const BYLINE_SHAPE =
  /^[Bb][Yy]\s+\p{Lu}\S{0,40}(?:\s+(?:\p{Lu}\S{0,40}|and|&|with|(?:de|la|van|von|der|du|le|di|da)\s+\p{Lu}\S{0,40}|d['’]\p{Lu}\S{0,40})){0,7}[\s.]*$/u;
const CREDIT_START =
  /^(?:illustrated\s+by|written\s+and\s+illustrated\s+by|illustrations\s+by|(?:with\s+)?pictures\s+by|told\s+by|translated\s+from\s+(?:\S+\s+){1,4}by|with\s+illustrations|translated\s+by|edited\s+by|retold\s+by|adapted\s+by|being|or|(?:a|an)\s+(?:\p{L}+\s+){0,2}(?:story|tale|fable|poem)\s+for)\b/iu;
const MAX_CREDIT_WORDS = 12;
const LETTER_FOLD: Record<string, string> = {
  Æ: 'AE',
  æ: 'ae',
  Œ: 'OE',
  œ: 'oe',
  Ø: 'O',
  ø: 'o',
  ß: 'ss',
  Đ: 'D',
  đ: 'd',
  Ł: 'L',
  ł: 'l',
};
const nameTokens = (s: string): string[] =>
  s
    .replace(/[ÆæŒœØøßĐđŁł]/g, (c) => LETTER_FOLD[c])
    .normalize('NFKD')
    .replace(MARKS, '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

const containsRun = (words: string[], run: string[]): boolean =>
  words.some((_w, i) => run.every((t, j) => words[i + j] === t));

const TRANSLATOR_LABEL = /^\s*translator\s*:/i;
const TRANSLATOR_CONTINUATION = /^(?:(?:and|with)\b|[&,])/i;

function translatorContinues(head: string[]): boolean {
  return head.some((raw, i) => {
    const l = raw.normalize('NFKC');
    if (!TRANSLATOR_LABEL.test(l)) return false;
    const next = head[i + 1] ?? '';
    const end = l.trimEnd().toLowerCase();
    return (
      end.endsWith(',') ||
      end.endsWith('&') ||
      / and$/.test(end.slice(-4)) ||
      /^\s+\S/.test(next) ||
      TRANSLATOR_CONTINUATION.test(next.normalize('NFKC'))
    );
  });
}

function isBylineFor(text: string, author: string | null): boolean {
  const m = BYLINE.exec(text);
  if (!m || !author) return false;
  const named = nameTokens(m[1]);
  const known = new Set(nameTokens(author));
  const required = nameTokens(author.replace(/\([^)]*\)/g, ' ')).filter(
    (t) => t.length > 1,
  );
  return (
    named.length > 0 &&
    named.every((t) => known.has(t)) &&
    required.every((t) => named.includes(t))
  );
}

const wordsIn = (s: string): number => s.split(/\s+/).length;

function isTitlePageResidue(lines: string[]): boolean {
  const text = lines.join(' ');
  if (/\p{L}/u.test(text) && !/\p{Ll}/u.test(text)) return true;
  if (CREDIT_START.test(text) && wordsIn(text) <= MAX_CREDIT_WORDS) return true;
  return lines.some((l) => BYLINE_SHAPE.test(l));
}

const MARKER_DELIMITERS = new Set([']', ':', '.', '-', '\u2013', '\u2014']);

function isIllustrationMarker(p: string, j: number): boolean {
  if (p.slice(j, j + 12).toLowerCase() !== 'illustration') return false;
  let k = j + 12;
  while (k < p.length && (p[k] === ' ' || p[k] === '\n')) k++;
  return k === p.length || MARKER_DELIMITERS.has(p.charAt(k));
}

function stripIllustrations(p: string): {
  text: string;
  changed: boolean;
  unclosed: boolean;
} {
  let out = '';
  let i = 0;
  let changed = false;
  while (i < p.length) {
    const b = p.indexOf('[', i);
    if (b < 0) {
      out += p.slice(i);
      break;
    }
    let j = b + 1;
    while (j < p.length && p[j] === ' ') j++;
    if (isIllustrationMarker(p, j)) {
      out += p.slice(i, b);
      changed = true;
      let depth = 1;
      let close = j;
      while (close < p.length && depth > 0) {
        const c = p[close++];
        if (c === '[') depth++;
        else if (c === ']') depth--;
      }
      if (depth > 0) return { text: '', changed, unclosed: true };
      i = close;
    } else {
      out += p.slice(i, b + 1);
      i = b + 1;
    }
  }
  return { text: out.replace(/ {2,}/g, ' ').trim(), changed, unclosed: false };
}

function scanNote(m: string, startDepth: number): number | null {
  let depth = startDepth;
  for (let i = 0; i < m.length; i++) {
    const c = m[i];
    if (c === '[') depth++;
    else if (c === ']') {
      depth--;
      if (depth === 0) return NOTE_TAIL.test(m.slice(i + 1)) ? 0 : null;
    }
  }
  return depth > 0 && m.trimEnd().endsWith(']') ? null : depth;
}

const PRODUCER_CREDIT_OPENER =
  /^(?:e-?text\s+)?(?:produced|prepared|transcribed|scanned|proofread|proofed|digitized|digitised|converted)\s+(?:by|from)\b/i;
const WEAK_PRODUCER_SHAPE = /\be-?texts?\b|\be-?books?\b/i;
const PRODUCER_SHAPE =
  /\bpgdp\b|\bpglaf\b|\S+@\S+\.\S+|https?:\/\/\S+|www\.\S+|internet archive|page images|proofreading team|this file was produced/i;
const KNOWN_SHORT_BOILERPLATE =
  /^(?:this\s+(?:e-?book|e-?text|file)\s+was\s+produced\b|(?:e-?text|e-?book)\s*(?:(?:no\.?|number|#)\s*)?\d+|(?:this\s+)?pg\s+(?:edition|version)\b|updated\s+editions\s+will\s+replace\b|distributed\s+proofread)/i;
const MAX_SHAPE_PARAGRAPH_CHARS = 200;
const PRODUCER_CREDIT =
  /^(?:e-?text\s+)?(?:produced|prepared|transcribed|scanned|proofread|proofed|digitized|digitised|converted)\s+by\s+(.+)$/i;

const SENTENCE_BREAK =
  /(?<=[\p{L}\p{N}]{2}[.!?]["”’)\]]?)\s+(?=["“‘(]?\p{Lu})/u;
const CREDIT_WORDS = new Set(
  'a an and archive at available be began been book by collection com courtesy digital digitised digitized distributed e ebook edition editions effort email end etext file files for founder from generously gutenberg has have html http https images in internet is library made mail net no number of old on one online org original page pages pg pgdp pglaf prepared previous printed produced project proofed proofread proofreaders proofreading renamed replace revised scanned see should team text the this to transcribed updated version volunteers was were will with www'.split(
    ' ',
  ),
);
const URL_OR_EMAIL = /https?:\/\/\S+|www\.\S+|\S+@\S+/gi;

const hasOnlyCreditWords = (m: string): boolean =>
  m
    .replace(URL_OR_EMAIL, ' ')
    .split(/[^\p{L}\p{N}]+/u)
    .every((w) => !/^\p{Ll}/u.test(w) || CREDIT_WORDS.has(w.toLowerCase()));

const isBoilerplateSentence = (s: string): boolean => {
  const t = s.replace(/^[("“‘[]+/, '');
  return BOILERPLATE_START.test(t) || hasSourceReference(t);
};

function isProducerParagraph(m: string): boolean {
  if (!hasOnlyCreditWords(m)) return false;
  if (!m.split(SENTENCE_BREAK).slice(1).every(isBoilerplateSentence))
    return false;
  const short = m.length <= MAX_SHAPE_PARAGRAPH_CHARS;
  if (short && KNOWN_SHORT_BOILERPLATE.test(m)) return true;
  const opener = BOILERPLATE_START.exec(m);
  const rest = opener ? m.slice(opener[0].length) : m;
  const weakCounts = !PRODUCER_CREDIT_OPENER.test(m);
  if (
    hasSourceReference(rest) ||
    (short &&
      (PRODUCER_SHAPE.test(rest) ||
        (weakCounts && WEAK_PRODUCER_SHAPE.test(rest))))
  )
    return true;
  const credit = PRODUCER_CREDIT.exec(m);
  return (
    !!credit &&
    short &&
    credit[1]
      .split(/[\s,]+/)
      .filter(Boolean)
      .every((tok) => /^(?:and|&|\p{Lu}[\p{L}.'’-]*)$/u.test(tok))
  );
}

function unwrap(lines: string[]): string {
  const parts: string[] = [];
  let prevHyphen = false;
  for (const l of lines) {
    if (parts.length === 0) parts.push(l);
    else if (prevHyphen && /^\p{L}/u.test(l)) parts.push(l);
    else parts.push(' ', l);
    prevHyphen = l.endsWith('-');
  }
  return parts.join('').replace(/ {2,}/g, ' ');
}

export function processGutenbergText(
  raw: string,
  entry: AllowListEntry,
  options: ProcessOptions = {},
): ProcessResult {
  const maxWords = Math.min(
    Number.isFinite(options.maxWords)
      ? (options.maxWords as number)
      : MAX_IMPORT_WORDS,
    MAX_IMPORT_WORDS,
  );
  const all = normalise(raw).split('\n');
  const starts: number[] = [];
  const ends: number[] = [];
  all.forEach((l, i) => {
    if (START.test(l)) starts.push(i);
    else if (END.test(l)) ends.push(i);
  });
  if (starts.length === 0) return { ok: false, reason: 'no-start-marker' };
  const startIdx = starts[0];
  const endsAfter = ends.filter((i) => i > startIdx);
  if (endsAfter.length === 0) return { ok: false, reason: 'no-end-marker' };
  if (starts.length > 1 || endsAfter.length > 1) {
    return { ok: false, reason: 'marker-ambiguous' };
  }
  const endRel = endsAfter[0] - startIdx - 1;
  const startLabel = markerLabel(all[startIdx], START);
  const endLabel = markerLabel(all[startIdx + 1 + endRel], END);
  if (startLabel && endLabel && startLabel !== endLabel) {
    return { ok: false, reason: 'marker-ambiguous' };
  }
  const head = all.slice(0, startIdx);
  const bodyLines = all.slice(startIdx + 1, startIdx + 1 + endRel);

  const mf = (v: string | null) => (v === null ? null : matchForm(v));
  const hTitle = mf(lineValue(head, 'Title'));
  const hAuthor = mf(lineValue(head, 'Author'));
  const hTranslator = mf(lineValue(head, 'Translator'));
  const has = (hay: string | null, needle: string) =>
    !!hay && hay.toLowerCase().includes(matchForm(needle).toLowerCase());
  const conflicting = (field: string) =>
    new Set(lineValues(head, field).map((v) => matchForm(v).toLowerCase()))
      .size > 1;
  if (
    head.some((l) => SPACED_FIELD_LABEL.test(matchForm(l))) ||
    conflicting('Title') ||
    conflicting('Author') ||
    !has(hTitle, entry.expect.title) ||
    !has(hAuthor, entry.expect.author) ||
    (entry.expect.translator && !has(hTranslator, entry.expect.translator))
  ) {
    return { ok: false, reason: 'header-mismatch' };
  }
  if (hTranslator && !entry.translator) {
    return { ok: false, reason: 'unlisted-translator' };
  }
  const translators = new Set(
    lineValues(head, 'Translator').map((t) => matchForm(t).toLowerCase()),
  );
  if (translators.size > 1 || translatorContinues(head)) {
    return { ok: false, reason: 'unlisted-translator' };
  }
  if (hTranslator && entry.translator) {
    const listedNames = [
      nameTokens(entry.translator.name),
      nameTokens(entry.expect.translator ?? ''),
    ].filter((n) => n.length > 0);
    const allowed = new Set(listedNames.flat());
    const named = nameTokens(
      hTranslator.replace(/\(([^)]*)\)/g, (_m, inner: string) =>
        /\p{L}/u.test(inner) ? ` ${inner} ` : ' ',
      ),
    );
    const namesAListedName = listedNames.some((n) => containsRun(named, n));
    if (!namesAListedName || !named.every((t) => allowed.has(t))) {
      return { ok: false, reason: 'unlisted-translator' };
    }
  }
  if (hasCopyrightSignal(head, entry)) {
    return { ok: false, reason: 'copyright-signal' };
  }

  const paras: string[][] = [];
  let cur: string[] = [];
  for (const l of bodyLines) {
    const t = l.trim();
    if (t === '') {
      if (cur.length) paras.push(cur);
      cur = [];
    } else cur.push(t);
  }
  if (cur.length) paras.push(cur);

  const notes = new Set<string>([
    'source-edition header, footer and licence text removed',
    'hard line wraps rejoined into paragraphs',
  ]);
  const out: string[] = [];
  let noteDepth = 0;
  let noteParagraphs = 0;
  let boilerplateAfterStory = false;
  const titleLc = hTitle === null ? null : hTitle.toLowerCase();

  let titleDropped = false;
  let next = 0;
  let carry: string[] | null = null;
  let storyStarted = false;
  while (carry || next < paras.length) {
    const lines: string[] = carry ?? paras[next++];
    carry = null;
    const flat = unwrap(lines);
    const m = matchForm(flat);

    const hasHeadingLine = () => lines.some((l) => HEADING.test(matchForm(l)));
    if (noteDepth > 0) {
      if (hasHeadingLine() || ++noteParagraphs > MAX_NOTE_PARAGRAPHS)
        return UNCLOSED_NOTE;
      const depth = scanNote(m, noteDepth);
      if (depth === null) return UNCLOSED_NOTE;
      noteDepth = depth;
      continue;
    }
    if (lines.some(isContentsHeading)) {
      return AMBIGUOUS_CONTENTS;
    }
    if (/^\[\s*transcriber/i.test(m)) {
      if (hasHeadingLine()) return UNCLOSED_NOTE;
      const depth = scanNote(m, 0);
      if (depth === null) return UNCLOSED_NOTE;
      noteDepth = depth;
      noteParagraphs = 1;
      notes.add('transcriber and producer notes removed');
      continue;
    }
    if (/^transcriber['’]?s?\s+notes?\b/i.test(m)) {
      return { ok: false, reason: 'transcriber-note-unbracketed' };
    }
    if (BOILERPLATE_START.test(m)) {
      if (!isProducerParagraph(m)) {
        return out.length > 0 ? MID_BODY_BOILERPLATE : BOILERPLATE_AMBIGUOUS;
      }
      if (out.length > 0) boilerplateAfterStory = true;
      notes.add('transcriber and producer notes removed');
      continue;
    }

    let p = flat;
    let pLines = lines;
    const ill = stripIllustrations(lines.join('\n'));
    if (ill.unclosed) return ILLUSTRATION_UNCLOSED;
    if (ill.changed) {
      notes.add('illustration placeholders removed');
      pLines = ill.text
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      if (pLines.length === 0) continue;
      p = unwrap(pLines);
    }
    const leading = !storyStarted;
    const isTitle = (t: string) => matchForm(t).toLowerCase() === titleLc;
    const pIsTitle = leading && isTitle(p);
    if (!titleDropped && pIsTitle) {
      titleDropped = true;
      continue;
    }
    if (leading && pLines.length === 1 && isBylineFor(matchForm(p), hAuthor)) {
      notes.add('title page byline removed');
      continue;
    }
    if (
      leading &&
      !pIsTitle &&
      !HEADING.test(pLines[0]) &&
      (isTitle(pLines[0]) && pLines.length > 1
        ? true
        : isTitlePageResidue(pLines.map(matchForm)))
    ) {
      return TITLE_PAGE_AMBIGUOUS;
    }

    let headings = 0;
    while (headings < pLines.length) {
      const h = HEADING.exec(pLines[headings]);
      if (!h) break;
      if (/\p{Ll}/u.test(pLines[headings].slice(h[1].length)))
        return HEADING_AMBIGUOUS;
      if (boilerplateAfterStory) return MID_BODY_BOILERPLATE;
      const title = h[3]
        ? ` ${titleCase(h[3].replace(/^[.:\-–—\s]+/, ''))}`
        : '';
      out.push(`${titleCase(h[1])} ${h[2].toUpperCase()}.${title}`.trim());
      headings++;
    }
    if (headings > 0) {
      notes.add(
        'chapter headings kept as separate paragraphs, capitals normalised',
      );
      if (headings < pLines.length) {
        carry = pLines.slice(headings);
      }
      continue;
    }
    const unItalic = p.replace(
      /(^|[\s(“"'‘])_([^_]+?)_(?=[\s.,;:!?)”"'’]|$)/g,
      '$1$2',
    );
    if (unItalic !== p) notes.add('italic markers removed');
    if (boilerplateAfterStory) return MID_BODY_BOILERPLATE;
    out.push(unItalic);
    storyStarted = true;
  }

  if (noteDepth > 0) return UNCLOSED_NOTE;

  if (out.every((p) => matchForm(p).toLowerCase() === titleLc)) {
    return { ok: false, reason: 'empty-after-clean' };
  }
  const content = out.join('\n\n').trim();
  const wordCount = content ? content.split(/\s+/).length : 0;
  if (wordCount === 0) return { ok: false, reason: 'empty-after-clean' };
  if (
    hasSourceReference(content) ||
    EBOOK_NUMBER_TEST.test(matchForm(content))
  ) {
    return { ok: false, reason: 'residual-reference' };
  }
  if (wordCount > maxWords) return { ok: false, reason: 'oversized' };
  return { ok: true, content, wordCount, notes: [...notes] };
}
