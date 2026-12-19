import { z } from 'zod';
import type { CustomField, Library } from './bookorbit.ts';
import { checkMetadata, resolveCustomField } from './preflight.ts';
import { diffChange, metadataPatchSchema, plannedMetadataLocks, proposedMetadata, taxonomyLockFields } from './plan.ts';
import type { Normalization, PlanIssue } from './plan.ts';
import { canonicalJson, fingerprint } from './records.ts';
import type { CatalogRecord, Metadata } from './records.ts';

export const bookPatchSchema = metadataPatchSchema.extend({
  genres: z.array(z.string()).optional(),
  tags: z.array(z.string()).optional(),
  customMetadata: z.array(z.strictObject({ fieldId: z.int().positive(), value: z.string().nullable() })).optional(),
});

export type BookPatch = z.infer<typeof bookPatchSchema>;

export function sameMetadataLocks(first?: string[], second?: string[]) {
  return canonicalJson(first?.slice().sort()) === canonicalJson(second?.slice().sort());
}

export function validMetadataWrite(before: CatalogRecord, patch: BookPatch, lockedFields?: string[]) {
  if (lockedFields === undefined) return Object.keys(patch).length > 0;
  if (!before.lockedFields || new Set(lockedFields).size !== lockedFields.length) return false;
  const nonTaxonomyLocks = (fields: string[]) => fields.filter((field) => !taxonomyLockFields.some((key) => key === field));
  return sameMetadataLocks(nonTaxonomyLocks(before.lockedFields), nonTaxonomyLocks(lockedFields)) &&
    (Object.keys(patch).length > 0 || !sameMetadataLocks(before.lockedFields, lockedFields));
}

function changesSeries(patch: BookPatch) {
  return patch.seriesName !== undefined || patch.seriesIndex !== undefined;
}

function changesPublicationDate(patch: BookPatch) {
  return patch.publishedDate !== undefined || patch.publishedYear !== undefined;
}

function seriesKey(name: string | null | undefined) {
  return name?.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

export function prepareNormalization(
  item: Normalization,
  source: CatalogRecord,
  library: Library | undefined,
  snapshotLibraryId: number | undefined,
  fields: CustomField[] | undefined,
) {
  const issues: PlanIssue[] = [];
  if (source.source.fingerprint !== item.source.fingerprint) {
    issues.push({ field: 'source.fingerprint', message: 'Source changed since export. Re-export and review the plan.' });
  }
  if (!library || library.id !== source.libraryId || library.id !== snapshotLibraryId) {
    issues.push({ field: 'destination', message: 'Normalization requires the same library as in the source snapshot' });
  }
  const metadata = proposedMetadata(item, source);
  checkMetadata(item, source, metadata, issues);

  const changed = diffChange(item, source);
  const patch = bookPatchSchema.parse(Object.fromEntries(
    changed.filter((change) => !change.field.startsWith('customFields.') && !change.field.startsWith('locks.'))
      .map((change) => [change.field, change.after]),
  ));
  const customMetadata: NonNullable<BookPatch['customMetadata']> = [];
  for (const [key, value] of Object.entries(item.taxonomy.customFields)) {
    const definition = resolveCustomField(fields, library?.id, key);
    if (!definition || source.customMetadata === undefined) {
      issues.push({ field: `customFields.${key}`, message: 'The current value and an enabled text definition must be visible' });
      continue;
    }
    const current = source.customMetadata.find((entry) => entry.fieldId === definition.id);
    if (current && (current.key !== key || current.type !== 'text')) {
      issues.push({ field: `customFields.${key}`, message: 'The current value does not match the field definition' });
    } else if ((current?.value ?? null) !== value) {
      customMetadata.push({ fieldId: definition.id, value });
    }
  }
  if (customMetadata.length) patch.customMetadata = customMetadata;

  const targetLocks = plannedMetadataLocks(item, source);
  const locksChanged = !sameMetadataLocks(source.lockedFields, targetLocks);
  if (Object.keys(patch).length || locksChanged) {
    if (library?.accessLevel === 'viewer') {
      issues.push({ field: 'destination', message: 'This API key has viewer access to the destination library' });
    }
    if (library?.fileWriteEnabled !== false || library.fileRenameEnabled !== false) {
      issues.push({ field: 'destination', message: 'Metadata-only execution requires both file write and rename settings to be disabled and visible' });
    }
    for (const field of ['genres', 'tags'] as const) {
      if (patch[field] !== undefined && source.metadata[field] === undefined) {
        issues.push({ field, message: 'The current values are unavailable for a before-and-after check' });
      }
    }
  }

  if (changesPublicationDate(patch)) {
    const explicitDate = item.metadataPatch?.publishedDate;
    if (patch.publishedYear !== undefined && patch.publishedDate === undefined && source.metadata.publishedDate != null) {
      if (explicitDate === undefined) {
        issues.push({ field: 'metadataPatch.publishedDate', message: 'BookOrbit clears the full date when writing a year alone. Specify the intended date or null.' });
      } else {
        patch.publishedDate = explicitDate;
      }
    }
    if (patch.publishedDate && Number(patch.publishedDate.slice(0, 4)) !== metadata.publishedYear) {
      issues.push({ field: 'metadataPatch.publishedYear', message: 'Specify the matching year because BookOrbit derives it from the date' });
    }
  }
  if (changesSeries(patch)) {
    const secondary = source.metadata.seriesMemberships?.slice(1) ?? [];
    if ((patch.seriesName === null && (secondary.length || metadata.seriesIndex != null)) ||
        (patch.seriesName != null && secondary.some((series) => seriesKey(series.seriesName) === seriesKey(patch.seriesName)))) {
      issues.push({ field: 'metadataPatch.seriesName', message: 'This change would replace or promote another series membership' });
    }
  }
  // The manual metadata endpoint rejects writes to locked fields. The editor's atomic endpoint
  // accepts an intentional edit together with the complete final set of locks.
  const lockTargets = Object.keys(patch).filter((field) => field !== 'customMetadata')
    .map((field) => field === 'publishedDate' ? 'publishedYear' : field);
  if ((lockTargets.length || taxonomyLockFields.some((field) => item.locks?.[field] !== undefined)) &&
      source.lockedFields === undefined) {
    issues.push({ field: 'lockedFields', message: 'Current metadata locks must be visible to edit these fields' });
  }
  const lockedFields = locksChanged || source.lockedFields?.some((field) => lockTargets.includes(field)) ? targetLocks : undefined;
  return { patch, issues, changed, lockedFields, hasWrite: Object.keys(patch).length > 0 || locksChanged };
}

function fileSignature(record: CatalogRecord) {
  return fingerprint(record.files.map((file) => canonicalJson(file)).sort());
}

export function sameBookFiles(first: CatalogRecord, second: CatalogRecord) {
  return fileSignature(first) === fileSignature(second);
}

function normalizedMetadata(metadata: Metadata, seriesEdited: boolean) {
  return {
    ...metadata,
    genres: metadata.genres?.slice().sort(),
    tags: metadata.tags?.slice().sort(),
    seriesMemberships: seriesEdited
      ? (metadata.seriesMemberships?.slice(1) ?? []).map(({ displayOrder: _displayOrder, ...series }) => series)
      : metadata.seriesMemberships,
  };
}

function valuesByFieldId(record: CatalogRecord) {
  return new Map((record.customMetadata ?? []).map(({ fieldId, value }) => [fieldId, value]));
}

export function verifyNormalization(
  before: CatalogRecord, observed: CatalogRecord, patch: BookPatch, expectedLocks = before.lockedFields,
) {
  const issues: PlanIssue[] = [];
  if (before.source.id !== observed.source.id || before.libraryId !== observed.libraryId) {
    issues.push({ field: 'destination', message: 'The observed record or library did not match the write intent' });
  }
  const filesUnchanged = sameBookFiles(before, observed);
  if (!filesUnchanged) issues.push({ field: 'source.files', message: 'The API-reported file list changed' });
  const { customMetadata, ...scalarPatch } = patch;
  const expected = normalizedMetadata({ ...before.metadata, ...scalarPatch }, changesSeries(patch));
  const actual = normalizedMetadata(observed.metadata, changesSeries(patch));
  for (const field of new Set([...Object.keys(expected), ...Object.keys(actual)] as (keyof Metadata)[])) {
    if (canonicalJson(expected[field]) !== canonicalJson(actual[field])) {
      issues.push({ field: `metadata.${field}`, message: 'The observed value differs from the intended or preserved value' });
    }
  }
  if (changesSeries(patch)) {
    const primary = observed.metadata.seriesMemberships?.[0];
    if (expected.seriesName ? primary?.seriesName !== expected.seriesName ||
        (primary.seriesIndex ?? null) !== (expected.seriesIndex ?? null) : primary !== undefined) {
      issues.push({ field: 'metadata.seriesMemberships', message: 'The primary series membership differs from the intended value' });
    }
  }

  const plannedCustomFields = valuesByFieldId(before);
  for (const { fieldId, value } of customMetadata ?? []) {
    if (value === null) plannedCustomFields.delete(fieldId);
    else plannedCustomFields.set(fieldId, value);
  }
  const currentCustomFields = valuesByFieldId(observed);
  if ((customMetadata?.length || before.customMetadata !== undefined) && observed.customMetadata === undefined) {
    issues.push({ field: 'customMetadata', message: 'Custom values were absent in the verification response' });
  }
  for (const id of new Set([...plannedCustomFields.keys(), ...currentCustomFields.keys()])) {
    if ((plannedCustomFields.get(id) ?? null) !== (currentCustomFields.get(id) ?? null)) {
      issues.push({ field: `customMetadata.${id}`, message: 'The observed custom value differs from the intended or preserved value' });
    }
  }
  if (!sameMetadataLocks(expectedLocks, observed.lockedFields)) {
    issues.push({ field: 'lockedFields', message: 'Metadata locks differ from the intended or preserved locks' });
  }
  if (!changesSeries(patch) && !changesPublicationDate(patch) && canonicalJson(before.issue) !== canonicalJson(observed.issue)) {
    issues.push({ field: 'issue', message: 'Issue metadata changed' });
  }
  return { issues, filesUnchanged };
}
