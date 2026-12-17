// ── The objective session tick (TPT9629, TPT9665, TPT9667) ──
// The one mark a ready objective session shows besides the planning spinner: on its tab header in the
// Create modal (chat-ui.js, .chat-tab-tick) and on its row in the left menu's Create flyout
// (create-flyout.js, the ready .create-flyout-session-mark).
// (TPT9667) Once a plan waits unseen with the Create modal closed it is also the mark of the Create
// item itself, on the left menu's icon (template.html, .left-nav-ready-tick) and on the burger menu's
// Create row (template.html, .mobile-menu-mark--ready). All four insert this one string, so they
// draw the same shape; template.html reaches it as window.TipTask.sessionTick.
// (TPT9665) A bold check and nothing around it — a stroked polyline, no circle, no fill — drawn in
// currentColor on a 16-unit grid. styles.css sizes it 1rem (.session-tick; the Create item's badge
// sets its own size) and the holder's `color` paints it (--c-success), so the colour is set where the
// tab's, the row's or the item's other tokens are.
// The shape is decoration: the holder names the state, in the project language, so the SVG is
// hidden from assistive technology. No imports.
export const SESSION_TICK = '<svg class="session-tick" viewBox="0 0 16 16" width="16" height="16" fill="none" '
  + 'stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" '
  + 'aria-hidden="true" focusable="false"><polyline points="2.6 8.6 6.4 12.2 13.4 4"/></svg>';
