import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { collectFileManifest } from '../src/file-manifest.ts';

async function fixture(context: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'bookorbit-manifest-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const source = join(directory, 'source');
  const destination = join(directory, 'destination');
  await Promise.all([mkdir(source), mkdir(destination)]);
  return { directory, source, destination };
}

test('manifest compares SHA-256 file contents across renames and retains duplicate copies', async (context) => {
  const { source, destination } = await fixture(context);
  const contents = 'synthetic edition';
  await mkdir(join(destination, 'Author'));
  await Promise.all([
    writeFile(join(source, 'original.mobi'), contents),
    writeFile(join(source, 'another.mobi'), contents),
    writeFile(join(source, 'cover.jpg'), 'cover'),
    writeFile(join(destination, 'Author', 'renamed.mobi'), contents),
    writeFile(join(destination, 'another.mobi'), contents),
    writeFile(join(destination, 'cover.jpg'), 'cover'),
  ]);
  const baseline = await collectFileManifest(source);
  assert.equal(baseline.ok, true);
  assert.equal(baseline.files.find(({ path }) => path === 'original.mobi')?.sha256,
    createHash('sha256').update(contents).digest('hex'));
  const report = await collectFileManifest(destination, baseline);
  assert.equal(report.ok, true);
  assert.equal(report.comparison?.unchanged, 2);
  assert.deepEqual(report.comparison?.renamed, [{ from: 'original.mobi', to: 'Author/renamed.mobi' }]);

  await writeFile(join(destination, 'another.mobi'), 'different edition');
  const changed = await collectFileManifest(destination, baseline);
  assert.equal(changed.ok, false);
  assert.equal(changed.comparison?.missing.length, 1);
  assert.equal(changed.comparison?.extra.length, 1);
});

test('manifest skips symlinks, flags incomplete coverage and refuses duplicate input paths', async (context) => {
  const { directory, source, destination } = await fixture(context);
  await writeFile(join(directory, 'outside.txt'), 'outside the root');
  await symlink(join(directory, 'outside.txt'), join(source, 'linked.txt'));
  await writeFile(join(source, 'book.epub'), 'synthetic book');
  await writeFile(join(destination, 'book.epub'), 'synthetic book');
  const baseline = await collectFileManifest(source);
  assert.equal(baseline.ok, false);
  assert.deepEqual(baseline.skippedPaths, ['linked.txt']);
  assert.equal(baseline.files.length, 1);
  const report = await collectFileManifest(destination, baseline);
  assert.equal(report.comparison?.complete, false);
  assert.equal(report.ok, false);
  await assert.rejects(() => collectFileManifest(destination, { ...baseline, files: [...baseline.files, ...baseline.files] }),
    /Invalid SHA-256 manifest/);
});
