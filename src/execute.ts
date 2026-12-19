import { ApiError, isExplicitWriteRejection } from './api-client.ts';
import { BookOrbit } from './bookorbit.ts';
import { mapLibraries } from './discovery.ts';
import { executeImport } from './import.ts';
import { assertDockJournalSources, finalizationRecovery, finalizedBookId } from './import-checkpoints.ts';
import { withJournal } from './journal.ts';
import type { JournalRun } from './journal.ts';
import { prepareNormalization } from './normalization.ts';
import { needsReview, sourcesInSnapshot } from './plan.ts';
import type { Plan, PlanIssue, compareChange } from './plan.ts';
import { fingerprint, snapshotSchema } from './records.ts';
import { taxonomyVersion } from './taxonomy-v1.1.ts';
import type { LibraryKey } from './taxonomy-v1.1.ts';
import { assertJournalSources, inspectWrite, observeBook } from './verify.ts';
import type { CatalogRecord } from './records.ts';

type ExecutionStatus = 'verified' | 'unchanged' | 'skipped' | 'review-required' | 'deferred' | 'conflict' | 'failed' | 'uncertain';

interface ExecutionItem {
  source: Plan['items'][number]['source'];
  decision: Plan['items'][number]['decision'];
  destination?: LibraryKey;
  reason: string;
  evidence: string[];
  uncertainty?: Plan['items'][number]['uncertainty'];
  status: ExecutionStatus;
  issues?: PlanIssue[];
  httpStatus?: number;
  reconciled?: boolean;
  observedFingerprint?: string;
  fileCount?: number;
  filesUnchanged?: boolean;
  changedFields?: string[];
  bookId?: string;
  expectedFiles?: CatalogRecord['files'];
  observedFiles?: CatalogRecord['files'];
  changes?: ReturnType<typeof compareChange>;
  recoveredFinalization?: boolean;
}

interface ExecuteOptions {
  journalPath: string;
  resume: boolean;
  limit?: number;
  signal?: AbortSignal;
}

const now = () => new Date().toISOString();

function executionReport(
  plan: Plan,
  options: ExecuteOptions,
  items: ExecutionItem[],
  issues: PlanIssue[],
  requestAttempts: number,
) {
  const counts: Record<ExecutionStatus, number> = {
    verified: 0, unchanged: 0, skipped: 0, 'review-required': 0, deferred: 0, conflict: 0, failed: 0, uncertain: 0,
  };
  const byLibrary: Partial<Record<LibraryKey, Partial<Record<ExecutionStatus, number>>>> = {};
  for (const item of items) {
    counts[item.status]++;
    if (item.destination) {
      const library = byLibrary[item.destination] ??= {};
      library[item.status] = (library[item.status] ?? 0) + 1;
    }
  }
  const interrupted = options.signal?.aborted ?? false;
  return {
    schemaVersion: 1, taxonomyVersion, mode: 'execute', snapshotId: plan.snapshotId, checkedAt: now(),
    resumed: options.resume, interrupted, journalPath: options.journalPath, requestAttempts,
    ok: !interrupted && !issues.length && counts.failed === 0 && counts.conflict === 0 && counts.uncertain === 0,
    fileCoverage: 'API-reported file list, sizes and any hashes reported by BookOrbit',
    summary: { planned: plan.items.length, ...counts, byLibrary },
    issues, items,
  };
}

export async function executePlan(bookOrbit: BookOrbit, plan: Plan, value: unknown, options: ExecuteOptions) {
  const snapshot = snapshotSchema.parse(value);
  bookOrbit.client.assertCredentialFree([plan, snapshot]);
  const instanceId = fingerprint(bookOrbit.client.origin);
  const issues = sourcesInSnapshot(plan, snapshot, instanceId);
  if (issues.length) return executionReport(plan, options, [], issues, 0);

  const run: JournalRun = {
    type: 'run', schemaVersion: 1, instanceId, planFingerprint: fingerprint(plan), snapshotFingerprint: fingerprint(snapshot),
  };
  return withJournal(options.journalPath, run, options.resume, async (journal) => {
    assertJournalSources(plan, journal.checkpoints);
    assertDockJournalSources(plan, journal.dockCheckpoints, snapshot);

    const results: ExecutionItem[] = [];
    let requestAttempts = 0;
    let selected = 0;
    let halted = false;

    async function recordObservation(bookId: string, result: ReturnType<typeof inspectWrite>) {
      await journal.record({
        type: 'metadata-observed', at: now(), bookId, status: result.status,
        fingerprint: result.observedFingerprint, issues: result.issues,
      });
    }

    for (const item of plan.items) {
      const base = {
        source: item.source, decision: item.decision, reason: item.reason, evidence: item.evidence, uncertainty: item.uncertainty,
        destination: item.decision === 'import' || item.decision === 'normalize' ? item.destination : undefined,
      };
      if (item.decision === 'skip') { results.push({ ...base, status: 'skipped' }); continue; }
      if (needsReview(item)) { results.push({ ...base, status: 'review-required' }); continue; }
      if (item.decision === 'import') {
        const checkpoint = journal.dockCheckpoints.get(item.source.id);
        const details = { ...base, destination: item.destination };
        const unresolved = checkpoint?.finalizing && !finalizedBookId(checkpoint);
        const readOnly = !!checkpoint?.verified || (!!checkpoint?.post && !isExplicitWriteRejection(checkpoint.postResponse?.httpStatus)) ||
          (unresolved && !finalizationRecovery(checkpoint));
        if (options.signal?.aborted || (!readOnly && (halted || (options.limit !== undefined && selected >= options.limit)))) {
          results.push({ ...details, status: 'deferred' });
          continue;
        }
        if (!readOnly) selected++;
        const result = await executeImport(bookOrbit, plan, item, snapshot, {
          checkpoint: () => journal.dockCheckpoints.get(item.source.id),
          record: journal.record,
          requestStarted: () => { requestAttempts++; },
          resume: options.resume,
          signal: options.signal,
        });
        const status = result.status === 'pending' ? 'uncertain' : result.status;
        results.push({ ...details, ...result, status, reconciled: !!checkpoint });
        if (status === 'failed' || status === 'uncertain' || status === 'conflict' && !!result.bookId) halted = true;
        continue;
      }
      if (item.decision !== 'normalize') continue;
      const normalized = { ...base, destination: item.destination };
      const bookId = item.source.id;
      if (options.signal?.aborted) { results.push({ ...normalized, status: 'deferred' }); continue; }

      const previous = journal.checkpoints.get(bookId);
      if (previous) {
        const observation = await observeBook(bookOrbit, bookId);
        const result = inspectWrite(previous, observation);
        if (previous.observation?.status === 'verified') {
          results.push({
            ...normalized, ...result, reconciled: true,
            status: result.status === 'verified' ? 'verified' : observation.book ? 'conflict' : 'uncertain',
          });
          continue;
        }
        await recordObservation(bookId, result);
        if (result.status !== 'failed') {
          results.push({ ...normalized, ...result, reconciled: true });
          continue;
        }
      }

      if (halted || options.signal?.aborted || (options.limit !== undefined && selected >= options.limit)) {
        const pending = previous?.observation;
        results.push({
          ...normalized, status: pending?.status === 'failed' ? 'failed' : 'deferred', issues: pending?.issues,
        });
        continue;
      }
      selected++;

      const fields = Object.keys(item.taxonomy.customFields).length
        ? await bookOrbit.fields().catch((error: unknown) => {
          if (error instanceof ApiError && [401, 403, 404].includes(error.status ?? 0)) return undefined;
          throw error;
        }) : undefined;
      const mapping = mapLibraries(await bookOrbit.libraries()).find((entry) => entry.key === item.destination);
      const snapshotLibraryId = snapshot.libraryMappings.find((entry) => entry.key === item.destination)?.library?.id;
      // Read again just before preparing a write, including a retry of an explicitly rejected request.
      const current = await observeBook(bookOrbit, bookId);
      if (!current.book) {
        const status = current.error.status === 404 ? 'conflict' : 'failed';
        results.push({ ...normalized, status, issues: [{ field: 'source', message: current.error.message }] });
        if (status === 'failed') halted = true;
        continue;
      }
      const before = current.book;
      const prepared = prepareNormalization(item, before, mapping?.library, snapshotLibraryId, fields);
      if (prepared.issues.length) {
        results.push({ ...normalized, status: 'conflict', issues: prepared.issues });
        continue;
      }
      if (!Object.keys(prepared.patch).length) {
        results.push({ ...normalized, status: 'unchanged', observedFingerprint: before.source.fingerprint });
        continue;
      }
      if (options.signal?.aborted) { results.push({ ...normalized, status: 'deferred' }); continue; }

      const intent = {
        type: 'metadata-requested' as const, at: now(), bookId, before,
        patch: prepared.patch, lockedFields: prepared.lockedFields,
      };
      bookOrbit.client.assertCredentialFree(intent);
      await journal.record(intent);
      let httpStatus: number | undefined;
      const interruptedBeforeRequest = options.signal?.aborted ?? false;
      if (!interruptedBeforeRequest) {
        requestAttempts++;
        try {
          httpStatus = await bookOrbit.client.patchBookMetadata(bookId, prepared.patch, prepared.lockedFields);
        } catch (error) {
          if (!(error instanceof ApiError)) throw error;
        }
      }
      const outcome = interruptedBeforeRequest || isExplicitWriteRejection(httpStatus) ? 'rejected'
        : httpStatus !== undefined && httpStatus >= 200 && httpStatus < 300 ? 'accepted' : 'uncertain';
      const response = { type: 'metadata-response' as const, at: now(), bookId, outcome, httpStatus } as const;
      await journal.record(response);
      const result = inspectWrite({ intent, response }, interruptedBeforeRequest ? { book: before } : await observeBook(bookOrbit, bookId));
      await recordObservation(bookId, result);
      results.push({ ...normalized, ...result, changedFields: prepared.changed.map((change) => change.field) });
      if (result.status !== 'verified') halted = true;
    }
    return executionReport(plan, { ...options, journalPath: journal.path }, results, [], requestAttempts);
  });
}
