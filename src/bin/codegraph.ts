#!/usr/bin/env node
/**
 * CodeGraph CLI
 *
 * Command-line interface for CodeGraph code intelligence.
 *
 * Usage:
 *   codegraph                    Run interactive installer (when no args)
 *   codegraph install            Run interactive installer
 *   codegraph uninstall          Remove CodeGraph from your agents
 *   codegraph init [path]        Initialize CodeGraph in a project
 *   codegraph uninit [path]      Remove CodeGraph from a project
 *   codegraph index [path]       Index all files in the project
 *   codegraph sync [path]        Sync changes since last index
 *   codegraph status [path]      Show index status
 *   codegraph service <action>   Manage an opt-in persistent local MCP service
 *   codegraph query <search>     Search for symbols
 *   codegraph explore <query>    Explore related symbols and source
 *   codegraph files [options]    Show project file structure
 *   codegraph context <task>     Build context for a task
 *   codegraph callers <symbol>   Find what calls a function/method
 *   codegraph callees <symbol>   Find what a function/method calls
 *   codegraph impact <symbol>    Analyze what code is affected by changing a symbol
 *   codegraph node [symbol]      Read a whole file or a symbol detail + its call trail
 *   codegraph affected [files]   Find test files affected by changes
 *   codegraph upgrade [version]  Update CodeGraph to the latest release
 */

import { buildNode25BlockBanner, buildNodeTooOldBanner, MIN_NODE_MAJOR, needsWasmFallback } from './node-version-check';
import { relaunchWithWasmRuntimeFlagsIfNeeded } from '../extraction/wasm-runtime-flags';

// Block CodeGraph on Node.js 25.x — V8's turboshaft WASM JIT has a Zone
// allocator bug that reliably crashes when compiling tree-sitter
// grammars (see #54, #81, #140). The previous behaviour was a soft
// console.warn that scrolls off-screen before the OOM crash 30 seconds
// later, leading to a steady stream of "what is this OOM" reports.
// Hard-exit before any WASM work; allow override via env var for users
// who patched V8 themselves or want to test a future fix.
const nodeVersion = process.versions.node;
const nodeMajor = parseInt(nodeVersion.split('.')[0] ?? '0', 10);
if (nodeMajor >= 25) {
  process.stderr.write(buildNode25BlockBanner(nodeVersion) + '\n');
  if (!process.env.CODEGRAPH_ALLOW_UNSAFE_NODE) {
    process.exit(1);
  }
  // Override active — banner shown for visibility, continuing.
}
// Enforce the supported Node floor. `engines` in package.json only *warns* on
// install (unless engine-strict), so hard-block here to actually keep users off
// unsupported versions. Mirrors the 25+ block above. See package.json `engines`.
if (nodeMajor < MIN_NODE_MAJOR) {
  process.stderr.write(buildNodeTooOldBanner(nodeVersion) + '\n');
  if (!process.env.CODEGRAPH_ALLOW_UNSAFE_NODE) {
    process.exit(1);
  }
  // Override active — banner shown for visibility, continuing.
}

// Re-exec with V8's `--liftoff-only` if it isn't already set, so tree-sitter's
// large WASM grammars never hit the turboshaft Zone OOM (`Fatal process out of
// memory: Zone`) on Node >= 22. No-op under the bundled launcher, which already
// passes the flag. Must run before any grammar (in the parse worker, which
// inherits this process's flags) is compiled. See ../extraction/wasm-runtime-flags.
relaunchWithWasmRuntimeFlagsIfNeeded(__filename);

import { Command } from 'commander';
import * as path from 'path';
import * as fs from 'fs';
import { codeGraphDirName } from '../index-path';
// Validate before the SDK captures the environment in its public directory constant.
try { codeGraphDirName(); }
catch (error) {
  console.error('[codegraph]', error instanceof Error ? error.message : error);
  process.exit(1);
}

import { getCodeGraphDir, isInitialized } from '../directory';
import { canonicalFilePath } from '../utils';
import { removeOfflineLock } from '../cli/offline-unlock';
import { installCliSignalAbort } from '../cli/signal-abort';
import { detectWorktreeIndexMismatch, worktreeMismatchWarning } from '../sync/worktree';
import { createShimmerProgress } from '../ui/shimmer-progress';
import { getGlyphs } from '../ui/glyphs';

import { EXTRACTION_VERSION } from '../extraction/extraction-version';
import {
  DECLARATION_MACRO_RECOVERY_SKIPPED_CODE,
  isDeclarationMacroRecoverySkipped,
} from '../extraction/diagnostics';
import { buildNodeView } from '../cli/node-view';
import { formatQueryLocation } from '../cli/query-output';
import { openQueryGraph, openQueryFacade, isQueryProject } from '../cli/query-graph';
import {
  formatDefinitionLocation,
  formatRelationshipSites,
  mergeDirectRelationshipGroups,
  relationshipGroupToJson,
  sortRelatedSymbolRelationships,
  type RelatedSymbolRelationships,
} from '../relationship-output';

// Lazy-load heavy modules (CodeGraph, runInstaller) to keep CLI startup fast.
async function loadCodeGraph(): Promise<typeof import('../index')> {
  try {
    return await import('../index');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`\x1b[31m${getGlyphs().err}\x1b[0m Failed to load CodeGraph modules.`);
    console.error(`\n  Node: ${process.version}  Platform: ${process.platform} ${process.arch}`);
    console.error(`\n  Error: ${msg}`);
    console.error('\n  Try reinstalling with: npm install -g @colbymchenry/codegraph\n');
    process.exit(1);
  }
}

// Dynamic import helper — tsc compiles import() to require() in CJS mode,
// which fails for ESM-only packages. This bypasses the transformation.
// eslint-disable-next-line @typescript-eslint/no-implied-eval
const importESM = new Function('specifier', 'return import(specifier)') as
  (specifier: string) => Promise<typeof import('@clack/prompts')>;

// When node:sqlite is unavailable (Node < 22.5), eagerly initialize the
// sql.js WASM fallback so any database open later works transparently.
// Must complete before main() or the installer runs.
const wasmReady = needsWasmFallback()
  ? import('../db/sqlite-adapter').then(async ({ ensureSqlJsReady }) => {
      await ensureSqlJsReady();
      process.stderr.write(
        '[CodeGraph] Using sql.js WASM SQLite backend (node:sqlite unavailable on Node ' +
        process.version + ').\n' +
        '[CodeGraph] WAL mode disabled; index writes may be slower.\n',
      );
    })
  : Promise.resolve();

// Check if running with no arguments - run installer
if (process.argv.length === 2) {
  wasmReady.then(() =>
    import('../installer').then(({ runInstaller }) =>
      runInstaller()
    )
  ).catch((err) => {
    console.error('Installation failed:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
} else {
  // Normal CLI flow
  wasmReady.then(() => main()).catch((err) => {
    console.error('Startup failed:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}

process.on('uncaughtException', (error) => {
  console.error('[CodeGraph] Uncaught exception:', error);
  process.exitCode = 1;
});

process.on('unhandledRejection', (reason) => {
  console.error('[CodeGraph] Unhandled rejection:', reason);
  process.exitCode = 1;
});

async function main(): Promise<void> {

const program = new Command();

// Version from package.json
const packageJson = JSON.parse(
  fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf-8')
);

// =============================================================================
// ANSI Color Helpers (avoid chalk ESM issues)
// =============================================================================

const colors = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  cyan: '\x1b[36m',
  white: '\x1b[37m',
  gray: '\x1b[90m',
};

const chalk = {
  bold: (s: string) => `${colors.bold}${s}${colors.reset}`,
  dim: (s: string) => `${colors.dim}${s}${colors.reset}`,
  red: (s: string) => `${colors.red}${s}${colors.reset}`,
  green: (s: string) => `${colors.green}${s}${colors.reset}`,
  yellow: (s: string) => `${colors.yellow}${s}${colors.reset}`,
  blue: (s: string) => `${colors.blue}${s}${colors.reset}`,
  cyan: (s: string) => `${colors.cyan}${s}${colors.reset}`,
  white: (s: string) => `${colors.white}${s}${colors.reset}`,
  gray: (s: string) => `${colors.gray}${s}${colors.reset}`,
};

program
  .name('codegraph')
  .description('Code intelligence and knowledge graph for any codebase')
  .version(packageJson.version);

// =============================================================================
// Helper Functions
// =============================================================================

/**
 * Resolve project path from argument or current directory
 * Walks up parent directories to find nearest initialized CodeGraph project
 * (must have .codegraph-wx/codegraph.db, not just .codegraph-wx/lessons.db)
 */
function resolveProjectPath(pathArg?: string): string {
  const absolutePath = path.resolve(pathArg || process.cwd());

  // If exact path is initialized (has codegraph.db), use it
  if (isQueryProject(absolutePath)) {
    return absolutePath;
  }

  // Walk up to find nearest parent with CodeGraph initialized
  let current = absolutePath;
  const root = path.parse(current).root;

  while (current !== root) {
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;

    if (isQueryProject(current)) {
      return current;
    }
  }

  // Not found - return original path (will fail later with helpful error)
  return absolutePath;
}

/**
 * Format a number with commas
 */
function formatNumber(n: number): string {
  return n.toLocaleString();
}

/**
 * Format duration in milliseconds to human readable
 */
function formatDuration(ms: number): string {
  if (ms < 1000) {
    return `${ms}ms`;
  }
  const seconds = ms / 1000;
  if (seconds < 60) {
    return `${seconds.toFixed(1)}s`;
  }
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  return `${minutes}m ${remainingSeconds.toFixed(0)}s`;
}

// Shimmer progress renderer (runs in a worker thread for smooth animation)
// Imported at top of file from '../ui/shimmer-progress'

/**
 * Create a plain-text progress callback for --verbose mode.
 * No animations, no ANSI tricks — just timestamped lines to stdout.
 */
function createVerboseProgress(): (progress: { phase: string; current: number; total: number; currentFile?: string }) => void {
  let lastPhase = '';
  let lastPct = -1;
  const startTime = Date.now();

  return (progress) => {
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);

    if (progress.phase !== lastPhase) {
      lastPhase = progress.phase;
      lastPct = -1;
      console.log(`[${elapsed}s] Phase: ${progress.phase}`);
    }

    if (progress.total > 0) {
      const pct = Math.floor((progress.current / progress.total) * 100);
      // Log every 5% to keep output manageable
      if (pct >= lastPct + 5 || progress.current === progress.total) {
        lastPct = pct;
        console.log(`[${elapsed}s]   ${progress.current}/${progress.total} (${pct}%)${progress.currentFile ? ` ${getGlyphs().dash} ${progress.currentFile}` : ''}`);
      }
    } else if (progress.current > 0) {
      // Scanning phase (no total yet) — log periodically
      if (progress.current % 1000 === 0 || progress.current === 1) {
        console.log(`[${elapsed}s]   ${formatNumber(progress.current)} files found`);
      }
    }
  };
}

/**
 * Print success message
 */
function success(message: string): void {
  console.log(chalk.green(getGlyphs().ok) + ' ' + message);
}

/**
 * Print error message
 */
function error(message: string): void {
  console.error(chalk.red(getGlyphs().err) + ' ' + message);
}

/**
 * Print info message
 */
function info(message: string): void {
  console.log(chalk.blue(getGlyphs().info) + ' ' + message);
}

/**
 * Print warning message
 */
function warn(message: string): void {
  console.log(chalk.yellow(getGlyphs().warn) + ' ' + message);
}

const CLI_RELATIONSHIP_SITE_LIMIT = 8;

function printRelationshipEntry(
  entry: RelatedSymbolRelationships,
  definitionLabel: 'caller' | 'definition',
  sitesFirst: boolean,
): void {
  const { lines: siteLines, omitted } = formatRelationshipSites(
    entry.sites,
    CLI_RELATIONSHIP_SITE_LIMIT,
  );
  const definition = `${definitionLabel}: ${formatDefinitionLocation(entry.node)}`;
  const details = sitesFirst ? [...siteLines, definition] : [definition, ...siteLines];

  console.log(
    chalk.cyan(entry.node.kind.padEnd(12)) +
    chalk.white(entry.node.name)
  );
  for (const line of details) console.log(chalk.dim(`  ${line}`));
  if (omitted > 0) console.log(chalk.dim(`  ... +${omitted} more relationship sites`));
  console.log();
}

type IndexResult = {
  success: boolean;
  complete?: boolean;
  filesIndexed: number;
  filesSkipped: number;
  filesErrored: number;
  nodesCreated: number;
  edgesCreated: number;
  errors: Array<{ message: string; filePath?: string; severity: string; code?: string }>;
  durationMs: number;
};

type IndexDiagnostic = IndexResult['errors'][number];

const LEGACY_INDEX_COVERAGE_WARNING =
  'Legacy index is usable; synthesis coverage is unverified. Run "codegraph index" to verify and upgrade coverage.';

/** Actionable, reason-specific guidance for a valid but incomplete index. */
function getIncompleteIndexHints(diagnostics: IndexDiagnostic[]): string[] {
  const codes = new Set(diagnostics.map((diagnostic) => diagnostic.code).filter(Boolean));
  const hints = ['The existing database is usable; only the reported graph coverage is missing.'];

  if (codes.has('synthesis_skipped_memory') || codes.has('synthesis_stopped_memory')) {
    hints.push(
      'Increase available V8/system memory headroom before running "codegraph sync" again; ' +
      'a retry under the same memory conditions may remain incomplete.'
    );
  }
  if (codes.has('synthesis_disabled')) {
    hints.push(
      'Dynamic-edge synthesis was explicitly disabled; re-run without ' +
      'CODEGRAPH_NO_SYNTHESIS=1 only if complete graph coverage is required.'
    );
  }
  if (codes.has('synthesis_pass_failed') || codes.has('synthesis_failed') || codes.has('synthesis_incremental_failed')) {
    hints.push('Fix the reported synthesis failure before retrying "codegraph sync".');
  }
  if (codes.has('framework_detection_failed') || codes.has('framework_post_extract_failed')) {
    hints.push('Fix the reported framework resolver failure before retrying "codegraph index".');
  }
  if (codes.has(DECLARATION_MACRO_RECOVERY_SKIPPED_CODE)) {
    hints.push(
      'Base AST symbols were indexed for the reported files, but declarations generated only ' +
      'by macros may be missing; run "codegraph sync" to retry full declaration-macro recovery ' +
      'for the affected files without rebuilding the whole index.'
    );
  }
  if (
    codes.has('files_not_indexed') ||
    diagnostics.some(
      (diagnostic) =>
        diagnostic.filePath !== undefined &&
        !isDeclarationMacroRecoverySkipped(diagnostic)
    )
  ) {
    hints.push('Fix the reported file errors, then run "codegraph index" to add the missing files.');
  }
  if (hints.length === 1) {
    hints.push('Resolve the reported diagnostics before retrying "codegraph index".');
  }

  return hints;
}

/**
 * Print indexing results using clack log methods
 */
function printIndexResult(clack: typeof import('@clack/prompts'), result: IndexResult, projectPath?: string): void {
  const hasFileErrors = result.filesErrored > 0;
  const globalDiagnostics = result.errors.filter((diagnostic) => !diagnostic.filePath);
  const warningCount = result.errors.filter((diagnostic) => diagnostic.severity === 'warning').length;
  const declarationMacroRecoverySkips = result.errors.filter(
    isDeclarationMacroRecoverySkipped
  );

  // Surface non-file-level failures (e.g. lock-acquisition failure
  // when another indexer is running) before the file-count branches.
  // Without this the CLI falls through to "No files found to index",
  // which is actively misleading — the index DID run, it just couldn't
  // get the lock.
  //
  // If success is false but no severity:'error' entry exists in
  // `result.errors` (degenerate case — shouldn't happen in practice
  // but worth guarding because the result shape is plumbed through
  // multiple call sites), fall back to a generic message rather than
  // continuing to the misleading "No files found" branch or throwing.
  if (!result.success && !hasFileErrors && result.filesIndexed === 0) {
    const generic = result.errors.find((e) => e.severity === 'error');
    clack.log.error(generic?.message ?? `Indexing failed ${getGlyphs().dash} no further details available`);
    return;
  }

  if (result.filesIndexed > 0) {
    if (!result.success) {
      clack.log.error(
        `Indexing incomplete ${getGlyphs().dash} processed ${formatNumber(result.filesIndexed)} files, ` +
        `but one or more required indexing phases did not finish`
      );
    } else if (result.complete === false) {
      clack.log.warn(
        `Indexed ${formatNumber(result.filesIndexed)} files with incomplete graph coverage`
      );
    } else if (hasFileErrors) {
      clack.log.success(`Indexed ${formatNumber(result.filesIndexed)} files (${formatNumber(result.filesErrored)} could not be parsed)`);
    } else {
      clack.log.success(`Indexed ${formatNumber(result.filesIndexed)} files`);
    }
    clack.log.info(`${formatNumber(result.nodesCreated)} nodes, ${formatNumber(result.edgesCreated)} edges in ${formatDuration(result.durationMs)}`);
    if (result.filesSkipped > 0) {
      clack.log.info(
        `${formatNumber(result.filesSkipped)} files produced no indexable symbols`
      );
    }
  } else if (hasFileErrors) {
    clack.log.error(`Indexing failed ${getGlyphs().dash} all ${formatNumber(result.filesErrored)} files had errors`);
  } else {
    clack.log.warn('No files found to index');
  }

  // Non-file diagnostics include recoverable tail failures such as an automatic
  // synthesis memory skip. Print them after the progress renderer has stopped
  // so an animated line can never erase the only warning.
  for (const diagnostic of globalDiagnostics) {
    if (diagnostic.severity === 'error') clack.log.error(diagnostic.message);
    else clack.log.warn(diagnostic.message);
  }

  if (declarationMacroRecoverySkips.length > 0) {
    clack.log.warn(
      `${formatNumber(declarationMacroRecoverySkips.length)} file(s) were indexed from their ` +
      'base AST without declaration-macro recovery; macro-generated declarations may be missing.'
    );
  }

  if (result.success && result.complete === false) {
    for (const hint of getIncompleteIndexHints(result.errors)) {
      clack.log.info(hint);
    }
  }

  if (hasFileErrors || globalDiagnostics.some((diagnostic) => diagnostic.severity === 'error')) {
    const errorsByCode = new Map<string, number>();
    for (const err of result.errors) {
      if (err.severity === 'error') {
        const code = err.code || 'unknown';
        errorsByCode.set(code, (errorsByCode.get(code) || 0) + 1);
      }
    }

    const codeLabels: Record<string, string> = {
      parse_error: 'files failed to parse',
      read_error: 'files could not be read',
      size_exceeded: 'files exceeded size limit',
      path_traversal: 'blocked paths',
      unsupported_language: 'unsupported language',
      parser_error: 'parser initialization failures',
      synthesis_skipped_memory: 'dynamic-edge synthesis skipped for memory safety',
      synthesis_stopped_memory: 'dynamic-edge synthesis stopped for memory safety',
      synthesis_pass_failed: 'dynamic-edge synthesis passes failed',
      synthesis_failed: 'dynamic-edge synthesis failures',
      framework_detection_failed: 'framework detection failures',
      framework_post_extract_failed: 'framework post-processing failures',
    };

    const breakdown = Array.from(errorsByCode)
      .map(([code, count]) => `${formatNumber(count)} ${codeLabels[code] || code}`)
      .join('\n');
    if (breakdown) clack.note(breakdown, 'Error breakdown');

    if (projectPath) {
      writeErrorLog(projectPath, result.errors);
      clack.log.info(`See ${codeGraphDirName()}/errors.log for details`);
    }

    if (result.success && result.filesIndexed > 0 && result.complete !== false) {
      clack.log.info(`The index is usable ${getGlyphs().dash} failed files are missing.`);
    }
  } else if (warningCount > 0 && projectPath) {
    writeErrorLog(projectPath, result.errors);
    clack.log.info(`See ${codeGraphDirName()}/errors.log for warning details`);
  } else if (projectPath) {
    const logPath = path.join(getCodeGraphDir(projectPath), 'errors.log');
    if (fs.existsSync(logPath)) {
      fs.unlinkSync(logPath);
    }
  }
}

/**
 * Write detailed error log to .codegraph-wx/errors.log
 */
function writeErrorLog(projectPath: string, errors: Array<{ message: string; filePath?: string; severity: string; code?: string }>): void {
  const cgDir = getCodeGraphDir(projectPath);
  if (!fs.existsSync(cgDir)) return;

  const logPath = path.join(cgDir, 'errors.log');

  // Group errors by file path
  const errorsByFile = new Map<string, Array<{ message: string; code?: string; severity: string }>>();
  const noFileErrors: Array<{ message: string; code?: string; severity: string }> = [];

  for (const err of errors) {
    if (err.filePath) {
      let list = errorsByFile.get(err.filePath);
      if (!list) {
        list = [];
        errorsByFile.set(err.filePath, list);
      }
      list.push({ message: err.message, code: err.code, severity: err.severity });
    } else {
      noFileErrors.push({ message: err.message, code: err.code, severity: err.severity });
    }
  }

  const lines: string[] = [
    `CodeGraph Error Log - ${new Date().toISOString()}`,
    `${errorsByFile.size} files with diagnostics`,
    '',
  ];

  for (const [filePath, fileErrors] of errorsByFile) {
    for (const err of fileErrors) {
      lines.push(`[${err.severity}] ${filePath}: ${err.message}`);
    }
  }

  for (const err of noFileErrors) {
    lines.push(`[${err.severity}] ${err.message}`);
  }

  fs.writeFileSync(logPath, lines.join('\n') + '\n');
}

// =============================================================================
// Commands
// =============================================================================

// Experimental CLI command; available without an environment switch.
program
  .command('locate')
  .description('Experimental: locate source clues from a requirement/issue using an existing index')
  .option('--file <path>', 'UTF-8 Markdown requirement or issue document (maximum 128 KiB)')
  .option('--text <text>', 'Requirement or issue text; mutually exclusive with --file')
  .option('-p, --path <path>', 'Indexed project path')
  .option('-j, --json', 'Output bounded JSON')
  .option('-v, --verbose', 'Include locate ranking scores and retrieval diagnostics')
  .option('--limit <number>', 'Maximum source candidates (1-20)', '10')
  .option('--timeout-ms <number>', 'Total query worker budget (1-60000 ms)', '45000')
  .option('--max-tokens <number>', 'Total output token limit (o200k_base, 512-32000)', '20000')
  .option('--max-tokens-per-clue <number>', 'Per-candidate token limit including evidence (128-8000)', '2000')
  .action(async (options: { file?: string; text?: string; path?: string; json?: boolean; verbose?: boolean; limit: string; timeoutMs: string; maxTokens: string; maxTokensPerClue: string }) => {
    try {
      if ((options.file !== undefined) === (options.text !== undefined)) throw new Error('Provide exactly one of --file or --text');
      const { locateIssue, readLocateDocument } = await import('../locate');
      const { boundLocateOutput } = await import('../locate/output');
      const document = options.file !== undefined ? readLocateDocument(options.file) : options.text!;
      const controller = new AbortController();
      const cancel = () => controller.abort();
      process.once('SIGINT', cancel);
      try {
        const result = await locateIssue(resolveProjectPath(options.path), document, {
          timeoutMs: Number(options.timeoutMs), maxCandidates: Number(options.limit),
          maxTokens: Number(options.maxTokens), maxTokensPerClue: Number(options.maxTokensPerClue), signal: controller.signal,
          outputFormat: options.json ? 'json' : 'text', verbose: options.verbose,
        });
        process.stdout.write(boundLocateOutput(result, options.json ? 'json' : 'text', options.verbose).output);
      } finally { process.removeListener('SIGINT', cancel); }
    } catch (err) {
      error(`Locate failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    }
  });

/**
 * codegraph init [path]
 */
program
  .command('init [path]')
  .description('Initialize CodeGraph in a project directory and build the initial index')
  .option('-i, --index', 'Deprecated: indexing now runs by default; flag accepted for backward compatibility')
  .option('-v, --verbose', 'Show detailed worker lifecycle and memory info')
  .action(async (pathArg: string | undefined, options: { index?: boolean; verbose?: boolean }) => {
    const projectPath = path.resolve(pathArg || process.cwd());
    const clack = await importESM('@clack/prompts');

    clack.intro('Initializing CodeGraph');

    try {
      if (isInitialized(projectPath)) {
        clack.log.warn(`Already initialized in ${projectPath}`);
        clack.log.info('Use "codegraph index" to re-index or "codegraph sync" to update');
        try {
          const { offerWatchFallback } = await import('../installer');
          await offerWatchFallback(clack, projectPath);
        } catch { /* non-fatal */ }
        clack.outro('');
        return;
      }

      const signalAbort = installCliSignalAbort();
      let result: IndexResult | undefined;
      let cg: import('../index').default | undefined;
      let exitCode = 0;
      try {
        const { default: CodeGraph } = await loadCodeGraph();
        // Keep the first index private until initialization succeeds; publishing
        // an empty generation first would make disposable fast-init unsafe.
        const progress = options.verbose ? undefined : createShimmerProgress();
        try {
          cg = await CodeGraph.init(projectPath, {
            index: true,
            verbose: options.verbose,
            signal: signalAbort.signal,
            onProgress: options.verbose ? createVerboseProgress() : progress!.onProgress,
            onIndexResult: value => { result = value; },
          });
        } catch (error) {
          if (result && !result.success && !signalAbort.receivedSignal) {
            printIndexResult(clack, result, projectPath);
            clack.outro('Index incomplete');
          }
          throw error;
        } finally { await progress?.stop(); }

        if (signalAbort.receivedSignal) {
          clack.log.warn(`Cancelled (${signalAbort.receivedSignal}); lock released`);
          exitCode = signalAbort.exitCode ?? 130;
        }
      } catch (err) {
        if (signalAbort.receivedSignal) {
          clack.log.warn(`Cancelled (${signalAbort.receivedSignal}); lock released`);
          exitCode = signalAbort.exitCode ?? 130;
        } else {
          clack.log.error(`Failed: ${err instanceof Error ? err.message : String(err)}`);
          exitCode = 1;
        }
      } finally {
        if (cg) {
          try {
            cg.destroy();
            await cg.whenIdle();
          } catch (closeErr) {
            if (exitCode === 0) {
              clack.log.error(`Failed: ${closeErr instanceof Error ? closeErr.message : String(closeErr)}`);
              exitCode = 1;
            }
          }
        }
        signalAbort.dispose();
      }
      if (exitCode !== 0) process.exit(exitCode);

      clack.log.success(`Initialized in ${projectPath}`);
      if (result) printIndexResult(clack, result, projectPath);

      try {
        const { offerWatchFallback } = await import('../installer');
        await offerWatchFallback(clack, projectPath);
      } catch { /* non-fatal */ }

      clack.outro(
        result?.complete === false ? 'Initialized with incomplete graph coverage' : 'Done'
      );
    } catch (err) {
      clack.log.error(`Failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

/**
 * codegraph uninit [path]
 */
program
  .command('uninit [path]')
  .description('Remove CodeGraph index data from a project')
  .option('-f, --force', 'Skip confirmation prompt')
  .action(async (pathArg: string | undefined, options: { force?: boolean }) => {
    const projectPath = resolveProjectPath(pathArg);

    try {
      if (!isInitialized(projectPath)) {
        warn(`CodeGraph is not initialized in ${projectPath}`);
        return;
      }

      if (!options.force) {
        // Confirm with user
        const readline = await import('readline');
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        const answer = await new Promise<string>((resolve) => {
          rl.question(
            chalk.yellow(`${getGlyphs().warn} This will permanently delete CodeGraph index data. Continue? (y/N) `),
            resolve
          );
        });
        rl.close();

        if (answer.toLowerCase() !== 'y') {
          info('Cancelled');
          return;
        }
      }

      const { default: CodeGraph } = await loadCodeGraph();
      const cg = CodeGraph.openSync(projectPath);
      cg.uninitialize();

      // Clean up any git sync hooks we installed (no-op if none / not a repo).
      try {
        const { removeGitSyncHook } = await import('../sync/git-hooks');
        const removed = removeGitSyncHook(projectPath);
        if (removed.installed.length > 0) {
          info(`Removed git ${removed.installed.join(', ')} sync hook${removed.installed.length > 1 ? 's' : ''}`);
        }
      } catch { /* non-fatal */ }

      success(`Removed CodeGraph index data from ${projectPath}`);
    } catch (err) {
      error(`Failed to uninitialize: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

/**
 * codegraph index [path]
 */
program
  .command('index [path]')
  .description('Index all files in the project')
  .option('-f, --force', 'Force full re-index even if already indexed')
  .option('-q, --quiet', 'Suppress progress output')
  .option('-v, --verbose', 'Show detailed worker lifecycle and memory info')
  .action(async (pathArg: string | undefined, options: { force?: boolean; quiet?: boolean; verbose?: boolean }) => {
    const projectPath = resolveProjectPath(pathArg);

    try {
      if (!isInitialized(projectPath)) {
        error(`CodeGraph not initialized in ${projectPath}`);
        info('Run "codegraph init" first');
        process.exit(1);
      }

      const signalAbort = installCliSignalAbort({ quiet: options.quiet });
      let exitCode = 0;
      let cg: import('../index').default | undefined;
      try {
        const { default: CodeGraph } = await loadCodeGraph();
        cg = await CodeGraph.open(projectPath);

        if (options.quiet) {
          // Quiet mode: no UI, just run
          if (options.force && !signalAbort.signal.aborted) cg.clear();
          const result = await cg.indexAll({ signal: signalAbort.signal });
          if (signalAbort.receivedSignal) {
            exitCode = signalAbort.exitCode ?? 130;
          } else if (!result.success) {
            exitCode = 1;
          }
        } else {
          const clack = await importESM('@clack/prompts');
          clack.intro('Indexing project');

          if (options.force && !signalAbort.signal.aborted) {
            cg.clear();
            clack.log.info('Cleared existing index');
          }

          let result: IndexResult;

          if (options.verbose) {
            result = await cg.indexAll({
              onProgress: createVerboseProgress(),
              verbose: true,
              signal: signalAbort.signal,
            });
          } else {
            process.stdout.write(`${colors.dim}${getGlyphs().rail}${colors.reset}\n`);
            const progress = createShimmerProgress();
            try {
              result = await cg.indexAll({
                onProgress: progress.onProgress,
                signal: signalAbort.signal,
              });
            } finally {
              await progress.stop();
            }
          }

          if (signalAbort.receivedSignal) {
            clack.log.warn(`Cancelled (${signalAbort.receivedSignal}); lock released`);
            exitCode = signalAbort.exitCode ?? 130;
          } else {
            printIndexResult(clack, result, projectPath);

            if (!result.success) {
              exitCode = 1;
            } else {
              clack.outro(
                result.complete === false ? 'Index usable with incomplete graph coverage' : 'Done'
              );
            }
          }
        }
      } catch (err) {
        if (signalAbort.receivedSignal) {
          if (!options.quiet) {
            warn(`Cancelled (${signalAbort.receivedSignal}); lock released`);
          }
          exitCode = signalAbort.exitCode ?? 130;
        } else {
          error(`Failed to index: ${err instanceof Error ? err.message : String(err)}`);
          exitCode = 1;
        }
      } finally {
        if (cg) {
          try {
            cg.destroy();
            await cg.whenIdle();
          } catch (closeErr) {
            if (exitCode === 0) {
              error(`Failed to index: ${closeErr instanceof Error ? closeErr.message : String(closeErr)}`);
              exitCode = 1;
            }
          }
        }
        signalAbort.dispose();
      }
      if (exitCode !== 0) process.exit(exitCode);
    } catch (err) {
      error(`Failed to index: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

/**
 * codegraph sync [path]
 */
program
  .command('sync [path]')
  .description('Sync changes since last index')
  .option('-q, --quiet', 'Suppress output (for git hooks)')
  .option('-v, --verbose', 'Show detailed sync phase and worker timing')
  .action(async (pathArg: string | undefined, options: { quiet?: boolean; verbose?: boolean }) => {
    const projectPath = resolveProjectPath(pathArg);
    const commandStarted = performance.now();

    try {
      if (!isQueryProject(projectPath)) {
        if (!options.quiet) {
          error(`CodeGraph not initialized in ${projectPath}`);
        }
        process.exit(1);
      }

      const signalAbort = installCliSignalAbort({ quiet: options.quiet });
      let exitCode = 0;
      let cg: import('../index').default | undefined;
      try {
        const moduleLoadStarted = performance.now();
        const { default: CodeGraph } = await loadCodeGraph();
        const moduleLoadMs = performance.now() - moduleLoadStarted;
        const databaseOpenStarted = performance.now();
        cg = await CodeGraph.open(projectPath);
        const databaseOpenMs = performance.now() - databaseOpenStarted;

        if (options.quiet) {
          await cg.sync({ throwOnLockUnavailable: true, signal: signalAbort.signal });
          if (signalAbort.receivedSignal) {
            exitCode = signalAbort.exitCode ?? 130;
          }
        } else {
          const clack = await importESM('@clack/prompts');
          clack.intro('Syncing CodeGraph');

          process.stdout.write(`${colors.dim}${getGlyphs().rail}${colors.reset}\n`);
          const progress = createShimmerProgress();

          const syncPipelineStarted = performance.now();
          let result: Awaited<ReturnType<typeof cg.sync>>;
          try {
            result = await cg.sync({
              displayOnlyProgress: true,
              onScanFallback: message => console.log(message),
              onProgress: progress.onProgress,
              verbose: options.verbose,
              throwOnLockUnavailable: true,
              signal: signalAbort.signal,
            });
          } finally {
            await progress.stop();
          }
          const syncPipelineMs = performance.now() - syncPipelineStarted;

          if (signalAbort.receivedSignal) {
            clack.log.warn(`Cancelled (${signalAbort.receivedSignal}); lock released`);
            exitCode = signalAbort.exitCode ?? 130;
          } else {
            if (options.verbose) {
              console.log(
                `[sync] command phases moduleLoad=${Math.round(moduleLoadMs)}ms ` +
                `databaseOpen=${Math.round(databaseOpenMs)}ms ` +
                `syncPipeline=${Math.round(syncPipelineMs)}ms ` +
                `total=${Math.round(performance.now() - commandStarted)}ms`,
              );
            }

            const totalChanges = result.filesAdded + result.filesModified + result.filesRemoved;
            const legacyUnverified = !result.coverageVerified && cg.getIndexCompleteness().legacyUnverified === true;

            if (totalChanges === 0) {
              clack.log.info(result.complete === false
                ? 'No source changes; graph coverage is incomplete'
                : legacyUnverified
                  ? 'No source changes; legacy synthesis coverage is unverified'
                  : 'Already up to date');
            } else {
              clack.log.success(`Synced ${formatNumber(totalChanges)} changed files`);
              const details: string[] = [];
              if (result.filesAdded > 0) details.push(`Added: ${result.filesAdded}`);
              if (result.filesModified > 0) details.push(`Modified: ${result.filesModified}`);
              if (result.filesRemoved > 0) details.push(`Removed: ${result.filesRemoved}`);
              // The extraction result's duration excludes resolution and maintenance.
              // Report the entire sync call, matching command phases.syncPipeline.
              clack.log.info(`${details.join(', ')} ${getGlyphs().dash} ${formatNumber(result.nodesUpdated)} nodes in ${formatDuration(Math.round(syncPipelineMs))}`);
            }

            if (result.complete === false) {
              for (const diagnostic of result.errors ?? []) clack.log.warn(diagnostic.message);
              for (const hint of getIncompleteIndexHints(result.errors ?? [])) clack.log.info(hint);
            } else if (legacyUnverified) {
              clack.log.warn(LEGACY_INDEX_COVERAGE_WARNING);
            }
            clack.outro(result.complete === false
              ? 'Sync usable with incomplete graph coverage'
              : legacyUnverified ? 'Legacy index usable; synthesis coverage unverified' : 'Done');
          }
        }
      } catch (err) {
        if (signalAbort.receivedSignal) {
          if (!options.quiet) {
            warn(`Cancelled (${signalAbort.receivedSignal}); lock released`);
          }
          exitCode = signalAbort.exitCode ?? 130;
        } else {
          if (!options.quiet) {
            error(`Failed to sync: ${err instanceof Error ? err.message : String(err)}`);
          }
          exitCode = 1;
        }
      } finally {
        if (cg) {
          try {
            cg.destroy();
            await cg.whenIdle();
          } catch (closeErr) {
            if (exitCode === 0) {
              if (!options.quiet) {
                error(`Failed to sync: ${closeErr instanceof Error ? closeErr.message : String(closeErr)}`);
              }
              exitCode = 1;
            }
          }
        }
        signalAbort.dispose();
      }
      if (exitCode !== 0) process.exit(exitCode);
    } catch (err) {
      if (!options.quiet) {
        error(`Failed to sync: ${err instanceof Error ? err.message : String(err)}`);
      }
      process.exit(1);
    }
  });

/**
 * codegraph status [path]
 */
program
  .command('status [path]')
  .description('Show index status and statistics')
  .option('-j, --json', 'Output as JSON')
  .action(async (pathArg: string | undefined, options: { json?: boolean }) => {
    const projectPath = resolveProjectPath(pathArg);
    // The directory the user actually ran from, before walking up to the index
    // root. Used to detect when the resolved index lives in a different git
    // working tree (e.g. a nested worktree borrowing the main checkout's index).
    const startPath = path.resolve(pathArg || process.cwd());
    const worktreeMismatch = detectWorktreeIndexMismatch(startPath, projectPath);

    try {
      if (!isQueryProject(projectPath)) {
        if (options.json) {
          console.log(JSON.stringify({
            initialized: false,
            version: packageJson.version,
            projectPath,
            indexPath: getCodeGraphDir(projectPath),
            lastIndexed: null,
          }));
          return;
        }
        console.log(chalk.bold('\nCodeGraph Status\n'));
        info(`Project: ${projectPath}`);
        warn('Not initialized');
        info('Run "codegraph init" to initialize');
        return;
      }

      const { default: CodeGraph } = await loadCodeGraph();
      const cg = await openQueryGraph(CodeGraph, projectPath);
      const stats = cg.getStats();
      const changes = cg.getChangedFiles();
      const backend = cg.getBackend();
      const journalMode = cg.getJournalMode();

      const buildInfo = cg.getIndexBuildInfo();
      const completeness = cg.getIndexCompleteness();
      const reindexRecommended = cg.isIndexStale();

      // Lightweight read-only glossary status summary (zero LLM calls, <10ms)
      let glossarySummary: import('../glossary').GlossaryStatusSummary | null = null;
      try {
        const { getGlossaryStatusSummary } = await import('../glossary');
        glossarySummary = getGlossaryStatusSummary(
          cg.getExploreQueryConnection(),
          cg.getProjectRoot(),
          cg.getDataDirectory(),
        );
      } catch {
        glossarySummary = null;
      }

      // JSON output mode
      if (options.json) {
        const lastIndexedMs = cg.getLastIndexedAt();
        console.log(JSON.stringify({
          initialized: true,
          version: packageJson.version,
          projectPath,
          indexPath: getCodeGraphDir(projectPath),
          lastIndexed: lastIndexedMs != null ? new Date(lastIndexedMs).toISOString() : null,
          fileCount: stats.fileCount,
          nodeCount: stats.nodeCount,
          edgeCount: stats.edgeCount,
          dbSizeBytes: stats.dbSizeBytes,
          backend,
          journalMode,
          nodesByKind: stats.nodesByKind,
          languages: Object.entries(stats.filesByLanguage).filter(([, count]) => count > 0).map(([lang]) => lang),
          pendingChanges: {
            added: changes.added.length,
            modified: changes.modified.length,
            removed: changes.removed.length,
          },
          worktreeMismatch: worktreeMismatch
            ? { worktreeRoot: worktreeMismatch.worktreeRoot, indexRoot: worktreeMismatch.indexRoot }
            : null,
          glossary: glossarySummary,
          index: {
            builtWithVersion: buildInfo.version,
            builtWithExtractionVersion: buildInfo.extractionVersion,
            currentExtractionVersion: EXTRACTION_VERSION,
            reindexRecommended,
            completeness: completeness.status,
            diagnostics: completeness.diagnostics,
            ...(completeness.legacyUnverified ? {
              legacyUnverified: true,
              coverageWarning: LEGACY_INDEX_COVERAGE_WARNING,
            } : {}),
          },
        }));
        cg.destroy();
        return;
      }

      console.log(chalk.bold('\nCodeGraph Status\n'));

      // Project info
      console.log(chalk.cyan('Project:'), projectPath);
      if (worktreeMismatch) {
        warn(worktreeMismatchWarning(worktreeMismatch));
      }
      console.log();

      // Index stats
      console.log(chalk.bold('Index Statistics:'));
      console.log(`  Files:     ${formatNumber(stats.fileCount)}`);
      console.log(`  Nodes:     ${formatNumber(stats.nodeCount)}`);
      console.log(`  Edges:     ${formatNumber(stats.edgeCount)}`);
      console.log(`  DB Size:   ${(stats.dbSizeBytes / 1024 / 1024).toFixed(2)} MB`);
      // Surface the active SQLite backend.
      const backendLabel = backend === 'node-sqlite'
        ? chalk.green(`node:sqlite ${getGlyphs().dash} built-in (full WAL)`)
        : chalk.yellow(`sql.js ${getGlyphs().dash} WASM fallback (no WAL)`);
      console.log(`  Backend:   ${backendLabel}`);
      // Effective journal mode: 'wal' means concurrent reads never block on a
      // writer; anything else means they can ("database is locked"). node:sqlite
      // supports WAL everywhere, so a non-wal mode means the filesystem can't
      // (network mounts, WSL2 /mnt). See issue #238.
      const journalLabel = journalMode === 'wal'
        ? chalk.green('wal')
        : chalk.yellow(`${journalMode || 'unknown'} ${getGlyphs().dash} WAL inactive; reads can block on writes`);
      console.log(`  Journal:   ${journalLabel}`);
      const completenessLabel = completeness.status === 'complete'
        ? chalk.green('complete')
        : completeness.status === 'incomplete'
          ? chalk.yellow('incomplete')
          : completeness.legacyUnverified
            ? chalk.yellow('legacy index usable; synthesis coverage unverified')
            : chalk.yellow('unknown (index predates completeness tracking)');
      console.log(`  Coverage:  ${completenessLabel}`);
      if (completeness.legacyUnverified) {
        info(LEGACY_INDEX_COVERAGE_WARNING);
      } else if (completeness.status === 'incomplete') {
        for (const diagnostic of completeness.diagnostics) {
          warn(diagnostic.message);
        }
        for (const hint of getIncompleteIndexHints(completeness.diagnostics)) {
          info(hint);
        }
      }
      console.log();

      // Node breakdown
      console.log(chalk.bold('Nodes by Kind:'));
      const nodesByKind = Object.entries(stats.nodesByKind)
        .filter(([, count]) => count > 0)
        .sort((a, b) => b[1] - a[1]);
      for (const [kind, count] of nodesByKind) {
        console.log(`  ${kind.padEnd(15)} ${formatNumber(count)}`);
      }
      console.log();

      // Language breakdown
      console.log(chalk.bold('Files by Language:'));
      const filesByLang = Object.entries(stats.filesByLanguage)
        .filter(([, count]) => count > 0)
        .sort((a, b) => b[1] - a[1]);
      for (const [lang, count] of filesByLang) {
        console.log(`  ${lang.padEnd(15)} ${formatNumber(count)}`);
      }
      console.log();

      // Repository Glossary status
      if (glossarySummary) {
        console.log(chalk.bold('Repository Glossary:'));
        if (glossarySummary.exists) {
          const verifiedTotal = glossarySummary.verifiedTerms + glossarySummary.conventionalTerms;
          const updatedStr = glossarySummary.generatedAt ? glossarySummary.generatedAt.slice(0, 10) : 'unknown';
          console.log(
            `  Status:    ${chalk.green(`${glossarySummary.scopeCount} scopes, ${formatNumber(glossarySummary.totalTerms)} terms`)} ` +
            `(verified: ${verifiedTotal}, reviewed: ${glossarySummary.reviewedTerms}, updated: ${updatedStr})`,
          );
          if (glossarySummary.needsReviewTerms > 0) {
            console.log(`  Review:    ${chalk.yellow(`${glossarySummary.needsReviewTerms} term(s) need review`)} (run "codegraph glossary export-review")`);
          }
          if (glossarySummary.uncoveredScopes.length > 0) {
            const preview = glossarySummary.uncoveredScopes.slice(0, 6).join(', ');
            const suffix = glossarySummary.uncoveredScopes.length > 6 ? `, +${glossarySummary.uncoveredScopes.length - 6} more` : '';
            console.log(`  Uncovered: ${chalk.yellow(`${glossarySummary.uncoveredScopes.length} dir(s)`)} (${preview}${suffix}) — run "codegraph glossary generate --incremental"`);
          }
        } else {
          console.log(`  Status:    ${chalk.dim('not generated')} (run "codegraph glossary generate" to enable Chinese/domain stem expansion)`);
        }
        console.log();
      }

      // Pending changes
      const totalChanges = changes.added.length + changes.modified.length + changes.removed.length;
      if (totalChanges > 0) {
        console.log(chalk.bold('Pending Changes:'));
        if (changes.added.length > 0) {
          console.log(`  Added:     ${changes.added.length} files`);
        }
        if (changes.modified.length > 0) {
          console.log(`  Modified:  ${changes.modified.length} files`);
        }
        if (changes.removed.length > 0) {
          console.log(`  Removed:   ${changes.removed.length} files`);
        }
        info('Run "codegraph sync" to update the index');
      } else {
        success(completeness.legacyUnverified ? 'Indexed source files are up to date' : 'Index is up to date');
      }
      console.log();

      // Re-index hint: the index was built by an older engine than the one now
      // running, so a rebuild would add data a migration can't backfill.
      if (reindexRecommended) {
        const builtWith = buildInfo.version ? `v${buildInfo.version.replace(/^v/, '')}` : 'an earlier version';
        warn(`Index was built by ${builtWith}; re-index to pick up this engine's improvements.`);
        info('Run "codegraph index" to refresh extraction and verify coverage');
        console.log();
      }

      cg.destroy();
    } catch (err) {
      error(`Failed to get status: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

/**
 * codegraph query <search>
 */
program
  .command('query <search>')
  .description('Search for bare or qualified symbols by exact, case-sensitive match (use --fuzzy for prefix/substring/edit-distance behavior)')
  .option('-p, --path <path>', 'Project path')
  .option('-l, --limit <number>', 'Maximum results', '10')
  .option('-k, --kind <kind>', 'Filter by node kind (function, class, etc.)')
  .option('-j, --json', 'Output as JSON')
  .option('--path-hint <path>', 'Soft file-path hint used to rank same-named symbols without filtering other candidates')
  .option('--fuzzy', 'Use fuzzy matching (FTS prefix + substring + edit-distance fallback) instead of strict exact match')
  .action(async (search: string, options: { path?: string; pathHint?: string; limit?: string; kind?: string; json?: boolean; fuzzy?: boolean }) => {
    const projectPath = resolveProjectPath(options.path);

    try {
      if (!isQueryProject(projectPath)) {
        error(`CodeGraph not initialized in ${projectPath}`);
        process.exit(1);
      }

      const { default: CodeGraph } = await loadCodeGraph();
      const cg = await openQueryGraph(CodeGraph, projectPath);

      const limit = parseInt(options.limit || '10', 10);
      const pathHint = options.pathHint?.trim() || undefined;
      // Default is a strict case-sensitive exact match: `query getUser`
      // returns only nodes named exactly `getUser` — no prefix / case-folded
      // / fuzzy fallback. Pass `--fuzzy` to opt back into the FTS → substring
      // → edit-distance chain. `kind:` / `lang:` / `path:` filters narrow
      // either mode.
      const rawResults = cg.searchNodes(search, {
        limit,
        kinds: options.kind ? [options.kind as any] : undefined,
        exact: !options.fuzzy,
        pathHint,
      });

      // Mirror the MCP search down-rank so the CLI also surfaces the
      // hand-written implementation before protobuf/gRPC scaffolding
      // when both share a name. See extraction/generated-detection.ts.
      const { isGeneratedFile } = await import('../extraction/generated-detection');
      const results = pathHint
        ? rawResults
        : [...rawResults].sort((a, b) => {
            const aGen = isGeneratedFile(a.node.filePath) ? 1 : 0;
            const bGen = isGeneratedFile(b.node.filePath) ? 1 : 0;
            return aGen - bGen;
          });

      if (options.json) {
        console.log(JSON.stringify(results, null, 2));
      } else {
        if (results.length === 0) {
          info(`No results found for "${search}"`);
        } else {
          console.log(chalk.bold(`\nSearch Results for "${search}":\n`));

          for (const result of results) {
            const node = result.node;
            const location = formatQueryLocation(node.filePath, node.startLine, node.endLine);
            const score = chalk.dim(`(${(result.score * 100).toFixed(0)}%)`);

            console.log(
              chalk.cyan(node.kind.padEnd(12)) +
              chalk.white(node.name) +
              ' ' + score
            );
            console.log(chalk.dim(`  ${location}`));
            if (node.qualifiedName && node.qualifiedName !== node.name) {
              console.log(chalk.dim(`  ${node.qualifiedName}`));
            }
            if (node.signature) {
              console.log(chalk.dim(`  ${node.signature}`));
            }
            console.log();
          }
        }
      }

      cg.destroy();
    } catch (err) {
      error(`Search failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

program
  .command('explore <query...>')
  .description('Explore symbol names, source files, and code terms together to see related source and call paths')
  .option('-p, --path <path>', 'Project path')
  .option('--max-files <number>', 'Maximum files to return (1–20; default depends on project size)')
  .action(async (words: string[], options: { path?: string; maxFiles?: string }) => {
    try {
      const query = words.join(' ');
      const maxFiles = options.maxFiles === undefined ? undefined : Number(options.maxFiles);
      if (maxFiles !== undefined && (!Number.isInteger(maxFiles) || maxFiles < 1 || maxFiles > 20)) {
        throw new Error('--max-files must be an integer from 1 to 20');
      }
      const projectPath = resolveProjectPath(options.path);
      if (!isQueryProject(projectPath)) throw new Error(`CodeGraph not initialized in ${projectPath}. Run "codegraph init" first.`);

      const { default: CodeGraph } = await loadCodeGraph();
      const { createUpstreamExploreGraph } = await import('../mcp/upstream-explore-adapter');
      const { ToolHandler: Explore } = await import('../upstream-explore/mcp/tools');
      const graph = await openQueryGraph(CodeGraph, projectPath);
      try {
        const result = await new Explore(createUpstreamExploreGraph(graph, { likePrefilter: false }), {
          names: { explore: 'codegraph explore', node: 'codegraph node' },
          served: new Set(['explore', 'node']),
        }).execute('codegraph_explore', { query, maxFiles });
        const text = result.content.map(item => item.text).join('\n');
        if (result.isError) throw new Error(text);
        console.log(text);
      } finally {
        graph.close();
        await graph.whenIdle();
      }
    } catch (err) {
      error(`Explore failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    }
  });

/**
 * codegraph files [path]
 */
program
  .command('files')
  .description('Show project file structure from the index')
  .option('-p, --path <path>', 'Project path')
  .option('--filter <dir>', 'Filter to files under this directory')
  .option('--pattern <glob>', 'Filter files matching this glob pattern')
  .option('--format <format>', 'Output format (tree, flat, grouped)', 'tree')
  .option('--max-depth <number>', 'Maximum directory depth for tree format')
  .option('--no-metadata', 'Hide file metadata (language, symbol count)')
  .option('-j, --json', 'Output as JSON')
  .action(async (options: {
    path?: string;
    filter?: string;
    pattern?: string;
    format?: string;
    maxDepth?: string;
    metadata?: boolean;
    json?: boolean;
  }) => {
    const projectPath = resolveProjectPath(options.path);

    try {
      if (!isQueryProject(projectPath)) {
        error(`CodeGraph not initialized in ${projectPath}`);
        process.exit(1);
      }

      const { default: CodeGraph } = await loadCodeGraph();
      const cg = await openQueryGraph(CodeGraph, projectPath);
      let files = cg.getFiles();

      if (files.length === 0) {
        info('No files indexed. Run "codegraph index" first.');
        cg.destroy();
        return;
      }

      // Filter by path prefix
      if (options.filter) {
        const filter = options.filter;
        files = files.filter(f => f.path.startsWith(filter) || f.path.startsWith('./' + filter));
      }

      // Filter by glob pattern
      if (options.pattern) {
        const regex = globToRegex(options.pattern);
        files = files.filter(f => regex.test(f.path));
      }

      if (files.length === 0) {
        info('No files found matching the criteria.');
        cg.destroy();
        return;
      }

      // JSON output
      if (options.json) {
        const output = files.map(f => ({
          path: f.path,
          language: f.language,
          nodeCount: f.nodeCount,
          size: f.size,
        }));
        console.log(JSON.stringify(output, null, 2));
        cg.destroy();
        return;
      }

      const includeMetadata = options.metadata !== false;
      const format = options.format || 'tree';
      const maxDepth = options.maxDepth ? parseInt(options.maxDepth, 10) : undefined;

      // Format output
      switch (format) {
        case 'flat':
          console.log(chalk.bold(`\nFiles (${files.length}):\n`));
          for (const file of files.sort((a, b) => a.path.localeCompare(b.path))) {
            if (includeMetadata) {
              console.log(`  ${file.path} ${chalk.dim(`(${file.language}, ${file.nodeCount} symbols)`)}`);
            } else {
              console.log(`  ${file.path}`);
            }
          }
          break;

        case 'grouped':
          console.log(chalk.bold(`\nFiles by Language (${files.length} total):\n`));
          const byLang = new Map<string, typeof files>();
          for (const file of files) {
            const existing = byLang.get(file.language) || [];
            existing.push(file);
            byLang.set(file.language, existing);
          }
          const sortedLangs = [...byLang.entries()].sort((a, b) => b[1].length - a[1].length);
          for (const [lang, langFiles] of sortedLangs) {
            console.log(chalk.cyan(`${lang} (${langFiles.length}):`));
            for (const file of langFiles.sort((a, b) => a.path.localeCompare(b.path))) {
              if (includeMetadata) {
                console.log(`  ${file.path} ${chalk.dim(`(${file.nodeCount} symbols)`)}`);
              } else {
                console.log(`  ${file.path}`);
              }
            }
            console.log();
          }
          break;

        case 'tree':
        default:
          console.log(chalk.bold(`\nProject Structure (${files.length} files):\n`));
          printFileTree(files, includeMetadata, maxDepth, chalk);
          break;
      }

      console.log();
      cg.destroy();
    } catch (err) {
      error(`Failed to list files: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

/**
 * Convert glob pattern to regex
 */
function globToRegex(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '{{GLOBSTAR}}')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/\{\{GLOBSTAR\}\}/g, '.*');
  return new RegExp(escaped);
}

/**
 * Print files as a tree
 */
function printFileTree(
  files: { path: string; language: string; nodeCount: number }[],
  includeMetadata: boolean,
  maxDepth: number | undefined,
  chalk: { dim: (s: string) => string; cyan: (s: string) => string }
): void {
  interface TreeNode {
    name: string;
    children: Map<string, TreeNode>;
    file?: { language: string; nodeCount: number };
  }

  const root: TreeNode = { name: '', children: new Map() };

  for (const file of files) {
    const parts = file.path.split('/');
    let current = root;

    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (!part) continue;

      if (!current.children.has(part)) {
        current.children.set(part, { name: part, children: new Map() });
      }
      current = current.children.get(part)!;

      if (i === parts.length - 1) {
        current.file = { language: file.language, nodeCount: file.nodeCount };
      }
    }
  }

  const renderNode = (node: TreeNode, prefix: string, isLast: boolean, depth: number): void => {
    if (maxDepth !== undefined && depth > maxDepth) return;

    const glyphs = getGlyphs();
    const connector = isLast ? glyphs.treeLast : glyphs.treeBranch;
    const childPrefix = isLast ? '    ' : glyphs.treePipe;

    if (node.name) {
      let line = prefix + connector + node.name;
      if (node.file && includeMetadata) {
        line += chalk.dim(` (${node.file.language}, ${node.file.nodeCount} symbols)`);
      }
      console.log(line);
    }

    const children = [...node.children.values()];
    children.sort((a, b) => {
      const aIsDir = a.children.size > 0 && !a.file;
      const bIsDir = b.children.size > 0 && !b.file;
      if (aIsDir !== bIsDir) return aIsDir ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    for (let i = 0; i < children.length; i++) {
      const child = children[i]!;
      const nextPrefix = node.name ? prefix + childPrefix : prefix;
      renderNode(child, nextPrefix, i === children.length - 1, depth + 1);
    }
  };

  renderNode(root, '', true, 0);
}

/** Explicit service management is opt-in; existing serve defaults stay unchanged. */
const serviceCommand = program
  .command('service')
  .description('Manage the persistent local MCP service for an initialized project');

for (const action of ['start', 'status', 'stop'] as const) {
  const command = serviceCommand
    .command(action)
    .description({
      start: 'Start a persistent shared MCP service (does not replace an automatic daemon)',
      status: 'Check the actual shared service handshake and project identity',
      stop: 'Gracefully stop the shared service and disconnect its clients',
    }[action])
    .option('-p, --path <path>', 'Project path (defaults to current directory)')
    .option('--json', 'Print machine-readable status');
  if (action === 'start') {
    command.option('--no-watch', 'Disable the service file watcher');
    command.option('--no-catchup', 'Disable automatic startup catch-up sync');
  }
  command.action(async (options: { path?: string; json?: boolean; watch?: boolean; catchup?: boolean }) => {
    try {
      const projectPath = path.resolve(options.path || process.cwd());
      if (action === 'start' && options.watch === false) process.env.CODEGRAPH_NO_WATCH = '1';
      if (action === 'start' && options.catchup === false) process.env.CODEGRAPH_NO_CATCHUP = '1';
      const service = await import('../mcp/service');
      const status = await ({ start: service.startService, status: service.getServiceStatus, stop: service.stopService }[action])(projectPath);
      if (options.json) {
        console.log(JSON.stringify(status, null, 2));
      } else {
        console.log(`Project: ${status.projectRoot}`);
        console.log(`Service: ${status.running ? 'running' : 'stopped'}`);
        if (status.pid !== undefined) console.log(`PID: ${status.pid}`);
        if (status.mode !== undefined) console.log(`Mode: ${status.mode}`);
        if (status.version !== undefined) console.log(`Version: ${status.version}`);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (options.json) console.log(JSON.stringify({ error: message }));
      else error(`Service ${action} failed: ${message}`);
      process.exitCode = 1;
    }
  });
}

/**
 * codegraph serve
 */
program
  .command('serve')
  .description('Start CodeGraph as an MCP server for AI assistants')
  .option('-p, --path <path>', 'Project path (optional for MCP mode, uses rootUri from client)')
  .option('--mcp', 'Run as MCP server (stdio transport)')
  .option('--shared-required', 'Connect only to an existing persistent service; requires --mcp and --path')
  .option('--no-watch', 'Disable the file watcher (no auto-sync; useful on slow filesystems like WSL2 /mnt drives)')
  .option('--no-catchup', 'Disable automatic startup catch-up sync (read-only startup for pre-indexed large repos)')
  .action(async (options: { path?: string; mcp?: boolean; watch?: boolean; catchup?: boolean; sharedRequired?: boolean }) => {
    // Strict mode must retain the original request until bounded service discovery.
    const projectPath = options.path
      ? (options.sharedRequired ? path.resolve(options.path) : resolveProjectPath(options.path))
      : undefined;

    // Commander sets watch=false when --no-watch is passed. Route it through
    // the same env-var chokepoint the watcher and MCP server already honor.
    if (options.watch === false) {
      process.env.CODEGRAPH_NO_WATCH = '1';
    }
    if (options.catchup === false) {
      process.env.CODEGRAPH_NO_CATCHUP = '1';
    }

    try {
      if (options.sharedRequired && (!options.mcp || !options.path)) {
        throw new Error('--shared-required requires --mcp and an explicit --path');
      }
      if (options.mcp) {
        // Start MCP server - it handles initialization lazily based on rootUri from client
        const { MCPServer } = await import('../mcp/index');
        const server = new MCPServer(projectPath, { sharedRequired: options.sharedRequired });
        await server.start();
        // Server will run until terminated
      } else {
        // Default: show info about MCP mode.
        // Use stderr so stdout stays clean for any piped/stdio usage.
        console.error(chalk.bold('\nCodeGraph MCP Server\n'));
        console.error(chalk.blue(getGlyphs().info) + ' Use --mcp flag to start the MCP server');
        console.error('\nTo use with Claude Code, add to your MCP configuration:');
        console.error(chalk.dim(`
{
  "mcpServers": {
    "codegraph": {
      "command": "codegraph",
      "args": ["serve", "--mcp"]
    }
  }
}
`));
        const { getStaticTools } = await import('../mcp/tools');
        console.error('Available MCP tools:', chalk.cyan(getStaticTools().map(tool => tool.name).join(', ') || '(none)'));
        console.error('Set CODEGRAPH_MCP_TOOLS to a comma-separated list to select tools.');
      }
    } catch (err) {
      error(`Failed to start server: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

/**
 * codegraph unlock [path]
 */
program
  .command('unlock [path]')
  .description('Remove a stale lock only after all writers and rebuild children are stopped')
  .option('--offline', 'Confirm all CodeGraph writers and rebuild children for this index are stopped')
  .action(async (pathArg: string | undefined, options: { offline?: boolean }) => {
    const exactPath = path.resolve(pathArg || process.cwd());
    try {
      // An interrupted first init has a lock but no active database. Search
      // nearest-first for either a lock or an initialized project, so a child
      // cannot accidentally unlock a different initialized ancestor.
      let projectPath = exactPath;
      let current = exactPath;
      while (true) {
        const lock = path.join(getCodeGraphDir(current), 'codegraph.lock');
        if (fs.existsSync(lock) || isQueryProject(current)) {
          projectPath = current;
          break;
        }
        const parent = path.dirname(current);
        if (parent === current) break;
        current = parent;
      }
      const lockPath = path.join(getCodeGraphDir(projectPath), 'codegraph.lock');
      if (!fs.existsSync(lockPath) && !isQueryProject(projectPath)) {
        error(`CodeGraph not initialized in ${projectPath}`);
        return;
      }

      if (!removeOfflineLock(lockPath, options.offline === true)) {
        info(`No lock file found ${getGlyphs().dash} nothing to do`);
        return;
      }

      success('Removed lock file. You can now run indexing again.');
    } catch (err) {
      error(`Failed to remove lock: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

function parsePositiveLineFlag(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1) {
    throw new Error(`${flag} must be a positive integer`);
  }
  return Number(value);
}

function parseBoundedIntFlag(
  value: string | undefined,
  flag: string,
  min: number,
  max: number,
): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value)) {
    throw new Error(`${flag} must be an integer between ${min} and ${max}`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${flag} must be an integer between ${min} and ${max}`);
  }
  return parsed;
}

/**
 * codegraph callers <symbol>
 *
 * CLI parity with the MCP graph tools (codegraph_callers/callees/impact) so the
 * traversal queries work in scripts, CI, and git hooks without a running MCP
 * server.
 */
program
  .command('callers <symbol>')
  .description('Find all functions/methods that call a specific symbol')
  .option('-p, --path <path>', 'Project path')
  .option('--file <file>', 'Target symbol file')
  .option('--line <number>', 'Target symbol definition line')
  .option('--signature <signature>', 'Target symbol signature')
  .option('-l, --limit <number>', 'Maximum results', '20')
  .option('-j, --json', 'Output as JSON')
  .action(async (symbol: string, options: {
    path?: string; limit?: string; json?: boolean;
    file?: string; line?: string; signature?: string;
  }) => {
    const projectPath = resolveProjectPath(options.path);

    try {
      const line = parsePositiveLineFlag(options.line, '--line');
      const useSharedHandler = options.file !== undefined || line !== undefined || options.signature !== undefined;
      if (!isQueryProject(projectPath)) {
        error(`CodeGraph not initialized in ${projectPath}`);
        process.exit(1);
      }

      const { default: CodeGraph } = await loadCodeGraph();
      // ToolHandler owns the read-generation pin; do not pass it an already pinned raw graph.
      const cg = useSharedHandler
        ? await openQueryFacade(CodeGraph, projectPath)
        : await openQueryGraph(CodeGraph, projectPath);
      if (useSharedHandler) {
        const { ToolHandler } = await import('../mcp/tools');
        const handler = new ToolHandler(cg);
        try {
          const result = await handler.execute('callers', {
            projectPath: cg.getProjectRoot(), symbol, file: options.file, line, signature: options.signature,
            limit: Number(options.limit),
          }, { transport: 'cli' });
          if (options.json) console.log(JSON.stringify(result, null, 2));
          else console.log(result.content.map(item => item.text).join('\n'));
          if (result.isError) process.exitCode = 1;
        } finally {
          handler.closeAll();
          cg.close();
          await cg.whenIdle();
        }
        return;
      }
      const limit = parseInt(options.limit || '20', 10);

      // exact: the argument IS a precise symbol name. The non-exact path goes
      // FTS-first (prefix matches like TO_STRING_KV crowd out real overloads)
      // and can fall through to LIKE/fuzzy full-table scans on a miss —
      // seconds of IO on a multi-GB database.
      const matches = cg.searchNodes(symbol, { limit: 50, exact: true });
      if (matches.length === 0) {
        info(`Symbol "${symbol}" not found`);
        cg.destroy();
        return;
      }

      const callerGroups = new Map<string, RelatedSymbolRelationships>();

      for (const match of matches) {
        const exactMatch = match.node.name === symbol || match.node.name.endsWith(`.${symbol}`) || match.node.name.endsWith(`::${symbol}`);
        if (!exactMatch && matches.length > 1) continue;
        mergeDirectRelationshipGroups(
          callerGroups,
          match.node,
          'incoming',
          cg.getDirectRelationshipGroups(match.node.id, 'incoming'),
        );
      }

      // Fallback: if exact filter removed everything, use the top match
      if (callerGroups.size === 0 && matches[0]) {
        mergeDirectRelationshipGroups(
          callerGroups,
          matches[0].node,
          'incoming',
          cg.getDirectRelationshipGroups(matches[0].node.id, 'incoming'),
        );
      }

      const limited = sortRelatedSymbolRelationships(callerGroups.values()).slice(0, limit);

      if (options.json) {
        console.log(JSON.stringify({ symbol, callers: limited.map(relationshipGroupToJson) }, null, 2));
      } else if (limited.length === 0) {
        info(`No callers found for "${symbol}"`);
      } else {
        console.log(chalk.bold(`\nCallers of "${symbol}" (${limited.length}):\n`));
        for (const entry of limited) printRelationshipEntry(entry, 'caller', true);
      }

      cg.destroy();
    } catch (err) {
      error(`callers failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

/**
 * codegraph call-path --from <symbol> --to <symbol>
 *
 * Bounded directed call path search between two exact functions/methods.
 */
program
  .command('call-path')
  .description('Find a bounded directed call path from --from to --to')
  .requiredOption('--from <symbol>', 'Starting function/method for the directed call path')
  .requiredOption('--to <symbol>', 'Target function/method for the directed call path')
  .option('-p, --path <path>', 'Project path')
  .option('--from-file <file>', 'Starting symbol file')
  .option('--from-line <number>', 'Starting symbol definition line')
  .option('--from-signature <signature>', 'Starting symbol signature')
  .option('--to-file <file>', 'Target symbol file')
  .option('--to-line <number>', 'Target symbol definition line')
  .option('--to-signature <signature>', 'Target symbol signature')
  .option('-j, --json', 'Output as JSON')
  .action(async (options: {
    from: string; to: string; path?: string; json?: boolean;
    fromFile?: string; fromLine?: string; fromSignature?: string;
    toFile?: string; toLine?: string; toSignature?: string;
  }) => {
    const projectPath = resolveProjectPath(options.path);

    try {
      const fromLine = parsePositiveLineFlag(options.fromLine, '--from-line');
      const toLine = parsePositiveLineFlag(options.toLine, '--to-line');
      if (!isQueryProject(projectPath)) {
        error(`CodeGraph not initialized in ${projectPath}`);
        process.exit(1);
      }

      const { default: CodeGraph } = await loadCodeGraph();
      // ToolHandler owns the read-generation pin; do not pass it an already pinned raw graph.
      const cg = await openQueryFacade(CodeGraph, projectPath);
      const { ToolHandler } = await import('../mcp/tools');
      const handler = new ToolHandler(cg);
      try {
        const result = await handler.execute('call_path', {
          projectPath: cg.getProjectRoot(),
          from: { symbol: options.from, file: options.fromFile, line: fromLine, signature: options.fromSignature },
          to: { symbol: options.to, file: options.toFile, line: toLine, signature: options.toSignature },
        }, { transport: 'cli' });
        if (options.json) console.log(JSON.stringify(result.structuredContent ?? result, null, 2));
        else console.log(result.content.map(item => item.text).join('\n'));
        if (result.isError) process.exitCode = 1;
      } finally {
        handler.closeAll();
        cg.close();
        await cg.whenIdle();
      }
    } catch (err) {
      error(`call-path failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

/**
 * codegraph refs <symbol>
 *
 * List indexed reference sites for one definition (calls, references,
 * inheritance, type uses, imports, instantiations, decorators).
 */
program
  .command('refs <symbol>')
  .description('List indexed reference sites for one symbol definition')
  .option('-p, --path <path>', 'Project path')
  .option('--file <file>', 'Target symbol file')
  .option('--line <number>', 'Target symbol definition line')
  .option('--signature <signature>', 'Target symbol signature')
  .option('--filter-path <path>', 'Project-relative file or directory filter for reference sites')
  .option('--offset <number>', 'Reference sites to skip', '0')
  .option('-l, --limit <number>', 'Maximum reference sites per page (1-100)', '20')
  .option('-j, --json', 'Output as JSON')
  .action(async (symbol: string, options: {
    path?: string;
    file?: string;
    line?: string;
    signature?: string;
    filterPath?: string;
    offset?: string;
    limit?: string;
    json?: boolean;
  }) => {
    const projectPath = resolveProjectPath(options.path);

    try {
      const line = parsePositiveLineFlag(options.line, '--line');
      const offset = parseBoundedIntFlag(options.offset, '--offset', 0, Number.MAX_SAFE_INTEGER);
      const limit = parseBoundedIntFlag(options.limit, '--limit', 1, 100);
      if (!isQueryProject(projectPath)) {
        error(`CodeGraph not initialized in ${projectPath}`);
        process.exit(1);
      }

      const { default: CodeGraph } = await loadCodeGraph();
      // ToolHandler owns the read-generation pin; do not pass it an already pinned raw graph.
      const cg = await openQueryFacade(CodeGraph, projectPath);
      const { ToolHandler } = await import('../mcp/tools');
      const handler = new ToolHandler(cg);
      try {
        const result = await handler.execute('refs', {
          projectPath: cg.getProjectRoot(),
          symbol,
          file: options.file,
          line,
          signature: options.signature,
          path: options.filterPath,
          offset,
          limit,
        }, { transport: 'cli' });
        if (options.json) console.log(JSON.stringify(result.structuredContent ?? result, null, 2));
        else console.log(result.content.map(item => item.text).join('\n'));
        if (result.isError) process.exitCode = 1;
      } finally {
        handler.closeAll();
        cg.close();
        await cg.whenIdle();
      }
    } catch (err) {
      error(`refs failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

/**
 * codegraph callees <symbol>
 */
program
  .command('callees <symbol>')
  .description('Find all functions/methods that a specific symbol calls')
  .option('-p, --path <path>', 'Project path')
  .option('-l, --limit <number>', 'Maximum results', '20')
  .option('-j, --json', 'Output as JSON')
  .action(async (symbol: string, options: { path?: string; limit?: string; json?: boolean }) => {
    const projectPath = resolveProjectPath(options.path);

    try {
      if (!isQueryProject(projectPath)) {
        error(`CodeGraph not initialized in ${projectPath}`);
        process.exit(1);
      }

      const { default: CodeGraph } = await loadCodeGraph();
      const cg = await openQueryGraph(CodeGraph, projectPath);
      const limit = parseInt(options.limit || '20', 10);

      // exact: see callers — the argument IS a precise symbol name.
      const matches = cg.searchNodes(symbol, { limit: 50, exact: true });
      if (matches.length === 0) {
        info(`Symbol "${symbol}" not found`);
        cg.destroy();
        return;
      }

      const calleeGroups = new Map<string, RelatedSymbolRelationships>();

      for (const match of matches) {
        const exactMatch = match.node.name === symbol || match.node.name.endsWith(`.${symbol}`) || match.node.name.endsWith(`::${symbol}`);
        if (!exactMatch && matches.length > 1) continue;
        mergeDirectRelationshipGroups(
          calleeGroups,
          match.node,
          'outgoing',
          cg.getDirectRelationshipGroups(match.node.id, 'outgoing'),
        );
      }

      if (calleeGroups.size === 0 && matches[0]) {
        mergeDirectRelationshipGroups(
          calleeGroups,
          matches[0].node,
          'outgoing',
          cg.getDirectRelationshipGroups(matches[0].node.id, 'outgoing'),
        );
      }

      const limited = sortRelatedSymbolRelationships(calleeGroups.values()).slice(0, limit);

      if (options.json) {
        console.log(JSON.stringify({ symbol, callees: limited.map(relationshipGroupToJson) }, null, 2));
      } else if (limited.length === 0) {
        info(`No callees found for "${symbol}"`);
      } else {
        console.log(chalk.bold(`\nCallees of "${symbol}" (${limited.length}):\n`));
        for (const entry of limited) printRelationshipEntry(entry, 'definition', false);
      }

      cg.destroy();
    } catch (err) {
      error(`callees failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

/**
 * codegraph impact <symbol>
 */
program
  .command('impact <symbol>')
  .description('Analyze what code is affected by changing a symbol')
  .option('-p, --path <path>', 'Project path')
  .option('-d, --depth <number>', 'Traversal depth', '2')
  .option('-j, --json', 'Output as JSON')
  .action(async (symbol: string, options: { path?: string; depth?: string; json?: boolean }) => {
    const projectPath = resolveProjectPath(options.path);

    try {
      if (!isQueryProject(projectPath)) {
        error(`CodeGraph not initialized in ${projectPath}`);
        process.exit(1);
      }

      const { default: CodeGraph } = await loadCodeGraph();
      const cg = await openQueryGraph(CodeGraph, projectPath);
      const depth = Math.min(Math.max(parseInt(options.depth || '2', 10), 1), 10);

      // exact: see callers — the argument IS a precise symbol name.
      const matches = cg.searchNodes(symbol, { limit: 50, exact: true });
      if (matches.length === 0) {
        info(`Symbol "${symbol}" not found`);
        cg.destroy();
        return;
      }

      // Merge impact subgraphs across all exact-matching symbols
      const mergedNodes = new Map<string, { name: string; kind: string; filePath: string; startLine?: number }>();
      const seenEdges = new Set<string>();
      let edgeCount = 0;

      for (const match of matches) {
        const exactMatch = match.node.name === symbol || match.node.name.endsWith(`.${symbol}`) || match.node.name.endsWith(`::${symbol}`);
        if (!exactMatch && matches.length > 1) continue;
        const impact = cg.getImpactRadius(match.node.id, depth);
        for (const [id, n] of impact.nodes) {
          mergedNodes.set(id, { name: n.name, kind: n.kind, filePath: n.filePath, startLine: n.startLine });
        }
        for (const e of impact.edges) {
          const key = `${e.source}->${e.target}:${e.kind}`;
          if (!seenEdges.has(key)) {
            seenEdges.add(key);
            edgeCount++;
          }
        }
      }

      // Fallback to top match if exact filter removed everything
      if (mergedNodes.size === 0 && matches[0]) {
        const impact = cg.getImpactRadius(matches[0].node.id, depth);
        for (const [id, n] of impact.nodes) {
          mergedNodes.set(id, { name: n.name, kind: n.kind, filePath: n.filePath, startLine: n.startLine });
        }
        edgeCount = impact.edges.length;
      }

      if (options.json) {
        console.log(JSON.stringify({
          symbol,
          depth,
          nodeCount: mergedNodes.size,
          edgeCount,
          affected: Array.from(mergedNodes.values()),
        }, null, 2));
      } else if (mergedNodes.size === 0) {
        info(`No affected symbols found for "${symbol}"`);
      } else {
        console.log(chalk.bold(`\nImpact of changing "${symbol}" — ${mergedNodes.size} affected symbols:\n`));

        // Group by file
        const byFile = new Map<string, Array<{ name: string; kind: string; startLine?: number }>>();
        for (const node of mergedNodes.values()) {
          const list = byFile.get(node.filePath) || [];
          list.push({ name: node.name, kind: node.kind, startLine: node.startLine });
          byFile.set(node.filePath, list);
        }

        for (const [file, nodes] of byFile) {
          console.log(chalk.cyan(file));
          for (const node of nodes) {
            const loc = node.startLine ? `:${node.startLine}` : '';
            console.log(`  ${chalk.dim(node.kind.padEnd(12))}${node.name}${chalk.dim(loc)}`);
          }
          console.log();
        }
      }

      cg.destroy();
    } catch (err) {
      error(`impact failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

/**
 * codegraph node [symbol]
 *
 * CLI parity with the MCP `codegraph_node` tool. Two modes:
 *   - FILE MODE: `codegraph node -f <file>` (no symbol) reads the whole file
 *     like the Read tool — numbered source, `--offset`/`--limit` paging, a
 *     one-line "who depends on it" header. `--symbols-only` returns the
 *     structural outline instead. Config/data files are summarized by key
 *     only (values withheld for safety).
 *   - SYMBOL MODE: `codegraph node <symbol>` returns the symbol's location,
 *     signature, and (with `--code`) its bounded source,
 *     plus C/C++ declaration-definition links. `--relations` adds the
 *     caller/callee trail. `--file`/`--line` pin a specific overload;
 *     same-name overloads are all returned in one call.
 */
program
  .command('node [symbol]')
  .description('Read a whole file (like Read) or a symbol detail + its call trail — CLI twin of the codegraph_node MCP tool')
  .option('-p, --path <path>', 'Project path')
  .option('-f, --file <path>', 'File path: alone = read the whole file; with a symbol = disambiguation hint')
  .option('--line <number>', 'Line number to pin a specific overload (symbol mode)')
  .option('--offset <number>', 'File mode: 1-based start line (like Read)')
  .option('--limit <number>', 'File mode: maximum line count (like Read)')
  .option('-c, --code', 'Symbol mode: include source, safely truncated when oversized')
  .option('--relations', 'Symbol mode: include caller/callee trails (default: off)')
  .option('-o, --symbols-only', 'File mode: return the symbol outline instead of the source')
  .option('-j, --json', 'Output as JSON')
  .action(async (symbolArg: string | undefined, options: {
    path?: string;
    file?: string;
    line?: string;
    offset?: string;
    limit?: string;
    code?: boolean;
    relations?: boolean;
    symbolsOnly?: boolean;
    json?: boolean;
  }) => {
    const projectPath = resolveProjectPath(options.path);

    try {
      if (!isQueryProject(projectPath)) {
        error(`CodeGraph not initialized in ${projectPath}`);
        info('Run "codegraph init" first');
        process.exit(1);
      }

      const { default: CodeGraph } = await loadCodeGraph();
      const cg = await openQueryGraph(CodeGraph, projectPath);

      const view = await buildNodeView(cg, {
        symbol: symbolArg,
        file: options.file,
        line: options.line ? parseInt(options.line, 10) : undefined,
        offset: options.offset ? parseInt(options.offset, 10) : undefined,
        limit: options.limit ? parseInt(options.limit, 10) : undefined,
        includeCode: options.code === true,
        includeRelations: options.relations === true,
        symbolsOnly: options.symbolsOnly === true,
      });

      if (options.json) {
        console.log(JSON.stringify(view.json, null, 2));
      } else {
        console.log(view.text);
      }

      cg.destroy();
    } catch (err) {
      error(`node failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

/**
 * codegraph affected [files...]
 *
 * Find test files affected by the given source files.
 * Traces dependency edges transitively to find test files that depend on changed code.
 *
 * Usage:
 *   git diff --name-only | codegraph affected --stdin
 *   codegraph affected src/lib/components/Editor.svelte src/routes/+page.svelte
 */
program
  .command('affected [files...]')
  .description('Find test files affected by changed source files')
  .option('-p, --path <path>', 'Project path')
  .option('--stdin', 'Read file list from stdin (one per line)')
  .option('-d, --depth <number>', 'Max dependency traversal depth', '5')
  .option('-f, --filter <glob>', 'Custom glob filter for test files (e.g. "e2e/*.spec.ts")')
  .option('-j, --json', 'Output as JSON')
  .option('-q, --quiet', 'Only output file paths, no decoration')
  .action(async (fileArgs: string[], options: { path?: string; stdin?: boolean; depth?: string; filter?: string; json?: boolean; quiet?: boolean }) => {
    const projectPath = resolveProjectPath(options.path);

    try {
      if (!isQueryProject(projectPath)) {
        error(`CodeGraph not initialized in ${projectPath}`);
        process.exit(1);
      }

      // Collect changed files from args or stdin
      let changedFiles: string[] = [...(fileArgs || [])];

      if (options.stdin) {
        const stdinData = fs.readFileSync(0, 'utf-8');
        const stdinFiles = stdinData.split('\n').map(f => f.trim()).filter(Boolean);
        changedFiles.push(...stdinFiles);
      }

      // Canonicalize so a changed file given via a symlink path seeds the
      // dependency BFS from its canonical (realpath-relative) path — the form
      // the dependency graph is keyed on.
      changedFiles = changedFiles
        .map((f) => canonicalFilePath(projectPath, f))
        .filter((f) => f);

      if (changedFiles.length === 0) {
        if (!options.quiet) info('No files provided. Use file arguments or --stdin.');
        process.exit(0);
      }

      const { default: CodeGraph } = await loadCodeGraph();
      const cg = await openQueryGraph(CodeGraph, projectPath);
      const maxDepth = parseInt(options.depth || '5', 10);

      // Common test file patterns
      const defaultTestPatterns = [
        /\.spec\./,
        /\.test\./,
        /\/__tests__\//,
        /\/tests?\//,
        /\/e2e\//,
        /\/spec\//,
      ];

      // Custom filter pattern
      let customFilter: RegExp | null = null;
      if (options.filter) {
        // Convert glob to regex: ** → .+, * → [^/]*, . → \.
        const regex = options.filter
          .replace(/[+[\]{}()^$|\\]/g, '\\$&')
          .replace(/\./g, '\\.')
          .replace(/\*\*/g, '.+')
          .replace(/\*/g, '[^/]*');
        customFilter = new RegExp(regex);
      }

      function isTestFile(filePath: string): boolean {
        if (customFilter) return customFilter.test(filePath);
        return defaultTestPatterns.some(p => p.test(filePath));
      }

      // BFS to find all transitive dependents of changed files, filtered to test files
      const affectedTests = new Set<string>();
      const allDependents = new Set<string>();

      for (const file of changedFiles) {
        // If the changed file is itself a test file, include it
        if (isTestFile(file)) {
          affectedTests.add(file);
          continue;
        }

        // BFS through dependents
        const queue: Array<{ file: string; depth: number }> = [{ file, depth: 0 }];
        const visited = new Set<string>();
        visited.add(file);

        while (queue.length > 0) {
          const current = queue.shift()!;
          if (current.depth >= maxDepth) continue;

          const dependents = cg.getFileDependents(current.file);
          for (const dep of dependents) {
            if (visited.has(dep)) continue;
            visited.add(dep);
            allDependents.add(dep);

            if (isTestFile(dep)) {
              affectedTests.add(dep);
            } else {
              queue.push({ file: dep, depth: current.depth + 1 });
            }
          }
        }
      }

      const sortedTests = Array.from(affectedTests).sort();

      // Output
      if (options.json) {
        console.log(JSON.stringify({
          changedFiles,
          affectedTests: sortedTests,
          totalDependentsTraversed: allDependents.size,
        }, null, 2));
      } else if (options.quiet) {
        for (const t of sortedTests) console.log(t);
      } else {
        if (sortedTests.length === 0) {
          info('No test files affected by the changed files.');
        } else {
          console.log(chalk.bold(`\nAffected test files (${sortedTests.length}):\n`));
          for (const t of sortedTests) {
            console.log('  ' + chalk.cyan(t));
          }
          console.log();
        }
      }

      cg.destroy();
    } catch (err) {
      error(`Affected analysis failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

/**
 * codegraph install
 */
program
  .command('install')
  .description('Install codegraph MCP server into one or more agents (Claude Code, Cursor, Codex CLI, opencode, Hermes Agent)')
  .option('-t, --target <ids>', 'Target agent(s): comma-separated ids, or "auto"|"all"|"none". Default: prompt')
  .option('-l, --location <where>', 'Install location: "global" or "local". Default: prompt')
  .option('-y, --yes', 'Non-interactive: defaults to --location=global --target=auto, auto-allow on')
  .option('--no-permissions', 'Skip writing the auto-allow permissions list (Claude Code only)')
  .option('--print-config <id>', 'Print MCP config snippet for the named agent and exit (no file writes)')
  .action(async (opts: {
    target?: string;
    location?: string;
    yes?: boolean;
    permissions?: boolean;
    printConfig?: string;
  }) => {
    if (opts.printConfig) {
      const { getTarget, listTargetIds } = await import('../installer/targets/registry');
      const target = getTarget(opts.printConfig);
      if (!target) {
        const known = listTargetIds().join(', ');
        error(`Unknown target "${opts.printConfig}". Known: ${known}.`);
        process.exit(1);
      }
      const loc = (opts.location === 'local' ? 'local' : 'global') as 'global' | 'local';
      process.stdout.write(target.printConfig(loc));
      return;
    }

    const { runInstallerWithOptions } = await import('../installer');
    if (opts.location && opts.location !== 'global' && opts.location !== 'local') {
      error(`--location must be "global" or "local" (got "${opts.location}").`);
      process.exit(1);
    }
    try {
      // Commander's `--no-permissions` makes `opts.permissions === false`;
      // omitting the flag leaves it `true` (the positive-form default).
      // We MUST treat the default-true as "user did not override — let
      // the orchestrator prompt" and only forward an explicit `false`
      // (or `true` when --yes implies it). Otherwise the auto-allow
      // prompt is silently skipped on every interactive run.
      const explicitNoPermissions = opts.permissions === false;
      const autoAllow: boolean | undefined = explicitNoPermissions
        ? false
        : opts.yes
          ? true
          : undefined;

      await runInstallerWithOptions({
        target: opts.target,
        location: opts.location as 'global' | 'local' | undefined,
        autoAllow,
        yes: opts.yes,
      });
    } catch (err) {
      error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  });

/**
 * codegraph uninstall
 *
 * Inverse of `install`. Removes the codegraph MCP server entry,
 * instructions block, and permissions from every agent (or a
 * `--target` subset). Prompts global-vs-local when not given. Does NOT
 * delete the `.codegraph-wx/` index — that's `codegraph uninit`.
 */
program
  .command('uninstall')
  .description('Remove codegraph from your agents (Claude Code, Cursor, Codex CLI, opencode, Hermes Agent)')
  .option('-t, --target <ids>', 'Target agent(s): comma-separated ids, or "all". Default: all')
  .option('-l, --location <where>', 'Uninstall location: "global" or "local". Default: prompt')
  .option('-y, --yes', 'Non-interactive: defaults to --location=global --target=all')
  .action(async (opts: {
    target?: string;
    location?: string;
    yes?: boolean;
  }) => {
    const { runUninstaller } = await import('../installer');
    if (opts.location && opts.location !== 'global' && opts.location !== 'local') {
      error(`--location must be "global" or "local" (got "${opts.location}").`);
      process.exit(1);
    }
    try {
      await runUninstaller({
        target: opts.target,
        location: opts.location as 'global' | 'local' | undefined,
        yes: opts.yes,
      });
    } catch (err) {
      error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  });

/**
 * codegraph glossary <generate|check|lookup>
 *
 * Offline repository-specific scoped stem/abbreviation glossary generator,
 * verifier, and online query expansion inspector.
 */
const glossaryCmd = program
  .command('glossary')
  .description('Generate, validate, and test scoped repository stem/abbreviation glossaries (*.glossary.yml)');

glossaryCmd
  .command('generate [path]')
  .description('Extract subsystem-scoped stems from CodeGraph DB and expand abbreviations via local agent harness or LLM')
  .option('--provider <name>', 'LLM provider: auto, agy, codeagent, claude, codex, openai, ollama, cmd, none', 'auto')
  .option('--model <model>', 'Model override for the chosen provider')
  .option('--api-base <url>', 'Base URL for OpenAI-compatible or Ollama API')
  .option('--api-key <key>', 'API key for OpenAI-compatible API (or set OPENAI_API_KEY / CODEGRAPH_LLM_API_KEY)')
  .option('--llm-cmd <command>', 'Custom shell command for --provider cmd (reads prompt from stdin, prints response to stdout)')
  .option('--llm-bin <path>', 'Explicit path to harness CLI executable (e.g. codeagentcli.exe; or set CODEGRAPH_LLM_BIN)')
  .option('--effort <level>', 'Reasoning effort for harness CLIs (none|low|medium|high)', 'low')
  .option('--timeout <seconds>', 'Per-batch LLM timeout in seconds', '180')
  .option('--scopes <list>', 'Comma-separated subset of scopes to generate (e.g. _global,src/amf,src/smf,src/upf)')
  .option('--exclude <list>', 'Comma-separated directory prefixes to exclude')
  .option('--include-generated', 'Include generated codegen files (excluded by default)')
  .option('--scope-depth <number>', 'Override automatic subsystem directory depth')
  .option('--max-total-stems <number>', 'Repository-wide total stem budget across all scopes (0 = unlimited)', '1000')
  .option('--max-stems-per-scope <number>', 'Maximum domain stems kept per subsystem scope', '80')
  .option('--max-global-stems <number>', 'Maximum shared/engineering stems kept in _global', '120')
  .option('--min-freq <number>', 'Minimum symbol frequency for a stem to qualify', '3')
  .option('--min-file-freq <number>', 'Minimum distinct file frequency for a stem to qualify', '1')
  .option('--samples <number>', 'Co-occurrence symbol samples per stem', '6')
  .option('--batch-size <number>', 'Stems per LLM request batch', '12')
  .option('--concurrency <number>', 'Concurrent LLM calls', '2')
  .option('--no-retry', 'Disable 1-shot retry for stems failing supersequence verification')
  .option('--with-definition', 'Request and persist per-term definition sentences (omitted by default to save tokens)')
  .option('--include-sample-symbols', 'Persist sampleSymbols lists in generated YAML files (omitted by default)')
  .option('--emit-in-repo', 'Also write Contextive *.glossary.yml files into repository subsystem directories')
  .option('--refresh', 'Ignore cached expansions and re-expand all stems (still preserves reviewed/locked terms unless --force-overwrite-reviewed)')
  .option('--incremental', 'Keep existing verified/reviewed terms and untouched scopes; only expand newly discovered stems')
  .option('--force-overwrite-reviewed', 'Allow overwriting terms marked reviewed: true or locked: true')
  .option('--dry-run', 'Run deterministic extraction, Ronin splitting, and scoping without calling an LLM')
  .option('--export-prompts <file>', 'Export LLM prompt batches to a JSONL file for offline execution')
  .option('--import-responses <file>', 'Import LLM batch responses from a JSONL file and run verification + YAML emission')
  .option('-j, --json', 'Output JSON report')
  .action(async (pathArg: string | undefined, options: Record<string, unknown>) => {
    const projectPath = resolveProjectPath(pathArg);
    try {
      if (!isQueryProject(projectPath)) {
        error(`CodeGraph not initialized in ${projectPath}. Run "codegraph init" first.`);
        process.exit(1);
      }
      const { default: CodeGraph } = await loadCodeGraph();
      const { runGlossaryGenerate } = await import('../cli/glossary');
      const cg = await openQueryGraph(CodeGraph, projectPath);
      let graphClosed = false;
      const closeGraph = async () => {
        if (graphClosed) return;
        graphClosed = true;
        cg.close();
        await cg.whenIdle();
      };
      try {
        const db = cg.getExploreQueryConnection();
        const exitCode = await runGlossaryGenerate(db, cg.getProjectRoot(), cg.getDataDirectory(), {
          ...(options as any),
          onSnapshotExtracted: closeGraph,
        });
        process.exitCode = exitCode;
      } finally {
        await closeGraph();
      }
    } catch (err) {
      error(`Glossary generation failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

glossaryCmd
  .command('check [path]')
  .description('Verify scoped *.glossary.yml files against supersequence rules and the live CodeGraph index')
  .option('-j, --json', 'Output JSON report')
  .action(async (pathArg: string | undefined, options: { json?: boolean }) => {
    const projectPath = resolveProjectPath(pathArg);
    try {
      if (!isQueryProject(projectPath)) {
        error(`CodeGraph not initialized in ${projectPath}. Run "codegraph init" first.`);
        process.exit(1);
      }
      const { default: CodeGraph } = await loadCodeGraph();
      const { runGlossaryCheck } = await import('../cli/glossary');
      const cg = await openQueryGraph(CodeGraph, projectPath);
      try {
        const db = cg.getExploreQueryConnection();
        const exitCode = runGlossaryCheck(db, cg.getProjectRoot(), cg.getDataDirectory(), options);
        process.exitCode = exitCode;
      } finally {
        cg.close();
        await cg.whenIdle();
      }
    } catch (err) {
      error(`Glossary check failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

glossaryCmd
  .command('export-review [path]')
  .description('Export a Markdown checklist of top high-frequency glossary terms per scope for human review')
  .option('--top <number>', 'Maximum terms exported per scope', '30')
  .option('--scopes <list>', 'Comma-separated subset of scopes to include')
  .option('-o, --output <file>', 'Write Markdown checklist to a file instead of stdout')
  .option('--only-unreviewed', 'Exclude terms already marked reviewed: true or locked: true')
  .action(async (pathArg: string | undefined, options: { top?: string; scopes?: string; output?: string; onlyUnreviewed?: boolean }) => {
    const projectPath = resolveProjectPath(pathArg);
    try {
      if (!isQueryProject(projectPath)) {
        error(`CodeGraph not initialized in ${projectPath}. Run "codegraph init" first.`);
        process.exit(1);
      }
      const { default: CodeGraph } = await loadCodeGraph();
      const { runGlossaryExportReview } = await import('../cli/glossary');
      const cg = await openQueryGraph(CodeGraph, projectPath);
      try {
        const exitCode = runGlossaryExportReview(cg.getProjectRoot(), cg.getDataDirectory(), options);
        process.exitCode = exitCode;
      } finally {
        cg.close();
        await cg.whenIdle();
      }
    } catch (err) {
      error(`Glossary export-review failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

glossaryCmd
  .command('lookup <query...>')
  .description('Inspect deterministic glossary scope routing, stem expansion, and top symbol seeds for a query')
  .option('-p, --path <path>', 'Project path')
  .option('-l, --limit <number>', 'Maximum symbol seeds to show', '12')
  .option('-j, --json', 'Output JSON report')
  .action(async (words: string[], options: { path?: string; limit?: string; json?: boolean }) => {
    const projectPath = resolveProjectPath(options.path);
    const query = words.join(' ');
    try {
      if (!isQueryProject(projectPath)) {
        error(`CodeGraph not initialized in ${projectPath}. Run "codegraph init" first.`);
        process.exit(1);
      }
      const { default: CodeGraph } = await loadCodeGraph();
      const { runGlossaryLookup } = await import('../cli/glossary');
      const cg = await openQueryGraph(CodeGraph, projectPath);
      try {
        const db = cg.getExploreQueryConnection();
        const limit = parseInt(options.limit || '12', 10);
        const exitCode = runGlossaryLookup(db, cg.getProjectRoot(), cg.getDataDirectory(), query, {
          limit: Number.isFinite(limit) && limit > 0 ? limit : 12,
          json: options.json,
        });
        process.exitCode = exitCode;
      } finally {
        cg.close();
        await cg.whenIdle();
      }
    } catch (err) {
      error(`Glossary lookup failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

/**
 * codegraph upgrade [version]
 *
 * Self-update, however CodeGraph was installed (bundle via install.sh/.ps1,
 * npm-global, npx, or a source checkout). See ../upgrade for the detection and
 * per-method upgrade logic.
 */
program
  .command('upgrade [version]')
  .description('Update CodeGraph to the latest release (or a specific version)')
  .option('--check', 'Check whether an update is available without installing')
  .option('-f, --force', 'Reinstall even if already on the target version')
  .action(async (versionArg: string | undefined, options: { check?: boolean; force?: boolean }) => {
    const up = await import('../upgrade');
    const method = up.detectInstallMethod({
      filename: __filename,
      platform: process.platform,
      cwd: process.cwd(),
    });
    const pin = versionArg || process.env.CODEGRAPH_VERSION || undefined;
    const code = await up.runUpgrade(
      { version: pin, check: options.check, force: options.force },
      {
        currentVersion: packageJson.version,
        method,
        resolveLatest: () => up.resolveLatestVersion(),
        run: up.defaultRun,
        hasCommand: up.hasCommand,
        log: (m: string) => console.log(m),
        warn: (m: string) => warn(m),
        error: (m: string) => error(m),
        platform: process.platform,
      }
    );
    process.exit(code);
  });

// Parse and run
await program.parseAsync();

} // end main()
