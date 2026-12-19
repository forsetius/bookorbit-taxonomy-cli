import { z } from 'zod';
import { moveSummarySchema } from './move-checkpoints.ts';

const moveEvent = z.union([
  moveSummarySchema,
  z.object({ bookId: z.int().positive(), status: z.enum(['success', 'merged', 'failed', 'skipped']) }),
]);
const frameSeparator = /\r?\n\r?\n/;

export async function readMoveSummary(body: NonNullable<Response['body']>, bookId: number) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return undefined;
      buffer += decoder.decode(value, { stream: true });
      let end: RegExpExecArray | null;
      while ((end = frameSeparator.exec(buffer))) {
        const frame = buffer.slice(0, end.index);
        buffer = buffer.slice(end.index + end[0].length);
        const data = frame.split(/\r?\n/).filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trimStart()).join('\n');
        if (!data) continue;
        const event = moveEvent.parse(JSON.parse(data));
        if ('done' in event) return event;
        if (event.bookId !== bookId) throw new Error('BookOrbit streamed a different book ID');
      }
      if (buffer.length > 64 * 1024) throw new Error('BookOrbit returned an oversized move event');
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
