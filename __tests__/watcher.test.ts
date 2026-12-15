/**
 * FileWatcher Tests
 *
 * Tests for the file watcher that auto-syncs on changes.
 *
 * **Why inert mode + a synthetic event seam**: the watcher now uses Node's
 * native `fs.watch` (recursive on macOS/Windows, per-directory on Linux).
 * Under parallel vitest the OS watch subsystems (FSEvents / inotify) serve
 * many test files at once and event-delivery latency becomes non-deterministic
 * — a real fs change made in `beforeEach` can even leak into a later "should
 * NOT sync" assertion. So the unit tests construct the watcher with
 * `inertForTests: true` (no OS watcher installed) and drive its filter →
 * pendingFiles → debounce pipeline directly via
 * `__emitWatchEventForTests(root, relPath)` — deterministic, the same
 * convergence point a real event reaches. The debounce timer itself is the
 * real `setTimeout` (the unit under test). One end-to-end test ("auto-sync …
 * real fs.watch") runs the genuine native watcher against a real file write.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import {
  FileWatcher,
  LockUnavailableError,
  __emitWatchEventForTests,
  type WatchOptions,
} from '../src/sync/watcher';
import CodeGraph from '../src/index';

type SyncFn = (paths?: string[]) => Promise<{ filesChanged: number; durationMs: number }>;

/**
 * Helper to wait for a condition with timeout. Used for assertions that depend
 * on the debounce timer (real setTimeout) firing, or on the real watcher's
 * event delivery in the end-to-end test.
 */
function waitFor(
  condition: () => boolean,
  timeoutMs = 2000,
  intervalMs = 25
): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const check = () => {
      if (condition()) return resolve();
      if (Date.now() - start > timeoutMs) return reject(new Error('waitFor timed out'));
      setTimeout(check, intervalMs);
    };
    check();
  });
}

describe('FileWatcher', () => {
  let testDir: string;

  // Inert by default — unit tests drive events via __emitWatchEventForTests
  // and never depend on real OS watch delivery.
  const newWatcher = (syncFn: SyncFn, opts: WatchOptions = {}) =>
    new FileWatcher(testDir, syncFn, { inertForTests: true, ...opts });

  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-watcher-'));
    // Create a source file so the directory isn't empty
    const srcDir = path.join(testDir, 'src');
    fs.mkdirSync(srcDir);
    fs.writeFileSync(path.join(srcDir, 'index.ts'), 'export const x = 1;');
  });

  afterEach(() => {
    if (fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
  });

  describe('configuration-only events', () => {
    it.each(['compile_commands.json', 'compile_flags.txt', 'tsconfig.json', 'jsconfig.json',
      'package.json', 'CMakeLists.txt', '.gitignore', '.codegraphignore', '.cac/.codegraphignore',
      'src/.gitignore', 'src/.codegraphignore', '.git/info/exclude'])('full reconciles %s changes and deletion', async control => {
      const file = path.join(testDir, control);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '');
      const sync = vi.fn().mockResolvedValue({ filesChanged: 0, durationMs: 0 });
      const watcher = newWatcher(sync, { debounceMs: 10 });
      watcher.start();
      try {
        const revision = watcher.getChangeRevision();
        watcher.ingestEventForTests(control);
        await waitFor(() => sync.mock.calls.length === 1);
        expect(sync.mock.calls[0]).toEqual([undefined]);
        expect(watcher.getChangeRevision()).toBeGreaterThan(revision);
        fs.unlinkSync(file);
        watcher.ingestEventForTests(control);
        await waitFor(() => sync.mock.calls.length === 2);
        expect(sync.mock.calls[1]).toEqual([undefined]);
      } finally { watcher.stop(); }
    });

    it('does not lose a same-millisecond configuration event during an ongoing full sync', async () => {
      let release!: () => void;
      const sync = vi.fn().mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({ filesChanged: 0, durationMs: 0 }); }))
        .mockResolvedValue({ filesChanged: 0, durationMs: 0 });
      const watcher = newWatcher(sync, { debounceMs: 10 });
      watcher.start();
      try {
        watcher.ingestEventForTests('compile_commands.json');
        await waitFor(() => sync.mock.calls.length === 1);
        watcher.ingestEventForTests('compile_flags.txt');
        release();
        await waitFor(() => sync.mock.calls.length === 2);
        expect(sync.mock.calls).toEqual([[undefined], [undefined]]);
      } finally { watcher.stop(); }
    });

    it('refreshes ignore policy and adds native watches for a newly included subtree', async () => {
      const hidden = path.join(testDir, 'hidden');
      fs.mkdirSync(hidden); fs.writeFileSync(path.join(hidden, 'new.c'), 'int a;');
      fs.writeFileSync(path.join(testDir, '.gitignore'), 'hidden/\n');
      const sync = vi.fn().mockResolvedValue({ filesChanged: 0, durationMs: 0 });
      const watcher = newWatcher(sync, { inertForTests: false, debounceMs: 20 });
      watcher.start();
      try {
        fs.writeFileSync(path.join(testDir, '.gitignore'), '');
        await waitFor(() => sync.mock.calls.length > 0);
        expect(sync.mock.calls[0]).toEqual([undefined]);
        // The full scan covers preexisting files. Later edits must arrive via
        // newly installed OS watches, not only the synthetic event seam.
        const before = watcher.getChangeRevision();
        fs.writeFileSync(path.join(hidden, 'new.c'), 'int b;');
        await waitFor(() => watcher.getChangeRevision() > before);
        await waitFor(() => sync.mock.calls.length > 1);
      } finally { watcher.stop(); }
    });

    it('observes native .git/info/exclude changes without watching Git churn', async () => {
      fs.mkdirSync(path.join(testDir, '.git/info'), { recursive: true });
      fs.writeFileSync(path.join(testDir, '.git/info/exclude'), '');
      const sync = vi.fn().mockResolvedValue({ filesChanged: 0, durationMs: 0 });
      const watcher = newWatcher(sync, { inertForTests: false, debounceMs: 20 });
      watcher.start();
      try {
        fs.writeFileSync(path.join(testDir, '.git/index'), 'noise');
        await new Promise(resolve => setTimeout(resolve, 70));
        expect(sync).not.toHaveBeenCalled();
        fs.writeFileSync(path.join(testDir, '.git/info/exclude'), 'hidden/\n');
        await waitFor(() => sync.mock.calls.length > 0);
        expect(sync.mock.calls[0]).toEqual([undefined]);
      } finally { watcher.stop(); }
    });

    it('observes native .cac/.codegraphignore changes even when .cac/ is gitignored and ignores .cac/.codegraphrc.json churn', async () => {
      const hidden = path.join(testDir, 'hidden');
      fs.mkdirSync(hidden); fs.writeFileSync(path.join(hidden, 'new.c'), 'int a;');
      fs.writeFileSync(path.join(testDir, '.gitignore'), '.cac/\nhidden/\n');
      fs.mkdirSync(path.join(testDir, '.cac'), { recursive: true });
      fs.writeFileSync(path.join(testDir, '.cac/.codegraphignore'), '');
      const sync = vi.fn().mockResolvedValue({ filesChanged: 0, durationMs: 0 });
      const watcher = newWatcher(sync, { inertForTests: false, debounceMs: 20 });
      watcher.start();
      try {
        // Non-ignore files inside an ignored .cac/ (including .codegraphrc.json) must not trigger sync.
        fs.writeFileSync(path.join(testDir, '.cac/.codegraphrc.json'), '{"sync":{"adaptive":{"enabled":false}}}');
        fs.writeFileSync(path.join(testDir, '.cac/settings.json'), '{}');
        await new Promise(resolve => setTimeout(resolve, 70));
        expect(sync).not.toHaveBeenCalled();

        // Editing .cac/.codegraphignore refreshes ignoreMatcher and adds OS watch for hidden/.
        fs.writeFileSync(path.join(testDir, '.cac/.codegraphignore'), '!hidden/\n');
        await waitFor(() => sync.mock.calls.length > 0);
        expect(sync.mock.calls[0]).toEqual([undefined]);

        const before = watcher.getChangeRevision();
        fs.writeFileSync(path.join(hidden, 'new.c'), 'int b;');
        await waitFor(() => watcher.getChangeRevision() > before);
        await waitFor(() => sync.mock.calls.length > 1);
      } finally { watcher.stop(); }
    });

    it('observes newly created .cac/.codegraphignore when .cac/ is gitignored at startup', async () => {
      fs.writeFileSync(path.join(testDir, '.gitignore'), '.cac/\n');
      const sync = vi.fn().mockResolvedValue({ filesChanged: 0, durationMs: 0 });
      const watcher = newWatcher(sync, { inertForTests: false, debounceMs: 20 });
      watcher.start();
      try {
        fs.mkdirSync(path.join(testDir, '.cac'), { recursive: true });
        fs.writeFileSync(path.join(testDir, '.cac/.codegraphignore'), 'generated/\n');
        await waitFor(() => sync.mock.calls.length > 0);
        expect(sync.mock.calls[0]).toEqual([undefined]);

        // Subsequent edits inside the newly created ignored .cac/ are also observed.
        const countAfterCreate = sync.mock.calls.length;
        fs.writeFileSync(path.join(testDir, '.cac/.codegraphignore'), 'generated/\nextra/\n');
        await waitFor(() => sync.mock.calls.length > countAfterCreate);
        expect(sync.mock.calls[countAfterCreate]).toEqual([undefined]);
      } finally { watcher.stop(); }
    });
  });

  describe('start/stop lifecycle', () => {
    it('should start and stop without errors', () => {
      const syncFn = vi.fn().mockResolvedValue({ filesChanged: 0, durationMs: 0 });
      const watcher = newWatcher(syncFn);

      const started = watcher.start();
      expect(started).toBe(true);
      expect(watcher.isActive()).toBe(true);

      watcher.stop();
      expect(watcher.isActive()).toBe(false);
    });

    it('should be idempotent on double start', () => {
      const syncFn = vi.fn().mockResolvedValue({ filesChanged: 0, durationMs: 0 });
      const watcher = newWatcher(syncFn);

      expect(watcher.start()).toBe(true);
      expect(watcher.start()).toBe(true); // Should not throw
      expect(watcher.isActive()).toBe(true);

      watcher.stop();
    });

    it('should be idempotent on double stop', () => {
      const syncFn = vi.fn().mockResolvedValue({ filesChanged: 0, durationMs: 0 });
      const watcher = newWatcher(syncFn);

      watcher.start();
      watcher.stop();
      watcher.stop(); // Should not throw

      expect(watcher.isActive()).toBe(false);
    });
  });

  describe('debounced sync', () => {
    it('should trigger sync after file change', async () => {
      const syncFn = vi.fn().mockResolvedValue({ filesChanged: 1, durationMs: 10 });
      const watcher = newWatcher(syncFn, { debounceMs: 200 });

      watcher.start();
      await watcher.waitUntilReady();
      __emitWatchEventForTests(testDir, 'src/new.ts');

      // Wait for debounced sync to fire (real timer; 200ms + epsilon).
      await waitFor(() => syncFn.mock.calls.length > 0);
      expect(syncFn).toHaveBeenCalled();

      watcher.stop();
    });

    it('should debounce rapid changes into a single sync', async () => {
      const syncFn = vi.fn().mockResolvedValue({ filesChanged: 1, durationMs: 10 });
      const watcher = newWatcher(syncFn, { debounceMs: 400 });

      watcher.start();
      await watcher.waitUntilReady();

      // Rapid-fire synthesized changes — each call resets the debounce timer.
      // Spacing them tighter than the debounce window proves the debounce
      // collapses them into one syncFn call.
      for (let i = 0; i < 5; i++) {
        __emitWatchEventForTests(testDir, `src/file${i}.ts`);
        await new Promise((r) => setTimeout(r, 50));
      }

      // Wait for the single debounced sync.
      await waitFor(() => syncFn.mock.calls.length > 0);

      // Should have been called once (debounced), not 5 times.
      expect(syncFn.mock.calls.length).toBe(1);

      watcher.stop();
    });

    it('should quick-fire small C/C++ saves but retain the full delay for larger bursts', async () => {
      vi.useFakeTimers();
      const quickSync = vi.fn().mockResolvedValue({ filesChanged: 1, durationMs: 10 });
      const quickWatcher = newWatcher(quickSync, { debounceMs: 2000 });
      let burstWatcher: FileWatcher | null = null;

      try {
        quickWatcher.start();
        await quickWatcher.waitUntilReady();
        __emitWatchEventForTests(testDir, 'src/edited.cpp');

        await vi.advanceTimersByTimeAsync(299);
        expect(quickSync).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(quickSync).toHaveBeenCalledTimes(1);
        quickWatcher.stop();

        const burstSync = vi.fn().mockResolvedValue({ filesChanged: 3, durationMs: 10 });
        burstWatcher = newWatcher(burstSync, { debounceMs: 2000 });
        burstWatcher.start();
        await burstWatcher.waitUntilReady();
        __emitWatchEventForTests(testDir, 'src/one.cpp');
        __emitWatchEventForTests(testDir, 'src/two.cpp');
        __emitWatchEventForTests(testDir, 'src/three.cpp');

        await vi.advanceTimersByTimeAsync(1999);
        expect(burstSync).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(burstSync).toHaveBeenCalledTimes(1);
        burstWatcher.stop();
      } finally {
        quickWatcher.stop();
        burstWatcher?.stop();
        vi.useRealTimers();
      }
    });

    it('should not quick-fire retries after a failed C/C++ sync', async () => {
      vi.useFakeTimers();
      const syncFn = vi
        .fn()
        .mockRejectedValueOnce(new Error('temporary failure'))
        .mockResolvedValueOnce({ filesChanged: 1, durationMs: 10 });
      const watcher = newWatcher(syncFn, { debounceMs: 2000 });

      try {
        watcher.start();
        await watcher.waitUntilReady();
        __emitWatchEventForTests(testDir, 'src/retry.cpp');

        await vi.advanceTimersByTimeAsync(300);
        expect(syncFn).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(1999);
        expect(syncFn).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(syncFn).toHaveBeenCalledTimes(2);
      } finally {
        watcher.stop();
        vi.useRealTimers();
      }
    });
  });

  describe('filtering', () => {
    it('should ignore files not matching include patterns', async () => {
      const syncFn = vi.fn().mockResolvedValue({ filesChanged: 0, durationMs: 0 });
      const watcher = newWatcher(syncFn, { debounceMs: 200 });

      watcher.start();
      await watcher.waitUntilReady();

      // A non-source-file event — FileWatcher's `isSourceFile` gate must drop
      // it before scheduling sync.
      // It must exist: a missing non-source path is conservatively treated as
      // a possible deleted directory and deliberately schedules a reconcile.
      fs.writeFileSync(path.join(testDir, 'src', 'readme.md'), '# docs\n');
      __emitWatchEventForTests(testDir, 'src/readme.md');

      // Wait a bit longer than debounce — sync should NOT trigger.
      await new Promise((r) => setTimeout(r, 400));
      expect(syncFn).not.toHaveBeenCalled();

      watcher.stop();
    });

    it('should schedule sync when a directory is deleted', async () => {
      const syncFn = vi.fn().mockResolvedValue({ filesChanged: 1, durationMs: 10 });
      const watcher = newWatcher(syncFn, { debounceMs: 100 });
      const removedDir = path.join(testDir, 'src', 'removed');
      fs.mkdirSync(removedDir, { recursive: true });
      fs.writeFileSync(path.join(removedDir, 'nested.ts'), 'export const nested = 1;');

      watcher.start();
      await watcher.waitUntilReady();
      fs.rmSync(removedDir, { recursive: true, force: true });
      __emitWatchEventForTests(testDir, 'src/removed');

      await waitFor(() => syncFn.mock.calls.length > 0);
      expect(syncFn).toHaveBeenCalledTimes(1);

      watcher.stop();
    });

    it('should ignore .codegraph directory changes', async () => {
      const syncFn = vi.fn().mockResolvedValue({ filesChanged: 0, durationMs: 0 });
      const watcher = newWatcher(syncFn, { debounceMs: 200 });

      watcher.start();
      await watcher.waitUntilReady();

      // A .codegraph event — FileWatcher's `isAlwaysIgnored` filter must drop
      // it before scheduling sync.
      __emitWatchEventForTests(testDir, '.codegraph/db.sqlite');

      await new Promise((r) => setTimeout(r, 400));
      expect(syncFn).not.toHaveBeenCalled();

      watcher.stop();
    });

    it('should drop ignored/non-source paths but sync real source edits', async () => {
      const syncFn = vi.fn().mockResolvedValue({ filesChanged: 0, durationMs: 0 });
      const watcher = newWatcher(syncFn, { debounceMs: 200 });
      watcher.start();
      await watcher.waitUntilReady();

      // node_modules is in the default-ignore set (#407) → dropped by the
      // ignore matcher even without a .gitignore.
      __emitWatchEventForTests(testDir, 'node_modules/dep/index.js');
      // A normal source file still schedules sync (positive control).
      __emitWatchEventForTests(testDir, 'src/live.ts');
      await waitFor(() => syncFn.mock.calls.length > 0);
      expect(syncFn).toHaveBeenCalled();

      watcher.stop();
    });
  });

  describe('pending file tracking (#403)', () => {
    it('should expose edited paths via getPendingFiles before sync fires', async () => {
      // Slow debounce — pending entries are visible until the debounce fires.
      // The synthetic event is synchronous, so we can assert immediately.
      const syncFn = vi.fn().mockResolvedValue({ filesChanged: 1, durationMs: 10 });
      const watcher = newWatcher(syncFn, { debounceMs: 2000 });
      watcher.start();
      await watcher.waitUntilReady();

      expect(watcher.getPendingFiles()).toEqual([]);

      __emitWatchEventForTests(testDir, 'src/pending.ts');

      const pending = watcher.getPendingFiles();
      const paths = pending.map((p) => p.path);
      expect(paths).toContain('src/pending.ts');
      const entry = pending.find((p) => p.path === 'src/pending.ts')!;
      expect(entry.firstSeenMs).toBeGreaterThan(0);
      expect(entry.lastSeenMs).toBeGreaterThanOrEqual(entry.firstSeenMs);
      // No sync running yet → indexing flag is false.
      expect(entry.indexing).toBe(false);

      watcher.stop();
    });

    it('should clear an entry only after a successful sync absorbing that edit', async () => {
      const syncFn = vi.fn().mockResolvedValue({ filesChanged: 1, durationMs: 10 });
      const watcher = newWatcher(syncFn, { debounceMs: 200 });
      watcher.start();
      await watcher.waitUntilReady();

      __emitWatchEventForTests(testDir, 'src/fresh.ts');

      // Watcher saw the change → pendingFiles has the entry IMMEDIATELY.
      expect(watcher.getPendingFiles().some((p) => p.path === 'src/fresh.ts')).toBe(true);

      // Wait through debounce + sync; the entry should drop out.
      await waitFor(() => syncFn.mock.calls.length > 0);
      await waitFor(() => !watcher.getPendingFiles().some((p) => p.path === 'src/fresh.ts'));

      expect(watcher.getPendingFiles()).toEqual([]);
      watcher.stop();
    });

    it('should keep entries unchanged when sync fails (rescheduled work sees the same set)', async () => {
      // No initial-scan-triggered sync, so syncFn outcomes line up 1:1 with
      // explicit events.
      const syncFn = vi
        .fn()
        .mockRejectedValueOnce(new Error('boom'))                  // first sync rejects
        .mockResolvedValueOnce({ filesChanged: 1, durationMs: 10 }); // retry succeeds
      const onSyncError = vi.fn();
      const watcher = newWatcher(syncFn, { debounceMs: 100, onSyncError });
      watcher.start();
      await watcher.waitUntilReady();

      __emitWatchEventForTests(testDir, 'src/will-fail.ts');

      // Wait for the sync to reject.
      await waitFor(() => onSyncError.mock.calls.length > 0);

      // The file is STILL in pendingFiles — failure didn't drop it.
      const after = watcher.getPendingFiles();
      expect(after.some((p) => p.path === 'src/will-fail.ts')).toBe(true);

      // Retry resolves automatically; entry clears.
      await waitFor(
        () => !watcher.getPendingFiles().some((p) => p.path === 'src/will-fail.ts'),
      );

      watcher.stop();
    });

    it('should retain pending files and retry when syncFn throws LockUnavailableError (#449)', async () => {
      // CodeGraph.watch() converts the cross-process lock-failure no-op
      // into LockUnavailableError so the watcher's retry path picks it up
      // instead of falsely clearing pendingFiles. This test exercises the
      // contract directly.
      const syncFn = vi
        .fn()
        .mockRejectedValueOnce(new LockUnavailableError())
        .mockResolvedValueOnce({ filesChanged: 1, durationMs: 10 });
      const onSyncComplete = vi.fn();
      const onSyncError = vi.fn();
      const watcher = newWatcher(syncFn, {
        debounceMs: 100,
        onSyncComplete,
        onSyncError,
      });
      watcher.start();
      await watcher.waitUntilReady();

      __emitWatchEventForTests(testDir, 'src/locked.ts');

      await waitFor(() => syncFn.mock.calls.length >= 1);
      expect(watcher.getPendingFiles().some((p) => p.path === 'src/locked.ts')).toBe(true);
      // A held-lock no-op is not a sync failure — onSyncError stays quiet
      // so a long-running external indexer doesn't spam stderr every cycle.
      expect(onSyncError).not.toHaveBeenCalled();
      expect(onSyncComplete).not.toHaveBeenCalled();

      await waitFor(() => syncFn.mock.calls.length >= 2);
      await waitFor(
        () => !watcher.getPendingFiles().some((p) => p.path === 'src/locked.ts'),
      );

      expect(onSyncComplete).toHaveBeenCalledTimes(1);
      expect(onSyncComplete).toHaveBeenCalledWith({ filesChanged: 1, durationMs: 10 });
      expect(onSyncError).not.toHaveBeenCalled();

      watcher.stop();
    });
  });

  describe('callbacks', () => {
    it('should call onSyncComplete after successful sync', async () => {
      const syncFn = vi.fn().mockResolvedValue({ filesChanged: 2, durationMs: 50 });
      const onSyncComplete = vi.fn();
      const watcher = newWatcher(syncFn, {
        debounceMs: 200,
        onSyncComplete,
      });

      watcher.start();
      await watcher.waitUntilReady();
      __emitWatchEventForTests(testDir, 'src/test.ts');

      await waitFor(() => onSyncComplete.mock.calls.length > 0);
      expect(onSyncComplete).toHaveBeenCalledWith({ filesChanged: 2, durationMs: 50 });

      watcher.stop();
    });

    it('should call onSyncError when sync throws', async () => {
      const syncFn = vi.fn().mockRejectedValue(new Error('sync failed'));
      const onSyncError = vi.fn();
      const watcher = newWatcher(syncFn, {
        debounceMs: 200,
        onSyncError,
      });

      watcher.start();
      await watcher.waitUntilReady();
      __emitWatchEventForTests(testDir, 'src/test.ts');

      await waitFor(() => onSyncError.mock.calls.length > 0);
      expect(onSyncError).toHaveBeenCalled();
      expect(onSyncError.mock.calls[0]![0]).toBeInstanceOf(Error);

      watcher.stop();
    });
  });

  describe('scoped sync fast path', () => {
    it('passes the exact pending source paths to sync', async () => {
      const calls: Array<string[] | undefined> = [];
      const watcher = newWatcher(async (paths) => {
        calls.push(paths);
        return { filesChanged: paths?.length ?? 0, durationMs: 5 };
      }, { debounceMs: 30 });

      watcher.start();
      await watcher.waitUntilReady();
      __emitWatchEventForTests(testDir, 'src/index.ts');
      __emitWatchEventForTests(testDir, 'src/added.ts');

      await waitFor(() => calls.length > 0);
      expect(calls[0]).toEqual(['src/index.ts', 'src/added.ts']);
      watcher.stop();
    });

    it('falls back to a full sync for a directory removal', async () => {
      const calls: Array<string[] | undefined> = [];
      const watcher = newWatcher(async (paths) => {
        calls.push(paths);
        return { filesChanged: 1, durationMs: 5 };
      }, { debounceMs: 30 });

      watcher.start();
      await watcher.waitUntilReady();
      __emitWatchEventForTests(testDir, 'src/removed-directory');

      await waitFor(() => calls.length > 0);
      expect(calls[0]).toBeUndefined();
      watcher.stop();
    });

    it('falls back to a full sync for an event storm', async () => {
      const calls: Array<string[] | undefined> = [];
      const watcher = newWatcher(async (paths) => {
        calls.push(paths);
        return { filesChanged: 501, durationMs: 5 };
      }, { debounceMs: 30 });

      watcher.start();
      await watcher.waitUntilReady();
      for (let index = 0; index < 501; index++) {
        __emitWatchEventForTests(testDir, `src/storm-${index}.ts`);
      }

      await waitFor(() => calls.length > 0);
      expect(calls[0]).toBeUndefined();
      watcher.stop();
    });

    it('runs a full follow-up when a directory removal arrives mid-sync', async () => {
      const calls: Array<string[] | undefined> = [];
      let releaseFirst!: () => void;
      const firstSyncBlocked = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      const watcher = newWatcher(async (paths) => {
        calls.push(paths);
        if (calls.length === 1) await firstSyncBlocked;
        return { filesChanged: 1, durationMs: 5 };
      }, { debounceMs: 30 });

      watcher.start();
      await watcher.waitUntilReady();
      __emitWatchEventForTests(testDir, 'src/index.ts');
      await waitFor(() => calls.length === 1);

      __emitWatchEventForTests(testDir, 'src/removed-mid-sync');
      releaseFirst();

      await waitFor(() => calls.length === 2);
      expect(calls[0]).toEqual(['src/index.ts']);
      expect(calls[1]).toBeUndefined();
      watcher.stop();
    });
  });

  describe('CodeGraph integration', () => {
    let cg: CodeGraph;

    afterEach(async () => {
      if (cg) {
        cg.unwatch();
        await cg.whenIdle();
        cg.close();
        await cg.whenIdle();
      }
    });

    it('should watch and unwatch via CodeGraph API', async () => {
      cg = CodeGraph.initSync(testDir, {
        config: { include: ['**/*.ts'], exclude: [] },
      });
      await cg.indexAll();

      expect(cg.isWatching()).toBe(false);

      const started = cg.watch({ debounceMs: 200, inertForTests: true });
      expect(started).toBe(true);
      expect(cg.isWatching()).toBe(true);

      cg.unwatch();
      expect(cg.isWatching()).toBe(false);
    });

    it('should stop watching on close', async () => {
      cg = CodeGraph.initSync(testDir, {
        config: { include: ['**/*.ts'], exclude: [] },
      });
      await cg.indexAll();

      cg.watch({ debounceMs: 200, inertForTests: true });
      expect(cg.isWatching()).toBe(true);

      cg.close();
      // After close, isWatching should be false
      // (we can't call isWatching after close since DB is closed,
      //  but we verify no errors are thrown)
    });

    it('should remove an indexed subtree after a directory-delete event', async () => {
      const nestedDir = path.join(testDir, 'src', 'obsolete', 'nested');
      fs.mkdirSync(nestedDir, { recursive: true });
      fs.writeFileSync(
        path.join(nestedDir, 'removed.ts'),
        'export function removedWithDirectory() { return 1; }'
      );
      cg = CodeGraph.initSync(testDir, {
        config: { include: ['**/*.ts'], exclude: [] },
      });
      await cg.indexAll();
      expect(cg.searchNodes('removedWithDirectory').length).toBeGreaterThan(0);

      const started = cg.watch({ debounceMs: 100, inertForTests: true });
      expect(started).toBe(true);
      await cg.waitUntilWatcherReady();
      fs.rmSync(path.join(testDir, 'src', 'obsolete'), { recursive: true, force: true });
      __emitWatchEventForTests(testDir, 'src/obsolete');

      await waitFor(
        () => cg.searchNodes('removedWithDirectory').length === 0,
        5000
      );
      cg.unwatch();
    });

    it('should auto-sync when files change while watching (real fs.watch end-to-end)', async () => {
      // The one test that exercises the genuine native watcher: a real file
      // write must propagate through fs.watch → debounce → sync into the graph.
      cg = CodeGraph.initSync(testDir, {
        config: { include: ['**/*.ts'], exclude: [] },
      });
      await cg.indexAll();

      const initialStats = cg.getStats();
      const initialNodes = initialStats.nodeCount;

      cg.watch({ debounceMs: 300 });
      // Let the watcher install before writing, so the event isn't missed.
      await new Promise((r) => setTimeout(r, 100));

      // Real fs write — no synthetic event. The live watcher must catch it.
      fs.writeFileSync(
        path.join(testDir, 'src', 'added.ts'),
        'export function added() { return 42; }'
      );

      // Wait for auto-sync to pick it up (real OS event delivery + debounce).
      await waitFor(() => {
        const stats = cg.getStats();
        return stats.nodeCount > initialNodes;
      }, 8000);

      // The new function should be in the graph.
      const results = cg.searchNodes('added');
      expect(results.length).toBeGreaterThan(0);

      cg.unwatch();
    });
  });
});
