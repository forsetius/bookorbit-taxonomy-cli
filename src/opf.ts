import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { DOMParser, onErrorStopParsing } from '@xmldom/xmldom';
import type { Element } from '@xmldom/xmldom';

const opfNamespace = 'http://www.idpf.org/2007/opf';
const dublinCore = 'http://purl.org/dc/elements/1.1/';
const maxOpfBytes = 2 * 1024 * 1024;
const dublinCoreFields = ['title', 'creator', 'publisher', 'language', 'date', 'description', 'subject'] as const;
type DublinCoreField = typeof dublinCoreFields[number];

function childElements(parent: Element) {
  return Array.from(parent.childNodes).filter((node): node is Element => node.nodeType === 1);
}

export function parseOpf(xml: string) {
  const document = new DOMParser({ onError: onErrorStopParsing }).parseFromString(xml, 'application/xml');
  if (document.doctype) throw new Error('OPF documents containing a DOCTYPE are unsupported');
  const root = document.documentElement;
  if (root?.namespaceURI !== opfNamespace || root.localName !== 'package') throw new Error('Expected an OPF package document');
  const sections = childElements(root).filter((element) => element.namespaceURI === opfNamespace && element.localName === 'metadata');
  const [metadata] = sections;
  if (sections.length !== 1 || !metadata) throw new Error('Expected a single OPF metadata section');

  const fields: Partial<Record<DublinCoreField, string[]>> = {};
  const identifierTypes = new Map<string, { value: string; scheme?: string }>();
  const identifiers: { id?: string; scheme?: string; value: string }[] = [];
  const series: { name?: string; index?: string } = {};
  const packageIdentifier = root.getAttribute('unique-identifier');
  for (const element of childElements(metadata)) {
    const value = element.textContent?.trim();
    if (element.namespaceURI === dublinCore && value) {
      const field = dublinCoreFields.find((candidate) => candidate === element.localName);
      if (field) (fields[field] ??= []).push(value);
      if (element.localName === 'identifier') identifiers.push({
        id: element.getAttribute('id') ?? undefined,
        scheme: element.getAttributeNS(opfNamespace, 'scheme') ?? element.getAttribute('scheme') ?? undefined,
        value,
      });
    } else if (element.namespaceURI === opfNamespace && element.localName === 'meta') {
      const refines = element.getAttribute('refines');
      if (value && refines?.startsWith('#') && element.getAttribute('property') === 'identifier-type') {
        identifierTypes.set(refines.slice(1), { value, scheme: element.getAttribute('scheme') ?? undefined });
      }
      const name = element.getAttribute('name');
      const content = element.getAttribute('content');
      if (content !== null && name === 'calibre:series') series.name = content;
      if (content !== null && name === 'calibre:series_index') series.index = content;
    }
  }
  return {
    version: root.getAttribute('version') ?? undefined, fields,
    identifiers: identifiers.map((entry) => ({
      ...entry, primary: entry.id !== undefined && entry.id === packageIdentifier,
      type: entry.id ? identifierTypes.get(entry.id) : undefined,
    })),
    calibreSeries: Object.keys(series).length ? series : undefined,
  };
}

export async function inspectOpf(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const details = await file.stat();
    if (!details.isFile() || details.size > maxOpfBytes) throw new Error('Expected a regular OPF file of at most 2 MiB');
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of file.createReadStream({ autoClose: false })) {
      bytes += chunk.length;
      if (bytes > maxOpfBytes) throw new Error('OPF file exceeds 2 MiB');
      chunks.push(chunk);
    }
    const buffer = Buffer.concat(chunks);
    const charset = buffer[0] === 255 && buffer[1] === 254 ? 'utf-16le'
      : buffer[0] === 254 && buffer[1] === 255 ? 'utf-16be' : 'utf-8';
    return parseOpf(new TextDecoder(charset, { fatal: true }).decode(buffer));
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'OPF inspection failed';
    throw new Error(`${path}: ${detail}`);
  } finally {
    await file.close();
  }
}
