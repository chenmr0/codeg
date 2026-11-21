import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import CodeGraph from '../src/index';
import { QueryBuilder } from '../src/db/queries';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { ToolHandler } from '../src/mcp/tools';
import type { Edge, EdgeKind, Node } from '../src/types';

describe('declaration/definition edge query scope', () => {
  let root: string;
  let graph: CodeGraph;
  let handler: ToolHandler;
  let writer: SqliteDatabase | undefined;
  let db: SqliteDatabase;
  let definition: Node;
  let declaration: Node;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-node-edge-scope-'));
    fs.writeFileSync(path.join(root, 'target.h'), 'class Worker { public: int target(int value); };\n');
    fs.writeFileSync(path.join(root, 'target.cpp'), [
      '#include "target.h"',
      'int Worker::target(int value) { return value; }',
      'void unrelated() {}',
      '',
    ].join('\n'));
    graph = CodeGraph.initSync(root);
    await graph.indexAll();
    writer = graph.isPortableStorage()
      ? createDatabase(graph.getDatabaseFilePath(), { nativeOnly: true }).db
      : undefined;
    db = writer ?? (graph as any).db.getDb();
    const matches = graph.getNodesBySymbolExact('Worker::target');
    definition = matches.find(node => node.isDeclaration !== true)!;
    declaration = matches.find(node => node.isDeclaration === true)!;
    expect(definition).toBeDefined();
    expect(declaration).toBeDefined();
    const other = graph.getNodesByName('unrelated')[0]!;
    const insert = db.prepare('INSERT INTO edges(source, target, kind, line, col) VALUES(?, ?, ?, ?, 0)');
    db.transaction(() => {
      // A hot symbol can have thousands of call sites but only one defines edge.
      // The declaration-only lookup should never retrieve these calls.
      for (let line = 1; line <= 1000; line++) {
        insert.run(other.id, definition.id, 'calls', line);
        insert.run(definition.id, other.id, 'calls', line);
        insert.run(other.id, declaration.id, 'calls', line);
      }
    })();
    handler = new ToolHandler(graph);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    handler?.closeAll();
    writer?.close();
    graph?.close();
    await graph?.whenIdle();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ['node', { symbol: 'Worker::target' }],
    ['search', { query: 'Worker::target', includeCode: 'if_unique' }],
    ['context', { targets: [{ symbol: 'Worker::target' }], includeRelations: false }],
  ] as const)('keeps %s output identical while fetching only declaration/definition edges', async (tool, args) => {
    const reads: Array<{ kinds: EdgeKind[] | undefined; rows: Edge[] }> = [];
    for (const method of ['getIncomingEdges', 'getOutgoingEdges'] as const) {
      const original = QueryBuilder.prototype[method];
      vi.spyOn(QueryBuilder.prototype, method).mockImplementation(function (this: QueryBuilder, id, kinds) {
        const rows = original.call(this, id, kinds);
        reads.push({ kinds, rows });
        return rows;
      });
    }
    const optimized = await handler.execute(tool, args);
    expect(optimized.isError).not.toBe(true);
    expect(JSON.stringify(optimized)).toContain('target.h');
    expect(JSON.stringify(optimized)).toContain('target.cpp');
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every(read => read.kinds?.length === 1 && read.kinds[0] === 'defines')).toBe(true);
    expect(reads.flatMap(read => read.rows).every(edge => edge.kind === 'defines')).toBe(true);
    expect(reads.reduce((count, read) => count + read.rows.length, 0)).toBeLessThan(50);

    // Recreate the old public wrapper behavior on the same graph and compare
    // the complete response, not a copied SQL statement or a timing threshold.
    reads.length = 0;
    for (const method of ['getIncomingEdges', 'getOutgoingEdges'] as const) {
      const original = CodeGraph.prototype[method];
      vi.spyOn(CodeGraph.prototype, method).mockImplementation(function (this: CodeGraph, id) {
        return original.call(this, id);
      });
    }
    const legacy = await handler.execute(tool, args);
    expect(legacy).toEqual(optimized);
    expect(reads.reduce((count, read) => count + read.rows.length, 0)).toBeGreaterThan(1000);
  });

  it('keeps unfiltered SDK reads intact and forwards optional kinds through the read view', () => {
    expect(graph.getIncomingEdges(definition.id).filter(edge => edge.kind === 'calls')).toHaveLength(1000);
    expect(graph.getIncomingEdges(definition.id, ['defines'])).toEqual([]);
    expect(graph.getOutgoingEdges(definition.id).filter(edge => edge.kind === 'calls')).toHaveLength(1000);
    expect(graph.getOutgoingEdges(definition.id, ['defines'])).toEqual([
      expect.objectContaining({ source: definition.id, target: declaration.id, kind: 'defines' }),
    ]);
    expect(graph.getIncomingEdges(declaration.id, ['defines'])).toEqual([
      expect.objectContaining({ source: definition.id, target: declaration.id, kind: 'defines' }),
    ]);
  });

  it('observes later declaration links on the next request without reusing stale edges', async () => {
    const initial = await handler.execute('node', { symbol: 'Worker::target' });
    expect(initial.isError).not.toBe(true);
    expect(JSON.stringify(initial)).not.toContain('additional.h');
    const queries = new QueryBuilder(db);
    const added: Node = { ...declaration, id: 'additional-declaration', filePath: 'additional.h' };
    queries.insertNode(added);
    queries.insertEdge({ source: definition.id, target: added.id, kind: 'defines' });
    const updated = await handler.execute('node', { symbol: 'Worker::target' });
    expect(updated.isError).not.toBe(true);
    expect(JSON.stringify(updated)).toContain('additional.h');
    expect(graph.getOutgoingEdges(definition.id, ['defines']).map(edge => edge.target))
      .toContain(added.id);
  });

  it('keeps the same six declaration pointers when the filtered index changes edge order', async () => {
    const queries = new QueryBuilder(db);
    for (let i = 8; i >= 1; i--) {
      const added: Node = {
        ...declaration, id: `!decl-${i}`, filePath: `extra-${i}.h`,
      };
      queries.insertNode(added);
      queries.insertEdge({ source: definition.id, target: added.id, kind: 'defines' });
    }
    const args = { symbol: 'Worker::target' };
    const optimized = await handler.execute('node', args);
    const original = CodeGraph.prototype.getOutgoingEdges;
    vi.spyOn(CodeGraph.prototype, 'getOutgoingEdges').mockImplementation(function (this: CodeGraph, id) {
      return original.call(this, id);
    });
    expect(await handler.execute('node', args)).toEqual(optimized);
    const text = optimized.content.map(item => item.text).join('\n');
    const pointers = text.split('\n').find(line => line.includes('**Declarations:**'));
    expect(pointers).toBeDefined();
    for (let i = 1; i <= 6; i++) expect(pointers).toContain(`extra-${i}.h`);
    for (let i = 7; i <= 8; i++) expect(pointers).not.toContain(`extra-${i}.h`);
  });
});
