import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import CodeGraph from '../src';
import { ToolHandler } from '../src/mcp/tools';
import { createUpstreamExploreGraph } from '../src/mcp/upstream-explore-adapter';
import { ExploreSessionState } from '../src/upstream-explore/mcp/explore-session-state';

describe('P1: persistent vocab, one-symbol explore, C++ member/return chains, and template instantiations', () => {
  let root: string;
  let cg: CodeGraph | null = null;
  let handler: ToolHandler | null = null;

  beforeEach(() => {
    vi.stubEnv('CODEGRAPH_NO_DAEMON', '1');
    vi.stubEnv('CODEGRAPH_ENABLE_EXPLORE', '1');
    vi.stubEnv('CODEGRAPH_MCP_TOOLS', 'explore');
    vi.stubEnv('CODEGRAPH_EXPLORE_DEDUP', '0');
    vi.stubEnv('CODEGRAPH_ALL_LANGUAGES', '1');
    vi.stubEnv('CODEGRAPH_DIR', '.codegraph-wx');
    vi.stubEnv('CODEGRAPH_LEGACY_COMPAT', '0');
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cpp-p1-'));
  });

  afterEach(async () => {
    if (handler) {
      handler.closeAll();
      await handler.whenIdle();
      handler = null;
    }
    if (cg) {
      await cg.whenIdle();
      cg.close();
      await cg.whenIdle();
      cg = null;
    }
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  function writeFiles(files: Record<string, string>): void {
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(root, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, 'utf-8');
    }
  }

  it('P1-1: persists name_segment_vocab at index/sync time and skips TEMP rebuild on Explore', async () => {
    writeFiles({
      'src/order_ledger.cpp': `
class OrderStateMachine {
public:
  int advance_transition() { return 42; }
};
`,
    });

    cg = await CodeGraph.init(root, { index: true });
    const db = cg.getExploreQueryConnection();
    const persisted = db.prepare('SELECT COUNT(*) AS n FROM main.name_segment_vocab').get() as { n: number };
    expect(persisted.n).toBeGreaterThan(0);

    // Explore segment recall uses main.name_segment_vocab directly without creating temp.name_segment_vocab.
    const api = createUpstreamExploreGraph(cg);
    const found = await api.findRelevantContext('state machine');
    expect([...found.nodes.values()].some((n) => n.name === 'OrderStateMachine')).toBe(true);
    expect(
      db.prepare("SELECT name FROM temp.sqlite_master WHERE name='name_segment_vocab'").get(),
    ).toBeUndefined();

    // Incremental sync keeps main.name_segment_vocab up to date for new symbols.
    writeFiles({
      'src/payment_vault.cpp': `
class PaymentVaultKeeper {
public:
  void seal_ledger() {}
};
`,
    });
    const syncRes = await cg.sync();
    expect(syncRes.complete).toBe(true);
    const foundAfter = await createUpstreamExploreGraph(cg).findRelevantContext('payment vault');
    expect([...foundAfter.nodes.values()].some((n) => n.name === 'PaymentVaultKeeper')).toBe(true);
    const dbAfter = cg.getExploreQueryConnection();
    expect(
      dbAfter.prepare("SELECT name FROM temp.sqlite_master WHERE name='name_segment_vocab'").get(),
    ).toBeUndefined();
  });

  it('P1-2: one-symbol explore skips C++ forward decls, merges decl-def callers, and keeps body references', async () => {
    writeFiles({
      'include/fwd.h': `
class MaintenanceService;
class BaseDevice {
public:
  virtual void device_start();
  void start();
};
`,
      'include/service.h': `
#include "fwd.h"
class MaintenanceService {
public:
  MaintenanceService();
  int run_maintenance();
};
`,
      'src/service.cpp': `
#include "../include/service.h"
MaintenanceService::MaintenanceService() {}
int MaintenanceService::run_maintenance() { return 1; }

void invoke_service() {
  MaintenanceService svc;
  svc.run_maintenance();
}

void BaseDevice::device_start() {}
void BaseDevice::start() {
  device_start();
}
`,
    });

    cg = await CodeGraph.init(root, { index: true });
    handler = new ToolHandler(cg);

    // Unqualified C++ class query should return the concrete class (not forward decl, not ctor noise)
    // along with its real references.
    const clsRes = await handler.execute('explore', { query: 'MaintenanceService' });
    expect(clsRes.isError).not.toBe(true);
    const clsText = clsRes.content.map((c) => c.text ?? '').join('\n');
    expect(clsText).toContain('include/service.h');
    expect(clsText).not.toContain('2 definitions named');
    expect(clsText).toContain('invoke_service');

    // Qualified C++ method query should merge decl-def callers (`BaseDevice::start` calling `device_start`)
    // and never show `defines` as a caller or callee.
    const methodRes = await handler.execute('explore', { query: 'BaseDevice::device_start' });
    expect(methodRes.isError).not.toBe(true);
    const methodText = methodRes.content.map((c) => c.text ?? '').join('\n');
    expect(methodText).toContain('BaseDevice::start');
    expect(methodText).toContain('**Called by**');
    expect(methodText).not.toContain('cpp decl def');

    // CODEGRAPH_EXPLORE_ONE_SYMBOL=0 falls back to the general ranked path.
    vi.stubEnv('CODEGRAPH_EXPLORE_ONE_SYMBOL', '0');
    const rankedRes = await handler.execute('explore', { query: 'MaintenanceService' });
    expect(rankedRes.isError).not.toBe(true);
    const rankedText = rankedRes.content.map((c) => c.text ?? '').join('\n');
    expect(rankedText).toContain('Found ');
  });

  it('P1-3a: resolves inherited member chains, singleton macro chains, and implicit-this method return chains', async () => {
    writeFiles({
      'include/sql.h': `
namespace oceanbase {
namespace sql {
class ObSql {
public:
  int stmt_execute();
};
}
namespace share {
class ObGlobalContext {
public:
  static ObGlobalContext& get_instance();
  sql::ObSql* sql_engine_;
};
}
namespace observer {
class ObMPBase {
protected:
  share::ObGlobalContext& gctx_;
};
}
}
#define GCTX (::oceanbase::share::ObGlobalContext::get_instance())
`,
      'src/stmt.cpp': `
#include "../include/sql.h"
namespace oceanbase {
namespace sql {
int ObSql::stmt_execute() { return 0; }
}
namespace observer {
class ObMPStmtExecute : public ObMPBase {
public:
  int process_execute_stmt();
};
int ObMPStmtExecute::process_execute_stmt() {
  return gctx_.sql_engine_->stmt_execute();
}
}
namespace sql {
int ob_execute_stmt() {
  return GCTX.sql_engine_->stmt_execute();
}
}
}
`,
      'include/mame_bus.h': `
class address_space {
public:
  void install_read_handler(int start, int end);
};
class device_zorro_card_interface {
public:
  address_space& zorro_space();
};
class bus_slot {
public:
  address_space* m_program;
};
class bus_card_base {
protected:
  bus_slot m_slot;
};
`,
      'src/mame_card.cpp': `
#include "../include/mame_bus.h"
void address_space::install_read_handler(int start, int end) {}
class concrete_zorro_card : public device_zorro_card_interface {
public:
  void map_card();
};
void concrete_zorro_card::map_card() {
  zorro_space().install_read_handler(0, 0xff);
}
class concrete_slot_card : public bus_card_base {
public:
  void init_card();
};
void concrete_slot_card::init_card() {
  m_slot.m_program->install_read_handler(0, 0x1ff);
}
`,
    });

    cg = await CodeGraph.init(root, { index: true });
    const db = cg.getExploreQueryConnection();

    // Verify both inherited member chain (`gctx_.sql_engine_->stmt_execute`) and singleton macro chain (`GCTX.sql_engine_->stmt_execute`).
    const stmtCallers = db
      .prepare(
        `SELECT DISTINCT s.name AS caller
         FROM edges e
         JOIN nodes s ON s.id = e.source
         JOIN nodes t ON t.id = e.target
         WHERE e.kind = 'calls' AND t.name = 'stmt_execute'`
      )
      .all() as Array<{ caller: string }>;
    const stmtNames = new Set(stmtCallers.map((r) => r.caller));
    expect(stmtNames.has('process_execute_stmt')).toBe(true);
    expect(stmtNames.has('ob_execute_stmt')).toBe(true);

    // Verify both implicit-this return chain (`zorro_space().install_read_handler`) and inherited member chain (`m_slot.m_program->install_read_handler`).
    const readCallers = db
      .prepare(
        `SELECT DISTINCT s.name AS caller
         FROM edges e
         JOIN nodes s ON s.id = e.source
         JOIN nodes t ON t.id = e.target
         WHERE e.kind = 'calls' AND t.name = 'install_read_handler'`
      )
      .all() as Array<{ caller: string }>;
    const readNames = new Set(readCallers.map((r) => r.caller));
    expect(readNames.has('map_card')).toBe(true);
    expect(readNames.has('init_card')).toBe(true);
  });

  it('P1-3b: synthesizes cpp-template-argument edges from template instantiations', async () => {
    writeFiles({
      'include/allocator.h': `
class ArenaAllocator {
public:
  void* alloc_block(int size);
};
`,
      'include/pool.h': `
template <typename Allocator>
class BlockPool {
public:
  void* acquire(int n) {
    return Allocator::alloc_block(n);
  }
};
`,
      'src/use_pool.cpp': `
#include "../include/allocator.h"
#include "../include/pool.h"
void* ArenaAllocator::alloc_block(int size) { return nullptr; }
void run_pool() {
  BlockPool<ArenaAllocator> pool;
  pool.acquire(64);
}
`,
    });

    cg = await CodeGraph.init(root, { index: true });
    const db = cg.getExploreQueryConnection();
    const synthEdges = db
      .prepare(
        `SELECT s.name AS src, t.name AS tgt, e.metadata
         FROM edges e
         JOIN nodes s ON s.id = e.source
         JOIN nodes t ON t.id = e.target
         WHERE e.kind = 'calls' AND e.provenance = 'heuristic'
           AND json_extract(e.metadata, '$.synthesizedBy') = 'cpp-template-argument'`
      )
      .all() as Array<{ src: string; tgt: string; metadata: string }>;

    expect(synthEdges.length).toBeGreaterThanOrEqual(1);
    expect(synthEdges.some((e) => e.src === 'acquire' && e.tgt === 'alloc_block')).toBe(true);
    const meta = JSON.parse(synthEdges.find((e) => e.src === 'acquire' && e.tgt === 'alloc_block')!.metadata);
    expect(meta.via).toBe('Allocator');
    expect(meta.argument).toBe('ArenaAllocator');
    expect(meta.registeredAt).toContain('use_pool.cpp:');
  });

  it('P2 zero-sync-cost cold-start: persists files.generated with partial index and avoids write-side explore triggers', async () => {
    writeFiles({
      'src/hand.cpp': `
class EngineCore {
public:
  int step_a() { return step_b(); }
  int step_b() { return 1; }
};
`,
      'src/auto.pb.cc': `// Code generated by protoc. DO NOT EDIT.\nclass AutoMsg { public: int id() { return 0; } };\n`,
    });

    cg = await CodeGraph.init(root, { index: true });
    const db = cg.getExploreQueryConnection();

    // 1. files.generated is populated at index time (0 for hand-written, 1 for generated).
    const fileFlags = db.prepare('SELECT path, generated FROM files ORDER BY path').all() as Array<{
      path: string;
      generated: number | null;
    }>;
    expect(fileFlags).toEqual([
      { path: 'src/auto.pb.cc', generated: 1 },
      { path: 'src/hand.cpp', generated: 0 },
    ]);

    // 2. Partial index idx_files_generated exists and no write-side explore cache triggers exist.
    const idx = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_files_generated'").get();
    expect(idx).toEqual({ name: 'idx_files_generated' });
    const triggers = db
      .prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'nodes_explore_cache_%'")
      .all();
    expect(triggers).toEqual([]);
    expect(db.prepare("SELECT value FROM project_metadata WHERE key='explore:cache-valid-v1'").get()).toBeUndefined();

    // 3. generatedFilePredicate reads persisted files.generated without disk hashing.
    const api = createUpstreamExploreGraph(cg);
    expect(api.generatedFilePredicate(['src/auto.pb.cc', 'src/hand.cpp'])('src/auto.pb.cc')).toBe(true);
    expect(api.generatedFilePredicate(['src/auto.pb.cc', 'src/hand.cpp'])('src/hand.cpp')).toBe(false);
  });

  it('P2 cold-start: auto-migrates portable v10 databases on writable open and shares getAllNodeNames across substring + fuzzy search', async () => {
    writeFiles({
      'src/engine.cpp': `
class OrderDispatcher {
public:
  int dispatch_order() { return validate_order(); }
  int validate_order() { return 1; }
};
`,
    });

    cg = await CodeGraph.init(root, { index: true });
    await cg.whenIdle();
    cg.close();
    await cg.whenIdle();
    cg = null;

    // Simulate an existing portable v10 database (schema_versions max = 10, NULL generated flag).
    const dbFile = path.join(root, '.codegraph-wx', 'codegraph.db');
    const rawCg = CodeGraph.openPortableRaw(root, dbFile, false);
    try {
      const rawDb = rawCg.getExploreQueryConnection();
      rawDb.exec('UPDATE schema_versions SET version = 10 WHERE version >= 11');
      rawDb.exec('UPDATE files SET generated = NULL');
      rawDb.exec("DELETE FROM project_metadata WHERE key LIKE 'explore:%'");
    } finally {
      rawCg.close();
    }

    // Writable CodeGraph.open() must auto-migrate the portable DB to the current schema version instead of failing openReadOnly.
    cg = await CodeGraph.open(root);
    const upgradedDb = cg.getExploreQueryConnection();
    const ver = upgradedDb.prepare('SELECT MAX(version) AS v FROM schema_versions').get() as { v: number };
    expect(ver.v).toBe(12);

    // Substring search + fuzzy search on the same QueryBuilder share a single getAllNodeNames() scan.
    const { QueryBuilder } = await import('../src/upstream-explore/db/queries');
    const qb = new QueryBuilder(upgradedDb);
    const spy = vi.spyOn(qb, 'getAllNodeNames');
    const sub = qb.findNodesByNameSubstring('Order', { kinds: ['class', 'method'], limit: 10 });
    expect(sub.map((r) => r.node.name)).toContain('OrderDispatcher');
    const fuzzy = qb.searchNodes('OrderDispatcer');
    expect(fuzzy.map((r) => r.node.name)).toContain('OrderDispatcher');
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('MCP default tools: avoids downward virtual explosion in callers, ignores C++ forward decls in refs, strips C param comments, and uses getFileCount in getTools', async () => {
    vi.stubEnv('CODEGRAPH_MCP_TOOLS', '');
    const derivedDecls = Array.from({ length: 10 }, (_, i) => `
class DerivedDev${i} : public BaseDev {
public:
  void dev_start() override {}
};
`).join('\n');
    writeFiles({
      'include/fwd.h': `
namespace demo {
class ServiceCore;
}
`,
      'include/service.h': `
namespace demo {
class ServiceCore {
public:
  ServiceCore() {}
  int ping() { return 1; }
};
}
`,
      'src/use_service.cpp': `
#include "../include/service.h"
int call_service() {
  demo::ServiceCore *svc = new demo::ServiceCore();
  return svc->ping();
}
`,
      'include/dev.h': `
class BaseDev {
public:
  virtual void dev_start() {}
};
${derivedDecls}
inline void boot_dev(BaseDev *d) { d->dev_start(); }
inline void direct_sub(DerivedDev0 *d) { d->dev_start(); }
`,
      'src/engine.c': `
typedef struct EngineCtx EngineCtx;
static int step_impl(EngineCtx*);
int step_entry(EngineCtx *ctx) {
  return step_impl(ctx);
}
static int step_impl( EngineCtx *p /* runtime ctx */ ) {
  return p ? 1 : 0;
}
`,
    });

    cg = await CodeGraph.init(root, { index: true });
    const tools = new ToolHandler(cg);

    // 1. getTools() uses lightweight getFileCount() instead of full getStats().
    const statsSpy = vi.spyOn(cg, 'getStats');
    const fileCountSpy = vi.spyOn(cg, 'getFileCount');
    const listed = tools.getTools();
    expect(listed.map((t) => t.name)).toContain('explore');
    expect(fileCountSpy).toHaveBeenCalledTimes(1);
    expect(statsSpy).not.toHaveBeenCalled();

    // 2. callers on a base virtual method does NOT expand downward into derived overrides,
    //    while callers on a derived override DOES expand upward to include base virtual callers.
    const baseCallers = await tools.execute('callers', { symbol: 'BaseDev::dev_start' });
    const baseText = (baseCallers.content || []).map((c) => c.text || '').join('\n');
    expect(baseText).toContain('boot_dev');
    expect(baseText).not.toMatch(/Virtual dispatch family expanded/i);

    const derivedCallers = await tools.execute('callers', { symbol: 'DerivedDev0::dev_start' });
    const derivedText = (derivedCallers.content || []).map((c) => c.text || '').join('\n');
    expect(derivedText).toContain('boot_dev');
    expect(derivedText).toContain('direct_sub');
    expect(derivedText).toMatch(/Virtual dispatch family expanded/i);

    // 3. refs on a C++ class ignores forward declarations (`include/fwd.h`) instead of reporting ambiguity.
    const refsRes = await tools.execute('refs', { symbol: 'ServiceCore' });
    const refsText = (refsRes.content || []).map((c) => c.text || '').join('\n');
    expect(refsText).not.toContain('Ambiguous relationship target');
    expect(refsText).toContain('use_service.cpp');

    // 4. call_path pairs a C forward declaration (`step_impl(EngineCtx*)`) with its
    //    comment-annotated definition (`step_impl( EngineCtx *p /* runtime ctx */ )`).
    const pathRes = await tools.execute('call_path', {
      from: { symbol: 'step_entry' },
      to: { symbol: 'step_impl' },
    });
    const pathText = (pathRes.content || []).map((c) => c.text || '').join('\n');
    expect(pathText).not.toContain('Ambiguous relationship target');
    expect(pathText).toContain('step_entry');
    expect(pathText).toContain('step_impl');
  });
});
