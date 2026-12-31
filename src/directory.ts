/**
 * Directory Management
 *
 * Manages the index directory structure for CodeGraph data.
 */

import * as fs from 'fs';
import * as path from 'path';
import { acquireCurrentGenerationLease } from './sync/generation-store';
import { PortableCoordinator } from './sync/portable/protocol';
import { checkedIndexPath, codeGraphDirName, getCodeGraphDir, validDirName } from './index-path';
export { codeGraphDirName, getCodeGraphDir, isCodeGraphDataDir } from './index-path';

/** Public snapshot for SDK consumers. Internal code resolves overrides at use time. */
export const CODEGRAPH_DIR = codeGraphDirName();

/** Optional project-root folder that may hold fallback CodeGraph config files. */
export const CAC_CONFIG_DIR = '.cac';

function hasPortableRuntime(directory: string): boolean {
  return fs.existsSync(path.join(directory, '.runtime', 'portable', 'gate.sqlite'));
}

function hasCurrentManifest(directory: string): boolean {
  try { fs.lstatSync(path.join(directory, 'CURRENT')); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Check if a project has been initialized with CodeGraph
 * Requires both index directory AND codegraph.db to exist
 */
export function isInitialized(projectRoot: string): boolean {
  const codegraphDir = getCodeGraphDir(projectRoot);
  if (!fs.existsSync(codegraphDir) || !fs.statSync(codegraphDir).isDirectory()) {
    return false;
  }
  if (hasPortableRuntime(codegraphDir)) {
    const coordinator = new PortableCoordinator(codegraphDir);
    if (!fs.existsSync(coordinator.active) || coordinator.snapshot().mode !== 'idle') coordinator.recover();
    return fs.existsSync(coordinator.active);
  }
  // A published target must remain pinned through the existence check.
  // Callers opening a DB subsequently acquire their own fresh CURRENT lease;
  // this probe never hands an unprotected generation path to them.
  const lease = acquireCurrentGenerationLease(codegraphDir);
  try { return fs.existsSync(lease.databasePath); }
  finally { lease.release(); }
}

/** Discovery before an actual open: a managed active file identifies the
 * project. The facade recovers and admits the connection under its lease.
 * An absent active file still requires checking for interrupted publication. */
export function hasIndexForOpen(projectRoot: string): boolean {
  const dir = getCodeGraphDir(projectRoot);
  return (hasPortableRuntime(dir) && fs.existsSync(path.join(dir, 'codegraph.db'))) || isInitialized(projectRoot);
}

/**
 * Find the nearest parent directory containing an index
 *
 * Walks up from the given path to find a CodeGraph-initialized project,
 * similar to how git finds .git/ directories.
 *
 * @param startPath - Directory to start searching from
 * @returns The project root containing an index, or null if not found
 */
export function findNearestCodeGraphRoot(startPath: string, options: { respectGitBoundary?: boolean } = {}): string | null {
  let current = path.resolve(startPath);
  // Resolve directory aliases before walking, so an alias cannot hide a worktree boundary.
  if (options.respectGitBoundary) {
    try { current = fs.realpathSync(current); } catch { return null; }
  }
  const root = path.parse(current).root;

  while (current !== root) {
    if (isInitialized(current)) {
      return current;
    }
    // A .git directory OR worktree .git file owns the uninitialized project.
    // Never silently select a different project above it for service control.
    if (options.respectGitBoundary) {
      try { fs.lstatSync(path.join(current, ".git")); return null; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    const parent = path.dirname(current);
    if (parent === current) break; // Reached filesystem root
    current = parent;
  }

  // Check root as well
  if (isInitialized(current)) {
    return current;
  }

  return null;
}

/**
 * Create the index directory structure
 * Note: Only throws if codegraph.db already exists, not just if index exists.
 */
export function createDirectory(projectRoot: string): void {
  const codegraphDir = getCodeGraphDir(projectRoot);
  // The probe must pin its resolved generation until validation finishes.
  // A concurrent publication may retire it immediately after this check.
  const lease = acquireCurrentGenerationLease(codegraphDir);
  try {
    if (fs.existsSync(lease.databasePath)) {
      throw new Error(`CodeGraph already initialized in ${projectRoot}`);
    }
  } finally { lease.release(); }

  // Create main directory (if it doesn't exist)
  fs.mkdirSync(codegraphDir, { recursive: true });

  // Git ignore rules belong to the user; never create or alter .gitignore.
}

/**
 * Remove the index directory
 */
export function removeDirectory(projectRoot: string, directoryName?: string): void {
  // A live CodeGraph instance pins the directory it actually opened, so a
  // later configuration change cannot redirect deletion to another index.
  if (directoryName !== undefined && !validDirName(directoryName)) {
    throw new Error(`Invalid subdirectory name: ${directoryName}`);
  }
  const codegraphDir = directoryName === undefined
    ? getCodeGraphDir(projectRoot) : checkedIndexPath(path.join(projectRoot, directoryName));

  if (!fs.existsSync(codegraphDir)) {
    return;
  }

  // Verify the index is a real directory, not a symlink pointing elsewhere
  const lstat = fs.lstatSync(codegraphDir);
  if (lstat.isSymbolicLink()) {
    // Only remove the symlink itself, never follow it for recursive delete
    fs.unlinkSync(codegraphDir);
    return;
  }

  if (!lstat.isDirectory()) {
    // Not a directory - remove the single file
    fs.unlinkSync(codegraphDir);
    return;
  }

  // Leave user-authored or generated lexical assets (legacy term-mappings.json
  // and scoped glossaries/) intact when cleaning index generations.
  const entries = fs.readdirSync(codegraphDir);
  const retainedNames = new Set<string>();
  for (const entry of entries) {
    const lower = entry.toLowerCase();
    if (lower === 'term-mappings.json' || lower === 'glossaries') {
      retainedNames.add(entry);
    }
  }
  if (retainedNames.size > 0) {
    for (const entry of entries) {
      if (!retainedNames.has(entry)) fs.rmSync(path.join(codegraphDir, entry), { recursive: true, force: true });
    }
  } else {
    fs.rmSync(codegraphDir, { recursive: true, force: true });
  }
}

/**
 * Get all files in the index directory
 */
export function listDirectoryContents(projectRoot: string): string[] {
  const codegraphDir = getCodeGraphDir(projectRoot);

  if (!fs.existsSync(codegraphDir)) {
    return [];
  }

  const files: string[] = [];

  function walkDir(dir: string, prefix: string = ''): void {
    const entries = fs.readdirSync(dir, { withFileTypes: true });

    for (const entry of entries) {
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;

      // Skip symlinks to prevent following links outside the index
      if (entry.isSymbolicLink()) {
        continue;
      }

      if (entry.isDirectory()) {
        walkDir(path.join(dir, entry.name), relativePath);
      } else {
        files.push(relativePath);
      }
    }
  }

  walkDir(codegraphDir);
  return files;
}

/**
 * Get the total size of the index directory in bytes
 */
export function getDirectorySize(projectRoot: string): number {
  const codegraphDir = getCodeGraphDir(projectRoot);

  if (!fs.existsSync(codegraphDir)) {
    return 0;
  }

  let totalSize = 0;

  function walkDir(dir: string): void {
    const entries = fs.readdirSync(dir, { withFileTypes: true });

    for (const entry of entries) {
      // Skip symlinks to prevent following links outside the index
      if (entry.isSymbolicLink()) {
        continue;
      }

      const fullPath = path.join(dir, entry.name);

      if (entry.isDirectory()) {
        walkDir(fullPath);
      } else {
        const stats = fs.statSync(fullPath);
        totalSize += stats.size;
      }
    }
  }

  walkDir(codegraphDir);
  return totalSize;
}

/**
 * Ensure a subdirectory exists within the index
 */
export function ensureSubdirectory(projectRoot: string, subdirName: string): string {
  if (subdirName.includes('..') || subdirName.includes(path.sep) || subdirName.includes('/')) {
    throw new Error(`Invalid subdirectory name: ${subdirName}`);
  }

  const subdirPath = path.join(getCodeGraphDir(projectRoot), subdirName);

  if (!fs.existsSync(subdirPath)) {
    fs.mkdirSync(subdirPath, { recursive: true });
  }

  return subdirPath;
}

/**
 * Check if the index directory has valid structure
 */
export function validateDirectory(projectRoot: string): {
  valid: boolean;
  errors: string[];
} {
  const errors: string[] = [];
  const codegraphDir = getCodeGraphDir(projectRoot);

  if (!fs.existsSync(codegraphDir)) {
    errors.push('CodeGraph directory does not exist');
    return { valid: false, errors };
  }

  if (!fs.statSync(codegraphDir).isDirectory()) {
    errors.push(codegraphDir + ' exists but is not a directory');
    return { valid: false, errors };
  }

  // Published state is strict: malformed CURRENT/READY or a genuinely missing
  // target is corruption, not an uninitialized project or a fallback.
  // Pin before validating so normal concurrent GC cannot cause ENOENT.
  if (!hasPortableRuntime(codegraphDir) && hasCurrentManifest(codegraphDir)) {
    const lease = acquireCurrentGenerationLease(codegraphDir);
    lease.release();
  }

  // Missing .gitignore is valid: Git exclusions are managed by the user.

  return {
    valid: errors.length === 0,
    errors,
  };
}
