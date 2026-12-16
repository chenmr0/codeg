import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import CodeGraph from '../src/index';
import { createDirectory, getCodeGraphDir } from '../src/directory';
import {
  cleanupGenerationCandidate,
  createGeneration,
  GenerationWriterLock,
  publishInitialGeneration,
} from '../src/sync/generation-store';

const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

async function createLegacyProject(withSource = true): Promise<{ project: string; dataDir: string }> {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-sync-lock-cli-'));
  roots.push(project);
  if (withSource) {
    fs.writeFileSync(path.join(project, 'api.c'), 'int target(void) { return 1; }\n');
  }
  createDirectory(project);
  const dataDir = getCodeGraphDir(project);
  const lock = new GenerationWriterLock(dataDir);
  lock.acquire();
  const candidate = createGeneration(dataDir, lock);
  let shadow: CodeGraph | undefined;
  try {
    shadow = await CodeGraph.createShadow(project, candidate.databasePath);
    expect((await shadow.indexAll()).complete).toBe(true);
    shadow.close();
    await shadow.whenIdle();
    shadow = undefined;
    await publishInitialGeneration(dataDir, candidate, { lock, validate: () => true });
  } finally {
    if (shadow) {
      shadow.close();
      await shadow.whenIdle();
    }
    cleanupGenerationCandidate(dataDir, candidate);
    lock.release();
  }
  return { project, dataDir };
}

function runSyncCli(cwd: string, args: string[] = []) {
  return spawnSync(process.execPath, ['--liftoff-only', BIN, 'sync', ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      ...process.env,
      CI: '1',
      CODEGRAPH_ALLOW_UNSAFE_NODE: '1',
      CODEGRAPH_NO_DAEMON: '1',
      CODEGRAPH_NO_WATCH: '1',
    },
  });
}

describe('CLI sync lock contention handling', () => {
  it('keeps default SDK sync sentinel while throwOnLockUnavailable surfaces the lock error', async () => {
    const { project, dataDir } = await createLegacyProject(true);
    const externalLock = new GenerationWriterLock(dataDir);
    externalLock.acquire();
    const lockContents = fs.readFileSync(externalLock.lockPath, 'utf8');
    const graph = await CodeGraph.open(project);
    try {
      expect(await graph.sync()).toEqual({
        filesChecked: 0,
        filesAdded: 0,
        filesModified: 0,
        filesRemoved: 0,
        nodesUpdated: 0,
        durationMs: 0,
      });
      await expect(graph.sync({ throwOnLockUnavailable: true })).rejects.toThrow(/locked by another process/);
      expect(fs.readFileSync(externalLock.lockPath, 'utf8')).toBe(lockContents);
    } finally {
      graph.close();
      await graph.whenIdle();
      externalLock.release();
    }
  }, 40_000);

  it('fails non-zero and prints lock error instead of "Already up to date" when root lock is held', async () => {
    const { project, dataDir } = await createLegacyProject(true);
    const externalLock = new GenerationWriterLock(dataDir);
    externalLock.acquire();
    const lockContents = fs.readFileSync(externalLock.lockPath, 'utf8');
    try {
      const result = runSyncCli(project);
      const output = `${result.stdout}\n${result.stderr}`;
      expect(result.error).toBeUndefined();
      expect(result.status, output).toBe(1);
      expect(output).toContain('Failed to sync:');
      expect(output).toContain('locked by another process');
      expect(output).not.toContain('Already up to date');
      expect(fs.readFileSync(externalLock.lockPath, 'utf8')).toBe(lockContents);

      const quietResult = runSyncCli(project, ['--quiet']);
      expect(quietResult.error).toBeUndefined();
      expect(quietResult.status).toBe(1);
      expect(quietResult.stdout.trim()).toBe('');
      expect(quietResult.stderr.trim()).toBe('');
      expect(fs.readFileSync(externalLock.lockPath, 'utf8')).toBe(lockContents);
    } finally {
      externalLock.release();
    }
  }, 40_000);

  it('does not false-positive on an unlocked empty repository', async () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-sync-empty-cli-'));
    roots.push(project);
    const cg = await CodeGraph.init(project, { index: true });
    cg.close();
    await cg.whenIdle();

    const result = runSyncCli(project);
    const output = `${result.stdout}\n${result.stderr}`;
    expect(result.error).toBeUndefined();
    expect(result.status, output).toBe(0);
    expect(output).toContain('Already up to date');
  }, 40_000);
});
