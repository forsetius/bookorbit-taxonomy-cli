import type { CatalogRecord, Metadata, RecordKind } from './records.ts';

export interface Candidate {
  kind: RecordKind;
  id: string;
  libraryId?: number | null;
  metadata: Metadata;
}

function normalizeName(value: string) {
  return value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function isbn13(value: string) {
  const clean = value.toUpperCase().replace(/[\s-]/g, '');
  if (/^(978|979)\d{10}$/.test(clean)) return clean;
  if (!/^\d{9}[0-9X]$/.test(clean)) return undefined;
  const stem = `978${clean.slice(0, 9)}`;
  const sum = [...stem].reduce((total, digit, index) => total + Number(digit) * (index % 2 === 0 ? 1 : 3), 0);
  return `${stem}${(10 - sum % 10) % 10}`;
}

function keys(metadata: Metadata) {
  const values = new Set<string>();
  for (const raw of [metadata.isbn13, metadata.isbn10]) {
    const isbn = raw && isbn13(raw);
    if (isbn) values.add(`isbn:${isbn}`);
  }
  if (metadata.hardcoverEditionId) values.add(`hardcover-edition:${metadata.hardcoverEditionId}`);
  if (metadata.hardcoverId) values.add(`hardcover-work:${metadata.hardcoverId}`);
  if (metadata.openLibraryId) values.add(`openlibrary:${metadata.openLibraryId}`);
  const title = normalizeName(metadata.title ?? '');
  for (const author of metadata.authors ?? []) {
    const name = normalizeName(author);
    if (title && name) values.add(`title-author:${title} / ${name}`);
  }
  return values;
}

function summary(candidate: Candidate) {
  const { kind, id, libraryId, metadata } = candidate;
  const { title, authors, language, publisher, publishedYear, editionName, seriesName, seriesIndex } = metadata;
  return { kind, id, libraryId, title, authors, language, publisher, publishedYear, editionName, seriesName, seriesIndex };
}

export function asCandidate(record: CatalogRecord): Candidate {
  return { ...record.source, libraryId: record.libraryId, metadata: record.metadata };
}

export class DuplicateIndex {
  readonly #groups = new Map<string, Map<string, ReturnType<typeof summary>>>();

  add(candidate: Candidate): void {
    const reference = `${candidate.kind}:${candidate.id}`;
    const entry = summary(candidate);
    for (const signal of keys(candidate.metadata)) {
      let group = this.#groups.get(signal);
      if (!group) {
        group = new Map();
        this.#groups.set(signal, group);
      }
      group.set(reference, entry);
    }
  }

  merge(index: DuplicateIndex): void {
    for (const [signal, candidates] of index.#groups) {
      const group = this.#groups.get(signal) ?? new Map<string, ReturnType<typeof summary>>();
      for (const [reference, candidate] of candidates) group.set(reference, candidate);
      this.#groups.set(signal, group);
    }
  }

  matches(candidate: Candidate) {
    const matches = [];
    for (const signal of keys(candidate.metadata)) {
      const group = this.#groups.get(signal);
      if (!group) continue;
      const candidates = [...group.values()].filter((entry) => entry.kind !== candidate.kind || entry.id !== candidate.id);
      if (candidates.length) matches.push({ signal, candidates });
    }
    return matches;
  }

  *groups() {
    for (const [signal, group] of this.#groups) {
      if (group.size > 1) yield { signal, candidates: [...group.values()] };
    }
  }
}
