import { posix } from 'node:path';
import { ApiError } from './api-client.ts';
import type { BookOrbit, Library } from './bookorbit.ts';
import { inspectImportTarget } from './import-policy.ts';
import { finalizedBookId, mayHaveFinalized } from './import-checkpoints.ts';
import { importFilesMatch } from './import-recovery.ts';
import { withJournal } from './journal.ts';
import { sameBookFiles, verifyNormalization } from './normalization.ts';
import { canonicalJson, fingerprint, recordFingerprint, snapshotSchema } from './records.ts';
import type { CatalogRecord, RecordKind } from './records.ts';

interface AttachOptions {
  dockId: string;
  bookId: string;
  evidence?: string;
  journalPath?: string;
  resume: boolean;
}

function snapshotRecord(records: CatalogRecord[], kind: RecordKind, recordId: string) {
  const matches = records.filter(({ source }) => source.kind === kind && source.id === recordId);
  const [record] = matches;
  if (!record || matches.length !== 1) throw new Error(`The snapshot must contain exactly one ${kind} record #${recordId}`);
  const { source, ...fields } = record;
  if (recordFingerprint({ kind, id: recordId }, fields) !== source.fingerprint) throw new Error('The saved snapshot record changed');
  return record;
}

function containingFolder(library: Library, path: string | null | undefined) {
  if (!path || !posix.isAbsolute(path)) return undefined;
  const matches = library.folders.filter((folder) => {
    const relative = posix.relative(folder.path, path);
    return !!relative && relative !== '..' && !relative.startsWith('../') && !posix.isAbsolute(relative);
  });
  return matches.length === 1 ? matches[0] : undefined;
}

const clean = (value: string) => value.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
const languageNames = ['en', 'pl'].map((locale) => new Intl.DisplayNames(locale, { type: 'language', fallback: 'none' }));

function languageLabels(value: string) {
  const labels = [clean(value)];
  if (/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(labels[0] ?? '')) {
    try {
      for (const names of languageNames) {
        const label = names.of(value.trim());
        if (label) labels.push(clean(label));
      }
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
    }
  }
  return labels;
}

function editionIssue(dock: CatalogRecord, target: CatalogRecord, evidence?: string) {
  const first = dock.metadata;
  const second = target.metadata;
  const authors = (values?: string[]) => canonicalJson(values?.map(clean).sort());
  if (!first.title || !second.title || clean(first.title) !== clean(second.title) ||
      !first.authors?.length || authors(first.authors) !== authors(second.authors)) {
    return 'Title or authors do not identify the same work';
  }
  if (first.language && second.language) {
    const expected = new Set(languageLabels(first.language));
    if (!languageLabels(second.language).some((label) => expected.has(label))) return 'The editions differ in language';
  }
  for (const field of ['publishedYear', 'editionName', 'hardcoverEditionId'] as const) {
    if (first[field] != null && second[field] != null && first[field] !== second[field]) {
      return `The editions differ in ${field}`;
    }
  }
  const conflicting = ['isbn10', 'isbn13'] as const;
  if ((!conflicting.some((field) => first[field] && first[field] === second[field]) ||
      conflicting.some((field) => first[field] && second[field] && first[field] !== second[field])) && !evidence?.trim()) {
    return 'Matching editions need a shared ISBN or explicit edition evidence';
  }
  return undefined;
}

const isContent = (file: CatalogRecord['files'][number]) => file.role === 'primary' || file.role === 'content';

function formatIssue(dock: CatalogRecord, book: CatalogRecord, library: Library) {
  const original = new Set(book.files.filter(isContent).map((file) => file.format?.toLowerCase()));
  const allowed = new Set(library.allowedFormats?.map((format) => format.toLowerCase()));
  const incoming = dock.files.filter(isContent);
  if (!incoming.length || incoming.some((file) => !file.format || original.has(file.format.toLowerCase()) ||
      (allowed.size && !allowed.has(file.format.toLowerCase())))) return 'The incoming content format is unknown, already present or excluded';
  const names = new Set(book.files.map((file) => file.name?.normalize('NFC').toLowerCase()));
  for (const file of dock.files) {
    const name = file.name;
    if (file.format === 'pobi' || name?.toLowerCase().endsWith('.pobi')) return 'POBI requires format review';
    if (isContent(file)) continue;
    if (!name || name !== name.trim() || name.startsWith('.') || name.length > 255 || /[/\\:*?"<>|\x00-\x1f\x7f]/.test(name)) {
      return 'An incoming sidecar name cannot be safely predicted';
    }
    const key = name.normalize('NFC').toLowerCase();
    if (names.has(key)) return 'An incoming sidecar would collide with another file';
    names.add(key);
  }
  return undefined;
}

async function observeAttach(bookOrbit: BookOrbit, dock: CatalogRecord, before: CatalogRecord) {
  let liveDock: boolean;
  try {
    await bookOrbit.get('dock', dock.source.id);
    liveDock = true;
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 404) throw error;
    liveDock = false;
  }
  const observed = await bookOrbit.get('book', before.source.id);
  const existingIds = new Set(before.files.map((file) => file.id));
  const original = observed.files.filter((file) => existingIds.has(file.id));
  const added = observed.files.filter((file) => !existingIds.has(file.id));
  const normalizedFiles = (files: CatalogRecord['files']) => files.map((file) => ({
    ...file, role: file.role === 'primary' ? 'content' : file.role,
  }));
  const filesPreserved = sameBookFiles(
    { ...before, files: normalizedFiles(before.files) },
    { ...observed, files: normalizedFiles(original) },
  );
  const metadata = verifyNormalization(before, { ...observed, files: before.files }, {});
  return {
    observed,
    issues: [
      ...(liveDock ? ['Source is still in the Dock'] : []),
      ...(!filesPreserved ? ['Existing files differ from the approved snapshot'] : []),
      ...(!importFilesMatch(dock, { ...observed, files: added }) ? ['Added files differ from the approved Dock unit'] : []),
      ...metadata.issues.map(({ field, message }) => `${field}: ${message}`),
    ],
  };
}

export async function attachFormat(bookOrbit: BookOrbit, value: unknown, options: AttachOptions) {
  const snapshot = snapshotSchema.parse(value);
  bookOrbit.client.assertCredentialFree([snapshot, options.evidence]);
  const instanceId = fingerprint(bookOrbit.client.origin);
  if (snapshot.instanceId !== instanceId) throw new Error('The snapshot came from a different BookOrbit instance');
  const dock = snapshotRecord(snapshot.records, 'dock', options.dockId);
  const book = snapshotRecord(snapshot.records, 'book', options.bookId);
  const details = {
    schemaVersion: 1, snapshotId: snapshot.snapshotId, source: dock.source, destination: book.source, libraryId: book.libraryId,
    evidence: options.evidence, expectedFiles: [...book.files, ...dock.files],
  };
  type Status = 'ready' | 'conflict' | 'uncertain' | 'verified';
  const report = (status: Status, issues: string[], requests = 0, observed?: CatalogRecord, targetPath?: string) => ({
    ...details, mode: options.journalPath ? 'execute' : 'dry-run', status, issues, requestAttempts: requests,
    targetPath, wroteToBookOrbit: !options.journalPath ? false : undefined,
    observedFiles: observed?.files, ok: status === 'ready' || status === 'verified',
  });

  async function preflight() {
    const [current, destination, libraries] = await Promise.all([
      bookOrbit.readDockSource(options.dockId), bookOrbit.readImportedBook(options.bookId), bookOrbit.libraries(),
    ]);
    if (current.record.source.fingerprint !== dock.source.fingerprint || destination.book.source.fingerprint !== book.source.fingerprint) {
      return { issue: 'Dock source or destination book changed since export' };
    }
    const library = libraries.find(({ id }) => id === book.libraryId);
    const folder = library && containingFolder(library, destination.folderPath);
    if (!library || !folder || destination.book.status !== 'present' || library.organizationMode !== 'book_per_folder') {
      return { issue: 'The destination must be a present book in its own folder' };
    }
    if (dock.status !== 'ready' || dock.hasError || (dock.holdReason && dock.holdReason !== 'duplicate') ||
        (dock.libraryId != null && dock.libraryId !== library.id) || (dock.folderId != null && dock.folderId !== folder.id)) {
      return { issue: 'The Dock item is held, failed or assigned elsewhere' };
    }
    const issue = editionIssue(dock, book, options.evidence) ?? formatIssue(dock, book, library);
    if (issue) return { issue };
    const configuration = await inspectImportTarget(bookOrbit, dock, library);
    if (configuration.issues.length) return { issue: configuration.issues.map(({ message }) => message).join('. ') };
    const target = { libraryId: library.id, folderId: folder.id };
    const preview = await bookOrbit.client.previewDockImport(options.dockId, target, options.bookId);
    const [candidate] = preview.items;
    if (preview.total !== 1 || preview.ready !== 1 || preview.truncated || preview.items.length !== 1 ||
        candidate?.fileId !== Number(options.dockId) || candidate.libraryId !== target.libraryId ||
        candidate.status !== 'ready' || candidate.joinsBook?.bookId !== Number(options.bookId) ||
        (candidate.existingBookId != null && candidate.existingBookId !== Number(options.bookId))) {
      return { issue: 'BookOrbit did not preview an attachment to the exact approved book' };
    }
    return { current, target, targetPath: candidate.newName ?? undefined };
  }

  if (!options.journalPath) {
    const result = await preflight();
    return result.issue ? report('conflict', [result.issue]) : report('ready', [], 0, undefined, result.targetPath);
  }
  const run = {
    type: 'run' as const, schemaVersion: 1 as const, instanceId,
    planFingerprint: fingerprint({ action: 'attach', source: dock.source, destination: book.source, evidence: options.evidence }),
    snapshotFingerprint: fingerprint(snapshot),
  };
  return withJournal(options.journalPath, run, options.resume, async (journal) => {
    const event = () => ({ dockId: options.dockId, at: new Date().toISOString() });
    const checkpoint = journal.dockCheckpoints.get(options.dockId);
    if (checkpoint && (checkpoint.stage.before.source.fingerprint !== dock.source.fingerprint ||
        checkpoint.stage.joinTarget?.source.fingerprint !== book.source.fingerprint)) {
      throw new Error('The saved attachment does not match the approved snapshot');
    }
    let requests = 0;
    if (!checkpoint?.finalizing) {
      const { current, target, issue } = await preflight();
      if (!current || !target) return report('conflict', [issue]);
      if (checkpoint && canonicalJson(checkpoint.stage.target) !== canonicalJson(target)) {
        return report('conflict', ['The destination folder changed since the saved attachment']);
      }
      if (!checkpoint) await journal.record({
        ...event(), type: 'dock-stage-requested', before: current.record, target, joinTarget: book,
        selectedFingerprint: fingerprint(current.selectedMetadata),
        unchangedLayersFingerprint: fingerprint([current.embeddedMetadata, current.fetchedMetadata]),
      });
      if (!checkpoint?.staged) await journal.record({ ...event(), type: 'dock-staged', fingerprint: dock.source.fingerprint });
      await journal.record({ ...event(), type: 'dock-finalize-requested' });
      requests++;
      try {
        const answer = await bookOrbit.client.finalizeDockFile(options.dockId, target, options.bookId);
        await journal.record({ ...event(), type: 'dock-finalize-response', ...answer });
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        await journal.record({ ...event(), type: 'dock-finalize-response', httpStatus: error.status });
      }
    }
    const saved = journal.dockCheckpoints.get(options.dockId);
    const observed = await observeAttach(bookOrbit, dock, book);
    if (observed.issues.length) return report(saved?.verified ? 'conflict' : 'uncertain', observed.issues, requests, observed.observed);
    if (!finalizedBookId(saved)) {
      if (!mayHaveFinalized(saved)) {
        return report('uncertain', ['The BookOrbit response did not confirm the requested attachment'], requests, observed.observed);
      }
      await journal.record({ ...event(), type: 'dock-finalize-reconciled', bookId: book.source.id,
        fingerprint: observed.observed.source.fingerprint });
    }
    if (!saved?.verified) await journal.record({ ...event(), type: 'dock-verified', book: observed.observed });
    return report('verified', [], requests, observed.observed);
  });
}
