import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import CodeGraph from '../src/index';
import {
  buildDefaultIgnore,
  resolveCodegraphIgnorePath,
  scanDirectory,
} from '../src/extraction';
import { ScanDiagnostics } from '../src/extraction/sync-diagnostics';
import { indexConfigFingerprints } from '../src/sync/index-policy';
import { FileWatcher } from '../src/sync/watcher';

describe('.cac/ fallback config paths (.codegraphignore & .codegraphrc.json)', () => {
  let root: string;
  const graphs: CodeGraph[] = [];

  const write = (rel: string, content: string) => {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    return full;
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cac-config-'));
    vi.stubEnv('CODEGRAPH_ALL_LANGUAGES', '1');
    vi.stubEnv('CODEGRAPH_ADAPTIVE_SYNC', '');
  });

  afterEach(async () => {
    for (const g of graphs.splice(0)) {
      g.unwatch();
      await g.whenIdle();
      g.close();
      await g.whenIdle();
    }
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  describe('resolveCodegraphIgnorePath & buildDefaultIgnore', () => {
    it('falls back to .cac/.codegraphignore when root .codegraphignore is absent', () => {
      expect(resolveCodegraphIgnorePath(root)).toBeNull();

      const cacIgnore = write('.cac/.codegraphignore', 'generated/\n!dist/\n');
      expect(resolveCodegraphIgnorePath(root)).toBe(cacIgnore);

      const ig = buildDefaultIgnore(root);
      expect(ig.ignores('generated/foo.c')).toBe(true);
      expect(ig.ignores('dist/bundle.js')).toBe(false);
      expect(ig.ignores('src/main.c')).toBe(false);
    });

    it('expands anchored whitelist dialect rules from .cac/.codegraphignore relative to project root', () => {
      write('.cac/.codegraphignore', '/*\n!/pkg/core/api/\n');
      const ig = buildDefaultIgnore(root);
      expect(ig.ignores('other/file.c')).toBe(true);
      expect(ig.ignores('pkg/other/file.c')).toBe(true);
      expect(ig.ignores('pkg/core/')).toBe(false);
      expect(ig.ignores('pkg/core/api/entry.c')).toBe(false);
    });

    it('gives root .codegraphignore priority over .cac/.codegraphignore, including empty or corrupted root files', () => {
      write('.cac/.codegraphignore', 'generated/\n');
      const rootIgnore = write('.codegraphignore', 'vendor_custom/\n');
      expect(resolveCodegraphIgnorePath(root)).toBe(rootIgnore);

      const ig1 = buildDefaultIgnore(root);
      expect(ig1.ignores('vendor_custom/a.c')).toBe(true);
      expect(ig1.ignores('generated/a.c')).toBe(false);

      // Empty root .codegraphignore still takes precedence over .cac/.codegraphignore.
      fs.writeFileSync(rootIgnore, '');
      const ig2 = buildDefaultIgnore(root);
      expect(ig2.ignores('generated/a.c')).toBe(false);

      // Corrupted (non-UTF-8 / NUL-byte) root .codegraphignore must NOT silently fall back to .cac/.
      fs.writeFileSync(rootIgnore, Buffer.from([0xff, 0xfe, 0x00, 0x01]));
      expect(resolveCodegraphIgnorePath(root)).toBe(rootIgnore);
      const ig3 = buildDefaultIgnore(root);
      expect(ig3.ignores('generated/a.c')).toBe(false);
    });

    it('handles a regular file named .cac gracefully without throwing', () => {
      write('.cac', 'not a directory');
      expect(resolveCodegraphIgnorePath(root)).toBeNull();
      expect(buildDefaultIgnore(root).ignores('src/a.c')).toBe(false);
    });

    it('rejects a .cac symlink escaping project root and ignores symlinked .cac/.codegraphignore', () => {
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cac-outside-'));
      try {
        const outsideIgnore = path.join(outside, '.codegraphignore');
        fs.writeFileSync(outsideIgnore, 'src/\n');
        let created = false;
        try {
          fs.symlinkSync(outside, path.join(root, '.cac'), 'junction');
          created = true;
        } catch {
          // Windows without symlink/junction privileges — skip only the symlink assertion.
        }
        if (created) {
          expect(resolveCodegraphIgnorePath(root)).toBeNull();
          expect(buildDefaultIgnore(root).ignores('src/main.c')).toBe(false);
          fs.unlinkSync(path.join(root, '.cac'));
        }

        fs.mkdirSync(path.join(root, '.cac'), { recursive: true });
        let fileLinkCreated = false;
        try {
          fs.symlinkSync(outsideIgnore, path.join(root, '.cac', '.codegraphignore'), 'file');
          fileLinkCreated = true;
        } catch {
          // Windows without file symlink privileges.
        }
        if (fileLinkCreated) {
          expect(buildDefaultIgnore(root).ignores('src/main.c')).toBe(false);
        }
      } finally {
        fs.rmSync(outside, { recursive: true, force: true });
      }
    });
  });

  describe('git fast path, walk fallback, and hybrid scan with .cac/.codegraphignore', () => {
    function initGitRepo() {
      execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'pipe', windowsHide: true });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root, stdio: 'pipe', windowsHide: true });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root, stdio: 'pipe', windowsHide: true });
    }

    it('retains git fast path for exclusion-only .cac/.codegraphignore and excludes matching files', () => {
      initGitRepo();
      write('src/keep.c', 'int keep(void) { return 1; }\n');
      write('generated/skip.c', 'int skip(void) { return 2; }\n');
      write('.cac/.codegraphignore', 'generated/\n');

      const diag = new ScanDiagnostics();
      const files = scanDirectory(root, undefined, diag);
      expect(diag.mode).toBe('git');
      expect(files).toContain('src/keep.c');
      expect(files).not.toContain('generated/skip.c');
    });

    it('triggers walk fallback for negation rules in .cac/.codegraphignore and re-includes gitignored files', () => {
      vi.stubEnv('CODEGRAPH_NO_HYBRID_SCAN', '1');
      vi.stubEnv('CODEGRAPH_RUST_SCAN', '0');
      initGitRepo();
      write('.gitignore', 'build/\n');
      write('src/main.c', 'int main_fn(void) { return 1; }\n');
      write('build/gen.c', 'int gen_fn(void) { return 2; }\n');
      write('.cac/.codegraphignore', '!build/\n');

      const files = scanDirectory(root);
      expect(files).toContain('src/main.c');
      expect(files).toContain('build/gen.c');
    });

    it('supports anchored whitelist in .cac/.codegraphignore during walk and hybrid scan', () => {
      vi.stubEnv('CODEGRAPH_RUST_SCAN', '0');
      initGitRepo();
      write('keep/sub/a.c', 'int a(void) { return 1; }\n');
      write('drop/b.c', 'int b(void) { return 2; }\n');
      write('.cac/.codegraphignore', '/*\n!/keep/sub/\n');

      const walkFiles = scanDirectory(root);
      expect(walkFiles).toEqual(['keep/sub/a.c']);

      if (process.platform !== 'win32') {
        vi.stubEnv('CODEGRAPH_HYBRID_SCAN', '1');
        const diag = new ScanDiagnostics();
        const hybridFiles = scanDirectory(root, undefined, diag);
        expect(diag.mode).toBe('hybrid');
        expect(hybridFiles).toEqual(['keep/sub/a.c']);
      }
    });
  });

  describe('indexConfigFingerprints and end-to-end CodeGraph sync', () => {
    it('tracks .cac/.codegraphignore in configFingerprint without duplicating when .cac has indexed files', () => {
      const baseline = indexConfigFingerprints(root, [{ path: 'src/a.c' }]);

      // Creating .cac/.codegraphignore changes configFingerprint, not semanticConfigFingerprint.
      const cacIgnore = write('.cac/.codegraphignore', 'drop/\n');
      const withIgnore = indexConfigFingerprints(root, [{ path: 'src/a.c' }]);
      expect(withIgnore.configFingerprint).not.toBe(baseline.configFingerprint);
      expect(withIgnore.semanticConfigFingerprint).toBe(baseline.semanticConfigFingerprint);

      // Having an indexed source file inside .cac/ must NOT double-count .cac/.codegraphignore.
      const withCacSource = indexConfigFingerprints(root, [
        { path: 'src/a.c' },
        { path: '.cac/extensions/hook.ts' },
      ]);
      expect(withCacSource.configFingerprint).toBe(withIgnore.configFingerprint);

      // Modifying .cac/.codegraphignore changes configFingerprint again.
      fs.writeFileSync(cacIgnore, 'drop/\nother/\n');
      const modified = indexConfigFingerprints(root, [{ path: 'src/a.c' }]);
      expect(modified.configFingerprint).not.toBe(withIgnore.configFingerprint);

      // Removing .cac/.codegraphignore restores the exact baseline fingerprint.
      fs.unlinkSync(cacIgnore);
      expect(indexConfigFingerprints(root, [{ path: 'src/a.c' }])).toEqual(baseline);
    });

    it('syncs file scope changes across .cac/.codegraphignore edits and root .codegraphignore overrides', async () => {
      write('src/keep.c', 'int keep_fn(void) { return 1; }\n');
      write('extra/opt.c', 'int opt_fn(void) { return 2; }\n');
      const cacIgnore = write('.cac/.codegraphignore', 'extra/\n');

      const cg = await CodeGraph.init(root, { index: true });
      graphs.push(cg);
      expect(cg.getFiles().map(f => f.path)).toEqual(['src/keep.c']);

      // Updating .cac/.codegraphignore brings extra/opt.c into the index on sync.
      fs.writeFileSync(cacIgnore, '');
      const sync1 = await cg.sync();
      expect(sync1).toMatchObject({ complete: true, filesAdded: 1, filesRemoved: 0 });
      expect(cg.getFiles().map(f => f.path).sort()).toEqual(['extra/opt.c', 'src/keep.c']);

      // Re-excluding via .cac/.codegraphignore removes extra/opt.c.
      fs.writeFileSync(cacIgnore, 'extra/\n');
      const sync2 = await cg.sync();
      expect(sync2).toMatchObject({ complete: true, filesAdded: 0, filesRemoved: 1 });
      expect(cg.getFiles().map(f => f.path)).toEqual(['src/keep.c']);

      // Adding root .codegraphignore overrides .cac/.codegraphignore.
      const rootIgnore = write('.codegraphignore', 'src/\n');
      const sync3 = await cg.sync();
      expect(sync3).toMatchObject({ complete: true, filesAdded: 1, filesRemoved: 1 });
      expect(cg.getFiles().map(f => f.path)).toEqual(['extra/opt.c']);

      // Removing root .codegraphignore falls back to .cac/.codegraphignore.
      fs.unlinkSync(rootIgnore);
      const sync4 = await cg.sync();
      expect(sync4).toMatchObject({ complete: true, filesAdded: 1, filesRemoved: 1 });
      expect(cg.getFiles().map(f => f.path)).toEqual(['src/keep.c']);
    });

    it('applies .cac/.codegraphrc.json adaptive rebuild policy and prefers data-dir policy when present', async () => {
      write('main.c', 'int original_fn(void) { return 1; }\n');
      const cg = await CodeGraph.init(root, { index: true });
      graphs.push(cg);

      // Configure aggressive rebuild via .cac/.codegraphrc.json.
      write('.cac/.codegraphrc.json', JSON.stringify({
        sync: { adaptive: { rules: { fileScale: { minChangedFiles: 1 }, oldNodeScale: { enabled: false } } } },
      }));

      write('main.c', 'int first_change(void) { return 2; }\n');
      let decision1: { strategy: string; reason: string } | undefined;
      const res1 = await cg.sync({
        onAdaptiveDecision(d) { decision1 = { strategy: d.strategy, reason: d.reason }; },
      });
      expect(res1.complete).toBe(true);
      expect(decision1?.strategy).toBe('rebuild');

      // Override with data-dir .codegraphrc.json disabling adaptive rebuild.
      const dataDirPolicy = path.join(cg.getDataDirectory(), '.codegraphrc.json');
      fs.writeFileSync(dataDirPolicy, JSON.stringify({ sync: { adaptive: { enabled: false } } }));
      write('main.c', 'int second_change(void) { return 3; }\n');
      let decision2: { strategy: string; reason: string } | undefined;
      const res2 = await cg.sync({
        onAdaptiveDecision(d) { decision2 = { strategy: d.strategy, reason: d.reason }; },
      });
      expect(res2.complete).toBe(true);
      expect(decision2?.strategy).toBe('incremental');
      expect(decision2?.reason).toBe('disabled-by-project');
    }, 30000);

    it('refreshes FileWatcher ignoreMatcher when the whole .cac directory containing .codegraphignore is deleted', async () => {
      vi.useFakeTimers();
      write('hidden/a.c', 'int a(void) { return 1; }\n');
      write('.cac/.codegraphignore', 'hidden/\n');
      const sync = vi.fn().mockResolvedValue({ filesChanged: 0, durationMs: 1 });
      const watcher = new FileWatcher(root, sync, { inertForTests: true, debounceMs: 10 });
      watcher.start();
      try {
        // Initially hidden/a.c is ignored by .cac/.codegraphignore.
        watcher.ingestEventForTests('hidden/a.c');
        await vi.advanceTimersByTimeAsync(100);
        expect(sync).not.toHaveBeenCalled();

        // Removing the whole .cac directory triggers full scan and refreshes ignoreMatcher.
        fs.rmSync(path.join(root, '.cac'), { recursive: true, force: true });
        watcher.ingestEventForTests('.cac');
        await vi.advanceTimersByTimeAsync(100);
        expect(sync).toHaveBeenCalledTimes(1);
        expect(sync.mock.calls[0]).toEqual([undefined]);

        // Now hidden/a.c is no longer ignored!
        watcher.ingestEventForTests('hidden/a.c');
        await vi.advanceTimersByTimeAsync(500);
        expect(sync).toHaveBeenCalledTimes(2);
        expect(sync.mock.calls[1]).toEqual([['hidden/a.c']]);
      } finally {
        watcher.stop();
        vi.useRealTimers();
      }
    });
  });
});
