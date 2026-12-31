import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import CodeGraph from '../src';
import { DatabaseConnection, getDatabasePath } from '../src/db';
import { findNearestCodeGraphRoot, getCodeGraphDir, isInitialized, removeDirectory } from '../src/directory';
import { getDaemonPidPath, getDaemonSocketPath } from '../src/mcp/daemon-paths';

describe('WX database isolation', () => {
  let root: string;
  let legacy: string;
  let preferred: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-path-compat-'));
    legacy = path.join(root, '.codegraph', 'codegraph.db');
    preferred = path.join(root, '.codegraph-wx', 'codegraph.db');
    vi.stubEnv('CODEGRAPH_DIR', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function run(...args: string[]) {
    return spawnSync(process.execPath, [
      '--liftoff-only', path.resolve(__dirname, '../dist/bin/codegraph.js'), ...args,
    ], { cwd: root, encoding: 'utf8', env: { ...process.env, CODEGRAPH_NO_DAEMON: '1' } });
  }

  function communityFixture() {
    const dir = path.dirname(legacy);
    fs.mkdirSync(path.join(dir, '.runtime', 'portable'), { recursive: true });
    for (const file of ['codegraph.db', 'CURRENT', '.runtime/portable/gate.sqlite',
      'daemon.pid', 'codegraph.lock', 'decoy.c', '.codegraphrc.json']) {
      fs.writeFileSync(path.join(dir, file), file === 'decoy.c' ? 'int communityDecoy(void) { return 9; }' : 'untouched');
    }
    const snapshot = () => fs.readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort()
      .map(name => path.join(dir, name)).map(file => [file, fs.statSync(file).isFile() ? fs.readFileSync(file, 'utf8') : null]);
    const before = snapshot();
    return () => expect(snapshot()).toEqual(before);
  }

  it('creates a fresh WX index without creating a community directory', () => {
    const cg = CodeGraph.initSync(root);
    try {
      expect(getDatabasePath(root)).toBe(preferred);
      expect(fs.existsSync(preferred)).toBe(true);
      expect(fs.existsSync(path.dirname(legacy))).toBe(false);
    } finally { cg.close(); }
  });

  it.each([false, true])('ignores every community marker even with an empty WX directory (%s)', empty => {
    vi.stubEnv('CODEGRAPH_LEGACY_COMPAT', '1'); // An obsolete setting cannot re-enable discovery.
    const unchanged = communityFixture();
    if (empty) fs.mkdirSync(path.dirname(preferred));
    expect(getDatabasePath(root)).toBe(preferred);
    expect(isInitialized(root)).toBe(false);
    expect(findNearestCodeGraphRoot(path.join(root, 'src', 'nested'))).toBeNull();
    expect(() => CodeGraph.openSync(root)).toThrow(/not initialized/);
    expect(path.dirname(getDaemonPidPath(root))).toBe(path.dirname(preferred));
    const wxEndpoint = getDaemonSocketPath(root);
    vi.stubEnv('CODEGRAPH_DIR', '.custom-index');
    expect(getDaemonSocketPath(root)).not.toBe(wxEndpoint);
    expect(getDatabasePath(root)).toBe(path.join(root, '.custom-index', 'codegraph.db'));
    unchanged();
  });

  it.each(['.codegraph', ' .CodeGraph ', '.CODEGRAPH.', '.codegraph. ', './.codegraph', '.codegraph\\'])('rejects CODEGRAPH_DIR=%s before operations', name => {
    const unchanged = communityFixture();
    vi.stubEnv('CODEGRAPH_DIR', name);
    expect(() => getCodeGraphDir(root)).toThrow(/reserved/);
    expect(() => CodeGraph.initSync(root)).toThrow(/reserved/);
    expect(() => CodeGraph.openSync(root)).toThrow(/reserved/);
    expect(() => removeDirectory(root)).toThrow(/reserved/);
    expect(fs.existsSync(path.dirname(preferred))).toBe(false);
    unchanged();
  });

  it('protects explicit SDK file, reader and deletion paths', () => {
    const unchanged = communityFixture();
    expect(() => DatabaseConnection.initialize(legacy)).toThrow(/reserved/);
    expect(() => DatabaseConnection.open(legacy)).toThrow(/reserved/);
    expect(() => DatabaseConnection.openReadOnly(legacy)).toThrow(/reserved/);
    expect(() => CodeGraph.openReadOnlySync(root, path.dirname(legacy))).toThrow(/reserved/);
    expect(() => removeDirectory(root, '.codegraph')).toThrow(/reserved/);
    unchanged();
  });

  it('rejects a WX data directory linked to the community index', () => {
    const unchanged = communityFixture();
    fs.symlinkSync(path.dirname(legacy), path.dirname(preferred), process.platform === 'win32' ? 'junction' : 'dir');
    expect(() => isInitialized(root)).toThrow(/reserved/);
    expect(() => DatabaseConnection.openReadOnly(preferred)).toThrow(/reserved/);
    unchanged();
  });

  it('keeps a pinned cleanup on the original custom directory after configuration changes', () => {
    const unchanged = communityFixture();
    const name = '.custom-index';
    vi.stubEnv('CODEGRAPH_DIR', name);
    const pinned = getCodeGraphDir(root);
    fs.mkdirSync(pinned);
    fs.writeFileSync(path.join(pinned, 'codegraph.db'), 'custom');
    vi.stubEnv('CODEGRAPH_DIR', '');
    fs.mkdirSync(path.dirname(preferred));
    fs.writeFileSync(preferred, 'WX');
    removeDirectory(root, path.basename(pinned));
    expect(fs.existsSync(pinned)).toBe(false);
    expect(fs.readFileSync(preferred, 'utf8')).toBe('WX');
    unchanged();
  });

  it('rejects explicit community CLI configuration without touching either index', () => {
    const unchanged = communityFixture();
    vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
    for (const args of [['init'], ['sync'], ['uninit', '--force']]) {
      const result = run(...args);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('reserved');
      expect(result.stderr).not.toContain('    at ');
    }
    expect(fs.existsSync(path.dirname(preferred))).toBe(false);
    unchanged();
  });

  it('keeps a real standalone community database invisible to CLI and MCP', async () => {
    fs.writeFileSync(path.join(root, 'main.c'), 'int communityOnly(void) { return 1; }\n');
    const graph = await CodeGraph.init(root, { index: true });
    graph.close(); await graph.whenIdle();
    fs.renameSync(path.dirname(preferred), path.dirname(legacy));
    const before = fs.readFileSync(legacy);
    const status = run('status', '--json');
    expect(JSON.parse(status.stdout)).toMatchObject({ initialized: false, indexPath: path.dirname(preferred) });
    expect(run('query', 'communityOnly', '--json').status).not.toBe(0);
    expect(run('sync').status).not.toBe(0);
    run('uninit', '--force');
    const { ToolHandler } = require('../dist/mcp/tools');
    const handler = new ToolHandler(null);
    try {
      const result = await handler.execute('search', { query: 'communityOnly', projectPath: root });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toMatch(/not initialized|no codegraph/i);
    } finally { handler.closeAll(); }
    expect(fs.existsSync(path.dirname(preferred))).toBe(false);
    expect(fs.readFileSync(legacy).equals(before)).toBe(true);
  });

  it('does not use community data to mask a corrupt WX database', () => {
    const unchanged = communityFixture();
    fs.mkdirSync(path.dirname(preferred));
    fs.writeFileSync(preferred, 'corrupt preferred database');
    expect(getDatabasePath(root)).toBe(preferred);
    const result = run('query', 'test', '--json');
    expect(result.status).not.toBe(0);
    unchanged();
  });

  it.each(['.custom-index', '.codegraph-wx'])('isolates CLI, MCP search, sync and cleanup with %s', directory => {
    const unchanged = communityFixture();
    vi.stubEnv('CODEGRAPH_DIR', directory === '.codegraph-wx' ? '' : directory);
    fs.writeFileSync(path.join(root, 'main.c'), 'int wxOnly(void) { return 1; }\n');
    const init = run('init');
    expect(init.status, init.stderr).toBe(0);
    expect(findNearestCodeGraphRoot(path.join(root, 'src'))).toBe(root);
    const status = run('status', '--json');
    expect(status.status, status.stderr).toBe(0);
    expect(JSON.parse(status.stdout).indexPath).toBe(path.join(root, directory));
    const query = run('query', 'wxOnly', '--json');
    expect(query.status, query.stderr).toBe(0);
    expect(query.stdout).toContain('wxOnly');

    // Run the shipped cross-project MCP path in its own process so Windows
    // releases the portable reader before the subsequent CLI operations.
    const search = spawnSync(process.execPath, ['--liftoff-only', '-e', `
      const { ToolHandler } = require(process.argv[1]);
      const handler = new ToolHandler(null);
      handler.execute('search', { query: 'wxOnly', projectPath: process.cwd() })
        .then(result => console.log(JSON.stringify(result))).finally(() => handler.closeAll());
    `, path.resolve(__dirname, '../dist/mcp/tools')], { cwd: root, encoding: 'utf8' });
    expect(search.status, search.stderr).toBe(0);
    expect(JSON.parse(search.stdout).isError).not.toBe(true);
    expect(search.stdout).toContain('wxOnly');

    fs.writeFileSync(path.join(root, 'main.c'), 'int afterSync(void) { return 2; }\n');
    const sync = run('sync');
    expect(sync.status, sync.stderr).toBe(0);
    const updated = run('query', 'afterSync', '--json');
    expect(updated.status, updated.stderr).toBe(0);
    expect(updated.stdout).toContain('afterSync');
    expect(run('query', 'communityDecoy', '--json').stdout).not.toContain('decoy.c');
    // The portable facade refuses online uninit. Verify offline cleanup
    // targets only the selected index after all subprocesses have exited.
    const mappings = path.join(root, directory, 'term-mappings.json');
    fs.writeFileSync(mappings, 'user-owned contents');
    removeDirectory(root);
    expect(fs.readFileSync(mappings, 'utf8')).toBe('user-owned contents');
    expect(isInitialized(root)).toBe(false);
    expect(fs.existsSync(preferred)).toBe(false);
    unchanged();
  });
});
