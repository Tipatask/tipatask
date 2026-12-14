// (TPT9605) The file preview's grammar choice and highlight.js markup (syntax-highlight.js).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import hljs from 'highlight.js/lib/core';
import {
  EXTENSION_LANGUAGES, FILE_NAME_LANGUAGES, HIGHLIGHT_LIMIT, highlightSource, languageForPath,
} from './syntax-highlight.js';

test('grammars register on the first highlight, not when the module loads', () => {
  assert.deepEqual(hljs.listLanguages(), []);
  assert.equal(highlightSource('', 'javascript'), null, 'an empty text has nothing to colour');
  assert.deepEqual(hljs.listLanguages(), []);
  assert.match(highlightSource('const a = 1;', 'javascript'), /<span class="hljs-keyword">const<\/span>/);
  assert.ok(hljs.listLanguages().includes('php-template'));
});

test('the grammar comes from the file name, whatever its case or folder; anything else is plain', () => {
  const cases = {
    'app/Http/Kernel.php': 'php-template',
    'resources/views/welcome.blade.php': 'php-template',
    'src/client/task-chat.js': 'javascript',
    'scripts/run-tests.CJS': 'javascript',
    'src/App.tsx': 'typescript',
    'src/client/styles.css': 'css',
    'package.json': 'json',
    'tsconfig.jsonc': 'json',
    'README.md': 'markdown',
    'ai\\architecture\\GENERAL.md': 'markdown',
    'deploy/ecosystem.config.yml': 'yaml',
    'ios/Tipatask/WorkspaceViewController.swift': 'swift',
    'templates/index.html': 'xml',
    'Cargo.toml': 'ini',
    'db/schema.sql': 'sql',
    'main.go': 'go',
    'Dockerfile': 'dockerfile',
    'docker/Dockerfile.prod': 'dockerfile',
    'Makefile': 'makefile',
    'CMakeLists.txt': 'cmake',
    'Gemfile': 'ruby',
    '.zshrc': 'bash',
    'fix.patch': 'diff',
    'build.ps1': 'powershell',
  };
  for (const [path, language] of Object.entries(cases)) assert.equal(languageForPath(path), language, path);
  for (const path of ['LICENSE', 'notes.txt', 'server.log', 'data.csv', '.gitignore', 'archive.tar.gz', 'dir/', '', null, undefined, 42]) {
    assert.equal(languageForPath(path), null, String(path));
  }
});

test('every extension and file name names a bundled grammar', () => {
  const languages = new Set([...EXTENSION_LANGUAGES.values(), ...FILE_NAME_LANGUAGES.values()]);
  for (const [extension, language] of EXTENSION_LANGUAGES) {
    assert.equal(extension, extension.toLowerCase(), `${extension} must be lower case`);
    assert.equal(languageForPath('file.' + extension.toUpperCase()), language, extension);
  }
  for (const [name, language] of FILE_NAME_LANGUAGES) {
    assert.equal(name, name.toLowerCase(), `${name} must be lower case`);
    assert.equal(languageForPath('dir/' + name), language, name);
  }
  for (const language of languages) {
    assert.equal(typeof highlightSource('x = 1\n', language), 'string', `${language} is not bundled`);
    assert.ok(hljs.getLanguage(language), `${language} is not registered`);
  }
});

test('markup is the escaped text in classed spans; no language, an unknown one or a long text stay plain', () => {
  const page = '<img src=x onerror="alert(1)">\n<script>alert(2)</script>\n';
  const html = highlightSource(page, 'xml');
  assert.doesNotMatch(html, /<(?!\/?span\b)/, 'only span tags');
  assert.equal(html.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'").replace(/&amp;/g, '&'), page);
  assert.equal(highlightSource('const a = 1;', null), null);
  assert.equal(highlightSource('const a = 1;', 'plaintext'), null);
  assert.equal(highlightSource('const a = 1;', 'toString'), null);
  assert.equal(highlightSource(42, 'javascript'), null);
  const atLimit = 'const a = 1;\n// ' + 'x'.repeat(HIGHLIGHT_LIMIT - 17) + '\n';
  assert.equal(atLimit.length, HIGHLIGHT_LIMIT);
  assert.match(highlightSource(atLimit, 'javascript'), /^<span class="hljs-keyword">const<\/span>/);
  assert.equal(highlightSource(atLimit + ' ', 'javascript'), null);
});
