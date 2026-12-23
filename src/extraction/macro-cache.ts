/**
 * Persistent incremental macro-context cache (P2).
 *
 * On large C/C++ repositories (e.g. Chromium with ~145K C/C++ files / 1.35 GB),
 * CLI `codegraph sync` runs in a fresh process where in-memory `globalMacroNames`
 * is empty. Without a persistent cache, modifying even 1 C++ file forces a full
 * 145K-file macro scan (~21s).
 *
 * This module persists per-file `MacroContribution` entries (only for files
 * containing >= 1 `#define`) plus the merged `ParserMacroContext` as a compact
 * gzipped JSON file under `<codegraphDir>/.runtime/macro-context-v1.json.gz`.
 *
 * Correctness invariant:
 * - Every cached snapshot carries `dbMacroInputSig`, a SHA-256 digest of all
 *   tracked C/C++/ObjC `(path, contentHash)` pairs in the DB at save time.
 * - On an incremental non-scoped sync, we verify `dbMacroInputSig` against the
 *   pre-sync tracked DB rows. Only on an exact cryptographic match do we reuse
 *   the cache, scanning ONLY the changed/added C/C++ files and removing deleted
 *   ones. Any mismatch, corruption, or scoped sync transparently falls back to
 *   a full `buildMacroContext()`.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';
import { createHash } from 'crypto';
import { getCodeGraphDir } from '../directory';
import type { FileRecord } from '../types';
import { validatePathWithinRoot } from '../utils';
import { readSourceFile } from '../text-encoding';
import type { CppMacroDefinition } from './declaration-macros';
import { EXTRACTION_VERSION } from './extraction-version';
import {
  isMacroSource,
  MacroContextBuilder,
  scanMacroContribution,
  type MacroContribution,
  type ParserMacroContext,
} from './macro-scan';

export const MACRO_CACHE_VERSION = 1;
export const AUTO_MACRO_CACHE_MIN_FILES = 200;

interface PersistedMacroCache {
  version: number;
  extractionVersion: string;
  dbMacroInputSig: string;
  fileCount: number;
  perFile: Record<string, MacroContribution>;
  merged: {
    names: string[];
    bodyless: string[];
    definitions: CppMacroDefinition[];
  };
}

export interface LoadedMacroCache {
  perFile: Map<string, MacroContribution>;
  context: ParserMacroContext;
  fileCount: number;
  cacheLoadMs: number;
  deltaScanMs: number;
  deltaMergeMs: number;
  scannedFiles: number;
  contributionChanged: boolean;
}

export function isMacroCacheEnabled(cLikeFileCount: number): boolean {
  if (process.env.CODEGRAPH_NO_MACRO_CACHE === '1') return false;
  if (process.env.CODEGRAPH_RUST_MACRO_SCAN === 'verify') return false;
  const raw = process.env.CODEGRAPH_MACRO_CACHE?.trim().toLowerCase();
  if (raw === '0' || raw === 'false' || raw === 'off') return false;
  if (raw === '1' || raw === 'true' || raw === 'on') return true;
  return cLikeFileCount >= AUTO_MACRO_CACHE_MIN_FILES;
}

export function macroCacheFilePath(rootDir: string): string {
  return path.join(getCodeGraphDir(rootDir), '.runtime', 'macro-context-v1.json.gz');
}

export function computeDbMacroInputSignature(
  trackedFiles: ReadonlyArray<Pick<FileRecord, 'path' | 'contentHash'>>,
): string {
  const cLike: Array<{ path: string; contentHash: string }> = [];
  for (const f of trackedFiles) {
    if (isMacroSource(f.path)) {
      cLike.push({ path: f.path, contentHash: f.contentHash });
    }
  }
  cLike.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const hash = createHash('sha256');
  hash.update(String(EXTRACTION_VERSION)).update('\0');
  for (const f of cLike) {
    hash.update(f.path).update('\0').update(f.contentHash).update('\n');
  }
  return hash.digest('hex');
}

function isEmptyContribution(part: MacroContribution): boolean {
  return part.names.length === 0 && part.bodyless.length === 0 && part.definitions.length === 0;
}

function contributionsEqual(a: MacroContribution | undefined, b: MacroContribution | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (
    a.names.length !== b.names.length ||
    a.bodyless.length !== b.bodyless.length ||
    a.definitions.length !== b.definitions.length
  ) {
    return false;
  }
  for (let i = 0; i < a.names.length; i++) if (a.names[i] !== b.names[i]) return false;
  for (let i = 0; i < a.bodyless.length; i++) if (a.bodyless[i] !== b.bodyless[i]) return false;
  for (let i = 0; i < a.definitions.length; i++) {
    const da = a.definitions[i]!;
    const db = b.definitions[i]!;
    if (
      da.name !== db.name ||
      da.replacement !== db.replacement ||
      (da.variadicParameter ?? null) !== (db.variadicParameter ?? null)
    ) {
      return false;
    }
    if ((da.parameters === null) !== (db.parameters === null)) return false;
    if (da.parameters && db.parameters) {
      if (da.parameters.length !== db.parameters.length) return false;
      for (let j = 0; j < da.parameters.length; j++) {
        if (da.parameters[j] !== db.parameters[j]) return false;
      }
    }
  }
  return true;
}

export function saveMacroCache(
  rootDir: string,
  trackedFiles: ReadonlyArray<Pick<FileRecord, 'path' | 'contentHash'>>,
  perFile: ReadonlyMap<string, MacroContribution>,
  merged: ParserMacroContext,
): boolean {
  const cLikeCount = trackedFiles.reduce((acc, f) => acc + (isMacroSource(f.path) ? 1 : 0), 0);
  if (!isMacroCacheEnabled(cLikeCount)) return false;

  try {
    const cachePath = macroCacheFilePath(rootDir);
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    const perFileObj: Record<string, MacroContribution> = Object.create(null);
    for (const [filePath, part] of perFile) {
      if (!isEmptyContribution(part)) perFileObj[filePath] = part;
    }
    const payload: PersistedMacroCache = {
      version: MACRO_CACHE_VERSION,
      extractionVersion: String(EXTRACTION_VERSION),
      dbMacroInputSig: computeDbMacroInputSignature(trackedFiles),
      fileCount: cLikeCount,
      perFile: perFileObj,
      merged: {
        names: [...merged.names],
        bodyless: [...merged.bodyless],
        definitions: merged.definitions,
      },
    };
    const compressed = zlib.gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'), { level: 1 });
    const tmpPath = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, compressed);
    fs.renameSync(tmpPath, cachePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Attempt to load the persistent macro cache and apply incremental updates
 * for `changedFiles` and `removedFiles`. Returns `null` on any cache miss or
 * signature mismatch so callers fall back cleanly to full `buildMacroContext`.
 */
export async function tryLoadIncrementalMacroCache(
  rootDir: string,
  priorTrackedFiles: ReadonlyArray<Pick<FileRecord, 'path' | 'contentHash'>>,
  changedFiles: readonly string[],
  removedFiles: readonly string[],
): Promise<LoadedMacroCache | null> {
  const cLikeCount = priorTrackedFiles.reduce((acc, f) => acc + (isMacroSource(f.path) ? 1 : 0), 0);
  if (!isMacroCacheEnabled(cLikeCount)) return null;

  const cachePath = macroCacheFilePath(rootDir);
  if (!fs.existsSync(cachePath)) return null;

  const loadStarted = performance.now();
  let parsed: PersistedMacroCache;
  try {
    const compressed = fs.readFileSync(cachePath);
    const json = zlib.gunzipSync(compressed).toString('utf8');
    parsed = JSON.parse(json) as PersistedMacroCache;
  } catch {
    return null;
  }

  if (
    !parsed ||
    parsed.version !== MACRO_CACHE_VERSION ||
    parsed.extractionVersion !== String(EXTRACTION_VERSION) ||
    typeof parsed.dbMacroInputSig !== 'string' ||
    !parsed.perFile ||
    typeof parsed.perFile !== 'object' ||
    !parsed.merged ||
    !Array.isArray(parsed.merged.names) ||
    !Array.isArray(parsed.merged.bodyless) ||
    !Array.isArray(parsed.merged.definitions)
  ) {
    return null;
  }

  const expectedSig = computeDbMacroInputSignature(priorTrackedFiles);
  if (parsed.dbMacroInputSig !== expectedSig) return null;

  const perFile = new Map<string, MacroContribution>();
  for (const [fp, part] of Object.entries(parsed.perFile)) {
    perFile.set(fp, part);
  }
  const cacheLoadMs = performance.now() - loadStarted;

  const deltaScanStarted = performance.now();
  let contributionChanged = false;
  let scannedFiles = 0;

  for (const removed of removedFiles) {
    if (!isMacroSource(removed)) continue;
    if (perFile.delete(removed)) {
      contributionChanged = true;
    }
  }

  const changedMacroFiles = changedFiles.filter(isMacroSource);
  for (const filePath of changedMacroFiles) {
    const full = validatePathWithinRoot(rootDir, filePath);
    let source: string | null = null;
    if (full) {
      try {
        source = await readSourceFile(full);
      } catch {
        source = null;
      }
    }
    scannedFiles++;
    const previous = perFile.get(filePath);
    const next = source ? scanMacroContribution(source) : undefined;
    const normalizedNext = next && !isEmptyContribution(next) ? next : undefined;
    if (!contributionsEqual(previous, normalizedNext)) {
      contributionChanged = true;
      if (normalizedNext) perFile.set(filePath, normalizedNext);
      else perFile.delete(filePath);
    }
  }
  const deltaScanMs = performance.now() - deltaScanStarted;

  const deltaMergeStarted = performance.now();
  let context: ParserMacroContext;
  if (!contributionChanged) {
    context = {
      names: new Set(parsed.merged.names),
      bodyless: new Set(parsed.merged.bodyless),
      definitions: parsed.merged.definitions,
    };
  } else {
    const builder = new MacroContextBuilder();
    for (const part of perFile.values()) {
      builder.add(part);
    }
    context = builder.finish();
  }
  const deltaMergeMs = performance.now() - deltaMergeStarted;

  return {
    perFile,
    context,
    fileCount: cLikeCount,
    cacheLoadMs,
    deltaScanMs,
    deltaMergeMs,
    scannedFiles,
    contributionChanged,
  };
}

/**
 * Keep the persisted macro cache valid across pure-deletion syncs (`total === 0`
 * with `filesRemoved > 0`) so the next add/modify sync still gets a cache hit.
 */
export async function updateMacroCacheForRemovals(
  rootDir: string,
  priorTrackedFiles: ReadonlyArray<Pick<FileRecord, 'path' | 'contentHash'>>,
  postTrackedFiles: ReadonlyArray<Pick<FileRecord, 'path' | 'contentHash'>>,
  removedFiles: readonly string[],
): Promise<boolean> {
  if (!removedFiles.some(isMacroSource)) return false;
  const loaded = await tryLoadIncrementalMacroCache(rootDir, priorTrackedFiles, [], removedFiles);
  if (!loaded) return false;
  return saveMacroCache(rootDir, postTrackedFiles, loaded.perFile, loaded.context);
}
