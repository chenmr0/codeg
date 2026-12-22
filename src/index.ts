/**
 * CodeGraph
 *
 * A local-first code intelligence system that builds a semantic
 * knowledge graph from any codebase.
 */

import { openedDirectoryIdentity } from './path-identity';
import * as path from 'path';
import { appendAdaptiveLog, formatAdaptiveDecision } from './sync/adaptive-log';
import { resolveSyncPolicy, resolvedSyncPolicy, type ResolvedSyncPolicy } from './sync/sync-policy';
import { createHash } from 'crypto';
import { existsSync, statSync, realpathSync, lstatSync, openSync, fstatSync, readSync, closeSync, readFileSync, constants } from 'fs';
import {
  Node,
  Edge,
  FileRecord,
  ExtractionResult,
  ExtractionError,
  Subgraph,
  TraversalOptions,
  SearchOptions,
  SearchResult,
  Context,
  GraphStats,
  TaskInput,
  TaskContext,
  BuildContextOptions,
  FindRelevantContextOptions,
  RelationshipDirection,
  EdgeKind,
  DirectRelationshipGroup,
  ReferenceSiteOptions,
  ReferenceSitePage,
} from './types';
import { DatabaseConnection, DatabaseOpenError } from './db';
import { createDatabase } from './db/sqlite-adapter';
import { WalCheckpointValve, resolveWalValveMb } from './db/wal-valve';
import { QueryBuilder } from './db/queries';
import {
  isInitialized,
  hasIndexForOpen,
  getCodeGraphDir,
  createDirectory,
  removeDirectory,
  validateDirectory,
} from './directory';
import {
  ExtractionOrchestrator,
  IndexProgress,
  IndexResult,
  SyncResult,
  scanSyncInventory,
  finishUnchangedSyncInventory,
  summarizeSyncCandidates,
  type SyncInventory,
  extractFromSource,
  initGrammars,
} from './extraction';
import { clearTimeoutSkip, loadTimeoutSkipMap } from './extraction/timeout-skip';
import { clearGitSyncEpoch, saveGitSyncEpoch } from './extraction/git-fast-sync';
import {
  ReferenceResolver,
  createResolver,
  ResolutionResult,
} from './resolution';
import { GraphTraverser, GraphQueryManager } from './graph';
import { ContextBuilder, createContextBuilder } from './context';
import { Mutex, canonicalFilePath } from './utils';
import { GenerationWriterLock, resolveGeneration, createGeneration, publishGeneration, hasRebuildDiskSpace, acquireCurrentGenerationLease, acquireGenerationLease, cleanupGenerationCandidate, collectRetiredGenerations, type GenerationLease } from './sync/generation-store';
import { installSourceOwnership, isSourceOwned, beginSourceWrite, finishSourceWrite } from './sync/source-ownership';
import { adaptiveRuntimeKey, adaptiveConfigFingerprint, chooseStructuralStrategy, hasCanonicalScope,
  assertRebuildSourceEligibility, AdaptiveSourceIneligibleError,
  type AdaptiveDecision, type AdaptivePlan, type AdaptiveFallbackPolicy, type AdaptiveRuleSelection } from './sync/adaptive-plan';
import { runRebuildChild, runAdaptiveReadWorker } from './sync/rebuild-controller';
import { reconcilePublishedSource, publicationContext, type VerifiedPublicationContext } from './sync/publication-catchup';
import { isMacroSource, macroContextFingerprint } from './extraction/macro-scan';
import { PortableCoordinator, type PortableLease } from './sync/portable/protocol';
import { createPortableFacade, prepareSmallSync, type PortableReadPin } from './sync/portable/facade';
import { initializeIdentity, metadata as portableMetadata, setMetadata as setPortableMetadata, CATCHUP, PUBLICATION_MACROS, PUBLICATION_FRAMEWORKS, COST_HISTORY } from './sync/portable/metadata';
import { FileWatcher, WatchOptions, PendingFile, LockUnavailableError } from './sync';
import { SEMANTIC_CONFIG_KEY, SEMANTIC_REINDEX_PENDING, semanticConfigFingerprint, requiresSemanticReindex, indexConfigFingerprints } from './sync/index-policy';
import { EXTRACTION_VERSION } from './extraction/extraction-version';
import { recoverAppendDeltas } from './extraction/append-delta';
import { getLanguageScopeKey, withLanguageScope } from './extraction/language-scope';
import { isPruneMacroCallsEnabled } from './extraction/symbol-scope';
import { REWIRE_RECOVERY_PREFIX, SyncRetryState } from './extraction/sync-retry-state';
import { StoreWriter, type ReplaceFileStore } from './extraction/store-writer';
import {
  collectPersistedIndexDiagnostics,
  isDeclarationMacroRecoverySkipped,
} from './extraction/diagnostics';
import { deriveProjectNameTokens } from './search/query-utils';
import { CodeGraphPackageVersion } from './mcp/version';
import { cancelRawEvidenceScans } from './mcp/raw-source-worker-client';
import { ResolutionDiagnostics } from './resolution/diagnostics';
import { syncNameLookupMode } from './resolution/name-lookup';

// A 10,000-reference page can hold the MCP event loop for seconds. Sync
// persists smaller complete batches, yielding with no open reader/transaction.
const SYNC_REFERENCE_BATCH_SIZE = 250;
const SYNC_FAILED_REFERENCE_NAME_CEILING = 500;
const SYNTHESIS_PENDING = 'index_synthesis_pending';
const SYNC_FAILURE_BASELINE = 'index_sync_failure_baseline';
// Version 1 requires a durable completion proof from the full synthesis tail.
// Pre-proof indexes may have silently discarded sync synthesis diagnostics.
const SYNTHESIS_VERSION = '1';
const SYNTHESIS_COMPLETED_VERSION = 'index_synthesis_completed_version';
// Compatibility is availability, never proof of complete derived coverage.
const LEGACY_SYNTHESIS_UNVERIFIED = 'index_legacy_synthesis_unverified';
const SYNTHESIS_VERIFICATION_STARTED = 'index_synthesis_verification_started';

function isSynthesisDiagnostic(diagnostic: Pick<ExtractionError, 'code'>): boolean {
  return diagnostic.code?.startsWith('synthesis_') ?? false;
}

// Re-export types for consumers
export * from './types';
// Storage building blocks for embedded/SDK consumers that drive the graph
// directly (open a DB, run prepared queries) rather than through the CodeGraph
// facade. Exposed from the package entry so they no longer require deep imports
// into dist/ (issue #354).
export { getDatabasePath, DatabaseConnection } from './db';
export { QueryBuilder } from './db/queries';
export {
  getCodeGraphDir,
  isInitialized,
  findNearestCodeGraphRoot,
  CODEGRAPH_DIR,
} from './directory';
export { IndexProgress, IndexResult, SyncResult } from './extraction';
export { detectLanguage, isLanguageSupported, isGrammarLoaded, getSupportedLanguages, initGrammars, loadGrammarsForLanguages, loadAllGrammars } from './extraction';
export { ResolutionResult } from './resolution';
export {
  CodeGraphError,
  FileError,
  ParseError,
  DatabaseError,
  SearchError,
  VectorError,
  ConfigError,
  Logger,
  setLogger,
  getLogger,
  silentLogger,
  defaultLogger,
} from './errors';
export { Mutex, FileLock, processInBatches, debounce, throttle, MemoryMonitor } from './utils';
export { FileWatcher, WatchOptions, PendingFile, LockUnavailableError } from './sync';
export { MCPServer } from './mcp';

/** A sync made partial progress but left one or more changed files stale. */
export class SyncIncompleteError extends Error {
  constructor(public readonly result: SyncResult) {
    const failed = result.failedFilePaths ?? [];
    const sample = failed.slice(0, 3).join(', ');
    const suffix = failed.length > 3 ? ` (+${failed.length - 3} more)` : '';
    super(
      `CodeGraph sync incomplete: ${result.filesErrored ?? failed.length} file(s) failed` +
      (sample ? ` (${sample}${suffix})` : ''),
    );
    this.name = 'SyncIncompleteError';
  }
}

/**
 * Options for initializing a new CodeGraph project
 */
export interface InitOptions {
  /** @internal CLI diagnostics; called before publication, never after success. */
  onIndexResult?: (result: IndexResult) => void;
  /** Emit detailed indexing diagnostics. */
  verbose?: boolean;
  /** Cancel before initial storage publication. */
  signal?: AbortSignal;
  /** Whether to run initial indexing after init */
  index?: boolean;

  /** Progress callback for indexing */
  onProgress?: (progress: IndexProgress) => void;
}

/**
 * Options for opening an existing CodeGraph project
 */
export interface OpenOptions {
  /** Whether to run sync if files have changed */
  sync?: boolean;

  /** Whether to run in read-only mode */
  readOnly?: boolean;
}

/**
 * Options for indexing
 */
export interface IndexOptions {
  /** Progress callback */
  onProgress?: (progress: IndexProgress) => void;

  /** Abort signal for cancellation */
  signal?: AbortSignal;

  /** Enable verbose logging (worker lifecycle, memory, timeouts) */
  verbose?: boolean;
}

/** Options for incremental synchronization. */
export interface SyncOptions extends IndexOptions {
  /** @internal Parser inputs verified against the post-publication source inventory. */
  [publicationContext]?: VerifiedPublicationContext;
  /** @internal The CLI renderer only displays progress and scan notices; SDK callbacks may edit source. */
  displayOnlyProgress?: boolean;
  /** Optional native fallback notice sink. Library/MCP/watch callers stay silent by default. */
  onScanFallback?: (message: string) => void;
  /**
   * Exact project-relative source paths reported by the file watcher.
   * @internal Callers without a complete event set must leave this undefined.
   */
  paths?: string[];
  /** Override the project setting for automatic rebuilding; false still permits normal sync. */
  adaptive?: boolean;
  /** Internal full-hash reconciliation overrides the ordinary stat shortcut. */
  forceReindexPaths?: string[];
  /** Per-call structural thresholds override project fields; they are not timing guarantees. */
  adaptiveFallback?: Partial<AdaptiveFallbackPolicy>;
  /** Enable or disable each fixed rebuild rule for this invocation. */
  adaptiveRules?: AdaptiveRuleSelection;
  /** @internal Per-invocation policy shared by forwarded writers and child processes. */
  [resolvedSyncPolicy]?: ResolvedSyncPolicy;
  /** Decision diagnostics; no stdout output is emitted for library/MCP callers. */
  onAdaptiveDecision?: (decision: AdaptiveDecision) => void;
  /** Surface root writer lock contention as an error instead of returning the all-zero watcher sentinel. */
  throwOnLockUnavailable?: boolean;
}

interface PreparedSync {
  startedAt: number;
  tracked: FileRecord[];
  inventory?: SyncInventory;
  policyFiles: ReadonlyArray<{ path: string }>;
  policy: ReturnType<typeof indexConfigFingerprints>;
}

/** Read visibility for the most recent in-process refresh; not a completion stamp. */
export interface IndexDataReadiness {
  generation: number;
  symbolsReady: boolean;
  relationshipsReady: boolean;
}

/**
 * Main CodeGraph class
 *
 * Provides the primary interface for interacting with the code knowledge graph.
 */
export class CodeGraph {
  // Exceptional native close failures must stay protected until retry/process
  // exit; GC order must not release a lease before its still-live DB handle.
  private static failedOpens = new Map<GenerationLease, DatabaseConnection>();
  private static failedCloses = new Set<CodeGraph>();
  // Initialization has no facade to own a failed native handle. Keep both its
  // connection and the independent writer fence alive until process exit.
  private static failedPortableInitializations = new Map<PortableLease, DatabaseConnection>();
  private static failedPortableBuilds = new Map<PortableLease, CodeGraph | DatabaseConnection>();
  private db: DatabaseConnection;
  /** @internal Query boundary for upstream Explore; the caller never closes this handle. */
  getExploreQueryConnection(): import('./db/sqlite-adapter').SqliteDatabase {
    return this.db.getDb();
  }

  private queries: QueryBuilder;
  private projectRoot: string;
  private orchestrator: ExtractionOrchestrator;
  private initializedResolver?: ReferenceResolver;
  private get resolver(): ReferenceResolver {
    return this.initializedResolver ??= createResolver(this.projectRoot, this.queries);
  }
  private graphManager: GraphQueryManager;
  private traverser: GraphTraverser;
  private contextBuilder: ContextBuilder;

  // Mutex for preventing concurrent indexing operations (in-process)
  private indexMutex = new Mutex();
  private dataReadiness: (IndexDataReadiness & { watchRevision: number }) | null = null;
  private refreshGeneration = 0;
  private watchRevisionBase = 0;

  // File lock for preventing concurrent writes across processes (CLI, MCP, git hooks)
  private fileLock: GenerationWriterLock;
  private readonly dataDir: string;
  private readonly openedDirectories: ReturnType<typeof openedDirectoryIdentity>;
  private readonly shadowCandidate: boolean;
  private portableBound = false;
  // Only an unpublished, newly created database may use disposable fast-init.
  private disposableCandidate = false;
  private readOnly: boolean;
  private readonly pinnedRead: boolean;
  private closed = false;
  private generationLease?: GenerationLease;
  private activeBuild: AbortController | null = null;
  private forwardedWriter: CodeGraph | null = null;
  private generationReaders = new Map<string, { graph: CodeGraph; references: number; retired: boolean }>();
  private static idleFacades = new Set<CodeGraph>();
  private static retirementTimer: ReturnType<typeof setInterval> | undefined;
  private observedCurrent: string | undefined;
  private observePublication(current: string): void {
    if (this.closed || this.indexMutex.isLocked() || this.activeBuild || this.forwardedWriter) return;
    if (current === this.observedCurrent) return;
    this.refreshIdleFacade();
    this.observedCurrent = current;
  }
  private static readRetirementManifest(dataDir: string): string | null {
    const file = path.join(dataDir, 'CURRENT');
    const entry = lstatSync(file);
    if (!entry.isFile() || entry.size > 4096) return null;
    // The bounded descriptor read also handles a file growing/replaced after lstat.
    const fd = openSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > 4096) return null;
      const bytes = Buffer.alloc(4097);
      const count = readSync(fd, bytes, 0, bytes.length, 0);
      return count > 4096 ? null : bytes.toString('utf8', 0, count);
    } finally { closeSync(fd); }
  }
  private static registerIdleFacade(graph: CodeGraph): void {
    if (graph.pinnedRead || graph.shadowCandidate || graph.db.getBackend() !== 'node-sqlite') return;
    CodeGraph.idleFacades.add(graph);
    if (!CodeGraph.retirementTimer) {
      CodeGraph.retirementTimer = setInterval(() => {
        const roots = new Map<string, string | null>();
        for (const facade of CodeGraph.idleFacades) {
          // One small manifest read per root, regardless of facade count.
          if (!roots.has(facade.dataDir)) {
            try { roots.set(facade.dataDir, CodeGraph.readRetirementManifest(facade.dataDir)); }
            catch { roots.set(facade.dataDir, null); }
          }
          const current = roots.get(facade.dataDir);
          // Retirement is best effort; actual reads always perform strict CURRENT validation.
          try { if (current != null) facade.observePublication(current); } catch { /* retry; never fall back during a query */ }
        }
      }, 250);
      CodeGraph.retirementTimer.unref();
    }
  }
  private static unregisterIdleFacade(graph: CodeGraph): void {
    CodeGraph.idleFacades.delete(graph);
    if (!CodeGraph.idleFacades.size && CodeGraph.retirementTimer) {
      clearInterval(CodeGraph.retirementTimer); CodeGraph.retirementTimer = undefined;
    }
  }

  // File watcher for auto-sync on file changes
  private watcher: FileWatcher | null = null;

  private constructor(
    db: DatabaseConnection,
    queries: QueryBuilder,
    projectRoot: string,
    shadowCandidate = false,
    readOnly = false,
    pinnedRead = false,
    dataDirOverride?: string,
    generationLease?: GenerationLease
  ) {
    this.db = db;
    this.generationLease = generationLease;
    this.queries = queries;
    if (readOnly && db.getBackend() === 'node-sqlite') this.queries.enableExternalCacheInvalidation();
    this.projectRoot = projectRoot;
    this.shadowCandidate = shadowCandidate;
    this.readOnly = readOnly;
    this.pinnedRead = pinnedRead;
    this.dataDir = shadowCandidate ? path.dirname(db.getPath()) : dataDirOverride ?? getCodeGraphDir(projectRoot);
    this.openedDirectories = openedDirectoryIdentity(projectRoot, this.dataDir);
    // Down-weight the project name as a query term in search ranking — it names
    // the whole repo, not a symbol, so it has no discriminative value (#720).
    try {
      this.queries.setProjectNameTokens(deriveProjectNameTokens(projectRoot));
    } catch {
      // Best-effort: ranking still works without it.
    }
    this.fileLock = new GenerationWriterLock(this.dataDir);
    this.orchestrator = new ExtractionOrchestrator(projectRoot, queries);
    // Read pins used for sync discovery and status need no framework detection.
    // A reader that actually requests framework information initializes it on demand.
    if (!readOnly) this.initializedResolver = createResolver(projectRoot, queries);
    this.graphManager = new GraphQueryManager(queries);
    this.traverser = new GraphTraverser(queries);
    this.contextBuilder = createContextBuilder(
      projectRoot,
      queries,
      this.traverser
    );
    CodeGraph.registerIdleFacade(this);
  }

  // ===========================================================================
  // Lifecycle Methods
  // ===========================================================================

  /**
   * Initialize a new CodeGraph project
   *
   * Creates the .CodeGraph directory, database, and configuration.
   *
   * @param projectRoot - Path to the project root directory
   * @param options - Initialization options
   * @returns A new CodeGraph instance
   */
  private static nativeInitializationAvailable(): boolean {
    try {
      const probe = createDatabase(':memory:', { nativeOnly: true });
      probe.db.close();
      return true;
    } catch { return false; }
  }

  private static assertUninitialized(root: string, dataDir: string): void {
    if (isInitialized(root) || ['CURRENT', 'codegraph.db', 'codegraph.db-wal', 'codegraph.db-shm', 'codegraph.db-journal']
      .some(name => existsSync(path.join(dataDir, name)))) {
      throw new Error(`CodeGraph already initialized in ${root}`);
    }
  }

  static async init(projectRoot: string, options: InitOptions = {}): Promise<CodeGraph> {
    await initGrammars();
    options.signal?.throwIfAborted();
    const root = path.resolve(projectRoot);
    createDirectory(root);
    const dataDir = getCodeGraphDir(root);
    const lock = new GenerationWriterLock(dataDir);
    lock.acquire();
    let instance: CodeGraph | undefined;
    let indexed = false;
    let initialResult: IndexResult | undefined;
    let failedInitialResult: IndexResult | undefined;
    let initializationFailed = false;
    let initializationError: unknown;
    try {
      CodeGraph.assertUninitialized(root, dataDir);
      if (CodeGraph.nativeInitializationAvailable()) {
        const coordinator = new PortableCoordinator(dataDir);
        const writer = coordinator.acquireWriter();
        let db: DatabaseConnection | undefined;
        let idle = false;
        let candidateConnection: DatabaseConnection | undefined;
        let candidateGraph: CodeGraph | undefined;
        let candidateIdle = true;
        let candidate: ReturnType<PortableCoordinator['beginCandidate']> | undefined;
        try {
          coordinator.recover();
          const initialPath = coordinator.reserveInitialActive();
          try { db = DatabaseConnection.initialize(initialPath); }
          catch (error) {
            if (error instanceof DatabaseOpenError) db = error.connection;
            throw error;
          }
          try { initializeIdentity(db.getDb()); }
          finally {
            try { db.close(); }
            finally { await db.whenIdle(); idle = true; }
          }
          coordinator.installInitialActive();
          if (options.index) {
            // The active schema is a durable baseline. Build separately, so a
            // reader admitted during init can never observe MEMORY/OFF writes.
            candidate = coordinator.beginInitialCandidate();
            let result: IndexResult | undefined;
            try {
              const graph = candidateGraph = await CodeGraph.createPortableCandidate(root, candidate.path);
              candidateConnection = graph.db;
              candidateIdle = false;
              result = await graph.indexAll({ onProgress: options.onProgress, signal: options.signal, verbose: options.verbose });
              if (!result.success) {
                failedInitialResult = result;
                throw new Error(result.errors.map(error => error.message).join('; ') || 'Initial indexing failed');
              }
            } catch (error) {
              if (!candidateGraph && error instanceof DatabaseOpenError) {
                candidateConnection = error.connection;
                candidateIdle = false;
              }
              throw error;
            } finally {
              if (candidateGraph) {
                try { candidateGraph.close(); }
                finally { await candidateGraph.whenIdle(); candidateIdle = true; }
              }
            }
            // Publish only after all candidate handles/workers are gone. The
            // existing coordinator drains readers without closing active pins.
            await coordinator.publishInitialCandidate(candidate, { timeoutMs: 30_000, signal: options.signal });
            indexed = true;
            initialResult = result;
          }
        } finally {
          let closed = !db;
          if (db) { try { closed = !db.isOpen() && idle; } catch { /* retain uncertain handle */ } }
          let candidateClosed = !candidateConnection;
          if (candidateConnection) { try { candidateClosed = !candidateConnection.isOpen() && candidateIdle; } catch { /* retain uncertain handle */ } }
          if (closed && candidateClosed) {
            try {
              coordinator.discardInitialStage();
              if (candidate && !indexed) coordinator.recover();
            } finally { writer.release(); }
          } else if (!closed) CodeGraph.failedPortableInitializations.set(writer, db!);
          else CodeGraph.failedPortableBuilds.set(writer, candidateGraph ?? candidateConnection!);
        }
        instance = CodeGraph.openPortable(root, dataDir);
      } else {
      // Unsupported native runtimes retain the historical flat storage format.
      // The same root lock prevents racing another initializer into a flat DB.
      const db = DatabaseConnection.initialize(path.join(dataDir, 'codegraph.db'));
      instance = new CodeGraph(db, new QueryBuilder(db.getDb()), root, false, false, false, dataDir);
      }
    } catch (error) {
      initializationFailed = true;
      initializationError = error;
    } finally { lock.release(); }
    if (initializationFailed) {
      if (failedInitialResult) options.onIndexResult?.(failedInitialResult);
      throw initializationError;
    }
    try {
      // Match the public callback contract: publication and writer release
      // precede a success notification, so its queries/writes see the new root.
      if (indexed) options.onIndexResult?.(initialResult!);
      if (options.index && !indexed) {
        const result = await instance!.indexAll({ onProgress: options.onProgress, signal: options.signal, verbose: options.verbose });
        options.onIndexResult?.(result);
        if (!result.success) throw new Error(result.errors.map(error => error.message).join('; ') || 'Initial indexing failed');
      }
    } catch (error) { instance!.close(); throw error; }
    return instance!;
  }

  /** Initialize schema-only storage; this does not claim source-index completeness. */
  static initSync(projectRoot: string): CodeGraph {
    const root = path.resolve(projectRoot);
    createDirectory(root);
    const dataDir = getCodeGraphDir(root);
    const lock = new GenerationWriterLock(dataDir);
    lock.acquire();
    try {
      CodeGraph.assertUninitialized(root, dataDir);
      if (!CodeGraph.nativeInitializationAvailable()) {
        const db = DatabaseConnection.initialize(path.join(dataDir, 'codegraph.db'));
        return new CodeGraph(db, new QueryBuilder(db.getDb()), root, false, false, false, dataDir);
      }
      const coordinator = new PortableCoordinator(dataDir);
      const writer = coordinator.acquireWriter();
      let db: DatabaseConnection | undefined;
      try {
        coordinator.recover();
        const initialPath = coordinator.reserveInitialActive();
        try { db = DatabaseConnection.initialize(initialPath); }
        catch (error) {
          if (error instanceof DatabaseOpenError) db = error.connection;
          throw error;
        }
        try { initializeIdentity(db.getDb()); }
        finally { db.close(); }
        coordinator.installInitialActive();
      } finally {
        // Schema-only initialization starts no background workers, so native
        // handle closure is a synchronous fence and initSync remains immediate.
        let closed = !db;
        if (db) { try { closed = !db.isOpen(); } catch { /* retain uncertain handle */ } }
        if (closed) {
          try { coordinator.discardInitialStage(); }
          finally { writer.release(); }
        } else if (db) CodeGraph.failedPortableInitializations.set(writer, db);
      }
      return CodeGraph.openPortable(root, dataDir);
    } finally { lock.release(); }
  }

  /**
   * Open an existing CodeGraph project
   *
   * @param projectRoot - Path to the project root directory
   * @param options - Open options
   * @returns A CodeGraph instance
   */
  /** Single root database; coordination files are local and never identify its contents. */
  private static openPortable(root: string, dataDir: string, readOnly = false): CodeGraph {
    return createPortableFacade(root, dataDir, reader => CodeGraph.openPortableRaw(root, path.join(dataDir, 'codegraph.db'), reader), readOnly);
  }

  /** @internal Caller holds a portable connection lease and, for writes, writer ownership. */
  static openPortableRaw(root: string, file: string, readOnly: boolean): CodeGraph {
    const db = readOnly ? DatabaseConnection.openReadOnly(file) : DatabaseConnection.open(file, { nativeOnly: true });
    try {
      // Verify the public graph tables/columns on open without counting or grouping their rows.
      if (readOnly) db.getDb().prepare('SELECT nodes.kind, edges.kind, files.language FROM nodes, edges, files LIMIT 0').get();
      const graph = new CodeGraph(db, new QueryBuilder(db.getDb()), path.resolve(root), true, readOnly, readOnly, path.dirname(file));
      graph.portableBound = true;
      // Ownership is held outside the replaceable graph object, across worker exits.
      graph.fileLock = new class extends GenerationWriterLock {
        override acquire(): void {}
        override assertHeld(): void {}
        override release(): void {}
      }(path.dirname(file));
      if (!readOnly) initializeIdentity(db.getDb());
      return graph;
    } catch (error) {
      try { db.close(); } catch (closeError) { throw new DatabaseOpenError(db, error, closeError); }
      throw error;
    }
  }

  /** @internal An unpublished private candidate; no active-file connection is created. */
  static async createPortableCandidate(root: string, file: string): Promise<CodeGraph> {
    await initGrammars();
    if (existsSync(file) || path.basename(file) !== 'candidate.db' || path.basename(path.dirname(path.dirname(file))) !== 'portable') {
      throw new Error('Portable candidate must be a fresh owned runtime file');
    }
    const db = DatabaseConnection.initialize(file);
    let drained = false;
    try {
      try { initializeIdentity(db.getDb()); }
      finally { try { db.close(); } finally { await db.whenIdle(); drained = true; } }
    } catch (error) {
      // The writer owner must retain the fence if closure or background drain
      // is uncertain, even when the database constructor itself succeeded.
      if (drained && !db.isOpen()) throw error;
      throw new DatabaseOpenError(db, error, error);
    }
    const graph = CodeGraph.openPortableRaw(root, file, false);
    graph.disposableCandidate = true;
    return graph;
  }

  isPortableStorage(): boolean { return this.portableBound; }
  acquirePortableRead(): PortableReadPin { throw new Error('Raw graph cannot acquire a project read pin'); }
  async acquirePortableReadAsync(): Promise<PortableReadPin> { return this.acquirePortableRead(); }
  /** @deprecated Historical hints are retained for compatibility and never used to choose sync strategy. */
  getPortableCostHistory(): string | null { return portableMetadata(this.db.getDb(), COST_HISTORY); }
  /** @deprecated Explicitly stored historical hints do not affect automatic decisions. */
  setPortableCostHistory(history: string): void { setPortableMetadata(this.db.getDb(), COST_HISTORY, history); }
  hasPortableCatchupWork(): boolean { return this.hasSynthesisRecoveryEvidence(); }
  /** @internal Persisted proof only; caller must fence publication and watcher revisions. */
  hasPortableCompletionProof(): boolean {
    const coverage = this.getIndexCompleteness();
    return coverage.status === 'complete' && coverage.diagnostics.length === 0 &&
      !this.isIndexStale() && !this.needsLanguageScopeReconciliation() &&
      !this.getPortableCatchup() && !this.hasPortableCatchupWork();
  }
  getPortableCatchup(): string | null { return portableMetadata(this.db.getDb(), CATCHUP); }
  setPortableCatchup(operation: string): void { this.updatePublicationCatchup(operation); }
  clearPortableCatchup(): void { this.updatePublicationCatchup(null); }

  private updatePublicationCatchup(operation: string | null): void {
    const db = this.db.getDb();
    db.transaction(() => {
      // Legacy ownership triggers guard metadata too. Keep the marker change and its ownership proof atomic.
      const ownership = this.portableBound ? null : beginSourceWrite(db);
      if (operation === null) db.prepare('DELETE FROM project_metadata WHERE key IN (?, ?, ?)').run(CATCHUP, PUBLICATION_MACROS, PUBLICATION_FRAMEWORKS);
      else setPortableMetadata(db, CATCHUP, operation);
      finishSourceWrite(db, ownership, true);
    })();
  }

  private static openCurrent(root: string, forceReadOnly = false, pinnedRead = false,
    dataDirectory = getCodeGraphDir(root), writer = false, acquiredLease?: GenerationLease): CodeGraph {
    const managedPortable = existsSync(path.join(dataDirectory, '.runtime', 'portable', 'gate.sqlite'));
    if (managedPortable && !CodeGraph.nativeInitializationAvailable()) throw new Error('Portable coordinated storage requires node:sqlite; disable forced WASM or use a supported Node version');
    if (!acquiredLease && (existsSync(path.join(dataDirectory, '.runtime', 'portable', 'gate.sqlite')) || !existsSync(path.join(dataDirectory, 'CURRENT'))) && CodeGraph.nativeInitializationAvailable()) {
      return CodeGraph.openPortable(root, dataDirectory, forceReadOnly);
    }
    // Resolve + register the reader atomically against publication and GC.
    const lease = acquiredLease ?? acquireCurrentGenerationLease(dataDirectory);
    let db: DatabaseConnection | undefined;
    try {
      const readOnly = !writer && (forceReadOnly || lease.id !== null);
      db = readOnly ? DatabaseConnection.openReadOnly(lease.databasePath) :
        DatabaseConnection.open(lease.databasePath, { nativeOnly: lease.id !== null });
      const graph = new CodeGraph(db, new QueryBuilder(db.getDb()), root, false, readOnly, pinnedRead, dataDirectory, lease);
      void collectRetiredGenerations(dataDirectory).catch(() => {});
      return graph;
    } catch (error) {
      if (!db && error instanceof DatabaseOpenError) db = error.connection;
      try { db?.close(); } finally { if (!db?.isOpen()) lease.release(); else CodeGraph.failedOpens.set(lease, db); }
      throw error;
    }
  }

  static async open(projectRoot: string, options: OpenOptions = {}): Promise<CodeGraph> {
    await initGrammars();
    const resolvedRoot = path.resolve(projectRoot);

    // Check if initialized
    if (!hasIndexForOpen(resolvedRoot)) {
      throw new Error(`CodeGraph not initialized in ${resolvedRoot}. Run init() first.`);
    }

    // Validate directory structure
    const validation = validateDirectory(resolvedRoot);
    if (!validation.valid) {
      throw new Error(`Invalid CodeGraph directory: ${validation.errors.join(', ')}`);
    }

    // Open database
    const instance = CodeGraph.openCurrent(resolvedRoot, options.readOnly === true, options.readOnly === true);

    // Sync if requested
    if (options.sync) {
      await instance.sync();
    }

    return instance;
  }

  /**
   * Open synchronously (without sync)
   */
  static openSync(projectRoot: string): CodeGraph {
    const resolvedRoot = path.resolve(projectRoot);

    // Check if initialized
    if (!hasIndexForOpen(resolvedRoot)) {
      throw new Error(`CodeGraph not initialized in ${resolvedRoot}. Run init() first.`);
    }

    // Validate directory structure
    const validation = validateDirectory(resolvedRoot);
    if (!validation.valid) {
      throw new Error(`Invalid CodeGraph directory: ${validation.errors.join(', ')}`);
    }

    // Open database
    return CodeGraph.openCurrent(resolvedRoot);
  }

  /** @internal A full reader instance pinned to the currently published generation. */
  static openReadOnlySync(projectRoot: string, dataDirectory?: string): CodeGraph {
    const root = path.resolve(projectRoot);
    const dataDir = dataDirectory ? path.resolve(dataDirectory) : getCodeGraphDir(root);
    if (path.dirname(dataDir) !== root) throw new Error('Data directory must belong to the project root');
    return CodeGraph.openCurrent(root, true, true, dataDir);
  }

  /** @internal Open the exact admitted generation, without resolving CURRENT again.
   * The caller retains/releases admission; the returned graph owns an independent lease.
   */
  static openReadOnlyAtLease(projectRoot: string, dataDirectory: string, admission: GenerationLease): CodeGraph {
    const root = path.resolve(projectRoot);
    const dataDir = path.resolve(dataDirectory);
    if (path.dirname(dataDir) !== root) throw new Error('Data directory must belong to the project root');
    const expected = admission.id === null ? path.join(dataDir, 'codegraph.db') :
      path.join(dataDir, 'generations', admission.id, 'codegraph.db');
    if (path.resolve(admission.databasePath) !== expected) throw new Error('Reader lease belongs to another generation store');
    const lease = admission.id === null ? { id: null, databasePath: expected, release() {} } :
      acquireGenerationLease(dataDir, admission.id, { allowUnmanaged: true });
    return CodeGraph.openCurrent(root, true, true, dataDir, false, lease);
  }

  /** @internal Only the isolated rebuild child creates an unpublished database. */
  static async createShadow(projectRoot: string, databasePath: string): Promise<CodeGraph> {
    await initGrammars();
    const root = path.resolve(projectRoot);
    const directory = path.dirname(path.resolve(databasePath));
    const generations = path.dirname(directory);
    const dataDir = path.dirname(generations);
    if (path.dirname(dataDir) !== root || path.basename(generations) !== 'generations' || path.basename(databasePath) !== 'codegraph.db' || existsSync(databasePath)) {
      throw new Error('Shadow database must be a new candidate inside the project generation store');
    }
    const lease = acquireGenerationLease(dataDir, path.basename(directory));
    let db: DatabaseConnection | undefined;
    try {
      db = DatabaseConnection.initialize(databasePath);
      if (db.getBackend() === 'node-sqlite') installSourceOwnership(db.getDb());
      return new CodeGraph(db, new QueryBuilder(db.getDb()), root, true, false, false, undefined, lease);
    } catch (error) {
      if (!db && error instanceof DatabaseOpenError) db = error.connection;
      try { db?.close(); } finally { if (!db?.isOpen()) lease.release(); else CodeGraph.failedOpens.set(lease, db); }
      throw error;
    }
  }

  /** Identifies a pinned database; consumers must not derive the logical data root from it. */
  getDatabaseFilePath(): string { return this.db.getPath(); }

  /** Logical store identity is pinned for the life of this facade. */
  getDataDirectory(): string { return this.dataDir; }
  /** @internal Physical directories associated with this open instance. */
  getOpenedDirectories() { return this.openedDirectories; }

  /**
   * Check if a directory has been initialized as a CodeGraph project
   */
  static isInitialized(projectRoot: string): boolean {
    return isInitialized(path.resolve(projectRoot));
  }

  /**
   * Close the CodeGraph instance and release resources
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    CodeGraph.unregisterIdleFacade(this);
    this.abortActiveWork();
    cancelRawEvidenceScans(this);
    this.unwatch();
    // Release file lock if held
    // A child must finish exiting before its owning operation releases the root lock.
    if (!this.indexMutex.isLocked()) this.fileLock.release();
    try { this.db.close(); }
    catch (error) {
      // A failed close may leave native statements/handles alive. Keep their
      // cross-process protection and allow the caller to retry close.
      this.releaseGenerationLeaseWhenIdle();
      if (this.db.isOpen()) CodeGraph.failedCloses.add(this);
      this.closed = false;
      CodeGraph.registerIdleFacade(this);
      throw error;
    }
    CodeGraph.failedCloses.delete(this);
    this.releaseGenerationLeaseWhenIdle();
    this.retireReadViews();
  }

  private releaseGenerationLeaseWhenIdle(): void {
    if (!this.activeBuild && !this.db.isOpen()) {
      this.generationLease?.release(); this.generationLease = undefined;
    }
  }

  /** Await owned writer/child shutdown without closing an in-flight query's facade. */
  async whenIdle(): Promise<void> {
    const forwarded = this.forwardedWriter;
    await this.indexMutex.withLock(async () => {});
    if (forwarded) await forwarded.whenIdle();
    await this.db.whenIdle();
  }

  /** Stop an isolated build without closing a graph still leased by readers. */
  abortActiveWork(): void {
    this.activeBuild?.abort();
    this.forwardedWriter?.abortActiveWork();
  }

  /**
   * Get the project root directory
   */
  getProjectRoot(): string {
    return this.projectRoot;
  }

  // ===========================================================================
  // Indexing
  // ===========================================================================

  /**
   * Index all files in the project
   *
   * Uses a mutex to prevent concurrent indexing operations.
   */
  async indexAll(options: IndexOptions = {}): Promise<IndexResult> {
    return this.runFullIndex(options, false);
  }

  /** @internal Build a private database that will be reconciled after publication. */
  async indexRebuildCandidate(options: IndexOptions): Promise<IndexResult> {
    if (!this.shadowCandidate || (this.portableBound && !this.disposableCandidate)) {
      throw new Error('Rebuild indexing requires a private candidate');
    }
    return this.runFullIndex(options, true);
  }

  private async runFullIndex(options: IndexOptions, rebuild: boolean): Promise<IndexResult> {
    this.assertWritableFacade();
    const startedAt = performance.now();
    const result = await withLanguageScope(() => this.indexMutex.withLock(() =>
      this.trackDataReadiness(() => this.indexAllLocked(options, false, rebuild))));
    result.durationMs = performance.now() - startedAt;
    return result;
  }

  /** The caller holds indexMutex; scope migration can also reuse its file lock. */
  private async indexAllLocked(options: IndexOptions, fileLockHeld = false, rebuild = false): Promise<IndexResult> {
    const startedAt = performance.now();
    const result = await (async () => {
      try {
        if (!fileLockHeld) this.fileLock.acquire();
      } catch {
        return { success: false, filesIndexed: 0, filesSkipped: 0, filesErrored: 0, nodesCreated: 0, edgesCreated: 0, errors: [{ message: 'Could not acquire file lock - another process may be indexing', severity: 'error' as const }], durationMs: 0 };
      }
      try {
        if (!this.shadowCandidate && (this.readOnly || this.currentDatabasePath() !== this.db.getPath())) {
          const active = this.openCurrentWriter();
          this.forwardedWriter = active;
          try { return await active.indexAllLocked(options, true); }
          finally { active.close(); this.forwardedWriter = null; }
        }
        const ownership = !this.portableBound && this.db.getBackend() === 'node-sqlite' ? beginSourceWrite(this.db.getDb()) : null;
        // Persist intent before any full-index write: a crash must not make old
        // build stamps eligible for legacy compatibility again.
        this.beginFullSynthesisVerification();
        const scopeChanged = this.needsLanguageScopeReconciliation();
        const extractionChanged = this.isIndexStale();
        const policyFiles = this.queries.getAllFiles();
        const semanticBefore = semanticConfigFingerprint(this.projectRoot, policyFiles);
        let candidateSemantic: string | undefined, candidateMacros: string | undefined;
        let candidateFrameworks: string[] | undefined;
        const semanticChanged = requiresSemanticReindex(this.queries.getMetadata(SEMANTIC_CONFIG_KEY),
          semanticBefore, this.queries.getMetadata('adaptive:index-config-v1'),
          adaptiveConfigFingerprint(this.projectRoot, policyFiles), extractionChanged,
          this.queries.getMetadata(SEMANTIC_REINDEX_PENDING) !== null);
        if (semanticChanged) {
          this.queries.setMetadata(SEMANTIC_REINDEX_PENDING, semanticBefore);
          this.orchestrator.resetLanguageScopeCaches();
          this.resolver.resetProjectConfiguration();
        }
        await this.queries.invalidateCppMacroCalls();
        if (scopeChanged) {
          // Persist before changing graph data. An interrupted transition must
          // retry even if the next process switches back to the original scope.
          this.queries.applyMetadataChanges({
            language_scope_pending: getLanguageScopeKey(),
            index_completeness: 'incomplete',
          });
          this.orchestrator.resetLanguageScopeCaches();
        }
        const before = this.queries.getNodeAndEdgeCount();
        const freshDb = before.nodes === 0;

        // A completely fresh node:sqlite database is disposable until this
        // run finishes, so avoid rollback-journal fsync during construction.
        // Existing databases and the sql.js fallback retain durable defaults.
        const canFastInit =
          freshDb &&
          ((this.shadowCandidate && !this.portableBound) || this.disposableCandidate) &&
          this.db.getBackend() === 'node-sqlite' &&
          // Do not enter a mode we cannot safely restore. Filesystems that
          // cannot enable WAL keep their pre-existing durable configuration.
          this.db.getJournalMode() === 'wal' &&
          process.env.CODEGRAPH_NO_FAST_INIT !== '1';
        let fastInit = false;
        const restoreCandidateDurability = () => {
          const sql = this.db.getDb();
          sql.pragma('synchronous = NORMAL');
          if (Number(sql.pragma('synchronous', { simple: true })) !== 1)
            throw new Error('Could not restore candidate synchronous mode');
          sql.pragma('journal_mode = WAL');
          if (String(sql.pragma('journal_mode', { simple: true })).toLowerCase() !== 'wal')
            throw new Error('Could not restore candidate WAL mode');
        };
        if (canFastInit) {
          try {
            const sql = this.db.getDb();
            sql.pragma('journal_mode = MEMORY');
            if (String(sql.pragma('journal_mode', { simple: true })).toLowerCase() !== 'memory')
              throw new Error('Could not enable candidate MEMORY mode');
            sql.pragma('synchronous = OFF');
            if (Number(sql.pragma('synchronous', { simple: true })) !== 0)
              throw new Error('Could not disable candidate synchronous mode');
            fastInit = true;
          } catch {
            // MEMORY may have succeeded even if a later step failed. Never
            // continue or publish unless durable defaults were restored.
            restoreCandidateDurability();
          }
        }

        // WAL checkpoint valve (#1231): defer auto-checkpointing during the bulk
        // index so the store is pure sequential WAL appends instead of re-writing
        // hot B-tree/FTS pages over and over (the difference between 45s and 19+
        // minutes on HDD-class storage). The valve bounds WAL growth off-thread
        // so deferral can't fill the disk. Only in WAL mode — on the WASM backend
        // (or any mount where WAL couldn't be enabled) getJournalMode() is 'delete'
        // and the whole mechanism is a no-op. CODEGRAPH_NO_WAL_DEFER=1 disables it.
        const deferWal =
          !fastInit &&
          process.env.CODEGRAPH_NO_WAL_DEFER !== '1' &&
          this.db.getJournalMode() === 'wal';
        let priorAutocheckpoint = 0;
        let restoreAutocheckpoint = false;
        let walValve: WalCheckpointValve | null = deferWal
          ? new WalCheckpointValve(this.db, undefined, undefined, options.verbose ? (msg: string) => console.log(`[wal] ${msg}`) : undefined)
          : null;
        if (deferWal) {
          priorAutocheckpoint = this.db.getWalAutocheckpoint();
          this.db.setWalAutocheckpoint(0);
          restoreAutocheckpoint = true;
          walValve!.start();
        }
        // Bulk indexing on 10+ GB databases can experience transient >5s WAL
        // checkpoint / OS flush stalls; raise busy_timeout for the bulk window
        // and restore the short interactive default in `finally`.
        const BULK_INDEX_BUSY_TIMEOUT_MS = 30_000;
        const priorBusyTimeout = this.db.getBusyTimeout();
        if (priorBusyTimeout < BULK_INDEX_BUSY_TIMEOUT_MS) {
          this.db.setBusyTimeout(BULK_INDEX_BUSY_TIMEOUT_MS);
        }

        // Transition a `fastInit` (`MEMORY`/`OFF`) candidate to WAL right before
        // spawning read-only resolver workers. Parsing + core index builds keep
        // zero-WAL `MEMORY` speed, while resolution gains WAL concurrent reads,
        // double-buffered pipelining, periodic worker recycling, and off-thread
        // checkpointing instead of rollback-journal lock serialization.
        const transitionFastInitBeforePool = fastInit
          ? () => {
              if (!fastInit) return;
              restoreCandidateDurability();
              fastInit = false;
              if (
                process.env.CODEGRAPH_NO_WAL_DEFER !== '1' &&
                this.db.getJournalMode() === 'wal'
              ) {
                priorAutocheckpoint = this.db.getWalAutocheckpoint();
                this.db.setWalAutocheckpoint(0);
                restoreAutocheckpoint = true;
                walValve = new WalCheckpointValve(
                  this.db,
                  undefined,
                  undefined,
                  options.verbose ? (msg: string) => console.log(`[wal] ${msg}`) : undefined
                );
                walValve.start();
              }
            }
          : undefined;

        try {
          const bulkFts =
            process.env.CODEGRAPH_NO_BULK_FTS !== '1';
          const deferParseIndexes =
            freshDb &&
            process.env.CODEGRAPH_NO_PARSE_INDEX_DEFER !== '1';
          const deferResolutionAfterParse =
            deferParseIndexes &&
            process.env.CODEGRAPH_NO_RESOLVE_INDEX_DEFER !== '1';
          let bulkFtsStarted = false;
          let parseIndexesDeferred = false;
          let resolutionIndexesDeferred = false;
          let result: IndexResult;
          let resolutionDiagnostics: NonNullable<ResolutionResult['diagnostics']> = [];
          const parseStartedAt = Date.now();
          let extractMs = 0;
          let coreIdxMs = 0;
          let prePruneMs = 0;
          let prePrunedMacros = 0;
          let ftsMs = 0;
          try {
            if (bulkFts) {
              this.db.beginBulkNodeLoad();
              bulkFtsStarted = true;
            }
            if (deferParseIndexes) {
              this.db.beginBulkParseLoad();
              parseIndexesDeferred = true;
            }
            result = await this.orchestrator.indexAll(
              options.onProgress,
              options.signal,
              options.verbose,
              walValve ? () => walValve!.backpressure() : undefined,
              freshDb
                ? {
                    dbPath: this.db.getPath(),
                    fastInit,
                    useWorker: this.db.getBackend() === 'node-sqlite',
                  }
                : null,
              {
                force: scopeChanged || extractionChanged || semanticChanged,
                reconcile: scopeChanged || extractionChanged || semanticChanged,
                rebuild: rebuild ? {
                  onInventory: paths => {
                    // A new database has no tracked paths yet. Include controls in the
                    // actual source directories before extraction starts using them.
                    candidateSemantic = semanticConfigFingerprint(this.projectRoot, paths.map(path => ({ path })));
                  },
                  onMacroContext: context => { candidateMacros = macroContextFingerprint(context); },
                  onFrameworks: names => { candidateFrameworks = names; },
                } : undefined,
              },
            );
            extractMs = Date.now() - parseStartedAt;
          } finally {
            try {
              if (parseIndexesDeferred) {
                const idxStartedAt = Date.now();
                const shouldPrePruneMacros = freshDb && isPruneMacroCallsEnabled();
                await this.db.endBulkParseLoad({
                  deferResolutionIndexes: deferResolutionAfterParse,
                  beforeRefIndexes: shouldPrePruneMacros
                    ? () => {
                        const pruneStartedAt = Date.now();
                        prePrunedMacros = this.queries.prunePureCppMacroPendingCalls();
                        prePruneMs = Date.now() - pruneStartedAt;
                      }
                    : undefined,
                });
                resolutionIndexesDeferred = deferResolutionAfterParse;
                coreIdxMs = Date.now() - idxStartedAt;
              }
            } finally {
              if (bulkFtsStarted) {
                const ftsStartedAt = Date.now();
                this.db.endBulkNodeLoad();
                ftsMs = Date.now() - ftsStartedAt;
              }
            }
          }
          if (process.env.CODEGRAPH_SYNTH_TIMINGS) {
            console.error(
              `[phase-timing] parse-and-bulk-indexes=${Date.now() - parseStartedAt}ms ` +
                `(extract=${extractMs}ms, coreIdx=${coreIdxMs}ms, prePruneMacros=${prePrunedMacros}/${prePruneMs}ms, fts=${ftsMs}ms, deferredResIdx=${resolutionIndexesDeferred}, rssMB=${Math.round(process.memoryUsage().rss / 1048576)})`
            );
          }

          let needsResolution = false;
          try {
            const postParsePrepStartedAt = Date.now();
            // A successful derived tail cannot certify extraction failures from
            // this same run, even if the process stops before final bookkeeping.
            if (result.filesErrored > 0 || result.errors.some(diagnostic =>
              isDeclarationMacroRecoverySkipped(diagnostic) ||
              (!diagnostic.filePath && diagnostic.severity === 'error'))) {
              this.queries.applyMetadataChanges({
                index_completeness: 'incomplete',
                index_diagnostics: JSON.stringify([
                  ...this.getIndexCompleteness().diagnostics,
                  ...collectPersistedIndexDiagnostics(result.errors, result.filesErrored),
                ]),
              });
            }

            await this.queries.invalidateCppMacroCalls({ baselineOnly: freshDb });
            needsResolution = result.filesIndexed > 0 || scopeChanged || semanticChanged ||
              this.queries.getUnresolvedReferencesCount() > 0 || this.needsSynthesisRetry() ||
              this.queries.getMetadata(SYNTHESIS_COMPLETED_VERSION) !== SYNTHESIS_VERSION;

            // Phase-boundary fold: backfill the ENTIRE WAL before resolution's first
            // read, so the next phase never pages a bulk-write-sized WAL on the main
            // thread (the post-parse read against a multi-GB WAL is what blew the
            // #850 watchdog's 60s window in the #1231 repro).
            if (walValve) await walValve.foldNow();

            // Re-detect frameworks now that the index is populated. The resolver
            // is constructed with createResolver() before any files exist, so
            // framework resolvers whose detect() consults the indexed file list
            // (e.g. UIKit/SwiftUI scanning for imports, swift-objc-bridge looking
            // for both Swift and ObjC files) all return false on that initial pass
            // and silently drop themselves. Re-initializing here gives them a
            // chance to see the actual project before resolution runs.
            if (result.success && needsResolution && !options.signal?.aborted) {
              this.resolver.initialize();
              // Cross-file finalization (e.g. NestJS RouterModule prefixes). Runs
              // before resolution so updated names show up in subsequent reads.
              this.resolver.runPostExtract();
            }

            this.publishSymbolsReady(result.success && !options.signal?.aborted &&
              result.filesErrored === 0 && !result.errors.some(error =>
                error.severity === 'error' || isDeclarationMacroRecoverySkipped(error)));
            if (process.env.CODEGRAPH_SYNTH_TIMINGS) {
              console.error(`[phase-timing] post-parse-prep=${Date.now() - postParsePrepStartedAt}ms`);
            }

            // Resolve references to create call/import/extends edges
            if (result.success && needsResolution && !options.signal?.aborted) {
              // Get count without loading all refs into memory
              const unresolvedCount = this.queries.getUnresolvedReferencesCount();

              options.onProgress?.({
                phase: 'resolving',
                current: 0,
                total: unresolvedCount,
              });

              const resolution = await this.resolveReferencesBatchedLocked(
                (current, total) => {
                  options.onProgress?.({
                    phase: 'resolving',
                    current,
                    total,
                  });
                },
                (current, total) => {
                  options.onProgress?.({
                    phase: 'synthesizing',
                    current,
                    total,
                  });
                },
                {
                  freshIndex: freshDb,
                  afterWrite: () => walValve?.backpressure() ?? null,
                  beforePool: transitionFastInitBeforePool,
                  resolutionIndexesDeferred,
                },
              );
              resolutionIndexesDeferred = false;
              resolutionDiagnostics = resolution.diagnostics ?? [];

            }
          } finally {
            if (resolutionIndexesDeferred) {
              await this.db.endDeferredResolutionIndexes();
              resolutionIndexesDeferred = false;
            }
          }

          const vocabStartedAt = Date.now();
          if (result.success && !options.signal?.aborted && (result.filesIndexed > 0 || scopeChanged || extractionChanged || semanticChanged || this.queries.isNameSegmentVocabEmpty())) {
            this.queries.rebuildNameSegmentVocab();
          }
          if (process.env.CODEGRAPH_SYNTH_TIMINGS) {
            console.error(`[phase-timing] rebuild-vocab=${Date.now() - vocabStartedAt}ms`);
          }

          const maintStartedAt = Date.now();
          if (walValve) await walValve.foldNow();
          if (result.success && resolutionDiagnostics.length === 0 &&
              !options.signal?.aborted) this.publishRelationshipsReady();

          // Stop the valve and drain any in-flight/backpressure, then refresh
          // planner stats + checkpoint the WAL after bulk writes. runMaintenance
          // now runs the checkpoint off-thread so a multi-GB WAL can't block the
          // main thread past the watchdog window. Best-effort; never load-bearing.
          if (walValve) { walValve.stop(); await walValve.drain(); }
          if (result.success && !options.signal?.aborted && result.filesIndexed > 0) {
            await this.db.runMaintenance();
          }
          if (process.env.CODEGRAPH_SYNTH_TIMINGS) {
            console.error(`[phase-timing] wal-and-maintenance=${Date.now() - maintStartedAt}ms`);
          }

          // The orchestrator only sees extraction-phase counts; resolution and
          // synthesizer edges (often >50% of the graph on JVM repos) come later.
          // Recompute against the DB so the CLI summary reports the true totals.
          if (result.success && result.filesIndexed > 0) {
            const after = this.queries.getNodeAndEdgeCount();
            result.nodesCreated = after.nodes - before.nodes;
            result.edgesCreated = after.edges - before.edges;
          }

          // Keep usability and coverage as independent signals. A recoverable
          // resolution/synthesis/framework diagnostic makes the graph
          // incomplete, but does not invalidate the base database. Fatal
          // indexing failures already set `result.success = false` upstream.
          if (resolutionDiagnostics.length > 0) {
            result.errors.push(...resolutionDiagnostics);
          }
          // A no-op index did not repeat any post-processing. Never erase a
          // persisted coverage warning merely because there were no new files.
          if (!needsResolution) {
            result.errors.push(...this.getIndexCompleteness().diagnostics);
          }
          const semanticDrift = semanticConfigFingerprint(this.projectRoot, policyFiles) !== semanticBefore;
          if (semanticDrift && !rebuild) {
            this.queries.setMetadata(SEMANTIC_REINDEX_PENDING, semanticBefore);
            result.errors.push({ severity: 'error', code: 'index_configuration_changed',
              message: 'Semantic configuration changed during indexing; retry to reconcile the new policy.' });
          }
          const hasIncompleteGlobalError = result.errors.some(
            (diagnostic) => diagnostic.severity === 'error' && !diagnostic.filePath &&
              !isSynthesisDiagnostic(diagnostic)
          );
          const hasDeclarationMacroRecoverySkip = result.errors.some(
            isDeclarationMacroRecoverySkipped
          );
          const freshEmptyDb = freshDb && policyFiles.length === 0;
          const scopeApplied = result.success && !options.signal?.aborted &&
            result.filesErrored === 0 && !hasIncompleteGlobalError &&
            !resolutionDiagnostics.some(diagnostic => !isSynthesisDiagnostic(diagnostic));
          // On a brand-new database, every stored file was extracted under the
          // current version, language scope, and semantic configuration — zero
          // older-version rows exist even if individual files failed to parse.
          // Stamp policy metadata so subsequent `sync` retries only the missing
          // files incrementally instead of flagging all N files as stale and
          // entering an infinite 100% full-rebuild loop. Coverage (`complete`
          // and `index_completeness`) stays strictly gated on `scopeApplied`.
          const policyApplied = scopeApplied || (
            freshEmptyDb &&
            !rebuild &&
            result.success &&
            !options.signal?.aborted &&
            result.filesIndexed > 0 &&
            !hasIncompleteGlobalError &&
            !resolutionDiagnostics.some(diagnostic => !isSynthesisDiagnostic(diagnostic))
          );
          result.complete = scopeApplied && !hasDeclarationMacroRecoverySkip &&
            !result.errors.some(isSynthesisDiagnostic);
          // Synthesis does not change extraction policy. A skipped tail must
          // retry that tail, not force a full re-extraction on the next sync.
          if (this.queries.getMetadata(SYNTHESIS_PENDING) && scopeApplied) {
            this.queries.setMetadata(SYNTHESIS_PENDING,
              hasDeclarationMacroRecoverySkip ? 'incomplete' : 'complete');
          }
          // A version change forces replacement even for unchanged source.
          // Do not retire the old stamp after a partial/aborted rebuild: its
          // next full index must retry every file, not certify mixed content.
          // A base-only macro fallback did apply this extractor to every file.
          // Its durable file diagnostic, not a stale global stamp, owns retry.
          if (policyApplied && (result.filesIndexed > 0 || extractionChanged)) {
            this.queries.applyMetadataChanges({
              indexed_with_version: CodeGraphPackageVersion,
              indexed_with_extraction_version: String(EXTRACTION_VERSION),
              ...(this.shadowCandidate && freshEmptyDb
                ? { 'repair:cpp-include-targets-v1': 'done' }
                : {}),
            });
          }
          // A base-only macro fallback still applied the language selection.
          // Its file diagnostic drives the existing targeted sync retry; do
          // not turn that recoverable warning into a whole-project rebuild
          // on every future sync.
          if (policyApplied) {
            const metadata: Record<string, string | null> = {
              indexed_language_scope: getLanguageScopeKey(),
              language_scope_pending: null,
            };
            if (scopeChanged || extractionChanged || semanticChanged) {
              // These proofs describe the previous extraction policy. A full
              // rebuild has resolved every retained file, so retire its retry
              // journal and conservatively rebuild proofs on the next edit.
              for (const { key } of this.queries.getMetadataByPrefix('sync-retry:')) {
                metadata[key] = null;
              }
            }
            this.queries.applyMetadataChanges(metadata);
          }
          try {
            this.queries.applyMetadataChanges({ [SYNC_FAILURE_BASELINE]: null });
            this.queries.setMetadata(
              'index_completeness',
              result.complete ? 'complete' : 'incomplete'
            );
            this.queries.setMetadata(
              'index_diagnostics',
              result.complete
                ? '[]'
                : JSON.stringify(
                    collectPersistedIndexDiagnostics(result.errors, result.filesErrored)
                  )
            );
          } catch { /* the returned diagnostics remain authoritative */ }

          // Applied policy and complete coverage are independent. File-scoped
          // macro recovery and synthesis have durable retry evidence of their
          // own; neither should turn an unchanged sync into a global refresh.
          // scopeApplied still excludes aborts, whole-file failures on existing
          // databases, semantic drift and unfinished required resolution/framework work.
          if (policyApplied) {
            const indexedPolicy = indexConfigFingerprints(this.projectRoot, this.queries.getAllFiles());
            const indexedSemantic = candidateSemantic ?? indexedPolicy.semanticConfigFingerprint;
            this.queries.applyMetadataChanges({
              'adaptive:index-config-v1': indexedPolicy.configFingerprint,
              [SEMANTIC_CONFIG_KEY]: indexedSemantic,
              ...(candidateMacros ? { [PUBLICATION_MACROS]: candidateMacros } : {}),
              ...(candidateFrameworks ? { [PUBLICATION_FRAMEWORKS]: JSON.stringify(candidateFrameworks) } : {}),
              // Keep the build usable. Catch-up must re-extract even if the
              // configuration switches back before the new database is opened.
              [SEMANTIC_REINDEX_PENDING]: rebuild && (semanticDrift || indexedSemantic !== indexedPolicy.semanticConfigFingerprint)
                ? indexedSemantic : null,
            });
          }
          finishSourceWrite(this.db.getDb(), ownership, result.success === true && result.complete === true);
          return result;
        } finally {
          // Restore auto-checkpointing even on error/abort so subsequent syncs
          // don't keep running with it disabled.
          try {
            if (walValve) { walValve.stop(); await walValve.drain(); }
          } finally {
            if (restoreAutocheckpoint) {
              try { this.db.setWalAutocheckpoint(priorAutocheckpoint); } catch { /* best-effort */ }
            }
            if (priorBusyTimeout < BULK_INDEX_BUSY_TIMEOUT_MS) {
              try { this.db.setBusyTimeout(priorBusyTimeout); } catch { /* best-effort */ }
            }
            if (fastInit) restoreCandidateDurability();
          }
        }
      } finally {
        if (!fileLockHeld) this.fileLock.release();
      }
    })();
    // The orchestrator measures extraction only. CLI/API callers need the full
    // operation, including resolution, synthesis, maintenance and WAL restore.
    result.durationMs = performance.now() - startedAt;
    return result;
  }

  /**
   * Index specific files
   *
   * Uses a mutex to prevent concurrent indexing operations.
   */
  async indexFiles(filePaths: string[]): Promise<IndexResult> {
    this.assertWritableFacade();
    return withLanguageScope(() => this.indexMutex.withLock(async () => {
      try {
        this.fileLock.acquire();
      } catch {
        return { success: false, filesIndexed: 0, filesSkipped: 0, filesErrored: 0, nodesCreated: 0, edgesCreated: 0, errors: [{ message: 'Could not acquire file lock - another process may be indexing', severity: 'error' as const }], durationMs: 0 };
      }
      try {
        if (!this.shadowCandidate && (this.readOnly || this.currentDatabasePath() !== this.db.getPath())) {
          const active = this.openCurrentWriter();
          this.forwardedWriter = active;
          try { return await active.indexFilesLocked(filePaths); }
          finally { active.close(); this.forwardedWriter = null; }
        }
        return await this.indexFilesLocked(filePaths);
      } finally { this.fileLock.release(); }
    }));
  }

  private async indexFilesLocked(filePaths: string[]): Promise<IndexResult> {
        if (this.needsLanguageScopeReconciliation()) return this.indexAllLocked({}, true);
        const ownership = !this.portableBound && this.db.getBackend() === 'node-sqlite' ? beginSourceWrite(this.db.getDb()) : null;
        const result = await this.orchestrator.indexFiles(filePaths);
        if (result.success) {
          if (this.queries.isNameSegmentVocabEmpty()) this.queries.rebuildNameSegmentVocab();
          else if (filePaths.length > 0) this.queries.insertNameSegmentsForFiles(filePaths);
          if (filePaths.length > 0) clearGitSyncEpoch(this.queries);
        }
        if (result.success && this.queries.getMetadata('indexed_language_scope') !== getLanguageScopeKey()) {
          this.queries.setMetadata('indexed_language_scope', getLanguageScopeKey());
        }
        finishSourceWrite(this.db.getDb(), ownership, result.success === true && result.complete === true);
        return result;
  }

  private assertWritableFacade(): void {
    if (this.closed) throw new Error('CodeGraph is closed');
    if (this.pinnedRead) throw new Error('This CodeGraph facade is read-only');
  }

  private withCurrentWriterSync<T>(operation: (active: CodeGraph) => T): T {
    this.assertWritableFacade();
    if (this.indexMutex.isLocked()) throw new Error('Cannot mutate the graph while indexing is active');
    this.fileLock.acquire();
    let active: CodeGraph | undefined;
    try {
      active = this.readOnly || this.currentDatabasePath() !== this.db.getPath() ? this.openCurrentWriter() : this;
      return operation(active);
    } finally { if (active && active !== this) active.close(); this.fileLock.release(); }
  }

  private currentDatabasePath(): string {
    const lease = acquireCurrentGenerationLease(this.dataDir);
    try { return lease.databasePath === this.db.getPath() ? lease.databasePath : realpathSync(lease.databasePath); }
    finally { lease.release(); }
  }

  /** Keep only CURRENT hot. Retired entries live solely until their last operation finishes. */
  private retireReadViews(currentPath?: string): void {
    for (const [key, entry] of this.generationReaders) {
      if (key === currentPath) continue;
      entry.retired = true;
      this.generationReaders.delete(key);
      if (entry.references === 0) entry.graph.close();
    }
  }

  /** Each operation pins its entry until its whole synchronous/async result completes. */
  private withReadView<T>(operation: (view: CodeGraph) => T): T {
    if (this.closed) throw new Error('CodeGraph is closed');
    if (this.pinnedRead || this.shadowCandidate || this.db.getBackend() !== 'node-sqlite') {
      // This also covers independently cached MCP request readers. Generation
      // leases pin files, not a perpetual SQLite transaction/snapshot.
      if (this.initializedResolver) this.initializedResolver.invalidateExternalCaches();
      else this.queries.invalidateExternalCaches();
      return operation(this);
    }
    const admission = acquireCurrentGenerationLease(this.dataDir);
    let entry: { graph: CodeGraph; references: number; retired: boolean };
    try {
      // Admission validates CURRENT even on hits; malformed manifests never use cached data.
      const key = realpathSync(admission.databasePath);
      this.retireReadViews(key);
      let cached = this.generationReaders.get(key);
      if (!cached) {
        cached = { graph: CodeGraph.openReadOnlyAtLease(this.projectRoot, this.dataDir, admission), references: 0, retired: false };
        this.generationReaders.set(key, cached);
      }
      entry = cached;
      entry.references++;
    } finally { admission.release(); }
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      entry.references--;
      if (entry.references === 0 && entry.retired) entry.graph.close();
    };
    try {
      this.refreshIdleFacade(entry.graph.getDatabaseFilePath());
      const result = operation(entry.graph);
      if (result && typeof (result as any).then === 'function') {
        return Promise.resolve(result).finally(release) as T;
      }
      release();
      return result;
    } catch (error) { release(); throw error; }
  }

  /** Query operations never borrow these layers; writers retain them until they finish. */
  private refreshIdleFacade(pinnedCurrentPath?: string): void {
    if (this.closed || this.pinnedRead || this.shadowCandidate || this.indexMutex.isLocked() || this.activeBuild || this.forwardedWriter) return;
    if (pinnedCurrentPath === this.db.getPath()) return;
    const admission = acquireCurrentGenerationLease(this.dataDir);
    let next: CodeGraph;
    let transferred = false;
    try {
      const currentPath = realpathSync(admission.databasePath);
      this.retireReadViews(currentPath);
      if (currentPath === this.db.getPath()) return;
      // openCurrent owns the lease even when opening fails.
      transferred = true;
      next = CodeGraph.openCurrent(this.projectRoot, false, false, this.dataDir, false, admission);
    } finally { if (!transferred) admission.release(); }
    try { this.db.close(); } catch (error) { next.close(); throw error; }
    const previousLease = this.generationLease;
    this.db = next.db; this.queries = next.queries;
    this.orchestrator = next.orchestrator; this.initializedResolver = next.initializedResolver;
    this.graphManager = next.graphManager; this.traverser = next.traverser; this.contextBuilder = next.contextBuilder;
    this.generationLease = next.generationLease; next.generationLease = undefined;
    this.readOnly = next.readOnly;
    CodeGraph.unregisterIdleFacade(next);
    previousLease?.release();
  }

  /** Caller holds the root lock. Never rebind an instance borrowed by an in-flight reader. */
  private openCurrentWriter(): CodeGraph {
    const active = CodeGraph.openCurrent(this.projectRoot, false, false, this.dataDir, true);
    active.fileLock = this.fileLock;
    return active;
  }

  private emitAdaptiveDecision(options: SyncOptions, decision: AdaptiveDecision): void {
    try { options.onAdaptiveDecision?.(decision); } catch { /* Diagnostic callbacks cannot change publication outcome. */ }
    const message = formatAdaptiveDecision(decision, options[resolvedSyncPolicy]);
    if (options.verbose) console.error(message);
    appendAdaptiveLog(this.dataDir, message);
  }

  private async tryAdaptiveRebuild(options: SyncOptions): Promise<SyncResult | null> {
    if (this.shadowCandidate) return null;
    const abort = new AbortController();
    this.activeBuild = abort;
    const cancel = (): void => abort.abort();
    options.signal?.addEventListener('abort', cancel, { once: true });
    if (options.signal?.aborted) abort.abort();
    try {
      const pending = this.getPortableCatchup();
      const published = pending ? undefined : await this.tryAdaptiveRebuildActive(options, abort);
      if (!pending && !published) return null;
      // CURRENT can change at publication. Pin a writer for the published generation
      // and keep the root writer lock until its final verification and marker removal.
      const active = this.openCurrentWriter();
      this.forwardedWriter = active;
      try {
        return await reconcilePublishedSource(active, { ...options, signal: abort.signal },
          next => active.syncInternal(next, 'catchup'), published ?? undefined);
      } finally { active.close(); this.forwardedWriter = null; }
    }
    finally { options.signal?.removeEventListener('abort', cancel); this.activeBuild = null; this.releaseGenerationLeaseWhenIdle(); }
  }

  private async tryAdaptiveRebuildActive(options: SyncOptions, abort: AbortController): Promise<SyncResult | null> {
    let decision: AdaptiveDecision = { strategy: 'incremental', reason: 'planning-unavailable' };
    let plan: AdaptivePlan | undefined;
    const sourceEpoch = (): string => JSON.stringify([
      this.db.getDb().prepare('PRAGMA data_version').get(),
      this.db.getDb().prepare('PRAGMA schema_version').get(),
      this.db.getDb().prepare('SELECT total_changes() AS changes').get(),
    ]);
    let expectedSourceEpoch: string | undefined;
    let initiallyOwned = false;
    try {
      if (options.adaptive === false || !options[resolvedSyncPolicy]!.enabled) decision.reason = options[resolvedSyncPolicy]!.disabledReason ?? 'disabled';
      else if (getCodeGraphDir(this.projectRoot) !== this.dataDir) decision.reason = 'data-directory-selection-changed';
      else if (process.execArgv.some(arg => arg !== '--liftoff-only' && !/^--max[-_]old[-_]space[-_]size=\d+$/.test(arg)) || process.env.NODE_OPTIONS?.trim()) decision.reason = 'unsupported-child-runtime-options';
      else if (this.db.getBackend() !== 'node-sqlite') decision.reason = 'unsupported-sqlite-backend';
      else {
        expectedSourceEpoch = sourceEpoch();
        initiallyOwned = isSourceOwned(this.db.getDb());
        const evaluation = await runAdaptiveReadWorker<{ plan?: AdaptivePlan; decision: AdaptiveDecision }>({
          type: 'evaluate', root: this.projectRoot, databasePath: this.db.getPath(), paths: options.paths, policy: options[resolvedSyncPolicy],
          eligibility: { configurationChanged: this.needsLanguageScopeReconciliation(), upgradeRequired: this.isIndexStale(), fallback: options.adaptiveFallback },
        }, { signal: abort.signal });
        plan = evaluation.plan; decision = evaluation.decision;
      }
    } catch (error) {
      if (abort.signal.aborted || this.closed) throw error;
      decision = { strategy: 'incremental', reason: `planning-unavailable: ${error instanceof Error ? error.message : String(error)}` };
    }
    if (decision.strategy !== 'rebuild' || !plan) { this.emitAdaptiveDecision(options, decision); return null; }
    const requiredBytes = Math.ceil(Math.max(statSync(this.db.getPath()).size * 4, plan.totalBytes * 16, 256 * 1024 * 1024));
    if (!hasRebuildDiskSpace(this.dataDir, requiredBytes)) {
      this.emitAdaptiveDecision(options, { strategy: 'incremental', reason: 'insufficient-or-unknown-free-disk' }); return null;
    }
    this.emitAdaptiveDecision(options, decision);
    const started = performance.now();
    const prior = resolveGeneration(this.dataDir);
    const candidate = createGeneration(this.dataDir, this.fileLock);
    try {
      const built = await runRebuildChild(this.projectRoot, candidate.databasePath, { signal: abort.signal, onProgress: options.onProgress });
      if (abort.signal.aborted || this.closed) throw new Error('Adaptive rebuild cancelled; old generation retained');
      if (!built.success || built.complete !== true) throw new Error('Adaptive rebuild incomplete; old generation retained');
      const buildMs = performance.now() - started;
      this.fileLock.assertHeld();
      await publishGeneration(this.dataDir, candidate, { lock: this.fileLock, expectedPreviousId: prior.id,
        success: built.success, complete: built.complete,
        // Validate this candidate and the authority to replace the active DB.
        // Source and indexing configuration drift are reconciled on the published generation.
        validate: () => !abort.signal.aborted && !this.closed,
        sourceUnchanged: async () => {
          // data_version detects other-connection commits; total_changes also
          // detects SDK code mutating this exact connection during the await.
          // These cheap guards are not a substitute for the worker's legacy
          // provenance/graph validation or the cooperative writer protocol.
          const valid = await runAdaptiveReadWorker<boolean>({ type: 'validate', root: this.projectRoot,
            databasePath: candidate.databasePath, sourceDatabasePath: this.db.getPath(),
            runtimeKey: plan!.runtimeKey }, { signal: abort.signal });
          return valid && !abort.signal.aborted && !this.closed && sourceEpoch() === expectedSourceEpoch &&
            (!initiallyOwned || isSourceOwned(this.db.getDb())) && adaptiveRuntimeKey(this.projectRoot, this.db.getBackend()) === plan!.runtimeKey;
        },
      });
      const durationMs = performance.now() - started + plan.planningMs;
      // Record the whole rebuild (planning, validation and switching), not just extraction.
      this.emitAdaptiveDecision(options, { ...decision, reason: `rebuild-published:${candidate.id};buildMs=${Math.round(buildMs)};validationAndPublishMs=${Math.round(durationMs - buildMs - plan.planningMs)}` });
      return { adaptive: { strategy: 'rebuild', reason: decision.reason, generation: candidate.id, planningMs: plan.planningMs, buildMs, validationAndPublishMs: durationMs - buildMs - plan.planningMs }, complete: true, filesChecked: plan.totalFiles + plan.removed.length,
        filesAdded: plan.added.length, filesModified: plan.modified.length, filesRemoved: plan.removed.length,
        filesErrored: 0, nodesUpdated: built.nodesCreated, durationMs,
        changedFilePaths: [...plan.added, ...plan.modified], errors: built.errors };
    } catch (error) {
      this.emitAdaptiveDecision(options, { ...decision, reason: `rebuild-failed: ${error instanceof Error ? error.message : String(error)}` });
      throw error;
    } finally {
      // Every awaited child/thread operation has exited before its lease can
      // be released; CURRENT and registered readers protect published data.
      cleanupGenerationCandidate(this.dataDir, candidate);
    }
  }

  private needsLanguageScopeReconciliation(): boolean {
    // Pre-policy indexes contain all languages. Preserve their old behavior
    // under the escape hatch, but reconcile them once under the new default.
    const indexed = this.queries.getMetadata('indexed_language_scope') ??
      (this.queries.getAllFiles().length > 0 ? 'all' : getLanguageScopeKey());
    return !!this.queries.getMetadata('language_scope_pending') || indexed !== getLanguageScopeKey();
  }


  /**
   * Sync with current file state (incremental update)
   *
   * Uses a mutex to prevent concurrent indexing operations.
   */
  async sync(options: SyncOptions = {}): Promise<SyncResult> {
    this.assertWritableFacade();
    const policy = resolveSyncPolicy(this.projectRoot, options, this.dataDir);
    try { return await this.syncInternal({ ...options, [resolvedSyncPolicy]: policy }); } finally { this.refreshIdleFacade(); }
  }

  /** @internal Classify source changes under the portable writer lease. The publisher
   * independently validates a large change before replacing the active database. */
  async [prepareSmallSync](options: SyncOptions): Promise<((writer: CodeGraph) => Promise<SyncResult>) | SyncResult | AdaptiveDecision | null> {
    const startedAt = performance.now();
    return withLanguageScope(async () => {
      if (this.getPortableCatchup() || this.isIndexStale() || this.needsLanguageScopeReconciliation() ||
          this.queries.getMetadata(SEMANTIC_REINDEX_PENDING) !== null) return null;
      const indexedSemantic = this.queries.getMetadata(SEMANTIC_CONFIG_KEY);
      const indexedConfig = this.queries.getMetadata('adaptive:index-config-v1');
      if (!indexedConfig || !indexedSemantic) return null;
      const tracked = this.queries.getAllFiles();
      const scoped = options.paths?.length ? [...new Set(options.paths)] : undefined;
      if (scoped && !await hasCanonicalScope(this.projectRoot, scoped, new Map(tracked.map(file => [file.path, file])))) return null;
      const timeoutSkips = loadTimeoutSkipMap(this.queries);
      const inventory = await scanSyncInventory(
        this.projectRoot,
        options.verbose,
        scoped,
        scoped
          ? undefined
          : {
              queries: this.queries,
              tracked,
              timeoutSkips,
              allowGitFastPath: !options.forceReindexPaths?.length,
            },
      );
      const changes = await summarizeSyncCandidates(
        this.projectRoot,
        inventory,
        tracked,
        undefined,
        timeoutSkips,
      );
      options.signal?.throwIfAborted();
      // Reconcile transient I/O failures with ordinary sync's per-file error
      // handling. Incomplete observations cannot authorize a replacement.
      if (!changes) return { strategy: 'incremental', reason: 'change-scope-unavailable' };
      // Check controls in all old and newly visible source directories after the
      // scan, so a no-op does not need a second policy pass before returning.
      const policyFiles = changes.added.length ? [...tracked, ...changes.added.map(path => ({ path }))] : tracked;
      const policy = indexConfigFingerprints(this.projectRoot, policyFiles);
      if (policy.configFingerprint !== indexedConfig || policy.semanticConfigFingerprint !== indexedSemantic) return null;
      const policySnapshot = options[resolvedSyncPolicy]!;
      const decision = chooseStructuralStrategy(changes, {
        enabled: policySnapshot.enabled, disabledReason: policySnapshot.disabledReason,
        fallback: policySnapshot.thresholds, rules: policySnapshot.rules,
      });
      if (decision.strategy === 'rebuild' && process.env.CODEGRAPH_ALLOWED_SOURCE_ROOTS) {
        // A scoped observation cannot certify the rest of the project. Let
        // the full planner decide before the publisher is launched.
        if (scoped) return null;
        try { await assertRebuildSourceEligibility(this.projectRoot, inventory.paths); }
        catch (error) {
          if (!(error instanceof AdaptiveSourceIneligibleError)) throw error;
          return { strategy: 'incremental', reason: 'symlink-source-ineligible' };
        }
      }
      if (scoped && decision.reason === 'below-rebuild-range') decision.reason = 'scoped-small-change';
      // The publisher or an SDK decision callback can change source state.
      // These paths revalidate rather than carrying stale observations forward.
      if (decision.strategy === 'rebuild' || options.onAdaptiveDecision) return decision;
      this.emitAdaptiveDecision(options, decision);
      const reusable = options.displayOnlyProgress || (!options.onProgress && !options.onScanFallback);
      const finalizeStarted = options.verbose ? performance.now() : 0;
      if (!scoped && reusable && changes.changedFiles === 0 && !changes.hasStatChanges && !changes.needsRecovery && this.canFinishWithoutWriting()) {
        // When an unchanged full sync missed `git-fast` (e.g. legacy DB or prior
        // epoch miss) and captured a clean `nextGitEpoch`, persist that single
        // metadata key under the writer lease so the next sync hits `git-fast`
        // instead of staying trapped in full-scan read-only mode forever.
        const seedEpoch = !inventory.gitFastPath ? inventory.nextGitEpoch : undefined;
        if (seedEpoch) {
          return async writer => {
            const result = finishUnchangedSyncInventory(inventory, tracked.length, options.onProgress, options.onScanFallback);
            result.coverageVerified = true; // canFinishWithoutWriting requires proven coverage.
            saveGitSyncEpoch(writer.queries, seedEpoch);
            options.signal?.throwIfAborted();
            if (options.verbose) console.log(`[sync] tail-detail mode=epoch-seed prepareAndWalMs=0ms finalizeMs=${Math.round(performance.now() - finalizeStarted)}ms`);
            result.durationMs = Math.round(performance.now() - startedAt);
            return result;
          };
        }
        const result = finishUnchangedSyncInventory(inventory, tracked.length, options.onProgress, options.onScanFallback);
        result.coverageVerified = true; // canFinishWithoutWriting requires proven coverage.
        options.signal?.throwIfAborted();
        if (options.verbose) console.log(`[sync] tail-detail mode=read-only prepareAndWalMs=0ms finalizeMs=${Math.round(performance.now() - finalizeStarted)}ms`);
        result.durationMs = Math.round(performance.now() - startedAt);
        return result;
      }
      const prepared = { startedAt, tracked, inventory: reusable ? inventory : undefined, policyFiles, policy };
      return writer => writer.syncInternal({ ...options, adaptive: false }, undefined, prepared);
    });
  }

  /** Ordinary sync must still run recovery and one-time repairs with zero
   * changed sources. Only a complete managed DB with clean evidence can
   * finish on the reader. Leave large/outstanding WAL work to the writer. */
  private canFinishWithoutWriting(): boolean {
    const macro = this.queries.getMetadata('resolution:cpp-macro-evidence-v1');
    return macro !== null && this.queries.getMetadata('resolution:cpp-macro-evidence-clean-v1') === macro &&
      this.queries.getMetadata('repair:cpp-include-targets-v1') === 'done' &&
      this.queries.getMetadata('indexed_with_version') === CodeGraphPackageVersion &&
      this.queries.getMetadata('indexed_with_extraction_version') === String(EXTRACTION_VERSION) &&
      !this.queries.hasNullGeneratedFiles() &&
      this.db.getWalSizeBytes() < resolveWalValveMb(process.env.CODEGRAPH_WAL_VALVE_MB) * 1024 * 1024 &&
      this.hasPortableCompletionProof();
  }

  private async syncInternal(options: SyncOptions, heldBy?: 'forwarder' | 'catchup', prepared?: PreparedSync): Promise<SyncResult> {
    if (this.closed) throw new Error('CodeGraph is closed');
    options.signal?.throwIfAborted();
    const syncStartedAt = prepared?.startedAt ?? performance.now();
    let acquiredWriteLock = false;
    const result = await withLanguageScope(() => this.indexMutex.withLock(() => this.trackDataReadiness(async () => {
      try {
        if (!heldBy) this.fileLock.acquire();
        acquiredWriteLock = true;
      } catch (error) {
        if (options.throwOnLockUnavailable) throw error;
        return { filesChecked: 0, filesAdded: 0, filesModified: 0, filesRemoved: 0, nodesUpdated: 0, durationMs: 0 };
      }
      try {
      if (!this.shadowCandidate && (this.readOnly || this.currentDatabasePath() !== this.db.getPath())) {
        let active: CodeGraph | undefined;
        try {
          active = this.openCurrentWriter(); this.forwardedWriter = active;
          return await active.syncInternal(options, 'forwarder');
        } finally { active?.close(); this.forwardedWriter = null; }
      }
      if (heldBy !== 'catchup') {
        const rebuilt = await this.tryAdaptiveRebuild(options);
        if (rebuilt) return rebuilt;
      }
      const tracked = prepared?.tracked ?? this.queries.getAllFiles();
      const policyFiles = prepared?.policyFiles ?? tracked;
      const scopeChanged = this.needsLanguageScopeReconciliation();
      const extractionChanged = this.isIndexStale();
      const { configFingerprint: configBefore, semanticConfigFingerprint: semanticBefore } =
        prepared?.policy ?? indexConfigFingerprints(this.projectRoot, policyFiles);
      const configChanged = this.queries.getMetadata('adaptive:index-config-v1') !== configBefore;
      const { macros: verifiedMacros, frameworks } = options[publicationContext] ?? {};
      const semanticChanged = frameworks?.changed === true || requiresSemanticReindex(this.queries.getMetadata(SEMANTIC_CONFIG_KEY), semanticBefore,
        this.queries.getMetadata('adaptive:index-config-v1'), configBefore, extractionChanged,
        this.queries.getMetadata(SEMANTIC_REINDEX_PENDING) !== null);
      const reextract = semanticChanged || verifiedMacros?.changed === true;
      const ownership = !this.portableBound && this.db.getBackend() === 'node-sqlite' ? beginSourceWrite(this.db.getDb()) : null;
      // Configuration invalidation describes required work, not the storage strategy.
      // Inventory controls reconcile additions/removals; semantic inputs and extractor
      // upgrades replace unchanged files through the ordinary incremental writer.
      if (scopeChanged || configChanged || reextract) {
        // A changed macro context affects every C-family parser. An interrupted
        // refresh leaves semantic pending, so its retry covers the entire index.
        const reextractFiles = verifiedMacros?.changed && !scopeChanged && !semanticChanged
          ? tracked.filter(file => isMacroSource(file.path)) : tracked;
        options = { ...options, paths: undefined,
          forceReindexPaths: reextract ? [...new Set([
            ...(options.forceReindexPaths ?? []), ...reextractFiles.map(file => file.path),
          ])] : options.forceReindexPaths };
        this.orchestrator.resetLanguageScopeCaches();
        this.resolver.resetProjectConfiguration();
      }
      if (scopeChanged) {
        // A failed transition must be retried even if the user switches back.
        this.queries.setMetadata('language_scope_pending', getLanguageScopeKey());
      }
      if (reextract) this.queries.setMetadata(SEMANTIC_REINDEX_PENDING, semanticBefore);
      if (scopeChanged || reextract) this.beginSynthesis();
      // Sync updates the same FTS and secondary-index pages as a full index.
      // On a large existing database, SQLite's default 1000-page automatic
      // checkpoint cadence can therefore repeatedly rewrite hot pages even
      // when only a few source files changed. Mirror indexAll's WAL valve for
      // the whole incremental run: append sequentially, bound WAL growth
      // off-thread, and restore the connection policy on every exit path.
      // CODEGRAPH_NO_WAL_DEFER=1 remains the shared escape hatch.
      let deferWal = false;
      let priorAutocheckpoint = 0;
      let walValve: WalCheckpointValve | null = null;
      const syncStoreWriter: { current: StoreWriter | null } = { current: null };
      // Verbose-only attribution of the work AFTER extraction. These are
      // sequential wall intervals, not sums of per-reference CPU timings.
      let tailCheckpoint = 0;
      const tailTimings: Record<string, number> = {};
      const tailMark = (phase: string): void => {
        if (!options.verbose || tailCheckpoint === 0) return;
        const now = performance.now();
        tailTimings[phase] = (tailTimings[phase] ?? 0) + now - tailCheckpoint;
        tailCheckpoint = now;
      };
      try {
        const preflightStarted = options.verbose ? performance.now() : 0;
        deferWal =
          process.env.CODEGRAPH_NO_WAL_DEFER !== '1' &&
          this.db.getJournalMode() === 'wal';
        if (deferWal) {
          priorAutocheckpoint = this.db.getWalAutocheckpoint();
          this.db.setWalAutocheckpoint(0);
          walValve = new WalCheckpointValve(
            this.db,
            undefined,
            undefined,
            options.verbose ? (msg: string) => console.log(`[wal] ${msg}`) : undefined
          );
          walValve.start();
        }
        const afterWrite = walValve?.backpressure.bind(walValve);
        if (this.canAdmitLegacySynthesis()) {
          this.queries.setMetadata(LEGACY_SYNTHESIS_UNVERIFIED, '1');
        }
        // A known legacy no-op has no macro fingerprint. Avoid scanning all
        // macros just to establish one; capture the OLD node state immediately
        // before the first replacement/deletion, never after its evidence is lost.
        let deferredMacroBaseline = this.hasLegacySynthesisCompatibility() &&
          this.queries.getMetadata('resolution:cpp-macro-evidence-v1') === null;
        const beforeNodeWrite = async (): Promise<void> => {
          if (!deferredMacroBaseline) return;
          await this.queries.invalidateCppMacroCalls();
          deferredMacroBaseline = false;
        };

        this.queries.recoverDeferredConformanceReferences();
        const recoveredDeltaFiles = await recoverAppendDeltas(this.queries);
        const repairedIncludeFiles = this.queries.repairLegacyCppIncludes();
        const macroEvidenceStarted = options.verbose ? performance.now() : 0;
        const recoveredMacroFiles = deferredMacroBaseline ? [] : await this.queries.invalidateCppMacroCalls();
        const macroEvidenceMs = options.verbose ? performance.now() - macroEvidenceStarted : 0;
        const retryState = new SyncRetryState(this.queries);
        const recoveredRetryFiles = retryState.filePaths;
        this.orchestrator.setSyncRetryState(retryState);
        const workerPath = path.join(__dirname, 'extraction', 'store-worker.js');
        const replaceFileStore: ReplaceFileStore | undefined =
          this.db.getBackend() === 'node-sqlite' && this.db.getJournalMode() === 'wal' && existsSync(workerPath)
            ? (request) => {
                // Reuse one writer only when a file has expensive fan-in.
                // Small syncs and the in-memory WASM backend stay on their
                // existing path; no worker startup is paid for ordinary saves.
                syncStoreWriter.current ??= new StoreWriter(workerPath, this.db.getPath(), false,
                  { root: this.projectRoot, deferWal });
                return syncStoreWriter.current.replace(request);
              }
            : undefined;
        if (options.verbose) {
          console.log(`[sync] preflight-detail macroEvidenceMs=${Math.round(macroEvidenceMs)}ms ` +
            `totalMs=${Math.round(performance.now() - preflightStarted)}ms`);
        }
        options.signal?.throwIfAborted();
        const disallowGitFast = scopeChanged || configChanged || reextract;
        const reusableInventory = disallowGitFast ? undefined : prepared?.inventory;
        const result = await this.orchestrator.sync(
          options.onProgress,
          options.paths,
          options.verbose,
          replaceFileStore,
          afterWrite,
          beforeNodeWrite,
          options.onScanFallback,
          walValve ? { hardCapBytes: walValve.hardCapBytes,
            getWalSizeBytes: () => this.db.getWalSizeBytes() } : undefined,
          options.forceReindexPaths,
          { inventory: reusableInventory, tracked: (options.displayOnlyProgress || !options.onProgress) ? tracked : undefined,
            macros: verifiedMacros?.context, frameworks: frameworks?.names, disallowGitFast },
        );
        // Old unstamped edges need source re-extraction, even if their caller
        // was unchanged (or was stored before a later target replacement).
        const rewireRecoveryFiles = retryState.refreshRewireRecovery();
        // Publish extraction failures before any resolution work can finish
        // (or throw), including a recovery run with an older complete baseline.
        this.refreshSyncFileFailures(result, options.paths);
        const hasSuccessfulChangedFiles = (result.changedFilePaths?.length ?? 0) > 0;
        const synthesisDiagnostics: ExtractionError[] = [];
        if (options.verbose) tailCheckpoint = performance.now();
        retryState.finishPrimaryExtraction();
        const macroReferenceFiles = deferredMacroBaseline ? [] : await this.queries.invalidateCppMacroCalls();
        tailMark('macroEvidenceMs');
        const referenceFiles = [...new Set([
          ...(result.changedFilePaths ?? []), ...recoveredRetryFiles, ...repairedIncludeFiles, ...recoveredDeltaFiles,
          ...recoveredMacroFiles, ...macroReferenceFiles,
        ])];

        // Fold extraction writes before resolution starts reading the changed
        // graph. Besides bounding the WAL, this avoids making the main thread
        // page through a large unfurled write set at the phase boundary.
        if (walValve) await walValve.foldNow();
        tailMark('prepareAndWalMs');

        // Cross-file finalization (e.g. NestJS RouterModule prefixes). Run on
        // every sync that touched files so edits to `app.module.ts` propagate
        // to controllers in unchanged files. The pass is idempotent and cheap
        // (regex over *.module.ts only).
        if (referenceFiles.length > 0) {
          this.resolver.runPostExtract();
        } else if (result.filesRemoved > 0) {
          // Pure deletion still resolves resurrected incoming references below.
          // Drop name/node caches warmed against the pre-deletion graph.
          this.resolver.clearCaches();
        }

        tailMark('postExtractMs');
        // No node-writing fallback may remain when symbol queries are admitted.
        // A resolving progress event alone is not sufficient evidence.
        const needsNodeFallback = rewireRecoveryFiles.length > 0 || (result.failedRewireSourceFiles?.some(
          fp => !(result.changedFilePaths ?? []).includes(fp),
        ) ?? false);
        this.publishSymbolsReady(result.complete !== false && !needsNodeFallback);
        // Resolve references for changed files first. This restores their
        // import edges (e.g. `a.c --imports--> a.h`), which the co-importer
        // query in the next step relies on.
        if (referenceFiles.length > 0) {
          if (
            result.filesAdded === 0 &&
            result.filesRemoved === 0 &&
            !scopeChanged &&
            !reextract &&
            tracked.length > 0
          ) {
            this.resolver.seedKnownFiles(tracked.map((f) => f.path));
          }
          const detail = options.verbose ? new ResolutionDiagnostics() : undefined;
          if (detail) detail.files = referenceFiles.length;
          try {
            await this.resolver.resolveFilesAndPersist(referenceFiles, (current, total) => {
              options.onProgress?.({ phase: 'resolving', current, total });
            }, { diagnostics: detail, nameLookup: 'sync', batchSize: SYNC_REFERENCE_BATCH_SIZE, afterWrite });
            if (detail) detail.complete = true;
          } finally {
            if (detail) console.log(`[sync] refs-detail ${detail.format()}`);
          }
        }

        tailMark('changedRefsMs');
        // Whole-file deletion and modified-file signature changes cascade incoming
        // edges from unchanged callers. The extraction layer resurrects stamped
        // edges as pending references; resolve just those source files rather than
        // sweeping the whole table or falling back to full-graph synthesis.
        const resurrectedRefCount = result.resurrectedReferenceSourceFiles?.length
          ? await this.resolver.resolveFilesAndPersist(result.resurrectedReferenceSourceFiles, (current, total) => {
            options.onProgress?.({ phase: 'resolving', current, total });
          }, { nameLookup: 'sync', batchSize: SYNC_REFERENCE_BATCH_SIZE, afterWrite }) : 0;

        tailMark('resurrectedRefsMs');
        // A changed file may introduce a symbol needed by references in files
        // that did not change. Retry only failed rows whose final qualified
        // name segment matches a node contributed by the changed files.
        // Bound historical work for ubiquitous names; keep skipped rows failed.
        const retryFailedReferences = async (allowFilter: boolean): Promise<void> => {
          const planningStarted = performance.now();
          const eligibility = retryState.plan(allowFilter, result.failedRewireSourceFiles);
          const retryPlan = this.queries.getFailedReferenceRetryPlan(
            eligibility.names,
            SYNC_FAILED_REFERENCE_NAME_CEILING,
          );
          const started = performance.now();
          const planningMs = started - planningStarted;
          let visited = 0;
          let attempted = 0;
          const retryDetail = options.verbose ? new ResolutionDiagnostics('failed-retry') : undefined;
          const retryFiles = retryDetail ? new Set<string>() : undefined;
          if (retryPlan.total > 0) {
            options.onProgress?.({
              phase: 'resolving',
              current: 0,
              total: retryPlan.total,
            });

            for (const group of retryPlan.groups) {
              let afterRowId = 0;
              while (afterRowId < group.maxRowId) {
                const batch = this.queries.getFailedReferenceRetryBatch(
                  group.nameTail,
                  afterRowId,
                  group.maxRowId,
                  SYNC_REFERENCE_BATCH_SIZE,
                );
                if (batch.length === 0) break;

                const lastRowId = batch[batch.length - 1]!.rowId;
                if (lastRowId === undefined || lastRowId <= afterRowId) {
                  throw new Error(
                    `Failed-reference retry made no primary-key progress for ${group.nameTail}`
                  );
                }

                const eligible = eligibility.filtered ? batch.filter(eligibility.shouldRetry) : batch;
                if (eligible.length > 0) {
                  const batchDetail = retryDetail ? new ResolutionDiagnostics('failed-retry') : undefined;
                  if (retryFiles) for (const ref of eligible) if (ref.filePath) retryFiles.add(ref.filePath);
                  try {
                    // Reuse the same indexed epoch as changed refs. A default
                    // bulk call here would merely move the full-name load into
                    // the retry tail. Row selection and persistence stay intact.
                    this.resolver.resolveAndPersist(eligible, undefined, batchDetail, syncNameLookupMode(eligible.length));
                  } finally {
                    if (retryDetail && batchDetail) retryDetail.add(batchDetail);
                  }
                  const wait = afterWrite?.();
                  if (wait) await wait;
                }
                attempted += eligible.length;
                visited += batch.length;
                afterRowId = lastRowId;
                options.onProgress?.({
                  phase: 'resolving',
                  current: visited,
                  total: retryPlan.total,
                });
                await new Promise<void>((resolve) => setImmediate(resolve));
              }
            }

            // With the index mutex held, every row in the snapshot must be
            // visited exactly once. Never turn an unexpected query/cleanup
            // mismatch into another silently incomplete successful sync.
            if (visited !== retryPlan.total) {
              throw new Error(
                `Failed-reference retry incomplete: visited ${visited} ` +
                  `of ${retryPlan.total} planned row(s)`
              );
            }
          }
          if (options.verbose) {
            if (retryDetail && attempted > 0) {
              retryDetail.files = retryFiles?.size ?? 0;
              retryDetail.complete = true;
              console.log(`[sync] refs-detail ${retryDetail.format()}`);
            }
            console.log(`[sync] failed-ref-retry mode=${eligibility.filtered ? 'safe-comments' : 'full'} ` +
              `proofFiles=${eligibility.proofFiles} safeFiles=${eligibility.safeFiles} ` +
              `names=${eligibility.names.length} scanned=${visited} attempted=${attempted} ` +
              `skipped=${visited - attempted} ceiling=${SYNC_FAILED_REFERENCE_NAME_CEILING} ` +
              `skippedGroups=${retryPlan.skippedGroups ?? 0} skippedByCeiling=${retryPlan.skippedRefs ?? 0} ` +
              `planMs=${Math.round(planningMs)}ms ` +
              `durationMs=${Math.round(performance.now() - started)}ms`);
          }
        };
        if (retryState.hasWork) {
          await retryFailedReferences(result.complete !== false && result.filesRemoved === 0 &&
            !result.resurrectedReferenceSourceFiles?.length);
        }

        tailMark('failedRefRetryMs');
        // Edge re-wiring (done inside storeExtractionResult during
        // orchestrator.sync()) already restored incoming cross-file edges
        // from unchanged files to the changed files' new nodes.  Only the
        // files whose edges couldn't be re-wired (symbol renamed/removed,
        // or ambiguous overload) need the old co-importer re-index fallback.
        const failedFiles = [...new Set([
          ...(result.failedRewireSourceFiles ?? []).filter(
            fp => !(result.changedFilePaths ?? []).includes(fp)),
          ...rewireRecoveryFiles,
        ])];

        if (failedFiles.length > 0) {
          const successfullyReindexedFiles: string[] = [];
          const recordReindexFailure = (
            filePath: string,
            errors: ExtractionResult['errors'],
          ): void => {
            const reportedErrors = errors.length > 0
              ? errors
              : [{
                  message: 'Fallback re-index produced no storable result',
                  filePath,
                  severity: 'error' as const,
                  code: 'parse_error',
                }];
            result.complete = false;
            result.filesErrored = (result.filesErrored ?? 0) + 1;
            result.failedFilePaths = [
              ...new Set([...(result.failedFilePaths ?? []), filePath]),
            ];
            result.errors = [
              ...(result.errors ?? []),
              ...reportedErrors.map((error) => ({
                ...error,
                filePath: error.filePath ?? filePath,
              })),
            ];
          };

          options.onProgress?.({
            phase: 'parsing',
            current: 0,
            total: failedFiles.length,
            currentFile: failedFiles[0],
          });

          const attemptedRecovery = new Set<string>();
          let remainingRewireRecovery: string[] = [];
          for (let i = 0; i < failedFiles.length; i++) {
            const fp = failedFiles[i]!;
            attemptedRecovery.add(fp);
            let stored = false;
            // A missing DB row can also mean an interrupted replacement. Only
            // retire it when the source is confirmed absent; unknown I/O errors
            // must keep the durable task and go through ordinary read handling.
            let removedCaller = false;
            if (!this.queries.getFileByPath(fp)) {
              try { statSync(path.join(this.projectRoot, fp)); }
              catch (error) {
                const code = (error as NodeJS.ErrnoException).code;
                removedCaller = code === 'ENOENT' || code === 'ENOTDIR';
              }
            }
            if (removedCaller) {
              retryState.acknowledgeRewireRecovery(fp);
            } else try {
              const reindexResult = await this.orchestrator.indexFile(fp, { force: true });
              if (reindexResult.stored) {
                stored = true;
                successfullyReindexedFiles.push(fp);
                result.filesModified++;
                retryState.acknowledgeRewireRecovery(fp);
              } else {
                recordReindexFailure(fp, reindexResult.errors);
              }
            } catch (error) {
              recordReindexFailure(fp, [{
                message: error instanceof Error ? error.message : String(error),
                filePath: fp,
                severity: 'error',
                code: 'parse_error',
              }]);
            }
            // Checkpoint failures must escape rather than being recorded as
            // file parse failures by the recovery catch above.
            if (stored) {
              const wait = afterWrite?.();
              if (wait) await wait;
            }
            options.onProgress?.({
              phase: 'parsing',
              current: i + 1,
              total: failedFiles.length,
            });
            if (i === failedFiles.length - 1) {
              // Recover new caller tasks created by this fallback batch, but
              // never spin on a failed/reinvalidated caller within one sync.
              remainingRewireRecovery = retryState.refreshRewireRecovery();
              failedFiles.push(...remainingRewireRecovery.filter(file => !attemptedRecovery.has(file)));
            }
          }
          for (const fp of remainingRewireRecovery) {
            if (result.failedFilePaths?.includes(fp)) continue;
            recordReindexFailure(fp, [{
              filePath: fp, severity: 'error', code: 'rewire_recovery_pending',
              message: 'Caller recovery was invalidated again during sync; retry sync to finish its references.',
            }]);
          }

          const fallbackResurrected = this.orchestrator.drainResurrectedSourceFiles();
          const fallbackResolveFiles = [...new Set([
            ...successfullyReindexedFiles,
            ...fallbackResurrected,
          ])];
          if (fallbackResolveFiles.length > 0) {
            // Drop any node/name/kind caches populated during the initial
            // `referenceFiles` resolution pass before re-resolving replaced nodes.
            this.resolver.clearCaches();
            await this.resolver.resolveFilesAndPersist(fallbackResolveFiles, (current, total) => {
              options.onProgress?.({ phase: 'resolving', current, total });
            }, { nameLookup: 'sync', batchSize: SYNC_REFERENCE_BATCH_SIZE, afterWrite });
          }

          // Only files whose replacement graph was actually stored are safe
          // for downstream resolution and incremental synthesis.
          if (successfullyReindexedFiles.length > 0) {
            const changedFilePaths = result.changedFilePaths ?? [];
            result.changedFilePaths = changedFilePaths.concat(
              successfullyReindexedFiles.filter(fp => !changedFilePaths.includes(fp))
            );
          }
        }

        tailMark('coImporterMs');
        if (failedFiles.length > 0) this.refreshSyncFileFailures(result);
        this.publishSymbolsReady(result.complete !== false);
        // A process killed during reference resolution can leave untouched
        // pending rows behind. Scoped sync normally reads only changed files,
        // so those rows (and their missing call/import edges) would otherwise
        // survive forever. Sweep them after all scoped work, including during
        // a no-change sync. A healthy sync pays for only this COUNT query.
        const orphanCount = this.queries.getUnresolvedReferencesCount();
        const retrySynthesis = this.needsSynthesisRetry();
        const fullResolution = orphanCount > 0 || retrySynthesis || scopeChanged || reextract;
        let scopedSynthesisStarted = false;
        if (fullResolution) {
          options.onProgress?.({
            phase: 'resolving',
            current: 0,
            total: orphanCount,
          });
          const resolution = await this.resolveReferencesBatchedLocked((current, total) => {
            options.onProgress?.({ phase: 'resolving', current, total });
          }, (current, total) => {
            options.onProgress?.({ phase: 'synthesizing', current, total });
          }, { afterWrite });
          synthesisDiagnostics.push(...(resolution.diagnostics ?? []));
        } else if (result.changedFilePaths?.length || recoveredRetryFiles.length > 0) {
          // The normal changed-file path resolves only scoped references and
          // therefore does not enter the full dynamic-synthesis tail. Rebuild
          // just the C/C++ declaration/definition, extern-variable, and
          // override relationships invalidated by replacing these files.
          // If an orphan sweep ran above, its full synthesis already did this.
          this.beginSynthesis();
          scopedSynthesisStarted = true;
          try {
            await this.resolver.synthesizeIncrementalCCpp([...new Set([
              ...(result.changedFilePaths ?? []), ...recoveredRetryFiles,
            ])]);
          } catch (error) {
            // Match the full synthesis phase's best-effort contract: losing an
            // optional heuristic edge must not discard an otherwise valid
            // extraction/reference sync.
            const message = `Incremental C/C++ synthesis failed: ` +
              `${error instanceof Error ? error.message : String(error)}. ` +
              `The base sync is still usable but heuristic coverage is incomplete.`;
            console.error(`[CodeGraph] ${message}`);
            synthesisDiagnostics.push({ severity: 'error', code: 'synthesis_incremental_failed', message });
          }
        }

        tailMark('orphanAndSynthesisMs');
        if (!fullResolution && (
          hasSuccessfulChangedFiles || retryState.hasWork || resurrectedRefCount > 0
        )) {
          // Full resolution includes this required tail before acknowledging
          // completion. Scoped resolution must preserve the same ordering.
          if (!scopedSynthesisStarted) {
            this.beginSynthesis();
            scopedSynthesisStarted = true;
          }
          try {
            this.resolver.resolveChainedCallsViaConformance();
          } catch (error) {
            this.finishSynthesis([...synthesisDiagnostics, {
              severity: 'error', code: 'synthesis_failed',
              message: `Conformance resolution failed: ${error instanceof Error ? error.message : String(error)}. The index is incomplete.`,
            }]);
            throw error;
          }
        }
        // Refresh persistent name_segment_vocab so read-only Explore never needs
        // a cold-start TEMP scan. Small edits/deletions update vocab incrementally;
        // large batches, scope/reextract changes, or an unpopulated table rebuild.
        if (
          result.complete !== false &&
          (hasSuccessfulChangedFiles || result.filesRemoved > 0 || scopeChanged || reextract || this.queries.isNameSegmentVocabEmpty())
        ) {
          const changed = result.changedFilePaths ?? [];
          const canIncrementalRemove =
            result.filesRemoved === 0 ||
            (result.filesRemoved <= 200 &&
              !result.removedSymbolNamesTruncated &&
              result.removedSymbolNames !== undefined);
          const shouldFullRebuild =
            !canIncrementalRemove ||
            scopeChanged ||
            reextract ||
            this.queries.isNameSegmentVocabEmpty() ||
            changed.length > 200 ||
            !this.queries.hasAtLeastNodes(20_000);
          if (shouldFullRebuild) {
            this.queries.rebuildNameSegmentVocab();
          } else {
            if (result.removedSymbolNames && result.removedSymbolNames.length > 0) {
              this.queries.pruneOrphanNameSegments(result.removedSymbolNames);
            }
            if (changed.length > 0) {
              this.queries.insertNameSegmentsForFiles(changed);
            }
          }
          if (this.queries.hasNullGeneratedFiles()) this.queries.backfillGeneratedFlags(this.projectRoot);
        } else {
          // Even if a few unparseable files made sync incomplete, keep
          // legacy pre-v11 files.generated flags backfilled once.
          if (this.queries.hasNullGeneratedFiles()) this.queries.backfillGeneratedFlags(this.projectRoot);
        }

        // Synthesis/conformance may append more edges after the final reference
        // batch. Fold them before certifying success, outside best-effort catches.
        if (walValve) await walValve.foldNow();
        if (scopedSynthesisStarted) this.finishSynthesis(synthesisDiagnostics);
        tailMark('chainedCallsMs');

        if (synthesisDiagnostics.length === 0 && result.complete !== false &&
            !this.needsSynthesisRetry()) this.publishRelationshipsReady();

        // Refresh planner stats + checkpoint the WAL after bulk writes.
        if (
          hasSuccessfulChangedFiles ||
          retryState.hasWork ||
          result.filesRemoved > 0 ||
          orphanCount > 0 || retrySynthesis
        ) {
          await this.db.runMaintenance();
        }

        tailMark('maintenanceMs');
        // A successful sync may have replaced (or deleted) files that were
        // previously stored through the base-only fallback. Reconcile those
        // file-scoped diagnostics so `codegraph status` stops reporting stale
        // incompleteness as soon as full declaration-macro recovery succeeds.
        // Keep metadata unchanged after a partial sync: its pending failures
        // still need a conservative incomplete signal.
        if (result.complete !== false) {
          this.refreshDeclarationMacroRecoveryCompleteness();
        }

        // File failures retain the existing throwing contract. Optional
        // synthesis failures leave a usable base index, but must be visible in
        // both the result and persisted status, with retry work still pending.
        if (result.complete === false) {
          delete result.nextGitEpoch;
          clearGitSyncEpoch(this.queries);
          throw new SyncIncompleteError(result);
        }
        result.errors = [...(result.errors ?? []), ...synthesisDiagnostics];
        // Acknowledge this successful attempt before taking the public coverage
        // snapshot. Its still-live retry journal is recovery evidence at rest,
        // but must not make a completed legacy incremental sync report failure.
        // Failed extraction has thrown above; failed synthesis retains its marker.
        if (!this.needsSynthesisRetry()) retryState.complete();
        options.signal?.throwIfAborted();
        // Do not acknowledge a moving configuration: old policy metadata remains
        // durable retry evidence, including on an interrupted extractor upgrade.
        const verified = indexConfigFingerprints(this.projectRoot, policyFiles);
        if (verified.configFingerprint !== configBefore || verified.semanticConfigFingerprint !== semanticBefore) {
          this.beginSynthesis();
          throw new Error('Index configuration changed during sync; retry to reconcile the new policy');
        }
        if ((scopeChanged || reextract) && synthesisDiagnostics.length === 0 && !this.needsSynthesisRetry()) {
          // Older indexAll records cancellation as an untyped global 'Aborted'
          // diagnostic. A successful complete inventory reconciliation plus full
          // synthesis has now retried that work; preserve all unrelated failures.
          const diagnostics = this.getIndexCompleteness().diagnostics.filter(diagnostic =>
            !(scopeChanged && diagnostic.code === undefined && !diagnostic.filePath && diagnostic.message === 'Aborted') &&
            !(reextract && diagnostic.code === 'index_configuration_changed'));
          this.queries.setMetadata('index_diagnostics', JSON.stringify(diagnostics));
        }
        if ((scopeChanged || reextract) && synthesisDiagnostics.length === 0 && !this.needsSynthesisRetry() &&
            this.getIndexCompleteness().diagnostics.length === 0) {
          this.queries.setMetadata('index_completeness', 'complete');
        }
        const nextGitEpoch = result.nextGitEpoch;
        delete result.nextGitEpoch;
        // All file-level extraction failures already threw SyncIncompleteError above
        // (clearing the epoch) and config drift already threw above. Reaching here
        // means every on-disk delta in this sync reconciled cleanly — persist the
        // new epoch even if historical timeout-skip diagnostics keep `completeness`
        // as `incomplete`, so large repos (e.g. Chromium) retain `git-fast`.
        if (!options.paths?.length && nextGitEpoch) {
          saveGitSyncEpoch(this.queries, nextGitEpoch);
        } else if (
          options.paths?.length &&
          (result.filesAdded > 0 || result.filesModified > 0 || result.filesRemoved > 0)
        ) {
          // Scoped watcher edits/deletes advance DB state without updating
          // `epoch.dirtyPaths`. Clear the epoch so a subsequent `git checkout`
          // back to HEAD is guaranteed to be seen on the next full sync.
          clearGitSyncEpoch(this.queries);
        }
        const completeness = this.getIndexCompleteness();
        // Metadata is stamped below. Let the CLI re-read an ambiguous legacy
        // result after the stamp; a verified complete index needs no extra open.
        if (completeness.status === 'complete' && result.complete === true) result.coverageVerified = true;
        if (completeness.status === 'incomplete') {
          result.complete = false;
          for (const diagnostic of completeness.diagnostics) {
            if (!result.errors.some(error => error.code === diagnostic.code &&
                error.filePath === diagnostic.filePath && error.message === diagnostic.message)) {
              result.errors.push(diagnostic);
            }
          }
        }
        if (result.complete === true) {
          const metadata = {
            indexed_language_scope: getLanguageScopeKey(),
            language_scope_pending: null,
            indexed_with_version: CodeGraphPackageVersion,
            indexed_with_extraction_version: String(EXTRACTION_VERSION),
            [SEMANTIC_CONFIG_KEY]: semanticBefore,
            [SEMANTIC_REINDEX_PENDING]: null,
            ...(verifiedMacros ? { [PUBLICATION_MACROS]: verifiedMacros.fingerprint } : {}),
            ...(frameworks ? { [PUBLICATION_FRAMEWORKS]: JSON.stringify(frameworks.names) } : {}),
            'adaptive:index-config-v1': result.filesAdded || result.filesRemoved
              ? adaptiveConfigFingerprint(this.projectRoot, this.queries.getAllFiles()) : configBefore,
          };
          if (Object.entries(metadata).some(([key, value]) => this.queries.getMetadata(key) !== value)) {
            this.queries.applyMetadataChanges(metadata);
          }
        }
        tailMark('finalizeMs');
        finishSourceWrite(this.db.getDb(), ownership, result.complete === true);
        return result;
      } finally {
        this.orchestrator.setSyncRetryState();
        // Stop checkpoint activity before restoring SQLite's original policy.
        // Keep restoration and lock release nested so even an unexpected valve
        // teardown failure cannot leave later sync/index commands wedged.
        try {
          try {
            await syncStoreWriter.current?.close();
          } finally {
            if (walValve) {
              walValve.stop();
              await walValve.drain();
            }
          }
        } finally {
          try {
            if (deferWal) {
              this.db.setWalAutocheckpoint(priorAutocheckpoint);
            }
          } catch {
            // The connection may already be closing after a failed sync.
          } finally {
            if (options.verbose && tailCheckpoint !== 0) {
              tailMark('cleanupMs');
              console.log('[sync] tail-detail ' + Object.entries(tailTimings)
                .map(([key, value]) => `${key}=${Math.round(value)}ms`).join(' '));
            }
          }
        }
      }
      } finally { if (!heldBy) this.fileLock.release(); }
    }, options.paths)));
    // The extraction result excludes reference resolution, maintenance and
    // lock cleanup. Report elapsed time only after all sync work has finished.
    // Keep the all-zero lock-unavailable sentinel used by the file watcher.
    if (acquiredWriteLock) result.durationMs = Math.round(performance.now() - syncStartedAt);
    return result;
  }

  /**
   * Check if an indexing operation is currently in progress
   */
  isIndexing(): boolean {
    return this.indexMutex.isLocked();
  }

  /** A later watcher event revokes both capabilities, including during a query. */
  getIndexDataReadiness(): IndexDataReadiness | null {
    const state = this.dataReadiness;
    if (!state) return null;
    const current = state.watchRevision === this.sourceChangeRevision();
    // A completed in-memory proof cannot certify a later persisted failure
    // (for example a refresh performed by another process).
    const superseded = state.relationshipsReady && !this.isIndexing() &&
      this.getIndexCompleteness().status === 'incomplete';
    return {
      generation: state.generation,
      symbolsReady: current && !superseded && state.symbolsReady,
      relationshipsReady: current && !superseded && state.relationshipsReady,
    };
  }

  private async trackDataReadiness<T extends { complete?: boolean; success?: boolean; durationMs: number }>(
    work: () => Promise<T>,
    paths?: string[],
  ): Promise<T> {
    const coveredPaths = paths ? new Set(paths.map(p => p.replace(/\\/g, '/'))) : null;
    const uncoveredChanges = coveredPaths && this.getPendingFiles().some(p => !coveredPaths.has(p.path));
    this.dataReadiness = {
      generation: ++this.refreshGeneration,
      watchRevision: uncoveredChanges ? -1 : this.sourceChangeRevision(),
      symbolsReady: false,
      relationshipsReady: false,
    };
    try {
      const result = await work();
      // Lock-unavailable syncs have a zero duration and did not inspect source.
      if (result.success !== false && result.complete !== false && result.durationMs > 0 &&
          this.isCoverageAvailable()) {
        this.publishSymbolsReady(true);
        this.publishRelationshipsReady();
      }
      return result;
    } catch (error) {
      this.dataReadiness.symbolsReady = false;
      this.dataReadiness.relationshipsReady = false;
      throw error;
    }
  }

  private publishSymbolsReady(ready: boolean): void {
    if (!ready || !this.dataReadiness || this.resolver.hasPostExtractErrors()) return;
    if (this.getIndexCompleteness().diagnostics.some(error => !isSynthesisDiagnostic(error))) return;
    this.dataReadiness.symbolsReady = true;
  }

  private publishRelationshipsReady(): void {
    if (this.dataReadiness?.symbolsReady) this.dataReadiness.relationshipsReady = true;
  }

  private sourceChangeRevision(): number {
    return this.watchRevisionBase + (this.watcher?.getChangeRevision() ?? 0);
  }

  // ===========================================================================
  // File Watching
  // ===========================================================================

  /**
   * Start watching for file changes and auto-syncing.
   *
   * Uses native OS file events (FSEvents on macOS, inotify on Linux 19+,
   * ReadDirectoryChangesW on Windows) with debouncing to avoid thrashing.
   *
   * @param options - Watch options (debounce delay, callbacks)
   * @returns true if watching started successfully
   */
  watch(options: WatchOptions = {}): boolean {
    if (this.watcher?.isActive()) return true;

    this.watchRevisionBase += this.watcher?.getChangeRevision() ?? 0;

    this.watcher = new FileWatcher(
      this.projectRoot,
      async (paths?: string[]) => {
        const result = await this.sync({ paths });
        // sync() returns this exact zero-shape iff it failed to acquire the
        // file lock (a real empty sync always has filesChecked > 0 because
        // scanDirectory ran). Surface that to the watcher as a typed error
        // so it keeps pendingFiles + reschedules instead of clearing them
        // (#449).
        if (result.filesChecked === 0 && result.durationMs === 0) {
          throw new LockUnavailableError();
        }
        const filesChanged = result.filesAdded + result.filesModified + result.filesRemoved;
        return { filesChanged, durationMs: result.durationMs };
      },
      options
    );

    return this.watcher.start();
  }

  /**
   * Stop watching for file changes.
   */
  unwatch(): void {
    if (this.watcher) {
      this.watchRevisionBase += this.watcher.getChangeRevision();
      this.watcher.stop();
      this.watcher = null;
    }
  }

  /**
   * Check if the file watcher is active.
   */
  isWatching(): boolean {
    return this.watcher?.isActive() ?? false;
  }

  /**
   * Files seen by the file watcher since the last successful sync —
   * the per-file "stale" signal MCP tools attach to responses so an agent
   * can fall back to {@link Read} for just the affected file without
   * waiting for a debounced sync to complete (issue #403).
   *
   * Returns an empty list when the watcher isn't active, or no events have
   * arrived. Each entry includes `firstSeenMs` and `lastSeenMs` (wall-clock
   * `Date.now()` values) so callers can render "edited Nms ago", plus an
   * `indexing` flag indicating whether the in-flight sync (if any) will
   * absorb that file.
   */
  getPendingFiles(): PendingFile[] {
    return this.watcher?.getPendingFiles() ?? [];
  }

  /**
   * Resolves once the file watcher has installed its watch set. Useful for
   * tests that need a deterministic boundary before asserting on
   * `getPendingFiles()`. Resolves immediately when no watcher is active.
   */
  waitUntilWatcherReady(timeoutMs?: number): Promise<void> {
    return this.watcher ? this.watcher.waitUntilReady(timeoutMs) : Promise.resolve();
  }

  /**
   * Get files that have changed since last index
   */
  getChangedFiles(options: { verifySource?: boolean } = {}): { added: string[]; modified: string[]; removed: string[] } {
    return this.withReadView(view => {
      if (view !== this) return view.getChangedFiles(options);
      return this.orchestrator.getChangedFiles(options);
    });
  }

  /**
   * Most recent index timestamp (ms since epoch) across all tracked files, or
   * null when nothing is indexed yet. Lets library consumers check index
   * freshness without shelling out to `codegraph status --json`. (#329)
   */
  getLastIndexedAt(): number | null {
    return this.withReadView(view => {
      if (view !== this) return view.getLastIndexedAt();
      return this.queries.getLastIndexedAt();
    });
  }

  /**
   * Which engine built the current index: the package version + extraction
   * version stamped at the last full `indexAll`. Either field is null for an
   * index built before stamping existed (treated as stale). See
   * `extraction-version.ts` and `isIndexStale()`.
   */
  getIndexBuildInfo(): { version: string | null; extractionVersion: number | null } {
    return this.withReadView(view => {
      if (view !== this) return view.getIndexBuildInfo();
      const version = this.queries.getMetadata('indexed_with_version');
      const ev = this.queries.getMetadata('indexed_with_extraction_version');
      const parsed = ev != null ? parseInt(ev, 10) : NaN;
      return { version, extractionVersion: Number.isFinite(parsed) ? parsed : null };
    });
  }

  /** Persisted completeness of the current index, including visible reasons. */
  getIndexCompleteness(): {
    status: 'complete' | 'incomplete' | 'unknown';
    diagnostics: ExtractionError[];
    /** Usable historical graph; full synthesis has not been verified by this engine. */
    legacyUnverified?: true;
  } {
    return this.withReadView(view => {
      if (view !== this) return view.getIndexCompleteness();
      const rawStatus = this.queries.getMetadata('index_completeness');
      const status = rawStatus === 'complete' || rawStatus === 'incomplete'
        ? rawStatus
        : 'unknown';
      const diagnostics: ExtractionError[] = [];
      let invalidDiagnostics = false;
      try {
        const parsed: unknown = JSON.parse(this.queries.getMetadata('index_diagnostics') ?? '[]');
        if (!Array.isArray(parsed)) invalidDiagnostics = true;
        else for (const value of parsed) {
          if (value && typeof value === 'object' && typeof value.message === 'string' &&
              (value.severity === 'error' || value.severity === 'warning') &&
              (value.code === undefined || typeof value.code === 'string') &&
              (value.filePath === undefined || typeof value.filePath === 'string')) {
            diagnostics.push(value);
          } else invalidDiagnostics = true;
        }
      } catch { invalidDiagnostics = true; }
      if (invalidDiagnostics) {
        diagnostics.push({
          severity: 'error', code: 'index_diagnostics_invalid',
          message: 'Stored index coverage diagnostics are invalid; run "codegraph index" to verify coverage again.',
        });
      }
      if (status === 'complete' && !invalidDiagnostics && diagnostics.length === 0 &&
          (this.hasLegacySynthesisCompatibility() || this.canAdmitLegacySynthesis()) &&
          !this.hasSynthesisRecoveryEvidence()) {
        return { status: 'unknown', diagnostics, legacyUnverified: true };
      }
      if (status === 'complete' && (
        this.queries.getMetadata(SYNTHESIS_PENDING) !== null ||
        this.queries.getMetadata('index_conformance_pending') !== null ||
        this.queries.getMetadata(SYNTHESIS_COMPLETED_VERSION) !== SYNTHESIS_VERSION
      )) {
        diagnostics.push({
          severity: 'warning', code: 'synthesis_unverified',
          message: 'Dynamic-edge synthesis completion is unverified; run "codegraph sync" to finish and verify graph coverage.',
        });
        return { status: 'incomplete', diagnostics };
      }
      return { status: invalidDiagnostics ? 'incomplete' : status, diagnostics };
    });
  }

  /**
   * True when the on-disk index was built by an engine whose extraction is
   * older than the one now running — i.e. a re-index would add data a migration
   * can't backfill. False when there's no index yet (nothing to refresh) or the
   * stamp is current. This is the signal behind `codegraph status`'s re-index
   * hint and `codegraph upgrade`'s reminder.
   */
  isIndexStale(): boolean {
    return this.withReadView(view => {
      if (view !== this) return view.isIndexStale();
      const { extractionVersion } = this.getIndexBuildInfo();
      // A current stamp certifies freshness without MAX(indexed_at) over every file.
      if (extractionVersion !== null && extractionVersion >= EXTRACTION_VERSION) return false;
      return this.queries.getLastIndexedAt() !== null;
    });
  }

  /**
   * Extract nodes and edges from source code (without storing)
   */
  extractFromSource(filePath: string, source: string): ExtractionResult {
    return extractFromSource(filePath, source);
  }

  // ===========================================================================
  // Reference Resolution
  // ===========================================================================

  /**
   * Resolve unresolved references and create edges
   *
   * This method takes unresolved references from extraction and attempts
   * to resolve them using multiple strategies:
   * - Framework-specific patterns (React, Express, Laravel)
   * - Import-based resolution
   * - Name-based symbol matching
   */
  resolveReferences(onProgress?: (current: number, total: number) => void): ResolutionResult {
    return this.withCurrentWriterSync(active => active.resolver.resolveAndPersist(active.queries.getUnresolvedReferences(), onProgress));
  }

  /**
   * Resolve references in batches to keep memory bounded on large codebases.
   * Processes chunks of unresolved refs, persisting results after each batch.
   */
  async resolveReferencesBatched(
    onProgress?: (current: number, total: number) => void,
    onSynthesisProgress?: (current: number, total: number) => void,
    options: { freshIndex?: boolean; afterWrite?: () => Promise<void> | null } = {},
  ): Promise<ResolutionResult> {
    this.assertWritableFacade();
    return this.indexMutex.withLock(async () => {
      this.fileLock.acquire();
      let active: CodeGraph | undefined;
      try {
        active = this.readOnly || this.currentDatabasePath() !== this.db.getPath() ? this.openCurrentWriter() : this;
        return await active.resolveReferencesBatchedLocked(onProgress, onSynthesisProgress, options);
      } finally { if (active && active !== this) active.close(); this.fileLock.release(); }
    });
  }

  private async resolveReferencesBatchedLocked(
    onProgress?: (current: number, total: number) => void,
    onSynthesisProgress?: (current: number, total: number) => void,
    options: {
      freshIndex?: boolean;
      afterWrite?: () => Promise<void> | null;
      beforePool?: () => void;
      resolutionIndexesDeferred?: boolean;
    } = {},
  ): Promise<ResolutionResult> {
    const deferResolutionIndexes =
      process.env.CODEGRAPH_NO_RESOLVE_INDEX_DEFER !== '1';
    this.queries.recoverDeferredConformanceReferences();
    // Choosing a full pass and deciding whether it must replace stale derived
    // edges are different decisions. Legacy compatibility skips a needless
    // no-op full pass; once recovery enters this method, absent proof still
    // requires replacement (including edges whose third-file evidence vanished).
    const replaySynthesis = !options.freshIndex && (
      this.queries.getMetadata(SYNTHESIS_COMPLETED_VERSION) !== SYNTHESIS_VERSION ||
      this.needsSynthesisRetry()
    );
    this.beginFullSynthesisVerification();
    this.beginSynthesis();
    let result: ResolutionResult;
    try {
      result = await this.resolver.resolveAndPersistBatched(onProgress, undefined, {
        dbPath:
          this.db.getBackend() === 'node-sqlite'
            ? this.db.getPath()
            : undefined,
        bulkEdgeLoad: deferResolutionIndexes
          ? {
              begin: () => this.db.beginBulkResolutionEdgeLoad(),
              end: () => this.db.endBulkResolutionEdgeLoad(),
            }
          : undefined,
        bulkRefLoad: deferResolutionIndexes
          ? {
              begin: () => this.db.beginBulkResolutionRefLoad(),
              end: () => this.db.endBulkResolutionRefLoad(),
            }
          : undefined,
        onSynthesisProgress,
        replaySynthesis,
        afterWrite: options.afterWrite,
        beforePool: options.beforePool,
        resolutionIndexesDeferred: options.resolutionIndexesDeferred,
      });
      this.resolver.resolveChainedCallsViaConformance();
      if (!(result.diagnostics ?? []).some(isSynthesisDiagnostic)) {
        this.queries.clearDeferredConformanceReferences();
      }
      const wait = options.afterWrite?.();
      if (wait) await wait;
    } catch (error) {
      this.finishSynthesis([{
        severity: 'error', code: 'synthesis_failed',
        message: `Reference resolution or dynamic-edge synthesis failed: ` +
          `${error instanceof Error ? error.message : String(error)}. The index is incomplete.`,
      }]);
      throw error;
    }
    this.finishSynthesis(result.diagnostics ?? [], true);
    return result;
  }

  /**
   * References extracted but not yet attempted by a resolution pass. A
   * non-zero value at rest normally means indexing was interrupted; the next
   * sync sweeps these rows in bounded batches.
   */
  getPendingReferenceCount(): number {
    return this.withReadView(view => {
      if (view !== this) return view.getPendingReferenceCount();
      return this.queries.getUnresolvedReferencesCount();
    });
  }

  /**
   * Get detected frameworks in the project
   */
  getDetectedFrameworks(): string[] {
    return this.withReadView(view => {
      if (view !== this) return view.getDetectedFrameworks();
      return this.resolver.getDetectedFrameworks();
    });
  }

  /**
   * Re-initialize the resolver (useful after adding new files)
   */
  reinitializeResolver(): void {
    this.resolver.initialize();
  }

  // ===========================================================================
  // Graph Statistics
  // ===========================================================================

  /**
   * Fast indexed file count for lightweight callers like MCP `tools/list`.
   */
  getFileCount(): number {
    return this.withReadView(view => {
      if (view !== this) return view.getFileCount();
      return this.queries.getFileCount();
    });
  }

  /**
   * Get statistics about the knowledge graph
   */
  getStats(): GraphStats {
    return this.withReadView(view => {
      if (view !== this) return view.getStats();
      const stats = this.queries.getStats();
      stats.dbSizeBytes = this.db.getSize();
      return stats;
    });
  }

  /**
   * Active SQLite backend for this project's connection (`node-sqlite` — Node's
   * built-in real-SQLite module). Surfaced via `codegraph status` and the
   * `codegraph_status` MCP tool alongside the effective journal mode.
   */
  getBackend(): import('./db').SqliteBackend {
    return this.db.getBackend();
  }

  /**
   * The journal mode actually in effect ('wal', 'delete', …). 'wal' means
   * readers never block on a concurrent writer; anything else means they can,
   * which is the precondition for the "database is locked" failures in issue
   * #238. Surfaced via `codegraph status` and the `codegraph_status` MCP tool.
   */
  getJournalMode(): string {
    return this.db.getJournalMode();
  }

  // ===========================================================================
  // Node Operations
  // ===========================================================================

  /**
   * Get a node by ID
   */
  getNode(id: string): Node | null {
    return this.withReadView(view => {
      if (view !== this) return view.getNode(id);
      return this.queries.getNodeById(id);
    });
  }

  /**
   * Get all nodes in a file
   */
  getNodesInFile(filePath: string): Node[] {
    return this.withReadView(view => {
      if (view !== this) return view.getNodesInFile(filePath);
      // Canonicalize so a caller passing a symlink path resolves to the file's
      // canonical (realpath-relative) path as stored in the DB.
      return this.queries.getNodesByFile(canonicalFilePath(this.projectRoot, filePath));
    });
  }

  /**
   * Get all nodes of a specific kind
   */
  getNodesByKind(kind: Node['kind']): Node[] {
    return this.withReadView(view => {
      if (view !== this) return view.getNodesByKind(kind);
      return this.queries.getNodesByKind(kind);
    });
  }

  /**
   * Get ALL nodes with an exact name (direct index lookup, not FTS-ranked/capped).
   * Used to enumerate every overload of a heavily-overloaded name so the specific
   * definition the caller wants is never dropped below a search cut.
   */
  getNodesByName(name: string): Node[] {
    return this.withReadView(view => {
      if (view !== this) return view.getNodesByName(name);
      return this.queries.getNodesByName(name);
    });
  }

  /** File failure recovery is independent of the optional synthesis tail. */
  private refreshSyncFileFailures(result: SyncResult, scopedPaths?: string[]): void {
    const previous = this.getIndexCompleteness();
    const oldFailures = previous.diagnostics.filter(diagnostic => diagnostic.code === 'sync_file_failed');
    const failedPaths = new Set(result.failedFilePaths ?? []);
    for (const diagnostic of result.errors ?? []) {
      if (diagnostic.filePath && (diagnostic.severity === 'error' || isDeclarationMacroRecoverySkipped(diagnostic))) {
        failedPaths.add(diagnostic.filePath);
      }
    }
    if (oldFailures.length === 0 && failedPaths.size === 0) return;

    const changedPaths = new Set(result.changedFilePaths ?? []);
    const scopedSet = scopedPaths?.length ? new Set(scopedPaths) : null;
    const diagnostics = previous.diagnostics.filter(diagnostic => {
      if (diagnostic.code !== 'sync_file_failed' || !diagnostic.filePath) return true;
      if (failedPaths.has(diagnostic.filePath)) return false; // replace with this attempt's reason
      // An omitted path in a scoped sync is not evidence of recovery.
      if (changedPaths.has(diagnostic.filePath)) return false;
      const fullPath = path.isAbsolute(diagnostic.filePath)
        ? diagnostic.filePath : path.join(this.projectRoot, diagnostic.filePath);
      try {
        const st = statSync(fullPath);
        // If a previously failed tracked file was reverted on disk back to its
        // already-indexed contentHash (e.g. `git checkout -- <file>`), it is no
        // longer modified and doesn't enter `changedFilePaths`. Verify the hash
        // directly so the stale `sync_file_failed` & timeout-skip clear cleanly.
        if (st.isFile() && (!scopedSet || scopedSet.has(diagnostic.filePath))) {
          const tracked = this.queries.getFileByPath(diagnostic.filePath);
          if (tracked) {
            const diskHash = createHash('sha256').update(readFileSync(fullPath, 'utf8')).digest('hex');
            if (diskHash === tracked.contentHash) {
              clearTimeoutSkip(this.queries, diagnostic.filePath);
              return false;
            }
          }
        }
        return true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          clearTimeoutSkip(this.queries, diagnostic.filePath);
          return false;
        }
        return true;
      }
    });
    for (const filePath of failedPaths) {
      const reasons = (result.errors ?? []).filter(error => error.filePath === filePath);
      diagnostics.push({
        code: 'sync_file_failed', severity: 'error', filePath,
        message: reasons.map(error => error.message).join('; ') || 'This file could not be synchronized.',
      });
    }
    const storedBaseline = this.queries.getMetadata(SYNC_FAILURE_BASELINE);
    const synthesisBaseline = this.queries.getMetadata(SYNTHESIS_PENDING);
    const baseline = storedBaseline ?? synthesisBaseline ??
      (previous.status === 'incomplete' && previous.diagnostics.length > 0 &&
        previous.diagnostics.every(isSynthesisDiagnostic) ? 'complete'
          : previous.legacyUnverified ? 'complete' : previous.status);
    const hasFailures = diagnostics.some(diagnostic => diagnostic.code === 'sync_file_failed');
    this.queries.applyMetadataChanges({
      [SYNC_FAILURE_BASELINE]: hasFailures ? baseline : null,
      ...(!hasFailures && synthesisBaseline !== null && diagnostics.every(isSynthesisDiagnostic)
        ? { [SYNTHESIS_PENDING]: baseline } : {}),
      index_completeness: diagnostics.length > 0 ? 'incomplete'
        : baseline === 'complete' || baseline === 'incomplete' ? baseline : 'unknown',
      index_diagnostics: JSON.stringify(diagnostics),
    });
  }

  /** Existing pending/failed work is never a legacy compatibility exemption. */
  private hasSynthesisRecoveryEvidence(): boolean {
    return [SYNTHESIS_PENDING, SEMANTIC_REINDEX_PENDING, 'index_conformance_pending', 'language_scope_pending',
      SYNC_FAILURE_BASELINE].some(key => this.queries.getMetadata(key) !== null) ||
      ['sync-retry:pending:', REWIRE_RECOVERY_PREFIX, 'sync-append-delta:pending:', 'resolution-deferred:']
        .some(prefix => this.queries.getMetadataByPrefix(prefix).length > 0) ||
      this.queries.getUnresolvedReferencesCount() > 0;
  }

  private hasLegacySynthesisCompatibility(): boolean {
    return this.hasKnownPreProofBuild() && this.queries.getMetadata(LEGACY_SYNTHESIS_UNVERIFIED) === '1' &&
      this.queries.getMetadata(SYNTHESIS_VERIFICATION_STARTED) === null &&
      this.queries.getMetadata(SYNTHESIS_COMPLETED_VERSION) === null;
  }

  /**
   * Known successful pre-proof builds only. 69643bb/4afa319 used v22;
   * their completion writer matches verified v24. fe0a671 added proof at v35;
   * unknown/new provenance and malformed or missing diagnostics stay strict.
   * These stamps do NOT prove old synthesis correct: callers expose unknown.
   */
  private hasKnownPreProofBuild(): boolean {
    const version = this.queries.getMetadata('indexed_with_extraction_version');
    return this.queries.getMetadata('indexed_with_version') === '1.1.1' &&
      version !== null && /^(22|2[4-9]|3[0-4])$/.test(version);
  }

  private canAdmitLegacySynthesis(): boolean {
    return this.hasKnownPreProofBuild() &&
      this.queries.getMetadata('index_completeness') === 'complete' &&
      this.queries.getMetadata('index_diagnostics')?.trim() === '[]' &&
      this.queries.getMetadata(SYNTHESIS_COMPLETED_VERSION) === null &&
      this.queries.getMetadata(SYNTHESIS_VERIFICATION_STARTED) === null &&
      this.queries.getMetadata(LEGACY_SYNTHESIS_UNVERIFIED) === null &&
      this.queries.getLastIndexedAt() !== null && !this.hasSynthesisRecoveryEvidence();
  }

  private beginFullSynthesisVerification(): void {
    this.queries.applyMetadataChanges({
      [SYNTHESIS_VERIFICATION_STARTED]: '1',
      [LEGACY_SYNTHESIS_UNVERIFIED]: null,
    });
  }

  private isCoverageAvailable(): boolean {
    const coverage = this.getIndexCompleteness();
    return coverage.status === 'complete' || coverage.legacyUnverified === true;
  }

  /** Only indexes with evidence of an unfinished tail pay for a full retry. */
  private needsSynthesisRetry(): boolean {
    return this.queries.getMetadata(SYNTHESIS_PENDING) !== null ||
      this.queries.getMetadata('index_conformance_pending') !== null ||
      this.getIndexCompleteness().diagnostics.some(diagnostic =>
        isSynthesisDiagnostic(diagnostic) && !(diagnostic.code === 'synthesis_unverified' &&
          this.hasLegacySynthesisCompatibility())) ||
      (this.queries.getMetadata(SYNTHESIS_COMPLETED_VERSION) !== SYNTHESIS_VERSION &&
        !this.hasLegacySynthesisCompatibility() && this.queries.getLastIndexedAt() !== null);
  }

  /** Write ahead of either synthesis path, including the worker-backed resolver. */
  private beginSynthesis(): void {
    const previous = this.getIndexCompleteness();
    const diagnostics = previous.diagnostics.filter(diagnostic => !isSynthesisDiagnostic(diagnostic));
    // Preserve unknown/independently incomplete coverage across a tail retry.
    // Legacy synthesis diagnostics are sufficient evidence to recover without
    // a schema migration or blanket rebuild of pre-existing databases.
    const baseline = previous.status === 'incomplete' &&
      previous.diagnostics.some(isSynthesisDiagnostic) && diagnostics.length === 0
      ? 'complete' : previous.legacyUnverified ? 'complete' : previous.status;
    const pending = this.queries.getMetadata(SYNTHESIS_PENDING);
    this.queries.applyMetadataChanges({
      [SYNTHESIS_PENDING]: pending === 'complete' || pending === 'incomplete' || pending === 'unknown'
        ? pending : baseline,
      index_completeness: 'incomplete',
      index_diagnostics: JSON.stringify([...diagnostics, {
        severity: 'error', code: 'synthesis_pending',
        message: 'Reference resolution and dynamic-edge synthesis have not finished; run "codegraph sync" to retry.',
      }]),
    });
  }

  /** Clear only coverage diagnostics whose work this attempt actually retried. */
  private finishSynthesis(current: ExtractionError[], full = false): void {
    const diagnostics = this.getIndexCompleteness().diagnostics
      .filter(diagnostic => !isSynthesisDiagnostic(diagnostic));
    for (const diagnostic of current) {
      if (!diagnostics.some(old => old.code === diagnostic.code &&
          old.filePath === diagnostic.filePath && old.message === diagnostic.message)) {
        diagnostics.push(diagnostic);
      }
    }
    const pending = this.queries.getMetadata(SYNTHESIS_PENDING);
    const baseline = pending === 'complete' || pending === 'incomplete' ? pending : 'unknown';
    this.queries.applyMetadataChanges({
      [SYNTHESIS_PENDING]: current.some(isSynthesisDiagnostic) ? pending : null,
      ...(full && !current.some(isSynthesisDiagnostic)
        ? { [SYNTHESIS_COMPLETED_VERSION]: SYNTHESIS_VERSION } : {}),
      index_completeness: diagnostics.length > 0 ? 'incomplete' : baseline,
      index_diagnostics: JSON.stringify(diagnostics),
    });
  }

  /**
   * Remove persisted declaration-macro degradation diagnostics whose backing
   * file record has now been fully restored or deleted. Other full-index
   * diagnostics are preserved verbatim; a sync must never erase an unrelated
   * synthesis, framework, or whole-file coverage warning.
   */
  private refreshDeclarationMacroRecoveryCompleteness(): void {
    try {
      const completeness = this.getIndexCompleteness();
      if (!completeness.diagnostics.some(isDeclarationMacroRecoverySkipped)) {
        return;
      }

      const diagnostics = completeness.diagnostics.flatMap((diagnostic) => {
        if (!isDeclarationMacroRecoverySkipped(diagnostic)) return [diagnostic];
        if (!diagnostic.filePath) return [diagnostic];

        const currentFile = this.queries.getFileByPath(diagnostic.filePath);
        const currentDiagnostic = currentFile?.errors?.find(
          isDeclarationMacroRecoverySkipped,
        );
        return currentDiagnostic ? [currentDiagnostic] : [];
      });

      if (this.queries.getMetadata(SYNTHESIS_PENDING) && diagnostics.every(isSynthesisDiagnostic)) {
        this.queries.setMetadata(SYNTHESIS_PENDING, 'complete');
      }
      this.queries.setMetadata('index_diagnostics', JSON.stringify(diagnostics));
      this.queries.setMetadata(
        'index_completeness',
        diagnostics.length === 0 ? 'complete' : 'incomplete',
      );
    } catch {
      // Completeness metadata is advisory. The recovered graph and file-level
      // diagnostics remain authoritative if metadata refresh itself fails.
    }
  }

  /**
   * Get every exact candidate for a bare or qualified symbol. Qualification
   * is applied before any result cap, so overloaded tail names cannot hide
   * the requested namespace/module candidate.
   */
  getNodesBySymbolExact(symbol: string): Node[] {
    return this.withReadView(view => {
      if (view !== this) return view.getNodesBySymbolExact(symbol);
      return this.queries.getNodesBySymbolExact(symbol);
    });
  }

  /**
   * Search nodes by text
   */
  searchNodes(query: string, options?: SearchOptions): SearchResult[] {
    return this.withReadView(view => {
      if (view !== this) return view.searchNodes(query, options);
      return this.queries.searchNodes(query, options);
    });
  }

  /**
   * Normalized project-name tokens (go.mod / package.json / repo dir) used to
   * down-weight the non-discriminative project name in search ranking (#720).
   * Exposed so explore can exclude it from the PascalCase type-disambiguation
   * bias, which would otherwise pull overloaded tokens toward whichever stack
   * embeds the project name.
   */
  getProjectNameTokens(): Set<string> {
    return this.withReadView(view => {
      if (view !== this) return view.getProjectNameTokens();
      return this.queries.getProjectNameTokens();
    });
  }

  /**
   * Find the project's "primary route file" — the file with the densest
   * concentration of framework-emitted `route` nodes (≥3 routes, ≥30%
   * of all non-test routes). Used to inline the routing config in
   * `codegraph_explore` responses on small realworld template repos
   * (rails-realworld, laravel-realworld, drupal-admintoolbar, …) where
   * Glob+Read of `routes.rb`/`urls.py`/etc. otherwise beats codegraph.
   */
  getTopRouteFile(): { filePath: string; routeCount: number; totalRoutes: number } | null {
    return this.withReadView(view => {
      if (view !== this) return view.getTopRouteFile();
      return this.queries.getTopRouteFile();
    });
  }

  /**
   * Build a URL → handler routing manifest from the index. Each entry
   * pairs a route node (URL + method) with its handler function/method
   * via the `references` edge that framework resolvers emit. Returns
   * null when fewer than 3 valid (non-test) routes exist.
   */
  getRoutingManifest(limit?: number): {
    entries: Array<{ url: string; handler: string; handlerFile: string; handlerLine: number; handlerKind: string }>;
    topHandlerFile: string | null;
    topHandlerFileCount: number;
    totalRoutes: number;
  } | null {
    return this.withReadView(view => {
      if (view !== this) return view.getRoutingManifest(limit);
      return this.queries.getRoutingManifest(limit);
    });
  }

  // ===========================================================================
  // Edge Operations
  // ===========================================================================

  /**
   * Get outgoing edges from a node
   */
  getCallPathEdges(id: string, direction: 'outgoing' | 'incoming', limit: number): Edge[] {
    return this.withReadView(view => {
      if (view !== this) return view.getCallPathEdges(id, direction, limit);
      return this.queries.getCallPathEdges(id, direction, limit);
    });
  }

  getOutgoingEdges(nodeId: string, kinds?: EdgeKind[]): Edge[] {
    return this.withReadView(view => {
      if (view !== this) return view.getOutgoingEdges(nodeId, kinds);
      return this.queries.getOutgoingEdges(nodeId, kinds);
    });
  }

  /**
   * Get incoming edges to a node
   */
  getIncomingEdges(nodeId: string, kinds?: EdgeKind[]): Edge[] {
    return this.withReadView(view => {
      if (view !== this) return view.getIncomingEdges(nodeId, kinds);
      return this.queries.getIncomingEdges(nodeId, kinds);
    });
  }

  /** Get one stable page of indexed use sites for a resolved definition. */
  getReferenceSites(targetIds: string[], options: ReferenceSiteOptions): ReferenceSitePage {
    return this.withReadView(view => {
      if (view !== this) return view.getReferenceSites(targetIds, options);
      return this.queries.getReferenceSites(targetIds, options);
    });
  }

  /**
   * Get one relationship layer without collapsing parallel source locations.
   * Use this for callers/callees presentation; recursive traversal APIs retain
   * their existing node-oriented deduplication semantics.
   */
  getDirectRelationshipGroups(
    nodeId: string,
    direction: RelationshipDirection,
    kinds?: EdgeKind[],
  ): DirectRelationshipGroup[] {
    return this.withReadView(view => {
      if (view !== this) return view.getDirectRelationshipGroups(nodeId, direction, kinds);
      return this.traverser.getDirectRelationshipGroups(nodeId, direction, kinds);
    });
  }

  // ===========================================================================
  // File Operations
  // ===========================================================================

  /**
   * Get a file record by path
   */
  getFile(filePath: string): FileRecord | null {
    return this.withReadView(view => {
      if (view !== this) return view.getFile(filePath);
      return this.queries.getFileByPath(filePath);
    });
  }

  /**
   * Get all tracked files
   */
  getFiles(): FileRecord[] {
    return this.withReadView(view => {
      if (view !== this) return view.getFiles();
      return this.queries.getAllFiles();
    });
  }

  // ===========================================================================
  // Graph Query Methods
  // ===========================================================================

  /**
   * Get the context for a node (ancestors, children, references)
   *
   * Returns comprehensive context about a node including its containment
   * hierarchy, children, incoming/outgoing references, type information,
   * and relevant imports.
   *
   * @param nodeId - ID of the focal node
   * @returns Context object with all related information
   */
  getContext(nodeId: string): Context {
    return this.withReadView(view => {
      if (view !== this) return view.getContext(nodeId);
      return this.graphManager.getContext(nodeId);
    });
  }

  /**
   * Traverse the graph from a starting node
   *
   * Uses breadth-first search by default. Supports filtering by edge types,
   * node types, and traversal direction.
   *
   * @param startId - Starting node ID
   * @param options - Traversal options
   * @returns Subgraph containing traversed nodes and edges
   */
  traverse(startId: string, options?: TraversalOptions): Subgraph {
    return this.withReadView(view => {
      if (view !== this) return view.traverse(startId, options);
      return this.traverser.traverseBFS(startId, options);
    });
  }

  /**
   * Get the call graph for a function
   *
   * Returns both callers (functions that call this function) and
   * callees (functions called by this function) up to the specified depth.
   *
   * @param nodeId - ID of the function/method node
   * @param depth - Maximum depth in each direction (default: 2)
   * @returns Subgraph containing the call graph
   */
  getCallGraph(nodeId: string, depth: number = 2): Subgraph {
    return this.withReadView(view => {
      if (view !== this) return view.getCallGraph(nodeId, depth);
      return this.traverser.getCallGraph(nodeId, depth);
    });
  }

  /**
   * Get the type hierarchy for a class/interface
   *
   * Returns both ancestors (types this extends/implements) and
   * descendants (types that extend/implement this).
   *
   * @param nodeId - ID of the class/interface node
   * @returns Subgraph containing the type hierarchy
   */
  getTypeHierarchy(nodeId: string): Subgraph {
    return this.withReadView(view => {
      if (view !== this) return view.getTypeHierarchy(nodeId);
      return this.traverser.getTypeHierarchy(nodeId);
    });
  }

  /**
   * Find all usages of a symbol
   *
   * Returns all nodes that reference the specified symbol through
   * any edge type (calls, references, type_of, etc.).
   *
   * @param nodeId - ID of the symbol node
   * @returns Array of nodes and edges that reference this symbol
   */
  findUsages(nodeId: string): Array<{ node: Node; edge: Edge }> {
    return this.withReadView(view => {
      if (view !== this) return view.findUsages(nodeId);
      return this.traverser.findUsages(nodeId);
    });
  }

  /**
   * Get callers of a function/method
   *
   * @param nodeId - ID of the function/method node
   * @param maxDepth - Maximum depth to traverse (default: 1)
   * @returns Array of nodes that call this function
   */
  getCallers(nodeId: string, maxDepth: number = 1): Array<{ node: Node; edge: Edge }> {
    return this.withReadView(view => {
      if (view !== this) return view.getCallers(nodeId, maxDepth);
      return this.traverser.getCallers(nodeId, maxDepth);
    });
  }

  /**
   * Get callees of a function/method
   *
   * @param nodeId - ID of the function/method node
   * @param maxDepth - Maximum depth to traverse (default: 1)
   * @returns Array of nodes called by this function
   */
  getCallees(nodeId: string, maxDepth: number = 1): Array<{ node: Node; edge: Edge }> {
    return this.withReadView(view => {
      if (view !== this) return view.getCallees(nodeId, maxDepth);
      return this.traverser.getCallees(nodeId, maxDepth);
    });
  }

  /**
   * Calculate the impact radius of a node
   *
   * Returns all nodes that could be affected by changes to this node.
   *
   * @param nodeId - ID of the node
   * @param maxDepth - Maximum depth to traverse (default: 3)
   * @returns Subgraph containing potentially impacted nodes
   */
  getImpactRadius(nodeId: string, maxDepth: number = 3): Subgraph {
    return this.withReadView(view => {
      if (view !== this) return view.getImpactRadius(nodeId, maxDepth);
      return this.traverser.getImpactRadius(nodeId, maxDepth);
    });
  }

  /**
   * Find the shortest path between two nodes
   *
   * @param fromId - Starting node ID
   * @param toId - Target node ID
   * @param edgeKinds - Edge types to consider (all if empty)
   * @returns Array of nodes and edges forming the path, or null if no path exists
   */
  findPath(
    fromId: string,
    toId: string,
    edgeKinds?: Edge['kind'][]
  ): Array<{ node: Node; edge: Edge | null }> | null {
    return this.withReadView(view => {
      if (view !== this) return view.findPath(fromId, toId, edgeKinds);
      return this.traverser.findPath(fromId, toId, edgeKinds);
    });
  }

  /**
   * Get ancestors of a node in the containment hierarchy
   *
   * @param nodeId - ID of the node
   * @returns Array of ancestor nodes from immediate parent to root
   */
  getAncestors(nodeId: string): Node[] {
    return this.withReadView(view => {
      if (view !== this) return view.getAncestors(nodeId);
      return this.traverser.getAncestors(nodeId);
    });
  }

  /**
   * Get immediate children of a node
   *
   * @param nodeId - ID of the node
   * @returns Array of child nodes
   */
  getChildren(nodeId: string): Node[] {
    return this.withReadView(view => {
      if (view !== this) return view.getChildren(nodeId);
      return this.traverser.getChildren(nodeId);
    });
  }

  /**
   * Get dependencies of a file
   *
   * @param filePath - Path to the file
   * @returns Array of file paths this file depends on
   */
  getFileDependencies(filePath: string): string[] {
    return this.withReadView(view => {
      if (view !== this) return view.getFileDependencies(filePath);
      return this.graphManager.getFileDependencies(filePath);
    });
  }

  /**
   * Get dependents of a file
   *
   * @param filePath - Path to the file
   * @returns Array of file paths that depend on this file
   */
  getFileDependents(filePath: string): string[] {
    return this.withReadView(view => {
      if (view !== this) return view.getFileDependents(filePath);
      // Canonicalize so a caller passing a symlink path resolves to the canonical
      // path the dependency graph is keyed on.
      return this.graphManager.getFileDependents(canonicalFilePath(this.projectRoot, filePath));
    });
  }

  /**
   * Find circular dependencies in the codebase
   *
   * @returns Array of cycles, each cycle is an array of file paths
   */
  findCircularDependencies(): string[][] {
    return this.withReadView(view => {
      if (view !== this) return view.findCircularDependencies();
      return this.graphManager.findCircularDependencies();
    });
  }

  /**
   * Find dead code (unreferenced symbols)
   *
   * @param kinds - Node kinds to check (default: functions, methods, classes)
   * @returns Array of unreferenced nodes
   */
  findDeadCode(kinds?: Node['kind'][]): Node[] {
    return this.withReadView(view => {
      if (view !== this) return view.findDeadCode(kinds);
      return this.graphManager.findDeadCode(kinds);
    });
  }

  /**
   * Get complexity metrics for a node
   *
   * @param nodeId - ID of the node
   * @returns Object containing various complexity metrics
   */
  getNodeMetrics(nodeId: string): {
    incomingEdgeCount: number;
    outgoingEdgeCount: number;
    callCount: number;
    callerCount: number;
    childCount: number;
    depth: number;
  } {
    return this.withReadView(view => {
      if (view !== this) return view.getNodeMetrics(nodeId);
      return this.graphManager.getNodeMetrics(nodeId);
    });
  }

  // ===========================================================================
  // Context Building
  // ===========================================================================

  /**
   * Get the source code for a node
   *
   * Reads the file and extracts the code between startLine and endLine.
   *
   * @param nodeId - ID of the node
   * @returns Code string or null if not found
   */
  async getCode(nodeId: string): Promise<string | null> {
    return this.withReadView(view => {
      if (view !== this) return view.getCode(nodeId);
      return this.contextBuilder.getCode(nodeId);
    });
  }

  /**
   * Find relevant subgraph for a query
   *
   * Combines semantic search with graph traversal to find the most
   * relevant nodes and their relationships for a given query.
   *
   * @param query - Natural language query describing the task
   * @param options - Search and traversal options
   * @returns Subgraph of relevant nodes and edges
   */
  async findRelevantContext(
    query: string,
    options?: FindRelevantContextOptions
  ): Promise<Subgraph> {
    return this.withReadView(view => {
      if (view !== this) return view.findRelevantContext(query, options);
      return this.contextBuilder.findRelevantContext(query, options);
    });
  }

  /**
   * Build context for a task
   *
   * Creates comprehensive context by:
   * 1. Running FTS search to find entry points
   * 2. Expanding the graph around entry points
   * 3. Extracting code blocks for key nodes
   * 4. Formatting output for Claude
   *
   * @param input - Task description (string or {title, description})
   * @param options - Build options (maxNodes, includeCode, format, etc.)
   * @returns TaskContext object or formatted string (markdown/JSON)
   */
  async buildContext(
    input: TaskInput,
    options?: BuildContextOptions
  ): Promise<TaskContext | string> {
    return this.withReadView(view => {
      if (view !== this) return view.buildContext(input, options);
      return this.contextBuilder.buildContext(input, options);
    });
  }

  // ===========================================================================
  // Database Management
  // ===========================================================================

  /**
   * Optimize the database (vacuum and analyze)
   */
  optimize(): void {
    this.withCurrentWriterSync(active => active.db.optimize());
  }

  /**
   * Clear all data from the graph
   */
  clear(): void {
    this.withCurrentWriterSync(active => active.queries.clear());
  }

  /**
   * Alias for close() for backwards compatibility.
   * @deprecated Use close() instead
   */
  destroy(): void {
    this.close();
  }

  /**
   * Close the database and permanently remove the project's index data.
   */
  uninitialize(): void {
    this.assertWritableFacade();
    if (this.indexMutex.isLocked()) throw new Error('Cannot remove an index while a writer is active');
    const directoryName = path.basename(this.dataDir);
    this.close();
    removeDirectory(this.projectRoot, directoryName);
  }
}

// Default export
export default CodeGraph;
