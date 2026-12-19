import type { BookOrbit } from './bookorbit.ts';
import { mapLibraries } from './discovery.ts';
import { fingerprint, snapshotRecord, snapshotSchema } from './records.ts';
import type { LibraryKey } from './taxonomy-v1.1.ts';

export async function previewMove(bookOrbit: BookOrbit, value: unknown, bookId: string, destination: LibraryKey) {
  const snapshot = snapshotSchema.parse(value);
  bookOrbit.client.assertCredentialFree(snapshot);
  if (snapshot.instanceId !== fingerprint(bookOrbit.client.origin)) throw new Error('The snapshot came from a different BookOrbit instance');
  const before = snapshotRecord(snapshot.records, 'book', bookId);
  const details = {
    schemaVersion: 1, mode: 'move-preview', wroteToBookOrbit: false, snapshotId: snapshot.snapshotId,
    source: before.source, sourceLibraryId: before.libraryId, destination, files: before.files,
  };
  const [current, libraries] = await Promise.all([bookOrbit.get('book', bookId), bookOrbit.libraries()]);
  if (current.source.fingerprint !== before.source.fingerprint) {
    return { ...details, status: 'conflict', issues: ['The book has changed since export'], ok: false };
  }
  const mapping = mapLibraries(libraries).find((entry) => entry.key === destination);
  if (!mapping?.library || !mapping.folderId || mapping.issues.length || mapping.library.readOnly) {
    return { ...details, status: 'conflict', issues: ['The destination folder is unavailable or read-only'], ok: false };
  }
  const target = { libraryId: mapping.library.id, folderId: mapping.folderId };
  const preview = await bookOrbit.client.previewBookMove(bookId, target);
  const [ready] = preview.ready;
  if (preview.targetLibraryId !== target.libraryId || preview.targetFolderId !== target.folderId || preview.totalSelected !== 1 ||
      [...preview.ready, ...preview.collisions, ...preview.ineligible].some((entry) => entry.bookId !== Number(bookId))) {
    return { ...details, status: 'conflict', issues: ['BookOrbit did not preview the exact requested book and folder'], ok: false };
  }
  const warnings = preview.warnings;
  const needsReview = preview.requiresReview || warnings.crossDevice || warnings.layout !== null ||
    warnings.accessLosers > 0 || warnings.koboImpact > 0 || warnings.formatMismatches.length > 0;
  const status = preview.collisionCount > 0 || preview.ineligibleCount > 0 ? 'conflict'
    : preview.alreadyInTargetCount === 1 ? 'unchanged'
      : preview.readyCount !== 1 || preview.ready.length !== 1 || ready?.bookId !== Number(bookId) ? 'conflict'
        : needsReview ? 'review-required' : 'ready';
  return {
    ...details, target, status, preview,
    issues: status === 'conflict' ? ['BookOrbit reported a collision, an ineligible book or no eligible placement'] : [],
    ok: status === 'ready' || status === 'unchanged',
  };
}
