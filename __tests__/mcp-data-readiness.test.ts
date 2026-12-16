import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import CodeGraph from '../src/index';
import { ToolHandler } from '../src/mcp/tools';
import { MCPEngine } from '../src/mcp/engine';
import { __emitWatchEventForTests } from '../src/sync/watcher';
import { DatabaseConnection } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { PortableCoordinator } from '../src/sync/portable/protocol';
import { createDirectory, getCodeGraphDir } from '../src/directory';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
}

/** These cases deliberately exercise the raw extraction/resolution core: their
 * private-stage stubs belong to one long-lived core object, not to the portable
 * facade which creates fresh admitted writers for each operation. */
function rawCore(root: string): CodeGraph {
  createDirectory(root);
  const directory = getCodeGraphDir(root);
  const db = DatabaseConnection.initialize(path.join(directory, 'codegraph.db'));
  try { return new (CodeGraph as any)(db, new QueryBuilder(db.getDb()), root, false, false, false, directory); }
  catch (error) { db.close(); throw error; }
}

describe('raw core MCP data readiness during a real refresh', () => {
  let folder: string;
  let cg: CodeGraph;
  let handler: ToolHandler;
  const releases: Array<() => void> = [];
  const work: Array<Promise<unknown>> = [];
  const internal = () => cg as any;
  const text = async (tool: string, args: Record<string, unknown>) => {
    const response = await handler.execute(tool, args);
    expect(response.isError, response.content.map(c => c.text).join('\n')).toBeFalsy();
    return response.content.map(c => c.text).join('\n');
  };
  const edit = () => fs.appendFileSync(path.join(folder, 'api.c'), '\nint added(void) { return 7; }\n');
  function pause(object: any, method: string) {
    const entered = deferred(), release = deferred();
    const original = object[method].bind(object);
    vi.spyOn(object, method).mockImplementationOnce(async (...args: any[]) => {
      entered.resolve();
      await release.promise;
      return original(...args);
    });
    releases.push(release.resolve);
    return { entered: entered.promise, release: release.resolve };
  }
  function pauseNextReaderCode() {
    const entered = deferred(), release = deferred();
    const original = CodeGraph.prototype.getCode;
    vi.spyOn(CodeGraph.prototype, 'getCode').mockImplementationOnce(async function (this: CodeGraph, ...args) {
      entered.resolve(); await release.promise;
      return original.apply(this, args);
    });
    releases.push(release.resolve);
    return { entered: entered.promise, release: release.resolve };
  }
  function sync() {
    const p = cg.sync();
    work.push(p);
    handler.setCatchUpGate(p.then(result => {
      if (result.complete === false) throw new Error('incomplete refresh');
    }));
    return p;
  }
  async function watchEventsOnly() {
    cg.watch({ inertForTests: true, debounceMs: 60_000 }); await cg.waitUntilWatcherReady();
    // This suite controls the refresh boundary explicitly. The existing
    // staleness suite covers the real debounce/automatic-sync lifecycle.
    vi.spyOn(internal().watcher, 'scheduleSync').mockImplementation(() => {});
  }

  beforeEach(async () => {
    vi.stubEnv('CODEGRAPH_MCP_CATCHUP_BUDGET_MS', '0');
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-readiness-'));
    fs.writeFileSync(path.join(folder, 'api.h'), 'int target(int value);\nint declaration_only(int value);\n');
    fs.writeFileSync(path.join(folder, 'api.c'), '#include "api.h"\nint target(int value) { return value; }\n');
    fs.writeFileSync(path.join(folder, 'caller.c'), '#include "api.h"\nint caller(void) { return target(1); }\n');
    cg = rawCore(folder);
    expect(cg.isPortableStorage()).toBe(false);
    expect((await cg.indexAll()).complete).toBe(true);
    handler = new ToolHandler(cg);
  });
  afterEach(async () => {
    releases.splice(0).forEach(release => release());
    await Promise.allSettled(work.splice(0));
    cg?.unwatch();
    handler?.closeAll();
    if (cg) { await cg.whenIdle(); cg.close(); await cg.whenIdle(); }
    vi.restoreAllMocks(); vi.unstubAllEnvs();
    if (folder) fs.rmSync(folder, { recursive: true, force: true });
  });

  it('keeps read tools quiet while guarding absence claims and reporting phased readiness in status', async () => {
    edit();
    const extraction = pause(internal().orchestrator, 'sync');
    const resolution = pause(internal().resolver, 'resolveFilesAndPersist');
    const p = sync();
    await extraction.entered;
    expect(cg.getIndexDataReadiness()).toMatchObject({ symbolsReady: false, relationshipsReady: false });
    expect(await text('search', { query: 'target' })).not.toMatch(/⚠️|Index refresh is still running/);
    const statusExtracting = await text('status', {});
    expect(statusExtracting).toContain('**Symbol data:** not ready');
    expect(statusExtracting).toContain('**Refresh:** running');
    extraction.release();
    await resolution.entered;
    expect(cg.getIndexDataReadiness()).toMatchObject({ symbolsReady: true, relationshipsReady: false });
    const search = await text('search', { queries: ['added', 'target', 'declaration_only'] });
    expect(search).toContain('added');
    expect(search).not.toMatch(/⚠️|no indexed definition|authoritative for the current index/i);
    const node = await text('node', { symbol: 'declaration_only', includeCode: true });
    expect(node).toContain('declaration_only');
    expect(node).not.toMatch(/⚠️|Declaration \/ Definition|authoritative/i);
    const outline = await text('node', { file: 'api.h', symbolsOnly: true });
    expect(outline).not.toMatch(/⚠️|used by|no other indexed file depends/i);
    const callers = await text('callers', { symbol: 'target' });
    expect(callers).not.toContain('⚠️');
    expect(callers).not.toContain('No callers found');
    const zeroCallers = await text('callers', { symbol: 'declaration_only' });
    expect(zeroCallers).toContain('this is not a completed absence check');
    expect(zeroCallers).not.toContain('⚠️');
    const explicit = await text('node', { symbol: 'declaration_only', includeRelations: true });
    expect(explicit).toContain('Declaration/definition relationships are not ready; absence has not been established.');
    expect(explicit).not.toContain('⚠️');
    expect(explicit).not.toContain('Treat this as authoritative');
    const statusResolving = await text('status', {});
    expect(statusResolving).toContain('**Symbol data:** ready');
    expect(statusResolving).toContain('**Relationship data:** not ready');
    resolution.release(); await p;
    expect(await text('callers', { symbol: 'target' })).not.toContain('⚠️');
    expect(await text('node', { symbol: 'declaration_only' })).toContain('No indexed definition found');
  });

  it('clears status pending flags during maintenance without prematurely completing sync', async () => {
    edit(); const maintenance = pause(internal().db, 'runMaintenance');
    const p = sync(); await maintenance.entered;
    expect(cg.isIndexing()).toBe(true);
    expect(cg.getIndexDataReadiness()).toMatchObject({ symbolsReady: true, relationshipsReady: true });
    expect(await text('callers', { symbol: 'target' })).not.toContain('⚠️');
    expect(await text('node', { symbol: 'declaration_only', includeRelations: true })).not.toContain('⚠️');
    expect(await text('status', {})).toContain('**Relationship data:** ready');
    expect(await text('status', {})).not.toContain('**Refresh:** running');
    maintenance.release(); expect((await p).complete).toBe(true);
  });

  it('does not advertise symbol readiness before a late co-importer re-extraction', async () => {
    edit();
    const original = internal().orchestrator.sync.bind(internal().orchestrator);
    vi.spyOn(internal().orchestrator, 'sync').mockImplementationOnce(async (...args: any[]) => ({
      ...await original(...args), failedRewireSourceFiles: ['caller.c'],
    }));
    const fallback = pause(internal().orchestrator, 'indexFile');
    const p = sync(); await fallback.entered;
    expect(cg.getIndexDataReadiness()?.symbolsReady).toBe(false);
    expect(await text('search', { query: 'added' })).not.toContain('⚠️');
    expect(await text('status', {})).toContain('**Symbol data:** not ready');
    fallback.release(); expect((await p).complete).toBe(true);
    expect(cg.getIndexDataReadiness()?.symbolsReady).toBe(true);
  });

  it('revokes readiness on another watcher event, even in the same millisecond', async () => {
    await watchEventsOnly();
    vi.spyOn(Date, 'now').mockReturnValue(123456);
    edit(); __emitWatchEventForTests(folder, 'api.c');
    const resolution = pause(internal().resolver, 'resolveFilesAndPersist');
    const p = sync(); await resolution.entered;
    expect(cg.getIndexDataReadiness()?.symbolsReady).toBe(true);
    fs.appendFileSync(path.join(folder, 'api.c'), '\nint later(void) { return 8; }\n');
    __emitWatchEventForTests(folder, 'api.c');
    expect(cg.getIndexDataReadiness()?.symbolsReady).toBe(false);
    expect(await text('search', { query: 'added' })).toContain('api.c');
    expect(await text('search', { query: 'added' })).not.toContain('⚠️');
    expect(await text('status', {})).toContain('**Symbol data:** not ready');
    resolution.release(); await p;
  });

  it('keeps concurrent symbol and relationship requests isolated', async () => {
    edit(); const resolution = pause(internal().resolver, 'resolveFilesAndPersist');
    const p = sync(); await resolution.entered;
    // Native facades live only for their request, so intercept the next
    // reader's source read rather than relying on a permanent idle cache.
    const source = pauseNextReaderCode();
    const node = text('node', { symbol: 'added', includeCode: true });
    await source.entered;
    const callers = await text('callers', { symbol: 'declaration_only' });
    expect(callers).toContain('this is not a completed absence check');
    expect(callers).not.toContain('⚠️');
    source.release(); expect(await node).not.toContain('⚠️');
    resolution.release(); await p;
  });

  it('rechecks readiness after an awaited source read and surfaces per-file note when edited file is referenced', async () => {
    await watchEventsOnly();
    // Native facades live only for their request, so intercept the next
    // reader's source read rather than relying on a permanent idle cache.
    const source = pauseNextReaderCode();
    const request = text('node', { symbol: 'target', file: 'api.c', includeCode: true });
    await source.entered;
    edit(); __emitWatchEventForTests(folder, 'api.c');
    source.release();
    const result = await request;
    expect(result).toContain('> Note:');
    expect(result).toContain('api.c');
    expect(result).not.toContain('⚠️');
  });

  it('keeps relationship absence guards and status reporting after a nonthrowing incomplete synthesis result', async () => {
    edit();
    vi.spyOn(internal().resolver, 'synthesizeIncrementalCCpp').mockRejectedValueOnce(new Error('test synthesis failure'));
    const result = await sync();
    expect(result.complete).toBe(false);
    expect(cg.getIndexDataReadiness()).toMatchObject({ symbolsReady: true, relationshipsReady: false });
    expect(await text('search', { query: 'added' })).not.toContain('⚠️');
    expect(await text('callers', { symbol: 'target' })).not.toContain('⚠️');
    expect(await text('callers', { symbol: 'declaration_only' })).toContain('this is not a completed absence check');
    expect(await text('status', {})).toContain('**Relationship data:** not ready');
  });

  it('MCP engine retains status failure reporting for complete:false without spamming read tools', async () => {
    const engine = new MCPEngine({ watch: false });
    (engine as any).cg = cg;
    (engine as any).toolHandler = handler;
    vi.spyOn(cg, 'sync').mockResolvedValueOnce({
      complete: false, filesChecked: 3, filesAdded: 0, filesModified: 0,
      filesRemoved: 0, nodesUpdated: 0, durationMs: 1,
    });
    (engine as any).catchUpSync();
    await new Promise(resolve => setImmediate(resolve));
    expect(await text('search', { query: 'target' })).not.toMatch(/⚠️|Startup index refresh/);
    expect(await text('status', {})).toMatch(/Startup index refresh was incomplete|\*\*Refresh:\*\* incomplete/);
  });

  it('also publishes symbol readiness during full indexing', async () => {
    edit(); const resolution = pause(cg, 'resolveReferencesBatchedLocked');
    const p = cg.indexAll({ force: true }); work.push(p);
    handler.setCatchUpGate(p.then(() => undefined));
    await resolution.entered;
    expect(cg.getIndexDataReadiness()).toMatchObject({ symbolsReady: true, relationshipsReady: false });
    expect(await text('search', { query: 'added' })).not.toContain('⚠️');
    expect(await text('callers', { symbol: 'declaration_only' })).toContain('this is not a completed absence check');
    expect(await text('status', {})).toContain('**Relationship data:** not ready');
    resolution.release(); expect((await p).complete).toBe(true);
  });

  it('does not certify node data when cross-file finalization reports errors', async () => {
    edit();
    const failure = vi.spyOn(internal().resolver, 'hasPostExtractErrors').mockReturnValue(true);
    const resolution = pause(internal().resolver, 'resolveFilesAndPersist');
    const p = sync(); await resolution.entered;
    expect(cg.getIndexDataReadiness()?.symbolsReady).toBe(false);
    expect(await text('search', { query: 'added' })).not.toContain('⚠️');
    expect(await text('status', {})).toContain('**Symbol data:** not ready');
    failure.mockRestore(); resolution.release(); await p;
  });

  it('does not certify a scoped refresh that omits already pending files', async () => {
    await watchEventsOnly();
    edit(); __emitWatchEventForTests(folder, 'api.c');
    fs.appendFileSync(path.join(folder, 'caller.c'), '\nint outside_scope(void) { return 9; }\n');
    __emitWatchEventForTests(folder, 'caller.c');
    const resolution = pause(internal().resolver, 'resolveFilesAndPersist');
    const p = cg.sync({ paths: ['api.c'] }); work.push(p);
    handler.setCatchUpGate(p.then(() => undefined));
    await resolution.entered;
    expect(cg.getIndexDataReadiness()?.symbolsReady).toBe(false);
    expect(await text('search', { query: 'outside_scope' })).not.toContain('⚠️');
    expect(await text('status', {})).toContain('**Symbol data:** not ready');
    resolution.release(); await p;
  });

  it('does not let an old completed proof hide a later persisted incomplete index', async () => {
    internal().queries.setMetadata('index_completeness', 'incomplete');
    internal().queries.setMetadata('index_diagnostics', JSON.stringify([
      { code: 'synthesis_failed', severity: 'error', message: 'another refresh failed' },
    ]));
    expect(cg.getIndexDataReadiness()).toMatchObject({ symbolsReady: false, relationshipsReady: false });
    expect(await text('search', { query: 'target' })).not.toContain('⚠️');
    expect(await text('status', {})).toContain('**Symbol data:** not ready');
  });

  it('does not attach one project refresh state to a different project', async () => {
    const other = path.join(folder, 'other'); fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, 'other.c'), 'int separate(void) { return 1; }\n');
    const separate = rawCore(other); await separate.indexAll();
    // ToolHandler's lazy CommonJS opener is exercised by compiled integration
    // tests; retain the real TS graph here instead of requiring TS through CJS.
    (handler as any).projectCache.set(other, separate);
    handler.setCatchUpGate(new Promise<void>(() => {}));
    expect(await text('search', { query: 'separate', projectPath: other })).not.toContain('⚠️');
    expect(await text('status', { projectPath: other })).not.toContain('Index refresh is still running');
  });

  it('does not resurrect an old ready state when the watcher stops or restarts', async () => {
    await watchEventsOnly();
    edit(); __emitWatchEventForTests(folder, 'api.c');
    expect(cg.getIndexDataReadiness()?.symbolsReady).toBe(false);
    cg.unwatch();
    expect(cg.getIndexDataReadiness()?.symbolsReady).toBe(false);
    expect(await text('search', { query: 'target' })).not.toContain('⚠️');
    expect(await text('status', {})).toContain('**Symbol data:** not ready');
    await watchEventsOnly();
    expect(cg.getIndexDataReadiness()?.symbolsReady).toBe(false);
    expect((await cg.sync()).complete).toBe(true);
    expect(cg.getIndexDataReadiness()?.symbolsReady).toBe(true);
  });

  it('guards relationship absence while keeping positive hits quiet during watcher debounce', async () => {
    await watchEventsOnly();
    fs.writeFileSync(path.join(folder, 'caller.c'), 'int caller(void) { return 0; }\n');
    __emitWatchEventForTests(folder, 'caller.c');
    expect(cg.isIndexing()).toBe(false);
    const result = await text('callers', { symbol: 'target' });
    expect(result).toContain('caller'); // retain the partial graph
    expect(result).toContain('> Note:'); // caller.c is referenced and pending
    expect(result).toContain('caller.c');
    expect(result).not.toContain('⚠️');
    expect(await text('callers', { symbol: 'declaration_only' })).toContain('this is not a completed absence check');
  });
});


describe('portable facade public MCP readiness contract', () => {
  let folder: string;
  let cg: CodeGraph;
  let handler: ToolHandler;
  beforeEach(() => {
    vi.stubEnv('CODEGRAPH_MCP_CATCHUP_BUDGET_MS', '0');
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-portable-readiness-'));
    fs.writeFileSync(path.join(folder, 'api.c'), 'int target(void) { return 1; }\n');
    cg = CodeGraph.initSync(folder);
    expect(cg.isPortableStorage()).toBe(true);
    handler = new ToolHandler(cg);
  });
  afterEach(async () => {
    cg?.unwatch(); handler?.closeAll();
    if (cg) { await cg.whenIdle(); cg.close(); await cg.whenIdle(); }
    vi.restoreAllMocks(); vi.unstubAllEnvs();
    if (folder) fs.rmSync(folder, { recursive: true, force: true });
  });
  async function text(tool: string, args: Record<string, unknown>) {
    const response = await handler.execute(tool, args);
    expect(response.isError, response.content.map(item => item.text).join('\n')).toBeFalsy();
    return response.content.map(item => item.text).join('\n');
  }

  it('exposes active-writer readiness through public indexing progress and keeps its completed proof', async () => {
    const observations: Array<{ phase: string; state: ReturnType<CodeGraph['getIndexDataReadiness']> }> = [];
    const result = await cg.indexAll({ onProgress(progress) {
      observations.push({ phase: progress.phase, state: cg.getIndexDataReadiness() });
    } });
    expect(result.complete).toBe(true);
    expect(observations.some(item => item.phase === 'parsing' && item.state?.symbolsReady === false)).toBe(true);
    expect(observations.some(item => item.state?.symbolsReady === true && item.state.relationshipsReady === false)).toBe(true);
    expect(cg.getIndexDataReadiness()).toMatchObject({ symbolsReady: true, relationshipsReady: true });
    expect(await text('search', { query: 'target' })).not.toContain('⚠️');
    expect(await text('status', {})).not.toContain('⚠️');
  });

  it('adopts an externally completed revision without keeping the previous generation stale', async () => {
    await cg.indexAll();
    const previous = cg.getIndexDataReadiness()!.generation;
    const other = await CodeGraph.open(folder);
    try {
      fs.appendFileSync(path.join(folder, 'api.c'), 'int external(void) { return 3; }\n');
      expect((await other.sync({ adaptive: false })).complete).toBe(true);
    } finally { other.close(); await other.whenIdle(); }
    expect(cg.getIndexDataReadiness()).toMatchObject({ symbolsReady: true, relationshipsReady: true });
    expect(cg.getIndexDataReadiness()!.generation).toBeGreaterThan(previous);
    expect(await text('search', { query: 'external' })).not.toContain('⚠️');
  });

  it('does not adopt persisted completion while another writer holds the new revision', async () => {
    await cg.indexAll();
    const coordinator = new PortableCoordinator(getCodeGraphDir(folder));
    const writer = coordinator.acquireWriter();
    try {
      coordinator.markMutation();
      expect(cg.getIndexDataReadiness()).toMatchObject({ symbolsReady: false, relationshipsReady: false });
    } finally { writer.release(); }
    expect(cg.getIndexDataReadiness()).toMatchObject({ symbolsReady: true, relationshipsReady: true });
  });

  it('does not revive the old completed proof between planning and the local sync writer', async () => {
    await cg.indexAll();
    const previous = cg.getIndexDataReadiness()!.generation;
    fs.appendFileSync(path.join(folder, 'api.c'), 'int planned(void) { return 4; }\n');
    const observations: Array<ReturnType<CodeGraph['getIndexDataReadiness']>> = [];
    const result = await cg.sync({ onAdaptiveDecision() {
      observations.push(cg.getIndexDataReadiness());
    } });
    expect(observations.length).toBeGreaterThan(0);
    for (const readiness of observations) {
      expect(readiness?.symbolsReady).not.toBe(true);
      expect(readiness?.relationshipsReady).not.toBe(true);
      if (readiness) expect(readiness.generation).toBe(previous);
    }
    expect(result.complete).toBe(true);
    expect(cg.getIndexDataReadiness()).toMatchObject({ symbolsReady: true, relationshipsReady: true });
  });

  it('rejects persisted complete status with outstanding diagnostics', async () => {
    await cg.indexAll();
    const coordinator = new PortableCoordinator(getCodeGraphDir(folder));
    const writer = coordinator.acquireWriter();
    try {
      coordinator.markMutation();
      const raw = CodeGraph.openPortableRaw(folder, cg.getDatabaseFilePath(), false);
      try {
        (raw as any).queries.setMetadata('index_diagnostics', JSON.stringify([
          { severity: 'error', code: 'unverified_fixture', message: 'Outstanding coverage problem' },
        ]));
        expect(raw.getIndexCompleteness().status).toBe('complete');
        expect(raw.hasPortableCompletionProof()).toBe(false);
      } finally { raw.close(); await raw.whenIdle(); }
    } finally { writer.release(); }
    expect(cg.getIndexDataReadiness()).toMatchObject({ symbolsReady: false, relationshipsReady: false });
  });

  it('rejects a complete external revision with a different language scope', async () => {
    vi.stubEnv('CODEGRAPH_ALL_LANGUAGES', '0');
    await cg.indexAll();
    const coordinator = new PortableCoordinator(getCodeGraphDir(folder));
    const writer = coordinator.acquireWriter();
    try { coordinator.markMutation(); }
    finally { writer.release(); }
    vi.stubEnv('CODEGRAPH_ALL_LANGUAGES', '1');
    expect(cg.getIndexCompleteness().status).toBe('complete');
    expect(cg.getIndexDataReadiness()).toMatchObject({ symbolsReady: false, relationshipsReady: false });
  });

  it('does not adopt a new revision with pending source reconciliation', async () => {
    await cg.indexAll();
    const coordinator = new PortableCoordinator(getCodeGraphDir(folder));
    const writer = coordinator.acquireWriter();
    try {
      coordinator.markMutation();
      const raw = CodeGraph.openPortableRaw(folder, cg.getDatabaseFilePath(), false);
      try { raw.setPortableCatchup('pending-test'); }
      finally { raw.close(); await raw.whenIdle(); }
    } finally { writer.release(); }
    expect(cg.getIndexDataReadiness()).toMatchObject({ symbolsReady: false, relationshipsReady: false });
  });

  it('revokes a completed proof on a watcher event and does not restore it by stopping or restarting the watcher', async () => {
    expect((await cg.indexAll()).complete).toBe(true);
    await cg.watch({ inertForTests: true, debounceMs: 60_000 });
    await cg.waitUntilWatcherReady();
    fs.appendFileSync(path.join(folder, 'api.c'), 'int later(void) { return 2; }\n');
    __emitWatchEventForTests(folder, 'api.c');
    expect(cg.getIndexDataReadiness()).toMatchObject({ symbolsReady: false, relationshipsReady: false });
    const pending = await text('search', { query: 'target' });
    expect(pending).toContain('> Note:');
    expect(pending).toContain('api.c');
    expect(pending).not.toContain('⚠️');
    cg.unwatch();
    expect(cg.getIndexDataReadiness()).toMatchObject({ symbolsReady: false, relationshipsReady: false });
    expect(await text('search', { query: 'target' })).not.toContain('⚠️');
    expect(await text('status', {})).toContain('**Symbol data:** not ready');
    await cg.watch({ inertForTests: true, debounceMs: 60_000 });
    await cg.waitUntilWatcherReady();
    expect(cg.getIndexDataReadiness()).toMatchObject({ symbolsReady: false, relationshipsReady: false });
    expect((await cg.sync({ adaptive: false })).complete).toBe(true);
    expect(cg.getIndexDataReadiness()).toMatchObject({ symbolsReady: true, relationshipsReady: true });
    expect(await text('search', { query: 'later' })).not.toContain('⚠️');
    expect(await text('search', { query: 'later' })).toContain('later');
  });

  it('retains status failure and absence guards when cold-start catchUpSync fails before mutating the DB', async () => {
    expect((await cg.indexAll()).complete).toBe(true);
    cg.close();
    await cg.whenIdle();

    // Reopen as a brand-new cold PortableFacade (readinessGeneration === 0, lastReadiness === null).
    const cold = await CodeGraph.open(folder);
    const coldHandler = new ToolHandler(cold);
    try {
      const acquireSpy = vi
        .spyOn(PortableCoordinator.prototype, 'acquireWriter')
        .mockImplementationOnce(() => {
          throw new Error('simulated pre-mutation failure');
        });
      const engine = new MCPEngine({ watch: false });
      (engine as any).cg = cold;
      (engine as any).toolHandler = coldHandler;
      (engine as any).catchUpSync();
      // Wait for the rejected catch-up sync to unwind.
      const deadline = Date.now() + 3000;
      while (cold.isIndexing() && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await new Promise((resolve) => setImmediate(resolve));
      expect(acquireSpy).toHaveBeenCalled();

      // Must NOT falsely adopt the unchanged pre-sync revision as ready generation 1.
      expect(cold.getIndexDataReadiness()).toBeNull();

      const search = await coldHandler.execute('search', { query: 'target' });
      expect(search.isError).toBeFalsy();
      expect(search.content[0]!.text).toContain('target');
      expect(search.content[0]!.text).not.toContain('⚠️');

      const zeroCallers = await coldHandler.execute('callers', { symbol: 'target' });
      expect(zeroCallers.isError).toBeFalsy();
      expect(zeroCallers.content[0]!.text).toContain('this is not a completed absence check');

      const status = await coldHandler.execute('status', {});
      expect(status.isError).toBeFalsy();
      expect(status.content[0]!.text).toContain('Startup index refresh was incomplete');
      expect(status.content[0]!.text).toContain('simulated pre-mutation failure');

      // A subsequent external publication advances the revision and allows readiness recovery.
      const other = await CodeGraph.open(folder);
      try {
        fs.appendFileSync(path.join(folder, 'api.c'), 'int recovered_after_failure(void) { return 9; }\n');
        expect((await other.sync({ adaptive: false })).complete).toBe(true);
      } finally {
        other.close();
        await other.whenIdle();
      }
      expect(cold.getIndexDataReadiness()).toMatchObject({ symbolsReady: true, relationshipsReady: true });
      // Explicit retry catch-up gate also clears the failed status entry cleanly.
      coldHandler.setCatchUpGate(Promise.resolve());
      const recoveredStatus = await coldHandler.execute('status', {});
      expect(recoveredStatus.content[0]!.text).not.toMatch(/incomplete|simulated pre-mutation failure/i);
    } finally {
      coldHandler.closeAll();
      cold.unwatch();
      await cold.whenIdle();
      cold.close();
      await cold.whenIdle();
    }
  });
});
