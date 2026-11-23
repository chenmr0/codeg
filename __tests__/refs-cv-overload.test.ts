import { beforeAll, expect, it, vi } from 'vitest';
import type CodeGraph from '../src';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { ToolHandler } from '../src/mcp/tools';

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['cpp']);
});

// Older indexes can contain a defines edge for every same-arity pair. Model
// those edges explicitly so the query test is independent of resolver ranking.
function indexedMethods(files: Record<string, string>) {
  const nodes = Object.entries(files).flatMap(([file, source]) =>
    extractFromSource(file, source).nodes.filter(node => node.name === 'flush'));
  const definitions = nodes.filter(node => !node.isDeclaration);
  const declarations = nodes.filter(node => node.isDeclaration);
  const edges = definitions.flatMap(def => declarations.map(decl =>
    ({ source: def.id, target: decl.id, kind: 'defines' })));
  const getReferenceSites = vi.fn((_ids: string[]) => ({ sites: [], hasMore: false }));
  const graph = {
    getNodesBySymbolExact: () => nodes,
    getNode: (id: string) => nodes.find(node => node.id === id),
    getNodesByName: () => nodes,
    getIncomingEdges: (id: string) => edges.filter(edge => edge.target === id),
    getOutgoingEdges: (id: string) => edges.filter(edge => edge.source === id),
    getPendingFiles: () => [],
    getReferenceSites,
  } as unknown as CodeGraph;
  const handler = new ToolHandler(graph);
  return async (args: Record<string, unknown>) => {
    getReferenceSites.mockClear();
    const result = await handler.execute('refs', { symbol: 'flush', ...args });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    return nodes.filter(node => getReferenceSites.mock.calls[0]?.[0].includes(node.id))
      .map(node => node.filePath + ':' + node.startLine).sort();
  };
}

it('keeps receiver cv/ref overloads separate for both signature and definition-line pins', async () => {
  const select = indexedMethods({
    'a.hpp': 'struct A {\n int flush() &;\n int flush() const &;\n int flush() &&;\n int flush() volatile &;\n};',
    'a.cpp': 'int A::flush() & { return 1; }\nint A::flush() const & { return 2; }\nint A::flush() && { return 3; }\nint A::flush() volatile & { return 4; }',
  });
  for (const [i, suffix] of ['&', 'const &', '&&', 'volatile &'].entries()) {
    const expected = [`a.cpp:${i + 1}`, `a.hpp:${i + 2}`];
    expect(await select({ file: 'a.cpp', line: i + 1 })).toEqual(expected);
    expect(await select({ symbol: 'A::flush() ' + suffix })).toEqual(expected);
  }
});

it('keeps an ambiguous shared declaration out of queries pinned to either definition', async () => {
  const select = indexedMethods({
    'api.hpp': 'int flush();',
    'production.cpp': 'int flush() { return 1; }',
    'mock.cpp': 'int flush() { return 2; }',
  });
  for (const file of ['production.cpp', 'mock.cpp']) {
    expect(await select({ file, line: 1 })).toEqual([file + ':1']);
  }
});

it('honors case-sensitive class names when a bare lookup is pinned by location', async () => {
  const select = indexedMethods({
    'a.hpp': 'struct Upper { int flush(); };\nstruct upper { int flush(); };',
    'a.cpp': 'int Upper::flush() { return 1; }\nint upper::flush() { return 2; }',
  });
  expect(await select({ file: 'a.cpp', line: 2 })).toEqual(['a.cpp:2', 'a.hpp:2']);
});
