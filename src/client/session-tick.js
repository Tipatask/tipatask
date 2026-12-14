// ── The objective session tick (TPT9629) ──
// The one tick a finished objective session shows: on its tab header in the Create modal
// (chat-ui.js, .chat-tab-tick) and on its row in the left menu's Create flyout (create-flyout.js,
// the ready .create-flyout-session-mark). Both draw this glyph, and styles.css paints both in the same
// token, weight and size, so the two never drift apart. No imports.
export const SESSION_TICK = '✓';
