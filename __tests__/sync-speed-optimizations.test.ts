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
import {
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
