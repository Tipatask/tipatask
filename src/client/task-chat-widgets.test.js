import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { Window } from 'happy-dom';
import * as filePreview from './chat-file-preview.js';

// The task chat window's widgets, driven for real: task-chat.js runs in a vm against a
// happy-dom document with its collaborators stubbed (same approach as task-merge.test.js), the
// pure model and the WS type tables are the real ones. Frames go in through the fake socket's
// onmessage, clicks through the DOM, and what the window sends is read off the wsSend spy.
const source = readFileSync(new URL('./task-chat.js', import.meta.url), 'utf8');
const clipboardSource = readFileSync(new URL('./clipboard-write.js', import.meta.url), 'utf8');
const model = await import('./task-chat-model.js');
const { WS_SEND_TYPES, WS_RECV_TYPES } = await import('./ws-client.js');
const { createLiveInserter, setValueKeepingCaret } = await import('./utils.js');
const voiceHelpers = {
  ...await import('./voice-errors.js'),
  ...await import('./voice-model-state.js'),
  ...await import('./voice-report.js'),
  ...await import('./voice-devices.js'),
  ...await import('./voice-silence.js'),
  ...await import('./voice-shortcut.js'),
  ...await import('./voice-mode.js'),
  ...await import('./voice-widget.js'),
  ...await import('./pcm.js'),
};
const recorderSource = readFileSync(new URL('./audio-recorder.js', import.meta.url), 'utf8');

const DIALOG = {
  id: 'dlg-1',
  question: 'Where should it go?',
  options: [{ label: 'Current sprint', description: 'Same priority' }, { label: 'Backlog', description: '' }],
  multi: false,
};
const TASK = { id: 'TPT9', title: 'New task', description: 'Body', status: 'pending', tags: ['feature'], dependencies: [] };

function harness(t, { topLayer = () => true, draftStorage = new Map(), projectPath = '/projects/alpha', voice = false } = {}) {
  const window = new Window();
  t.after(() => window.happyDOM.close());
  const sent = [];
  const opened = [];
  const sockets = [];
  const uploads = { menus: [], drops: [], pastes: [] };
  const recordings = [];
  const toasts = [];
  // (TPT9551) The Model pickers: what each draw was given, the pick handler each mount received,
  // and the levels the agent menus remember (agent-pick-memory.js lastAgentPick()).
  const pickers = [];
  const onPicks = new Map();
  const remembered = {};
  let locale = 'en';
  let currentProjectPath = projectPath;
  class FakeSocket {
    constructor(url) { this.url = url; this.readyState = 1; sockets.push(this); }
    close() { this.readyState = 3; }
  }
  FakeSocket.OPEN = 1;
  const env = {
    window, document: window.document, WebSocket: FakeSocket, console,
    localStorage: {
      getItem: key => draftStorage.get(key) ?? null,
      setItem: (key, value) => draftStorage.set(key, String(value)),
      removeItem: key => draftStorage.delete(key),
    },
    requestAnimationFrame: (fn) => { fn(); return 1; }, cancelAnimationFrame: () => {},
    setTimeout: () => 1, clearTimeout: () => {},
    fetch: async () => ({ ok: false }),
    Promise, JSON, Map, Set, WeakMap, Array, String, Number, Math,
    buildWsUrl: id => `ws://test/?taskId=${id}`,
    wsSend: (_ws, type, payload) => sent.push({ type, ...payload }),
    WS_SEND_TYPES, WS_RECV_TYPES,
    renderMarkdown: text => `<p>${text}</p>`,
    escapeAttr: value => String(value ?? '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
    autoGrowTextarea: () => {},
    projectHeader: () => ({ 'x-tipatask-project': currentProjectPath }), showToast: () => {},
    modelLabel: (_id, value) => value,
    CHAT_BUBBLE_SVG: '<svg class="chat-bubble"></svg>',
    state: { objectiveProviders: [], objectiveModel: '' },
    showActionConfirm: async () => true,
    // (TPT9583) The × dialog names Option or Alt for asking again (task-chat-launch-dom-runner.mjs drives it).
    isMacPlatform: () => false,
    createPreviewDrawer: () => ({ destroy() {} }),
    ...filePreview,
    activateDialogFocus: () => ({ close() {}, focusFirst() {}, isTop: topLayer }),
    // English reads as the bare key; any other locale is prefixed, so a relabel is visible.
    t: (key, params) => (locale === 'en' ? '' : `${locale}:`) + (params ? `${key}:${Object.values(params).join(',')}` : key),
    getLocale: () => locale,
    renderCard: (task, opts) => `<div class="card card--preview" data-preview-task="${task.id}" data-opts="${opts.preview}">${task.title}</div>`,
    openTaskEditModal: async (key, callbacks) => { opened.push({ key, callbacks }); },
    // (TPT473) The shared Embed control and uploads: markup only, and the options each wiring
    // call received, so a test can play an upload's callbacks.
    embedMenuHtml: () => '<div class="embed-menu-wrap"><button type="button" class="embed-menu-trigger"><span class="embed-menu-label"></span></button></div>',
    attachEmbedMenu: (wrap, textarea, opts) => uploads.menus.push({ wrap, textarea, opts }),
    attachFileDrop: (target, textarea, opts) => uploads.drops.push({ target, textarea, opts }),
    attachImagePaste: (textarea, _ws, opts) => uploads.pastes.push({ textarea, opts }),
    closeOpenEmbedMenu: () => {},
    // (TPT9410) The composer's attachment strip: the real one is covered by attachment-strip.test.js.
    renderAttachmentStrip: () => null,
    setValueKeepingCaret,
    attachAudioRecorder: () => null,
    // (TPT9551) The shared agent picker, as markup that shows what it was drawn with: the real one
    // runs in task-chat-launch-dom-runner.mjs. A test picks through the mount's onPick (pick()).
    EFFORT_LEVELS: ['low', 'medium', 'high', 'max'],
    lastAgentPick: agent => ({ ...remembered[agent] }),
    objectiveAgentOptions: list => list.map(p => ({ id: p.id, label: p.label, disabled: !p.available })),
    objectiveAgentMenu: (list, { agent, model, effort }) => ({ agents: list.map(p => p.id), agent, model, effort, composer: true }),
    renderAgentPicker: (name, agent, disabled, options, _piModel, { menu, triggerClass } = {}) => {
      pickers.push({ name, agent, disabled, options, menu });
      return `<div class="agent-picker${disabled ? ' agent-picker--disabled' : ''}" data-name="${name}" data-agent="${agent}"`
        + ` data-model="${menu.model}" data-effort="${menu.effort ?? ''}"><button type="button" class="agent-picker-trigger ${triggerClass}"`
        + `${disabled ? ' disabled' : ''}></button></div>`;
    },
    mountAgentPicker: (picker, { labelId, triggerId, hint, onPick }) => {
      const trigger = picker.querySelector('.agent-picker-trigger');
      trigger.id = triggerId;
      trigger.setAttribute('aria-labelledby', `${labelId} ${triggerId}`);
      trigger.title = hint;
      onPicks.set(picker.dataset.name, onPick);
      return trigger;
    },
    closeOpenAgentPicker: () => {},
    ...model,
  };
  if (voice) {
    const track = { stopped: false, stop() { this.stopped = true; } };
    class Recorder extends window.EventTarget {
      state = 'inactive';
      mimeType = 'audio/webm';
      start() { this.state = 'recording'; }
      stop() { this.state = 'inactive'; this.dispatchEvent(new window.Event('stop')); }
    }
    Object.assign(env, voiceHelpers, {
      createLiveInserter,
      pureMatchesVoiceShortcut: voiceHelpers.matchesVoiceShortcut,
      pureVoiceShortcutLabel: voiceHelpers.voiceShortcutLabel,
      navigator: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track] }) } },
      MediaRecorder: Recorder, Blob, CustomEvent: window.CustomEvent, Event: window.Event,
      showToast: message => toasts.push(message),
      api: { transcribeAudio: async () => ({ transcript: 'Fallback speech.' }) },
      createVoiceStream: callbacks => {
        const stream = { ...callbacks, start() {}, stop: async () => ({ micPeak: 1 }) };
        recordings.push(stream);
        return stream;
      },
      track,
    });
  }
  vm.createContext(env);
  // The real clipboard write (clipboard-write.js), run in this context: its defaults read this
  // window's document and the test's `navigator` and `console` when a Copy button is pressed.
  env.writeClipboardText = vm.runInContext(
    `(() => {\n${clipboardSource.replace(/^export /gm, '')}\nreturn writeClipboardText;\n})()`, env);
  if (voice) {
    // Run the real inserter in this DOM's realm so its input events use the matching Event.
    env.createLiveInserter = vm.runInContext(`(${createLiveInserter.toString()})`, env);
    vm.runInContext(recorderSource.replace(/^import [\s\S]*?;\n/gm, '').replace(/^export /gm, ''), env);
  }
  vm.runInContext(source.replace(/^import [\s\S]*?;\n/gm, '').replace(/^export /gm, ''), env);
  const doc = window.document;
  const feed = frame => sockets.at(-1).onmessage({ data: JSON.stringify(frame) });
  // A fresh chat, started from its gate, whose first turn (the agent's introduction) has finished.
  const start = () => {
    env.open('TPT1');
    feed({ type: 'config', objectiveProviders: [] });
    click(doc.querySelector('.task-chat-start-go'));
    feed({ type: 'data', data: 'Hello.' });
    feed({ type: 'chat-ready' });
    sent.length = 0;
  };
  const turn = (text = 'Go on') => {
    doc.querySelector('.task-chat-input').value = text;
    env.sendMessage();
    sent.length = 0;
  };
  const setLocale = (lang) => { locale = lang; };
  const setProjectPath = (path) => { currentProjectPath = path; };
  // (TPT9551) A pick on a Model picker ('taskChatModel' in the composer, 'taskChatStartModel' on
  // the gate): the agent, and the model and effort the picked row carries.
  const pick = (name, agent, extra) => onPicks.get(name)(agent, { piModel: null, ...extra });
  const picker = name => doc.querySelector(`.agent-picker[data-name="${name}"]`);
  return { env, doc, sent, opened, sockets, uploads, recordings, toasts, pickers, remembered, feed, start, turn, setLocale, setProjectPath,
    pick, picker, $: sel => doc.querySelector(sel), $$: sel => [...doc.querySelectorAll(sel)] };
}

function click(el) { el.dispatchEvent(new el.ownerDocument.defaultView.MouseEvent('click', { bubbles: true })); }
function change(el) { el.dispatchEvent(new el.ownerDocument.defaultView.Event('change', { bubbles: true })); }

// An assistant turn that ends with the dialog above.
function askDialog(h) {
  h.turn();
  h.feed({ type: 'data', data: 'Pick one.\n\n```ask_user\n{"question":"Where should it go?"}\n```' });
  h.feed({ type: 'task-chat-dialog', taskKey: 'TPT1', dialog: DIALOG });
}

function typeDraft(h, text) {
  const input = h.$('.task-chat-input');
  input.value = text;
  input.dispatchEvent(new h.doc.defaultView.Event('input', { bubbles: true }));
}

const drainVoice = () => new Promise(resolve => setImmediate(resolve));

for (const kind of ['task', 'project']) {
  test(`${kind} chat voice preserves typing through streaming and fallback without sending`, async t => {
    const h = harness(t, { voice: true });
    if (kind === 'task') h.start();
    else {
      h.env.fetch = async () => ({ ok: true, json: async () => ({ config: { API_PROJECT_ID: '2' } }) });
      await h.env.openProjectChat();
      h.feed({ type: 'config', objectiveProviders: [] });
      click(h.$('.task-chat-start-go'));
      h.feed({ type: 'chat-ready' });
      h.sent.length = 0;
    }
    const input = h.$('.task-chat-input');
    const recorder = input.__voiceRecorder;
    const mic = h.$('.audio-rec-btn');
    assert.ok(recorder);
    assert.equal(mic.disabled, false);
    assert.equal(mic.title, mic.getAttribute('aria-label'));
    typeDraft(h, 'Typed: ');
    input.setSelectionRange(input.value.length, input.value.length);
    await recorder.start();
    const stream = h.recordings.at(-1);
    stream.onPartial('Hello');
    assert.equal(input.value, 'Typed: Hello');
    stream.onPartial('Hello world');
    assert.equal(input.value, 'Typed: Hello world');
    stream.onFinal('Hello world.');
    recorder.stop();
    await drainVoice();
    assert.equal(input.value, 'Typed: Hello world. ');
    await recorder.start();
    h.recordings.at(-1).onPartial('Fallback');
    recorder.stop();
    await drainVoice();
    assert.equal(input.value, 'Typed: Hello world. Fallback speech. ');
    assert.deepEqual(h.sent, [], 'transcripts never submit a chat message');
    h.env.close();
    if (kind === 'task') h.env.open('TPT1');
    else await h.env.openProjectChat();
    assert.equal(h.$('.task-chat-input').value, 'Typed: Hello world. Fallback speech. ', 'voice uses normal draft persistence');
  });
}

test('chat voice locks through connection, gate, reply and model availability; labels relocalize', async t => {
  const h = harness(t, { voice: true });
  h.env.open('TPT1');
  const mic = h.$('.audio-rec-btn');
  const recorder = h.$('.task-chat-input').__voiceRecorder;
  assert.equal(mic.disabled, true);
  h.feed({ type: 'config', objectiveProviders: [] });
  await recorder.start();
  assert.equal(h.recordings.length, 0);
  click(h.$('.task-chat-start-go'));
  assert.equal(mic.disabled, true);
  h.feed({ type: 'chat-ready' });
  assert.equal(mic.disabled, false);
  h.env.setVoiceInputAvailability('local', [], 'missing');
  assert.equal(mic.disabled, true);
  await recorder.start();
  assert.equal(h.recordings.length, 0);
  assert.match(h.toasts.at(-1), /voice.errEngineUnavailable/);
  h.env.setVoiceInputAvailability('cloud', [], '');
  assert.equal(mic.disabled, false);
  h.turn();
  h.env.setVoiceInputAvailability('cloud', [], '');
  assert.equal(mic.disabled, true, 'availability updates preserve reply lock');
  h.feed({ type: 'chat-ready' });
  assert.equal(mic.disabled, false);
  h.setLocale('uk');
  h.doc.dispatchEvent(new h.env.window.Event('tiptask:reload'));
  assert.match(mic.title, /^uk:voice.record/);
  assert.equal(mic.title, mic.getAttribute('aria-label'));
  h.sockets.at(-1).onclose();
  assert.equal(mic.disabled, true);
});

test('voice shortcut targets chat controls, excludes hidden panes and stops active capture first', async t => {
  const h = harness(t, { voice: true });
  h.start();
  const input = h.$('.task-chat-input');
  const recorder = input.__voiceRecorder;
  const other = h.doc.createElement('textarea');
  other.id = 'chat-input';
  other.__voiceRecorder = { toggle() {} };
  h.doc.body.append(other);
  typeDraft(h, 'Draft');
  h.$('.task-chat-send').focus();
  assert.equal(h.env.resolveVoiceTarget(), recorder);
  input.focus();
  assert.equal(h.env.resolveVoiceTarget(), recorder);
  h.$('.audio-rec-btn').focus();
  assert.equal(h.env.resolveVoiceTarget(), recorder);
  await recorder.start();
  other.focus();
  assert.equal(h.env.resolveVoiceTarget(), recorder, 'active mic outranks another focused field');
  recorder.stop();
  await drainVoice();
  h.$('.task-chat-modal').hidden = true;
  other.blur();
  assert.equal(h.env.resolveVoiceTarget(), other.__voiceRecorder);
});

test('permission denial and close during permission prompt leave no capture or crossed draft', async t => {
  const h = harness(t, { voice: true });
  h.start();
  const recorder = h.$('.task-chat-input').__voiceRecorder;
  h.env.navigator.mediaDevices.getUserMedia = async () => { throw new Error('denied'); };
  await recorder.start();
  assert.equal(h.recordings.length, 0);
  assert.equal(h.toasts.at(-1), 'voice.micDenied');
  let grant;
  h.env.navigator.mediaDevices.getUserMedia = () => new Promise(resolve => { grant = resolve; });
  const start = recorder.start();
  await drainVoice();
  h.$('.task-chat-close').focus();
  assert.equal(h.env.resolveVoiceTarget(), recorder, 'permission-pending capture keeps shortcut priority');
  h.env.close();
  h.env.open('TPT2');
  grant({ getTracks: () => [h.env.track] });
  await start;
  assert.equal(h.env.track.stopped, true);
  assert.equal(h.recordings.length, 0);
  assert.equal(h.$('.task-chat-input').value, '');
});

test('closing chat stops capture and rejects delayed streaming and batch results after reopening', async t => {
  const h = harness(t, { voice: true });
  h.start();
  typeDraft(h, 'Original draft');
  const input = h.$('.task-chat-input');
  await input.__voiceRecorder.start();
  const stream = h.recordings.at(-1);
  let finishDrain;
  stream.stop = () => new Promise(resolve => { finishDrain = resolve; });
  input.__voiceRecorder.stop();
  await input.__voiceRecorder.start();
  assert.equal(h.recordings.length, 1, 'shortcut cannot start another capture while draining');
  h.env.close();
  assert.equal(h.env.track.stopped, true);
  h.env.open('TPT2');
  typeDraft(h, 'Other draft');
  stream.onPartial('Late partial');
  stream.onFinal('Late final');
  finishDrain({ micPeak: 1 });
  await drainVoice();
  assert.equal(input.value, 'Original draft');
  assert.equal(h.$('.task-chat-input').value, 'Other draft');
  h.env.close();
  h.start();
  let finishBatch;
  h.env.api.transcribeAudio = () => new Promise(resolve => { finishBatch = resolve; });
  const sameChatInput = h.$('.task-chat-input');
  await sameChatInput.__voiceRecorder.start();
  sameChatInput.__voiceRecorder.stop();
  await drainVoice();
  h.env.close();
  h.env.open('TPT1');
  finishBatch({ transcript: 'Late batch' });
  await drainVoice();
  assert.equal(h.$('.task-chat-input').value, 'Original draft', 'even reopening the same chat rejects stale results');
});

test('hiding embedded Chat pane stops capture and preserves its draft', async t => {
  const h = harness(t, { voice: true });
  const host = h.doc.createElement('div');
  h.doc.body.append(host);
  const pane = h.env.mount(host, 'TPT1');
  h.feed({ type: 'config', objectiveProviders: [] });
  click(h.$('.task-chat-start-go'));
  h.feed({ type: 'chat-ready' });
  const input = h.$('.task-chat-input');
  typeDraft(h, 'Keep ');
  input.setSelectionRange(input.value.length, input.value.length);
  await input.__voiceRecorder.start();
  pane.hide();
  await drainVoice();
  assert.equal(h.env.track.stopped, true);
  assert.equal(input.value, 'Keep Fallback speech. ');
  pane.show();
  assert.equal(h.$('.task-chat-input'), input);
  pane.dispose();
});

test('task and project drafts survive reopening and reload without crossing projects', async (t) => {
  const storage = new Map();
  const h = harness(t, { draftStorage: storage });
  h.env.open('TPT1');
  typeDraft(h, 'Task draft');
  h.env.close();

  h.env.fetch = async () => ({ ok: true, json: async () => ({ config: { API_PROJECT_ID: '2' } }) });
  await h.env.openProjectChat();
  assert.equal(h.$('.task-chat-input').value, '', 'project chat has its own draft');
  typeDraft(h, 'Project draft');
  h.env.close();

  h.env.open('TPT1');
  assert.equal(h.$('.task-chat-input').value, 'Task draft', 'same task restores after closing');
  h.env.close();
  h.env.open('TPT2');
  assert.equal(h.$('.task-chat-input').value, '', 'another task in the same project stays empty');
  h.env.close();
  h.setProjectPath('/projects/beta');
  h.env.open('TPT1');
  assert.equal(h.$('.task-chat-input').value, '', 'same task key in another project stays empty');
  h.env.close();
  h.env.fetch = async () => ({ ok: true, json: async () => ({ config: { API_PROJECT_ID: '3' } }) });
  await h.env.openProjectChat();
  assert.equal(h.$('.task-chat-input').value, '', 'another project chat stays empty');
  h.env.close();

  const reloaded = harness(t, { draftStorage: storage });
  reloaded.env.open('TPT1');
  assert.equal(reloaded.$('.task-chat-input').value, 'Task draft', 'task draft survives renderer reload');
  reloaded.env.close();
  reloaded.env.fetch = async () => ({ ok: true, json: async () => ({ config: { API_PROJECT_ID: '2' } }) });
  await reloaded.env.openProjectChat();
  assert.equal(reloaded.$('.task-chat-input').value, 'Project draft', 'project draft survives renderer reload');
});

test('sending clears persisted draft; an aborted turn stores returned text again', (t) => {
  const storage = new Map();
  const h = harness(t, { draftStorage: storage });
  h.start();
  typeDraft(h, 'Please check this');
  assert.equal([...storage.keys()].filter(key => key.startsWith('tipatask-task-chat-draft:')).length, 1);
  h.env.sendMessage();
  assert.equal([...storage.keys()].filter(key => key.startsWith('tipatask-task-chat-draft:')).length, 0);
  h.feed({ type: 'generation-aborted' });
  assert.equal(h.$('.task-chat-input').value, 'Please check this');
  assert.equal([...storage.values()].includes('Please check this'), true, 'abort restores persistent draft');
  h.env.close();

  const reloaded = harness(t, { draftStorage: storage });
  reloaded.env.open('TPT1');
  assert.equal(reloaded.$('.task-chat-input').value, 'Please check this');
  reloaded.feed({ type: 'chat-history-reset', running: false,
    messages: [{ role: 'user', content: 'seed', seed: true }, { role: 'assistant', content: 'Hello.' }] });
  reloaded.feed({ type: 'config', objectiveProviders: [] });
  reloaded.env.sendMessage();
  assert.equal(reloaded.sent.at(-1).type, 'task-chat-message');
  assert.equal([...storage.keys()].filter(key => key.startsWith('tipatask-task-chat-draft:')).length, 0);
});

test('a dialog frame draws a locked form mid-turn that opens when the turn ends', (t) => {
  const h = harness(t);
  h.start();
  askDialog(h);
  const dialog = h.$('.task-chat-widget--dialog');
  assert.ok(dialog, 'the dialog is drawn in the widgets slot');
  assert.ok(dialog.closest('.task-chat-widgets'));
  assert.equal(dialog.dataset.state, 'waiting');
  assert.equal(dialog.disabled, true);
  assert.doesNotMatch(h.$('.task-chat-msg--assistant:last-of-type .task-chat-body').innerHTML, /ask_user/, 'the fence is not shown as text');

  h.feed({ type: 'chat-ready' });
  assert.equal(dialog.dataset.state, 'open');
  assert.equal(dialog.disabled, false);
  assert.equal(h.$('.task-chat-dialog-submit').disabled, true, 'nothing picked yet');
  assert.equal(h.$('.task-chat-widget--dialog'), dialog, 'the same element — picks made so far survive');
});

test('picking an option and submitting sends task-chat-answer and locks the dialog with the pick — no user bubble under it', (t) => {
  const h = harness(t);
  h.start();
  askDialog(h);
  h.feed({ type: 'chat-ready' });
  const users = () => h.$$('.task-chat-msg--user').length;
  const before = users();
  const dialog = h.$('.task-chat-widget--dialog');
  const radios = h.$$('.task-chat-dialog-options input[type="radio"]');
  radios[1].checked = true;
  change(radios[1]);
  const submit = h.$('.task-chat-dialog-submit');
  assert.equal(submit.disabled, false);
  click(submit);

  assert.deepEqual(h.sent, [{ type: 'task-chat-answer', dialogId: 'dlg-1', selected: [1], model: undefined, effort: null }]);
  assert.equal(dialog.dataset.state, 'answered');
  assert.equal(dialog.disabled, true);
  assert.equal(submit.hidden, true);
  assert.equal(h.$('.task-chat-dialog-state').textContent, 'taskChat.dialog.answered');
  assert.deepEqual(h.$$('.task-chat-dialog-options input').filter(i => i.checked).map(i => i.value), ['1']);
  assert.equal(users(), before, 'the dialog is the answer — no user turn repeats it');
  const reply = dialog.closest('.task-chat-msg').nextElementSibling;
  assert.ok(reply.classList.contains('task-chat-msg--streaming'), 'the reply follows the dialog directly');
  assert.equal(h.$('.task-chat-send').hidden, true);

  click(submit);
  assert.equal(h.sent.length, 1, 'a locked dialog sends nothing more');

  h.feed({ type: 'data', data: 'Moved to the backlog.' });
  h.feed({ type: 'chat-ready' });
  assert.equal(users(), before, 'nor once the reply is in');
  assert.equal(dialog.dataset.state, 'answered');
});

test('the free-text Other answers a single-choice dialog on its own; a multi-choice dialog combines picks', (t) => {
  const h = harness(t);
  h.start();
  askDialog(h);
  h.feed({ type: 'chat-ready' });
  const users = () => h.$$('.task-chat-msg--user').length;
  const before = users();
  // Typed or dictated: either way the field gets input events.
  const other = h.$('.task-chat-dialog-other');
  const long = 'The sprint after next, once the API half has landed and the board work is split out';
  other.value = long;
  other.dispatchEvent(new h.doc.defaultView.Event('input', { bubbles: true }));
  assert.equal(h.$('.task-chat-dialog-options input[value="other"]').checked, true, 'typing selects Other');
  click(h.$('.task-chat-dialog-submit'));
  assert.deepEqual(h.sent, [{ type: 'task-chat-answer', dialogId: 'dlg-1', selected: [], other: long, model: undefined, effort: null }]);
  assert.equal(users(), before, 'no user bubble repeats the free text');
  const freeText = h.$('.task-chat-dialog-other-answer');
  assert.equal(freeText.hidden, false);
  assert.equal(freeText.textContent, long, 'the dialog shows the whole answer');
  assert.equal(other.hidden, true, 'in place of the one-line input');

  h.feed({ type: 'data', data: 'And which?' });
  h.feed({ type: 'task-chat-dialog', taskKey: 'TPT1', dialog: { ...DIALOG, id: 'dlg-2', multi: true } });
  h.feed({ type: 'chat-ready' });
  h.sent.length = 0;
  const second = h.$$('.task-chat-widget--dialog').at(-1);
  const boxes = [...second.querySelectorAll('input[type="checkbox"]')];
  assert.equal(boxes.length, 3);
  assert.notEqual(boxes[0].name, h.$$('.task-chat-widget--dialog')[0].querySelector('input').name, 'each dialog is its own input group');
  for (const box of boxes.slice(0, 2)) { box.checked = true; change(box); }
  click(second.querySelector('.task-chat-dialog-submit'));
  assert.deepEqual(h.sent, [{ type: 'task-chat-answer', dialogId: 'dlg-2', selected: [0, 1], model: undefined, effort: null }]);
  assert.equal(second.dataset.state, 'answered');
  assert.deepEqual(boxes.map(box => box.checked), [true, true, false]);
  assert.equal(users(), before);
});

test('an answer the server refuses is taken back and the dialog opens again', (t) => {
  const h = harness(t);
  h.start();
  askDialog(h);
  h.feed({ type: 'chat-ready' });
  const radios = h.$$('.task-chat-dialog-options input[type="radio"]');
  radios[0].checked = true;
  change(radios[0]);
  const users = () => h.$$('.task-chat-msg--user').length;
  const before = users();
  click(h.$('.task-chat-dialog-submit'));
  assert.equal(users(), before, 'the answer is the locked dialog, not a user turn');
  assert.equal(h.$('.task-chat-widget--dialog').dataset.state, 'answered');

  h.feed({ type: 'error', message: 'That dialog is already answered.' });
  assert.equal(users(), before);
  assert.equal(h.$('.task-chat-msg--streaming'), null, 'the optimistic reply is gone');
  const dialog = h.$('.task-chat-widget--dialog');
  assert.equal(dialog.dataset.state, 'open');
  assert.equal(h.$('.task-chat-dialog-submit').disabled, false, 'the pick is still there to resend');
  assert.match(h.$('.task-chat-msg--error').textContent, /already answered/);
  assert.equal(h.$('.task-chat-send').hidden, false);
});

test('stopping the answer turn re-opens the dialog and does not put the answer into the input', (t) => {
  const h = harness(t);
  h.start();
  askDialog(h);
  h.feed({ type: 'chat-ready' });
  const users = () => h.$$('.task-chat-msg--user').length;
  const before = users();
  const radios = h.$$('.task-chat-dialog-options input[type="radio"]');
  radios[0].checked = true;
  change(radios[0]);
  click(h.$('.task-chat-dialog-submit'));
  h.feed({ type: 'objective-progress', stage: 'spawned' });
  h.feed({ type: 'generation-aborted' });
  assert.equal(h.$('.task-chat-widget--dialog').dataset.state, 'open');
  assert.equal(h.$('.task-chat-input').value, '');
  assert.equal(h.$('.task-chat-msg--streaming'), null);
  assert.equal(users(), before, 'no stray bubble, and the typed turn before it is kept');
  assert.equal(h.$('.task-chat-dialog-submit').disabled, false, 'the pick is still there to resend');
});

for (const ending of ['generation-aborted', 'objective-error']) {
  test(`${ending} on a dropped answer after a reattach reopens its dialog without a bubble`, (t) => {
    const h = harness(t);
    h.env.open('TPT1');
    h.feed({
      type: 'chat-history-reset',
      running: true,
      messages: [
        { role: 'user', content: 'seed', seed: true },
        { role: 'assistant', content: 'Pick.', dialogs: [{ ...DIALOG, answer: { selected: [], indexes: [], other: 'Next week' } }], tools: [], taskEvents: [] },
        { role: 'user', content: 'Answer to "Where should it go?": Next week', dialogAnswer: { dialogId: 'dlg-1', selected: [], indexes: [], other: 'Next week' } },
      ],
    });
    h.feed({ type: 'config', objectiveProviders: [] });
    const dialog = h.$('.task-chat-widget--dialog');
    assert.equal(h.$$('.task-chat-msg--user').length, 0, 'the answer turn is not drawn');
    assert.equal(dialog.dataset.state, 'answered');
    assert.equal(h.$('.task-chat-dialog-other-answer').textContent, 'Next week');
    assert.ok(h.$('.task-chat-msg--streaming'), 'the running reply to it');

    h.feed({ type: ending, droppedUserTurn: true, reason: 'cli-error:error_during_execution' });
    assert.equal(dialog.dataset.state, 'open');
    assert.equal(h.$$('.task-chat-msg--user').length, 0);
    assert.equal(h.$('.task-chat-msg--streaming'), null);
    assert.equal(h.$('.task-chat-input').value, '', 'nothing to retype');
    const other = h.$('.task-chat-dialog-other');
    assert.equal(other.hidden, false, 'the free text is back in its input');
    assert.equal(other.value, 'Next week');
    assert.equal(h.$('.task-chat-dialog-other-answer').hidden, true);
  });
}

for (const kind of ['task', 'project']) {
  test(`a flagged failure in ${kind} chat reopens an accepted answer and can resend it`, async t => {
    const h = harness(t);
    if (kind === 'task') h.start();
    else {
      h.env.fetch = async () => ({ ok: true, json: async () => ({ config: { API_PROJECT_ID: '2' } }) });
      await h.env.openProjectChat();
      h.feed({ type: 'config', objectiveProviders: [] });
      await new Promise(resolve => setImmediate(resolve));
      click(h.$('.task-chat-start-go'));
      h.feed({ type: 'chat-ready' });
      h.sent.length = 0;
    }
    askDialog(h);
    h.feed({ type: 'chat-ready' });
    const users = h.$$('.task-chat-msg--user').length;
    const radio = h.$('.task-chat-dialog-options input[type="radio"]');
    radio.checked = true;
    change(radio);
    click(h.$('.task-chat-dialog-submit'));
    h.feed({ type: 'objective-progress', stage: 'spawned' });
    h.feed({ type: 'data', data: 'Partial reply that failed' });
    h.feed({ type: 'objective-error', provider: 'claude', reason: 'stream-idle-timeout', droppedUserTurn: true });
    assert.equal(h.$('.task-chat-widget--dialog').dataset.state, 'open');
    assert.equal(h.$('.task-chat-msg--streaming'), null);
    assert.equal(h.$$('.task-chat-msg--user').length, users, 'answer has no bubble; preceding typed turn stays');
    assert.equal(h.$('.task-chat-input').value, '');
    assert.equal(h.$('.task-chat-dialog-submit').disabled, false);
    assert.match(h.$('.task-chat-msg--error').textContent, /stream-idle-timeout/);
    assert.equal(h.$('.task-chat-messages').textContent.includes('Partial reply that failed'), false);
    h.sent.length = 0;
    click(h.$('.task-chat-dialog-submit'));
    assert.deepEqual(h.sent, [{ type: 'task-chat-answer', dialogId: 'dlg-1', selected: [0], model: undefined, effort: null }]);
    assert.equal(h.$('.task-chat-widget--dialog').dataset.state, 'answered');
  });
}

for (const provider of ['codex', 'pi']) {
  test(`an unflagged ${provider} failure keeps the accepted dialog answer`, t => {
    const h = harness(t);
    h.start();
    askDialog(h);
    h.feed({ type: 'chat-ready' });
    const radio = h.$('.task-chat-dialog-options input[type="radio"]');
    radio.checked = true;
    change(radio);
    click(h.$('.task-chat-dialog-submit'));
    h.feed({ type: 'objective-progress', stage: 'spawned' });
    h.feed({ type: 'objective-error', provider, reason: 'Network unavailable' });
    assert.equal(h.$('.task-chat-widget--dialog').dataset.state, 'answered');
    assert.equal(h.$('.task-chat-input').value, '');
    assert.equal(h.$$('.task-chat-msg--user').length, 1, 'only the preceding typed message is shown');
    assert.match(h.$('.task-chat-msg--error').textContent, /Network unavailable/);
  });
}

for (const draft of ['', 'New draft']) {
  test(`a flagged typed-turn failure restores its composer text without overwriting draft (${draft})`, t => {
    const storage = new Map();
    const h = harness(t, { draftStorage: storage });
    h.start();
    h.turn('Please check this');
    h.feed({ type: 'data', data: 'Partial reply' });
    if (draft) typeDraft(h, draft);
    h.feed({ type: 'objective-error', reason: 'cli-error:error_during_execution', droppedUserTurn: true });
    assert.equal(h.$('.task-chat-input').value, draft || 'Please check this');
    assert.ok([...storage.values()].includes(draft || 'Please check this'));
    assert.equal(h.$$('.task-chat-msg--user').length, 0);
    assert.equal(h.$('.task-chat-msg--streaming'), null);
    assert.match(h.$('.task-chat-msg--error').textContent, /cli-error:error_during_execution/);
  });
}

test('typing a message instead leaves the dialog behind as not answered', (t) => {
  const h = harness(t);
  h.start();
  askDialog(h);
  h.feed({ type: 'chat-ready' });
  h.turn('Never mind, do something else');
  const dialog = h.$('.task-chat-widget--dialog');
  assert.equal(dialog.dataset.state, 'skipped');
  assert.equal(dialog.disabled, true);
  assert.equal(h.$('.task-chat-dialog-state').textContent, 'taskChat.dialog.skipped');
  assert.equal(h.$('.task-chat-dialog-submit').hidden, true);
  assert.equal(h.$$('.task-chat-msg--user .task-chat-body').at(-1).textContent, 'Never mind, do something else', 'a typed message stays a user turn');
});

test('restored history shows an answered dialog locked with its pick, and no user turn for the answer', (t) => {
  const h = harness(t);
  h.env.open('TPT1');
  h.feed({
    type: 'chat-history-reset',
    running: false,
    messages: [
      { role: 'user', content: 'seed', seed: true },
      { role: 'assistant', content: 'Pick.', dialogs: [{ ...DIALOG, answer: { selected: ['Backlog'], indexes: [1], other: '' } }], tools: [], taskEvents: [] },
      { role: 'user', content: 'Answer to "Where should it go?": Backlog', dialogAnswer: { dialogId: 'dlg-1', selected: ['Backlog'], indexes: [1], other: '' } },
      { role: 'assistant', content: 'Done.' },
    ],
  });
  h.feed({ type: 'config', objectiveProviders: [] });
  assert.equal(h.sent.some(f => f.type === 'start-task-chat'), false);
  const dialog = h.$('.task-chat-widget--dialog');
  assert.equal(dialog.dataset.state, 'answered');
  assert.deepEqual(h.$$('.task-chat-dialog-options input').filter(i => i.checked).map(i => i.value), ['1']);
  assert.equal(h.$$('.task-chat-msg--user').length, 0);
  const reply = dialog.closest('.task-chat-msg').nextElementSibling;
  assert.equal(reply.querySelector('.task-chat-body').textContent, 'Done.', 'the reply follows the dialog directly');
  assert.equal(h.env.pushMessage({ role: 'user', content: 'Answer to "Where should it go?": Backlog', dialogAnswer: { dialogId: 'dlg-1' } }), null,
    'nor is one ever appended live');
  assert.equal(h.$$('.task-chat-msg--user').length, 0);
});

test('(TPT475) a reattached project chat opens its pending dialog once config arrives after the history', async (t) => {
  const h = harness(t);
  h.env.fetch = async () => ({ ok: true, json: async () => ({ config: { API_PROJECT_ID: '2' } }) });
  await h.env.openProjectChat();
  // ws-handlers.js order: chat-history-reset, chat-ready, then config from wireClient().
  h.feed({
    type: 'chat-history-reset', running: false, projectId: '2',
    messages: [{ role: 'user', content: 'seed', seed: true }, { role: 'assistant', content: 'Pick.', dialogs: [{ ...DIALOG }] }],
  });
  h.feed({ type: 'chat-ready' });
  const dialog = h.$('.task-chat-widget--dialog');
  assert.equal(dialog.dataset.state, 'waiting', 'built before the socket counts as connected');
  h.feed({ type: 'config', objectiveProviders: [] });
  assert.equal(dialog.dataset.state, 'open');
  assert.equal(dialog.disabled, false);

  const submit = h.$('.task-chat-dialog-submit');
  assert.equal(submit.disabled, true, 'nothing picked yet');
  const radios = h.$$('.task-chat-dialog-options input[type="radio"]');
  radios[0].checked = true;
  change(radios[0]);
  assert.equal(submit.disabled, false);
  click(submit);
  assert.deepEqual(h.sent, [{ type: 'task-chat-answer', dialogId: 'dlg-1', selected: [0], model: undefined, effort: null }]);
  assert.equal(dialog.dataset.state, 'answered');
  assert.ok(h.$('.task-chat-msg--assistant.task-chat-msg--streaming'), 'the answer starts the next turn');
});

test('(TPT475) a dialog re-sent mid-turn is answered on the record the window repaints from', (t) => {
  const h = harness(t);
  h.start();
  askDialog(h);
  // A reattach mid-turn replays the frame: the record is replaced, the element is kept.
  h.feed({ type: 'task-chat-dialog', taskKey: 'TPT1', dialog: { ...DIALOG } });
  h.feed({ type: 'chat-ready' });
  const dialog = h.$('.task-chat-widget--dialog');
  assert.equal(dialog.dataset.state, 'open');
  const radios = h.$$('.task-chat-dialog-options input[type="radio"]');
  radios[1].checked = true;
  change(radios[1]);
  click(h.$('.task-chat-dialog-submit'));
  assert.equal(h.sent.at(-1).type, 'task-chat-answer');
  assert.equal(dialog.dataset.state, 'answered', 'not "skipped": the answer is on the current record');
});

test('(TPT475) chat-ended takes an open dialog back to waiting', (t) => {
  const h = harness(t);
  h.start();
  askDialog(h);
  h.feed({ type: 'chat-ready' });
  const dialog = h.$('.task-chat-widget--dialog');
  assert.equal(dialog.dataset.state, 'open');
  h.feed({ type: 'chat-ended' });
  assert.equal(dialog.dataset.state, 'waiting');
  assert.equal(dialog.disabled, true);
});

test('tool frames draw chips that update in place and keep their expanded state', (t) => {
  const h = harness(t);
  h.start();
  h.turn();
  const tool = { id: 'toolu_1', name: 'mcp__tipatask__get_tag_architecture', server: 'tipatask', tool: 'get_tag_architecture', status: 'running' };
  h.feed({ type: 'task-chat-tool', taskKey: 'TPT1', tool });
  let chip = h.$('.task-chat-widget--tool');
  assert.equal(chip.dataset.status, 'running');
  assert.equal(chip.querySelector('button'), null, 'nothing to expand before the arguments are known');
  assert.match(h.$$('.task-chat-status').at(-1).textContent, /taskChat\.status\.tool/);

  h.feed({ type: 'task-chat-tool', taskKey: 'TPT1', tool: { ...tool, input: { tag_name: 'tt-task-chat' } } });
  chip = h.$('.task-chat-widget--tool');
  const button = chip.querySelector('button.task-chat-tool-chip');
  assert.equal(chip.querySelector('.task-chat-tool-target').textContent, 'tt-task-chat');
  click(button);
  assert.equal(button.getAttribute('aria-expanded'), 'true');
  assert.equal(chip.querySelector('.task-chat-tool-detail').hidden, false);

  h.feed({ type: 'task-chat-tool', taskKey: 'TPT1', tool: { ...tool, input: { tag_name: 'tt-task-chat' }, status: 'done' } });
  h.feed({ type: 'task-chat-tool', taskKey: 'TPT1', tool: { id: 'toolu_2', name: 'Read', status: 'running', input: { file_path: '/p/src/client/task-card.js' } } });
  const chips = h.$$('.task-chat-widget--tool');
  assert.equal(chips.length, 2, 'one chip per call, however many frames it sent');
  assert.equal(chips[0].dataset.status, 'done');
  assert.ok(chips[0].classList.contains('task-chat-widget--open'), 'still expanded after its closing frame');
  assert.equal(chips[0].querySelector('.task-chat-tool-detail').hidden, false);
  assert.equal(chips[1].dataset.kind, 'file');
  click(chips[0].querySelector('button'));
  assert.equal(chips[0].querySelector('.task-chat-tool-detail').hidden, true);
});

test('a task frame draws the board card with its badge; a click opens the edit modal without footer actions', async (t) => {
  const h = harness(t);
  h.start();
  h.turn();
  h.feed({ type: 'task-chat-tool', taskKey: 'TPT1', tool: { id: 'toolu_1', name: 'mcp__tipatask__create_task', server: 'tipatask', tool: 'create_task', status: 'done' } });
  h.feed({ type: 'task-chat-task', taskKey: 'TPT1', action: 'created', toolId: 'toolu_1', task: TASK });
  h.feed({ type: 'task-chat-task', taskKey: 'TPT1', action: 'updated', toolId: 'toolu_2', task: { ...TASK, title: 'New task, renamed' } });
  h.feed({ type: 'chat-ready' });

  const cards = h.$$('.task-chat-widget--task');
  assert.equal(cards.length, 1, 'one card per task');
  const card = cards[0];
  assert.equal(card.dataset.action, 'created');
  assert.equal(card.querySelector('.task-chat-task-badge').textContent, 'taskChat.task.created');
  const preview = card.querySelector('.card--preview');
  assert.equal(preview.dataset.opts, 'true', "rendered through the board's renderCard(…, { preview: true })");
  assert.equal(preview.textContent, 'New task, renamed');
  assert.equal(card.getAttribute('role'), 'button');
  assert.equal(card.tabIndex, 0);
  const reply = h.$$('.task-chat-msg--assistant').at(-1);
  const order = [...reply.children].map(el => el.className.split(' ')[0]);
  assert.deepEqual(order.filter(c => c !== 'task-chat-msg-copy'),
    ['task-chat-author', 'task-chat-flow', 'task-chat-widgets', 'task-chat-status'], 'chips in the reply, then the cards');
  assert.ok(reply.querySelector('.task-chat-flow > .task-chat-tools > .task-chat-widget--tool'));
  const groups = [...reply.querySelector('.task-chat-widgets').children].map(el => el.className);
  assert.deepEqual(groups, ['task-chat-tasks'], 'the widget slot holds the cards');

  click(card);
  assert.equal(h.opened.length, 1);
  assert.equal(h.opened[0].key, 'TPT9');
  assert.equal(h.opened[0].callbacks.hideActions, true);
  assert.equal(h.opened[0].callbacks.readOnly, undefined, 'editable');
  assert.equal(h.opened[0].callbacks.trigger, card);

  h.opened[0].callbacks.onSaved('TPT9');
  assert.deepEqual(h.sent, [{ type: 'task-chat-task-edited', taskKey: 'TPT9' }]);

  h.feed({ type: 'task-chat-task-edited', taskKey: 'TPT1', task: { ...TASK, title: 'Edited by hand' }, changed: ['title'] });
  assert.equal(h.$('.task-chat-widget--task .card--preview').textContent, 'Edited by hand', 'the card shows the saved task');
  assert.match(h.$$('.task-chat-msg--system').at(-1).textContent, /taskChat\.edit\.queued:TPT9/);
  h.feed({ type: 'task-chat-task-edited', taskKey: 'TPT1', task: { ...TASK, title: 'Edited by hand' }, changed: [] });
  assert.equal(h.$$('.task-chat-msg--system').length, 1, 'a save that changed nothing the agent reads adds no notice');
});

test('a reply that is only widgets is kept when the turn ends', (t) => {
  const h = harness(t);
  h.start();
  h.turn();
  h.feed({ type: 'task-chat-task', taskKey: 'TPT1', action: 'updated', toolId: 'toolu_1', task: TASK });
  h.feed({ type: 'objective-result', content: '' });
  assert.equal(h.$$('.task-chat-widget--task').length, 1);
  assert.equal(h.$$('.task-chat-msg--assistant').at(-1).querySelector('.task-chat-body').hidden, true);
});

test('Escape closes the chat only while it is the top dialog layer', (t) => {
  let top = false;
  const h = harness(t, { topLayer: () => top });
  h.start();
  const escape = () => h.doc.dispatchEvent(new h.doc.defaultView.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.ok(h.doc.body.classList.contains('task-chat-open'));
  escape();
  assert.ok(h.$('.task-chat-modal'), 'the edit modal or a confirm is above it: Escape is theirs');
  top = true;
  escape();
  assert.equal(h.$('.task-chat-modal'), null);
  assert.equal(h.doc.body.classList.contains('task-chat-open'), false);
});

// The card button and the Task Edit Modal header both call open(<task key>): whichever is used
// second finds the session the first one started.
test('opening the same task again attaches to its one session and restores the transcript', (t) => {
  const h = harness(t);
  h.env.open('TPT1');
  h.feed({ type: 'config', objectiveProviders: [] });
  click(h.$('.task-chat-start-go'));
  assert.deepEqual(h.sent.map(f => f.type), ['start-task-chat']);
  h.feed({ type: 'data', data: 'Hello.' });
  h.feed({ type: 'chat-ready' });
  h.env.close();
  assert.equal(h.sent.some(f => f.type === 'kill'), false, 'closing only detaches');
  h.sent.length = 0;

  h.env.open('TPT1');
  assert.equal(h.sockets.length, 2);
  assert.equal(h.sockets[0].url, 'ws://test/?taskId=taskChat:TPT1');
  assert.equal(h.sockets[1].url, h.sockets[0].url, 'same session id');
  h.feed({
    type: 'chat-history-reset',
    running: false,
    messages: [{ role: 'user', content: 'seed', seed: true }, { role: 'assistant', content: 'Hello.' }],
  });
  h.feed({ type: 'config', objectiveProviders: [] });
  assert.deepEqual(h.sent, [], 'no second start-task-chat');
  assert.equal(h.$$('.task-chat-msg--assistant').length, 1);
  assert.match(h.$('.task-chat-msg--assistant .task-chat-body').textContent, /Hello\./);
  assert.equal(h.$$('.task-chat-modal').length, 1);
  assert.equal(h.$('.task-chat-start').hidden, true, 'a restored chat shows no start gate');
  assert.equal(h.$('.task-chat-panel').classList.contains('task-chat-panel--gated'), false);
});

// ── Start gate (C1292) ──

const PROVIDERS = [
  { id: 'claude', label: 'Claude', available: true, defaultModel: 'opus', models: [{ value: 'opus' }, { value: 'sonnet' }] },
  { id: 'codex', label: 'Codex', available: true, defaultModel: 'gpt', models: [{ value: 'gpt' }] },
];

test('a fresh task chat waits at the start gate: nothing is sent until Start', (t) => {
  const h = harness(t);
  h.env.open('TPT1');
  assert.equal(h.$('.task-chat-start').hidden, true, 'no gate before the server said there is no session');
  assert.ok(h.$('.task-chat-panel').classList.contains('task-chat-panel--connecting'), 'no composer while connecting');
  h.feed({ type: 'config', objectiveProviders: PROVIDERS });
  assert.deepEqual(h.sent, [], 'connecting started nothing');
  assert.equal(h.$('.task-chat-start').hidden, false);
  assert.ok(h.$('.task-chat-panel').classList.contains('task-chat-panel--gated'));
  assert.equal(h.$('.task-chat-start-lead').textContent, 'taskChat.start.taskLead:TPT1');
  assert.equal(h.$('.task-chat-start-model .chat-model-selector').dataset.selection, 'claude:opus');
  const gatePicker = h.picker('taskChatStartModel');
  assert.deepEqual([gatePicker.dataset.agent, gatePicker.dataset.model], ['claude', 'opus']);
  assert.equal(h.$('.task-chat-start-go').disabled, false);
  assert.equal(h.$('.task-chat-empty'), null, 'the gate stands in for the empty state');
  h.$('.task-chat-input').value = 'sneaky';
  h.env.sendMessage();
  assert.deepEqual(h.sent, [], 'the hidden composer cannot send either');
});

test('the model and effort picked at the gate ride on the start frame, and a second Start sends nothing', (t) => {
  const h = harness(t);
  h.env.open('TPT1');
  h.feed({ type: 'config', objectiveProviders: PROVIDERS });
  h.pick('taskChatStartModel', 'codex', { model: 'gpt', effort: 'max' });
  const composer = h.picker('taskChatModel');
  assert.deepEqual([composer.dataset.agent, composer.dataset.model, composer.dataset.effort], ['codex', 'gpt', 'max'],
    'the composer picker follows');
  assert.equal(h.picker('taskChatStartModel').dataset.effort, 'max', 'the gate trigger shows the level');
  assert.equal(h.doc.activeElement, h.$('#task-chat-start-model-trigger'), 'the picked picker keeps the focus');
  const go = h.$('.task-chat-start-go');
  click(go);
  click(go);
  h.env.beginChat();
  assert.deepEqual(h.sent, [{ type: 'start-task-chat', model: 'codex:gpt', effort: 'max' }]);
  assert.equal(h.$('.task-chat-start').hidden, true);
  assert.equal(h.$('.task-chat-panel').classList.contains('task-chat-panel--gated'), false);
  assert.ok(h.$('.task-chat-msg--streaming'), 'the first reply is on its way');
});

test('Cancel at the gate closes the window without killing or starting anything', (t) => {
  const h = harness(t);
  h.env.open('TPT1');
  h.feed({ type: 'config', objectiveProviders: PROVIDERS });
  click(h.$('.task-chat-start-cancel'));
  assert.equal(h.$('.task-chat-modal'), null);
  assert.deepEqual(h.sent, []);
  assert.equal(h.sockets[0].readyState, 3, 'the socket of the pending session is closed');
});

test('a gate whose providers are all unavailable cannot start', (t) => {
  const h = harness(t);
  h.env.open('TPT1');
  h.feed({ type: 'config', objectiveProviders: PROVIDERS.map(p => ({ ...p, available: false })) });
  assert.equal(h.$('.task-chat-start-go').disabled, true);
  assert.equal(h.$('.task-chat-start-note').hidden, false);
  assert.equal(h.$('.task-chat-start-note').textContent, 'taskChat.start.noModels');
  click(h.$('.task-chat-start-go'));
  h.env.beginChat();
  assert.deepEqual(h.sent, []);
});

// ── Model picker (TPT9551) ──

test('both Model pickers are the shared agent picker over the task chat providers, named and described', (t) => {
  const h = harness(t);
  h.env.open('TPT1');
  h.feed({ type: 'config', objectiveProviders: [...PROVIDERS, { id: 'gemini', label: 'Gemini', available: true, models: [{ value: 'pro' }] }] });
  for (const [name, id] of [['taskChatModel', 'task-chat-model'], ['taskChatStartModel', 'task-chat-start-model']]) {
    const drawn = h.pickers.filter(p => p.name === name).at(-1);
    assert.deepEqual(drawn.options.map(o => o.id), ['claude', 'codex'], `${name}: no gemini row`);
    assert.deepEqual(drawn.menu.agents, ['claude', 'codex']);
    const trigger = h.$(`#${id}-trigger`);
    assert.ok(trigger.classList.contains('task-chat-model-trigger'));
    assert.equal(trigger.getAttribute('aria-labelledby'), `${id}-label ${id}-trigger`);
    assert.equal(h.$(`#${id}-label`).textContent, 'field.model');
    assert.equal(trigger.title, 'taskChat.modelHint');
  }
});

test('one pick sets the model and its effort for the next message and the dialog answer; a level is kept across turns', (t) => {
  const h = harness(t);
  h.env.open('TPT1');
  h.feed({ type: 'config', objectiveProviders: PROVIDERS });
  click(h.$('.task-chat-start-go'));
  assert.deepEqual(h.sent, [{ type: 'start-task-chat', model: 'claude:opus', effort: null }], 'none picked: the server default');
  assert.equal(h.picker('taskChatModel').classList.contains('agent-picker--disabled'), true, 'locked while the turn runs');
  assert.equal(h.$('#task-chat-model-trigger').disabled, true);
  h.feed({ type: 'data', data: 'Hello.' });
  h.feed({ type: 'chat-ready' });
  assert.equal(h.picker('taskChatModel').classList.contains('agent-picker--disabled'), false, 'unlocked when it ends');
  h.pick('taskChatModel', 'claude', { model: 'sonnet', effort: 'max' });
  assert.deepEqual(['agent', 'model', 'effort'].map(k => h.picker('taskChatModel').dataset[k]), ['claude', 'sonnet', 'max']);
  assert.equal(h.$('.task-chat-selector-slot .chat-model-selector').dataset.selection, 'claude:sonnet');
  assert.equal(h.doc.activeElement, h.$('#task-chat-model-trigger'));
  h.sent.length = 0;
  h.$('.task-chat-input').value = 'Go on';
  h.env.sendMessage();
  assert.deepEqual(h.sent, [{ type: 'task-chat-message', content: 'Go on', model: 'claude:sonnet', effort: 'max' }]);
  h.feed({ type: 'data', data: 'Pick one.\n\n```ask_user\n{"question":"Where should it go?"}\n```' });
  h.feed({ type: 'task-chat-dialog', dialog: DIALOG });
  h.feed({ type: 'chat-ready' });
  h.sent.length = 0;
  const widget = h.$('.task-chat-widget--dialog');
  widget.querySelectorAll('.task-chat-dialog-options input')[0].checked = true;
  change(widget);
  click(widget.querySelector('.task-chat-dialog-submit'));
  assert.deepEqual(h.sent, [{ type: 'task-chat-answer', dialogId: 'dlg-1', selected: [0], model: 'claude:sonnet', effort: 'max' }]);
  h.feed({ type: 'chat-ready' });
  // A level row of another agent's model: its Default (the CLI's own level) goes as 'inherit'.
  h.pick('taskChatModel', 'codex', { model: 'gpt', effort: 'inherit' });
  h.sent.length = 0;
  h.$('.task-chat-input').value = 'Once more';
  h.env.sendMessage();
  assert.deepEqual(h.sent, [{ type: 'task-chat-message', content: 'Once more', model: 'codex:gpt', effort: 'inherit' }]);
});

test('a gate with no pick runs the agent\'s remembered level, and Start keeps that level for the chat', (t) => {
  const h = harness(t);
  h.remembered.claude = { model: 'opus', effort: 'high' };
  h.env.open('TPT1');
  h.feed({ type: 'config', objectiveProviders: PROVIDERS });
  assert.equal(h.picker('taskChatStartModel').dataset.effort, 'high', 'the trigger shows the remembered level');
  click(h.$('.task-chat-start-go'));
  assert.deepEqual(h.sent, [{ type: 'start-task-chat', model: 'claude:opus', effort: 'high' }]);
  h.feed({ type: 'data', data: 'Hello.' });
  h.feed({ type: 'chat-ready' });
  h.remembered.claude = { model: 'opus', effort: 'low' }; // picked in another window's menu since
  h.sent.length = 0;
  h.$('.task-chat-input').value = 'Go on';
  h.env.sendMessage();
  assert.deepEqual(h.sent, [{ type: 'task-chat-message', content: 'Go on', model: 'claude:opus', effort: 'high' }],
    'a running chat never moves with the menus\' memory');
});

test('an existing chat adopts the model and effort its session runs at, a reattach included', (t) => {
  const h = harness(t);
  h.remembered.codex = { model: 'gpt', effort: 'low' };
  h.env.open('TPT1');
  h.feed({
    type: 'chat-history-reset', running: false, objectiveSelection: 'codex:gpt', objectiveEffort: 'high',
    messages: [{ role: 'user', content: 'seed', seed: true }, { role: 'assistant', content: 'Earlier answer' }],
  });
  h.feed({ type: 'config', objectiveProviders: PROVIDERS, objectiveSelection: 'claude:opus', objectiveEffort: null });
  assert.deepEqual(['agent', 'model', 'effort'].map(k => h.picker('taskChatModel').dataset[k]), ['codex', 'gpt', 'high']);
  h.$('.task-chat-input').value = 'Go on';
  h.env.sendMessage();
  assert.deepEqual(h.sent, [{ type: 'task-chat-message', content: 'Go on', model: 'codex:gpt', effort: 'high' }]);
  // A session with no level picked runs the server default: none is sent back, whatever is remembered.
  h.env.close();
  h.env.open('TPT1');
  h.feed({ type: 'chat-history-reset', running: false, objectiveSelection: 'codex:gpt', messages: [{ role: 'user', content: 'seed', seed: true }] });
  h.feed({ type: 'config', objectiveProviders: PROVIDERS });
  assert.equal(h.picker('taskChatModel').dataset.effort, '');
  h.sent.length = 0;
  h.$('.task-chat-input').value = 'Again';
  h.env.sendMessage();
  assert.deepEqual(h.sent, [{ type: 'task-chat-message', content: 'Again', model: 'codex:gpt', effort: null }]);
});

test('a resumed history chat adopts the model and effort the server resumed it with', (t) => {
  const h = harness(t);
  h.env.open('TPT1');
  h.feed({ type: 'config', objectiveProviders: PROVIDERS });
  h.pick('taskChatStartModel', 'claude', { model: 'opus', effort: 'max' });
  h.env.beginResume('h-1');
  assert.deepEqual(h.sent, [{ type: 'start-task-chat', historyId: 'h-1' }], 'a resume names the history entry alone');
  h.sent.length = 0;
  h.feed({
    type: 'chat-history-resumed', historyId: 'h-1', provider: 'codex', objectiveSelection: 'codex:gpt', objectiveEffort: null,
    messages: [{ role: 'assistant', content: 'Earlier answer', restored: true }],
  });
  assert.deepEqual(['agent', 'effort'].map(k => h.picker('taskChatModel').dataset[k]), ['codex', '']);
  h.sent.length = 0;
  h.$('.task-chat-input').value = 'Go on';
  h.env.sendMessage();
  assert.deepEqual(h.sent, [{ type: 'task-chat-message', content: 'Go on', model: 'codex:gpt', effort: null }]);
});

test('a Discuss preselection keeps a picked level its agent takes, and a gate one follows the new agent\'s memory', (t) => {
  const h = harness(t);
  h.remembered.codex = { model: 'gpt', effort: 'low' };
  h.env.open('TPT1', { model: 'codex:gpt' });
  h.feed({ type: 'config', objectiveProviders: PROVIDERS });
  assert.deepEqual(['agent', 'effort'].map(k => h.picker('taskChatStartModel').dataset[k]), ['codex', 'low']);
  click(h.$('.task-chat-start-go'));
  assert.deepEqual(h.sent, [{ type: 'start-task-chat', model: 'codex:gpt', effort: 'low' }]);
});

test('Escape with a Model menu open leaves the chat open', (t) => {
  const h = harness(t);
  const closed = [];
  h.env.closeOpenAgentPicker = picker => closed.push(picker);
  h.env.open('TPT1');
  h.feed({ type: 'config', objectiveProviders: PROVIDERS });
  click(h.$('.task-chat-start-go'));
  h.feed({ type: 'chat-ready' });
  closed.length = 0;
  const picker = h.picker('taskChatModel');
  const list = h.doc.createElement('ul');
  h.doc.body.appendChild(list);
  picker._portaledDropdown = list;
  const escape = target => target.dispatchEvent(new h.doc.defaultView.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  escape(list);
  assert.ok(h.$('.task-chat-modal'), 'an Escape in the menu is the menu\'s');
  assert.deepEqual(closed, [], 'the menu handles it itself');
  escape(h.$('.task-chat-input'));
  assert.ok(h.$('.task-chat-modal'), 'an Escape from elsewhere closes the menu, not the chat');
  assert.deepEqual(closed, [picker]);
  picker._portaledDropdown = null;
  escape(h.$('.task-chat-input'));
  assert.equal(h.$('.task-chat-modal'), null, 'with no menu open Escape closes the chat');
});

test('a failed start offers Retry, which reconnects to a fresh gate', (t) => {
  const h = harness(t);
  h.env.open('TPT1');
  h.feed({ type: 'config', objectiveProviders: PROVIDERS });
  click(h.$('.task-chat-start-go'));
  h.feed({ type: 'error', message: 'Task not found: TPT1' });
  click(h.$('.task-chat-retry'));
  assert.equal(h.sockets.length, 2, 'a new socket');
  h.sent.length = 0;
  h.feed({ type: 'config', objectiveProviders: PROVIDERS });
  assert.equal(h.$('.task-chat-start').hidden, false, 'the gate again — a model can be changed');
  assert.deepEqual(h.sent, []);
});

test('openProjectChat() connects to this window\'s project and starts it with start-project-chat', async (t) => {
  const h = harness(t);
  h.env.fetch = async (url) => ({
    ok: url === '/api/project-config',
    json: async () => ({ config: { API_PROJECT_ID: '2', projectName: 'Tipatask' } }),
  });
  await h.env.openProjectChat();
  assert.match(h.sockets[0].url, /^ws:\/\/test\/\?taskId=projectChat:2:[a-z0-9]{6,32}$/);
  assert.equal(h.$('.task-chat-key'), null, 'no task key in the header');
  assert.equal(h.$('.task-chat-title-text').textContent, 'Tipatask');
  assert.equal(h.$('.task-chat-eyebrow-text').textContent, 'taskChat.projectEyebrow');
  h.feed({ type: 'config', objectiveProviders: PROVIDERS });
  assert.deepEqual(h.sent, [], 'opening is not an agent turn');
  assert.equal(h.$('.task-chat-start-lead').textContent, 'taskChat.start.projectLead:Tipatask');
  click(h.$('.task-chat-start-go'));
  assert.deepEqual(h.sent, [{ type: 'start-project-chat', model: 'claude:opus', effort: null }]);
  assert.equal(h.$('.task-chat-input').placeholder, 'taskChat.project.placeholder');
});

test('openProjectChat() with no selected project shows a toast and opens nothing', async (t) => {
  const h = harness(t);
  const toasts = [];
  h.env.showToast = (msg) => toasts.push(msg);
  h.env.fetch = async () => ({ ok: true, json: async () => ({ config: {} }) });
  await h.env.openProjectChat();
  assert.deepEqual(toasts, ['taskChat.error.noProject']);
  assert.equal(h.$('.task-chat-modal'), null);
  assert.equal(h.sockets.length, 0);
});

test('a project chat with history restores it and shows no gate', async (t) => {
  const h = harness(t);
  h.env.fetch = async () => ({ ok: true, json: async () => ({ config: { API_PROJECT_ID: '2' } }) });
  await h.env.openProjectChat();
  h.feed({
    type: 'chat-history-reset', running: false, projectId: '2',
    messages: [{ role: 'user', content: 'seed', seed: true }, { role: 'assistant', content: 'Project overview.' }],
  });
  h.feed({ type: 'config', objectiveProviders: PROVIDERS });
  assert.deepEqual(h.sent, []);
  assert.equal(h.$('.task-chat-start').hidden, true);
  assert.equal(h.$('.task-chat-title-text').textContent, '#2', 'no project name: the id');
});

test('a language switch relabels the open window; any other reload leaves it alone', (t) => {
  const h = harness(t);
  h.start();
  // (TPT466) No new-chat (pen) button: a new chat starts from the left menu.
  assert.equal(h.$('.task-chat-new'), null);
  const reload = () => h.doc.dispatchEvent(new h.doc.defaultView.Event('tiptask:reload'));
  const labels = () => ({
    eyebrow: h.$('.task-chat-eyebrow-text').textContent,
    close: h.$('.task-chat-close').getAttribute('aria-label'),
    jump: h.$('.task-chat-jump span').textContent,
    placeholder: h.$('.task-chat-input').placeholder,
    inputName: h.$('.task-chat-input').getAttribute('aria-label'),
    hint: h.$('.task-chat-hint').textContent,
    send: h.$('.task-chat-send span').textContent,
    stop: h.$('.task-chat-stop span').textContent,
    stopTip: h.$('.task-chat-stop').title,
    author: h.$('.task-chat-author').textContent,
  });
  const english = {
    eyebrow: 'taskChat.eyebrow', close: 'btn.close',
    jump: 'taskChat.jumpToLatest', placeholder: 'taskChat.placeholder', inputName: 'taskChat.placeholder',
    hint: 'taskChat.hint', send: 'taskChat.send', stop: 'btn.stop', stopTip: 'tooltip.stop', author: 'taskChat.assistant',
  };
  assert.deepEqual(labels(), english);

  const message = h.$('.task-chat-msg--assistant');
  reload();
  assert.equal(h.$('.task-chat-msg--assistant'), message, 'same language: the transcript is not rebuilt');
  assert.deepEqual(labels(), english);

  h.$('.task-chat-input').value = 'half-typed';
  h.setLocale('uk');
  reload();
  assert.deepEqual(labels(), Object.fromEntries(Object.entries(english).map(([name, key]) => [name, `uk:${key}`])));
  assert.match(h.$('.task-chat-msg--assistant .task-chat-body').textContent, /Hello\./, 'the conversation is kept');
  assert.equal(h.$('.task-chat-input').value, 'half-typed', 'and so is the draft');
  assert.equal(h.sockets.length, 1, 'no reconnect');

  h.env.close();
  h.setLocale('en');
  reload(); // listener is gone with the window: must not throw
  assert.equal(h.$('.task-chat-modal'), null);
});

test('mounted in a workspace pane: no window chrome, and the transcript and typed text survive hide/show (TPT466)', async (t) => {
  const h = harness(t);
  const win = h.env.window;
  const host = h.doc.createElement('div');
  h.doc.body.appendChild(host);
  const openedTasks = [];
  const handle = h.env.mount(host, 'TPT1', { onOpenTask: key => openedTasks.push(key) });
  assert.ok(handle, 'a pane handle');
  assert.ok(host.querySelector('.task-chat-embed .task-chat-panel--embedded'));
  assert.equal(h.$('.task-chat-modal'), null, 'no window of its own');
  assert.equal(h.$('.task-chat-backdrop'), null);
  assert.equal(h.$('.task-chat-header'), null, 'the workspace top bar carries key and title');
  assert.equal(h.$('.task-chat-new'), null, 'no new-chat button');
  assert.equal(h.doc.body.classList.contains('task-chat-open'), false);
  assert.equal(h.sockets[0].url, 'ws://test/?taskId=taskChat:TPT1');

  h.feed({ type: 'config', objectiveProviders: [] });
  click(h.$('.task-chat-start-go'));
  h.feed({ type: 'data', data: 'Hello.' });
  h.feed({ type: 'chat-ready' });
  const input = h.$('.task-chat-input');
  input.value = 'half-typed';
  input.dispatchEvent(new win.Event('input', { bubbles: true }));

  // Switching panes away and back: same DOM, same socket, same draft.
  const message = h.$('.task-chat-msg--assistant');
  handle.hide();
  host.hidden = true;
  host.hidden = false;
  handle.show({ focus: false });
  assert.equal(h.$('.task-chat-msg--assistant'), message);
  assert.equal(h.$('.task-chat-input').value, 'half-typed');
  assert.equal(h.sockets.length, 1);

  // A task card goes to the workspace, not to a stacked edit modal.
  h.feed({ type: 'task-chat-task', toolId: 'tool-1', action: 'updated', task: { id: 'TPT9', title: 'Other task' } });
  click(h.$('.task-chat-widget--task'));
  assert.deepEqual(openedTasks, ['TPT9']);
  assert.equal(h.opened.length, 0);

  // A save in the Edit pane is reported to the agent.
  h.sent.length = 0;
  handle.taskEdited('TPT1');
  assert.deepEqual(h.sent, [{ type: WS_SEND_TYPES.TASK_CHAT_TASK_EDITED, taskKey: 'TPT1' }]);

  // Disposed and mounted again (workspace closed and reopened): the unsent text comes back.
  handle.dispose();
  assert.equal(host.querySelector('.task-chat-embed'), null);
  const again = h.env.mount(host, 'TPT1', {});
  assert.equal(h.$('.task-chat-input').value, 'half-typed');
  again.dispose();
  handle.dispose(); // a stale handle never closes a newer chat
  assert.equal(host.querySelector('.task-chat-embed'), null);

  // With the workspace bridge loaded, open() routes a task chat to its Chat pane.
  const routed = [];
  win.TipTask = { openTaskWorkspace: (key, opts) => { routed.push({ key, opts }); } };
  await h.env.open('TPT2');
  assert.equal(JSON.stringify(routed), JSON.stringify([{ key: 'TPT2', opts: { pane: 'chat' } }])); // vm realm objects
  assert.equal(h.$('.task-chat-modal'), null);
});

test('(TPT469) Start Chat reuses the untouched draft; a named chat sends the next click to a new one', async (t) => {
  const h = harness(t);
  h.env.fetch = async () => ({ ok: true, json: async () => ({ config: { API_PROJECT_ID: '2', projectName: 'Tipatask' } }) });
  await h.env.openProjectChat();
  const first = h.sockets[0].url;
  const firstId = first.split('taskId=')[1];
  assert.equal(h.env.currentChatId(), firstId);
  await h.env.openProjectChat();
  assert.equal(h.sockets.length, 1, 'the draft is already in front: nothing reconnects');
  h.env.close();
  await h.env.openProjectChat();
  assert.equal(h.sockets[1].url, first, 'a closed, untouched draft opens again');
  h.feed({ type: 'config', objectiveProviders: PROVIDERS });
  click(h.$('.task-chat-start-go'));
  h.feed({ type: 'data', data: 'Hi, what shall we look at?' });
  h.feed({ type: 'chat-ready' });
  h.env.close();
  await h.env.openProjectChat();
  assert.equal(h.sockets[2].url, first, 'the agent greeting alone does not name the chat');
  h.feed({ type: 'chat-history-reset', messages: [{ role: 'assistant', content: 'Hi' }], running: false });
  h.feed({ type: 'config', objectiveProviders: PROVIDERS });
  h.turn('Which tasks block the release?');
  h.feed({ type: 'project-chat-titled', title: 'Which tasks block the release?' });
  assert.equal(h.$('.task-chat-title-text').textContent, 'Which tasks block the release?');
  h.env.close();
  await h.env.openProjectChat();
  assert.notEqual(h.sockets[3].url, first, 'Start Chat now opens a new draft');
  assert.match(h.sockets[3].url, /taskId=projectChat:2:[a-z0-9]{6,32}$/);
  h.env.close();
  await h.env.openProjectChat({ chatId: firstId });
  assert.equal(h.sockets[4].url, first, 'the left-menu row reopens the named chat');
  h.feed({ type: 'chat-history-reset', title: 'Which tasks block the release?', messages: [{ role: 'assistant', content: 'Hi' }], running: false });
  assert.equal(h.$('.task-chat-title-text').textContent, 'Which tasks block the release?');
});

// TPT9179 — a draft whose first turn failed or was stopped never traps Start Chat: the pending
// reply clears, and the next Start Chat ends that draft and opens a new chat that starts and sends.
for (const how of ['failed', 'stopped']) {
  test(`Start Chat after a ${how} first turn ends that draft and opens a new chat that starts and sends`, async (t) => {
    const h = harness(t);
    const ended = [];
    h.env.terminateTaskSession = async (id, opts) => { ended.push([id, opts.timeoutMs]); return { ok: true }; };
    h.env.fetch = async () => ({ ok: true, json: async () => ({ config: { API_PROJECT_ID: '2', projectName: 'Tipatask' } }) });
    await h.env.openProjectChat();
    const draftId = h.sockets[0].url.split('taskId=')[1];
    h.feed({ type: 'config', objectiveProviders: PROVIDERS });
    click(h.$('.task-chat-start-go'));
    assert.ok(h.$('.task-chat-msg--streaming .chat-typing-indicator'), 'the pending reply shows while the turn runs');
    if (how === 'failed') {
      h.feed({ type: 'objective-error', reason: 'codex:The model is not supported', chatContinues: true });
      h.feed({ type: 'chat-ready' });
      assert.match(h.$('.task-chat-msg--error').textContent, /codex:The model is not supported/, 'the error text is shown');
    } else {
      click(h.$('.task-chat-stop'));
      assert.equal(h.sent.at(-1).type, 'abort');
      h.feed({ type: 'generation-aborted' });
    }
    assert.equal(h.$('.task-chat-msg--streaming'), null, 'no pending reply is left behind');
    assert.equal(h.$('.task-chat-stop').hidden, true);
    // GET /api/sessions: a started draft that is idle and never answered.
    h.env.state.sessionMeta = new Map([[draftId, { type: 'taskChat', chatProjectId: '2', title: '', running: false, answered: false, startedAt: 1 }]]);
    h.env.close();
    await h.env.openProjectChat();
    assert.deepEqual(ended, [[draftId, 5000]], 'the failed draft is ended — no left-menu row could end it');
    const nextId = h.sockets.at(-1).url.split('taskId=')[1];
    assert.notEqual(nextId, draftId, 'Start Chat opens a new chat');
    assert.match(nextId, /^projectChat:2:[a-z0-9]{6,32}$/);
    h.feed({ type: 'config', objectiveProviders: PROVIDERS });
    assert.equal(h.$('.task-chat-start').hidden, false, 'the new chat waits at its gate');
    h.sent.length = 0;
    click(h.$('.task-chat-start-go'));
    assert.deepEqual(h.sent, [{ type: 'start-project-chat', model: 'claude:opus', effort: null }]);
    h.feed({ type: 'data', data: 'Hello.' });
    h.feed({ type: 'chat-ready' });
    h.sent.length = 0;
    h.$('.task-chat-input').value = 'Which tasks block the release?';
    h.env.sendMessage();
    assert.deepEqual(h.sent, [{ type: 'task-chat-message', content: 'Which tasks block the release?', model: 'claude:opus', effort: null }]);
    h.env.close();
    h.env.state.sessionMeta = new Map([[nextId, { type: 'taskChat', chatProjectId: '2', title: '', running: true, answered: true, startedAt: 2 }]]);
    await h.env.openProjectChat();
    assert.equal(h.sockets.at(-1).url.split('taskId=')[1], nextId, 'a draft that answered is reused as before');
    assert.equal(ended.length, 1);
  });
}

test('Start Chat reattaches a draft whose first turn is still running', async (t) => {
  const h = harness(t);
  const ended = [];
  h.env.terminateTaskSession = async (id) => { ended.push(id); return { ok: true }; };
  h.env.fetch = async () => ({ ok: true, json: async () => ({ config: { API_PROJECT_ID: '2' } }) });
  await h.env.openProjectChat();
  const draftId = h.sockets[0].url.split('taskId=')[1];
  h.env.close();
  h.env.state.sessionMeta = new Map([[draftId, { type: 'taskChat', chatProjectId: '2', title: '', running: true, answered: false, startedAt: 1 }]]);
  await h.env.openProjectChat();
  assert.equal(h.sockets[1].url, h.sockets[0].url, 'the greeting is still on its way: same chat');
  assert.deepEqual(ended, []);
  h.env.close();
  // Another window's failed draft is skipped, never ended from here.
  h.env.state.sessionMeta = new Map([
    [draftId, { type: 'taskChat', chatProjectId: '2', title: 'Named now', running: false, answered: true, startedAt: 1 }],
    ['projectChat:2:other01', { type: 'taskChat', chatProjectId: '2', title: '', running: false, answered: false, startedAt: 5 }],
  ]);
  await h.env.openProjectChat();
  assert.doesNotMatch(h.sockets[2].url, /other01/);
  assert.notEqual(h.sockets[2].url, h.sockets[0].url, 'a named chat is opened only from its row');
  assert.deepEqual(ended, []);
});

test('(TPT469) Start Chat picks up an untitled chat the server holds; a row of another project opens nothing', async (t) => {
  const h = harness(t);
  h.env.state.sessionMeta = new Map([
    ['projectChat:2:old0001', { type: 'taskChat', title: '', startedAt: 1 }],
    ['projectChat:2:new0002', { type: 'taskChat', title: '', startedAt: 2 }],
    ['projectChat:2:named03', { type: 'taskChat', title: 'Named', startedAt: 3 }],
    ['projectChat:3:other04', { type: 'taskChat', title: '', startedAt: 4 }],
  ]);
  const toasts = [];
  h.env.showToast = msg => toasts.push(msg);
  h.env.fetch = async () => ({ ok: true, json: async () => ({ config: { API_PROJECT_ID: '2' } }) });
  await h.env.openProjectChat();
  assert.equal(h.sockets[0].url, 'ws://test/?taskId=projectChat:2:new0002');
  h.env.close();
  await h.env.openProjectChat({ chatId: 'projectChat:3:other04' });
  assert.equal(h.sockets.length, 1);
  assert.deepEqual(toasts, ['taskChat.error.noProject']);
});


// ── Attachments (TPT473) ──

test('the composer gets the shared Embed control, paste and panel drop, all into the composer textarea', (t) => {
  const h = harness(t);
  h.env.open('TPT1');
  const input = h.$('.task-chat-input');
  assert.equal(h.uploads.pastes.length, 1);
  assert.equal(h.uploads.pastes[0].textarea, input);
  assert.equal(h.uploads.pastes[0].opts.taskKey, 'TPT1');
  assert.deepEqual(h.uploads.menus.map(x => x.wrap.parentElement.className), ['task-chat-embed-slot']);
  assert.ok(h.uploads.menus.every(x => x.textarea === input));
  assert.equal(h.uploads.drops[0].target, h.$('.task-chat-panel'));
  assert.equal(h.uploads.drops[0].textarea, input);
});

test('Send waits for an upload; the sent turn carries the reference and shows the image on its own lines', (t) => {
  const h = harness(t);
  h.start();
  const { opts } = h.uploads.pastes[0];
  const input = h.$('.task-chat-input');
  opts.onFileDetected({ name: 'shot.png' });
  input.value = 'See ![img](blob:x/1)';
  input.dispatchEvent(new h.doc.defaultView.Event('input', { bubbles: true }));
  assert.equal(h.$('.task-chat-send').disabled, true);
  assert.equal(h.$('.task-chat-upload-status').hidden, false);
  input.value = 'See ![img](http://h/api/projects/2/images/5)';
  opts.onUploaded({ name: 'shot.png' }, 'http://h/api/projects/2/images/5');
  assert.equal(h.$('.task-chat-send').disabled, false);
  assert.equal(h.$('.task-chat-upload-status').hidden, true);
  h.env.sendMessage();
  assert.equal(h.sent.at(-1).type, WS_SEND_TYPES.TASK_CHAT_MESSAGE);
  assert.equal(h.sent.at(-1).content, 'See ![img](http://h/api/projects/2/images/5)');
  const bubble = h.$$('.task-chat-msg--user').at(-1);
  assert.equal(bubble.querySelector('.task-chat-user-text').textContent, 'See');
  const link = bubble.querySelector('.task-chat-user-text > .md-image > a.md-image-link');
  assert.equal(link.getAttribute('href'), '/api/images/2/5', 'the image opens in the file viewer');
  assert.equal(link.querySelector('img').getAttribute('src'), '/api/images/2/5');
});

// The user text row of a bubble, as [node kind, content] pairs in document order.
function bubbleNodes(bubble) {
  return [...bubble.querySelector('.task-chat-user-text').childNodes].map((n) => {
    if (n.nodeType === 3) return ['text', n.textContent];
    if (n.classList.contains('md-image')) return ['image', n.querySelector(':scope > a.md-image-link > img').getAttribute('src')];
    return [n.className, n.getAttribute('href')];
  });
}

test('(TPT9411) a turn with one image and one file shows both inline, live and restored', (t) => {
  const h = harness(t);
  const content = 'Before ![img](http://h/api/projects/2/images/5) after\nsee [spec.pdf](http://h/api/projects/2/files/7) now';
  const expected = [
    ['text', 'Before'],
    ['image', '/api/images/2/5'],
    ['text', 'after\nsee '],
    ['file-attachment-link', '/api/files/2/7'],
    ['text', ' now'],
  ];
  h.start();
  h.turn(content);
  const live = h.$$('.task-chat-msg--user').at(-1);
  assert.deepEqual(bubbleNodes(live), expected);
  assert.equal(live.querySelector('a.file-attachment-link .file-attachment-name').textContent, 'spec.pdf');
  // The same turn restored from the server's history renders the same way.
  h.feed({ type: 'chat-history-reset', messages: [
    { role: 'user', content: 'seed', seed: true },
    { role: 'assistant', content: 'Hi' },
    { role: 'user', content },
  ] });
  const restored = h.$$('.task-chat-msg--user');
  assert.equal(restored.length, 1);
  assert.deepEqual(bubbleNodes(restored[0]), expected);
});

test('a failed image upload drops its placeholder; a file upload holds Send until it settles', async (t) => {
  const h = harness(t);
  h.start();
  const input = h.$('.task-chat-input');
  const image = h.uploads.pastes[0].opts;
  image.onFileDetected({ name: 'a.png' });
  input.value = 'ab![img](blob:x/2)cd';
  input.setSelectionRange(input.value.length - 1, input.value.length - 1);
  image.onUploadError({ name: 'a.png' }, new Error('boom'));
  assert.equal(input.value, 'abcd');
  // (TPT9279) The caret stays on its text (between c and d), so the next insert lands there.
  assert.deepEqual([input.selectionStart, input.selectionEnd], [3, 3]);
  let finish;
  h.uploads.menus[0].opts.onFileUpload(new Promise((resolve) => { finish = resolve; }), { name: 'spec.pdf' });
  assert.equal(h.$('.task-chat-send').disabled, true);
  finish();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.$('.task-chat-send').disabled, false);
});

test('restored history shows attachments of a user turn; a notice stays plain text', (t) => {
  const h = harness(t);
  h.env.open('TPT1');
  h.feed({ type: 'chat-history-reset', messages: [
    { role: 'user', content: 'seed', seed: true },
    { role: 'assistant', content: 'Hi' },
    { role: 'user', content: '[spec.pdf](https://h/api/projects/2/files/7)' },
  ] });
  h.feed({ type: 'config', objectiveProviders: [] });
  const chip = h.$('.task-chat-msg--user .task-chat-user-text > a.file-attachment-link');
  assert.equal(chip.getAttribute('href'), '/api/files/2/7');
  assert.equal(chip.textContent, 'spec.pdf');
});

test('the start gate holds only the model select and Cancel / Start; Embed waits in the composer', (t) => {
  const h = harness(t);
  h.env.open('TPT1');
  h.feed({ type: 'config', objectiveProviders: [] });
  const gate = h.$('.task-chat-start');
  assert.equal(gate.hidden, false);
  assert.equal(gate.querySelector('.embed-menu-wrap'), null);
  assert.equal(gate.querySelector('.task-chat-attachments'), null);
  assert.ok(gate.querySelector('.task-chat-start-model'));
  assert.ok(gate.querySelector('.task-chat-start-cancel'));
  assert.ok(gate.querySelector('.task-chat-start-go'));
  typeDraft(h, '![img](http://h/api/projects/2/images/9)');
  click(h.$('.task-chat-start-go'));
  assert.equal(gate.hidden, true);
  assert.equal(h.$('.task-chat-input').value, '![img](http://h/api/projects/2/images/9)');
  assert.equal(h.uploads.menus[0].textarea, h.$('.task-chat-input'));
  assert.ok(h.$('.task-chat-embed-slot .embed-menu-wrap'));
});

// ── Copy buttons (TPT9134) ──

// Just enough markdown for the copy tests: a fenced block becomes marked's <pre><code> (its text
// ending in a newline), anything else a paragraph.
function fencedMarkdown(text) {
  const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return String(text).split(/```[^\n]*\n([\s\S]*?)```/)
    .map((part, i) => (i % 2 ? `<pre><code>${esc(part)}</code></pre>` : (part.trim() ? `<p>${esc(part.trim())}</p>` : '')))
    .join('');
}

// The window with fenced-block markdown, and spies on the clipboard, the toasts and the timers.
function copyHarness(t) {
  const h = harness(t);
  const copies = [];
  const toasts = [];
  const timers = [];
  h.env.renderMarkdown = fencedMarkdown;
  // Paint every streamed chunk at once. The base stub returns its frame id after running the
  // callback, which leaves schedulePaint() waiting forever: only the first chunk would paint.
  h.env.requestAnimationFrame = (fn) => { fn(); return 0; };
  h.env.navigator = { clipboard: { writeText: async (text) => { copies.push(text); } } };
  h.env.showToast = (message, type) => toasts.push({ message, type });
  h.env.setTimeout = (fn, ms) => timers.push({ fn, ms });
  // The clipboard write's own log lines (clipboard-write.js), kept out of the test output.
  const logs = [];
  const capture = (level, original) => (...args) => {
    const line = args.map(String).join(' ');
    if (line.startsWith('[clipboard]')) logs.push([level, line]);
    else original(...args);
  };
  h.env.console = { ...console, warn: capture('warn', console.warn), error: capture('error', console.error) };
  return Object.assign(h, { copies, toasts, timers, logs });
}

const settleCopy = () => new Promise(resolve => setImmediate(resolve));

test('(TPT9134) a streamed reply keeps one Copy button per code block through every re-render and the final result', (t) => {
  const h = copyHarness(t);
  h.start();
  h.turn('Show me');
  h.feed({ type: 'data', data: 'First:\n\n```js\nconst a = 1;\n```\n\nThen' });
  const reply = h.$$('.task-chat-msg--assistant').at(-1);
  const blockButtons = () => [...reply.querySelectorAll('.task-chat-body pre')].map(pre => [...pre.querySelectorAll('.task-chat-copy')]);
  const whole = () => [...reply.querySelectorAll(':scope > .task-chat-msg-copy')];
  const first = blockButtons()[0][0];
  assert.ok(first, 'a finished block has its button while the reply streams');
  assert.equal(whole().length, 1);
  assert.equal(whole()[0].hidden, true, 'no whole-reply Copy before the reply is done');

  h.feed({ type: 'data', data: ' more:\n\n```sh\nnpm test\n```' });
  assert.deepEqual(blockButtons().map(list => list.length), [1, 1], 'one button per block, never stacked');
  assert.ok(blockButtons()[0][0] === first, 'the same button moves into the re-rendered block');

  // A tool frame reconciles the widget slot only; a dialog frame repaints the text as well.
  h.feed({ type: 'task-chat-tool', taskKey: 'TPT1', tool: { id: 'toolu_1', name: 'Read', status: 'done' } });
  h.feed({ type: 'task-chat-dialog', taskKey: 'TPT1', dialog: DIALOG });
  assert.deepEqual(blockButtons().map(list => list.length), [1, 1]);
  h.feed({
    type: 'objective-result',
    content: 'First:\n\n```js\nconst a = 1;\n```\n\nThen more:\n\n```sh\nnpm test\n```\n\n```ask_user\n{"question":"Where should it go?"}\n```',
  });
  assert.ok(h.$$('.task-chat-msg--assistant').at(-1) === reply, 'the final result repaints the same message');
  assert.deepEqual(blockButtons().map(list => list.length), [1, 1], 'the buttons survive the final repaint');
  assert.ok(blockButtons()[0][0] === first, 'and keeps it through the final repaint');
  assert.equal(whole().length, 1);
  assert.equal(whole()[0].hidden, false, 'the finished reply can be copied whole');
  assert.equal(whole()[0].previousElementSibling.className, 'task-chat-author', 'on the author line');
  assert.equal(reply.querySelectorAll('.task-chat-widgets .task-chat-copy, .task-chat-widgets .task-chat-msg-copy').length, 0,
    'nothing in the widget slot');
});

test('(TPT9134) a code block\'s Copy puts that block alone on the clipboard and says Copied for a moment', async (t) => {
  const h = copyHarness(t);
  h.start();
  h.turn();
  h.feed({ type: 'objective-result', content: 'Run:\n\n```sh\nnpm ci\n```\n\nthen:\n\n```sh\nnpm test -- --watch\nnpm run build\n```\n\nDone.' });
  const buttons = [...h.$$('.task-chat-msg--assistant').at(-1).querySelectorAll('pre > .task-chat-copy')];
  assert.equal(buttons.length, 2);
  const [one, two] = buttons;
  const label = btn => btn.querySelector('.task-chat-copy-label').textContent;
  assert.equal(two.type, 'button');
  assert.equal(two.title, 'taskChat.copy.button');
  assert.equal(label(two), 'taskChat.copy.button');

  click(two);
  await settleCopy();
  assert.deepEqual(h.copies, ['npm test -- --watch\nnpm run build'], 'that block only: no prose, no button label, no trailing newline');
  assert.equal(two.title, 'taskChat.copy.copied');
  assert.equal(label(two), 'taskChat.copy.copied');
  assert.ok(two.hasAttribute('data-copied'));
  assert.equal(one.hasAttribute('data-copied'), false, 'the other block is untouched');

  const reset = h.timers.filter(timer => timer.ms === 1500);
  assert.equal(reset.length, 1);
  reset[0].fn();
  assert.equal(two.title, 'taskChat.copy.button');
  assert.equal(label(two), 'taskChat.copy.button');
  assert.equal(two.hasAttribute('data-copied'), false);

  click(one);
  await settleCopy();
  assert.deepEqual(h.copies.at(-1), 'npm ci');
  assert.deepEqual(h.toasts, []);
});

test('(TPT9134) a message\'s Copy puts its markdown source on the clipboard: a reply without its ask_user fence, a user turn as typed', async (t) => {
  const h = copyHarness(t);
  h.start();
  h.turn('Plan the **next** step:\n- one\n- two');
  h.feed({ type: 'data', data: 'Pick *one*.\n\n```ask_user\n{"question":"Where should it go?"}\n```' });
  h.feed({ type: 'task-chat-dialog', taskKey: 'TPT1', dialog: DIALOG });
  h.feed({ type: 'chat-ready' });
  h.feed({ type: 'task-chat-task-edited', taskKey: 'TPT1', task: TASK, changed: ['title'] });

  const user = h.$$('.task-chat-msg--user').at(-1);
  const userCopy = user.querySelector(':scope > .task-chat-msg-copy');
  assert.ok(userCopy.previousElementSibling === user.querySelector('.task-chat-body'), 'after the bubble in reading order');
  assert.equal(userCopy.title, 'taskChat.copy.message');
  assert.equal(userCopy.hidden, false);
  click(userCopy);
  await settleCopy();
  click(h.$$('.task-chat-msg--assistant').at(-1).querySelector(':scope > .task-chat-msg-copy'));
  await settleCopy();
  assert.deepEqual(h.copies, ['Plan the **next** step:\n- one\n- two', 'Pick *one*.']);
  assert.ok(userCopy.hasAttribute('data-copied'));

  assert.equal(h.$$('.task-chat-msg--system').length, 1);
  assert.equal(h.$$('.task-chat-msg--system .task-chat-msg-copy, .task-chat-msg--system .task-chat-copy').length, 0, 'a notice has no Copy');
});

test('(TPT9296) a refused clipboard falls back to execCommand(\'copy\') beside the button and still says Copied', async (t) => {
  const h = copyHarness(t);
  h.start();
  const whole = h.$('.task-chat-msg--assistant > .task-chat-msg-copy');
  // Electron's answer when the session's permission handler denies 'clipboard-sanitized-write'.
  h.env.navigator = { clipboard: { writeText: async () => {
    throw Object.assign(new Error("Failed to execute 'writeText' on 'Clipboard': Write permission denied."), { name: 'NotAllowedError' });
  } } };
  const execs = [];
  h.doc.execCommand = (command) => {
    const el = h.doc.activeElement;
    execs.push({ command, text: el.value.slice(el.selectionStart, el.selectionEnd), beside: el.parentNode === whole.parentNode });
    return true;
  };
  click(whole);
  await settleCopy();
  assert.deepEqual(execs, [{ command: 'copy', text: 'Hello.', beside: true }], 'the exact text, from a buffer next to the button');
  assert.equal(whole.title, 'taskChat.copy.copied');
  assert.ok(whole.hasAttribute('data-copied'));
  assert.deepEqual(h.toasts, [], 'no failure toast: the text was copied');
  assert.equal(h.logs.length, 1);
  assert.equal(h.logs[0][0], 'warn');
  assert.match(h.logs[0][1], /NotAllowedError: Failed to execute 'writeText' on 'Clipboard': Write permission denied\./, 'the real reason is logged');
  assert.equal(h.$$('.task-chat-msg textarea').length, 0, 'the buffer is removed again');
});

test('(TPT9134) a copy neither clipboard path can make shows the failure toast and leaves the label as it was', async (t) => {
  const h = copyHarness(t);
  h.start();
  const whole = h.$('.task-chat-msg--assistant > .task-chat-msg-copy');
  h.env.navigator = { clipboard: { writeText: async () => { throw new Error('Document is not focused.'); } } };
  h.doc.execCommand = () => false;
  click(whole);
  await settleCopy();
  // No Clipboard API at all (an insecure origin) and no execCommand fail the same way.
  delete h.doc.execCommand;
  h.env.navigator = {};
  click(whole);
  await settleCopy();
  assert.deepEqual(h.toasts, [{ message: 'taskChat.copy.failed', type: 'error' }, { message: 'taskChat.copy.failed', type: 'error' }]);
  assert.deepEqual(h.copies, []);
  assert.equal(whole.title, 'taskChat.copy.message');
  assert.equal(whole.hasAttribute('data-copied'), false);
  assert.equal(h.timers.filter(timer => timer.ms === 1500).length, 0);
  assert.deepEqual(h.logs.map(([level]) => level), ['warn', 'error', 'warn', 'error'], 'each failed path is logged');
});

test('(TPT9134) a focused code-block Copy keeps its focus while the reply streams on', (t) => {
  const h = copyHarness(t);
  h.start();
  h.turn();
  h.feed({ type: 'data', data: '```sh\nnpm ci\n```\n\nNext' });
  const button = h.$$('pre > .task-chat-copy').at(-1);
  button.focus();
  assert.ok(h.doc.activeElement === button);
  h.feed({ type: 'data', data: ' step.' });
  assert.ok(h.$$('pre > .task-chat-copy').at(-1) === button, 'the same button is in the re-rendered block');
  assert.ok(h.doc.activeElement === button, 'the repaint does not drop keyboard focus');
});

test('(TPT9134) turns restored from history — on reattach and on a resume — carry the same Copy buttons', async (t) => {
  const h = copyHarness(t);
  h.env.open('TPT1');
  h.feed({ type: 'chat-history-reset', running: false, messages: [
    { role: 'user', content: 'seed', seed: true },
    { role: 'assistant', content: 'Use:\n\n```sh\nnpm ci\n```' },
    { role: 'user', content: 'Thanks' },
  ] });
  h.feed({ type: 'config', objectiveProviders: [] });
  assert.equal(h.$$('.task-chat-msg--assistant pre > .task-chat-copy').length, 1);
  assert.deepEqual(h.$$('.task-chat-msg > .task-chat-msg-copy').map(btn => btn.hidden), [false, false]);
  h.env.close();

  h.env.open('TPT2');
  h.feed({ type: 'config', objectiveProviders: [] });
  h.env.beginResume('h-1');
  h.feed({
    type: 'chat-history-resumed', historyId: 'h-1', provider: 'claude', transcriptUnavailable: false,
    messages: [
      { role: 'user', content: 'How do I build?', restored: true },
      { role: 'assistant', content: 'Like this:\n\n```sh\nnpm run build\n```', restored: true },
    ],
  });
  const restored = h.$$('.task-chat-msg--restored');
  assert.equal(restored.length, 2);
  assert.ok(restored.every(el => el.querySelector(':scope > .task-chat-msg-copy')), 'every restored turn has a whole-message Copy');
  assert.equal(h.$$('.task-chat-msg--resumed .task-chat-msg-copy').length, 0, 'the resumed-session line has none');
  click(h.$('.task-chat-msg--restored pre > .task-chat-copy'));
  await settleCopy();
  assert.deepEqual(h.copies, ['npm run build']);
});

test('(TPT9134) a language switch relabels the Copy buttons', (t) => {
  const h = copyHarness(t);
  h.start();
  h.turn('Hi');
  h.feed({ type: 'objective-result', content: '```js\nx();\n```' });
  const names = () => h.$$('.task-chat-copy, .task-chat-msg-copy')
    .map(btn => [btn.className, btn.title, btn.querySelector('.task-chat-copy-label').textContent]);
  assert.deepEqual(names(), [
    ['task-chat-msg-copy', 'taskChat.copy.message', 'taskChat.copy.message'],
    ['task-chat-msg-copy', 'taskChat.copy.message', 'taskChat.copy.message'],
    ['task-chat-msg-copy', 'taskChat.copy.message', 'taskChat.copy.message'],
    ['task-chat-copy', 'taskChat.copy.button', 'taskChat.copy.button'],
  ]);
  h.setLocale('uk');
  h.doc.dispatchEvent(new h.doc.defaultView.Event('tiptask:reload'));
  assert.deepEqual(names(), [
    ['task-chat-msg-copy', 'uk:taskChat.copy.message', 'uk:taskChat.copy.message'],
    ['task-chat-msg-copy', 'uk:taskChat.copy.message', 'uk:taskChat.copy.message'],
    ['task-chat-msg-copy', 'uk:taskChat.copy.message', 'uk:taskChat.copy.message'],
    ['task-chat-copy', 'uk:taskChat.copy.button', 'uk:taskChat.copy.button'],
  ]);
});

// ── (TPT9383) Progress notes and the answer ──
// The reported turn: the agent says what it will check, calls two tools (one fails), then answers.
// The note and the answer used to share one block ("…read them.Yes. The wizard…") with the chips
// under both; each is its own block now, the chips between them.

const NOTE = "I'll check how the wizard saves preset selections and how the planner and task agents read them.";
const ANSWER = 'Yes. The wizard sends projectPresets through the existing POST /api/projects endpoint.';
const LIST_TAGS = { id: 'toolu_1', name: 'mcp__tipatask__list_system_tags', server: 'tipatask', tool: 'list_system_tags', at: NOTE.length };
const KB_DOC = { id: 'toolu_2', name: 'mcp__tipatask__get_tag_architecture', server: 'tipatask', tool: 'get_tag_architecture', at: NOTE.length, input: { tag_name: 'tt-api-projects' } };
const STORED_REPLY = {
  role: 'assistant', content: `${NOTE}\n\n${ANSWER}`, breaks: [NOTE.length],
  tools: [{ ...LIST_TAGS, status: 'done' }, { ...KB_DOC, status: 'error', error: 'not found' }], dialogs: [], taskEvents: [],
};
const SPLIT = ['task-chat-note task-chat-md task-chat-step', 'task-chat-tools task-chat-step', 'task-chat-body task-chat-md'];

const flowOf = reply => [...reply.querySelector(':scope > .task-chat-flow').children];
const classesOf = reply => flowOf(reply).map(el => el.className);

test('(TPT9383) the screenshot turn: the note, then its tool chips, then the answer — separate blocks', async (t) => {
  const h = copyHarness(t);
  h.start();
  h.turn('Does the API take preset selections?');
  h.feed({ type: 'data', data: NOTE.slice(0, 40) });
  h.feed({ type: 'data', data: NOTE.slice(40) });
  const reply = h.$$('.task-chat-msg--assistant').at(-1);
  assert.deepEqual(classesOf(reply), ['task-chat-body task-chat-md'], 'one block while the first run streams');

  // What every provider loop sends when the agent calls a tool after writing text.
  h.feed({ type: 'task-chat-segment', taskKey: 'TPT1', at: NOTE.length });
  h.feed({ type: 'task-chat-tool', taskKey: 'TPT1', tool: { ...LIST_TAGS, status: 'running' } });
  h.feed({ type: 'task-chat-tool', taskKey: 'TPT1', tool: { ...LIST_TAGS, status: 'done' } });
  h.feed({ type: 'task-chat-tool', taskKey: 'TPT1', tool: { ...KB_DOC, status: 'running' } });
  h.feed({ type: 'task-chat-tool', taskKey: 'TPT1', tool: { ...KB_DOC, status: 'error', error: 'not found' } });
  assert.deepEqual(classesOf(reply), SPLIT, 'the note is closed and its chips follow it');
  const [note, tools, answer] = flowOf(reply);
  assert.equal(note.textContent, NOTE);
  assert.deepEqual([...tools.children].map(el => [el.dataset.widgetId, el.dataset.status]), [['toolu_1', 'done'], ['toolu_2', 'error']]);
  assert.ok(answer.querySelector('.chat-typing-indicator'), 'the answer is on its way');
  assert.equal(answer.hidden, false);
  const chip = tools.firstElementChild;

  // The provider opens the answer on a blank line.
  h.feed({ type: 'data', data: `\n\n${ANSWER.slice(0, 12)}` });
  h.feed({ type: 'data', data: ANSWER.slice(12) });
  assert.equal(flowOf(reply)[2].textContent, ANSWER, 'later text starts a new block');
  assert.ok(flowOf(reply)[0] === note && tools.firstElementChild === chip, 'the note and its chips stay as drawn while the answer streams');

  // Claude's result is the streamed text, trimmed: the split stays.
  h.feed({ type: 'objective-result', content: `${NOTE}\n\n${ANSWER}`.trim() });
  h.feed({ type: 'chat-ready' });
  assert.deepEqual(classesOf(reply), SPLIT);
  assert.deepEqual([flowOf(reply)[0].textContent, flowOf(reply)[2].textContent], [NOTE, ANSWER]);
  assert.doesNotMatch(reply.textContent, /them\.Yes/, 'never glued');
  assert.equal(reply.querySelector('.task-chat-widgets').children.length, 0, 'no chips under both blocks');

  // Copy takes the final answer only, and says so.
  const whole = reply.querySelector(':scope > .task-chat-msg-copy');
  assert.equal(whole.hidden, false);
  assert.equal(whole.title, 'taskChat.copy.answer');
  click(whole);
  await settleCopy();
  assert.deepEqual(h.copies, [ANSWER]);
});

test('(TPT9383) reopening a chat splits its stored replies again', (t) => {
  const h = copyHarness(t);
  h.env.open('TPT1');
  h.feed({
    type: 'chat-history-reset',
    running: false,
    messages: [
      { role: 'user', content: 'seed', seed: true },
      { role: 'assistant', content: 'Hello.' },
      { role: 'user', content: 'Does the API take preset selections?' },
      STORED_REPLY,
    ],
  });
  h.feed({ type: 'config', objectiveProviders: [] });
  const [hello, reply] = h.$$('.task-chat-msg--assistant');
  assert.deepEqual(classesOf(hello), ['task-chat-body task-chat-md'], 'a reply without tool calls stays one block');
  assert.deepEqual(classesOf(reply), SPLIT);
  assert.equal(flowOf(reply)[0].textContent, NOTE);
  assert.equal(flowOf(reply)[2].textContent, ANSWER);
  assert.deepEqual([...flowOf(reply)[1].children].map(el => el.dataset.widgetId), ['toolu_1', 'toolu_2']);
  assert.equal(reply.querySelector(':scope > .task-chat-msg-copy').title, 'taskChat.copy.answer');
  assert.equal(hello.querySelector(':scope > .task-chat-msg-copy').title, 'taskChat.copy.message');
});

test('(TPT9383) a chat resumed from history shows the read-back note and answer as separate blocks', (t) => {
  const h = copyHarness(t);
  h.env.open('TPT1');
  h.feed({ type: 'config', objectiveProviders: [] });
  h.feed({
    type: 'chat-history-resumed', historyId: 'h1', taskKey: 'TPT1', provider: 'claude', transcriptUnavailable: false,
    messages: [
      { role: 'user', content: 'Does the API take preset selections?', restored: true },
      { role: 'assistant', content: `${NOTE}\n\n${ANSWER}`, breaks: [NOTE.length], restored: true },
    ],
  });
  const reply = h.$('.task-chat-msg--assistant.task-chat-msg--restored');
  assert.deepEqual(classesOf(reply), ['task-chat-note task-chat-md task-chat-step', 'task-chat-body task-chat-md'],
    'the provider\'s file keeps no tool calls: the note and the answer, without chips');
  assert.equal(flowOf(reply)[0].textContent, NOTE);
  assert.equal(flowOf(reply)[1].textContent, ANSWER);
});

test('(TPT9383) a reply whose tools ran after its last text keeps that text as the answer, chips after it', (t) => {
  const h = copyHarness(t);
  h.start();
  h.turn('Rename it.');
  h.feed({ type: 'data', data: 'Renaming TPT1 now.' });
  h.feed({ type: 'task-chat-segment', taskKey: 'TPT1', at: 18 });
  h.feed({ type: 'task-chat-tool', taskKey: 'TPT1', tool: { id: 'u1', name: 'mcp__tipatask__update_task', server: 'tipatask', tool: 'update_task', at: 18, status: 'done' } });
  const reply = h.$$('.task-chat-msg--assistant').at(-1);
  assert.deepEqual(classesOf(reply), SPLIT, 'while it streams, the text is a note: more may follow');
  h.feed({ type: 'chat-ready' });
  assert.deepEqual(classesOf(reply), ['task-chat-body task-chat-md', 'task-chat-tools'], 'done: the last text is the answer');
  assert.equal(flowOf(reply)[0].textContent, 'Renaming TPT1 now.');
  assert.equal(reply.querySelector(':scope > .task-chat-msg-copy').title, 'taskChat.copy.message');
});

// (TPT9607) Opening a file switches the chat's layout, and the drawer moves the surface it is handed
// between the card and the board area (preview-drawer.js, the `surface` option): the window's own
// panel, or in a workspace pane the workspace's panel, found at each switch. While it moves, the
// drawer calls the hook's `after` on every frame with `{ frame: true }` to keep the transcript in
// place; the composer re-measures its text only at the switch and once the move settles, so text
// being typed never shifts under the caret mid-move.
test('(TPT9607) the file viewer moves the window or the workspace, and the composer re-measures outside the move frames', (t) => {
  const h = harness(t);
  const drawers = [];
  h.env.createPreviewDrawer = (host, opts) => { drawers.push({ host, opts }); return { destroy() {} }; };
  let grows = 0;
  h.env.autoGrowTextarea = () => { grows++; };
  h.start();
  const windowPanel = h.$('.task-chat-modal .task-chat-panel');
  assert.ok(windowPanel, 'the standalone window');
  const { host, opts } = drawers.at(-1);
  assert.equal(host === windowPanel, true, 'the drawer docks in the chat panel');
  assert.equal(opts.surface() === windowPanel, true, 'the window moves its own panel');
  const after = opts.onLayoutChange();
  assert.equal(typeof after, 'function');
  grows = 0;
  after({ frame: true });
  after({ frame: true });
  assert.equal(grows, 0, 'no composer re-measure on a move frame');
  after({ frame: false });
  assert.equal(grows, 1, 'the composer re-measures once the move settles');
  after();
  assert.equal(grows, 2, 'and at the switch, which passes no phase');
  h.env.close();

  // In a workspace pane the workspace's panel moves: the same nodes, the pane inside it.
  const workspace = h.doc.createElement('div');
  workspace.className = 'task-edit-panel task-edit-panel--tabs';
  workspace.innerHTML = '<div class="task-modal-pane task-modal-pane--chat"></div>';
  h.doc.body.appendChild(workspace);
  const handle = h.env.mount(workspace.querySelector('.task-modal-pane--chat'), 'TPT1');
  const embedded = drawers.at(-1);
  assert.equal(embedded.host === workspace.querySelector('.task-chat-panel'), true, 'the drawer docks in the pane\'s chat panel');
  assert.equal(embedded.opts.surface() === workspace, true, 'the workspace panel is what moves');
  // A Reset re-render carries the pane into a new workspace panel: the next switch finds that one.
  const rebuilt = h.doc.createElement('div');
  rebuilt.className = 'task-edit-panel task-edit-panel--tabs';
  rebuilt.appendChild(workspace.querySelector('.task-modal-pane--chat'));
  workspace.replaceWith(rebuilt);
  assert.equal(embedded.opts.surface() === rebuilt, true, 'found again at each switch');
  handle.dispose();
});
