// (TPT9552) Source guard for the status-name escaping rule: a project's status names are free
// text a project admin stores, so markup the client builds never writes one, or its statusLabel(),
// without an escaper around it. Lexes every client module (and template.html's inline scripts) just
// far enough to find template literals, then checks the interpolations of each literal that builds
// markup. status-name-markup.test.js renders the surfaces themselves; this catches the next sink.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CLIENT = fileURLToPath(new URL('.', import.meta.url));
const ESCAPERS = new Set(['escapeAttr', 'escapeHtml', 'esc', 'escapeHtmlEntities']);
const REGEX_AFTER_WORD = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);
// HTTP responses carry a numeric `.status`, never a task's.
const HTTP_RECEIVERS = new Set(['res', 'resp', 'response', 'apiResp', 'r', 'saveRes', 'xhr', 'err', 'error']);

function skipQuoted(src, i) {
  const quote = src[i];
  for (let j = i + 1; j < src.length; j++) {
    if (src[j] === '\\') j++;
    else if (src[j] === quote || src[j] === '\n') return j + 1;
  }
  return src.length;
}

function skipRegex(src, i) {
  let inClass = false;
  for (let j = i + 1; j < src.length; j++) {
    const ch = src[j];
    if (ch === '\\') j++;
    else if (ch === '\n') return i + 1; // not a regular expression after all
    else if (ch === '[') inClass = true;
    else if (ch === ']') inClass = false;
    else if (ch === '/' && !inClass) {
      j++;
      while (j < src.length && /[a-z]/i.test(src[j])) j++;
      return j;
    }
  }
  return src.length;
}

// Every template literal in `src`: { start, end, quasis: [text…], exprs: [{ start, end, nested }] },
// where an interpolation's `nested` lists the template literals written inside it. Throws when the
// source does not end where it started (an unterminated literal or unbalanced braces), so a lexing
// mistake fails the test instead of silently skipping code.
export function templateLiterals(src) {
  const literals = [];
  const stack = [{ kind: 'code', depth: 0, interp: null }];
  let prev = { kind: 'start', value: '' };
  let i = 0;
  while (i < src.length) {
    const top = stack[stack.length - 1];
    const ch = src[i];
    if (top.kind === 'template') {
      if (ch === '\\') { i += 2; continue; }
      if (ch === '`') {
        top.literal.quasis.push(src.slice(top.textStart, i));
        top.literal.end = i + 1;
        stack.pop();
        prev = { kind: 'operand', value: '`' };
        i++;
        continue;
      }
      if (ch === '$' && src[i + 1] === '{') {
        top.literal.quasis.push(src.slice(top.textStart, i));
        stack.push({ kind: 'code', depth: 0, interp: { start: i + 2, end: -1, literal: top.literal, nested: [] } });
        prev = { kind: 'punct', value: '{' };
        i += 2;
        continue;
      }
      i++;
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') { const nl = src.indexOf('\n', i); i = nl < 0 ? src.length : nl; continue; }
    if (ch === '/' && src[i + 1] === '*') { const close = src.indexOf('*/', i + 2); i = close < 0 ? src.length : close + 2; continue; }
    if (ch === '\'' || ch === '"') { i = skipQuoted(src, i); prev = { kind: 'operand', value: ch }; continue; }
    if (ch === '`') {
      const literal = { start: i, end: -1, quasis: [], exprs: [] };
      literals.push(literal);
      for (const frame of stack) if (frame.interp) frame.interp.nested.push(literal);
      stack.push({ kind: 'template', literal, textStart: i + 1 });
      i++;
      continue;
    }
    if (ch === '/') {
      const regex = prev.kind === 'start' || (prev.kind === 'punct' && !')]'.includes(prev.value))
        || (prev.kind === 'word' && REGEX_AFTER_WORD.has(prev.value));
      if (regex) { i = skipRegex(src, i); prev = { kind: 'operand', value: '/' }; continue; }
      prev = { kind: 'punct', value: '/' };
      i++;
      continue;
    }
    if (ch === '{') { top.depth++; prev = { kind: 'punct', value: '{' }; i++; continue; }
    if (ch === '}') {
      if (top.depth === 0 && top.interp) {
        top.interp.end = i;
        top.interp.literal.exprs.push(top.interp);
        stack.pop();
        stack[stack.length - 1].textStart = i + 1;
        i++;
        continue;
      }
      top.depth--;
      prev = { kind: 'punct', value: '}' };
      i++;
      continue;
    }
    if (/\s/.test(ch)) { i++; continue; }
    if (/[\w$]/.test(ch)) {
      let j = i;
      while (j < src.length && /[\w$]/.test(src[j])) j++;
      prev = { kind: 'word', value: src.slice(i, j) };
      i = j;
      continue;
    }
    prev = { kind: 'punct', value: ch };
    i++;
  }
  if (stack.length !== 1 || stack[0].depth !== 0) throw new Error('source did not lex back to its top level');
  return literals;
}

// An interpolation's own code: the literals written inside it are blanked, since each is checked
// as a literal of its own.
function ownCode(src, expr) {
  let code = src.slice(expr.start, expr.end);
  const direct = expr.nested.filter(lit => !expr.nested.some(other => other !== lit && other.start < lit.start && lit.end <= other.end));
  for (const lit of [...direct].sort((a, b) => b.start - a.start)) {
    code = code.slice(0, lit.start - expr.start) + '``' + code.slice(lit.end - expr.start);
  }
  return code.trim();
}

// Markup: the literal's own text opens or closes a tag or starts an attribute value.
function buildsMarkup(literal) {
  const text = literal.quasis.join('\u0000');
  return /<\/?[a-z]/i.test(text) || /=["']/.test(text);
}

// Whether the call at `at` in `code` sits inside an escaper's argument list.
function insideEscaper(code, at) {
  const open = [];
  for (let i = 0; i < at; i++) {
    const ch = code[i];
    if (ch === '\'' || ch === '"' || ch === '`') { i = skipQuoted(code, i) - 1; continue; }
    if (ch === '(') {
      const name = /([\w$]+)\s*$/.exec(code.slice(0, i));
      open.push(name ? name[1] : '');
    } else if (ch === ')') open.pop();
  }
  return open.some(name => ESCAPERS.has(name));
}

function isRawStatusReference(code) {
  const member = /^([\w$]+)(?:\??\.[\w$]+)*\??\.status$/.exec(code);
  if (member) return !HTTP_RECEIVERS.has(member[1]) || /\./.test(code.slice(member[1].length + 1, -'.status'.length));
  return /^[\w$]*[sS]tatus$/.test(code);
}

// Violations in one source: [{ line, code, reason }].
export function statusNameViolations(src, lineOffset = 0) {
  const lineOf = index => lineOffset + src.slice(0, index).split('\n').length;
  const violations = [];
  for (const literal of templateLiterals(src)) {
    if (!buildsMarkup(literal)) continue;
    const exprs = literal.exprs.map(expr => ({ expr, code: ownCode(src, expr) }));
    for (const { expr, code } of exprs) {
      for (const match of code.matchAll(/\bstatusLabel\(/g)) {
        if (!insideEscaper(code, match.index)) violations.push({ line: lineOf(expr.start), code, reason: 'statusLabel() written unescaped' });
      }
      if (isRawStatusReference(code)) {
        violations.push({ line: lineOf(expr.start), code, reason: 'status name written unescaped' });
      } else if (/^[\w$]+$/.test(code) && exprs.some(other => other.code.includes(`statusLabel(${code})`))) {
        // `<option value="${s}">${…statusLabel(s)…}</option>`: the variable holds a status name.
        violations.push({ line: lineOf(expr.start), code, reason: 'status name written unescaped' });
      }
    }
  }
  return violations;
}

function clientSources(dir = CLIENT) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...clientSources(full));
    else if (/\.(?:m?js)$/.test(entry.name) && !/\.test\.m?js$|-runner\.mjs$/.test(entry.name)) files.push(full);
  }
  return files;
}

// template.html's inline <script> blocks, each with the line its code starts on.
function templateScripts() {
  const html = readFileSync(join(CLIENT, 'template.html'), 'utf8');
  const scripts = [];
  for (const match of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)) {
    if (!match[1].trim()) continue;
    const start = match.index + match[0].indexOf('>') + 1;
    scripts.push({ code: match[1], lineOffset: html.slice(0, start).split('\n').length - 1 });
  }
  return scripts;
}

test('the scanner flags each unescaped shape and passes escaped and plain-text ones', () => {
  const reasons = src => statusNameViolations(src).map(v => v.code);
  assert.deepEqual(reasons('x = `<option value="${s}">${statusLabel(s)}</option>`;'), ['s', 'statusLabel(s)']);
  assert.deepEqual(reasons('x = `<div data-status="${t.status}">`;'), ['t.status']);
  assert.deepEqual(reasons("x = t('m', { label: `<strong>${statusLabel(next)}</strong>` });"), ['statusLabel(next)']);
  assert.deepEqual(reasons('x = `<span>${newStatus}</span>`;'), ['newStatus']);
  assert.deepEqual(reasons('x = `<option value="${escapeAttr(s)}">${escapeAttr(statusLabel(s))}</option>`;'), []);
  assert.deepEqual(reasons("x = `<b>${escapeAttr(translate('k', { status: statusLabel(s) }))}</b>`;"), []);
  assert.deepEqual(reasons('x = `${statusLabel(s)} (${n})`; y = `HTTP ${res.status}`;'), [], 'plain text is escaped at its sink');
  assert.deepEqual(reasons('x = a / b; y = s.replace(/`/g, "") + `<i>${s}</i>`;'), [], 'division and a regex with a backtick lex');
  assert.throws(() => templateLiterals('x = `<b>${a}'), /did not lex/);
});

test('client markup escapes every status name and statusLabel() it writes', () => {
  const violations = [];
  let literals = 0;
  for (const file of clientSources()) {
    const src = readFileSync(file, 'utf8');
    literals += templateLiterals(src).length;
    for (const v of statusNameViolations(src)) violations.push(`${file.slice(CLIENT.length)}:${v.line} ${v.reason}: \${${v.code}}`);
  }
  for (const { code, lineOffset } of templateScripts()) {
    literals += templateLiterals(code).length;
    for (const v of statusNameViolations(code, lineOffset)) violations.push(`template.html:${v.line} ${v.reason}: \${${v.code}}`);
  }
  assert.ok(literals > 1000, `the scan read the client's template literals (${literals})`);
  assert.deepEqual(violations, [],
    'Wrap a status name or statusLabel() in escapeAttr() where markup writes it — see tt-task-statuses.md § Task App');
});
