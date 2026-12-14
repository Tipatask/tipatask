'use strict';

// markdown-refs.test.js — findMarkdownRefs() finds what the image and link patterns
// /!\[([^\]]*)\]\(([^)\s]+)\)/g and /(?<!!)\[([^\]]*)\]\(([^)\s]+)\)/g found, and
// replaceMarkdownRefs() keeps the text around the references it replaces. The time a hostile
// prompt takes is covered where the references are read: image-attach.test.js and
// file-attach.test.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { findMarkdownRefs, replaceMarkdownRefs } = require('./markdown-refs');

test('findMarkdownRefs: the images and links the patterns found, in text order', () => {
  const cases = [
    [
      'See ![shot](/api/projects/1/images/2) and [doc](/api/projects/1/files/3).',
      [{ full: '![shot](/api/projects/1/images/2)', alt: 'shot', url: '/api/projects/1/images/2', start: 4, end: 37 }],
      [{ full: '[doc](/api/projects/1/files/3)', alt: 'doc', url: '/api/projects/1/files/3', start: 42, end: 72 }],
    ],
    ['[a](b c)', [], []],
    ['[[x](u)](v)', [], [{ full: '[[x](u)', alt: '[x', url: 'u', start: 0, end: 7 }]],
    [
      '![a](u)[b](v)',
      [{ full: '![a](u)', alt: 'a', url: 'u', start: 0, end: 7 }],
      [{ full: '[b](v)', alt: 'b', url: 'v', start: 7, end: 13 }],
    ],
    ['![a](u](v))', [{ full: '![a](u](v)', alt: 'a', url: 'u](v', start: 0, end: 10 }], []],
    ['', [], []],
  ];
  for (const [text, images, links] of cases) {
    assert.deepEqual(findMarkdownRefs(text, { image: true }), images, `images in ${JSON.stringify(text)}`);
    assert.deepEqual(findMarkdownRefs(text, { image: false }), links, `links in ${JSON.stringify(text)}`);
  }
});

test('replaceMarkdownRefs: replaces each reference and keeps the text around it', () => {
  const text = 'A ![x](u) b ![y](v) c';
  const refs = findMarkdownRefs(text, { image: true });
  assert.equal(replaceMarkdownRefs(text, refs, ref => `<${ref.url}>`), 'A <u> b <v> c');
  assert.equal(replaceMarkdownRefs('none', [], () => 'x'), 'none');
});
