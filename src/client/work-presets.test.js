import test from 'node:test';
import assert from 'node:assert/strict';
import { Window } from 'happy-dom';
import { WORK_PRESETS, workPresetCardsHtml } from './work-presets.js';
import { setLocale, t } from './i18n.js';

// (TPT9540) workPresetCardsHtml() is the one work-domain picker: the create wizard's Work presets
// step and Settings ▸ Presets both render it, so both show the same cards. The markup is parsed
// in happy-dom and checked card by card.
async function withCards(markup, check) {
  const window = new Window();
  try {
    const host = window.document.createElement('div');
    host.innerHTML = markup;
    await check(host, window.document);
  } finally {
    await window.happyDOM.abort();
  }
}

const values = inputs => [...inputs].map(input => input.value);

test('one card per work domain, in order: the icon, a checkbox and its localized caption, in every locale', async () => {
  const names = {};
  try {
    for (const locale of ['en', 'uk', 'zh', 'es']) {
      setLocale(locale);
      await withCards(workPresetCardsHtml(), host => {
        const cards = [...host.children];
        assert.equal(cards.length, WORK_PRESETS.length, 'one card per domain');
        assert.deepEqual(values(host.querySelectorAll('input')), [...WORK_PRESETS]);
        names[locale] = [];
        cards.forEach((card, index) => {
          const id = WORK_PRESETS[index];
          assert.ok(card.matches('label.wizard-work-card'), `${id}: a label card`);
          assert.deepEqual([...card.children].map(el => el.className || el.localName),
            ['wizard-work-icon', 'input', 'wizard-work-name', 'wizard-work-desc'], `${id}: icon, checkbox, name, description`);
          assert.ok(card.querySelector('.wizard-work-icon > svg[aria-hidden="true"]'), `${id}: a decorative icon`);
          const input = card.querySelector('input');
          assert.equal(input.type, 'checkbox');
          assert.equal(input.checked, false, `${id}: nothing is selected by default`);
          assert.equal(input.disabled, false, `${id}: editable by default`);
          const name = card.querySelector('strong.wizard-work-name');
          const desc = card.querySelector('.wizard-work-desc');
          assert.equal(name.textContent, t('wizard.work.' + id));
          assert.equal(desc.textContent, t('wizard.workDesc.' + id));
          assert.doesNotMatch(name.textContent + desc.textContent, /wizard\.work/, `${id}: translated in ${locale}`);
          // The wizard's caption ids by default; the caption labels and describes the checkbox.
          assert.equal(name.id, `wiz-name-${id}`);
          assert.equal(desc.id, `wiz-desc-${id}`);
          assert.equal(input.getAttribute('aria-labelledby'), name.id);
          assert.equal(input.getAttribute('aria-describedby'), desc.id);
          names[locale].push(name.textContent);
        });
      });
    }
  } finally {
    setLocale('en');
  }
  assert.notDeepEqual(names.uk, names.en, 'the cards follow the current locale');
});

test('the selection checks exactly the given domains, from an array or a Set; disabled makes every checkbox read-only', async () => {
  for (const selected of [['home', 'science'], new Set(['home', 'science'])]) {
    await withCards(workPresetCardsHtml({ selected }), host => {
      assert.deepEqual(values(host.querySelectorAll('input:checked')), ['science', 'home'], 'checked in card order');
      assert.equal(host.querySelectorAll('input:disabled').length, 0);
    });
  }
  await withCards(workPresetCardsHtml({ selected: ['retired-domain'] }), host => {
    assert.equal(host.querySelectorAll('input:checked').length, 0, 'an unknown id checks nothing');
  });
  await withCards(workPresetCardsHtml({ selected: ['software'], disabled: true }), host => {
    const inputs = [...host.querySelectorAll('input')];
    assert.ok(inputs.every(input => input.disabled), 'a read-only picker');
    assert.deepEqual(values(inputs.filter(input => input.checked)), ['software'], 'it still shows the selection');
  });
});

test('idPrefix keeps the caption ids of two pickers on one page apart', async () => {
  const markup = `<div data-picker="wizard">${workPresetCardsHtml()}</div>`
    + `<div data-picker="settings">${workPresetCardsHtml({ idPrefix: 'settings-presets' })}</div>`;
  await withCards(markup, (host, document) => {
    document.body.append(host);
    const ids = [...host.querySelectorAll('[id]')].map(el => el.id);
    assert.equal(ids.length, WORK_PRESETS.length * 4);
    assert.equal(new Set(ids).size, ids.length, 'no id repeats');
    for (const picker of host.children) {
      const prefix = picker.dataset.picker === 'wizard' ? 'wiz' : 'settings-presets';
      for (const input of picker.querySelectorAll('input')) {
        const name = document.getElementById(input.getAttribute('aria-labelledby'));
        const desc = document.getElementById(input.getAttribute('aria-describedby'));
        assert.equal(name.id, `${prefix}-name-${input.value}`);
        assert.equal(desc.id, `${prefix}-desc-${input.value}`);
        // Node identity as a boolean: a failing assert.equal on happy-dom nodes never returns.
        assert.equal(name.closest('label') === input.closest('label'), true, 'the caption is on the same card');
        assert.equal(desc.closest('label') === input.closest('label'), true);
      }
    }
  });
});
