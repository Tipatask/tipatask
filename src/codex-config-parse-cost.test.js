'use strict';

// `.codex/config.toml` is read from the project, a file any cloned repository can supply. toml 4.x
// parsed one long dotted key in quadratic time (GHSA-9j65-hcg3-gc64): 16,000 segments, about 100 KB,
// held the server for seconds on every read. The bound is relative to the runner's own speed, so
// the test never races a fixed delay (tt-ci.md § Writing tests that pass on GitHub, item 16): the
// hostile file may take at most four times as long as an ordinary config with the same number of
// keys, which every parser version reads in linear time. toml 4.2.0 misses that bound about twenty
// times over; 5.0.1 meets it with the same margin.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const toml = require('toml');
const { listProjectMcpServerNames } = require('./codex-mcp-config');

const SEGMENTS = 16000;
const SERVER_TABLE = '\n[mcp_servers.demo]\ncommand = "demo"\n';

function projectWithConfig(t, body) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-toml-cost-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.codex'));
  fs.writeFileSync(path.join(root, '.codex', 'config.toml'), body);
  return root;
}

// The fastest of a few runs: a busy runner can only ever make a run slower.
function fastestMs(fn, runs = 3) {
  let best = Infinity;
  for (let i = 0; i < runs; i++) {
    const start = process.hrtime.bigint();
    fn();
    best = Math.min(best, Number(process.hrtime.bigint() - start) / 1e6);
  }
  return best;
}

test('a 16,000-segment dotted key in .codex/config.toml parses in linear time', (t) => {
  const keys = Array.from({ length: SEGMENTS }, (_, i) => `k${i}`);
  const hostileBody = `${keys.join('.')} = 1\n${SERVER_TABLE}`;
  const hostile = projectWithConfig(t, hostileBody);
  const ordinary = projectWithConfig(t, `${keys.map(key => `${key} = 1`).join('\n')}\n${SERVER_TABLE}`);

  // Both files parse completely: the table after the long key is still read.
  assert.deepEqual(listProjectMcpServerNames(hostile), ['demo']);
  assert.deepEqual(listProjectMcpServerNames(ordinary), ['demo']);
  let node = toml.parse(hostileBody);
  for (const key of keys) node = node[key];
  assert.equal(node, 1);

  const hostileMs = fastestMs(() => listProjectMcpServerNames(hostile));
  const ordinaryMs = fastestMs(() => listProjectMcpServerNames(ordinary));
  assert.ok(hostileMs <= ordinaryMs * 4,
    `the long dotted key took ${hostileMs.toFixed(1)} ms, the ordinary config ${ordinaryMs.toFixed(1)} ms`);
});
