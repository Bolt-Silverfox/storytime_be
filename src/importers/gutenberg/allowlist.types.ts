export type AllowListStatus = 'approved' | 'needs-review' | 'excluded';
export type AllowListFlag = 'dated-content' | 'violence';
export type EffectiveStatus = AllowListStatus | 'needs-editorial-retell';

export interface AllowListPerson {
  name: string;
  deathYear?: number;
}

export interface AllowListEntry {
  ebookId: string;
  title: string;
  authorName: string;
  translator?: AllowListPerson;
  illustrator?: string;
  firstPublished: number;
  status: AllowListStatus;
  statusReason?: string;
  flags: AllowListFlag[];
  ageMin: number;
  ageMax: number;
  difficultyLevel?: number;
  categories: string[];
  themes: string[];
  description: string;
  expect: { title: string; author: string; translator?: string };
  pdJustification: string;
  idVerified: boolean;
}
