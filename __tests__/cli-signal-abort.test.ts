import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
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
import { PortableCoordinator } from '../src/sync/portable/protocol';
import { installCliSignalAbort } from '../src/cli/signal-abort';

const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function createMultiFileFixture(fileCount = 30): string {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cli-signal-'));
  roots.push(project);
  const srcDir = path.join(project, 'src');
  fs.mkdirSync(srcDir, { recursive: true });
  for (let i = 0; i < fileCount; i++) {
    fs.writeFileSync(
      path.join(srcDir, `mod_${i}.ts`),
      `export function fn_${i}(x: number): number { return x + ${i}; }\n`,
    );
  }
  return project;
}

describe('installCliSignalAbort', () => {
  it('aborts on first SIGINT and forces exit on second SIGINT', () => {
    const emitter = new EventEmitter();
    const writes: string[] = [];
    const exits: number[] = [];

    const handle = installCliSignalAbort({
      emitter: emitter as unknown as NodeJS.Process,
      write: chunk => writes.push(chunk),
      forceExit: code => exits.push(code),
    });

    expect(handle.signal.aborted).toBe(false);
    expect(handle.receivedSignal).toBeNull();
    expect(handle.exitCode).toBeNull();
    expect(emitter.listenerCount('SIGINT')).toBe(1);
    expect(emitter.listenerCount('SIGTERM')).toBe(1);

    emitter.emit('SIGINT', 'SIGINT');
    expect(handle.signal.aborted).toBe(true);
    expect(handle.receivedSignal).toBe('SIGINT');
    expect(handle.exitCode).toBe(130);
    expect(exits).toEqual([]);
    expect(writes.join('')).toContain('Received SIGINT');
    expect(writes.join('')).toContain('Ctrl+C again');

    emitter.emit('SIGINT', 'SIGINT');
    expect(exits).toEqual([130]);
    expect(writes.join('')).toContain('forcing exit');
    expect(emitter.listenerCount('SIGINT')).toBe(0);
    expect(emitter.listenerCount('SIGTERM')).toBe(0);
  });

  it('uses exit code 143 for SIGTERM and stays silent in quiet mode', () => {
    const emitter = new EventEmitter();
    const writes: string[] = [];
    const exits: number[] = [];

    const handle = installCliSignalAbort({
      quiet: true,
      emitter: emitter as unknown as NodeJS.Process,
      write: chunk => writes.push(chunk),
      forceExit: code => exits.push(code),
    });

    emitter.emit('SIGTERM', 'SIGTERM');
    expect(handle.signal.aborted).toBe(true);
    expect(handle.receivedSignal).toBe('SIGTERM');
    expect(handle.exitCode).toBe(143);
    expect(writes).toEqual([]);
    expect(exits).toEqual([]);

    emitter.emit('SIGTERM', 'SIGTERM');
    expect(exits).toEqual([143]);
    expect(writes).toEqual([]);
  });

  it('dispose removes listeners idempotently', () => {
    const emitter = new EventEmitter();
    const handle = installCliSignalAbort({
      emitter: emitter as unknown as NodeJS.Process,
      write: () => {},
      forceExit: () => {},
    });

    expect(emitter.listenerCount('SIGINT')).toBe(1);
    expect(emitter.listenerCount('SIGTERM')).toBe(1);
    handle.dispose();
    handle.dispose();
    expect(emitter.listenerCount('SIGINT')).toBe(0);
    expect(emitter.listenerCount('SIGTERM')).toBe(0);
  });
});

describe('graceful cancellation skips heavy post-extraction work and releases root lock', () => {
  it('skips resolution and releases root lock when indexAll is aborted mid-extraction', async () => {
    const project = createMultiFileFixture(20);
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

    const graph = await CodeGraph.open(project);
    const controller = new AbortController();
    const resolveSpy = vi.spyOn(graph as unknown as { resolveReferencesBatchedLocked: () => unknown }, 'resolveReferencesBatchedLocked');
    try {
      const result = await graph.indexAll({
        signal: controller.signal,
        onProgress: progress => {
          if (progress.phase === 'parsing' && progress.current >= 1) {
            controller.abort();
          }
        },
      });
      expect(result.complete).toBe(false);
      expect(resolveSpy).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(dataDir, 'codegraph.lock'))).toBe(false);
    } finally {
      resolveSpy.mockRestore();
      graph.close();
      await graph.whenIdle();
    }
  }, 40_000);

  it('built CLI init releases codegraph.lock and exits 130 on SIGINT', () => {
    const project = createMultiFileFixture(40);
    const lockPath = path.join(getCodeGraphDir(project), 'codegraph.lock');
    const triggerScript = path.join(project, 'emit-sigint-on-lock.cjs');
    // Preload script emits SIGINT in-process as soon as init acquires codegraph.lock,
    // exercising the real CLI SIGINT handler identically on Windows and POSIX.
    fs.writeFileSync(
      triggerScript,
      [
        "const fs = require('node:fs');",
        `const lockPath = ${JSON.stringify(lockPath)};`,
        'const timer = setInterval(() => {',
        "  if (fs.existsSync(lockPath) && process.listenerCount('SIGINT') > 0) {",
        '    clearInterval(timer);',
        "    process.emit('SIGINT', 'SIGINT');",
        '  }',
        '}, 5);',
        'timer.unref();',
      ].join('\n'),
    );

    const env = {
      ...process.env,
      CI: '1',
      CODEGRAPH_ALLOW_UNSAFE_NODE: '1',
      CODEGRAPH_NO_DAEMON: '1',
      CODEGRAPH_NO_WATCH: '1',
    };
    const interrupted = spawnSync(
      process.execPath,
      ['--liftoff-only', '-r', triggerScript, BIN, 'init', project],
      { cwd: project, encoding: 'utf8', timeout: 30_000, env },
    );

    const output = `${interrupted.stdout}\n${interrupted.stderr}`;
    expect(interrupted.error).toBeUndefined();
    expect(interrupted.status, output).toBe(130);
    expect(output).toContain('Received SIGINT');
    expect(fs.existsSync(lockPath)).toBe(false);

    // Follow-up command must work without needing `codegraph unlock --offline`.
    const followUpCmd = fs.existsSync(path.join(getCodeGraphDir(project), 'codegraph.db'))
      ? ['index', project, '--quiet']
      : ['init', project];
    const followUp = spawnSync(
      process.execPath,
      ['--liftoff-only', BIN, ...followUpCmd],
      { cwd: project, encoding: 'utf8', timeout: 30_000, env },
    );
    expect(followUp.error).toBeUndefined();
    expect(followUp.status, `${followUp.stdout}\n${followUp.stderr}`).toBe(0);
    expect(fs.existsSync(lockPath)).toBe(false);
  }, 45_000);

  it('built CLI sync releases codegraph.lock and exits 130 on SIGINT', async () => {
    const project = createMultiFileFixture(30);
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

    // Modify files so sync enters real work under the root lock.
    for (let i = 0; i < 10; i++) {
      fs.appendFileSync(path.join(project, 'src', `mod_${i}.ts`), `\nexport const extra_${i} = ${i};\n`);
    }

    const lockPath = path.join(dataDir, 'codegraph.lock');
    const triggerScript = path.join(project, 'emit-sigint-on-sync-lock.cjs');
    fs.writeFileSync(
      triggerScript,
      [
        "const fs = require('node:fs');",
        `const lockPath = ${JSON.stringify(lockPath)};`,
        'const timer = setInterval(() => {',
        "  if (fs.existsSync(lockPath) && process.listenerCount('SIGINT') > 0) {",
        '    clearInterval(timer);',
        "    process.emit('SIGINT', 'SIGINT');",
        '  }',
        '}, 1);',
        'timer.unref();',
      ].join('\n'),
    );

    const env = {
      ...process.env,
      CI: '1',
      CODEGRAPH_ALLOW_UNSAFE_NODE: '1',
      CODEGRAPH_NO_DAEMON: '1',
      CODEGRAPH_NO_WATCH: '1',
    };
    const interrupted = spawnSync(
      process.execPath,
      ['--liftoff-only', '-r', triggerScript, BIN, 'sync', project],
      { cwd: project, encoding: 'utf8', timeout: 30_000, env },
    );

    const output = `${interrupted.stdout}\n${interrupted.stderr}`;
    expect(interrupted.error).toBeUndefined();
    expect(interrupted.status, output).toBe(130);
    expect(output).toContain('Received SIGINT');
    expect(fs.existsSync(lockPath)).toBe(false);

    // Follow-up sync must succeed without unlock --offline.
    const followUp = spawnSync(
      process.execPath,
      ['--liftoff-only', BIN, 'sync', project],
      { cwd: project, encoding: 'utf8', timeout: 30_000, env },
    );
    expect(followUp.error).toBeUndefined();
    expect(followUp.status, `${followUp.stdout}\n${followUp.stderr}`).toBe(0);
    expect(fs.existsSync(lockPath)).toBe(false);
  }, 45_000);

  it('built CLI index releases codegraph.lock and exits 130 on SIGINT', async () => {
    const project = createMultiFileFixture(30);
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

    const lockPath = path.join(dataDir, 'codegraph.lock');
    const triggerScript = path.join(project, 'emit-sigint-on-index-lock.cjs');
    fs.writeFileSync(
      triggerScript,
      [
        "const fs = require('node:fs');",
        `const lockPath = ${JSON.stringify(lockPath)};`,
        'const timer = setInterval(() => {',
        "  if (fs.existsSync(lockPath) && process.listenerCount('SIGINT') > 0) {",
        '    clearInterval(timer);',
        "    process.emit('SIGINT', 'SIGINT');",
        '  }',
        '}, 1);',
        'timer.unref();',
      ].join('\n'),
    );

    const env = {
      ...process.env,
      CI: '1',
      CODEGRAPH_ALLOW_UNSAFE_NODE: '1',
      CODEGRAPH_NO_DAEMON: '1',
      CODEGRAPH_NO_WATCH: '1',
    };
    const interrupted = spawnSync(
      process.execPath,
      ['--liftoff-only', '-r', triggerScript, BIN, 'index', project],
      { cwd: project, encoding: 'utf8', timeout: 30_000, env },
    );

    const output = `${interrupted.stdout}\n${interrupted.stderr}`;
    expect(interrupted.error).toBeUndefined();
    expect(interrupted.status, output).toBe(130);
    expect(output).toContain('Received SIGINT');
    expect(fs.existsSync(lockPath)).toBe(false);

    // Follow-up index must succeed without unlock --offline.
    const followUp = spawnSync(
      process.execPath,
      ['--liftoff-only', BIN, 'index', project, '--quiet'],
      { cwd: project, encoding: 'utf8', timeout: 30_000, env },
    );
    expect(followUp.error).toBeUndefined();
    expect(followUp.status, `${followUp.stdout}\n${followUp.stderr}`).toBe(0);
    expect(fs.existsSync(lockPath)).toBe(false);
  }, 45_000);

  it('PortableFacade indexAll aborts promptly while waiting on a busy writer lease', async () => {
    const project = createMultiFileFixture(5);
    const cg = CodeGraph.initSync(project);
    expect(cg.isPortableStorage()).toBe(true);
    expect((await cg.indexAll()).complete).toBe(true);

    const coordinator = new PortableCoordinator(getCodeGraphDir(project));
    const heldWriter = coordinator.acquireWriter();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 80);
    const startedAt = Date.now();
    try {
      await expect(cg.indexAll({ signal: controller.signal })).rejects.toThrow(/abort/i);
      expect(Date.now() - startedAt).toBeLessThan(3_000);
    } finally {
      clearTimeout(timer);
      heldWriter.release();
    }

    // Subsequent indexAll succeeds cleanly once the writer lease is released.
    try {
      expect((await cg.indexAll()).complete).toBe(true);
    } finally {
      cg.close();
      await cg.whenIdle();
    }
  }, 15_000);
});
