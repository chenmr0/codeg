import { afterEach, describe, expect, it, vi } from 'vitest';
import * as childProcess from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import ignore from 'ignore';
import CodeGraph from '../src/index';
import { getCodeGraphDir } from '../src/directory';
import { PortableCoordinator } from '../src/sync/portable/protocol';
import type { QueryBuilder } from '../src/db/queries';
import { extractFromSource } from '../src/extraction/tree-sitter';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { separateGitDirectoryLinks } from '../src/extraction/git-linked-roots';
import { filterGitPaths } from '../src/extraction/git-paths';
import { ScanDiagnostics } from '../src/extraction/sync-diagnostics';
import {
  clearTimeoutSkip,
  loadTimeoutSkipMap,
  recordTimeoutSkip,
} from '../src/extraction/timeout-skip';
import { buildDefaultIgnore } from '../src/extraction';
import {
  clearGitSyncEpoch,
  GIT_SYNC_EPOCH_KEY,
  readGitSyncEpoch,
} from '../src/extraction/git-fast-sync';
import {
  buildMacroContext,
  macroContextFingerprint,
} from '../src/extraction/macro-scan';
import {
  macroCacheFilePath,
  tryLoadIncrementalMacroCache,
} from '../src/extraction/macro-cache';
import { isCppOverloadGroupEligible } from '../src/resolution/cpp-overload';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return childProcess.execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function openRawForTest(dir: string): CodeGraph {
  return CodeGraph.openPortableRaw(dir, new PortableCoordinator(getCodeGraphDir(dir)).active, false);
}

function getQueries(cg: CodeGraph): QueryBuilder {
  return (cg as unknown as { queries: QueryBuilder }).queries;
}

describe('P0-1: large gperf fast-skip & persistent parse-timeout skip', () => {
  it('skips large gperf-generated C headers via regex while parsing small ones normally', async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['c']);
    const padding = '      {-1}, {-1}, {-1}, {-1}, {-1}, {-1}, {-1}, {-1},\n'.repeat(1400);
    const largeGperf = [
      '/* ANSI-C code produced by gperf version 3.3 */',
      '#define TOTAL_KEYWORDS 1218',
      '#define MAX_HASH_VALUE 12005',
      'static const int wordlist[] = {',
      padding,
      '};',
      'int lookup_entry(const char *s) { return s ? 1 : 0; }',
    ].join('\n');
    expect(largeGperf.length).toBeGreaterThan(64 * 1024);

    const fast = extractFromSource('third_party/fontconfig/fcgenericfamily.h', largeGperf, 'c');
    expect(fast.errors).toEqual([
      expect.objectContaining({
        code: 'skipped_gperf_table',
        severity: 'warning',
      }),
    ]);
    expect(fast.nodes.some(n => n.kind === 'file')).toBe(true);

    // Small gperf file (<64 KiB) still takes normal tree-sitter parse path
    const smallGperf = [
      '/* ANSI-C code produced by gperf version 3.3 */',
      '#define TOTAL_KEYWORDS 2',
      'int lookup_small(const char *s) { return s ? 1 : 0; }',
    ].join('\n');
    const normal = extractFromSource('small_gperf.h', smallGperf, 'c');
    expect(normal.errors.some(e => e.code === 'skipped_gperf_table')).toBe(false);
    expect(normal.nodes.some(n => n.kind === 'function' && n.name === 'lookup_small')).toBe(true);
  });

  it('persists deterministic parse-timeout skips and retries automatically when file is edited', async () => {
    const dir = makeTempDir('cg-timeout-skip-');
    fs.writeFileSync(path.join(dir, 'ok.c'), 'int ok_fn(void) { return 1; }\n');
    const facade = CodeGraph.initSync(dir);
    facade.close();
    await facade.whenIdle();
    const cg = openRawForTest(dir);
    try {
      await cg.indexAll();
      const queries = getQueries(cg);
      const slowPath = path.join(dir, 'slow.c');
      const slowV1 = 'int slow_v1(void) { return 42; }\n';
      fs.writeFileSync(slowPath, slowV1);

      // Simulate a persisted deterministic parse timeout record for slow.c
      const st = fs.statSync(slowPath);
      recordTimeoutSkip(queries, 'slow.c', st, slowV1, 'Parse timed out after 70000ms');
      expect(loadTimeoutSkipMap(queries).has('slow.c')).toBe(true);

      // Unchanged sync must skip slow.c without attempting to parse or throwing
      const res1 = await cg.sync({ adaptive: false });
      expect(res1.filesAdded).toBe(0);
      expect(res1.filesErrored ?? 0).toBe(0);
      expect(queries.getFileByPath('slow.c')).toBeNull();

      // Editing slow.c invalidates the timeout skip and indexes the file cleanly
      fs.writeFileSync(slowPath, 'int slow_v2(void) { return 99; }\n');
      const res2 = await cg.sync({ adaptive: false });
      expect(res2.filesAdded).toBe(1);
      expect(res2.filesErrored ?? 0).toBe(0);
      expect(queries.getFileByPath('slow.c')).not.toBeNull();
      expect(loadTimeoutSkipMap(queries).has('slow.c')).toBe(false);

      // Escape hatch CODEGRAPH_RETRY_PARSE_TIMEOUTS=1 disables skipping
      const slow2Path = path.join(dir, 'slow2.c');
      const slow2Src = 'int slow2(void) { return 7; }\n';
      fs.writeFileSync(slow2Path, slow2Src);
      recordTimeoutSkip(queries, 'slow2.c', fs.statSync(slow2Path), slow2Src, 'Parse timed out after 70000ms');
      vi.stubEnv('CODEGRAPH_RETRY_PARSE_TIMEOUTS', '1');
      const res3 = await cg.sync({ adaptive: false });
      expect(res3.filesAdded).toBe(1);
      expect(queries.getFileByPath('slow2.c')).not.toBeNull();
      clearTimeoutSkip(queries, 'slow2.c');
    } finally {
      cg.close();
      await cg.whenIdle();
    }
  });
});

describe('P0-2: git non-source pruning and verified non-symlink canonical fast path', () => {
  it('prunes regular non-source files and skips per-file realpath for verified non-symlinks', () => {
    const dir = makeTempDir('cg-git-prune-');
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'a.cc'), 'int a() { return 1; }\n');
    fs.writeFileSync(path.join(dir, 'src', 'b.h'), 'int a();\n');
    fs.writeFileSync(path.join(dir, 'assets', 'logo.png'), 'PNG');
    fs.writeFileSync(path.join(dir, 'README.md'), '# doc\n');

    const rawFiles = new Set(['src/a.cc', 'src/b.h', 'assets/logo.png', 'README.md']);
    const isCCpp = (p: string) => p.endsWith('.cc') || p.endsWith('.h');
    const sep = separateGitDirectoryLinks(dir, rawFiles, isCCpp);

    expect([...sep.ordinary].sort()).toEqual(['src/a.cc', 'src/b.h']);
    expect(sep.verifiedNonSymlinks.get('src/a.cc')).toBe('src/a.cc');
    expect(sep.verifiedNonSymlinks.get('src/b.h')).toBe('src/b.h');

    const detail = new ScanDiagnostics();
    const out = [...filterGitPaths(dir, sep.ordinary, ignore(), [], detail, undefined, sep.verifiedNonSymlinks)];
    expect(out.sort()).toEqual(['src/a.cc', 'src/b.h']);
    // Verified non-symlinks bypass per-file lstatSync/realpathSync completely
    expect(detail.gitRealpathCalls).toBe(0);
    expect(detail.gitCanonicalCalls).toBe(2);
  });
});

describe('P1: Git HEAD + status/diff incremental sync fast path', () => {
  it('uses git-fast path across no-change, dirty edit, revert, commit, and falls back on .gitignore change', async () => {
    vi.stubEnv('CODEGRAPH_GIT_FAST_SYNC', '1');
    const dir = makeTempDir('cg-git-fast-');
    git(dir, 'init', '-q');
    fs.writeFileSync(path.join(dir, 'a.c'), 'int alpha(void) { return 1; }\n');
    fs.writeFileSync(path.join(dir, 'b.c'), 'int beta(void) { return 2; }\n');
    git(dir, 'add', 'a.c', 'b.c');
    git(dir, 'commit', '-q', '-m', 'initial');

    const facade = CodeGraph.initSync(dir);
    facade.close();
    await facade.whenIdle();
    const cg = openRawForTest(dir);
    try {
      await cg.indexAll();
      const queries = getQueries(cg);
      expect(queries.getMetadata(GIT_SYNC_EPOCH_KEY)).not.toBeNull();
      const initialEpoch = readGitSyncEpoch(queries)!;
      expect(initialEpoch.dirtyPaths).toEqual([]);

      // 1. Clean no-change sync uses git-fast mode
      const logs: string[] = [];
      const spy = vi.spyOn(console, 'log').mockImplementation((...args) => logs.push(args.join(' ')));
      const noOp = await cg.sync({ verbose: true });
      expect(noOp).toMatchObject({ filesAdded: 0, filesModified: 0, filesRemoved: 0, filesChecked: 2 });
      expect(logs.some(l => l.includes('scan-detail mode=git-fast'))).toBe(true);

      // 2. Dirty edit detected via git-fast
      logs.length = 0;
      fs.writeFileSync(path.join(dir, 'a.c'), 'int alpha(void) { return 10; }\nint alpha2(void) { return 20; }\n');
      const dirtyRes = await cg.sync({ verbose: true });
      expect(dirtyRes).toMatchObject({ filesModified: 1, filesAdded: 0, filesRemoved: 0 });
      expect(logs.some(l => l.includes('scan-detail mode=git-fast'))).toBe(true);
      expect(readGitSyncEpoch(queries)?.dirtyPaths).toContain('a.c');
      expect(cg.getNodesByName('alpha2').length).toBeGreaterThan(0);

      // 3. Reverting dirty edit back to HEAD (working tree becomes clean!) is still caught via epoch.dirtyPaths
      logs.length = 0;
      git(dir, 'checkout', '--', 'a.c');
      const revertRes = await cg.sync({ verbose: true });
      expect(revertRes).toMatchObject({ filesModified: 1, filesAdded: 0, filesRemoved: 0 });
      expect(logs.some(l => l.includes('scan-detail mode=git-fast'))).toBe(true);
      expect(readGitSyncEpoch(queries)?.dirtyPaths).toEqual([]);
      expect(cg.getNodesByName('alpha2').length).toBe(0);

      // 4. Committed changes (add c.c, delete b.c) detected via git diff oldHead newHead
      logs.length = 0;
      fs.writeFileSync(path.join(dir, 'c.c'), 'int gamma(void) { return 3; }\n');
      fs.unlinkSync(path.join(dir, 'b.c'));
      git(dir, 'add', '-A');
      git(dir, 'commit', '-q', '-m', 'add c remove b');
      const commitRes = await cg.sync({ verbose: true });
      expect(commitRes).toMatchObject({ filesAdded: 1, filesRemoved: 1, filesModified: 0 });
      expect(logs.some(l => l.includes('scan-detail mode=git-fast'))).toBe(true);
      expect(cg.getNodesByName('gamma').length).toBeGreaterThan(0);
      expect(cg.getNodesByName('beta').length).toBe(0);

      // 5. Modifying .gitignore triggers safe fallback to full scan
      logs.length = 0;
      fs.writeFileSync(path.join(dir, '.gitignore'), 'ignored.c\n');
      fs.writeFileSync(path.join(dir, 'ignored.c'), 'int ign(void) { return 0; }\n');
      const igRes = await cg.sync({ verbose: true });
      expect(igRes.filesAdded).toBe(0);
      expect(logs.some(l => l.includes('scan-detail mode=git '))).toBe(true);
      spy.mockRestore();
    } finally {
      cg.close();
      await cg.whenIdle();
    }
  });
});

describe('P2: persistent incremental macroScan cache', () => {
  it('reuses persisted macro cache across reopen and preserves exact parity on macro edits', async () => {
    vi.stubEnv('CODEGRAPH_MACRO_CACHE', '1');
    const dir = makeTempDir('cg-macro-cache-');
    fs.writeFileSync(path.join(dir, 'defs.h'), '#define API_EXPORT\n#define MAKE_FN(x) int fn_##x(void)\n');
    fs.writeFileSync(path.join(dir, 'main.c'), '#include "defs.h"\nAPI_EXPORT int main_fn(void) { return 1; }\n');

    const facade = CodeGraph.initSync(dir);
    facade.close();
    await facade.whenIdle();
    let cg = openRawForTest(dir);
    await cg.indexAll();
    const cacheFile = macroCacheFilePath(dir);
    expect(fs.existsSync(cacheFile)).toBe(true);
    cg.close();
    await cg.whenIdle();

    // Reopen fresh instance (simulating new CLI process with empty in-memory macro cache)
    cg = openRawForTest(dir);
    try {
      const logs: string[] = [];
      const spy = vi.spyOn(console, 'log').mockImplementation((...args) => logs.push(args.join(' ')));

      // 1. Edit main.c without changing any #define -> cache hit with changed=false
      fs.writeFileSync(path.join(dir, 'main.c'), '#include "defs.h"\nAPI_EXPORT int main_fn(void) { return 2; }\n');
      const res1 = await cg.sync({ verbose: true, adaptive: false });
      expect(res1.filesModified).toBe(1);
      expect(logs.some(l => l.includes('macro-detail mode=cache') && l.includes('changed=false'))).toBe(true);

      // 2. Edit defs.h to add a new macro -> cache hit with changed=true and exact parity vs full scan
      logs.length = 0;
      const queries = getQueries(cg);
      const priorTracked = queries.getAllFiles();
      fs.writeFileSync(
        path.join(dir, 'defs.h'),
        '#define API_EXPORT\n#define EXTRA_TAG\n#define MAKE_FN(x) int fn_##x(void)\n',
      );
      const cachedLoaded = await tryLoadIncrementalMacroCache(dir, priorTracked, ['defs.h'], []);
      expect(cachedLoaded).not.toBeNull();
      expect(cachedLoaded!.contributionChanged).toBe(true);
      const fullOracle = await buildMacroContext(dir, ['defs.h', 'main.c']);
      expect(macroContextFingerprint(cachedLoaded!.context)).toBe(macroContextFingerprint(fullOracle));

      const res2 = await cg.sync({ verbose: true, adaptive: false });
      expect(res2.filesModified).toBe(1);
      expect(logs.some(l => l.includes('macro-detail mode=cache') && l.includes('changed=true'))).toBe(true);

      // 3. Corrupt cache falls back cleanly without failing sync
      logs.length = 0;
      fs.writeFileSync(cacheFile, 'not-valid-gzip');
      fs.writeFileSync(path.join(dir, 'main.c'), '#include "defs.h"\nAPI_EXPORT int main_fn(void) { return 3; }\n');
      const res3 = await cg.sync({ verbose: true, adaptive: false });
      expect(res3.filesModified).toBe(1);
      expect(logs.some(l => l.includes('macro-detail mode=cache'))).toBe(false);
      spy.mockRestore();
    } finally {
      cg.close();
      await cg.whenIdle();
    }
  });
});

describe('Tail-1: sync-mode C++ point lookups & on-demand include BFS', () => {
  it('matches full-table C++ queries 1:1 and avoids all 6 full-table scans on a 1-file sync', async () => {
    const dir = makeTempDir('cg-tail1-');
    fs.writeFileSync(
      path.join(dir, 'leaf.h'),
      [
        '#pragma once',
        '#define PURE_VAL 42',
        '#define FN_MACRO(x) ((x) + 1)',
        'namespace alpha {',
        '  class Widget { public: int ping(); };',
        '  int leaf_helper(int v);',
        '}',
        'namespace shared_name { int s_fn(); }',
        'class shared_name_cls {};',
      ].join('\n') + '\n',
    );
    fs.writeFileSync(
      path.join(dir, 'mid.h'),
      '#pragma once\n#include "leaf.h"\nnamespace alpha { int mid_helper(int v); }\n',
    );
    fs.writeFileSync(
      path.join(dir, 'app.cc'),
      [
        '#include "mid.h"',
        'using namespace alpha;',
        'int app_entry() {',
        '  Widget w;',
        '  return leaf_helper(PURE_VAL) + mid_helper(FN_MACRO(1)) + w.ping();',
        '}',
      ].join('\n') + '\n',
    );

    const facade = CodeGraph.initSync(dir);
    facade.close();
    await facade.whenIdle();
    const cg = openRawForTest(dir);
    try {
      await cg.indexAll();
      const q = getQueries(cg);

      // 1. Exact parity between new indexed point lookups and full-table loaders.
      const fullFnMacros = q.getCppFunctionMacroNames();
      const fullPureMacros = q.getCppPureMacroNames();
      const fullClasses = q.getCppClassQualifiedNames();
      const fullNamespaces = q.getCppNamespaceQualifiedNames();
      const fullPureHeaderNs = q.getCppPureHeaderNamespaces();

      for (const name of ['FN_MACRO', 'PURE_VAL', 'leaf_helper', 'NO_SUCH']) {
        expect(q.hasCppFunctionMacroNameExact(name)).toBe(fullFnMacros.has(name));
        expect(q.isCppPureMacroNameExact(name)).toBe(fullPureMacros.has(name));
      }
      for (const qn of ['alpha::Widget', 'shared_name_cls', 'alpha', 'NO_SUCH']) {
        expect(q.hasCppClassQualifiedNameExact(qn)).toBe(fullClasses.has(qn));
        expect(q.hasCppNamespaceQualifiedNameExact(qn)).toBe(fullNamespaces.has(qn));
        expect(q.isCppHeaderNamespaceQualifiedExact(qn)).toBe(fullPureHeaderNs.headerQualifiedNames.has(qn));
      }
      for (const ns of ['alpha', 'shared_name', 'Widget', 'NO_SUCH']) {
        expect(q.isCppPureNamespaceNameExact(ns)).toBe(fullPureHeaderNs.names.has(ns));
      }

      // 2. Edit app.cc and spy on all 6 full-table C++ loaders during sync.
      const spies = [
        vi.spyOn(q, 'getCppIncludeEdges'),
        vi.spyOn(q, 'getCppClassQualifiedNames'),
        vi.spyOn(q, 'getCppNamespaceQualifiedNames'),
        vi.spyOn(q, 'getCppPureHeaderNamespaces'),
        vi.spyOn(q, 'getCppPureMacroNames'),
        vi.spyOn(q, 'getCppFunctionMacroNames'),
      ];
      fs.writeFileSync(
        path.join(dir, 'app.cc'),
        [
          '#include "mid.h"',
          'using namespace alpha;',
          'int app_entry() {',
          '  Widget w;',
          '  // minor comment edit',
          '  return leaf_helper(PURE_VAL) + mid_helper(FN_MACRO(2)) + w.ping();',
          '}',
        ].join('\n') + '\n',
      );
      const syncRes = await cg.sync({ adaptive: false });
      expect(syncRes.filesModified).toBe(1);
      for (const spy of spies) {
        expect(spy).not.toHaveBeenCalled();
        spy.mockRestore();
      }

      // 3. Transitive include resolution (app.cc -> mid.h -> leaf.h) still resolves calls.
      const appNode = cg.getNodesByName('app_entry')[0];
      expect(appNode).toBeDefined();
      const callees = cg.getCallees(appNode!.id).map((e) => e.node.name);
      expect(callees).toContain('leaf_helper');
      expect(callees).toContain('mid_helper');
    } finally {
      cg.close();
      await cg.whenIdle();
    }
  });
});

describe('Tail-2: C++ overload eligibility filter & 2-bit macro-kind monotonicity', () => {
  it('filters ineligible overload groups and gates failed-ref re-queueing on macro kind removal', async () => {
    const dir = makeTempDir('cg-tail2-');
    fs.writeFileSync(path.join(dir, 'dummy.cc'), 'int dummy() { return 0; }\n');

    const facade = CodeGraph.initSync(dir);
    facade.close();
    await facade.whenIdle();
    const cg = openRawForTest(dir);
    try {
      await cg.indexAll();
      const q = getQueries(cg);
      const db = (cg as unknown as { db: { getDb: () => { prepare: (s: string) => any } } }).db.getDb();

      // Unit checks on isCppOverloadGroupEligible
      expect(
        isCppOverloadGroupEligible([
          { name: 'Get', qualifiedName: 'Foo::Get', signature: 'static Foo* Get()', kind: 'method', isStatic: true },
          { name: 'Get', qualifiedName: 'Foo::Get', signature: 'static Foo* Get(int)', kind: 'method', isStatic: true },
        ]),
      ).toBe(false);
      expect(
        isCppOverloadGroupEligible([
          { name: 'Log', qualifiedName: 'Log', signature: 'void Log(const std::string& msg)', kind: 'function' },
          { name: 'Log', qualifiedName: 'Log', signature: 'void Log(const char* msg)', kind: 'function' },
        ]),
      ).toBe(false);
      expect(
        isCppOverloadGroupEligible([
          { name: 'run', qualifiedName: 'run', signature: 'int run(int)', kind: 'function' },
          { name: 'run', qualifiedName: 'run', signature: 'int run(double)', kind: 'function' },
        ]),
      ).toBe(true);
      expect(
        isCppOverloadGroupEligible([
          { name: 'cb', qualifiedName: 'cb', signature: 'int cb(int (*p)(int))', kind: 'function' },
          { name: 'cb', qualifiedName: 'cb', signature: 'int cb(int (C::*p)(int))', kind: 'function' },
        ]),
      ).toBe(true);

      // Seed:
      // 1) Ineligible macro-generated static Get() group returning Foo*
      // 2) Eligible scalar run(int) / run(double) group
      // 3) Existing blocking macro BLOCK_VAL + failed refs to both Get and run
      const baseNode = {
        filePath: 'api.h',
        startLine: 1,
        endLine: 1,
        startColumn: 0,
        endColumn: 20,
        language: 'cpp' as const,
        updatedAt: Date.now(),
      };
      q.insertNodes([
        { ...baseNode, id: 'macro_block', kind: 'macro', name: 'BLOCK_VAL', qualifiedName: 'BLOCK_VAL', signature: '#define BLOCK_VAL 1' },
        { ...baseNode, id: 'get_1', kind: 'method', name: 'Get', qualifiedName: 'Foo::Get', signature: 'static Foo* Get()', isStatic: true, startLine: 5, endLine: 5 },
        { ...baseNode, id: 'get_2', kind: 'method', name: 'Get', qualifiedName: 'Foo::Get', signature: 'static Foo* Get(int)', isStatic: true, startLine: 5, endLine: 5 },
        { ...baseNode, id: 'run_1', kind: 'function', name: 'run', qualifiedName: 'run', signature: 'int run(int)', startLine: 10, endLine: 10 },
        { ...baseNode, id: 'run_2', kind: 'function', name: 'run', qualifiedName: 'run', signature: 'int run(double)', startLine: 10, endLine: 10 },
        { ...baseNode, id: 'caller_fn', kind: 'function', name: 'caller', qualifiedName: 'caller', filePath: 'caller.cc', startLine: 1, endLine: 5 },
      ]);
      // Establish baseline (persists both evidence hash & 2-bit macro-kind snapshot)
      await q.invalidateCppMacroCalls({ baselineOnly: true });

      db.prepare(
        `INSERT INTO unresolved_refs (from_node_id, reference_name, reference_kind, line, col, file_path, language, status, name_tail)
         VALUES ('caller_fn', 'Get', 'calls', 2, 2, 'caller.cc', 'cpp', 'failed', 'Get'),
                ('caller_fn', 'run', 'calls', 3, 2, 'caller.cc', 'cpp', 'failed', 'run')`,
      ).run();

      // Monotone macro addition: adds a new macro without removing any existing macro kind bit.
      // Neither `Get` (ineligible) nor `run` (no macro bit removed) should flip from failed -> pending.
      q.insertNode({
        ...baseNode,
        id: 'macro_added',
        kind: 'macro',
        name: 'UNRELATED_FLAG',
        qualifiedName: 'UNRELATED_FLAG',
        signature: '#define UNRELATED_FLAG 99',
        startLine: 2,
        endLine: 2,
      });
      const filesOnAdd = await q.invalidateCppMacroCalls();
      expect(filesOnAdd).toEqual([]);
      const statusesAfterAdd = db
        .prepare(`SELECT reference_name, status FROM unresolved_refs WHERE from_node_id='caller_fn' ORDER BY reference_name`)
        .all() as Array<{ reference_name: string; status: string }>;
      expect(statusesAfterAdd).toEqual([
        { reference_name: 'Get', status: 'failed' },
        { reference_name: 'run', status: 'failed' },
      ]);

      // Macro removal: delete BLOCK_VAL -> bit 1 removed -> eligible `run` flips to pending,
      // while ineligible `Get` STILL stays failed!
      db.prepare(`DELETE FROM nodes WHERE id='macro_block'`).run();
      const filesOnRemove = await q.invalidateCppMacroCalls();
      expect(filesOnRemove).toEqual(['caller.cc']);
      const statusesAfterRemove = db
        .prepare(`SELECT reference_name, status FROM unresolved_refs WHERE from_node_id='caller_fn' ORDER BY reference_name`)
        .all() as Array<{ reference_name: string; status: string }>;
      expect(statusesAfterRemove).toEqual([
        { reference_name: 'Get', status: 'failed' },
        { reference_name: 'run', status: 'pending' },
      ]);
    } finally {
      cg.close();
      await cg.whenIdle();
    }
  });
});

describe('Tail-3: incremental name_segment_vocab pruning on small deletions', () => {
  it('prunes orphan segments without full rebuild while preserving shared symbol names', async () => {
    const dir = makeTempDir('cg-tail3-');
    fs.writeFileSync(
      path.join(dir, 'keep.cc'),
      'int SharedKeepWidget() { return 1; }\nint SurvivorOnlyThing() { return 2; }\n',
    );
    fs.writeFileSync(
      path.join(dir, 'drop.cc'),
      'int SharedKeepWidget() { return 3; }\nint UniqueDeletedWidget() { return 4; }\n',
    );

    const facade = CodeGraph.initSync(dir);
    facade.close();
    await facade.whenIdle();
    const cg = openRawForTest(dir);
    try {
      await cg.indexAll();
      const q = getQueries(cg);
      const db = (cg as unknown as { db: { getDb: () => { prepare: (s: string) => any } } }).db.getDb();

      const hasVocabName = (name: string): boolean =>
        db.prepare('SELECT 1 FROM main.name_segment_vocab WHERE name = ? LIMIT 1').get(name) !== undefined;
      expect(hasVocabName('UniqueDeletedWidget')).toBe(true);
      expect(hasVocabName('SharedKeepWidget')).toBe(true);

      // Simulate a large repo (>= 20,000 nodes) so small deletions take the incremental vocab path.
      const hasAtLeastSpy = vi.spyOn(q, 'hasAtLeastNodes').mockReturnValue(true);
      const fullRebuildSpy = vi.spyOn(q, 'rebuildNameSegmentVocab');
      const pruneSpy = vi.spyOn(q, 'pruneOrphanNameSegments');

      fs.unlinkSync(path.join(dir, 'drop.cc'));
      const res = await cg.sync({ adaptive: false });
      expect(res.filesRemoved).toBe(1);
      expect(fullRebuildSpy).not.toHaveBeenCalled();
      expect(pruneSpy).toHaveBeenCalledTimes(1);

      // UniqueDeletedWidget must be gone from vocab; SharedKeepWidget and SurvivorOnlyThing must remain.
      expect(hasVocabName('UniqueDeletedWidget')).toBe(false);
      expect(hasVocabName('SharedKeepWidget')).toBe(true);
      expect(hasVocabName('SurvivorOnlyThing')).toBe(true);

      hasAtLeastSpy.mockRestore();
      fullRebuildSpy.mockRestore();
      pruneSpy.mockRestore();
    } finally {
      cg.close();
      await cg.whenIdle();
    }
  });
});

describe('R1 + R4 + R6: git-fast inventory reuse, type_alias point lookup, and small-batch in-process parse', () => {
  it('R1: portable sync reuses prepared git-fast inventory instead of running git-fast twice', async () => {
    vi.stubEnv('CODEGRAPH_GIT_FAST_SYNC', '1');
    const dir = makeTempDir('cg-r1-reuse-');
    git(dir, 'init', '-q');
    git(dir, 'config', 'user.email', 'test@example.com');
    git(dir, 'config', 'user.name', 'Test');
    fs.writeFileSync(path.join(dir, 'a.cc'), 'int alpha() { return 1; }\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'init');

    const cg = CodeGraph.initSync(dir);
    try {
      await cg.indexAll();
      // Edit a.cc so prepareSmallSync cannot finish read-only and hands off to writer.syncInternal
      fs.writeFileSync(path.join(dir, 'a.cc'), 'int alpha() { return 2; }\n');
      const logs: string[] = [];
      const spy = vi.spyOn(console, 'log').mockImplementation((...args) => logs.push(args.join(' ')));
      const res = await cg.sync({ displayOnlyProgress: true, verbose: true });
      spy.mockRestore();

      expect(res.filesModified).toBe(1);
      // scan-detail must be emitted once (reused from prepareSmallSync, NOT rescanned in orchestrator.sync)
      const scanLines = logs.filter((l) => l.includes('[sync] scan-detail '));
      expect(scanLines.length).toBe(1);
      expect(scanLines[0]).toContain('mode=git-fast');
      expect(logs.some((l) => l.includes('[sync] reconcile-detail scope=git-fast'))).toBe(true);
    } finally {
      cg.close();
      await cg.whenIdle();
    }
  });

  it('R4 + R6: uses indexed type_alias lookup, seeds knownFiles, and parses tiny edits in-process unless CODEGRAPH_PARSE_WORKERS is set', async () => {
    const dir = makeTempDir('cg-r4-r6-');
    fs.writeFileSync(
      path.join(dir, 'types.h'),
      [
        '#pragma once',
        'struct RealTarget { int ping(); };',
        'using TargetAlias = RealTarget;',
        'typedef RealTarget LegacyAlias;',
      ].join('\n') + '\n',
    );
    fs.writeFileSync(
      path.join(dir, 'caller.cc'),
      [
        '#include "types.h"',
        'int call_via_alias(TargetAlias* t) { return t->ping(); }',
      ].join('\n') + '\n',
    );
    fs.writeFileSync(path.join(dir, 'other.ts'), 'export type TsOnlyAlias = number;\n');

    const facade = CodeGraph.initSync(dir);
    facade.close();
    await facade.whenIdle();
    const cg = openRawForTest(dir);
    try {
      await cg.indexAll();
      const q = getQueries(cg);

      // R4 parity check: exact point lookup matches distinct set 1:1 and ignores TS-only aliases
      const allCppAliases = q.getCppTypeAliasNames();
      for (const name of ['TargetAlias', 'LegacyAlias', 'RealTarget', 'TsOnlyAlias', 'NO_SUCH']) {
        expect(q.hasCppTypeAliasNameExact(name)).toBe(allCppAliases.has(name));
      }
      expect(q.hasCppTypeAliasNameExact('TargetAlias')).toBe(true);
      expect(q.hasCppTypeAliasNameExact('TsOnlyAlias')).toBe(false);

      // R4 + R6 during a small 1-file edit without CODEGRAPH_PARSE_WORKERS
      vi.stubEnv('CODEGRAPH_PARSE_WORKERS', '');
      const iterKindSpy = vi.spyOn(q, 'iterateNodesByKind');
      const fullAliasSpy = vi.spyOn(q, 'getCppTypeAliasNames');
      const allFilePathsSpy = vi.spyOn(q, 'getAllFilePaths');
      const logs: string[] = [];
      const logSpy = vi.spyOn(console, 'log').mockImplementation((...args) => logs.push(args.join(' ')));

      fs.writeFileSync(
        path.join(dir, 'caller.cc'),
        [
          '#include "types.h"',
          '// edit 1',
          'int call_via_alias(TargetAlias* t) { return t->ping(); }',
        ].join('\n') + '\n',
      );
      const res1 = await cg.sync({ verbose: true, adaptive: false });
      expect(res1.filesModified).toBe(1);
      expect(iterKindSpy).not.toHaveBeenCalledWith('type_alias');
      expect(fullAliasSpy).not.toHaveBeenCalled();
      expect(allFilePathsSpy).not.toHaveBeenCalled();
      expect(logs.some((l) => l.includes('parse in-process small-batch files=1'))).toBe(true);
      expect(logs.some((l) => l.includes('parse worker pool='))).toBe(false);

      // Callee through C++ type alias still resolves accurately!
      const callerNode = cg.getNodesByName('call_via_alias')[0];
      expect(callerNode).toBeDefined();
      expect(cg.getCallees(callerNode!.id).map((e) => e.node.name)).toContain('ping');

      // Explicit CODEGRAPH_PARSE_WORKERS=1 bypasses the small-batch in-process shortcut
      // (uses worker pool when compiled parse-worker.js exists, or falls back otherwise).
      logs.length = 0;
      vi.stubEnv('CODEGRAPH_PARSE_WORKERS', '1');
      fs.writeFileSync(
        path.join(dir, 'caller.cc'),
        [
          '#include "types.h"',
          '// edit 2',
          'int call_via_alias(TargetAlias* t) { return t->ping(); }',
        ].join('\n') + '\n',
      );
      const res2 = await cg.sync({ verbose: true, adaptive: false });
      expect(res2.filesModified).toBe(1);
      expect(logs.some((l) => l.includes('parse in-process small-batch'))).toBe(false);
      expect(
        logs.some((l) => l.includes('parse worker pool=1') || l.includes('parse worker unavailable')),
      ).toBe(true);

      logSpy.mockRestore();
      iterKindSpy.mockRestore();
      fullAliasSpy.mockRestore();
      allFilePathsSpy.mockRestore();
    } finally {
      cg.close();
      await cg.whenIdle();
    }
  });
});

describe('git-fast & .codegraphignore regression fixes', () => {
  it('Fix 1: keeps git-fast with >5000 deleted tracked files plus a small untracked dir, and catches git checkout restore', async () => {
    vi.stubEnv('CODEGRAPH_GIT_FAST_SYNC', '1');
    const dir = makeTempDir('cg-many-del-untracked-');
    git(dir, 'init', '-q');
    git(dir, 'config', 'user.email', 'test@example.com');
    git(dir, 'config', 'user.name', 'Test');

    // Commit 5,020 tiny non-source files plus 2 C files so indexAll stays fast
    const bulkDir = path.join(dir, 'aa_deleted');
    fs.mkdirSync(bulkDir, { recursive: true });
    for (let i = 0; i < 5020; i++) {
      fs.writeFileSync(path.join(bulkDir, `f_${String(i).padStart(4, '0')}.txt`), 'x');
    }
    fs.writeFileSync(path.join(dir, 'a.c'), 'int alpha_fn(void) { return 1; }\n');
    fs.writeFileSync(path.join(dir, 'b.c'), 'int beta_fn(void) { return 2; }\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'init bulk');

    // Delete all 5,020 tracked .txt files (' D') and create a 1-file untracked dir
    // sorting AFTER 'aa_deleted/*' in `git status --porcelain`.
    fs.rmSync(bulkDir, { recursive: true, force: true });
    fs.mkdirSync(path.join(dir, 'zz_5g'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'zz_5g', 'one.c'), 'int fiveg_fn(void) { return 5; }\n');

    const cg = CodeGraph.initSync(dir);
    try {
      await cg.indexAll();

      // 1. Clean unchanged sync MUST hit git-fast (not fall back to scan=git)
      const logs: string[] = [];
      const spy = vi.spyOn(console, 'log').mockImplementation((...args) => logs.push(args.join(' ')));
      const s0 = await cg.sync({ displayOnlyProgress: true, verbose: true });
      expect(s0).toMatchObject({ filesAdded: 0, filesModified: 0, filesRemoved: 0 });
      expect(logs.some((l) => l.includes('scan-detail mode=git-fast'))).toBe(true);
      expect(cg.getNodesByName('fiveg_fn').length).toBeGreaterThan(0);

      // 2. Delete tracked b.c (' D'), sync via git-fast -> removed; then restore via
      // `git checkout -- b.c` (disappears from git status) -> MUST be re-added via git-fast!
      logs.length = 0;
      fs.unlinkSync(path.join(dir, 'b.c'));
      const sDel = await cg.sync({ displayOnlyProgress: true, verbose: true });
      expect(sDel.filesRemoved).toBe(1);
      expect(logs.some((l) => l.includes('scan-detail mode=git-fast'))).toBe(true);
      expect(cg.getNodesByName('beta_fn').length).toBe(0);

      logs.length = 0;
      git(dir, 'checkout', '--', 'b.c');
      const sRestore = await cg.sync({ displayOnlyProgress: true, verbose: true });
      expect(sRestore.filesAdded).toBe(1);
      expect(logs.some((l) => l.includes('scan-detail mode=git-fast'))).toBe(true);
      expect(cg.getNodesByName('beta_fn').length).toBeGreaterThan(0);
      spy.mockRestore();
    } finally {
      cg.close();
      await cg.whenIdle();
    }
  }, 30_000);

  it('Fix 2: keeps git-fast with untracked/dirty root control files while falling back on nested .gitignore', async () => {
    vi.stubEnv('CODEGRAPH_GIT_FAST_SYNC', '1');
    const dir = makeTempDir('cg-untracked-ctrl-');
    git(dir, 'init', '-q');
    git(dir, 'config', 'user.email', 'test@example.com');
    git(dir, 'config', 'user.name', 'Test');
    fs.mkdirSync(path.join(dir, 'tools'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.gitignore'), '*.log\n');
    fs.writeFileSync(path.join(dir, 'a.c'), 'int alpha(void) { return 1; }\n');
    fs.writeFileSync(path.join(dir, 'tools', 't.c'), 'int tool_fn(void) { return 2; }\n');
    fs.writeFileSync(path.join(dir, 'sub', 's.c'), 'int sub_fn(void) { return 3; }\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'init');

    const cg = CodeGraph.initSync(dir);
    try {
      await cg.indexAll();

      // Add untracked .codegraphignore + dirty .gitignore + untracked .cac/.codegraphrc.json
      fs.writeFileSync(path.join(dir, '.codegraphignore'), 'tools/\n');
      fs.writeFileSync(path.join(dir, '.gitignore'), '*.log\n*.tmp\n');
      fs.mkdirSync(path.join(dir, '.cac'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, '.cac', '.codegraphrc.json'),
        JSON.stringify({ sync: { adaptive: { enabled: true } } }),
      );

      const logs: string[] = [];
      const spy = vi.spyOn(console, 'log').mockImplementation((...args) => logs.push(args.join(' ')));

      // Transition sync falls back once (ignoreFingerprint changed) and removes tools/t.c
      const s1 = await cg.sync({ displayOnlyProgress: true, verbose: true });
      expect(s1.filesRemoved).toBe(1);
      expect(logs.some((l) => l.includes('scan-detail mode=git '))).toBe(true);
      expect(cg.getNodesByName('tool_fn').length).toBe(0);

      // Next unchanged sync MUST hit git-fast despite ?? .codegraphignore, M .gitignore, ?? .cac/
      logs.length = 0;
      const s2 = await cg.sync({ displayOnlyProgress: true, verbose: true });
      expect(s2).toMatchObject({ filesAdded: 0, filesModified: 0, filesRemoved: 0 });
      expect(logs.some((l) => l.includes('scan-detail mode=git-fast'))).toBe(true);

      // Editing a.c ALSO hits git-fast
      logs.length = 0;
      fs.writeFileSync(path.join(dir, 'a.c'), 'int alpha(void) { return 42; }\n');
      const s3 = await cg.sync({ displayOnlyProgress: true, verbose: true });
      expect(s3.filesModified).toBe(1);
      expect(logs.some((l) => l.includes('scan-detail mode=git-fast'))).toBe(true);

      // Nested sub/.gitignore is NOT root-fingerprinted -> must still fall back conservatively
      logs.length = 0;
      fs.writeFileSync(path.join(dir, 'sub', '.gitignore'), 'ignored_nested.c\n');
      await cg.sync({ displayOnlyProgress: true, verbose: true });
      expect(logs.some((l) => l.includes('scan-detail mode=git '))).toBe(true);
      spy.mockRestore();
    } finally {
      cg.close();
      await cg.whenIdle();
    }
  });

  it('Fix 3: auto-seeds missing sync:git-epoch-v1 on an unchanged portable sync so the next sync uses git-fast', async () => {
    vi.stubEnv('CODEGRAPH_GIT_FAST_SYNC', '1');
    const dir = makeTempDir('cg-epoch-seed-');
    git(dir, 'init', '-q');
    git(dir, 'config', 'user.email', 'test@example.com');
    git(dir, 'config', 'user.name', 'Test');
    fs.writeFileSync(path.join(dir, 'a.c'), 'int alpha(void) { return 1; }\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'init');

    let cg = CodeGraph.initSync(dir);
    await cg.indexAll();
    await cg.resolveReferences();
    // Run one sync first so read-only prerequisites (macro evidence + completion proof) are clean
    await cg.sync({ displayOnlyProgress: true });
    cg.close();
    await cg.whenIdle();

    // Simulate a legacy DB missing sync:git-epoch-v1
    const raw = openRawForTest(dir);
    clearGitSyncEpoch(getQueries(raw));
    expect(readGitSyncEpoch(getQueries(raw))).toBeNull();
    raw.close();
    await raw.whenIdle();

    cg = CodeGraph.openSync(dir);
    try {
      const logs: string[] = [];
      const spy = vi.spyOn(console, 'log').mockImplementation((...args) => logs.push(args.join(' ')));

      // 1st unchanged sync: full scan + seeds epoch in place (no re-init required)
      const s1 = await cg.sync({ displayOnlyProgress: true, verbose: true });
      expect(s1).toMatchObject({ filesAdded: 0, filesModified: 0, filesRemoved: 0 });
      expect(logs.some((l) => l.includes('scan-detail mode=git '))).toBe(true);
      expect(logs.some((l) => l.includes('tail-detail mode=epoch-seed'))).toBe(true);

      // 2nd unchanged sync: immediately hits git-fast + pure read-only!
      logs.length = 0;
      const s2 = await cg.sync({ displayOnlyProgress: true, verbose: true });
      expect(s2).toMatchObject({ filesAdded: 0, filesModified: 0, filesRemoved: 0 });
      expect(logs.some((l) => l.includes('scan-detail mode=git-fast'))).toBe(true);
      expect(logs.some((l) => l.includes('tail-detail mode=read-only'))).toBe(true);
      spy.mockRestore();
    } finally {
      cg.close();
      await cg.whenIdle();
    }
  });

  it('Fix 4: non-whitelist anchored negation in .codegraphignore does not wipe sibling directories', () => {
    const dir = makeTempDir('cg-neg-non-whitelist-');
    fs.writeFileSync(path.join(dir, '.gitignore'), 'build/\n*.gen.cc\n');

    // A: Non-whitelist multi-level negation under non-ignored /src/
    fs.writeFileSync(path.join(dir, '.codegraphignore'), '!/src/objit/probe.gen.cc\n');
    const igA = buildDefaultIgnore(dir);
    expect(igA.ignores('src/observer/main.cc')).toBe(false);
    expect(igA.ignores('src/objit/other.cc')).toBe(false);
    expect(igA.ignores('src/objit/probe.gen.cc')).toBe(false);
    expect(igA.ignores('src/objit/other.gen.cc')).toBe(true);

    // B: Re-including a nested subtree inside gitignored build/ keeps build siblings ignored & /src/ intact
    fs.writeFileSync(path.join(dir, '.codegraphignore'), '!/build/gen/api/\n');
    const igB = buildDefaultIgnore(dir);
    expect(igB.ignores('src/observer/main.cc')).toBe(false);
    expect(igB.ignores('build/junk/a.cc')).toBe(true);
    expect(igB.ignores('build/gen/other.cc')).toBe(true);
    expect(igB.ignores('build/gen/api/keep.cc')).toBe(false);

    // C: Classic whitelist mode (/* + !/src/objit/) still works identically
    fs.writeFileSync(path.join(dir, '.codegraphignore'), '/*\n!/src/objit/\n');
    const igC = buildDefaultIgnore(dir);
    expect(igC.ignores('src/observer/main.cc')).toBe(true);
    expect(igC.ignores('src/objit/other.cc')).toBe(false);
  });
});
