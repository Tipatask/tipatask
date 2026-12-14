// (TPT9564) The Workflow settings' message for a failed status write (add, rename, recolor,
// role move, delete, reorder). The API refuses a status name holding <, >, " or a control
// character, an empty or over-long name, and a color that is not a palette token with 400
// { error, code } (validateStatusFields() in api/src/lib/task-statuses.js); those codes are
// shown in the project language. Any other failure shows the server's own text through
// `detail` (api-client.js errorDetail(), which drops Electron's "Error invoking remote
// method" prefix), and the generic "Failed to save" only when there is no text at all.
// Pure: `t` and `detail` are passed in, so the module imports nothing.

const STATUS_RULE_KEYS = new Map([
  ['status_name_required', 'settings.workflow.nameRequired'],
  ['status_name_too_long', 'settings.workflow.nameTooLong'],
  ['status_name_characters', 'settings.workflow.nameCharacters'],
  ['status_color_invalid', 'settings.workflow.colorInvalid'],
]);

export function statusWriteErrorText(err, t, detail = (e) => e?.message) {
  const key = STATUS_RULE_KEYS.get(err?.code);
  if (key) return t(key);
  const text = typeof detail === 'function' ? detail(err) : '';
  return (typeof text === 'string' && text.trim()) || t('settings.workflow.saveFailed');
}
