export type HeaderProblem =
  'header-mismatch' | 'unlisted-translator' | 'copyright-signal';

export interface HeaderField {
  value: string;
  continued: string[];
}

export interface ParsedHeader {
  fields: Map<string, HeaderField>;
  problem: HeaderProblem | null;
}

const LABELS = new Set([
  'title',
  'author',
  'translator',
  'illustrator',
  'editor',
  'release date',
  'most recently updated',
  'posting date',
  'last updated',
  'first posted',
  'language',
  'character set encoding',
  'credits',
  'other information and formats',
  'original publication',
  'copyright status',
  'contributor',
]);

const CONTINUABLE = new Set([
  'title',
  'author',
  'translator',
  'illustrator',
  'editor',
  'credits',
]);

const FIELD_LINE = /^([A-Za-z][A-Za-z ]*):[ ]+(\S.*)$/;
const BANNER = /^the project gutenberg e-?book of \S.*$/i;

const DISCLAIMERS = [
  'this ebook is for the use of anyone anywhere in the united states and most other parts of the world at no cost and with almost no restrictions whatsoever. you may copy it, give it away or re-use it under the terms of the project gutenberg license included with this ebook or online at www.gutenberg.org. if you are not located in the united states, you will have to check the laws of the country where you are located before using this ebook.',
  'this ebook is for the use of anyone anywhere in the united states and most other parts of the world at no cost and with almost no restrictions whatsoever. you may copy it, give it away or re-use it under the terms of the project gutenberg license included with this ebook.',
  'this ebook is for the use of anyone anywhere at no cost and with almost no restrictions whatsoever. you may copy it, give it away or re-use it under the terms of the project gutenberg license included with this ebook or online at www.gutenberg.org',
  'this ebook is for the use of anyone anywhere at no cost and with almost no restrictions whatsoever. you may copy it, give it away or re-use it under the terms of the project gutenberg license included with this ebook or online at www.gutenberg.net',
  'copyright laws are changing all over the world. be sure to check the copyright laws for your country before downloading or redistributing this or any other project gutenberg ebook.',
];

const COPYRIGHT_WORDING =
  /copyright|\brights\b|translat(?:ed|ion)|revised|english\s+version|©|\(c\)/i;
const NOT_COPYRIGHTED =
  /^(?:not\s+copyrighted(?:\s+in\s+the\s+united\s+states)?|public\s+domain(?:\s+in\s+the\s+united\s+states)?)\.?$/i;
const COPYRIGHT_IN_VALUE =
  /copyright|all\s+rights\s+reserved|©|\(c\)\s*\d{4}|\b(?:translated|translation|revised|english\s+version)\b/i;
const TRANSLATOR_OPEN_END = /(?:,|&|\band)$/i;

const PROBLEM_ORDER: HeaderProblem[] = [
  'header-mismatch',
  'unlisted-translator',
  'copyright-signal',
];

export function parseHeader(head: string[]): ParsedHeader {
  const fields = new Map<string, HeaderField>();
  const problems = new Set<HeaderProblem>();
  let paragraph: string[] = [];
  let paragraphAfter: string | null = null;
  let last: string | null = null;
  let seenItem = false;

  const flush = () => {
    if (paragraph.length === 0) return;
    const text = paragraph.join(' ').replace(/\s+/g, ' ');
    const isBanner =
      !seenItem && paragraph.length === 1 && BANNER.test(paragraph[0]);
    if (!isBanner && !DISCLAIMERS.includes(text.toLowerCase())) {
      if (COPYRIGHT_WORDING.test(text)) problems.add('copyright-signal');
      else if (paragraphAfter === 'translator')
        problems.add('unlisted-translator');
      else problems.add('header-mismatch');
    }
    seenItem = true;
    paragraph = [];
  };

  for (const raw of head) {
    const line = raw.normalize('NFKC').trimEnd();
    const text = line.trim();
    if (text === '') {
      flush();
      last = null;
      continue;
    }
    const field = paragraph.length === 0 ? FIELD_LINE.exec(text) : null;
    const label = field?.[1].toLowerCase();
    if (field && label && LABELS.has(label)) {
      seenItem = true;
      if (fields.has(label)) {
        problems.add(
          label === 'translator' ? 'unlisted-translator' : 'header-mismatch',
        );
      } else {
        fields.set(label, { value: field[2].trim(), continued: [] });
      }
      last = label;
      continue;
    }
    if (last && /^\s/.test(line) && paragraph.length === 0) {
      if (!CONTINUABLE.has(last)) problems.add('header-mismatch');
      else fields.get(last)?.continued.push(text);
      continue;
    }
    if (paragraph.length === 0) paragraphAfter = last;
    last = null;
    paragraph.push(text);
  }
  flush();

  for (const [label, f] of fields) {
    const values = [f.value, ...f.continued];
    if (label === 'contributor') problems.add('copyright-signal');
    else if (label === 'copyright status') {
      if (!NOT_COPYRIGHTED.test(f.value)) problems.add('copyright-signal');
    } else if (label === 'translator') {
      if (TRANSLATOR_OPEN_END.test(f.value))
        problems.add('unlisted-translator');
    } else if (values.some((v) => COPYRIGHT_IN_VALUE.test(v))) {
      problems.add('copyright-signal');
    }
  }

  const problem = PROBLEM_ORDER.find((p) => problems.has(p)) ?? null;
  return { fields, problem };
}
