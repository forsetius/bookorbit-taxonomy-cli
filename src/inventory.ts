import { randomUUID } from 'node:crypto';
import { ApiError } from './api-client.ts';
import { BookOrbit } from './bookorbit.ts';
import type { Library } from './bookorbit.ts';
import { mapCustomFields, mapLibraries } from './discovery.ts';
import { asCandidate, DuplicateIndex } from './duplicates.ts';
import { fingerprint } from './records.ts';
import type { CatalogRecord, SnapshotHeader } from './records.ts';
import { validateTaxonomy } from './taxonomy.ts';
import { customFieldLibraries, taxonomyVersion } from './taxonomy-v1.1.ts';

export async function* readCatalog(bookOrbit: BookOrbit, libraries: Library[], includeDock: boolean) {
  if (includeDock) yield* bookOrbit.dockRecords();
  const bookIds = new Set<string>();
  for (const library of libraries) {
    for await (const book of bookOrbit.bookRecords(library.id)) {
      if (bookIds.has(book.source.id)) throw new Error(`Book #${book.source.id} appeared in multiple libraries during export`);
      bookIds.add(book.source.id);
      yield book;
    }
  }
}

export async function* snapshot(
  bookOrbit: BookOrbit,
  libraries: Library[],
  scope: SnapshotHeader['scope'],
  includeLibrary: (library: Library) => boolean,
  completed: (total: number) => void,
) {
  const header: SnapshotHeader = {
    schemaVersion: 1, taxonomyVersion, snapshotId: randomUUID(), instanceId: fingerprint(bookOrbit.client.origin),
    collectedAt: new Date().toISOString(), scope,
  };
  const mappings = mapLibraries(libraries);
  const serialized = JSON.stringify({ ...header, libraries, libraryMappings: mappings }, null, 2);
  yield `${serialized.slice(0, -2)},\n  "records": [`;
  let total = 0;
  let files = 0;
  const dockByStatus: Record<string, number> = Object.create(null);
  const booksByLibraryId: Record<string, number> = Object.create(null);
  for await (const record of readCatalog(bookOrbit, scope === 'dock' ? [] : libraries.filter(includeLibrary), scope !== 'books')) {
    if (record.source.kind === 'dock') dockByStatus[record.status] = (dockByStatus[record.status] ?? 0) + 1;
    else if (record.libraryId) booksByLibraryId[record.libraryId] = (booksByLibraryId[record.libraryId] ?? 0) + 1;
    files += record.files.length;
    yield `${total === 0 ? '' : ','}\n    ${JSON.stringify(record)}`;
    total++;
  }
  const summary = { records: total, reportedFiles: files, dockByStatus, booksByLibraryId };
  yield `${total ? '\n  ' : ''}],\n  "summary": ${JSON.stringify(summary)}\n}\n`;
  completed(total);
}

function auditFiles(record: CatalogRecord) {
  const issues: string[] = [];
  if (!record.files.some((file) => file.role === 'content' || file.role === 'primary')) {
    issues.push('no-content-file-reported');
  }
  if (record.files.some((file) => file.format === 'pobi' || file.name?.toLowerCase().endsWith('.pobi'))) {
    issues.push('pobi-needs-format-review');
  }
  if (record.files.some((file) => file.sizeBytes === null || file.sizeBytes === 0)) issues.push('file-size-missing-or-zero');
  if (record.status === 'missing') issues.push('bookorbit-reports-missing-book');
  return issues;
}

export async function audit(bookOrbit: BookOrbit) {
  const libraries = await bookOrbit.libraries();
  const mappings = mapLibraries(libraries);
  const byId = new Map(mappings.flatMap((mapping) => mapping.library ? [[mapping.library.id, mapping] as const] : []));
  const fieldDefinitions = await bookOrbit.fields().catch((error: unknown) => {
    if (error instanceof ApiError && (error.status === 403 || error.status === 404)) return undefined;
    throw error;
  });
  const duplicates = new DuplicateIndex();
  const findings = [];
  let books = 0;
  let dockEntries = 0;
  let reportedFiles = 0;

  for await (const record of readCatalog(bookOrbit, libraries, true)) {
    const fileIssues = auditFiles(record);
    let taxonomyIssues: ReturnType<typeof validateTaxonomy> = [];
    const reviewReasons: string[] = [];
    const unavailableFields: string[] = [];
    if (record.source.kind === 'dock') {
      dockEntries++;
      if (record.status !== 'ready') reviewReasons.push(`dock-status:${record.status}`);
      if (record.holdReason) reviewReasons.push(`dock-hold:${record.holdReason}`);
      if (record.alsoIn?.length) reviewReasons.push('server-reports-possible-duplicate');
      if (record.hasError) reviewReasons.push('dock-reports-processing-error');
    } else {
      books++;
      const mapping = record.libraryId === undefined || record.libraryId === null ? undefined : byId.get(record.libraryId);
      if (mapping) {
        const customFields = Object.fromEntries((record.customMetadata ?? [])
          .filter((entry) => Object.hasOwn(customFieldLibraries, entry.key)).map((entry) => [entry.key, entry.value]));
        for (const field of ['genres', 'tags'] as const) {
          if (record.metadata[field] === undefined) unavailableFields.push(field);
        }
        if (record.customMetadata === undefined) unavailableFields.push('customMetadata');
        taxonomyIssues = validateTaxonomy(mapping.key, {
          genres: record.metadata.genres ?? [], tags: record.metadata.tags ?? [], customFields,
        });
      } else {
        reviewReasons.push('library-outside-taxonomy');
      }
    }
    reportedFiles += record.files.length;
    duplicates.add(asCandidate(record));
    if (fileIssues.length || taxonomyIssues.length || reviewReasons.length || unavailableFields.length) {
      findings.push({
        source: record.source, libraryId: record.libraryId, title: record.metadata.title,
        taxonomyIssues, fileIssues, reviewReasons, unavailableFields,
      });
    }
  }
  const duplicateGroups = [...duplicates.groups()];
  return {
    schemaVersion: 1, taxonomyVersion, collectedAt: new Date().toISOString(),
    summary: { books, dockEntries, reportedFiles, findings: findings.length, duplicateGroups: duplicateGroups.length },
    libraryMappings: mappings,
    customFieldMappings: mapCustomFields(fieldDefinitions, mappings),
    findings, duplicateGroups,
    coverage: { records: 'API-visible', files: 'API-reported', physicalIncoming: 'unverified' },
  };
}
