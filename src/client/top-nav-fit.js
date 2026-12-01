// ── Top nav fit (TPT9424) ──
// The board's top nav is one 48px nowrap row (C1155): the view tabs, then the filter bar
// (renderFilterBar(), task-board.js). Its natural width depends on the window, the left menu,
// the language and the filters in use, so no single breakpoint fits it. fitTopNav() measures the
// bar and, while it overflows, adds the next compaction step to .top-nav[data-fit]:
//
//   clear      — the Clear button shows its icon instead of its label (title/aria-label keep it)
//   tight      — narrower side and view-tab padding; the tag filter and Reload as 30px squares
//   objectives — only while objective tabs are open (C1462): their labels may shorten
//   menu       — only while objective tabs are open: the burger menu, which lists them, stands
//                in for them in the row
//   tabs       — view tab labels may shorten, down to about their first word
//   people     — the People filter shows only its icon
//   status     — the Status filter label may shorten
//   views      — last resort: the view tabs join the burger menu too, as below 768px, and the
//                filters keep the row
//
// The objective tabs give way before any of the bar's own controls shortens: they are the
// extra, and the burger menu still reaches them.
//
// With no step the bar is the C1155 layout, untouched. styles.css holds what each step does
// (§ Top nav fit). Steps accumulate in this order, so a later one only runs once every earlier
// one is spent: a label never shortens while the search field or an earlier step still has
// room to give.
//
// At 768px and below (TPT9442) the mobile rules hide the view tabs and every filter but People,
// Status and Reload, and the burger sits at the row's end. Long labels (a selected member's name,
// Spanish or Ukrainian) still make that row too wide: the filter group shrinks below its content
// and Reload slides under the burger. There a shorter list applies, TOP_NAV_NARROW_FIT_STEPS —
// tight (1rem side padding, Reload as a 30px square), people, status — and the overflow test
// also counts a filter group whose content runs past its own box.
//
// Called after every change to what the bar holds or how wide it is: updateSearchInputWidth()
// (every render and every search change), refreshFilterBarChrome(), the objective-tab repaint,
// and a ResizeObserver on the bar for window and left-menu resizes.

export const TOP_NAV_FIT_STEPS = Object.freeze(['clear', 'tight', 'objectives', 'menu', 'tabs', 'people', 'status', 'views']);
export const TOP_NAV_NARROW_FIT_STEPS = Object.freeze(['tight', 'people', 'status']);

const NARROW_QUERY = '(max-width: 768px)';

// The controls that can end up last in the row: whatever runs furthest right says whether the
// bar fits. (Groups that are display: contents under a step measure 0 wide and are skipped.)
// Row children only — the burger's own menu (.mobile-menu) lists objective tabs as well.
const ROW_CONTROLS = ':scope > .nav-tabs > *, :scope > .nav-tabs > .nav-objective-tabs > *, '
  + ':scope > .search-group > *, :scope > .search-group > .search-input-wrap > *, :scope > .burger-btn';

// Whether the bar's content runs past its content box. Flex items that cannot shrink any further
// spill into the inline-end padding first, which scrollWidth does not count, so the right edges
// of the controls are compared with the content box as well. With `{ group: true }` (the narrow
// layout) a filter group squeezed below its content counts too: its last controls run on under
// the burger, still inside the bar.
export function topNavOverflows(nav, { group = false } = {}) {
  if (nav.scrollWidth > nav.clientWidth) return true;
  if (group) {
    const filters = nav.querySelector(':scope > .search-group');
    if (filters && filters.clientWidth > 0 && filters.scrollWidth > filters.clientWidth + 0.5) return true;
  }
  const style = getComputedStyle(nav);
  const contentRight = nav.getBoundingClientRect().right
    - (parseFloat(style.paddingRight) || 0) - (parseFloat(style.borderRightWidth) || 0);
  for (const el of nav.querySelectorAll(ROW_CONTROLS)) {
    const rect = el.getBoundingClientRect();
    if (rect.width > 0 && rect.right > contentRight + 0.5) return true;
  }
  return false;
}

// The first word of a phrase: the search placeholder's floor keeps it readable. Intl.Segmenter
// finds word boundaries in scripts written without spaces ("搜索任务…" → "搜索"); plain
// whitespace splitting is the fallback.
export function firstWord(text) {
  const phrase = String(text || '').trim();
  if (!phrase) return '';
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    for (const part of new Intl.Segmenter(undefined, { granularity: 'word' }).segment(phrase)) {
      if (part.isWordLike) return part.segment;
    }
  }
  return phrase.split(/\s+/)[0];
}

function isNarrowViewport() {
  const win = typeof window !== 'undefined' ? window : null;
  return !!(win && typeof win.matchMedia === 'function' && win.matchMedia(NARROW_QUERY).matches);
}

// The objective steps need open objective tabs; with none, "menu" would only add a button.
const OBJECTIVE_STEPS = new Set(['objectives', 'menu']);
function stepApplies(nav, step) {
  return !OBJECTIVE_STEPS.has(step) || !!nav.querySelector('.nav-objective-tabs > *');
}

// Back to the plain C1155 layout. updateSearchInputWidth() measures the Clear button's label
// here before it sizes the search field.
export function resetTopNavFit(nav) {
  if (nav && nav.hasAttribute('data-fit')) nav.removeAttribute('data-fit');
}

let _observer = null;
let _observed = null;

// One observer, on the bar currently in the page (a full render replaces the node).
function observe(nav) {
  if (_observed === nav || typeof ResizeObserver !== 'function') return;
  if (!_observer) {
    _observer = new ResizeObserver(entries => {
      for (const entry of entries) {
        if (entry.target.isConnected) fitTopNav(entry.target);
      }
    });
  }
  if (_observed) _observer.unobserve(_observed);
  _observed = nav;
  _observer.observe(nav, { box: 'border-box' });
}

// Applies the fewest steps that make the bar fit and returns their names, space-separated
// ('' when the bar fits as it is). Every step runs inside this call, before the next paint.
export function fitTopNav(nav = typeof document !== 'undefined' ? document.querySelector('.top-nav') : null) {
  if (!nav || !nav.isConnected) return '';
  observe(nav);
  resetTopNavFit(nav);
  const narrow = isNarrowViewport();
  const steps = narrow ? TOP_NAV_NARROW_FIT_STEPS : TOP_NAV_FIT_STEPS;
  let applied = '';
  for (const step of steps) {
    if (!topNavOverflows(nav, { group: narrow })) break;
    if (!stepApplies(nav, step)) continue;
    applied = applied ? `${applied} ${step}` : step;
    nav.setAttribute('data-fit', applied);
  }
  return applied;
}
