/**
 * Graph validation for a plan, run once at submit time, before anything is
 * stored or any agent is started.
 *
 * ABCA equivalent: `validateDag` in cdk/src/handlers/shared/orchestration-dag.ts,
 * called from orchestration-discovery.ts:124.
 */

export interface GraphNode {
  readonly key: string;
  readonly dependsOn: readonly string[];
}

export type GraphRejection = 'duplicate_key' | 'missing_dependency' | 'self_dependency' | 'cycle';

export type GraphValidation =
  | {
    readonly ok: true;
    /** Topological layers: layer 0 has no dependencies, layer n depends only on earlier layers. */
    readonly layers: readonly (readonly string[])[];
  }
  | { readonly ok: false; readonly reason: GraphRejection; readonly message: string };

/**
 * Check that the plan is a DAG (directed acyclic graph).
 *
 * Why reject a cycle instead of trying to run it: if A waits for B and B waits
 * for A, neither can ever start. The plan would sit there forever while looking
 * "in progress". Rejecting it at submit costs nothing; finding it later costs a
 * stuck plan and a confused user. The message names the cycle so the user can
 * fix it, usually by pulling the shared part out into a third task both depend on.
 */
export function validateGraph(nodes: readonly GraphNode[]): GraphValidation {
  const keys = new Set<string>();
  for (const n of nodes) {
    if (keys.has(n.key)) {
      return { ok: false, reason: 'duplicate_key', message: `Task key "${n.key}" is used more than once.` };
    }
    keys.add(n.key);
  }

  for (const n of nodes) {
    for (const dep of n.dependsOn) {
      if (dep === n.key) {
        return { ok: false, reason: 'self_dependency', message: `Task "${n.key}" depends on itself.` };
      }
      if (!keys.has(dep)) {
        return {
          ok: false,
          reason: 'missing_dependency',
          message: `Task "${n.key}" depends on "${dep}", which is not in the plan.`,
        };
      }
    }
  }

  const cycle = findCycle(nodes);
  if (cycle) {
    return {
      ok: false,
      reason: 'cycle',
      message: `The plan has a dependency cycle: ${cycle.join(' → ')}. `
        + 'Tasks in a cycle can never start. Move the shared work into a separate task that both depend on.',
    };
  }

  return { ok: true, layers: topologicalLayers(nodes) };
}

/**
 * Depth-first search with three colours. Meeting a GREY node (one still on the
 * current path) means we walked back into our own path: that is a cycle.
 * Returns the cycle as a path that starts and ends on the same key.
 */
function findCycle(nodes: readonly GraphNode[]): string[] | undefined {
  const deps = new Map(nodes.map((n) => [n.key, n.dependsOn]));
  const colour = new Map<string, 'grey' | 'black'>();
  const path: string[] = [];

  const visit = (key: string): string[] | undefined => {
    colour.set(key, 'grey');
    path.push(key);
    for (const dep of deps.get(key) ?? []) {
      const c = colour.get(dep);
      if (c === 'grey') return [...path.slice(path.indexOf(dep)), dep];
      if (c === undefined) {
        const found = visit(dep);
        if (found) return found;
      }
    }
    path.pop();
    colour.set(key, 'black');
    return undefined;
  };

  // Sorted so the reported cycle is the same on every run.
  for (const key of [...deps.keys()].sort()) {
    if (colour.get(key) === undefined) {
      const found = visit(key);
      if (found) return found;
    }
  }
  return undefined;
}

/** Kahn's algorithm, grouped by layer. Only called on an acyclic graph. */
function topologicalLayers(nodes: readonly GraphNode[]): string[][] {
  const remaining = new Map(nodes.map((n) => [n.key, new Set(n.dependsOn)]));
  const layers: string[][] = [];
  while (remaining.size > 0) {
    const layer = [...remaining.entries()].filter(([, d]) => d.size === 0).map(([k]) => k).sort();
    layers.push(layer);
    for (const k of layer) remaining.delete(k);
    for (const d of remaining.values()) for (const k of layer) d.delete(k);
  }
  return layers;
}
