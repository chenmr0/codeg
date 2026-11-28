import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseConnection } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { synthesizeCallbackEdges } from '../src/resolution/callback-synthesizer';
import type { ResolutionContext } from '../src/resolution/types';
import type { Language, Node } from '../src/types';

describe('synthesis language gates in mixed projects', () => {
  it('retains trailing closures and JSX/templates without treating C++ text as either', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-synthesis-gates-'));
    const connection = DatabaseConnection.initialize(path.join(directory, 'graph.db'));
    const queries = new QueryBuilder(connection.getDb());
    const sources = new Map<string, string>();
    const nodes: Node[] = [];
    const add = (name: string, language: Language, source: string) => {
      const filePath = `${name}.${language}`;
      const node: Node = { id: name, name, qualifiedName: name, language, filePath,
        kind: 'function', startLine: 1, endLine: 1, startColumn: 0,
        endColumn: source.length, updatedAt: 1 };
      nodes.push(node);
      sources.set(filePath, source);
      queries.upsertFile({ path: filePath, language, size: source.length,
        contentHash: name, modifiedAt: 1, indexedAt: 1, nodeCount: 1 });
    };
    add('swiftDispatch', 'swift', 'callbacks.forEach { $0() }');
    add('swiftRegister', 'swift', 'callbacks.append(handler)');
    add('kotlinDispatch', 'kotlin', 'actions.forEach { it() }');
    add('kotlinRegister', 'kotlin', 'actions.add(handler)');
    add('cppRegister', 'cpp', 'callbacks.push(handler); actions.push(handler);');
    add('cppTemplate', 'cpp', 'const char *example = "<Child/>";');
    add('Child', 'tsx', 'function Child() {}');
    for (const language of ['typescript', 'javascript', 'tsx', 'jsx', 'vue', 'svelte'] as const) {
      add(`parent_${language}`, language, '<Child/>');
    }
    queries.insertNodes(nodes);
    const ctx: ResolutionContext = {
      getNodesInFile: file => nodes.filter(n => n.filePath === file),
      getNodesByName: name => nodes.filter(n => n.name === name),
      getNodesByQualifiedName: name => nodes.filter(n => n.qualifiedName === name),
      getNodesByKind: kind => nodes.filter(n => n.kind === kind),
      getNodesByLowerName: name => nodes.filter(n => n.name.toLowerCase() === name),
      getAllFiles: () => [...sources.keys()], getProjectRoot: () => directory,
      getImportMappings: () => [], fileExists: file => sources.has(file),
      readFile: file => sources.get(file) ?? null,
    };
    try {
      const result = await synthesizeCallbackEdges(queries, ctx);
      expect(result.complete).toBe(true);
      const rows = connection.getDb().prepare(
        `SELECT source, target, json_extract(metadata, '$.synthesizedBy') AS pass
         FROM edges WHERE json_extract(metadata, '$.synthesizedBy') IN ('closure-collection', 'jsx-render')`
      ).all();
      expect(rows.filter((row: any) => row.pass === 'closure-collection')).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ source: 'swiftDispatch', target: 'swiftRegister' }),
          expect.objectContaining({ source: 'kotlinDispatch', target: 'kotlinRegister' }),
        ])
      );
      expect(rows.some((row: any) => row.target === 'cppRegister' || row.source === 'cppTemplate')).toBe(false);
      for (const language of ['typescript', 'javascript', 'tsx', 'jsx', 'vue', 'svelte']) {
        expect(rows).toContainEqual({ source: `parent_${language}`, target: 'Child', pass: 'jsx-render' });
      }
    } finally {
      connection.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('pairs C decl-def via lightweight projection and flushes staged edges in SQLite with FK filtering and first-pass dedupe', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-synthesis-stage-'));
    const connection = DatabaseConnection.initialize(path.join(directory, 'graph.db'));
    const queries = new QueryBuilder(connection.getDb());
    const nodes: Node[] = [];
    const sources = new Map<string, string>();
    const addFile = (filePath: string, language: Language, src: string) => {
      sources.set(filePath, src);
      queries.upsertFile({
        path: filePath, language, size: src.length,
        contentHash: filePath, modifiedAt: 1, indexedAt: 1, nodeCount: 1,
      });
    };
    addFile('include/api.h', 'c', 'int fn_0(void);\nextern int g_val;\n');
    addFile('src/api.c', 'c', 'int fn_0(void) { return 1; }\nint g_val = 42;\nint local_fwd(void);\n');
    addFile('src/other.c', 'c', 'int local_fwd(void) { return 2; }\n');

    // >150 pairs to exercise multi-chunk stageSynthesisEdges (CHUNK=140) and tail flush.
    for (let i = 0; i < 160; i++) {
      nodes.push({
        id: `decl-${i}`, name: `fn_${i}`, qualifiedName: `fn_${i}`, language: 'c',
        filePath: 'include/api.h', kind: 'function', isDeclaration: true,
        startLine: i + 1, endLine: i + 1, startColumn: 0, endColumn: 16, updatedAt: 1,
      });
      nodes.push({
        id: `def-${i}`, name: `fn_${i}`, qualifiedName: `fn_${i}`, language: 'c',
        filePath: 'src/api.c', kind: 'function', isDeclaration: false,
        startLine: i + 1, endLine: i + 1, startColumn: 0, endColumn: 28, updatedAt: 1,
      });
    }
    // Non-header C forward decl should NOT be paired.
    nodes.push(
      {
        id: 'fwd-decl', name: 'local_fwd', qualifiedName: 'local_fwd', language: 'c',
        filePath: 'src/api.c', kind: 'function', isDeclaration: true,
        startLine: 200, endLine: 200, startColumn: 0, endColumn: 20, updatedAt: 1,
      },
      {
        id: 'fwd-def', name: 'local_fwd', qualifiedName: 'local_fwd', language: 'c',
        filePath: 'src/other.c', kind: 'function', isDeclaration: false,
        startLine: 1, endLine: 1, startColumn: 0, endColumn: 30, updatedAt: 1,
      },
      {
        id: 'var-decl', name: 'g_val', qualifiedName: 'g_val', language: 'c',
        filePath: 'include/api.h', kind: 'variable', isDeclaration: true,
        startLine: 2, endLine: 2, startColumn: 0, endColumn: 18, updatedAt: 1,
      },
      {
        id: 'var-def', name: 'g_val', qualifiedName: 'g_val', language: 'c',
        filePath: 'src/api.c', kind: 'variable', isDeclaration: false,
        startLine: 2, endLine: 2, startColumn: 0, endColumn: 14, updatedAt: 1,
      },
    );
    queries.insertNodes(nodes);

    const ctx: ResolutionContext = {
      getNodesInFile: file => nodes.filter(n => n.filePath === file),
      getNodesByName: name => nodes.filter(n => n.name === name),
      getNodesByQualifiedName: name => nodes.filter(n => n.qualifiedName === name),
      getNodesByKind: kind => nodes.filter(n => n.kind === kind),
      getNodesByLowerName: name => nodes.filter(n => n.name.toLowerCase() === name),
      getAllFiles: () => [...sources.keys()], getProjectRoot: () => directory,
      getImportMappings: () => [], fileExists: file => sources.has(file),
      readFile: file => sources.get(file) ?? null,
    };

    try {
      const result = await synthesizeCallbackEdges(queries, ctx);
      expect(result.complete).toBe(true);
      const declDefCount = (connection.getDb().prepare(
        `SELECT COUNT(*) AS c FROM edges WHERE json_extract(metadata, '$.synthesizedBy') = 'c-decl-def'`
      ).get() as { c: number }).c;
      expect(declDefCount).toBe(160);
      const varDefCount = (connection.getDb().prepare(
        `SELECT COUNT(*) AS c FROM edges WHERE json_extract(metadata, '$.synthesizedBy') = 'c-cpp-var-decl-def'`
      ).get() as { c: number }).c;
      expect(varDefCount).toBe(1);

      // Verify in-SQLite staging drops missing endpoints and keeps first-seen edge on duplicate (source, target).
      queries.beginSynthesisEdgeStaging();
      const accepted = queries.stageSynthesisEdges([
        { source: 'def-0', target: 'def-1', kind: 'calls', line: 10, provenance: 'heuristic', metadata: { synthesizedBy: 'first' } },
        { source: 'def-0', target: 'def-1', kind: 'calls', line: 20, provenance: 'heuristic', metadata: { synthesizedBy: 'second' } },
        { source: 'def-0', target: 'missing-node', kind: 'calls', line: 30, provenance: 'heuristic', metadata: { synthesizedBy: 'orphan' } },
      ]);
      expect(accepted).toBe(2);
      queries.flushSynthesisEdgeStaging(1);
      const flushed = connection.getDb().prepare(
        `SELECT target, line, json_extract(metadata, '$.synthesizedBy') AS pass
         FROM edges WHERE source = 'def-0' AND kind = 'calls'`
      ).all();
      expect(flushed).toEqual([{ target: 'def-1', line: 10, pass: 'first' }]);

      // Verify single-tx commitResolutionBatch handles valid edges, FK fallback, deletes, and failed marks.
      queries.insertUnresolvedRef({
        fromNodeId: 'def-0', referenceName: 'fn_1', referenceKind: 'calls',
        line: 5, column: 2, filePath: 'src/api.c', language: 'c',
      });
      queries.insertUnresolvedRef({
        fromNodeId: 'def-0', referenceName: 'missing/hdr.h', referenceKind: 'imports',
        line: 6, column: 2, filePath: 'src/api.c', language: 'c',
      });
      const pendingRows = queries.getUnresolvedReferencesBatchAfter(0, 10);
      expect(pendingRows.length).toBe(2);
      const removed = queries.commitResolutionBatch(
        [
          { source: 'def-0', target: 'def-2', kind: 'calls', line: 5, column: 2 },
          { source: 'def-0', target: 'nonexistent-node', kind: 'calls', line: 5, column: 3 },
        ],
        [pendingRows[0]!.rowId!],
        [{ rowId: pendingRows[1]!.rowId!, referenceName: 'missing/hdr.h' }],
      );
      expect(removed).toBe(2);
      const kinds = queries.getNodeKindsByIds(['def-0', 'var-def', 'missing']);
      expect(kinds.get('def-0')).toBe('function');
      expect(kinds.get('var-def')).toBe('variable');
      expect(kinds.has('missing')).toBe(false);

      // Verify endBulkParseLoad({ deferResolutionIndexes: true }) + endDeferredResolutionIndexes().
      connection.beginBulkParseLoad();
      await connection.endBulkParseLoad({ deferResolutionIndexes: true });
      const midIdx = new Set(
        (connection.getDb().prepare(`SELECT name FROM sqlite_master WHERE type = 'index'`).all() as Array<{ name: string }>)
          .map(r => r.name)
      );
      expect(midIdx.has('idx_nodes_name')).toBe(true);
      expect(midIdx.has('idx_unresolved_status')).toBe(true);
      expect(midIdx.has('idx_edges_kind')).toBe(false);
      expect(midIdx.has('idx_unresolved_file_path')).toBe(false);
      await connection.endDeferredResolutionIndexes();
      const endIdx = new Set(
        (connection.getDb().prepare(`SELECT name FROM sqlite_master WHERE type = 'index'`).all() as Array<{ name: string }>)
          .map(r => r.name)
      );
      expect(endIdx.has('idx_edges_kind')).toBe(true);
      expect(endIdx.has('idx_unresolved_file_path')).toBe(true);
    } finally {
      connection.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});
