import { strict as assert } from 'node:assert';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
const previewName = 'Ada Example/The Expedition/Filed Expedition.epub';
const bookFolder = '/books/nonfiction/Ada Example/The Expedition';

async function fixture(context: TestContext, pageCounts: { dock: number; book: number | null } = { dock: 241, book: 241 }) {
  const directory = await mkdtemp(join(tmpdir(), 'bookorbit-import-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const journalPath = join(directory, 'plan.json.journal.jsonl');
  const state = {
    dock: {
      id: dockId, status: 'ready', updatedAt: '2026-12-19T10:00:00.000Z',
      fileName: 'Expedition.epub', format: 'epub', fileSize: 41, targetLibraryId: null, targetFolderId: null as number | null,
      embeddedMetadata: bookMetadata, fetchedMetadata: { pageCount: pageCounts.dock, coverUrl: 'https://covers.example/report.jpg' },
      selectedMetadata: selection, unitFiles: files, dockId: null,
    },
    book: {
      ...bookMetadata, authors: [{ name: 'Ada Example' }], subtitle: 'A report', genres: ['Reportage'], tags: ['topic:exploration'],
      publisher: 'Expedition Books', pageCount: pageCounts.book, id: bookId, libraryId: 8, status: 'present', lockedFields: [],
      folderPath: bookFolder,
      files: files.map((file, index) => ({
        id: 100 + index, filename: 'Filed ' + file.fileName, format: file.format ?? 'opf',
        sizeBytes: file.fileSize, role: index === 0 ? 'primary' : file.role, absolutePath: bookFolder + '/Filed ' + file.fileName,
      })),
      customMetadata: [] as { fieldId: number; key: string; type: string; value: string }[],
    },
    library: {
      id: 8, name: 'Literatura faktu', folders: [{ id: 25, path: '/books/nonfiction' }], organizationMode: 'book_per_folder',
      readOnly: false, fileWriteEnabled: false, fileRenameEnabled: false,
    },
    autoFinalize: false,
    previewJoin: false,
    previewName: previewName as string | undefined,
    existingBook: false,
    duplicateBook: false,
    secondMatch: false,
    filed: false,
    importFormats: 'all',
    loseStage: false,
    losePost: false,
    rejectPost: false,
    finalizeMode: 'success' as 'success' | 'lost' | 'accepted' | 'partial' | 'lost-before-save',
    afterStagedPreview: undefined as (() => void) | undefined,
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
        const items: { id: number; title: string; status: string; authors?: string[] }[] = [];
        if (state.filed || state.existingBook) items.push({ id: bookId, title: 'Existing card', status: 'present' });
        if (state.filed && state.secondMatch) items.push({ id: 72, title: state.book.title, status: 'present' });
        if (state.duplicateBook) items.push({ id: 73, title: bookMetadata.title, authors: bookMetadata.authors, status: 'present' });
        return Response.json({ items, total: items.length, page: 0, size: 200 });
      }
      case 'POST /api/v1/book-dock/finalize/preview': {
        assert.deepEqual(JSON.parse(String(init.body)), expectedFinalize);
        const response = Response.json({
          total: 1, ready: 1, items: [{ fileId: dockId, status: 'ready', libraryId: 8, newName: state.previewName,
            ...(state.previewJoin && { joinsBook: { bookId } }) }],
        });
        if (state.dock.targetFolderId != null) state.afterStagedPreview?.();
        return response;
      }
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
        if (state.finalizeMode === 'lost-before-save') throw new TypeError('Finalization request did not reach the server');
        state.filed = true;
        state.beforeFinalizeResponse?.();
        if (state.finalizeMode === 'lost') throw new TypeError('Finalization response lost');
        if (state.finalizeMode === 'accepted') return Response.json({ jobId: 404 }, { status: 202 });
        if (state.finalizeMode === 'partial') state.book.files.pop();
        return Response.json({ total: 1, succeeded: 1, failed: 0, results: [{ fileId: dockId, success: true, bookId, message: apiKey }] });
      }
      case 'GET /api/v1/books/71':
        return state.filed ? Response.json(state.book) : new Response(null, { status: 404 });
      case 'GET /api/v1/books/72':
        assert(state.secondMatch);
        return Response.json({ ...state.book, id: 72 });
      case 'PATCH /api/v1/books/71/metadata':
      case 'PATCH /api/v1/books/71/metadata-and-locks': {
        const body = JSON.parse(String(init.body));
        state.writes.push(['post', body]);
        const journal = await readExecutionJournal(journalPath);
        const checkpoint = journal.dockCheckpoints.get('50');
        assert(checkpoint?.finalization?.result?.results[0]?.bookId === bookId || checkpoint?.recovered?.bookId === String(bookId));
        assert(checkpoint?.post);
        if (state.rejectPost) return new Response(null, { status: 403 });
        const patch = body.metadata ?? body;
        if (body.lockedFields !== undefined) state.book.lockedFields = body.lockedFields;
        state.book.customMetadata.push({ fieldId: 17, key: 'discipline', type: 'text', value: patch.customMetadata[0].value });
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
  return { state, execute, verify, journalPath, plan, dryRun: () => dryRun(bookOrbit, plan, sourceSnapshot) };
}

test('import dry-run checks BookOrbit preview and execute preserves the unit and writes the custom field', async (context) => {
  const { state, execute, verify, journalPath, dryRun } = await fixture(context);
  const preview = await dryRun();
  assert.equal(preview.summary.ready, 1);
  assert.deepEqual(preview.items[0]?.importChecks, {
    autoFinalize: false, autoJoin: true, keepOriginal: true, importFormats: 'all', preview: 'ready', previewName,
  });
  assert.deepEqual(state.writes, []);
  state.calls.length = 0;
  const report = await execute();
  assert.equal(state.calls.length, 27);
  assert.equal(state.calls.filter((call) => call === 'POST /api/v1/libraries/8/books').length, 2);
  assert.equal(report.summary.verified, 1);
  assert.equal(report.requestAttempts, 3);
  assert.equal(report.items[0]?.bookId, String(bookId));
  assert.equal(report.items[0]?.observedFiles?.length, 4);
  assert.deepEqual(state.writes, [
    ['stage', expectedPatch], ['finalize', expectedFinalize], ['post', { customMetadata: [{ fieldId: 17, value: 'History' }] }],
  ]);
  const saved = await readFile(journalPath, 'utf8');
  assert(!saved.includes(apiKey));
  const { dockCheckpoints } = await readExecutionJournal(journalPath);
  assert.deepEqual(dockCheckpoints.get(String(dockId))?.finalizing?.recovery, {
    existingBookIds: [], primaryPath: `/books/nonfiction/${previewName}`,
  });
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

test('an import applies optional taxonomy locks in the post-import write', async (context) => {
  const { plan, state, dryRun, execute, verify } = await fixture(context);
  const [item] = plan.items;
  assert(item?.decision === 'import');
  item.locks = { tags: true };
  assert((await dryRun()).items[0]?.changes?.some(({ field, after }) => field === 'locks.tags' && after === true));
  assert.equal((await execute()).summary.verified, 1);
  assert.deepEqual(state.writes.at(-1), ['post', {
    metadata: { customMetadata: [{ fieldId: 17, value: 'History' }] }, lockedFields: ['tags'],
  }]);
  assert.equal((await verify()).summary.verified, 1);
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

test('resume reconciles finalization after a process was stopped before saving its response', async (context) => {
  const { state, execute, verify, journalPath } = await fixture(context);
  state.finalizeMode = 'lost';
  assert.equal((await execute()).summary.uncertain, 1);
  const lines = (await readFile(journalPath, 'utf8')).trimEnd().split('\n');
  assert.equal(JSON.parse(lines.pop() ?? 'null')?.type, 'dock-finalize-response');
  await writeFile(journalPath, lines.join('\n') + '\n');
  assert.equal((await verify()).summary.uncertain, 1);
  const resumed = await execute(true);
  assert.equal(resumed.summary.verified, 1);
  assert.equal(resumed.requestAttempts, 1);
  assert.equal(resumed.items[0]?.recoveredFinalization, true);
  assert.deepEqual(state.writes.map(([step]) => step), ['stage', 'finalize', 'post']);
  const stored = await readExecutionJournal(journalPath);
  assert.equal(stored.dockCheckpoints.get('50')?.recovered?.bookId, String(bookId));
  assert.equal((await verify()).summary.verified, 1);
  assert.equal((await execute(true)).requestAttempts, 0);
});

test('resume never repeats finalization when its result cannot be established', async (context) => {
  for (const [label, changeState] of [
    ['missing preview path', (state) => { state.previewName = undefined; }],
    ['source still in Dock', (state) => { state.finalizeMode = 'lost-before-save'; }],
    ['different primary path', (state) => { state.book.files[0]!.absolutePath += '.other'; }],
    ['different file sizes', (state) => { state.book.files[0]!.sizeBytes++; }],
    ['existing book ID', (state) => { state.existingBook = true; }],
    ['two matching books', (state) => { state.secondMatch = true; }],
    ['different title', (state) => { state.book.title = 'Unrelated book'; }],
    ['book files are reported missing', (state) => { state.book.status = 'missing'; }],
  ] satisfies [string, (state: Awaited<ReturnType<typeof fixture>>['state']) => void][]) {
    await context.test(label, async (subtest) => {
      const { state, execute } = await fixture(subtest);
      state.finalizeMode = 'lost';
      changeState(state);
      assert.equal((await execute()).summary.uncertain, 1);
      const resumed = await execute(true);
      assert.equal(resumed.summary.uncertain, 1);
      assert.equal(resumed.requestAttempts, 0);
      assert.deepEqual(state.writes.map(([step]) => step), ['stage', 'finalize']);
    });
  }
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

test('import blocks catalogue duplicates before staging and when they appear after the staged preview', async (context) => {
  for (const lateDuplicate of [false, true]) {
    await context.test(lateDuplicate ? 'after staged preview' : 'before staging', async (subtest) => {
      const { state, execute } = await fixture(subtest);
      if (lateDuplicate) state.afterStagedPreview = () => { state.duplicateBook = true; };
      else state.duplicateBook = true;
      const result = await execute();
      assert.equal(result.summary.conflict, 1);
      assert(result.items[0]?.issues?.some(({ message }) => message.includes('Potential duplicate')));
      assert.deepEqual(state.writes.map(([step]) => step), lateDuplicate ? ['stage'] : []);
    });
  }
});

test('import rechecks the staged Dock details after the final preview', async (context) => {
  const { state, execute } = await fixture(context);
  state.afterStagedPreview = () => { state.dock.targetFolderId = 99; };
  const result = await execute();
  assert.equal(result.summary.conflict, 1);
  assert(result.items[0]?.issues?.some(({ message }) => message.includes('Dock source changed before finalization')));
  assert.deepEqual(state.writes.map(([step]) => step), ['stage']);
});

test('an existing book ID in a finalization response blocks post-import edits', async (context) => {
  const { state, execute, journalPath } = await fixture(context);
  state.afterStagedPreview = () => { state.existingBook = true; };
  assert.equal((await execute()).summary.uncertain, 1);
  const { dockCheckpoints } = await readExecutionJournal(journalPath);
  assert.deepEqual(dockCheckpoints.get(String(dockId))?.finalizing?.recovery?.existingBookIds, [String(bookId)]);
  assert.equal((await execute(true)).requestAttempts, 0);
  assert.deepEqual(state.writes.map(([step]) => step), ['stage', 'finalize']);
});
