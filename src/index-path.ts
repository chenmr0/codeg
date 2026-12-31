import * as fs from 'fs';
import * as path from 'path';

export const DEFAULT_CODEGRAPH_DIR = '.codegraph-wx';
const COMMUNITY_DIR_ERROR = 'The .codegraph directory is reserved for community CodeGraph. Unset CODEGRAPH_DIR or choose .codegraph-wx or a different directory.';

// Windows also resolves names with trailing dots/spaces to the same directory.
function isCommunityDir(name: string): boolean {
  return /^\.codegraph[. ]*$/i.test(name);
}

export function assertSupportedIndexPath(file: string): void {
  if (path.resolve(file).split(path.sep).some(isCommunityDir)) throw new Error(COMMUNITY_DIR_ERROR);
}

/** Also reject a custom directory or junction resolving to a community index. */
export function checkedIndexPath(file: string): string {
  assertSupportedIndexPath(file);
  if (fs.existsSync(file)) assertSupportedIndexPath(fs.realpathSync.native(file));
  return file;
}

let warnedBadDirName = false;

/**
 * Resolve the per-project data directory name, honoring the `CODEGRAPH_DIR`
 * environment override (default `.codegraph-wx`). The override is a single path
 * segment that lives in the project root.
 *
 * Why this exists: two environments that share one working tree must NOT share
 * one index — most concretely Windows-native and WSL (issue #636). The
 * daemon lockfile (`.codegraph-wx/daemon.pid`) records a platform-specific pid and
 * socket path (a Windows named pipe vs a WSL Unix socket), and SQLite file
 * locking across the WSL2 ↔ Windows filesystem boundary is unreliable, so two
 * daemons sharing one index risks corruption. Setting `CODEGRAPH_DIR=.codegraph-win`
 * on one side gives each environment its own index in the same tree.
 *
 * Read live (not captured at load) so it is both process-accurate and testable.
 * An override that isn't a plain directory name — empty, containing a path
 * separator, `.`, `..`/traversal, or absolute — is ignored (we keep the
 * default) rather than risk writing the index outside the project or into the
 * project root itself; we warn once to stderr so the misconfiguration is seen.
 */
function configuredDirName(): string | undefined {
  const raw = process.env.CODEGRAPH_DIR?.trim();
  if (!raw) return undefined;
  if (raw.split(/[\\/]/).some(isCommunityDir)) throw new Error(COMMUNITY_DIR_ERROR);
  if (!validDirName(raw)) {
    if (!warnedBadDirName) {
      warnedBadDirName = true;
      // stderr only — stdout is the MCP protocol channel.
      console.warn(
        `[codegraph] Ignoring invalid CODEGRAPH_DIR="${raw}" — it must be a plain ` +
          `directory name (no path separators, no "..", not absolute). Using "${DEFAULT_CODEGRAPH_DIR}".`
      );
    }
    return undefined;
  }
  return raw;
}

export function validDirName(name: string): boolean {
  return !!name && name !== '.' && !name.includes('..') &&
    !name.includes('/') && !name.includes('\\') && !path.isAbsolute(name);
}

/** Preferred directory for new indexes; explicit CODEGRAPH_DIR stays authoritative. */
export function codeGraphDirName(): string {
  return configuredDirName() ?? DEFAULT_CODEGRAPH_DIR;
}

/**
 * Is `name` (a single path segment) a CodeGraph data directory? Matches the
 * community directory, the WX default, the active `CODEGRAPH_DIR` override, and any
 * `.codegraph-*` sibling. File-watching and the indexer skip ALL of these, so
 * when two environments share one working tree (Windows + WSL, issue #636)
 * neither indexes or watches the other's index directory.
 */
export function isCodeGraphDataDir(name: string): boolean {
  return (
    isCommunityDir(name) ||
    name === codeGraphDirName() ||
    name.startsWith('.codegraph-')
  );
}

/** Only the WX default or the explicitly selected directory can own this project. */
export function getCodeGraphDir(projectRoot: string): string {
  return checkedIndexPath(path.join(projectRoot, codeGraphDirName()));
}
