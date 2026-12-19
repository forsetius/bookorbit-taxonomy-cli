export const taxonomyVersion = '1.1';
export const taxonomySource = {
  path: 'bookorbit-taxonomy/references/bookorbit-taxonomy.md',
  sha256: 'bb45f78509097c0acd59c35755d300cfa2c657da38178b777df3aba88c5d25de',
};

export const libraryKeys = ['fiction', 'nonfiction', 'studies', 'guides', 'it', 'rpg', 'comics', 'magazines'] as const;
export type LibraryKey = (typeof libraryKeys)[number];

export const libraryNames: Record<LibraryKey, string> = {
  fiction: 'Beletrystyka',
  nonfiction: 'Literatura faktu',
  studies: 'Opracowania',
  guides: 'Poradniki',
  it: 'Informatyka',
  rpg: 'RPG',
  comics: 'Komiksy',
  magazines: 'Czasopisma',
};

const fictionGenres = [
  'Science Fiction', 'Hard Science Fiction', 'Space Opera', 'Cyberpunk', 'Military Science Fiction',
  'Post-Apocalyptic Fiction', 'Dystopian Fiction', 'Planetary Romance', 'Science Fantasy',
  'Fantasy', 'High Fantasy', 'Low Fantasy', 'Dark Fantasy', 'Urban Fantasy', 'Historical Fantasy',
  'Sword and Sorcery', 'Gaslamp Fantasy', 'Horror', 'Cosmic Horror', 'Gothic Horror', 'Psychological Horror',
  'Supernatural Horror', 'Folk Horror', 'Survival Horror', 'Crime Fiction', 'Detective Fiction', 'Noir',
  'Police Procedural', 'Thriller', 'Political Thriller', 'Psychological Thriller', 'Techno-Thriller',
  'Spy Fiction', 'Adventure Fiction', 'Pulp Adventure', 'Historical Fiction', 'Alternate History',
  'War Fiction', 'Mystery', 'Western', 'Romance', 'Literary Fiction', 'Contemporary Fiction', 'Satire',
  'Comedy', 'Tragedy', 'Magical Realism', 'Mythological Fiction', 'Fairy Tale', 'Fable', 'Superhero Fiction', 'Steampunk',
];

const nonfictionGenres = [
  'Popular Science', 'Popular History', 'Historical Account', 'Reportage', 'Investigative Journalism',
  'Essay', 'Political Commentary', 'Social Commentary', 'Travel Writing', 'Biography', 'Autobiography',
  'Memoir', 'Diary', 'Interview',
];

const studiesGenres = [
  'Academic Monograph', 'Research Report', 'Analytical Report', 'Scholarly Article', 'Conference Proceedings',
  'Edited Volume', 'Textbook', 'Reference', 'Atlas', 'Historical Account', 'Biography', 'Source Edition',
  'Technical Guide', 'Essay',
];

const guideGenres = ['Practical Guide', 'Guidebook', 'Field Guide', 'Manual', 'Cookbook', 'Self-Help', 'Workbook', 'Reference'];

const informationTechnologyGenres = [
  'Textbook', 'Technical Guide', 'Cookbook', 'Reference', 'Manual', 'Essay', 'Academic Monograph',
  'Research Report', 'Analytical Report', 'Scholarly Article',
];

export const genresByLibrary: Record<LibraryKey, ReadonlySet<string>> = {
  fiction: new Set(fictionGenres),
  nonfiction: new Set(nonfictionGenres),
  studies: new Set(studiesGenres),
  guides: new Set(guideGenres),
  it: new Set(informationTechnologyGenres),
  rpg: new Set(fictionGenres.filter((genre) => !['Literary Fiction', 'Contemporary Fiction', 'Fable', 'Tragedy'].includes(genre))),
  comics: new Set([...fictionGenres, ...nonfictionGenres, 'Textbook', 'Technical Guide', 'Practical Guide']),
  magazines: new Set([...fictionGenres, ...nonfictionGenres, ...studiesGenres, ...guideGenres, ...informationTechnologyGenres]),
};

const gameLibraries = ['fiction', 'rpg', 'comics'] as const;
const technologyLibraries = ['it', 'studies', 'guides', 'magazines', 'nonfiction'] as const;

export const tagLibraries = {
  topic: libraryKeys,
  theme: [...gameLibraries, 'magazines'],
  region: libraryKeys,
  period: libraryKeys,
  faction: gameLibraries,
  tech: technologyLibraries,
  'tech-version': technologyLibraries,
  type: ['rpg'],
  form: ['magazines'],
  status: libraryKeys,
} satisfies Record<string, readonly LibraryKey[]>;

export const productTypes = new Set([
  'core-book', 'player-guide', 'gm-guide', 'quickstart', 'starter-set', 'sourcebook', 'setting-book',
  'adventure', 'campaign', 'adventure-anthology', 'faction-book', 'bestiary', 'rules-supplement',
  'equipment-book', 'reference', 'play-aid', 'conversion', 'errata', 'preview',
]);

export const issueForms = new Set(['periodical-issue', 'special-issue', 'supplement']);
export const statusLibraries = {
  official: gameLibraries,
  'third-party': ['rpg'],
  'fan-made': gameLibraries,
  legacy: [...technologyLibraries, 'rpg'],
  outdated: ['it', 'guides', 'studies'],
} satisfies Record<string, readonly LibraryKey[]>;

export const tagAliases = new Map([
  ['topic:ai', 'topic:artificial-intelligence'],
  ['tech:node-js', 'tech:nodejs'],
  ['tech:js', 'tech:javascript'],
  ['tech:ts', 'tech:typescript'],
  ['tech:postgres', 'tech:postgresql'],
  ['period:wwii', 'period:world-war-ii'],
  ['period:ww2', 'period:world-war-ii'],
  ['type:clanbook', 'type:faction-book'],
  ['type:tribebook', 'type:faction-book'],
  ['type:breedbook', 'type:faction-book'],
  ['type:tradition-book', 'type:faction-book'],
]);

export const customFieldLibraries = {
  game: gameLibraries,
  game_edition: gameLibraries,
  setting: gameLibraries,
  rules_system: ['rpg'],
  product_code: ['rpg'],
  literary_form: ['fiction', 'comics'],
  discipline: ['nonfiction', 'studies', 'magazines'],
  issue_number: ['magazines'],
} satisfies Record<string, readonly LibraryKey[]>;
export const customFieldKeys = Object.keys(customFieldLibraries) as (keyof typeof customFieldLibraries)[];

export const fictionForms = new Set([
  'Novel', 'Novella', 'Short Story', 'Short Story Collection', 'Anthology', 'Omnibus', 'Poetry', 'Play',
]);
export const comicsForms = new Set(['Anthology', 'Omnibus', 'Graphic Novel', 'Comic Issue', 'Comic Volume', 'Comic Strip Collection']);

export const disciplines = new Set([
  'Anthropology', 'Archaeology', 'Art History', 'Astronomy', 'Biology', 'Chemistry', 'Cognitive Science',
  'Cultural Studies', 'Earth Sciences', 'Economics', 'Education', 'Engineering', 'Environmental Science',
  'Futurology', 'Geography', 'History', 'International Relations', 'Law', 'Linguistics', 'Literary Studies',
  'Management', 'Mathematics', 'Medicine', 'Military Studies', 'Neuroscience', 'Philosophy', 'Physics',
  'Political Science', 'Psychology', 'Religious Studies', 'Sociology', 'Statistics', 'Technology',
  'Computer Science', 'Interdisciplinary',
]);
