import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

const relativeFilePath = z.string().min(1).refine((path) =>
  path.split('/').every((part) => part && part !== '.' && part !== '..'));
const manifestFileSchema = z.strictObject({
  path: relativeFilePath,
  sizeBytes: z.int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
const manifestSchema = z.object({
  schemaVersion: z.literal(1),
  algorithm: z.literal('SHA-256'),
  collectedAt: z.iso.datetime(),
  files: z.array(manifestFileSchema).refine((files) => new Set(files.map((file) => file.path)).size === files.length),
  skippedPaths: z.array(relativeFilePath),
});
type Manifest = z.infer<typeof manifestSchema>;
type ManifestFile = z.infer<typeof manifestFileSchema>;

async function hashFile(path: string, relativePath: string): Promise<ManifestFile> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile()) throw new Error(`The manifest entry is no longer a regular file: ${relativePath}`);
    const hash = createHash('sha256');
    let bytes = 0;
    for await (const chunk of file.createReadStream({ autoClose: false })) {
      hash.update(chunk);
      bytes += chunk.length;
    }
    const after = await file.stat({ bigint: true });
    if (before.size !== BigInt(bytes) || after.size !== before.size ||
        before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
      throw new Error(`The file changed while reading it: ${relativePath}`);
    }
    return { path: relativePath, sizeBytes: bytes, sha256: hash.digest('hex') };
  } finally {
    await file.close();
  }
}

function compareManifests(before: Manifest, after: Manifest) {
  const source = new Map(before.files.map((file) => [file.path, file]));
  const target = new Map(after.files.map((file) => [file.path, file]));
  let unchanged = 0;
  for (const [path, file] of source) {
    const observed = target.get(path);
    if (file.sha256 === observed?.sha256 && file.sizeBytes === observed.sizeBytes) {
      source.delete(path);
      target.delete(path);
      unchanged++;
    }
  }

  const available = new Map<string, ManifestFile[]>();
  const contentKey = (file: ManifestFile) => `${file.sizeBytes}:${file.sha256}`;
  for (const file of target.values()) {
    const key = contentKey(file);
    const matches = available.get(key) ?? [];
    matches.push(file);
    available.set(key, matches);
  }
  const renamed: { from: string; to: string }[] = [];
  const missing: ManifestFile[] = [];
  for (const file of source.values()) {
    const match = available.get(contentKey(file))?.pop();
    if (!match) {
      missing.push(file);
      continue;
    }
    target.delete(match.path);
    renamed.push({ from: file.path, to: match.path });
  }
  const extra = [...target.values()];
  return {
    complete: !before.skippedPaths.length && !after.skippedPaths.length,
    matches: !missing.length && !extra.length,
    unchanged, renamed, missing, extra, sourceSkippedPaths: before.skippedPaths,
  };
}

export async function collectFileManifest(root: string, previous?: unknown) {
  const parsed = previous === undefined ? undefined : manifestSchema.safeParse(previous);
  if (parsed && !parsed.success) throw new Error('Invalid SHA-256 manifest');
  const result: Manifest = {
    schemaVersion: 1, algorithm: 'SHA-256', collectedAt: new Date().toISOString(), files: [], skippedPaths: [],
  };
  const folders = [''];
  for (const folder of folders) {
    const entries = await readdir(join(root, folder), { withFileTypes: true });
    entries.sort((first, second) => first.name < second.name ? -1 : first.name > second.name ? 1 : 0);
    for (const entry of entries) {
      const path = folder ? `${folder}/${entry.name}` : entry.name;
      if (entry.isDirectory()) folders.push(path);
      else if (entry.isFile()) result.files.push(await hashFile(join(root, path), path));
      else result.skippedPaths.push(path);
    }
  }
  const comparison = parsed && compareManifests(parsed.data, result);
  const ok = !result.skippedPaths.length && (comparison === undefined || comparison.complete && comparison.matches);
  return { ...result, comparison, ok };
}
