import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import ignore from 'ignore';
import CodeGraph from '../src/index';
import { filterGitPaths } from '../src/extraction/git-paths';
import {
  CPP_TEMPLATE_ARGS_AUTO_MAX_FILES,
  getCppTemplateArgsMode,
  getPruningScopeKey,
  isDedupEdgesEnabled,
  isPruneImportNodesEnabled,
  isPruneLeafContainsEnabled,
  isRefTargetGateEnabled,
} from '../src/extraction/symbol-scope';
import { CURRENT_SCHEMA_VERSION } from '../src/db/migrations';
import { createDatabase } from '../src/db/sqlite-adapter';
import { QueryBuilder } from '../src/db/queries';
import { GraphTraverser } from '../src/graph/traversal';
import { GraphQueryManager } from '../src/graph/queries';
import { subgraphEdgeSql } from '../src/upstream-explore/db/subgraph-edge-plan';
import { clearCanonicalCache } from '../src/utils';

describe('Batch 2 C/C++ edge pruning, dedup, template scale gate, and gitRealpath cache', () => {
  const dirs: string[] = [];
  const graphs: CodeGraph[] = [];

  const makeDir = (prefix: string): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  };

  afterEach(async () => {
    for (const cg of graphs.splice(0)) {
      await cg.whenIdle();
      cg.close();
      await cg.whenIdle();
    }
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    clearCanonicalCache();
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('exposes Batch 2/3 default flags and reflects overrides in getPruningScopeKey', () => {
    expect(isPruneLeafContainsEnabled()).toBe(true);
    expect(isPruneImportNodesEnabled()).toBe(true);
    expect(isDedupEdgesEnabled()).toBe(true);
    expect(isRefTargetGateEnabled()).toBe(true);
    expect(getCppTemplateArgsMode()).toBe('auto');
    expect(CPP_TEMPLATE_ARGS_AUTO_MAX_FILES).toBe(2000);
    expect(getPruningScopeKey()).toContain('lc=1;pi=1;de=1;rg=1;ta=auto');

    vi.stubEnv('CODEGRAPH_PRUNE_LEAF_CONTAINS', '0');
    vi.stubEnv('CODEGRAPH_PRUNE_IMPORT_NODES', '0');
    vi.stubEnv('CODEGRAPH_DEDUP_EDGES', '0');
    vi.stubEnv('CODEGRAPH_REF_TARGET_GATE', '0');
    vi.stubEnv('CODEGRAPH_CPP_TEMPLATE_ARGS', 'off');
    expect(isPruneLeafContainsEnabled()).toBe(false);
    expect(isPruneImportNodesEnabled()).toBe(false);
    expect(isDedupEdgesEnabled()).toBe(false);
    expect(isRefTargetGateEnabled()).toBe(false);
    expect(getCppTemplateArgsMode()).toBe('off');
    expect(getPruningScopeKey()).toContain('lc=0;pi=0;de=0;rg=0;ta=off');
  });

  it('2.1 & 3.2: prunes persisted C/C++ leaf and file/namespace contains edges while keeping class->method and lossless traversal', async () => {
    const source = `
#include <stdio.h>
#define MAX_ITEMS 64
typedef int ItemId;
const int kGlobalConst = 7;
int g_counter = 0;
enum Mode { MODE_A = 1, MODE_B = 2 };
namespace demo {
struct Widget {
  int value_;
  void draw() {}
};
}
`;
    // Default (pruning ON)
    const dirOn = makeDir('cg-b2-leaf-on-');
    fs.writeFileSync(path.join(dirOn, 'widget.hpp'), source);
    const cgOn = await CodeGraph.init(dirOn, { silent: true });
    graphs.push(cgOn);
    await cgOn.indexAll();

    const dbOn = cgOn.getExploreQueryConnection();
    const leafOrContainerContainsOn = dbOn
      .prepare(
        `SELECT s.kind AS sk, t.kind AS tk, t.name AS tn FROM edges e
         JOIN nodes s ON s.id = e.source
         JOIN nodes t ON t.id = e.target
         WHERE e.kind = 'contains'
           AND (t.kind IN ('import','macro','field','enum_member','constant','variable','type_alias')
                OR s.kind IN ('file','namespace'))`
      )
      .all() as Array<{ sk: string; tk: string; tn: string }>;
    expect(leafOrContainerContainsOn).toEqual([]);

    // Structural contains (`struct -> method`) remains intact
    const structContainsOn = dbOn
      .prepare(
        `SELECT s.kind AS sk, t.kind AS tk, t.name AS tn FROM edges e
         JOIN nodes s ON s.id = e.source
         JOIN nodes t ON t.id = e.target
         WHERE e.kind = 'contains'`
      )
      .all() as Array<{ sk: string; tk: string; tn: string }>;
    expect(structContainsOn.some((r) => r.sk === 'struct' && r.tk === 'method' && r.tn === 'draw')).toBe(true);
    // And all leaf nodes themselves remain 100% indexed!
    expect(cgOn.getNodesByName('MAX_ITEMS').some((n) => n.kind === 'macro')).toBe(true);
    expect(cgOn.getNodesByName('value_').some((n) => n.kind === 'field')).toBe(true);
    expect(cgOn.getNodesByName('MODE_A').some((n) => n.kind === 'enum_member')).toBe(true);
    expect(cgOn.getNodesByName('ItemId').some((n) => n.kind === 'type_alias')).toBe(true);

    // Lossless read-side fallback: getAncestors / getChildren / getContext still find file & children
    const qb = new QueryBuilder(dbOn);
    const traverser = new GraphTraverser(qb);
    const mgr = new GraphQueryManager(qb);
    const drawNode = cgOn.getNodesByName('draw').find((n) => n.kind === 'method')!;
    const fileNode = qb.getNodesByFile('widget.hpp').find((n) => n.kind === 'file')!;
    const nsNode = cgOn.getNodesByName('demo').find((n) => n.kind === 'namespace')!;
    const ancestors = traverser.getAncestors(drawNode.id);
    expect(ancestors.some((a) => a.kind === 'struct' && a.name === 'Widget')).toBe(true);
    expect(ancestors.some((a) => a.kind === 'file' && a.id === fileNode.id)).toBe(true);
    expect(traverser.getChildren(fileNode.id).some((c) => c.name === 'Widget')).toBe(true);
    expect(traverser.getChildren(nsNode.id).some((c) => c.name === 'Widget')).toBe(true);
    expect(mgr.getNodeMetrics(fileNode.id).childCount).toBeGreaterThan(0);

    // Opt-out (`CODEGRAPH_PRUNE_LEAF_CONTAINS=0`) restores leaf and file/namespace contains edges
    vi.stubEnv('CODEGRAPH_PRUNE_LEAF_CONTAINS', '0');
    const dirOff = makeDir('cg-b2-leaf-off-');
    fs.writeFileSync(path.join(dirOff, 'widget.hpp'), source);
    const cgOff = await CodeGraph.init(dirOff, { silent: true });
    graphs.push(cgOff);
    await cgOff.indexAll();
    const dbOff = cgOff.getExploreQueryConnection();
    const leafContainsOff = dbOff
      .prepare(
        `SELECT t.kind FROM edges e
         JOIN nodes t ON t.id = e.target
         WHERE e.kind = 'contains' AND t.kind IN ('field','enum_member','macro')`
      )
      .all() as Array<{ kind: string }>;
    expect(leafContainsOff.length).toBeGreaterThanOrEqual(3);
  });

  it('2.2a: deduplicates repeated C/C++ (source, target, kind) edges by default and respects opt-out', async () => {
    const source = `
int helper(int x) { return x + 1; }
int caller() {
  int a = helper(1);
  int b = helper(2);
  int c = helper(3);
  int d = helper(4);
  return a + b + c + d;
}
`;
    const dirOn = makeDir('cg-b2-dedup-on-');
    fs.writeFileSync(path.join(dirOn, 'app.cpp'), source);
    const cgOn = await CodeGraph.init(dirOn, { silent: true });
    graphs.push(cgOn);
    await cgOn.indexAll();

    const dbOn = cgOn.getExploreQueryConnection();
    const callsOn = dbOn
      .prepare(
        `SELECT e.line FROM edges e
         JOIN nodes s ON s.id = e.source
         JOIN nodes t ON t.id = e.target
         WHERE e.kind = 'calls' AND s.name = 'caller' AND t.name = 'helper'
         ORDER BY e.line`
      )
      .all() as Array<{ line: number }>;
    expect(callsOn).toHaveLength(1);
    expect(callsOn[0]!.line).toBe(4);
    // All 4 unresolved_refs rows must have been cleaned up (0 leaked)
    const pendingOrFailed = dbOn
      .prepare(`SELECT COUNT(*) AS cnt FROM unresolved_refs WHERE reference_name = 'helper'`)
      .get() as { cnt: number };
    expect(pendingOrFailed.cnt).toBe(0);

    vi.stubEnv('CODEGRAPH_DEDUP_EDGES', '0');
    const dirOff = makeDir('cg-b2-dedup-off-');
    fs.writeFileSync(path.join(dirOff, 'app.cpp'), source);
    const cgOff = await CodeGraph.init(dirOff, { silent: true });
    graphs.push(cgOff);
    await cgOff.indexAll();
    const dbOff = cgOff.getExploreQueryConnection();
    const callsOff = dbOff
      .prepare(
        `SELECT e.line FROM edges e
         JOIN nodes s ON s.id = e.source
         JOIN nodes t ON t.id = e.target
         WHERE e.kind = 'calls' AND s.name = 'caller' AND t.name = 'helper'`
      )
      .all() as Array<{ line: number }>;
    expect(callsOff).toHaveLength(4);
  });

  it('2.2b & 2.2c: prunes dead ctors, low-value refs, noise function_ref, and stdlib imports while preserving real edges and templates', async () => {
    const dir = makeDir('cg-b2-prune-');
    fs.writeFileSync(path.join(dir, 'local_hdr.hpp'), 'int local_fn();\n');
    fs.writeFileSync(
      path.join(dir, 'main.cpp'),
      `
#include <stdio.h>
#include <vector>
#include <sys/types.h>
#include "local_hdr.hpp"

#define ATF_POINTER 1
using u32 = std::uint32_t;

enum Status { STATUS_OK = 0, STATUS_ERR = 1 };
struct PlainPod { int a; int b; };
class WithCtor {
public:
  WithCtor(int v) : v_(v) {}
  void ping() {}
private:
  int v_;
};
class Distractor {
public:
  void ping() {}
};

struct TableEntry {
  int flags;
  int (*fn)();
};

int my_cb() { return 0; }
TableEntry g_tbl[] = { { ATF_POINTER, my_cb } };

template <typename T>
void run_template() {
  T obj(1);
  obj.ping();
}

int local_fn() { return 42; }

int driver() {
  PlainPod pod;
  u32 count(0);
  WithCtor wc(10);
  int st = Status::STATUS_OK;
  run_template<WithCtor>();
  return local_fn() + st + static_cast<int>(count) + pod.a;
}
`
    );

    const cg = await CodeGraph.init(dir, { silent: true });
    graphs.push(cg);
    await cg.indexAll();
    const db = cg.getExploreQueryConnection();

    // 1. Concrete class with explicit ctor STILL resolves
    const ctorEdge = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM edges e
         JOIN nodes s ON s.id = e.source
         JOIN nodes t ON t.id = e.target
         WHERE e.kind = 'calls' AND s.name = 'driver' AND t.qualified_name = 'WithCtor::WithCtor'`
      )
      .get() as { cnt: number };
    expect(ctorEdge.cnt).toBe(1);

    // 2. Dead ctors (PlainPod with compiler-generated default ctor, u32 aliased to std::uint32_t)
    //    are cleanly discarded from unresolved_refs (0 failed rows)
    const deadCtors = db
      .prepare(
        `SELECT reference_name FROM unresolved_refs
         WHERE reference_name LIKE 'PlainPod::%' OR reference_name LIKE 'u32::%'`
      )
      .all() as Array<{ reference_name: string }>;
    expect(deadCtors).toEqual([]);

    // 3. Stdlib headers (<stdio.h>, <vector>, <sys/types.h>) cleanly discarded,
    //    while local project header ("local_hdr.hpp") STILL resolves!
    const failedStdImports = db
      .prepare(
        `SELECT reference_name FROM unresolved_refs
         WHERE reference_kind = 'imports' AND reference_name IN ('stdio.h','vector','sys/types.h')`
      )
      .all() as Array<{ reference_name: string }>;
    expect(failedStdImports).toEqual([]);
    const localImport = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM edges e
         JOIN nodes t ON t.id = e.target
         WHERE e.kind = 'imports' AND t.file_path = 'local_hdr.hpp'`
      )
      .get() as { cnt: number };
    expect(localImport.cnt).toBeGreaterThanOrEqual(1);

    // 4. Low-value qualified enum_member ref (`Status::STATUS_OK`) produces 0 edges AND 0 failed rows
    const enumRefEdges = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM edges e
         JOIN nodes t ON t.id = e.target
         WHERE e.kind = 'references' AND t.kind IN ('macro','enum_member','constant')`
      )
      .get() as { cnt: number };
    expect(enumRefEdges.cnt).toBe(0);
    const failedEnumRef = db
      .prepare(`SELECT reference_name FROM unresolved_refs WHERE reference_name = 'Status::STATUS_OK'`)
      .all();
    expect(failedEnumRef).toEqual([]);

    // 5. Noise bare function_ref (`ATF_POINTER`) cleanly discarded while real callback `my_cb` resolves
    const failedNoiseFnRef = db
      .prepare(`SELECT reference_name FROM unresolved_refs WHERE reference_name = 'ATF_POINTER'`)
      .all();
    expect(failedNoiseFnRef).toEqual([]);
    const realFnRef = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM edges e
         JOIN nodes t ON t.id = e.target
         WHERE e.kind = 'references' AND t.name = 'my_cb'`
      )
      .get() as { cnt: number };
    expect(realFnRef.cnt).toBeGreaterThanOrEqual(1);

    // 6. Template parameter `T` still resolves via `cppTemplateArgs` (auto mode on small repo)
    const templateEdges = db
      .prepare(
        `SELECT t.qualified_name FROM edges e
         JOIN nodes s ON s.id = e.source
         JOIN nodes t ON t.id = e.target
         WHERE s.name = 'run_template' AND e.provenance = 'heuristic'`
      )
      .all() as Array<{ qualified_name: string }>;
    expect(templateEdges.some((r) => r.qualified_name === 'WithCtor::WithCtor')).toBe(true);
    expect(templateEdges.some((r) => r.qualified_name === 'WithCtor::ping')).toBe(true);
  });

  it('2.3: skips cppTemplateArgs when CODEGRAPH_CPP_TEMPLATE_ARGS=off', async () => {
    vi.stubEnv('CODEGRAPH_CPP_TEMPLATE_ARGS', 'off');
    const dir = makeDir('cg-b2-tpl-off-');
    fs.writeFileSync(
      path.join(dir, 'tpl.cpp'),
      `
class Impl { public: void work() {} };
template <typename T>
void invoke(T& x) { x.work(); }
void entry() { Impl i; invoke<Impl>(i); }
`
    );
    const cg = await CodeGraph.init(dir, { silent: true });
    graphs.push(cg);
    await cg.indexAll();
    const db = cg.getExploreQueryConnection();
    const tplEdges = db
      .prepare(`SELECT COUNT(*) AS cnt FROM edges WHERE metadata LIKE '%cpp-template-argument%'`)
      .get() as { cnt: number };
    expect(tplEdges.cnt).toBe(0);
  });

  it('2.4: caches parent-directory realpathSync calls in legacy git-paths mode', () => {
    const dir = makeDir('cg-b2-gitpath-');
    const files: string[] = [];
    for (const sub of ['dir_a', 'dir_b']) {
      fs.mkdirSync(path.join(dir, sub), { recursive: true });
      for (let i = 0; i < 10; i++) {
        const rel = `${sub}/f${i}.cpp`;
        fs.writeFileSync(path.join(dir, rel), 'int x;\n');
        files.push(rel);
      }
    }
    files.push('dir_a/missing.cpp');

    vi.stubEnv('CODEGRAPH_GIT_REALPATH', 'legacy');
    vi.stubEnv('CODEGRAPH_RUST_GIT_IGNORE', '0');
    vi.stubEnv('CODEGRAPH_DEDUP_SYMLINKS', '1');
    clearCanonicalCache();

    const realpathSpy = vi.spyOn(fs, 'realpathSync');
    const clockSpy = vi.spyOn(performance, 'now');
    const out = [...filterGitPaths(dir, files, ignore(), [])];

    expect(out).toEqual(files);
    // 20 existing files across 2 directories -> only 2 parent-dir realpathSync calls!
    expect(realpathSpy.mock.calls.length).toBeLessThanOrEqual(2);
    // Quiet path never invokes per-file performance.now()
    expect(clockSpy).not.toHaveBeenCalled();
  });

  it('3.1: folds idx_edges_source_kind into idx_edges_identity(source, kind, target, ...) and makes idx_edges_provenance partial', async () => {
    const dir = makeDir('cg-b3-idx-');
    fs.writeFileSync(path.join(dir, 'a.cpp'), 'int callee() { return 1; }\nint caller() { return callee(); }\n');
    const cg = await CodeGraph.init(dir, { silent: true });
    graphs.push(cg);
    await cg.indexAll();
    const db = cg.getExploreQueryConnection();

    const ver = db.prepare('SELECT MAX(version) AS v FROM schema_versions').get() as { v: number };
    expect(ver.v).toBe(CURRENT_SCHEMA_VERSION);
    expect(CURRENT_SCHEMA_VERSION).toBe(12);

    const indexes = db.prepare("PRAGMA index_list('edges')").all() as Array<{
      name: string;
      unique: number;
      partial: number;
    }>;
    expect(indexes.some((i) => i.name === 'idx_edges_source_kind')).toBe(false);
    const identity = indexes.find((i) => i.name === 'idx_edges_identity');
    expect(identity).toMatchObject({ unique: 1, partial: 0 });
    const identityCols = db.prepare("PRAGMA index_xinfo('idx_edges_identity')").all() as Array<{
      name: string | null;
      key: number;
    }>;
    expect(identityCols.slice(0, 3).map((c) => c.name)).toEqual(['source', 'kind', 'target']);

    const prov = indexes.find((i) => i.name === 'idx_edges_provenance');
    expect(prov).toMatchObject({ partial: 1 });

    // Pending C/C++ #include lookup uses the covering partial index (zero table lookups, 0 steady-state rows)
    const pendingIncludePlan = (
      db
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT from_node_id, reference_name, file_path, language, line, col
           FROM unresolved_refs
           WHERE status = 'pending' AND reference_kind = 'imports' AND language IN ('c', 'cpp')`
        )
        .all() as Array<{ detail: string }>
    )
      .map((r) => r.detail)
      .join('\n');
    expect(pendingIncludePlan).toMatch(/COVERING INDEX idx_unresolved_pending_imports/);

    // Explore hub-target subgraph query planner uses idx_edges_identity when idx_edges_source_kind is absent
    const { db: memDb } = createDatabase(':memory:');
    try {
      memDb.exec(`
        CREATE TABLE edges(id INTEGER PRIMARY KEY, source TEXT NOT NULL, target TEXT NOT NULL, kind TEXT NOT NULL, line INTEGER, col INTEGER, metadata TEXT, provenance TEXT);
        CREATE INDEX idx_edges_target_kind ON edges(target, kind);
        CREATE UNIQUE INDEX idx_edges_identity ON edges(source, kind, target, IFNULL(line, -1), IFNULL(col, -1));
      `);
      const ins = memDb.prepare(
        'INSERT INTO edges (source, target, kind, line, col, metadata, provenance) VALUES (?, ?, ?, ?, ?, ?, ?)'
      );
      ins.run('caller', 'hub', 'calls', 1, 0, '{}', null);
      for (let i = 0; i < 600; i++) {
        ins.run(`ext_caller_${i}`, 'hub', 'calls', i + 2, 0, '{}', null);
      }
      const ids = JSON.stringify(['caller', 'hub']);
      const sql =
        'SELECT * FROM edges WHERE source IN (SELECT value FROM json_each(?)) AND target IN (SELECT value FROM json_each(?)) AND kind IN (?)';
      // Because idx_edges_identity leads with (source, kind, target), SQLite's planner
      // chooses a 3-column index seek on idx_edges_identity directly (avoiding the
      // target-hub scan on idx_edges_target_kind without even needing a rewrite).
      const plan = (memDb.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(ids, ids, 'calls') as Array<{ detail: string }>)
        .map((r) => r.detail)
        .join('\n');
      expect(plan).toMatch(/USING INDEX idx_edges_identity/);
      const rewritten = subgraphEdgeSql(memDb, sql, [ids, ids, 'calls']);
      expect(memDb.prepare(rewritten).all(ids, ids, 'calls')).toEqual(
        memDb.prepare(sql).all(ids, ids, 'calls')
      );
    } finally {
      memDb.close();
    }
  });

  it('3.3: skips persisting C/C++ kind=import pseudo-nodes while preserving imports edges and include-closure visibility', async () => {
    const dir = makeDir('cg-b3-imports-');
    fs.writeFileSync(path.join(dir, 'base.h'), 'int shared_api();\n');
    fs.writeFileSync(path.join(dir, 'mid.h'), '#include "base.h"\n');
    fs.writeFileSync(path.join(dir, 'impl.cpp'), '#include "mid.h"\nint shared_api() { return 7; }\n');
    fs.writeFileSync(path.join(dir, 'main.cpp'), '#include "mid.h"\nint entry() { return shared_api(); }\n');

    const cg = await CodeGraph.init(dir, { silent: true });
    graphs.push(cg);
    await cg.indexAll();
    const db = cg.getExploreQueryConnection();

    // Zero persisted C/C++ `import` pseudo-nodes by default
    const importNodeCount = db
      .prepare("SELECT COUNT(*) AS cnt FROM nodes WHERE kind = 'import'")
      .get() as { cnt: number };
    expect(importNodeCount.cnt).toBe(0);

    // File-to-file `imports` edges are intact (`main.cpp -> mid.h -> base.h`)
    const includeEdges = db
      .prepare(
        `SELECT s.file_path AS src, t.file_path AS tgt FROM edges e
         JOIN nodes s ON s.id = e.source
         JOIN nodes t ON t.id = e.target
         WHERE e.kind = 'imports'
         ORDER BY src, tgt`
      )
      .all() as Array<{ src: string; tgt: string }>;
    expect(includeEdges).toContainEqual({ src: 'main.cpp', tgt: 'mid.h' });
    expect(includeEdges).toContainEqual({ src: 'mid.h', tgt: 'base.h' });

    // Call resolution through transitive `#include` closure still succeeds
    const callEdge = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM edges e
         JOIN nodes s ON s.id = e.source
         JOIN nodes t ON t.id = e.target
         WHERE e.kind = 'calls' AND s.name = 'entry' AND t.name = 'shared_api'`
      )
      .get() as { cnt: number };
    expect(callEdge.cnt).toBe(1);

    // Opt-out (`CODEGRAPH_PRUNE_IMPORT_NODES=0`) restores persisted import nodes
    vi.stubEnv('CODEGRAPH_PRUNE_IMPORT_NODES', '0');
    const dirOff = makeDir('cg-b3-imports-off-');
    fs.writeFileSync(path.join(dirOff, 'a.h'), 'int x();\n');
    fs.writeFileSync(path.join(dirOff, 'a.cpp'), '#include "a.h"\n');
    const cgOff = await CodeGraph.init(dirOff, { silent: true });
    graphs.push(cgOff);
    await cgOff.indexAll();
    const importNodesOff = cgOff
      .getExploreQueryConnection()
      .prepare("SELECT COUNT(*) AS cnt FROM nodes WHERE kind = 'import'")
      .get() as { cnt: number };
    expect(importNodesOff.cnt).toBe(1);
  });
});
