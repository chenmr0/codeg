/**
 * CodeGraph Utilities
 *
 * Common utility functions for memory management, concurrency, batching,
 * and security validation.
 *
 * @module utils
 *
 * @example
 * ```typescript
 * import { Mutex, processInBatches, MemoryMonitor, validatePathWithinRoot } from 'codegraph';
 *
 * // Use mutex for concurrent safety
 * const mutex = new Mutex();
 * await mutex.withLock(async () => {
 *   await performCriticalOperation();
 * });
 *
 * // Process items in batches to manage memory
 * const results = await processInBatches(items, 100, async (item) => {
 *   return await processItem(item);
 * });
 *
 * // Monitor memory usage
 * const monitor = new MemoryMonitor(512, (usage) => {
 *   console.warn(`Memory usage exceeded 512MB: ${usage / 1024 / 1024}MB`);
 * });
 * monitor.start();
 * ```
 */

import { asciiCaseKey, isWithinExistingDirectory } from './path-identity';
import * as fs from 'fs';
import { randomUUID } from 'crypto';
import * as path from 'path';

// ============================================================
// SECURITY UTILITIES
// ============================================================

/**
 * Sensitive system directories that should never be used as project roots.
 * Checked on all platforms; non-applicable paths are harmlessly skipped.
 */
const SENSITIVE_PATHS = new Set([
  '/', '/etc', '/usr', '/bin', '/sbin', '/var', '/tmp', '/dev', '/proc', '/sys',
  '/root', '/boot', '/lib', '/lib64', '/opt',
  'c:\\', 'c:\\windows', 'c:\\windows\\system32',
]);

/**
 * Config "languages" whose nodes are pure key/value DATA lifted from a config
 * file (e.g. Spring `application.{yml,properties}`), not source code.
 */
export const CONFIG_LEAF_LANGUAGES: ReadonlySet<string> = new Set(['yaml', 'properties']);

/**
 * A config-leaf node is a single key lifted out of a pure config/data file —
 * `kind: 'constant'` in a {@link CONFIG_LEAF_LANGUAGES} language. Its on-disk
 * line is `key = <value>`, and that value is routinely a secret (DB password,
 * API key, JDBC URL with embedded creds). CodeGraph must surface the KEY only
 * and never read/return the value, or it pushes secrets into agent context
 * unbidden — the value isn't needed for resolution, and an agent that genuinely
 * needs it can read the file directly. (#383)
 */
export function isConfigLeafNode(node: { kind: string; language?: string }): boolean {
  return node.kind === 'constant' && !!node.language && CONFIG_LEAF_LANGUAGES.has(node.language);
}

/**
 * Lexical containment only. Windows accepts ASCII case variants here; actual
 * authorization checks existing filesystem identities below, not Unicode case
 * folding or assumptions that every Windows directory is case-insensitive.
 */
function isWithinDir(child: string, parent: string): boolean {
  let c = child;
  let p = parent;
  if (process.platform === 'win32') {
    c = asciiCaseKey(c);
    p = asciiCaseKey(p);
  }
  return c === p || c.startsWith(p + path.sep);
}

/**
 * Validate that a file path stays within the project root, resolving symlinks.
 *
 * Two layers: a cheap lexical check that catches `../` traversal, then a
 * realpath check that catches symlink escapes — an in-repo symlink whose
 * logical path is inside the root but whose real target points outside it
 * (issue #527). A symlink that stays within the root is still allowed, so
 * legitimate in-tree symlinks keep working. Both content-serving read sinks
 * (codegraph_node `includeCode`, codegraph_explore source) go through here, so
 * this is the chokepoint that keeps out-of-root file contents from leaking.
 *
 * @param projectRoot - The project root directory
 * @param filePath - The (relative or absolute) file path to validate
 * @returns The resolved absolute path (realpath when it exists), or null if it
 *   escapes the root
 */
export function validatePathWithinRoot(projectRoot: string, filePath: string, requireExisting = false): string | null {
  const resolved = path.resolve(projectRoot, filePath);
  const normalizedRoot = path.resolve(projectRoot);

  // 1. Lexical containment — cheap, catches `../` traversal.
  if (!isWithinDir(resolved, normalizedRoot)) {
    return null;
  }

  // 2. Symlink-aware containment — resolve symlinks on both sides and re-check,
  //    so an in-repo symlink whose real target escapes the root is rejected.
  try {
    const realRoot = fs.realpathSync(normalizedRoot);
    const realResolved = fs.realpathSync(resolved);
    const contained = process.platform === 'win32'
      ? isWithinExistingDirectory(realResolved, realRoot, requireExisting) : isWithinDir(realResolved, realRoot);
    return contained || isAllowedSourceTarget(realResolved, requireExisting) ? realResolved : null;
  } catch (err) {
    // An inventory reader needs the original errno to distinguish a removed
    // file (or parent directory) from an inaccessible path.
    if (requireExisting) throw err;
    // ENOENT: the path doesn't exist yet (a file about to be written, or an
    // index entry for a since-deleted file) — no symlink to follow, and the
    // lexical check already passed, so allow the lexical path. Any other
    // resolution failure (ELOOP, EACCES, …) is treated as unsafe → reject.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return resolved;
    }
    return null;
  }
}

/**
 * Explicit opt-in for shared source trees. Only called AFTER lexical project
 * containment, so this never authorizes direct absolute/../ external paths.
 * Do not cache realpaths: a retargeted root or nested symlink must be checked
 * against the current filesystem on every content read. The environment is
 * inherited by resolver/read workers and is not controlled by repository files.
 */
export function isAllowedSourceTarget(realTarget: string, requireKnown = false): boolean {
  const configured = process.env.CODEGRAPH_ALLOWED_SOURCE_ROOTS;
  if (!configured) return false;
  for (const entry of configured.split(path.delimiter)) {
    if (!entry || !path.isAbsolute(entry)) continue;
    try {
      // Require a canonical, existing directory; broad system roots and
      // sensitive home directories cannot be used as an escape hatch.
      const root = fs.realpathSync(entry);
      if (caseKey(root) !== caseKey(path.resolve(entry))) continue;
      if (validateProjectPath(root) !== null) continue;
      if (process.platform === 'win32'
        ? isWithinExistingDirectory(realTarget, root, requireKnown) : isWithinDir(realTarget, root)) return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (requireKnown && code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'ELOOP') throw error;
    }
  }
  return false;
}

/**
 * Validate that a path is a safe project root directory.
 *
 * Rejects sensitive system directories and ensures the path is
 * a real, existing directory. Used at MCP and API entry points
 * to prevent arbitrary directory access.
 *
 * @param dirPath - The path to validate
 * @returns An error message if invalid, or null if valid
 */
export function validateProjectPath(dirPath: string): string | null {
  const resolved = path.resolve(dirPath);

  // Block sensitive system directories
  if (SENSITIVE_PATHS.has(resolved) || SENSITIVE_PATHS.has(resolved.toLowerCase())) {
    return `Refusing to operate on sensitive system directory: ${resolved}`;
  }

  // Also block common sensitive home subdirectories
  const homeDir = require('os').homedir();
  const sensitiveHomeDirs = ['.ssh', '.gnupg', '.aws', '.config'];
  for (const dir of sensitiveHomeDirs) {
    const sensitivePath = path.join(homeDir, dir);
    if (isWithinDir(resolved, sensitivePath)) {
      return `Refusing to operate on sensitive directory: ${resolved}`;
    }
  }

  // Verify it's a real directory
  try {
    const stats = fs.statSync(resolved);
    if (!stats.isDirectory()) {
      return `Path is not a directory: ${resolved}`;
    }
  } catch {
    return `Path does not exist or is not accessible: ${resolved}`;
  }

  return null;
}

/**
 * Safely parse JSON with a fallback value.
 * Prevents crashes from corrupted database metadata.
 */
export function safeJsonParse<T>(value: string, fallback: T): T {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

/**
 * Clamp a numeric value to a range.
 * Used to enforce sane limits on MCP tool inputs.
 */
export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * Normalize a file path to use forward slashes.
 * Fixes Windows backslash paths so glob matching works consistently.
 */
export function normalizePath(filePath: string): string {
  return filePath.replace(/\\/g, '/');
}

// ============================================================
// SYMLINK IDENTITY — canonical path dedup
// ============================================================

/**
 * Whether symlink-identity dedup is on. Reads the `CODEGRAPH_DEDUP_SYMLINKS`
 * env var live (default ON) — same pattern as {@link codeGraphDirName}.
 *
 * ON (default): {@link canonicalFilePath} resolves the real path so the same
 * physical file reached via the real path or any in-repo symlink collapses to
 * ONE canonical path → one `files` row, one set of nodes (no duplicate "two
 * sets of code" for one symlinked tree).
 *
 * OFF (`0`/`false`/`off`): {@link canonicalFilePath} skips realpath and degrades
 * to plain path normalization — the old behavior (a symlinked file indexed as a
 * separate file from its target) plus a path-normalization side benefit. This
 * is the safety valve: if dedup ever regresses accuracy or perf in a particular
 * environment, set `CODEGRAPH_DEDUP_SYMLINKS=0` to fall back without waiting for
 * a fix.
 */
export function symlinkDedupEnabled(): boolean {
  const v = process.env.CODEGRAPH_DEDUP_SYMLINKS;
  if (v === undefined || v === '') return true; // default ON
  const lv = v.toLowerCase();
  return v !== '0' && lv !== 'false' && lv !== 'off' && lv !== 'no';
}

/** Normalize ASCII case only for the configured-root spelling check.
 * Physical authorization is checked separately. POSIX stays case-sensitive. */
function caseKey(s: string): string {
  return process.platform === 'win32' ? asciiCaseKey(s) : s;
}

/** Per-process realpath cache for {@link canonicalFilePath}, cleared by
 *  {@link clearCanonicalCache} at the start of each index/sync pass and on
 *  resolver cache clears — so a repointed symlink is picked up next run. */
let canonicalCache: Map<string, string> | null = null;

/**
 * Canonicalize a project-relative file path for symlink-identity dedup.
 *
 * - Real path lands INSIDE the project root → returns the real path relative to
 *   the root. The same physical file reached via the real path or any in-repo
 *   symlink thus maps to one canonical path (one file row, one set of nodes).
 * - Real path lands OUTSIDE the root (an in-repo symlink to an external target)
 *   → returns the logical path, normalized. {@link validatePathWithinRoot}
 *   (#527) still rejects these at index time, so external-symlink behavior is
 *   unchanged: not indexed, no new regression.
 * - realpath fails (ENOENT/ELOOP/EACCES) → returns the logical path normalized.
 *   A broken/forbidden symlink that can't be resolved isn't indexed today
 *   either; no new regression.
 *
 * When {@link symlinkDedupEnabled} is OFF, skips realpath entirely and returns
 * the normalized logical path — old behavior + path normalization.
 *
 * The fallback uses `normalizePath(path.normalize(p))` (not bare `normalize`)
 * so it strips leading `./`, duplicate separators, and trailing slashes —
 * keeping string equality with resolver producers that return
 * `path.relative(...).replace(/\\/g,'/')`.
 *
 * The optional resolver is used only by the Git post-processing experiment
 * and its diagnostics. It resolves the complete path, not a parent hint;
 * default callers, cache lifetime, containment and error fallback are unchanged.
 */
export function canonicalFilePath(rootDir: string, p: string, knownRealPath?: string,
  resolveRealPath: (filePath: string) => string = fs.realpathSync): string {
  return canonicalFilePathInContext(rootDir, p, knownRealPath, resolveRealPath, symlinkDedupEnabled());
}

/** Synchronous scan-local canonicalizer. Capture invariant configuration once;
 * still resolve every complete path (including leaf and ancestor symlinks).
 * The resolver must return a normalized absolute realpath, as fs.realpath does.
 * Non-POSIX paths and paths outside the exact root prefix use path.relative.
 */
export function createScanCanonicalizer(rootDir: string,
  resolveRealPath: (filePath: string) => string = fs.realpathSync): (p: string) => string {
  const absoluteRoot = path.resolve(rootDir);
  const rootPrefix = process.platform === 'win32' ? undefined
    : absoluteRoot.endsWith(path.sep) ? absoluteRoot : absoluteRoot + path.sep;
  const dedup = symlinkDedupEnabled();
  return p => canonicalFilePathInContext(absoluteRoot, p, undefined, resolveRealPath, dedup, rootPrefix);
}

function canonicalFilePathInContext(rootDir: string, p: string, knownRealPath: string | undefined,
  resolveRealPath: (filePath: string) => string, dedup: boolean, rootPrefix?: string): string {
  const normalizedLogical = normalizePath(path.normalize(p));
  // The project root itself (`''`, `.`, `./`, `/` after normalization) canonicalizes
  // to `.` — collapse that to `''` so callers that test the result's truthiness
  // (e.g. codegraph_files "all files vs prefix-filtered") treat root as "no
  // prefix" rather than a literal `.` that matches nothing.
  if (normalizedLogical === '.') return '';
  if (!dedup) return normalizedLogical;

  const cache = canonicalCache ?? (canonicalCache = new Map());
  const abs = path.resolve(rootDir, p);
  const key = abs; // Cache exact spellings; case-sensitive Windows directories exist.
  const cached = cache.get(key);
  if (cached !== undefined) return cached;

  let result = normalizedLogical;
  try {
    // Scanner-only hint: readdir classified this entry as an ordinary file,
    // and its parent has already been realpathed in this scan. Never supply
    // a hint for a symlink or for a path obtained only from Git's index.
    const real = knownRealPath ?? resolveRealPath(abs);
    const rel = normalizePath(rootPrefix && real.startsWith(rootPrefix)
      ? real.slice(rootPrefix.length) : path.relative(rootDir, real));
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel) &&
        (process.platform !== 'win32' || real.startsWith(rootDir + path.sep) || isWithinExistingDirectory(real, rootDir))) {
      result = rel; // real path inside root → canonical realpath-relative
    }
    // else: real path outside root → keep normalizedLogical (external symlink;
    // external targets require explicit authorization)
  } catch {
    // ENOENT / ELOOP / EACCES → keep normalizedLogical
  }
  if (result === '.') result = ''; // realpath of the root dir → '' (no prefix)
  cache.set(key, result);
  return result;
}

/**
 * Clear the {@link canonicalFilePath} realpath cache. Call at the start of
 * each `indexAll`/sync pass and on resolver cache clears, so a repointed
 * symlink is reflected on the next run rather than serving a stale canonical.
 */
export function clearCanonicalCache(): void {
  if (canonicalCache) canonicalCache.clear();
}

/**
 * Cross-process file lock using a lock file with PID tracking.
 *
 * Prevents multiple processes (e.g., git hooks, CLI, MCP server) from
 * writing to the same database simultaneously.
 */
export class FileLock {
  private lockPath: string;
  private held = false;

  private owner: string | null = null;

  constructor(lockPath: string) {
    this.lockPath = lockPath;
  }

  /** Acquire exclusively. Existing locks require explicit offline unlock. */
  acquire(): void {
    if (this.held) throw new Error('CodeGraph database is locked by another process (non-reentrant lock)');
    const owner = `${process.pid}\n${randomUUID()}\n`;
    try {
      fs.writeFileSync(this.lockPath, owner, { flag: 'wx' });
      this.owner = owner;
      this.held = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new Error('CodeGraph database is locked by another process. Stop all writers before explicit offline unlock.');
      }
      throw error;
    }
  }

  release(): void {
    if (!this.held) return;
    try {
      if (fs.readFileSync(this.lockPath, 'utf8') === this.owner) fs.unlinkSync(this.lockPath);
    } catch { /* a missing/replaced lock is never ours to remove */ }
    this.held = false;
    this.owner = null;
  }

  /**
   * Execute a function while holding the lock
   */
  withLock<T>(fn: () => T): T {
    this.acquire();
    try {
      return fn();
    } finally {
      this.release();
    }
  }

  /**
   * Execute an async function while holding the lock
   */
  async withLockAsync<T>(fn: () => Promise<T>): Promise<T> {
    this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }


}

/**
 * Process items in batches to manage memory
 *
 * @param items - Array of items to process
 * @param batchSize - Number of items per batch
 * @param processor - Function to process each item
 * @param onBatchComplete - Optional callback after each batch
 * @returns Array of results
 */
export async function processInBatches<T, R>(
  items: T[],
  batchSize: number,
  processor: (item: T, index: number) => Promise<R>,
  onBatchComplete?: (completed: number, total: number) => void
): Promise<R[]> {
  const results: R[] = [];

  for (let i = 0; i < items.length; i += batchSize) {
    const batch = items.slice(i, Math.min(i + batchSize, items.length));
    const batchResults = await Promise.all(
      batch.map((item, idx) => processor(item, i + idx))
    );
    results.push(...batchResults);

    if (onBatchComplete) {
      onBatchComplete(Math.min(i + batchSize, items.length), items.length);
    }

    // Allow GC between batches
    if (global.gc) {
      global.gc();
    }
  }

  return results;
}

/**
 * Simple mutex lock for preventing concurrent operations
 */
export class Mutex {
  private locked = false;
  private waitQueue: Array<() => void> = [];

  /**
   * Acquire the lock
   *
   * @returns A release function to call when done
   */
  async acquire(): Promise<() => void> {
    while (this.locked) {
      await new Promise<void>((resolve) => {
        this.waitQueue.push(resolve);
      });
    }

    this.locked = true;

    return () => {
      this.locked = false;
      const next = this.waitQueue.shift();
      if (next) {
        next();
      }
    };
  }

  /**
   * Execute a function while holding the lock
   */
  async withLock<T>(fn: () => Promise<T> | T): Promise<T> {
    const release = await this.acquire();
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /**
   * Check if the lock is currently held
   */
  isLocked(): boolean {
    return this.locked;
  }
}

/**
 * Chunked file reader for large files
 *
 * Reads a file in chunks to avoid loading entire file into memory.
 */
export async function* readFileInChunks(
  filePath: string,
  chunkSize: number = 64 * 1024
): AsyncGenerator<string, void, undefined> {
  const fs = await import('fs');

  const fd = fs.openSync(filePath, 'r');
  const buffer = Buffer.alloc(chunkSize);

  try {
    let bytesRead: number;
    while ((bytesRead = fs.readSync(fd, buffer, 0, chunkSize, null)) > 0) {
      yield buffer.toString('utf-8', 0, bytesRead);
    }
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Debounce a function
 *
 * @param fn - Function to debounce
 * @param delay - Delay in milliseconds
 * @returns Debounced function
 */
export function debounce<T extends (...args: unknown[]) => unknown>(
  fn: T,
  delay: number
): (...args: Parameters<T>) => void {
  let timeoutId: ReturnType<typeof setTimeout> | null = null;

  return (...args: Parameters<T>) => {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
    timeoutId = setTimeout(() => {
      fn(...args);
      timeoutId = null;
    }, delay);
  };
}

/**
 * Throttle a function
 *
 * @param fn - Function to throttle
 * @param limit - Minimum time between calls in milliseconds
 * @returns Throttled function
 */
export function throttle<T extends (...args: unknown[]) => unknown>(
  fn: T,
  limit: number
): (...args: Parameters<T>) => void {
  let lastCall = 0;
  let timeoutId: ReturnType<typeof setTimeout> | null = null;

  return (...args: Parameters<T>) => {
    const now = Date.now();
    const remaining = limit - (now - lastCall);

    if (remaining <= 0) {
      if (timeoutId) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
      lastCall = now;
      fn(...args);
    } else if (!timeoutId) {
      timeoutId = setTimeout(() => {
        lastCall = Date.now();
        timeoutId = null;
        fn(...args);
      }, remaining);
    }
  };
}

/**
 * Estimate memory usage of an object (rough approximation)
 *
 * @param obj - Object to measure
 * @returns Approximate size in bytes
 */
export function estimateSize(obj: unknown): number {
  const seen = new WeakSet();

  function sizeOf(value: unknown): number {
    if (value === null || value === undefined) {
      return 0;
    }

    switch (typeof value) {
      case 'boolean':
        return 4;
      case 'number':
        return 8;
      case 'string':
        return 2 * (value as string).length;
      case 'object':
        if (seen.has(value as object)) {
          return 0;
        }
        seen.add(value as object);

        if (Array.isArray(value)) {
          return value.reduce((acc: number, item) => acc + sizeOf(item), 0);
        }

        return Object.entries(value as object).reduce(
          (acc, [key, val]) => acc + sizeOf(key) + sizeOf(val),
          0
        );
      default:
        return 0;
    }
  }

  return sizeOf(obj);
}

/**
 * Memory monitor for tracking usage during operations
 */
export class MemoryMonitor {
  private checkInterval: ReturnType<typeof setInterval> | null = null;
  private peakUsage = 0;
  private threshold: number;
  private onThresholdExceeded?: (usage: number) => void;

  constructor(
    thresholdMB: number = 500,
    onThresholdExceeded?: (usage: number) => void
  ) {
    this.threshold = thresholdMB * 1024 * 1024;
    this.onThresholdExceeded = onThresholdExceeded;
  }

  /**
   * Start monitoring memory usage
   */
  start(intervalMs: number = 1000): void {
    this.stop();
    this.peakUsage = 0;

    this.checkInterval = setInterval(() => {
      const usage = process.memoryUsage().heapUsed;
      if (usage > this.peakUsage) {
        this.peakUsage = usage;
      }
      if (usage > this.threshold && this.onThresholdExceeded) {
        this.onThresholdExceeded(usage);
      }
    }, intervalMs);
  }

  /**
   * Stop monitoring
   */
  stop(): void {
    if (this.checkInterval) {
      clearInterval(this.checkInterval);
      this.checkInterval = null;
    }
  }

  /**
   * Get peak memory usage in bytes
   */
  getPeakUsage(): number {
    return this.peakUsage;
  }

  /**
   * Get current memory usage in bytes
   */
  getCurrentUsage(): number {
    return process.memoryUsage().heapUsed;
  }
}
