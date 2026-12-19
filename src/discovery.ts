import { ApiError } from './api-client.ts';
import { BookOrbit } from './bookorbit.ts';
import type { CustomField, Library } from './bookorbit.ts';
import { customFieldKeys, customFieldLibraries, libraryKeys, libraryNames } from './taxonomy-v1.1.ts';
import type { LibraryKey } from './taxonomy-v1.1.ts';

export interface LibraryMapping {
  key: LibraryKey;
  name: string;
  expectedPath: string;
  library?: Library;
  folderId?: number;
  issues: string[];
}

export function mapLibraries(libraries: Library[]): LibraryMapping[] {
  return libraryKeys.map((key) => {
    const name = libraryNames[key];
    const expectedPath = `/books/${key}`;
    const matches = libraries.filter((library) => library.name === name);
    const library = matches.length === 1 ? matches[0] : undefined;
    const exactFolders = libraries.flatMap((candidate) =>
      candidate.folders.filter((folder) => folder.path.replace(/\/+$/, '') === expectedPath)
        .map((folder) => ({ folder, libraryId: candidate.id })),
    );
    const folder = exactFolders.length === 1 && exactFolders[0]?.libraryId === library?.id ? exactFolders[0]?.folder : undefined;
    const issues: string[] = [];
    if (!library) issues.push(matches.length ? 'ambiguous-library-name' : 'library-not-visible');
    if (!folder) issues.push('expected-folder-not-uniquely-mapped');
    if (key === 'magazines' && library?.organizationMode !== undefined && library.organizationMode !== 'book_per_folder') {
      issues.push('expected-folder-as-book');
    }
    return { key, name, expectedPath, library, folderId: folder?.id, issues };
  });
}

export function mapCustomFields(fields: CustomField[] | undefined, libraries: LibraryMapping[]) {
  return customFieldKeys.map((key) => {
    const matches = fields?.filter((field) => field.key === key && !field.archivedAt) ?? [];
    const field = matches.length === 1 ? matches[0] : undefined;
    const expected = libraries.filter((library) => (customFieldLibraries[key] as readonly LibraryKey[]).includes(library.key));
    const missingBindings = expected.filter((library) =>
      library.library && !field?.enabledLibraryIds.includes(library.library.id),
    ).map((library) => library.key);
    const unexpectedBindings = field ? libraries.filter((library) =>
      !expected.includes(library) && library.library && field.enabledLibraryIds.includes(library.library.id),
    ).map((library) => library.key) : [];
    return {
      key,
      field,
      issue: fields === undefined ? 'definitions-not-visible' : matches.length > 1 ? 'ambiguous-key'
        : field === undefined ? 'missing-definition' : field.type !== 'text' ? 'expected-text-field' : undefined,
      missingBindings,
      unexpectedBindings,
    };
  });
}

async function probe<Value>(operation: () => Promise<Value>) {
  try {
    return { status: 'verified' as const, value: await operation() };
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    const status = error.status === 401 ? 'unauthorized' : error.status === 403 ? 'forbidden'
      : error.status === 404 ? 'not-found' : error.status === 429 ? 'rate-limited'
        : error.category === 'schema' ? 'unexpected-response' : error.category === 'http' ? 'http-error' : 'unreachable';
    return { status, httpStatus: error.status, error: error.message } as const;
  }
}

function visibility<Value>(result: Awaited<ReturnType<typeof probe<Value>>>) {
  return result.status === 'verified' ? { status: result.status } : result;
}

const documentedWritePaths = [
  ['PATCH', '/api/v1/book-dock/files/{id}'],
  ['POST', '/api/v1/book-dock/finalize/preview'],
  ['POST', '/api/v1/book-dock/finalize'],
  ['PATCH', '/api/v1/books/{id}/metadata'],
  ['PATCH', '/api/v1/books/{id}/metadata-and-locks'],
  ['POST', '/api/v1/books/move/preview'],
  ['POST', '/api/v1/books/move'],
] as const;

export async function discover(bookOrbit: BookOrbit) {
  const [auth, libraries, dock, activeFields, fields, dockSettings, libraryDocks, openApi, appInfo, importFormats] = await Promise.all([
    probe(() => bookOrbit.auth()),
    probe(() => bookOrbit.libraries()),
    probe(() => bookOrbit.dockPage(1, 1)),
    probe(() => bookOrbit.activeFields()),
    probe(() => bookOrbit.fields()),
    probe(() => bookOrbit.dockSettings()),
    probe(() => bookOrbit.libraryDocks()),
    probe(() => bookOrbit.openApi()),
    probe(() => bookOrbit.appInfo()),
    probe(() => bookOrbit.importFormats()),
  ]);
  const mappings = libraries.status === 'verified' ? mapLibraries(libraries.value) : [];
  const firstLibrary = libraries.status === 'verified' ? libraries.value[0] : undefined;
  const firstDockItem = dock.status === 'verified' ? dock.value.items[0] : undefined;
  const [dockDetail, books] = await Promise.all([
    firstDockItem ? probe(() => bookOrbit.get('dock', String(firstDockItem.id))) : undefined,
    firstLibrary ? probe(async () => {
      if (libraries.status !== 'verified') return undefined;
      // Seek at most one sample from each visible library until an actual record is found.
      for (const library of libraries.value) {
        const page = await bookOrbit.bookPage(library.id, 0, 1);
        if (page.items.length) return page.items[0];
      }
      return undefined;
    }) : undefined,
  ]);
  const firstBook = books?.status === 'verified' ? books.value : undefined;
  const bookDetail = firstBook ? await probe(() => bookOrbit.get('book', String(firstBook.id))) : undefined;
  const settings = dockSettings.status === 'verified' ? dockSettings.value : undefined;
  const docks = libraryDocks.status === 'verified' ? libraryDocks.value : undefined;
  const options = openApi.status === 'verified' ? openApi.value : undefined;
  const serverVersion = appInfo.status === 'verified' ? appInfo.value.version.replace(/^v/, '') : options?.info.version;
  const configurationIssues: string[] = [];
  if (settings?.bookDockPath !== undefined && settings.bookDockPath !== '/incoming') configurationIssues.push('unexpected-dock-path');
  if (settings?.autoFinalizeEnabled) configurationIssues.push('unsorted-auto-finalize-enabled');
  if (settings?.unsortedAutoJoin) configurationIssues.push('unsorted-auto-join-enabled');
  if (docks?.libraries.some((entry) => entry.dock?.enabled && entry.effective.autoFinalizeEnabled)) {
    configurationIssues.push('library-dock-auto-finalize-enabled');
  }
  if (docks?.libraries.some((entry) => entry.dock?.enabled && entry.effective.autoJoin)) {
    configurationIssues.push('library-dock-auto-join-enabled');
  }

  return {
    schemaVersion: 1,
    checkedAt: new Date().toISOString(),
    upstreamContract: 'v3.13.0',
    serverVersion: serverVersion ?? null,
    serverVersionSource: appInfo.status === 'verified' ? 'app-info' : options ? 'openapi' : null,
    openApiVersion: options?.openapi ?? null,
    connection: {
      auth, libraries: visibility(libraries), openApi: visibility(openApi), appInfo: visibility(appInfo),
      usable: libraries.status === 'verified' && (auth.status !== 'verified' || auth.value.authenticationMethod === undefined ||
        auth.value.authenticationMethod === 'api_key'),
    },
    capabilities: {
      dockList: { ...visibility(dock), total: dock.status === 'verified' ? dock.value.total : undefined },
      dockDetail: dockDetail ? visibility(dockDetail) : { status: 'not-probed' },
      booksList: books ? visibility(books) : { status: 'not-probed' },
      bookDetail: bookDetail ? {
        ...visibility(bookDetail),
        files: bookDetail.status === 'verified',
        metadataLocks: bookDetail.status === 'verified' && bookDetail.value.lockedFields !== undefined,
        customMetadata: bookDetail.status === 'verified' && bookDetail.value.customMetadata !== undefined,
      } : { status: 'not-probed' },
      activeFields,
      fieldDefinitions: visibility(fields),
      dockSettings: visibility(dockSettings),
      libraryDocks: visibility(libraryDocks),
      importFormats,
      writes: documentedWritePaths.map(([method, path]) => ({
        method, path, status: options?.paths[path]?.[method.toLowerCase()] ? 'documented-only' : 'not-verified',
      })),
    },
    libraries: mappings,
    otherLibraries: libraries.status === 'verified'
      ? libraries.value.filter((library) => !mappings.some((mapping) => mapping.library?.id === library.id)) : [],
    customFieldMappings: mapCustomFields(fields.status === 'verified' ? fields.value : undefined, mappings),
    dockSettings: settings,
    libraryDocks: docks,
    configurationIssues,
  };
}
