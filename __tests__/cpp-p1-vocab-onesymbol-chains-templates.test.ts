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
});
