import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import CodeGraph from '../src/index';
import { DatabaseConnection } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { synthesizeIncrementalCCppEdges } from '../src/resolution/callback-synthesizer';

let dir: string;
let cg: CodeGraph | undefined;
let conn: DatabaseConnection | undefined;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-sync-p0-'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (conn) {
    conn.close();
    conn = undefined;
  }
  if (cg) {
    await cg.whenIdle();
    cg.close();
    await cg.whenIdle();
    cg = undefined;
  }
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const write = (rel: string, content: string) => {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
};

describe('Sync P0-1 / P0-2 / P0-3 / P1-1 optimizations', () => {
  it('P0-1: resolves resurrected incoming refs from signature-changed modified files without triggering full-graph synthesis', async () => {
    write('api.h', 'int compute(int a);\n');
    write('api.cpp', '#include "api.h"\nint compute(int a) { return a + 1; }\n');
    write('caller.cpp', '#include "api.h"\nint entry() { return compute(1); }\n');

    cg = await CodeGraph.init(dir, { silent: true });
    await cg.indexAll();

    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubEnv('CODEGRAPH_SYNTH_TIMINGS', '1');

    // Change function signature in api.h so incoming calls edge from caller.cpp
    // cannot be directly rewired and must be resurrected as a pending ref.
    write('api.h', 'int compute(int a, int b = 0);\n');
    write('api.cpp', '#include "api.h"\nint compute(int a, int b) { return a + b; }\n');
    const res = await cg.sync({ verbose: true });

    expect(res.complete).toBe(true);
    // Must NOT fall back to full whole-graph resolution/synthesis (orphanCount === 0)
    const allLogs = [...log.mock.calls, ...errLog.mock.calls].map((a) => String(a[0]));
    expect(allLogs.some((l) => l.includes('[phase-timing] callback-synthesis='))).toBe(false);
    expect(allLogs.some((l) => l.includes('[phase-timing] reference-batches='))).toBe(false);

    const db = cg.getExploreQueryConnection();
    expect(
      (db.prepare("SELECT COUNT(*) AS c FROM unresolved_refs WHERE status = 'pending'").get() as { c: number }).c,
    ).toBe(0);
    // Resurrected call edge from caller.cpp -> compute must still exist
    const calls = (
      db
        .prepare(
          `SELECT COUNT(*) AS c FROM edges e
           JOIN nodes s ON s.id = e.source
           JOIN nodes t ON t.id = e.target
           WHERE e.kind = 'calls' AND s.name = 'entry' AND t.name = 'compute'`,
        )
        .get() as { c: number }
    ).c;
    expect(calls).toBe(1);
  });

  it('P0-2: C/C++ symbol-fact diff skips unchanged symbols in failed-ref-retry while retrying added symbols', async () => {
    write('provider.cpp', 'int unchanged_api(void) { return 1; }\nint edited_body(void) { return 10; }\n');
    write('caller.cpp', 'int caller() { return late_fn(); }\n');
    cg = await CodeGraph.init(dir, { silent: true });
    await cg.indexAll();

    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    // 1. Body-only edit to edited_body -> 0 names to retry, 0 scanned
    write('provider.cpp', 'int unchanged_api(void) { return 1; }\nint edited_body(void) { return 20; }\n');
    await cg.sync({ paths: ['provider.cpp'], verbose: true });
    const retry1 = log.mock.calls.map((a) => String(a[0])).find((l) => l.startsWith('[sync] failed-ref-retry'));
    expect(retry1).toMatch(/names=0 scanned=0 attempted=0/);

    // 2. Add late_fn while keeping unchanged_api intact -> retries ONLY late_fn and resolves caller -> late_fn
    log.mockClear();
    write(
      'provider.cpp',
      'int unchanged_api(void) { return 1; }\nint edited_body(void) { return 20; }\nint late_fn(void) { return 3; }\n',
    );
    await cg.sync({ paths: ['provider.cpp'], verbose: true });
    const retry2 = log.mock.calls.map((a) => String(a[0])).find((l) => l.startsWith('[sync] failed-ref-retry'));
    expect(retry2).toMatch(/names=1 scanned=1 attempted=1/);
    const db = cg.getExploreQueryConnection();
    const lateCall = (
      db
        .prepare(
          `SELECT COUNT(*) AS c FROM edges e
           JOIN nodes s ON s.id = e.source
           JOIN nodes t ON t.id = e.target
           WHERE e.kind = 'calls' AND s.name = 'caller' AND t.name = 'late_fn'`,
        )
        .get() as { c: number }
    ).c;
    expect(lateCall).toBe(1);
  });

  it('P0-3: invalidateCppMacroCalls skips non-static method overload groups while still invalidating eligible function/static groups', async () => {
    conn = DatabaseConnection.initialize(path.join(dir, 'macro-test.db'));
    const queries = new QueryBuilder(conn.getDb());

    queries.insertNodes([
      {
        id: 'm1', kind: 'macro', name: 'FLAG', qualifiedName: 'FLAG', signature: '#define FLAG 1',
        filePath: 'defs.h', language: 'cpp', startLine: 1, endLine: 1, startColumn: 0, endColumn: 14,
      },
      {
        id: 'caller', kind: 'function', name: 'caller', qualifiedName: 'caller',
        filePath: 'caller.cpp', language: 'cpp', startLine: 1, endLine: 5, startColumn: 0, endColumn: 1,
      },
      // Ineligible: non-static C++ method overload group at same macro anchor
      {
        id: 'ns1', kind: 'method', name: 'work', qualifiedName: 'Svc::work', signature: 'int work(int)',
        filePath: 'svc.h', language: 'cpp', startLine: 10, endLine: 10, startColumn: 0, endColumn: 20, isStatic: false,
      },
      {
        id: 'ns2', kind: 'method', name: 'work', qualifiedName: 'Svc::work', signature: 'int work(double)',
        filePath: 'svc.h', language: 'cpp', startLine: 10, endLine: 10, startColumn: 0, endColumn: 20, isStatic: false,
      },
      // Eligible: free function overload group at same macro anchor
      {
        id: 'fn1', kind: 'function', name: 'run', qualifiedName: 'run', signature: 'int run(int)',
        filePath: 'api.h', language: 'cpp', startLine: 5, endLine: 5, startColumn: 0, endColumn: 20,
      },
      {
        id: 'fn2', kind: 'function', name: 'run', qualifiedName: 'run', signature: 'int run(double)',
        filePath: 'api.h', language: 'cpp', startLine: 5, endLine: 5, startColumn: 0, endColumn: 20,
      },
    ]);
    queries.insertEdge({
      source: 'caller', target: 'ns1', kind: 'calls', line: 2, column: 2, metadata: { refName: 'work' },
    });
    // Baseline
    expect(await queries.invalidateCppMacroCalls()).toEqual([]);

    // Update macro when only non-static method edge exists -> 0 invalidated files, non-static edge preserved
    queries.updateNode({
      id: 'm1', kind: 'macro', name: 'FLAG', qualifiedName: 'FLAG', signature: '#define FLAG 2',
      filePath: 'defs.h', language: 'cpp', startLine: 1, endLine: 1, startColumn: 0, endColumn: 14,
    });
    expect(await queries.invalidateCppMacroCalls()).toEqual([]);
    expect(queries.getOutgoingEdges('caller', ['calls'])).toHaveLength(1);

    // Add call to eligible free-function overload group -> macro change invalidates caller.cpp and preserves ns1 edge
    queries.insertEdge({
      source: 'caller', target: 'fn1', kind: 'calls', line: 3, column: 2, metadata: { refName: 'run' },
    });
    queries.updateNode({
      id: 'm1', kind: 'macro', name: 'FLAG', qualifiedName: 'FLAG', signature: '#define FLAG 3',
      filePath: 'defs.h', language: 'cpp', startLine: 1, endLine: 1, startColumn: 0, endColumn: 14,
    });
    expect(await queries.invalidateCppMacroCalls()).toEqual(['caller.cpp']);
    // Only fn1 edge was invalidated; ns1 edge stayed intact
    const remaining = queries.getOutgoingEdges('caller', ['calls']);
    expect(remaining.map((e) => e.target)).toEqual(['ns1']);
  });

  it('P0-4: synthesized incoming edges (cpp-decl-def / cpp-override) do not trigger coImporter fallback re-parse when target signatures change', async () => {
    write('widget.h', 'class Base { public: virtual int run(int x); };\nclass Widget : public Base { public: int run(int x) override; };\n');
    write('widget.cpp', '#include "widget.h"\nint Widget::run(int x) { return x + 1; }\n');

    cg = await CodeGraph.init(dir, { silent: true });
    await cg.indexAll();

    const db = cg.getExploreQueryConnection();
    const initialDefines = (
      db.prepare("SELECT COUNT(*) AS c FROM edges WHERE kind = 'defines'").get() as { c: number }
    ).c;
    expect(initialDefines).toBe(1);
    const widgetCppIndexedBefore = (
      db.prepare("SELECT indexed_at FROM files WHERE path = 'widget.cpp'").get() as { indexed_at: number }
    ).indexed_at;

    // Change only widget.h signature (simulating header change before/without .cpp change)
    write('widget.h', 'class Base { public: virtual int run(int x, int y = 0); };\nclass Widget : public Base { public: int run(int x, int y = 0) override; };\n');
    const res1 = await cg.sync();
    expect(res1.complete).toBe(true);
    // Only widget.h should be synced — widget.cpp must NOT be re-parsed via coImporterMs
    expect(res1.filesModified).toBe(1);
    expect(res1.failedRewireSourceFiles).toBeUndefined();
    const widgetCppIndexedAfter = (
      cg.getExploreQueryConnection().prepare("SELECT indexed_at FROM files WHERE path = 'widget.cpp'").get() as { indexed_at: number }
    ).indexed_at;
    expect(widgetCppIndexedAfter).toBe(widgetCppIndexedBefore);

    // Now update widget.cpp to match the new signature; incremental synthesis must restore the defines edge
    write('widget.cpp', '#include "widget.h"\nint Widget::run(int x, int y) { return x + y; }\n');
    const res2 = await cg.sync();
    expect(res2.complete).toBe(true);
    expect(res2.filesModified).toBe(1);
    const restoredDefines = (
      cg.getExploreQueryConnection().prepare("SELECT COUNT(*) AS c FROM edges WHERE kind = 'defines'").get() as { c: number }
    ).c;
    expect(restoredDefines).toBe(1);
  });

  it('P0-5: getCppMethodStubsByNames / getCppDeclDefMethodsByNames use idx_nodes_name and incremental synthesis rebuilds decl-def & override edges', async () => {
    conn = DatabaseConnection.initialize(path.join(dir, 'synth-plan-test.db'));
    const queries = new QueryBuilder(conn.getDb());

    // Verify SQLite uses idx_nodes_name rather than scanning idx_nodes_language
    const ph = Array(20).fill('?').join(',');
    const args = Array.from({ length: 20 }, (_, i) => `m_${i}`);
    const plan = conn
      .getDb()
      .prepare(
        `EXPLAIN QUERY PLAN SELECT id, name, qualified_name, file_path, start_line, is_declaration, signature
         FROM nodes WHERE name IN (${ph}) AND +kind = 'method' AND +language = 'cpp'`,
      )
      .all(...args) as Array<{ detail: string }>;
    expect(plan.map((r) => r.detail).join(' ')).toContain('idx_nodes_name');

    // Insert classes + declarations + out-of-line definitions + override subclass
    const nodes = [
      { id: 'base', kind: 'class' as const, name: 'Base', qualifiedName: 'Base', filePath: 'base.h', language: 'cpp' as const, startLine: 1, endLine: 5, startColumn: 0, endColumn: 1 },
      { id: 'base_m', kind: 'method' as const, name: 'exec', qualifiedName: 'Base::exec', signature: 'int exec(int)', isDeclaration: true, filePath: 'base.h', language: 'cpp' as const, startLine: 2, endLine: 2, startColumn: 0, endColumn: 1 },
      { id: 'sub', kind: 'class' as const, name: 'Sub', qualifiedName: 'Sub', filePath: 'sub.h', language: 'cpp' as const, startLine: 1, endLine: 5, startColumn: 0, endColumn: 1 },
      { id: 'sub_decl', kind: 'method' as const, name: 'exec', qualifiedName: 'Sub::exec', signature: 'int exec(int)', isDeclaration: true, filePath: 'sub.h', language: 'cpp' as const, startLine: 2, endLine: 2, startColumn: 0, endColumn: 1 },
      { id: 'sub_def', kind: 'method' as const, name: 'exec', qualifiedName: 'Sub::exec', signature: 'int exec(int)', isDeclaration: false, filePath: 'sub.cpp', language: 'cpp' as const, startLine: 1, endLine: 3, startColumn: 0, endColumn: 1 },
    ];
    queries.insertNodes(nodes);
    queries.insertEdges([
      { source: 'base', target: 'base_m', kind: 'contains', line: 2 },
      { source: 'sub', target: 'sub_decl', kind: 'contains', line: 2 },
      { source: 'sub', target: 'base', kind: 'extends', line: 1 },
    ]);

    const added = await synthesizeIncrementalCCppEdges(queries, ['sub.cpp']);
    expect(added).toBe(2);
    expect(queries.getOutgoingEdges('sub_def', ['defines']).map((e) => e.target)).toEqual(['sub_decl']);
    expect(queries.getOutgoingEdges('base_m', ['calls']).map((e) => e.target)).toEqual(['sub_decl']);
  });
});
