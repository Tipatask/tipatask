'use strict';

// The parent_key rule of the MCP task tools (create_task, update_task): which task a
// `parent_key` may name — an existing task of this project that is not a reservation
// placeholder, not the task itself and not one of its descendants (no parent cycle).
// The API's PATCH /tasks/:key checks only the same-project rule, so this server checks
// the rest before it writes.
//
// Hand-synced twin: api/src/lib/parent-link.js (the remote transport, which reads the
// database directly). The messages are identical on both sides; api/src/routes/mcp.test.js
// runs both over one fixture and compares them.

const { isReservationPlaceholder } = require('../server/reservation-placeholder');

// A walk longer than any real hierarchy. The seen-set stops a cycle already in the data.
const MAX_PARENT_LINK_DEPTH = 100;

const parentLinkMessages = {
  notFound: key => `parent_key ${JSON.stringify(key)} must name an existing task in this project.`,
  reservation: key => `parent_key ${JSON.stringify(key)} is an unfinalized reservation placeholder; finalize it first or choose another parent.`,
  self: key => `parent_key ${JSON.stringify(key)} is the task itself; a task cannot be its own parent.`,
  cycle: (key, childKey) => `parent_key ${JSON.stringify(key)} is a descendant of ${childKey}; linking it would make a parent cycle.`,
};

// parentKey: the normalized key the caller passed. childKey: the task being linked, or
// empty for a task that does not exist yet. getByKey(key) and getById(dbId) return a task
// in the backend's shape ({ id, dbId, parentDbId, isReservation }) or null. Resolves to
// { parent } or { error }.
async function resolveParentLink({ parentKey, childKey = '', getByKey, getById }) {
  if (!parentKey) return { error: parentLinkMessages.notFound(parentKey || '') };
  if (childKey && parentKey === childKey) return { error: parentLinkMessages.self(parentKey) };
  const parent = await getByKey(parentKey);
  if (!parent) return { error: parentLinkMessages.notFound(parentKey) };
  if (isReservationPlaceholder(parent)) return { error: parentLinkMessages.reservation(parentKey) };
  if (childKey) {
    const seen = new Set([parent.dbId]);
    let nextId = parent.parentDbId;
    for (let depth = 0; nextId != null && !seen.has(nextId) && depth < MAX_PARENT_LINK_DEPTH; depth++) {
      seen.add(nextId);
      const ancestor = await getById(nextId);
      if (!ancestor) break;
      if (ancestor.id === childKey) return { error: parentLinkMessages.cycle(parentKey, childKey) };
      nextId = ancestor.parentDbId;
    }
  }
  return { parent };
}

module.exports = { resolveParentLink, parentLinkMessages, MAX_PARENT_LINK_DEPTH };
