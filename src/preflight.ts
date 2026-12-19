import { ApiError } from './api-client.ts';
import { BookOrbit } from './bookorbit.ts';
import type { CustomField } from './bookorbit.ts';
import { mapLibraries } from './discovery.ts';
import type { LibraryMapping } from './discovery.ts';
import { asCandidate, DuplicateIndex } from './duplicates.ts';
import { checkImportPreview, inspectImportTarget } from './import-policy.ts';
import { readInOrder } from './parallel-reads.ts';
import {
  diffChange, isChange, needsReview, proposedMetadata, referenceKey, sourcesInSnapshot, taxonomicCustomFields, taxonomyLockFields,
} from './plan.ts';
import type { Change, Plan, PlanIssue, PlanItem } from './plan.ts';
import { fingerprint, snapshotSchema } from './records.ts';
import type { CatalogRecord, Metadata } from './records.ts';
import { validateTaxonomy } from './taxonomy.ts';
import { taxonomyVersion } from './taxonomy-v1.1.ts';

type Status = 'ready' | 'unchanged' | 'skipped' | 'review-required' | 'conflict' | 'failed' | 'deferred';

interface ItemResult {
  source: PlanItem['source'];
  decision: PlanItem['decision'];
  reason: string;
  evidence: string[];
  uncertainty?: PlanItem['uncertainty'];
  status: Status;
  destination?: Change['destination'];
  target?: { libraryId: number; folderId?: number; folderPath?: string };
  files?: CatalogRecord['files'];
  fileEvidence?: CatalogRecord['fileEvidence'];
  changes?: ReturnType<typeof diffChange>;
  issues?: PlanIssue[];
  duplicateMatches?: ReturnType<DuplicateIndex['matches']>;
  unavailableFields?: string[];
  lockedFields?: string[];
  warnings?: string[];
  importChecks?: Omit<Awaited<ReturnType<typeof inspectImportTarget>>, 'issues'> & {
    preview?: Awaited<ReturnType<typeof checkImportPreview>>['status'];
    previewName?: string;
  };
}

function describe(item: PlanItem) {
  return {
    source: item.source,
    decision: item.decision,
    reason: item.reason,
    evidence: item.evidence,
    uncertainty: item.uncertainty,
    destination: isChange(item) ? item.destination : undefined,
  };
}

function checkSource(importing: boolean, source: CatalogRecord, mapping: LibraryMapping, issues: PlanIssue[]) {
  const library = mapping.library;
  if (!library) {
    issues.push({ field: 'destination', message: 'Destination library is missing or ambiguous' });
    return;
  }
  if (!importing) {
    if (source.libraryId !== library.id) {
      issues.push({ field: 'destination', message: 'Normalization must stay in the current library' });
    }
    return;
  }
  if (library.readOnly) issues.push({ field: 'destination', message: 'Destination library is configured as read-only' });
  if (!mapping.folderId || mapping.issues.includes('expected-folder-as-book')) {
    issues.push({ field: 'destination', message: 'Destination folder mapping or grouping differs from taxonomy v1.1' });
  }
  if (source.status !== 'ready' || source.holdReason || source.hasError) {
    issues.push({ field: 'source', message: 'BookOrbit reported that the Dock record requires attention' });
  }
  if (source.libraryId != null && source.libraryId !== library.id || source.folderId != null && source.folderId !== mapping.folderId) {
    issues.push({ field: 'destination', message: 'Dock record has a different assigned library or folder' });
  }
  if (source.alsoIn?.length) {
    issues.push({ field: 'source', message: 'BookOrbit reports a possible existing record' });
  }
  const contentFiles = source.files.filter((file) => file.role === 'content');
  if (!contentFiles.length || contentFiles.some((file) => !file.format)) {
    issues.push({ field: 'source.files', message: 'Dock did not report every content format' });
  }
  if (source.files.some((file) => file.format === 'pobi' || file.name?.toLowerCase().endsWith('.pobi'))) {
    issues.push({ field: 'source.files', message: 'POBI needs separate compatibility review' });
  }
  const allowedFormats = library.allowedFormats?.map((format) => format.toLowerCase());
  if (allowedFormats?.length && contentFiles.some((file) => file.format && !allowedFormats.includes(file.format.toLowerCase()))) {
    issues.push({ field: 'destination', message: 'The destination library excludes a staged content format' });
  }
}

export function checkMetadata(item: Change, source: CatalogRecord, metadata: Metadata, issues: PlanIssue[]) {
  const targetFields = { ...taxonomicCustomFields(source), ...item.taxonomy.customFields };
  const relevantFields = Object.fromEntries(Object.entries(targetFields).filter(([key]) =>
    Object.hasOwn(item.taxonomy.customFields, key) || key === 'game' || key === 'game_edition',
  ));
  issues.push(...validateTaxonomy(item.destination, { ...item.taxonomy, customFields: relevantFields }));

  if (metadata.seriesIndex != null && !metadata.seriesName &&
      ('seriesName' in (item.metadataPatch ?? {}) || 'seriesIndex' in (item.metadataPatch ?? {}))) {
    issues.push({ field: 'metadataPatch.seriesIndex', message: 'The resulting series index has no series name' });
  }
  if (metadata.publishedDate && metadata.publishedYear && Number(metadata.publishedDate.slice(0, 4)) !== metadata.publishedYear &&
      ('publishedDate' in (item.metadataPatch ?? {}) || 'publishedYear' in (item.metadataPatch ?? {}))) {
    issues.push({ field: 'metadataPatch.publishedYear', message: 'The resulting publication date and year disagree' });
  }
}

export function resolveCustomField(fields: CustomField[] | undefined, libraryId: number | undefined, key: string) {
  const matches = fields?.filter((field) => field.key === key && !field.archivedAt) ?? [];
  const definition = matches[0];
  return matches.length === 1 && definition?.type === 'text' && libraryId !== undefined &&
    definition.enabledLibraryIds.includes(libraryId) ? definition : undefined;
}

export async function dryRun(bookOrbit: BookOrbit, plan: Plan, value: unknown, limit?: number) {
  return (await inspectPlan(bookOrbit, plan, value, limit)).report;
}

export function preflightImport(
  bookOrbit: BookOrbit, plan: Plan, item: Extract<Change, { decision: 'import' }>,
  snapshot: unknown, finalizingLibraryId?: number,
) {
  return inspectPlan(bookOrbit, { ...plan, items: [item] }, snapshot, undefined, { finalizingLibraryId });
}

async function indexLibraryBooks(bookOrbit: BookOrbit, libraryId: number, duplicates: DuplicateIndex, bookIds?: Set<number>) {
  for await (const card of bookOrbit.bookCards(libraryId)) {
    duplicates.add({ kind: 'book', id: String(card.id), libraryId, metadata: card });
    bookIds?.add(card.id);
  }
}

async function inspectPlan(
  bookOrbit: BookOrbit, plan: Plan, value: unknown, limit?: number, importExecution?: { finalizingLibraryId?: number },
) {
  const snapshot = snapshotSchema.parse(value);
  const snapshotIssues = sourcesInSnapshot(plan, snapshot, fingerprint(bookOrbit.client.origin));
  const existingBookIds = new Set<number>();
  if (snapshotIssues.length) return { report: report(plan, [], snapshotIssues), existingBookIds };
  const items = plan.items.filter((item): item is Change => isChange(item) && !needsReview(item));
  const selected = new Set((limit === undefined ? items : items.slice(0, limit)).map((item) => referenceKey(item.source)));
  const selectedItems = items.filter((item) => selected.has(referenceKey(item.source)));
  const sourceRecords = new Map<string, CatalogRecord>();
  const sourceFailures = new Map<string, ApiError>();
  const imports = selectedItems.some((item) => item.decision === 'import');
  const fieldsNeeded = selectedItems.some((item) => Object.keys(item.taxonomy.customFields).length > 0);
  const readLibraries = async () => selectedItems.length ? bookOrbit.libraries() : [];
  const readFields = async () => fieldsNeeded ? bookOrbit.fields().catch((error: unknown) => {
    if (error instanceof ApiError && [401, 403, 404].includes(error.status ?? 0)) return undefined;
    throw error;
  }) : undefined;
  const [libraries, fields] = importExecution
    ? [await readLibraries(), await readFields()]
    : await Promise.all([readLibraries(), readFields()]);
  const mappings = new Map(mapLibraries(libraries).map((mapping) => [mapping.key, mapping]));

  // Import execution checks the full Dock details immediately before each write.
  if (!importExecution) {
    await readInOrder(selectedItems, async ({ source }) => {
      const key = referenceKey(source);
      try {
        sourceRecords.set(key, await bookOrbit.get(source.kind, source.id));
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        sourceFailures.set(key, error);
      }
    });
  }

  const duplicates = new DuplicateIndex();
  const listedDockSources = new Set<string>();
  const finalizingLibraryId = importExecution?.finalizingLibraryId;
  if (imports && (importExecution || sourceRecords.size)) {
    const indexDock = async (index: DuplicateIndex) => {
      for await (const source of bookOrbit.dockRecords()) {
        index.add(asCandidate(source));
        const key = referenceKey(source.source);
        if (importExecution ? selected.has(key) : sourceRecords.has(key)) {
          sourceRecords.set(key, source);
          listedDockSources.add(key);
        }
      }
    };
    const catalogLibraries = libraries.filter(({ id }) => id !== finalizingLibraryId);
    const scans = [indexDock, ...catalogLibraries.map(({ id }) =>
      (index: DuplicateIndex) => indexLibraryBooks(bookOrbit, id, index))];
    if (importExecution) {
      for (const scan of scans) await scan(duplicates);
    } else {
      const indexes = await readInOrder(scans, async (scan) => {
        const index = new DuplicateIndex();
        await scan(index);
        return index;
      });
      // Merge in scan order to keep duplicate candidates stable across runs.
      for (const index of indexes) duplicates.merge(index);
    }
    for (const item of selectedItems) {
      if (item.decision !== 'import') continue;
      const source = sourceRecords.get(referenceKey(item.source));
      if (source) duplicates.add({ ...asCandidate(source), metadata: proposedMetadata(item, source) });
    }
  }

  const results = await readInOrder(plan.items, async (item): Promise<ItemResult> => {
    const base = describe(item);
    if (item.decision === 'skip') return { ...base, status: 'skipped' };
    if (!isChange(item) || needsReview(item)) return { ...base, status: 'review-required' };
    const key = referenceKey(item.source);
    if (!selected.has(key)) return { ...base, status: 'deferred' };
    const source = sourceRecords.get(key);
    if (!source) {
      const error = sourceFailures.get(key);
      const missing = importExecution || error?.status === 404;
      return {
        ...base,
        status: missing ? 'conflict' : 'failed',
        issues: [{ field: 'source', message: missing ? 'Source is no longer visible' : error?.message ?? 'Source unavailable' }],
      };
    }
    const mapping = mappings.get(item.destination);
    if (!mapping) throw new Error('Unsupported destination in validated plan');
    const proposed = proposedMetadata(item, source);
    const issues: PlanIssue[] = [];
    if (source.source.fingerprint !== item.source.fingerprint) {
      issues.push({ field: 'source.fingerprint', message: 'Source changed since export. Re-export and review the plan.' });
    }
    const previousMapping = snapshot.libraryMappings.find((entry) => entry.key === item.destination);
    if (previousMapping?.library?.id !== mapping.library?.id ||
        (item.decision === 'import' && previousMapping?.folderId !== mapping.folderId)) {
      issues.push({ field: 'destination', message: 'Destination library or folder changed since export' });
    }
    if (item.decision === 'import' && !listedDockSources.has(key)) {
      issues.push({ field: 'source', message: 'Dock source is no longer visible in the queue' });
    }
    checkSource(item.decision === 'import', source, mapping, issues);
    if (item.decision === 'normalize' && source.lockedFields === undefined &&
        taxonomyLockFields.some((field) => item.locks?.[field] !== undefined)) {
      issues.push({ field: 'lockedFields', message: 'Current metadata locks must be visible to edit them' });
    }
    checkMetadata(item, source, proposed, issues);
    for (const key of Object.keys(item.taxonomy.customFields)) {
      if (!resolveCustomField(fields, mapping.library?.id, key)) {
        issues.push({
          field: `customFields.${key}`,
          message: fields ? 'A unique active text definition enabled for the destination is required' : 'Definitions could not be verified',
        });
      }
    }
    const importCandidate = item.decision === 'import' ? { ...asCandidate(source), metadata: proposed } : undefined;
    let duplicateMatches = importCandidate ? duplicates.matches(importCandidate) : [];
    if (duplicateMatches.length) issues.push({ field: 'source', message: 'Potential duplicate requires manual review' });
    let importChecks: ItemResult['importChecks'];
    if (item.decision === 'import' && !issues.length && mapping.library && mapping.folderId) {
      try {
        const { issues: configurationIssues, ...configuration } = await inspectImportTarget(bookOrbit, source, mapping.library);
        importChecks = configuration;
        issues.push(...configurationIssues);
        if (!issues.length) {
          const preview = await checkImportPreview(bookOrbit, item.source.id, {
            libraryId: mapping.library.id, folderId: mapping.folderId,
          });
          importChecks.preview = preview.status;
          if (preview.status === 'ready') importChecks.previewName = preview.newName;
          if (preview.issue) issues.push(preview.issue);
        }
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        issues.push({ field: 'destination', message: error.message });
      }
    }
    if (importCandidate && finalizingLibraryId !== undefined && !issues.length) {
      // Check the target after preview so the same fresh scan supplies the recovery baseline.
      await indexLibraryBooks(bookOrbit, finalizingLibraryId, duplicates, existingBookIds);
      duplicateMatches = duplicates.matches(importCandidate);
      if (duplicateMatches.length) issues.push({ field: 'source', message: 'Potential duplicate requires manual review' });
    }
    const changes = diffChange(item, source);
    return {
      ...base,
      status: issues.length ? 'conflict' : changes.length || item.decision === 'import' ? 'ready' : 'unchanged',
      target: mapping.library ? {
        libraryId: mapping.library.id, folderId: mapping.folderId,
        folderPath: item.decision === 'import' ? mapping.library.folders.find(({ id }) => id === mapping.folderId)?.path : undefined,
      } : undefined,
      files: source.files,
      fileEvidence: source.fileEvidence,
      changes,
      issues,
      importChecks,
      duplicateMatches,
      unavailableFields: [
        ...(['genres', 'tags'] as const).filter((field) => source.metadata[field] === undefined),
        ...(source.customMetadata === undefined ? ['customMetadata'] : []),
        ...(source.lockedFields === undefined ? ['lockedFields'] : []),
      ],
      lockedFields: source.lockedFields,
      warnings: [
        ...(mapping.library?.accessLevel === 'viewer' ? ['The API key reports viewer access for this library'] : []),
        ...(mapping.library?.fileWriteEnabled ? ['The library has metadata file writes enabled'] : []),
        ...(mapping.library?.fileRenameEnabled ? ['The library has file renaming enabled'] : []),
      ],
    };
  });
  return { report: report(plan, results, []), existingBookIds };
}

function report(plan: Plan, results: ItemResult[], issues: PlanIssue[]) {
  const counts = { ready: 0, unchanged: 0, skipped: 0, 'review-required': 0, conflict: 0, failed: 0, deferred: 0 };
  const byLibrary: Partial<Record<Change['destination'], number>> = {};
  for (const item of results) {
    counts[item.status]++;
    if (item.destination) byLibrary[item.destination] = (byLibrary[item.destination] ?? 0) + 1;
  }
  return {
    schemaVersion: 1, taxonomyVersion, snapshotId: plan.snapshotId, checkedAt: new Date().toISOString(),
    mode: 'dry-run', wroteToBookOrbit: false,
    ok: !issues.length && counts.conflict === 0 && counts.failed === 0,
    summary: { planned: plan.items.length, ...counts, byLibrary },
    duplicateCoverage: 'visible catalogue cards, Dock rows and proposed imports',
    fileCoverage: 'API-reported files before changes',
    issues, items: results,
  };
}
