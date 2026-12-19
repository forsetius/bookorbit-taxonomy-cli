import { z } from 'zod';
import { ApiClient, ApiError } from './api-client.ts';
import { createRecord, customMetadataSchema, issueSchema, metadataSchema, recordIdSchema } from './records.ts';
import type { CatalogRecord, Metadata, RecordKind } from './records.ts';

const id = z.int().positive();
const nullableId = id.nullish();

const librarySchema = z.object({
  id,
  name: z.string(),
  folders: z.array(z.object({ id, path: z.string() })),
  organizationMode: z.string().optional(),
  accessLevel: z.string().nullish(),
  allowedFormats: z.array(z.string()).optional(),
  bookCount: z.int().nonnegative().optional(),
  readOnly: z.boolean().optional(),
  fileWriteEnabled: z.boolean().optional(),
  fileRenameEnabled: z.boolean().optional(),
  fileNamingPattern: z.string().nullish(),
});

const activeFieldSchema = z.object({
  id,
  label: z.string(),
  type: z.string(),
  enabledLibraryIds: z.array(id),
  archivedAt: z.string().nullish(),
});
const fieldSchema = activeFieldSchema.extend({ key: z.string() });

const dockSettingsSchema = z.object({
  bookDockPath: z.string(),
  autoFetchMetadata: z.boolean().optional(),
  autoFinalizeEnabled: z.boolean().optional(),
  autoFinalizeLibraryId: nullableId,
  autoFinalizeFolderId: nullableId,
  autoFinalizeMetadataMode: z.string().optional(),
  unsortedAutoJoin: z.boolean().optional(),
  unsortedKeepOriginal: z.boolean().optional(),
});

const libraryDockSchema = z.object({
  id,
  libraryId: id,
  libraryName: z.string(),
  enabled: z.boolean(),
  targetFolderId: nullableId,
  overrides: z.object({
    autoFinalizeEnabled: z.boolean().nullish(),
    autoFinalizeMetadataMode: z.string().nullish(),
  }).optional(),
  autoJoin: z.boolean().optional(),
  keepOriginal: z.boolean().optional(),
});

const dockItemSchema = z.object({
  id,
  status: z.string(),
  updatedAt: z.string().nullish(),
  fileName: z.string(),
  format: z.string().nullable(),
  fileSize: z.int().nonnegative().nullable(),
  embeddedMetadata: metadataSchema.nullable(),
  selectedMetadata: metadataSchema.nullable(),
  fetchedMetadata: metadataSchema.nullable(),
  targetLibraryId: nullableId,
  targetFolderId: nullableId,
  errorMessage: z.string().nullish(),
  dockId: nullableId,
  holdReason: z.string().nullish(),
  alsoIn: z.array(z.string()).optional(),
  unitFiles: z.array(z.object({
    fileName: z.string(),
    fileSize: z.int().nonnegative().nullable(),
    format: z.string().nullable(),
    role: z.string(),
    sortOrder: z.int().nullish(),
  })).optional(),
});

const bookCardSchema = metadataSchema.extend({ id, libraryId: nullableId, status: z.string() });

const bookDetailSchema = metadataSchema.extend({
  id,
  libraryId: id,
  status: z.string(),
  folderPath: z.string().nullish(),
  updatedAt: z.string().nullish(),
  authors: z.array(z.object({ name: z.string() })),
  audioMetadata: z.object({ narrators: z.array(z.string()).nullish() }).nullish(),
  providerIds: z.object({
    hardcover: z.string().nullish(),
    openlibrary: z.string().nullish(),
  }).optional(),
  customMetadata: customMetadataSchema.optional(),
  lockedFields: z.array(z.string()).optional(),
  issue: issueSchema.optional(),
  files: z.array(z.object({
    id,
    format: z.string().nullable(),
    role: z.string(),
    absolutePath: z.string().nullish(),
    sizeBytes: z.int().nonnegative().nullable(),
    filename: z.string().nullable(),
    fileHash: z.string().nullish(),
  })),
});

function pageSchema<Item extends z.ZodType>(item: Item) {
  return z.object({
    items: z.array(item),
    page: z.int().nonnegative(),
    size: z.int().positive(),
    total: z.int().nonnegative(),
  });
}

const dockPageSchema = pageSchema(dockItemSchema);
const bookPageSchema = pageSchema(bookCardSchema);

export type Library = z.infer<typeof librarySchema>;
export type CustomField = z.infer<typeof fieldSchema>;
export type BookCard = z.infer<typeof bookCardSchema>;

function dockRecord(item: z.infer<typeof dockItemSchema>): CatalogRecord {
  const hasUnitFiles = Boolean(item.unitFiles?.length);
  return createRecord('dock', item.id, {
    status: item.status,
    revision: item.updatedAt,
    metadata: { ...item.embeddedMetadata, ...item.fetchedMetadata, ...item.selectedMetadata },
    layers: { embedded: item.embeddedMetadata, fetched: item.fetchedMetadata, selected: item.selectedMetadata },
    files: hasUnitFiles ? (item.unitFiles ?? []).map((file) => ({
      name: file.fileName, format: file.format, sizeBytes: file.fileSize, role: file.role, sortOrder: file.sortOrder,
    })) : [{ name: item.fileName, format: item.format, sizeBytes: item.fileSize, role: 'content' }],
    fileEvidence: hasUnitFiles ? 'dock-unit' : 'dock-entry',
    libraryId: item.targetLibraryId,
    folderId: item.targetFolderId,
    dockId: item.dockId,
    holdReason: item.holdReason,
    alsoIn: item.alsoIn,
    hasError: Boolean(item.errorMessage),
  });
}

function bookRecord(item: z.infer<typeof bookDetailSchema>): CatalogRecord {
  const metadata: Metadata = metadataSchema.parse({
    ...item, authors: item.authors.map((author) => author.name),
    narrators: item.audioMetadata?.narrators ?? undefined,
    openLibraryId: item.providerIds?.openlibrary,
    hardcoverId: item.providerIds?.hardcover,
  });
  return createRecord('book', item.id, {
    status: item.status,
    revision: item.updatedAt,
    metadata,
    files: item.files.map((file) => ({
      id: String(file.id), name: file.filename, format: file.format, sizeBytes: file.sizeBytes,
      role: file.role, reportedHash: file.fileHash,
    })),
    fileEvidence: 'book-api',
    libraryId: item.libraryId,
    customMetadata: item.customMetadata,
    lockedFields: item.lockedFields,
    issue: item.issue,
  });
}

interface Page<Item> {
  items: Item[];
  page: number;
  size: number;
  total: number;
}

async function* paginate<Item extends { id: number }>(
  firstPage: number,
  fetchPage: (page: number) => Promise<Page<Item>>,
): AsyncGenerator<Item> {
  const seen = new Set<number>();
  let total: number | undefined;
  let pageSize: number | undefined;
  for (let pageNumber = firstPage; ; pageNumber++) {
    const page = await fetchPage(pageNumber);
    if ((total !== undefined && page.total !== total) || (pageSize !== undefined && page.size !== pageSize)) {
      throw new Error('BookOrbit page totals changed while reading. Repeat the export when the catalogue is stable.');
    }
    total = page.total;
    pageSize = page.size;
    const expectedItems = Math.min(pageSize, total - seen.size);
    if (page.page !== pageNumber || page.items.length !== expectedItems) {
      throw new Error(`Incomplete or inconsistent BookOrbit page ${pageNumber}`);
    }
    for (const item of page.items) {
      if (seen.has(item.id)) throw new Error(`Repeated record #${item.id} during pagination`);
      seen.add(item.id);
      yield item;
    }
    if (seen.size === total) return;
  }
}

export class BookOrbit {
  readonly client: ApiClient;

  constructor(client: ApiClient) {
    this.client = client;
  }

  auth() {
    return this.client.read('/api/v1/auth/me', z.object({
      authenticationMethod: z.string().optional(),
      permissions: z.union([z.array(z.string()), z.record(z.string(), z.boolean())]).optional(),
      isSuperuser: z.boolean().optional(),
    }));
  }

  openApi() {
    return this.client.read('/api/docs-json', z.object({
      openapi: z.string(),
      info: z.object({ version: z.string() }),
      paths: z.record(z.string(), z.record(z.string(), z.unknown())),
    }));
  }

  appInfo() {
    return this.client.read('/api/v1/app-info', z.object({ version: z.string().regex(/^v?\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/) }));
  }

  libraries() {
    return this.client.read('/api/v1/libraries', z.array(librarySchema));
  }

  activeFields() {
    return this.client.read('/api/v1/custom-metadata/fields/active', z.array(activeFieldSchema));
  }

  fields() {
    return this.client.read('/api/v1/custom-metadata/fields', z.array(fieldSchema));
  }

  dockSettings() {
    return this.client.read('/api/v1/book-dock/settings', dockSettingsSchema);
  }

  importFormats() {
    return this.client.read('/api/v1/admin/book-request-automation', z.object({ importFormats: z.string() }));
  }

  libraryDocks() {
    return this.client.read('/api/v1/book-dock/docks/admin', z.object({
      libraries: z.array(z.object({
        libraryId: id,
        libraryName: z.string(),
        dock: libraryDockSchema.nullable(),
        effective: z.object({
          autoFinalizeEnabled: z.boolean(),
          autoFinalizeMetadataMode: z.string(),
          autoJoin: z.boolean(),
          keepOriginal: z.boolean(),
        }),
        folderPresent: z.boolean(),
      })),
      librariesFolderIsBook: z.boolean(),
      strayFilesTruncated: z.boolean(),
    }));
  }

  dockPage(page: number, limit = 100) {
    const query = new URLSearchParams({ page: String(page), limit: String(limit), sort: 'createdAt', order: 'asc' });
    return this.client.read('/api/v1/book-dock/files', dockPageSchema, { query });
  }

  bookPage(libraryId: number, page: number, size = 200) {
    return this.client.read(`/api/v1/libraries/${id.parse(libraryId)}/books`, bookPageSchema, {
      bookQuery: {
        pagination: { page, size },
        collapseSeries: false,
        collapseLinked: false,
        sort: [{ field: 'addedAt', dir: 'asc' }],
      },
    });
  }

  async get(kind: RecordKind, recordId: string): Promise<CatalogRecord> {
    if (kind === 'book') return bookRecord(await this.#bookDetail(recordId));
    const safeId = recordIdSchema.parse(recordId);
    const record = dockRecord(await this.client.read(`/api/v1/book-dock/files/${safeId}`, dockItemSchema));
    if (record.source.id !== safeId) throw new ApiError('schema', `read Dock record #${safeId}`);
    return record;
  }

  async #bookDetail(recordId: string) {
    const safeId = recordIdSchema.parse(recordId);
    const detail = await this.client.read(`/api/v1/books/${safeId}`, bookDetailSchema, {
      query: new URLSearchParams({ deferReadAloudSync: 'true' }),
    });
    if (String(detail.id) !== safeId) throw new ApiError('schema', `read book record #${safeId}`);
    return detail;
  }

  async readImportedBook(recordId: string) {
    const detail = await this.#bookDetail(recordId);
    return { book: bookRecord(detail), folderPath: detail.folderPath, files: detail.files };
  }

  async readDockSource(recordId: string) {
    const safeId = recordIdSchema.parse(recordId);
    const rawMetadata = z.record(z.string(), z.unknown()).nullable();
    const raw = await this.client.read(`/api/v1/book-dock/files/${safeId}`, dockItemSchema.extend({
      embeddedMetadata: rawMetadata,
      fetchedMetadata: rawMetadata,
      selectedMetadata: rawMetadata,
    }));
    const record = dockRecord(dockItemSchema.parse(raw));
    if (record.source.id !== safeId) throw new ApiError('schema', `read dock record #${safeId}`);
    return {
      record, selectedMetadata: raw.selectedMetadata, embeddedMetadata: raw.embeddedMetadata, fetchedMetadata: raw.fetchedMetadata,
    };
  }

  async *dockRecords(): AsyncGenerator<CatalogRecord> {
    for await (const item of paginate(1, (page) => this.dockPage(page))) yield dockRecord(item);
  }

  bookCards(libraryId: number) {
    return paginate(0, (page) => this.bookPage(libraryId, page));
  }

  async #bookDetails(libraryId: number, cardIds: number[]): Promise<CatalogRecord[]> {
    return Promise.all(cardIds.map(async (cardId) => {
      const record = await this.get('book', String(cardId));
      if (record.libraryId !== libraryId) throw new Error(`Book #${cardId} changed library during export`);
      return record;
    }));
  }

  async *bookRecords(libraryId: number): AsyncGenerator<CatalogRecord> {
    let batch: number[] = [];
    for await (const card of this.bookCards(libraryId)) {
      batch.push(card.id);
      if (batch.length === 4) {
        yield* await this.#bookDetails(libraryId, batch);
        batch = [];
      }
    }
    yield* await this.#bookDetails(libraryId, batch);
  }
}
