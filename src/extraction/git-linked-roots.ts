import * as fs from 'fs';
import * as path from 'path';
import { existingPathIdentity, isWithinExistingDirectory } from '../path-identity';
import { validatePathWithinRoot } from '../utils';
import { ScanCoverageError } from './scan-coverage';

// Git for Windows may descend through a junction cycle before emitting its
// name-too-long warning. Ignore only a proven cycle, which the walker deduplicates.
export function isGitJunctionCycleWarning(root: string, warning: string): boolean {
  if (process.platform !== 'win32') return false;
  const match = /^warning: (?:unable to access|could not open directory) '(.+)': Filename too long$/.exec(warning);
  if (!match || path.isAbsolute(match[1]!)) return false;
  let current = root;
  const seen = new Set([existingPathIdentity(root)]);
  for (const part of match[1]!.split('/')) {
    if (!part || part === '.' || part === '..') return false;
    current = path.join(current, part);
    const id = existingPathIdentity(current);
    if (!id) return false;
    if (seen.has(id)) return true;
    seen.add(id);
  }
  return false;
}

/** Inspect directory entries once per parent, not lstat once per Git file.
 * Git for Windows can expand junctions itself: remove all such descendants and
 * let the bounded walker enumerate them once with authorization/ignore checks.
 *
 * When `shouldKeepNonSymlink` is supplied, proven non-symlink files that do
 * not satisfy the predicate (e.g. non-source extensions) are pruned here
 * before downstream ignore matching and canonicalization. Symlinks are never
 * pre-filtered because their target may carry a different extension.
 */
export function separateGitDirectoryLinks(
  root: string,
  files: Set<string>,
  shouldKeepNonSymlink?: (logicalPath: string) => boolean,
): { ordinary: Set<string>; external: string[]; verifiedNonSymlinks: Map<string, string> } {
  const ordinary = new Set<string>();
  const external = new Set<string>();
  const verifiedNonSymlinks = new Map<string, string>();
  const entries = new Map<string, Map<string, fs.Dirent>>();
  const links = new Map<string, boolean>();
  const dirCache = new Map<string, string | null>();
  dirCache.set('', '');
  const absRoot = path.resolve(root);
  const realRoot = fs.realpathSync(root);
  const rootMatchesReal =
    absRoot === realRoot ||
    (process.platform === 'win32' && absRoot.toLowerCase() === realRoot.toLowerCase());

  const getEntry = (parent: string, name: string) => {
    let map = entries.get(parent);
    if (!map) {
      try { map = new Map(fs.readdirSync(path.join(root, parent), { withFileTypes: true }).map(e => [e.name, e])); }
      catch (error) { throw new ScanCoverageError(path.join(root, parent), error); }
      entries.set(parent, map);
    }
    const exact = map.get(name);
    if (exact || process.platform !== 'win32') return exact;

    // Git can retain the previous spelling after a case-only rename. Ask
    // the filesystem instead of treating a cache miss as proof of deletion.
    const file = path.join(root, parent, name);
    const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!stat) return undefined;
    if (!stat.isSymbolicLink()) {
      const actual = path.basename(fs.realpathSync.native(file));
      return map.get(actual) ?? stat;
    }
    if (!stat.ino) throw new ScanCoverageError(file, 'link identity unavailable');
    for (const candidate of map.values()) {
      if (!candidate.isSymbolicLink()) continue;
      const other = fs.lstatSync(path.join(root, parent, candidate.name), { bigint: true });
      if (other.dev === stat.dev && other.ino === stat.ino) return candidate;
    }
    throw new ScanCoverageError(file, 'directory entry changed while scanning');
  };

  const inspectSymlink = (current: string): boolean => {
    let directory = links.get(current);
    if (directory === undefined) {
      try {
        const target = fs.realpathSync(path.join(root, current));
        directory = fs.statSync(target).isDirectory();
        // Only explicit external opt-in may add new paths to Git's list.
        const rel = path.relative(realRoot, target);
        if (directory && process.env.CODEGRAPH_ALLOWED_SOURCE_ROOTS) {
          const outside = process.platform === 'win32' ? !isWithinExistingDirectory(target, realRoot, true) :
            rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel);
          if (outside && validatePathWithinRoot(root, current, true)) external.add(current);
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'ELOOP') throw new ScanCoverageError(current, error);
        directory = true; // broken/cyclic links are not files or fallback triggers
      }
      links.set(current, directory);
    }
    return directory;
  };

  // Resolve and cache each unique parent directory once (O(dirs), not O(files * depth)).
  const verifyDir = (logicalDir: string): string | null => {
    const cached = dirCache.get(logicalDir);
    if (cached !== undefined) return cached;
    const slash = logicalDir.lastIndexOf('/');
    const parentLogical = slash === -1 ? '' : logicalDir.slice(0, slash);
    const segment = slash === -1 ? logicalDir : logicalDir.slice(slash + 1);
    if (!segment) {
      const resolved = verifyDir(parentLogical);
      dirCache.set(logicalDir, resolved);
      return resolved;
    }
    const resolvedParent = verifyDir(parentLogical);
    if (resolvedParent === null) {
      dirCache.set(logicalDir, null);
      return null;
    }
    const entry = getEntry(resolvedParent, segment);
    if (!entry) {
      dirCache.set(logicalDir, null);
      return null;
    }
    const name = 'name' in entry ? entry.name : segment;
    const current = resolvedParent ? `${resolvedParent}/${name}` : name;
    if (entry.isSymbolicLink()) {
      inspectSymlink(current);
      // Symlinked directory (or broken/cyclic link) intercepts all descendants.
      dirCache.set(logicalDir, null);
      return null;
    }
    if (!entry.isDirectory()) {
      dirCache.set(logicalDir, null);
      return null;
    }
    dirCache.set(logicalDir, current);
    return current;
  };

  for (const logical of files) {
    const cleaned = logical.replace(/^\/+|\/+$/g, '');
    if (!cleaned) continue;
    const slash = cleaned.lastIndexOf('/');
    const parentLogical = slash === -1 ? '' : cleaned.slice(0, slash);
    const leafSegment = slash === -1 ? cleaned : cleaned.slice(slash + 1);
    const resolvedParent = verifyDir(parentLogical);
    if (resolvedParent === null) continue;
    const entry = getEntry(resolvedParent, leafSegment);
    if (!entry) continue; // raced removal
    const hasDirentName = 'name' in entry;
    const name = hasDirentName ? entry.name : leafSegment;
    const current = resolvedParent ? `${resolvedParent}/${name}` : name;
    if (entry.isSymbolicLink()) {
      if (inspectSymlink(current)) continue;
      ordinary.add(logical);
      continue;
    }
    // Proven non-symlink leaf inside a proven non-symlink directory chain:
    // its extension cannot change under canonicalization.
    if (shouldKeepNonSymlink && !shouldKeepNonSymlink(logical)) continue;
    ordinary.add(logical);
    if (rootMatchesReal && hasDirentName && entry.isFile()) {
      // Match Node's fs.realpathSync semantics: on Windows, fs.realpathSync
      // preserves the logical input casing for non-symlink components (so a
      // case-only on-disk rename does not drop a tracked Git path).
      verifiedNonSymlinks.set(logical, process.platform === 'win32' ? cleaned : current);
    }
  }
  return { ordinary, external: [...external], verifiedNonSymlinks };
}
