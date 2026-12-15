/**
 * Git Epoch + `git status`/`git diff` incremental sync fast path (P1).
 *
 * On large Git repositories (e.g. Chromium with 520K+ paths / 152K source
 * files), full-tree `git ls-files` + ignore filtering + canonicalization takes
 * tens of seconds even when zero files changed. In contrast, `git rev-parse`
 * (~60ms) + `git status --porcelain` (~1.5s) directly certifies the exact set
 * of changed paths.
 *
 * Safety contract: EVERY uncertain condition (non-git repo, unborn HEAD,
 * sub-project root, active submodules, embedded nested repos, `.codegraphignore`
 * negations, changed `.gitignore`/config files, untracked symlinks, giant diff,
 * or verify/diagnostic override flags) falls back silently to the full
 * filesystem reconciliation scan.
 */

import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { spawnSync } from 'child_process';
import type { Ignore } from 'ignore';
import { CAC_CONFIG_DIR, isCodeGraphDataDir } from '../directory';
import type { QueryBuilder } from '../db/queries';
import type { FileRecord } from '../types';
import { canonicalFilePath, normalizePath } from '../utils';
import { hasDeclarationMacroRecoverySkipped } from './diagnostics';
import { EXTRACTION_VERSION } from './extraction-version';
import { isSourceFile } from './grammars';
import { getLanguageScopeKey } from './language-scope';
import type { ScanDiagnostics } from './sync-diagnostics';
import type { TimeoutSkipRecord } from './timeout-skip';

export const GIT_SYNC_EPOCH_KEY = 'sync:git-epoch-v1';
export const AUTO_GIT_FAST_SYNC_MIN_FILES = 1_000;

const MAX_DIFF_PATHS = 20_000;
const MAX_UNTRACKED_WALK_FILES = 5_000;
const CONTROL_BASENAMES = new Set([
  '.gitignore',
  '.codegraphignore',
  '.codegraphrc.json',
  '.gitmodules',
]);
/**
 * Root-scoped control files whose bytes are already SHA-256 hashed in
 * `computeIgnoreFingerprint`. When one of these files is untracked (`??`) or
 * locally modified (`M`) as a regular file, its content is already verified
 * against the persisted epoch fingerprint — no need to disable `git-fast` on
 * every subsequent sync once the epoch matches. Nested control files (e.g.
 * `sub/.gitignore`) and `.gitmodules` are NOT in this set and still fall back.
 */
const FINGERPRINTED_ROOT_CONTROL_PATHS = new Set([
  '.gitignore',
  '.codegraphignore',
  `${CAC_CONFIG_DIR}/.codegraphignore`,
  '.codegraphrc.json',
  `${CAC_CONFIG_DIR}/.codegraphrc.json`,
]);

export interface GitSyncEpoch {
  version: 1;
  extractionVersion: string;
  languageScopeKey: string;
  head: string;
  ignoreFingerprint: string;
  dirtyPaths: string[];
}

export interface GitFastSyncPlan {
  /** Authoritative narrowed reconciliation scope (union of changed/dirty/deleted paths). */
  scope: Set<string>;
  /** Currently existing source files within `scope`. */
  existingPaths: string[];
  /** Epoch captured before reconciliation — safe to persist once this sync succeeds. */
  nextEpoch: GitSyncEpoch;
  /** Number of Git commands executed while planning. */
  gitCommands: number;
  /** Wall time spent in Git commands (ms). */
  gitCommandMs: number;
}

export function isGitFastSyncEnabled(trackedCount: number): boolean {
  if (process.env.CODEGRAPH_NO_GIT_FAST_SYNC === '1') return false;
  const raw = process.env.CODEGRAPH_GIT_FAST_SYNC?.trim().toLowerCase();
  if (raw === '0' || raw === 'false' || raw === 'off') return false;
  // Diagnostic/verification overrides must exercise the full scan pipeline.
  if (
    process.env.CODEGRAPH_RUST_SCAN === 'verify' ||
    process.env.CODEGRAPH_RUST_SCAN === '1' ||
    process.env.CODEGRAPH_RUST_GIT_IGNORE === 'verify' ||
    process.env.CODEGRAPH_GIT_REALPATH === 'verify' ||
    process.env.CODEGRAPH_ALLOWED_SOURCE_ROOTS
  ) {
    return false;
  }
  if (raw === '1' || raw === 'true' || raw === 'on') return true;
  const minOverride = Number(process.env.CODEGRAPH_GIT_FAST_SYNC_MIN_FILES);
  const threshold = Number.isFinite(minOverride) && minOverride >= 0
    ? minOverride
    : AUTO_GIT_FAST_SYNC_MIN_FILES;
  return trackedCount >= threshold;
}

function runGit(
  rootDir: string,
  args: string[],
  timeoutMs = 15_000,
  timing?: { commands: number; ms: number },
): string | null {
  const started = performance.now();
  if (timing) timing.commands++;
  try {
    const res = spawnSync('git', args, {
      cwd: rootDir,
      encoding: 'utf-8',
      timeout: timeoutMs,
      maxBuffer: 50 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0' },
    });
    if (res.error || res.status !== 0) return null;
    return res.stdout;
  } catch {
    return null;
  } finally {
    if (timing) timing.ms += performance.now() - started;
  }
}

interface GitRepoProbe {
  head: string;
  gitDir: string;
}

function probeGitRepo(
  rootDir: string,
  hasNegation: boolean,
  timing?: { commands: number; ms: number },
): GitRepoProbe | null {
  if (hasNegation || process.env.CODEGRAPH_ALLOWED_SOURCE_ROOTS) return null;
  const out = runGit(rootDir, ['rev-parse', '--show-toplevel', '--git-dir', 'HEAD'], 5_000, timing);
  if (!out) return null;
  const lines = out.trim().split(/\r?\n/);
  if (lines.length < 3) return null;
  const topLevel = path.resolve(lines[0]!.trim());
  const absRoot = path.resolve(rootDir);
  const sameRoot = process.platform === 'win32'
    ? topLevel.toLowerCase() === absRoot.toLowerCase()
    : topLevel === absRoot;
  if (!sameRoot) return null;

  const rawGitDir = lines[1]!.trim();
  const gitDir = path.isAbsolute(rawGitDir) ? rawGitDir : path.resolve(rootDir, rawGitDir);
  const head = lines[2]!.trim();
  if (!/^[0-9a-f]{40,}$/i.test(head)) return null;

  // If any git submodules are initialized, `.git/modules` is non-empty.
  // Fall back to full scan so submodule working-tree changes are never missed.
  const modulesDir = path.join(gitDir, 'modules');
  try {
    if (fs.existsSync(modulesDir) && fs.readdirSync(modulesDir).length > 0) {
      return null;
    }
  } catch {
    return null;
  }

  return { head, gitDir };
}

function hashFileOrMissing(filePath: string): string {
  try {
    const buf = fs.readFileSync(filePath);
    return createHash('sha256').update(buf).digest('hex');
  } catch {
    return '<missing>';
  }
}

function computeIgnoreFingerprint(rootDir: string, gitDir: string): string {
  const hash = createHash('sha256');
  const files = [
    path.join(rootDir, '.gitignore'),
    path.join(gitDir, 'info', 'exclude'),
    path.join(rootDir, '.codegraphignore'),
    path.join(rootDir, CAC_CONFIG_DIR, '.codegraphignore'),
    path.join(rootDir, '.codegraphrc.json'),
    path.join(rootDir, CAC_CONFIG_DIR, '.codegraphrc.json'),
  ];
  for (const file of files) {
    hash.update(file).update('\0').update(hashFileOrMissing(file)).update('\n');
  }
  return hash.digest('hex');
}

function isControlFilePath(relPath: string): boolean {
  const normalized = normalizePath(relPath).replace(/\/+$/, '');
  const base = path.posix.basename(normalized);
  return CONTROL_BASENAMES.has(base);
}

function isFingerprintedRootControl(rootDir: string, relPath: string): boolean {
  const normalized = normalizePath(relPath).replace(/\/+$/, '');
  if (!FINGERPRINTED_ROOT_CONTROL_PATHS.has(normalized)) return false;
  try {
    const st = fs.lstatSync(path.join(rootDir, normalized));
    // Symlinks/directories fall back conservatively to full scan.
    return st.isFile();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    // Deleted root control files are hashed as `<missing>` in `computeIgnoreFingerprint`.
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
}

function topSegment(relPath: string): string {
  const normalized = normalizePath(relPath);
  const slash = normalized.indexOf('/');
  return slash === -1 ? normalized : normalized.slice(0, slash);
}

function walkUntrackedDir(
  rootDir: string,
  relDir: string,
  ig: Pick<Ignore, 'ignores'>,
  out: string[],
  budget: { walked: number },
): boolean {
  const cleanDir = normalizePath(relDir).replace(/\/+$/, '');
  if (!cleanDir) return true;
  if (isCodeGraphDataDir(topSegment(cleanDir))) return true;
  if (ig.ignores(cleanDir) || ig.ignores(`${cleanDir}/`)) return true;

  const absDir = path.join(rootDir, cleanDir);
  // Embedded nested git repository — must fall back to full recursive git scan.
  if (fs.existsSync(path.join(absDir, '.git'))) return false;

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(absDir, { withFileTypes: true });
  } catch {
    return false;
  }

  for (const ent of entries) {
    if (ent.name === '.git') return false;
    const childRel = `${cleanDir}/${ent.name}`;
    if (isControlFilePath(childRel)) {
      // Allow regular root-fingerprinted files inside `.cac/` (e.g.
      // `.cac/.codegraphignore`, `.cac/.codegraphrc.json`); any symlink or
      // nested `.gitignore`/`.gitmodules` still falls back conservatively.
      if (!ent.isSymbolicLink() && ent.isFile() && FINGERPRINTED_ROOT_CONTROL_PATHS.has(childRel)) {
        continue;
      }
      return false;
    }
    if (ent.isSymbolicLink()) return false;
    if (ent.isDirectory()) {
      if (!walkUntrackedDir(rootDir, childRel, ig, out, budget)) return false;
    } else if (ent.isFile()) {
      if (budget.walked >= MAX_UNTRACKED_WALK_FILES) return false;
      budget.walked++;
      out.push(childRel);
    }
  }
  return true;
}

interface StatusDelta {
  /** All modified/staged/deleted/untracked raw relative paths (excluding .codegraph-*). */
  dirtyRawPaths: string[];
}

function collectGitStatusDelta(
  rootDir: string,
  buildIgnore: () => Pick<Ignore, 'ignores'>,
  timing?: { commands: number; ms: number },
): StatusDelta | null {
  const raw = runGit(
    rootDir,
    ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=normal', '--ignore-submodules=none'],
    20_000,
    timing,
  );
  if (raw === null) return null;

  const dirtyRawPaths: string[] = [];
  const untrackedWalkBudget = { walked: 0 };
  let lazyIgnore: Pick<Ignore, 'ignores'> | undefined;
  const entries = raw.split('\0');
  for (const entry of entries) {
    if (!entry) continue;
    if (entry.length < 4 || entry[2] !== ' ') return null;
    const x = entry[0]!;
    const y = entry[1]!;
    // Defensive: rename/copy entries carry two NUL-separated paths.
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') return null;
    const rawPath = normalizePath(entry.slice(3));
    if (!rawPath) continue;
    if (isCodeGraphDataDir(topSegment(rawPath))) continue;
    if (isControlFilePath(rawPath)) {
      if (isFingerprintedRootControl(rootDir, rawPath)) continue;
      return null;
    }

    if (rawPath.endsWith('/')) {
      lazyIgnore ??= buildIgnore();
      if (!walkUntrackedDir(rootDir, rawPath, lazyIgnore, dirtyRawPaths, untrackedWalkBudget)) {
        return null;
      }
      continue;
    }

    // Check for gitlink/directory entries reported as modified (e.g. submodules).
    if (x !== 'D' && y !== 'D') {
      try {
        const st = fs.lstatSync(path.join(rootDir, rawPath));
        if (st.isDirectory()) return null;
      } catch {
        // File might have been deleted in working tree; handled during reconcile.
      }
    }

    dirtyRawPaths.push(rawPath);
  }
  return { dirtyRawPaths };
}

export function readGitSyncEpoch(queries: QueryBuilder): GitSyncEpoch | null {
  const raw = queries.getMetadata(GIT_SYNC_EPOCH_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<GitSyncEpoch>;
    if (
      parsed.version !== 1 ||
      typeof parsed.extractionVersion !== 'string' ||
      typeof parsed.languageScopeKey !== 'string' ||
      typeof parsed.head !== 'string' ||
      typeof parsed.ignoreFingerprint !== 'string' ||
      !Array.isArray(parsed.dirtyPaths) ||
      !parsed.dirtyPaths.every(p => typeof p === 'string')
    ) {
      return null;
    }
    return parsed as GitSyncEpoch;
  } catch {
    return null;
  }
}

export function saveGitSyncEpoch(queries: QueryBuilder, epoch: GitSyncEpoch): void {
  queries.setMetadata(GIT_SYNC_EPOCH_KEY, JSON.stringify(epoch));
}

export function clearGitSyncEpoch(queries: QueryBuilder): void {
  queries.applyMetadataChanges({ [GIT_SYNC_EPOCH_KEY]: null });
}

function buildEpochFromDelta(
  rootDir: string,
  head: string,
  ignoreFingerprint: string,
  delta: StatusDelta,
  buildIgnore: () => Pick<Ignore, 'ignores'>,
): GitSyncEpoch {
  const dirtySet = new Set<string>();
  if (delta.dirtyRawPaths.length > 0) {
    const ig = buildIgnore();
    for (const rawPath of delta.dirtyRawPaths) {
      if (ig.ignores(rawPath)) continue;
      let st: fs.Stats | undefined;
      try {
        st = fs.lstatSync(path.join(rootDir, rawPath), { throwIfNoEntry: false });
      } catch {
        st = undefined;
      }
      if (!st) {
        if (isSourceFile(rawPath)) dirtySet.add(rawPath);
        continue;
      }
      const canon = canonicalFilePath(rootDir, rawPath);
      if (isSourceFile(canon) || isSourceFile(rawPath)) {
        dirtySet.add(canon);
        if (canon !== rawPath && isSourceFile(rawPath)) dirtySet.add(rawPath);
      }
    }
  }

  return {
    version: 1,
    extractionVersion: String(EXTRACTION_VERSION),
    languageScopeKey: getLanguageScopeKey(),
    head,
    ignoreFingerprint,
    dirtyPaths: [...dirtySet].sort(),
  };
}

/**
 * Capture a clean pre-scan Git snapshot suitable for persisting once a full
 * index or full sync completes without errors. Returns null if the repo is
 * ineligible for Git fast-sync.
 */
export function captureGitSyncEpoch(
  rootDir: string,
  hasNegation: boolean,
  buildIgnore: () => Pick<Ignore, 'ignores'>,
): GitSyncEpoch | null {
  if (process.env.CODEGRAPH_NO_GIT_FAST_SYNC === '1') return null;
  const probe = probeGitRepo(rootDir, hasNegation);
  if (!probe) return null;
  const ignoreFingerprint = computeIgnoreFingerprint(rootDir, probe.gitDir);
  const delta = collectGitStatusDelta(rootDir, buildIgnore);
  if (!delta) return null;
  return buildEpochFromDelta(rootDir, probe.head, ignoreFingerprint, delta, buildIgnore);
}

export interface GitSyncPlanningResult {
  plan: GitFastSyncPlan | null;
  /** Pre-scan epoch captured from the SAME `git status` when fast-sync falls back. */
  fallbackEpoch?: GitSyncEpoch;
}

/**
 * Single-pass Git fast-sync planner. Executes `git rev-parse` and
 * `git status --porcelain` at most ONCE: if fast-sync succeeds, returns `plan`;
 * if it must fall back (missing/stale epoch, changed ignore fingerprint, large
 * HEAD diff, etc.), returns a reusable `fallbackEpoch` built from the same
 * status snapshot so callers never run a second `git status`.
 */
export function planGitSyncWithEpoch(
  rootDir: string,
  queries: QueryBuilder,
  tracked: readonly FileRecord[],
  timeoutSkips: ReadonlyMap<string, TimeoutSkipRecord>,
  hasNegation: boolean,
  buildIgnore: () => Pick<Ignore, 'ignores'>,
  diagnostics?: ScanDiagnostics,
  allowFastPlan = true,
): GitSyncPlanningResult {
  if (!isGitFastSyncEnabled(tracked.length)) return { plan: null };

  const timing = { commands: 0, ms: 0 };
  const probe = probeGitRepo(rootDir, hasNegation, timing);
  if (!probe) return { plan: null };

  const ignoreFingerprint = computeIgnoreFingerprint(rootDir, probe.gitDir);
  const delta = collectGitStatusDelta(rootDir, buildIgnore, timing);
  if (!delta) return { plan: null };

  const makeFallback = (): GitSyncPlanningResult => ({
    plan: null,
    fallbackEpoch: buildEpochFromDelta(rootDir, probe.head, ignoreFingerprint, delta, buildIgnore),
  });

  if (!allowFastPlan) return makeFallback();

  const epoch = readGitSyncEpoch(queries);
  if (
    !epoch ||
    epoch.extractionVersion !== String(EXTRACTION_VERSION) ||
    epoch.languageScopeKey !== getLanguageScopeKey() ||
    ignoreFingerprint !== epoch.ignoreFingerprint
  ) {
    return makeFallback();
  }

  const candidateRawPaths = new Set<string>(epoch.dirtyPaths);
  for (const p of delta.dirtyRawPaths) candidateRawPaths.add(p);

  if (probe.head !== epoch.head) {
    const diffOut = runGit(
      rootDir,
      ['diff', '--name-only', '-z', '--no-renames', epoch.head, probe.head],
      20_000,
      timing,
    );
    if (diffOut === null) return makeFallback();
    let diffCount = 0;
    for (const rawPath of diffOut.split('\0')) {
      if (!rawPath) continue;
      if (isControlFilePath(rawPath)) return makeFallback();
      if (++diffCount > MAX_DIFF_PATHS) return makeFallback();
      candidateRawPaths.add(normalizePath(rawPath));
    }
  }

  // Always re-check files with pending declaration-macro recovery or persisted timeouts.
  for (const file of tracked) {
    if (hasDeclarationMacroRecoverySkipped(file.errors)) {
      candidateRawPaths.add(file.path);
    }
  }
  for (const skippedPath of timeoutSkips.keys()) {
    candidateRawPaths.add(skippedPath);
  }

  const scope = new Set<string>();
  const existingSet = new Set<string>();
  const currentDirtySet = new Set<string>();

  if (candidateRawPaths.size > 0 || delta.dirtyRawPaths.length > 0) {
    const trackedSet = new Set<string>(tracked.map(f => f.path));
    const ig = buildIgnore();
    const rawDirtyLookup = new Set<string>(delta.dirtyRawPaths);
    const checkDiskCase = process.platform === 'win32' || process.platform === 'darwin';
    let realRootNative: string | null = null;
    if (checkDiskCase) {
      try {
        realRootNative = fs.realpathSync.native(rootDir);
      } catch {
        realRootNative = null;
      }
    }

    for (const rawPath of candidateRawPaths) {
      const normalized = normalizePath(rawPath);
      if (!normalized || isCodeGraphDataDir(topSegment(normalized))) continue;
      const fullPath = path.join(rootDir, normalized);
      let exists = false;
      let isSymlink = false;
      try {
        const st = fs.lstatSync(fullPath, { throwIfNoEntry: false });
        if (st) {
          isSymlink = st.isSymbolicLink();
          exists = isSymlink
            ? fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()
            : st.isFile();
        }
      } catch {
        exists = false;
      }

      // On case-insensitive filesystems (Windows / macOS), a case-only rename
      // (`git mv Foo.cpp foo.cpp`) causes `lstatSync` to succeed for BOTH the
      // old and new spellings while `fs.realpathSync` preserves caller casing.
      // Verify the true on-disk spelling with `fs.realpathSync.native` so the
      // old spelling is treated as deleted instead of leaving duplicate rows.
      if (exists && !isSymlink && realRootNative !== null) {
        try {
          const realFull = fs.realpathSync.native(fullPath);
          const relNative = normalizePath(path.relative(realRootNative, realFull));
          if (
            relNative &&
            !relNative.startsWith('..') &&
            relNative !== normalized &&
            relNative.toLowerCase() === normalized.toLowerCase()
          ) {
            exists = false;
            if (!ig.ignores(relNative) && isSourceFile(relNative)) {
              scope.add(relNative);
              existingSet.add(relNative);
              if (rawDirtyLookup.has(rawPath) || rawDirtyLookup.has(normalized) || rawDirtyLookup.has(relNative)) {
                currentDirtySet.add(relNative);
              }
            }
          }
        } catch {
          // Keep regular lstat result if native realpath is unavailable.
        }
      }

      if (!exists) {
        if (trackedSet.has(normalized) || timeoutSkips.has(normalized) || isSourceFile(normalized)) {
          scope.add(normalized);
        }
        // Retain currently-deleted source files in `nextEpoch.dirtyPaths` so a
        // subsequent `git checkout -- <file>` (which disappears from `git status`)
        // is still re-checked and re-indexed.
        if (
          (rawDirtyLookup.has(rawPath) || rawDirtyLookup.has(normalized)) &&
          isSourceFile(normalized) &&
          !ig.ignores(normalized)
        ) {
          currentDirtySet.add(normalized);
        }
        continue;
      }

      const ignored = ig.ignores(normalized);
      const canon = canonicalFilePath(rootDir, normalized);

      if (ignored) {
        if (trackedSet.has(canon)) scope.add(canon);
        if (trackedSet.has(normalized)) scope.add(normalized);
        continue;
      }

      if (isSourceFile(canon)) {
        scope.add(canon);
        existingSet.add(canon);
        if (rawDirtyLookup.has(rawPath) || rawDirtyLookup.has(normalized)) {
          currentDirtySet.add(canon);
        }
        if (canon !== normalized && trackedSet.has(normalized)) {
          scope.add(normalized);
        }
      } else if (trackedSet.has(normalized)) {
        scope.add(normalized);
      }
    }
  }

  const nextEpoch: GitSyncEpoch = {
    version: 1,
    extractionVersion: String(EXTRACTION_VERSION),
    languageScopeKey: getLanguageScopeKey(),
    head: probe.head,
    ignoreFingerprint,
    dirtyPaths: [...currentDirtySet].sort(),
  };

  if (diagnostics) {
    diagnostics.mode = 'git-fast';
    diagnostics.gitCommands += timing.commands;
    diagnostics.gitCommandMs += timing.ms;
    diagnostics.gitCandidates = candidateRawPaths.size;
    diagnostics.sourceFiles = existingSet.size;
  }

  return {
    plan: {
      scope,
      existingPaths: [...existingSet],
      nextEpoch,
      gitCommands: timing.commands,
      gitCommandMs: timing.ms,
    },
  };
}

/**
 * Attempt to narrow a full sync down to only Git-changed paths using the
 * persisted `sync:git-epoch-v1` baseline. Returns `null` on any uncertainty so
 * callers fall back cleanly to full-tree reconciliation.
 */
export function tryPlanGitFastSync(
  rootDir: string,
  queries: QueryBuilder,
  tracked: readonly FileRecord[],
  timeoutSkips: ReadonlyMap<string, TimeoutSkipRecord>,
  hasNegation: boolean,
  buildIgnore: () => Pick<Ignore, 'ignores'>,
  diagnostics?: ScanDiagnostics,
): GitFastSyncPlan | null {
  return planGitSyncWithEpoch(
    rootDir,
    queries,
    tracked,
    timeoutSkips,
    hasNegation,
    buildIgnore,
    diagnostics,
    true,
  ).plan;
}
