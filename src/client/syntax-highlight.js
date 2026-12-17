// (TPT9605) Syntax highlighting for the file preview's numbered source (preview-renderers.js):
// highlight.js core with the grammars a project usually holds, the grammar picked by file name.
// The grammars register on the first highlight, so the board pays nothing until a source preview
// opens. The markup is highlight.js's: the text HTML-escaped inside <span class="hljs-…">
// elements, coloured by the --c-code-* tokens in styles.css.
import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import c from 'highlight.js/lib/languages/c';
import cmake from 'highlight.js/lib/languages/cmake';
import cpp from 'highlight.js/lib/languages/cpp';
import csharp from 'highlight.js/lib/languages/csharp';
import css from 'highlight.js/lib/languages/css';
import dart from 'highlight.js/lib/languages/dart';
import diff from 'highlight.js/lib/languages/diff';
import dockerfile from 'highlight.js/lib/languages/dockerfile';
import dos from 'highlight.js/lib/languages/dos';
import elixir from 'highlight.js/lib/languages/elixir';
import go from 'highlight.js/lib/languages/go';
import graphql from 'highlight.js/lib/languages/graphql';
import groovy from 'highlight.js/lib/languages/groovy';
import ini from 'highlight.js/lib/languages/ini';
import java from 'highlight.js/lib/languages/java';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import kotlin from 'highlight.js/lib/languages/kotlin';
import less from 'highlight.js/lib/languages/less';
import lua from 'highlight.js/lib/languages/lua';
import makefile from 'highlight.js/lib/languages/makefile';
import markdown from 'highlight.js/lib/languages/markdown';
import objectivec from 'highlight.js/lib/languages/objectivec';
import perl from 'highlight.js/lib/languages/perl';
import php from 'highlight.js/lib/languages/php';
import phpTemplate from 'highlight.js/lib/languages/php-template';
import powershell from 'highlight.js/lib/languages/powershell';
import protobuf from 'highlight.js/lib/languages/protobuf';
import python from 'highlight.js/lib/languages/python';
import r from 'highlight.js/lib/languages/r';
import ruby from 'highlight.js/lib/languages/ruby';
import rust from 'highlight.js/lib/languages/rust';
import scala from 'highlight.js/lib/languages/scala';
import scss from 'highlight.js/lib/languages/scss';
import sql from 'highlight.js/lib/languages/sql';
import swift from 'highlight.js/lib/languages/swift';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';

// (TPT9672) highlight.js's `php-template` (HTML with `<?php … ?>` regions) with a complete list of
// what may hide a `?>` inside a region. The grammar finds the end of a region by skipping what can
// hold a `?>` that does not end it, keeps the skipped text, and hands the whole region to `php` to
// colour. A skip that opens and never closes swallows the rest of the file, the region is never
// handed over, and the file comes back as plain text. The bundled list had only `/* */` and quoted
// strings without escapes, so one apostrophe in a `// can't` or `# it's` comment, a `'it\'s'` or a
// heredoc line did that. This list is what PHP itself skips; a new construct that can hold an
// unpaired quote or a `?>` needs its rule here.
function phpTemplateGrammar(hljs) {
  const grammar = phpTemplate(hljs);
  const region = grammar.contains?.find(mode => mode.subLanguage === 'php');
  if (!region) return grammar;
  // A backslash takes the next character with it, so `'it\'s'` and "say \"hi\"" are one string each.
  const escape = { begin: /\\[\s\S]/, skip: true };
  region.contains = [
    { begin: /\/\*/, end: /\*\//, skip: true },
    // To the end of the line or up to a `?>` on it: PHP ends a line comment, and the block, there.
    // `#[` opens a PHP 8 attribute, which is code.
    { begin: /\/\/|#(?!\[)/, end: /(?=\?>)|$/, skip: true },
    { begin: /'/, end: /'/, skip: true, contains: [escape] },
    { begin: /"/, end: /"/, skip: true, contains: [escape] },
    // <<<ID, <<<"ID" and <<<'ID' up to the line that starts with ID.
    hljs.END_SAME_AS_BEGIN({ begin: /<<<[ \t]*["']?(\w+)["']?\r?\n/, end: /^[ \t]*(\w+)\b/, skip: true }),
  ];
  return grammar;
}

const GRAMMARS = {
  bash, c, cmake, cpp, csharp, css, dart, diff, dockerfile, dos, elixir, go, graphql, groovy, ini,
  java, javascript, json, kotlin, less, lua, makefile, markdown, objectivec, perl, php,
  'php-template': phpTemplateGrammar, powershell, protobuf, python, r, ruby, rust, scala, scss, sql, swift,
  typescript, xml, yaml,
};

// Lower-case file extension → grammar. `.php` takes the template grammar: it reads a plain PHP
// file the way `php` does and also colours the HTML of a page that mixes the two.
export const EXTENSION_LANGUAGES = new Map(Object.entries({
  bash: ['sh', 'bash', 'zsh', 'ksh', 'command'],
  c: ['c', 'h'],
  cmake: ['cmake'],
  cpp: ['cc', 'cpp', 'cxx', 'c++', 'hpp', 'hh', 'hxx', 'h++', 'ino'],
  csharp: ['cs', 'csx'],
  css: ['css'],
  dart: ['dart'],
  diff: ['diff', 'patch'],
  dockerfile: ['dockerfile', 'containerfile'],
  dos: ['bat', 'cmd'],
  elixir: ['ex', 'exs'],
  go: ['go'],
  graphql: ['graphql', 'graphqls', 'gql'],
  groovy: ['groovy', 'gradle', 'gvy'],
  ini: ['ini', 'cfg', 'conf', 'toml', 'properties', 'editorconfig', 'gitconfig'],
  java: ['java'],
  javascript: ['js', 'mjs', 'cjs', 'jsx'],
  json: ['json', 'jsonc', 'json5', 'webmanifest'],
  kotlin: ['kt', 'kts'],
  less: ['less'],
  lua: ['lua'],
  makefile: ['mk', 'mak', 'make'],
  markdown: ['md', 'markdown', 'mdown', 'mkd', 'mkdn', 'mdx'],
  objectivec: ['m', 'mm'],
  perl: ['pl', 'pm'],
  'php-template': ['php', 'phtml', 'php3', 'php4', 'php5', 'php7', 'phps'],
  powershell: ['ps1', 'psm1', 'psd1'],
  protobuf: ['proto'],
  python: ['py', 'pyw', 'pyi'],
  r: ['r'],
  ruby: ['rb', 'rake', 'gemspec', 'podspec', 'ru'],
  rust: ['rs'],
  scala: ['scala', 'sc', 'sbt'],
  scss: ['scss'],
  sql: ['sql'],
  swift: ['swift'],
  typescript: ['ts', 'tsx', 'mts', 'cts'],
  xml: [
    'xml', 'html', 'htm', 'xhtml', 'svg', 'xsd', 'xsl', 'xslt', 'plist', 'storyboard', 'xib',
    'csproj', 'fsproj', 'vbproj', 'resx', 'rss', 'atom', 'vue', 'svelte',
  ],
  yaml: ['yml', 'yaml'],
}).flatMap(([language, extensions]) => extensions.map(extension => [extension, language])));

// Lower-case whole file names that carry no telling extension.
export const FILE_NAME_LANGUAGES = new Map(Object.entries({
  dockerfile: 'dockerfile', containerfile: 'dockerfile',
  makefile: 'makefile', gnumakefile: 'makefile',
  'cmakelists.txt': 'cmake',
  gemfile: 'ruby', rakefile: 'ruby', podfile: 'ruby', brewfile: 'ruby', vagrantfile: 'ruby',
  fastfile: 'ruby', guardfile: 'ruby',
  '.bashrc': 'bash', '.bash_profile': 'bash', '.zshrc': 'bash', '.zprofile': 'bash', '.profile': 'bash',
}));

// Text past this many characters stays plain. It is the preview's own 1 MiB text limit
// (file-preview.js): colouring that much takes about 0.3 s, and a longer download is not read
// for colour.
export const HIGHLIGHT_LIMIT = 1024 * 1024;

/** The grammar for a file path or name (`Dockerfile.dev`, `src/app.ts`), or null: plain text. */
export function languageForPath(path) {
  if (typeof path !== 'string') return null;
  const name = path.split(/[\\/]/).pop().toLowerCase();
  if (!name) return null;
  if (FILE_NAME_LANGUAGES.has(name)) return FILE_NAME_LANGUAGES.get(name);
  if (/^(?:docker|container)file\./.test(name)) return 'dockerfile';
  const dot = name.lastIndexOf('.');
  return dot < 0 ? null : EXTENSION_LANGUAGES.get(name.slice(dot + 1)) || null;
}

let registered = false;

function registerGrammars() {
  if (registered) return;
  registered = true;
  for (const [name, grammar] of Object.entries(GRAMMARS)) hljs.registerLanguage(name, grammar);
}

/**
 * highlight.js markup for `text` in `language`: the text HTML-escaped inside classed spans. Null
 * when there is nothing to colour (no or an unknown language, an empty or too long text) or the
 * grammar fails; the caller then shows the text plain.
 */
export function highlightSource(text, language) {
  if (typeof text !== 'string' || !text || text.length > HIGHLIGHT_LIMIT) return null;
  if (!Object.hasOwn(GRAMMARS, language)) return null;
  registerGrammars();
  try {
    return hljs.highlight(text, { language, ignoreIllegals: true }).value;
  } catch (err) {
    console.warn('[file-preview] highlight failed:', language, err?.message || err);
    return null;
  }
}
