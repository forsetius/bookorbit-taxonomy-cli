import {
  comicsForms, customFieldLibraries, disciplines, fictionForms, genresByLibrary, issueForms,
  productTypes, statusLibraries, tagAliases, tagLibraries,
} from './taxonomy-v1.1.ts';
import type { LibraryKey } from './taxonomy-v1.1.ts';

export interface TaxonomyValues {
  genres: string[];
  tags: string[];
  customFields: Record<string, string | number | boolean | null>;
}

export interface TaxonomyIssue {
  field: string;
  message: string;
}

const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const versionPattern = /^\d+(?:\.\d+)*(?:-[a-z0-9]+(?:-[a-z0-9]+)*)?$/;

function lookup<Value>(record: Record<string, Value>, key: string): Value | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function duplicates(values: string[]): string[] {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const value of values) {
    const normalized = value.toLowerCase();
    if (seen.has(normalized)) repeated.add(value);
    seen.add(normalized);
  }
  return [...repeated];
}

function validateTags(library: LibraryKey, tags: string[]): TaxonomyIssue[] {
  const messages = duplicates(tags).map((tag) => `Duplicate tag: ${tag}`);
  const technologies = tags.filter((tag) => tag.startsWith('tech:')).map((tag) => tag.slice('tech:'.length));
  for (const tag of tags) {
    const [prefix = '', slug = '', extra] = tag.split(':');
    const libraries = lookup<readonly LibraryKey[]>(tagLibraries, prefix);
    if (!libraries || extra !== undefined || !slug || (!(prefix === 'tech-version') && !slugPattern.test(slug))) {
      messages.push(`Invalid tag: ${tag}`);
      continue;
    }
    const canonical = tagAliases.get(tag);
    if (canonical) messages.push(`Use ${canonical} in place of ${tag}`);
    if (!libraries.includes(library)) messages.push(`Tag prefix is outside the scope of ${library}: ${tag}`);
    if (prefix === 'type' && !productTypes.has(slug)) messages.push(`Unknown RPG product type: ${tag}`);
    if (prefix === 'form' && !issueForms.has(slug)) messages.push(`Unknown periodical form: ${tag}`);
    if (prefix === 'status' && !lookup<readonly LibraryKey[]>(statusLibraries, slug)?.includes(library)) {
      messages.push(`Unsupported status for ${library}: ${tag}`);
    }
    if (prefix === 'tech-version' && !technologies.some((technology) =>
      slugPattern.test(technology) && slug.startsWith(`${technology}-`) && versionPattern.test(slug.slice(technology.length + 1)),
    )) {
      messages.push(`Technology version requires a matching tech tag and an explicit version: ${tag}`);
    }
  }
  const mutuallyExclusiveGroups = [
    ['status:official', 'status:third-party', 'status:fan-made'],
    ['status:legacy', 'status:outdated'],
  ];
  for (const group of mutuallyExclusiveGroups) {
    const conflicting = group.filter((tag) => tags.includes(tag));
    if (conflicting.length > 1) messages.push(`Conflicting statuses: ${conflicting.join(', ')}`);
  }
  return messages.map((message) => ({ field: 'tags', message }));
}

export function validateTaxonomy(library: LibraryKey, taxonomy: TaxonomyValues): TaxonomyIssue[] {
  const { genres, tags, customFields } = taxonomy;
  const issues: TaxonomyIssue[] = [];
  if (genres.length > 4) issues.push({ field: 'genres', message: 'A record can have at most four genres' });
  for (const genre of duplicates(genres)) issues.push({ field: 'genres', message: `Duplicate genre: ${genre}` });
  for (const genre of genres) {
    if (!genresByLibrary[library].has(genre)) issues.push({ field: 'genres', message: `Unknown genre for ${library}: ${genre}` });
  }

  for (const [key, value] of Object.entries(customFields)) {
    const field = `customFields.${key}`;
    const libraries = lookup<readonly LibraryKey[]>(customFieldLibraries, key);
    if (!libraries?.includes(library)) {
      issues.push({ field, message: `Unsupported field for ${library}: ${key}` });
      continue;
    }
    if (value === null) continue;
    if (typeof value !== 'string' || value.trim() !== value || !value || /^(unknown|n\/a|-)$/i.test(value)) {
      issues.push({ field, message: 'Use a single known text value or null' });
      continue;
    }
    if (key === 'literary_form' && !(library === 'fiction' ? fictionForms : comicsForms).has(value)) {
      issues.push({ field, message: `Unknown literary form for ${library}: ${value}` });
    }
    if (key === 'discipline' && (!disciplines.has(value) || (library === 'magazines' && value === 'Computer Science'))) {
      issues.push({ field, message: `Unknown discipline for ${library}: ${value}` });
    }
  }
  if (customFields.game_edition && !customFields.game) {
    issues.push({ field: 'customFields.game_edition', message: 'Game Edition requires a known Game' });
  }
  return [...issues, ...validateTags(library, tags)];
}
