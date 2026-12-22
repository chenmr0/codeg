/**
 * Extraction Orchestrator
 *
 * Coordinates file scanning, parsing, and database storage.
 */

import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import * as crypto from 'crypto';
import * as os from 'os';
import { getHeapStatistics } from 'node:v8';
import { execFileSync, spawnSync, type ExecFileSyncOptionsWithStringEncoding } from 'child_process';
import {
  Language,
  FileRecord,
  ExtractionResult,
  ExtractionTimings,
  ExtractionError,
  SavedCrossFileEdge,
  UnresolvedReference,
  EdgeKind,
} from '../types';
import { QueryBuilder, type RemovalCost, type UnchangedFileStatUpdate } from '../db/queries';
import { extractFromSource } from './tree-sitter';
import { detectLanguage, isSourceFile, isLanguageSupported, isGrammarLoaded, isFileLevelOnlyLanguage, initGrammars, loadGrammarsForLanguages, readGrammarWasmBytes, EXTENSION_MAP } from './grammars';
import { isLanguageEnabled, languageScopeWorkerEnv, withLanguageScope } from './language-scope';
import { CAC_CONFIG_DIR, codeGraphDirName, isCodeGraphDataDir } from '../directory';
import { logDebug, logWarn } from '../errors';
import { validatePathWithinRoot, normalizePath, canonicalFilePath, clearCanonicalCache } from '../utils';
import ignore, { Ignore } from 'ignore';
import { detectFrameworks } from '../resolution/frameworks';
import type { ResolutionContext } from '../resolution/types';
import { ParseWorkerPool, computeParseTimeoutBudget, resolveParsePoolSize, resolveParseTimeoutMs } from './parse-pool';
import { orderedParallelMap, type WeightedInput, type OrderedPipelineMetrics } from './ordered-pipeline';
import { estimateExtractionBytes, resolveParseBufferBudget } from './extraction-size';
import { memoryBudgetBytes } from '../resolution/memory-budget';
import type { CppMacroDefinition } from './declaration-macros';
import { buildMacroContext, formatMacroScanMetrics, isMacroSource, type MacroContribution, type ParserMacroContext } from './macro-scan';
import { isMacroCacheEnabled, saveMacroCache, tryLoadIncrementalMacroCache, updateMacroCacheForRemovals, updateMacroCacheSignature } from './macro-cache';
import { isRetryableParseWorkerError } from './wasm-errors';
import { detectGeneratedFile } from '../upstream-explore/extraction/generated-detection';
import {
  StoreWriter,
  type StoreBundle,
  type StoreReplacement,
  type StoreReplacementResult,
  type ReplaceFileStore,
  finalizeStoreBundle,
} from './store-writer';
import {
  hasDeclarationMacroRecoverySkipped,
  replaceWithDeclarationMacroRecoverySkipped,
} from './diagnostics';
import {
  filterPersistedExtractionEdges,
  filterPersistedExtractionNodes,
  isSymbolKindEnabled,
} from './symbol-scope';
import { ReconcileDiagnostics, type ScanDiagnostics } from './sync-diagnostics';
import { StoreDiagnostics, measureStore } from './store-diagnostics';
import { filterGitPaths } from './git-paths';
import { isWithinExistingDirectory } from '../path-identity';
import { isGitJunctionCycleWarning, separateGitDirectoryLinks } from './git-linked-roots';
import { ScanCoverageError } from './scan-coverage';
import { rewireRecoveryMetadata, type SyncRetryState } from './sync-retry-state';
import { AppendDeltaState } from './append-delta';
import { EXTRACTION_VERSION } from './extraction-version';
import { REMOVAL_BATCH_LIMITS, addRemovalCost, canBatchRemovals, fitsRemovalBatch,
  removalWalThreshold, type RemovalBatchOptions } from './removal-batch';
import { collectHybridFiles, HybridScanFallback, planSupplementRoots } from './hybrid-scan';
import { RUST_SCAN_PROTOCOL, RustScanFallback, formatScanFallback, safeScanReason, runRustScan, rustScanMode, automaticRustScanStatus, verifyRustSnapshot, type RustScanCapture } from './rust-scan';
import {
  clearTimeoutSkip,
  isParseTimeoutMessage,
  loadTimeoutSkipMap,
  matchesTimeoutSkip,
  recordTimeoutSkip,
  recordTimeoutSkipFromDisk,
  type TimeoutSkipRecord,
} from './timeout-skip';
import {
  captureGitSyncEpoch,
  isGitFastSyncEnabled,
  planGitSyncWithEpoch,
  saveGitSyncEpoch,
  type GitSyncEpoch,
} from './git-fast-sync';

/**
 * Number of files to read in parallel during indexing.
 * File reads are I/O-bound; batching overlaps I/O wait with CPU parse work.
 */
const FILE_IO_BATCH_SIZE = 10;

/**
 * Number of filesystem reconciliation checks between cooperative event-loop
 * yields during sync. Large repositories otherwise run two uninterrupted O(N)
 * loops of synchronous exists/stat calls, which can starve MCP requests and
 * the daemon liveness heartbeat even though the sync itself is healthy.
 */
const SYNC_RECONCILE_YIELD_INTERVAL = 1000;
const SYNC_STAT_REFRESH_BATCH_SIZE = 500;

// Keep the retention fast path and the fallback rewire's identity contract
// identical. Non-callable signatures may contain mutable initializers.
function targetIdentity(kind: string, name: string, qualifiedName: string,
  signature: string | null | undefined, declaration: boolean | undefined): string {
  return JSON.stringify([kind, name, qualifiedName,
    kind === 'function' || kind === 'method' ? signature ?? null : null,
    Boolean(declaration)]);
}

const EXTRACTION_TIMING_KEYS: ReadonlyArray<keyof ExtractionTimings> = [
  'primaryParseMs',
  'primaryExtractionMs',
  'declarationMacroExpansionMs',
  'declarationMacroRecoverySourceMs',
  'declarationMacroAuxParseMs',
  'declarationMacroMergeMs',
];

function accumulateExtractionTimings(
  totals: ExtractionTimings,
  timings: ExtractionTimings | undefined,
): void {
  if (!timings) return;
  for (const key of EXTRACTION_TIMING_KEYS) {
    const value = timings[key];
    if (value !== undefined) totals[key] = (totals[key] ?? 0) + value;
  }
}

function formatExtractionTimings(timings: ExtractionTimings): string {
  return EXTRACTION_TIMING_KEYS
    .filter((key) => timings[key] !== undefined)
    .map((key) => `${key}=${Math.round(timings[key] ?? 0)}ms`)
    .join(' ');
}

// PARSER_RESET_INTERVAL moved to parse-worker.ts (runs in worker thread)

/**
 * Maximum time (ms) to wait for a single file to parse in the worker thread.
 * If tree-sitter hangs or WASM runs out of memory, this prevents the entire
 * indexing run from freezing. The worker is restarted after a timeout.
 *
 * Slow storage (HDD, network folders) can need a larger budget; override with
 * the `CODEGRAPH_PARSE_TIMEOUT_MS` env var (non-numeric / non-positive falls
 * back to the default 10s).
 */
const PARSE_TIMEOUT_MS = resolveParseTimeoutMs(process.env.CODEGRAPH_PARSE_TIMEOUT_MS);

/**
 * Number of files to parse before recycling the worker thread.
 * WASM linear memory can grow but NEVER shrink (WebAssembly spec limitation).
 * The only way to reclaim tree-sitter's WASM heap is to destroy the entire
 * V8 isolate by terminating the worker thread and spawning a fresh one.
 * This interval balances memory usage against the cost of reloading grammars.
 */
const WORKER_RECYCLE_INTERVAL = 2_000;

/**
 * Progress callback for indexing operations
 */
export interface IndexProgress {
  phase: 'scanning' | 'removing' | 'parsing' | 'storing' | 'resolving' | 'synthesizing';
  current: number;
  total: number;
  currentFile?: string;
  /** Removal totals are unknown (total=0) for deletions found during stat/read. */
  status?: 'running' | 'complete' | 'failed';
}

interface FullIndexOptions {
  force?: boolean;
  reconcile?: boolean;
  /** A private rebuild will reconcile inventory changes after publication. */
  rebuild?: {
    onInventory: (paths: readonly string[]) => void;
    onMacroContext: (context: ParserMacroContext) => void;
    onFrameworks: (names: string[]) => void;
  };
}

interface PreparedExtraction {
  inventory?: SyncInventory;
  tracked?: FileRecord[];
  macros?: ParserMacroContext;
  frameworks?: string[];
  /** Force a full reconciliation scan (e.g. configChanged/scopeChanged) instead of re-entering git-fast. */
  disallowGitFast?: boolean;
}

/** Result of an indexing operation. */
export interface IndexResult {
  /** True when a valid, queryable index was produced, even if coverage is incomplete. */
  success: boolean;
  /** False when any file or recoverable post-processing phase was skipped/failed. */
  complete?: boolean;
  filesIndexed: number;
  filesSkipped: number;
  filesErrored: number;
  nodesCreated: number;
  edgesCreated: number;
  errors: ExtractionError[];
  durationMs: number;
}

/** Result of a main-process single-file index attempt. */
export interface SingleFileIndexResult extends ExtractionResult {
  /** True only when this attempt actually replaced the file's stored graph. */
  stored: boolean;
}

/**
 * Result of a sync operation
 */
export interface SyncResult {
  /** Optional automatic strategy report; omitted by low-level extraction-only callers. */
  adaptive?: {
    strategy: 'incremental' | 'rebuild'; reason: string; generation?: string;
    planningMs?: number; buildMs?: number; validationAndPublishMs?: number; pauseMs?: number;
  };
  /** False when file extraction or a recoverable post-processing phase is incomplete. */
  complete?: boolean;
  /** Persisted coverage was verified complete by this sync. Older indexes can lack this proof. */
  coverageVerified?: true;
  filesChecked: number;
  filesAdded: number;
  filesModified: number;
  filesRemoved: number;
  /** Number of changed files that were left on their previous index state. */
  filesErrored?: number;
  nodesUpdated: number;
  durationMs: number;
  /** File and post-processing diagnostics collected while usable sync work continued. */
  errors?: ExtractionError[];
  /** Files left stale by this attempt. Callers may surface or explicitly retry them. */
  failedFilePaths?: string[];
  /** Added/modified files successfully stored and safe for downstream resolution. */
  changedFilePaths?: string[];
  /** Files whose incoming cross-file edges couldn't be fully rewired —
   *  they need co-importer re-indexing as a fallback.  undefined means
   *  edge re-wiring ran and all edges were restored; an empty array
   *  means no rewiring was needed (0 incoming edges). */
  failedRewireSourceFiles?: string[];
  /** Unchanged caller files whose dropped cross-file edges became pending refs. */
  resurrectedReferenceSourceFiles?: string[];
  /** @internal Pre-scan Git epoch snapshot to persist once sync succeeds cleanly. */
  nextGitEpoch?: GitSyncEpoch;
  /** @internal Distinct vocabulary-eligible symbol names collected before small file deletions. */
  removedSymbolNames?: string[];
  /** @internal True when file deletions exceeded the incremental vocab pruning cap. */
  removedSymbolNamesTruncated?: boolean;
}

/**
 * Calculate SHA256 hash of file contents
 */
export function hashContent(content: string): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

/**
 * Classify an incoming cross-file edge whose target node could not be rewired:
 * - `'resurrect'`: resolver-stamped static edge (`metadata.refName`) → queue as a
 *   pending `unresolved_refs` row so scoped reference resolution re-binds it.
 * - `'synthesized'`: heuristic/synthesized edge (`metadata.synthesizedBy`, e.g.
 *   `cpp-decl-def`, `cpp-override`, `c-decl-def`, `fn-pointer-dispatch`) → drop
 *   without forcing a full single-threaded source re-parse in `coImporterMs`,
 *   since re-extracting the caller cannot recreate synthesized edges and
 *   incremental C/C++ synthesis rebuilds affected decl-def/override links.
 * - `'fallback'`: legacy unstamped static edge → queue the caller file for
 *   source re-extraction (`failedSourceFiles` / `rewireRecoveryMetadata`).
 */
function classifyUnmatchedCrossFileEdge(
  edge: SavedCrossFileEdge
):
  | { action: 'resurrect'; reference: UnresolvedReference }
  | { action: 'synthesized' }
  | { action: 'fallback' } {
  let metadata: Record<string, unknown> | undefined;
  if (edge.metadata) {
    try {
      const parsed = JSON.parse(edge.metadata) as unknown;
      if (parsed && typeof parsed === 'object') {
        metadata = parsed as Record<string, unknown>;
      }
    } catch {
      return { action: 'fallback' };
    }
  }

  const referenceName = metadata?.refName;
  if (typeof referenceName === 'string' && referenceName.length > 0) {
    const referenceKind =
      typeof metadata?.refKind === 'string'
        ? (metadata.refKind as EdgeKind)
        : (edge.edgeKind as EdgeKind);
    return {
      action: 'resurrect',
      reference: {
        fromNodeId: edge.sourceId,
        referenceName,
        referenceKind,
        line: edge.line ?? 0,
        column: edge.col ?? 0,
        filePath: edge.sourceFilePath,
        language: edge.sourceLanguage,
      },
    };
  }

  const synthesizedBy = metadata?.synthesizedBy;
  if (typeof synthesizedBy === 'string' && synthesizedBy.length > 0) {
    return { action: 'synthesized' };
  }

  return { action: 'fallback' };
}

/**
 * Files above this size (bytes) log a warning. The preemptive size-based skip
 * was removed — large files are now parsed and only skipped if they actually
 * time out or OOM in the worker. This threshold is diagnostic only.
 */
const FILE_SIZE_WARN_THRESHOLD = 5 * 1024 * 1024;

/**
 * Directory names that are dependency, build, cache, or tooling output across the
 * languages/frameworks CodeGraph supports — curated from the canonical
 * github/gitignore templates. Excluded by default so the graph reflects your code,
 * not third-party noise, without requiring a `.gitignore` (issue #407). The
 * exclusion applies uniformly (git or not, tracked or not); the only opt-in is an
 * explicit `.gitignore` negation (e.g. `!vendor/`). First-party-prone or generic
 * names (`packages`, `lib`, `app`, `bin`, `src`, `deps`, `env`, `tmp`, `storage`,
 * `Library`) are deliberately NOT listed, to avoid ever hiding real source.
 *
 * Only dirs that actually contain *indexable source* (or are enormous) earn a slot
 * — IDE/state dirs like `.idea`/`.vs` are omitted because CodeGraph indexes only
 * recognized source extensions, so they produce no symbols regardless.
 */
const DEFAULT_IGNORE_DIRS: ReadonlySet<string> = new Set([
  // JS / TS — dependency directories
  'node_modules', 'bower_components', 'jspm_packages', 'web_modules',
  '.yarn', '.pnpm-store',
  // JS / TS — framework & bundler build / cache / deploy output
  '.next', '.nuxt', '.svelte-kit', '.turbo', '.vite', '.parcel-cache', '.angular',
  '.docusaurus', 'storybook-static', '.vinxi', '.nitro', 'out-tsc',
  '.vercel', '.netlify', '.wrangler',
  // Build output (common across ecosystems)
  'dist', 'build', 'out', '.output',
  // Test / coverage
  'coverage', '.nyc_output',
  // Python
  '__pycache__', '__pypackages__', '.venv', 'venv', '.pixi', '.pdm-build',
  '.mypy_cache', '.pytest_cache', '.ruff_cache', '.tox', '.nox', '.hypothesis',
  '.ipynb_checkpoints', '.eggs',
  // Rust / JVM (Maven, Gradle, Scala)
  '.gradle',
  // Vendored deps (Go, PHP/Composer, Ruby/Bundler)
  'vendor',
  // Swift / iOS
  '.build', 'Pods', 'Carthage', 'DerivedData', '.swiftpm',
  // Dart / Flutter
  '.dart_tool', '.pub-cache',
  // Native (Android NDK, C/C++ deps)
  '.cxx', '.externalNativeBuild', 'vcpkg_installed',
  // Scala tooling
  '.bloop', '.metals',
  // Lua / Luau (LuaRocks)
  'lua_modules', '.luarocks',
  // Delphi / RAD Studio IDE backups (duplicate .pas source — would double-count)
  '__history', '__recovery',
  // Generic cache
  '.cache',
]);

/** Gitignore-style patterns for the `ignore` matcher: the dirs above plus a few globs. */
const DEFAULT_IGNORE_PATTERNS: string[] = [
  ...Array.from(DEFAULT_IGNORE_DIRS, (d) => `${d}/`),
  '*.egg-info/',     // Python packaging metadata
  'cmake-build-*/',  // CLion / CMake build trees
  'bazel-*/',        // Bazel output symlink trees
];

/** True if `buf` decodes as strict UTF-8 (no invalid byte sequences). */
function isValidUtf8(buf: Buffer): boolean {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return true;
  } catch {
    return false;
  }
}

/**
 * Read a `.gitignore` and return patterns safe to hand to the `ignore` matcher —
 * never throwing, even when the file isn't real gitignore text. Two failure
 * modes, both seen in the wild (issue #682):
 *
 *  - The file isn't valid UTF-8 — e.g. transparently encrypted in place by
 *    corporate DLP / endpoint-security software, leaving a UTF-16 header plus
 *    ciphertext. None of it is meaningful patterns, so the whole file is skipped.
 *  - The file is text but a single line can't be compiled to a regex by the
 *    `ignore` library — `\\[` and friends throw "Unterminated character class".
 *    Crucially the throw is LAZY (at match time, not `.add()`), so it would
 *    otherwise escape mid-scan. That one pattern is dropped; the rest are kept.
 *
 * Either way a warning that NAMES the file is logged (the reporter couldn't tell
 * which `.gitignore` was at fault) and indexing continues instead of aborting.
 * Returns '' when there's nothing usable.
 */
function readGitignorePatterns(giPath: string, explicitGitConfig = false): string {
  let buf: Buffer;
  try {
    const stat = fs.lstatSync(giPath, { throwIfNoEntry: false });
    // Git itself does not follow symbolic links when reading ignore files.
    if (!stat) return '';
    if (stat.isSymbolicLink()) {
      // Git's explicit global excludes path is a user configuration input, not
      // a source-tree .gitignore. Preserve Git's own symlink behavior there.
      if (!explicitGitConfig || !fs.statSync(giPath).isFile()) return '';
    } else if (!stat.isFile()) return '';
    buf = fs.readFileSync(giPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return '';
    throw new ScanCoverageError(giPath, error);
  }
  // A NUL byte never appears in real gitignore text, and a fatal UTF-8 decode
  // catches the rest. Such a file isn't ignore patterns at all.
  if (buf.includes(0) || !isValidUtf8(buf)) {
    logWarn(
      'Ignoring a .gitignore that is not valid UTF-8 text — it may have been encrypted ' +
        'in place by endpoint-security software. Indexing continues without it.',
      { file: giPath },
    );
    return '';
  }
  const content = buf.toString('utf-8');
  // Fast path: one `.ignores()` call forces the library to compile EVERY rule,
  // so if it doesn't throw, the whole file is safe to use verbatim.
  try {
    ignore().add(content).ignores('.codegraph-probe');
    return content;
  } catch {
    // Fall through: a line is uncompilable — keep the good ones, drop the bad.
  }
  const kept: string[] = [];
  let dropped = 0;
  for (const line of content.split(/\r?\n/)) {
    try {
      ignore().add(line).ignores('.codegraph-probe');
      kept.push(line);
    } catch {
      dropped++;
    }
  }
  if (dropped > 0) {
    logWarn(
      `Skipped ${dropped} unparseable pattern(s) in a .gitignore; the rest are applied.`,
      { file: giPath },
    );
  }
  return kept.join('\n');
}

/**
 * Expand CodeGraph's whitelist dialect for `.codegraphignore`.
 *
 * Git's ignore spec deliberately forbids a negation from re-including anything
 * below an excluded parent ("It is not possible to re-include a file if a
 * parent directory of that file is excluded"), and the `ignore` matcher
 * enforces that faithfully — so a gitignore-style `/*` + `!/hert_bbu/bbu/api/`
 * (index ONLY that nested subtree) excludes everything, api included, because
 * `/*` already excluded `hert_bbu/`. Users keep reaching for that natural
 * spelling, so `.codegraphignore` — which only CodeGraph ever reads, so no
 * other tool's behavior is affected — relaxes it:
 *
 * Every negation that is ROOT-ANCHORED (`/`-prefixed) and contains no glob
 * metacharacters (`*?[]\!`) is auto-expanded into the equivalent explicit
 * per-level rules the spec allows. `!/a/b/c/` becomes
 * `!/a/`, `/a/*`, `!/a/b/`, `/a/b/*`, `!/a/b/c/` — byte-identical to what a
 * user hand-writing the spec-compliant form would put. Targets merge into a
 * prefix tree so sibling negations sharing a prefix (`!/a/b/`, `!/a/c/`)
 * get ONE `/*`-level exclusion before both re-includes, instead of one
 * expansion clobbering the other. Non-anchored negations (`!dist/`) and glob
 * negations (any `*`, `?`, or bracket class in the path) keep plain git
 * semantics untouched.
 *
 * Cost: a handful of extra rules added once at matcher build (µs); the
 * matcher runs identically in both enumeration paths (git fast path and
 * filesystem walk both call buildDefaultIgnore), so behavior stays uniform.
 * Zero extra rules when no negations are present.
 *
 * @param patterns Raw `.codegraphignore` text (as returned by
 *   {@link readGitignorePatterns} — comments/blank lines are fine).
 * @returns Lines to append AFTER the original patterns (later rules win in
 *   gitignore semantics, which is exactly what makes the expansion override
 *   the `/*` above it). Empty when there is nothing to expand.
 */
export function expandAnchoredNegations(
  patterns: string,
  baseMatcher?: Pick<Ignore, 'ignores'>,
): string[] {
  interface PrefixNode {
    children: Map<string, PrefixNode>;
    terminal: boolean;
    // Target was written WITHOUT a trailing slash (`!/a/b/c`) — the rule as
    // written must also be appended verbatim so a bare FILE named `c` is
    // re-included, not just a directory (the per-level `!/<path>/` lines all
    // end in `/` and never match a file path).
    bare: boolean;
  }

  // Collect the segment chains of every expandable negation.
  const targets: Array<{ segments: string[]; isDir: boolean }> = [];
  for (const rawLine of patterns.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('!') || line.length < 2) continue;
    const target = line.slice(1);
    // Only root-anchored, glob-free negations can be expanded into concrete
    // path levels. Everything else keeps stock git semantics.
    if (!target.startsWith('/')) continue;
    if (/[*?[\\!]/.test(target)) continue;
    const segments = target.split('/').filter(Boolean);
    if (segments.length === 0) continue;
    targets.push({ segments, isDir: !target.endsWith('/') ? false : true });
  }
  if (targets.length === 0) return [];

  // Merge into a prefix tree so shared levels are emitted once and one
  // sibling's `/<level>/*` can't clobber another sibling's re-include.
  const root: PrefixNode = { children: new Map(), terminal: false, bare: false };
  for (const { segments, isDir } of targets) {
    let node = root;
    for (const seg of segments) {
      let child = node.children.get(seg);
      if (!child) {
        child = { children: new Map(), terminal: false, bare: false };
        node.children.set(seg, child);
      }
      node = child;
    }
    node.terminal = true;
    if (!isDir) node.bare = true;
  }

  // Emit per-level: re-include an EXCLUDED directory itself, then — only for
  // INTERMEDIATE levels that were actually excluded (by `baseMatcher` or an
  // ancestor `/<parent>/*` we emitted) — exclude its siblings so the chain
  // keeps descending without re-including the whole parent subtree or wiping
  // out siblings under a non-excluded parent (e.g. `!/src/sub/file.cpp`
  // without `/*` must never inject `/src/*`). When `baseMatcher` is omitted,
  // every level is treated as excluded to preserve standalone whitelist calls.
  const out: string[] = [];
  const dfs = (node: PrefixNode, prefix: string[], ancestorExcluded: boolean): void => {
    for (const [seg, child] of node.children) {
      const rel = [...prefix, seg].join('/');
      if (child.terminal) {
        out.push(`!/${rel}/`);
        if (child.bare) out.push(`!/${rel}`); // also match a bare FILE at this level
        continue;
      }
      const excludedHere = ancestorExcluded || !baseMatcher || baseMatcher.ignores(`${rel}/`);
      if (excludedHere) {
        out.push(`!/${rel}/`);
        out.push(`/${rel}/*`);
      }
      dfs(child, [...prefix, seg], excludedHere);
    }
  };
  dfs(root, [], false);
  return out;
}

/**
 * An `ignore` matcher seeded with the built-in defaults, merged with the project's
 * root .gitignore so a negation there (e.g. `!vendor/`) overrides a default, then
 * merged with `.git/info/exclude` (the repo-local uncommitted exclude file), and
 * finally merged with `.codegraphignore` (if present) as the top layer — the user's
 * explicit extra excludes or overrides scoped to CodeGraph. Shared by both
 * enumeration paths so behavior is identical with or without git — and so the
 * defaults apply to tracked files too (committing a dependency dir doesn't make it
 * project code).
 */
export function buildDefaultIgnore(rootDir: string, diagnostics?: ScanDiagnostics,
  groups: string[] = rootIgnoreGroups(rootDir)): Ignore {
  const started = diagnostics ? performance.now() : 0;
  try {
    const ig = ignore();
    for (const group of groups) ig.add(group);
    return ig;
  } finally {
    if (diagnostics) diagnostics.ignoreBuildMs += performance.now() - started;
  }
}

export const CODEGRAPH_IGNORE_FILE = '.codegraphignore';

function lstatIgnoreEntry(filePath: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(filePath, { throwIfNoEntry: false });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw new ScanCoverageError(filePath, error);
  }
}

/**
 * Resolve the active `.codegraphignore` path for a project.
 * Priority: `<root>/.codegraphignore` first; if absent, falls back to
 * `<root>/.cac/.codegraphignore`. An existing primary root entry (even if
 * unreadable, invalid, or a symlink) does not fall back to `.cac/`.
 */
export function resolveCodegraphIgnorePath(rootDir: string): string | null {
  const rootIgnore = path.join(rootDir, CODEGRAPH_IGNORE_FILE);
  if (lstatIgnoreEntry(rootIgnore)) return rootIgnore;

  const cacRelative = `${CAC_CONFIG_DIR}/${CODEGRAPH_IGNORE_FILE}`;
  const cacIgnore = path.join(rootDir, CAC_CONFIG_DIR, CODEGRAPH_IGNORE_FILE);
  const cacStat = lstatIgnoreEntry(cacIgnore);
  if (!cacStat) return null;
  if (cacStat.isSymbolicLink()) return cacIgnore;
  try {
    if (!validatePathWithinRoot(rootDir, cacRelative, true)) return null;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw new ScanCoverageError(cacIgnore, error);
  }
  return cacIgnore;
}

/** Shared, ordered policy input for JS and validated native matching. */
function rootIgnoreGroups(rootDir: string): string[] {
  const groups = [DEFAULT_IGNORE_PATTERNS.join('\n')];
  const rootGitignore = path.join(rootDir, '.gitignore');
  if (fs.existsSync(rootGitignore)) groups.push(readGitignorePatterns(rootGitignore));
  const gitExclude = path.join(rootDir, '.git', 'info', 'exclude');
  if (fs.existsSync(gitExclude)) groups.push(readGitignorePatterns(gitExclude));
  const cgIgnore = resolveCodegraphIgnorePath(rootDir);
  if (cgIgnore) {
    const cgPatterns = readGitignorePatterns(cgIgnore);
    groups.push(cgPatterns);
    // Preserve CodeGraph's expanded whitelist dialect and its precedence, while
    // guarding against emitting `/<dir>/*` for ancestors that were never excluded.
    if (/^\s*!\/[^\r\n]+/m.test(cgPatterns)) {
      const baseMatcher = ignore();
      for (const group of groups) baseMatcher.add(group);
      const expanded = expandAnchoredNegations(cgPatterns, baseMatcher);
      if (expanded.length > 0) groups.push(expanded.join('\n'));
    }
  }
  return groups;
}

/**
 * Check whether the project's `.codegraphignore` (if present) contains any
 * negation rule (`!` prefix).  Negations re-include files that `.gitignore`
 * already excludes — but `git ls-files` won't report those files at all, so
 * the git fast-path can't surface them.  Callers that detect a negation must
 * fall back to a filesystem walk, which correctly applies the full ignore
 * chain (built-in → .gitignore → .codegraphignore).
 */
function hasCodegraphIgnoreNegation(rootDir: string): boolean {
  const cgIgnore = resolveCodegraphIgnorePath(rootDir);
  if (!cgIgnore) return false;

  const patterns = readGitignorePatterns(cgIgnore);
  if (!patterns) return false;

  for (const line of patterns.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith('!') && trimmed.length > 1) {
      return true;
    }
  }
  return false;
}

/** Time only existing Git commands, including failed attempts. */
function runScanGit(
  args: string[], options: ExecFileSyncOptionsWithStringEncoding, diagnostics?: ScanDiagnostics,
): string {
  const started = diagnostics ? performance.now() : 0;
  if (diagnostics) diagnostics.gitCommands++;
  try {
    if (args[0] !== 'ls-files') return execFileSync('git', args, options);
    // Git may exit successfully after omitting unreadable untracked paths.
    const result = spawnSync('git', args, { ...options, env: { ...process.env, LC_ALL: 'C' } });
    const diagnosticsText = (result.stderr || '').split(/\r?\n/).filter(line => /^(?:warning|error|fatal):/.test(line));
    if (result.error || result.status !== 0 || diagnosticsText.some(line => !isGitJunctionCycleWarning(String(options.cwd), line))) {
      throw new ScanCoverageError(String(options.cwd), result.error ?? (result.stderr || 'git ls-files failed'));
    }
    return result.stdout;
  } finally {
    if (diagnostics) diagnostics.gitCommandMs += performance.now() - started;
  }
}

/**
 * Collect git-visible files (tracked + untracked, .gitignore-respected) from the
 * git repository rooted at `repoDir`, adding each to `files` with `prefix`
 * prepended so paths stay relative to the original scan root.
 *
 * Recurses into embedded git repositories — nested repos that are NOT submodules
 * (independent clones living inside the workspace, common in CMake "super-repo"
 * layouts). The parent repo's `git ls-files` cannot see into them: tracked output
 * skips them entirely, and untracked output reports them only as an opaque
 * "subdir/" entry (trailing slash) rather than expanding their files. Each
 * embedded repo is its own git boundary, so we re-run `git ls-files` inside it.
 * (See issue #193.)
 */
function resolveGitTimeoutMs(envVar: string, fallbackMs: number): number {
  const configured = Number(process.env[envVar]);
  return Number.isFinite(configured) && configured >= 1_000 ? Math.floor(configured) : fallbackMs;
}

function collectGitFiles(repoDir: string, prefix: string, files: Set<string>, diagnostics?: ScanDiagnostics): void {
  const gitOpts = {
    cwd: repoDir,
    encoding: 'utf-8' as const,
    timeout: resolveGitTimeoutMs('CODEGRAPH_GIT_SCAN_TIMEOUT_MS', 180_000),
    maxBuffer: 128 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  };

  // Tracked files. --recurse-submodules pulls in files from active submodules,
  // which the index would otherwise represent only as a commit pointer.
  // Without this, monorepos using submodules index 0 files. (See issue #147.)
  // Note: --recurse-submodules only supports -c/--cached and --stage modes — it
  // can't be combined with -o, so untracked files are gathered separately below.
  // -z gives NUL-separated, unquoted output so non-ASCII (e.g. CJK) paths
  // survive verbatim. Without it git octal-escapes and double-quotes such paths
  // (the core.quotepath default), and the quoted form never matches a real file
  // on disk → those files are silently dropped from the index. (#541)
  const tracked = runScanGit(['ls-files', '-z', '-c', '--recurse-submodules'], gitOpts, diagnostics);
  for (const rel of tracked.split('\0')) {
    if (rel) files.add(normalizePath(prefix + rel));
  }

  // Untracked files (submodules manage their own untracked state). Embedded git
  // repos surface here as a single "subdir/" entry that git refuses to descend
  // into — recurse into those as their own repos so their source gets indexed.
  const untracked = runScanGit(['ls-files', '-z', '-o', '--exclude-standard'], gitOpts, diagnostics);
  for (const rel of untracked.split('\0')) {
    if (!rel) continue;
    if (rel.endsWith('/')) {
      // git only emits a trailing-slash directory entry for an embedded repo.
      // Guard with a .git check anyway, and skip anything else exactly as git
      // itself skips it (we never descend into a non-repo opaque dir).
      const childDir = path.join(repoDir, rel);
      if (fs.existsSync(path.join(childDir, '.git'))) {
        collectGitFiles(childDir, prefix + rel, files, diagnostics);
      }
      continue;
    }
    files.add(normalizePath(prefix + rel));
  }
}

function gitWalkIgnore(rootDir: string, diagnostics?: ScanDiagnostics): Ignore {
  const globalRules: string[] = [];
  try {
    const configured = runScanGit(['config', '--path', '--get', 'core.excludesFile'], {
      cwd: rootDir, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    }, diagnostics).trim();
    if (configured) globalRules.push(readGitignorePatterns(path.resolve(rootDir, configured), true));
  } catch (error) {
    if ((error as { status?: number }).status !== 1) throw new ScanCoverageError(rootDir, error);
    const defaultExclude = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'git/ignore');
    globalRules.push(readGitignorePatterns(defaultExclude, true));
  }
  const excludePath = runScanGit(['rev-parse', '--git-path', 'info/exclude'], {
    cwd: rootDir, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  }, diagnostics).trim();
  const cgIgnore = resolveCodegraphIgnorePath(rootDir);
  const cgPatterns = cgIgnore ? readGitignorePatterns(cgIgnore) : '';
  const groups = [
    DEFAULT_IGNORE_PATTERNS.join('\n'), ...globalRules,
    readGitignorePatterns(path.resolve(rootDir, excludePath)),
    readGitignorePatterns(path.join(rootDir, '.gitignore')),
    cgPatterns,
  ];
  if (/^\s*!\/[^\r\n]+/m.test(cgPatterns)) {
    const baseMatcher = ignore();
    for (const group of groups) baseMatcher.add(group);
    const expanded = expandAnchoredNegations(cgPatterns, baseMatcher);
    if (expanded.length > 0) groups.push(expanded.join('\n'));
  }
  return buildDefaultIgnore(rootDir, diagnostics, groups);
}

/**
 * Get all files visible to git (tracked + untracked but not ignored).
 * Respects .gitignore at all levels (root, subdirectories) and descends into
 * embedded (nested, non-submodule) git repos. Returns null on failure
 * (non-git project) so callers can fall back to a filesystem walk.
 */
function getGitVisibleFiles(rootDir: string, diagnostics?: ScanDiagnostics): Set<string> | null {
  const cgIgnore = resolveCodegraphIgnorePath(rootDir);
  const roots = cgIgnore ? planSupplementRoots(readGitignorePatterns(cgIgnore)) : undefined;
  // Only explicit literal-directory supplements can avoid the full walk.
  // Opt-in until target-platform measurements beat the simpler optimized
  // walker. Windows OceanBase currently favors parent-path reuse alone.
  const checkedLinks = !!process.env.CODEGRAPH_ALLOWED_SOURCE_ROOTS || process.platform === 'win32';
  const needsWalk = roots === null || (roots !== undefined &&
    (checkedLinks || process.env.CODEGRAPH_HYBRID_SCAN !== '1' || process.env.CODEGRAPH_NO_HYBRID_SCAN === '1'));
  if (needsWalk && !checkedLinks) {
    if (diagnostics) diagnostics.fallbackReason = 'codegraph-negation';
    return null;
  }

  let failureStage = 'rev-parse';
  try {
    // Check if the project directory is gitignored by a parent repo.
    // When rootDir lives inside a parent git repo that ignores it,
    // `git ls-files` returns nothing — fall back to filesystem walk.
    const gitRoot = runScanGit(
      ['rev-parse', '--show-toplevel'],
      { cwd: rootDir, encoding: 'utf-8', timeout: 5000, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
      diagnostics,
    ).trim();

    if (!needsWalk && roots && path.relative(gitRoot, rootDir) !== '') {
      throw new HybridScanFallback('project-not-repository-root');
    }

    if (path.resolve(gitRoot) !== path.resolve(rootDir)) {
      try {
        // git check-ignore exits 0 if the path IS ignored, 1 if not
        runScanGit(
          ['check-ignore', '-q', path.resolve(rootDir)],
          { cwd: rootDir, encoding: 'utf-8', timeout: 5000, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
          diagnostics,
        );
        // Directory is gitignored by parent repo — fall back to filesystem walk
        if (diagnostics) diagnostics.fallbackReason = 'parent-gitignored';
        return null;
      } catch {
        // Not ignored — safe to use git ls-files
      }
    }

    if (!needsWalk && roots) {
      failureStage = 'hybrid-scan';
      const ig = buildDefaultIgnore(rootDir, diagnostics);
      if (diagnostics) diagnostics.supplementRoots = roots.length;
      const files = collectHybridFiles(rootDir, roots, {
        rootIgnore: ig,
        readPatterns: readGitignorePatterns,
        git: args => runScanGit(args, {
          cwd: rootDir,
          encoding: 'utf-8',
          timeout: resolveGitTimeoutMs('CODEGRAPH_GIT_SCAN_TIMEOUT_MS', 180_000),
          maxBuffer: 128 * 1024 * 1024,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
        }, diagnostics),
        supplement: () => scanDirectoryWalk(rootDir, undefined, diagnostics, {
          roots, rejectSymlinks: true, rootIgnore: ig,
        }),
        diagnostics,
      });
      if (diagnostics) diagnostics.mode = 'hybrid';
      return files;
    }

    const files = new Set<string>();
    failureStage = 'collect-git-files';
    collectGitFiles(rootDir, '', files, diagnostics);
    if (diagnostics) diagnostics.gitCandidates = files.size;
    // Apply built-in default ignores uniformly — to tracked files too, since
    // committing a dependency/build dir doesn't make it project code. A
    // `.gitignore` negation (e.g. `!vendor/`) is the explicit opt-in. (issue #407)
    // Filter on the LOGICAL path first (a user's .codegraphignore rule targets
    // the symlink name they see), THEN canonicalize+dedup so the same physical
    // file reached via its real path or a symlink collapses to one entry.
    failureStage = 'ignore-build';
    const rootRules = rootIgnoreGroups(rootDir);
    const ig = buildDefaultIgnore(rootDir, diagnostics, rootRules);
    failureStage = 'filter-canonical';
    if (checkedLinks) failureStage = 'supplement-links';
    const candidates = checkedLinks
      ? separateGitDirectoryLinks(rootDir, files, isSourceFile)
      : { ordinary: files, external: [], verifiedNonSymlinks: undefined };
    const visible = filterGitPaths(
      rootDir,
      candidates.ordinary,
      ig,
      rootRules,
      diagnostics,
      undefined,
      candidates.verifiedNonSymlinks,
    );
    if (needsWalk || candidates.external.length) {
      // Git global excludes are not present in ls-files output for descendants
      // of a POSIX directory link. Apply the same policy to those new paths.
      const linkedIgnore = gitWalkIgnore(rootDir, diagnostics);
      const mode = diagnostics?.mode;
      const linked = scanDirectoryWalk(rootDir, undefined, diagnostics, {
        roots: needsWalk ? [] : candidates.external, rejectSymlinks: false, rootIgnore: linkedIgnore, authorizedSymlinksOnly: true,
      });
      if (diagnostics && mode) diagnostics.mode = mode;
      for (const file of linked) visible.add(file);
    }
    return visible;
  } catch (error) {
    if (error instanceof ScanCoverageError || failureStage === 'supplement-links') throw error;
    // This catch also covers ignore/canonicalization failures. Do not
    // mislabel every fallback as a non-git project or run a second probe.
    if (diagnostics) {
      diagnostics.fallbackReason = error instanceof HybridScanFallback ? 'hybrid-unsafe' : 'git-path-error';
      diagnostics.failureStage = error instanceof HybridScanFallback ? error.message : failureStage;
    }
    return null;
  }
}

/**
 * Result of git-based change detection.
 * Returns null when git is unavailable (non-git project or command failure),
 * signaling the caller to fall back to full filesystem scan.
 */
interface GitChanges {
  modified: string[];  // M, MM, AM — files to re-hash + re-index
  added: string[];     // ?? — new untracked files to index
  deleted: string[];   // D — files to remove from DB
}

/**
 * Use `git status` to detect changed files instead of scanning every file.
 * Returns null on failure so callers fall back to full scan.
 */
function getGitChangedFiles(rootDir: string): GitChanges | null {
  try {
    const output = execFileSync(
      'git',
      ['status', '--porcelain', '--no-renames'],
      {
        cwd: rootDir,
        encoding: 'utf-8',
        timeout: resolveGitTimeoutMs('CODEGRAPH_GIT_STATUS_TIMEOUT_MS', 60_000),
        maxBuffer: 32 * 1024 * 1024,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
      }
    );

    const modified: string[] = [];
    const added: string[] = [];
    const deleted: string[] = [];

    for (const line of output.split('\n')) {
      if (line.length < 4) continue; // Minimum: "XY file"

      const statusCode = line.substring(0, 2);
      const filePath = normalizePath(line.substring(3));

      // Skip non-source files (git status already omits .gitignored paths).
      if (!isSourceFile(filePath)) continue;

      if (statusCode === '??') {
        added.push(filePath);
      } else if (statusCode.includes('D')) {
        deleted.push(filePath);
      } else {
        // M, MM, AM, A (staged), etc. — treat as modified
        modified.push(filePath);
      }
    }

    return { modified, added, deleted };
  } catch {
    return null;
  }
}

/**
 * Recursively scan a directory for source files.
 *
 * In git repos, uses `git ls-files` (inherently respects .gitignore at all
 * levels), then keeps files with a supported source extension. For non-git
 * projects, falls back to a filesystem walk that parses .gitignore itself.
 */
export function scanDirectory(
  rootDir: string,
  onProgress?: (current: number, file: string) => void,
  diagnostics?: ScanDiagnostics,
  capture?: RustScanCapture,
): string[] {
  return withLanguageScope(() => scanDirectoryInScope(rootDir, onProgress, diagnostics, capture));
}

function scanDirectoryInScope(
  rootDir: string,
  onProgress?: (current: number, file: string) => void,
  diagnostics?: ScanDiagnostics,
  capture?: RustScanCapture,
): string[] {
  if (capture) { capture.snapshot = undefined; capture.fallback = undefined; }
  const native = tryRustDirectoryScan(rootDir, diagnostics, capture);
  if (native) {
    native.forEach((file, i) => onProgress?.(i + 1, file));
    return native;
  }
  // Fast path: use git to get all visible files (respects .gitignore everywhere)
  const gitFiles = getGitVisibleFiles(rootDir, diagnostics);
  if (gitFiles) {
    if (diagnostics && diagnostics.mode !== 'hybrid') diagnostics.mode = 'git';
    const files: string[] = [];
    let count = 0;
    for (const filePath of gitFiles) {
      if (isSourceFile(filePath)) {
        files.push(filePath);
        count++;
        onProgress?.(count, filePath);
      }
    }
    if (diagnostics) diagnostics.sourceFiles = files.length;
    return files;
  }

  // Fallback: walk filesystem for non-git projects
  return scanDirectoryWalk(rootDir, onProgress, diagnostics);
}

/**
 * Async variant of scanDirectory that yields to the event loop periodically,
 * allowing worker threads to receive and render progress messages.
 */
export async function scanDirectoryAsync(
  rootDir: string,
  onProgress?: (current: number, file: string) => void,
  diagnostics?: ScanDiagnostics,
  capture?: RustScanCapture,
): Promise<string[]> {
  return withLanguageScope(() => scanDirectoryAsyncInScope(rootDir, onProgress, diagnostics, capture));
}

/** Observations from one writer admission. Scope paths are canonical watcher
 * paths. No observation may cross a user callback that can change the source. */
export interface SyncInventory {
  paths: string[];
  scope?: ReadonlySet<string>;
  /** True when `scope` came from Git HEAD+status fast-path (all other tracked files proven unchanged). */
  gitFastPath?: boolean;
  /** Pre-scan Git epoch captured for persistence after clean sync completion. */
  nextGitEpoch?: GitSyncEpoch;
  nativeCapture: RustScanCapture;
  diagnostics?: ReconcileDiagnostics;
  elapsedMs: number;
  /** A completed discovery keeps only exceptions to the unchanged stat path.
   * Source text is released before inspecting the next file. */
  observations?: Map<string, FileObservation>;
}

export interface SyncChanges {
  added: string[];
  modified: string[];
  removed: string[];
  changedFiles: number;
  affectedOldNodes: number;
  totalNodes: number;
  changedBytes: number;
  totalBytes: number;
  totalFiles: number;
  hasStatChanges: boolean;
  needsRecovery: boolean;
}

type FileObservation = { kind: 'added' | 'modified' | 'retry'; size: number; definesMacro: boolean }
  | { kind: 'touched'; size: number; update?: UnchangedFileStatUpdate }
  | { kind: 'missing' | 'unavailable'; error: unknown };

export async function scanSyncInventory(
  root: string,
  verbose = false,
  scopedPaths?: readonly string[],
  fastSync?: {
    queries: QueryBuilder;
    tracked: readonly FileRecord[];
    timeoutSkips: ReadonlyMap<string, TimeoutSkipRecord>;
    allowGitFastPath?: boolean;
  },
): Promise<SyncInventory> {
  clearCanonicalCache();
  const diagnostics = verbose ? new ReconcileDiagnostics() : undefined;
  const nativeCapture: RustScanCapture = {};
  const started = performance.now();
  let scope = scopedPaths?.length ? new Set(scopedPaths) : undefined;
  let paths: string[];
  let gitFastPath = false;
  let nextGitEpoch: GitSyncEpoch | undefined;
  if (scope) {
    // Only the checked scope is authoritative. An invalid path requires the
    // caller to obtain a full inventory before using it for a decision.
    for (const relative of scope) {
      if (!relative || path.isAbsolute(relative) || relative.split(/[\\/]/).some(part => part === '..' || part === '.')) {
        throw new Error('Invalid scoped sync path');
      }
    }
    paths = [...scope].filter(file => isSourceFile(file));
    if (diagnostics) {
      diagnostics.scope = 'scoped';
      diagnostics.scan.mode = 'scoped';
      diagnostics.scan.sourceFiles = paths.length;
    }
  } else {
    const planning = fastSync
      ? withLanguageScope(() => planGitSyncWithEpoch(
          root,
          fastSync.queries,
          fastSync.tracked,
          fastSync.timeoutSkips,
          hasCodegraphIgnoreNegation(root),
          () => buildDefaultIgnore(root),
          diagnostics?.scan,
          fastSync.allowGitFastPath !== false,
        ))
      : { plan: null };
    if (planning.plan) {
      gitFastPath = true;
      scope = planning.plan.scope;
      paths = planning.plan.existingPaths;
      nextGitEpoch = planning.plan.nextEpoch;
      if (diagnostics) diagnostics.scope = 'git-fast';
    } else {
      nextGitEpoch = planning.fallbackEpoch;
      paths = await scanDirectoryAsync(root, undefined, diagnostics?.scan, nativeCapture);
    }
  }
  const elapsedMs = performance.now() - started;
  if (diagnostics) diagnostics.phases.enumerateMs = elapsedMs;
  return { paths, scope, gitFastPath, nextGitEpoch, nativeCapture, diagnostics, elapsedMs };
}

function matchesTrackedStat(stat: { size: number; mtimeMs: number }, tracked: FileRecord): boolean {
  return stat.size === tracked.size && Math.floor(stat.mtimeMs) === Math.floor(tracked.modifiedAt);
}

function statForReconcile(fullPath: string, diagnostics?: ReconcileDiagnostics): fs.Stats {
  const started = diagnostics ? performance.now() : 0;
  if (diagnostics) diagnostics.counts.statChecks++;
  try { return fs.statSync(fullPath); }
  finally { if (diagnostics) diagnostics.io.statMs += performance.now() - started; }
}

function unreadableSource(error: unknown): FileObservation {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return { kind: code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'unavailable', error };
}

/** Shared by ordinary reconcile and adaptive discovery. Undefined is the
 * stat-matched fast path. Content is read once to distinguish changes and
 * touches. A touch only carries metadata proven to bracket the bytes read. */
function observeSyncFile(root: string, filePath: string, tracked: FileRecord | undefined,
  nativeStat: { size: number; mtimeMs: number } | undefined, forced: boolean,
  diagnostics?: ReconcileDiagnostics, timeoutSkip?: TimeoutSkipRecord): FileObservation | undefined {
  const recovery = hasDeclarationMacroRecoverySkipped(tracked?.errors);
  if (recovery && diagnostics) diagnostics.counts.recoveryRetryFiles++;
  // Only honor persistent timeout skips for UNTRACKED files (matching indexAll):
  // skipping a modified tracked file would freeze stale V1 symbols and lock
  // `sync_file_failed` in `incomplete` permanently.
  if (!forced && !tracked && timeoutSkip && matchesTimeoutSkip(root, filePath, timeoutSkip, nativeStat)) {
    if (diagnostics) diagnostics.counts.statUnchanged++;
    return undefined;
  }
  const checkStat = tracked && !recovery && !forced;
  if (checkStat && nativeStat) {
    if (diagnostics) diagnostics.counts.snapshotStats++;
    if (matchesTrackedStat(nativeStat, tracked)) {
      if (diagnostics) diagnostics.counts.statUnchanged++;
      return undefined;
    }
  }
  const fullPath = path.join(root, filePath);
  let before: fs.Stats | undefined;
  if (checkStat) {
    try {
      before = statForReconcile(fullPath, diagnostics);
      if (!nativeStat && matchesTrackedStat(before, tracked)) {
        if (diagnostics) diagnostics.counts.statUnchanged++;
        return undefined;
      }
    } catch (error) {
      if (diagnostics) diagnostics.counts.statErrors++;
      return unreadableSource(error);
    }
  }

  const started = diagnostics ? performance.now() : 0;
  if (diagnostics) diagnostics.counts.hashReadAttempts++;
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(fullPath);
    if (diagnostics) diagnostics.counts.hashReadFiles++;
  } catch (error) {
    if (diagnostics) diagnostics.counts.hashReadErrors++;
    return unreadableSource(error);
  } finally {
    if (diagnostics) diagnostics.io.readForHashMs += performance.now() - started;
  }
  const size = bytes.length;
  const content = bytes.toString('utf8');
  if (tracked && !forced) {
    const hashStarted = diagnostics ? performance.now() : 0;
    const same = tracked.contentHash === hashContent(content);
    if (diagnostics) diagnostics.io.hashMs += performance.now() - hashStarted;
    if (same) {
      if (recovery) return { kind: 'retry', size, definesMacro: /^\s*#\s*define\b/m.test(content) };
      if (diagnostics) diagnostics.counts.sameHashSkipped++;
      try {
        const after = statForReconcile(fullPath, diagnostics);
        if (before?.isFile() && after.isFile() && before.dev === after.dev && before.ino === after.ino &&
            before.size === after.size && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs) {
          return { kind: 'touched', size, update: { path: filePath, contentHash: tracked.contentHash,
            previousSize: tracked.size, previousModifiedAt: tracked.modifiedAt, indexedAt: tracked.indexedAt,
            size: before.size, modifiedAt: before.mtimeMs } };
        }
      } catch (error) {
        if (diagnostics) diagnostics.counts.statErrors++;
        logDebug('Deferring same-hash metadata refresh', { filePath, error: String(error) });
      }
      if (diagnostics) diagnostics.counts.sameHashStatDeferred++;
      return { kind: 'touched', size };
    }
  }
  return { kind: tracked ? 'modified' : 'added', size, definesMacro: /^\s*#\s*define\b/m.test(content) };
}

/** Snapshot of the actual source work plus the cost-policy denominators.
 * For a scoped event, rows outside the reported scope remain in the totals.
 * An access failure makes the decision inconclusive, never an inferred delete. */
export async function summarizeSyncCandidates(root: string, inventory: SyncInventory, tracked: readonly FileRecord[],
  forceReindexPaths?: ReadonlySet<string> | 'all',
  timeoutSkips?: ReadonlyMap<string, TimeoutSkipRecord>): Promise<SyncChanges | null> {
  const started = performance.now();
  const { diagnostics, scope } = inventory;
  const remaining = new Map<string, FileRecord>();
  const changes: SyncChanges = { added: [], modified: [], removed: [], changedFiles: 0, affectedOldNodes: 0,
    totalNodes: 0, changedBytes: 0, totalBytes: 0, totalFiles: tracked.length, hasStatChanges: false, needsRecovery: false };
  for (const file of tracked) {
    if (!scope || scope.has(file.path)) remaining.set(file.path, file);
    changes.totalNodes += file.nodeCount;
    changes.totalBytes += file.size;
  }
  const observations = new Map<string, FileObservation>();
  const remove = (prior: FileRecord) => {
    changes.removed.push(prior.path);
    changes.affectedOldNodes += prior.nodeCount;
    changes.totalBytes -= prior.size;
    changes.totalFiles--;
  };
  try {
    let checked = 0;
    for (const relative of inventory.paths) {
      if (++checked % SYNC_RECONCILE_YIELD_INTERVAL === 0) await new Promise<void>(resolve => setImmediate(resolve));
      const prior = remaining.get(relative);
      remaining.delete(relative);
      const observed = observeSyncFile(root, relative, prior, inventory.nativeCapture.snapshot?.stats.get(relative),
        forceReindexPaths === 'all' || forceReindexPaths?.has(relative) === true, diagnostics,
        timeoutSkips?.get(relative));
      if (!observed) continue;
      observations.set(relative, observed);
      switch (observed.kind) {
        case 'unavailable': return null;
        case 'missing':
          if (inventory.nativeCapture.snapshot) return null;
          if (prior) remove(prior);
          break;
        case 'touched':
          changes.hasStatChanges = true;
          changes.totalBytes += observed.size - prior!.size;
          break;
        case 'retry':
          changes.needsRecovery = true;
          changes.totalBytes += observed.size - prior!.size;
          break;
        case 'added':
          changes.added.push(relative);
          changes.totalFiles++;
          changes.changedBytes += observed.size;
          changes.totalBytes += observed.size;
          break;
        case 'modified':
          changes.modified.push(relative);
          changes.affectedOldNodes += prior!.nodeCount;
          changes.changedBytes += observed.size;
          changes.totalBytes += observed.size - prior!.size;
          break;
      }
    }
    for (const prior of remaining.values()) remove(prior);
    changes.changedFiles = changes.added.length + changes.modified.length + changes.removed.length;
    inventory.observations = observations;
    return changes;
  } finally {
    const elapsed = performance.now() - started;
    inventory.elapsedMs += elapsed;
    if (diagnostics) diagnostics.phases.changeCheckMs += elapsed;
  }
}

export function finishUnchangedSyncInventory(inventory: SyncInventory, trackedCount: number,
  onProgress?: (progress: IndexProgress) => void, onScanFallback?: (message: string) => void): SyncResult {
  onProgress?.({ phase: 'scanning', current: 0, total: 0 });
  if (inventory.nativeCapture.fallback && onScanFallback) {
    try { onScanFallback(formatScanFallback(inventory.nativeCapture.fallback)); } catch { /* Diagnostics only. */ }
  }
  const diagnostics = inventory.diagnostics;
  const reportedChecked = inventory.gitFastPath ? trackedCount : inventory.paths.length;
  if (diagnostics) {
    diagnostics.counts.trackedFiles = trackedCount;
    diagnostics.counts.currentFiles = reportedChecked;
    if (inventory.nativeCapture.snapshot) diagnostics.counts.snapshotPresence = trackedCount;
    diagnostics.log(message => console.log('[sync] ' + message), inventory.elapsedMs);
    console.log('[sync] phases reconcile=' + Math.round(inventory.elapsedMs) +
      'ms framework=0ms macroScan=0ms workerSetup=0ms read=0ms parseWall=0ms store=0ms');
  }
  return { complete: true, filesChecked: reportedChecked, filesAdded: 0, filesModified: 0,
    filesRemoved: 0, filesErrored: 0, nodesUpdated: 0, durationMs: inventory.elapsedMs, errors: [] };
}

async function scanDirectoryAsyncInScope(
  rootDir: string,
  onProgress?: (current: number, file: string) => void,
  diagnostics?: ScanDiagnostics,
  capture?: RustScanCapture,
): Promise<string[]> {
  if (capture) { capture.snapshot = undefined; capture.fallback = undefined; }
  const native = tryRustDirectoryScan(rootDir, diagnostics, capture);
  if (native) {
    for (let i = 0; i < native.length; i++) {
      onProgress?.(i + 1, native[i]!);
      if ((i + 1) % 100 === 0) await new Promise<void>(resolve => setImmediate(resolve));
    }
    return native;
  }
  const gitFiles = getGitVisibleFiles(rootDir, diagnostics);
  if (gitFiles) {
    if (diagnostics && diagnostics.mode !== 'hybrid') diagnostics.mode = 'git';
    const files: string[] = [];
    let count = 0;
    for (const filePath of gitFiles) {
      if (isSourceFile(filePath)) {
        files.push(filePath);
        count++;
        onProgress?.(count, filePath);
        // Yield every 100 files so worker threads can render progress
        if (count % 100 === 0) {
          await new Promise<void>(r => setImmediate(r));
        }
      }
    }
    if (diagnostics) diagnostics.sourceFiles = files.length;
    return files;
  }

  return scanDirectoryWalk(rootDir, onProgress, diagnostics);
}

function tryRustDirectoryScan(rootDir: string, diagnostics?: ScanDiagnostics,
  capture?: RustScanCapture): string[] | undefined {
  const mode = rustScanMode();
  if (mode === 'off') return undefined;
  const started = performance.now();
  let eligible = false;
  try {
    // The native walker does not implement authorized external-root boundaries.
    // Stay on the bounded JS inventory before it can read nested controls.
    if (process.env.CODEGRAPH_ALLOWED_SOURCE_ROOTS) throw new Error('authorized-source-roots');
    if (mode === 'auto') {
      const status = automaticRustScanStatus();
      if (!status.ready) throw new Error(status.reason);
    }
    eligible = hasCodegraphIgnoreNegation(rootDir) && process.env.CODEGRAPH_HYBRID_SCAN !== '1';
    // Initial scope is the established filesystem-walk route. Do not silently
    // replace Git/global-exclude or hybrid semantics with a Rust filesystem walk.
    if (!eligible) {
      throw new Error('requires-walk-negation');
    }
    const snapshot = runRustScan({ protocol: RUST_SCAN_PROTOCOL, root: path.resolve(rootDir),
      rootRules: rootIgnoreGroups(rootDir),
      extensions: Object.entries(EXTENSION_MAP).filter(([, language]) => isLanguageEnabled(language)).map(([extension]) => extension),
      dataDir: codeGraphDirName() });
    if (diagnostics) {
      diagnostics.nativeDirectories = snapshot.directories;
      diagnostics.nativeMetadata = snapshot.metadata;
    }
    if (mode === 'verify') {
      const baseline = scanDirectoryWalk(rootDir, undefined, diagnostics);
      const same = verifyRustSnapshot(rootDir, snapshot, baseline);
      if (diagnostics) {
        diagnostics.nativeStatus = same ? 'verified' : 'mismatch';
        diagnostics.nativeReason = same ? 'none' : 'parity-mismatch';
      }
      return baseline; // Always authoritative JS results; never native stats.
    }
    if (capture) capture.snapshot = snapshot;
    if (diagnostics) {
      diagnostics.mode = 'rust'; diagnostics.nativeStatus = 'used';
      diagnostics.sourceFiles = snapshot.paths.length;
    }
    return snapshot.paths;
  } catch (error) {
    if (capture) { capture.snapshot = undefined; capture.fallback = undefined; }
    const rawReason = error instanceof Error ? error.message : '';
    const reason = safeScanReason(rawReason);
    const detail = error instanceof RustScanFallback ? error.diagnostic : undefined;
    if (capture && eligible) capture.fallback = { reason, diagnostic: detail };
    if (diagnostics) {
      diagnostics.nativeDiagnostic = detail;
      diagnostics.nativeStatus = 'fallback';
      diagnostics.nativeReason = reason;
    }
    return undefined;
  } finally {
    if (diagnostics) diagnostics.nativeMs += performance.now() - started;
  }
}

/**
 * Filesystem walk fallback for non-git projects.
 */
function scanDirectoryWalk(
  rootDir: string,
  onProgress?: (current: number, file: string) => void,
  diagnostics?: ScanDiagnostics,
  supplement?: { roots: string[]; rejectSymlinks: boolean; rootIgnore: Ignore; authorizedSymlinksOnly?: boolean },
): string[] {
  const walkStarted = diagnostics ? performance.now() : 0;
  if (diagnostics) diagnostics.mode = 'walk';
  const files: string[] = [];
  let count = 0;
  const visitedDirs = new Set<string>();
  // File-level canonical dedup (visitedDirs dedups directories by realpath; this
  // dedups files so a file reachable via its real path and a symlink, or via
  // several symlinks, is emitted once under its canonical realpath-relative path).
  const seenCanonical = new Set<string>();
  const realRoot = supplement?.authorizedSymlinksOnly ? fs.realpathSync(rootDir) : rootDir;
  const seenPhysical = new Set<string>();
  const physicalKey = (file: string): string => {
    const stat = fs.statSync(file, { bigint: true });
    return stat.ino !== 0n ? `${stat.dev}:${stat.ino}` : fs.realpathSync(file);
  };
  const reuse = process.env.CODEGRAPH_NO_SCAN_PATH_REUSE !== '1';
  const pushCanonical = (logicalRel: string, knownRealPath?: string) => {
    const c = canonicalFilePath(rootDir, logicalRel, reuse ? knownRealPath : undefined);
    if (reuse && knownRealPath && diagnostics) diagnostics.canonicalFromParent++;
    if (!isSourceFile(c) || seenCanonical.has(c)) return;
    if (supplement?.authorizedSymlinksOnly) {
      const physical = physicalKey(path.join(rootDir, logicalRel));
      if (seenPhysical.has(physical)) return;
      seenPhysical.add(physical);
    }
    seenCanonical.add(c);
    files.push(c);
    count++;
    onProgress?.(count, c);
  };

  // A .gitignore matcher scoped to the directory that declared it. Patterns in
  // a nested .gitignore are relative to that directory, so we keep the dir
  // alongside the matcher and test paths relative to it — mirroring how git
  // applies .gitignore files at every level.
  interface ScopedIgnore {
    dir: string;
    ig: Ignore;
  }

  const loadIgnore = (dir: string): ScopedIgnore | null => {
    const started = diagnostics ? performance.now() : 0;
    try {
      const giPath = path.join(dir, '.gitignore');
      if (!fs.existsSync(giPath) || !validatePathWithinRoot(rootDir, path.relative(rootDir, dir), true)) return null;
      // readGitignorePatterns is defensive: a non-UTF-8 (DLP-encrypted) or
      // uncompilable .gitignore is skipped/filtered with a warning, never thrown
      // (issue #682) — so the per-file `.ignores()` calls below can't crash.
      const patterns = readGitignorePatterns(giPath);
      return patterns ? { dir, ig: ignore().add(patterns) } : null;
    } finally {
      if (diagnostics) diagnostics.ignoreBuildMs += performance.now() - started;
    }
  };

  const cgOverridePath = supplement?.authorizedSymlinksOnly ? resolveCodegraphIgnorePath(rootDir) : null;
  const cgOverride = supplement?.authorizedSymlinksOnly
    ? ignore().add(cgOverridePath ? readGitignorePatterns(cgOverridePath) : '') : undefined;
  const isIgnored = (fullPath: string, isDir: boolean, matchers: ScopedIgnore[]): boolean => {
    let ignored = false;
    for (const { dir, ig } of matchers) {
      let rel = normalizePath(path.relative(dir, fullPath));
      if (!rel || rel.startsWith('..')) continue; // not under this matcher's dir
      if (isDir) rel += '/'; // dir-only rules (e.g. `build/`) only match with the slash
      const result = ig.test(rel);
      if (result.ignored) ignored = true;
      else if (result.unignored) ignored = false;
    }
    if (cgOverride) {
      const rel = normalizePath(path.relative(rootDir, fullPath)) + (isDir ? '/' : '');
      const result = cgOverride.test(rel);
      if (result.ignored) ignored = true;
      else if (result.unignored) ignored = false;
    }
    return ignored;
  };

  function walk(dir: string, matchers: ScopedIgnore[]): void {
    let realDir: string;
    try {
      realDir = fs.realpathSync(dir);
    } catch (error) {
      throw new ScanCoverageError(dir, error);
    }

    const visitKey = supplement?.authorizedSymlinksOnly ? physicalKey(realDir) : realDir;
    if (visitedDirs.has(visitKey)) {
      logDebug('Skipping already-visited directory (symlink cycle)', { dir, realDir });
      return;
    }
    visitedDirs.add(visitKey);
    if (diagnostics) diagnostics.walkDirectories++;

    // This directory's own .gitignore (if present) applies to everything below it.
    // The root's .gitignore is already merged into the seeded base matcher (so a
    // negation there can override a built-in default), so skip it here.
    const own = dir === rootDir ? null : loadIgnore(dir);
    const active = own ? [...matchers, own] : matchers;

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      throw new ScanCoverageError(dir, error);
    }

    for (const entry of entries) {
      // Never descend into git internals or any CodeGraph data directory
      // (the active one or a sibling another environment created — #636).
      if (entry.name === '.git' || isCodeGraphDataDir(entry.name)) continue;

      const fullPath = path.join(dir, entry.name);
      const relativePath = normalizePath(path.relative(rootDir, fullPath));

      if (supplement?.roots.length) {
        const lower = supplement.authorizedSymlinksOnly ? relativePath : relativePath.toLowerCase();
        const inside = supplement.roots.some(root => lower === root || lower.startsWith(root + '/'));
        const toward = supplement.roots.some(root => root.startsWith(lower + '/'));
        if (!inside && !(toward && (entry.isDirectory() || entry.isSymbolicLink()))) continue;
        if (entry.isSymbolicLink() && supplement.rejectSymlinks) throw new HybridScanFallback('symlink');
      }

      if (entry.isSymbolicLink()) {
        try {
          if (supplement?.authorizedSymlinksOnly && !validatePathWithinRoot(rootDir, relativePath, true)) continue;
          const realTarget = fs.realpathSync(fullPath);
          const stat = fs.statSync(realTarget);
          if (stat.isDirectory()) {
            if (supplement?.authorizedSymlinksOnly && !supplement.roots.length &&
                isWithinExistingDirectory(realTarget, realRoot, true)) continue;
            if (!isIgnored(fullPath, true, active)) {
              walk(fullPath, active);
            }
          } else if (stat.isFile()) {
            if (!isIgnored(fullPath, false, active) && isSourceFile(relativePath)) {
              pushCanonical(relativePath);
            }
          }
        } catch (error) {
          if (error instanceof ScanCoverageError) throw error;
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'ELOOP') throw new ScanCoverageError(fullPath, error);
          logDebug('Skipping broken symlink', { path: fullPath });
        }
        continue;
      }

      if (entry.isDirectory()) {
        if (!isIgnored(fullPath, true, active)) {
          walk(fullPath, active);
        }
      } else if (entry.isFile()) {
        if (!isIgnored(fullPath, false, active) && isSourceFile(relativePath)) {
          pushCanonical(relativePath, path.join(realDir, entry.name));
        }
      }
    }
  }

  // Seed a base matcher with the built-in default ignores (merged with the root
  // .gitignore so a negation can override). Nested .gitignores still layer per-dir.
  try {
    walk(rootDir, [{ dir: rootDir, ig: supplement?.rootIgnore ?? buildDefaultIgnore(rootDir, diagnostics) }]);
    return files;
  } finally {
    if (diagnostics) {
      diagnostics.walkMs += performance.now() - walkStarted;
      diagnostics.sourceFiles = files.length;
    }
  }
}

/**
 * Extraction orchestrator
 */
export class ExtractionOrchestrator {
  private syncRetryState?: SyncRetryState;

  /** Attached only while CodeGraph.sync holds its indexing mutex. */
  setSyncRetryState(state?: SyncRetryState): void {
    this.syncRetryState = state;
  }

  private rootDir: string;
  private queries: QueryBuilder;
  /**
   * Names of frameworks detected for this project, populated by indexAll().
   * Passed to extractFromSource so framework-specific extractors (route nodes,
   * middleware, etc.) run after the tree-sitter pass. Cleared if detection
   * hasn't run yet so single-file re-index paths can detect on the spot.
   */
  private detectedFrameworkNames: string[] | null = null;
  private frameworkDetectionErrors: ExtractionError[] = [];
  /**
   * Project-wide `#define` macro names collected by a regex pre-scan over
   * all C/C++/ObjC files. Passed to extractFromSource so isMisparsedFunction
   * can suppress spurious function nodes from macros defined in OTHER files
   * (via #include). Cached on the orchestrator; reset each indexAll run.
   */
  private globalMacroNames: Set<string> | null = null;
  private globalMacroPerFile: Map<string, MacroContribution> | null = null;
  private macroCacheUnchangedPayloadHash: string | null = null;
  // Project-wide bodyless object-like macro names (`#define NAME` with empty
  // body, NOT function-like). Collected in the same pre-scan as
  // globalMacroNames and passed to extractFromSource so the C/C++ preParse
  // transform can blank them (they expand to nothing), unbreaking
  // `typedef SAFE TYPE (*FnPtr)(...)` style declarations. Cached/reset
  // alongside globalMacroNames.
  private globalBodylessMacroNames: Set<string> | null = null;
  /**
   * Unambiguous project-wide macro definitions used only by the auxiliary
   * declaration-macro recovery parse. Conflicting platform/config spellings
   * are excluded; same-file definitions can still override them safely.
   */
  private globalMacroDefinitions: CppMacroDefinition[] | null = null;
  /**
   * Accumulates source file paths of nodes whose incoming edges couldn't be
   * re-wired during a sync pass. Populated by storeExtractionResult, consumed
   * and cleared by sync().
   */
  private syncRewireFailures: string[] = [];
  /**
   * Accumulates caller file paths whose incoming cross-file edges were
   * resurrected into pending `unresolved_refs` during modified-file replacement.
   * Consumed and cleared by sync() / drainResurrectedSourceFiles() so scoped
   * resolution resolves them without leaking orphans into full-graph synthesis.
   */
  private syncResurrectedSourceFiles: string[] = [];

  /** Drain resurrected caller file paths collected during single-file indexFile() fallbacks. */
  drainResurrectedSourceFiles(): string[] {
    if (this.syncResurrectedSourceFiles.length === 0) return [];
    const files = [...new Set(this.syncResurrectedSourceFiles)];
    this.syncResurrectedSourceFiles = [];
    return files;
  }

  constructor(rootDir: string, queries: QueryBuilder) {
    this.rootDir = rootDir;
    this.queries = queries;
  }

  /** Discard project context when the facade switches indexing scope. */
  resetLanguageScopeCaches(): void {
    this.detectedFrameworkNames = null;
    this.frameworkDetectionErrors = [];
    this.globalMacroNames = null;
    this.globalBodylessMacroNames = null;
    this.globalMacroDefinitions = null;
    this.globalMacroPerFile = null;
    this.macroCacheUnchangedPayloadHash = null;
  }

  private invalidateMacroContext(filePath: string, definesMacro = true): void {
    if (this.globalMacroNames === null) return;
    const language = EXTENSION_MAP[path.extname(filePath).toLowerCase()];
    if (language !== 'c' && language !== 'cpp' && language !== 'objc') return;
    // A removed file or a changed macro owner can invalidate names, bodyless
    // macros and expanded declarations together. Ordinary consumers retain
    // warm context without another project scan. Check the old graph too:
    // deleting the last #define leaves no directive in the new source. When
    // macro nodes are omitted (e.g. via optional symbol pruning),
    // `hasMacrosInFile` is always false, so consult `globalMacroPerFile` (or
    // invalidate conservatively if per-file tracking is unavailable).
    const mayHaveHadMacros = this.globalMacroPerFile !== null
      ? this.globalMacroPerFile.has(filePath)
      : (this.queries.hasMacrosInFile(filePath) || !isSymbolKindEnabled('macro'));
    if (definesMacro || mayHaveHadMacros) {
      this.globalMacroNames = null;
      this.globalBodylessMacroNames = null;
      this.globalMacroDefinitions = null;
      this.globalMacroPerFile = null;
      this.macroCacheUnchangedPayloadHash = null;
    }
  }

  /**
   * Build a filesystem-backed ResolutionContext sufficient for framework
   * detection. Graph-query methods (getNodesByName etc.) return empty because
   * the DB hasn't been populated yet, but detect() only uses readFile,
   * fileExists, and getAllFiles, so that's fine.
   */
  private static buildDetectionContext(rootDir: string, files: string[]): ResolutionContext {
    return {
      getNodesInFile: () => [],
      getNodesByName: () => [],
      getNodesByQualifiedName: () => [],
      getNodesByKind: () => [],
      getNodesByLowerName: () => [],
      getImportMappings: () => [],
      getAllFiles: () => files,
      getProjectRoot: () => rootDir,
      fileExists: (relativePath: string) => {
        const full = validatePathWithinRoot(rootDir, relativePath);
        if (!full) return false;
        try {
          return fs.existsSync(full);
        } catch {
          return false;
        }
      },
      readFile: (relativePath: string) => {
        const full = validatePathWithinRoot(rootDir, relativePath);
        if (!full) return null;
        try {
          return fs.readFileSync(full, 'utf-8');
        } catch {
          return null;
        }
      },
      // Monorepo support — needed by framework detect()s that probe
      // subpackage manifests (e.g. fabric-view looking at
      // packages/<sub>/package.json when the root manifest is just a
      // workspace declaration). Matches the resolver-context shape.
      listDirectories: (relativePath: string) => {
        const target =
          relativePath === '.' || relativePath === ''
            ? rootDir
            : path.join(rootDir, relativePath);
        try {
          return fs
            .readdirSync(target, { withFileTypes: true })
            .filter((entry) => entry.isDirectory())
            .map((entry) => entry.name);
        } catch {
          return [];
        }
      },
    };
  }

  /** Use the same project probes for extraction and verification of a private rebuild. */
  static detectProjectFrameworks(root: string, files: string[], onError: (framework: string, error: unknown) => void): string[] {
    return detectFrameworks(this.buildDetectionContext(root, files), onError).map(resolver => resolver.name);
  }

  /**
   * Detect frameworks on demand using the current scanned files (or a fresh
   * scan if none are provided). Cached on the orchestrator so repeat calls
   * inside a single run don't re-scan.
   */
  private ensureDetectedFrameworks(files?: string[]): string[] {
    if (this.detectedFrameworkNames !== null) return this.detectedFrameworkNames;
    const fileList = files ?? scanDirectory(this.rootDir);
    this.frameworkDetectionErrors = [];
    this.detectedFrameworkNames = ExtractionOrchestrator.detectProjectFrameworks(this.rootDir, fileList, (framework, error) => {
      this.frameworkDetectionErrors.push({
        severity: 'error',
        code: 'framework_detection_failed',
        message: `Framework detection '${framework}' failed: ` +
          `${error instanceof Error ? error.message : String(error)}. ` +
          `The index may be incomplete.`,
      });
    });
    return this.detectedFrameworkNames;
  }

  /**
   * Pre-scan all C/C++/ObjC files with a regex to collect project-wide
   * `#define` macro names. This is ~100x faster than a full tree-sitter
   * parse and catches macros inside `#if` blocks (the regex is
   * context-blind, which is the conservative direction for filtering).
   *
   * The resulting set is passed to extractFromSource and queried alongside
   * file-local macro names so isMisparsedFunction can suppress spurious
   * function nodes from macros defined in OTHER files (via #include) —
   * tree-sitter has no preprocessor, so a macro invocation
   * `MACRO(args){body}` in file B, where MACRO is defined in header A,
   * would otherwise produce a fake function node in B.
   *
   * Cached on the orchestrator for the lifetime of the run. Call with
   * the scanned file list to avoid re-scanning the directory.
   */
  private async ensureGlobalMacroNames(
    files?: string[],
    log?: (message: string) => void,
    onBuilt?: (context: ParserMacroContext) => void,
    incrementalCache?: {
      priorTrackedFiles: readonly FileRecord[];
      changedFiles: readonly string[];
      removedFiles: readonly string[];
    },
  ): Promise<Set<string>> {
    if (this.globalMacroNames !== null) return this.globalMacroNames;

    if (incrementalCache && !onBuilt) {
      const cached = await tryLoadIncrementalMacroCache(
        this.rootDir,
        incrementalCache.priorTrackedFiles,
        incrementalCache.changedFiles,
        incrementalCache.removedFiles,
      );
      if (cached) {
        log?.(
          `macro-detail mode=cache files=${cached.fileCount} scanned=${cached.scannedFiles} ` +
          `changed=${cached.contributionChanged} loadMs=${Math.round(cached.cacheLoadMs)}ms ` +
          `deltaScanMs=${Math.round(cached.deltaScanMs)}ms deltaMergeMs=${Math.round(cached.deltaMergeMs)}ms ` +
          `names=${cached.context.names.size} bodyless=${cached.context.bodyless.size} ` +
          `definitions=${cached.context.definitions.length}`,
        );
        this.globalMacroNames = cached.context.names;
        this.globalBodylessMacroNames = cached.context.bodyless;
        this.globalMacroDefinitions = cached.context.definitions;
        this.globalMacroPerFile = cached.perFile;
        this.macroCacheUnchangedPayloadHash = !cached.contributionChanged ? cached.payloadHash : null;
        return cached.context.names;
      }
    }

    const fileList = files ?? scanDirectory(this.rootDir);
    // Filter to C/C++/ObjC files — only these have the preprocessor and
    // the macro-misparse-as-function problem.
    const cLikeFiles = fileList.filter(isMacroSource);
    // Match the sorted post-publication inventory. Equivalent repeated definitions
    // retain the last spelling encountered by the project macro scanner.
    if (onBuilt) cLikeFiles.sort();

    const collectPerFile = !onBuilt && isMacroCacheEnabled(cLikeFiles.length);
    const context = await buildMacroContext(this.rootDir, cLikeFiles, { collectPerFile });
    log?.(`macro-detail ${formatMacroScanMetrics(context.metrics)} names=${context.names.size} ` +
      `bodyless=${context.bodyless.size} definitions=${context.definitions.length}`);
    this.globalMacroNames = context.names;
    this.globalBodylessMacroNames = context.bodyless;
    this.globalMacroDefinitions = context.definitions;
    this.globalMacroPerFile = context.perFile ?? null;
    this.macroCacheUnchangedPayloadHash = null;
    if (cLikeFiles.length) onBuilt?.(context);
    return context.names;
  }

  /**
   * Index all files in the project
   */
  async indexAll(
    onProgress?: (progress: IndexProgress) => void,
    signal?: AbortSignal,
    verbose?: boolean,
    /**
     * Writer-side WAL backpressure gate from {@link WalCheckpointValve}. Called
     * at a between-transactions boundary (after each completed store); returns null
     * while WAL growth is under the hard cap, or a promise the writer awaits
     * when the disk is saturated and the WAL needs a full backfill (#1231).
     */
    walBackpressure?: () => Promise<void> | null,
    /**
     * Fresh node:sqlite database store offload. Existing databases keep all
     * reads, deletes and cross-file rewiring on the main connection.
     */
    storeWriterOpts?: {
      dbPath: string;
      fastInit: boolean;
      useWorker: boolean;
    } | null,
    options?: FullIndexOptions,
  ): Promise<IndexResult> {
    return withLanguageScope(() => this.indexAllInScope(onProgress, signal, verbose, walBackpressure, storeWriterOpts, options));
  }

  private async indexAllInScope(
    onProgress?: (progress: IndexProgress) => void,
    signal?: AbortSignal,
    verbose?: boolean,
    walBackpressure?: () => Promise<void> | null,
    storeWriterOpts?: { dbPath: string; fastInit: boolean; useWorker: boolean } | null,
    options?: FullIndexOptions,
  ): Promise<IndexResult> {
    await initGrammars();
    // A fresh full index must not reuse a stale canonical-path cache from a
    // prior run (a repointed symlink would otherwise serve the old canonical).
    clearCanonicalCache();
    const startTime = Date.now();
    const errors: ExtractionError[] = [];
    let filesIndexed = 0;
    let filesSkipped = 0;
    let filesErrored = 0;
    let totalNodes = 0;
    let totalEdges = 0;
    const extractionTimingTotals: ExtractionTimings = {};
    let fileReadSumMs = 0;
    let parsePipelineMs = 0;
    let storeAdmissionMs = 0;
    const pipelineMetrics: OrderedPipelineMetrics = { peakPending: 0, peakEstimatedBytes: 0 };

    const log = verbose
      ? (msg: string) => { console.log(`[worker] ${msg}`); }
      : (_msg: string) => {};

    // Phase 1: Scan for files
    onProgress?.({
      phase: 'scanning',
      current: 0,
      total: 0,
    });

    const scanStarted = performance.now();
    const files = await scanDirectoryAsync(this.rootDir, (current, file) => {
      onProgress?.({
        phase: 'scanning',
        current,
        total: 0,
        currentFile: file,
      });
    });
    const scanMs = performance.now() - scanStarted;
    options?.rebuild?.onInventory(files);

    // Capture a pre-read Git epoch on large Git repos so the first post-init
    // sync can use the O(changed) Git fast path immediately.
    const preIndexGitEpoch = !signal?.aborted && isGitFastSyncEnabled(files.length)
      ? captureGitSyncEpoch(this.rootDir, hasCodegraphIgnoreNegation(this.rootDir), () => buildDefaultIgnore(this.rootDir))
      : null;

    // Detect frameworks once per indexAll run using the scanned file list.
    // Names are passed to each parse call so framework-specific extractors
    // (route nodes, middleware, etc.) run after the tree-sitter pass.
    // Framework detection is reset each run so adding e.g. requirements.txt
    // between runs is picked up without restarting the process.
    const frameworkDetectionStarted = performance.now();
    this.detectedFrameworkNames = null;
    // A few probes inspect a bounded prefix. Give them the same order used by full-hash catch-up.
    const frameworkNames = this.ensureDetectedFrameworks(options?.rebuild ? [...files].sort() : files);
    options?.rebuild?.onFrameworks(frameworkNames);
    errors.push(...this.frameworkDetectionErrors);
    const frameworkDetectionMs = performance.now() - frameworkDetectionStarted;

    // Pre-scan C/C++/ObjC files for project-wide #define macro names so
    // isMisparsedFunction can filter cross-file macro misparses (macro
    // defined in header A, used in file B → tree-sitter has no
    // preprocessor and would otherwise emit a fake function node in B).
    const macroScanStarted = performance.now();
    this.globalMacroNames = null;
    this.globalBodylessMacroNames = null;
    this.globalMacroDefinitions = null;
    this.globalMacroPerFile = null;
    this.macroCacheUnchangedPayloadHash = null;
    const globalMacroNames = await this.ensureGlobalMacroNames(files, verbose ? log : undefined, options?.rebuild?.onMacroContext);
    const globalBodylessMacroNames = this.globalBodylessMacroNames!;
    const globalMacroDefinitions = this.globalMacroDefinitions!;
    const macroScanMs = performance.now() - macroScanStarted;

    if (signal?.aborted) {
      return {
        success: false,
        filesIndexed: 0,
        filesSkipped: 0,
        filesErrored: 0,
        nodesCreated: 0,
        edgesCreated: 0,
        errors: [{ message: 'Aborted', severity: 'error' }],
        durationMs: Date.now() - startTime,
      };
    }

    // Phase 2: Parse files in a worker thread (keeps main thread unblocked for UI)
    const total = files.length;
    let processed = 0;

    // Emit parsing phase immediately so the progress bar appears during worker setup.
    // The yield lets the shimmer worker flush the phase transition to stdout before
    // the main thread starts synchronous grammar detection work.
    onProgress?.({
      phase: 'parsing',
      current: 0,
      total,
    });
    await new Promise(resolve => setImmediate(resolve));

    // Detect needed languages and load grammars in the parse worker
    const neededLanguages = [...new Set(files.map((f) => detectLanguage(f)))];
    // .h files default to 'c' but may be C++ or Objective-C — ensure both grammars are loaded when c is needed
    if (neededLanguages.includes('c')) {
      if (!neededLanguages.includes('cpp')) neededLanguages.push('cpp');
      if (!neededLanguages.includes('objc') && isLanguageEnabled('objc')) neededLanguages.push('objc');
    }

    // Try to use a worker thread for parsing (keeps main thread unblocked for UI).
    // Falls back to in-process parsing if the compiled worker is unavailable (e.g. tests).
    const parseWorkerPath = path.join(__dirname, 'parse-worker.js');
    const useWorker = fs.existsSync(parseWorkerPath);
    let WorkerClass: typeof import('worker_threads').Worker | null = null;
    // Pre-read grammar WASM bytes once so every (re)spawn loads grammars from
    // memory instead of re-reading from disk — on slow storage each respawn's
    // grammar re-read otherwise amplifies the very I/O contention that caused
    // the respawn (#1231). Best-effort: a missing language falls back to the
    // worker's own disk read. Reused across spawns by closure.
    let grammarBuffers: Record<string, Uint8Array> | undefined;

    if (useWorker) {
      const { Worker } = await import('worker_threads');
      WorkerClass = Worker;
      try {
        grammarBuffers = await readGrammarWasmBytes(neededLanguages);
      } catch {
        grammarBuffers = undefined; // best-effort — worker reads from disk
      }
    } else {
      // In-process fallback: load grammars locally
      await loadGrammarsForLanguages(neededLanguages);
    }

    let parsePool: ParseWorkerPool | null = null;
    if (useWorker) {
      const cpuCount =
        typeof os.availableParallelism === 'function'
          ? os.availableParallelism()
          : os.cpus().length;
      const requestedPoolSize = resolveParsePoolSize(
        process.env.CODEGRAPH_PARSE_WORKERS,
        cpuCount
      );
      // Worker startup and grammar compilation dominate tiny repositories.
      // Preserve explicit overrides, but keep the automatic path conservative
      // until there is enough work to amortize a full pool.
      const hasExplicitPoolSize =
        process.env.CODEGRAPH_PARSE_WORKERS !== undefined &&
        process.env.CODEGRAPH_PARSE_WORKERS !== '';
      const poolSize = hasExplicitPoolSize
        ? requestedPoolSize
        : files.length < 32
          ? 1
          : files.length < 128
            ? Math.min(4, requestedPoolSize)
            : requestedPoolSize;
      parsePool = new ParseWorkerPool({
        languages: neededLanguages,
        size: poolSize,
        workerScriptPath: parseWorkerPath,
        recycleInterval: WORKER_RECYCLE_INTERVAL,
        parseTimeoutMs: PARSE_TIMEOUT_MS,
        log,
        grammarBuffers,
        macroNames: [...globalMacroNames],
        bodylessMacroNames: [...globalBodylessMacroNames],
        macroDefinitions: globalMacroDefinitions,
      });
      parsePool.prewarm();
      log(`Parse worker pool: ${poolSize} worker(s)`);
    }

    const storeWorkerPath = path.join(__dirname, 'store-worker.js');
    let storeWriter: StoreWriter | null = null;
    if (
      storeWriterOpts &&
      storeWriterOpts.useWorker &&
      process.env.CODEGRAPH_NO_STORE_WORKER !== '1' &&
      fs.existsSync(storeWorkerPath)
    ) {
      storeWriter = new StoreWriter(
        storeWorkerPath,
        storeWriterOpts.dbPath,
        storeWriterOpts.fastInit
      );
      log('Store writer thread active');
    }
    const STORE_WRITER_WINDOW = 64;

    // --- Worker lifecycle management ---
    // The worker can crash (OOM in WASM) or hang on pathological files.
    // We track pending parse promises and handle both cases:
    //   - Timeout: the base timer marks the job late and arms a hard-kill
    //     backstop; a late result that arrives in the grace window is
    //     ACCEPTED (the main thread was stalled, not the parse — #1231).
    //     Only a worker silent past the full window is killed + the request
    //     rejected and re-attempted in the retry pass.
    //   - Crash: reject all pending promises, restart for remaining files
    let parseWorker: import('worker_threads').Worker | null = null;
    let nextId = 0;
    let workerParseCount = 0;
    const pendingParses = new Map<number, {
      resolve: (result: ExtractionResult) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
      /** The base timer fired with no result yet — accept a late result, kill at the backstop. */
      timerExpired: boolean;
      hardKillTimer?: ReturnType<typeof setTimeout>;
      /** Full budget for this parse (base timeout + size scaling), for late-result logging. */
      budgetMs?: number;
      filePath: string;
    }>();

    function rejectAllPending(reason: string): void {
      for (const [id, pending] of pendingParses) {
        clearTimeout(pending.timer);
        if (pending.hardKillTimer) clearTimeout(pending.hardKillTimer);
        pendingParses.delete(id);
        pending.reject(new Error(reason));
      }
    }

    function attachWorkerHandlers(w: import('worker_threads').Worker): void {
      w.on('message', (msg: { type: string; id?: number; result?: ExtractionResult; parseMs?: number }) => {
        if (msg.type === 'parse-result' && msg.id !== undefined) {
          const pending = pendingParses.get(msg.id);
          if (!pending) return; // stale (post-recycle / already settled)
          pendingParses.delete(msg.id);
          clearTimeout(pending.timer);
          if (pending.hardKillTimer) clearTimeout(pending.hardKillTimer);
          if (pending.timerExpired) {
            // The base timer fired before this result was processed. That almost
            // always means the MAIN THREAD was stalled (sync SQLite store on
            // slow disks) while the parse itself finished long ago — the worker's
            // own clock (parseMs) tells the two apart. Either way the result is
            // here and valid: accept it instead of the old behaviour (kill worker
            // + reject), which turned every main-thread stall into false
            // timeouts and dropped files (#1231).
            const parseMs = typeof msg.parseMs === 'number' ? Math.round(msg.parseMs) : undefined;
            const detail = parseMs === undefined
              ? ''
              : parseMs < (pending.budgetMs ?? PARSE_TIMEOUT_MS)
                ? ` (parse took ${parseMs}ms in-worker — the main thread was stalled, not the parse)`
                : ` (parse genuinely took ${parseMs}ms)`;
            log(`Late parse-result accepted: ${pending.filePath}${detail}`);
          }
          pending.resolve(msg.result!);
        }
      });

      w.on('error', (err) => {
        logWarn('Parse worker error', { error: err.message });
        rejectAllPending(`Worker error: ${err.message}`);
      });

      w.on('exit', (code) => {
        if (code !== 0 && pendingParses.size > 0) {
          logWarn('Parse worker exited unexpectedly', { code });
          rejectAllPending(`Worker exited with code ${code}`);
        }
        // Clear reference so we know to respawn, reset count so
        // the fresh worker gets a full cycle before recycling.
        if (parseWorker === w) {
          parseWorker = null;
          workerParseCount = 0;
        }
      });
    }

    async function ensureWorker(): Promise<import('worker_threads').Worker> {
      if (parseWorker) return parseWorker;
      log('Spawning new parse worker...');
      parseWorker = new WorkerClass!(parseWorkerPath, { env: languageScopeWorkerEnv() });
      attachWorkerHandlers(parseWorker);

      // Load grammars in the new worker. grammarBuffers (pre-read above) make
      // this a memory load instead of a per-spawn disk read.
      await new Promise<void>((resolve, reject) => {
        parseWorker!.once('message', (msg: { type: string }) => {
          if (msg.type === 'grammars-loaded') resolve();
          else reject(new Error(`Unexpected message: ${msg.type}`));
        });
        parseWorker!.postMessage({ type: 'load-grammars', languages: neededLanguages, grammarBuffers });
      });

      // Send project-wide macro names once to the new worker. On
      // recycle/crash the worker is destroyed and ensureWorker() respawns,
      // so this re-sends automatically. Sending once (rather than with
      // every parse message) avoids serializing 10k+ names per file.
      if (globalMacroNames.size > 0 || globalBodylessMacroNames.size > 0) {
        await new Promise<void>((resolve, reject) => {
          parseWorker!.once('message', (msg: { type: string }) => {
            if (msg.type === 'global-macros-set') resolve();
            else reject(new Error(`Unexpected message: ${msg.type}`));
          });
          parseWorker!.postMessage({
            type: 'set-global-macros',
            macroNames: [...globalMacroNames],
            bodylessMacroNames: [...globalBodylessMacroNames],
            macroDefinitions: globalMacroDefinitions,
          });
        });
      }

      return parseWorker;
    }

    if (WorkerClass && !parsePool) {
      await ensureWorker();
    }

    /**
     * Recycle the worker thread to reclaim WASM memory.
     * Terminates the current worker and clears the reference so
     * ensureWorker() will spawn a fresh one on the next call.
     */
    function recycleWorker(): void {
      if (parsePool) {
        parsePool.recycleAll();
        return;
      }
      if (!parseWorker) return;
      log(`Recycling worker after ${workerParseCount} parses (heap: ${Math.round(process.memoryUsage().rss / 1024 / 1024)}MB RSS)`);
      const w = parseWorker;
      parseWorker = null;
      workerParseCount = 0;
      // Fire-and-forget: worker.terminate() can hang if WASM is stuck
      w.terminate().catch(() => {});
    }

    async function requestParse(
      filePath: string,
      content: string,
      skipDeclarationMacroRecovery = false,
    ): Promise<ExtractionResult> {
      if (parsePool) {
        return parsePool.requestParse({
          filePath,
          content,
          language: detectLanguage(filePath, content),
          frameworkNames,
          skipDeclarationMacroRecovery,
        });
      }
      if (!WorkerClass) {
        // In-process fallback
        return extractFromSource(
          filePath,
          content,
          detectLanguage(filePath, content),
          frameworkNames,
          globalMacroNames,
          globalBodylessMacroNames,
          skipDeclarationMacroRecovery ? undefined : globalMacroDefinitions,
        );
      }

      // Recycle the worker before the next parse if we've hit the threshold.
      // This destroys the WASM linear memory (which can grow but never shrink)
      // and starts a fresh worker with a clean heap.
      if (workerParseCount >= WORKER_RECYCLE_INTERVAL) {
        await recycleWorker();
      }

      const worker = await ensureWorker();
      const id = nextId++;
      workerParseCount++;

      const budget = computeParseTimeoutBudget(PARSE_TIMEOUT_MS, content.length);
      const { timeoutMs, graceMs, hardKillMs } = budget;

      return new Promise<ExtractionResult>((resolve, reject) => {
        const entry = { resolve, reject, timer: null as unknown as ReturnType<typeof setTimeout>, timerExpired: false, budgetMs: timeoutMs, filePath, hardKillTimer: undefined as ReturnType<typeof setTimeout> | undefined };

        // Base timer: does NOT prove the parse is still running. After a long
        // synchronous main-thread stretch (the SQLite store on slow disks),
        // Node services the timers phase before the poll phase, so this fires
        // BEFORE an already-delivered `parse-result` is processed. Mark the
        // job late (a result that shows up is accepted in attachWorkerHandlers)
        // and arm the hard-kill backstop for a worker that's genuinely hung.
        const timer = setTimeout(() => {
          if (!pendingParses.has(id)) return;
          log(`TIMEOUT: ${filePath} exceeded ${timeoutMs}ms with no result — waiting up to ${graceMs}ms more for a late result before killing the worker`);
          entry.timerExpired = true;
          entry.hardKillTimer = setTimeout(() => {
            if (!pendingParses.has(id)) return;
            log(`TIMEOUT: ${filePath} got no result after ${hardKillMs}ms — killing worker`);
            pendingParses.delete(id);
            // Reject FIRST — worker.terminate() can hang if WASM is stuck
            parseWorker = null;
            workerParseCount = 0;
            reject(new Error(`Parse timed out after ${hardKillMs}ms`));
            // Fire-and-forget: kill the stuck worker in the background
            worker.terminate().catch(() => {});
          }, graceMs);
          entry.hardKillTimer.unref?.();
        }, timeoutMs);
        timer.unref?.();
        entry.timer = timer;

        pendingParses.set(id, entry);
        worker.postMessage({
          type: 'parse',
          id,
          filePath,
          content,
          frameworkNames,
          skipDeclarationMacroRecovery,
        });
      });
    }

    interface FileInput {
      filePath: string;
      fullPath: string | null;
      stats: fs.Stats | null;
      error: Error | null;
    }
    // Only small stat records are prefetched in batches. File contents are read
    // after the pipeline reserves their space, not ten unbounded reads ahead.
    async function* inputs(rootDir: string): AsyncGenerator<WeightedInput<FileInput>> {
      for (let i = 0; i < files.length && !signal?.aborted; i += FILE_IO_BATCH_SIZE) {
        const batch = await Promise.all(files.slice(i, i + FILE_IO_BATCH_SIZE).map(async (filePath): Promise<FileInput> => {
          const started = performance.now();
          try {
            const fullPath = validatePathWithinRoot(rootDir, filePath, !!options?.rebuild);
            if (!fullPath) {
              logWarn('Path traversal blocked in batch reader', { filePath });
              throw new Error('Path traversal blocked');
            }
            const stats = await fsp.stat(fullPath);
            if (options?.rebuild && stats.isDirectory()) {
              return { filePath, fullPath: null, stats, error: null };
            }
            return { filePath, fullPath, stats, error: null };
          } catch (error) {
            return { filePath, fullPath: null, stats: null, error: error as Error };
          } finally {
            fileReadSumMs += performance.now() - started;
          }
        }));
        for (const item of batch) {
          // Reserve for both UTF-16 source and likely graph expansion before
          // dispatch; completion replaces this with a result-based estimate.
          yield { value: item, estimatedBytes: Math.max(32 * 1024, (item.stats?.size ?? 0) * 16) };
        }
      }
    }

    const parseBufferBudget = resolveParseBufferBudget(
      memoryBudgetBytes(), getHeapStatistics().heap_size_limit - process.memoryUsage().heapUsed,
    );
    const parsedFiles = orderedParallelMap(inputs(this.rootDir), async (item) => {
      let content: string | null = null;
      let readError = item.error;
      if (item.fullPath && !readError && !signal?.aborted) {
        const started = performance.now();
        try { content = await fsp.readFile(item.fullPath, 'utf-8'); }
        catch (error) { readError = error as Error; }
        finally { fileReadSumMs += performance.now() - started; }
      }
      const value = { filePath: item.filePath, content, stats: item.stats, error: readError };
      if (readError || content === null || item.stats === null || signal?.aborted) {
        return { ...value, result: null as ExtractionResult | null, parseError: null as unknown };
      }
      if (item.stats.size > FILE_SIZE_WARN_THRESHOLD) {
        logWarn(`Large file may take longer to parse: ${item.filePath} (${(item.stats.size / 1024 / 1024).toFixed(1)}MB)`);
      }
      try {
        const result = await requestParse(item.filePath, content);
        return { ...value, result, parseError: null as unknown };
      } catch (parseError) {
        return { ...value, result: null as ExtractionResult | null, parseError };
      }
    }, {
      maxPending: (parsePool?.size ?? 1) * 4,
      maxBuffered: parsePool && parsePool.size > 1 ? parsePool.size * 128 : undefined,
      maxEstimatedBytes: parseBufferBudget,
      estimateResultBytes: (item) => estimateExtractionBytes(item.content, item.result),
      signal,
      metrics: pipelineMetrics,
    });

    try {
      const pipelineStarted = performance.now();
      // The iterator refills lookahead after each write, without a batch-wide
      // parse barrier. Its output order is independent of worker completion.
      for await (const { filePath, content, stats, error, result, parseError } of parsedFiles) {
        if (signal?.aborted) break;
        const storeAdmissionStarted = performance.now();
        try {
          // Report the next file admitted to storage in discovery order.
          onProgress?.({
            phase: 'parsing',
            current: processed,
            total,
            currentFile: filePath,
          });

          if (error || content === null || stats === null) {
            processed++;
            if (options?.rebuild && (stats?.isDirectory() || unreadableSource(error).kind === 'missing' ||
                (error as NodeJS.ErrnoException | null)?.code === 'EISDIR')) {
              filesSkipped++;
              continue;
            }
            filesErrored++;
            errors.push({
              message: `Failed to read file: ${error instanceof Error ? error.message : String(error)}`,
              filePath,
              severity: 'error',
              code: 'read_error',
            });
            continue;
          }

          if (parseError || !result) {
            processed++;
            filesErrored++;
            errors.push({
              message: parseError instanceof Error ? parseError.message : String(parseError),
              filePath,
              severity: 'error',
              code: 'parse_error',
            });
            continue;
          }

          processed++;
          accumulateExtractionTimings(extractionTimingTotals, result.timings);

          if (signal?.aborted) break;

          // Fresh node:sqlite builds post a pre-filtered bundle to the dedicated
          // writer. Other paths retain the existing main-connection store.
          if (result.nodes.length > 0 || result.errors.length === 0) {
            const language = detectLanguage(filePath, content);
            if (storeWriter) {
              storeWriter.send(
                this.buildFreshStoreBundle(
                  filePath,
                  content,
                  language,
                  stats,
                  result
                )
              );
              // The worker owns a structured clone until ack. Bound that queue
              // too, so releasing parse reservations cannot hide a writer backlog.
              await storeWriter.waitBelow(STORE_WRITER_WINDOW, parseBufferBudget);
            } else if (storeWriterOpts) {
              this.queries.storeFileBundle(
                this.buildFreshStoreBundle(
                  filePath,
                  content,
                  language,
                  stats,
                  result
                )
              );
            } else {
              this.storeExtractionResult(filePath, content, language, stats, result, options);
            }
            // A callback can start checkpointing immediately. Drain queued
            // worker writes BEFORE invoking it so truncation runs with every
            // writer parked. Fast init has no WAL callback and keeps its queue.
            if (storeWriter && walBackpressure) await storeWriter.drain();
            const bp = walBackpressure?.();
            if (bp) await bp;
          }

          if (result.errors.length > 0) {
            for (const err of result.errors) {
              if (!err.filePath) err.filePath = filePath;
            }
            errors.push(...result.errors);
          }

          if (result.nodes.length > 0) {
            filesIndexed++;
            totalNodes += result.nodes.length;
            totalEdges += result.edges.length;
          } else if (result.errors.some((e) => e.severity === 'error')) {
            filesErrored++;
          } else {
            // Files with no symbols but no errors (yaml, twig, properties) are
            // tracked at the file level — count them as indexed so the CLI
            // doesn't misleadingly report "No files found to index".
            const lang = detectLanguage(filePath, content);
            if (isFileLevelOnlyLanguage(lang)) {
              filesIndexed++;
            } else {
              filesSkipped++;
            }
          }
        } finally {
          storeAdmissionMs += performance.now() - storeAdmissionStarted;
        }
      }
      parsePipelineMs = performance.now() - pipelineStarted;
      if (signal?.aborted) {
        return {
          success: false, filesIndexed, filesSkipped, filesErrored,
          nodesCreated: totalNodes, edgesCreated: totalEdges,
          errors: [{ message: 'Aborted', severity: 'error' }, ...errors],
          durationMs: Date.now() - startTime,
        };
      }

    // The worker applies queued bundles in message order. Close its connection
    // before retries and resolution return to the main database connection.
    if (storeWriter) {
      try {
        await storeWriter.drain();
      } finally {
        await storeWriter.close();
        storeWriter = null;
      }
    }

    // Report 100% so the progress bar doesn't hang at 99%
    onProgress?.({
      phase: 'parsing',
      current: total,
      total,
    });

    // Yield so the shimmer worker's buffered stdout writes can flush.
    // Worker thread stdout is proxied through the main thread's event loop,
    // so synchronous work here blocks the animation from rendering.
    await new Promise(resolve => setImmediate(resolve));

    // Retry pass: files that failed due to WASM runtime corruption may succeed
    // on a fresh worker. Recycle before each attempt so every file gets an
    // uncontaminated parser/runtime state.
    const retryableErrors = errors.filter(
      (e) => e.code === 'parse_error' && e.filePath &&
        isRetryableParseWorkerError(e.message)
    );

    if (retryableErrors.length > 0 && (parsePool || WorkerClass)) {
      log(`Retrying ${retryableErrors.length} files that failed due to worker/WASM runtime errors...`);

      const stillFailing: typeof retryableErrors = [];

      for (const errEntry of retryableErrors) {
        const filePath = errEntry.filePath!;
        if (signal?.aborted) break;

        // Fresh worker for every retry — maximum WASM headroom
        recycleWorker();

        let content: string;
        try {
          const fullPath = validatePathWithinRoot(this.rootDir, filePath);
          if (!fullPath) continue;
          content = await fsp.readFile(fullPath, 'utf-8');
        } catch {
          continue;
        }

        let result: ExtractionResult;
        try {
          // The first attempt already failed in a fresh isolated auxiliary
          // parser. Preserve the primary AST on retry by omitting optional
          // declaration-macro replay.
          result = await requestParse(filePath, content, true);
        } catch {
          stillFailing.push(errEntry);
          continue;
        }

        if (result.nodes.length > 0 || result.errors.length === 0) {
          const degradation = replaceWithDeclarationMacroRecoverySkipped(
            errors,
            errEntry,
            filePath,
            false,
          );
          // Store the same diagnostic on the file record as well as in the
          // top-level IndexResult, so SDK file inspection and persisted index
          // completeness agree about this file's reduced coverage.
          result.errors.push(degradation);
          const language = detectLanguage(filePath, content);
          const stats = await fsp.stat(path.join(this.rootDir, filePath));
          if (storeWriterOpts) {
            this.queries.storeFileBundle(
              this.buildFreshStoreBundle(filePath, content, language, stats, result)
            );
          } else {
            this.storeExtractionResult(filePath, content, language, stats, result, options);
          }
          const bp = walBackpressure?.();
          if (bp) await bp;

          filesErrored--;
          filesIndexed++;
          totalNodes += result.nodes.length;
          totalEdges += result.edges.length;
          accumulateExtractionTimings(extractionTimingTotals, result.timings);
          log(
            `Retry base-only OK: ${filePath} (${result.nodes.length} nodes; ` +
            `declaration-macro recovery skipped, coverage incomplete)`
          );
        }
      }

      // Last resort: for files that still crash on a clean worker, strip
      // comment-only lines to reduce WASM memory pressure. Many compiler
      // test files are 90%+ comments (CHECK directives) that don't contribute
      // code nodes but consume parser memory.
      if (stillFailing.length > 0) {
        log(`${stillFailing.length} files still failing — retrying with comments stripped...`);

        for (const errEntry of stillFailing) {
          const filePath = errEntry.filePath!;
          if (signal?.aborted) break;

          recycleWorker();

          let fullContent: string;
          try {
            const fullPath = validatePathWithinRoot(this.rootDir, filePath);
            if (!fullPath) continue;
            fullContent = await fsp.readFile(fullPath, 'utf-8');
          } catch {
            continue;
          }

          // Strip lines that are entirely comments (preserving line numbers
          // by replacing with empty lines so node positions stay correct)
          const stripped = fullContent
            .split('\n')
            .map(line => /^\s*\/\//.test(line) ? '' : line)
            .join('\n');
          if (stripped === fullContent) {
            continue;
          }

          let result: ExtractionResult;
          try {
            result = await requestParse(filePath, stripped, true);
          } catch {
            continue;
          }

          if (result.nodes.length > 0 || result.errors.length === 0) {
            const degradation = replaceWithDeclarationMacroRecoverySkipped(
              errors,
              errEntry,
              filePath,
              true,
            );
            result.errors.push(degradation);
            const language = detectLanguage(filePath, fullContent);
            const stats = await fsp.stat(path.join(this.rootDir, filePath));
            if (storeWriterOpts) {
              this.queries.storeFileBundle(
                this.buildFreshStoreBundle(filePath, fullContent, language, stats, result)
              );
            } else {
              this.storeExtractionResult(filePath, fullContent, language, stats, result, options);
            }
            const bp = walBackpressure?.();
            if (bp) await bp;

            filesErrored--;
            filesIndexed++;
            totalNodes += result.nodes.length;
            totalEdges += result.edges.length;
            accumulateExtractionTimings(extractionTimingTotals, result.timings);
            log(
              `Retry (comments stripped, base-only) OK: ${filePath} ` +
              `(${result.nodes.length} nodes; declaration-macro recovery skipped, ` +
              `coverage incomplete)`
            );
          }
        }
      }
    }

    log(
      `Index phases: scan=${Math.round(scanMs)}ms ` +
      `framework=${Math.round(frameworkDetectionMs)}ms ` +
      `macroScan=${Math.round(macroScanMs)}ms ` +
      `readSum=${Math.round(fileReadSumMs)}ms ` +
      `parsePipeline=${Math.round(parsePipelineMs)}ms ` +
      `storeAdmission=${Math.round(storeAdmissionMs)}ms ` +
      `bufferBudgetMB=${Math.floor(parseBufferBudget / 1024 / 1024)} ` +
      `peakBufferedFiles=${pipelineMetrics.peakPending} ` +
      `peakEstimatedBufferMB=${Math.ceil(pipelineMetrics.peakEstimatedBytes / 1024 / 1024)}`,
    );
    const extractionTimingSummary = formatExtractionTimings(extractionTimingTotals);
    if (extractionTimingSummary) log(`Extraction totals: ${extractionTimingSummary}`);

    if (options?.reconcile && !signal?.aborted) {
      const currentFiles = new Set(files);
      for (const tracked of this.queries.getAllFiles()) {
        if (!currentFiles.has(tracked.path)) {
          this.queries.deleteFile(tracked.path);
          const bp = walBackpressure?.();
          if (bp) await bp;
        }
      }
    }

    // Persist deterministic parse-timeout records so subsequent unchanged syncs
    // skip re-hanging on the exact same unparseable file until it is edited.
    if (!signal?.aborted) {
      const recordedTimeouts = new Set<string>();
      for (const err of errors) {
        if (err.filePath && err.severity === 'error' && isParseTimeoutMessage(err.message)) {
          if (!recordedTimeouts.has(err.filePath) && !this.queries.getFileByPath(err.filePath)) {
            recordedTimeouts.add(err.filePath);
            recordTimeoutSkipFromDisk(this.queries, this.rootDir, err.filePath, err.message);
          }
        }
      }
      if (filesErrored <= recordedTimeouts.size && preIndexGitEpoch) {
        saveGitSyncEpoch(this.queries, preIndexGitEpoch);
      }
      if (
        filesErrored === 0 &&
        this.globalMacroPerFile &&
        this.globalMacroNames &&
        this.globalBodylessMacroNames &&
        this.globalMacroDefinitions
      ) {
        saveMacroCache(this.rootDir, this.queries.getAllFiles(), this.globalMacroPerFile, {
          names: this.globalMacroNames,
          bodyless: this.globalBodylessMacroNames,
          definitions: this.globalMacroDefinitions,
        });
      }
    }

    return {
      success: filesIndexed > 0 || errors.filter((e) => e.severity === 'error').length === 0,
      filesIndexed,
      filesSkipped,
      filesErrored,
      nodesCreated: totalNodes,
      edgesCreated: totalEdges,
      errors,
      durationMs: Date.now() - startTime,
    };
    } finally {
      // Covers success, abort and any unexpected store/parse exception. Worker
      // lifetimes must never outlive the indexing call or hold the DB open.
      rejectAllPending('Indexing complete');
      if (storeWriter) await storeWriter.close();
      if (parsePool) await parsePool.destroy();
      if (parseWorker) {
        (parseWorker as import('worker_threads').Worker)
          .terminate()
          .catch(() => {});
      }
    }
  }

  /**
   * Index specific files
   */
  async indexFiles(filePaths: string[]): Promise<IndexResult> {
    return withLanguageScope(() => this.indexFilesInScope(filePaths));
  }

  private async indexFilesInScope(filePaths: string[]): Promise<IndexResult> {
    const startTime = Date.now();
    const errors: ExtractionError[] = [];
    let filesIndexed = 0;
    let filesSkipped = 0;
    let filesErrored = 0;
    let totalNodes = 0;
    let totalEdges = 0;

    for (const filePath of filePaths) {
      if (!isSourceFile(filePath)) {
        filesSkipped++;
        continue;
      }
      const result = await this.indexFile(filePath);

      if (result.errors.length > 0) {
        errors.push(...result.errors);
      }

      if (result.nodes.length > 0) {
        filesIndexed++;
        totalNodes += result.nodes.length;
        totalEdges += result.edges.length;
      } else if (result.errors.some((e) => e.severity === 'error')) {
        filesErrored++;
      } else {
        const tracked = this.queries.getFileByPath(filePath);
        if (tracked && isFileLevelOnlyLanguage(tracked.language)) {
          filesIndexed++;
        } else {
          filesSkipped++;
        }
      }
    }

    return {
      success: filesIndexed > 0 || errors.filter((e) => e.severity === 'error').length === 0,
      complete: filesErrored === 0 && !errors.some(error => error.severity === 'error') && !hasDeclarationMacroRecoverySkipped(errors),
      filesIndexed,
      filesSkipped,
      filesErrored,
      nodesCreated: totalNodes,
      edgesCreated: totalEdges,
      errors,
      durationMs: Date.now() - startTime,
    };
  }

  /**
   * Index a single file
   */
  async indexFile(relativePath: string, options?: { force?: boolean }): Promise<SingleFileIndexResult> {
    return withLanguageScope(() => this.indexFileInScope(relativePath, options));
  }

  private async indexFileInScope(relativePath: string, options?: { force?: boolean }): Promise<SingleFileIndexResult> {
    // Canonicalize at the public entry: CLI/watcher/sync callers may pass a
    // logical symlink path. The file is stored under its canonical
    // (realpath-relative) path so the same physical file is indexed once.
    relativePath = canonicalFilePath(this.rootDir, relativePath);
    const fullPath = validatePathWithinRoot(this.rootDir, relativePath);

    if (!fullPath) {
      return {
        nodes: [],
        edges: [],
        unresolvedReferences: [],
        errors: [{ message: `Path traversal blocked: ${relativePath}`, filePath: relativePath, severity: 'error', code: 'path_traversal' }],
        durationMs: 0,
        stored: false,
      };
    }

    if (!isSourceFile(relativePath)) {
      return { nodes: [], edges: [], unresolvedReferences: [], errors: [], durationMs: 0, stored: false };
    }

    // Read file content and stats
    let content: string;
    let stats: fs.Stats;
    try {
      stats = await fsp.stat(fullPath);
      content = await fsp.readFile(fullPath, 'utf-8');
    } catch (error) {
      return {
        nodes: [],
        edges: [],
        unresolvedReferences: [],
        errors: [
          {
            message: `Failed to read file: ${error instanceof Error ? error.message : String(error)}`,
            filePath: relativePath,
            severity: 'error',
            code: 'read_error',
          },
        ],
        durationMs: 0,
        stored: false,
      };
    }

    return this.indexFileWithContent(relativePath, content, stats, options);
  }

  /**
   * Index a single file with pre-read content and stats.
   * Used by the parallel batch reader to avoid redundant file I/O.
   */
  async indexFileWithContent(
    relativePath: string,
    content: string,
    stats: fs.Stats,
    options?: { force?: boolean }
  ): Promise<SingleFileIndexResult> {
    return withLanguageScope(() => this.indexFileWithContentInScope(relativePath, content, stats, options));
  }

  private async indexFileWithContentInScope(
    relativePath: string,
    content: string,
    stats: fs.Stats,
    options?: { force?: boolean },
  ): Promise<SingleFileIndexResult> {
    relativePath = canonicalFilePath(this.rootDir, relativePath);
    // Prevent path traversal
    const fullPath = validatePathWithinRoot(this.rootDir, relativePath);
    if (!fullPath) {
      logWarn('Path traversal blocked in indexFileWithContent', { relativePath });
      return {
        nodes: [],
        edges: [],
        unresolvedReferences: [],
        errors: [{ message: 'Path traversal blocked', filePath: relativePath, severity: 'error', code: 'path_traversal' }],
        durationMs: 0,
        stored: false,
      };
    }

    if (stats.size > FILE_SIZE_WARN_THRESHOLD) {
      logWarn(`Large file may take longer to parse: ${relativePath} (${(stats.size / 1024 / 1024).toFixed(1)}MB)`);
    }

    // Detect language
    const language = detectLanguage(relativePath, content);
    if (!isLanguageSupported(language) || !isLanguageEnabled(language)) {
      return {
        nodes: [],
        edges: [],
        unresolvedReferences: [],
        errors: [],
        durationMs: 0,
        stored: false,
      };
    }

    // Worker-backed bulk indexing loads grammars inside the workers. Single-file
    // indexing and sync's co-importer recovery run extraction in this process,
    // so they must establish the grammar invariant at their shared entry point.
    if (!isGrammarLoaded(language)) {
      await loadGrammarsForLanguages([language]);
    }

    // Extract from source. Use cached framework names if indexAll has run,
    // otherwise detect on the spot so single-file re-index paths still emit
    // route nodes / middleware / etc.
    const frameworkNames = this.ensureDetectedFrameworks();
    const globalMacroNames = await this.ensureGlobalMacroNames();
    const result = extractFromSource(
      relativePath,
      content,
      language,
      frameworkNames,
      globalMacroNames,
      this.globalBodylessMacroNames ?? undefined,
      this.globalMacroDefinitions ?? undefined,
    );

    // Store in database
    const stored = result.nodes.length > 0 || result.errors.length === 0;
    if (stored) {
      this.storeExtractionResult(relativePath, content, language, stats, result, options);
    }

    return { ...result, stored };
  }

  /**
   * Build the fresh-database payload shared by the main-thread and worker
   * stores. The validation/filtering is centralized so both paths preserve
   * the fork's node fields and reference context identically.
   */
  private buildFreshStoreBundle(
    filePath: string,
    content: string,
    language: Language,
    stats: fs.Stats,
    result: ExtractionResult
  ): StoreBundle {
    const file: FileRecord = {
      path: filePath,
      contentHash: hashContent(content),
      language,
      size: stats.size,
      modifiedAt: stats.mtimeMs,
      indexedAt: Date.now(),
      nodeCount: result.nodes.length,
      errors: result.errors.length > 0 ? result.errors : undefined,
      generated: detectGeneratedFile(filePath, content),
    };
    return finalizeStoreBundle(result, filePath, language, file);
  }

  /** Internal worker entry: reuse exactly the normal replacement/rewiring logic. */
  storeParsedReplacement(request: StoreReplacement): StoreReplacementResult {
    if (request.remove) {
      return { failedSourceFiles: [], resurrectedSourceFiles: this.removeStoredFile(request.filePath) };
    }
    this.syncRewireFailures = [];
    this.syncResurrectedSourceFiles = [];
    const diagnostics = request.diagnostics ? new StoreDiagnostics() : undefined;
    this.storeExtractionResult(request.filePath, request.content, request.language,
      request.stats, request.result, { diagnostics, force: request.force });
    const resurrectedSourceFiles = this.syncResurrectedSourceFiles.length > 0
      ? [...new Set(this.syncResurrectedSourceFiles)]
      : undefined;
    this.syncResurrectedSourceFiles = [];
    return { failedSourceFiles: this.syncRewireFailures, resurrectedSourceFiles, diagnostics };
  }

  private removeStoredFile(filePath: string): string[] {
    const { resurrected, failedSourceFiles } = this.planRewiredEdges(
      this.queries.getIncomingCrossFileEdges(filePath), []);
    if (resurrected.length > 0) {
      this.queries.insertUnresolvedRefsBatch(resurrected);
      for (const ref of resurrected) {
        if (ref.filePath) this.syncResurrectedSourceFiles.push(ref.filePath);
      }
    }
    this.queries.deleteFile(filePath, rewireRecoveryMetadata(failedSourceFiles));
    this.syncRewireFailures.push(...failedSourceFiles);
    return [...new Set(resurrected.map(ref => ref.filePath).filter((file): file is string => !!file))];
  }

  private tryRetainFileNodes(filePath: string, language: Language,
    nodes: ExtractionResult['nodes']): boolean {
    if (language !== 'c' && language !== 'cpp') return false;
    const byId = new Map(nodes.map(node => [node.id, node]));
    // Duplicate/foreign IDs retain the original store's insertion semantics.
    if (byId.size !== nodes.length || nodes.some(node => node.filePath !== filePath)) return false;
    const previous = this.queries.getNodesByFile(filePath);
    if (previous.length !== nodes.length || previous.some(old => {
      const next = byId.get(old.id);
      return !next || old.language !== next.language ||
        targetIdentity(old.kind, old.name, old.qualifiedName, old.signature, old.isDeclaration) !==
        targetIdentity(next.kind, next.name, next.qualifiedName, next.signature, next.isDeclaration);
    })) return false;
    this.queries.refreshFileNodes(filePath, nodes);
    return true;
  }

  /**
   * Store extraction result in database.
   *
   * Before deleting old nodes, incoming cross-file edges are snapshotted and
   * then re-wired to new node IDs after insertion (by matching target name +
   * kind). This avoids expensive co-importer re-indexing for the common case
   * where symbols moved position but kept their name and kind.
   */
  private storeExtractionResult(
    filePath: string,
    content: string,
    language: Language,
    stats: Pick<fs.Stats, 'size' | 'mtimeMs'>,
    result: ExtractionResult,
    options?: { force?: boolean; diagnostics?: StoreDiagnostics }
  ): void {
    const detail = options?.diagnostics;
    // Defensive: callers (scan, indexFile, batch reader) already pass canonical
    // paths, but canonicalize once more so getFileByPath/deleteFile/upsertFile key
    // on the canonical path even if a future caller passes a logical symlink path.
    filePath = measureStore(detail, 'canonicalMs', () => canonicalFilePath(this.rootDir, filePath));
    const contentHash = measureStore(detail, 'hashMs', () => hashContent(content));

    // Check if file already exists and hasn't changed. A base-only fallback
    // deliberately stores the current content hash together with an incomplete
    // declaration-macro diagnostic. The next full parse must be allowed to
    // replace that record even though the source bytes are identical.
    const existingFile = measureStore(detail, 'lookupMs', () => this.queries.getFileByPath(filePath));
    const needsDeclarationMacroRecovery = hasDeclarationMacroRecoverySkipped(
      existingFile?.errors,
    );
    if (
      !options?.force &&
      existingFile &&
      existingFile.contentHash === contentHash &&
      !needsDeclarationMacroRecovery
    ) {
      if (detail) detail.skipped++;
      return; // No changes
    }

    measureStore(detail, 'retryStateMs', () =>
      this.syncRetryState?.beforeStore(filePath, contentHash, content, language, result, existingFile));

    // Missing required fields must keep the original filtered-insertion path.
    const rawValidNodes = result.nodes.filter((n) => n.id && n.kind && n.name && n.filePath && n.language);
    const validNodes = filterPersistedExtractionNodes(language, rawValidNodes);
    const retained = !!existingFile && rawValidNodes.length === result.nodes.length &&
      measureStore(detail, 'retainMs', () => this.tryRetainFileNodes(filePath, language, validNodes));
    if (retained && detail) detail.retainedFiles++;

    // Snapshot incoming cross-file edges before deleting old nodes.
    // These are edges from nodes in OTHER files → nodes in THIS file.
    // After re-insertion we'll re-wire them to the new node IDs.
    let rewirePlan: ReturnType<ExtractionOrchestrator['planRewiredEdges']> | undefined;
    if (existingFile && !retained) {
      const savedEdges = measureStore(detail, 'snapshotMs', () => this.queries.getIncomingCrossFileEdges(filePath));
      if (savedEdges.length > 0) {
        rewirePlan = measureStore(detail, 'rewireMs', () => this.planRewiredEdges(savedEdges, validNodes));
      }
      // Preserve source-only recovery before the old edges disappear. Worker
      // replacements include this deletion transaction in their outer commit.
      const recovery = rewirePlan?.failedSourceFiles.length
        ? rewireRecoveryMetadata(rewirePlan.failedSourceFiles) : undefined;
      measureStore(detail, 'deleteMs', () => this.queries.deleteFile(filePath, recovery));
    }

    // Insert nodes
    if (validNodes.length > 0) {
      if (!retained) measureStore(detail, 'nodesMs', () => this.queries.insertNodes(validNodes));
      if (detail) detail.nodeRows += validNodes.length;
    }

    // Filter edges to only reference nodes that were actually inserted
    // (and prune C/C++ leaf `contains` edges when enabled).
    if (result.edges.length > 0) {
      const validEdges = filterPersistedExtractionEdges(language, validNodes, result.edges);
      if (validEdges.length > 0) {
        measureStore(detail, 'edgesMs', () => this.queries.insertEdges(validEdges));
        if (detail) detail.edgeRows += validEdges.length;
      }
    }

    // Insert unresolved references in batch with denormalized filePath/language
    if (result.unresolvedReferences.length > 0) {
      const insertedIds = new Set(validNodes.map((n) => n.id));
      const refsWithContext = result.unresolvedReferences
        .filter((ref) => insertedIds.has(ref.fromNodeId))
        .map((ref) => ({
          ...ref,
          filePath: ref.filePath ?? filePath,
          language: ref.language ?? language,
        }));
      if (refsWithContext.length > 0) {
        measureStore(detail, 'refsMs', () => this.queries.insertUnresolvedRefsBatch(refsWithContext));
        if (detail) detail.refRows += refsWithContext.length;
      }
    }

    // Re-wire saved incoming cross-file edges to new node IDs
    if (rewirePlan) {
      measureStore(detail, 'rewireMs', () => this.applyRewiredEdges(rewirePlan));
    }

    // Insert file record
    const fileRecord: FileRecord = {
      path: filePath,
      contentHash,
      language,
      size: stats.size,
      modifiedAt: stats.mtimeMs,
      indexedAt: Date.now(),
      nodeCount: validNodes.length,
      errors: result.errors.length > 0 ? result.errors : undefined,
      generated: detectGeneratedFile(filePath, content),
    };
    measureStore(detail, 'fileMs', () => this.queries.upsertFile(fileRecord));
    this.syncRetryState?.acknowledgeRewireRecovery(filePath);
    if (detail) detail.files++;
  }

  /**
   * Re-wire saved incoming cross-file edges to new node IDs by matching
   * target identity. Stable IDs alone are insufficient: IDs include a line,
   * not the overload signature, and can be reused by a different declaration.
   * If identity moved, require a unique semantic match. Unmatched stamped
   * edges become pending references, including during fallback re-indexing,
   * so deleting a target can never silently discard the caller's reference.
   */
  private planRewiredEdges(
    savedEdges: SavedCrossFileEdge[],
    newNodes: ExtractionResult['nodes']
  ) {
    const byId = new Map(newNodes.map(node => [node.id, node]));
    const identityIndex = new Map<string, string[]>();
    // Deduplicate IDs just as the node table does, not by spelling: distinct
    // overloads and declarations must remain distinct candidates.
    for (const node of byId.values()) {
      const key = targetIdentity(node.kind, node.name, node.qualifiedName, node.signature, node.isDeclaration);
      const ids = identityIndex.get(key);
      if (ids) ids.push(node.id);
      else identityIndex.set(key, [node.id]);
    }

    const rewired: Array<{
      source: string;
      target: string;
      kind: import('../types').EdgeKind;
      metadata?: Record<string, unknown>;
      line?: number;
      column?: number;
      provenance?: 'tree-sitter' | 'scip' | 'heuristic';
    }> = [];
    const failedSourceFiles = new Set<string>();
    const resurrected: UnresolvedReference[] = [];

    for (const saved of savedEdges) {
      const key = targetIdentity(saved.targetKind, saved.targetName, saved.targetQualifiedName,
        saved.targetSignature, saved.targetIsDeclaration);
      const matches = identityIndex.get(key);
      // An unchanged overload wins even when several identical declarations
      // exist. After a line move, only an unambiguous identity may be rewired.
      const target = matches?.includes(saved.targetId) ? saved.targetId
        : matches?.length === 1 ? matches[0] : undefined;

      if (target) {
        rewired.push({
          source: saved.sourceId,
          target,
          kind: saved.edgeKind as import('../types').EdgeKind,
          metadata: saved.metadata
            ? (JSON.parse(saved.metadata) as Record<string, unknown>)
            : undefined,
          line: saved.line ?? undefined,
          column: saved.col ?? undefined,
          provenance: (saved.provenance as 'tree-sitter' | 'scip' | 'heuristic') ?? undefined,
        });
      } else {
        const classified = classifyUnmatchedCrossFileEdge(saved);
        if (classified.action === 'resurrect') resurrected.push(classified.reference);
        else if (classified.action === 'fallback') failedSourceFiles.add(saved.sourceFilePath);
      }
    }

    return { rewired, resurrected, failedSourceFiles: [...failedSourceFiles] };
  }

  private applyRewiredEdges({ rewired, resurrected, failedSourceFiles }:
    ReturnType<ExtractionOrchestrator['planRewiredEdges']>): void {
    if (rewired.length > 0) {
      this.queries.insertEdges(rewired as import('../types').Edge[]);
    }
    if (resurrected.length > 0) {
      this.queries.insertUnresolvedRefsBatch(resurrected);
      for (const ref of resurrected) {
        if (ref.filePath) this.syncResurrectedSourceFiles.push(ref.filePath);
      }
    }

    if (failedSourceFiles.length > 0) {
      this.syncRewireFailures.push(...failedSourceFiles);
    }
  }

  /**
   * Sync the index with the current file state.
   *
   * Change detection is filesystem-based, never git: a (size, mtime) stat
   * pre-filter skips unchanged files, then a content-hash compare confirms real
   * changes. This works in non-git projects and catches committed changes from
   * `git pull`/`checkout`/`merge`/`rebase` that `git status` cannot see.
   */
  async sync(
    onProgress?: (progress: IndexProgress) => void,
    /**
     * Exact watcher paths. Undefined keeps the full filesystem reconcile as
     * the source of truth for manual sync and uncertain watcher events.
     */
    scopedPaths?: string[],
    verbose?: boolean,
    replaceFileStore?: ReplaceFileStore,
    /** Await WAL backpressure only after a complete store/delete has committed. */
    afterWrite?: () => Promise<void> | null,
    /** Capture legacy macro evidence before the first node mutation. */
    beforeNodeWrite?: () => Promise<void>,
    onScanFallback?: (message: string) => void,
    removalBatch?: RemovalBatchOptions,
    /** Verified catch-up paths must bypass both stat and same-hash shortcuts. */
    forceReindexPaths?: string[],
    prepared?: PreparedExtraction,
  ): Promise<SyncResult> {
    return withLanguageScope(() => this.syncInScope(onProgress, scopedPaths, verbose, replaceFileStore, afterWrite, beforeNodeWrite, onScanFallback, removalBatch, forceReindexPaths, prepared));
  }

  private async syncInScope(
    onProgress?: (progress: IndexProgress) => void,
    scopedPaths?: string[],
    verbose?: boolean,
    replaceFileStore?: ReplaceFileStore,
    afterWrite?: () => Promise<void> | null,
    /** Capture legacy macro evidence before the first node mutation. */
    beforeNodeWrite?: () => Promise<void>,
    onScanFallback?: (message: string) => void,
    removalBatch?: RemovalBatchOptions,
    /** Verified catch-up paths must bypass both stat and same-hash shortcuts. */
    forceReindexPaths?: string[],
    prepared?: PreparedExtraction,
  ): Promise<SyncResult> {
    const forced = new Set(forceReindexPaths);
    await initGrammars(); // Initialize WASM runtime (grammars loaded lazily below)
    const candidate = prepared?.inventory;
    const sameScope = scopedPaths?.length
      ? candidate?.scope?.size === new Set(scopedPaths).size && scopedPaths.every(file => candidate.scope!.has(file))
      : !candidate?.scope || (candidate.gitFastPath === true && forced.size === 0 && prepared?.tracked !== undefined);
    const inventory = sameScope ? candidate : undefined;
    if (!inventory) clearCanonicalCache();
    const startTime = Date.now();
    let filesChecked = 0;
    let filesAdded = 0;
    let filesModified = 0;
    let filesRemoved = 0;
    let filesErrored = 0;
    let nodesUpdated = 0;
    const syncErrors: ExtractionError[] = [];
    const failedFilePaths = new Set<string>();
    // Only successfully stored files belong here. Detection counts above still
    // report every observed add/modify, but downstream resolution must never
    // run against a file whose old index was deliberately retained.
    const changedFilePaths: string[] = [];
    const resurrectedReferenceSourceFiles = new Set<string>();
    this.syncRewireFailures = [];
    this.syncResurrectedSourceFiles = [];
    const log = verbose
      ? (message: string) => console.log(`[sync] ${message}`)
      : (_message: string) => {};
    const diagnostics = verbose ? inventory?.diagnostics ?? new ReconcileDiagnostics() : undefined;
    const reconcileStarted = performance.now();

    onProgress?.({
      phase: 'scanning',
      current: 0,
      total: 0,
    });

    const filesToIndex: string[] = [];
    const fileSizes = new Map<string, number>();
    // === Filesystem reconcile (git-independent) ===
    // The source of truth for "what changed" is the filesystem vs the indexed
    // state — never git. We enumerate the current source files and reconcile
    // each against the DB. A cheap (size, mtime) stat pre-filter skips unchanged
    // files without reading or hashing them, so the expensive read+hash+parse
    // only runs for files that actually changed. This catches edits/adds/deletes
    // whether or not the project uses git, and crucially also catches committed
    // changes from `git pull`/`checkout`/`merge`/`rebase` — which `git status`
    // cannot see, because the working tree is clean afterward.
    let currentFiles: string[];
    // Only a full reconciliation scan can seed project-wide context. Scoped
    // watcher paths must never masquerade as the complete macro/framework list.
    // Keep this snapshot local to this sync, not on the orchestrator.
    let fullProjectFiles: string[] | undefined;
    let allTrackedForGitFast: FileRecord[] | undefined;
    let nextGitEpoch: GitSyncEpoch | undefined = inventory?.nextGitEpoch;
    const timeoutSkips = loadTimeoutSkipMap(this.queries);
    const nativeCapture: RustScanCapture = inventory?.nativeCapture ?? {};
    let trackedFiles: FileRecord[];
    let phaseStarted = diagnostics ? performance.now() : 0;
    if (inventory?.scope) {
      const allTracked = prepared?.tracked ?? this.queries.getAllFiles();
      currentFiles = inventory.paths;
      trackedFiles = allTracked.filter(file => inventory.scope!.has(file.path));
      filesChecked = inventory.gitFastPath ? allTracked.length : inventory.scope.size;
      if (inventory.gitFastPath) {
        allTrackedForGitFast = allTracked;
        if (diagnostics) diagnostics.scope = 'git-fast';
      }
    } else if (scopedPaths && scopedPaths.length > 0) {
      // Watcher paths are already filtered and canonicalized. Validate again
      // at this API boundary so a direct caller cannot make the pre-hash read
      // escape the project root.
      const unique = new Set<string>();
      let safe = true;
      for (const rawPath of scopedPaths) {
        const normalized = normalizePath(rawPath);
        if (!normalized || normalized === '.' || normalized.startsWith('..')) {
          safe = false;
          break;
        }
        if (!validatePathWithinRoot(this.rootDir, normalized)) {
          safe = false;
          break;
        }
        unique.add(canonicalFilePath(this.rootDir, normalized));
      }

      if (safe && unique.size > 0) {
        if (diagnostics) {
          diagnostics.scope = 'scoped';
          diagnostics.scan.mode = 'scoped';
        }
        const paths = [...unique];
        currentFiles = paths.filter((filePath) => {
          if (!isSourceFile(filePath)) return false;
          if (diagnostics) diagnostics.counts.existsChecks++;
          return fs.existsSync(path.join(this.rootDir, filePath));
        });
        if (diagnostics) {
          diagnostics.phases.enumerateMs = performance.now() - phaseStarted;
          diagnostics.scan.sourceFiles = currentFiles.length;
          phaseStarted = performance.now();
        }
        trackedFiles = [];
        for (const filePath of paths) {
          const tracked = this.queries.getFileByPath(filePath);
          if (tracked) trackedFiles.push(tracked);
        }
        // Count examined paths, including deletions, so a successful scoped
        // delete cannot resemble the zero-shape used for lock contention.
        filesChecked = paths.length;
      } else {
        if (diagnostics) diagnostics.scope = 'full-fallback';
        currentFiles = await scanDirectoryAsync(this.rootDir, undefined, diagnostics?.scan, nativeCapture);
        fullProjectFiles = currentFiles;
        if (diagnostics) {
          diagnostics.phases.enumerateMs = performance.now() - phaseStarted;
          phaseStarted = performance.now();
        }
        trackedFiles = this.queries.getAllFiles();
        filesChecked = currentFiles.length;
      }
    } else if (inventory) {
      currentFiles = inventory.paths;
      fullProjectFiles = currentFiles;
      if (diagnostics) phaseStarted = performance.now();
      trackedFiles = prepared?.tracked ?? this.queries.getAllFiles();
      filesChecked = currentFiles.length;
    } else {
      const allTracked = prepared?.tracked ?? this.queries.getAllFiles();
      const planning = planGitSyncWithEpoch(
        this.rootDir,
        this.queries,
        allTracked,
        timeoutSkips,
        hasCodegraphIgnoreNegation(this.rootDir),
        () => buildDefaultIgnore(this.rootDir),
        diagnostics?.scan,
        forced.size === 0 && !prepared?.disallowGitFast,
      );
      if (planning.plan) {
        currentFiles = planning.plan.existingPaths;
        trackedFiles = allTracked.filter(file => planning.plan!.scope.has(file.path));
        filesChecked = allTracked.length;
        allTrackedForGitFast = allTracked;
        nextGitEpoch = planning.plan.nextEpoch;
        if (diagnostics) {
          diagnostics.scope = 'git-fast';
          diagnostics.phases.enumerateMs = performance.now() - phaseStarted;
          phaseStarted = performance.now();
        }
      } else {
        nextGitEpoch = planning.fallbackEpoch;
        currentFiles = await scanDirectoryAsync(this.rootDir, undefined, diagnostics?.scan, nativeCapture);
        fullProjectFiles = currentFiles;
        if (diagnostics) {
          diagnostics.phases.enumerateMs = performance.now() - phaseStarted;
          phaseStarted = performance.now();
        }
        trackedFiles = allTracked;
        filesChecked = currentFiles.length;
      }
    }
    if (nativeCapture.fallback && onScanFallback) {
      try { onScanFallback(formatScanFallback(nativeCapture.fallback)); } catch { /* Diagnostics never fail sync. */ }
    }
    if (diagnostics) {
      diagnostics.phases.loadTrackedMs = performance.now() - phaseStarted;
      diagnostics.counts.currentFiles = currentFiles.length;
      diagnostics.counts.trackedFiles = trackedFiles.length;
      phaseStarted = performance.now();
    }
    const currentSet = new Set(currentFiles);
    const isFullSyncScope = !(scopedPaths && scopedPaths.length > 0) && (!inventory?.scope || inventory.gitFastPath === true);
    const priorTrackedForMacroCache: FileRecord[] | undefined = isFullSyncScope
      ? (allTrackedForGitFast ?? trackedFiles)
      : undefined;
    const removedMacroPaths: string[] = [];

    const trackedMap = new Map<string, FileRecord>();
    let knownRemovalTotal = 0;
    for (const f of trackedFiles) {
      trackedMap.set(f.path, f);
      if (!currentSet.has(f.path)) knownRemovalTotal++;
    }
    if (diagnostics) {
      diagnostics.phases.buildLookupMs = performance.now() - phaseStarted;
      phaseStarted = performance.now();
    }

    const REMOVED_VOCAB_FILE_LIMIT = 200;
    const REMOVED_VOCAB_NAME_LIMIT = 20_000;
    const removedSymbolNames = new Set<string>();
    let removedSymbolNamesTruncated = knownRemovalTotal > REMOVED_VOCAB_FILE_LIMIT;
    const recordRemovedVocabNames = (filePath: string, pendingCount = 0): void => {
      if (removedSymbolNamesTruncated) return;
      if (filesRemoved + pendingCount >= REMOVED_VOCAB_FILE_LIMIT) {
        removedSymbolNames.clear();
        removedSymbolNamesTruncated = true;
        return;
      }
      for (const name of this.queries.getVocabNamesForFile(filePath)) {
        removedSymbolNames.add(name);
        if (removedSymbolNames.size > REMOVED_VOCAB_NAME_LIMIT) {
          removedSymbolNames.clear();
          removedSymbolNamesTruncated = true;
          return;
        }
      }
    };

    // Keep deletion lifecycle in one place. Scan omissions are removed first;
    // Git-listed disk deletions are discovered by the just-in-time stat below.
    // All removals still finish before queued extraction and resolution start.
    let lateRemoval = false;
    let removalFailed = false;
    const removal = diagnostics?.removal;
    const removalProgress = (status: 'running' | 'complete' | 'failed'): void => {
      onProgress?.({ phase: 'removing', current: filesRemoved,
        total: lateRemoval ? 0 : knownRemovalTotal, status });
    };
    const removeTracked = async (tracked: FileRecord, late = false): Promise<void> => {
      lateRemoval ||= late;
      removal?.beginFile(late, knownRemovalTotal, log);
      try {
        removalProgress('running');
        if (removal) await removal.measureAsync('beforeNodeWriteMs', async () => { await beforeNodeWrite?.(); });
        else await beforeNodeWrite?.();
        this.invalidateMacroContext(tracked.path);
        // Deleting the target cascades its incoming edges even though callers
        // in other files are unchanged. Preserve stamped resolution edges as
        // pending refs so this same sync can rebind them or park them for a
        // later symbol-driven retry.
        if (removal) removal.measure('proofMs', () => this.syncRetryState?.beforeDelete(tracked.path));
        else this.syncRetryState?.beforeDelete(tracked.path);
        recordRemovedVocabNames(tracked.path);
        let sourceFiles: string[];
        const useWorker = replaceFileStore && (removal
          ? removal.measure('probeMs', () => this.queries.hasManyIncomingEdges(tracked.path))
          : this.queries.hasManyIncomingEdges(tracked.path));
        if (replaceFileStore && useWorker) {
          if (removal) removal.worker++;
          try {
            const replace = () => replaceFileStore({ filePath: tracked.path, remove: true });
            sourceFiles = (await (removal ? removal.measureAsync('workerMs', replace) : replace()))
              .resurrectedSourceFiles ?? [];
          } finally { this.queries.clearCache(); }
        } else {
          if (removal) removal.mainThread++;
          sourceFiles = removal
            ? removal.measure('preserveDeleteMs', () => this.removeStoredFile(tracked.path))
            : this.removeStoredFile(tracked.path);
        }
        for (const file of sourceFiles) resurrectedReferenceSourceFiles.add(file);
        removedMacroPaths.push(tracked.path);
        filesRemoved++;
        if (removal) removal.committed++;
        // Report only committed index removals, including while the WAL waits.
        removalProgress('running');
        // Worker replacements are fully acknowledged above; neither connection
        // has an active write when the checkpoint valve parks this sync.
        if (removal) await removal.measureAsync('walWaitMs', async () => {
          const wait = afterWrite?.();
          if (wait) await wait;
        });
        else {
          const wait = afterWrite?.();
          if (wait) await wait;
        }
      } catch (error) {
        removalFailed = true;
        // Reporting must not replace the actual store/checkpoint failure.
        try { removalProgress('failed'); } catch { /* preserve the original error */ }
        throw error;
      } finally { removal?.endFile(); }
    };

    // Both newly introduced late-deletion routes require an actual missing-
    // path error. existsSync alone cannot distinguish absence from denied access.
    const removeIfMissing = async (tracked: FileRecord, fullPath: string, error: unknown): Promise<void> => {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (nativeCapture.snapshot || (code !== 'ENOENT' && code !== 'ENOTDIR')) return;
      if (diagnostics) diagnostics.counts.existsChecks++;
      // A path may have reappeared after the failed stat/read.
      if (!fs.existsSync(fullPath)) await removeTracked(tracked, true);
    };

    const batchOptions = canBatchRemovals(removalBatch, !!afterWrite, knownRemovalTotal)
      ? removalBatch : undefined;
    const batchThreshold = batchOptions ? removalWalThreshold(batchOptions) : 0;
    const pendingDeletes: Array<{ tracked: FileRecord; cost: RemovalCost }> = [];
    const emptyCost = (): RemovalCost => ({ nodes: 0, workRows: 0, payloadBytes: 0 });
    const pendingCost = (): RemovalCost => pendingDeletes.reduce(
      (total, item) => addRemovalCost(total, item.cost), emptyCost());
    const probeRemoval = (tracked: FileRecord): RemovalCost => {
      const probe = () => this.queries.getRemovalCost(tracked.path,
        REMOVAL_BATCH_LIMITS.nodes, REMOVAL_BATCH_LIMITS.workRows);
      if (!removal) return probe();
      // Admission runs between operations, so its non-overlapping probe time
      // must also belong to operationMs. No transaction or heartbeat await here.
      const started = performance.now();
      try { return removal.measure('probeMs', probe); }
      finally { removal.operationMs += performance.now() - started; }
    };
    const flushDeletes = async (): Promise<void> => {
      while (pendingDeletes.length > 0) {
        // Keep existing single-file behavior near the cap, for a lone remainder,
        // or without an active valve. Uncommitted dirty pages are not visible to
        // this observation: admission limits work, not exact WAL overshoot bytes.
        if (!batchOptions || pendingDeletes.length === 1 ||
          batchOptions.getWalSizeBytes() >= batchThreshold) {
          await removeTracked(pendingDeletes.shift()!.tracked);
          continue;
        }
        removal?.beginFile(false, knownRemovalTotal, log);
        try {
          removalProgress('running');
          if (removal) await removal.measureAsync('beforeNodeWriteMs', async () => { await beforeNodeWrite?.(); });
          else await beforeNodeWrite?.();
          let completed = 0;
          const sourceFiles = new Set<string>();
          const started = performance.now();
          const storeBatch = () => this.queries.runRemovalTransaction(() => {
            for (const { tracked } of pendingDeletes) {
              if (removal) {
                if (completed > 0) removal.attempted++;
                removal.mainThread++;
              }
              this.invalidateMacroContext(tracked.path);
              this.syncRetryState?.beforeDelete(tracked.path);
              recordRemovedVocabNames(tracked.path, completed);
              // Do not skip callers queued for a later deletion: an interruption
              // can leave their graph alive, and their source can reappear.
              for (const file of this.removeStoredFile(tracked.path)) sourceFiles.add(file);
              completed++;
              // Decline the next file only. SQLite statements already running
              // cannot be interrupted by this cooperative time/work budget.
              if (batchOptions.getWalSizeBytes() >= batchThreshold ||
                performance.now() - started >= REMOVAL_BATCH_LIMITS.targetMs) break;
            }
          });
          if (removal) removal.measure('batchMs', storeBatch);
          else storeBatch();
          const removedBatch = pendingDeletes.splice(0, completed);
          for (const item of removedBatch) removedMacroPaths.push(item.tracked.path);
          for (const file of sourceFiles) resurrectedReferenceSourceFiles.add(file);
          filesRemoved += completed;
          if (removal) removal.committed += completed;
          removalProgress('running');
          // The original boundary gate runs after COMMIT with no active writer.
          if (removal) await removal.measureAsync('walWaitMs', async () => {
            const wait = afterWrite?.();
            if (wait) await wait;
          });
          else {
            const wait = afterWrite?.();
            if (wait) await wait;
          }
        } catch (error) {
          removalFailed = true;
          try { removalProgress('failed'); } catch { /* preserve the original error */ }
          throw error;
        } finally { removal?.endFile(); }
      }
    };

    let reconcileChecks = 0;
    let reconcileComplete = false;
    try {
      for (const tracked of trackedFiles) {
        if (!currentSet.has(tracked.path)) {
          if (!batchOptions || batchOptions.getWalSizeBytes() >= batchThreshold) {
            await flushDeletes();
            await removeTracked(tracked);
          } else {
            // Prepare cost statements only when at least two known removals can
            // actually be batched. Noop/one-file/disabled syncs pay no probe cost.
            const cost = probeRemoval(tracked);
            if (!fitsRemovalBatch(cost)) {
              await flushDeletes();
              await removeTracked(tracked);
            } else {
              if (pendingDeletes.length >= REMOVAL_BATCH_LIMITS.files ||
                !fitsRemovalBatch(addRemovalCost(pendingCost(), cost))) await flushDeletes();
              pendingDeletes.push({ tracked, cost });
            }
          }
        }
        else if (nativeCapture.snapshot && diagnostics) diagnostics.counts.snapshotPresence++;
        if (++reconcileChecks % SYNC_RECONCILE_YIELD_INTERVAL === 0) {
          await flushDeletes();
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }
      await flushDeletes();
      if (knownRemovalTotal > 0) {
        removalProgress('complete');
        onProgress?.({ phase: 'scanning', current: 0, total: 0 });
      }
      if (diagnostics) {
        diagnostics.phases.removalMs = performance.now() - phaseStarted;
        phaseStarted = performance.now();
      }

      const statUpdates: UnchangedFileStatUpdate[] = [];
      const flushStatUpdates = (): void => {
        if (statUpdates.length === 0) return;
        const started = diagnostics ? performance.now() : 0;
        try {
          const updated = this.queries.refreshUnchangedFileStats(statUpdates);
          if (diagnostics) {
            diagnostics.counts.sameHashStatUpdated += updated;
            diagnostics.counts.sameHashStatDeferred += statUpdates.length - updated;
          }
          statUpdates.length = 0;
        } finally {
          if (diagnostics) diagnostics.io.statRefreshMs += performance.now() - started;
        }
      };

      // Adds / modifications.
      if (timeoutSkips.size > 0 && (!inventory?.scope || inventory.gitFastPath) && !(scopedPaths && scopedPaths.length > 0)) {
        for (const skippedPath of timeoutSkips.keys()) {
          if (!currentSet.has(skippedPath) && !fs.existsSync(path.join(this.rootDir, skippedPath))) {
            clearTimeoutSkip(this.queries, skippedPath);
            timeoutSkips.delete(skippedPath);
          }
        }
      }
      for (const filePath of currentFiles) {
        // Keep the unchanged-file fast path cooperative too: most entries leave
        // through `continue` after stat, so the yield must happen at loop entry.
        if (++reconcileChecks % SYNC_RECONCILE_YIELD_INTERVAL === 0) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        const tracked = trackedMap.get(filePath);
        // Reuse only an observation from this writer admission. A caller that
        // subsequently forces a previously clean file still gets fresh bytes.
        const saved = inventory?.observations;
        let observation = saved?.get(filePath);
        if (!saved || (forced.has(filePath) && observation?.kind !== 'modified')) {
          observation = observeSyncFile(this.rootDir, filePath, tracked, nativeCapture.snapshot?.stats.get(filePath),
            forced.has(filePath), diagnostics, timeoutSkips.get(filePath));
        }
        if (!observation) continue;
        switch (observation.kind) {
          case 'added':
          case 'modified':
          case 'retry':
            this.invalidateMacroContext(filePath, observation.definesMacro);
            filesToIndex.push(filePath);
            fileSizes.set(filePath, observation.size ?? tracked?.size ?? 0);
            if (observation.kind === 'added') filesAdded++;
            else filesModified++;
            break;
          case 'touched':
            if (observation.update) {
              statUpdates.push(observation.update);
              if (statUpdates.length >= SYNC_STAT_REFRESH_BATCH_SIZE) flushStatUpdates();
            }
            break;
          case 'missing':
          case 'unavailable':
            if (tracked) await removeIfMissing(tracked, path.join(this.rootDir, filePath), observation.error);
            logDebug('Skipping unavailable file during sync', { filePath, error: String(observation.error) });
            break;
        }
      }
      flushStatUpdates();
      reconcileComplete = true;
    } finally {
      // Emit the last committed count even when the delete or WAL gate throws.
      removal?.finish(knownRemovalTotal, reconcileComplete, log);
      if (lateRemoval && !removalFailed) {
        if (reconcileComplete) removalProgress('complete');
        else {
          try { removalProgress('failed'); } catch { /* preserve the reconcile error */ }
        }
      }
    }

    if (diagnostics) diagnostics.phases.changeCheckMs += performance.now() - phaseStarted;
    const reconcileMs = performance.now() - reconcileStarted + (inventory?.elapsedMs ?? 0);
    if (diagnostics) {
      diagnostics.counts.added = filesAdded;
      diagnostics.counts.modified = filesModified;
      diagnostics.counts.removed = filesRemoved;
      // Emit immediately, before macro scanning/worker setup: even a later
      // failure must not hide where reconciliation spent its time.
      diagnostics.log(log, reconcileMs);
    }
    const total = filesToIndex.length;
    let macroScanMs = 0;
    let frameworkDetectionMs = 0;
    let workerSetupMs = 0;
    let readMs = 0;
    let parseWallMs = 0;
    let storeMs = 0;
    const storeDetail = verbose ? new StoreDiagnostics() : undefined;
    const extractionTimingTotals: ExtractionTimings = {};
    let appendDelta: AppendDeltaState | undefined;

    if (total > 0) {
      if (fullProjectFiles === undefined && allTrackedForGitFast !== undefined) {
        const merged = new Set<string>();
        for (const f of allTrackedForGitFast) {
          if (!trackedMap.has(f.path) || currentSet.has(f.path)) {
            merged.add(f.path);
          }
        }
        for (const f of currentFiles) merged.add(f);
        fullProjectFiles = [...merged];
      }
      const hasReconcileFileList = fullProjectFiles !== undefined;
      let contextFileListReuses = 0;
      let contextFileListScans = 0;
      const getContextFiles = (): string[] => {
        if (fullProjectFiles !== undefined) {
          contextFileListReuses++;
        } else {
          // Cold scoped sync: lazily scan once, then share with both consumers.
          // Keep the existing synchronous fallback and charge it to whichever
          // preparation phase needs it. Warm contexts/no-op sync never scan here.
          fullProjectFiles = scanDirectory(this.rootDir);
          contextFileListScans++;
        }
        return fullProjectFiles;
      };
      const neededLanguages = [...new Set(filesToIndex.map((filePath) => detectLanguage(filePath)))];
      if (neededLanguages.includes('c')) {
        if (!neededLanguages.includes('cpp')) neededLanguages.push('cpp');
        if (!neededLanguages.includes('objc') && isLanguageEnabled('objc')) neededLanguages.push('objc');
      }

      const frameworkStarted = performance.now();
      if (prepared?.frameworks) {
        this.detectedFrameworkNames = prepared.frameworks;
        this.frameworkDetectionErrors = [];
      }
      const frameworkNames = this.ensureDetectedFrameworks(
        this.detectedFrameworkNames === null ? getContextFiles() : undefined,
      );
      frameworkDetectionMs = performance.now() - frameworkStarted;
      // Retention requires a complete input epoch. Scoped watcher syncs cannot
      // prove that an unreported header/config change did not alter resolution.
      if (neededLanguages.some((language) => language === 'c' || language === 'cpp') &&
          forced.size === 0 &&
          !scopedPaths?.length && filesRemoved === 0 && filesAdded === 0 &&
          frameworkNames.length === 0 && this.frameworkDetectionErrors.length === 0 &&
          this.syncRetryState && !this.syncRetryState.hasWork &&
          process.env.CODEGRAPH_NO_APPEND_DELTA !== '1' &&
          this.queries.getMetadata('indexed_with_extraction_version') === String(EXTRACTION_VERSION)) {
        appendDelta = new AppendDeltaState(this.queries, this.syncRetryState);
      }

      const needsCppMacroContext = neededLanguages.some(
        (language) => language === 'c' || language === 'cpp' || language === 'objc',
      );
      let globalMacroNames = new Set<string>();
      let globalBodylessMacroNames = new Set<string>();
      let globalMacroDefinitions: CppMacroDefinition[] = [];
      if (needsCppMacroContext) {
        const macroStarted = performance.now();
        if (prepared?.macros) {
          this.globalMacroNames = prepared.macros.names;
          this.globalBodylessMacroNames = prepared.macros.bodyless;
          this.globalMacroDefinitions = prepared.macros.definitions;
          this.globalMacroPerFile = null;
          this.macroCacheUnchangedPayloadHash = null;
        }
        const macros = this.ensureGlobalMacroNames(
          this.globalMacroNames === null ? getContextFiles() : undefined,
          verbose ? log : undefined,
          undefined,
          this.globalMacroNames === null && priorTrackedForMacroCache !== undefined
            ? {
                priorTrackedFiles: priorTrackedForMacroCache,
                changedFiles: filesToIndex,
                removedFiles: removedMacroPaths,
              }
            : undefined,
        );
        // Append comparison needs the parser later, not during macro discovery.
        // The independent native scan can read headers while WASM initializes.
        if (appendDelta) {
          const [names, grammars] = await Promise.allSettled([macros, loadGrammarsForLanguages(['c', 'cpp'])]);
          if (names.status === 'rejected') throw names.reason;
          if (grammars.status === 'rejected') throw grammars.reason;
          globalMacroNames = names.value;
        } else globalMacroNames = await macros;
        globalBodylessMacroNames = this.globalBodylessMacroNames ?? new Set<string>();
        globalMacroDefinitions = this.globalMacroDefinitions ?? [];
        macroScanMs = performance.now() - macroStarted;
      }

      if (verbose) {
        const source = hasReconcileFileList ? 'reconcile'
          : contextFileListScans > 0 ? 'scoped-scan' : 'unused';
        log(`context-files source=${source} files=${fullProjectFiles?.length ?? 0} ` +
          `reuses=${contextFileListReuses} extraScans=${contextFileListScans}`);
      }

      const setupStarted = performance.now();
      const parseWorkerPath = path.join(__dirname, 'parse-worker.js');
      // Avoid worker thread startup + macro-context structured-clone overhead
      // on tiny edits (<=8 small files, <=64 KiB each, <=256 KiB total) unless
      // the caller explicitly configured CODEGRAPH_PARSE_WORKERS or forced a
      // recovery/timeout-risk path.
      const SMALL_IN_PROCESS_MAX_FILES = 8;
      const SMALL_IN_PROCESS_MAX_FILE_BYTES = 64 * 1024;
      const SMALL_IN_PROCESS_MAX_TOTAL_BYTES = 256 * 1024;
      const explicitWorkers =
        process.env.CODEGRAPH_PARSE_WORKERS !== undefined &&
        process.env.CODEGRAPH_PARSE_WORKERS !== '';
      let smallInProcess = false;
      if (
        !explicitWorkers &&
        forced.size === 0 &&
        filesToIndex.length > 0 &&
        filesToIndex.length <= SMALL_IN_PROCESS_MAX_FILES
      ) {
        let totalBytes = 0;
        let allSmall = true;
        for (const fp of filesToIndex) {
          const size = fileSizes.get(fp);
          if (
            size === undefined ||
            size > SMALL_IN_PROCESS_MAX_FILE_BYTES ||
            timeoutSkips.has(fp)
          ) {
            allSmall = false;
            break;
          }
          totalBytes += size;
          if (totalBytes > SMALL_IN_PROCESS_MAX_TOTAL_BYTES) {
            allSmall = false;
            break;
          }
        }
        smallInProcess = allSmall;
      }
      const useWorker = !smallInProcess && fs.existsSync(parseWorkerPath);
      let parsePool: ParseWorkerPool | null = null;
      if (useWorker) {
        const cpuCount = typeof os.availableParallelism === 'function'
          ? os.availableParallelism()
          : os.cpus().length;
        const requestedPoolSize = resolveParsePoolSize(
          process.env.CODEGRAPH_PARSE_WORKERS,
          cpuCount,
        );
        const poolSize = Math.max(1, Math.min(total, requestedPoolSize));
        let grammarBuffers: Record<string, Uint8Array> | undefined;
        try {
          grammarBuffers = await readGrammarWasmBytes(neededLanguages);
        } catch {
          grammarBuffers = undefined;
        }
        parsePool = new ParseWorkerPool({
          languages: neededLanguages,
          size: poolSize,
          workerScriptPath: parseWorkerPath,
          recycleInterval: WORKER_RECYCLE_INTERVAL,
          parseTimeoutMs: PARSE_TIMEOUT_MS,
          log: (message) => log(`worker ${message}`),
          grammarBuffers,
          macroNames: [...globalMacroNames],
          bodylessMacroNames: [...globalBodylessMacroNames],
          macroDefinitions: globalMacroDefinitions,
        });
        parsePool.prewarm();
        await parsePool.waitUntilReady();
        log(`parse worker pool=${poolSize}`);
      } else {
        await loadGrammarsForLanguages(neededLanguages);
        log(
          smallInProcess
            ? `parse in-process small-batch files=${total}`
            : 'parse worker unavailable; using in-process fallback',
        );
      }
      workerSetupMs = performance.now() - setupStarted;

      let processed = 0;
      // Largest-file-first (LPT) scheduling avoids straggling giant macro-heavy
      // C++ files in late batches where the rest of the parse pool sits idle.
      if (filesToIndex.length > 1 && fileSizes.size > 0) {
        filesToIndex.sort((a, b) => (fileSizes.get(b) ?? 0) - (fileSizes.get(a) ?? 0));
      }
      onProgress?.({ phase: 'parsing', current: 0, total });

      interface ParsedSyncItem {
        filePath: string;
        content: string | null;
        stats: fs.Stats | null;
        error: unknown;
        language?: Language;
        result: ExtractionResult | null;
        parseError: unknown;
        estBytes: number;
      }

      const readOne = async (filePath: string) => {
        const fullPath = validatePathWithinRoot(this.rootDir, filePath);
        if (!fullPath) {
          return { filePath, content: null, stats: null, error: new Error('Path traversal blocked') };
        }
        try {
          const [content, stats] = await Promise.all([
            fsp.readFile(fullPath, 'utf-8'),
            fsp.stat(fullPath),
          ]);
          return { filePath, content, stats, error: null };
        } catch (error) {
          return { filePath, content: null, stats: null, error };
        }
      };

      const parseOne = async (
        item: { filePath: string; content: string | null; stats: fs.Stats | null; error: unknown },
      ): Promise<ParsedSyncItem> => {
        if (item.error || item.content === null || item.stats === null) {
          return {
            ...item,
            result: null,
            parseError: null,
            estBytes: 0,
          };
        }
        if (item.stats.size > FILE_SIZE_WARN_THRESHOLD) {
          logWarn(
            `Large file may take longer to parse: ${item.filePath} ` +
            `(${(item.stats.size / 1024 / 1024).toFixed(1)}MB)`,
          );
        }
        const language = detectLanguage(item.filePath, item.content);
        const estBytes = Math.max(4096, item.content.length * 2);
        try {
          const result = parsePool
            ? await parsePool.requestParse({
                filePath: item.filePath,
                content: item.content,
                language,
                frameworkNames,
              })
            : extractFromSource(
                item.filePath,
                item.content,
                language,
                frameworkNames,
                globalMacroNames,
                globalBodylessMacroNames,
                globalMacroDefinitions,
              );
          return { ...item, language, result, parseError: null, estBytes };
        } catch (parseError) {
          const msg = parseError instanceof Error ? parseError.message : String(parseError);
          if (parsePool && isRetryableParseWorkerError(msg)) {
            try {
              const retryResult = await parsePool.requestParse({
                filePath: item.filePath,
                content: item.content,
                language,
                frameworkNames,
                skipDeclarationMacroRecovery: true,
              });
              if (retryResult.nodes.length > 0 || retryResult.errors.length === 0) {
                retryResult.errors.push({
                  message: `Declaration-macro recovery skipped after parse retry (${msg})`,
                  filePath: item.filePath,
                  severity: 'warning',
                  code: 'declaration_macro_recovery_skipped',
                });
                return { ...item, language, result: retryResult, parseError: null, estBytes };
              }
            } catch {
              // Fall through to report original parseError
            }
          }
          return { ...item, language, result: null, parseError, estBytes };
        }
      };

      const storeOne = async (item: ParsedSyncItem): Promise<void> => {
        processed++;
        onProgress?.({
          phase: 'parsing',
          current: processed,
          total,
          currentFile: item.filePath,
        });
        if (item.error || item.content === null || item.stats === null) {
          const error: ExtractionError = {
            message: `Failed to read file: ${item.error instanceof Error ? item.error.message : String(item.error)}`,
            filePath: item.filePath,
            severity: 'error',
            code: 'read_error',
          };
          syncErrors.push(error);
          failedFilePaths.add(item.filePath);
          filesErrored++;
          if (isParseTimeoutMessage(error.message) && !trackedMap.has(item.filePath)) {
            if (item.stats && typeof item.content === 'string') {
              recordTimeoutSkip(this.queries, item.filePath, item.stats, item.content, error.message);
            } else {
              recordTimeoutSkipFromDisk(this.queries, this.rootDir, item.filePath, error.message);
            }
          }
          log(`skipped ${item.filePath}: ${error.message}`);
          return;
        }
        if (item.parseError || !item.result) {
          const error: ExtractionError = {
            message: item.parseError instanceof Error
              ? item.parseError.message
              : String(item.parseError ?? 'parse failed'),
            filePath: item.filePath,
            severity: 'error',
            code: 'parse_error',
          };
          syncErrors.push(error);
          failedFilePaths.add(item.filePath);
          filesErrored++;
          if (isParseTimeoutMessage(error.message) && !trackedMap.has(item.filePath)) {
            if (item.stats && typeof item.content === 'string') {
              recordTimeoutSkip(this.queries, item.filePath, item.stats, item.content, error.message);
            } else {
              recordTimeoutSkipFromDisk(this.queries, this.rootDir, item.filePath, error.message);
            }
          }
          log(`skipped ${item.filePath}: ${error.message}`);
          return;
        }
        const language = item.language ?? detectLanguage(item.filePath, item.content);
        if (item.result.nodes.length > 0 || item.result.errors.length === 0) {
          await beforeNodeWrite?.();
          if (appendDelta?.tryStore(item.filePath, item.content, language, item.stats, item.result)) {
            // Stable symbols and proven resolutions were retained atomically.
            // Deferred invalidation below handles changes in later files.
          } else if (replaceFileStore && this.queries.hasManyIncomingEdges(item.filePath)) {
            // Journal on the owning sync before handing writes over. It
            // retains the index mutex/file lock and awaits this one file;
            // no later replacement or resolution can overlap the worker.
            measureStore(storeDetail, 'retryStateMs', () =>
              this.syncRetryState?.beforeStore(item.filePath, hashContent(item.content!),
                item.content!, language, item.result!, this.queries.getFileByPath(item.filePath)));
            try {
              const stored = await replaceFileStore({ filePath: item.filePath, content: item.content,
                language, stats: { size: item.stats.size, mtimeMs: item.stats.mtimeMs },
                result: item.result, diagnostics: !!storeDetail, force: forced.has(item.filePath) });
              this.syncRewireFailures.push(...stored.failedSourceFiles);
              if (stored.resurrectedSourceFiles) {
                for (const file of stored.resurrectedSourceFiles) resurrectedReferenceSourceFiles.add(file);
              }
              if (storeDetail && stored.diagnostics) storeDetail.add(stored.diagnostics);
              if (!stored.diagnostics?.skipped) {
                this.syncRetryState?.acknowledgeRewireRecovery(item.filePath);
              }
            } finally {
              // Another connection changed rows, including on a partial
              // write failure. The retry journal remains the recovery path.
              this.queries.clearCache();
            }
          } else {
            this.storeExtractionResult(
              item.filePath, item.content, language, item.stats, item.result,
              { diagnostics: storeDetail, force: forced.has(item.filePath) },
            );
          }
          changedFilePaths.push(item.filePath);
          if (timeoutSkips.has(item.filePath)) {
            clearTimeoutSkip(this.queries, item.filePath);
            timeoutSkips.delete(item.filePath);
          }
          // Keep this outside parse handling: an exhausted WAL valve must
          // abort the run, not become a recoverable file parse failure.
          const wait = afterWrite?.();
          if (wait) await wait;
        } else {
          const resultErrors = item.result.errors.length > 0
            ? item.result.errors
            : [{
                message: 'Parse produced no storable result',
                filePath: item.filePath,
                severity: 'error' as const,
                code: 'parse_error',
              }];
          syncErrors.push(...resultErrors.map((error) => ({
            ...error,
            filePath: error.filePath ?? item.filePath,
          })));
          failedFilePaths.add(item.filePath);
          filesErrored++;
          log(`skipped ${item.filePath}: parse produced no storable result`);
          return;
        }
        nodesUpdated += item.result.nodes.length;
        accumulateExtractionTimings(extractionTimingTotals, item.result.timings);
        if (verbose && item.result.timings) {
          log(`timing ${item.filePath} ${formatExtractionTimings(item.result.timings)}`);
        }
      };

      try {
        if (parsePool && filesToIndex.length > 1) {
          // Bounded parse -> store pipeline: overlaps worker parsing with main-thread
          // SQLite writes and avoids batch barriers stalling 7 workers behind one giant file.
          const maxInFlight = Math.max(FILE_IO_BATCH_SIZE, 16);
          const maxBuffered = maxInFlight + 16;
          const maxBufferedBytes = 64 * 1024 * 1024;
          let nextIndex = 0;
          let inFlight = 0;
          let readyBytes = 0;
          let aborting = false;
          const ready: ParsedSyncItem[] = [];
          let wakeConsumer: (() => void) | null = null;
          const notify = (): void => {
            if (wakeConsumer) {
              const fn = wakeConsumer;
              wakeConsumer = null;
              fn();
            }
          };

          const dispatchMore = (): void => {
            while (
              !aborting &&
              nextIndex < filesToIndex.length &&
              inFlight < maxInFlight &&
              inFlight + ready.length < maxBuffered &&
              (readyBytes < maxBufferedBytes || (inFlight === 0 && ready.length === 0))
            ) {
              const filePath = filesToIndex[nextIndex++]!;
              inFlight++;
              void (async () => {
                const readItem = await readOne(filePath);
                if (aborting) {
                  inFlight--;
                  notify();
                  return;
                }
                const parsedItem = await parseOne(readItem);
                inFlight--;
                if (!aborting) {
                  ready.push(parsedItem);
                  readyBytes += parsedItem.estBytes;
                }
                notify();
                dispatchMore();
              })().catch(() => {
                inFlight--;
                notify();
              });
            }
          };

          dispatchMore();
          while (processed < total) {
            if (ready.length === 0) {
              const waitStarted = performance.now();
              await new Promise<void>((resolve) => {
                if (ready.length > 0) resolve();
                else wakeConsumer = resolve;
              });
              parseWallMs += performance.now() - waitStarted;
              continue;
            }
            const item = ready.shift()!;
            readyBytes = Math.max(0, readyBytes - item.estBytes);
            // Keep workers fed before synchronous SQLite writes run on the main thread.
            dispatchMore();
            const storeStarted = performance.now();
            try {
              await storeOne(item);
            } catch (error) {
              aborting = true;
              throw error;
            } finally {
              storeMs += performance.now() - storeStarted;
            }
          }
        } else {
          for (let offset = 0; offset < filesToIndex.length; offset += FILE_IO_BATCH_SIZE) {
            const batch = filesToIndex.slice(offset, offset + FILE_IO_BATCH_SIZE);
            const readStarted = performance.now();
            const items = await Promise.all(batch.map(readOne));
            readMs += performance.now() - readStarted;

            const parseStarted = performance.now();
            const parsed = await Promise.all(items.map(parseOne));
            parseWallMs += performance.now() - parseStarted;

            const storeStarted = performance.now();
            for (const item of parsed) {
              await storeOne(item);
            }
            storeMs += performance.now() - storeStarted;
          }
        }
      } finally {
        if (parsePool) await parsePool.destroy();
      }

      if (
        needsCppMacroContext &&
        filesErrored === 0 &&
        failedFilePaths.size === 0 &&
        priorTrackedForMacroCache !== undefined &&
        this.globalMacroPerFile &&
        this.globalMacroNames &&
        this.globalBodylessMacroNames &&
        this.globalMacroDefinitions
      ) {
        const postTrackedFiles = this.queries.getAllFiles();
        const sigUpdated =
          this.macroCacheUnchangedPayloadHash !== null &&
          updateMacroCacheSignature(
            this.rootDir,
            postTrackedFiles,
            this.macroCacheUnchangedPayloadHash,
          );
        if (!sigUpdated) {
          saveMacroCache(this.rootDir, postTrackedFiles, this.globalMacroPerFile, {
            names: this.globalMacroNames,
            bodyless: this.globalBodylessMacroNames,
            definitions: this.globalMacroDefinitions,
          });
        }
      }
    } else if (
      filesRemoved > 0 &&
      filesErrored === 0 &&
      failedFilePaths.size === 0 &&
      priorTrackedForMacroCache !== undefined &&
      removedMacroPaths.some(isMacroSource)
    ) {
      await updateMacroCacheForRemovals(
        this.rootDir,
        priorTrackedForMacroCache,
        this.queries.getAllFiles(),
        removedMacroPaths,
      );
    }

    if (appendDelta) {
      const affected = await appendDelta.finish(filesErrored === 0 && syncErrors.length === 0 &&
        changedFilePaths.length === filesToIndex.length);
      for (const file of affected) resurrectedReferenceSourceFiles.add(file);
      const wait = afterWrite?.();
      if (wait) await wait;
      log('append-delta ' + Object.entries(appendDelta.counts).map(([key, value]) => key + '=' + value).join(' '));
    }
    log(
      `phases reconcile=${Math.round(reconcileMs)}ms ` +
      `framework=${Math.round(frameworkDetectionMs)}ms ` +
      `macroScan=${Math.round(macroScanMs)}ms ` +
      `workerSetup=${Math.round(workerSetupMs)}ms read=${Math.round(readMs)}ms ` +
      `parseWall=${Math.round(parseWallMs)}ms store=${Math.round(storeMs)}ms`,
    );
    if (storeDetail && total > 0) log(`store-detail ${storeDetail.format()}`);
    const extractionTimingSummary = formatExtractionTimings(extractionTimingTotals);
    if (extractionTimingSummary) log(`extraction totals ${extractionTimingSummary}`);

    const failedFiles = [...new Set(this.syncRewireFailures)];
    this.syncRewireFailures = [];
    for (const file of this.syncResurrectedSourceFiles) {
      resurrectedReferenceSourceFiles.add(file);
    }
    this.syncResurrectedSourceFiles = [];

    return {
      complete: syncErrors.length === 0,
      filesChecked,
      filesAdded,
      filesModified,
      filesRemoved,
      filesErrored,
      nodesUpdated,
      durationMs: Date.now() - startTime,
      errors: syncErrors,
      failedFilePaths: failedFilePaths.size > 0 ? [...failedFilePaths] : undefined,
      changedFilePaths: changedFilePaths.length > 0 ? changedFilePaths : undefined,
      failedRewireSourceFiles: failedFiles.length > 0 ? failedFiles : undefined,
      resurrectedReferenceSourceFiles:
        resurrectedReferenceSourceFiles.size > 0
          ? [...resurrectedReferenceSourceFiles]
          : undefined,
      nextGitEpoch,
      removedSymbolNames:
        filesRemoved > 0 && !removedSymbolNamesTruncated
          ? [...removedSymbolNames]
          : undefined,
      removedSymbolNamesTruncated: removedSymbolNamesTruncated || undefined,
    };
  }

  /**
   * Get files that have changed since last index.
   * Uses git status as a fast path when available, falling back to full scan.
   */
  getChangedFiles(options: { verifySource?: boolean } = {}): { added: string[]; modified: string[]; removed: string[] } {
    // .codegraphignore negation rules re-include files git has already excluded,
    // so `git status` never reports them.  Fall back to a full filesystem scan.
    if (options.verifySource) clearCanonicalCache();
    const gitChanges = options.verifySource || hasCodegraphIgnoreNegation(this.rootDir) ? null : getGitChangedFiles(this.rootDir);

    if (gitChanges) {
      // === Git fast path ===
      const added: string[] = [];
      const modified: string[] = [];
      const removed: string[] = [];

      // Apply built-in + .gitignore + .codegraphignore filters on the LOGICAL path
      // (a user's rule targets the symlink name they see), then canonicalize so a
      // symlink path and its real path collapse to one canonical change. Git status
      // only respects .gitignore, so the supplement layers are applied here.
      const ig = buildDefaultIgnore(this.rootDir);
      const canonOf = (f: string) => canonicalFilePath(this.rootDir, f);
      const dedup = (arr: string[]) => [...new Set(arr)];
      const modifiedCanons = dedup(gitChanges.modified.filter((f) => !ig.ignores(f)).map(canonOf));
      const addedCanons = dedup(gitChanges.added.filter((f) => !ig.ignores(f)).map(canonOf));
      const deletedCanons = dedup(gitChanges.deleted.map(canonOf));

      // Deleted — only report if tracked in DB AND the canonical file is really
      // gone from disk. A symlink deletion with the real file still present must
      // NOT remove the canonical row (the file still exists at its real path).
      for (const canon of deletedCanons) {
        if (!this.queries.getFileByPath(canon)) continue;
        if (fs.existsSync(path.join(this.rootDir, canon))) continue;
        removed.push(canon);
      }

      // Modified + added files — read + hash, compare with DB. Untracked (`??`)
      // files stay untracked in git even after indexing, so they must be
      // hash-compared like modified files instead of always counting as added —
      // otherwise status reports them as pending forever. (See issue #206.)
      for (const canon of [...modifiedCanons, ...addedCanons]) {
        const fullPath = path.join(this.rootDir, canon);
        let content: string;
        try {
          content = fs.readFileSync(fullPath, 'utf-8');
        } catch (error) {
          logDebug('Skipping unreadable file while detecting changes', { filePath: canon, error: String(error) });
          continue;
        }

        const contentHash = hashContent(content);
        const tracked = this.queries.getFileByPath(canon);

        if (!tracked) {
          added.push(canon);
        } else if (tracked.contentHash !== contentHash) {
          modified.push(canon);
        }
      }

      return { added, modified, removed };
    }

    // === Fallback: full scan (non-git project or git failure) ===
    const currentFiles = new Set(scanDirectory(this.rootDir));
    const trackedFiles = this.queries.getAllFiles();

    // Build Map for O(1) lookups
    const trackedMap = new Map<string, FileRecord>();
    for (const f of trackedFiles) {
      trackedMap.set(f.path, f);
    }

    const added: string[] = [];
    const modified: string[] = [];
    const removed: string[] = [];

    // Find removed files
    for (const tracked of trackedFiles) {
      if (!currentFiles.has(tracked.path)) {
        removed.push(tracked.path);
      }
    }

    // Find added and modified files
    const nowMs = Date.now();
    const RACY_CLEAN_WINDOW_MS = 2_000;
    for (const filePath of currentFiles) {
      const tracked = trackedMap.get(filePath);
      let content: string;
      try {
        const fullPath = validatePathWithinRoot(this.rootDir, filePath, true);
        if (!fullPath) throw new Error('Source outside configured roots: ' + filePath);
        if (
          !options.verifySource &&
          tracked &&
          Math.abs(nowMs - tracked.modifiedAt) > RACY_CLEAN_WINDOW_MS &&
          Math.abs(nowMs - tracked.indexedAt) > RACY_CLEAN_WINDOW_MS
        ) {
          const st = fs.statSync(fullPath);
          if (matchesTrackedStat(st, tracked)) continue;
        }
        content = fs.readFileSync(fullPath, 'utf-8');
      } catch (error) {
        if (options.verifySource) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
          if (trackedMap.has(filePath)) removed.push(filePath);
          continue;
        }
        logDebug('Skipping unreadable file while detecting changes', { filePath, error: String(error) });
        continue;
      }

      const contentHash = hashContent(content);

      if (!tracked) {
        added.push(filePath);
      } else if (tracked.contentHash !== contentHash) {
        modified.push(filePath);
      }
    }

    return { added, modified, removed };
  }
}

// Re-export useful types and functions
export { extractFromSource } from './tree-sitter';
export { detectLanguage, isSourceFile, isLanguageSupported, isGrammarLoaded, getSupportedLanguages, initGrammars, loadGrammarsForLanguages, loadAllGrammars } from './grammars';
