import test from 'node:test';
import assert from 'node:assert/strict';
import { Window } from 'happy-dom';
import {
  FRONTIER_BYPASS_OPT_OUT_KEY, FRONTIER_EFFORT_OPT_OUT_KEY, isFrontierMaxPick,
  maybeShowFrontierBypassNotice, maybeShowFrontierEffortNotice, maybeShowFrontierPickNotice,
} from './frontier-effort-notice.js';
import { LOCALES, setLocale } from './i18n.js';

function noticeWindow(t) {
  const window = new Window({ url: 'http://localhost/' });
  const saved = new Map();
  for (const key of ['document', 'localStorage', 'MutationObserver', 'getComputedStyle']) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value: window[key], configurable: true, writable: true });
  }
  t.after(async () => {
    setLocale('en');
    await window.happyDOM.abort();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  return window;
}

test('matches Claude Fable and GPT Astra at the highest effort for their agents', () => {
  assert.equal(isFrontierMaxPick('claude', 'claude-fable-5', 'max'), true);
  assert.equal(isFrontierMaxPick('claude', 'claude-fable-5-1', 'max'), true);
  assert.equal(isFrontierMaxPick('codex', 'gpt-6.2-astra', 'max'), true);
  assert.equal(isFrontierMaxPick('codex', 'GPT-6.2-Astra', 'xhigh'), true);
  assert.equal(isFrontierMaxPick('codex', 'gpt-6.2-astra', 'high'), false);
  assert.equal(isFrontierMaxPick('claude', 'claude-fable-5', 'medium'), false);
  assert.equal(isFrontierMaxPick('claude', 'claude-fable-5', 'xhigh'), false);
  assert.equal(isFrontierMaxPick('codex', 'gpt-6.2-sol', 'max'), false);
  assert.equal(isFrontierMaxPick('claude', 'claude-opus-5', 'max'), false);
  assert.equal(isFrontierMaxPick('pi', 'gpt-6.2-astra', 'max'), false);
  assert.equal(isFrontierMaxPick('codex', null, 'max'), false);
});

test('renders each locale and allows one notice at a time for a pick', async t => {
  noticeWindow(t);
  assert.equal(await maybeShowFrontierEffortNotice('claude', 'claude-fable-5', 'high'), false);
  assert.equal(document.querySelector('.frontier-effort-overlay'), null);
  for (const [locale, strings] of Object.entries(LOCALES)) {
    setLocale(locale);
    const choice = maybeShowFrontierEffortNotice('claude', 'claude-fable-5', 'max');
    assert.equal(await maybeShowFrontierEffortNotice('claude', 'claude-fable-5', 'max'), false);
    const dialogs = document.querySelectorAll('.frontier-effort-modal');
    assert.equal(dialogs.length, 1, locale);
    const dialog = dialogs[0];
    for (const [selector, key] of Object.entries({
      'h2': 'title', 'p': 'message', 'label': 'optOut', '.btn-cancel': 'keepMax', '.btn-confirm': 'useHigh',
    })) {
      assert.equal(dialog.querySelector(selector).textContent.trim(), strings[`frontierEffort.${key}`], locale);
    }
    const useHigh = locale === 'en';
    dialog.querySelector(useHigh ? '.btn-confirm' : '.btn-cancel').click();
    assert.equal(await choice, useHigh);
    assert.equal(document.querySelector('.frontier-effort-overlay'), null);
  }
});

test('persists opt-out for both model families after acknowledgment', async t => {
  const window = noticeWindow(t);
  const pick = () => maybeShowFrontierEffortNotice('codex', 'gpt-6.2-astra', 'max');
  let choice = pick();
  document.querySelector('.frontier-effort-modal input').checked = true;
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
  assert.equal(await choice, false);
  assert.equal(localStorage.getItem(FRONTIER_EFFORT_OPT_OUT_KEY), null);

  choice = pick();
  document.querySelector('.frontier-effort-modal input').checked = true;
  document.querySelector('.frontier-effort-modal .btn-cancel').click();
  assert.equal(await choice, false);
  assert.equal(localStorage.getItem(FRONTIER_EFFORT_OPT_OUT_KEY), '1');
  assert.equal(await pick(), false);
  assert.equal(await maybeShowFrontierEffortNotice('claude', 'claude-fable-5', 'max'), false);
  assert.equal(document.querySelector('.frontier-effort-overlay'), null);
});

test('Bypass notice uses the effective mode and renders in every locale', async t => {
  noticeWindow(t);
  const pick = options => maybeShowFrontierBypassNotice('codex', 'gpt-6.2-astra', 'xhigh', options);
  assert.equal(await pick({ task: { agentPermissionMode: 'auto' }, projectDefault: 'bypass' }), false);
  assert.equal(await pick({ task: {}, projectDefault: 'auto' }), false);
  assert.equal(document.querySelector('.frontier-effort-modal'), null);

  for (const [locale, strings] of Object.entries(LOCALES)) {
    setLocale(locale);
    for (const options of [
      { task: { agentPermissionMode: 'bypass' }, projectDefault: 'auto' },
      { task: { agentPermissionMode: null }, projectDefault: 'bypass' },
    ]) {
      const choice = pick(options);
      const dialog = document.querySelector('.frontier-effort-modal');
      assert.equal(dialog.querySelector('h2').textContent, strings['frontierBypass.title'], locale);
      assert.equal(dialog.querySelector('p').textContent, strings['frontierBypass.message'], locale);
      assert.equal(dialog.querySelector('label').textContent.trim(), strings['frontierEffort.optOut'], locale);
      dialog.querySelector('.btn-confirm').click();
      assert.equal(await choice, true);
    }
  }
});

test('Bypass replaces the plain notice and each opt-out works independently', async t => {
  noticeWindow(t);
  const pick = projectDefault => maybeShowFrontierPickNotice('claude', 'claude-fable-5', 'max', { projectDefault });
  localStorage.setItem(FRONTIER_EFFORT_OPT_OUT_KEY, '1');
  let choice = pick('bypass');
  const dialog = document.querySelector('.frontier-effort-modal');
  assert.equal(dialog.querySelector('h2').textContent, LOCALES.en['frontierBypass.title']);
  dialog.querySelector('input').checked = true;
  dialog.querySelector('.btn-cancel').click();
  assert.equal(await choice, false);
  assert.equal(localStorage.getItem(FRONTIER_BYPASS_OPT_OUT_KEY), '1');

  localStorage.removeItem(FRONTIER_EFFORT_OPT_OUT_KEY);
  assert.equal(await pick('bypass'), false);
  assert.equal(document.querySelector('.frontier-effort-modal'), null);
  choice = pick('auto');
  assert.equal(document.querySelector('.frontier-effort-modal h2').textContent, LOCALES.en['frontierEffort.title']);
  document.querySelector('.frontier-effort-modal .btn-cancel').click();
  assert.equal(await choice, false);
});
