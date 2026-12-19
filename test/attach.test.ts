import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { ApiClient } from '../src/api-client.ts';
import { attachFormat } from '../src/attach.ts';
import { BookOrbit } from '../src/bookorbit.ts';
import { readExecutionJournal } from '../src/journal.ts';
import { fingerprint } from '../src/records.ts';

const origin = 'http://format-attachment.test';
const metadata = {
  title: 'The Expedition', authors: ['Ada Example'], isbn13: '9781234567897', publishedYear: 2020, language: 'en',
};
const bookFolder = '/books/nonfiction/Ada Example/The Expedition';

async function fixture(context: TestContext, sourceSidecar = 'Incoming.opf', isbn13 = metadata.isbn13) {
  const directory = await mkdtemp(join(tmpdir(), 'bookorbit-attach-'));
  context.after(() => rm(directory, { force: true, recursive: true }));
  const journalPath = join(directory, 'attach.journal.jsonl');
  const state = {
    joined: false, loseResponse: false, previewTarget: 70, mutations: 0,
    library: {
      id: 8, name: 'Literatura faktu', folders: [{ id: 25, path: '/books/nonfiction' }], organizationMode: 'book_per_folder',
      readOnly: false, fileWriteEnabled: false, fileRenameEnabled: false, allowedFormats: ['pdf', 'mobi'],
    },
    dock: {
      id: 50, status: 'ready', fileName: 'Expedition.mobi', fileSize: 41, format: 'mobi',
      embeddedMetadata: { ...metadata, isbn13, language: 'English', authors: ['Ada   Example'] }, fetchedMetadata: null, selectedMetadata: null,
      unitFiles: [
        { fileName: 'Expedition.mobi', fileSize: 41, format: 'mobi', role: 'content' },
        { fileName: sourceSidecar, fileSize: 11, format: 'opf', role: 'metadata' },
      ],
    },
    book: {
      ...metadata, authors: [{ name: 'Ada Example' }], id: 70, libraryId: 8, status: 'present', folderPath: bookFolder,
      customMetadata: [], lockedFields: [], genres: [], tags: [],
      files: [
        { id: 100, role: 'primary', format: 'pdf', sizeBytes: 120, filename: 'Expedition.pdf' },
        { id: 101, role: 'metadata', format: 'opf', sizeBytes: 10, filename: 'Existing.opf' },
      ],
    },
  };
  context.mock.method(globalThis, 'fetch', async (input: URL, init: RequestInit) => {
    const url = new URL(input);
    assert.equal(url.origin, origin);
    switch (`${init.method} ${url.pathname}`) {
      case 'GET /api/v1/book-dock/files/50':
        return state.joined ? new Response(null, { status: 404 }) : Response.json(state.dock);
      case 'GET /api/v1/books/70':
        return Response.json(state.book);
      case 'GET /api/v1/libraries':
        return Response.json([state.library]);
      case 'GET /api/v1/book-dock/settings':
        return Response.json({ bookDockPath: '/incoming', autoFinalizeEnabled: false, unsortedKeepOriginal: false });
      case 'POST /api/v1/book-dock/finalize/preview':
      case 'POST /api/v1/book-dock/finalize': {
        assert.deepEqual(JSON.parse(String(init.body)), {
          fileIds: [50], overrides: [{ fileId: 50, libraryId: 8, folderId: 25, joinBook: { bookId: 70 } }],
        });
        if (url.pathname.endsWith('/preview')) return Response.json({ total: 1, ready: 1, items: [
          { fileId: 50, status: 'ready', libraryId: 8, joinsBook: { bookId: state.previewTarget } },
        ] });
        state.mutations++;
        const journal = await readExecutionJournal(journalPath);
        assert.equal(journal.dockCheckpoints.get('50')?.stage.joinTarget?.source.id, '70');
        assert(journal.dockCheckpoints.get('50')?.finalizing);
        state.joined = true;
        state.book.files.push(
          { id: 102, filename: 'Expedition.mobi', role: 'content', format: 'mobi', sizeBytes: 41 },
          { id: 103, filename: sourceSidecar, role: 'metadata', format: 'opf', sizeBytes: 11 },
        );
        if (state.loseResponse) throw new TypeError('Simulated response loss');
        return Response.json({ total: 1, succeeded: 1, failed: 0, results: [{ fileId: 50, bookId: 70, success: true }] });
      }
      default:
        assert.fail(`Unexpected ${init.method} ${url.pathname}`);
    }
  });
  const bookOrbit = new BookOrbit(new ApiClient(origin, 'local-test-key'));
  const snapshot = {
    schemaVersion: 1, taxonomyVersion: '1.1', snapshotId: randomUUID(), instanceId: fingerprint(origin),
    collectedAt: new Date().toISOString(), scope: 'inventory', libraryMappings: [],
    records: [await bookOrbit.get('dock', '50'), await bookOrbit.get('book', '70')],
  };
  const options = { dockId: '50', bookId: '70' };
  return {
    state, journalPath,
    preview: (evidence?: string) => attachFormat(bookOrbit, snapshot, { ...options, evidence, resume: false }),
    execute: (resume = false) => attachFormat(bookOrbit, snapshot, { ...options, journalPath, resume }),
  };
}

test('attach previews and adds a new format to the explicitly selected book, preserving all files', async (context) => {
  const { state, preview, execute } = await fixture(context);
  assert.equal((await preview()).status, 'ready');
  assert.equal(state.mutations, 0);
  const result = await execute();
  assert.equal(result.status, 'verified', result.issues.join('\n'));
  assert.equal(result.observedFiles?.length, 4);
  assert.equal((await execute(true)).requestAttempts, 0);
  assert.equal(state.mutations, 1);
});

test('an attachment whose response was lost is confirmed by the known target and the moved files', async (context) => {
  const { state, execute, journalPath } = await fixture(context);
  state.loseResponse = true;
  const result = await execute();
  assert.equal(result.status, 'verified', result.issues.join('\n'));
  const journal = await readExecutionJournal(journalPath);
  assert.equal(journal.dockCheckpoints.get('50')?.recovered?.bookId, '70');
  assert.equal((await execute(true)).requestAttempts, 0);
});

test('attachment refuses colliding sidecars and a preview pointing to another book', async (context) => {
  await context.test('same sidecar name', async (subtest) => {
    const { state, execute } = await fixture(subtest, 'Existing.opf');
    assert.equal((await execute()).status, 'conflict');
    assert.equal(state.mutations, 0);
  });
  await context.test('another destination book', async (subtest) => {
    const { state, execute } = await fixture(subtest);
    state.previewTarget = 71;
    assert.equal((await execute()).status, 'conflict');
    assert.equal(state.mutations, 0);
  });
});

test('attachment requires explicit edition evidence when the formats have different ISBNs', async (context) => {
  const { state, preview } = await fixture(context, 'Incoming.opf', '9780000000002');
  assert.equal((await preview()).status, 'conflict');
  assert.equal((await preview('The title pages show the same release; the ISBNs refer to different formats.')).status, 'ready');
  assert.equal(state.mutations, 0);
});
