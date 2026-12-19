import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { ApiClient } from '../src/api-client.ts';
import { BookOrbit } from '../src/bookorbit.ts';
import { previewMove } from '../src/move-preview.ts';
import { executeMove } from '../src/move.ts';
import { fingerprint } from '../src/records.ts';

const origin = 'http://move-preview.test';
const book = {
  id: 70, libraryId: 8, status: 'present', title: 'The Expedition', authors: [{ name: 'Ada Example' }],
  folderPath: '/books/nonfiction/Expedition',
  files: [{ id: 100, role: 'primary', format: 'pdf', sizeBytes: 120, filename: 'Expedition.pdf' }],
};

async function fixture(context: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'bookorbit-move-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const journalPath = join(directory, 'move.jsonl');
  const state = {
    title: book.title,
    result: {
      targetLibraryId: 9, targetFolderId: 25, targetOrganizationMode: 'book_per_folder', totalSelected: 1,
      readyCount: 1, ready: [{ bookId: book.id, currentPath: '/books/nonfiction/Expedition',
        targetPath: '/books/studies/Expedition', layoutChange: null }],
      collisionCount: 0, collisions: [], alreadyInTargetCount: 0, ineligibleCount: 0, ineligible: [],
      warnings: {
        accessLosers: [] as { username: string }[], koboImpact: [], formatMismatches: [], layout: null, crossDevice: false,
      },
      requiresReview: false,
    },
    previews: 0,
    writes: 0,
    moved: false,
    dropStream: false,
  };
  context.mock.method(globalThis, 'fetch', async (input: URL, init: RequestInit) => {
    const url = new URL(input);
    assert.equal(url.origin, origin);
    switch (`${init.method} ${url.pathname}`) {
      case 'GET /api/v1/books/70':
        return Response.json({ ...book, title: state.title,
          ...(state.moved ? { libraryId: 9, folderPath: '/books/studies/Expedition' } : {}),
        });
      case 'GET /api/v1/libraries':
        return Response.json([{ id: 9, name: 'Opracowania', folders: [{ id: 25, path: '/books/studies' }] }]);
      case 'POST /api/v1/books/move/preview':
        assert.deepEqual(JSON.parse(String(init.body)), {
          selection: { bookIds: [70] }, targetLibraryId: 9, targetFolderId: 25,
        });
        state.previews++;
        return Response.json(state.result);
      case 'POST /api/v1/books/move': {
        assert.deepEqual(JSON.parse(String(init.body)), {
          selection: { bookIds: [70] }, targetLibraryId: 9, targetFolderId: 25, collisionPolicy: 'skip',
        });
        state.writes++;
        state.moved = true;
        const fragments = state.dropStream ? [': open\n\n'] : [
          ': open\r\n\r\n',
          'data: {"bookId":70,"status":"success"}\r',
          '\n\r\ndata: {"done":true,"processed":1,"succeeded":1,"merged":0,"failed":0,"skipped":0,"cancelled":false}\n\n',
        ];
        return new Response(new ReadableStream({
          start(controller) {
            for (const fragment of fragments) controller.enqueue(new TextEncoder().encode(fragment));
            controller.close();
          },
        }), { headers: { 'content-type': 'text/event-stream', 'x-bulk-run-id': '5a619ffd-9634-4315-8ead-0f25ebecbc1f' } });
      }
      default:
        assert.fail(`Unexpected ${init.method} ${url.pathname}`);
    }
  });
  const bookOrbit = new BookOrbit(new ApiClient(origin, 'local-test-key'));
  const snapshot = {
    schemaVersion: 1, taxonomyVersion: '1.1', snapshotId: randomUUID(), instanceId: fingerprint(origin),
    collectedAt: new Date().toISOString(), scope: 'books',
    libraryMappings: [{ key: 'studies', library: { id: 9 }, folderId: 25 }],
    records: [await bookOrbit.get('book', '70')],
  };
  return {
    state, preview: () => previewMove(bookOrbit, snapshot, '70', 'studies'),
    execute: (resume = false) => executeMove(bookOrbit, snapshot, { bookId: '70', destination: 'studies', journalPath, resume }),
  };
}

test('move preview uses only the selected book and reports the native target and its warnings', async (context) => {
  const { state, preview } = await fixture(context);
  const ready = await preview();
  assert.equal(ready.status, 'ready');
  assert.equal(ready.wroteToBookOrbit, false);
  assert('preview' in ready);
  assert.equal(ready.preview.ready[0]?.targetPath, '/books/studies/Expedition');
  state.result.warnings.accessLosers = [{ username: 'private account' }];
  const warning = await preview();
  assert.equal(warning.status, 'review-required');
  assert('preview' in warning);
  assert.equal(warning.preview.warnings.accessLosers, 1);
  assert(!JSON.stringify(warning).includes('private account'));
});

test('a single controlled move streams progress, verifies files and never replays the operation', async (context) => {
  const { state, execute } = await fixture(context);
  const report = await execute();
  assert.equal(report.status, 'verified');
  assert.equal(report.summary?.succeeded, 1);
  assert.equal(report.response?.jobId, '5a619ffd-9634-4315-8ead-0f25ebecbc1f');
  assert.equal((await execute(true)).requestAttempts, 0);
  assert.equal(state.writes, 1);
});

test('move verifies exact placement even if the stream closes after starting', async (context) => {
  const { state, execute } = await fixture(context);
  state.dropStream = true;
  const report = await execute();
  assert.equal(report.status, 'verified');
  assert.equal(report.summary, undefined);
  assert.equal((await execute(true)).status, 'verified');
  assert.equal(state.writes, 1);
});

test('move execution stops if the native preview reports a warning', async (context) => {
  const { state, execute } = await fixture(context);
  state.result.warnings.crossDevice = true;
  assert.equal((await execute()).status, 'conflict');
  assert.equal(state.writes, 0);
});

test('move preview refuses stale snapshots and results for a different book', async (context) => {
  const { state, preview } = await fixture(context);
  state.title = 'Externally changed';
  assert.equal((await preview()).status, 'conflict');
  assert.equal(state.previews, 0);
  state.title = book.title;
  state.result.ready[0]!.bookId = 71;
  assert.equal((await preview()).status, 'conflict');
  assert.equal(state.previews, 1);
});
