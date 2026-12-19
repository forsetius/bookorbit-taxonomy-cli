import { ApiError } from './api-client.ts';
import type { BookOrbit } from './bookorbit.ts';
import { withJournal } from './journal.ts';
import type { MoveCheckpoint } from './move-checkpoints.ts';
import { previewMove } from './move-preview.ts';
import { sameBookFiles, verifyNormalization } from './normalization.ts';
import { fingerprint, snapshotRecord, snapshotSchema } from './records.ts';
import type { CatalogRecord } from './records.ts';
import type { LibraryKey } from './taxonomy-v1.1.ts';

interface MoveOptions {
  bookId: string;
  destination: LibraryKey;
  journalPath: string;
  resume: boolean;
}

function comparableFiles(record: CatalogRecord) {
  return { ...record, files: record.files.map((file) => ({
    ...file, name: null, role: file.role === 'primary' ? 'content' : file.role,
  })) };
}

async function observeMove(bookOrbit: BookOrbit, checkpoint: MoveCheckpoint) {
  const { before, target } = checkpoint.request;
  const { book, files, folderPath } = await bookOrbit.readImportedBook(before.source.id);
  const issues: string[] = [];
  if (book.status !== 'present' || book.libraryId !== target.libraryId ||
      (folderPath !== target.path && !files.some((file) => file.role === 'primary' && file.absolutePath === target.path))) {
    issues.push('The book has not been confirmed at the approved destination');
  }
  if (!sameBookFiles(comparableFiles(before), comparableFiles(book))) {
    issues.push('The API-reported file IDs, formats, roles, sizes or hashes differ after the move');
  }
  const verification = verifyNormalization(before, { ...book, libraryId: before.libraryId, files: before.files }, {});
  issues.push(...verification.issues.map(({ field, message }) => `${field}: ${message}`));
  const { summary } = checkpoint.finished ?? {};
  if (summary && (summary.processed !== 1 || summary.succeeded !== 1 || summary.cancelled || summary.failed || summary.skipped || summary.merged)) {
    issues.push('The BookOrbit stream did not report one successful move');
  }
  return { book, issues };
}

export async function executeMove(bookOrbit: BookOrbit, value: unknown, options: MoveOptions) {
  const snapshot = snapshotSchema.parse(value);
  bookOrbit.client.assertCredentialFree(snapshot);
  const instanceId = fingerprint(bookOrbit.client.origin);
  if (snapshot.instanceId !== instanceId) throw new Error('The snapshot came from a different BookOrbit instance');
  const before = snapshotRecord(snapshot.records, 'book', options.bookId);
  const targetMapping = snapshot.libraryMappings.find(({ key }) => key === options.destination);
  const run = {
    type: 'run' as const, schemaVersion: 1 as const, instanceId,
    planFingerprint: fingerprint({ action: 'move', source: before.source, destination: options.destination }),
    snapshotFingerprint: fingerprint(snapshot),
  };
  return withJournal(options.journalPath, run, options.resume, async (journal) => {
    const event = () => ({ moveBookId: options.bookId, at: new Date().toISOString() });
    const details = {
      schemaVersion: 1, mode: 'move-execute', snapshotId: snapshot.snapshotId, source: before.source,
      sourceLibraryId: before.libraryId, destination: options.destination, journalPath: journal.path,
    };
    const report = (
      status: 'verified' | 'conflict' | 'uncertain', issues: string[], requests: number,
      checkpoint?: MoveCheckpoint, observed?: CatalogRecord,
    ) => ({
      ...details, status, issues, ok: status === 'verified', requestAttempts: requests,
      target: checkpoint?.request.target, response: checkpoint?.response, summary: checkpoint?.finished?.summary,
      expectedFiles: before.files, observedFiles: observed?.files,
    });
    let checkpoint = journal.moveCheckpoints.get(options.bookId);
    if (checkpoint && (checkpoint.request.before.source.fingerprint !== before.source.fingerprint ||
        checkpoint.request.target.libraryId !== targetMapping?.library?.id ||
        checkpoint.request.target.folderId !== targetMapping?.folderId)) {
      throw new Error('The saved move does not match the approved snapshot');
    }

    let requests = 0;
    if (!checkpoint) {
      const preview = await previewMove(bookOrbit, snapshot, options.bookId, options.destination);
      if (preview.status !== 'ready' || !('target' in preview) ||
          preview.target.libraryId !== targetMapping?.library?.id || preview.target.folderId !== targetMapping?.folderId) {
        return report('conflict', preview.issues.length ? preview.issues : ['A move without warnings to the exported destination is required'], 0);
      }
      const ready = preview.preview.ready[0];
      if (!ready) return report('conflict', ['BookOrbit did not return the planned destination path'], 0);
      const target = { ...preview.target, path: ready.targetPath };
      const current = await bookOrbit.get('book', options.bookId);
      if (current.source.fingerprint !== before.source.fingerprint) {
        return report('conflict', ['The book changed after the move preview'], 0);
      }
      bookOrbit.client.assertCredentialFree(target);
      await journal.record({ ...event(), type: 'move-requested', before, target });
      requests++;
      try {
        const summary = await bookOrbit.client.moveBook(options.bookId, target, async (response) => {
          await journal.record({ ...event(), type: 'move-response', ...response });
        });
        if (summary) await journal.record({ ...event(), type: 'move-finished', summary });
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
      }
      checkpoint = journal.moveCheckpoints.get(options.bookId);
    }
    if (!checkpoint) throw new Error('The move request was not saved');
    try {
      const { book, issues } = await observeMove(bookOrbit, checkpoint);
      if (issues.length) return report(checkpoint.verified ? 'conflict' : 'uncertain', issues, requests, checkpoint, book);
      if (!checkpoint.verified) await journal.record({ ...event(), type: 'move-verified', fingerprint: book.source.fingerprint });
      return report('verified', [], requests, checkpoint, book);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      return report('uncertain', [error.message], requests, checkpoint);
    }
  });
}
