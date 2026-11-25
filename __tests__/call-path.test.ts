import { describe, expect, it } from 'vitest';
import { findCallPath, type CallPathGraph } from '../src/mcp/call-path';
import type { Node, Edge } from '../src/types';
import { formatCallPath } from '../src/mcp/call-path-output';

function fixture(edges: Edge[], count = 40) {
  const nodes = Array.from({ length: count }, (_, i) => ({ id: String(i), name: `f${i}`, kind: 'function' }) as Node);
  const graph: CallPathGraph = {
    getNode: id => nodes.find(n => n.id === id),
    getCallPathEdges: (id, direction, limit) => edges.filter(e => e.kind === 'defines'
      ? e.source === id || e.target === id : e.kind === 'calls' && (direction === 'outgoing' ? e.source : e.target) === id).slice(0, limit),
  };
  return { nodes, graph };
}
const call = (a: number, b: number): Edge => ({ source: String(a), target: String(b), kind: 'calls', line: a + 1 });
describe('bounded directed call paths', () => {
  it('accepts 16 calls and reports a longer chain as depth-limited', () => {
    const { graph, nodes } = fixture(Array.from({ length: 30 }, (_, i) => call(i, i + 1)));
    const r = findCallPath(graph, [nodes[0]!], [nodes[16]!], () => false);
    expect(r.status).toBe('found'); expect(r.hops).toHaveLength(16);
    r.hops.forEach((h, i) => { expect(h.from.id).toBe(String(i)); expect(h.to.id).toBe(String(i + 1)); });
    expect(findCallPath(graph, [nodes[0]!], [nodes[17]!], () => false)).toMatchObject({ status: 'incomplete', reason: 'depth_limit' });
  });
  it('does not charge declaration bindings against the 16-call budget', () => {
    const edges = Array.from({ length: 32 }, (_, i) => ({ ...call(i, i + 1), kind: i % 2 ? 'defines' : 'calls' } as Edge));
    const { graph, nodes } = fixture(edges);
    const result = findCallPath(graph, [nodes[0]!], [nodes[32]!], () => true);
    expect(result.status).toBe('found');
    expect(result.hops.filter(h => !h.binding)).toHaveLength(16);
  });
  it('still finds a lower-call route with more declaration edges', () => {
    const edges = Array.from({ length: 17 }, (_, i) => call(i, i + 1));
    edges.push({ ...call(0, 20), kind: 'defines' });
    for (let i = 20; i < 38; i++) edges.push({ ...call(i, i + 1), kind: 'defines' });
    edges.push(call(38, 17));
    const { graph, nodes } = fixture(edges);
    const result = findCallPath(graph, [nodes[0]!], [nodes[17]!], () => true);
    expect(result.status).toBe('found');
    expect(result.hops.filter(hop => !hop.binding).length).toBeLessThanOrEqual(16);
  });
  it('prints one chain, folds bindings, and marks inferred positions', () => {
    const { graph, nodes } = fixture([call(0, 1), { ...call(1, 2), kind: 'defines' }, { ...call(2, 3), provenance: 'heuristic' }]);
    Object.assign(nodes[0]!, { qualifiedName: 'ns::Entry::run', filePath: 'entry.cpp' });
    Object.assign(nodes[1]!, { qualifiedName: 'ns::Worker::work', filePath: 'worker.h' });
    Object.assign(nodes[2]!, { qualifiedName: 'ns::Worker::work', filePath: 'worker.cpp' });
    Object.assign(nodes[3]!, { qualifiedName: 'ns::Store::save', filePath: 'store.cpp' });
    const result = findCallPath(graph, [nodes[0]!], [nodes[3]!], () => true);
    const output = formatCallPath(result, nodes[0]!, nodes[3]!);
    expect(output.text).toBe('从静态索引找到调用路径 · 2 次调用\n位置表示该函数调用下一步的位置。\n\nEntry::run [entry.cpp:1]\n  → Worker::work [worker.cpp:3]（推断，仅为索引定位）\n  → Store::save');
    expect(output.json.callCount).toBe(2);
    expect(output.json.nodes).toHaveLength(3);
    expect(output.json.calls[1]!.inferred).toBe(true);
  });
  it('disambiguates short names and explains depth-limited results', () => {
    const { nodes } = fixture([]);
    Object.assign(nodes[0]!, { qualifiedName: 'a::Store::save' });
    Object.assign(nodes[1]!, { qualifiedName: 'b::Store::save' });
    const output = formatCallPath({ status: 'incomplete', reason: 'depth_limit', hops: [], visited: 0, examinedEdges: 0, elapsedMs: 0 }, nodes[0]!, nodes[1]!);
    expect(output.text).toContain('在 16 次调用范围内未找到路径');
    expect(output.text).toContain('a::Store::save → b::Store::save');
    expect(output.json.status).toBe('PATH_SEARCH_INCOMPLETE');
  });
  it('does not treat references or reverse calls as a forward path', () => {
    const { graph, nodes } = fixture([call(1, 0), { ...call(0, 2), kind: 'references' }]);
    expect(findCallPath(graph, [nodes[0]!], [nodes[1]!], () => false).status).toBe('not_found');
    expect(findCallPath(graph, [nodes[0]!], [nodes[2]!], () => false).status).toBe('not_found');
  });
  it('crosses validated declaration bindings and retains their evidence', () => {
    const { graph, nodes } = fixture([call(0, 1), { ...call(2, 1), kind: 'defines' }, call(2, 3)]);
    const r = findCallPath(graph, [nodes[0]!], [nodes[3]!], () => true);
    expect(r.status).toBe('found'); expect(r.hops.map(h => h.binding)).toEqual([false, true, false]);
    expect(findCallPath(graph, [nodes[0]!], [nodes[3]!], () => false).status).toBe('not_found');
  });
  it('terminates cycles and handles identical endpoints', () => {
    const { graph, nodes } = fixture([call(0, 1), call(1, 0), call(2, 3), call(3, 2)]);
    expect(findCallPath(graph, [nodes[0]!], [nodes[2]!], () => false).status).toBe('not_found');
    expect(findCallPath(graph, [nodes[0]!], [nodes[0]!], () => false).hops).toEqual([]);
  });
  it('joins a reverse frontier in the correct call direction and preserves inferred evidence', () => {
    const { graph, nodes } = fixture([call(0, 1), call(0, 2), { ...call(1, 3), provenance: 'heuristic' }, call(3, 4)]);
    const r = findCallPath(graph, [nodes[0]!], [nodes[4]!], () => false);
    expect(r.status).toBe('found');
    expect(r.hops.map(h => [h.from.id, h.to.id])).toEqual([['0', '1'], ['1', '3'], ['3', '4']]);
    expect(r.hops[1]!.edge.provenance).toBe('heuristic');
  });
  it('does not claim disconnection when a traversed endpoint is missing from the index', () => {
    const { graph, nodes } = fixture([call(0, 99)]);
    expect(findCallPath(graph, [nodes[0]!], [nodes[39]!], () => false).reason).toBe('missing_index_node');
  });
  it('reports hub truncation and time/node exhaustion as incomplete', () => {
    const { graph, nodes } = fixture(Array.from({ length: 20 }, (_, i) => call(0, i + 1)));
    const budget = { nodes: 5000, edges: 20000, adjacency: 2, ms: 2000 };
    expect(findCallPath(graph, [nodes[0]!], [nodes[39]!], () => false, budget).status).toBe('incomplete');
    expect(findCallPath(graph, [nodes[0]!], [nodes[39]!], () => false, { ...budget, ms: 0 }).reason).toBe('time_budget');
    expect(findCallPath(graph, [nodes[0]!], [nodes[39]!], () => false, { ...budget, nodes: 2 }).reason).toBe('node_budget');
  });
});
