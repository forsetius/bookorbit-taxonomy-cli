import { strict as assert } from 'node:assert';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { ApiClient, ApiError } from '../src/api-client.ts';
import { BookOrbit } from '../src/bookorbit.ts';
import type { Library } from '../src/bookorbit.ts';
import { discover } from '../src/discovery.ts';
import { audit, snapshot } from '../src/inventory.ts';
import { writeJson } from '../src/json-output.ts';
import { validatePlan } from '../src/plan.ts';
import { dryRun } from '../src/preflight.ts';
import { snapshotSchema } from '../src/records.ts';

const origin = 'http://bookorbit.example';
const secret = 'bok_synthetic_bookorbit_secret';
const library: Library = {
  id: 21, name: 'Informatyka', organizationMode: 'book_per_folder', folders: [{ id: 22, path: '/books/it' }],
  allowedFormats: ['epub', 'pdf'], readOnly: false, fileWriteEnabled: false, fileRenameEnabled: false,
};
const dock = {
  id: 50, status: 'ready', updatedAt: '2026-12-19T10:00:00.000Z', fileName: 'Practical Event Queues',
  fileSize: 85, format: 'epub', targetLibraryId: null, targetFolderId: null,
  embeddedMetadata: { title: 'Practical Event Queues', authors: ['Ada Example'], language: 'en', isbn10: '0306406152' },
  selectedMetadata: null, fetchedMetadata: null,
  unitFiles: [
    { fileName: 'Queues.epub', format: 'epub', fileSize: 40, role: 'content', sortOrder: 1 },
    { fileName: 'Queues.pdf', format: 'pdf', fileSize: 30, role: 'content', sortOrder: 2 },
    { fileName: 'metadata.opf', format: null, fileSize: 15, role: 'metadata', sortOrder: 3 },
  ],
};
const book = {
  id: 70, libraryId: 21, status: 'ready', title: 'Another Book', authors: [{ name: 'Author Example' }],
  description: `Synthetic payload contains ${secret}`,
  genres: ['Bestseller'], tags: [], customMetadata: [], lockedFields: [],
  files: [{ id: 80, format: 'epub', role: 'primary', sizeBytes: 120, filename: 'Another Book.epub' }],
};

function fixture(context: TestContext) {
  const calls: string[] = [];
  const bookCards = [{ id: book.id, title: book.title, authors: ['Author Example'], status: book.status, isbn13: '9781234567897' }];
  const state = {
    library,
    dock,
    dockListExtra: [{ ...dock, id: 51, embeddedMetadata: { title: 'Unrelated title', authors: [] as string[] } }],
    book,
    autoFinalize: true,
    openApiAvailable: true,
    appInfoAvailable: true,
    bookCards,
    additionalCatalogues: new Map<number, { library: Library; cards: typeof bookCards }>(),
    beforeRead: undefined as ((url: URL, init: RequestInit) => Promise<void>) | undefined,
  };
  context.mock.method(globalThis, 'fetch', async (input: URL, init: RequestInit) => {
    const url = new URL(input);
    const method = init.method ?? 'GET';
    assert.equal(url.origin, origin);
    assert.equal(init.redirect, 'manual');
    assert.equal(new Headers(init.headers).get('X-Api-Key'), url.pathname === '/api/docs-json' ? null : secret);
    calls.push(`${method} ${url.pathname}`);
    const catalogueId = url.pathname.match(/^\/api\/v1\/libraries\/(\d+)\/books$/)?.[1];
    if (method === 'POST') assert(catalogueId || url.pathname === '/api/v1/book-dock/finalize/preview');
    else assert.equal(method, 'GET');
    await state.beforeRead?.(url, init);

    const dockId = url.pathname.match(/^\/api\/v1\/book-dock\/files\/(\d+)$/)?.[1];
    if (dockId) {
      const item = [state.dock, ...state.dockListExtra].find(({ id }) => id === Number(dockId));
      return item ? Response.json(item) : new Response(null, { status: 404 });
    }
    if (catalogueId) {
      const cards = Number(catalogueId) === state.library.id ? state.bookCards : state.additionalCatalogues.get(Number(catalogueId))?.cards;
      assert(cards);
      const query = JSON.parse(String(init.body));
      assert.equal(query.collapseSeries, false);
      assert.equal(query.collapseLinked, false);
      const { page, size } = query.pagination;
      const items = cards.slice(page * size, (page + 1) * size);
      return Response.json({ items, page, size, total: cards.length });
    }

    switch (url.pathname) {
      case '/api/docs-json':
        return state.openApiAvailable ? Response.json({ openapi: '3.0.0', info: { version: '3.13.0' }, paths: {
          '/api/v1/book-dock/finalize': { post: {} },
        } }) : new Response(null, { status: 404 });
      case '/api/v1/app-info':
        return state.appInfoAvailable ? Response.json({ version: 'v3.13.0', ignored: 'unrelated server details' })
          : new Response(null, { status: 404 });
      case '/api/v1/auth/me':
        return Response.json({ authenticationMethod: 'api_key', permissions: ['book_dock_access'], email: 'private@example.test' });
      case '/api/v1/libraries':
        return Response.json([state.library, ...Array.from(state.additionalCatalogues.values(), ({ library }) => library)]);
      case '/api/v1/book-dock/files': {
        const page = Number(url.searchParams.get('page'));
        const size = Number(url.searchParams.get('limit'));
        const items = [state.dock, ...state.dockListExtra];
        return Response.json({ items: items.slice((page - 1) * size, page * size), page, size, total: items.length });
      }
      case '/api/v1/books/70':
        return Response.json(state.book);
      case '/api/v1/custom-metadata/fields/active':
        return Response.json([]);
      case '/api/v1/custom-metadata/fields':
      case '/api/v1/book-dock/docks/admin':
        return Response.json({ message: 'Forbidden' }, { status: 403 });
      case '/api/v1/book-dock/settings':
        return Response.json({
          bookDockPath: '/incoming', autoFinalizeEnabled: state.autoFinalize, unsortedAutoJoin: true, unsortedKeepOriginal: false,
        });
      case '/api/v1/admin/book-request-automation':
        return Response.json({ importFormats: 'all' });
      case '/api/v1/book-dock/finalize/preview': {
        const { fileIds } = JSON.parse(String(init.body));
        return Response.json({ total: 1, ready: 1, items: [{ fileId: fileIds[0], status: 'ready', libraryId: 21 }] });
      }
      default:
        return Response.json({ error: 'Unexpected endpoint' }, { status: 404 });
    }
  });
  return { api: new BookOrbit(new ApiClient(origin, secret)), calls, state };
}

test('Doctor distinguishes verified reads, insufficient permissions and documented writes', async (context) => {
  const { api, calls } = fixture(context);
  const report = await discover(api);
  assert.equal(report.connection.usable, true);
  assert.equal(report.serverVersion, '3.13.0');
  assert.equal(report.serverVersionSource, 'app-info');
  assert.deepEqual(report.capabilities.importFormats, { status: 'verified', value: { importFormats: 'all' } });
  assert.equal(report.capabilities.dockList.total, 2);
  assert.equal(report.capabilities.dockDetail.status, 'verified');
  assert.equal(report.capabilities.bookDetail.status, 'verified');
  assert.equal(report.capabilities.fieldDefinitions.status, 'forbidden');
  assert.equal(report.capabilities.writes.find((route) => route.path.endsWith('/finalize'))?.status, 'documented-only');
  assert(report.configurationIssues.includes('unsorted-auto-join-enabled'));
  assert.equal(report.libraries.find((entry) => entry.key === 'it')?.folderId, 22);
  assert(!JSON.stringify(report).includes('private@example.test'));
  assert(!calls.some((call) => call.startsWith('PATCH')));
});

test('doctor reads the version without Swagger and falls back when app info is unavailable', async (context) => {
  const { api, state } = fixture(context);
  state.openApiAvailable = false;
  const withoutSwagger = await discover(api);
  assert.equal(withoutSwagger.serverVersion, '3.13.0');
  assert.equal(withoutSwagger.serverVersionSource, 'app-info');
  assert.equal(withoutSwagger.connection.openApi.status, 'not-found');
  state.openApiAvailable = true;
  state.appInfoAvailable = false;
  const withSwagger = await discover(api);
  assert.equal(withSwagger.serverVersion, '3.13.0');
  assert.equal(withSwagger.serverVersionSource, 'openapi');
});

test('inventory and audit preserve formats, paginate Dock and redact credentials', async (context) => {
  const { api, calls, state } = fixture(context);
  const directory = await mkdtemp(join(tmpdir(), 'bookorbit-taxonomy-test-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'inventory.json');
  let exported = 0;
  await writeJson(snapshot(api, await api.libraries(), 'inventory', () => true, (total) => { exported = total; }), file);
  const raw = await readFile(file, 'utf8');
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert(!raw.includes(secret));
  const parsed = snapshotSchema.parse(JSON.parse(raw));
  assert.equal(exported, 3);
  assert.equal(parsed.records[0]?.files.length, 3);
  assert.deepEqual(parsed.records[0]?.files.map((entry) => entry.format), ['epub', 'pdf', null]);
  assert.match(parsed.records[2]?.metadata.description ?? '', /\[REDACTED\]/);

  const firstItem = state.dockListExtra[0];
  assert(firstItem);
  state.dockListExtra = Array.from({ length: 101 }, (_, index) => ({ ...firstItem, id: 51 + index }));
  let records = 0;
  for await (const _record of api.dockRecords()) records++;
  assert.equal(records, 102);

  const report = await audit(api);
  assert.equal(report.summary.dockEntries, 102);
  assert.equal(report.summary.books, 1);
  assert(report.findings.some((item) => item.source.kind === 'book' && item.taxonomyIssues.length === 1 && item.fileIssues.length === 0));
  assert(calls.includes('POST /api/v1/libraries/21/books'));
});

test('dry-run reports exact changes, rejects stale sources, flags ISBN candidates and never mutates', async (context) => {
  const { api, calls, state } = fixture(context);
  state.autoFinalize = false;
  let serialized = '';
  for await (const chunk of snapshot(api, await api.libraries(), 'dock', () => true, () => undefined)) serialized += chunk;
  const rawSnapshot: unknown = JSON.parse(serialized);
  const exported = snapshotSchema.parse(rawSnapshot);
  const ready = exported.records[0];
  const skipped = exported.records[1];
  assert(ready && skipped);
  const { plan, issues } = validatePlan({
    schemaVersion: 1, taxonomyVersion: '1.1', snapshotId: exported.snapshotId,
    items: [
      {
        decision: 'import', source: ready.source, destination: 'it',
        taxonomy: { genres: ['Technical Guide'], tags: ['tech:nodejs'], customFields: {} },
        metadataPatch: { publisher: 'Synthetic Books' }, reason: 'Verified metadata', evidence: [], reviewRequired: false,
      },
      { decision: 'skip', source: skipped.source, reason: 'Outside this batch', evidence: [], reviewRequired: false },
    ],
  });
  assert.equal(issues.length, 0);
  assert(plan);

  const report = await dryRun(api, plan, rawSnapshot);
  assert.equal(report.ok, true);
  assert.equal(report.summary.ready, 1);
  assert.equal(report.summary.skipped, 1);
  assert.deepEqual(report.items[0]?.changes?.map((change) => change.field), ['genres', 'tags', 'publisher']);

  state.bookCards[0] = { ...state.bookCards[0]!, isbn13: '9780306406157' };
  const duplicate = await dryRun(api, plan, rawSnapshot);
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.items[0]?.duplicateMatches?.[0]?.signal, 'isbn:9780306406157');
  assert.equal(duplicate.summary.conflict, 1);

  state.dock = { ...state.dock, updatedAt: '2026-12-19T12:00:00.000Z' };
  const stale = await dryRun(api, plan, rawSnapshot);
  assert(stale.items[0]?.issues?.some((issue) => issue.field === 'source.fingerprint'));
  assert(calls.every((call) => call.startsWith('GET ') ||
    ['POST /api/v1/libraries/21/books', 'POST /api/v1/book-dock/finalize/preview'].includes(call)));
});

test('dry-run caps concurrent reads and keeps plan and duplicate candidate order', async (context) => {
  const { api, state, calls } = fixture(context);
  state.autoFinalize = false;
  state.dockListExtra = Array.from({ length: 7 }, (_, index) => ({
    ...dock, id: 51 + index, embeddedMetadata: { title: `Dock book ${index}`, authors: ['Another Author'] },
  }));
  const duplicate = { ...state.bookCards[0]!, isbn13: '9780306406157' };
  state.bookCards = [duplicate];
  for (const id of [31, 32, 33, 34]) {
    state.additionalCatalogues.set(id, {
      library: { ...library, id, name: `Library ${id}`, folders: [{ id: id + 20, path: `/books/extra-${id}` }] },
      cards: [{ ...duplicate, id: 100 + id }],
    });
  }
  let serialized = '';
  for await (const chunk of snapshot(api, await api.libraries(), 'dock', () => true, () => undefined)) serialized += chunk;
  const exported = snapshotSchema.parse(JSON.parse(serialized));
  const { plan, issues } = validatePlan({
    schemaVersion: 1, taxonomyVersion: '1.1', snapshotId: exported.snapshotId,
    items: exported.records.map(({ source }) => ({
      decision: 'import', source, destination: 'it', reason: 'Verified metadata', evidence: [], reviewRequired: false,
      taxonomy: { genres: ['Technical Guide'], tags: [], customFields: {} },
    })),
  });
  assert.deepEqual(issues, []);
  assert(plan);

  let activeReads = 0;
  let peakReads = 0;
  const completedPreviews: number[] = [];
  const completedCatalogues: string[] = [];
  state.beforeRead = async (url, init) => {
    peakReads = Math.max(peakReads, ++activeReads);
    const previewId = url.pathname.endsWith('/finalize/preview') ? Number(JSON.parse(String(init.body)).fileIds[0]) : undefined;
    await delay(previewId === 51 || url.pathname === '/api/v1/libraries/21/books' ? 30 : 1);
    if (previewId !== undefined) completedPreviews.push(previewId);
    if (url.pathname.endsWith('/books')) completedCatalogues.push(url.pathname);
    activeReads--;
  };
  calls.length = 0;
  const report = await dryRun(api, plan, exported, 7);
  assert.equal(peakReads, 4);
  assert.notEqual(completedPreviews[0], 51);
  assert.notEqual(completedCatalogues[0], '/api/v1/libraries/21/books');
  assert.deepEqual(report.items.map(({ source }) => source.id), plan.items.map(({ source }) => source.id));
  assert.deepEqual(report.items[0]?.duplicateMatches?.[0]?.candidates.map(({ id }) => id), ['70', '131', '132', '133', '134']);
  assert.equal(report.summary.ready, 6);
  assert.equal(report.items.at(-1)?.status, 'deferred');
  assert(!calls.includes('GET /api/v1/book-dock/files/57'));
  assert.equal(completedPreviews.length, 6);
});

test('client refuses redirects and does not retry authentication failures', async (context) => {
  let responseStatus = 302;
  const requests = context.mock.method(globalThis, 'fetch', async (input: URL, init: RequestInit) => {
    assert.equal(new URL(input).origin, origin);
    assert.equal(init.redirect, 'manual');
    return Response.json({ key: secret }, { status: responseStatus, headers: { location: 'https://other.example/' } });
  });
  const api = new ApiClient(origin, secret);
  const request = () => api.read('/api/v1/libraries', z.unknown());
  for (const status of [302, 401, 403]) {
    responseStatus = status;
    await assert.rejects(request, (error) => error instanceof ApiError && error.status === status && !error.message.includes(secret));
  }
  assert.equal(requests.mock.callCount(), 3);
  await assert.rejects(() => api.read('https://other.example/api/v1/libraries', z.unknown()), /configured origin/);
  await assert.rejects(() => api.read('/api/v1/book-dock/finalize', z.unknown(), { bookQuery: {} }), /only enabled/);
  assert.equal(requests.mock.callCount(), 3);
});

test('transient HTTP status is retried up to a bounded success', async (context) => {
  const statuses = [429, 503, 200];
  const requests = context.mock.method(globalThis, 'fetch', async () => Response.json(
    { count: 1 }, { status: statuses.shift(), headers: { 'Retry-After': '0' } },
  ));
  const api = new ApiClient(origin, secret);
  assert.deepEqual(await api.read('/api/v1/libraries', z.object({ count: z.number() })), { count: 1 });
  assert.equal(requests.mock.callCount(), 3);
});

test('normalization detects a missing field definition and allows a read-only key to preview taxonomic changes', async (context) => {
  const { api, state } = fixture(context);
  state.library = { ...library, name: 'Literatura faktu', folders: [{ id: 22, path: '/books/nonfiction' }], accessLevel: 'viewer' };
  let serialized = '';
  for await (const chunk of snapshot(api, await api.libraries(), 'books', () => true, () => undefined)) serialized += chunk;
  const rawSnapshot: unknown = JSON.parse(serialized);
  const exported = snapshotSchema.parse(rawSnapshot);
  const source = exported.records[0]?.source;
  assert(source);

  const validated = validatePlan({
    schemaVersion: 1, taxonomyVersion: '1.1', snapshotId: exported.snapshotId,
    items: [{
      decision: 'normalize', source, destination: 'nonfiction',
      taxonomy: { genres: ['Popular Science'], tags: [], customFields: {} },
      reason: 'Existing taxonomy correction', evidence: [], reviewRequired: false,
    }],
  });
  assert(validated.plan);
  assert.deepEqual(validated.issues, []);
  const report = await dryRun(api, validated.plan, rawSnapshot);
  assert.equal(report.summary.ready, 1);
  assert(report.items[0]?.warnings?.some((warning) => warning.includes('viewer access')));

  const item = validated.plan.items[0];
  assert(item?.decision === 'normalize');
  const customFieldPlan = { ...validated.plan, items: [{
    ...item, taxonomy: { ...item.taxonomy, customFields: { discipline: 'Astronomy' } },
  }] };
  const missingDefinition = await dryRun(api, customFieldPlan, rawSnapshot);
  assert(missingDefinition.items[0]?.issues?.some((issue) => issue.field === 'customFields.discipline'));

  state.library = { ...state.library, id: 99 };
  const changed = await dryRun(api, validated.plan, rawSnapshot);
  assert.equal(changed.summary.conflict, 1);
  assert(changed.items[0]?.issues?.some((issue) => issue.message.includes('changed since export')));
});
