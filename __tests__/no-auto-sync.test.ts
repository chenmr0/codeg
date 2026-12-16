import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import CodeGraph from '../src/index';
import { MCPEngine } from '../src/mcp/engine';
import { offerWatchFallback } from '../src/installer';
import { isSyncHookInstalled } from '../src/sync/git-hooks';

describe('CODEGRAPH_NO_AUTO_SYNC=1 manual-sync-only mode', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-no-auto-sync-'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('skips MCP watcher and startup catch-up while still allowing manual sync', async () => {
    fs.mkdirSync(path.join(dir, 'src'));
    const srcFile = path.join(dir, 'src', 'app.c');
    fs.writeFileSync(srcFile, 'int alpha_v1(void) { return 1; }\n');

    const initCg = await CodeGraph.init(dir, { index: true });
    initCg.close();
    await initCg.whenIdle();

    // Edit source on disk while no server is running.
    fs.writeFileSync(srcFile, 'int alpha_v2(void) { return 2; }\n');

    vi.stubEnv('CODEGRAPH_NO_AUTO_SYNC', '1');
    vi.stubEnv('CODEGRAPH_FORCE_WATCH', '1');

    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const cg = await CodeGraph.open(dir);
    const syncSpy = vi.spyOn(cg, 'sync');
    const engine = new MCPEngine({ watch: true, catchUp: true });
    try {
      const internal = engine as unknown as {
        cg: CodeGraph;
        projectPath: string;
        startWatching: () => void;
        catchUpSync: () => void;
      };
      internal.cg = cg;
      internal.projectPath = dir;
      engine.getToolHandler().setDefaultCodeGraph(cg);

      internal.startWatching();
      internal.catchUpSync();

      expect(cg.isWatching()).toBe(false);
      expect(syncSpy).not.toHaveBeenCalled();
      // Startup catch-up was skipped: index still reflects V1, not V2.
      expect(cg.getNodesByName('alpha_v1').length).toBeGreaterThan(0);
      expect(cg.getNodesByName('alpha_v2').length).toBe(0);

      const status = await engine.getToolHandler().execute('status', {});
      const statusText = status.content.map(c => c.text).join('\n');
      expect(statusText).not.toContain('Index refresh is still running');

      const logs = stderrSpy.mock.calls.map(c => String(c[0])).join('');
      expect(logs).toContain('File watcher disabled — CODEGRAPH_NO_AUTO_SYNC=1 is set.');
      expect(logs).toContain('Startup catch-up sync disabled (CODEGRAPH_NO_AUTO_SYNC=1)');
      expect(logs).not.toContain('install the git sync hooks');
    } finally {
      await engine.stopAndDrain();
    }

    // Manual sync still works with CODEGRAPH_NO_AUTO_SYNC=1 set.
    const manualCg = await CodeGraph.open(dir);
    try {
      const result = await manualCg.sync();
      expect(result.filesModified).toBe(1);
      expect(manualCg.getNodesByName('alpha_v2').length).toBeGreaterThan(0);
      expect(manualCg.getNodesByName('alpha_v1').length).toBe(0);
    } finally {
      manualCg.close();
      await manualCg.whenIdle();
    }
  });

  it('preserves default startup catch-up when CODEGRAPH_NO_AUTO_SYNC is unset', async () => {
    fs.mkdirSync(path.join(dir, 'src'));
    const srcFile = path.join(dir, 'src', 'beta.c');
    fs.writeFileSync(srcFile, 'int beta_v1(void) { return 1; }\n');

    const initCg = await CodeGraph.init(dir, { index: true });
    initCg.close();
    await initCg.whenIdle();

    fs.writeFileSync(srcFile, 'int beta_v2(void) { return 2; }\n');

    vi.stubEnv('CODEGRAPH_NO_AUTO_SYNC', '');
    vi.stubEnv('CODEGRAPH_NO_CATCHUP', '');
    vi.stubEnv('CODEGRAPH_NO_WATCH', '1');
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    const cg = await CodeGraph.open(dir);
    const engine = new MCPEngine({ watch: false, catchUp: true });
    try {
      const internal = engine as unknown as {
        cg: CodeGraph;
        projectPath: string;
        catchUpSync: () => void;
      };
      internal.cg = cg;
      internal.projectPath = dir;
      engine.getToolHandler().setDefaultCodeGraph(cg);

      internal.catchUpSync();
      await cg.whenIdle();

      expect(cg.getNodesByName('beta_v2').length).toBeGreaterThan(0);
      expect(cg.getNodesByName('beta_v1').length).toBe(0);
    } finally {
      await engine.stopAndDrain();
    }
  });

  it('prevents offerWatchFallback from installing git hooks under CODEGRAPH_NO_AUTO_SYNC=1', async () => {
    execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });

    const infoMessages: string[] = [];
    const fakeClack = {
      log: {
        info: (msg: string) => infoMessages.push(msg),
        warn: vi.fn(),
        success: vi.fn(),
        error: vi.fn(),
      },
      select: vi.fn(),
      isCancel: () => false,
    } as unknown as typeof import('@clack/prompts');

    vi.stubEnv('CODEGRAPH_NO_AUTO_SYNC', '1');
    await offerWatchFallback(fakeClack, dir, { yes: true });
    expect(isSyncHookInstalled(dir)).toBe(false);
    expect(fakeClack.select).not.toHaveBeenCalled();
    expect(infoMessages.join('\n')).toContain('CODEGRAPH_NO_AUTO_SYNC=1');

    // Control check: without CODEGRAPH_NO_AUTO_SYNC, CODEGRAPH_NO_WATCH=1 + yes keeps existing fallback behavior.
    vi.stubEnv('CODEGRAPH_NO_AUTO_SYNC', '');
    vi.stubEnv('CODEGRAPH_NO_WATCH', '1');
    await offerWatchFallback(fakeClack, dir, { yes: true });
    expect(isSyncHookInstalled(dir)).toBe(true);
  });
});
