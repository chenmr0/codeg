import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseConnection } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { synthesizeCallbackEdges } from '../src/resolution/callback-synthesizer';
import { cppIncludedHeadersBeside, cppSameStemHeaders, clearCppIncluderMemos } from '../src/resolution/cpp-includers';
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

      // Verify cooperative multi-slice staging flush, uppercase `.H` C decl-def,
      // `rebuildNameSegmentVocab` temp_store restoration, and `getCppMethodStubsByNames`.
      queries.insertNodes([
        {
          id: 'upper-decl', name: 'upper_fn', qualifiedName: 'upper_fn', language: 'c',
          filePath: 'include/UPPER.H', kind: 'function', isDeclaration: true,
          startLine: 1, endLine: 1, startColumn: 0, endColumn: 20, updatedAt: 1,
        },
        {
          id: 'upper-def', name: 'upper_fn', qualifiedName: 'upper_fn', language: 'c',
          filePath: 'src/api.c', kind: 'function', isDeclaration: false,
          startLine: 50, endLine: 50, startColumn: 0, endColumn: 30, updatedAt: 1,
        },
        {
          id: 'cpp-m1', name: 'init', qualifiedName: 'ns::Foo::init', language: 'cpp',
          filePath: 'include/foo.hpp', kind: 'method', isDeclaration: true,
          startLine: 3, endLine: 3, startColumn: 0, endColumn: 16, updatedAt: 1,
        },
      ]);
      const stubs = queries.getCppMethodStubsByNames(['init', 'fn_0']);
      expect(stubs).toEqual([{ id: 'cpp-m1', qualifiedName: 'ns::Foo::init' }]);

      let yields = 0;
      queries.beginSynthesisEdgeStaging();
      queries.stageSynthesisEdges([
        { source: 'def-1', target: 'def-2', kind: 'calls', line: 1, provenance: 'heuristic' },
        { source: 'def-2', target: 'def-3', kind: 'calls', line: 2, provenance: 'heuristic' },
        { source: 'def-3', target: 'def-4', kind: 'calls', line: 3, provenance: 'heuristic' },
      ]);
      const coopFlushed = await queries.flushSynthesisEdgeStagingCooperative(1, async () => {
        yields++;
      });
      expect(coopFlushed).toBe(3);
      expect(yields).toBe(3);

      const tempBefore = Number(connection.getDb().pragma('temp_store', { simple: true }));
      const vocabCount = queries.rebuildNameSegmentVocab(32);
      const tempAfter = Number(connection.getDb().pragma('temp_store', { simple: true }));
      expect(vocabCount).toBeGreaterThan(0);
      expect(tempAfter).toBe(tempBefore);
    } finally {
      connection.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('skips C/C++ methods inside fieldEdges and emitterEdges even when Java/OOP files exist in a mixed repo', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-mixed-skip-'));
    const connection = DatabaseConnection.initialize(path.join(directory, 'graph.db'));
    const queries = new QueryBuilder(connection.getDb());
    const cCppReadPaths: string[] = [];
    queries.upsertFile({
      path: 'tools/Ui.java', language: 'java', size: 20,
      contentHash: 'j1', modifiedAt: 1, indexedAt: 1, nodeCount: 1,
    });
    queries.upsertFile({
      path: 'src/core.cpp', language: 'cpp', size: 100,
      contentHash: 'cpp1', modifiedAt: 1, indexedAt: 1, nodeCount: 2,
    });
    queries.upsertFile({
      path: 'include/API.H', language: 'c', size: 30,
      contentHash: 'ch1', modifiedAt: 1, indexedAt: 1, nodeCount: 1,
    });
    queries.upsertFile({
      path: 'src/api.c', language: 'c', size: 40,
      contentHash: 'cc1', modifiedAt: 1, indexedAt: 1, nodeCount: 1,
    });
    const nodes: Node[] = [
      {
        id: 'java-fn', name: 'register', qualifiedName: 'Ui.register', language: 'java',
        filePath: 'tools/Ui.java', kind: 'method', startLine: 1, endLine: 1, startColumn: 0, endColumn: 20, updatedAt: 1,
      },
      {
        id: 'cpp-cls', name: 'Registry', qualifiedName: 'Registry', language: 'cpp',
        filePath: 'src/core.cpp', kind: 'class', startLine: 1, endLine: 10, startColumn: 0, endColumn: 1, updatedAt: 1,
      },
      {
        id: 'cpp-reg', name: 'register', qualifiedName: 'Registry::register', language: 'cpp',
        filePath: 'src/core.cpp', kind: 'method', startLine: 2, endLine: 4, startColumn: 0, endColumn: 1, updatedAt: 1,
      },
      {
        id: 'c-hdr-decl', name: 'boot_hw', qualifiedName: 'boot_hw', language: 'c',
        filePath: 'include/API.H', kind: 'function', isDeclaration: true,
        startLine: 1, endLine: 1, startColumn: 0, endColumn: 20, updatedAt: 1,
      },
      {
        id: 'c-src-def', name: 'boot_hw', qualifiedName: 'boot_hw', language: 'c',
        filePath: 'src/api.c', kind: 'function', isDeclaration: false,
        startLine: 1, endLine: 3, startColumn: 0, endColumn: 30, updatedAt: 1,
      },
    ];
    queries.insertNodes(nodes);
    const ctx: ResolutionContext = {
      getNodesInFile: file => nodes.filter(n => n.filePath === file),
      getNodesByName: name => nodes.filter(n => n.name === name),
      getNodesByQualifiedName: name => nodes.filter(n => n.qualifiedName === name),
      getNodesByKind: kind => nodes.filter(n => n.kind === kind),
      getNodesByLowerName: name => nodes.filter(n => n.name.toLowerCase() === name),
      getAllFiles: () => ['tools/Ui.java', 'src/core.cpp', 'include/API.H', 'src/api.c'],
      getProjectRoot: () => directory,
      getImportMappings: () => [],
      fileExists: () => true,
      readFile: file => {
        if (file.endsWith('.cpp') || file.endsWith('.c') || file.endsWith('.H')) cCppReadPaths.push(file);
        return '';
      },
      scanFile: () => '',
    };
    try {
      const res = await synthesizeCallbackEdges(queries, ctx);
      expect(res.complete).toBe(true);
      expect(cCppReadPaths).toEqual([]);
      const upperPaired = connection.getDb().prepare(
        `SELECT source, target FROM edges WHERE json_extract(metadata, '$.synthesizedBy') = 'c-decl-def'`
      ).all();
      expect(upperPaired).toEqual([{ source: 'c-src-def', target: 'c-hdr-decl' }]);
    } finally {
      connection.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('uses narrow C++ decl-def queries, invokes onPassComplete between passes, and resolves companion headers via targetsByDirStem', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-narrow-cpp-decldef-'));
    const connection = DatabaseConnection.initialize(path.join(directory, 'graph.db'));
    const queries = new QueryBuilder(connection.getDb());
    queries.upsertFile({
      path: 'pkg/widget.h', language: 'cpp', size: 64,
      contentHash: 'h1', modifiedAt: 1, indexedAt: 1, nodeCount: 2,
    });
    queries.upsertFile({
      path: 'pkg/widget.cc', language: 'cpp', size: 96,
      contentHash: 'c1', modifiedAt: 1, indexedAt: 1, nodeCount: 3,
    });
    const nodes: Node[] = [
      {
        id: 'file-h', name: 'widget.h', qualifiedName: 'pkg/widget.h', language: 'cpp',
        filePath: 'pkg/widget.h', kind: 'file', startLine: 1, endLine: 10, startColumn: 0, endColumn: 0, updatedAt: 1,
      },
      {
        id: 'file-cc', name: 'widget.cc', qualifiedName: 'pkg/widget.cc', language: 'cpp',
        filePath: 'pkg/widget.cc', kind: 'file', startLine: 1, endLine: 20, startColumn: 0, endColumn: 0, updatedAt: 1,
      },
      {
        id: 'inc-h', name: 'pkg/widget.h', qualifiedName: 'pkg/widget.h', language: 'cpp',
        filePath: 'pkg/widget.cc', kind: 'import', startLine: 1, endLine: 1, startColumn: 0, endColumn: 20, updatedAt: 1,
      },
      {
        id: 'cls-w', name: 'Widget', qualifiedName: 'ui::Widget', language: 'cpp',
        filePath: 'pkg/widget.h', kind: 'class', startLine: 2, endLine: 8, startColumn: 0, endColumn: 1, updatedAt: 1,
      },
      {
        id: 'decl-draw', name: 'draw', qualifiedName: 'ui::Widget::draw', language: 'cpp',
        filePath: 'pkg/widget.h', kind: 'method', isDeclaration: true, signature: 'void draw(int w);',
        startLine: 4, endLine: 4, startColumn: 2, endColumn: 20, updatedAt: 1,
      },
      {
        id: 'def-draw', name: 'draw', qualifiedName: 'Widget::draw', language: 'cpp',
        filePath: 'pkg/widget.cc', kind: 'method', isDeclaration: false, signature: 'void Widget::draw(int width)',
        startLine: 5, endLine: 9, startColumn: 0, endColumn: 1, updatedAt: 1,
      },
      {
        id: 'orphan-def', name: 'paint', qualifiedName: 'Unindexed::paint', language: 'cpp',
        filePath: 'pkg/widget.cc', kind: 'method', isDeclaration: false, signature: 'void Unindexed::paint()',
        startLine: 11, endLine: 14, startColumn: 0, endColumn: 1, updatedAt: 1,
      },
    ];
    queries.insertNodes(nodes);
    const ctx: ResolutionContext = {
      getNodesInFile: file => nodes.filter(n => n.filePath === file),
      getNodesByName: name => nodes.filter(n => n.name === name),
      getNodesByQualifiedName: name => nodes.filter(n => n.qualifiedName === name),
      getNodesByKind: kind => nodes.filter(n => n.kind === kind),
      getNodesByLowerName: name => nodes.filter(n => n.name.toLowerCase() === name),
      getAllFiles: () => ['pkg/widget.h', 'pkg/widget.cc'],
      getProjectRoot: () => directory,
      getImportMappings: () => [],
      fileExists: () => true,
      readFile: () => '',
      scanFile: () => '',
      getNodeById: id => nodes.find(n => n.id === id) ?? null,
    };
    try {
      expect([...queries.getCppClassStructNames()]).toEqual(['Widget']);
      const projected = [...queries.iterateCppMethodDeclDefNodes()].map(r => r.id).sort();
      expect(projected).toEqual(['decl-draw', 'def-draw', 'orphan-def']);

      // Companion header discovery via targetsByDirStem + pre-resolved adjacency.
      expect(cppIncludedHeadersBeside('pkg/widget.cc', ctx)).toEqual(['pkg/widget.h']);
      expect(cppSameStemHeaders('pkg/widget.cc', ctx)).toEqual(['pkg/widget.h']);
      clearCppIncluderMemos(ctx);

      const completedPasses: string[] = [];
      const res = await synthesizeCallbackEdges(queries, ctx, {
        onPassComplete: passName => completedPasses.push(passName),
      });
      expect(res.complete).toBe(true);
      expect(completedPasses).toContain('cppDeclDef');
      expect(completedPasses).toContain('cppTemplateArgs');
      const defines = queries.getOutgoingEdges('def-draw', ['defines']);
      expect(defines.map(e => e.target)).toEqual(['decl-draw']);
      expect(queries.getOutgoingEdges('orphan-def', ['defines'])).toEqual([]);

      // DatabaseConnection busy_timeout getter/setter round-trip.
      const beforeBusy = connection.getBusyTimeout();
      connection.setBusyTimeout(30_000);
      expect(connection.getBusyTimeout()).toBe(30_000);
      connection.setBusyTimeout(beforeBusy);
      expect(connection.getBusyTimeout()).toBe(beforeBusy);
    } finally {
      connection.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});
