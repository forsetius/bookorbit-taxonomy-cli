import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { parseOpf } from '../src/opf.ts';

test('OPF inspection preserves Dublin Core and distinguishes identifiers and Calibre series', () => {
  const result = parseOpf(`<?xml version="1.0"?>
    <package xmlns="http://www.idpf.org/2007/opf" xmlns:opf="http://www.idpf.org/2007/opf"
      xmlns:b="http://purl.org/dc/elements/1.1/" unique-identifier="ebook" version="3.0">
      <metadata>
        <b:title>A &amp; B</b:title><b:creator>Ada Example</b:creator><b:creator>Jan Example</b:creator>
        <b:description><![CDATA[Some <text>]]></b:description>
        <b:identifier id="ebook" opf:scheme="ISBN">9780000000002</b:identifier>
        <b:identifier id="print">0306406152</b:identifier>
        <meta refines="#print" property="identifier-type" scheme="onix:codelist5">02</meta>
        <meta name="calibre:series" content="Example Series"/>
        <meta name="calibre:series_index" content="1.5"/>
      </metadata>
      <manifest><item id="unused" href="external-resource.xhtml"/></manifest>
    </package>`);
  assert.equal(result.version, '3.0');
  assert.deepEqual(result.fields, {
    title: ['A & B'], creator: ['Ada Example', 'Jan Example'], description: ['Some <text>'],
  });
  assert.deepEqual(result.identifiers.map(({ primary, scheme, type }) => ({ primary, scheme, type })), [
    { primary: true, scheme: 'ISBN', type: undefined },
    { primary: false, scheme: undefined, type: { value: '02', scheme: 'onix:codelist5' } },
  ]);
  assert.deepEqual(result.calibreSeries, { name: 'Example Series', index: '1.5' });
});

test('OPF inspection rejects malformed XML and refuses a document type declaration', () => {
  const packageTag = '<package xmlns="http://www.idpf.org/2007/opf">';
  assert.throws(() => parseOpf(packageTag + '<metadata></package>'), /mismatch|invalid|unexpected/i);
  assert.throws(() => parseOpf('<!DOCTYPE package SYSTEM "local.dtd">' + packageTag + '<metadata/></package>'), /DOCTYPE/);
});
