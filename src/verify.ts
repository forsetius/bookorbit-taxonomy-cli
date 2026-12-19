import { ApiError } from './api-client.ts';
import type { BookOrbit } from './bookorbit.ts';
import { verifyImport } from './import.ts';
import { assertDockJournalSources } from './import-checkpoints.ts';
import type { WriteCheckpoint, readExecutionJournal } from './journal.ts';
import { sameBookFiles, sameMetadataLocks, verifyNormalization } from './normalization.ts';
import { compareChange, needsReview, plannedMetadataLocks, sourcesInSnapshot } from './plan.ts';
import type { Normalization, Plan, PlanIssue } from './plan.ts';
import { fingerprint, recordFingerprint, snapshotSchema } from './records.ts';
import type { CatalogRecord } from './records.ts';
import { taxonomyVersion } from './taxonomy-v1.1.ts';

type ReadOnlyBookOrbit = Pick<BookOrbit, 'get'> & {
  client: Pick<BookOrbit['client'], 'origin' | 'assertCredentialFree'>;
};

type Status = 'verified' | 'unchanged' | 'skipped' | 'review-required' | 'pending' | 'conflict' | 'failed' | 'uncertain';

export async function observeBook(bookOrbit: Pick<BookOrbit, 'get'>, bookId: string) {
  try {
    return { book: await bookOrbit.get('book', bookId) };
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    return { error };
  }
}

export function inspectWrite(checkpoint: WriteCheckpoint, observation: Awaited<ReturnType<typeof observeBook>>) {
  const { intent, response } = checkpoint;
  const book = observation.book;
  const result = {
    fileCount: book?.files.length,
    observedFingerprint: book?.source.fingerprint,
    httpStatus: response?.httpStatus,
    changedFields: Object.keys(intent.patch),
  };
  if (!book) return {
    ...result,
    status: 'uncertain' as const,
    issues: [{ field: 'source', message: observation.error.message }],
  };
  const verification = verifyNormalization(intent.before, book, intent.patch, intent.lockedFields);
  if (!verification.issues.length) return {
    ...result, status: 'verified' as const, issues: [], filesUnchanged: verification.filesUnchanged,
  };
  if (response?.outcome === 'rejected' && book.source.fingerprint === intent.before.source.fingerprint) {
    return {
      ...result,
      status: 'failed' as const,
      issues: [{ field: 'source', message: response.httpStatus === undefined
        ? 'Interrupted before the request was sent'
        : `BookOrbit rejected the update (HTTP ${response.httpStatus}). Source is unchanged.` }],
      filesUnchanged: verification.filesUnchanged,
    };
  }
  return { ...result, status: 'uncertain' as const, ...verification };
}

export function assertJournalSources(plan: Plan, checkpoints: ReadonlyMap<string, WriteCheckpoint>) {
  const approvedSources = new Map(plan.items
    .filter((item): item is Normalization => item.decision === 'normalize' && !needsReview(item))
    .map((item) => [item.source.id, item]));
  for (const [bookId, checkpoint] of checkpoints) {
    const item = approvedSources.get(bookId);
    const { before, lockedFields } = checkpoint.intent;
    const { source, ...fields } = before;
    if (!item || item.source.fingerprint !== source.fingerprint ||
        recordFingerprint({ kind: source.kind, id: source.id }, fields) !== source.fingerprint ||
        !sameMetadataLocks(lockedFields ?? before.lockedFields, plannedMetadataLocks(item, before))) {
      throw new Error('Journal contains a write intent outside the approved plan');
    }
  }
}

interface VerifiedItem {
  source: Plan['items'][number]['source'];
  decision: Plan['items'][number]['decision'];
  reason: string;
  evidence: string[];
  uncertainty?: Plan['items'][number]['uncertainty'];
  status: Status;
  destination?: Normalization['destination'];
  title?: string | null;
  issues?: PlanIssue[];
  changes?: ReturnType<typeof compareChange>;
  filesUnchanged?: boolean;
  expectedFiles?: CatalogRecord['files'];
  observedFiles?: CatalogRecord['files'];
  observedFingerprint?: string;
  journalStatus?: NonNullable<WriteCheckpoint['observation']>['status'];
  httpStatus?: number;
  bookId?: string;
  recoveredFinalization?: boolean;
}

async function verifyBook(
  bookOrbit: ReadOnlyBookOrbit,
  item: Normalization,
  baseline: CatalogRecord,
  checkpoint: WriteCheckpoint | undefined,
): Promise<VerifiedItem> {
  const observation = await observeBook(bookOrbit, item.source.id);
  const book = observation.book;
  const changes = compareChange(item, baseline, book);
  const details = {
    source: item.source, decision: item.decision, title: book?.metadata.title ?? baseline.metadata.title,
    reason: item.reason, evidence: item.evidence, uncertainty: item.uncertainty,
    destination: item.destination, changes, expectedFiles: baseline.files, observedFiles: book?.files,
    observedFingerprint: book?.source.fingerprint, filesUnchanged: book && sameBookFiles(baseline, book),
    journalStatus: checkpoint?.observation?.status, httpStatus: checkpoint?.response?.httpStatus,
  };
  if (!book) {
    return { ...details, status: 'uncertain', issues: [{ field: 'source', message: observation.error.message }] };
  }
  if (!checkpoint) {
    if (book.source.fingerprint !== item.source.fingerprint) {
      return {
        ...details, status: 'conflict',
        issues: [{ field: 'source.fingerprint', message: 'Source changed without a write intent in this run' }],
      };
    }
    return { ...details, status: changes.length ? 'pending' : 'unchanged' };
  }

  const result = inspectWrite(checkpoint, observation);
  const planIssues = changes.filter((change) => !change.matches).map(({ field }) => ({
    field, message: 'The current value differs from the approved plan',
  }));
  const status = result.status === 'verified' && !planIssues.length ? 'verified'
    : checkpoint.observation?.status === 'verified' || result.status === 'verified' ? 'conflict'
      : result.status;
  return { ...details, status, issues: [...result.issues, ...planIssues] };
}

export async function verifyRun(
  bookOrbit: ReadOnlyBookOrbit,
  journal: Awaited<ReturnType<typeof readExecutionJournal>>,
  plan: Plan,
  value: unknown,
) {
  const snapshot = snapshotSchema.parse(value);
  bookOrbit.client.assertCredentialFree([plan, snapshot]);
  const instanceId = fingerprint(bookOrbit.client.origin);
  if (journal.run.instanceId !== instanceId || journal.run.planFingerprint !== fingerprint(plan) ||
      journal.run.snapshotFingerprint !== fingerprint(snapshot)) {
    throw new Error('Journal does not match the plan, snapshot or BookOrbit instance');
  }
  if (sourcesInSnapshot(plan, snapshot, instanceId).length) throw new Error('Plan sources do not match the run snapshot');
  assertJournalSources(plan, journal.checkpoints);
  assertDockJournalSources(plan, journal.dockCheckpoints, snapshot);

  const items: VerifiedItem[] = [];
  const records = new Map(snapshot.records.filter(({ source }) => source.kind === 'book').map((record) => [record.source.id, record]));
  for (const item of plan.items) {
    const base = {
      source: item.source, decision: item.decision, reason: item.reason, evidence: item.evidence, uncertainty: item.uncertainty,
      destination: item.decision === 'import' || item.decision === 'normalize' ? item.destination : undefined,
    };
    if (item.decision === 'skip') { items.push({ ...base, status: 'skipped' }); continue; }
    if (needsReview(item)) { items.push({ ...base, status: 'review-required' }); continue; }
    if (item.decision === 'import') {
      const observed = await verifyImport(bookOrbit, item, journal.dockCheckpoints.get(item.source.id));
      items.push({ ...base, destination: item.destination, ...observed });
      continue;
    }
    if (item.decision !== 'normalize') continue;
    const baseline = records.get(item.source.id);
    if (!baseline) throw new Error('The run snapshot is missing a source book');
    items.push(await verifyBook(bookOrbit, item, baseline, journal.checkpoints.get(item.source.id)));
  }

  const counts: Record<Status, number> = {
    verified: 0, unchanged: 0, skipped: 0, 'review-required': 0, pending: 0, conflict: 0, failed: 0, uncertain: 0,
  };
  const byLibrary: Partial<Record<Normalization['destination'], Partial<Record<Status, number>>>> = {};
  for (const item of items) {
    counts[item.status]++;
    if (item.destination) {
      const library = byLibrary[item.destination] ??= {};
      library[item.status] = (library[item.status] ?? 0) + 1;
    }
  }
  const report = {
    schemaVersion: 1, taxonomyVersion, mode: 'verify', wroteToBookOrbit: false, snapshotId: plan.snapshotId,
    checkedAt: new Date().toISOString(), journalPath: journal.path,
    incompleteJournalTail: journal.incompleteTail,
    ok: !counts.pending && !counts.conflict && !counts.failed && !counts.uncertain,
    summary: { planned: plan.items.length, ...counts, byLibrary },
    fileCoverage: 'API-reported file lists, sizes and any hashes reported by BookOrbit',
    items,
  };
  bookOrbit.client.assertCredentialFree(report);
  return report;
}
