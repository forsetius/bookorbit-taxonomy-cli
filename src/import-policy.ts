import { ApiError } from './api-client.ts';
import type { DockTarget } from './api-client.ts';
import type { BookOrbit, Library } from './bookorbit.ts';
import type { PlanIssue } from './plan.ts';
import type { CatalogRecord } from './records.ts';

export async function inspectImportTarget(bookOrbit: BookOrbit, source: CatalogRecord, library: Library) {
  const issues: PlanIssue[] = [];
  const settings = await bookOrbit.dockSettings();
  const effective = source.dockId == null ? undefined : (await bookOrbit.libraryDocks()).libraries
    .find((entry) => entry.dock?.id === source.dockId)?.effective;
  const autoFinalize = source.dockId == null ? settings.autoFinalizeEnabled : effective?.autoFinalizeEnabled;
  const keepOriginal = source.dockId == null ? settings.unsortedKeepOriginal : effective?.keepOriginal;
  const autoJoin = source.dockId == null ? settings.unsortedAutoJoin : effective?.autoJoin;
  if (autoFinalize !== false) issues.push({ field: 'source', message: 'Dock automatic finalization must be disabled and visible' });
  if (keepOriginal === undefined) issues.push({ field: 'source', message: 'The effective Dock keep-original setting could not be verified' });
  if (library.readOnly || library.accessLevel === 'viewer' ||
      library.fileWriteEnabled !== false || library.fileRenameEnabled !== false) {
    issues.push({ field: 'destination', message: 'Import requires write access and disabled metadata file writes and automatic file renames' });
  }
  const multiFile = source.files.length > 1 || source.files.some((file) => file.role !== 'content');
  if (multiFile && library.organizationMode !== 'book_per_folder') {
    issues.push({ field: 'destination', message: 'Importing the whole unit requires a folder-per-book library' });
  }
  const multipleContent = source.files.filter((file) => file.role === 'content').length > 1;
  const importFormats = multipleContent ? (await bookOrbit.importFormats()).importFormats : undefined;
  if (multipleContent && importFormats !== 'all') {
    issues.push({ field: 'source.files', message: 'BookOrbit must retain all content formats for this import' });
  }
  return { issues, autoFinalize, keepOriginal, autoJoin, importFormats };
}

export async function checkImportPreview(bookOrbit: BookOrbit, dockId: string, target: DockTarget) {
  try {
    const preview = await bookOrbit.client.previewDockImport(dockId, target);
    const [item] = preview.items;
    if (preview.total === 1 && preview.ready === 1 && !preview.truncated && preview.items.length === 1 &&
        item?.fileId === Number(dockId) && item.status === 'ready' && item.libraryId === target.libraryId &&
        item.existingBookId == null && item.suggestedJoinBook == null && item.joinsBook == null) {
      return { status: 'ready' as const, newName: item.newName ?? undefined };
    }
    return {
      status: 'blocked' as const,
      issue: { field: 'destination', message: 'BookOrbit did not preview a ready, standalone import for this Dock item' },
    };
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    return { status: 'unavailable' as const, issue: { field: 'destination', message: error.message } };
  }
}
