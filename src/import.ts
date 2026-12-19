import { z } from 'zod';
import { ApiError, isExplicitWriteRejection } from './api-client.ts';
import type { BookOrbit } from './bookorbit.ts';
import { mapLibraries } from './discovery.ts';
import { finalizationRecovery, finalizedBookId } from './import-checkpoints.ts';
import type { DockCheckpoint, DockEvent } from './import-checkpoints.ts';
import { importFilesMatch, plannedImportPath, recoverImport } from './import-recovery.ts';
import { prepareNormalization, sameBookFiles, verifyNormalization } from './normalization.ts';
import type { Change, Plan, PlanIssue } from './plan.ts';
import { compareChange, taxonomyLockFields } from './plan.ts';
import { dryRun, resolveCustomField } from './preflight.ts';
import { canonicalJson, fingerprint, snapshotSchema } from './records.ts';
import type { CatalogRecord, Metadata } from './records.ts';

type ImportItem = Extract<Change, { decision: 'import' }>;
type Snapshot = z.infer<typeof snapshotSchema>;
type DockSource = Awaited<ReturnType<BookOrbit['readDockSource']>>;
type ImportStatus = 'verified' | 'pending' | 'deferred' | 'conflict' | 'failed' | 'uncertain';
interface ImportResult {
  status: ImportStatus;
  issues?: PlanIssue[];
  bookId?: string;
  httpStatus?: number;
  expectedFiles?: CatalogRecord['files'];
  observedFiles?: CatalogRecord['files'];
  observedFingerprint?: string;
  fileCount?: number;
  changedFields?: string[];
  changes?: ReturnType<typeof compareChange>;
  recoveredFinalization?: boolean;
}
type ImportObservation = Omit<ImportResult, 'status'> & { status: Exclude<ImportStatus, 'deferred'> };

function isStaged(intent: DockCheckpoint['stage'], current: DockSource) {
  const { before, target, selectedFingerprint } = intent;
  const { record, selectedMetadata } = current;
  return record.libraryId === target.libraryId && record.folderId === target.folderId &&
    record.status === 'ready' && !record.holdReason && !record.hasError && record.dockId === before.dockId &&
    sameBookFiles(record, before) && fingerprint(selectedMetadata) === selectedFingerprint &&
    fingerprint([current.embeddedMetadata, current.fetchedMetadata]) === intent.unchangedLayersFingerprint;
}

function selectedForImport(item: ImportItem, source: DockSource) {
  // The manual finalizer uses selected metadata in place of the embedded layer.
  const selected: Record<string, unknown> = {
    ...source.embeddedMetadata, ...source.fetchedMetadata, ...source.selectedMetadata,
    ...item.metadataPatch, genres: item.taxonomy.genres, tags: item.taxonomy.tags,
  };
  // A looked-up cover should not become an explicit user selection.
  if (!Object.hasOwn(source.selectedMetadata ?? {}, 'coverUrl')) delete selected.coverUrl;
  if (typeof selected.seriesIndex === 'number') selected.seriesIndex = String(selected.seriesIndex);
  if (Object.hasOwn(selected, 'externalProviderIds') && !Object.hasOwn(selected, 'externalProviderLinks')) {
    selected.externalProviderLinks = null;
  }
  return selected;
}

const nativeBibliography = [
  'title', 'subtitle', 'authors', 'narrators', 'description', 'publisher', 'language', 'publishedDate',
  'publishedYear', 'originalPublishedYear', 'pageCount', 'isbn10', 'isbn13', 'seriesName', 'seriesIndex',
] as const;

function preservedBibliography(item: ImportItem, before: CatalogRecord, book: CatalogRecord) {
  const issues: PlanIssue[] = [];
  for (const field of nativeBibliography) {
    const expected = before.metadata[field];
    if (expected == null || Object.hasOwn(item.metadataPatch ?? {}, field)) continue;
    // BookOrbit derives the year from an explicitly changed date.
    if (field === 'publishedYear' && Object.hasOwn(item.metadataPatch ?? {}, 'publishedDate')) continue;
    const actual = book.metadata[field];
    // Dock can carry a provider's zero page count. Finalization stores it as unknown.
    if (field === 'pageCount' && expected === 0 && actual === null) continue;
    if (canonicalJson(expected) !== canonicalJson(actual) &&
        !(field === 'seriesIndex' && actual != null && String(actual) === String(expected))) {
      issues.push({ field, message: 'A bibliographic value outside the plan differs from the Dock source' });
    }
  }
  return issues;
}

function metadataIssues(item: ImportItem, book: CatalogRecord) {
  const issues: PlanIssue[] = [];
  for (const [field, expected] of Object.entries({ ...item.metadataPatch, genres: item.taxonomy.genres, tags: item.taxonomy.tags })) {
    const observed = book.metadata[field as keyof Metadata];
    const matches = (field === 'genres' || field === 'tags') && Array.isArray(observed) && Array.isArray(expected)
      ? canonicalJson(observed.slice().sort()) === canonicalJson(expected.slice().sort())
      : canonicalJson(observed) === canonicalJson(expected);
    if (!matches) issues.push({ field, message: 'The current value differs from the approved import plan' });
  }
  for (const [key, expected] of Object.entries(item.taxonomy.customFields)) {
    const value = book.customMetadata?.find((field) => field.key === key && field.type === 'text')?.value ?? null;
    if (book.customMetadata === undefined || value !== expected) {
      issues.push({ field: `customFields.${key}`, message: 'The current value differs from the approved import plan' });
    }
  }
  for (const field of taxonomyLockFields) {
    const expected = item.locks?.[field];
    if (expected !== undefined && book.lockedFields?.includes(field) !== expected) {
      issues.push({ field: `locks.${field}`, message: 'The current lock differs from the approved import plan' });
    }
  }
  return issues;
}

async function observeRecord(bookOrbit: Pick<BookOrbit, 'get'>, kind: 'book' | 'dock', recordId: string) {
  try {
    return { record: await bookOrbit.get(kind, recordId) };
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    return { error };
  }
}

async function observeImport(
  bookOrbit: Pick<BookOrbit, 'get'>, item: ImportItem, checkpoint: DockCheckpoint,
): Promise<{ book?: CatalogRecord; result: ImportObservation }> {
  const bookId = finalizedBookId(checkpoint);
  if (!bookId) return {
    result: checkpoint.finalizing ? uncertainFinalization(checkpoint) : { status: 'pending' as const },
  };
  const { record: book, error } = await observeRecord(bookOrbit, 'book', bookId);
  const changes = compareChange(item, checkpoint.stage.before, book);
  const result = {
    bookId, httpStatus: checkpoint.finalization?.httpStatus, expectedFiles: checkpoint.stage.before.files,
    observedFiles: book?.files, fileCount: book?.files.length, observedFingerprint: book?.source.fingerprint,
    changes, changedFields: changes.map(({ field }) => field), recoveredFinalization: checkpoint.recovered ? true : undefined,
  };
  if (!book) return { result: { ...result, status: 'uncertain' as const, issues: [{ field: 'bookId', message: error.message }] } };
  if (checkpoint.recovered && !checkpoint.post && !checkpoint.verified &&
      book.source.fingerprint !== checkpoint.recovered.fingerprint) {
    return { result: { ...result, status: 'conflict' as const, issues: [
      { field: 'bookId', message: 'The recovered book changed before its metadata could be reconciled' },
    ] } };
  }
  if (book.libraryId !== checkpoint.stage.target.libraryId || !importFilesMatch(checkpoint.stage.before, book)) {
    return { result: { ...result, status: 'conflict' as const, issues: [
      { field: 'source.files', message: 'Imported library or API-reported file roles, formats or sizes differ from the approved Dock unit' },
    ] } };
  }
  const dock = await observeRecord(bookOrbit, 'dock', item.source.id);
  if (dock.error?.status !== 404) {
    return { result: { ...result, status: 'uncertain' as const, issues: [
      { field: 'source', message: dock.error?.message ?? 'The Dock item remains visible after finalization' },
    ] } };
  }
  const preservationIssues = preservedBibliography(item, checkpoint.stage.before, book);
  if (preservationIssues.length) return { result: { ...result, status: 'conflict' as const, issues: preservationIssues } };
  const issues = metadataIssues(item, book);
  const baseline = checkpoint.post?.before ?? checkpoint.verified?.book;
  if (baseline) issues.push(...verifyNormalization(baseline, book, checkpoint.post?.patch ?? {}, checkpoint.post?.lockedFields).issues);
  if (!issues.length) return { book, result: { ...result, status: 'verified' as const } };
  if (!checkpoint.verified && isExplicitWriteRejection(checkpoint.postResponse?.httpStatus) &&
      book.source.fingerprint === checkpoint.post?.before.source.fingerprint) {
    return { book, result: { ...result, status: 'failed', issues: [{
      field: 'customMetadata', message: `BookOrbit rejected the post-import update (HTTP ${checkpoint.postResponse?.httpStatus}). The book is unchanged.`,
    }] } };
  }
  const status = checkpoint.verified ? 'conflict' : checkpoint.post ? 'uncertain' : 'pending';
  return { book, result: { ...result, status, issues } };
}

function uncertainFinalization(checkpoint: DockCheckpoint): ImportObservation {
  const { httpStatus, result, jobId } = checkpoint.finalization ?? {};
  const entry = result?.results.find((file) => file.fileId === Number(checkpoint.stage.dockId));
  const detail = httpStatus === 202 ? `HTTP 202 has no confirmed terminal result${jobId === undefined ? '' : ` (job ${jobId})`}`
    : checkpoint.finalization?.existingTarget ? 'BookOrbit reported an already existing book ID'
      : entry?.success === false ? 'BookOrbit returned a failed item result'
        : 'No unambiguous terminal success and new book ID were recorded';
  return {
    status: 'uncertain', httpStatus,
    issues: [{ field: 'finalization', message: `${detail}. Reconcile this import in BookOrbit before taking further action.` }],
  };
}

export async function verifyImport(
  bookOrbit: Pick<BookOrbit, 'get'>, item: ImportItem, checkpoint?: DockCheckpoint,
): Promise<ImportObservation> {
  if (!checkpoint?.finalizing) {
    const observed = await observeRecord(bookOrbit, 'dock', item.source.id);
    const expected = checkpoint?.staged?.fingerprint ?? (!checkpoint ? item.source.fingerprint : undefined);
    if (observed.record?.source.fingerprint === expected && observed.record) {
      return { status: 'pending', expectedFiles: checkpoint?.stage.before.files, observedFiles: observed.record.files };
    }
    return {
      status: checkpoint && !checkpoint.staged ? 'uncertain' : 'conflict',
      issues: [{ field: 'source', message: observed.error?.message ?? 'Dock state differs from the recorded checkpoint' }],
    };
  }
  const { result } = await observeImport(bookOrbit, item, checkpoint);
  return result;
}

interface ImportExecution {
  checkpoint: () => DockCheckpoint | undefined;
  record: (event: DockEvent) => Promise<void>;
  requestStarted: () => void;
  resume: boolean;
  signal?: AbortSignal;
}

const stopped = { status: 'deferred' as const };

export async function executeImport(
  bookOrbit: BookOrbit, plan: Plan, item: ImportItem, snapshot: Snapshot, execution: ImportExecution,
): Promise<ImportResult> {
  const dockId = item.source.id;
  const event = () => ({ dockId, at: new Date().toISOString() });
  let checkpoint = execution.checkpoint();
  const canRecover = execution.resume && !!checkpoint?.finalizing;
  try {
    if (!checkpoint) {
      const preflight = await dryRun(bookOrbit, { ...plan, items: [item] }, snapshot);
      const [candidate] = preflight.items;
      const target = candidate?.target;
      if (!preflight.ok || candidate?.status !== 'ready' || !target?.folderId) {
        return { status: 'conflict', issues: candidate?.issues ?? preflight.issues };
      }
      const before = await bookOrbit.readDockSource(dockId);
      if (before.record.source.fingerprint !== item.source.fingerprint) {
        return { status: 'conflict', issues: [{ field: 'source', message: 'Dock source changed after preflight' }] };
      }
      const selectedMetadata = selectedForImport(item, before);
      if (canonicalJson(selectedMetadata)?.includes('[REDACTED]')) {
        return { status: 'conflict', issues: [{ field: 'source', message: 'A redacted Dock value cannot be preserved in the selected metadata' }] };
      }
      if (execution.signal?.aborted) return stopped;
      const intent = {
        ...event(), type: 'dock-stage-requested' as const, before: before.record,
        target: { libraryId: target.libraryId, folderId: target.folderId },
        selectedFingerprint: fingerprint(selectedMetadata),
        unchangedLayersFingerprint: fingerprint([before.embeddedMetadata, before.fetchedMetadata]),
      };
      bookOrbit.client.assertCredentialFree([intent, selectedMetadata]);
      await execution.record(intent);
      checkpoint = execution.checkpoint();
      if (!isStaged(intent, before)) {
        execution.requestStarted();
        const selected = fingerprint(before.selectedMetadata) === intent.selectedFingerprint ? undefined : selectedMetadata;
        let httpStatus: number | undefined;
        try {
          httpStatus = await bookOrbit.client.patchDockFile(dockId, intent.target, selected);
        } catch (error) {
          if (!(error instanceof ApiError)) throw error;
          httpStatus = error.status;
        }
        await execution.record({ ...event(), type: 'dock-stage-response', httpStatus });
      }
    }
    if (!checkpoint) throw new Error('Missing persisted Dock stage intent');
    const { stage } = checkpoint;
    if (!checkpoint.staged) {
      const current = await bookOrbit.readDockSource(dockId);
      if (!isStaged(stage, current)) return {
        status: 'uncertain', httpStatus: checkpoint.stageResponse?.httpStatus,
        issues: [{ field: 'source', message: 'Dock metadata and target could not be reconciled with the write intent' }],
      };
      await execution.record({ ...event(), type: 'dock-staged', fingerprint: current.record.source.fingerprint });
    }
    if (!checkpoint.finalizing) {
      if (execution.signal?.aborted) return stopped;
      const current = await bookOrbit.readDockSource(dockId);
      if (current.record.source.fingerprint !== checkpoint.staged?.fingerprint || !isStaged(stage, current)) {
        return { status: 'conflict', issues: [{ field: 'source', message: 'The staged Dock item changed before finalization' }] };
      }
      const stagedItem = { ...item, source: { ...current.record.source, kind: 'dock' as const } };
      const preflight = await dryRun(bookOrbit, { ...plan, items: [stagedItem] }, { ...snapshot, records: [current.record] });
      const candidate = preflight.items[0];
      if (!preflight.ok || candidate?.status !== 'ready') {
        return { status: 'conflict', issues: candidate?.issues ?? preflight.issues };
      }
      const existing = new Set<number>();
      for await (const card of bookOrbit.bookCards(stage.target.libraryId)) existing.add(card.id);
      const latest = await bookOrbit.readDockSource(dockId);
      if (latest.record.source.fingerprint !== checkpoint.staged.fingerprint || !isStaged(stage, latest)) {
        return { status: 'conflict', issues: [{ field: 'source', message: 'Dock source changed before finalization' }] };
      }
      if (execution.signal?.aborted) return stopped;
      const primaryPath = plannedImportPath(candidate.target?.folderPath, candidate.importChecks?.previewName);
      const recovery = primaryPath ? { existingBookIds: [...existing].map(String), primaryPath } : undefined;
      bookOrbit.client.assertCredentialFree(recovery);
      await execution.record({ ...event(), type: 'dock-finalize-requested', recovery });
      execution.requestStarted();
      try {
        const answer = await bookOrbit.client.finalizeDockFile(dockId, stage.target);
        const existingTarget = answer.result?.results.some(({ bookId }) => bookId != null && existing.has(bookId));
        await execution.record({ ...event(), type: 'dock-finalize-response', ...answer, existingTarget });
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        await execution.record({ ...event(), type: 'dock-finalize-response', httpStatus: error.status });
      }
    }
    if (execution.signal?.aborted) return stopped;
    if (!finalizedBookId(checkpoint)) {
      const recovery = canRecover ? finalizationRecovery(checkpoint) : undefined;
      const book = recovery ? await recoverImport(bookOrbit, item, stage, recovery) : undefined;
      if (!book) return uncertainFinalization(checkpoint);
      await execution.record({
        ...event(), type: 'dock-finalize-reconciled', bookId: book.source.id, fingerprint: book.source.fingerprint,
      });
    }

    const observed = await observeImport(bookOrbit, item, checkpoint);
    if (observed.result.status === 'verified' && observed.book) {
      if (!checkpoint.verified) await execution.record({ ...event(), type: 'dock-verified', book: observed.book });
      return observed.result;
    }
    if (!observed.book || !['pending', 'failed'].includes(observed.result.status)) return observed.result;
    const before = observed.book;
    const mapping = mapLibraries(await bookOrbit.libraries()).find((entry) => entry.key === item.destination);
    const fields = Object.keys(item.taxonomy.customFields).length ? await bookOrbit.fields() : undefined;
    if (mapping?.library?.readOnly) {
      return { ...observed.result, status: 'conflict', issues: [{ field: 'destination', message: 'The destination is now read-only' }] };
    }
    if (Object.keys(item.taxonomy.customFields).some((key) => !resolveCustomField(fields, mapping?.library?.id, key))) {
      return { ...observed.result, status: 'conflict', issues: [{ field: 'customFields', message: 'An approved custom field is unavailable' }] };
    }
    const prepared = prepareNormalization(
      { ...item, decision: 'normalize', source: { ...before.source, kind: 'book' } },
      before, mapping?.library, stage.target.libraryId, fields,
    );
    if (prepared.issues.length || !prepared.hasWrite) {
      return { ...observed.result, status: 'conflict', issues: prepared.issues.length ? prepared.issues : observed.result.issues };
    }
    if (checkpoint.post && (canonicalJson(checkpoint.post.patch) !== canonicalJson(prepared.patch) ||
        canonicalJson(checkpoint.post.lockedFields) !== canonicalJson(prepared.lockedFields))) {
      return { ...observed.result, status: 'conflict', issues: [{ field: 'customMetadata', message: 'The post-import write no longer matches its checkpoint' }] };
    }
    const latest = await bookOrbit.get('book', before.source.id);
    if (latest.source.fingerprint !== before.source.fingerprint) {
      return { ...observed.result, status: 'conflict', issues: [{ field: 'bookId', message: 'Imported book changed before its metadata update' }] };
    }
    if (execution.signal?.aborted) return stopped;
    const intent = { ...event(), type: 'dock-post-requested' as const, before, patch: prepared.patch, lockedFields: prepared.lockedFields };
    bookOrbit.client.assertCredentialFree(intent);
    await execution.record(intent);
    execution.requestStarted();
    let httpStatus: number | undefined;
    try {
      httpStatus = await bookOrbit.client.patchBookMetadata(before.source.id, prepared.patch, prepared.lockedFields);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      httpStatus = error.status;
    }
    await execution.record({ ...event(), type: 'dock-post-response', httpStatus });
    const verified = await observeImport(bookOrbit, item, checkpoint);
    if (verified.result.status === 'verified' && verified.book) {
      await execution.record({ ...event(), type: 'dock-verified', book: verified.book });
    }
    return verified.result;
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    return {
      status: checkpoint ? 'uncertain' : 'failed', bookId: finalizedBookId(checkpoint),
      issues: [{ field: 'source', message: error.message }], httpStatus: error.status,
    };
  }
}
