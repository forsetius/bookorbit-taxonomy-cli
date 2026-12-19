import { strict as assert } from 'node:assert';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ApiClient } from '../src/api-client.ts';
import { BookOrbit } from '../src/bookorbit.ts';
import { executePlan } from '../src/execute.ts';
import { snapshot } from '../src/inventory.ts';
import { readExecutionJournal } from '../src/journal.ts';
import { prepareNormalization } from '../src/normalization.ts';
import type { BookPatch } from '../src/normalization.ts';
import { validatePlan } from '../src/plan.ts';
import { createRecord, snapshotSchema } from '../src/records.ts';
import { verifyRun } from '../src/verify.ts';

const origin = 'http://normalize.example';
const key = 'bok_example_write_key';
const initialLibrary = {
  id: 8, name: 'Literatura faktu', folders: [{ id: 25, path: '/books/nonfiction' }],
  fileWriteEnabled: false, fileRenameEnabled: false, readOnly: false,
};
const initialBook = {
  id: 40, libraryId: 8, status: 'ready', title: 'The Floating Observatory',
  subtitle: 'A practical history', authors: [{ name: 'Author Example' }],
  genres: ['Popular History'], tags: [] as string[], lockedFields: [],
  customMetadata: [
    { fieldId: 7, key: 'discipline', type: 'text', value: 'History' },
    { fieldId: 11, key: 'extra', type: 'text', value: 'Keep this' },
  ],
  updatedAt: '2026-12-19T10:00:00.000Z',
  files: [{ id: 90, filename: 'Observatory.epub', format: 'epub', sizeBytes: 120, role: 'primary', fileHash: 'reported-example' }],
};

type MockOutcome = 'success' | 'lost-after-save' | 'lost-before-save' | 'partial-save' | 401 | 403 | 429 | 500;

async function fixture(context: TestContext, ids = [40], lockedFields: string[] = []) {
  const calls: { id: number; patch: BookPatch; lockedFields?: string[] }[] = [];
  const books = new Map(ids.map((id) => [id, structuredClone({ ...initialBook, id, lockedFields })]));
  const directory = await mkdtemp(join(tmpdir(), 'bookorbit-execute-test-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const journalPath = join(directory, 'plan.json.journal.jsonl');
  const state = {
    library: { ...initialLibrary }, outcome: 'success' as MockOutcome, beforePatch: undefined as (() => Promise<void>) | undefined,
    beforeBookRead: undefined as ((id: number) => Promise<void>) | undefined,
  };
  context.mock.method(globalThis, 'fetch', async (input: URL, init: RequestInit) => {
    const url = new URL(input);
    assert.equal(url.origin, origin);
    assert.equal(new Headers(init.headers).get('X-Api-Key'), key);
    assert.equal(init.redirect, 'manual');
    if (url.pathname === '/api/v1/libraries') return Response.json([state.library]);
    if (url.pathname === '/api/v1/custom-metadata/fields') {
      return Response.json([{ id: 7, key: 'discipline', label: 'Discipline', type: 'text', enabledLibraryIds: [8] }]);
    }
    if (url.pathname === '/api/v1/libraries/8/books') {
      const { pagination: { page, size } } = JSON.parse(String(init.body));
      return Response.json({
        items: [...books.values()].map(({ id, title, status }) => ({ id, title, status })),
        total: books.size, page, size,
      });
    }
    const match = url.pathname.match(/^\/api\/v1\/books\/(\d+)(\/metadata(?:-and-locks)?)?$/);
    const id = Number(match?.[1]);
    const book = books.get(id);
    assert(book, `Unexpected endpoint: ${url.pathname}`);
    if (init.method === 'GET') {
      await state.beforeBookRead?.(id);
      return Response.json(book);
    }
    assert.equal(init.method, 'PATCH');
    const body = JSON.parse(String(init.body));
    const withLocks = match?.[2] === '/metadata-and-locks';
    const patch = (withLocks ? body.metadata : body) as BookPatch;
    if (withLocks) {
      calls.push({ id, patch, lockedFields: body.lockedFields });
    } else {
      assert.equal(match?.[2], '/metadata');
      calls.push({ id, patch });
      if (Object.keys(patch).some((field) => book.lockedFields.includes(field))) {
        return Response.json({ message: 'Metadata fields are locked' }, { status: 409 });
      }
    }
    await state.beforePatch?.();
    const outcome = state.outcome;
    if (typeof outcome === 'number') return Response.json({ error: key }, { status: outcome });
    if (outcome === 'lost-before-save') throw new TypeError('Simulated network failure');
    const { customMetadata, authors, ...metadata } = patch;
    Object.assign(book, metadata, { updatedAt: '2026-12-19T11:00:00.000Z' });
    if (withLocks) book.lockedFields = body.lockedFields;
    if (authors) book.authors = authors.map((name) => ({ name }));
    if (outcome !== 'partial-save') {
      for (const { fieldId, value } of customMetadata ?? []) {
        book.customMetadata = book.customMetadata.filter((entry) => entry.fieldId !== fieldId);
        if (value !== null) book.customMetadata.push({ fieldId, key: 'discipline', type: 'text', value });
      }
    }
    if (outcome === 'lost-after-save') throw new TypeError('Simulated response loss');
    return Response.json(book);
  });
  const api = new BookOrbit(new ApiClient(origin, key));
  let serialized = '';
  for await (const chunk of snapshot(api, await api.libraries(), 'books', () => true, () => undefined)) serialized += chunk;
  const sourceSnapshot = snapshotSchema.parse(JSON.parse(serialized));
  const result = validatePlan({
    schemaVersion: 1, taxonomyVersion: '1.1', snapshotId: sourceSnapshot.snapshotId,
    items: sourceSnapshot.records.map(({ source }) => ({
      decision: 'normalize', source, destination: 'nonfiction',
      taxonomy: { genres: ['Popular History'], tags: ['topic:astronomy'], customFields: { discipline: null } },
      metadataPatch: { subtitle: 'An illustrated history' },
      reason: 'Correct the taxonomy and subtitle', evidence: [], reviewRequired: false,
    })),
  });
  assert.deepEqual(result.issues, []);
  assert(result.plan);
  return { api, sourceSnapshot, plan: result.plan, state, books, calls, journalPath };
}

test('execute changes only planned fields, persists the before-image and verifies the result', async (context) => {
  const { api, sourceSnapshot, plan, books, calls, journalPath } = await fixture(context);
  const result = await executePlan(api, plan, sourceSnapshot, { journalPath, resume: false });
  assert.equal(result.summary.verified, 1);
  assert.equal(result.items[0]?.filesUnchanged, true);
  assert.deepEqual(calls, [{ id: 40, patch: {
    subtitle: 'An illustrated history', tags: ['topic:astronomy'], customMetadata: [{ fieldId: 7, value: null }],
  } }]);
  assert.deepEqual(books.get(40)?.customMetadata, [{ fieldId: 11, key: 'extra', type: 'text', value: 'Keep this' }]);
  const raw = await readFile(journalPath, 'utf8');
  assert(!raw.includes(key));
  assert.equal((await stat(journalPath)).mode & 0o777, 0o600);
  const lines = raw.trimEnd().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(lines.map((line) => line.type), ['run', 'metadata-requested', 'metadata-response', 'metadata-observed']);
  assert.equal(lines[1].before.metadata.subtitle, 'A practical history');

  await assert.rejects(() => executePlan(api, plan, sourceSnapshot, { journalPath, resume: false }), /Use --execute --resume/);
  const resume = await executePlan(api, plan, sourceSnapshot, { journalPath, resume: true });
  assert.equal(resume.summary.verified, 1);
  assert.equal(resume.requestAttempts, 0);
  assert.equal(calls.length, 1);
  const current = books.get(40);
  assert(current);
  current.subtitle = 'Changed outside this run';
  const drift = await executePlan(api, plan, sourceSnapshot, { journalPath, resume: true });
  assert.equal(drift.summary.conflict, 1);
  assert.equal(calls.length, 1);
});

test('resume verifies a write whose response was lost, including a torn trailing journal line', async (context) => {
  const { api, sourceSnapshot, plan, state, calls, journalPath } = await fixture(context);
  state.outcome = 'lost-after-save';
  const result = await executePlan(api, plan, sourceSnapshot, { journalPath, resume: false });
  assert.equal(result.summary.verified, 1);
  assert.equal(result.items[0]?.httpStatus, undefined);
  const lines = (await readFile(journalPath, 'utf8')).split('\n');
  await writeFile(journalPath, lines.slice(0, 2).join('\n') + '\n{"type":"metadata-resp');
  const lockPath = `${journalPath}.lock`;
  const host = createHash('sha256').update(hostname()).digest('hex').slice(0, 12);
  await mkdir(lockPath);
  await writeFile(join(lockPath, `1000000000-${host}-${randomUUID()}`), '');
  const resume = await executePlan(api, plan, sourceSnapshot, { journalPath, resume: true });
  assert.equal(resume.summary.verified, 1);
  assert.equal(calls.length, 1);
  const repaired = (await readFile(journalPath, 'utf8')).trimEnd().split('\n').map((line) => JSON.parse(line));
  assert.equal(repaired.at(-1)?.status, 'verified');
});

test('changing locked metadata uses the manual editor endpoint with the original lock set', async (context) => {
  const locks = ['genres', 'tags'];
  const { api, sourceSnapshot, plan, books, calls, journalPath } = await fixture(context, [40], locks);
  const report = await executePlan(api, plan, sourceSnapshot, { journalPath, resume: false });
  assert.equal(report.summary.verified, 1);
  assert.deepEqual(calls, [{
    id: 40,
    patch: { subtitle: 'An illustrated history', tags: ['topic:astronomy'], customMetadata: [{ fieldId: 7, value: null }] },
    lockedFields: locks,
  }]);
  assert.deepEqual(books.get(40)?.lockedFields, locks);
  const resumed = await executePlan(api, plan, sourceSnapshot, { journalPath, resume: true });
  assert.equal(resumed.summary.verified, 1);
  assert.equal(resumed.requestAttempts, 0);
});

test('a lock-only plan preserves unrelated locks and verifies both the added and removed lock', async (context) => {
  const { api, sourceSnapshot, plan, books, calls, journalPath } = await fixture(context, [40], ['subtitle', 'tags']);
  const [item] = plan.items;
  assert(item?.decision === 'normalize');
  const lockingPlan = { ...plan, items: [{
    ...item, taxonomy: { genres: ['Popular History'], tags: [], customFields: {} },
    metadataPatch: undefined, locks: { genres: true, tags: false },
  }] };
  const result = await executePlan(api, lockingPlan, sourceSnapshot, { journalPath, resume: false });
  assert.equal(result.summary.verified, 1);
  assert.deepEqual(calls, [{ id: 40, patch: {}, lockedFields: ['subtitle', 'genres'] }]);
  assert.deepEqual(books.get(40)?.lockedFields, ['subtitle', 'genres']);
  const verified = await verifyRun(api, await readExecutionJournal(journalPath), lockingPlan, sourceSnapshot);
  assert.equal(verified.ok, true);
  assert.deepEqual(verified.items[0]?.changes?.map(({ field, matches }) => [field, matches]), [
    ['locks.genres', true], ['locks.tags', true],
  ]);
});

test('resume reconciles ambiguous responses and partial updates without resending either write', async (context) => {
  for (const outcome of ['lost-before-save', 'partial-save', 500] as const) {
    await context.test(String(outcome), async (nested) => {
      const { api, sourceSnapshot, plan, state, calls, journalPath } = await fixture(nested);
      state.outcome = outcome;
      const result = await executePlan(api, plan, sourceSnapshot, { journalPath, resume: false });
      assert.equal(result.summary.uncertain, 1);
      const resume = await executePlan(api, plan, sourceSnapshot, { journalPath, resume: true });
      assert.equal(resume.summary.uncertain, 1);
      assert.equal(resume.requestAttempts, 0);
      assert.equal(calls.length, 1);
    });
  }
});

test('a known rejection permits an explicit resume after an unchanged readback', async (context) => {
  for (const outcome of [401, 403, 429] as const) {
    await context.test(String(outcome), async (nested) => {
      const { api, sourceSnapshot, plan, state, calls, journalPath } = await fixture(nested);
      state.outcome = outcome;
      const refused = await executePlan(api, plan, sourceSnapshot, { journalPath, resume: false });
      assert.equal(refused.summary.failed, 1);
      assert.equal(refused.items[0]?.httpStatus, outcome);
      assert.equal(calls.length, 1);
      state.outcome = 'success';
      const resume = await executePlan(api, plan, sourceSnapshot, { journalPath, resume: true });
      assert.equal(resume.summary.verified, 1);
      assert.equal(calls.length, 2);
    });
  }
});

test('the run is exclusive and resume processes the next limited batch', async (context) => {
  const { api, sourceSnapshot, plan, state, calls, journalPath } = await fixture(context, [40, 41]);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  state.beforePatch = async () => { entered.resolve(); await release.promise; };
  const running = executePlan(api, plan, sourceSnapshot, { journalPath, resume: false, limit: 1 });
  try {
    await Promise.race([entered.promise, running.then(() => { throw new Error('Expected to acquire the run'); })]);
    await assert.rejects(() => executePlan(api, plan, sourceSnapshot, { journalPath, resume: true }), /already active/);
  } finally {
    release.resolve();
  }
  const first = await running;
  assert.equal(first.summary.deferred, 1);
  const next = await executePlan(api, plan, sourceSnapshot, { journalPath, resume: true, limit: 1 });
  assert.equal(next.summary.verified, 2);
  assert.deepEqual(calls.map((entry) => entry.id), [40, 41]);
  const changed = structuredClone(plan);
  changed.items[0]!.reason = 'A different plan';
  await assert.rejects(() => executePlan(api, changed, sourceSnapshot, { journalPath, resume: true }), /does not match/);
});

test('interruption completes an in-flight write and leaves the next book for resume', async (context) => {
  const { api, sourceSnapshot, plan, state, calls, journalPath } = await fixture(context, [40, 41]);
  const signal = new AbortController();
  state.beforePatch = async () => { signal.abort(); };
  const report = await executePlan(api, plan, sourceSnapshot, { journalPath, resume: false, signal: signal.signal });
  assert.equal(report.interrupted, true);
  assert.equal(report.summary.verified, 1);
  assert.equal(report.summary.deferred, 1);
  const resume = await executePlan(api, plan, sourceSnapshot, { journalPath, resume: true });
  assert.equal(resume.summary.verified, 2);
  assert.deepEqual(calls.map(({ id }) => id), [40, 41]);
});

test('stale sources and active file operations are blocked before a metadata PATCH', async (context) => {
  const { api, sourceSnapshot, plan, state, books, calls, journalPath } = await fixture(context, [40, 41]);
  state.library.fileWriteEnabled = true;
  const changed = books.get(40);
  assert(changed);
  changed.subtitle = 'External edit';
  const result = await executePlan(api, plan, sourceSnapshot, { journalPath, resume: false });
  assert.equal(result.summary.conflict, 2);
  assert(result.items[0]?.issues?.some(({ field }) => field === 'source.fingerprint'));
  assert(result.items[1]?.issues?.some(({ message }) => message.includes('file write and rename')));
  assert.equal(calls.length, 0);
});

test('a publication date cannot silently update or clear the unplanned publication field', async (context) => {
  const { plan, sourceSnapshot } = await fixture(context);
  const item = plan.items[0];
  const source = sourceSnapshot.records[0];
  assert(item?.decision === 'normalize' && source);
  const { source: reference, ...fields } = source;
  const book = createRecord('book', Number(reference.id), {
    ...fields, metadata: { ...fields.metadata, publishedDate: '2000-01-01', publishedYear: 2000 },
  });
  const proposed = { ...item, source: { ...book.source, kind: 'book' as const } };
  const fieldDefinitions = [{ key: 'discipline', label: 'Discipline', type: 'text', id: 7, enabledLibraryIds: [8] }];
  const args = [book, initialLibrary, 8, fieldDefinitions] as const;
  const yearOnly = prepareNormalization({ ...proposed, metadataPatch: { publishedYear: 2001 } }, ...args);
  assert(yearOnly.issues.some(({ field }) => field === 'metadataPatch.publishedDate'));
  const noYear = prepareNormalization({
    ...proposed, metadataPatch: { publishedDate: '2001-02-03', publishedYear: null },
  }, ...args);
  assert(noYear.issues.some(({ field }) => field === 'metadataPatch.publishedYear'));
  const explicit = prepareNormalization({
    ...proposed, metadataPatch: { publishedDate: '2001-02-03', publishedYear: 2001 },
  }, ...args);
  assert.deepEqual(explicit.issues, []);
});

test('verification uses live reads, leaves journal bytes intact and reports unexecuted entries', async (context) => {
  const { api, sourceSnapshot, plan, books, calls, journalPath } = await fixture(context, [40, 41]);
  await executePlan(api, plan, sourceSnapshot, { journalPath, resume: false, limit: 1 });
  const original = await readFile(journalPath, 'utf8');
  const torn = original + '{"type":"metadata-observed"';
  await writeFile(journalPath, torn);

  const journal = await readExecutionJournal(journalPath);
  const report = await verifyRun(api, journal, plan, sourceSnapshot);
  assert.equal(report.mode, 'verify');
  assert.equal(report.wroteToBookOrbit, false);
  assert.equal(report.incompleteJournalTail, true);
  assert.equal(report.ok, false);
  assert.equal(report.summary.verified, 1);
  assert.equal(report.summary.pending, 1);
  assert.deepEqual(report.summary.byLibrary.nonfiction, { verified: 1, pending: 1 });
  assert.equal(report.items[0]?.filesUnchanged, true);
  assert.equal(report.items[0]?.observedFiles?.[0]?.format, 'epub');
  assert(report.items[0]?.changes?.some(({ field, matches }) => field === 'tags' && matches));
  assert.equal(await readFile(journalPath, 'utf8'), torn);
  assert.equal(calls.length, 1);

  const edited = books.get(40);
  assert(edited);
  edited.tags = ['topic:external-edit'];
  const drift = await verifyRun(api, journal, plan, sourceSnapshot);
  assert.equal(drift.summary.conflict, 1);
  assert(drift.items[0]?.issues?.some(({ field }) => field === 'metadata.tags'));
  assert.equal(calls.length, 1);
  assert.equal(await readFile(journalPath, 'utf8'), torn);
});

test('verification keeps plan order with four concurrent reads and execution writes one book at a time', async (context) => {
  const ids = [46, 42, 44, 43, 40, 45, 41];
  const { api, sourceSnapshot, plan, calls, journalPath, state } = await fixture(context, ids);
  let activeWrites = 0;
  let peakWrites = 0;
  state.beforePatch = async () => {
    peakWrites = Math.max(peakWrites, ++activeWrites);
    await delay(1);
    activeWrites--;
  };
  const run = await executePlan(api, plan, sourceSnapshot, { journalPath, resume: false });
  assert.equal(run.summary.verified, ids.length);
  assert.equal(peakWrites, 1);
  assert.deepEqual(calls.map(({ id }) => id), ids);

  let activeReads = 0;
  let peakReads = 0;
  const completed: number[] = [];
  state.beforeBookRead = async (id) => {
    peakReads = Math.max(peakReads, ++activeReads);
    await delay(id === ids[0] ? 30 : 1);
    completed.push(id);
    activeReads--;
  };
  const originalJournal = await readFile(journalPath, 'utf8');
  const report = await verifyRun(api, await readExecutionJournal(journalPath), plan, sourceSnapshot);
  assert.equal(peakReads, 4);
  assert.notEqual(completed[0], ids[0]);
  assert.deepEqual(report.items.map(({ source }) => source.id), ids.map(String));
  assert.equal(report.summary.verified, ids.length);
  assert.equal(calls.length, ids.length);
  assert.equal(await readFile(journalPath, 'utf8'), originalJournal);
});

test('execution and verification report approved and review-required records per library with their rationale', async (context) => {
  const { api, sourceSnapshot, plan, calls, journalPath } = await fixture(context, [40, 41]);
  const [approved, review] = plan.items;
  assert(approved?.decision === 'normalize' && review?.decision === 'normalize');
  const reviewedPlan = { ...plan, items: [
    approved,
    { ...review, uncertainty: 'high' as const, reason: 'Unconfirmed edition', evidence: ['Check copyright date'] },
  ] };
  const run = await executePlan(api, reviewedPlan, sourceSnapshot, { journalPath, resume: false });
  assert.deepEqual(run.summary.byLibrary.nonfiction, { verified: 1, 'review-required': 1 });
  assert.equal(run.items[1]?.reason, 'Unconfirmed edition');
  assert.deepEqual(run.items[1]?.evidence, ['Check copyright date']);
  const report = await verifyRun(api, await readExecutionJournal(journalPath), reviewedPlan, sourceSnapshot);
  assert.deepEqual(report.summary.byLibrary, run.summary.byLibrary);
  assert.equal(report.items[1]?.uncertainty, 'high');
  assert.equal(report.items[1]?.reason, run.items[1]?.reason);
  assert.equal(calls.length, 1);
});

test('verification reconciles a lost response by readback and checks the journal fingerprints', async (context) => {
  const { api, sourceSnapshot, plan, calls, journalPath } = await fixture(context);
  await executePlan(api, plan, sourceSnapshot, { journalPath, resume: false });
  const prefix = (await readFile(journalPath, 'utf8')).split('\n').slice(0, 2).join('\n') + '\n';
  await writeFile(journalPath, prefix);
  const journal = await readExecutionJournal(journalPath);
  const report = await verifyRun(api, journal, plan, sourceSnapshot);
  assert.equal(report.ok, true);
  assert.equal(report.summary.verified, 1);
  assert.equal(report.items[0]?.journalStatus, undefined);
  const changed = structuredClone(plan);
  changed.items[0]!.reason = 'A different plan';
  await assert.rejects(() => verifyRun(api, journal, changed, sourceSnapshot), /does not match/);
  assert.equal(calls.length, 1);
  assert.equal(await readFile(journalPath, 'utf8'), prefix);
});
