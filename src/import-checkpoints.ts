import { z } from 'zod';
import { dockFinalizeResultSchema, isExplicitWriteRejection } from './api-client.ts';
import { bookPatchSchema, sameMetadataLocks, validMetadataWrite } from './normalization.ts';
import { needsReview, plannedMetadataLocks } from './plan.ts';
import type { Change, Plan } from './plan.ts';
import { canonicalJson, fingerprintSchema, recordFingerprint, recordIdSchema, recordSchema, snapshotSchema } from './records.ts';

const event = z.strictObject({ at: z.iso.datetime(), dockId: recordIdSchema });
const databaseId = z.int().positive();
const httpStatus = z.int().min(100).max(599).optional();
const stage = event.extend({
  type: z.literal('dock-stage-requested'),
  before: recordSchema,
  target: z.strictObject({ libraryId: databaseId, folderId: databaseId }),
  selectedFingerprint: fingerprintSchema,
  unchangedLayersFingerprint: fingerprintSchema,
  joinTarget: recordSchema.optional(),
});
const staged = event.extend({ type: z.literal('dock-staged'), fingerprint: fingerprintSchema });
const stageResponse = event.extend({ type: z.literal('dock-stage-response'), httpStatus });
const recoveryEvidence = z.strictObject({
  existingBookIds: z.array(recordIdSchema),
  primaryPath: z.string().startsWith('/').min(2),
});
const finalize = event.extend({
  type: z.literal('dock-finalize-requested'),
  recovery: recoveryEvidence.optional(),
});
const finalization = event.extend({
  type: z.literal('dock-finalize-response'),
  httpStatus,
  result: dockFinalizeResultSchema.optional(),
  jobId: z.union([databaseId, z.string().regex(/^[A-Za-z0-9_-]{1,80}$/)]).optional(),
  existingTarget: z.boolean().optional(),
});
const recovered = event.extend({
  type: z.literal('dock-finalize-reconciled'),
  bookId: recordIdSchema,
  fingerprint: fingerprintSchema,
});
const post = event.extend({
  type: z.literal('dock-post-requested'),
  before: recordSchema,
  patch: bookPatchSchema,
  lockedFields: z.array(z.string()).optional(),
});
const postResponse = event.extend({ type: z.literal('dock-post-response'), httpStatus });
const verified = event.extend({ type: z.literal('dock-verified'), book: recordSchema });

export const dockEventSchema = z.discriminatedUnion('type', [
  stage, stageResponse, staged, finalize, finalization, recovered, post, postResponse, verified,
]);
export type DockEvent = z.infer<typeof dockEventSchema>;
export type DockRecoveryEvidence = z.infer<typeof recoveryEvidence>;

export interface DockCheckpoint {
  stage: z.infer<typeof stage>;
  stageResponse?: z.infer<typeof stageResponse>;
  staged?: z.infer<typeof staged>;
  finalizing?: z.infer<typeof finalize>;
  finalization?: z.infer<typeof finalization>;
  recovered?: z.infer<typeof recovered>;
  post?: z.infer<typeof post>;
  postResponse?: z.infer<typeof postResponse>;
  verified?: z.infer<typeof verified>;
}

export function finalizedBookId(checkpoint: DockCheckpoint | undefined) {
  if (checkpoint?.recovered) return checkpoint.recovered.bookId;
  const { httpStatus, result, dockId, existingTarget } = checkpoint?.finalization ?? {};
  const entry = result?.results[0];
  const joinBookId = checkpoint?.stage.joinTarget?.source.id;
  if (httpStatus !== undefined && httpStatus >= 200 && httpStatus < 300 && httpStatus !== 202 &&
      result?.total === 1 && result.succeeded === 1 && result.failed === 0 && result.results.length === 1 &&
      entry?.fileId === Number(dockId) && entry.success && entry.bookId != null &&
      !entry.isDuplicate && (joinBookId === undefined
        ? entry.existingBookId == null && !existingTarget
        : String(entry.bookId) === joinBookId && (entry.existingBookId == null || String(entry.existingBookId) === joinBookId))) {
    return String(entry.bookId);
  }
  return undefined;
}

export function mayHaveFinalized(checkpoint: DockCheckpoint | undefined) {
  const recorded = checkpoint?.finalization;
  return !!checkpoint?.finalizing && !checkpoint.recovered && !recorded?.result && !recorded?.existingTarget &&
    recorded?.httpStatus !== 202 && (recorded?.httpStatus === undefined || recorded.httpStatus < 300 || recorded.httpStatus >= 500);
}

export function finalizationRecovery(checkpoint: DockCheckpoint | undefined) {
  return mayHaveFinalized(checkpoint) ? checkpoint?.finalizing?.recovery : undefined;
}

export function applyDockEvent(checkpoints: Map<string, DockCheckpoint>, next: DockEvent) {
  const prior = checkpoints.get(next.dockId);
  if (next.type === 'dock-stage-requested' && !prior &&
      (!next.joinTarget || (next.joinTarget.source.kind === 'book' && next.joinTarget.libraryId === next.target.libraryId)) &&
      next.before.source.kind === 'dock' && next.before.source.id === next.dockId) {
    checkpoints.set(next.dockId, { stage: next });
    return;
  }
  if (!prior || prior.verified) throw new Error('Invalid Dock checkpoint sequence in journal');
  const bookId = finalizedBookId(prior);
  if (next.type === 'dock-stage-response' && !prior.stageResponse && !prior.staged) prior.stageResponse = next;
  else if (next.type === 'dock-staged' && !prior.staged) prior.staged = next;
  else if (next.type === 'dock-finalize-requested' && prior.staged && !prior.finalizing) prior.finalizing = next;
  else if (next.type === 'dock-finalize-response' && prior.finalizing && !prior.finalization && !prior.recovered) prior.finalization = next;
  else if (next.type === 'dock-finalize-reconciled') {
    const recovery = finalizationRecovery(prior);
    const matchedJoin = prior.stage.joinTarget?.source.id === next.bookId && mayHaveFinalized(prior);
    if (prior.recovered || (!matchedJoin && (!recovery || recovery.existingBookIds.includes(next.bookId)))) {
      throw new Error('Invalid Dock recovery in journal');
    }
    prior.recovered = next;
  }
  else if (next.type === 'dock-post-requested' && bookId && validMetadataWrite(next.before, next.patch, next.lockedFields) &&
      next.before.source.kind === 'book' && next.before.source.id === bookId &&
      next.before.libraryId === prior.stage.target.libraryId &&
      (!prior.post || (isExplicitWriteRejection(prior.postResponse?.httpStatus) &&
        next.before.source.fingerprint === prior.post.before.source.fingerprint &&
        canonicalJson(next.patch) === canonicalJson(prior.post.patch) &&
        canonicalJson(next.lockedFields) === canonicalJson(prior.post.lockedFields)))) {
    prior.post = next;
    prior.postResponse = undefined;
  }
  else if (next.type === 'dock-post-response' && prior.post && !prior.postResponse) prior.postResponse = next;
  else if (next.type === 'dock-verified' && bookId && next.book.source.kind === 'book' &&
      next.book.source.id === bookId && next.book.libraryId === prior.stage.target.libraryId) prior.verified = next;
  else throw new Error('Invalid Dock checkpoint sequence in journal');
}

export function assertDockJournalSources(
  plan: Plan,
  checkpoints: ReadonlyMap<string, DockCheckpoint>,
  snapshot: z.infer<typeof snapshotSchema>,
) {
  const approved = new Map(plan.items
    .filter((item): item is Extract<Change, { decision: 'import' }> => item.decision === 'import' && !needsReview(item))
    .map((item) => [item.source.id, item]));
  const records = new Map(snapshot.records.filter(({ source }) => source.kind === 'dock')
    .map((record) => [record.source.id, record]));
  for (const [dockId, { stage, post: postIntent }] of checkpoints) {
    const item = approved.get(dockId);
    const target = snapshot.libraryMappings.find((mapping) => mapping.key === item?.destination);
    if (stage.joinTarget || !item || target?.library?.id !== stage.target.libraryId || target?.folderId !== stage.target.folderId) {
      throw new Error('Journal contains a Dock write outside the approved plan');
    }
    if (postIntent && !sameMetadataLocks(
      postIntent.lockedFields ?? postIntent.before.lockedFields, plannedMetadataLocks(item, postIntent.before),
    )) throw new Error('Journal contains Dock metadata locks outside the approved plan');
    // The list-only duplicate hint can be absent on detail reads.
    const baseline = records.get(dockId);
    const { source, ...before } = stage.before;
    if (baseline?.source.fingerprint !== source.fingerprint ||
        recordFingerprint({ kind: source.kind, id: source.id }, before) !== source.fingerprint) {
      throw new Error('Dock write intent does not match the saved snapshot');
    }
  }
}
