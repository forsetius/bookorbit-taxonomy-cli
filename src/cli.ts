#!/usr/bin/env node
import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { ApiClient } from './api-client.ts';
import { attachFormat } from './attach.ts';
import { BookOrbit } from './bookorbit.ts';
import { loadConfig } from './config.ts';
import { discover, mapLibraries } from './discovery.ts';
import { executePlan } from './execute.ts';
import { collectFileManifest } from './file-manifest.ts';
import { audit, snapshot } from './inventory.ts';
import { executionJournalPath, readExecutionJournal } from './journal.ts';
import { jsonDocument, writeJson } from './json-output.ts';
import { previewMove } from './move-preview.ts';
import { executeMove } from './move.ts';
import { inspectOpf } from './opf.ts';
import { sourcesInSnapshot, validatePlan } from './plan.ts';
import { dryRun } from './preflight.ts';
import { libraryKeySchema, recordIdSchema, snapshotHeaderSchema, snapshotSchema } from './records.ts';
import { verifyRun } from './verify.ts';

const help = `BookOrbit Taxonomy CLI

Usage:
  bookorbit-taxonomy doctor [--output FILE]
  bookorbit-taxonomy inventory [--output FILE]
  bookorbit-taxonomy export dock [--output FILE]
  bookorbit-taxonomy export books [--library KEY] [--output FILE]
  bookorbit-taxonomy audit [--output FILE]
  bookorbit-taxonomy validate --plan FILE [--snapshot FILE] [--output FILE]
  bookorbit-taxonomy apply --plan FILE [--snapshot FILE] [--dry-run] [--limit N] [--output FILE]
  bookorbit-taxonomy apply --plan FILE [--snapshot FILE] --execute [--resume] [--limit N] [--output FILE]
  bookorbit-taxonomy verify --run DIR|JOURNAL [--snapshot FILE] [--output FILE]
  bookorbit-taxonomy manifest --root DIR [--compare FILE] [--output FILE]
  bookorbit-taxonomy opf --file FILE [--file FILE] [--output FILE]
  bookorbit-taxonomy attach --snapshot FILE --dock ID --book ID [--edition-evidence TEXT]
    [--dry-run | --execute [--resume]] [--output FILE]
  bookorbit-taxonomy move-preview --snapshot FILE --book ID --to KEY [--output FILE]
  bookorbit-taxonomy move --snapshot FILE --book ID --to KEY [--dry-run | --execute [--resume]] [--output FILE]

Configuration: BOOKORBIT_BASE_URL and BOOKORBIT_API_KEY from the environment or .env.
JSON goes to stdout unless --output FILE is used. Status summaries go to stderr.
Dry-run is the default. Execution imports selected Dock items or updates existing book metadata.
Execution keeps a journal beside the plan. Resume rechecks completed steps before any further write.
`;

const options = {
  help: { type: 'boolean', short: 'h' },
  output: { type: 'string' },
  library: { type: 'string' },
  plan: { type: 'string' },
  snapshot: { type: 'string' },
  'dry-run': { type: 'boolean' },
  execute: { type: 'boolean' },
  resume: { type: 'boolean' },
  limit: { type: 'string' },
  run: { type: 'string' },
  root: { type: 'string' },
  compare: { type: 'string' },
  file: { type: 'string', multiple: true },
  dock: { type: 'string' },
  book: { type: 'string' },
  'edition-evidence': { type: 'string' },
  to: { type: 'string' },
} as const;

function api() {
  const { origin, apiKey } = loadConfig();
  return new BookOrbit(new ApiClient(origin, apiKey));
}

async function readJson(path: string): Promise<unknown> {
  const raw = await readFile(path, 'utf8');
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`Invalid JSON file: ${path}`);
  }
}

async function findSnapshot(planPath: string, snapshotId: string): Promise<{ path: string; value: unknown }> {
  for (const name of ['inventory.json', 'dock.json', 'books.json']) {
    try {
      const path = join(dirname(planPath), name);
      const value = await readJson(path);
      const header = snapshotHeaderSchema.safeParse(value);
      if (header.success && header.data.snapshotId === snapshotId) return { path, value };
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }
  }
  throw new Error('Matching snapshot unavailable. Pass --snapshot FILE for the snapshot used to create the plan.');
}

async function findJournal(runPath: string) {
  const path = await realpath(runPath);
  if (!(await stat(path)).isDirectory()) return path;
  const [journal, ...others] = (await readdir(path, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith('.journal.jsonl'));
  if (!journal) throw new Error('No execution journal found in the run directory');
  if (others.length) usageError('Multiple execution journals found. Pass the exact journal file to --run.');
  return join(path, journal.name);
}

function usageError(message: string): never {
  process.exitCode = 2;
  throw new Error(message);
}

async function checkOutputPath(output: string | undefined, inputs: (string | undefined)[]) {
  if (!output || output === '-') return;
  const resolvedOutput = await sameDirectoryPath(output);
  const resolvedInputs = await Promise.all(inputs.filter((input) => input !== undefined)
    .map((input) => realpath(input).catch(() => sameDirectoryPath(input))));
  if (resolvedInputs.includes(resolvedOutput)) {
    usageError('Output must differ from the input paths');
  }
}

async function sameDirectoryPath(path: string) {
  const absolute = resolve(path);
  const parent = await realpath(dirname(absolute)).catch(() => dirname(absolute));
  return join(parent, basename(absolute));
}

async function main(args: string[]) {
  const { positionals, values } = parseArgs({ args, options, allowPositionals: true });
  const [command, subcommand, ...extras] = positionals;
  if (values.help || !command) {
    process.stdout.write(help);
    return;
  }
  const allowed: Record<string, string[]> = {
    doctor: [], inventory: [], export: ['library'], audit: [],
    validate: ['plan', 'snapshot'], apply: ['plan', 'snapshot', 'dry-run', 'execute', 'resume', 'limit'],
    verify: ['run', 'snapshot'], manifest: ['root', 'compare'], opf: ['file'],
    attach: ['snapshot', 'dock', 'book', 'edition-evidence', 'dry-run', 'execute', 'resume'],
    'move-preview': ['snapshot', 'book', 'to'],
    move: ['snapshot', 'book', 'to', 'dry-run', 'execute', 'resume'],
  };
  if (!Object.hasOwn(allowed, command)) usageError(`Unknown command: ${command}`);
  const permitted = allowed[command] ?? [];
  if (extras.length || (command === 'export' ? !['dock', 'books'].includes(subcommand ?? '') : subcommand)) {
    usageError('Invalid command arguments. See --help.');
  }
  for (const option of Object.keys(values)) {
    if (option !== 'output' && !permitted.includes(option)) usageError(`Unexpected option --${option}`);
  }
  if (values.library !== undefined && subcommand !== 'books') usageError('--library applies to export books');
  if (values.execute && values['dry-run']) usageError('--execute and --dry-run are mutually exclusive');
  if (values.resume && !values.execute) usageError('--resume requires --execute');
  if (values.limit !== undefined && (!/^[1-9]\d*$/.test(values.limit) || !Number.isSafeInteger(Number(values.limit)))) {
    usageError('--limit must be a positive safe integer');
  }
  const journalPath = values.execute && values.plan ? executionJournalPath(await realpath(values.plan)) : undefined;
  await checkOutputPath(values.output, [values.plan, values.snapshot, journalPath, journalPath && `${journalPath}.lock`]);

  const output = (value: unknown) => writeJson(jsonDocument(value), values.output);
  if (command === 'move-preview' || command === 'move') {
    const book = recordIdSchema.safeParse(values.book);
    const destination = libraryKeySchema.safeParse(values.to);
    if (!values.snapshot || !book.success || !destination.success) usageError('--snapshot FILE, --book ID and --to KEY are required');
    const snapshotPath = await realpath(values.snapshot);
    const moveJournal = `${snapshotPath}.move-${book.data}-${destination.data}.jsonl`;
    await checkOutputPath(values.output, [snapshotPath, moveJournal, `${moveJournal}.lock`]);
    const source = await readJson(snapshotPath);
    const report = values.execute ? await executeMove(api(), source, {
      bookId: book.data, destination: destination.data, journalPath: moveJournal, resume: values.resume ?? false,
    }) : await previewMove(api(), source, book.data, destination.data);
    await output(report);
    if (!report.ok) process.exitCode = 1;
    process.stderr.write(`Move${values.execute ? '' : ' preview'}: ${report.status}.\n`);
    return;
  }
  if (command === 'attach') {
    const dock = recordIdSchema.safeParse(values.dock);
    const book = recordIdSchema.safeParse(values.book);
    if (!values.snapshot || !dock.success || !book.success) usageError('--snapshot FILE, --dock ID and --book ID are required');
    const snapshotPath = await realpath(values.snapshot);
    const attachmentJournal = `${snapshotPath}.attach-${dock.data}-${book.data}.jsonl`;
    await checkOutputPath(values.output, [snapshotPath, attachmentJournal, `${attachmentJournal}.lock`]);
    const report = await attachFormat(api(), await readJson(snapshotPath), {
      dockId: dock.data, bookId: book.data, evidence: values['edition-evidence'],
      journalPath: values.execute ? attachmentJournal : undefined, resume: values.resume ?? false,
    });
    await output(report);
    if (!report.ok) process.exitCode = 1;
    process.stderr.write(`Attach: ${report.status}.\n`);
    return;
  }
  if (command === 'opf') {
    if (!values.file?.length) usageError('--file FILE is required');
    await checkOutputPath(values.output, values.file);
    const files = [];
    for (const path of values.file) files.push({ path, ...await inspectOpf(path) });
    await output({ schemaVersion: 1, wroteToBookOrbit: false, files });
    process.stderr.write(`Inspected ${files.length} OPF files.\n`);
    return;
  }
  if (command === 'manifest') {
    if (!values.root) usageError('--root DIR is required');
    await checkOutputPath(values.output, [values.compare]);
    const root = await realpath(values.root);
    if (values.output && values.output !== '-') {
      const paths = [resolve(values.output), await sameDirectoryPath(values.output)];
      if (paths.some((path) => {
        const fromRoot = relative(root, path);
        return !isAbsolute(fromRoot) && fromRoot !== '..' && !fromRoot.startsWith(`..${sep}`);
      })) usageError('Write the manifest outside the directory being measured');
    }
    const baseline = values.compare ? await readJson(values.compare) : undefined;
    const report = await collectFileManifest(root, baseline);
    await output(report);
    if (!report.ok) process.exitCode = 1;
    process.stderr.write(`Manifest: ${report.files.length} files measured, ${report.skippedPaths.length} entries skipped.${report.comparison
      ? ` ${report.comparison.missing.length} missing, ${report.comparison.extra.length} extra.\n` : '\n'}`);
    return;
  }
  if (command === 'verify') {
    if (!values.run) usageError('--run DIR|JOURNAL is required');
    const journal = await readExecutionJournal(await findJournal(values.run));
    const { plan, issues } = validatePlan(await readJson(journal.planPath));
    if (!plan || issues.length) throw new Error('The saved run plan is invalid');
    const original = values.snapshot ? { path: values.snapshot, value: await readJson(values.snapshot) }
      : await findSnapshot(journal.planPath, plan.snapshotId);
    await checkOutputPath(values.output, [journal.planPath, journal.path, `${journal.path}.lock`, original.path]);
    const report = await verifyRun(api(), journal, plan, original.value);
    await output(report);
    if (!report.ok) process.exitCode = 1;
    process.stderr.write(
      `Verify: ${report.summary.verified} verified, ${report.summary.unchanged} unchanged, ` +
      `${report.summary.pending} pending, ${report.summary.conflict} conflicts, ` +
      `${report.summary.failed} failed, ${report.summary.uncertain} uncertain.\n`,
    );
    return;
  }

  if (command === 'validate' || command === 'apply') {
    const planPath = values.plan;
    if (!planPath) usageError('--plan FILE is required');
    const { plan, issues } = validatePlan(await readJson(planPath));
    if (!plan || issues.length || command === 'validate') {
      const snapshotIssues = plan && !issues.length && values.snapshot
        ? sourcesInSnapshot(plan, snapshotSchema.parse(await readJson(values.snapshot))) : [];
      const ok = issues.length === 0 && snapshotIssues.length === 0;
      await output({
        schemaVersion: 1, mode: 'validate', ok, snapshotId: plan?.snapshotId, itemCount: plan?.items.length,
        snapshotChecked: Boolean(values.snapshot && plan && !issues.length), issues: [...issues, ...snapshotIssues],
      });
      if (!ok) process.exitCode = 1;
      process.stderr.write(ok ? 'Plan validation passed.\n' : 'Plan validation found issues.\n');
      return;
    }
    const sourceSnapshot = values.snapshot ? await readJson(values.snapshot) : (await findSnapshot(planPath, plan.snapshotId)).value;
    if (!values.snapshot) {
      await checkOutputPath(values.output, ['inventory.json', 'dock.json', 'books.json'].map((name) => join(dirname(planPath), name)));
    }
    const limit = values.limit === undefined ? undefined : Number(values.limit);
    if (journalPath) {
      const controller = new AbortController();
      const interrupt = () => controller.abort();
      process.on('SIGINT', interrupt);
      process.on('SIGTERM', interrupt);
      try {
        const report = await executePlan(api(), plan, sourceSnapshot, {
          journalPath, limit, resume: values.resume ?? false, signal: controller.signal,
        });
        await output(report);
        if (report.interrupted) process.exitCode = 130;
        else if (!report.ok) process.exitCode = 1;
        process.stderr.write(
          `Apply: ${report.summary.verified} verified, ${report.summary.unchanged} unchanged, ` +
          `${report.summary.conflict} conflicts, ${report.summary.failed} failed, ${report.summary.uncertain} uncertain.\n`,
        );
      } finally {
        process.off('SIGINT', interrupt);
        process.off('SIGTERM', interrupt);
      }
      return;
    }
    const report = await dryRun(api(), plan, sourceSnapshot, limit);
    await output(report);
    if (!report.ok) process.exitCode = 1;
    process.stderr.write(`Dry-run: ${report.summary.ready} ready, ${report.summary.conflict} conflicts, ${report.summary.failed} failed.\n`);
    return;
  }

  const bookOrbit = api();
  if (command === 'doctor') {
    const report = await discover(bookOrbit);
    await output(report);
    if (!report.connection.usable) process.exitCode = 1;
    process.stderr.write(`BookOrbit: ${report.connection.usable ? 'library endpoint verified' : 'library endpoint unavailable'}.\n`);
    return;
  }
  if (command === 'audit') {
    const report = await audit(bookOrbit);
    await output(report);
    process.stderr.write(`Audited ${report.summary.books} books and ${report.summary.dockEntries} Dock entries.\n`);
    return;
  }

  const scope = command === 'inventory' ? 'inventory' : subcommand === 'dock' ? 'dock' : 'books';
  const libraryKey = values.library === undefined ? undefined : libraryKeySchema.safeParse(values.library);
  if (libraryKey && !libraryKey.success) usageError('Unknown taxonomy library key');
  const libraries = await bookOrbit.libraries();
  const libraryId = libraryKey && mapLibraries(libraries).find((entry) => entry.key === libraryKey.data)?.library?.id;
  if (libraryKey && libraryId === undefined) throw new Error('Requested library is missing or ambiguous');
  let total = 0;
  await writeJson(snapshot(
    bookOrbit, libraries, scope,
    (library) => libraryId === undefined || library.id === libraryId,
    (count) => { total = count; },
  ), values.output);
  process.stderr.write(`Exported ${total} records.\n`);
}

main(process.argv.slice(2)).catch((error: unknown) => {
  const message = error instanceof z.ZodError
    ? 'Invalid snapshot or record structure. Check the schema version and export the snapshot again.'
    : error instanceof Error ? error.message : 'Unexpected failure';
  process.stderr.write(`bookorbit-taxonomy: ${message}\n`);
  if (!process.exitCode) {
    process.exitCode = error instanceof Error && 'code' in error && typeof error.code === 'string' &&
      error.code.startsWith('ERR_PARSE_ARGS_') ? 2 : 1;
  }
});
