import { posix } from 'node:path';
import { ApiError } from './api-client.ts';
import type { BookOrbit } from './bookorbit.ts';
import type { DockCheckpoint, DockRecoveryEvidence } from './import-checkpoints.ts';
import { proposedMetadata } from './plan.ts';
import type { Change } from './plan.ts';
import { canonicalJson } from './records.ts';
import type { CatalogRecord, Metadata } from './records.ts';

type ImportItem = Extract<Change, { decision: 'import' }>;

function fileKind(file: CatalogRecord['files'][number]) {
  const format = file.format ?? file.name?.match(/\.([^.]+)$/)?.[1];
  return canonicalJson([file.role === 'primary' ? 'content' : file.role, format?.toLowerCase()]);
}

export function importFilesMatch(source: CatalogRecord, book: CatalogRecord) {
  if (source.files.length !== book.files.length) return false;
  const remaining = book.files.slice();
  const expected = source.files.slice().sort((first, second) =>
    Number(first.sizeBytes === null) - Number(second.sizeBytes === null));
  for (const file of expected) {
    const index = remaining.findIndex((observed) => fileKind(file) === fileKind(observed) &&
      (file.sizeBytes === null || file.sizeBytes === observed.sizeBytes) &&
      (!file.reportedHash || !observed.reportedHash || file.reportedHash === observed.reportedHash));
    if (index < 0) return false;
    remaining.splice(index, 1);
  }
  return true;
}

export function plannedImportPath(folderPath: string | undefined, newName: string | undefined) {
  if (!folderPath || !posix.isAbsolute(folderPath) || !newName || posix.isAbsolute(newName) ||
      newName.includes('\\') || newName.split('/').some((part) => !part || part === '.' || part === '..')) return undefined;
  return posix.join(folderPath, newName);
}

function sameEdition(expected: Metadata, actual: Metadata) {
  const authorKey = (names: string[] | undefined) => canonicalJson(names?.map((name) => name.trim().normalize('NFC')).sort());
  return !!expected.title && !!expected.authors?.length &&
    expected.title.trim().normalize('NFC') === actual.title?.trim().normalize('NFC') &&
    authorKey(expected.authors) === authorKey(actual.authors) &&
    (!expected.isbn10 || expected.isbn10 === actual.isbn10) &&
    (!expected.isbn13 || expected.isbn13 === actual.isbn13) &&
    (!expected.language || expected.language === actual.language) &&
    (!expected.publishedYear || expected.publishedYear === actual.publishedYear);
}

export async function recoverImport(
  bookOrbit: BookOrbit, item: ImportItem, stage: DockCheckpoint['stage'], recovery: DockRecoveryEvidence,
) {
  try {
    await bookOrbit.get('dock', item.source.id);
    return undefined;
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 404) throw error;
  }

  const source = stage.before;
  if (!source.files.length || source.files.some((file) => file.sizeBytes == null || (!file.format && !file.name))) return undefined;
  const expected = proposedMetadata(item, source);
  const existing = new Set(recovery.existingBookIds);
  const matches: CatalogRecord[] = [];
  for await (const card of bookOrbit.bookCards(stage.target.libraryId)) {
    const bookId = String(card.id);
    if (existing.has(bookId)) continue;
    const { book, folderPath, files } = await bookOrbit.readImportedBook(bookId);
    if (book.libraryId === stage.target.libraryId && book.status === 'present' &&
        (folderPath === posix.dirname(recovery.primaryPath) || folderPath === recovery.primaryPath) &&
        files.some((file) => file.role === 'primary' && file.absolutePath === recovery.primaryPath) &&
        sameEdition(expected, book.metadata) && importFilesMatch(source, book)) {
      matches.push(book);
    }
  }
  return matches.length === 1 ? matches[0] : undefined;
}
