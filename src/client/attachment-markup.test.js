// attachment-markup.test.js — the attachment readers of attachment-markup.js on ordinary text,
// and on text built to stall them. findAttachmentLinks() finds the links the pattern
// /(!?)\[((?:\\.|[^\]\\\n])*)\]\(\s*<?([^()\s<>]+)>?(?:\s+"[^"\n]*")?\s*\)/g found,
// findPendingImageRefs() the blob: images of /!\[[^\]\n]*\]\((blob:[^)\s]+)\)/g (with emptyUrl,
// /!\[[^\]\n]*\]\(blob:[^)\s]*\)/g), and tidyImageBlocks() takes what
// /[ \t]*(?:<br>[ \t\n]*)?(<span class="md-image"><img [^>]*><\/span>)(?:[ \t\n]*<br>)?[ \t]*/g took.

import assert from 'node:assert/strict';
import { test } from 'node:test';

const { findAttachmentLinks, findPendingImageRefs, tidyImageBlocks } = await import('./attachment-markup.js');

const elapsedSince = started => Number(process.hrtime.bigint() - started) / 1e6;

test('findAttachmentLinks: links and images with an optional <target> and "title"', () => {
  const cases = [
    ['x [a\\]b](<u> "t") y', [{ index: 2, end: 17, image: false, label: 'a\\]b', url: 'u' }]],
    ['![i](u)', [{ index: 0, end: 7, image: true, label: 'i', url: 'u' }]],
    ['[a]( u )', [{ index: 0, end: 8, image: false, label: 'a', url: 'u' }]],
    ['[a](u "unterminated', []],
    ['[a\nb](u)', []],
    ['[a](u v)', []],
    ['[a](<u>)[b](v "x\ny")', [{ index: 0, end: 8, image: false, label: 'a', url: 'u' }]],
  ];
  for (const [text, links] of cases) assert.deepEqual(findAttachmentLinks(text), links, JSON.stringify(text));
});

test('findPendingImageRefs: blob: images still uploading, and the empty blob: target on request', () => {
  const text = '![p](blob:abc) ![q](blob:) ![r](https://x) ![s\n](blob:t)';
  assert.deepEqual(findPendingImageRefs(text), [{ index: 0, end: 14, url: 'blob:abc' }]);
  assert.deepEqual(findPendingImageRefs(text, { emptyUrl: true }), [
    { index: 0, end: 14, url: 'blob:abc' },
    { index: 15, end: 26, url: 'blob:' },
  ]);
});

test('tidyImageBlocks: the blanks and one line break on each side of an image block go', () => {
  const block = image => `<span class="md-image"><img src="${image}"></span>`;
  assert.equal(tidyImageBlocks(`a <br> ${block('a')} <br> b`), `a${block('a')}b`);
  assert.equal(tidyImageBlocks(`x\t${block('b')}\ty`), `x${block('b')}y`);
  assert.equal(tidyImageBlocks(`${block('c')}<br><br>z`), `${block('c')}<br>z`);
});

test('a text built to stall an attachment reader is read in linear time', () => {
  // The patterns these readers replaced read the rest of the text again from every "[" or "![",
  // or from every blank of a run: about two minutes on each of these, on every render of a
  // description, comment or chat message. The readers take a few milliseconds. The budget sits
  // far from both.
  const pending = `${'!['.repeat(350000)}](blob:x`;
  const blanks = `${' '.repeat(600000)}x`;
  const started = process.hrtime.bigint();
  assert.deepEqual(findAttachmentLinks('['.repeat(450000)), []);
  assert.deepEqual(findPendingImageRefs(pending), []);
  assert.deepEqual(findPendingImageRefs(pending, { emptyUrl: true }), []);
  assert.equal(tidyImageBlocks(blanks), blanks);
  const elapsed = elapsedSince(started);
  assert.ok(elapsed < 3000, `reading the texts took ${elapsed.toFixed(0)} ms`);
});
