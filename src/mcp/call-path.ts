import { performance } from 'node:perf_hooks';
import type { Edge, Node } from '../types';

export interface CallPathGraph {
  getNode(id: string): Node | null | undefined;
  getCallPathEdges(id: string, direction: 'outgoing' | 'incoming', limit: number): Edge[];
}
export interface PathHop { from: Node; to: Node; edge: Edge; binding: boolean }
export interface CallPathResult {
  status: 'found' | 'not_found' | 'incomplete';
  reason?: string;
  hops: PathHop[];
  visited: number;
  examinedEdges: number;
  elapsedMs: number;
}
const DEFAULT_BUDGET = { nodes: 5000, edges: 20000, adjacency: 2000, ms: 2000 };
export const CALL_PATH_MAX_CALLS = 16;

/** Bidirectional breadth-first traversal of indexed calls, with explicit decl/def bindings.
 * Call depth is internal policy; declaration bindings have zero call cost.
 * Relax depths on rediscovery because a longer edge route can contain fewer calls.
 * Synchronous database calls cannot be preempted; time is checked between reads.
 */
export function findCallPath(
  graph: CallPathGraph, starts: Node[], ends: Node[],
  sameCallable: (a: Node, b: Node) => boolean,
  budget = DEFAULT_BUDGET,
): CallPathResult {
  const started = performance.now();
  const forward = new Map<string, PathHop | null>(starts.map(n => [n.id, null]));
  const reverse = new Map<string, PathHop | null>(ends.map(n => [n.id, null]));
  const forwardDepth = new Map(starts.map(n => [n.id, 0]));
  const reverseDepth = new Map(ends.map(n => [n.id, 0]));
  const nodes = new Map([...starts, ...ends].map(n => [n.id, n]));
  let left = starts.map(n => n.id), right = ends.map(n => n.id), examinedEdges = 0;
  let gap = false, depthLimited = false;
  const finish = (status: CallPathResult['status'], reason?: string, hops: PathHop[] = []): CallPathResult => ({
    status, reason, hops, visited: new Set([...forward.keys(), ...reverse.keys()]).size,
    examinedEdges, elapsedMs: performance.now() - started,
  });
  const join = (id: string): CallPathResult => {
    const before: PathHop[] = [], after: PathHop[] = [];
    let at = id, hop: PathHop | null | undefined;
    while ((hop = forward.get(at))) { before.push(hop); at = hop.from.id; }
    at = id;
    while ((hop = reverse.get(at))) { after.push(hop); at = hop.to.id; }
    return finish('found', undefined, [...before.reverse(), ...after]);
  };
  for (const id of left) if (reverse.has(id)) return join(id);
  while (left.length && right.length) {
    const outgoing = left.length <= right.length;
    const frontier = outgoing ? left : right, own = outgoing ? forward : reverse, other = outgoing ? reverse : forward;
    const ownDepth = outgoing ? forwardDepth : reverseDepth, otherDepth = outgoing ? reverseDepth : forwardDepth;
    const next: string[] = [];
    for (const id of frontier) {
      if (performance.now() - started >= budget.ms) return finish('incomplete', 'time_budget');
      if (examinedEdges >= budget.edges) return finish('incomplete', 'edge_budget');
      const cap = Math.min(budget.adjacency, budget.edges - examinedEdges);
      const edges = graph.getCallPathEdges(id, outgoing ? 'outgoing' : 'incoming', cap + 1);
      if (performance.now() - started >= budget.ms) return finish('incomplete', 'time_budget');
      const current = nodes.get(id)!;
      for (const edge of edges.slice(0, cap)) {
        examinedEdges++;
        const binding = edge.kind === 'defines';
        if (!binding && edge.kind !== 'calls') continue;
        const target = binding ? (edge.source === id ? edge.target : edge.source) : outgoing ? edge.target : edge.source;
        const depth = ownDepth.get(id)! + (binding ? 0 : 1);
        if ((ownDepth.get(target) ?? Infinity) <= depth) continue;
        const node = nodes.get(target) ?? graph.getNode(target);
        if (!node) { gap = true; continue; }
        if (binding && !sameCallable(current, node)) continue;
        if (depth > CALL_PATH_MAX_CALLS) { depthLimited = true; continue; }
        nodes.set(target, node);
        const hop = { from: outgoing ? current : node, to: outgoing ? node : current, edge, binding };
        own.set(target, hop);
        ownDepth.set(target, depth);
        if (other.has(target) && depth + otherDepth.get(target)! <= CALL_PATH_MAX_CALLS) return join(target);
        if (forward.size + reverse.size >= budget.nodes) return finish('incomplete', 'node_budget');
        next.push(target);
      }
      if (edges.length > cap) return finish('incomplete', 'adjacency_budget');
    }
    if (outgoing) left = next; else right = next;
  }
  return finish(gap || depthLimited ? 'incomplete' : 'not_found', gap ? 'missing_index_node' : depthLimited ? 'depth_limit' : undefined);
}
