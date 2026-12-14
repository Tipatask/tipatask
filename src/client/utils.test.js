import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { getLocale, setLocale } from './i18n.js';

import { showProgressToast, showToast } from './utils.js';

const { parseObjectiveResult, buildUsedIds, upsertTaskEntry, buildObjectivePrompt, isPristineObjectiveTab, captureSubtaskCtx, tabSubtaskContext, subtaskCtxFromChatState, pushSubtaskCrumb, createLiveInserter, insertAtCursor, setValueKeepingCaret, isSubmitShortcut, submitShortcutLabel, canSubmitObjective, renderMarkdown, truncateMarkdownAtParagraph, computeTooltipAnchor, inPlaceTooltipBox, isRectClipped, loadErrorGuidance, taskOpenErrorLabel, TODO_SERVER_CMD, TODO_SERVER_URL } = await import('./utils.js');

function installRendererWindow() {
  const prior = globalThis.window;
  const dom = new JSDOM('', { url: 'http://localhost:4455/' });
  globalThis.window = dom.window;
  return () => {
    dom.window.close();
    if (prior === undefined) delete globalThis.window;
    else globalThis.window = prior;
  };
}

function installToastRenderer(context) {
  const { mock } = context;
  const restoreWindow = installRendererWindow();
  globalThis.document = window.document;
  globalThis.requestAnimationFrame = (callback) => callback();
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  mock.method(window, 'setTimeout', globalThis.setTimeout);
  mock.method(window, 'clearTimeout', globalThis.clearTimeout);
  mock.method(window.performance, 'now', () => Date.now());
  const locale = getLocale();
  setLocale('en');
  context.after(() => {
    setLocale(locale);
    delete globalThis.document;
    delete globalThis.requestAnimationFrame;
    restoreWindow();
  });
}

test('showToast gives errors 30 seconds even with a shorter duration option', (context) => {
  installToastRenderer(context);
  const { timers } = context.mock;
  showToast('Default error', 'error');
  showToast('Short override', 'error', { durationMs: 8000 });
  const toasts = [...document.querySelectorAll('.tt-toast--error')];
  const values = () => toasts.map((toast) => toast.querySelector('.toast-countdown').textContent);
  assert.deepEqual(values(), ['30 sec', '30 sec']);
  timers.tick(8000);
  assert.deepEqual(values(), ['22 sec', '22 sec']);
  timers.tick(21999);
  assert.deepEqual(values(), ['1 sec', '1 sec']);
  assert.ok(toasts.every((toast) => toast.style.opacity === '1' && toast.isConnected));
  timers.tick(1);
  assert.deepEqual(values(), ['0 sec', '0 sec']);
  assert.ok(toasts.every((toast) => toast.style.opacity === '0'));
  timers.tick(300);
  assert.ok(toasts.every((toast) => !toast.isConnected));
});

test('showToast pauses on hover and resumes from the exact remaining time', (context) => {
  installToastRenderer(context);
  const { timers } = context.mock;
  showToast('Paused error', 'error');
  const toast = document.querySelector('.tt-toast--error');
  const countdown = toast.querySelector('.toast-countdown');
  timers.tick(2500);
  toast.dispatchEvent(new window.MouseEvent('mouseenter'));
  timers.tick(31000);
  assert.equal(countdown.textContent, '28 sec');
  assert.equal(toast.style.opacity, '1');
  toast.dispatchEvent(new window.MouseEvent('mouseleave'));
  timers.tick(499);
  assert.equal(countdown.textContent, '28 sec');
  timers.tick(1);
  assert.equal(countdown.textContent, '27 sec');
  timers.tick(27000);
  assert.equal(countdown.textContent, '0 sec');
});

test('showToast localizes the close button and timer and dismisses a focused error immediately', (context) => {
  installToastRenderer(context);
  const { timers } = context.mock;
  document.body.innerHTML = '<button type="button">Invoker</button>';
  const invoker = document.querySelector('button');
  for (const [locale, closeLabel, timerLabel] of [
    ['en', 'Dismiss error notification', 'Time remaining'],
    ['uk', 'Закрити сповіщення про помилку', 'Залишилося часу'],
    ['zh', '关闭错误通知', '剩余时间'],
    ['es', 'Cerrar la notificación de error', 'Tiempo restante'],
  ]) {
    setLocale(locale);
    invoker.focus();
    showToast('An error occurred', 'error');
    const toast = document.querySelector('.tt-toast--error');
    const close = toast.querySelector('button.toast-close');
    const countdown = toast.querySelector('[role="timer"]');
    assert.equal(toast.querySelector('[role="alert"]').textContent, 'An error occurred');
    assert.equal(countdown.closest('[aria-live]'), null);
    assert.equal(close.getAttribute('aria-label'), closeLabel);
    assert.equal(countdown.getAttribute('aria-label'), timerLabel);
    assert.equal(close.tabIndex, 0);
    close.focus();
    assert.equal(document.activeElement, close);
    timers.tick(31000);
    assert.equal(toast.style.opacity, '1');
    close.click();
    assert.equal(toast.isConnected, false);
    assert.equal(document.activeElement, invoker);
  }
});

test('showToast keeps the existing default and custom hold for other variants', (context) => {
  installToastRenderer(context);
  const { timers } = context.mock;
  showToast('Saved', 'success');
  showToast('Information', 'info', { durationMs: 4000 });
  const success = document.querySelector('.tt-toast--success');
  const info = document.querySelector('.tt-toast--info');
  assert.equal(document.querySelector('.toast-close, .toast-countdown'), null);
  timers.tick(2000);
  assert.equal(success.style.opacity, '0');
  assert.equal(info.style.opacity, '1');
  timers.tick(2000);
  assert.equal(success.isConnected, false);
  assert.equal(info.style.opacity, '0');
});

test('a failed progress toast uses the error countdown and close button', (context) => {
  installToastRenderer(context);
  const progress = showProgressToast('Working');
  const running = document.querySelector('.tt-toast--info');
  assert.equal(running.querySelector('.toast-close'), null);
  progress.fail('Could not finish');
  assert.equal(running.isConnected, false);
  const toast = document.querySelector('.tt-toast--error');
  assert.equal(toast.querySelector('[role="alert"]').textContent, 'Could not finish');
  assert.equal(toast.querySelector('.toast-countdown').textContent, '30 sec');
  context.mock.timers.tick(3000);
  assert.equal(toast.querySelector('.toast-countdown').textContent, '27 sec');
  toast.querySelector('.toast-close').click();
  assert.equal(toast.isConnected, false);
});

// Minimal fake <textarea>-shaped object — createLiveInserter only ever touches .value,
// .selectionStart/.selectionEnd, and .dispatchEvent(), so no real DOM is needed here.
function fakeField(initialValue = '', cursor = initialValue.length) {
  return {
    value: initialValue,
    selectionStart: cursor,
    selectionEnd: cursor,
    _dispatched: [],
    dispatchEvent(evt) { this._dispatched.push(evt.type); return true; },
  };
}

// C1017: buildUsedIds() is the collision set ensureNewTaskClientId() checks against
// when deciding whether to keep a proposal card's planner-reserved id. Reservation
// placeholders must be excluded — otherwise every accepted objective task's reserved
// key gets discarded and the server burns a second one, orphaning the first row.
test('buildUsedIds excludes live reservation placeholders but keeps real tasks', () => {
  const tasks = [
    { id: 'C214', title: 'New task', description: 'Reserved key — pending finalization.', status: 'pending', isReservation: true },
    { id: 'C210', title: 'Real existing task', status: 'in_progress', isReservation: false },
    { id: 'C211', title: 'Another real task', status: 'completed' }, // isReservation absent (legacy row)
  ];

  const used = buildUsedIds(tasks);

  assert.equal(used.has('C214'), false, 'reservation placeholder must not block reuse of its own key');
  assert.equal(used.has('C210'), true);
  assert.equal(used.has('C211'), true);
});

test('buildUsedIds tolerates missing/empty ids and a missing tasks array', () => {
  assert.deepEqual([...buildUsedIds(undefined)], []);
  assert.deepEqual([...buildUsedIds([{ title: 'no id' }, { id: '', title: 'blank id' }])], []);
});

// C1378: the save flow reads ./TODO.md fresh right before saving, so `tasks` can already
// contain the reservation placeholder row for a card whose id buildUsedIds() (above) let
// it keep. upsertTaskEntry() must replace that entry in place — a bare push() leaves two
// entries with the same id, which makes the server burn a second reservation and silently
// finalize the placeholder's own content onto it instead of the real proposed task.
test('upsertTaskEntry replaces an existing same-id entry in place, preserving array order', () => {
  const reservation = { id: 'C500', title: 'New task', description: 'Reserved key — pending finalization.', isReservation: true };
  const other = { id: 'C210', title: 'Unrelated task' };
  const tasks = [other, reservation];
  const real = { id: 'C500', title: 'Write the onboarding doc', description: 'Real content', isReservation: false };

  upsertTaskEntry(tasks, real);

  assert.equal(tasks.length, 2, 'must not grow the array — no duplicate entry left behind');
  assert.equal(tasks[0], other, 'unrelated entries must be undisturbed');
  assert.equal(tasks[1], real, 'the reservation entry is replaced by the real task, same position');
  assert.equal(tasks.some(t => t.title === 'New task'), false, 'no placeholder content survives');
});

test('upsertTaskEntry appends when no existing entry has that id', () => {
  const tasks = [{ id: 'C210', title: 'Existing' }];
  const brandNew = { id: 'new-abc-1', title: 'Freshly proposed task' };

  upsertTaskEntry(tasks, brandNew);

  assert.equal(tasks.length, 2);
  assert.equal(tasks[1], brandNew);
});

test('upsertTaskEntry on an empty array just appends', () => {
  const tasks = [];
  const t = { id: 'C1', title: 'First' };
  upsertTaskEntry(tasks, t);
  assert.deepEqual(tasks, [t]);
});

// (C1258) renderMarkdown() is called once per visible task card on every loadAndRender() —
// including a pure left-nav Tasks<->Create switch that repaints identical descriptions. These
// tests stub the browser-global `marked` library (loaded via <script> tag in the real app, not
// present under node:test) so a re-parse is directly observable via a call counter.
test('renderMarkdown memoizes marked.parse() calls for identical raw text', () => {
  const restoreWindow = installRendererWindow();
  const realMarked = globalThis.marked;
  let parseCalls = 0;
  globalThis.marked = { use() {}, parse: (text) => { parseCalls++; return `<p>${text}</p>`; } };
  try {
    const first = renderMarkdown('c1258-memo-hit test text');
    const second = renderMarkdown('c1258-memo-hit test text');
    assert.equal(parseCalls, 1, 'identical raw text on the second call must hit the cache, not re-parse');
    assert.equal(first, second);

    renderMarkdown('c1258-memo-hit a different string');
    assert.equal(parseCalls, 2, 'different raw text must still be a cache miss');
  } finally {
    globalThis.marked = realMarked;
    restoreWindow();
  }
});

test('renderMarkdown never caches the marked-unavailable fallback, so it self-heals once marked loads', () => {
  const restoreWindow = installRendererWindow();
  const realMarked = globalThis.marked;
  delete globalThis.marked;
  const text = 'c1258-poison-guard <b>raw</b> & text';
  try {
    // marked not yet loaded — falls through to the escapeAttr() catch path.
    const beforeMarkedLoaded = renderMarkdown(text);
    assert.match(beforeMarkedLoaded, /&amp;/, 'must use the escaped fallback while marked is unavailable');

    // marked "finishes loading" — a poisoned cache entry would keep returning the escaped
    // fallback forever instead of picking this up.
    let parseCalls = 0;
    globalThis.marked = { use() {}, parse: (t) => { parseCalls++; return `<p>${t}</p>`; } };
    const afterMarkedLoaded = renderMarkdown(text);
    assert.equal(parseCalls, 1, 'the fallback path must not have cached — this call must actually parse');
    assert.notEqual(afterMarkedLoaded, beforeMarkedLoaded);
  } finally {
    globalThis.marked = realMarked;
    restoreWindow();
  }
});

test('renderMarkdown returns empty string for falsy input', () => {
  assert.equal(renderMarkdown(''), '');
  assert.equal(renderMarkdown(null), '');
  assert.equal(renderMarkdown(undefined), '');
});

test('renderMarkdown preserves paragraphs, lists, and line breaks inside a step', async () => {
  const restoreWindow = installRendererWindow();
  const realMarked = globalThis.marked;
  const { marked: browserMarked } = await import('marked');
  globalThis.marked = browserMarked;
  try {
    const html = renderMarkdown('Context line one\nline two.\n\nSecond paragraph.\n\n1. First step\n   continuation\n\n2. Second step\n\n- Bullet');
    assert.match(html, /<p>Context line one<br>line two\.<\/p>/);
    assert.match(html, /<p>Second paragraph\.<\/p>/);
    assert.match(html, /<ol>[\s\S]*First step<br>continuation[\s\S]*Second step[\s\S]*<\/ol>/);
    assert.match(html, /<ul>[\s\S]*Bullet[\s\S]*<\/ul>/);
  } finally {
    globalThis.marked = realMarked;
    restoreWindow();
  }
});

// The final sanitizer pass needs a renderer window, like the real client.
async function withRealMarked(run) {
  const restoreWindow = installRendererWindow();
  const previous = globalThis.marked;
  const { Marked } = await import('marked');
  globalThis.marked = new Marked();
  try {
    run();
  } finally {
    globalThis.marked = previous;
    restoreWindow();
  }
}

test('renderMarkdown preserves mailto href and image src containing @', async () => {
  await withRealMarked(() => {
    const html = renderMarkdown('[mail](mailto:alice@example.com) ![image](https://example.test/@assets/icon.png)');
    assert.match(html, /<a href="mailto:alice@example\.com">mail<\/a>/);
    // (TPT9411) Every image is a block of its own (attachment-markup.js imageBlockHtml()).
    assert.match(html, /<span class="md-image"><img src="https:\/\/example\.test\/@assets\/icon\.png" alt="image" loading="lazy"><\/span>/);
    assert.doesNotMatch(html, /file-ref/);
  });
});

test('renderMarkdown highlights plain file references once and escapes surrounding text', async () => {
  await withRealMarked(() => {
    const input = 'Open @src/file.js & review **@src/other.ts**; email alice@example.com';
    const html = renderMarkdown(input);
    assert.match(html, /Open <span class="file-ref">@src\/file\.js<\/span> &amp; review/);
    assert.match(html, /<strong><span class="file-ref">@src\/other\.ts<\/span><\/strong>/);
    assert.equal((html.match(/class="file-ref"/g) || []).length, 2);
    assert.match(html, /alice@example\.com/);
    assert.equal(renderMarkdown(input), html);
    assert.doesNotMatch(renderMarkdown(input), /<span class="file-ref"><span/);
  });
});

test('renderMarkdown skips existing link text and inline or fenced code', async () => {
  await withRealMarked(() => {
    const html = renderMarkdown('[@src/file.js](/task) `@src/file.js`\n\n```js\n@src/file.js\n```');
    assert.match(html, /<a href="\/task">@src\/file\.js<\/a>/);
    assert.match(html, /<code>@src\/file\.js<\/code>/);
    assert.match(html, /<pre><code class="language-js">@src\/file\.js/);
    assert.doesNotMatch(html, /file-ref/);
  });
});

// (TPT9490) A reference that ends a sentence keeps its chip: the period closes the sentence, not
// the path, so it stays text after the chip.
test('renderMarkdown chips a file reference that ends a sentence and keeps the period as text', async () => {
  await withRealMarked(() => {
    const chip = (path) => `<span class="file-ref">@${path}</span>`;
    assert.equal(renderMarkdown('see @src/client/utils.js.').trim(), `<p>see ${chip('src/client/utils.js')}.</p>`);
    assert.equal(renderMarkdown('(see @src/notes/paren.js.)').trim(), `<p>(see ${chip('src/notes/paren.js')}.)</p>`);
    assert.equal(renderMarkdown('He said "see @src/notes/quote.js."').trim(), `<p>He said "see ${chip('src/notes/quote.js')}."</p>`);
    assert.equal(
      renderMarkdown('Ends with @src/notes/line.js.\nEnds bare @src/notes/bare.js\nLast line').trim(),
      `<p>Ends with ${chip('src/notes/line.js')}.<br>Ends bare ${chip('src/notes/bare.js')}<br>Last line</p>`,
    );
    assert.equal(
      renderMarkdown('1. Edit **@src/notes/bold.js.**\n2. Then @ai/architecture/tt-notes.md.').trim(),
      `<ol>\n<li>Edit <strong>${chip('src/notes/bold.js')}.</strong></li>\n<li>Then ${chip('ai/architecture/tt-notes.md')}.</li>\n</ol>`,
    );
  });
});

test('renderMarkdown keeps a path with several dots whole, also before a sentence period', async () => {
  await withRealMarked(() => {
    const html = renderMarkdown('Map @dist/notes.js.map here, then @dist/notes.tar.gz.');
    assert.equal(html.trim(), '<p>Map <span class="file-ref">@dist/notes.js.map</span> here, then <span class="file-ref">@dist/notes.tar.gz</span>.</p>');
    // A period followed by more of the name is no sentence end: the chip never stops there.
    assert.doesNotMatch(renderMarkdown('Old copy @src/notes.js.bak-1 kept.'), /@src\/notes\.js<\/span>/);
  });
});

test('renderMarkdown never chips an email, link text or code that ends a sentence', async () => {
  await withRealMarked(() => {
    const html = renderMarkdown('Mail alice@example.com. Read [@src/notes/link.js.](/task) and `@src/notes/code.js.`\n\n```\n@src/notes/fenced.js.\n```');
    assert.doesNotMatch(html, /file-ref/);
    assert.match(html, /<a href="mailto:alice@example\.com">alice@example\.com<\/a>\./);
    assert.match(html, /<a href="\/task">@src\/notes\/link\.js\.<\/a>/);
    assert.match(html, /<code>@src\/notes\/code\.js\.<\/code>/);
    assert.match(html, /<pre><code>@src\/notes\/fenced\.js\.\n<\/code><\/pre>/);
  });
});

test('truncateMarkdownAtParagraph keeps full raw blocks before the limit', () => {
  const text = `First paragraph.\n\n${'Second paragraph content. '.repeat(8)}\n\nThird paragraph.`;
  const preview = truncateMarkdownAtParagraph(text, 100);

  assert.equal(preview, 'First paragraph.\n\n… (truncated)');
  assert.equal(truncateMarkdownAtParagraph('One paragraph only', 100), 'One paragraph only');
  assert.equal(truncateMarkdownAtParagraph('abcdefghij', 5), 'abcde\n\n… (truncated)');
});

test('parseObjectiveResult forces status to pending on new tasks, strips it on modified', () => {
  const parsed = parseObjectiveResult(`Text before.

\`\`\`json
{
  "changes": [
    { "type": "new", "task": { "id": "C1", "title": "Done", "description": "x", "category": "CODING", "status": "completed" } },
    { "type": "modified", "task": { "id": "C2", "title": "Active", "description": "y", "category": "CODING", "status": "in_progress" } }
  ]
}
\`\`\``);

  assert.deepEqual(parsed.changes.map(c => c.task.status), ['pending', undefined]);
});

// C1143: two proposed tasks touching the same source file must never emit identical
// priority/no-dependency — the planner must declare the edge so resolve-sprints
// (sprint-assign.js minStepForDeps/healDependencyOrdering) pushes the downstream
// task into a later sprint instead of the executor running both in parallel against
// a tree where the sibling's edits don't exist yet.
test('OBJECTIVE_SYSTEM_PROMPT separates urgent agent maintenance from optional Backlog suggestions', () => {
  const { systemPrompt } = buildObjectivePrompt('Fix broken agent file reads urgently', null, null);
  assert.match(systemPrompt, /new regular tasks use regularTaskPriorityBaseline/);
  assert.match(systemPrompt, /highest active CODING sprint/);
  assert.doesNotMatch(systemPrompt, /Priority defaults to lowest active CODING priority/);
  assert.match(systemPrompt, /Urgent maintenance and bug fixes are regular work even when they concern agents/);
  assert.match(systemPrompt, /Qualifying optional workflow-efficiency suggestions \(non-urgent, discretionary/);
  assert.match(systemPrompt, /Urgent maintenance and requested bug fixes NEVER qualify solely because they concern agents/);
  assert.match(systemPrompt, /explicit user Backlog intent/);
  assert.match(systemPrompt, /task\._stepPinned: true.*never for a model-chosen default/);
});

test('OBJECTIVE_SYSTEM_PROMPT documents the dependency-detection rule with a WRONG/RIGHT pair', () => {
  const { systemPrompt } = buildObjectivePrompt('any objective', null, null);

  assert.match(systemPrompt, /DEPENDENCY DETECTION/);
  assert.match(systemPrompt, /do NOT count/);
  assert.match(systemPrompt, /api\/src\/routes\/tasks\.js.*same priority, no dependency link/);
  assert.match(systemPrompt, /dependencies":\["C1"\]/);
});

test('OBJECTIVE_SYSTEM_PROMPT requires blank-line markdown paragraphs in task descriptions', () => {
  const { systemPrompt } = buildObjectivePrompt('any objective', null, null);

  assert.match(systemPrompt, /Format descriptions as Markdown paragraphs/);
  assert.match(systemPrompt, /MUST contain \\n\\n paragraph breaks/);
  assert.match(systemPrompt, /1\. @path\/file\.js[\s\S]*\\n\\n2\. @other\/path\/file\.js/);
});

// C1410: a screenshot showed the model appearing to echo a pasted rule back as prose
// (in fact a user-pasted recipe rendered as a user bubble, plus an empty assistant
// bubble — see tt-objective-chat-prompt-builder.md § No-JSON turn end). Real fix: an
// anti-echo WRONG/RIGHT pair next to the existing NO PROSE OUTPUT contract, and a
// corrected objective_summary line — since C1415 a lone proposed task gets no parent
// task, but the prompt still claimed one was always auto-created.
test('OBJECTIVE_SYSTEM_PROMPT documents the anti-echo rule and the corrected parent-task condition', () => {
  const { systemPrompt } = buildObjectivePrompt('any objective', null, null);

  assert.match(systemPrompt, /echoing an instruction back to the user/);
  assert.match(systemPrompt, /Understood — when only one task is created there must not be a parent objective task/);
  assert.match(systemPrompt, /auto-created ONLY when this objective proposes more than one new task/);
  assert.doesNotMatch(systemPrompt, /auto-created parent task that owns every task from this objective as a child/);
});

// C1439: the prompt used to hardcode a project-agnostic "Action tags: feature, bugfix,
// refactor, migration, config, security, css" list, contradicting its own new_tags rule
// (any tag not in get_project_tags needs a new_tags entry) — the model followed the
// hardcoded list and emitted e.g. "config" with no new_tags entry, which 400'd the save
// in any project that hadn't happened to register all seven. Direct regression guard on
// the root cause: the hardcoded literal list must never come back, and every place the
// prompt tells the model what to do with an unregistered tag must agree.
test('OBJECTIVE_SYSTEM_PROMPT derives tag vocabulary from get_project_tags, not a hardcoded action-tag list', () => {
  const { systemPrompt } = buildObjectivePrompt('any objective', null, null);

  assert.doesNotMatch(systemPrompt, /Action tags: feature, bugfix, refactor, migration, config, security, css/);
  assert.match(systemPrompt, /Pick every tag from get_project_tags/);
  assert.match(systemPrompt, /EVERY tag you use that is not already in get_project_tags — tt-\* or plain — in new_tags/);
  assert.match(systemPrompt, /tt-\* or plain, action tags included.*MUST appear in new_tags/);
  // The JSON shape example must show a plain-tag new_tags entry (no architecture_hint),
  // not only a tt-* one — the model had no concrete pattern to copy for a plain tag.
  assert.match(systemPrompt, /"new_tags":.*"name": "config", "description": "[^"]+" \}\]/);
});

// C1558: projects.use_objective_grouping gates parent-task creation project-wide. The
// default (opts omitted, or groupingEnabled:true) must stay BYTE-IDENTICAL to pre-C1558
// output — the systemPrompt is the cached --append-system-prompt prefix, and any drift on
// the common case would invalidate the CLI prompt cache for every default project.
test('OBJECTIVE_SYSTEM_PROMPT is byte-identical by default and states the grouping-off rule when disabled (C1558)', () => {
  const { systemPrompt: defaultPrompt } = buildObjectivePrompt('any objective', null, null);
  const { systemPrompt: explicitOnPrompt } = buildObjectivePrompt('any objective', null, null, { groupingEnabled: true });
  const { systemPrompt: offPrompt } = buildObjectivePrompt('any objective', null, null, { groupingEnabled: false });

  assert.equal(explicitOnPrompt, defaultPrompt);
  assert.match(defaultPrompt, /auto-created ONLY when this objective proposes more than one new task/);

  assert.notEqual(offPrompt, defaultPrompt);
  assert.doesNotMatch(offPrompt, /auto-created ONLY when this objective proposes more than one new task/);
  assert.match(offPrompt, /grouping turned OFF/);
  assert.match(offPrompt, /every proposed task is saved standalone, never wrapped in a parent container/);
});

// C1559: a web-origin "Start in Task App" handoff seeds the chat with cs.originTaskKey set.
// Default (opts omitted, or originTaskKey:null) must stay BYTE-IDENTICAL to pre-C1559
// output — same --append-system-prompt cache-prefix contract C1558 established.
test('OBJECTIVE_SYSTEM_PROMPT is byte-identical by default and states the origin-linked rule when originTaskKey is set (C1559)', () => {
  const { systemPrompt: defaultPrompt } = buildObjectivePrompt('any objective', null, null);
  const { systemPrompt: explicitNullPrompt } = buildObjectivePrompt('any objective', null, null, { originTaskKey: null });
  const { systemPrompt: originPrompt } = buildObjectivePrompt('any objective', null, null, { originTaskKey: 'C900' });

  assert.equal(explicitNullPrompt, defaultPrompt);
  assert.notEqual(originPrompt, defaultPrompt);

  // Never emit a stray `modified` card against the origin itself.
  assert.match(originPrompt, /NEVER propose "type":"modified" with "id":"C900"/);
  // States both resolution branches, independent of the grouping setting.
  assert.match(originPrompt, /REFINING the existing task C900/);
  assert.match(originPrompt, /regardless of this project's grouping setting/);
  // Origin mode wins even when grouping is explicitly off — the flag never governs it.
  const { systemPrompt: originOffPrompt } = buildObjectivePrompt('any objective', null, null, { groupingEnabled: false, originTaskKey: 'C900' });
  assert.match(originOffPrompt, /REFINING the existing task C900/);
  assert.doesNotMatch(originOffPrompt, /grouping turned OFF/);
});

// C1482: setup seeding was generating tasks with descriptive-slug keys (e.g.
// "C-kb-dev-scripts") instead of reserve_task_keys output — the "id" hard rule must
// explicitly forbid a slug and give a prefix-agnostic example (TPT/H, not just C),
// since per-project task_prefix (C1480) means "C" is no longer the only real prefix.
test('OBJECTIVE_SYSTEM_PROMPT forbids descriptive-slug task ids and gives a prefix-agnostic reserve_task_keys example (C1482)', () => {
  const { systemPrompt } = buildObjectivePrompt('any objective', null, null);

  assert.match(systemPrompt, /real key returned by reserve_task_keys/);
  assert.match(systemPrompt, /descriptive slug like "C-kb-dev-scripts"/);
  assert.match(systemPrompt, /"TPT214" or "H3"/);
});

// TPT488: a "modified" description used to be rewritten from the title alone (the planner
// never saw the original), dropping requirements. The prompt now demands the full original,
// a minimal targeted edit, and exempts existing text from the C871 length/style rules.
test('OBJECTIVE_SYSTEM_PROMPT requires the full original and a targeted edit for modified descriptions (TPT488)', () => {
  const { systemPrompt } = buildObjectivePrompt('any objective', null, null);

  assert.match(systemPrompt, /DESCRIPTION PRESERVATION/);
  assert.match(systemPrompt, /FULL ORIGINAL REQUIRED/);
  assert.match(systemPrompt, /### Referenced task descriptions/);
  assert.match(systemPrompt, /call mcp__tipatask__get_task\(task_key\) first/);
  assert.match(systemPrompt, /OMIT `description` from the card, keep any other field changes, and add a doc_updates entry/);
  assert.match(systemPrompt, /NEVER reconstruct a description from the title, tags, or memory/);
  assert.match(systemPrompt, /Remove or replace a detail ONLY when the objective explicitly supersedes it/);
  assert.match(systemPrompt, /does NOT apply to existing text in a modified description/);
  assert.match(systemPrompt, /applies to NEW task descriptions and to steps you ADD to a modified one/);
  assert.match(systemPrompt, /ALLOWED tools \(only these 5\):[^\n]*mcp__tipatask__get_task/);
  // tags-only modifications still omit description entirely
  assert.match(systemPrompt, /When the change is tags-only, priority-only, or dependencies-only, do NOT include `description` at all/);
});

test('OBJECTIVE_SYSTEM_PROMPT preserves literal source material outside the blueprint cap (TPT9081)', () => {
  const { systemPrompt } = buildObjectivePrompt('any objective', null, null);

  assert.match(systemPrompt, /SOURCE MATERIAL \(hard rule\)/);
  assert.ok(systemPrompt.includes('every URL, `![img](url)` reference, verbatim user-supplied copy block, example value, and schema/join hint in the objective MUST appear byte-for-byte in a `Source material` paragraph of the task that owns that scope'));
  assert.match(systemPrompt, /Preserve copy line breaks and exact URL query strings/);
  assert.match(systemPrompt, /never paraphrase, translate, shorten, or replace source material with a summary/);
  assert.match(systemPrompt, /Repeat a shared source in every task that needs it/);
  assert.match(systemPrompt, /original-objective spec comment is reference only and never a substitute for a self-contained task description/);
  assert.match(systemPrompt, /EXEMPT: the `Source material` paragraph is exempt from the 800-character cap; count only the execution blueprint toward that cap/);
  assert.match(systemPrompt, /max 800 chars per description, excluding the Source material paragraph from the 800-character cap/);

  const rightLine = systemPrompt.match(/RIGHT \(source material kept[^\n]*/)[0];
  const right = JSON.parse(rightLine.slice(rightLine.indexOf('{'))).description;
  const wrongLine = systemPrompt.match(/WRONG \(source material dropped[^\n]*/)[0];
  const wrong = JSON.parse(wrongLine.slice(wrongLine.indexOf('{'))).description;
  assert.ok(right.includes('\n\nSource material: '), 'source material must be a separate paragraph');
  for (const source of [
    'https://www.figma.com/design/AbC123/Events?node-id=12-34',
    '![img](/api/projects/2/images/42)',
    'Upcoming events\nJoin now',
    'program_id=42',
    'events.program_id = programs.id',
  ]) {
    assert.ok(right.includes(source), `RIGHT example must keep ${source} verbatim after JSON decoding`);
    assert.ok(!wrong.includes(source), `WRONG example must illustrate dropping ${source}`);
  }

  const revision = buildObjectivePrompt('different objective', [{ type: 'new', task: { id: 'TPT1' } }], 'keep the source');
  assert.equal(revision.systemPrompt, systemPrompt, 'source rule belongs in the shared cacheable system prompt');
});

// TPT502: `active` includes in_progress tasks, so an id-only check let the planner rewrite
// work an executor had already started. Only pending/on_fire targets may be modified.
test('OBJECTIVE_SYSTEM_PROMPT gates modified cards on pending/on_fire status (TPT502)', () => {
  const { systemPrompt } = buildObjectivePrompt('any objective', null, null);

  assert.match(systemPrompt, /STATUS GATE \(hard rule/);
  assert.match(systemPrompt, /read its `status`/);
  assert.match(systemPrompt, /ONLY a task whose status is pending or on_fire may be modified/);
  assert.match(systemPrompt, /status is in_progress, completed, canceled — or one absent from `active` — MUST NEVER be modified/);
  assert.match(systemPrompt, /propose "type": "new" using a key returned by reserve_task_keys instead/);
  assert.match(systemPrompt, /WRONG \(status gate — C42 is "in_progress" in active\): \{"type":"modified","task":\{"id":"C42"/);
  assert.match(systemPrompt, /RIGHT \(status gate — locked C42 untouched, follow-up is a new card\): \{"type":"new","task":\{"id":"<key from reserve_task_keys, e\.g\. TPT215>".*"dependencies":\["C42"\]/);
  assert.match(systemPrompt, /overlaps the objective AND passes the STATUS GATE, propose "modified"/);
});

test('OBJECTIVE_SYSTEM_PROMPT Show on Top example keeps focus, dismissal, pagination and cleanup in the RIGHT edit (TPT488)', () => {
  const { systemPrompt } = buildObjectivePrompt('any objective', null, null);
  const right = systemPrompt.match(/RIGHT \(targeted edit[^\n]*/)[0];
  const wrongLine = systemPrompt.match(/WRONG \(rewrite[^\n]*/)[0];
  const wrong = wrongLine.slice(wrongLine.indexOf('{'));

  for (const detail of ['syncNotificationSurface()', 'focused', 'dismissNotification()', 'pagination', 'completion cleanup', 'Show on Top']) {
    assert.ok(right.includes(detail), `RIGHT example must keep ${detail}`);
  }
  for (const detail of ['syncNotificationSurface()', 'dismissNotification()', 'pagination', 'completion cleanup']) {
    assert.ok(!wrong.includes(detail), `WRONG example illustrates dropping ${detail}`);
  }
  // RIGHT keeps the original steps 1-3 in order and appends the new step as 4.
  assert.match(right, /1\. @main\/desktop-notifications\.js[\s\S]*2\. @src\/client\/notification-center\.js[\s\S]*3\. @ai\/architecture\/tt-notifications\.md[\s\S]*4\. @src\/client\/desktop-notification-panel\.js/);
});

test('buildObjectivePrompt revision turn carries the preservation contract for modified cards (TPT488)', () => {
  const prior = [
    { type: 'modified', task: { id: 'C5', description: '1. @a.js keep me; verify X.' } },
    { type: 'modified', task: { id: 'C6', tags: ['tt-x', 'bugfix'] } },
  ];
  const { userPrompt, systemPrompt } = buildObjectivePrompt('objective', prior, 'also add Y to C5');

  assert.match(userPrompt, /DESCRIPTION PRESERVATION still applies/);
  assert.match(userPrompt, /start from the description in its previous proposal above and apply ONLY the change this feedback asks for/);
  assert.match(userPrompt, /stays description-less unless this feedback asks to change its description/);
  assert.ok(userPrompt.includes('1. @a.js keep me; verify X.'), 'previous description is handed back verbatim');
  // first-turn prompt carries no revision text; system prompt identical across turns
  assert.doesNotMatch(buildObjectivePrompt('objective', null, null).userPrompt, /DESCRIPTION PRESERVATION/);
  assert.equal(systemPrompt, buildObjectivePrompt('objective', null, null).systemPrompt);
});

// C1162: spawnObjectiveTab() (chat-ui.js) reuses a pristine tab instead of always
// allocating a new one — isPristineObjectiveTab() is its pure decision function.
test('isPristineObjectiveTab: no tab is never pristine', () => {
  assert.equal(isPristineObjectiveTab(null, null), false);
  assert.equal(isPristineObjectiveTab(undefined, { text: '' }), false);
});

test('isPristineObjectiveTab: blank tab with no draft is pristine', () => {
  assert.equal(isPristineObjectiveTab({ tabId: 'obj-new-1', chatState: null }, null), true);
  assert.equal(isPristineObjectiveTab({ tabId: 'obj-new-1', chatState: { messages: [] } }, { text: '' }), true);
});

test('isPristineObjectiveTab: a typed draft blocks reuse even with no messages', () => {
  assert.equal(isPristineObjectiveTab({ tabId: 'obj-new-1', chatState: null }, { text: 'half-typed brief' }), false);
  assert.equal(isPristineObjectiveTab({ tabId: 'obj-new-1', chatState: null }, { text: '   ' }), true, 'whitespace-only draft still counts as blank');
});

test('isPristineObjectiveTab: any conversation blocks reuse', () => {
  const tab = { tabId: 'obj-123', chatState: { messages: [{ role: 'user', content: 'hi' }] } };
  assert.equal(isPristineObjectiveTab(tab, null), false);
});

// ── Subtask context: capture-once, never live (C1410) ──
// A board drill-down/Split push onto the GLOBAL state.subtaskStack used to leak into any tab
// whose own subtaskCtx was left undefined, via a live fallback read at render time. Fix: every
// tab-creation site captures a snapshot ONCE; tabSubtaskContext() never falls back to the stack.

test('captureSubtaskCtx: empty or missing stack captures nothing', () => {
  assert.equal(captureSubtaskCtx([]), null);
  assert.equal(captureSubtaskCtx(undefined), null);
  assert.equal(captureSubtaskCtx(null), null);
});

test('captureSubtaskCtx: snapshots the top of the stack, title falls back to taskKey', () => {
  const stack = [{ taskKey: 'C1', title: 'First' }, { taskKey: 'C2', title: 'Second' }];
  assert.deepEqual(captureSubtaskCtx(stack), { taskKey: 'C2', title: 'Second' });
  assert.deepEqual(captureSubtaskCtx([{ taskKey: 'C3' }]), { taskKey: 'C3', title: 'C3' });
});

test('tabSubtaskContext: no live fallback to a global stack — regression guard for C1410', () => {
  // The bug: subtaskCtx undefined used to fall through to state.subtaskStack. This helper
  // takes no stack argument at all — the contract is that it CANNOT reach for one.
  assert.equal(tabSubtaskContext(null), null);
  assert.equal(tabSubtaskContext({ tabId: 'obj-1' }), null); // subtaskCtx never set
  assert.equal(tabSubtaskContext({ tabId: 'obj-1', subtaskCtx: null }), null); // explicit none
  assert.deepEqual(
    tabSubtaskContext({ tabId: 'obj-1', subtaskCtx: { taskKey: 'C9', title: 'Restrict X' } }),
    { taskKey: 'C9', title: 'Restrict X' }
  );
});

test('subtaskCtxFromChatState: derives restore-time context from the persisted parentTaskKey only', () => {
  assert.equal(subtaskCtxFromChatState(null), null);
  assert.equal(subtaskCtxFromChatState({ parentTaskKey: null }), null);
  assert.deepEqual(subtaskCtxFromChatState({ parentTaskKey: 'C42' }), { taskKey: 'C42', title: 'C42' });
});

// ── pushSubtaskCrumb: dedup consecutive pushes on the same parent (C1440) ──
// Bug: repeat-clicking Show Subtasks on the same card pushed a new {taskKey,title} entry
// every time (loadAndRender() is async, the button stays clickable until it resolves), so
// the breadcrumb bar showed the same segment N times for N clicks. Every subtaskStack.push()
// call site now routes through this guarded helper instead of pushing directly.

test('pushSubtaskCrumb: 10 consecutive clicks on the same card leave the stack at length 1', () => {
  const stack = [];
  for (let i = 0; i < 10; i++) {
    pushSubtaskCrumb(stack, { taskKey: 'C123', title: 'Parent objective' });
  }
  assert.equal(stack.length, 1);
  assert.deepEqual(stack[0], { taskKey: 'C123', title: 'Parent objective' });
});

test('pushSubtaskCrumb: distinct keys still append, drilling deeper works', () => {
  const stack = [];
  assert.equal(pushSubtaskCrumb(stack, { taskKey: 'C1', title: 'Parent' }), true);
  assert.equal(pushSubtaskCrumb(stack, { taskKey: 'C2', title: 'Child' }), true);
  assert.equal(stack.length, 2);
  assert.deepEqual(stack, [{ taskKey: 'C1', title: 'Parent' }, { taskKey: 'C2', title: 'Child' }]);
});

test('pushSubtaskCrumb: guard is top-of-stack only — a non-top repeat still appends', () => {
  const stack = [{ taskKey: 'C1', title: 'A' }, { taskKey: 'C2', title: 'B' }];
  assert.equal(pushSubtaskCrumb(stack, { taskKey: 'C1', title: 'A' }), true);
  assert.equal(stack.length, 3);
});

test('pushSubtaskCrumb: missing taskKey or stack is a no-op, never throws', () => {
  const stack = [{ taskKey: 'C1', title: 'A' }];
  assert.equal(pushSubtaskCrumb(stack, { title: 'no key' }), false);
  assert.equal(pushSubtaskCrumb(stack, null), false);
  assert.equal(pushSubtaskCrumb(null, { taskKey: 'C1', title: 'A' }), false);
  assert.equal(stack.length, 1, 'stack must be untouched by every no-op case');
});

// ── createLiveInserter (C1185) ──

test('createLiveInserter: setPartial replaces the shown span in place, not append-on-top', () => {
  const el = fakeField('', 0);
  const live = createLiveInserter(el);
  live.setPartial('hel');
  assert.equal(el.value, 'hel');
  live.setPartial('hello');
  assert.equal(el.value, 'hello', 'second partial must REPLACE the first, not concatenate');
  assert.deepEqual(el._dispatched, ['input', 'input']);
});

test('createLiveInserter: commit freezes text with a trailing space and starts a fresh span', () => {
  const el = fakeField('', 0);
  const live = createLiveInserter(el);
  live.setPartial('hel');
  live.setPartial('hello');
  live.commit('hello');
  assert.equal(el.value, 'hello ');
  live.setPartial('wor');
  assert.equal(el.value, 'hello wor', 'next partial must land after the committed text, not overwrite it');
  live.commit('world');
  assert.equal(el.value, 'hello world ');
});

test('createLiveInserter: commit does not double a trailing space already present', () => {
  const el = fakeField('', 0);
  const live = createLiveInserter(el);
  live.commit('hello ');
  assert.equal(el.value, 'hello ', 'must not become "hello  " (double space)');
});

test('createLiveInserter: inserts starting at the field\'s existing content and cursor position', () => {
  const el = fakeField('prefix: ', 8);
  const live = createLiveInserter(el);
  live.setPartial('hello');
  assert.equal(el.value, 'prefix: hello');
});

test('createLiveInserter: preserves a corrected word without replaying it on commit', () => {
  const el = fakeField('', 0);
  const live = createLiveInserter(el);
  live.setPartial('hel');
  assert.equal(el.value, 'hel');
  // Simulate the user typing over the live span themselves (e.g. correcting a word) —
  // el.value no longer matches what the inserter last wrote there.
  el.value = 'help';
  el.selectionStart = el.selectionEnd = el.value.length;
  live.commit('hello');
  // The edited word now belongs to the user; a revision must not replay it.
  assert.equal(el.value, 'help', 'must preserve the correction without replaying the recognized word');
});

test('createLiveInserter: detects an edit even when it only extends the span (cursor moved, content still matches)', () => {
  const el = fakeField('', 0);
  const live = createLiveInserter(el);
  live.setPartial('hel');
  // The user types one more character right after the live span — "hel" itself is untouched,
  // but the cursor is no longer where our last write left it.
  el.value = 'help';
  el.selectionStart = el.selectionEnd = 4;
  live.setPartial('hello');
  assert.equal(el.value, 'help', 'must preserve typed suffix without replaying the word');
});

test('createLiveInserter: dispatches an input event on every write so autosize/draft-save listeners fire', () => {
  const el = fakeField('', 0);
  const live = createLiveInserter(el);
  live.setPartial('a');
  live.commit('a');
  assert.equal(el._dispatched.length, 2);
  assert.ok(el._dispatched.every((t) => t === 'input'));
});

// ── createLiveInserter re-resolution (C1200) ──
// A re-render (e.g. objective-chat's #chat-input rebuilt from a template string) can detach the
// element an inserter was anchored to. `resolve` lets it recover instead of writing into a
// disconnected node forever.

test('createLiveInserter: re-resolves to a fresh element when the tracked one is detached, and commits there', () => {
  const oldEl = fakeField('orphan text', 11);
  const newEl = fakeField('abc', 3);
  const live = createLiveInserter(oldEl, { resolve: () => newEl });
  oldEl.isConnected = false; // simulates the re-render's app.innerHTML replacing the DOM node
  live.commit('hello');
  assert.equal(oldEl.value, 'orphan text', 'the detached element must be left untouched');
  assert.equal(newEl.value, 'abchello ', 'commit must land in the live field at ITS cursor, not the stale anchor');
});

test('createLiveInserter: re-resolving never maps the old anchor onto the new element, so it cannot duplicate already-committed text', () => {
  const oldEl = fakeField('', 0);
  const newEl = fakeField('', 0);
  let resolveTarget = oldEl;
  const live = createLiveInserter(oldEl, { resolve: () => resolveTarget });
  live.commit('hello'); // still targeting oldEl (connected) — 'hello ' committed there
  assert.equal(oldEl.value, 'hello ');
  // Re-render: oldEl detaches. newEl already carries the SAME text (e.g. a draft round-trip
  // re-inflated it) with the cursor at its end — the dangerous case for a naive offset-remap.
  oldEl.isConnected = false;
  newEl.value = 'hello ';
  newEl.selectionStart = newEl.selectionEnd = 6;
  resolveTarget = newEl;
  live.setPartial('wor');
  assert.equal(newEl.value, 'hello wor', 'must append fresh at newEl\'s live cursor, never re-write "hello " a second time');
});

// (C1242) isSubmitShortcut — Cmd/Ctrl+Enter predicate shared by the objective composer and the
// New Task form. Plain Enter must stay false now that it inserts a newline instead of sending.
test('isSubmitShortcut: Cmd+Enter and Ctrl+Enter match, plain Enter and other modifier combos do not', () => {
  assert.equal(isSubmitShortcut({ key: 'Enter', metaKey: true }), true);
  assert.equal(isSubmitShortcut({ key: 'Enter', ctrlKey: true }), true);
  assert.equal(isSubmitShortcut({ key: 'Enter' }), false, 'plain Enter no longer submits — it is a newline');
  assert.equal(isSubmitShortcut({ key: 'Enter', metaKey: true, shiftKey: true }), false, 'Shift+Cmd+Enter excluded');
  assert.equal(isSubmitShortcut({ key: 'Enter', ctrlKey: true, altKey: true }), false, 'Alt+Ctrl+Enter excluded');
  assert.equal(isSubmitShortcut({ key: 'a', metaKey: true }), false, 'wrong key entirely');
  assert.equal(isSubmitShortcut(null), false, 'null event must not throw');
  assert.equal(isSubmitShortcut(undefined), false, 'undefined event must not throw');
});

// (TPT254) canSubmitObjective — the one predicate behind both the Send button and the
// Cmd/Ctrl+Enter handler. Blank text is a valid submit only when the caller opts in via
// allowBlank (a subtask/split tab's first turn); busy always wins.
test('canSubmitObjective: ordinary chat still requires non-blank text', () => {
  assert.equal(canSubmitObjective('Build a calendar', {}), true);
  assert.equal(canSubmitObjective('', {}), false);
  assert.equal(canSubmitObjective('   \n\t ', {}), false, 'whitespace-only is not text');
  assert.equal(canSubmitObjective(null, {}), false, 'missing value must not throw');
});

test('canSubmitObjective: allowBlank lets a subtask tab submit an empty composer', () => {
  assert.equal(canSubmitObjective('', { allowBlank: true }), true);
  assert.equal(canSubmitObjective('  \n ', { allowBlank: true }), true);
  assert.equal(canSubmitObjective('Use three tasks', { allowBlank: true }), true);
});

test('canSubmitObjective: busy refuses both modes — the anti-double-dispatch term', () => {
  assert.equal(canSubmitObjective('', { allowBlank: true, busy: true }), false, 'blank split send no longer self-debounces via a cleared composer');
  assert.equal(canSubmitObjective('Build a calendar', { busy: true }), false);
});

test('submitShortcutLabel: mac shows the glyph combo, non-mac shows the text combo', () => {
  assert.equal(submitShortcutLabel(true), '⌘↵');
  assert.equal(submitShortcutLabel(false), 'Ctrl+Enter');
});

// (C1385) computeTooltipAnchor — decides whether the card button tooltip stays
// left-anchored or flips to right-anchored so it never runs off the viewport's right
// edge. Pure geometry, no DOM.
test('computeTooltipAnchor: tooltip fits from the title\'s left edge → no flip, left-anchored as before', () => {
  const titleRect = { left: 40, right: 160 };
  const result = computeTooltipAnchor(titleRect, 100, 1200);
  assert.deepEqual(result, { flip: false, left: 40, right: null });
});

test('computeTooltipAnchor: card near the right edge, tooltip would overflow → flips, right-anchored to the title\'s right edge', () => {
  const titleRect = { left: 1150, right: 1190 };
  const result = computeTooltipAnchor(titleRect, 100, 1200);
  // 1150 + 100 = 1250 > 1200 - 8 → flips. Right-anchored: 1200 - 1190 = 10.
  assert.equal(result.flip, true);
  assert.equal(result.left, null);
  assert.equal(result.right, 10);
});

test('computeTooltipAnchor: tooltip too wide to fit even right-anchored → clamps to the margin instead of overflowing the left edge', () => {
  const titleRect = { left: 900, right: 1190 };
  // Right-anchoring alone would put the left edge at 1190 - 1190 = 0, inside the margin(8).
  const result = computeTooltipAnchor(titleRect, 1190, 1200);
  assert.equal(result.flip, true);
  assert.equal(result.left, null);
  assert.equal(result.right, 8);
});

test('computeTooltipAnchor: exact boundary (fits exactly at the margin) → no flip', () => {
  const titleRect = { left: 100, right: 200 };
  // left(100) + tipWidth(1092) === viewportWidth(1200) - margin(8) → fits exactly.
  const result = computeTooltipAnchor(titleRect, 1092, 1200);
  assert.equal(result.flip, false);
  assert.equal(result.left, 100);
});

test('computeTooltipAnchor: zero or NaN tooltip width fails open to no-flip rather than mispositioning', () => {
  const titleRect = { left: 1150, right: 1190 };
  assert.deepEqual(computeTooltipAnchor(titleRect, 0, 1200), { flip: false, left: 1150, right: null });
  assert.deepEqual(computeTooltipAnchor(titleRect, NaN, 1200), { flip: false, left: 1150, right: null });
});

// (TPT9624) inPlaceTooltipBox — the board card's full-title tooltip lies on its own title, its
// text over the title's text, and stays inside the visible board.
const BOARD = { left: 200, right: 1272, top: 0, bottom: 800 };
const TIP = { width: 448, height: 50, insetX: 9, insetY: 1 };

test('inPlaceTooltipBox: room on the right → the box starts its inset left of and above the title', () => {
  const title = { left: 300, right: 520, top: 210, bottom: 236 };
  assert.deepEqual(inPlaceTooltipBox(title, TIP, BOARD), { left: 291, top: 209, flip: false });
});

test('inPlaceTooltipBox: the last card of a row → anchored to the title\'s right edge, protruding left', () => {
  const title = { left: 1000, right: 1220, top: 210, bottom: 236 };
  const r = inPlaceTooltipBox(title, TIP, BOARD);
  assert.equal(r.flip, true);
  assert.equal(r.left + TIP.width, 1220 + 9, 'its right edge is the title\'s, plus the inset');
  assert.ok(r.left >= BOARD.left + 8 && r.left + TIP.width <= BOARD.right - 8);
  assert.equal(r.top, 209, 'still on the title line');
});

test('inPlaceTooltipBox: a box that ends exactly at the margin does not flip', () => {
  const title = { left: BOARD.right - 8 - 448 + 9, right: 1200, top: 10, bottom: 36 };
  assert.equal(inPlaceTooltipBox(title, TIP, BOARD).flip, false);
});

test('inPlaceTooltipBox: never past the board\'s left or right edge, even when wider than the room', () => {
  const narrow = { left: 200, right: 640, top: 0, bottom: 800 };
  const title = { left: 400, right: 600, top: 100, bottom: 126 };
  const r = inPlaceTooltipBox(title, TIP, narrow);
  assert.equal(r.flip, true);
  assert.equal(r.left, 208, 'too wide for either anchor: held at the left margin');
  // A title running under the board's right edge anchors at the edge, not past it.
  const under = inPlaceTooltipBox({ left: 1100, right: 1290, top: 100, bottom: 126 }, { ...TIP, width: 200 }, BOARD);
  assert.equal(under.left + 200, BOARD.right - 8);
});

test('inPlaceTooltipBox: near the board\'s bottom edge it lifts only enough to fit', () => {
  const title = { left: 300, right: 520, top: 770, bottom: 796 };
  const r = inPlaceTooltipBox(title, { ...TIP, height: 90 }, BOARD);
  assert.equal(r.top, 800 - 8 - 90);
  const tall = inPlaceTooltipBox(title, { ...TIP, height: 900 }, BOARD);
  assert.equal(tall.top, 8, 'taller than the board: from its top margin');
});

test('inPlaceTooltipBox: unmeasured size and insets count as zero', () => {
  const title = { left: 300, right: 520, top: 210, bottom: 236 };
  assert.deepEqual(inPlaceTooltipBox(title, { width: NaN }, BOARD), { left: 300, top: 210, flip: false });
});

// (TPT346) isRectClipped — the gate that skips a proposal title's hover pill when the card
// already shows the whole (wrapped) title.
test('isRectClipped: a rect fully inside its container is not clipped', () => {
  const card = { top: 100, left: 50, right: 320, bottom: 400 };
  assert.equal(isRectClipped({ top: 120, left: 66, right: 304, bottom: 170 }, card), false);
});

test('isRectClipped: any edge past the container is clipped', () => {
  const card = { top: 100, left: 50, right: 320, bottom: 400 };
  assert.equal(isRectClipped({ top: 120, left: 66, right: 304, bottom: 450 }, card), true, 'bottom');
  assert.equal(isRectClipped({ top: 120, left: 66, right: 360, bottom: 170 }, card), true, 'right');
  assert.equal(isRectClipped({ top: 60, left: 66, right: 304, bottom: 170 }, card), true, 'top');
  assert.equal(isRectClipped({ top: 120, left: 10, right: 304, bottom: 170 }, card), true, 'left');
});

test('isRectClipped: overhang within the tolerance (border box) is not clipped', () => {
  const card = { top: 100, left: 50, right: 320, bottom: 400 };
  assert.equal(isRectClipped({ top: 99.5, left: 50, right: 320.5, bottom: 401 }, card), false);
  assert.equal(isRectClipped({ top: 120, left: 66, right: 304, bottom: 402 }, card, 3), false);
  assert.equal(isRectClipped({ top: 120, left: 66, right: 304, bottom: 402 }, card, 0), true);
});

test('isRectClipped: a missing container or rect is never clipped', () => {
  assert.equal(isRectClipped({ top: 0, left: 0, right: 10, bottom: 10 }, undefined), false);
  assert.equal(isRectClipped(null, { top: 0, left: 0, right: 10, bottom: 10 }), false);
});

// (C1392) loadErrorGuidance()/taskOpenErrorLabel() are the pure source of truth behind
// both renderTaskLoadError() (template.html) and the task-open error banner (task-board.js)
// — this is the mechanical guard that "the browser branch still shows the localhost:4455
// instructions" (the task's own verification criterion), checkable with no DOM.
test('loadErrorGuidance: browser mode names the dev-server command and the :4455 URL', () => {
  const g = loadErrorGuidance({ isElectron: false });
  assert.equal(g.command, TODO_SERVER_CMD);
  assert.ok(g.command.includes('todo-server.js'));
  assert.ok(g.followUp.includes(TODO_SERVER_URL), 'followUp must still name http://localhost:4455/todo.html');
});

test('loadErrorGuidance: Electron mode never tells a packaged-app user to run a dev server', () => {
  const g = loadErrorGuidance({ isElectron: true });
  assert.equal(g.command, null);
  assert.ok(!g.hint.includes('localhost:4455'));
  assert.ok(!g.followUp.includes('localhost:4455'));
});

test('taskOpenErrorLabel: browser variant names both the task id and the :4455 URL, Electron variant names neither', () => {
  const browser = taskOpenErrorLabel({ isElectron: false, taskId: 'C1392' });
  assert.ok(browser.includes('C1392'));
  assert.ok(browser.includes(TODO_SERVER_URL));

  const electron = taskOpenErrorLabel({ isElectron: true, taskId: 'C1392' });
  assert.ok(electron.includes('C1392'));
  assert.ok(!electron.includes(TODO_SERVER_URL));
  assert.ok(!electron.includes('node '), 'Electron label must not suggest running a dev-server command');
});


test('live insertion: provisional punctuation revises across pauses and multiple sentences commit exactly once', () => {
  const el = fakeField('Note: ');
  const live = createLiveInserter(el);
  live.setPartial('Please keep.');
  live.setPartial('Please keep thinking.');
  live.setPartial('Please keep thinking about it');
  live.commit('Please keep thinking about it.');
  live.setPartial('Next sentence.');
  live.setPartial('Next sentence continues');
  live.commit('Next sentence continues.');
  assert.equal(el.value, 'Note: Please keep thinking about it. Next sentence continues. ');
});

test('live insertion: corrections survive revisions and only new words are appended', () => {
  const el = fakeField();
  const live = createLiveInserter(el);
  live.setPartial('Call John.');
  el.value = 'Call Jane!';
  el.selectionStart = el.selectionEnd = el.value.length;
  live.setPartial('Call John tomorrow.');
  live.setPartial('Call John tomorrow morning');
  live.commit('Call John tomorrow morning.');
  assert.equal(el.value, 'Call Jane! tomorrow morning. ');
  live.commit('Thank you.');
  assert.equal(el.value, 'Call Jane! tomorrow morning. Thank you. ');
});

test('live insertion: selections and surrounding text are preserved on ownership loss', () => {
  const el = fakeField('Prefix: ', 8);
  const live = createLiveInserter(el);
  live.setPartial('hello');
  el.selectionStart = 0;
  el.selectionEnd = 6;
  live.commit('hello');
  assert.equal(el.value, 'Prefix: hello');
  assert.equal(el.selectionStart, 0);
  assert.equal(el.selectionEnd, 6);
  live.setPartial('new words');
  assert.equal(el.value, 'Prefix new words: hello', 'append after selection without deleting it');
});

test('live insertion: replacement field containing pending text does not duplicate it', () => {
  const oldEl = fakeField();
  const replacement = fakeField();
  const live = createLiveInserter(oldEl, { resolve: () => replacement });
  live.setPartial('Keep thinking.');
  replacement.value = oldEl.value;
  replacement.selectionStart = replacement.selectionEnd = replacement.value.length;
  oldEl.isConnected = false;
  live.setPartial('Keep thinking about it');
  live.commit('Keep thinking about it.');
  assert.equal(replacement.value, 'Keep thinking about it. ');
});

test('live insertion: shortening and empty partials replace only the owned span', () => {
  const el = fakeField('before  after', 7);
  const live = createLiveInserter(el);
  live.setPartial('hello there.');
  live.setPartial('hello');
  assert.equal(el.value, 'before hello after');
  live.setPartial('');
  assert.equal(el.value, 'before  after');
  live.commit('hello.');
  assert.equal(el.value, 'before hello.  after');
});

// (TPT9279) A real <textarea>: assigning .value moves its caret to the end, which is what the
// helper exists to avoid.
function textarea(value, start, end = start, direction = 'none') {
  const dom = new JSDOM('<textarea></textarea>');
  const el = dom.window.document.querySelector('textarea');
  el.value = value;
  el.setSelectionRange(start, end, direction);
  return el;
}

test('(TPT9279) setValueKeepingCaret: an upload swap keeps the caret on the text it was on', () => {
  const before = 'see ![img](blob:x/1) now';
  const after = 'see ![img](http://h/api/projects/2/images/5) now';
  const delta = after.length - before.length;
  const caretAfterRef = before.indexOf(' now');
  let el = textarea(before, caretAfterRef);
  assert.equal(setValueKeepingCaret(el, after), true);
  assert.equal(el.value, after);
  assert.deepEqual([el.selectionStart, el.selectionEnd], [caretAfterRef + delta, caretAfterRef + delta], 'after the swap: moved by its length change');
  el = textarea(before, 2);
  setValueKeepingCaret(el, after);
  assert.deepEqual([el.selectionStart, el.selectionEnd], [2, 2], 'before the swap: unmoved');
  el = textarea(before, before.indexOf('x/1'));
  setValueKeepingCaret(el, after);
  assert.deepEqual([el.selectionStart, el.selectionEnd], Array(2).fill(after.indexOf(') now')), 'inside the swapped span: at its new end');
  el = textarea(before, 1, before.length - 1, 'backward');
  setValueKeepingCaret(el, after);
  assert.deepEqual([el.selectionStart, el.selectionEnd, el.selectionDirection], [1, after.length - 1, 'backward'], 'a selection around it grows with it');
});

test('(TPT9279) setValueKeepingCaret: removed placeholders keep the caret between its letters; an unchanged value is left alone', () => {
  let el = textarea('ab![img](blob:x/2)cd', 'ab![img](blob:x/2)c'.length);
  assert.equal(setValueKeepingCaret(el, 'abcd'), true);
  assert.deepEqual([el.selectionStart, el.selectionEnd], [3, 3]);
  el = textarea('a![img](blob:1)b![img](blob:2)c', 'a![img](blob:1)b'.length);
  setValueKeepingCaret(el, 'abc');
  assert.deepEqual([el.selectionStart, el.selectionEnd], [2, 2], 'two removals around the caret: still after b');
  el = textarea('same', 1, 3);
  assert.equal(setValueKeepingCaret(el, 'same'), false);
  assert.deepEqual([el.selectionStart, el.selectionEnd], [1, 3]);
});

test('(TPT9279) after a swap the next insertAtCursor() lands at the caret, not at the end', (t) => {
  const el = textarea('Look at this and tell me', 'Look at this '.length);
  // insertAtCursor() fires its input event with the global Event: use the textarea's own.
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'Event');
  Object.defineProperty(globalThis, 'Event', { value: el.ownerDocument.defaultView.Event, configurable: true, writable: true });
  t.after(() => Object.defineProperty(globalThis, 'Event', prior));
  insertAtCursor(el, '![img](blob:x/1)');
  setValueKeepingCaret(el, el.value.replace('blob:x/1', '/api/projects/2/images/5'));
  insertAtCursor(el, '![img](blob:x/2)');
  assert.equal(el.value, 'Look at this ![img](/api/projects/2/images/5)![img](blob:x/2)and tell me');
  // Assigning the value directly would have sent the second image to the end.
  const plain = textarea('Look at this ![img](blob:x/1)and tell me', 'Look at this ![img](blob:x/1)'.length);
  plain.value = plain.value.replace('blob:x/1', '/api/projects/2/images/5');
  insertAtCursor(plain, '![img](blob:x/2)');
  assert.ok(plain.value.endsWith('and tell me![img](blob:x/2)'));
});
