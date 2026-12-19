import { z } from 'zod';
import { canonicalJson, libraryKeySchema, recordFingerprint, referenceSchema, snapshotSchema } from './records.ts';
import type { CatalogRecord, Metadata, Reference } from './records.ts';
import { validateTaxonomy } from './taxonomy.ts';
import { customFieldKeys, customFieldLibraries, taxonomyVersion } from './taxonomy-v1.1.ts';

const nonEmptyText = z.string().regex(/\S/);
const editionYear = z.int().min(1000).max(2200);

export const metadataPatchSchema = z.strictObject({
  title: nonEmptyText.max(1000).optional(),
  subtitle: nonEmptyText.max(1000).nullable().optional(),
  authors: z.array(nonEmptyText).optional(),
  description: nonEmptyText.nullable().optional(),
  publisher: nonEmptyText.max(500).nullable().optional(),
  publishedDate: z.iso.date().nullable().optional(),
  publishedYear: editionYear.nullable().optional(),
  language: nonEmptyText.max(100).nullable().optional(),
  pageCount: z.int().positive().nullable().optional(),
  isbn10: z.string().regex(/^\d{9}[0-9X]$/).nullable().optional(),
  isbn13: z.string().regex(/^97[89]\d{10}$/).nullable().optional(),
  seriesName: nonEmptyText.max(500).nullable().optional(),
  seriesIndex: z.string().max(20).regex(/^\d+(?:\.\d+)?$/).nullable().optional(),
});

const taxonomySchema = z.strictObject({
  genres: z.array(nonEmptyText).max(4),
  tags: z.array(nonEmptyText),
  customFields: z.partialRecord(z.enum(customFieldKeys),
    nonEmptyText.nullable()),
});

const itemSchema = z.strictObject({
  source: referenceSchema,
  reason: nonEmptyText,
  evidence: z.array(nonEmptyText),
  reviewRequired: z.boolean(),
  uncertainty: z.enum(['low', 'medium', 'high']).optional(),
});

const changeSchema = itemSchema.extend({
  destination: libraryKeySchema,
  taxonomy: taxonomySchema,
  metadataPatch: metadataPatchSchema.optional(),
  locks: z.strictObject({ genres: z.boolean().optional(), tags: z.boolean().optional() }).optional(),
});

const planItemSchema = z.discriminatedUnion('decision', [
  changeSchema.extend({ decision: z.literal('import'), source: referenceSchema.extend({ kind: z.literal('dock') }) }),
  changeSchema.extend({ decision: z.literal('normalize'), source: referenceSchema.extend({ kind: z.literal('book') }) }),
  itemSchema.extend({ decision: z.literal('review') }),
  itemSchema.extend({ decision: z.literal('skip') }),
]);

export const planSchema = z.strictObject({
  schemaVersion: z.literal(1),
  taxonomyVersion: z.literal(taxonomyVersion),
  snapshotId: snapshotSchema.shape.snapshotId,
  items: z.array(planItemSchema).min(1),
});

export type Plan = z.infer<typeof planSchema>;
export type PlanItem = z.infer<typeof planItemSchema>;
export type Change = Extract<PlanItem, { decision: 'import' | 'normalize' }>;
export type Normalization = Extract<PlanItem, { decision: 'normalize' }>;

export interface PlanIssue {
  source?: Reference;
  field: string;
  message: string;
}

export function isChange(item: PlanItem): item is Change {
  return item.decision === 'import' || item.decision === 'normalize';
}

export function needsReview(item: PlanItem): boolean {
  return item.decision === 'review' || item.reviewRequired || item.uncertainty === 'high';
}

export function referenceKey(reference: Reference): string {
  return `${reference.kind}:${reference.id}`;
}

export function validatePlan(value: unknown): { plan?: Plan; issues: PlanIssue[] } {
  const result = planSchema.safeParse(value);
  if (!result.success) {
    return { issues: result.error.issues.map((issue) => ({
      field: issue.path.join('.'), message: issue.message,
    })) };
  }
  const plan = result.data;
  const issues: PlanIssue[] = [];
  const seen = new Set<string>();
  for (const item of plan.items) {
    const key = referenceKey(item.source);
    if (seen.has(key)) issues.push({ source: item.source, field: 'source', message: 'A source can appear only once in a plan' });
    seen.add(key);
    if (!isChange(item)) continue;
    const taxonomyIssues = validateTaxonomy(item.destination, item.taxonomy);
    for (const issue of taxonomyIssues) {
      // A point update can take its Game from the existing record. The online preflight checks it.
      if (issue.field === 'customFields.game_edition' && item.decision === 'normalize' &&
          item.taxonomy.customFields.game_edition && !Object.hasOwn(item.taxonomy.customFields, 'game')) continue;
      issues.push({ source: item.source, ...issue });
    }
    const patch = item.metadataPatch;
    if (patch?.publishedDate && patch.publishedYear && Number(patch.publishedDate.slice(0, 4)) !== patch.publishedYear) {
      issues.push({ source: item.source, field: 'metadataPatch.publishedYear', message: 'Publication date and year disagree' });
    }
    if (patch?.seriesIndex && patch.seriesName === null) {
      issues.push({ source: item.source, field: 'metadataPatch.seriesIndex', message: 'A series index requires a series name' });
    }
  }
  return { plan, issues };
}

export function sourcesInSnapshot(plan: Plan, snapshot: z.infer<typeof snapshotSchema>, instanceId?: string) {
  const issues: PlanIssue[] = [];
  if (snapshot.snapshotId !== plan.snapshotId) issues.push({ field: 'snapshotId', message: 'Snapshot ID differs from the plan' });
  if (instanceId !== undefined && snapshot.instanceId !== instanceId) {
    issues.push({ field: 'snapshotId', message: 'Snapshot came from a different BookOrbit origin' });
  }

  const references = new Map<string, CatalogRecord>();
  const wanted = new Set(plan.items.map((item) => referenceKey(item.source)));
  for (const record of snapshot.records) {
    const key = referenceKey(record.source);
    if (!wanted.has(key)) continue;
    if (references.has(key)) issues.push({ source: record.source, field: 'source', message: 'Snapshot contains a repeated source' });
    references.set(key, record);
  }
  for (const { source } of plan.items) {
    const record = references.get(referenceKey(source));
    if (record?.source.fingerprint !== source.fingerprint) {
      issues.push({ source, field: 'source', message: 'Source ID and fingerprint do not match the snapshot' });
      continue;
    }
    const { source: reference, ...fields } = record;
    if (recordFingerprint({ kind: reference.kind, id: reference.id }, fields) !== source.fingerprint) {
      issues.push({ source, field: 'source', message: 'Record data does not match the fingerprint stored in the snapshot' });
    }
  }
  return issues;
}

export function proposedMetadata(item: Change, record: CatalogRecord): Metadata {
  return { ...record.metadata, ...item.metadataPatch, genres: item.taxonomy.genres, tags: item.taxonomy.tags };
}

export function taxonomicCustomFields(record: CatalogRecord) {
  return Object.fromEntries((record.customMetadata ?? [])
    .filter((entry) => Object.hasOwn(customFieldLibraries, entry.key)).map((entry) => [entry.key, entry.value]));
}

export const taxonomyLockFields = ['genres', 'tags'] as const;

export function plannedMetadataLocks(item: Change, record: CatalogRecord) {
  if (!record.lockedFields || !item.locks) return record.lockedFields;
  const fields = new Set(record.lockedFields);
  for (const field of taxonomyLockFields) {
    if (item.locks[field] === true) fields.add(field);
    if (item.locks[field] === false) fields.delete(field);
  }
  return [...fields];
}

export function diffChange(item: Change, record: CatalogRecord) {
  const changes = [];
  const existingFields = taxonomicCustomFields(record);
  const metadata = proposedMetadata(item, record);
  const fields = ['genres', 'tags', ...Object.keys(item.metadataPatch ?? {})] as (keyof Metadata)[];
  for (const field of fields) {
    const before = record.metadata[field];
    const after = metadata[field];
    if (canonicalJson(before) !== canonicalJson(after)) changes.push({ field, before, after });
  }
  for (const [key, after] of Object.entries(item.taxonomy.customFields)) {
    const before = existingFields[key];
    if ((before ?? null) !== after) changes.push({ field: `customFields.${key}`, before, after });
  }
  for (const field of taxonomyLockFields) {
    const after = item.locks?.[field];
    const before = record.lockedFields?.includes(field);
    if (after !== undefined && before !== after) changes.push({ field: `locks.${field}`, before, after });
  }
  return changes;
}

export function compareChange(item: Change, baseline: CatalogRecord, current: CatalogRecord | undefined) {
  const customValues = current?.customMetadata === undefined ? undefined : taxonomicCustomFields(current);
  return diffChange(item, baseline).map(({ field, before, after }) => {
    let actual;
    if (field.startsWith('customFields.')) actual = customValues && (customValues[field.slice('customFields.'.length)] ?? null);
    else if (field.startsWith('locks.')) actual = current?.lockedFields?.includes(field.slice('locks.'.length));
    else actual = current?.metadata[field as keyof Metadata];
    const matches = (field === 'tags' || field === 'genres') && Array.isArray(actual) && Array.isArray(after)
      ? canonicalJson(actual.slice().sort()) === canonicalJson(after.slice().sort())
      : canonicalJson(actual) === canonicalJson(after);
    return { field, before, expected: after, actual, matches: current !== undefined && matches };
  });
}
