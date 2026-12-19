import { createHash } from 'node:crypto';
import { z } from 'zod';
import { libraryKeys, taxonomyVersion } from './taxonomy-v1.1.ts';

export const libraryKeySchema = z.enum(libraryKeys);
export const fingerprintSchema = z.string().regex(/^[0-9a-f]{64}$/);
export const recordIdSchema = z.string().regex(/^[1-9]\d*$/).refine((value) => Number.isSafeInteger(Number(value)), {
  error: 'Expected a positive safe integer represented as a decimal string',
});

export const referenceSchema = z.strictObject({
  kind: z.enum(['dock', 'book']),
  id: recordIdSchema,
  fingerprint: fingerprintSchema,
});

export const metadataSchema = z.object({
  title: z.string().nullish(),
  subtitle: z.string().nullish(),
  authors: z.array(z.string()).optional(),
  narrators: z.array(z.string()).optional(),
  description: z.string().nullish(),
  publisher: z.string().nullish(),
  publishedDate: z.string().nullish(),
  publishedYear: z.int().nullish(),
  originalPublishedYear: z.int().nullish(),
  language: z.string().nullish(),
  pageCount: z.int().nullish(),
  isbn10: z.string().nullish(),
  isbn13: z.string().nullish(),
  editionName: z.string().nullish(),
  seriesName: z.string().nullish(),
  seriesIndex: z.union([z.number(), z.string()]).nullish(),
  hardcoverId: z.string().nullish(),
  hardcoverEditionId: z.string().nullish(),
  openLibraryId: z.string().nullish(),
  seriesMemberships: z.array(z.object({
    series: z.string().optional(),
    seriesName: z.string().optional(),
    sequence: z.union([z.number(), z.string()]).nullish(),
    seriesIndex: z.union([z.number(), z.string()]).nullish(),
    seriesId: z.int().optional(),
    displayOrder: z.int().optional(),
    expectedBookCount: z.int().nullish(),
    kind: z.string().optional(),
    isPrimary: z.boolean().optional(),
    isActive: z.boolean().optional(),
    unit: z.string().nullish(),
    volumeIndex: z.union([z.number(), z.string()]).nullish(),
    seriesUnit: z.string().nullish(),
    seriesVolumeIndex: z.union([z.number(), z.string()]).nullish(),
  })).nullish(),
  genres: z.array(z.string()).optional(),
  tags: z.array(z.string()).optional(),
});

const customFieldValue = z.union([z.string(), z.number(), z.boolean(), z.null()]);
export const customMetadataSchema = z.array(z.object({
  fieldId: z.int().positive(),
  key: z.string(),
  type: z.string(),
  value: customFieldValue,
}));

const fileSchema = z.object({
  id: recordIdSchema.optional(),
  name: z.string().nullable(),
  format: z.string().nullable(),
  role: z.string(),
  sizeBytes: z.int().nonnegative().nullable(),
  reportedHash: z.string().nullish(),
  sortOrder: z.int().nullish(),
});

export const issueSchema = z.object({
  date: z.string().nullish(),
  precision: z.string().nullish(),
  endDate: z.string().nullish(),
  number: z.string().nullish(),
  numberEnd: z.string().nullish(),
  volume: z.string().nullish(),
  label: z.string().nullish(),
  special: z.boolean().optional(),
});

export const recordSchema = z.object({
  source: referenceSchema,
  metadata: metadataSchema,
  layers: z.object({
    embedded: metadataSchema.nullable(),
    selected: metadataSchema.nullable(),
    fetched: metadataSchema.nullable(),
  }).optional(),
  customMetadata: customMetadataSchema.optional(),
  lockedFields: z.array(z.string()).optional(),
  files: z.array(fileSchema),
  fileEvidence: z.enum(['dock-unit', 'dock-entry', 'book-api']),
  status: z.string(),
  revision: z.string().nullish(),
  libraryId: z.int().positive().nullish(),
  folderId: z.int().positive().nullish(),
  dockId: z.int().positive().nullish(),
  holdReason: z.string().nullish(),
  alsoIn: z.array(z.string()).optional(),
  hasError: z.boolean().optional(),
  issue: issueSchema.optional(),
});

export const snapshotHeaderSchema = z.object({
  schemaVersion: z.literal(1),
  taxonomyVersion: z.literal(taxonomyVersion),
  snapshotId: z.uuid(),
  instanceId: fingerprintSchema,
  collectedAt: z.iso.datetime(),
  scope: z.enum(['inventory', 'dock', 'books']),
});

export const snapshotSchema = snapshotHeaderSchema.extend({
  records: z.array(recordSchema),
  libraryMappings: z.array(z.object({
    key: libraryKeySchema,
    library: z.object({ id: z.int().positive() }).optional(),
    folderId: z.int().positive().optional(),
  })),
});

export type CatalogRecord = z.infer<typeof recordSchema>;
export type Reference = z.infer<typeof referenceSchema>;
export type Metadata = z.infer<typeof metadataSchema>;
export type RecordKind = Reference['kind'];
export type SnapshotHeader = z.infer<typeof snapshotHeaderSchema>;

export function canonicalJson(value: unknown): string | undefined {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    return Object.fromEntries(Object.entries(item).sort(([first], [second]) =>
      first < second ? -1 : first > second ? 1 : 0,
    ));
  });
}

export function fingerprint(value: unknown): string {
  const serialized = canonicalJson(value);
  if (serialized === undefined) throw new Error('Cannot fingerprint a value without a JSON representation');
  return createHash('sha256').update(serialized, 'utf8').digest('hex');
}

export function recordFingerprint(source: Omit<Reference, 'fingerprint'>, fields: Omit<CatalogRecord, 'source'>) {
  const orderedFiles = [...fields.files].sort((first, second) =>
    Buffer.compare(Buffer.from(canonicalJson(first) ?? ''), Buffer.from(canonicalJson(second) ?? '')),
  );
  const orderedCustomFields = fields.customMetadata?.slice().sort((first, second) => first.fieldId - second.fieldId);
  // The list-only duplicate hint can change independently of this record.
  const { alsoIn: _alsoIn, ...stableFields } = fields;
  const fieldsForFingerprint = {
    ...stableFields,
    files: orderedFiles,
    customMetadata: orderedCustomFields,
    lockedFields: fields.lockedFields?.slice().sort(),
  };
  return fingerprint({ ...source, ...fieldsForFingerprint });
}

export function createRecord(kind: RecordKind, id: number, fields: Omit<CatalogRecord, 'source'>): CatalogRecord {
  const source = { kind, id: String(id) };
  return { ...fields, source: { ...source, fingerprint: recordFingerprint(source, fields) } };
}

export function snapshotRecord(records: CatalogRecord[], kind: RecordKind, recordId: string) {
  const matches = records.filter(({ source }) => source.kind === kind && source.id === recordId);
  const [record] = matches;
  if (!record || matches.length !== 1) throw new Error(`The snapshot must contain exactly one ${kind} record #${recordId}`);
  const { source, ...fields } = record;
  if (recordFingerprint({ kind, id: recordId }, fields) !== source.fingerprint) throw new Error('The saved snapshot record changed');
  return record;
}
