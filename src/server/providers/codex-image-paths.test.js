'use strict';

// codex-image-paths.test.js — extractLocalImagePaths(), which finds the @path.png image
// mentions a Codex turn attaches with --image. Requiring codex-session.js resolves app-data
// paths, so TIPATASK_USER_DATA points at a scratch directory first.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-codex-image-paths-'));
const previousUserData = process.env.TIPATASK_USER_DATA;
process.env.TIPATASK_USER_DATA = userData;
const { extractLocalImagePaths } = require('./codex-session');

after(() => {
  if (previousUserData === undefined) delete process.env.TIPATASK_USER_DATA;
  else process.env.TIPATASK_USER_DATA = previousUserData;
  fs.rmSync(userData, { recursive: true, force: true });
});

test('extractLocalImagePaths: the @mentions that end in an image extension, once each', () => {
  assert.deepEqual(extractLocalImagePaths('@a.png and @b.JPG, @c.txt @d.svgz @e.jpeg @a.png'), ['a.png', 'b.JPG', 'd.svg', 'e.jpeg']);
  assert.deepEqual(extractLocalImagePaths('@a.png@b.gif tail'), ['a.png@b.gif']);
  assert.deepEqual(extractLocalImagePaths('mail me@x.y.png!'), ['x.y.png']);
  assert.deepEqual(extractLocalImagePaths('@.png @/tmp/shot.WebP'), ['/tmp/shot.WebP']);
  assert.deepEqual(extractLocalImagePaths('@1.png @2.png @3.png', 2), ['1.png', '2.png']);
  assert.deepEqual(extractLocalImagePaths(''), []);
});

test('extractLocalImagePaths: a prompt built to stall the mention search is read in linear time', () => {
  // The pattern this search replaced read the rest of a run of non-blank characters again from
  // every "@" in it: about two and a half minutes on this prompt. The search takes a few
  // milliseconds. The budget sits far from both.
  const started = process.hrtime.bigint();
  assert.deepEqual(extractLocalImagePaths('@'.repeat(600000)), []);
  const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
  assert.ok(elapsed < 3000, `reading the prompt took ${elapsed.toFixed(0)} ms`);
});
