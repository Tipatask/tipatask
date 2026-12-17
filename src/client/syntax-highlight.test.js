// (TPT9605) The file preview's grammar choice and highlight.js markup (syntax-highlight.js).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import hljs from 'highlight.js/lib/core';
import { JSDOM } from 'jsdom';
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

// (TPT9672) PHP files. The `php-template` grammar finds the end of a `<?php … ?>` region by skipping
// what may hold a `?>` that does not end it, then colours the whole region as PHP. A skip that opens
// and never closes leaves the whole file plain, so each case below holds a quote or a `?>` that
// is not what it looks like.
const { document } = new JSDOM('').window;

// The markup as the preview renderer takes it (preview-renderers.js highlightedSource()): nothing
// but `<span class>` elements, around exactly the source text.
function accepted(source, language = 'php-template') {
  const html = highlightSource(source, language);
  assert.equal(typeof html, 'string', 'highlight.js returned markup');
  const template = document.createElement('template');
  template.innerHTML = html;
  for (const el of template.content.querySelectorAll('*')) {
    assert.ok(el.tagName === 'SPAN' && el.attributes.length === 1 && el.hasAttribute('class'), `only <span class>: ${el.outerHTML.slice(0, 60)}`);
  }
  assert.equal(template.content.textContent, source, 'the markup holds exactly the source text');
  return template.content;
}

// Every coloured token as [class, text]; `textsOf()` keeps one class.
const tokens = fragment => [...fragment.querySelectorAll('[class^="hljs-"]')].map(el => [el.className, el.textContent]);
const textsOf = (fragment, className) => tokens(fragment).filter(([name]) => name === className).map(([, text]) => text);

test('a PHP line comment may hold an apostrophe: the file is coloured whole and its text is unchanged', () => {
  const sources = [
    "<?php\n// a bot can't dodge\n$x = 1;\n",
    "<?php\n# it's here\n$x = 1;\n",
    "<?php\n$x = 1; // don't stop\n$y = 2;\n",
    "<?php\n$x = 1; # it's\n$y = 2;\n",
    "<?php\n//can't\n#it's\n$x = 1;\n",
    "<?php\n$x = 1;\n// the last line has no newline: can't",
  ];
  for (const source of sources) {
    const doc = accepted(source);
    // A file of PHP only colours the way the `php` grammar colours it.
    assert.deepEqual(tokens(doc), tokens(accepted(source, 'php')), JSON.stringify(source));
    assert.ok(textsOf(doc, 'hljs-comment').length > 0, `${JSON.stringify(source)} has a comment`);
    assert.ok(textsOf(doc, 'hljs-variable').includes('$x'), `${JSON.stringify(source)} colours the code after the comment`);
    // An apostrophe changes no colour: the text with an x for it is coloured the same.
    assert.equal(highlightSource(source, 'php-template').replaceAll('&#x27;', 'x'), highlightSource(source.replaceAll("'", 'x'), 'php-template'));
  }
  // A comment ends before a carriage return as well, so a CRLF file colours as the same file with LF.
  const crlf = "<?php\r\n// can't\r\n$x = 1;\r\n?>\r\n<p>t</p>\r\n";
  const tokensOf = html => tokens(Object.assign(document.createElement('template'), { innerHTML: html }).content);
  assert.deepEqual(tokensOf(highlightSource(crlf, 'php-template')), tokensOf(highlightSource(crlf.replaceAll('\r\n', '\n'), 'php-template')));
  assert.deepEqual(textsOf(accepted(crlf.replaceAll('\r\n', '\n')), 'hljs-name'), ['p', 'p']);
});

test('a ?> inside a PHP line comment ends the comment and the PHP block, as it does in PHP', () => {
  for (const source of [
    "<?php // it's done ?>\n<p>after</p>\n",
    "<?php # it's done ?><p>after</p>\n",
    "<?php\n$a = 1; // it's done ?>\n<p>after</p>\n",
  ]) {
    const doc = accepted(source);
    assert.deepEqual(textsOf(doc, 'hljs-name'), ['p', 'p'], `${JSON.stringify(source)}: the HTML after the comment is HTML`);
    assert.ok(textsOf(doc, 'hljs-comment')[0].includes("it's done"), JSON.stringify(source));
  }
  const again = accepted("<?php // x ?><b>it's</b><?php $y = 1; // can't\n?>\n");
  assert.deepEqual(textsOf(again, 'hljs-name'), ['b', 'b']);
  assert.deepEqual(textsOf(again, 'hljs-variable'), ['$y']);
  // A block comment keeps a ?> inside it: the block goes on to its own ?>.
  const block = accepted("<?php /* it's ?> still PHP */ $x = 1; ?>\n<b>t</b>\n");
  assert.deepEqual(textsOf(block, 'hljs-variable'), ['$x']);
  assert.deepEqual(textsOf(block, 'hljs-name'), ['b', 'b']);
});

test('a quoted PHP string holding //, # or ?> is one string, and the block ends at its real ?>', () => {
  const doc = accepted("<?php\n$a = 'http://x.test/#top ?> not the end'; // it's fine\n$b = \"# not a comment ?>\";\n$c = 3;\n?>\n<i>end</i>\n");
  assert.deepEqual(textsOf(doc, 'hljs-string'), ["'http://x.test/#top ?> not the end'", '"# not a comment ?>"']);
  assert.deepEqual(textsOf(doc, 'hljs-variable'), ['$a', '$b', '$c']);
  assert.deepEqual(textsOf(doc, 'hljs-comment'), ["// it's fine"]);
  assert.deepEqual(textsOf(doc, 'hljs-name'), ['i', 'i']);
});

test('a backslash escapes the next character of a PHP string, so an escaped quote does not end it', () => {
  // 'it\'s', "say \"hi ?> there", 'C:\\' (the backslash is escaped, the quote ends the string), 'it'.
  const doc = accepted("<?php\n$a = 'it\\'s';\n$b = \"say \\\"hi ?> there\";\n$d = 'C:\\\\';\n$e = 'it';\n$c = 1;\n?>\n<u>x</u>\n");
  assert.deepEqual(textsOf(doc, 'hljs-string'), ["'it\\'s'", '"say \\"hi ?> there"', "'C:\\\\'", "'it'"]);
  assert.deepEqual(textsOf(doc, 'hljs-variable'), ['$a', '$b', '$d', '$e', '$c']);
  assert.deepEqual(textsOf(doc, 'hljs-name'), ['u', 'u']);
});

test('a heredoc or nowdoc body may hold quotes, comment marks and ?> up to its closing identifier', () => {
  const doc = accepted(
    "<?php\n$a = <<<EOT\nIt's a \"quote\" ?> // # /*\nEOTX it's still the body\nEOT;\n$b = <<<'RAW'\n  don't ?>\n  RAW;\n$c = 1;\n?>\n<s>x</s>\n",
  );
  assert.deepEqual(textsOf(doc, 'hljs-variable'), ['$a', '$b', '$c']);
  assert.deepEqual(textsOf(doc, 'hljs-name'), ['s', 's']);
});

test('#[ opens a PHP 8 attribute, which is code, not a line comment', () => {
  const doc = accepted("<?php\n#[Route('/a?>b')]\nclass A {}\n?>\n<em>x</em>\n");
  assert.ok(textsOf(doc, 'hljs-keyword').includes('class'));
  assert.deepEqual(textsOf(doc, 'hljs-name'), ['em', 'em']);
});

test('a page that mixes HTML and PHP is coloured in both, whatever its PHP comments hold', () => {
  const doc = accepted([
    '<!doctype html>',
    '<html lang="en">',
    '<head><title><?= $title ?></title></head>',
    '<body>',
    "<?php foreach ($items as $item): // it's the loop ?>",
    '  <li class="item"><?= e($item->name) ?></li>',
    "<?php endforeach; # that's all ?>",
    "<?php /* it's done */ ?>",
    '</body>',
    '</html>',
    '',
  ].join('\n'));
  const names = textsOf(doc, 'hljs-name');
  for (const tag of ['html', 'head', 'title', 'body', 'li']) assert.ok(names.includes(tag), `<${tag}> is coloured`);
  assert.deepEqual(textsOf(doc, 'hljs-keyword').filter(word => word.endsWith('foreach')), ['foreach', 'endforeach']);
  assert.deepEqual(textsOf(doc, 'hljs-variable'), ['$title', '$items', '$item', '$item']);
  const comments = textsOf(doc, 'hljs-comment');
  assert.equal(comments.length, 3);
  assert.ok(comments[0].includes("it's the loop") && comments[1].includes("that's all") && comments[2] === "/* it's done */");
});

test('a PHP file that ends inside a string, a comment or a heredoc still comes back as its exact text', () => {
  for (const source of [
    "<?php\n$a = 'never closed;\n$b = 2;\n",
    '<?php\n$a = "never closed \\',
    '<?php\n$a = <<<EOT\nno closing identifier\n',
    '<?php\n/* no end\n',
    '<?php\n// no newline',
    '<?php\n#',
    '<?php <<<',
  ]) accepted(source);
});
