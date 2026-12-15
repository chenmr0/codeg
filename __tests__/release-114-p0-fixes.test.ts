import { afterEach, describe, expect, it, vi } from 'vitest';
import * as childProcess from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { getCodeGraphDir } from '../src/directory';
import { EXTRACTION_VERSION } from '../src/extraction/extraction-version';
import { readGitSyncEpoch } from '../src/extraction/git-fast-sync';
import { loadTimeoutSkipMap, recordTimeoutSkip } from '../src/extraction/timeout-skip';
import { expandQueryWithGlossary, extractFuzzyEnStems, loadRepoGlossary } from '../src/glossary/matcher';
import { generateRepoGlossary } from '../src/glossary/generator';
import { parseGlossaryYaml, serializeGlossaryYaml } from '../src/glossary/yaml-format';
import { resolveCliBinary } from '../src/glossary/llm-provider';
import { validateRebuiltDatabase } from '../src/sync/rebuild-controller';
import { CATCHUP } from '../src/sync/portable/metadata';
import { PortableCoordinator } from '../src/sync/portable/protocol';
import { MCPEngine } from '../src/mcp/engine';
import type { QueryBuilder } from '../src/db/queries';
import type { SqliteDatabase } from '../src/db/sqlite-adapter';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return childProcess.execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function openRawForTest(dir: string): CodeGraph {
  return CodeGraph.openPortableRaw(dir, new PortableCoordinator(getCodeGraphDir(dir)).active, false);
}

function getQueries(cg: CodeGraph): QueryBuilder {
  return (cg as unknown as { queries: QueryBuilder }).queries;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore transient Windows handle release
    }
  }
});

describe('1.1.4 P0 release audit regression fixes', () => {
  it('Item 2: extractFuzzyEnStems handles Object.prototype keys (constructors/prototype/toString) and yaml-format filters dangerous extraFields', () => {
    const stems = extractFuzzyEnStems(
      'class constructors prototype toString valueOf hasOwnProperty',
      false,
      true,
    );
    expect(stems.has('en:constructor')).toBe(true);
    expect(stems.has('en:prototype')).toBe(true);
    expect(stems.has('en:tostr')).toBe(true);

    const [parsed] = parseGlossaryYaml(
      [
        'contexts:',
        '  - name: Root',
        '    scope: root',
        '    domainVisionStatement: test',
        '    constructor: bad_ctx',
        '    prototype: bad_proto',
        '    safeField: ok_ctx',
        '    terms:',
        '      - name: Foo',
        '        definition: test term',
        '        constructor: bad_term',
        '        prototype: bad_term_proto',
        '        customTag: ok_term',
      ].join('\n'),
      'test.glossary.yml',
    );
    expect(parsed!.extraFields?.safeField).toBe('ok_ctx');
    expect(parsed!.extraFields && Object.hasOwn(parsed!.extraFields, 'constructor')).toBe(false);
    expect(parsed!.extraFields && Object.hasOwn(parsed!.extraFields, 'prototype')).toBe(false);
    expect(parsed!.terms[0]!.extraFields?.customTag).toBe('ok_term');
    expect(parsed!.terms[0]!.extraFields && Object.hasOwn(parsed!.terms[0]!.extraFields, 'constructor')).toBe(false);

    const yamlOut = serializeGlossaryYaml(parsed!);
    expect(yamlOut).toContain('safeField: ok_ctx');
    expect(yamlOut).toContain('customTag: ok_term');
    expect(yamlOut).not.toContain('bad_ctx');
    expect(yamlOut).not.toContain('bad_term');
  });

  it('Item 4: validateRebuiltDatabase accepts skipped_gperf_table warnings while rejecting error diagnostics', async () => {
    const dir = makeTempDir('cg-validate-gperf-');
    const cg = CodeGraph.initSync(dir);
    try {
      await cg.indexAll();
    } finally {
      cg.close();
      await cg.whenIdle();
    }

    const raw = openRawForTest(dir);
    try {
      const db = (raw as unknown as { db: { getDb: () => SqliteDatabase } }).db.getDb();
      const q = getQueries(raw);
      const candidateId = 'cand-gperf-test';
      const now = Date.now();
      const sha = crypto.createHash('sha256').update('gperf').digest('hex');
      q.setMetadata(CATCHUP, candidateId);
      q.setMetadata('index_completeness', 'complete');
      db.prepare(
        `INSERT OR REPLACE INTO files (path, content_hash, language, size, modified_at, indexed_at, node_count, errors)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        'gen/table_gperf.c',
        sha,
        'c',
        128 * 1024,
        now,
        now,
        1,
        JSON.stringify([{ severity: 'warning', code: 'skipped_gperf_table', message: 'skipped large gperf table' }]),
      );

      expect(validateRebuiltDatabase(db, candidateId, true)).toBe(true);

      // Error diagnostics must still be rejected
      db.prepare('UPDATE files SET errors = ? WHERE path = ?').run(
        JSON.stringify([{ severity: 'error', code: 'skipped_gperf_table', message: 'not a warning' }]),
        'gen/table_gperf.c',
      );
      expect(validateRebuiltDatabase(db, candidateId, true)).toBe(false);
    } finally {
      raw.close();
      await raw.whenIdle();
    }
  });

  it('Item 5: EXTRACTION_VERSION >= 51 marks v50 indexes stale and MCPEngine skips stale catch-up when watch is false', async () => {
    expect(EXTRACTION_VERSION).toBeGreaterThanOrEqual(51);

    const dir = makeTempDir('cg-ev51-');
    fs.writeFileSync(path.join(dir, 'a.c'), 'int alpha(void) { return 1; }\n');
    const cg = CodeGraph.initSync(dir);
    await cg.indexAll();
    cg.close();
    await cg.whenIdle();

    // Downgrade persisted extraction version to 50 (1.1.3)
    const raw = openRawForTest(dir);
    getQueries(raw).setMetadata('indexed_with_extraction_version', '50');
    expect(raw.isIndexStale()).toBe(true);
    const syncSpy = vi.spyOn(raw, 'sync');

    // MCPEngine with watch: false (--no-watch) must skip automatic catch-up rebuild on stale v50 DB
    const engine = new MCPEngine({ watch: false, catchUp: true });
    (engine as unknown as { cg: CodeGraph; projectPath: string }).cg = raw;
    (engine as unknown as { cg: CodeGraph; projectPath: string }).projectPath = dir;
    (engine as unknown as { catchUpSync: () => void }).catchUpSync();
    expect(syncSpy).not.toHaveBeenCalled();

    raw.close();
    await raw.whenIdle();
  });

  it('Item 6a: scoped watcher modify/delete and indexFiles clear git-epoch so git checkout restore is never missed', async () => {
    vi.stubEnv('CODEGRAPH_GIT_FAST_SYNC', '1');
    const dir = makeTempDir('cg-item6a-');
    git(dir, 'init', '-q');
    git(dir, 'config', 'user.email', 'test@example.com');
    git(dir, 'config', 'user.name', 'Test');
    fs.writeFileSync(path.join(dir, 'a.c'), 'int v1_fn(void) { return 1; }\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'init');

    const cg = CodeGraph.initSync(dir);
    try {
      await cg.indexAll();
      // Edit a.c to V2 and run a SCOPED watcher sync (filesModified = 1, filesAdded = 0)
      fs.writeFileSync(path.join(dir, 'a.c'), 'int v2_fn(void) { return 2; }\n');
      const scopedRes = await cg.sync({ paths: ['a.c'], displayOnlyProgress: true });
      expect(scopedRes.filesModified).toBe(1);
      expect(cg.getNodesByName('v2_fn').length).toBeGreaterThan(0);

      // Revert a.c back to V1 via `git checkout -- a.c` (working tree clean, HEAD unchanged!)
      git(dir, 'checkout', '--', 'a.c');
      const fullRes = await cg.sync({ displayOnlyProgress: true });
      expect(fullRes.filesModified).toBe(1);
      expect(cg.getNodesByName('v1_fn').length).toBeGreaterThan(0);
      expect(cg.getNodesByName('v2_fn').length).toBe(0);

      // indexFiles() must also clear git-epoch
      fs.writeFileSync(path.join(dir, 'a.c'), 'int v3_fn(void) { return 3; }\n');
      await cg.indexFiles(['a.c']);
      git(dir, 'checkout', '--', 'a.c');
      const afterIndexFiles = await cg.sync({ displayOnlyProgress: true });
      expect(afterIndexFiles.filesModified).toBe(1);
      expect(cg.getNodesByName('v1_fn').length).toBeGreaterThan(0);
      expect(cg.getNodesByName('v3_fn').length).toBe(0);
    } finally {
      cg.close();
      await cg.whenIdle();
    }
  });

  it.skipIf(process.platform !== 'win32' && process.platform !== 'darwin')(
    'Item 6c: case-only git mv on Windows/macOS does not leave duplicate files or symbols via git-fast',
    async () => {
      vi.stubEnv('CODEGRAPH_GIT_FAST_SYNC', '1');
      const dir = makeTempDir('cg-item6c-case-');
      git(dir, 'init', '-q');
      git(dir, 'config', 'user.email', 'test@example.com');
      git(dir, 'config', 'user.name', 'Test');
      fs.writeFileSync(path.join(dir, 'Foo.c'), 'int case_probe_fn(void) { return 1; }\n');
      git(dir, 'add', 'Foo.c');
      git(dir, 'commit', '-q', '-m', 'init');

      const cg = CodeGraph.initSync(dir);
      try {
        await cg.indexAll();
        git(dir, 'mv', 'Foo.c', 'foo.c');
        git(dir, 'commit', '-q', '-m', 'rename case');

        const res = await cg.sync({ displayOnlyProgress: true });
        expect(res.filesAdded).toBe(1);
        expect(res.filesRemoved).toBe(1);
        const nodes = cg.getNodesByName('case_probe_fn');
        expect(nodes.length).toBe(1);
        expect(nodes[0]!.filePath).toBe('foo.c');
      } finally {
        cg.close();
        await cg.whenIdle();
      }
    },
  );

  it('Item 7: tracked files ignore stale timeout-skip and clear sync_file_failed when reverted to indexed V1 hash', async () => {
    const dir = makeTempDir('cg-item7-');
    const fileV1 = 'int stable_v1(void) { return 1; }\n';
    const fileV2 = 'int updated_v2(void) { return 2; }\n';
    fs.writeFileSync(path.join(dir, 'a.c'), fileV1);

    const facade = CodeGraph.initSync(dir);
    await facade.indexAll();
    await facade.resolveReferences();
    facade.close();
    await facade.whenIdle();

    const cg = openRawForTest(dir);
    try {
      const q = getQueries(cg);
      // Simulate stale timeout-skip + sync_file_failed left on an already-tracked file
      const stV1 = fs.statSync(path.join(dir, 'a.c'));
      recordTimeoutSkip(q, 'a.c', stV1, fileV1, 'Parse timed out after 1000ms');
      q.applyMetadataChanges({
        index_sync_failure_baseline: 'complete',
        index_completeness: 'incomplete',
        index_diagnostics: JSON.stringify([
          { code: 'sync_file_failed', severity: 'error', filePath: 'a.c', message: 'Parse timed out after 1000ms' },
        ]),
      });

      // 1. Reverting/keeping disk at V1 clears stale sync_file_failed and timeout-skip cleanly
      const syncSame = await cg.sync({ adaptive: false });
      expect(syncSame.complete).toBe(true);
      expect(cg.getIndexCompleteness().status).toBe('complete');
      expect(loadTimeoutSkipMap(q).has('a.c')).toBe(false);

      // 2. Even if a timeout-skip somehow exists for a tracked file modified to V2, sync MUST still re-index V2
      fs.writeFileSync(path.join(dir, 'a.c'), fileV2);
      const stV2 = fs.statSync(path.join(dir, 'a.c'));
      recordTimeoutSkip(q, 'a.c', stV2, fileV2, 'Parse timed out after 1000ms');
      const syncV2 = await cg.sync({ adaptive: false });
      expect(syncV2.filesModified).toBe(1);
      expect(cg.getNodesByName('updated_v2').length).toBeGreaterThan(0);
      expect(loadTimeoutSkipMap(q).has('a.c')).toBe(false);
    } finally {
      cg.close();
      await cg.whenIdle();
    }
  });

  it.skipIf(process.platform !== 'win32')(
    'Item 8: resolveCliBinary on Windows strips PATH quotes, avoids .exe.exe, ignores dirs, and skips extensionless shims',
    () => {
      const dir = makeTempDir('cg-item8-win-');
      // Simulate npm global shim dir: extensionless `claude` bash script + `claude.cmd`
      fs.writeFileSync(path.join(dir, 'claude'), '#!/bin/sh\necho sh\n');
      fs.writeFileSync(path.join(dir, 'claude.cmd'), '@echo off\r\necho cmd\r\n');
      // Simulate a directory colliding with a binary name and a valid `.exe` binary
      fs.mkdirSync(path.join(dir, 'fakebin.exe'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'codeagentcli.exe'), 'MZ');

      // Explicit extensionless path must resolve to `.cmd`, never the `#!/bin/sh` shim
      const explicit = resolveCliBinary(path.join(dir, 'claude'));
      expect(explicit).not.toBeNull();
      expect(explicit!.resolvedPath.toLowerCase()).toBe(path.join(dir, 'claude.cmd').toLowerCase());
      expect(explicit!.isWindowsBatch).toBe(true);

      // Quoted PATH entry + `--llm-bin codeagentcli.exe` must match without `.exe.exe`
      vi.stubEnv('PATH', `"${dir}"`);
      const withExt = resolveCliBinary('codeagentcli.exe');
      expect(withExt).not.toBeNull();
      expect(withExt!.resolvedPath.toLowerCase()).toBe(path.join(dir, 'codeagentcli.exe').toLowerCase());

      // Directory named `fakebin.exe` must NOT match as a file
      expect(resolveCliBinary('fakebin.exe')).toBeNull();

      // Name lookup on quoted PATH skips extensionless `claude` shim and picks `claude.cmd`
      const byName = resolveCliBinary('claude');
      expect(byName).not.toBeNull();
      expect(byName!.resolvedPath.toLowerCase()).toBe(path.join(dir, 'claude.cmd').toLowerCase());
    },
  );

  it('P0-2: retains sync:git-epoch-v1 and git-fast across syncs even when historical timeout-skip keeps completeness incomplete', async () => {
    vi.stubEnv('CODEGRAPH_GIT_FAST_SYNC', '1');
    const dir = makeTempDir('cg-p02-incomplete-epoch-');
    git(dir, 'init', '-q');
    git(dir, 'config', 'user.email', 'test@example.com');
    git(dir, 'config', 'user.name', 'Test');
    fs.writeFileSync(path.join(dir, 'a.c'), 'int alpha(void) { return 1; }\n');
    fs.writeFileSync(path.join(dir, 'bad_timeout.c'), 'int huge_bad(void) { return 0; }\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'init');

    const facade = CodeGraph.initSync(dir);
    await facade.indexAll();
    await facade.resolveReferences();
    facade.close();
    await facade.whenIdle();

    const raw = openRawForTest(dir);
    try {
      const q = getQueries(raw);
      // Simulate historical timeout-skip left from indexAll on an untracked-in-DB file
      q.deleteFile('bad_timeout.c');
      const stBad = fs.statSync(path.join(dir, 'bad_timeout.c'));
      recordTimeoutSkip(q, 'bad_timeout.c', stBad, 'int huge_bad(void) { return 0; }\n', 'Parse timed out after 30000ms');
      q.applyMetadataChanges({
        index_completeness: 'incomplete',
        index_diagnostics: JSON.stringify([
          { code: 'parse_error', severity: 'error', filePath: 'bad_timeout.c', message: 'Parse timed out after 30000ms' },
        ]),
      });
      expect(readGitSyncEpoch(q)).not.toBeNull();

      // 1st sync (edit a.c): succeeds cleanly for a.c; historical completeness stays incomplete,
      // but sync:git-epoch-v1 MUST be preserved (not cleared!).
      const logs: string[] = [];
      const spy = vi.spyOn(console, 'log').mockImplementation((...args) => logs.push(args.join(' ')));
      fs.writeFileSync(path.join(dir, 'a.c'), 'int alpha(void) { return 2; }\n');
      const s1 = await raw.sync({ verbose: true, adaptive: false });
      expect(s1.filesModified).toBe(1);
      expect(logs.some((l) => l.includes('scan-detail mode=git-fast'))).toBe(true);
      expect(readGitSyncEpoch(q)).not.toBeNull();

      // 2nd sync (edit a.c again): MUST still hit git-fast!
      logs.length = 0;
      fs.writeFileSync(path.join(dir, 'a.c'), 'int alpha(void) { return 3; }\n');
      const s2 = await raw.sync({ verbose: true, adaptive: false });
      spy.mockRestore();
      expect(s2.filesModified).toBe(1);
      expect(logs.some((l) => l.includes('scan-detail mode=git-fast'))).toBe(true);
      expect(readGitSyncEpoch(q)).not.toBeNull();
    } finally {
      raw.close();
      await raw.whenIdle();
    }
  });

  it('P1-1: configChanged forces a full scan instead of re-entering git-fast when nested .gitignore changes', async () => {
    vi.stubEnv('CODEGRAPH_GIT_FAST_SYNC', '1');
    const dir = makeTempDir('cg-p11-nested-cfg-');
    git(dir, 'init', '-q');
    git(dir, 'config', 'user.email', 'test@example.com');
    git(dir, 'config', 'user.name', 'Test');
    fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'sub', 'keep.c'), 'int keep_fn(void) { return 1; }\n');
    fs.writeFileSync(path.join(dir, 'sub', 'drop.c'), 'int drop_fn(void) { return 2; }\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'init');

    const cg = CodeGraph.initSync(dir);
    try {
      await cg.indexAll();
      await cg.resolveReferences();

      // Commit a nested sub/.gitignore (root ignoreFingerprint stays unchanged, while
      // configFingerprint changes!). `disallowGitFast` must ensure a full scan runs.
      fs.writeFileSync(path.join(dir, 'sub', '.gitignore'), 'drop.c\n');
      git(dir, 'add', 'sub/.gitignore');
      git(dir, 'commit', '-q', '-m', 'add nested gitignore');

      const logs: string[] = [];
      const spy = vi.spyOn(console, 'log').mockImplementation((...args) => logs.push(args.join(' ')));
      await cg.sync({ displayOnlyProgress: true, verbose: true });
      spy.mockRestore();

      expect(logs.some((l) => l.includes('scan-detail mode=git '))).toBe(true);
      expect(logs.some((l) => l.includes('scan-detail mode=git-fast'))).toBe(false);
    } finally {
      cg.close();
      await cg.whenIdle();
    }
  });

  it('P1-2a: single-file incremental sync of an Objective-C .h header preloads objc grammar cleanly', async () => {
    const dir = makeTempDir('cg-p12a-objc-hdr-');
    fs.writeFileSync(
      path.join(dir, 'Widget.h'),
      '@interface ObjcWidget : NSObject\n- (void)render;\n@end\n',
    );
    const cg = CodeGraph.initSync(dir);
    try {
      await cg.indexAll();
      expect(cg.getNodesByName('ObjcWidget').length).toBeGreaterThan(0);

      fs.writeFileSync(
        path.join(dir, 'Widget.h'),
        '@interface ObjcWidget : NSObject\n- (void)render;\n@end\n@interface ObjcWidgetTwo : NSObject\n@end\n',
      );
      const res = await cg.sync({ displayOnlyProgress: true });
      expect(res.complete).toBe(true);
      expect(res.filesModified).toBe(1);
      expect(cg.getNodesByName('ObjcWidgetTwo').length).toBeGreaterThan(0);
    } finally {
      cg.close();
      await cg.whenIdle();
    }
  });

  it('P1-3: glossary Step B2 recalls out-of-line C++ .cpp methods and generateRepoGlossary invokes onSnapshotExtracted before finishing', async () => {
    const dir = makeTempDir('cg-p13-glossary-');
    fs.mkdirSync(path.join(dir, 'src', 'palf'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'src', 'palf', 'palf_handle.h'),
      'namespace palf {\nclass ObPalfHandle {\npublic:\n  int flush_entry(int x);\n};\n}\n',
    );
    fs.writeFileSync(
      path.join(dir, 'src', 'palf', 'palf_handle.cpp'),
      '#include "palf_handle.h"\nnamespace palf {\nint ObPalfHandle::flush_entry(int x) { return x + 1; }\n}\n',
    );

    const cg = CodeGraph.initSync(dir);
    let closed = false;
    const closeCg = async () => {
      if (closed) return;
      closed = true;
      cg.close();
      await cg.whenIdle();
    };
    try {
      await cg.indexAll();
      await cg.resolveReferences();
      const db = cg.getExploreQueryConnection();

      // Confirm out-of-line .cpp definition exists without a cross-file contains edge from .h class
      const clsRow = db
        .prepare("SELECT id, qualified_name FROM nodes WHERE name = 'ObPalfHandle' AND kind = 'class' AND is_declaration = 0")
        .get() as { id: string; qualified_name: string } | undefined;
      const cppDef = db
        .prepare("SELECT id, qualified_name FROM nodes WHERE name = 'flush_entry' AND is_declaration = 0 AND file_path LIKE '%.cpp'")
        .get() as { id: string; qualified_name: string } | undefined;
      expect(clsRow).toBeDefined();
      expect(cppDef).toBeDefined();
      const crossFileContains = db
        .prepare("SELECT COUNT(*) AS cnt FROM edges WHERE source = ? AND target = ? AND kind = 'contains'")
        .get(clsRow!.id, cppDef!.id) as { cnt: number };
      expect(crossFileContains.cnt).toBe(0);

      const glossaryDir = path.join(getCodeGraphDir(dir), 'glossaries');
      fs.mkdirSync(glossaryDir, { recursive: true });
      fs.writeFileSync(
        path.join(glossaryDir, 'palf.glossary.yml'),
        [
          'contexts:',
          '  - name: PALF',
          '    scope: src/palf',
          '    domainVisionStatement: Paxos Append-Only Log Framework',
          '    paths:',
          '      - "src/palf/**"',
          '    scopeAliases:',
          '      - palf',
          '      - 日志流',
          '    terms:',
          '      - name: PALF',
          '        stem: palf',
          '        english: Paxos Append-Only Log Framework',
          '        zh: 日志流框架',
          '        category: domain',
          '        verification: verified',
          '        definition: PALF log append framework',
          '        aliases:',
          '          - palf',
          '          - 日志流框架',
        ].join('\n'),
        'utf8',
      );
      const loaded = loadRepoGlossary(getCodeGraphDir(dir))!;
      expect(loaded).not.toBeNull();
      // `flush` is an unmatched low-weight query token (below Step A single-stem threshold),
      // so `ObPalfHandle::flush_entry` in `.cpp` must be rescued by Step B2's qualified_name range scan.
      const expansion = expandQueryWithGlossary(loaded, db, 'PALF 日志流框架 flush');
      const recalledFiles = expansion.seedCandidates.map((n) => n.filePath);
      expect(recalledFiles.some((p) => p.endsWith('palf_handle.cpp'))).toBe(true);

      // P1-3b: onSnapshotExtracted fires immediately after DB read; closing DB inside it must succeed
      let callbackFired = false;
      const genRes = await generateRepoGlossary(db, {
        projectRoot: dir,
        dataDir: getCodeGraphDir(dir),
        providerConfig: { provider: 'none' },
        dryRun: true,
        minFreq: 1,
        onSnapshotExtracted: async () => {
          callbackFired = true;
          await closeCg();
        },
      });
      expect(callbackFired).toBe(true);
      expect(closed).toBe(true);
      expect(genRes.snapshot.scopes.length).toBeGreaterThanOrEqual(0);
    } finally {
      await closeCg();
    }
  });

  it('P1-4a: deleting the last #define from a header invalidates in-memory macro context even when macro nodes are pruned', async () => {
    vi.stubEnv('CODEGRAPH_MACRO_CACHE', '1');
    vi.stubEnv('CODEGRAPH_INDEX_OPTIONAL_SYMBOLS', '0');
    const dir = makeTempDir('cg-p14a-macro-inval-');
    fs.writeFileSync(path.join(dir, 'defs.h'), '#define TEMP_EXPORT_TAG\nint keep_decl(void);\n');
    fs.writeFileSync(path.join(dir, 'main.c'), '#include "defs.h"\nTEMP_EXPORT_TAG int main_entry(void) { return 1; }\n');

    const facade = CodeGraph.initSync(dir);
    await facade.indexAll();
    facade.close();
    await facade.whenIdle();

    const cg = openRawForTest(dir);
    try {
      const orch = (cg as unknown as {
        orchestrator: {
          globalMacroNames: Set<string> | null;
          globalMacroPerFile: Map<string, unknown> | null;
        };
      }).orchestrator;
      // Warm in-memory macro context via a benign edit
      fs.writeFileSync(path.join(dir, 'main.c'), '#include "defs.h"\nTEMP_EXPORT_TAG int main_entry(void) { return 2; }\n');
      await cg.sync({ adaptive: false });
      expect(orch.globalMacroNames?.has('TEMP_EXPORT_TAG')).toBe(true);
      expect(orch.globalMacroPerFile?.has('defs.h')).toBe(true);
      // Confirm macro nodes are absent (hasMacrosInFile is false)
      expect(getQueries(cg).hasMacrosInFile('defs.h')).toBe(false);

      // Remove the ONLY #define from defs.h — invalidateMacroContext must STILL drop TEMP_EXPORT_TAG!
      fs.writeFileSync(path.join(dir, 'defs.h'), 'int keep_decl(void);\n');
      await cg.sync({ adaptive: false });
      expect(orch.globalMacroNames?.has('TEMP_EXPORT_TAG')).toBe(false);
    } finally {
      cg.close();
      await cg.whenIdle();
    }
  });
});
