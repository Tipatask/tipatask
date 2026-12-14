// Builds a task-key -> [dependency task-keys] graph from a project task list.
// `entries` is [{id, dependencies}] (extra fields like title/status are ignored).
// Keys are lowercased throughout to match the chip input's existing case-
// insensitive dedupe (see addDep()'s `d.toLowerCase()` in task-board.js).
export function buildDepGraph(entries) {
  const graph = new Map();
  const list = Array.isArray(entries) ? entries : [];
  for (const entry of list) {
    if (!entry || !entry.id) continue;
    const key = String(entry.id).toLowerCase();
    const deps = Array.isArray(entry.dependencies) ? entry.dependencies : [];
    graph.set(key, deps.filter(Boolean).map(d => String(d).toLowerCase()));
  }
  return graph;
}

// A reverse breadth-first walk from all destinations records one shortest existing
// dependency path per reachable key. Each hop points toward a root, even when the
// project already contains a cycle. Replacing a root's dependencies does not affect
// which candidates already reach it.
export function cycleNextHops(graph, roots) {
  const next = new Map();
  for (const root of Array.isArray(roots) ? roots : []) {
    if (root) next.set(String(root).toLowerCase(), null);
  }
  if (!next.size || !(graph instanceof Map)) return next;

  const reverse = new Map();
  for (const [node, deps] of graph) {
    for (const dep of deps) {
      if (!reverse.has(dep)) reverse.set(dep, []);
      reverse.get(dep).push(node);
    }
  }
  const queue = [...next.keys()];
  for (let i = 0; i < queue.length; i++) {
    const current = queue[i];
    for (const dependent of reverse.get(current) || []) {
      if (next.has(dependent)) continue;
      next.set(dependent, current);
      queue.push(dependent);
    }
  }
  return next;
}

export function dependencyCyclePath(next, candidate) {
  let key = String(candidate).toLowerCase();
  if (!next.has(key)) return [];
  const path = [];
  while (key !== null) {
    path.push(key);
    key = next.get(key);
  }
  return path;
}

export function collectCycleBlocked(graph, roots) {
  return new Set(cycleNextHops(graph, roots).keys());
}
