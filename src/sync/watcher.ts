/**
 * File Watcher
 *
 * Watches the project directory for file changes and triggers debounced sync
 * operations to keep the code graph up-to-date.
 *
 * Uses Node's built-in `fs.watch` directly (no third-party watcher, no native
 * addon) with a per-platform strategy chosen to keep the open-descriptor /
 * kernel-watch cost BOUNDED rather than growing with the number of files:
 *
 *   - macOS: a SINGLE recursive `fs.watch(root, {recursive:true})`.
 *     libuv maps this to one FSEvents stream, so it costs O(1) descriptors no
 *     matter how large the tree. This is the fix for the macOS file-table
 *     exhaustion (#644 / #496 / #555 / #628): the previous watcher held one
 *     open fd PER WATCHED FILE on macOS (tens of thousands of REG fds), which
 *     exhausted `kern.maxfiles` and crashed unrelated processes system-wide.
 *
 *   - Windows: one shallow project-root watch and one recursive watch per
 *     non-ignored top-level directory. SQLite sidecars under the index directory
 *     would overflow a repository-wide ReadDirectoryChangesW buffer and feed
 *     anonymous events from the sync itself back into the next sync.
 *
 *   - Linux: recursive `fs.watch` is unsupported, so we watch each (non-ignored)
 *     DIRECTORY with one inotify watch — O(directories), NOT O(files). New
 *     directories are picked up dynamically and an overall watch cap bounds
 *     inotify usage on pathological monorepos (#579). A single inotify watch on
 *     a directory already reports create/modify/delete for its children, so
 *     per-file watches are never needed.
 *
 * Excluded trees (node_modules/, dist/, .git/, …) are filtered via the
 * indexer's `buildDefaultIgnore` (built-in default-ignore dirs + the project's
 * .gitignore) — on Linux they're never descended into (so they cost no watch),
 * and on macOS/Windows the single recursive stream still covers them but their
 * events are dropped before any sync is scheduled. Either way the watcher's
 * scope matches the indexer's (#276 / #407).
 */

import * as fs from 'fs';
import * as path from 'path';
import type { Ignore } from 'ignore';
import { isSourceFile, buildDefaultIgnore } from '../extraction';
import { logDebug, logWarn } from '../errors';
import { normalizePath, canonicalFilePath } from '../utils';
import { CAC_CONFIG_DIR, isCodeGraphDataDir } from '../directory';
import { watchDisabledReason } from './watch-policy';
import { withoutLanguageScope } from '../extraction/language-scope';

/**
 * macOS uses one recursive FSEvents stream. Windows and Linux exclude the
 * index directory before opening child watches.
 */
function usesRecursiveRootWatch(): boolean {
  return process.platform === 'darwin';
}

/**
 * Upper bound on simultaneously-watched directories on the Linux per-directory
 * path. Each is one inotify watch; the kernel's `fs.inotify.max_user_watches`
 * is the hard limit (commonly 8k–128k). We stop adding watches past this and
 * log once — partial live-watch (with `codegraph sync` as the backstop) is far
 * better than exhausting the user's inotify budget and breaking watching
 * system-wide (#579). Tunable via CODEGRAPH_MAX_DIR_WATCHES.
 */
const DEFAULT_MAX_DIR_WATCHES = 50_000;

/** Small editor saves should reach the graph without paying the full delay. */
const QUICK_SYNC_MAX_PENDING = 2;
const QUICK_SYNC_QUIET_MS = 300;
const MAX_RETRY_BACKOFF_MS = 30_000;

/** Above this event-set size a full reconcile is safer and comparably cheap. */
const SCOPED_SYNC_MAX_PENDING = 500;
// Keep this filename aligned with sync-policy.ts without loading policy and
// extraction dependencies while the watcher module is being initialized.
const SYNC_POLICY_FILE = '.codegraphrc.json';
const CAC_SYNC_POLICY_FILE = `${CAC_CONFIG_DIR}/${SYNC_POLICY_FILE}`;
const CAC_IGNORE_FILE = `${CAC_CONFIG_DIR}/.codegraphignore`;
const SYNC_POLICY_FILES = new Set([SYNC_POLICY_FILE, CAC_SYNC_POLICY_FILE]);
// Keep aligned with adaptiveConfigFingerprint's root controls. Ignore files
// also affect ancestor policy and are relevant at any project depth.
const ROOT_CONTROL_FILES = new Set(['.gitignore', '.codegraphignore', CAC_IGNORE_FILE, '.git/info/exclude',
  'compile_commands.json', 'compile_flags.txt', 'tsconfig.json', 'jsconfig.json',
  'package.json', 'CMakeLists.txt']);

function maxDirWatches(): number {
  const raw = process.env.CODEGRAPH_MAX_DIR_WATCHES;
  if (raw && /^\d+$/.test(raw)) {
    const n = Number(raw);
    if (n > 0) return n;
  }
  return DEFAULT_MAX_DIR_WATCHES;
}

/**
 * Test seam (see {@link __emitWatchEventForTests}). Maps a watcher's project
 * root to its live instance so tests can synthesize a change event
 * deterministically — real fs.watch delivery latency races under parallel
 * vitest (the reason the previous chokidar mock existed). Only populated under
 * a test runner, so production carries no bookkeeping or retained references.
 */
const liveWatchersForTests = new Map<string, FileWatcher>();
const IS_TEST_RUNTIME = !!(process.env.VITEST || process.env.NODE_ENV === 'test');

/**
 * Options for the file watcher
 */
export interface WatchOptions {
  /**
   * Debounce delay in milliseconds.
   * After the last file change, wait this long before triggering sync.
   * Default: 2000ms
   */
  debounceMs?: number;

  /**
   * Callback when a sync completes (for logging/diagnostics).
   */
  onSyncComplete?: (result: { filesChanged: number; durationMs: number }) => void;

  /**
   * Callback when a sync errors (for logging/diagnostics).
   */
  onSyncError?: (error: Error) => void;

  /**
   * Test-only. When true, `start()` installs NO OS-level fs.watch — the
   * watcher is "inert" and only the {@link __emitWatchEventForTests} /
   * {@link FileWatcher.ingestEventForTests} seam drives its pipeline. This
   * restores the deterministic, OS-free behavior the unit tests need (real
   * FSEvents/inotify delivery races under parallel vitest). Production never
   * sets it.
   */
  inertForTests?: boolean;
}

/**
 * Thrown by a `syncFn` to signal that the underlying sync couldn't acquire
 * the cross-process write lock (#449). The watcher treats this as "no
 * progress" — preserves `pendingFiles`, skips `onSyncComplete`, and the
 * `finally` block reschedules. Quiet (debug-only) because a long-running
 * external indexer can hit this every debounce cycle.
 */
export class LockUnavailableError extends Error {
  constructor(message = 'CodeGraph file lock unavailable; another process is writing') {
    super(message);
    this.name = 'LockUnavailableError';
  }
}

/**
 * Per-file pending entry — tracks a source file the watcher saw an event for
 * but hasn't yet synced into the index. Exposed via {@link FileWatcher.getPendingFiles}
 * so MCP tool responses can mark stale results without forcing a wait.
 */
export interface PendingFile {
  /** Project-relative POSIX path (e.g. "src/foo.ts"). */
  path: string;
  /** Wall-clock ms at the first event we saw for this path since the last sync. */
  firstSeenMs: number;
  /** Wall-clock ms at the most recent event we saw for this path. */
  lastSeenMs: number;
  /**
   * True when a sync is currently in flight that began AFTER this file's most
   * recent event — i.e. the next successful sync will pick it up. False when
   * the file is still in the debounce window (no sync running yet).
   */
  indexing: boolean;
}

/**
 * FileWatcher monitors a project directory for changes and triggers
 * debounced sync operations via a provided callback.
 *
 * Design goals:
 * - Bounded resource usage: one watch on macOS, O(top-level directories) on
 *   Windows, O(directories) inotify watches on Linux — never O(files), which
 *   was the system-crashing fd leak on macOS (#644/#496/#555/#628).
 * - Debounced to avoid thrashing on rapid saves
 * - Filters to supported source files by extension
 * - Ignores .codegraph/ and .git/ regardless of .gitignore
 * - Tracks per-file pending state so MCP tools can flag stale results
 *   without blocking on a sync (issue #403)
 */
export class FileWatcher {
  /** macOS: the single recursive watcher. */
  private recursiveWatcher: fs.FSWatcher | null = null;
  /** Linux directory watches, or the shallow root and recursive Windows subtrees. */
  private dirWatchers = new Map<string, fs.FSWatcher>();
  /** Set once the per-directory watch cap is hit, so we log only once. */
  private dirCapWarned = false;
  /** Test-only inert mode: started, but with no OS watcher installed. */
  private inert = false;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  /** An uncertain event (notably a directory deletion) requires a full scan. */
  private needsFullScan = false;
  private fullScanRevision = 0;
  private controlWatchers = new Map<string, fs.FSWatcher>();
  /**
   * Files seen by the watcher since the last successful sync — populated on
   * every change event, cleared at the start of a sync, and re-populated by
   * events that arrive mid-sync (or restored on sync failure). Keyed by the
   * same project-relative POSIX path the rest of the codebase uses, so a
   * caller can intersect tool-response file paths against this map cheaply.
   */
  private pendingFiles = new Map<string, { firstSeenMs: number; lastSeenMs: number }>();
  private changeRevision = 0;

  /** Monotonic even when multiple edits have the same millisecond timestamp. */
  getChangeRevision(): number { return this.changeRevision; }
  /**
   * Wall-clock ms at which the in-flight sync began. Combined with
   * {@link pendingFiles}'s `lastSeenMs`, this distinguishes "still in the
   * debounce window" (lastSeen > syncStarted, sync hasn't started yet for
   * this edit) from "currently being indexed" (lastSeen <= syncStarted).
   */
  private syncStartedMs = 0;
  private syncing = false;
  /** Consecutive failed sync attempts; reset by the next successful sync. */
  private syncRetryCount = 0;
  private stopped = false;
  /**
   * True once the initial watch set is established. Unlike the previous
   * chokidar implementation there is no asynchronous initial "crawl" emitting
   * an `add` per existing file — `fs.watch` only reports changes from the
   * moment it's installed — so this flips to true synchronously at the end of
   * `start()`. The startup reconcile against on-disk state is handled
   * separately by the engine's catch-up sync, not by the watcher.
   */
  private ready = false;
  /**
   * Callbacks that resolve when the watch set is established. Used by tests
   * (and any production caller that cares about a clean baseline) to
   * deterministically gate on watcher readiness.
   */
  private readyWaiters: Array<() => void> = [];
  // The shared ignore matcher (built-in defaults + project .gitignore), built
  // at start and refreshed on control changes. Same root-policy source of
  // truth as the indexer.
  private ignoreMatcher: Ignore | null = null;
  /** Tracks whether `.cac/.codegraphignore` existed at the last matcher refresh. */
  private cacIgnoreActive = false;

  private readonly projectRoot: string;
  private readonly debounceMs: number;
  private readonly syncFn: (
    paths?: string[]
  ) => Promise<{ filesChanged: number; durationMs: number }>;
  private readonly onSyncComplete?: WatchOptions['onSyncComplete'];
  private readonly onSyncError?: WatchOptions['onSyncError'];
  private readonly inertForTests: boolean;

  constructor(
    projectRoot: string,
    syncFn: (paths?: string[]) => Promise<{ filesChanged: number; durationMs: number }>,
    options: WatchOptions = {}
  ) {
    this.projectRoot = projectRoot;
    this.syncFn = syncFn;
    this.debounceMs = options.debounceMs ?? 2000;
    this.onSyncComplete = options.onSyncComplete;
    this.onSyncError = options.onSyncError;
    this.inertForTests = options.inertForTests ?? false;
  }

  /**
   * Start watching for file changes.
   * Returns true if watching started successfully, false otherwise.
   */
  start(): boolean {
    if (this.recursiveWatcher || this.dirWatchers.size > 0 || this.inert) return true; // Already watching
    this.stopped = false;
    this.syncRetryCount = 0;

    // Some environments make filesystem watching unusable — most notably
    // WSL2 /mnt/ drives, where the underlying fs.watch calls block long
    // enough to break MCP startup handshakes (issue #199). Skip watching
    // there; callers fall back to manual `codegraph sync` or git sync hooks.
    const disabledReason = watchDisabledReason(this.projectRoot);
    if (disabledReason) {
      logDebug('File watcher disabled', { reason: disabledReason, projectRoot: this.projectRoot });
      return false;
    }

    // Reuse the indexer's ignore set so the watcher and indexer agree on scope.
    this.refreshIgnoreMatcher();

    try {
      if (this.inertForTests) {
        // Test-only: install no OS watcher; the seam drives events instead.
        this.inert = true;
      } else if (usesRecursiveRootWatch()) {
        this.startRecursive();
      } else {
        this.startPerDirectory();
        this.watchControlDirs();
      }

      // No async crawl to wait on: as soon as the watch set is installed we
      // have a clean baseline (pendingFiles is only populated by post-start
      // events). Clear defensively and flip ready.
      this.pendingFiles.clear();
      this.ready = true;
      for (const cb of this.readyWaiters) cb();
      this.readyWaiters.length = 0;
      if (IS_TEST_RUNTIME) liveWatchersForTests.set(this.projectRoot, this);

      logDebug('File watcher started', {
        projectRoot: this.projectRoot,
        debounceMs: this.debounceMs,
        mode: this.inertForTests ? 'inert' : usesRecursiveRootWatch() ? 'recursive' : 'per-directory',
        watchedDirs: this.dirWatchers.size || undefined,
      });
      return true;
    } catch (err) {
      // Watcher setup failed (e.g., permission denied, missing directory).
      logWarn('Could not start file watcher', { error: String(err) });
      this.stop();
      return false;
    }
  }

  /**
   * macOS: one recursive watcher for the whole tree. O(1) descriptors.
   * `filename` arrives relative to the project root (with subdirectories), so
   * it maps straight to a project-relative path.
   */
  private startRecursive(): void {
    this.recursiveWatcher = fs.watch(
      this.projectRoot,
      { recursive: true, persistent: true },
      (_event, filename) => {
        if (this.stopped) return;
        this.handleChange(filename ? normalizePath(String(filename)) : null);
      }
    );
    this.recursiveWatcher.on('error', (err: unknown) => {
      logWarn('File watcher error', { error: String(err) });
    });
  }

  /**
   * Linux: walk the (non-ignored) tree and watch each directory. One inotify
   * watch per directory reports create/modify/delete for that directory's
   * direct children, so we never watch individual files.
   */
  private startPerDirectory(): void {
    this.watchTree(this.projectRoot, /* markExisting */ false);
  }

  /**
   * Add an inotify watch for `dir` and recurse into its non-ignored
   * subdirectories. When `markExisting` is true (a directory that appeared
   * AFTER startup), the source files already inside it are recorded as pending
   * — this closes the `mkdir + write` race where files created before the new
   * directory's watch is installed would otherwise be missed until the next
   * full sync. The initial startup walk passes false (the engine's catch-up
   * sync owns the baseline).
   */
  private watchTree(dir: string, markExisting: boolean, revisit = false): void {
    if (this.dirWatchers.has(dir) && !revisit) return;
    const recursiveChild = process.platform === 'win32' && dir !== this.projectRoot;
    if (!this.dirWatchers.has(dir)) {
      if (this.dirWatchers.size >= maxDirWatches()) {
        if (!this.dirCapWarned) {
          this.dirCapWarned = true;
          logWarn('File watcher hit directory-watch cap; remaining subtrees rely on manual/periodic sync', {
            cap: maxDirWatches(),
          });
        }
        return;
      }

      let w: fs.FSWatcher;
      try {
        w = fs.watch(dir, { persistent: true, recursive: recursiveChild }, (event, filename) => {
          if (this.stopped) return;
          if (recursiveChild) {
            const rel = filename && path.relative(this.projectRoot, path.join(dir, String(filename)));
            this.handleChange(rel ? normalizePath(rel) : null);
          } else this.handleDirEvent(dir, filename, event);
        });
      } catch {
        // ENOENT / EACCES / too-many-open-files — skip this directory quietly.
        return;
      }
      w.on('error', () => {
        if (this.dirWatchers.get(dir) === w) this.unwatchDir(dir);
      });
      this.dirWatchers.set(dir, w);
    }
    if (recursiveChild) {
      // A moved-in subtree may already contain source files before the watch
      // was installed. One reconcile picks up the entire directory.
      if (markExisting) this.scheduleFullScan();
      return;
    }

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const child = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (this.shouldIgnoreDir(child)) continue;
        this.watchTree(child, markExisting, revisit);
      } else if (markExisting && entry.isFile()) {
        this.handleChange(normalizePath(path.relative(this.projectRoot, child)));
      }
    }
  }

  /**
   * Linux per-directory event handler. `filename` is relative to `dir`. A new
   * sub-directory is picked up by extending the watch tree; everything else is
   * routed through the shared change handler.
   */
  private handleDirEvent(dir: string, filename: string | Buffer | null, event: string): void {
    if (this.stopped) return;
    if (!filename) {
      this.handleChange(null);
      return;
    }
    const full = path.join(dir, String(filename));
    const relative = normalizePath(path.relative(this.projectRoot, full));
    if (SYNC_POLICY_FILES.has(relative)) return;
    if (relative === '.git') {
      this.unwatchControlDir(path.join(this.projectRoot, '.git'));
      this.unwatchControlDir(path.join(this.projectRoot, '.git/info'));
      this.watchGitControls();
      this.handleChange('.git/info/exclude');
      return;
    }
    if (this.isAlwaysIgnored(relative)) return;
    if (relative === CAC_CONFIG_DIR) {
      if (event === 'rename') {
        if (process.platform === 'win32') this.unwatchDir(full);
        this.unwatchControlDir(full);
      }
      const wasWatched = this.dirWatchers.has(full) || this.controlWatchers.has(full);
      try {
        if (fs.lstatSync(full).isDirectory()) {
          if (!this.shouldIgnoreDir(full)) {
            this.unwatchControlDir(full);
            this.watchTree(full, /* markExisting */ true);
          } else {
            this.watchCacControl();
          }
          if (!wasWatched && fs.existsSync(path.join(full, '.codegraphignore'))) {
            this.handleChange(CAC_IGNORE_FILE);
          }
          return;
        }
      } catch {
        this.unwatchDir(full);
        this.unwatchControlDir(full);
        if (this.cacIgnoreActive) {
          this.handleChange(CAC_IGNORE_FILE);
          return;
        }
      }
    }
    // A directory replaced at the same path needs a fresh Windows subtree
    // handle. A queued error from the old handle cannot remove the new one.
    if (process.platform === 'win32' && event === 'rename') this.unwatchDir(full);

    // A newly-created directory needs its own watch (recursive isn't available
    // on Linux). statSync is cheap and these events are rare relative to file
    // edits. If the path vanished (rapid create/delete) the stat throws and we
    // fall through to the change handler, which also detects directory removal.
    try {
      if (fs.statSync(full).isDirectory()) {
        if (!this.shouldIgnoreDir(full)) this.watchTree(full, /* markExisting */ true);
        return;
      }
    } catch {
      // deleted/inaccessible — treat as a normal change below
    }

    this.handleChange(normalizePath(path.relative(this.projectRoot, full)));
  }

  /**
   * Shared change handler for both watch strategies. `rel` is a
   * project-relative POSIX path. Applies the ignore + source-file filters and,
   * for a real source change, records it as pending (#403) and schedules a
   * debounced sync.
   *
   * The recursive (macOS/Windows) watcher reports events for ignored trees too
   * (one stream covers the whole repo), so the ignore check here is load-bearing
   * — it drops node_modules/dist/.git churn before any sync is scheduled.
   */
  private handleChange(rel: string | null): void {
    withoutLanguageScope(() => this.handleChangeOutsideScope(rel));
  }

  private handleChangeOutsideScope(rel: string | null): void {
    if (rel !== null && (!rel || rel === '.' || rel.startsWith('..'))) return;
    // Strategy controls are read by the next sync. In particular, deleting the
    // file must not be mistaken for a removed directory requiring a full scan.
    if (rel !== null && SYNC_POLICY_FILES.has(rel)) return;
    if (rel === CAC_CONFIG_DIR && this.cacIgnoreActive && !fs.existsSync(path.join(this.projectRoot, CAC_IGNORE_FILE))) {
      rel = CAC_IGNORE_FILE;
    }
    // Windows can report a single named file followed by anonymous events
    // when a write burst overflows the native change buffer. The names we
    // received then describe only part of the changes, including ignore rules.
    if (rel === null || this.isControlFile(rel)) {
      const ignoreChanged = rel === null || rel === '.git/info/exclude' ||
        ['.gitignore', '.codegraphignore'].includes(path.posix.basename(rel));
      if (ignoreChanged) this.refreshIgnoreMatcher();
      if (ignoreChanged && !this.inert && !usesRecursiveRootWatch()) {
        for (const directory of this.dirWatchers.keys()) {
          if (this.shouldIgnoreDir(directory) ||
              (rel === null && process.platform === 'win32' && directory !== this.projectRoot)) this.unwatchDir(directory);
        }
        // Existing watched parents must be revisited: an ignore change may
        // expose a subtree for which Linux never installed an inotify watch.
        this.watchTree(this.projectRoot, false, true);
        this.watchControlDirs();
      }
      this.scheduleFullScan();
      return;
    }
    if (this.isAlwaysIgnored(rel)) return;
    if (this.ignoreMatcher && this.ignoreMatcher.ignores(rel)) return;
    if (!isSourceFile(rel)) {
      this.maybeScheduleForRemovedDir(rel);
      return;
    }

    // Canonicalize for STORAGE so the staleness banner — which compares tool
    // responses (canonical, from the DB) against these keys — matches a change
    // made through a symlink. The filter checks above stay on the logical `rel`
    // so an ignore rule targeting the symlink name the user sees still applies.
    const canon = canonicalFilePath(this.projectRoot, rel);
    if (!isSourceFile(canon)) return;
    logDebug('File change detected', { file: canon });
    this.changeRevision++;
    if (this.ready) {
      const now = Date.now();
      const existing = this.pendingFiles.get(canon);
      this.pendingFiles.set(canon, {
        firstSeenMs: existing?.firstSeenMs ?? now,
        lastSeenMs: now,
      });
    }
    this.scheduleSync();
  }

  /**
   * Directory deletion may arrive as one event for the directory itself, with
   * no child-file events. Because that path has no source extension, silently
   * dropping it leaves every indexed child stale until an unrelated edit.
   *
   * A missing non-source path is therefore treated as a possible removed
   * directory and schedules the normal full scan-diff. Existing non-source
   * files remain ignored, so documentation/build churn does not trigger sync.
   * The occasional deleted non-source file is an intentional false positive:
   * one debounced no-op reconcile is safer than retaining a vanished subtree.
   */
  private maybeScheduleForRemovedDir(rel: string): void {
    try {
      fs.statSync(path.join(this.projectRoot, rel));
      return;
    } catch {
      // Missing or inaccessible: the full reconcile is the source of truth.
    }
    logDebug('Non-source path removed; scheduling sync for possible directory removal', {
      path: rel,
    });
    this.scheduleFullScan();
  }

  private scheduleFullScan(): void {
    this.needsFullScan = true;
    this.fullScanRevision++;
    this.changeRevision++;
    this.scheduleSync();
  }

  private refreshIgnoreMatcher(): void {
    this.ignoreMatcher = buildDefaultIgnore(this.projectRoot);
    this.cacIgnoreActive = fs.existsSync(path.join(this.projectRoot, CAC_IGNORE_FILE));
  }

  private isControlFile(rel: string): boolean {
    if (rel === '.git/info/exclude' || rel === CAC_IGNORE_FILE) return true;
    if (this.isAlwaysIgnored(rel)) return false;
    return ROOT_CONTROL_FILES.has(rel) || ['.gitignore', '.codegraphignore'].includes(path.posix.basename(rel));
  }

  private watchControlDirs(): void {
    this.watchGitControls();
    this.watchCacControl();
  }

  private unwatchControlDir(dir: string): void {
    const w = this.controlWatchers.get(dir);
    if (w) {
      try {
        w.close();
      } catch {
        /* already closed */
      }
      this.controlWatchers.delete(dir);
    }
  }

  /** .git remains excluded from the source watch tree. Only these two tiny
   * directory watches admit info/exclude events (including atomic replacement).
   * A missing .git is discovered by the root directory watch. */
  private watchGitControls(): void {
    if (this.inert || this.stopped || usesRecursiveRootWatch()) return;
    for (const relative of ['.git', '.git/info']) {
      const directory = path.join(this.projectRoot, relative);
      if (this.controlWatchers.has(directory)) continue;
      try {
        if (!fs.lstatSync(directory).isDirectory()) continue;
        const watcher = fs.watch(directory, (_event, filename) => {
          if (this.stopped) return;
          const name = String(filename);
          if (!filename || (relative === '.git' && name === 'info') || (relative === '.git/info' && name === 'exclude')) {
            if (relative === '.git') {
              this.unwatchControlDir(path.join(this.projectRoot, '.git/info'));
            }
            this.watchGitControls();
            this.handleChange('.git/info/exclude');
          }
        });
        watcher.on('error', () => { this.unwatchControlDir(directory); });
        this.controlWatchers.set(directory, watcher);
      } catch { /* Missing/inaccessible Git metadata is not a source watch failure. */ }
    }
  }

  /** `.cac` may be excluded by `.gitignore` or a whitelist `.codegraphignore`.
   * Keep a lightweight watch on `.cac` when the source watch tree skips it so
   * edits/deletions of `.cac/.codegraphignore` still trigger full reconcile. */
  private watchCacControl(): void {
    if (this.inert || this.stopped || usesRecursiveRootWatch()) return;
    const directory = path.join(this.projectRoot, CAC_CONFIG_DIR);
    if (this.dirWatchers.has(directory)) {
      this.unwatchControlDir(directory);
      return;
    }
    if (this.controlWatchers.has(directory)) return;
    try {
      if (!fs.lstatSync(directory).isDirectory()) return;
      const watcher = fs.watch(directory, (_event, filename) => {
        if (this.stopped) return;
        const name = filename ? String(filename) : '';
        if (!filename || name === '.codegraphignore') {
          this.handleChange(CAC_IGNORE_FILE);
        }
      });
      watcher.on('error', () => { this.unwatchControlDir(directory); });
      this.controlWatchers.set(directory, watcher);
    } catch { /* Missing/inaccessible .cac directory is not a watch failure. */ }
  }

  /** Close and forget the watch for a directory that errored/was removed. */
  private unwatchDir(dir: string): void {
    const w = this.dirWatchers.get(dir);
    if (w) {
      try {
        w.close();
      } catch {
        /* already closed */
      }
      this.dirWatchers.delete(dir);
    }
  }

  /** Our own dirs are always ignored, regardless of .gitignore. */
  private isAlwaysIgnored(rel: string): boolean {
    // First path segment. Ignore any CodeGraph data dir — the active one AND a
    // sibling like `.codegraph-win` a second environment (Windows/WSL) created
    // in the same tree, so neither side watches the other's index (#636).
    const top = rel.split('/')[0] ?? rel;
    return (
      isCodeGraphDataDir(top) ||
      rel === '.git' || rel.startsWith('.git/')
    );
  }

  /**
   * True for any directory that should NOT be watched (used while building the
   * Linux per-directory watch tree). Tests the directory form of the path so a
   * dir-only ignore rule like `build/` matches.
   */
  private shouldIgnoreDir(dirPath: string): boolean {
    const rel = normalizePath(path.relative(this.projectRoot, dirPath));
    if (!rel || rel === '.' || rel.startsWith('..')) return false; // root / outside
    if (this.isAlwaysIgnored(rel)) return true;
    if (!this.ignoreMatcher) return false;
    return this.ignoreMatcher.ignores(rel + '/');
  }

  /**
   * Stop watching for file changes.
   */
  stop(): void {
    this.stopped = true;

    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }

    if (this.recursiveWatcher) {
      try {
        this.recursiveWatcher.close();
      } catch {
        /* already closed */
      }
      this.recursiveWatcher = null;
    }
    for (const w of this.dirWatchers.values()) {
      try {
        w.close();
      } catch {
        /* already closed */
      }
    }
    this.dirWatchers.clear();
    for (const watcher of this.controlWatchers.values()) watcher.close();
    this.controlWatchers.clear();
    this.dirCapWarned = false;
    this.syncRetryCount = 0;
    this.inert = false;

    this.pendingFiles.clear();
    this.ready = false;
    this.ignoreMatcher = null;
    this.cacIgnoreActive = false;
    if (IS_TEST_RUNTIME) liveWatchersForTests.delete(this.projectRoot);
    logDebug('File watcher stopped');
  }

  /**
   * @internal Test-only: feed a synthetic project-relative change through the
   * same filter → pendingFiles → debounced-sync path a real fs.watch event
   * takes. Lets the watcher / staleness-banner suites stay deterministic
   * instead of racing on OS watch-delivery latency. See
   * {@link __emitWatchEventForTests}.
   */
  ingestEventForTests(relPath: string): void {
    this.handleChange(normalizePath(relPath));
  }

  /**
   * Whether the watcher is currently active.
   */
  isActive(): boolean {
    return (this.recursiveWatcher !== null || this.dirWatchers.size > 0 || this.inert) && !this.stopped;
  }

  /**
   * Resolves once the watch set has been installed (or immediately if it
   * already has). Useful for tests that need a deterministic boundary before
   * asserting on `pendingFiles`.
   *
   * Production callers don't need this: `pendingFiles` is read continuously,
   * the staleness banner is always correct (empty or populated), and there is
   * no asynchronous initial-scan window with `fs.watch`.
   */
  waitUntilReady(timeoutMs = 10000): Promise<void> {
    if (this.ready) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        const idx = this.readyWaiters.indexOf(handler);
        if (idx >= 0) this.readyWaiters.splice(idx, 1);
        reject(new Error(`FileWatcher.waitUntilReady timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      const handler = () => { clearTimeout(t); resolve(); };
      this.readyWaiters.push(handler);
    });
  }

  /**
   * Schedule a trailing-edge sync. A normal one- or two-file editor save uses
   * a short quiet window; larger bursts retain the configured debounce so they
   * still coalesce into one update.
   */
  private scheduleSync(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    // Keep an explicitly shorter configured debounce authoritative. The 100ms
    // floor applies only to the adaptive window, not to larger event bursts.
    const quickMs = Math.max(100, Math.min(QUICK_SYNC_QUIET_MS, this.debounceMs));
    const delay =
      this.pendingFiles.size <= QUICK_SYNC_MAX_PENDING
        ? quickMs
        : this.debounceMs;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.flush();
    }, delay);
  }

  /** Failed syncs retry with bounded exponential backoff, never quick-fire. */
  private scheduleRetrySync(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    const delay = Math.min(
      this.debounceMs * 2 ** Math.max(0, this.syncRetryCount - 1),
      MAX_RETRY_BACKOFF_MS
    );
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.flush();
    }, delay);
  }

  /**
   * Flush pending changes by running sync.
   *
   * pendingFiles is NOT cleared at the start of sync — entries are removed
   * only after sync commits successfully, and only for entries whose
   * lastSeenMs <= syncStartedMs. That way, a query that arrives mid-sync
   * still sees the affected files marked stale (the DB hasn't been updated
   * yet), and an event that lands mid-sync persists into the follow-up.
   *
   * On sync failure pendingFiles is left untouched — every edit is still
   * unindexed, and the rescheduled sync will absorb the same set next time.
   */
  private async flush(): Promise<void> {
    // If already syncing, the post-sync check will re-trigger
    if (this.syncing || this.stopped) return;

    this.syncStartedMs = Date.now();
    this.syncing = true;
    const fullScanRevision = this.fullScanRevision;

    // Plain file events fully describe the work, so avoid an O(repository)
    // scan. Directory removals, retries without a file set, and branch-sized
    // event storms retain the full reconcile as the correctness backstop.
    const scopedPaths =
      !this.needsFullScan &&
      this.pendingFiles.size > 0 &&
      this.pendingFiles.size <= SCOPED_SYNC_MAX_PENDING
        ? [...this.pendingFiles.keys()]
        : undefined;

    try {
      const result = await withoutLanguageScope(() => this.syncFn(scopedPaths));
      if (!scopedPaths && fullScanRevision === this.fullScanRevision) this.needsFullScan = false;
      this.syncRetryCount = 0;
      // Remove entries whose most recent event predates this sync — those
      // edits are now in the DB. Entries with lastSeenMs > syncStartedMs
      // arrived mid-sync; whether the in-flight sync captured them depends
      // on when sync read that file, so we keep them as pending and let
      // the follow-up sync handle them. We prefer false positives ("shown
      // stale, actually fresh" → at worst one extra Read) over false
      // negatives ("shown fresh, actually stale" → misleads the agent).
      for (const [filePath, info] of this.pendingFiles) {
        if (info.lastSeenMs <= this.syncStartedMs) {
          this.pendingFiles.delete(filePath);
        }
      }
      this.onSyncComplete?.(result);
    } catch (err) {
      this.syncRetryCount += 1;
      if (err instanceof LockUnavailableError) {
        // Lock-failure no-op (another writer holds the lock). pendingFiles
        // stays intact and the `finally` block reschedules. Debug-only —
        // a long external index would otherwise spam stderr every cycle.
        logDebug('Watch sync skipped: file lock unavailable', {
          pendingFiles: this.pendingFiles.size,
        });
      } else {
        const error = err instanceof Error ? err : new Error(String(err));
        logWarn('Watch sync failed', { error: error.message });
        this.onSyncError?.(error);
      }
      // Failure: leave pendingFiles untouched. Every edit it tracks is
      // still unindexed; the rescheduled sync sees the same set.
    } finally {
      this.syncing = false;

      // If pending files remain (mid-sync events, or this sync failed),
      // schedule another pass.
      if ((this.pendingFiles.size > 0 || this.needsFullScan) && !this.stopped) {
        if (this.syncRetryCount > 0) {
          this.scheduleRetrySync();
        } else {
          this.scheduleSync();
        }
      }
    }
  }

  /**
   * Snapshot of files seen by the watcher since the last successful sync.
   *
   * Used by MCP tool responses to mark stale results without blocking on a
   * sync: a tool that returns a hit in `src/foo.ts` while `src/foo.ts` is in
   * this list tells the agent "Read this file directly, the index lags."
   *
   * `indexing` is true when a sync is currently in flight whose start time is
   * AFTER this file's most recent event — i.e. that sync will absorb the
   * edit. False means the file is still inside the debounce window and no
   * sync has started yet (a follow-up call a few hundred ms later may show
   * `indexing: true` or the file may have left the list entirely).
   *
   * Cheap: O(pendingFiles.size), no I/O, no locks.
   */
  getPendingFiles(): PendingFile[] {
    const result: PendingFile[] = [];
    for (const [filePath, info] of this.pendingFiles) {
      result.push({
        path: filePath,
        firstSeenMs: info.firstSeenMs,
        lastSeenMs: info.lastSeenMs,
        indexing: this.syncing && this.syncStartedMs >= info.lastSeenMs,
      });
    }
    return result;
  }
}

/**
 * Test-only: synthesize a source-file change for the live watcher running at
 * `projectRoot`, exercising the real filter → pendingFiles → debounced-sync
 * logic without depending on fs.watch delivery timing (which races under
 * parallel vitest). `relPath` is project-relative POSIX (e.g. "src/foo.ts").
 * Returns false if no live watcher is registered for that root (e.g. outside a
 * test runtime, where the registry is intentionally not populated).
 */
export function __emitWatchEventForTests(projectRoot: string, relPath: string): boolean {
  const w = liveWatchersForTests.get(projectRoot);
  if (!w) return false;
  w.ingestEventForTests(relPath);
  return true;
}
