'use strict';

// A window reports a complete snapshot. Chained starts can read it with no window open.
// Keep development data outside the checkout too (config.USER_DATA_ROOT defaults to it).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { projectContextIdentity } = require('./api-credentials');
const { normalizeAgentPicks } = require('../agent-picks.mjs');

function picksFile(root) {
  const data = process.env.TIPATASK_USER_DATA || path.join(os.homedir(), '.tipatask', 'local-state');
  const scope = JSON.stringify([path.resolve(root), projectContextIdentity(root)]);
  const key = createHash('sha256').update(scope).digest('hex');
  return path.join(data, 'agent-picks', key + '.json');
}

function readAgentPicks(root) {
  try {
    return normalizeAgentPicks(JSON.parse(fs.readFileSync(picksFile(root), 'utf8')));
  } catch {
    return {}; // Missing or unreadable picker memory never prevents a start.
  }
}

function writeAgentPicks(root, picks) {
  const file = picksFile(root);
  const normalized = normalizeAgentPicks(picks);
  if (!Object.keys(normalized).length) {
    fs.rmSync(file, { force: true });
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + randomUUID();
  try {
    fs.writeFileSync(tmp, JSON.stringify(normalized), { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

module.exports = { readAgentPicks, writeAgentPicks };
