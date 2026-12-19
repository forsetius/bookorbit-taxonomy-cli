import { strict as assert } from 'node:assert';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { ApiClient } from '../src/api-client.ts';
import { BookOrbit } from '../src/bookorbit.ts';
import { executePlan } from '../src/execute.ts';
import { snapshot } from '../src/inventory.ts';
import { readExecutionJournal } from '../src/journal.ts';
import { validatePlan } from '../src/plan.ts';
import { dryRun } from '../src/preflight.ts';
import { snapshotSchema } from '../src/records.ts';
import { verifyRun } from '../src/verify.ts';

const origin = 'http://dock.example';
const apiKey = 'bok_mock_dock_key';
const files = [
  { fileName: 'Expedition.epub', format: 'epub', fileSize: 41, role: 'content', sortOrder: 0 },
  { fileName: 'Expedition.mobi', format: 'mobi', fileSize: 52, role: 'content', sortOrder: 1 },
  { fileName: 'Cover.jpg', format: 'jpg', fileSize: 13, role: 'supplement', sortOrder: null },
  { fileName: 'Metadata.opf', format: null, fileSize: 25, role: 'metadata', sortOrder: null },
];
const dockId = 50;
const bookId = 71;
const bookMetadata = { title: 'The Expedition', authors: ['Ada Example'], publisher: 'Original Books', language: 'en' };
const selection = { subtitle: 'A report', externalProviderIds: { samplecatalog: 'EXP-050' } };
const expectedPatch = { targetLibraryId: 8, targetFolderId: 25, selectedMetadata: {
  ...bookMetadata, ...selection, publisher: 'Expedition Books', genres: ['Reportage'], tags: ['topic:exploration'],
  externalProviderLinks: null, pageCount: 241,
} };
const expectedFinalize = { fileIds: [dockId], overrides: [{ fileId: dockId, libraryId: 8, folderId: 25 }] };

async function fixture(context: TestContext, pageCounts: { dock: number; book: number | null } = { dock: 241, book: 241 }) {
  const directory = await mkdtemp(join(tmpdir(), 'bookorbit-import-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const journalPath = join(directory, 'plan.json.journal.jsonl');
  const state = {
    dock: {
      id: dockId, status: 'ready', updatedAt: '2026-12-19T10:00:00.000Z',
      fileName: 'Expedition.epub', format: 'epub', fileSize: 41, targetLibraryId: null, targetFolderId: null,
      embeddedMetadata: bookMetadata, fetchedMetadata: { pageCount: pageCounts.dock, coverUrl: 'https://covers.example/report.jpg' },
      selectedMetadata: selection, unitFiles: files, dockId: null,
    },
    book: {
      ...bookMetadata, authors: [{ name: 'Ada Example' }], subtitle: 'A report', genres: ['Reportage'], tags: ['topic:exploration'],
      publisher: 'Expedition Books', pageCount: pageCounts.book, id: bookId, libraryId: 8, status: 'ready', lockedFields: [],
      files: files.map((file, index) => ({
        id: 100 + index, filename: 'Filed ' + file.fileName, format: file.format ?? 'opf',
        sizeBytes: file.fileSize, role: index === 0 ? 'primary' : file.role,
      })),
      customMetadata: [] as { fieldId: number; key: string; type: string; value: string }[],
    },
    library: {
      id: 8, name: 'Literatura faktu', folders: [{ id: 25, path: '/books/nonfiction' }], organizationMode: 'book_per_folder',
      readOnly: false, fileWriteEnabled: false, fileRenameEnabled: false,
    },
    autoFinalize: false,
    previewJoin: false,
    existingBook: false,
    filed: false,
    importFormats: 'all',
    loseStage: false,
    losePost: false,
    rejectPost: false,
    finalizeMode: 'success' as 'success' | 'lost' | 'accepted' | 'partial',
    beforeFinalizeResponse: undefined as (() => void) | undefined,
    writes: [] as [string, unknown][],
    calls: [] as string[],
  };
  context.mock.method(globalThis, 'fetch', async (input: URL, init: RequestInit) => {
    const url = new URL(input);
    const route = `${init.method} ${url.pathname}`;
    state.calls.push(route);
    assert.equal(url.origin, origin);
    assert.equal(init.redirect, 'manual');
    assert.equal(new Headers(init.headers).get('X-Api-Key'), apiKey);
    switch (route) {
      case 'GET /api/v1/libraries':
        return Response.json([state.library]);
      case 'GET /api/v1/custom-metadata/fields':
        return Response.json([{ id: 17, type: 'text', label: 'Discipline', key: 'discipline', enabledLibraryIds: [8] }]);
      case 'GET /api/v1/book-dock/settings':
        return Response.json({
          bookDockPath: '/incoming', autoFinalizeEnabled: state.autoFinalize, unsortedKeepOriginal: true, unsortedAutoJoin: true,
        });
      case 'GET /api/v1/admin/book-request-automation':
        return Response.json({ importFormats: state.importFormats });
      case 'GET /api/v1/book-dock/files': {
        const items = state.filed ? [] : [state.dock];
        return Response.json({ items, total: items.length, page: 1, size: 100 });
      }
      case 'GET /api/v1/book-dock/files/50':
        return state.filed ? new Response(null, { status: 404 }) : Response.json(state.dock);
      case 'POST /api/v1/libraries/8/books': {
        const items = state.filed || state.existingBook ? [{ id: bookId, title: 'Existing card', status: 'ready' }] : [];
        return Response.json({ items, total: items.length, page: 0, size: 200 });
      }
      case 'POST /api/v1/book-dock/finalize/preview':
        assert.deepEqual(JSON.parse(String(init.body)), expectedFinalize);
        return Response.json({
          total: 1, ready: 1, items: [{ fileId: dockId, status: 'ready', libraryId: 8,
            ...(state.previewJoin && { joinsBook: { bookId } }) }],
        });
      case 'PATCH /api/v1/book-dock/files/50': {
        const body = JSON.parse(String(init.body));
        state.writes.push(['stage', body]);
        const journal = await readExecutionJournal(journalPath);
        assert.equal(journal.dockCheckpoints.get('50')?.stage.before.source.id, '50');
        Object.assign(state.dock, body, { updatedAt: '2026-12-19T11:00:00.000Z' });
        if (state.loseStage) throw new TypeError('Dock response lost after staging');
        return Response.json(state.dock);
      }
      case 'POST /api/v1/book-dock/finalize': {
        const body = JSON.parse(String(init.body));
        state.writes.push(['finalize', body]);
        const journal = await readExecutionJournal(journalPath);
        assert(journal.dockCheckpoints.get('50')?.finalizing);
        state.filed = true;
        state.beforeFinalizeResponse?.();
        if (state.finalizeMode === 'lost') throw new TypeError('Finalization response lost');
        if (state.finalizeMode === 'accepted') return Response.json({ jobId: 404 }, { status: 202 });
        if (state.finalizeMode === 'partial') state.book.files.pop();
        return Response.json({ total: 1, succeeded: 1, failed: 0, results: [{ fileId: dockId, success: true, bookId, message: apiKey }] });
      }
      case 'GET /api/v1/books/71':
        return state.filed ? Response.json(state.book) : new Response(null, { status: 404 });
      case 'PATCH /api/v1/books/71/metadata': {
        const body = JSON.parse(String(init.body));
        state.writes.push(['post', body]);
        const journal = await readExecutionJournal(journalPath);
        assert.equal(journal.dockCheckpoints.get('50')?.finalization?.result?.results[0]?.bookId, bookId);
        assert(journal.dockCheckpoints.get('50')?.post);
        if (state.rejectPost) return new Response(null, { status: 403 });
        state.book.customMetadata.push({ fieldId: 17, key: 'discipline', type: 'text', value: body.customMetadata[0].value });
        if (state.losePost) throw new TypeError('Book patch response lost after saving');
        return Response.json(state.book);
      }
      default:
        assert.fail(`Unexpected ${route}`);
    }
  });
  const bookOrbit = new BookOrbit(new ApiClient(origin, apiKey));
  let serialized = '';
  for await (const chunk of snapshot(bookOrbit, await bookOrbit.libraries(), 'dock', () => true, () => undefined)) serialized += chunk;
  const sourceSnapshot = snapshotSchema.parse(JSON.parse(serialized));
  const { plan, issues } = validatePlan({
    schemaVersion: 1, taxonomyVersion: '1.1', snapshotId: sourceSnapshot.snapshotId,
    items: [{
      source: sourceSnapshot.records[0]?.source, decision: 'import', destination: 'nonfiction',
      taxonomy: { genres: ['Reportage'], tags: ['topic:exploration'], customFields: { discipline: 'History' } },
      metadataPatch: { publisher: 'Expedition Books' }, reason: 'Verified edition', evidence: [], reviewRequired: false,
    }],
  });
  assert.deepEqual(issues, []);
  assert(plan);
  const execute = (resume = false, signal?: AbortSignal) => executePlan(bookOrbit, plan, sourceSnapshot, { journalPath, resume, signal });
  const verify = async () => verifyRun(bookOrbit, await readExecutionJournal(journalPath), plan, sourceSnapshot);
  return { state, execute, verify, journalPath, dryRun: () => dryRun(bookOrbit, plan, sourceSnapshot) };
}

test('import dry-run checks BookOrbit preview and execute preserves the unit and writes the custom field', async (context) => {
  const { state, execute, verify, journalPath, dryRun } = await fixture(context);
  const preview = await dryRun();
  assert.equal(preview.summary.ready, 1);
  assert.deepEqual(preview.items[0]?.importChecks, {
    autoFinalize: false, autoJoin: true, keepOriginal: true, importFormats: 'all', preview: 'ready',
  });
  assert.deepEqual(state.writes, []);
  const report = await execute();
  assert.equal(report.summary.verified, 1);
  assert.equal(report.requestAttempts, 3);
  assert.equal(report.items[0]?.bookId, String(bookId));
  assert.equal(report.items[0]?.observedFiles?.length, 4);
  assert.deepEqual(state.writes, [
    ['stage', expectedPatch], ['finalize', expectedFinalize], ['post', { customMetadata: [{ fieldId: 17, value: 'History' }] }],
  ]);
  const saved = await readFile(journalPath, 'utf8');
  assert(!saved.includes(apiKey));
  state.calls.length = 0;
  assert.equal((await verify()).summary.verified, 1);
  assert(state.calls.every((call) => call.startsWith('GET ')));
  assert.equal(await readFile(journalPath, 'utf8'), saved);
  const resumed = await execute(true);
  assert.equal(resumed.requestAttempts, 0);
  assert.equal(resumed.summary.verified, 1);
  state.book.tags = [];
  assert.equal((await verify()).summary.conflict, 1);
});

test('resume starts with post-import metadata after abort during finalization', async (context) => {
  const { state, execute, verify } = await fixture(context);
  const controller = new AbortController();
  state.beforeFinalizeResponse = () => controller.abort();
  const result = await execute(false, controller.signal);
  assert.equal(result.interrupted, true);
  assert.deepEqual(state.writes.map(([step]) => step), ['stage', 'finalize']);
  assert.equal((await verify()).summary.pending, 1);
  const resumed = await execute(true);
  assert.equal(resumed.summary.verified, 1);
  assert.equal(resumed.requestAttempts, 1);
  assert.deepEqual(state.writes.map(([step]) => step), ['stage', 'finalize', 'post']);
});

test('a provider page count of zero can be stored as unknown during finalization', async (context) => {
  const { state, execute, verify } = await fixture(context, { dock: 0, book: null });
  assert.equal((await execute()).summary.verified, 1);
  assert.deepEqual(state.writes.map(([step]) => step), ['stage', 'finalize', 'post']);
  assert.equal(state.book.pageCount, null);
  assert.equal((await verify()).summary.verified, 1);
});

test('a changed positive page count still blocks a post-import write', async (context) => {
  const { state, execute, verify } = await fixture(context, { dock: 241, book: 240 });
  const report = await execute();
  assert.equal(report.summary.conflict, 1);
  assert(report.items[0]?.issues?.some(({ field }) => field === 'pageCount'));
  assert.deepEqual(state.writes.map(([step]) => step), ['stage', 'finalize']);
  assert.equal((await verify()).summary.conflict, 1);
});

test('lost Dock and post-import PATCH responses are both reconciled by GET', async (context) => {
  const { state, execute } = await fixture(context);
  state.loseStage = true;
  state.losePost = true;
  assert.equal((await execute()).summary.verified, 1);
  const resumed = await execute(true);
  assert.equal(resumed.summary.verified, 1);
  assert.equal(resumed.requestAttempts, 0);
  assert.deepEqual(state.writes.map(([step]) => step), ['stage', 'finalize', 'post']);
});

test('resume retries an explicitly refused post-import write after confirming the old values', async (context) => {
  const { state, execute } = await fixture(context);
  state.rejectPost = true;
  assert.equal((await execute()).summary.failed, 1);
  state.rejectPost = false;
  const resumed = await execute(true);
  assert.equal(resumed.summary.verified, 1);
  assert.equal(resumed.requestAttempts, 1);
  assert.deepEqual(state.writes.map(([step]) => step), ['stage', 'finalize', 'post', 'post']);
});

test('lost finalization response stops even when the Dock entry vanished', async (context) => {
  const { state, execute, verify } = await fixture(context);
  state.finalizeMode = 'lost';
  assert.equal((await execute()).summary.uncertain, 1);
  assert.equal((await verify()).summary.uncertain, 1);
  const resumed = await execute(true);
  assert.equal(resumed.summary.uncertain, 1);
  assert.equal(resumed.requestAttempts, 0);
  assert.deepEqual(state.writes.map(([step]) => step), ['stage', 'finalize']);
});

test('HTTP 202 requires a terminal outcome and never authorizes a second import', async (context) => {
  const { state, execute } = await fixture(context);
  state.finalizeMode = 'accepted';
  const result = await execute();
  assert.equal(result.items[0]?.httpStatus, 202);
  assert.equal(result.summary.uncertain, 1);
  assert.equal((await execute(true)).requestAttempts, 0);
  assert.deepEqual(state.writes.map(([step]) => step), ['stage', 'finalize']);
});

test('a missing sidecar prevents a post-import write and verified status', async (context) => {
  const { state, execute, verify } = await fixture(context);
  state.finalizeMode = 'partial';
  assert.equal((await execute()).summary.conflict, 1);
  assert.equal((await verify()).summary.conflict, 1);
  assert.deepEqual(state.writes.map(([step]) => step), ['stage', 'finalize']);
});

test('a ready preview proposing a join blocks all mutations', async (context) => {
  const { state, execute, dryRun } = await fixture(context);
  state.previewJoin = true;
  assert.equal((await dryRun()).summary.conflict, 1);
  assert.equal((await execute()).summary.conflict, 1);
  assert.deepEqual(state.writes, []);
});

test('format reduction blocks finalization before Dock metadata changes', async (context) => {
  const { state, execute } = await fixture(context);
  state.importFormats = 'priority';
  assert.equal((await execute()).summary.conflict, 1);
  assert.deepEqual(state.writes, []);
});

test('an existing book ID in a finalization response blocks post-import edits', async (context) => {
  const { state, execute } = await fixture(context);
  state.existingBook = true;
  assert.equal((await execute()).summary.uncertain, 1);
  assert.equal((await execute(true)).requestAttempts, 0);
  assert.deepEqual(state.writes.map(([step]) => step), ['stage', 'finalize']);
});
