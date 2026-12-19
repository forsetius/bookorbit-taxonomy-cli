import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { ApiClient } from '../src/api-client.ts';
import { BookOrbit } from '../src/bookorbit.ts';
import { previewMove } from '../src/move-preview.ts';
import { fingerprint } from '../src/records.ts';

const origin = 'http://move-preview.test';
const book = {
  id: 70, libraryId: 8, status: 'present', title: 'The Expedition', authors: [{ name: 'Ada Example' }],
  files: [{ id: 100, role: 'primary', format: 'pdf', sizeBytes: 120, filename: 'Expedition.pdf' }],
};

async function fixture(context: TestContext) {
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
  };
  context.mock.method(globalThis, 'fetch', async (input: URL, init: RequestInit) => {
    const url = new URL(input);
    assert.equal(url.origin, origin);
    switch (`${init.method} ${url.pathname}`) {
      case 'GET /api/v1/books/70':
        return Response.json({ ...book, title: state.title });
      case 'GET /api/v1/libraries':
        return Response.json([{ id: 9, name: 'Opracowania', folders: [{ id: 25, path: '/books/studies' }] }]);
      case 'POST /api/v1/books/move/preview':
        assert.deepEqual(JSON.parse(String(init.body)), {
          selection: { bookIds: [70] }, targetLibraryId: 9, targetFolderId: 25,
        });
        state.previews++;
        return Response.json(state.result);
      default:
        assert.fail(`Unexpected ${init.method} ${url.pathname}`);
    }
  });
  const bookOrbit = new BookOrbit(new ApiClient(origin, 'local-test-key'));
  const snapshot = {
    schemaVersion: 1, taxonomyVersion: '1.1', snapshotId: randomUUID(), instanceId: fingerprint(origin),
    collectedAt: new Date().toISOString(), scope: 'books', libraryMappings: [],
    records: [await bookOrbit.get('book', '70')],
  };
  return { state, preview: () => previewMove(bookOrbit, snapshot, '70', 'studies') };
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
