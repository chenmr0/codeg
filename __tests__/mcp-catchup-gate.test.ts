/**
 * MCP catch-up defaults to nonblocking queries with a project-wide stale
 * warning. An explicit positive interaction budget enables one shared wait
 * for the engine's post-open filesystem reconcile.
 *
 * Background: `MCPEngine.catchUpSync()` fires `cg.sync()` in the background.
 * Before this fix it was fire-and-forget — a tool call could race past it
 * and return rows for files that no longer exist on disk. The per-file
 * staleness banner (`withStalenessNotice`) couldn't help, because
 * `getPendingFiles()` is populated by the watcher, not by catch-up.
 *
 * `catchUpSync()` pushes its promise into the `ToolHandler` via
 * `setCatchUpGate(p)`. These tests exercise the shared gate directly,
 * including completion, timeout, concurrency, and failure semantics.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import CodeGraph from '../src/index';
import {
  MCP_CATCH_UP_DEFAULT_BUDGET_MS,
  resolveMcpCatchUpBudgetMs,
  ToolHandler,
} from '../src/mcp/tools';

describe('MCP catch-up gate', () => {
  let testDir: string;
  let cg: CodeGraph;
  let handler: ToolHandler;

  beforeEach(async () => {
    vi.stubEnv('CODEGRAPH_MCP_CATCHUP_BUDGET_MS', '');
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-catchup-gate-'));
    fs.mkdirSync(path.join(testDir, 'src'));
    fs.writeFileSync(
      path.join(testDir, 'src', 'survivor.ts'),
      'export function survivor() { return 1; }\n' +
      'export function sibling() { return 2; }\n' +
      'export function thirdSymbol() { return 3; }\n',
    );
    fs.writeFileSync(
      path.join(testDir, 'src', 'deleted-later.ts'),
      'export function deletedLater() { return 2; }\n',
    );

    cg = CodeGraph.initSync(testDir, { config: { include: ['**/*.ts'], exclude: [] } });
    await cg.indexAll();
    handler = new ToolHandler(cg);
  });

  afterEach(async () => {
    try { handler.closeAll(); } catch { /* ignore */ }
    try { cg.unwatch(); } catch { /* ignore */ }
    try {
      await cg.whenIdle();
      cg.close();
      await cg.whenIdle();
    } catch { /* ignore */ }
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.useRealTimers();
    if (fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it.each(['single', 'batch', 'sequential', 'concurrent'])('serves %s queries immediately while default catch-up is pending', async mode => {
    // Do not advance fake timers: even a zero-delay timer would keep the
    // query pending. The nonblocking path must not depend on any timer.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let resolveGate!: () => void;
    handler.setCatchUpGate(new Promise<void>(resolve => { resolveGate = resolve; }));
    const names = ['survivor', 'sibling', 'thirdSymbol'];
    const run = async () => {
      if (mode === 'single') return [await handler.execute('search', { query: names[0] })];
      if (mode === 'batch') return [await handler.execute('search', { queries: names })];
      if (mode === 'concurrent') return Promise.all(names.map(query => handler.execute('search', { query })));
      const results = [];
      for (const query of names) results.push(await handler.execute('search', { query }));
      return results;
    };
    const request = run();
    try {
      const results = await Promise.race([
        request,
        new Promise<null>(resolve => setImmediate(() => resolve(null))),
      ]);
      expect(results, 'queries must finish without advancing timers or resolving sync').not.toBeNull();
      for (const result of results!) {
        expect(result.isError).toBeFalsy();
        expect(result.content[0].text).not.toMatch(/⚠️|index refresh/i);
      }
      const status = await handler.execute('status', {});
      expect(status.content[0].text).toContain('Index refresh is still running');
      const text = results!.map(result => result.content[0].text).join('\n');
      for (const name of mode === 'single' ? names.slice(0, 1) : names) expect(text).toContain(name);
    } finally {
      resolveGate();
      await request;
    }
  });

  it('keeps raw-source fallback available for a symbol added during catch-up', async () => {
    handler.setCatchUpGate(new Promise<void>(() => {}));
    fs.appendFileSync(path.join(testDir, 'src', 'survivor.ts'),
      'export function addedDuringCatchUp() { return 4; }\n');
    const result = await handler.execute('search', { query: 'addedDuringCatchUp', path: 'src/survivor.ts' });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).not.toMatch(/⚠️|index refresh/i);
    expect(result.content[0].text).toContain('RAW_MATCHES');
    expect(result.content[0].text).toContain('addedDuringCatchUp');
  });

  it('waits before the first tool call when a positive environment budget is configured', async () => {
    vi.stubEnv('CODEGRAPH_MCP_CATCHUP_BUDGET_MS', '1000');
    let gateResolved = false;
    const gate = new Promise<void>((resolve) => {
      setTimeout(() => { gateResolved = true; resolve(); }, 80);
    });
    handler.setCatchUpGate(gate);

    const res = await handler.execute('search', { query: 'survivor' });
    expect(gateResolved).toBe(true);
    expect(res.isError).toBeFalsy();
    expect(res.content[0].text).toMatch(/survivor/);
    expect(res.content[0].text).not.toMatch(/index refresh/i);
  });

  it('clears the shared gate after catch-up completes', async () => {
    let resolveGate!: () => void;
    const gate = new Promise<void>((resolve) => { resolveGate = resolve; });
    handler.setCatchUpGate(gate, 1_000);

    const first = handler.execute('search', { query: 'survivor' });
    resolveGate();
    expect((await first).content[0].text).not.toMatch(/index refresh/i);

    const second = await handler.execute('search', { query: 'survivor' });
    expect(second.content[0].text).not.toMatch(/index refresh/i);
  });

  it('keeps every concurrent request behind the same gate until completion', async () => {
    let resolveGate!: () => void;
    const gate = new Promise<void>((resolve) => { resolveGate = resolve; });
    handler.setCatchUpGate(gate, 1_000);

    let firstDone = false;
    let secondDone = false;
    const first = handler.execute('search', { query: 'survivor' })
      .then((result) => { firstDone = true; return result; });
    const second = handler.execute('search', { query: 'survivor' })
      .then((result) => { secondDone = true; return result; });

    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(firstDone).toBe(false);
    expect(secondDone).toBe(false);

    resolveGate();
    const results = await Promise.all([first, second]);
    expect(results.every((result) => !/index refresh/i.test(result.content[0].text))).toBe(true);
  });

  it('releases after the budget, stays quiet on read tools, reports in status, and lets catch-up continue in background', async () => {
    let resolveGate!: () => void;
    let gateCompleted = false;
    const gate = new Promise<void>((resolve) => {
      resolveGate = () => { gateCompleted = true; resolve(); };
    });
    handler.setCatchUpGate(gate, 0);

    const stale = await handler.execute('search', { query: 'survivor' });
    expect(gateCompleted).toBe(false);
    expect(stale.isError).toBeFalsy();
    expect(stale.content[0].text).not.toMatch(/⚠️|index refresh/i);
    expect(stale.content[0].text).toMatch(/survivor/);

    const statusRunning = await handler.execute('status', {});
    expect(statusRunning.content[0].text).toContain(
      '⚠️ Index refresh is still running; results for recently changed files may be stale.',
    );

    resolveGate();
    await gate;
    const fresh = await handler.execute('search', { query: 'survivor' });
    expect(gateCompleted).toBe(true);
    expect(fresh.content[0].text).not.toMatch(/index refresh/i);
    const statusDone = await handler.execute('status', {});
    expect(statusDone.content[0].text).not.toMatch(/index refresh/i);
  });

  it('removes a deleted file from subsequent queries after background catch-up completes', async () => {
    // Simulate the empty-project / deleted-files startup case: file is in
    // the DB (we indexed it above) but vanishes from disk before the MCP
    // server's first query. Once background catch-up completes, subsequent
    // queries must stop seeing the deleted row.
    fs.unlinkSync(path.join(testDir, 'src', 'deleted-later.ts'));

    // Push the actual catch-up sync as the gate — same flow the MCP engine
    // uses (`cg.sync()` returns a Promise<SyncResult>, the wrapper voids it).
    const sync = cg.sync().then(() => undefined);
    handler.setCatchUpGate(sync);
    await sync;

    const res = await handler.execute('search', { query: 'deletedLater' });
    expect(res.isError).toBeFalsy();
    const text = res.content[0].text;
    expect(text).not.toMatch(/src\/deleted-later\.ts/);
  });

  it('catch-up that converges the project to 0 files clears all rows', async () => {
    // Every source file is gone between sessions. Background reconcile still
    // drains the database even though queries no longer wait for it.
    fs.unlinkSync(path.join(testDir, 'src', 'survivor.ts'));
    fs.unlinkSync(path.join(testDir, 'src', 'deleted-later.ts'));

    const sync = cg.sync().then(() => undefined);
    handler.setCatchUpGate(sync);
    await sync;

    const res = await handler.execute('search', { query: 'survivor' });
    expect(res.isError).toBeFalsy();
    expect(cg.getStats().fileCount).toBe(0);
  });

  it('keeps a rejected catch-up visible in status without spamming read tools or breaking calls', async () => {
    // A catch-up sync failure (lock contention, transient FS error) must
    // not poison tool dispatch or spam global banners on ordinary read calls;
    // `status` remains the explicit observability surface.
    handler.setCatchUpGate(Promise.reject(new Error('simulated sync failure')));

    const res = await handler.execute('search', { query: 'survivor' });
    expect(res.isError).toBeFalsy();
    expect(res.content[0].text).not.toMatch(/⚠️|startup index refresh|simulated sync failure/i);
    expect(res.content[0].text).toMatch(/survivor/);

    const status = await handler.execute('status', {});
    expect(status.content[0].text).toMatch(/startup index refresh was incomplete/i);
    expect(status.content[0].text).toContain('simulated sync failure');

    // A later retry generation replaces the conservative failure state.
    handler.setCatchUpGate(Promise.resolve());
    const recoveredStatus = await handler.execute('status', {});
    expect(recoveredStatus.content[0].text).not.toMatch(/index refresh/i);
  });

  it('validates the environment budget and permits an explicit zero budget', () => {
    expect(MCP_CATCH_UP_DEFAULT_BUDGET_MS).toBe(0);
    expect(resolveMcpCatchUpBudgetMs(undefined)).toBe(MCP_CATCH_UP_DEFAULT_BUDGET_MS);
    expect(resolveMcpCatchUpBudgetMs('')).toBe(MCP_CATCH_UP_DEFAULT_BUDGET_MS);
    expect(resolveMcpCatchUpBudgetMs('invalid')).toBe(MCP_CATCH_UP_DEFAULT_BUDGET_MS);
    expect(resolveMcpCatchUpBudgetMs('-1')).toBe(MCP_CATCH_UP_DEFAULT_BUDGET_MS);
    expect(resolveMcpCatchUpBudgetMs('60001')).toBe(MCP_CATCH_UP_DEFAULT_BUDGET_MS);
    expect(resolveMcpCatchUpBudgetMs('0')).toBe(0);
    expect(resolveMcpCatchUpBudgetMs('2500')).toBe(2_500);
  });

  it('omits status refresh notice when catch-up finishes with zero changes while status is in flight', async () => {
    let resolveGate!: (outcome: { changedFiles: number; nodesUpdated: number }) => void;
    const gate = new Promise<{ changedFiles: number; nodesUpdated: number }>((resolve) => {
      resolveGate = resolve;
    });
    handler.setCatchUpGate(gate, 0);

    let enteredQuery!: () => void;
    let releaseQuery!: () => void;
    const queryEntered = new Promise<void>((r) => { enteredQuery = r; });
    const queryRelease = new Promise<void>((r) => { releaseQuery = r; });
    const origGetCode = CodeGraph.prototype.getCode;
    vi.spyOn(CodeGraph.prototype, 'getCode').mockImplementationOnce(async function (this: CodeGraph, ...args) {
      enteredQuery();
      await queryRelease;
      return origGetCode.apply(this, args);
    });

    const pendingReq = handler.execute('node', { symbol: 'survivor', includeCode: true });
    await queryEntered;
    resolveGate({ changedFiles: 0, nodesUpdated: 0 });
    await gate;
    releaseQuery();

    const res = await pendingReq;
    expect(res.isError).toBeFalsy();
    expect(res.content[0].text).toContain('survivor');
    expect(res.content[0].text).not.toMatch(/⚠️|index refresh/i);
    const status = await handler.execute('status', {});
    expect(status.content[0].text).not.toMatch(/index refresh/i);
  });

  it('keeps read tools clean even when catch-up finishes with real changes while a query is in flight', async () => {
    let resolveGate!: (outcome: { changedFiles: number; nodesUpdated: number }) => void;
    const gate = new Promise<{ changedFiles: number; nodesUpdated: number }>((resolve) => {
      resolveGate = resolve;
    });
    handler.setCatchUpGate(gate, 0);

    let enteredQuery!: () => void;
    let releaseQuery!: () => void;
    const queryEntered = new Promise<void>((r) => { enteredQuery = r; });
    const queryRelease = new Promise<void>((r) => { releaseQuery = r; });
    const origGetCode = CodeGraph.prototype.getCode;
    vi.spyOn(CodeGraph.prototype, 'getCode').mockImplementationOnce(async function (this: CodeGraph, ...args) {
      enteredQuery();
      await queryRelease;
      return origGetCode.apply(this, args);
    });

    const pendingReq = handler.execute('node', { symbol: 'survivor', includeCode: true });
    await queryEntered;
    resolveGate({ changedFiles: 1, nodesUpdated: 2 });
    await gate;
    releaseQuery();

    const res = await pendingReq;
    expect(res.isError).toBeFalsy();
    expect(res.content[0].text).toContain('survivor');
    expect(res.content[0].text).not.toMatch(/⚠️|index refresh/i);
  });
});
