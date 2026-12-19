import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { z } from 'zod';
import { planSchema, sourcesInSnapshot, validatePlan } from '../src/plan.ts';
import { createRecord, snapshotSchema } from '../src/records.ts';
import { validateTaxonomy } from '../src/taxonomy.ts';
import { genresByLibrary } from '../src/taxonomy-v1.1.ts';

test('closed genres are specific to the destination and preserve canonical spelling', () => {
  assert.equal(genresByLibrary.fiction.size, 52);
  assert.equal(genresByLibrary.nonfiction.size, 14);
  assert.equal(genresByLibrary.studies.size, 14);
  assert.equal(genresByLibrary.guides.size, 8);
  assert.equal(genresByLibrary.it.size, 10);
  assert.equal(genresByLibrary.rpg.size, 48);
  assert.equal(genresByLibrary.comics.size, 69);
  assert.equal(genresByLibrary.magazines.has('Academic Monograph'), true);
  assert.deepEqual(validateTaxonomy('fiction', { genres: ['Science Fiction', 'Space Opera'], tags: [], customFields: {} }), []);
  assert.equal(validateTaxonomy('fiction', {
    genres: ['Fantasy', 'High Fantasy', 'fantasy', 'Futurology', 'Science Fiction'], tags: [], customFields: {},
  }).length, 4);
  assert.equal(validateTaxonomy('rpg', { genres: ['Tragedy'], tags: [], customFields: {} }).length, 1);
});

test('controlled tags and fields enforce destination and cross-field rules', () => {
  assert.deepEqual(validateTaxonomy('rpg', {
    genres: ['Dark Fantasy'], tags: ['type:faction-book', 'faction:tremere', 'status:official'],
    customFields: { game: 'Vampire: The Masquerade', game_edition: 'V20', setting: 'World of Darkness' },
  }), []);
  const rpg = validateTaxonomy('rpg', {
    genres: [], tags: ['type:clanbook', 'form:periodical-issue', 'status:official', 'status:fan-made'],
    customFields: { game_edition: 'V20', literary_form: 'Novel' },
  });
  assert(rpg.some((issue) => issue.message.includes('Use type:faction-book')));
  assert(rpg.some((issue) => issue.message.includes('Conflicting statuses')));
  assert(rpg.some((issue) => issue.field === 'customFields.game_edition'));
  assert(rpg.some((issue) => issue.field === 'customFields.literary_form'));

  assert.deepEqual(validateTaxonomy('it', {
    genres: ['Technical Guide'], tags: ['tech:postgresql', 'tech-version:postgresql-9.0'], customFields: {},
  }), []);
  assert.equal(validateTaxonomy('it', {
    genres: [], tags: ['tech:pgsql', 'tech-version:postgresql-9.0', 'status:third-party'], customFields: {},
  }).length, 2);
  assert.equal(validateTaxonomy('comics', { genres: [], tags: [], customFields: { literary_form: 'Novel' } }).length, 1);
  assert.equal(validateTaxonomy('magazines', { genres: [], tags: [], customFields: { discipline: 'Military History' } }).length, 1);
  assert.deepEqual(validateTaxonomy('magazines', {
    genres: [], tags: ['form:periodical-issue'], customFields: { discipline: null, issue_number: '02/2019' },
  }), []);
});

test('stable digest ignores object property order and ephemeral duplicate hints but detects file changes', () => {
  const file = { name: 'Title.epub', format: 'epub', sizeBytes: 140, role: 'content' };
  const fields = { status: 'ready', fileEvidence: 'dock-unit' as const, metadata: { title: 'Title' }, files: [file] };
  const first = createRecord('dock', 12, fields);
  const same = createRecord('dock', 12, { ...fields, alsoIn: ['Some library'] });
  const changed = createRecord('dock', 12, { ...fields, files: [{ ...file, sizeBytes: 141 }] });
  assert.equal(first.source.fingerprint, same.source.fingerprint);
  assert.notEqual(first.source.fingerprint, changed.source.fingerprint);
});

test('example obeys the runtime plan contract and matches its snapshot', async () => {
  const rawPlan: unknown = JSON.parse(await readFile(new URL('../examples/plan.json', import.meta.url), 'utf8'));
  const rawSnapshot: unknown = JSON.parse(await readFile(new URL('../examples/dock.json', import.meta.url), 'utf8'));
  const { plan, issues } = validatePlan(rawPlan);
  assert.deepEqual(issues, []);
  assert(plan);
  const snapshot = snapshotSchema.parse(rawSnapshot);
  assert.deepEqual(sourcesInSnapshot(plan, snapshot), []);
  const record = snapshot.records[0];
  assert(record);
  record.metadata.title = 'Edited after export';
  assert.match(sourcesInSnapshot(plan, snapshot)[0]?.message ?? '', /does not match the fingerprint/);

  const firstItem = plan.items[0];
  assert(firstItem);
  assert.equal(validatePlan({ ...plan, items: [firstItem, firstItem] }).issues[0]?.field, 'source');
  assert.equal(validatePlan({ ...plan, items: [{ ...firstItem, source: { ...firstItem.source, kind: 'book' } }] }).plan, undefined);
});

test('checked-in JSON Schema is generated from the runtime plan schema', async () => {
  const raw = await readFile(new URL('../docs/plan.schema.json', import.meta.url), 'utf8');
  assert.deepEqual(JSON.parse(raw), z.toJSONSchema(planSchema));
});
