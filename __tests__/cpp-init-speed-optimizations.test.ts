import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import CodeGraph from '../src/index';
import { DatabaseConnection } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import {
  clearCppIncluderMemos,
  cppIncluderChecker,
  cppIncluders,
  cppTransitiveIncludes,
} from '../src/resolution/cpp-includers';
import {
  clearNameMatcherMemos,
  matchMethodCall,
} from '../src/resolution/name-matcher';
import {
  runNamedSynthPass,
  synthesizeCallbackEdges,
  type ParallelSynthPool,
} from '../src/resolution/callback-synthesizer';
import type { ResolutionContext, UnresolvedRef } from '../src/resolution/types';
import type { Edge, Node } from '../src/types';

let dir: string;
let cg: CodeGraph | undefined;
let conn: DatabaseConnection | undefined;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-init-speed-'));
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

describe('Init speed optimizations (bitset includes, pure macro pre-prune, receiver memo, cFnPtr + parallel synth)', () => {
  it('1. cppTransitiveIncludes uses FileBitsetSet cleanly across multi-hop chains, diamonds, cycles, and cached merges', () => {
    const edges = [
      { source: 'src/a.cpp', target: 'inc/b.h' },
      { source: 'src/a.cpp', target: 'inc/e.h' },
      { source: 'inc/b.h', target: 'inc/c.h' },
      { source: 'inc/c.h', target: 'inc/d.h' },
      { source: 'inc/d.h', target: 'inc/b.h' }, // cycle b -> c -> d -> b
      { source: 'inc/e.h', target: 'inc/d.h' }, // diamond
      { source: 'src/solo.cpp', target: 'src/solo.cpp' }, // self-loop only
    ];
    const files = ['src/a.cpp', 'inc/b.h', 'inc/c.h', 'inc/d.h', 'inc/e.h', 'src/solo.cpp', 'src/leaf.cpp'];
    const ctx = {
      getAllFiles: () => files,
      fileExists: (f: string) => files.includes(f),
      getNodesByKind: () => [],
      getNodesInFile: () => [],
      getCppIncludeEdges: () => edges,
    } as unknown as ResolutionContext;

    try {
      // Warm intermediate header closure first to exercise cached bitwise-OR merge path.
      const bInc = cppTransitiveIncludes('inc/b.h', ctx);
      expect(bInc.size).toBe(2);
      expect(bInc.has('inc/c.h')).toBe(true);
      expect(bInc.has('inc/d.h')).toBe(true);
      expect(bInc.has('inc/b.h')).toBe(false);

      const aInc = cppTransitiveIncludes('src/a.cpp', ctx);
      expect(aInc.size).toBe(4);
      expect([...aInc].sort()).toEqual(['inc/b.h', 'inc/c.h', 'inc/d.h', 'inc/e.h']);
      expect(aInc.has('src/a.cpp')).toBe(false);
      expect(aInc.has('src/leaf.cpp')).toBe(false);

      expect(cppTransitiveIncludes('src/solo.cpp', ctx).size).toBe(0);
      expect(cppTransitiveIncludes('src/leaf.cpp', ctx).size).toBe(0);

      // Verify duality with cppIncluders and cppIncluderChecker.
      const dIncluders = cppIncluders('inc/d.h', ctx);
      expect([...dIncluders].sort()).toEqual(['inc/b.h', 'inc/c.h', 'inc/e.h', 'src/a.cpp']);

      const checker = cppIncluderChecker(ctx);
      expect(checker('inc/d.h', 'src/a.cpp')).toBe(true);
      expect(checker('inc/d.h', 'src/leaf.cpp')).toBe(false);
      expect(checker('src/a.cpp', 'src/a.cpp')).toBe(false);
    } finally {
      clearCppIncluderMemos(ctx);
    }
  });

  it('2. prunePureCppMacroPendingCalls deletes pure bare macro calls pre-index while preserving colliding and real calls', async () => {
    const dbPath = path.join(dir, 'test.db');
    conn = DatabaseConnection.initialize(dbPath);
    const queries = new QueryBuilder(conn.getDb());

    const now = Date.now();
    const mkNode = (id: string, kind: Node['kind'], name: string, filePath: string, signature?: string): Node => ({
      id,
      kind,
      name,
      qualifiedName: name,
      filePath,
      language: 'cpp',
      startLine: 1,
      endLine: 1,
      startColumn: 0,
      endColumn: 10,
      signature,
      updatedAt: now,
    });

    queries.insertNodes([
      mkNode('m:pure', 'macro', 'LOG_INFO', 'defs.h', '#define LOG_INFO(x) ((void)(x))'),
      mkNode('m:collide', 'macro', 'DUAL_CALL', 'defs.h', '#define DUAL_CALL(x) (x)'),
      mkNode('fn:collide', 'function', 'DUAL_CALL', 'impl.cpp', 'void DUAL_CALL(int x)'),
      mkNode('fn:real', 'function', 'do_work', 'impl.cpp', 'void do_work()'),
      mkNode('fn:caller', 'function', 'caller', 'main.cpp', 'void caller()'),
    ]);

    queries.insertUnresolvedRefsBatch([
      { fromNodeId: 'fn:caller', referenceName: 'LOG_INFO', referenceKind: 'calls', line: 2, column: 2, filePath: 'main.cpp', language: 'cpp' },
      { fromNodeId: 'fn:caller', referenceName: 'LOG_INFO', referenceKind: 'calls', line: 3, column: 2, filePath: 'main.cpp', language: 'c' },
      // Non-bare qualified name must NOT be pre-pruned (matches /^\w+$/ in resolveOneDetailed)
      { fromNodeId: 'fn:caller', referenceName: 'ns::LOG_INFO', referenceKind: 'calls', line: 4, column: 2, filePath: 'main.cpp', language: 'cpp' },
      // Non-calls kind must NOT be pre-pruned
      { fromNodeId: 'fn:caller', referenceName: 'LOG_INFO', referenceKind: 'references', line: 5, column: 2, filePath: 'main.cpp', language: 'cpp' },
      // Colliding macro/function name must NOT be pre-pruned
      { fromNodeId: 'fn:caller', referenceName: 'DUAL_CALL', referenceKind: 'calls', line: 6, column: 2, filePath: 'main.cpp', language: 'cpp' },
      // Ordinary function call must NOT be pre-pruned
      { fromNodeId: 'fn:caller', referenceName: 'do_work', referenceKind: 'calls', line: 7, column: 2, filePath: 'main.cpp', language: 'cpp' },
      // Non-C/C++ language must NOT be pre-pruned
      { fromNodeId: 'fn:caller', referenceName: 'LOG_INFO', referenceKind: 'calls', line: 8, column: 2, filePath: 'app.ts', language: 'typescript' },
    ]);

    // Exercise the exact endBulkParseLoad({ beforeRefIndexes }) hook order.
    conn.beginBulkParseLoad();
    let pruned = -1;
    await conn.endBulkParseLoad({
      deferResolutionIndexes: true,
      beforeRefIndexes: () => {
        pruned = queries.prunePureCppMacroPendingCalls();
      },
    });

    expect(pruned).toBe(2);
    const remaining = conn
      .getDb()
      .prepare('SELECT reference_name, reference_kind, language FROM unresolved_refs ORDER BY line')
      .all() as Array<{ reference_name: string; reference_kind: string; language: string }>;
    expect(remaining).toEqual([
      { reference_name: 'ns::LOG_INFO', reference_kind: 'calls', language: 'cpp' },
      { reference_name: 'LOG_INFO', reference_kind: 'references', language: 'cpp' },
      { reference_name: 'DUAL_CALL', reference_kind: 'calls', language: 'cpp' },
      { reference_name: 'do_work', reference_kind: 'calls', language: 'cpp' },
      { reference_name: 'LOG_INFO', reference_kind: 'calls', language: 'typescript' },
    ]);
  });

  it('3. C++ receiver type memoization is shadowing-safe for locals and local type aliases, and caches repeated member calls', () => {
    const filePath = 'src/test.cpp';
    const sourceLines = [
      'void demo() {',                        // 1
      '  using Target = Alpha;',              // 2
      '  Target *x = nullptr;',               // 3
      '  x->run();',                          // 4 -> Alpha::run
      '  x->run();',                          // 5 -> Alpha::run (memo hit)
      '  {',                                  // 6
      '    using Target = Beta;',             // 7
      '    Target *x = nullptr;',             // 8 (shadowed variable & local alias)
      '    x->run();',                        // 9 -> Beta::run
      '    x->run();',                        // 10 -> Beta::run (memo hit)
      '  }',                                  // 11
      '  member_->run();',                    // 12 -> Alpha::run (member lookup)
      '  member_->run();',                    // 13 -> Alpha::run (memo hit)
      '}',                                    // 14
    ];

    const now = Date.now();
    const mk = (id: string, kind: Node['kind'], name: string, qualifiedName: string, startLine: number, endLine: number, signature?: string): Node => ({
      id,
      kind,
      name,
      qualifiedName,
      filePath,
      language: 'cpp',
      startLine,
      endLine,
      startColumn: 0,
      endColumn: 20,
      signature,
      updatedAt: now,
    });

    const callerNode = mk('fn:demo', 'method', 'demo', 'Owner::demo', 1, 14);
    const alphaClass = mk('cls:Alpha', 'class', 'Alpha', 'Alpha', 1, 1);
    const betaClass = mk('cls:Beta', 'class', 'Beta', 'Beta', 1, 1);
    const alphaRun = mk('m:Alpha::run', 'method', 'run', 'Alpha::run', 1, 1);
    const betaRun = mk('m:Beta::run', 'method', 'run', 'Beta::run', 1, 1);
    const memberField = mk('f:Owner::member_', 'field', 'member_', 'Owner::member_', 1, 1, 'Alpha *member_');

    const allNodes = [callerNode, alphaClass, betaClass, alphaRun, betaRun, memberField];
    const byId = new Map(allNodes.map((n) => [n.id, n]));
    const getNodeByIdSpy = vi.fn((id: string) => byId.get(id) ?? null);

    const ctx: ResolutionContext = {
      projectRoot: dir,
      getNodesByName: (name) => allNodes.filter((n) => n.name === name),
      getNodesByQualifiedName: (q) => allNodes.filter((n) => n.qualifiedName === q),
      getNodesByKind: (kind) => allNodes.filter((n) => n.kind === kind),
      getNodesInFile: () => allNodes,
      getNodeById: getNodeByIdSpy,
      getAllFiles: () => [filePath],
      fileExists: (f) => f === filePath,
      readFile: (f) => (f === filePath ? sourceLines.join('\n') : null),
      getFileLines: (f) => (f === filePath ? sourceLines : null),
      getSupertypes: () => [],
    };

    const mkRef = (referenceName: string, line: number): UnresolvedRef => ({
      fromNodeId: callerNode.id,
      referenceName,
      referenceKind: 'calls',
      line,
      column: 2,
      filePath,
      language: 'cpp',
    });

    try {
      expect(matchMethodCall(mkRef('x.run', 4), ctx)?.targetNodeId).toBe('m:Alpha::run');
      expect(matchMethodCall(mkRef('x.run', 5), ctx)?.targetNodeId).toBe('m:Alpha::run');
      // Shadowed local variable + local alias must NOT return stale Alpha::run
      expect(matchMethodCall(mkRef('x.run', 9), ctx)?.targetNodeId).toBe('m:Beta::run');
      expect(matchMethodCall(mkRef('x.run', 10), ctx)?.targetNodeId).toBe('m:Beta::run');

      // Repeated inherited/class member lookup hits CPP_RECEIVER_RAW_MEMO
      expect(matchMethodCall(mkRef('member_.run', 12), ctx)?.targetNodeId).toBe('m:Alpha::run');
      const callsAfterFirstMember = getNodeByIdSpy.mock.calls.length;
      expect(matchMethodCall(mkRef('member_.run', 13), ctx)?.targetNodeId).toBe('m:Alpha::run');
      // Second call must not re-run the caller/field lookup path inside inferCppReceiverRawType
      expect(getNodeByIdSpy.mock.calls.length - callsAfterFirstMember).toBeLessThanOrEqual(1);
    } finally {
      clearNameMatcherMemos(ctx);
    }
  });

  it('4. cFnPtr Stage B chunked regex matches >32 function-pointer typedefs across first and last chunks', async () => {
    const typedefs: string[] = [];
    for (let i = 0; i < 45; i++) {
      const idx = String(i).padStart(2, '0');
      typedefs.push(`typedef int (*cb_${idx}_t)(int x);`);
    }
    write('types.h', typedefs.join('\n') + '\n');
    write(
      'ops.h',
      `#include "types.h"
struct FirstOps {
  cb_00_t run_first;
};
struct LastOps {
  cb_44_t run_last;
};
`,
    );
    write(
      'impl.c',
      `#include "ops.h"
int handle_first(int x) { return x + 1; }
int handle_last(int x) { return x + 2; }
struct FirstOps g_first = { .run_first = handle_first };
struct LastOps g_last = { .run_last = handle_last };
int dispatch_all(struct FirstOps *a, struct LastOps *b) {
  return a->run_first(1) + b->run_last(2);
}
`,
    );

    cg = await CodeGraph.init(dir, { silent: true });
    await cg.indexAll();

    const db = cg.getExploreQueryConnection();
    const synthTargets = (
      db
        .prepare(
          `SELECT t.name
           FROM edges e
           JOIN nodes s ON s.id = e.source
           JOIN nodes t ON t.id = e.target
           WHERE s.name = 'dispatch_all'
             AND e.kind = 'calls'
             AND e.metadata LIKE '%fn-pointer-dispatch%'
           ORDER BY t.name`,
        )
        .all() as Array<{ name: string }>
    ).map((r) => r.name);

    expect(synthTargets).toEqual(['handle_first', 'handle_last']);
  });

  it('5. parallel callback-synthesis matches sequential output identically and falls back seamlessly on worker pass failure', async () => {
    write(
      'base.h',
      `class Base {
public:
  virtual int work();
};
class Derived : public Base {
public:
  int work() override;
};
extern int g_flag;
`,
    );
    write(
      'base.cpp',
      `#include "base.h"
int Base::work() { return 1; }
int Derived::work() { return 2; }
int g_flag = 1;
`,
    );
    write(
      'c_mod.h',
      `typedef void (*c_cb_t)(void);
struct CTable { c_cb_t run; };
int c_helper(int v);
`,
    );
    write(
      'c_mod.c',
      `#include "c_mod.h"
void on_tick(void) {}
int c_helper(int v) { return v + 1; }
struct CTable g_tbl = { .run = on_tick };
void fire(struct CTable *t) { t->run(); }
`,
    );

    cg = await CodeGraph.init(dir, { silent: true });
    await cg.indexAll();
    const dbList = cg
      .getExploreQueryConnection()
      .prepare('PRAGMA database_list')
      .all() as Array<{ name: string; file: string }>;
    const dbPath = dbList.find((r) => r.name === 'main')!.file;
    await cg.whenIdle();
    cg.close();
    await cg.whenIdle();
    cg = undefined;

    conn = DatabaseConnection.open(dbPath);
    const db = conn.getDb();
    const snapshotSynthEdges = () =>
      (
        db
          .prepare(
            `SELECT source, target, kind, metadata FROM edges
             WHERE provenance = 'heuristic' OR metadata LIKE '%synthesizedBy%'
             ORDER BY source, target, kind, metadata`,
          )
          .all() as Array<{ source: string; target: string; kind: string; metadata: string | null }>
      );

    const seqEdges = snapshotSynthEdges();
    expect(seqEdges.length).toBeGreaterThanOrEqual(4);

    // 5a. Mock ParallelSynthPool with injected failure on `cFnPtr` to verify
    // BOTH parallel worker execution AND main-thread fallback produce identical edges.
    const queries = new QueryBuilder(db);
    const { ReferenceResolver } = await import('../src/resolution');
    const resolver = new ReferenceResolver(dir, queries);
    resolver.initialize();
    const ctx = resolver.getContext();

    const workerInvoked: string[] = [];
    const mockPool: ParallelSynthPool = {
      size: 3,
      isHealthy: true,
      async runSynthPass(passName: string): Promise<{ edges: Edge[]; ms: number }> {
        workerInvoked.push(passName);
        if (passName === 'cFnPtr') {
          throw new Error('simulated worker crash on cFnPtr');
        }
        const edges = await runNamedSynthPass(passName, queries, ctx);
        return { edges, ms: 1 };
      },
    };

    queries.deleteSynthesizedEdges([
      'cpp-override', 'cpp-decl-def', 'c-decl-def', 'c-cpp-var-decl-def', 'fn-pointer-dispatch',
    ]);
    const synthRes = await synthesizeCallbackEdges(queries, ctx, {
      synthPool: mockPool,
      minParallelMemoryBytes: 0,
    });

    expect(synthRes.complete).toBe(true);
    expect(workerInvoked).toContain('cFnPtr');
    expect(workerInvoked).toContain('cppDeclDef');
    expect(workerInvoked).toContain('cppEdges');
    expect(snapshotSynthEdges()).toEqual(seqEdges);

    // 5b. Real compiled worker_threads ResolverPool end-to-end: trimWorkers +
    // recycleWorkers({ clearCaches: true }) + parallel runSynthPass.
    const distPoolPath = path.resolve(__dirname, '../dist/resolution/resolver-pool.js');
    if (fs.existsSync(distPoolPath)) {
      vi.stubEnv('CODEGRAPH_RESOLVE_WORKERS', '4');
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { ResolverPool } = require(distPoolPath) as typeof import('../src/resolution/resolver-pool');
      const realPool = ResolverPool.tryCreate(dbPath, dir);
      expect(realPool).not.toBeNull();
      try {
        await realPool!.ready();
        expect(realPool!.size).toBe(4);
        await realPool!.trimWorkers(2);
        expect(realPool!.size).toBe(2);
        expect(realPool!.isHealthy).toBe(true);
        await realPool!.recycleWorkers({ clearCaches: true });

        queries.deleteSynthesizedEdges([
          'cpp-override', 'cpp-decl-def', 'c-decl-def', 'c-cpp-var-decl-def', 'fn-pointer-dispatch',
        ]);
        const realSynthRes = await synthesizeCallbackEdges(queries, ctx, {
          synthPool: realPool!,
          minParallelMemoryBytes: 0,
        });
        expect(realSynthRes.complete).toBe(true);
        expect(snapshotSynthEdges()).toEqual(seqEdges);
      } finally {
        await realPool!.destroy();
      }
    }
  });

  it('6. cppFunctionAround and pure-namespace lookup avoid getNodesInFile/getNodesByName storms while isolating function-local classes', async () => {
    const dbPath = path.join(dir, 'ns-supertype.db');
    conn = DatabaseConnection.initialize(dbPath);
    const queries = new QueryBuilder(conn.getDb());
    const now = Date.now();
    const mk = (
      id: string,
      kind: Node['kind'],
      name: string,
      qualifiedName: string,
      filePath: string,
      startLine = 1,
      endLine = 10,
    ): Node => ({
      id,
      kind,
      name,
      qualifiedName,
      filePath,
      language: 'cpp',
      startLine,
      endLine,
      startColumn: 0,
      endColumn: 20,
      updatedAt: now,
    });

    queries.insertNodes([
      mk('ns:ob:1', 'namespace', 'oceanbase', 'oceanbase', 'inc/a.h'),
      mk('ns:ob:2', 'namespace', 'oceanbase', 'oceanbase', 'inc/b.h'),
      mk('ns:common:1', 'namespace', 'common', 'oceanbase::common', 'inc/a.h'),
      mk('cls:base', 'class', 'ObIAllocator', 'oceanbase::common::ObIAllocator', 'inc/a.h', 2, 5),
      mk('cls:derived', 'class', 'MyAlloc', 'oceanbase::common::MyAlloc', 'src/my_alloc.h', 2, 5),
      // Function-local class in another header: must STILL be checked and hidden from src/my_alloc.h
      mk('fn:helper', 'function', 'make_local', 'oceanbase::common::make_local', 'inc/local.h', 1, 20),
      mk('cls:local', 'class', 'HiddenBase', 'oceanbase::common::make_local::HiddenBase', 'inc/local.h', 5, 8),
    ]);

    const { ReferenceResolver } = await import('../src/resolution');
    const { matchCppSupertype } = await import('../src/resolution/cpp-supertypes');
    const resolver = new ReferenceResolver(dir, queries);
    resolver.initialize();
    const ctx = resolver.getContext();

    const getNodesInFileSpy = vi.spyOn(ctx, 'getNodesInFile');
    const getNodesByNameSpy = vi.spyOn(queries, 'getNodesByName');

    const res = matchCppSupertype(
      {
        fromNodeId: 'cls:derived',
        referenceName: 'common::ObIAllocator',
        referenceKind: 'extends',
        line: 2,
        column: 25,
        filePath: 'src/my_alloc.h',
        language: 'cpp',
      },
      ctx,
    );
    expect(res?.targetNodeId).toBe('cls:base');
    // Must NOT have called getNodesInFile for namespace/class-scoped nodes
    expect(getNodesInFileSpy).not.toHaveBeenCalled();
    // Must NOT have fetched all `common` namespace rows via getNodesByName('common')
    expect(getNodesByNameSpy.mock.calls.some(([arg]) => arg === 'common')).toBe(false);

    // Function-local class in another header must STILL be isolated (not visible)
    const hiddenRes = matchCppSupertype(
      {
        fromNodeId: 'cls:derived',
        referenceName: 'HiddenBase',
        referenceKind: 'extends',
        line: 3,
        column: 25,
        filePath: 'src/my_alloc.h',
        language: 'cpp',
      },
      ctx,
    );
    expect(hiddenRes).toBeNull();
  });

  it('7. getMethodMatches serves qualified owners from methodOwnerIndexCache without re-querying SQLite after nameCache eviction', async () => {
    const dbPath = path.join(dir, 'method-match.db');
    conn = DatabaseConnection.initialize(dbPath);
    const queries = new QueryBuilder(conn.getDb());
    const now = Date.now();
    const mkMethod = (id: string, qn: string): Node => ({
      id,
      kind: 'method',
      name: 'init',
      qualifiedName: qn,
      filePath: 'inc/m.h',
      language: 'cpp',
      startLine: 1,
      endLine: 3,
      startColumn: 0,
      endColumn: 10,
      updatedAt: now,
    });

    queries.insertNodes([
      mkMethod('m:a', 'ns1::Worker::init'),
      mkMethod('m:b', 'ns2::Worker::init'),
      mkMethod('m:c', 'ns1::Other::init'),
    ]);

    const { ReferenceResolver } = await import('../src/resolution');
    const resolver = new ReferenceResolver(dir, queries);
    resolver.initialize();
    const ctx = resolver.getContext();
    const getNodesByNameSpy = vi.spyOn(queries, 'getNodesByName');

    // First call builds methodOwnerIndexCache for ('cpp', 'init')
    expect(ctx.getMethodMatches!('Worker', 'init', 'cpp').map((n) => n.id).sort()).toEqual(['m:a', 'm:b']);
    expect(getNodesByNameSpy).toHaveBeenCalledTimes(1);

    // Simulate `nameCache` eviction while `methodOwnerIndexCache` stays warm
    (resolver as unknown as { nameCache: { clear: () => void } }).nameCache.clear();

    // Qualified `ns1::Worker::init` and `Other::init` must BOTH resolve from `methodOwnerIndexCache`
    // with ZERO extra SQLite `getNodesByName('init')` calls.
    expect(ctx.getMethodMatches!('ns1::Worker', 'init', 'cpp').map((n) => n.id)).toEqual(['m:a']);
    expect(ctx.getMethodMatches!('ns2::Worker', 'init', 'cpp').map((n) => n.id)).toEqual(['m:b']);
    expect(ctx.getMethodMatches!('ns3::Worker', 'init', 'cpp')).toEqual([]);
    expect(ctx.getMethodMatches!('Other', 'init', 'cpp').map((n) => n.id)).toEqual(['m:c']);
    expect(getNodesByNameSpy).toHaveBeenCalledTimes(1);
  });
});
