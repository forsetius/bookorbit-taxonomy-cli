import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { readMoveSummary } from './move-stream.ts';
import { recordIdSchema } from './records.ts';

export class ApiError extends Error {
  readonly status?: number;
  readonly category: 'http' | 'network' | 'schema';

  constructor(category: ApiError['category'], route: string, status?: number) {
    const detail = status === undefined ? category : `HTTP ${status}`;
    super(`BookOrbit ${route}: ${detail}`);
    this.category = category;
    this.status = status;
  }
}

function retryDelay(attempt: number, header: string | null): number {
  const requested = header === null ? 0 : /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
  return Math.max(Number.isNaN(requested) ? 0 : requested, 200 * 2 ** attempt + Math.floor(Math.random() * 200));
}

const readOnlyBookQuery = /^\/api\/v1\/libraries\/[1-9]\d*\/books$/;
const maxRetryDelay = 30_000;
const dockFinalizePath = '/api/v1/book-dock/finalize';
export const dockFinalizeResultSchema = z.object({
  total: z.int().nonnegative(),
  succeeded: z.int().nonnegative(),
  failed: z.int().nonnegative(),
  results: z.array(z.object({
    fileId: z.int().positive(),
    success: z.boolean(),
    bookId: z.int().positive().nullish(),
    isDuplicate: z.boolean().optional(),
    existingBookId: z.int().positive().nullish(),
    errorCode: z.string().regex(/^[A-Z_]{1,60}$/).optional().catch(undefined),
  })),
});
const dockJobIdSchema = z.union([z.int().positive(), z.string().regex(/^[A-Za-z0-9_-]{1,80}$/)]);
export const isExplicitWriteRejection = (status: number | undefined) =>
  status !== undefined && [400, 401, 403, 404, 405, 412, 415, 422, 429].includes(status);

export interface DockTarget { libraryId: number; folderId: number }
const movePreviewPath = '/api/v1/books/move/preview';
const movePreviewSchema = z.object({
  targetLibraryId: z.int().positive(),
  targetFolderId: z.int().positive(),
  totalSelected: z.int().nonnegative(),
  readyCount: z.int().nonnegative(),
  ready: z.array(z.object({
    bookId: z.int().positive(), currentPath: z.string(), targetPath: z.string(), layoutChange: z.string().nullable(),
  })),
  alreadyInTargetCount: z.int().nonnegative(),
  collisionCount: z.int().nonnegative(),
  collisions: z.array(z.object({
    bookId: z.int().positive(), kind: z.string(), existingBookId: z.int().positive().nullable(), targetPath: z.string(),
  })),
  ineligibleCount: z.int().nonnegative(),
  ineligible: z.array(z.object({ bookId: z.int().positive(), reason: z.string() })),
  warnings: z.object({
    accessLosers: z.array(z.unknown()).transform((entries) => entries.length),
    koboImpact: z.array(z.unknown()).transform((entries) => entries.length),
    layout: z.object({ change: z.string(), bookCount: z.int().positive() }).nullable(),
    formatMismatches: z.array(z.object({ bookId: z.int().positive(), format: z.string() })),
    crossDevice: z.boolean(),
  }),
  requiresReview: z.boolean(),
});

export class ApiClient {
  readonly origin: string;
  readonly #apiKey: string;
  readonly #timeout: number;

  constructor(origin: string, apiKey: string, timeout = 15_000) {
    this.origin = new URL(origin).origin;
    this.#apiKey = apiKey;
    this.#timeout = timeout;
  }

  #redact(value: unknown): unknown {
    if (typeof value === 'string') return value.replaceAll(this.#apiKey, '[REDACTED]');
    if (Array.isArray(value)) return value.map((entry: unknown) => this.#redact(entry));
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, entry]) => [
        key.replaceAll(this.#apiKey, '[REDACTED]'), this.#redact(entry),
      ]));
    }
    return value;
  }

  assertCredentialFree(value: unknown): void {
    if (JSON.stringify(value)?.includes(this.#apiKey)) {
      throw new Error('Configured API key appears in the supplied run data');
    }
  }

  async patchBookMetadata(recordId: string, patch: object, lockedFields?: readonly string[]): Promise<number> {
    const bookPath = `/api/v1/books/${recordIdSchema.parse(recordId)}`;
    const path = lockedFields === undefined ? `${bookPath}/metadata` : `${bookPath}/metadata-and-locks`;
    const payload = lockedFields === undefined ? patch : { metadata: patch, lockedFields };
    const response = await this.#send('PATCH', path, payload);
    await response.body?.cancel().catch(() => undefined);
    return response.status;
  }

  async patchDockFile(recordId: string, target: DockTarget, selectedMetadata?: Record<string, unknown>) {
    const path = `/api/v1/book-dock/files/${recordIdSchema.parse(recordId)}`;
    const response = await this.#send('PATCH', path, {
      targetLibraryId: target.libraryId, targetFolderId: target.folderId, selectedMetadata,
    });
    await response.body?.cancel().catch(() => undefined);
    return response.status;
  }

  async previewDockImport(recordId: string, target: DockTarget, joinBookId?: string) {
    const response = await this.#send('POST', `${dockFinalizePath}/preview`, this.#dockSelection(recordId, target, joinBookId));
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new ApiError('http', 'Dock finalization preview', response.status);
    }
    return this.#responseJson(response, 'Dock finalization preview', z.object({
      total: z.int().nonnegative(),
      ready: z.int().nonnegative(),
      truncated: z.boolean().optional(),
      items: z.array(z.object({
        fileId: z.int().positive(), status: z.string(), libraryId: z.int().positive().nullish(),
        newName: z.string().nullish(),
        existingBookId: z.int().positive().nullish(), suggestedJoinBook: z.unknown().optional(),
        joinsBook: z.object({ bookId: z.int().positive() }).nullish(),
      })),
    }));
  }

  async previewBookMove(recordId: string, target: DockTarget) {
    const response = await this.#send('POST', movePreviewPath, {
      selection: { bookIds: [Number(recordIdSchema.parse(recordId))] },
      targetLibraryId: target.libraryId,
      targetFolderId: target.folderId,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new ApiError('http', 'Book move preview', response.status);
    }
    return this.#responseJson(response, 'Book move preview', movePreviewSchema);
  }

  async moveBook(
    recordId: string, target: DockTarget, receive: (response: { httpStatus: number; jobId?: string }) => Promise<void>,
  ) {
    const bookId = Number(recordIdSchema.parse(recordId));
    const response = await this.#send('POST', '/api/v1/books/move', {
      selection: { bookIds: [bookId] }, targetLibraryId: target.libraryId, targetFolderId: target.folderId, collisionPolicy: 'skip',
    }, Math.max(this.#timeout, 120_000));
    const job = z.uuid().safeParse(response.headers.get('x-bulk-run-id'));
    await receive({ httpStatus: response.status, jobId: job.success ? job.data : undefined });
    if (response.status !== 200 || !response.body || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
      await response.body?.cancel().catch(() => undefined);
      return undefined;
    }
    try {
      return await readMoveSummary(response.body, bookId);
    } catch {
      throw new ApiError('schema', 'Book move progress', response.status);
    }
  }

  async finalizeDockFile(recordId: string, target: DockTarget, joinBookId?: string) {
    const response = await this.#send('POST', dockFinalizePath, this.#dockSelection(recordId, target, joinBookId), Math.max(this.#timeout, 120_000));
    if (response.status === 202) {
      const body = await this.#responseJson(response, 'Dock finalization', z.object({ jobId: dockJobIdSchema.optional() }))
        .catch(() => undefined);
      return { httpStatus: response.status, jobId: body?.jobId };
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { httpStatus: response.status };
    }
    return {
      httpStatus: response.status,
      result: await this.#responseJson(response, 'Dock finalization', dockFinalizeResultSchema),
    };
  }

  #dockSelection(recordId: string, target: DockTarget, joinBookId?: string) {
    const fileId = Number(recordIdSchema.parse(recordId));
    const joinBook = joinBookId === undefined ? undefined : { bookId: Number(recordIdSchema.parse(joinBookId)) };
    return { fileIds: [fileId], overrides: [{ fileId, libraryId: target.libraryId, folderId: target.folderId, joinBook }] };
  }

  async #responseJson<Schema extends z.ZodType>(response: Response, route: string, schema: Schema): Promise<z.output<Schema>> {
    try {
      return schema.parse(this.#redact(await response.json()));
    } catch {
      throw new ApiError('schema', route, response.status);
    }
  }

  async #send(method: 'PATCH' | 'POST', path: string, payload: object, timeout = this.#timeout) {
    this.assertCredentialFree(payload);
    try {
      return await fetch(new URL(path, this.origin), {
        method,
        headers: { 'X-Api-Key': this.#apiKey, 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        redirect: 'manual',
        signal: AbortSignal.timeout(timeout),
      });
    } catch {
      throw new ApiError('network', `${method} ${path}`);
    }
  }

  async read<Schema extends z.ZodType>(
    path: string,
    schema: Schema,
    options: { query?: URLSearchParams; bookQuery?: object } = {},
  ): Promise<z.output<Schema>> {
    const url = new URL(path, this.origin);
    if (url.origin !== this.origin || !path.startsWith('/') || path.startsWith('//') || url.username || url.password) {
      throw new Error('BookOrbit API route must stay on the configured origin');
    }
    if (options.bookQuery && !readOnlyBookQuery.test(url.pathname)) {
      throw new Error('POST is only enabled for the read-only library books query');
    }
    if (options.query) url.search = options.query.toString();
    const headers: Record<string, string> = { accept: 'application/json' };
    // OpenAPI is served outside the authenticated API.
    if (url.pathname.startsWith('/api/v1/')) headers['X-Api-Key'] = this.#apiKey;
    const method = options.bookQuery ? 'POST' : 'GET';
    if (options.bookQuery) headers['content-type'] = 'application/json';
    const route = `${method} ${url.pathname}`;
    for (let attempt = 0; ; attempt++) {
      const requestSignal = AbortSignal.timeout(this.#timeout);
      let response: Response;
      try {
        response = await fetch(url, {
          method, headers, redirect: 'manual', signal: requestSignal,
          body: options.bookQuery ? JSON.stringify(options.bookQuery) : undefined,
        });
        if (response.ok) {
          const value: unknown = await response.json();
          const result = schema.safeParse(this.#redact(value));
          if (!result.success) throw new ApiError('schema', route);
          return result.data;
        }
      } catch (error) {
        if (error instanceof ApiError) throw error;
        if (error instanceof SyntaxError) throw new ApiError('schema', route);
        if (attempt === 2) throw new ApiError('network', route);
        await delay(retryDelay(attempt, null));
        continue;
      }

      const retryAfter = response.headers.get('retry-after');
      await response.body?.cancel().catch(() => undefined);
      const wait = retryDelay(attempt, retryAfter);
      const retryable = response.status === 429 || response.status >= 500;
      if (!retryable || attempt === 2 || wait > maxRetryDelay) throw new ApiError('http', route, response.status);
      await delay(wait);
    }
  }
}
