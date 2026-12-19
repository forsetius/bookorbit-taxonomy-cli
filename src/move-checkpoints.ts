import { z } from 'zod';
import { fingerprintSchema, recordIdSchema, recordSchema } from './records.ts';

export const moveSummarySchema = z.object({
  done: z.literal(true),
  processed: z.int().nonnegative(),
  succeeded: z.int().nonnegative(),
  merged: z.int().nonnegative(),
  failed: z.int().nonnegative(),
  skipped: z.int().nonnegative(),
  cancelled: z.boolean(),
});

const base = z.strictObject({ at: z.iso.datetime(), moveBookId: recordIdSchema });
const requested = base.extend({
  type: z.literal('move-requested'),
  before: recordSchema,
  target: z.strictObject({ libraryId: z.int().positive(), folderId: z.int().positive(), path: z.string() }),
});
const accepted = base.extend({
  type: z.literal('move-response'),
  httpStatus: z.int().min(100).max(599),
  jobId: z.uuid().optional(),
});
const finished = base.extend({ type: z.literal('move-finished'), summary: moveSummarySchema });
const verified = base.extend({ type: z.literal('move-verified'), fingerprint: fingerprintSchema });

export const moveEventSchema = z.discriminatedUnion('type', [requested, accepted, finished, verified]);
export type MoveEvent = z.infer<typeof moveEventSchema>;
export interface MoveCheckpoint {
  request: z.infer<typeof requested>;
  response?: z.infer<typeof accepted>;
  finished?: z.infer<typeof finished>;
  verified?: z.infer<typeof verified>;
}

export function applyMoveEvent(checkpoints: Map<string, MoveCheckpoint>, event: MoveEvent) {
  const prior = checkpoints.get(event.moveBookId);
  if (event.type === 'move-requested' && !prior && event.before.source.kind === 'book' &&
      event.before.source.id === event.moveBookId && event.before.libraryId != null &&
      event.before.libraryId !== event.target.libraryId) {
    checkpoints.set(event.moveBookId, { request: event });
    return;
  }
  if (!prior || prior.verified) throw new Error('Invalid move checkpoint sequence in journal');
  if (event.type === 'move-response' && !prior.response) prior.response = event;
  else if (event.type === 'move-finished' && prior.response?.httpStatus === 200 && !prior.finished) prior.finished = event;
  else if (event.type === 'move-verified') prior.verified = event;
  else throw new Error('Invalid move checkpoint sequence in journal');
}
