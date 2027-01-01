import { AllowListEntry, EffectiveStatus } from './allowlist.types';
import {
  GUTENBERG_REFERENCE,
  hasSourceReference,
  headerFieldContains,
} from './gutenberg-text';

export const LATEST_PD_US_PUBLICATION_YEAR = 1930;

export function effectiveStatus(
  e: AllowListEntry,
  now: Date,
): { status: EffectiveStatus; reason?: string; editorNotes?: string[] } {
  if (e.status === 'excluded')
    return { status: 'excluded', reason: e.statusReason };
  if (e.status === 'needs-review') {
    return { status: 'needs-review', reason: e.statusReason };
  }
  if (e.flags.includes('dated-content')) {
    return {
      status: 'needs-editorial-retell',
      reason:
        'flagged dated-content (stereotypes): needs an editorial retell, not a direct import',
    };
  }
  if (e.translator) {
    const d = e.translator.deathYear;
    if (d === undefined) {
      return {
        status: 'needs-review',
        reason: `translator ${e.translator.name}: death year unknown, public-domain status unconfirmed`,
      };
    }
    if (!Number.isInteger(d)) {
      return {
        status: 'needs-review',
        reason: `translator ${e.translator.name}: death year is not a whole year, public-domain status unconfirmed`,
      };
    }
    // life+70: public domain from 1 January of (death year + 71).
    const year = now.getUTCFullYear();
    if (Number.isNaN(year)) {
      return {
        status: 'needs-review',
        reason: `translator ${e.translator.name}: current date is invalid, life+70 unchecked`,
      };
    }
    if (year < d + 71) {
      return {
        status: 'needs-review',
        reason: `translator ${e.translator.name} died ${d}: life+70 not yet elapsed`,
      };
    }
  }
  const editorNotes: string[] = [];
  if (e.flags.includes('violence')) {
    editorNotes.push(
      'violence: contains violent passages; an editor must read and decide before publishing',
    );
  }
  return { status: 'approved', editorNotes };
}

const nameWords = (s: string): string[] =>
  s
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

const hasWords = (s: string | undefined): boolean =>
  !!s && nameWords(s).length > 0;

export function validateAllowList(
  list: AllowListEntry[],
  now: Date = new Date(),
): void {
  const thisYear = now.getUTCFullYear();
  if (Number.isNaN(thisYear)) {
    throw new Error('allow-list validation needs a valid current date');
  }
  const isPastYear = (y: unknown): boolean =>
    Number.isInteger(y) && (y as number) <= thisYear;
  const isSingleSpaced = (s: string): boolean =>
    s === s.trim() && !/\s{2}|[^\S ]/.test(s);
  const seen = new Set<string>();
  for (const e of list) {
    const where = `allow-list entry ${e.ebookId}`;
    if (!/^\d{1,7}$/.test(e.ebookId))
      throw new Error(`${where}: invalid ebook id`);
    if (seen.has(e.ebookId)) throw new Error(`${where}: duplicate ebook id`);
    seen.add(e.ebookId);
    if (
      !Number.isInteger(e.ageMin) ||
      !Number.isInteger(e.ageMax) ||
      e.ageMin < 1 ||
      e.ageMax > 12 ||
      e.ageMin > e.ageMax
    ) {
      throw new Error(`${where}: invalid age band`);
    }
    if (
      e.difficultyLevel !== undefined &&
      (!Number.isInteger(e.difficultyLevel) ||
        e.difficultyLevel < 1 ||
        e.difficultyLevel > 12)
    ) {
      throw new Error(
        `${where}: difficultyLevel must be a whole number 1 to 12`,
      );
    }
    for (const [field, value] of [
      ['title', e.title],
      ['authorName', e.authorName],
      ['description', e.description],
    ] as const) {
      if (!hasWords(value)) throw new Error(`${where}: ${field} needs words`);
    }
    if (e.illustrator !== undefined && !hasWords(e.illustrator)) {
      throw new Error(`${where}: illustrator needs words when set`);
    }
    const pub = [
      e.title,
      e.authorName,
      e.description,
      e.translator?.name,
      e.illustrator,
    ].filter((v): v is string => !!v);
    if (
      GUTENBERG_REFERENCE.test(pub.join(' ')) ||
      pub.some(hasSourceReference)
    ) {
      throw new Error(
        `${where}: public field contains a source-site reference`,
      );
    }
    if (e.status !== 'approved' && !hasWords(e.statusReason)) {
      throw new Error(`${where}: statusReason is required unless approved`);
    }
    if (!isPastYear(e.firstPublished)) {
      throw new Error(
        `${where}: first publication must be a whole year no later than ${thisYear} (got ${e.firstPublished})`,
      );
    }
    if (
      e.status === 'approved' &&
      e.firstPublished > LATEST_PD_US_PUBLICATION_YEAR
    ) {
      throw new Error(
        `${where}: approved needs a pre-1931 first publication (got ${e.firstPublished})`,
      );
    }
    if (!!e.translator !== !!e.expect?.translator) {
      throw new Error(
        `${where}: translator and expect.translator must be set together`,
      );
    }
    if (
      e.translator &&
      e.expect?.translator &&
      (!hasWords(e.expect.translator) ||
        !headerFieldContains(e.translator.name, e.expect.translator))
    ) {
      throw new Error(
        `${where}: expect.translator must be part of the listed translator name`,
      );
    }
    if (
      e.translator?.deathYear !== undefined &&
      !isPastYear(e.translator.deathYear)
    ) {
      throw new Error(
        `${where}: translator death year must be a whole year no later than ${thisYear}`,
      );
    }
    if (typeof e.idVerified !== 'boolean') {
      throw new Error(`${where}: idVerified must be true or false`);
    }
    if (
      !hasWords(e.expect?.title) ||
      !hasWords(e.expect?.author) ||
      !hasWords(e.pdJustification)
    ) {
      throw new Error(
        `${where}: expect.title, expect.author and pdJustification are required`,
      );
    }
    if (
      ![e.expect.title, e.expect.author, e.expect.translator].every(
        (v) => v === undefined || isSingleSpaced(v),
      )
    ) {
      throw new Error(
        `${where}: expect values need single spacing with no leading or trailing space`,
      );
    }
  }
}

export const GUTENBERG_ALLOWLIST: AllowListEntry[] = [
  {
    ebookId: '14838',
    idVerified: false,
    title: 'The Tale of Peter Rabbit',
    authorName: 'Beatrix Potter',
    illustrator: 'Beatrix Potter',
    firstPublished: 1902,
    status: 'approved',
    flags: [],
    ageMin: 4,
    ageMax: 6,
    difficultyLevel: 1,
    categories: ['Animal', 'Bedtime'],
    themes: ['Adventure'],
    description: 'A naughty young rabbit sneaks into Mr. McGregor’s garden.',
    expect: { title: 'Peter Rabbit', author: 'Potter' },
    pdJustification:
      'Published 1902 (pre-1931, US public domain). Author died 1943; she also drew the pictures. No translator.',
  },
  {
    ebookId: '11757',
    idVerified: false,
    title: 'The Velveteen Rabbit',
    authorName: 'Margery Williams',
    illustrator: 'William Nicholson',
    firstPublished: 1922,
    status: 'approved',
    flags: [],
    ageMin: 4,
    ageMax: 8,
    difficultyLevel: 2,
    categories: ['Animal', 'Friendship and Feelings'],
    themes: ['Love & Family'],
    description: 'A toy rabbit longs to become real through a child’s love.',
    expect: { title: 'Velveteen', author: 'Williams' },
    pdJustification:
      'Published 1922 (pre-1931, US public domain). Author died 1944, illustrator died 1949. Pictures are not imported.',
  },
  {
    ebookId: '11',
    idVerified: false,
    title: 'Alice’s Adventures in Wonderland',
    authorName: 'Lewis Carroll',
    illustrator: 'John Tenniel',
    firstPublished: 1865,
    status: 'approved',
    flags: [],
    ageMin: 7,
    ageMax: 12,
    difficultyLevel: 3,
    categories: ['Fantasy and Magical Stories'],
    themes: ['Adventure'],
    description:
      'Alice follows a white rabbit down a hole into a strange world.',
    expect: { title: 'Alice', author: 'Carroll' },
    pdJustification:
      'Published 1865. Author died 1898, illustrator died 1914. No translator.',
  },
  {
    ebookId: '55',
    idVerified: false,
    title: 'The Wonderful Wizard of Oz',
    authorName: 'L. Frank Baum',
    illustrator: 'W. W. Denslow',
    firstPublished: 1900,
    status: 'approved',
    flags: ['violence'],
    ageMin: 7,
    ageMax: 10,
    difficultyLevel: 3,
    categories: ['Fantasy and Magical Stories', 'Adventures and Action'],
    themes: ['Friendship & Belonging'],
    description: 'A Kansas girl and three friends travel to the Emerald City.',
    expect: { title: 'Wizard of Oz', author: 'Baum' },
    pdJustification:
      'Published 1900. Author died 1919, illustrator died 1915. Contains violent passages (flagged `violence`): an editor decides. About 39k words, so it is over the size cap until split by chapter.',
  },
  {
    ebookId: '21',
    idVerified: false,
    title: 'Aesop’s Fables',
    authorName: 'Aesop',
    translator: { name: 'George Fyler Townsend', deathYear: 1900 },
    firstPublished: 1867,
    status: 'needs-review',
    statusReason:
      'anthology of about 300 fables imported as one huge story, and at least one fable (The Blackamoor / The Ethiop) is racist; hold until split per fable and each fable reviewed',
    flags: ['dated-content'],
    ageMin: 4,
    ageMax: 9,
    difficultyLevel: 2,
    categories: ['Animal', 'Value and Life Lessons'],
    themes: ['Honesty & Integrity'],
    description: 'Short animal fables, each ending with a moral.',
    expect: { title: 'Aesop', author: 'Aesop', translator: 'Townsend' },
    pdJustification:
      'Ancient text. The Townsend translation (1867) is pre-1931 and Townsend died 1900. The importer requires the header to name Townsend; any other translation is refused.',
  },
  {
    ebookId: '16',
    idVerified: false,
    title: 'Peter Pan',
    authorName: 'J. M. Barrie',
    illustrator: 'F. D. Bedford',
    firstPublished: 1911,
    status: 'approved',
    flags: ['dated-content'],
    ageMin: 7,
    ageMax: 10,
    difficultyLevel: 3,
    categories: ['Fantasy and Magical Stories', 'Adventures and Action'],
    themes: ['Coming of Age'],
    description: 'Wendy and her brothers fly to Neverland with Peter Pan.',
    expect: { title: 'Peter', author: 'Barrie' },
    pdJustification:
      'Published 1911. Author died 1937. UK rights in the play are perpetual to a hospital; that is a UK matter, not US, and is unverified for non-US use. Dated depictions of the island’s native people and violence: needs retell.',
  },
  {
    ebookId: '2781',
    idVerified: false,
    title: 'Just So Stories',
    authorName: 'Rudyard Kipling',
    firstPublished: 1902,
    status: 'approved',
    flags: ['dated-content'],
    ageMin: 4,
    ageMax: 8,
    difficultyLevel: 2,
    categories: ['Animal', 'Bedtime'],
    themes: ['Identity & Self-Discovery'],
    description: 'Playful origin tales about how animals got their features.',
    expect: { title: 'Just So', author: 'Kipling' },
    pdJustification:
      'Published 1902. Author died 1936. Some tales carry colonial-era stereotypes: needs retell.',
  },
  {
    ebookId: '2591',
    idVerified: false,
    title: 'Grimms’ Fairy Tales',
    authorName: 'Jacob and Wilhelm Grimm',
    translator: { name: 'Margaret Hunt', deathYear: 1912 },
    firstPublished: 1884,
    status: 'needs-review',
    statusReason:
      'unverified: this id is probably not the Margaret Hunt translation; translator and edition must be confirmed against the catalogue before any approval',
    flags: ['dated-content'],
    ageMin: 7,
    ageMax: 12,
    difficultyLevel: 3,
    categories: ['Fairytales & Folktales'],
    themes: ['Good vs. Evil'],
    description: 'A large collection of German folk and fairy tales.',
    expect: { title: 'Grimm', author: 'Grimm', translator: 'Hunt' },
    pdJustification:
      'Authors died 1859 and 1863. IF the edition is the Margaret Hunt translation (1884, translator died 1912) it is public domain, but the id/edition is unverified and may be a different translator. The collection includes at least one antisemitic tale and graphic violence: needs retell, and it is an anthology that should be split per tale.',
  },
  {
    ebookId: '503',
    idVerified: false,
    title: 'The Blue Fairy Book',
    authorName: 'Andrew Lang',
    illustrator: 'H. J. Ford',
    firstPublished: 1889,
    status: 'needs-review',
    statusReason:
      'multiple credited translators (various translators of the individual tales); each translator’s death year and public-domain status is unchecked',
    flags: ['dated-content'],
    ageMin: 7,
    ageMax: 12,
    difficultyLevel: 3,
    categories: ['Fairytales & Folktales'],
    themes: ['Good vs. Evil'],
    description: 'Andrew Lang’s collection of classic fairy tales.',
    expect: { title: 'Blue Fairy', author: 'Lang' },
    pdJustification:
      'Editor died 1912, illustrator died 1941; text published 1889. Individual translators unverified. Anthology with dated content.',
  },
  {
    ebookId: '1597',
    idVerified: false,
    title: 'Fairy Tales of Hans Christian Andersen',
    authorName: 'Hans Christian Andersen',
    translator: { name: 'Mrs. H. B. Paull' },
    firstPublished: 1872,
    status: 'needs-review',
    statusReason:
      'ebook id and translator edition not confirmed against the mirror; translator death year not verified',
    flags: [],
    ageMin: 6,
    ageMax: 10,
    difficultyLevel: 3,
    categories: ['Fairytales & Folktales'],
    themes: ['Hope & Perseverance'],
    description: 'Classic tales by Hans Christian Andersen.',
    expect: { title: 'Andersen', author: 'Andersen', translator: 'Paull' },
    pdJustification:
      'Author died 1875. If the edition is the 1872 Paull translation it is pre-1931, but the translator’s death year is unverified.',
  },
  {
    ebookId: '27200',
    idVerified: false,
    title: 'Andersen’s Fairy Tales (Hersholt translation)',
    authorName: 'Hans Christian Andersen',
    translator: { name: 'Jean Hersholt', deathYear: 1956 },
    firstPublished: 1949,
    status: 'excluded',
    statusReason:
      'Hersholt translation published 1949: inside the US 95-year term (to 2044) and Hersholt died 1956 (life+70 ends 2026). Not usable.',
    flags: [],
    ageMin: 6,
    ageMax: 10,
    categories: ['Fairytales & Folktales'],
    themes: [],
    description: 'Excluded entry kept so it is never added by mistake.',
    expect: { title: 'Andersen', author: 'Andersen', translator: 'Hersholt' },
    pdJustification: 'Not public domain: see statusReason.',
  },
];

validateAllowList(GUTENBERG_ALLOWLIST);
