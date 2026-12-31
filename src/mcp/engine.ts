/**
 * MCP shared engine — the heavyweight, *shared* state for an MCP server:
 * the project's {@link CodeGraph} instance, file watcher, and the
 * {@link ToolHandler} cache for cross-project queries.
 *
 * One engine, many sessions:
 * - direct mode (single stdio session) instantiates one engine + one session;
 * - daemon mode instantiates one engine and a new session per socket
 *   connection. Every session reads from the same SQLite WAL and the same
 *   inotify watch set — that's the entire point of issue #411.
 */

import type CodeGraph from '../index';
import { findNearestCodeGraphRoot, isInitialized } from '../directory';
import { watchDisabledReason, isAutoSyncDisabled } from '../sync';
import { ToolHandler } from './tools';
import { drainGenerationCollections } from '../sync/generation-store';

// Lazy-load the heavy CodeGraph chain (sqlite + query/graph/context layers) OFF
// the MCP startup path. It's only needed once a tool actually opens a project —
// not to answer initialize/tools-list — so deferring it lets `serve --mcp` (and
// the daemon it spawns) bind + register tools in ~Node-startup time instead of
// ~800ms, closing the "No such tool available" cold-start race that made headless
// agents flounder. require() is sync + cached on the CommonJS build.
const loadCodeGraph = (): typeof import('../index').default =>
  (require('../index') as typeof import('../index')).default;

export interface MCPEngineOptions {
  /**
   * Whether to start the file watcher when initializing. Daemon and direct
   * modes both want this true; tests may set it false to keep the engine
   * cheap. Honors {@link watchDisabledReason} regardless.
   */
  watch?: boolean;
  /**
   * Whether to run the post-open background catch-up sync. Defaults to true
   * unless `CODEGRAPH_NO_CATCHUP=1` or `CODEGRAPH_NO_AUTO_SYNC=1` is set.
   */
  catchUp?: boolean;
}

/**
 * Shared MCP engine. Thread-safe in the sense that multiple sessions can
 * call its methods concurrently — internally it serializes initialization
 * through a single promise so multiple sessions racing each other on first
 * connect never double-open the SQLite file.
 */
export class MCPEngine {
  private cg: CodeGraph | null = null;
  private toolHandler: ToolHandler;
  // Project root we resolved to. Null until `ensureInitialized` succeeds
  // (or null forever if no .codegraph-wx/ ever turned up — that's a valid
  // state for the engine, since cross-project queries still work).
  private projectPath: string | null = null;
  // Set on first `ensureInitialized` so subsequent sessions don't redo work.
  private initPromise: Promise<void> | null = null;
  private watcherStarted = false;
  private opts: Required<MCPEngineOptions>;
  private closed = false;
  private pendingClose: Promise<void> = Promise.resolve();
  private drainPromise: Promise<void> | null = null;

  constructor(opts: MCPEngineOptions = {}) {
    this.opts = {
      watch: opts.watch ?? true,
      catchUp: opts.catchUp ?? true,
    };
    this.toolHandler = new ToolHandler(null);
  }

  /**
   * Convenience for {@link MCPServer} compatibility: pre-seed an explicit
   * project path (from the `--path` CLI flag) without yet opening it. This
   * keeps the synchronous constructor cheap; the actual open happens on the
   * first `ensureInitialized` call.
   */
  setProjectPathHint(projectPath: string): void {
    this.projectPath = projectPath;
    this.toolHandler.setDefaultProjectHint(projectPath);
  }

  /** Project root that the engine resolved on first init (null if none). */
  getProjectPath(): string | null {
    return this.projectPath;
  }

  /** Shared ToolHandler — sessions delegate tool dispatch through this. */
  getToolHandler(): ToolHandler {
    return this.toolHandler;
  }

  /** Whether the default project's CodeGraph is open. */
  hasDefaultCodeGraph(): boolean {
    return this.toolHandler.hasDefaultCodeGraph();
  }

  /**
   * Walk up from `searchFrom` to find the nearest `.codegraph-wx/` and open it.
   * Idempotent: concurrent callers share one in-flight init; subsequent
   * callers after success are no-ops.
   *
   * The original `MCPServer.tryInitializeDefault` carried the same retry-on-
   * subsequent-tool-call semantics; we preserve them by NOT throwing when the
   * search misses (just leaves `cg` null so the next call can retry).
   */
  async ensureInitialized(searchFrom: string, exactRoot = false): Promise<void> {
    if (this.closed) return;
    if (this.toolHandler.hasDefaultCodeGraph()) return;
    if (this.initPromise) {
      try { await this.initPromise; } catch { /* let caller retry */ }
      return;
    }

    this.initPromise = this.doInitialize(searchFrom, exactRoot).finally(() => {
      this.initPromise = null;
    });
    try {
      await this.initPromise;
    } catch {
      // Init errors are logged inside `doInitialize`; falling through here
      // matches MCPServer's previous "retry on next tool call" behavior.
    }
  }

  /**
   * Synchronous last-resort init used by the per-session retry loop when the
   * background `ensureInitialized` already finished (or failed) and we need
   * to pick up a project that appeared *after* the engine started.
   */
  retryInitializeSync(searchFrom: string, exactRoot = false): void {
    if (this.closed) return;
    if (this.toolHandler.hasDefaultCodeGraph()) return;
    this.toolHandler.setDefaultProjectHint(searchFrom);
    const resolvedRoot = exactRoot ? (isInitialized(searchFrom) ? searchFrom : null) : findNearestCodeGraphRoot(searchFrom);
    if (!resolvedRoot) return;
    try {
      // Close any previously failed instance to avoid leaking resources.
      if (this.cg) {
        try { this.cg.close(); } catch { /* ignore */ }
        this.cg = null;
      }
      this.cg = loadCodeGraph().openSync(resolvedRoot);
      this.projectPath = resolvedRoot;
      this.toolHandler.setDefaultCodeGraph(this.cg);
      this.startWatching();
      this.catchUpSync();
    } catch {
      // Still failing — caller will try again on the next tool call.
    }
  }

  /**
   * Close everything. Used on graceful daemon shutdown (SIGTERM/idle timeout)
   * and on direct-mode stop. Idempotent.
   */
  stop(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.cg) {
      // Stop events and the rebuild child immediately, but let admitted MCP
      // requests finish SQL reads and freshness postprocessing before closing
      // either their pinned reader or this default readiness facade.
      try { this.cg.unwatch(); } catch { /* continue shutdown */ }
      try { this.cg.abortActiveWork(); } catch { /* continue shutdown */ }
    }
    this.toolHandler.closeAll();
    if (this.cg) {
      const graph = this.cg;
      if (graph.isIndexing?.()) {
        // A cancelled child/write still owns its DB and root lock until its
        // operation unwinds. Closing here would race its final cleanup.
        this.pendingClose = graph.whenIdle().then(() => {
          this.toolHandler.closeOwnedDefaultWhenIdle(graph);
        });
      } else {
        try { this.toolHandler.closeOwnedDefaultWhenIdle(graph); } catch { /* ignore */ }
      }
      this.cg = null;
    }
  }

  /** Process owners must await this before exit; stop() alone only starts shutdown.
   * The bound protects clients from a stuck tool. OS lease release on process
   * death plus startup collection remains the safe fallback, never forced GC. */
  stopAndDrain(timeoutMs = 10_000): Promise<void> {
    if (this.drainPromise) return this.drainPromise;
    this.stop();
    this.drainPromise = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          (async () => {
            await this.initPromise;
            await this.pendingClose;
            await this.toolHandler.whenIdle();
            await drainGenerationCollections();
          })(),
          new Promise<void>(resolve => {
            timer = setTimeout(() => {
              process.stderr.write('[CodeGraph MCP] Shutdown drain timed out; restart will safely reclaim retired generations.\n');
              resolve();
            }, timeoutMs);
          }),
        ]);
      } finally { if (timer) clearTimeout(timer); }
    })();
    return this.drainPromise;
  }

  private async doInitialize(searchFrom: string, exactRoot = false): Promise<void> {
    this.toolHandler.setDefaultProjectHint(searchFrom);

    const resolvedRoot = exactRoot ? (isInitialized(searchFrom) ? searchFrom : null) : findNearestCodeGraphRoot(searchFrom);
    if (!resolvedRoot) {
      // No .codegraph-wx/ above searchFrom. Sessions may still discover one later via roots/list
      this.projectPath = searchFrom;
      return;
    }

    this.projectPath = resolvedRoot;
    try {
      const graph = await loadCodeGraph().open(resolvedRoot);
      if (this.closed) { graph.close(); return; }
      this.cg = graph;
      this.toolHandler.setDefaultCodeGraph(this.cg);
      this.startWatching();
      this.catchUpSync();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[CodeGraph MCP] Failed to open project at ${resolvedRoot}: ${msg}\n`);
    }
  }

  /**
   * Start file watching on the active CodeGraph instance. Idempotent — the
   * watcher is per-engine, not per-session, which is why the daemon path
   * collapses N inotify sets to one. The wording of the disabled-reason log
   * exactly matches the prior in-tree implementation so log-driven dashboards
   * keep working.
   */
  private startWatching(): void {
    if (!this.cg || this.watcherStarted || !this.opts.watch) return;

    const disabledReason = watchDisabledReason(this.projectPath ?? process.cwd());
    if (disabledReason) {
      const hint = isAutoSyncDisabled()
        ? 'The graph will not auto-update; run `codegraph sync` manually to refresh.'
        : 'The graph will not auto-update; run `codegraph sync` (or install the git sync hooks via `codegraph init`) to refresh.';
      process.stderr.write(
        `[CodeGraph MCP] File watcher disabled — ${disabledReason}. ${hint}\n`
      );
      this.watcherStarted = true;
      return;
    }

    // Optional override for the debounce window via env var (issue #403).
    // Useful for workspaces with bursty writes (formatter-on-save chains,
    // large generated outputs) where the 2s default fires too often. Clamped
    // to [100ms, 60s]; out-of-range / non-numeric values fall back to the
    // FileWatcher default. We log the active value so it's discoverable.
    const debounceMs = parseDebounceEnv(process.env.CODEGRAPH_WATCH_DEBOUNCE_MS);
    if (debounceMs !== undefined) {
      process.stderr.write(`[CodeGraph MCP] File watcher debounce: ${debounceMs}ms (CODEGRAPH_WATCH_DEBOUNCE_MS)\n`);
    }

    const started = this.cg.watch({
      debounceMs,
      onSyncComplete: (result) => {
        if (result.filesChanged > 0) {
          process.stderr.write(
            `[CodeGraph MCP] Auto-synced ${result.filesChanged} file(s) in ${result.durationMs}ms\n`
          );
        }
      },
      onSyncError: (err) => {
        process.stderr.write(`[CodeGraph MCP] Auto-sync error: ${err.message}\n`);
      },
    });

    this.watcherStarted = true;
    if (started) {
      process.stderr.write('[CodeGraph MCP] File watcher active — graph will auto-sync on changes\n');
    } else {
      process.stderr.write(
        '[CodeGraph MCP] File watcher unavailable on this platform — run `codegraph sync` to refresh the graph after changes.\n'
      );
    }
  }

  /**
   * Reconcile the index with the current filesystem once, right after open —
   * catches edits, adds, deletes, and `git pull`/`checkout` changes made while
   * no watcher was running. Queries proceed immediately while this promise runs
   * in the background (`status` surfaces refresh state and failures). An
   * explicit positive interaction budget opts into a shared bounded wait.
   */
  private catchUpSync(): void {
    const cg = this.cg;
    if (!cg) return;
    if (!this.opts.catchUp || isAutoSyncDisabled() || process.env.CODEGRAPH_NO_CATCHUP === '1') {
      const reason = isAutoSyncDisabled() ? 'CODEGRAPH_NO_AUTO_SYNC=1' : 'CODEGRAPH_NO_CATCHUP=1';
      process.stderr.write(`[CodeGraph MCP] Startup catch-up sync disabled (${reason})\n`);
      return;
    }
    // When file watching is explicitly disabled (e.g. `--no-watch` / `CODEGRAPH_NO_WATCH=1` on a
    // pre-indexed large repo) AND the DB was built with an older extraction version (`isIndexStale`),
    // calling `cg.sync()` would silently trigger a multi-minute full-repo re-extraction on every
    // MCP launch and spam `⚠️ Index refresh is still running` on every tool call. Skip automatic
    // full rebuild unless explicitly opted in; the user can upgrade explicitly via `codegraph index`.
    const watchDisabled = !this.opts.watch || watchDisabledReason(this.projectPath ?? process.cwd()) !== null;
    if (
      process.env.CODEGRAPH_ALLOW_STALE_CATCHUP_REBUILD !== '1' &&
      watchDisabled &&
      typeof cg.isIndexStale === 'function' &&
      cg.isIndexStale()
    ) {
      process.stderr.write(
        '[CodeGraph MCP] Skipping automatic catch-up rebuild on older extraction version (--no-watch active); run `codegraph index` to upgrade.\n',
      );
      return;
    }
    const p = cg
      .sync()
      .then((result) => {
        if (result.complete === false || (result.filesChecked === 0 && result.durationMs === 0)) {
          throw new Error('Index refresh did not complete; graph data is not fully ready.');
        }
        const changed = result.filesAdded + result.filesModified + result.filesRemoved;
        if (changed > 0) {
          process.stderr.write(`[CodeGraph MCP] Caught up ${changed} file(s) changed since last run\n`);
        }
        return { changedFiles: changed, nodesUpdated: result.nodesUpdated };
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[CodeGraph MCP] Catch-up sync failed: ${msg}\n`);
        // ToolHandler consumes the rejection immediately: tools stay usable,
        // but retain an explicit catch-up-failed freshness warning.
        throw err;
      });
    this.toolHandler.setCatchUpGate(p);
  }
}

/**
 * Parse and clamp the CODEGRAPH_WATCH_DEBOUNCE_MS env override.
 *
 * Issue #403: workspaces with bursty writes (formatter-on-save, multi-file
 * refactors) sometimes want a longer quiet window before sync. Returns
 * `undefined` for unset / empty / non-numeric / out-of-range values so the
 * FileWatcher default (2000ms) takes over — never throws.
 *
 * Clamp range: 100ms (faster would mean a sync per keystroke) to 60s (longer
 * and the watcher feels broken). Out-of-range values are treated as "ignore
 * this misconfiguration" rather than capped, since silently capping a 0 or
 * a typoed value would mask a real config bug.
 */
export function parseDebounceEnv(raw: string | undefined): number | undefined {
  if (!raw || !raw.trim()) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n)) return undefined;
  if (n < 100 || n > 60000) return undefined;
  return n;
}
