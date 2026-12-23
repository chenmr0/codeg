/**
 * Persistent parse-timeout skip tracking.
 *
 * When a file deterministically exceeds the per-file parse timeout (e.g. a
 * pathological generated table that triggers catastrophic tree-sitter
 * backtracking), it is not inserted into the `files` table. Without persistent
 * memory of that timeout, every subsequent `codegraph sync` treats the
 * unchanged file as newly `added`, triggering a full-repo macro scan and
 * hanging for the full parse timeout again.
 *
 * We persist a lightweight proof in `project_metadata` under
 * `sync-timeout-skip:<filePath>` carrying the extraction version, file stat,
 * and content hash. Future syncs skip re-parsing only while the file is
 * unchanged and `EXTRACTION_VERSION` matches. Editing the file, upgrading the
 * extractor, passing `forceReindexPaths`, or setting
 * `CODEGRAPH_RETRY_PARSE_TIMEOUTS=1` automatically retries parsing.
 *
 * Transient / non-timeout failures (I/O errors, worker crashes, injected test
 * errors) are intentionally NOT recorded here so they continue to retry on
 * every sync as required by recovery guarantees.
 */

import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import type { QueryBuilder } from '../db/queries';
import { EXTRACTION_VERSION } from './extraction-version';
import { readSourceFileSync } from '../text-encoding';

function hashContent(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

export const TIMEOUT_SKIP_PREFIX = 'sync-timeout-skip:';

export interface TimeoutSkipRecord {
  version: string;
  size: number;
  mtimeMs: number;
  contentHash: string;
  message: string;
}

const PARSE_TIMEOUT_RE = /^Parse timed out after \d+ms\b/i;

export function isParseTimeoutMessage(message: string | undefined): boolean {
  return typeof message === 'string' && PARSE_TIMEOUT_RE.test(message.trim());
}

export function isTimeoutSkipEnabled(): boolean {
  return process.env.CODEGRAPH_RETRY_PARSE_TIMEOUTS !== '1';
}

export function parseTimeoutSkipRecord(raw: string | null): TimeoutSkipRecord | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<TimeoutSkipRecord>;
    if (
      typeof parsed.version !== 'string' ||
      typeof parsed.size !== 'number' ||
      typeof parsed.mtimeMs !== 'number' ||
      typeof parsed.contentHash !== 'string' ||
      typeof parsed.message !== 'string'
    ) {
      return null;
    }
    return parsed as TimeoutSkipRecord;
  } catch {
    return null;
  }
}

export function loadTimeoutSkipMap(queries: QueryBuilder): Map<string, TimeoutSkipRecord> {
  const map = new Map<string, TimeoutSkipRecord>();
  if (!isTimeoutSkipEnabled()) return map;
  const rows = queries.getMetadataByPrefix(TIMEOUT_SKIP_PREFIX);
  const currentVersion = String(EXTRACTION_VERSION);
  for (const { key, value } of rows) {
    const filePath = key.slice(TIMEOUT_SKIP_PREFIX.length);
    const rec = parseTimeoutSkipRecord(value);
    if (rec && rec.version === currentVersion && filePath.length > 0) {
      map.set(filePath, rec);
    }
  }
  return map;
}

export function recordTimeoutSkip(
  queries: QueryBuilder,
  filePath: string,
  stats: { size: number; mtimeMs: number },
  content: string,
  message: string,
): void {
  if (!isTimeoutSkipEnabled() || !isParseTimeoutMessage(message)) return;
  const record: TimeoutSkipRecord = {
    version: String(EXTRACTION_VERSION),
    size: stats.size,
    mtimeMs: Math.floor(stats.mtimeMs),
    contentHash: hashContent(content),
    message,
  };
  queries.setMetadata(TIMEOUT_SKIP_PREFIX + filePath, JSON.stringify(record));
}

export function recordTimeoutSkipFromDisk(
  queries: QueryBuilder,
  rootDir: string,
  filePath: string,
  message: string,
): void {
  if (!isTimeoutSkipEnabled() || !isParseTimeoutMessage(message)) return;
  const fullPath = path.join(rootDir, filePath);
  try {
    const stats = fs.statSync(fullPath);
    if (!stats.isFile()) return;
    const content = readSourceFileSync(fullPath);
    recordTimeoutSkip(queries, filePath, stats, content, message);
  } catch {
    // Unreadable or disappeared file — do not persist a skip record.
  }
}

export function clearTimeoutSkip(queries: QueryBuilder, filePath: string): void {
  queries.applyMetadataChanges({ [TIMEOUT_SKIP_PREFIX + filePath]: null });
}

/**
 * Returns true if `filePath` matches a persisted parse-timeout record for the
 * exact same file content and extraction version, meaning sync should skip
 * re-parsing it until the file changes or the extractor upgrades.
 */
export function matchesTimeoutSkip(
  rootDir: string,
  filePath: string,
  record: TimeoutSkipRecord,
  precomputedStat?: { size: number; mtimeMs: number },
): boolean {
  if (!isTimeoutSkipEnabled()) return false;
  if (record.version !== String(EXTRACTION_VERSION)) return false;

  const fullPath = path.join(rootDir, filePath);
  let size: number;
  let mtimeMs: number;
  if (precomputedStat) {
    size = precomputedStat.size;
    mtimeMs = Math.floor(precomputedStat.mtimeMs);
  } else {
    try {
      const st = fs.statSync(fullPath);
      if (!st.isFile()) return false;
      size = st.size;
      mtimeMs = Math.floor(st.mtimeMs);
    } catch {
      return false;
    }
  }

  if (size !== record.size) return false;
  if (mtimeMs === record.mtimeMs) return true;

  // mtime drifted (e.g. git checkout/touch) while size matches — confirm hash.
  try {
    const content = readSourceFileSync(fullPath);
    return hashContent(content) === record.contentHash;
  } catch {
    return false;
  }
}
