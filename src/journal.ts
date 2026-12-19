import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdtemp, open, readdir, realpath, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { hostname } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { applyDockEvent, dockEventSchema } from './import-checkpoints.ts';
import type { DockCheckpoint } from './import-checkpoints.ts';
import { applyMoveEvent, moveEventSchema } from './move-checkpoints.ts';
import type { MoveCheckpoint } from './move-checkpoints.ts';
import { bookPatchSchema, validMetadataWrite } from './normalization.ts';
import { canonicalJson, fingerprintSchema, recordIdSchema, recordSchema } from './records.ts';

const headerSchema = z.strictObject({
  type: z.literal('run'),
  schemaVersion: z.literal(1),
  planFingerprint: fingerprintSchema,
  snapshotFingerprint: fingerprintSchema,
  instanceId: fingerprintSchema,
});

const eventBase = z.strictObject({ at: z.iso.datetime(), bookId: recordIdSchema });

const intentSchema = eventBase.extend({
  type: z.literal('metadata-requested'),
  before: recordSchema,
  patch: bookPatchSchema,
  lockedFields: z.array(z.string()).optional(),
});

const responseSchema = eventBase.extend({
  type: z.literal('metadata-response'),
  outcome: z.enum(['accepted', 'rejected', 'uncertain']),
  httpStatus: z.int().min(100).max(599).optional(),
});

const observationSchema = eventBase.extend({
  type: z.literal('metadata-observed'),
  status: z.enum(['verified', 'failed', 'conflict', 'uncertain']),
  fingerprint: fingerprintSchema.optional(),
  issues: z.array(z.strictObject({ field: z.string(), message: z.string() })),
});

const metadataEventSchema = z.discriminatedUnion('type', [intentSchema, responseSchema, observationSchema]);
const eventSchema = z.union([metadataEventSchema, dockEventSchema, moveEventSchema]);

export type JournalRun = z.infer<typeof headerSchema>;
type JournalEvent = z.infer<typeof eventSchema>;

export interface WriteCheckpoint {
  intent: z.infer<typeof intentSchema>;
  response?: z.infer<typeof responseSchema>;
  observation?: z.infer<typeof observationSchema>;
}

function errorCode(error: unknown) {
  return error instanceof Error && 'code' in error ? error.code : undefined;
}

function applyEvent(
  checkpoints: Map<string, WriteCheckpoint>, dockCheckpoints: Map<string, DockCheckpoint>,
  moveCheckpoints: Map<string, MoveCheckpoint>, event: JournalEvent,
) {
  if ('dockId' in event) {
    applyDockEvent(dockCheckpoints, event);
    return;
  }
  if ('moveBookId' in event) {
    applyMoveEvent(moveCheckpoints, event);
    return;
  }
  const prior = checkpoints.get(event.bookId);
  if (event.type === 'metadata-requested') {
    if (event.before.source.kind !== 'book' || event.before.source.id !== event.bookId ||
        !validMetadataWrite(event.before, event.patch, event.lockedFields) ||
        (prior && !(prior.response?.outcome === 'rejected' && prior.observation?.status === 'failed'))) {
      throw new Error('Invalid metadata write intent in journal');
    }
    checkpoints.set(event.bookId, { intent: event });
  } else if (event.type === 'metadata-response' && prior && !prior.response && !prior.observation) {
    prior.response = event;
  } else if (event.type === 'metadata-observed' && prior && prior.observation?.status !== 'verified') {
    prior.observation = event;
  } else {
    throw new Error('Invalid metadata checkpoint sequence in journal');
  }
}

function readJournalLine<Schema extends z.ZodType>(line: string, schema: Schema) {
  try {
    const value: unknown = JSON.parse(line);
    return schema.parse(value);
  } catch {
    throw new Error('Invalid complete line in the execution journal');
  }
}

function parseJournal(contents: Buffer) {
  const lastCompleteByte = contents.lastIndexOf(10) + 1;
  const lines = lastCompleteByte ? contents.subarray(0, lastCompleteByte - 1).toString('utf8').split('\n') : [];
  const header = lines.shift();
  const run = header === undefined ? undefined : readJournalLine(header, headerSchema);
  const checkpoints = new Map<string, WriteCheckpoint>();
  const dockCheckpoints = new Map<string, DockCheckpoint>();
  const moveCheckpoints = new Map<string, MoveCheckpoint>();
  for (const line of lines) applyEvent(checkpoints, dockCheckpoints, moveCheckpoints, readJournalLine(line, eventSchema));
  return { run, checkpoints, dockCheckpoints, moveCheckpoints, lastCompleteByte, incompleteTail: lastCompleteByte !== contents.length };
}

const journalSuffix = '.journal.jsonl';

async function reapStaleLock(lockPath: string, host: string) {
  let markers: string[];
  try {
    markers = await readdir(lockPath);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return;
    throw error;
  }
  if (!markers.length) return;
  const marker = markers.length === 1 ? markers[0] : undefined;
  const match = marker?.match(/^([1-9]\d*)-([0-9a-f]{12})-[0-9a-f-]{36}$/);
  if (!marker || !match || match[2] !== host) throw new Error(`The run lock has an unknown owner: ${lockPath}`);
  try {
    process.kill(Number(match[1]), 0);
    throw new Error(`This run is already active (PID ${match[1]})`);
  } catch (error) {
    if (errorCode(error) !== 'ESRCH') throw error;
  }
  await releaseLock(lockPath, marker);
}

async function releaseLock(lockPath: string, marker: string) {
  try {
    await unlink(join(lockPath, marker));
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return;
    throw error;
  }
  try {
    await rmdir(lockPath);
  } catch (error) {
    // A competing acquire can install its nonempty directory as soon as the old one is empty.
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(String(errorCode(error)))) throw error;
  }
}

async function acquireLock(lockPath: string) {
  const host = createHash('sha256').update(hostname()).digest('hex').slice(0, 12);
  const marker = `${process.pid}-${host}-${randomUUID()}`;
  const temporary = await mkdtemp(`${lockPath}.candidate-`);
  try {
    await writeFile(join(temporary, marker), '', { flag: 'wx', mode: 0o600 });
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        await rename(temporary, lockPath);
        return () => releaseLock(lockPath, marker);
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY'].includes(String(errorCode(error)))) throw error;
        await reapStaleLock(lockPath, host);
      }
    }
    throw new Error(`Could not acquire the run lock: ${lockPath}`);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

async function append(file: FileHandle, value: JournalRun | JournalEvent) {
  await file.writeFile(`${JSON.stringify(value)}\n`, 'utf8');
  await file.sync();
}

export function executionJournalPath(planPath: string) {
  return `${resolve(planPath)}${journalSuffix}`;
}

export async function readExecutionJournal(path: string) {
  const journal = await realpath(path);
  if (!journal.endsWith(journalSuffix)) throw new Error('Expected an execution journal file ending in .journal.jsonl');
  const file = await open(journal, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (!(await file.stat()).isFile()) throw new Error('The execution journal must be a regular file');
    const parsed = parseJournal(await file.readFile());
    if (!parsed.run) throw new Error('The execution journal has no complete run header');
    return {
      path: journal,
      planPath: journal.slice(0, -journalSuffix.length),
      run: parsed.run,
      checkpoints: parsed.checkpoints as ReadonlyMap<string, WriteCheckpoint>,
      dockCheckpoints: parsed.dockCheckpoints as ReadonlyMap<string, DockCheckpoint>,
      incompleteTail: parsed.incompleteTail,
    };
  } finally {
    await file.close();
  }
}

export async function withJournal<Result>(
  path: string,
  run: JournalRun,
  resume: boolean,
  operation: (journal: {
    path: string;
    checkpoints: ReadonlyMap<string, WriteCheckpoint>;
    dockCheckpoints: ReadonlyMap<string, DockCheckpoint>;
    moveCheckpoints: ReadonlyMap<string, MoveCheckpoint>;
    record: (event: JournalEvent) => Promise<void>;
  }) => Promise<Result>,
) {
  const directory = await realpath(dirname(path));
  const canonicalPath = join(directory, basename(path));
  const release = await acquireLock(`${canonicalPath}.lock`);
  try {
    const flags = constants.O_NOFOLLOW | constants.O_APPEND | constants.O_RDWR;
    const file = await open(canonicalPath, resume ? flags : flags | constants.O_CREAT | constants.O_EXCL, 0o600).catch((error: unknown) => {
      if (errorCode(error) === 'EEXIST' && !resume) throw new Error('This plan already has a journal. Use --execute --resume.');
      if (errorCode(error) === 'ENOENT' && resume) throw new Error('No execution journal exists for this plan');
      throw error;
    });
    try {
      if (!(await file.stat()).isFile()) throw new Error('The execution journal must be a regular file');
      const { run: previousRun, checkpoints, dockCheckpoints, moveCheckpoints, lastCompleteByte, incompleteTail } = parseJournal(await file.readFile());
      if (previousRun !== undefined && canonicalJson(previousRun) !== canonicalJson(run)) {
        throw new Error('Journal does not match the plan, snapshot or BookOrbit instance');
      }
      if (incompleteTail) {
        // An interrupted append cannot authorize a request until the whole newline-terminated event is durable.
        await file.truncate(lastCompleteByte);
        await file.sync();
      }
      if (previousRun === undefined) {
        await append(file, run);
        const parent = await open(directory, 'r');
        try {
          await parent.sync();
        } finally {
          await parent.close();
        }
      }
      return await operation({
        path: canonicalPath, checkpoints, dockCheckpoints, moveCheckpoints,
        record: async (event) => {
          applyEvent(checkpoints, dockCheckpoints, moveCheckpoints, event);
          await append(file, event);
        },
      });
    } finally {
      await file.close();
    }
  } finally {
    await release();
  }
}
