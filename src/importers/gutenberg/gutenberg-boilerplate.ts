const MAX_BOILERPLATE_CHARS = 400;

const caseless = (phrase: string): string =>
  phrase.replace(/\p{L}/gu, (c) => `[${c.toLowerCase()}${c.toUpperCase()}]`);

const WORD = String.raw`(?:\p{Lu}\.|(?:Jr|Sr|Inc|Ltd|Co)\.|\p{Lu}[\p{L}'’-]*)`;
const PARTICLE = '(?:de|van|von|der|du|la|le|da|di)';
const NAME = String.raw`${WORD}(?: (?:${PARTICLE} )?${WORD}){0,4}`;
const NAMES = String.raw`${NAME}(?:(?:, | and | & |, and )${NAME}){0,11}`;
const URL = String.raw`(?:https?:\/\/|www\.)\S+`;
const EMAIL = String.raw`[\w.+-]+@[\w-]+(?:\.[\w-]+)+`;
const ORG = String.raw`\p{L}[\p{L}'’&./ -]{0,79}`;
const DP_TEAM = String.raw`${caseless('(the )?(pg )?online distributed proofreading team')}`;
const IMAGES_NOTE = String.raw`${caseless('this file was produced from images ')}(?:${caseless('generously ')})?${caseless('made available by ')}${ORG}`;

const TEMPLATES = [
  String.raw`(?:${caseless('e-')}?(?:${caseless('text')}|${caseless('book')}) )?(?:${caseless('produced')}|${caseless('prepared')}|${caseless('transcribed')}|${caseless('scanned')}|${caseless('digitized')}|${caseless('digitised')}) ${caseless('by')} ${NAMES}(?: (?:${caseless('and')}|${caseless('at')}) ${DP_TEAM}(?: ${caseless('at')} ${URL})?)?(?: ${caseless('from page images')})?(?: \((?:${caseless('project gutenberg ')})?${caseless('distributed proofreading team')}\))?(?: \(${IMAGES_NOTE}\.?\))?\.?`,
  String.raw`${caseless('this ')}(?:${caseless('e')}-?${caseless('book')}|${caseless('e')}-?${caseless('text')}|${caseless('file')}) ${caseless('was produced by')} ${NAMES}(?: ${caseless('and')} ${DP_TEAM}(?: ${caseless('at')} ${URL})?)?\.?`,
  String.raw`\(?${IMAGES_NOTE}\.?\)?`,
  String.raw`${caseless('digitized by ')}(?:${caseless('the ')})?${caseless('internet archive')}(?: ${caseless('in')} \d{4})?\.?`,
  String.raw`${caseless('e')}-?(?:${caseless('text')}|${caseless('book')}) (?:${caseless('no')}\.? ?|#)\d+\.?`,
  String.raw`${caseless('updated editions will replace the previous one')}(?:${caseless('--the old editions will be renamed')})?\.`,
  String.raw`(?:${caseless('the ')})?(?:${caseless('online ')})?${caseless('distributed proofread')}(?:${caseless('ing team')}|${caseless('ers')}(?: ${caseless('canada')}| ${caseless('europe')})?)(?: ${caseless('at')} ${URL})?\.?`,
  String.raw`${caseless('transcribed from the ')}(?:\d{4} )?(?:\p{Lu}[\p{L}&.'’-]*(?: \p{Lu}[\p{L}&.'’-]*){0,5} )?${caseless('edition by')} ${NAMES}(?:, ${caseless('email')} ${EMAIL})?\.?`,
  String.raw`${caseless('this e')}-?${caseless('book is courtesy of ')}${ORG}, ${caseless('online at')} ${URL}`,
].map((t) => new RegExp(`^(?:${t})$`, 'u'));

const endOfBookLines = (title: string, author: string | null): string[] => {
  const base = [
    'end of the project gutenberg ebook of',
    'end of project gutenberg ebook of',
  ];
  return base.flatMap((b) => {
    const bare = `${b} ${title}`.toLowerCase();
    const withAuthor = author ? [`${bare}, by ${author.toLowerCase()}`] : [];
    return [bare, ...withAuthor].flatMap((s) => [s, `${s}.`]);
  });
};

export function isKnownBoilerplate(
  paragraph: string,
  title: string | null,
  author: string | null,
): boolean {
  if (paragraph.length > MAX_BOILERPLATE_CHARS) return false;
  const text = paragraph.replace(/\s+/g, ' ').trim();
  if (TEMPLATES.some((t) => t.test(text))) return true;
  if (title === null) return false;
  const lower = text.toLowerCase().replace(/e-book/g, 'ebook');
  return endOfBookLines(title, author).includes(lower);
}
