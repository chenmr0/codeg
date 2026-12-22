import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import ignore from 'ignore';
import CodeGraph from '../src/index';
import { DatabaseConnection } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { ReferenceResolver } from '../src/resolution';
import { LRUCache } from '../src/resolution/lru-cache';
import { matchByExactName, matchMethodCall, matchReference } from '../src/resolution/name-matcher';
import {
  clearCppNamespaceMemos,
  cppMacroNamespaceHeadSet,
  hasCppMacroNamespaces,
} from '../src/resolution/cpp-namespaces';
import { synthesizeCallbackEdges } from '../src/resolution/callback-synthesizer';
import { loadGrammarsForLanguages } from '../src/extraction/grammars';
import {
  macroCacheFilePath,
  macroCacheSigFilePath,
  saveMacroCache,
  tryLoadIncrementalMacroCache,
  updateMacroCacheSignature,
} from '../src/extraction/macro-cache';
import { filterGitPaths } from '../src/extraction/git-paths';
import { ScanDiagnostics } from '../src/extraction/sync-diagnostics';
import { runRustGitFilter } from '../src/extraction/rust-scan';
import type { ResolutionContext } from '../src/resolution/types';
import type { FileRecord, Node, UnresolvedRef } from '../src/types';

beforeAll(() => loadGrammarsForLanguages(['c', 'cpp', 'objc', 'typescript']));

function makeNode(overrides: Partial<Node> & Pick<Node, 'id' | 'name'>): Node {
  return {
    kind: 'function',
    qualifiedName: overrides.name,
    filePath: 'src/a.cpp',
    language: 'cpp',
    startLine: 1,
    endLine: 5,
    startColumn: 0,
    endColumn: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function makeContext(overrides: Partial<ResolutionContext> = {}): ResolutionContext {
  return {
    getNodesInFile: () => [],
    getNodeById: () => undefined,
    getNodesByName: () => [],
    getNodesByQualifiedName: () => [],
    getNodesByKind: () => [],
    getNodesByLowerName: () => [],
    getImportMappings: () => [],
    getAllFiles: () => [],
    getProjectRoot: () => '/tmp/project',
    fileExists: () => false,
    readFile: () => null,
    ...overrides,
  };
}

describe('Chromium init & sync performance regressions', () => {
  const tempDirs: string[] = [];
  const dbs: DatabaseConnection[] = [];
  const graphs: CodeGraph[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const g of graphs.splice(0)) {
      try {
        g.close();
        await g.whenIdle();
      } catch {
        // best-effort cleanup
      }
    }
    for (const db of dbs.splice(0)) {
      try {
        db.close();
      } catch {
        // best-effort cleanup
      }
    }
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function mkTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('prunes GTest TEST_F calls in cpp/objc without querying mega-cardinality candidates or fuzzy fallback', () => {
    const getNodesByName = vi.fn(() => [makeNode({ id: 'fn:1', name: 'TEST_F' })]);
    const getNodesByLowerName = vi.fn(() => [makeNode({ id: 'fn:1', name: 'TEST_F' })]);
    const countNodesByName = vi.fn(() => 180_000);
    const context = makeContext({ getNodesByName, getNodesByLowerName, countNodesByName });

    for (const language of ['cpp', 'objc'] as const) {
      const ref: UnresolvedRef = {
        fromNodeId: 'caller:1',
        referenceName: 'TEST_F',
        referenceKind: 'calls',
        filePath: language === 'objc' ? 'ios/test.mm' : 'base/test.cc',
        language,
        line: 10,
        column: 0,
      };
      expect(matchByExactName(ref, context)).toBeNull();
      expect(matchReference(ref, context)).toBeNull();
    }
    expect(getNodesByName).not.toHaveBeenCalled();
    expect(getNodesByLowerName).not.toHaveBeenCalled();
    expect(countNodesByName).not.toHaveBeenCalled();
  });

  it('enforces AMBIGUOUS_NAME_CEILING with same-file fast path while preserving C++ concrete types behind forward decls', () => {
    const getNodesByName = vi.fn(() => []);
    const sameFileFn = makeNode({
      id: 'fn:same',
      name: 'Reset',
      filePath: 'src/caller.cc',
    });
    const context = makeContext({
      countNodesByName: () => 1_500,
      hasCppFunctionMacroName: () => false,
      getNodesByName,
      getNodesInFile: (fp) => (fp === 'src/caller.cc' ? [sameFileFn] : []),
    });

    // Cross-file ubiquitous call bails without calling getNodesByName
    const crossFileRef: UnresolvedRef = {
      fromNodeId: 'fn:other',
      referenceName: 'Reset',
      referenceKind: 'calls',
      filePath: 'src/other.cc',
      language: 'cpp',
      line: 20,
      column: 4,
    };
    expect(matchByExactName(crossFileRef, context)).toBeNull();
    expect(getNodesByName).not.toHaveBeenCalled();

    // Same-file definition still resolves without calling getNodesByName
    const sameFileRef: UnresolvedRef = {
      fromNodeId: 'fn:caller',
      referenceName: 'Reset',
      referenceKind: 'calls',
      filePath: 'src/caller.cc',
      language: 'cpp',
      line: 20,
      column: 4,
    };
    expect(matchByExactName(sameFileRef, context)?.targetNodeId).toBe('fn:same');
    expect(getNodesByName).not.toHaveBeenCalled();

    // C++ type ref surrounded by >500 forward declarations still resolves to the concrete class
    const forwardDecls = Array.from({ length: 550 }, (_, i) =>
      makeNode({
        id: `fwd:${i}`,
        name: 'GURL',
        kind: 'class',
        filePath: `src/fwd_${i}.h`,
        isDeclaration: true,
      })
    );
    const concreteGurl = makeNode({
      id: 'class:gurl',
      name: 'GURL',
      kind: 'class',
      filePath: 'url/gurl.h',
      isDeclaration: false,
    });
    const gurlContext = makeContext({
      countNodesByName: () => forwardDecls.length + 1,
      getNodesByName: (name) => (name === 'GURL' ? [...forwardDecls, concreteGurl] : []),
    });
    const gurlRef: UnresolvedRef = {
      fromNodeId: 'fn:user',
      referenceName: 'GURL',
      referenceKind: 'type_of',
      filePath: 'chrome/browser/foo.cc',
      language: 'cpp',
      line: 12,
      column: 2,
    };
    expect(matchByExactName(gurlRef, gurlContext)?.targetNodeId).toBe('class:gurl');
  });

  it('short-circuits matchMethodCall on absent C/C++/ObjC method names and skips forward decls without getNodesInFile', () => {
    const getNodesInFile = vi.fn(() => []);
    const getNodesByName = vi.fn(() => []);
    const absentCtx = makeContext({
      isAbsentName: (name) => name === 'missing_method',
      getNodesInFile,
      getNodesByName,
    });
    const absentRef: UnresolvedRef = {
      fromNodeId: 'fn:1',
      referenceName: 'profile.missing_method',
      referenceKind: 'calls',
      filePath: 'src/use.cc',
      language: 'cpp',
      line: 5,
      column: 2,
    };
    expect(matchMethodCall(absentRef, absentCtx)).toBeNull();
    expect(getNodesByName).not.toHaveBeenCalled();
    expect(getNodesInFile).not.toHaveBeenCalled();

    // Strategy 1 with real indexed context (getMethodMatches present) skips forward decls and avoids getNodesInFile
    const fwdClass = makeNode({
      id: 'cls:fwd',
      name: 'Profile',
      kind: 'class',
      filePath: 'src/fwd.h',
      isDeclaration: true,
    });
    const realClass = makeNode({
      id: 'cls:real',
      name: 'Profile',
      kind: 'class',
      filePath: 'src/profile.h',
      isDeclaration: false,
    });
    const methodNode = makeNode({
      id: 'meth:profile:Init',
      name: 'Init',
      qualifiedName: 'Profile::Init',
      kind: 'method',
      filePath: 'src/profile.h',
    });
    const indexedCtx = makeContext({
      getNodesInFile,
      getMethodMatches: () => [],
      getNodesByName: (name) => {
        if (name === 'Profile') return [fwdClass, realClass];
        if (name === 'Init') return [methodNode];
        return [];
      },
    });
    const callRef: UnresolvedRef = {
      fromNodeId: 'fn:caller',
      referenceName: 'Profile.Init',
      referenceKind: 'calls',
      filePath: 'src/use.cc',
      language: 'cpp',
      line: 10,
      column: 2,
    };
    expect(matchMethodCall(callRef, indexedCtx)?.targetNodeId).toBe('meth:profile:Init');
    expect(getNodesInFile).not.toHaveBeenCalled();
  });

  it('short-circuits matchCppMacroNamespaced before macro scan when trailing symbol name is absent', () => {
    const getNodesByKind = vi.fn(() => []);
    const iterateNodesByKind = vi.fn(function* () {});
    const ctx = makeContext({
      isAbsentName: (name) => name === 'NeverDefinedSymbol',
      getNodesByKind,
      iterateNodesByKind,
    });
    const ref: UnresolvedRef = {
      fromNodeId: 'fn:1',
      referenceName: 'base::NeverDefinedSymbol',
      referenceKind: 'calls',
      filePath: 'src/a.cc',
      language: 'cpp',
      line: 8,
      column: 2,
    };
    expect(matchReference(ref, ctx)).toBeNull();
    expect(getNodesByKind).not.toHaveBeenCalled();
    expect(iterateNodesByKind).not.toHaveBeenCalled();
  });

  it('persists cppNamespaceMacros snapshot in project_metadata and invalidates when macro nodes change', async () => {
    const dir = mkTempDir('cg-ns-macro-cache-');
    const db = DatabaseConnection.initialize(path.join(dir, 'test.db'));
    dbs.push(db);
    const queries = new QueryBuilder(db.getDb());

    queries.insertNodes([
      makeNode({
        id: 'macro:1',
        name: 'MY_NS_BEGIN',
        kind: 'macro',
        filePath: 'include/ns.h',
        signature: '#define MY_NS_BEGIN namespace my_ns {',
        startLine: 1,
        endLine: 1,
      }),
      makeNode({
        id: 'macro:2',
        name: 'MY_NS_END',
        kind: 'macro',
        filePath: 'include/ns.h',
        signature: '#define MY_NS_END }',
        startLine: 2,
        endLine: 2,
      }),
    ]);
    // Establish clean macro evidence baseline (just like post-parse prep)
    await queries.invalidateCppMacroCalls({ baselineOnly: true });

    const r1 = new ReferenceResolver(dir, queries);
    const ctx1 = (r1 as unknown as { context: ResolutionContext }).context;
    expect(hasCppMacroNamespaces(ctx1)).toBe(true);
    expect(cppMacroNamespaceHeadSet(ctx1).has('my_ns')).toBe(true);
    expect(queries.getCppNamespaceMacrosCache()).not.toBeNull();

    // Fresh resolver reloads snapshot without scanning macro nodes
    const iterSpy = vi.spyOn(queries, 'iterateNodesByKind');
    const r2 = new ReferenceResolver(dir, queries);
    const ctx2 = (r2 as unknown as { context: ResolutionContext }).context;
    clearCppNamespaceMemos(ctx2);
    expect(hasCppMacroNamespaces(ctx2)).toBe(true);
    expect(cppMacroNamespaceHeadSet(ctx2).has('my_ns')).toBe(true);
    expect(iterSpy).not.toHaveBeenCalled();

    // Mutating a macro node revokes clean evidence -> cache invalidates -> rescans
    queries.insertNodes([
      makeNode({
        id: 'macro:3',
        name: 'OTHER_NS_BEGIN',
        kind: 'macro',
        filePath: 'include/ns2.h',
        signature: '#define OTHER_NS_BEGIN namespace other_ns {',
        startLine: 1,
        endLine: 1,
      }),
    ]);
    expect(queries.getCppNamespaceMacrosCache()).toBeNull();
    const r3 = new ReferenceResolver(dir, queries);
    const ctx3 = (r3 as unknown as { context: ResolutionContext }).context;
    expect(cppMacroNamespaceHeadSet(ctx3).has('other_ns')).toBe(true);
    expect(iterSpy).toHaveBeenCalledWith('macro');
  });

  it('prunes pure C++ macro calls in objc pending refs and computes exact getStats() totals', () => {
    const dir = mkTempDir('cg-objc-prune-stats-');
    const db = DatabaseConnection.initialize(path.join(dir, 'test.db'));
    dbs.push(db);
    const queries = new QueryBuilder(db.getDb());

    queries.upsertFile({
      path: 'ios/foo_unittest.mm',
      contentHash: 'h1',
      language: 'objc',
      size: 100,
      modifiedAt: 1000,
      indexedAt: 1000,
      nodeCount: 2,
    });
    queries.upsertFile({
      path: 'base/macros.h',
      contentHash: 'h2',
      language: 'cpp',
      size: 50,
      modifiedAt: 1000,
      indexedAt: 1000,
      nodeCount: 1,
    });
    queries.insertNodes([
      makeNode({ id: 'macro:expect', name: 'EXPECT_TRUE', kind: 'macro', filePath: 'base/macros.h', language: 'cpp' }),
      makeNode({ id: 'fn:objc_test', name: 'runTest', kind: 'function', filePath: 'ios/foo_unittest.mm', language: 'objc' }),
      makeNode({ id: 'fn:real_helper', name: 'realHelper', kind: 'function', filePath: 'ios/foo_unittest.mm', language: 'objc' }),
    ]);
    queries.insertEdges([
      { source: 'fn:objc_test', target: 'fn:real_helper', kind: 'calls', line: 3, column: 2 },
    ]);
    queries.insertUnresolvedRefsBatch([
      {
        fromNodeId: 'fn:objc_test',
        referenceName: 'EXPECT_TRUE',
        referenceKind: 'calls',
        line: 2,
        column: 2,
        filePath: 'ios/foo_unittest.mm',
        language: 'objc',
      },
      {
        fromNodeId: 'fn:objc_test',
        referenceName: 'realHelper',
        referenceKind: 'calls',
        line: 3,
        column: 2,
        filePath: 'ios/foo_unittest.mm',
        language: 'objc',
      },
    ]);

    const pruned = queries.prunePureCppMacroPendingCalls();
    expect(pruned).toBe(1);
    expect(queries.getUnresolvedReferences().map((r) => r.referenceName)).toEqual(['realHelper']);

    const stats = queries.getStats();
    expect(stats.nodeCount).toBe(3);
    expect(stats.edgeCount).toBe(1);
    expect(stats.fileCount).toBe(2);
    expect(stats.nodesByKind.macro).toBe(1);
    expect(stats.nodesByKind.function).toBe(2);
    expect(stats.edgesByKind.calls).toBe(1);
  });

  it('updates macro-cache signature via .sig.json sidecar without rewriting .json.gz and fails closed on tampering', async () => {
    vi.stubEnv('CODEGRAPH_MACRO_CACHE', '1');
    const dir = mkTempDir('cg-macro-sidecar-');
    fs.writeFileSync(path.join(dir, 'defs.h'), '#define MY_EXPORT __attribute__((visibility("default")))\n');
    fs.writeFileSync(path.join(dir, 'main.cc'), 'int foo() { return 1; }\n');

    const priorFiles: Array<Pick<FileRecord, 'path' | 'contentHash'>> = [
      { path: 'defs.h', contentHash: 'hash-defs-1' },
      { path: 'main.cc', contentHash: 'hash-main-1' },
    ];
    const perFile = new Map([
      ['defs.h', { names: ['MY_EXPORT'], bodyless: [], definitions: [] }],
    ]);
    const merged = { names: new Set(['MY_EXPORT']), bodyless: new Set<string>(), definitions: [] };

    expect(saveMacroCache(dir, priorFiles, perFile, merged)).toBe(true);
    const gzPath = macroCacheFilePath(dir);
    const sigPath = macroCacheSigFilePath(dir);
    expect(fs.existsSync(gzPath)).toBe(true);
    expect(fs.existsSync(sigPath)).toBe(true);

    // Edit main.cc without changing any #define
    fs.writeFileSync(path.join(dir, 'main.cc'), 'int foo() { return 2; }\n');
    const gzBytesBefore = fs.readFileSync(gzPath);
    const loaded = await tryLoadIncrementalMacroCache(dir, priorFiles, ['main.cc'], []);
    expect(loaded).not.toBeNull();
    expect(loaded!.contributionChanged).toBe(false);
    expect(loaded!.payloadHash).toMatch(/^[0-9a-f]{64}$/);

    // Advance signature via sidecar ONLY — gz payload bytes remain untouched
    const postFiles: Array<Pick<FileRecord, 'path' | 'contentHash'>> = [
      { path: 'defs.h', contentHash: 'hash-defs-1' },
      { path: 'main.cc', contentHash: 'hash-main-2' },
    ];
    expect(updateMacroCacheSignature(dir, postFiles, loaded!.payloadHash)).toBe(true);
    expect(fs.readFileSync(gzPath).equals(gzBytesBefore)).toBe(true);

    // Next sync gets an immediate cache hit using the updated sidecar signature
    const loaded2 = await tryLoadIncrementalMacroCache(dir, postFiles, ['main.cc'], []);
    expect(loaded2).not.toBeNull();
    expect(loaded2!.context.names.has('MY_EXPORT')).toBe(true);

    // Tampering with .json.gz invalidates payloadHash and fails closed (returns null)
    const tampered = Buffer.concat([gzBytesBefore, Buffer.from([0])]);
    fs.writeFileSync(gzPath, tampered);
    expect(await tryLoadIncrementalMacroCache(dir, postFiles, ['main.cc'], [])).toBeNull();

    // Restore legacy cache without sidecar: still loads cleanly for priorFiles
    fs.writeFileSync(gzPath, gzBytesBefore);
    fs.unlinkSync(sigPath);
    const legacyLoad = await tryLoadIncrementalMacroCache(dir, priorFiles, [], []);
    expect(legacyLoad).not.toBeNull();
    expect(legacyLoad!.context.names.has('MY_EXPORT')).toBe(true);
  });

  it('caches parent-directory realpaths in git-paths native mode while preserving exact path parity', () => {
    vi.stubEnv('CODEGRAPH_GIT_REALPATH', 'native');
    const dir = mkTempDir('cg-native-realpath-');
    fs.mkdirSync(path.join(dir, 'src/sub'), { recursive: true });
    const files = Array.from({ length: 12 }, (_, i) => `src/sub/f_${i}.cc`);
    for (const rel of files) fs.writeFileSync(path.join(dir, rel), 'int x;\n');

    const detail = new ScanDiagnostics();
    const out = [...filterGitPaths(dir, files, ignore(), [], detail)];
    expect(out).toEqual(files);
    expect(detail.gitPathMode).toBe('native');
    expect(detail.gitRealpathCalls).toBe(files.length);
    // Only 1 native realpath call for the shared parent directory instead of 12!
    expect(detail.gitNativeCalls).toBe(1);
    expect(detail.gitRealpathErrors).toBe(0);
  });

  it('chunks runRustGitFilter cleanly when estimated payload exceeds chunk byte limit', () => {
    const binaryPath = path.resolve(
      __dirname,
      '..',
      'dist',
      'native-scan',
      `${process.platform}-${process.arch}`,
      process.platform === 'win32' ? 'codegraph-scan.exe' : 'codegraph-scan',
    );
    if (!fs.existsSync(binaryPath)) return;
    vi.stubEnv('CODEGRAPH_RUST_SCAN_PATH', binaryPath);
    const dir = mkTempDir('cg-rust-filter-chunk-');
    // Construct 110k long paths (~27+ MiB estimated) to exercise multi-chunk merging
    // against the real Rust helper while staying fast (<1s).
    const prefix = 'a/'.repeat(60); // 120 chars
    const candidates: string[] = [];
    for (let i = 0; i < 110_000; i++) {
      candidates.push(i % 2 === 0 ? `${prefix}keep_${i}.cc` : `build/${prefix}skip_${i}.cc`);
    }
    const res = runRustGitFilter(dir, ['build/\n'], candidates);
    expect(res.included.length).toBe(55_000);
    expect(res.included[0]).toBe(0);
    expect(res.included[res.included.length - 1]).toBe(109_998);
    expect(res.deferred).toEqual([]);
  });

  it('invokes ResolverPool.tryCreate beforeStart before opening workers and triggers onParallelWaveComplete', async () => {
    // Load compiled dist pool so resolver-worker.js exists alongside it.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { ResolverPool: DistResolverPool } = require('../dist/resolution/resolver-pool.js') as typeof import('../src/resolution/resolver-pool');
    const dir = mkTempDir('cg-pool-hooks-');
    const dbPath = path.join(dir, 'pool.db');
    const db = DatabaseConnection.initialize(dbPath);
    dbs.push(db);
    // Put DB in MEMORY journal mode, then verify beforeStart switches it to WAL before workers start
    db.getDb().pragma('journal_mode = MEMORY');
    let switched = false;
    const pool = DistResolverPool.tryCreate(dbPath, dir, {
      maxWorkers: 2,
      beforeStart: () => {
        db.getDb().pragma('journal_mode = WAL');
        switched = true;
      },
    });
    expect(switched).toBe(true);
    expect(pool).not.toBeNull();
    try {
      await pool!.ready();
      expect(pool!.size).toBe(2);
      expect(String(db.getDb().pragma('journal_mode', { simple: true })).toLowerCase()).toBe('wal');

      const queries = new QueryBuilder(db.getDb());
      const resolver = new ReferenceResolver(dir, queries);
      let waveCompleted = false;
      await synthesizeCallbackEdges(
        queries,
        (resolver as unknown as { context: ResolutionContext }).context,
        {
          synthPool: pool,
          onParallelWaveComplete: () => {
            waveCompleted = true;
          },
        }
      );
      expect(waveCompleted).toBe(true);
    } finally {
      await pool!.destroy();
    }
  });

  it('stamps repair:cpp-include-targets-v1 on fresh CodeGraph.init so first post-init no-op sync is read-only', async () => {
    const dir = mkTempDir('cg-fresh-init-stamp-');
    fs.writeFileSync(path.join(dir, 'a.h'), 'int foo(void);\n');
    fs.writeFileSync(path.join(dir, 'a.cc'), '#include "a.h"\nint bar() { return foo(); }\n');

    const cg = await CodeGraph.init(dir, { index: true });
    graphs.push(cg);

    const dbPath = path.join(dir, '.codegraph-wx', 'codegraph.db');
    const ro = DatabaseConnection.openReadOnly(dbPath);
    dbs.push(ro);
    const row = ro
      .getDb()
      .prepare("SELECT value FROM project_metadata WHERE key = 'repair:cpp-include-targets-v1'")
      .get() as { value: string } | undefined;
    expect(row?.value).toBe('done');
  });

  it('evicts only oldest entries under LRUCache maxWeight and caches 2k-15k hot symbol rows', () => {
    const cache = new LRUCache<string, number[]>(10, {
      maxWeight: 10,
      weightOf: (arr) => arr.length,
    });
    cache.set('a', [1, 2, 3, 4]); // weight 4
    cache.set('b', [1, 2, 3, 4]); // weight 8
    expect(cache.get('a')).toEqual([1, 2, 3, 4]); // 'a' is now MRU, 'b' is oldest
    cache.set('c', [1, 2, 3, 4]); // weight 12 -> evicts ONLY 'b', keeps 'a' and 'c'
    expect(cache.has('b')).toBe(false);
    expect(cache.has('a')).toBe(true);
    expect(cache.has('c')).toBe(true);
    expect(cache.totalWeight).toBe(8);

    // Overwrite adjusts totalWeight accurately
    cache.set('a', [1, 2]);
    expect(cache.totalWeight).toBe(6);
    cache.clear();
    expect(cache.totalWeight).toBe(0);

    // Verify ReferenceResolver caches 5,000-row hot symbols (e.g. `Get`/`base`)
    // on repeat queries while refusing pathological 30,000-row keys (`TEST_F`).
    const dir = mkTempDir('cg-namecache-weight-');
    const db = DatabaseConnection.initialize(path.join(dir, 'nc.db'));
    dbs.push(db);
    const queries = new QueryBuilder(db.getDb());
    const hotRows = Array.from({ length: 5_000 }, (_, i) =>
      makeNode({ id: `method:hot:${i}`, kind: 'method', name: 'Get', qualifiedName: `C${i}::Get` })
    );
    const megaRows = Array.from({ length: 30_000 }, (_, i) =>
      makeNode({ id: `fn:mega:${i}`, kind: 'function', name: 'TEST_F', qualifiedName: `TEST_F_${i}` })
    );
    let hotCalls = 0;
    let megaCalls = 0;
    const origGetByName = queries.getNodesByName.bind(queries);
    queries.getNodesByName = (name: string) => {
      if (name === 'Get') {
        hotCalls++;
        return hotRows;
      }
      if (name === 'TEST_F') {
        megaCalls++;
        return megaRows;
      }
      return origGetByName(name);
    };
    const resolver = new ReferenceResolver(dir, queries);
    const ctx = (resolver as unknown as { context: ResolutionContext }).context;
    expect(ctx.getNodesByName('Get')).toHaveLength(5_000);
    expect(ctx.getNodesByName('Get')).toHaveLength(5_000);
    expect(hotCalls).toBe(1);
    expect(ctx.getNodesByName('TEST_F')).toHaveLength(30_000);
    expect(ctx.getNodesByName('TEST_F')).toHaveLength(30_000);
    expect(megaCalls).toBe(2);
  });
});
