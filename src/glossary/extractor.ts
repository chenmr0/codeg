/**
 * CodeGraph DB Exporter + Subsystem Scoper + Co-occurrence Context Sampler.
 *
 * Reads indexed symbols, files, and graph edges directly from CodeGraph's
 * SQLite database, partitions symbols into directory-based subsystem scopes,
 * runs two-stage tokenization (typos Stage-1 + corpus-trained Ronin Stage-2),
 * separates global/engineering stems from subsystem-specific domain stems,
 * and samples rich co-occurrence context (struct siblings, callers/callees,
 * signatures, docstrings, and nearby inline source comments) for each stem.
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { SqliteDatabase } from '../db/sqlite-adapter';
import { detectGeneratedFile, hasGeneratedHeader } from '../upstream-explore/extraction/generated-detection';
import {
  classifyStem,
  RoninSplitter,
  splitIdentifierStage1,
  tokenizeIdentifier,
} from './tokenizer';
import type {
  ExtractionSnapshot,
  SampleSymbolContext,
  ScopeSummary,
  StemCandidate,
} from './types';

export const GLOBAL_SCOPE_ID = '_global';

/**
 * Container directories under which immediate subdirectories represent
 * distinct subsystems/modules in typical multi-component C/C++/systems repos.
 */
const CONTAINER_DIRS = new Set<string>([
  'src', 'source', 'sources', 'lib', 'libs', 'library', 'libraries',
  'pkg', 'pkgs', 'packages', 'modules', 'components', 'services',
  'apps', 'crates', 'drivers', 'kernel', 'core', 'subsystems',
  'daemons', 'plugins', 'extensions', 'internal', 'include',
]);

/**
 * Standard non-business paths excluded from glossary extraction by default
 * (tests, vendored third-party libraries, build artifacts).
 */
const DEFAULT_EXCLUDED_SEGMENTS = new Set<string>([
  'test', 'tests', '__tests__', 'testdata', 'fixtures', 'mocks', 'mock',
  'unittest', 'unittests', 'mittest', 'mittests', 'gtest', 'gmock',
  'integration_test', 'integration_tests', 'e2e', 'ftest',
  'third-party', 'third_party', 'thirdparty', 'vendor', 'vendors',
  'subprojects', 'external', 'deps', 'node_modules', 'dist', 'build',
  'target', 'out', 'docs', 'doc', 'examples', 'example', 'samples',
  'bench', 'benchmarks', 'fuzz', 'vagrant', 'debian', 'docker', 'misc',
  'script', 'scripts', 'webui',
]);

const TEST_DIR_SEGMENT_RE = /(?:^|[-_])(?:unit|mit|int|func|perf|reg|smoke|e2e)tests?$/i;

/** Extra codegen header markers common in C/C++ repos (ASN.1, OpenAPI, Flex/Bison, SWIG) */
const EXTRA_GENERATED_HEADER_RE =
  /generated\s+by\s+asn1c|3gpp\s+ts\s+asn1|asn\.?1\s+(?:compiler|generated|auto-?generated)|::=\s*(?:SEQUENCE|CHOICE|ENUMERATED|SET\s+OF|OCTET\s+STRING)|openapi\s+generator|swagger\s+codegen|#ifndef\s+_OpenAPI_|typedef\s+struct\s+OpenAPI_|generated\s+by\s+(?:flex|bison|swig|yacc|protoc)|automatic\s+file\s*-\s*do\s+not\s+edit|this\s+file\s+is\s+(?:auto-?|automatically\s+)generated|do\s+not\s+(?:modify|edit)\s+this\s+file/i;

const HIGH_VALUE_KINDS = new Set<string>([
  'function', 'method', 'struct', 'class', 'union', 'enum', 'enum_member',
  'field', 'property', 'constant', 'variable', 'type_alias', 'interface',
  'namespace', 'module', 'trait', 'protocol', 'component',
]);

const KIND_SAMPLE_PRIORITY: Record<string, number> = {
  struct: 10,
  class: 10,
  enum: 9,
  type_alias: 8,
  interface: 8,
  function: 7,
  method: 7,
  constant: 6,
  enum_member: 5,
  field: 4,
  property: 4,
  variable: 2,
};

export interface ExtractOptions {
  projectRoot: string;
  scopes?: string[];
  excludePatterns?: string[];
  includeGenerated?: boolean;
  scopeDepth?: number;
  maxStemsPerScope?: number;
  maxGlobalStems?: number;
  minFreq?: number;
  minFileFreq?: number;
  samplesPerStem?: number;
  onProgress?: (msg: string) => void;
}

interface RawFileRow {
  path: string;
  language: string;
  generated?: number | null;
}

interface RawNodeRow {
  id: string;
  kind: string;
  name: string;
  qualified_name: string;
  file_path: string;
  start_line: number;
  end_line: number;
  docstring: string | null;
  signature: string | null;
  is_declaration: number;
}

interface StemBucket {
  stem: string;
  symbolCount: number;
  files: Set<string>;
  uppercaseCount: number;
  totalOccurrences: number;
  compoundSplitCount: number;
  formCounts: Map<string, number>;
  /** Bounded reservoir of best representative nodes for context sampling */
  reservoir: Array<{ row: RawNodeRow; score: number }>;
}

const MAX_RESERVOIR_PER_STEM = 24;

function normalizeRelPath(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/^\/+/, '');
}

/**
 * Determine whether a file path falls under default excluded test/vendor dirs
 * or user-provided exclude prefixes/globs.
 */
function isExcludedPath(relPath: string, extraExcludes: string[]): boolean {
  const parts = relPath.toLowerCase().split('/');
  for (const seg of parts.slice(0, -1)) {
    if (!seg) continue;
    if (seg.startsWith('.')) return true;
    if (DEFAULT_EXCLUDED_SEGMENTS.has(seg)) return true;
    if (TEST_DIR_SEGMENT_RE.test(seg)) return true;
  }
  const fileName = parts[parts.length - 1] ?? '';
  if (/(?:_test|_spec|\.test|\.spec)\.[a-z0-9]+$/i.test(fileName)) return true;

  for (const rawPat of extraExcludes) {
    const pat = rawPat.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase();
    if (!pat) continue;
    if (relPath.toLowerCase().startsWith(pat + '/') || relPath.toLowerCase().includes('/' + pat + '/')) {
      return true;
    }
  }
  return false;
}

const ADAPTIVE_SPLIT_MIN_PARENT_FILES = 180;
const ADAPTIVE_SPLIT_LARGE_PARENT_FILES = 1000;
const ADAPTIVE_SPLIT_MIN_CHILDREN = 3;
const ADAPTIVE_SPLIT_MAX_DEPTH = 4;
const ADAPTIVE_SPLIT_MAX_CHILDREN_PER_CONTAINER = 14;

/**
 * In large multi-million-line monorepos (e.g. OceanBase's `src/sql` with 3,500+
 * files) or imbalanced C/C++ library containers (e.g. srsRAN's `lib/src` where
 * 380 PHY files crowd out 11 RLC and 4 PDCP files, or `lib/include/srsran/...`
 * behind a single pass-through wrapper directory), a single depth-2 scope is too
 * coarse and lets one giant subtree starve smaller protocol subsystems.
 *
 * When `scopeDepth` is not explicitly pinned:
 *   1. Transparently unwraps single pass-through wrapper directories holding >= 85%
 *      of a container's files (e.g. `lib/include` -> `lib/include/srsran`).
 *   2. Splits balanced mega-scopes (>= 250 files, >= 3 substantial children covering >= 50%)
 *      and imbalanced medium containers (180..999 files where one dominant child holds
 *      >= 45% alongside >= 3 sibling subdirs of >= 4 files covering >= 75%).
 * Smaller focused scopes (e.g. Open5GS `src/amf`, `lib/nas` < 180 files) and pure
 * 2-way `hdr`/`src` twins (e.g. `srsue`) are untouched.
 */
function adaptivelySplitMegaScopes(
  activeFiles: Array<{ rawPath: string; normPath: string }>,
  fileScopeMap: Map<string, string>,
  scopeFileLists: Map<string, string[]>,
): number {
  let splitCount = 0;
  const promotedSplits = new Map<string, { effectivePrefix: string; children: Set<string> }>();

  const countImmediateChildren = (prefixScope: string, files: string[]): Map<string, number> => {
    const prefix = `${prefixScope}/`;
    const childCounts = new Map<string, number>();
    for (const norm of files) {
      if (!norm.startsWith(prefix)) continue;
      const rest = norm.slice(prefix.length);
      const slashIdx = rest.indexOf('/');
      if (slashIdx <= 0) continue;
      const childScope = `${prefixScope}/${rest.slice(0, slashIdx)}`;
      childCounts.set(childScope, (childCounts.get(childScope) ?? 0) + 1);
    }
    return childCounts;
  };

  for (let pass = 0; pass < ADAPTIVE_SPLIT_MAX_DEPTH - 1; pass++) {
    let splitThisPass = false;

    for (const [scopeId, files] of scopeFileLists) {
      if (scopeId === GLOBAL_SCOPE_ID) continue;
      if (promotedSplits.has(scopeId)) continue;
      const baseDepth = scopeId.split('/').length;
      // Depth-2 containers split at >= 180 files so imbalanced containers (`lib/src`, `lib/include`)
      // don't starve smaller protocol modules (`rlc`, `pdcp`, `mac`). Already-split depth >= 3
      // scopes (e.g. `lib/src/phy` at 380 files) only split again on true mega-subtrees (>= 800 files)
      // like OceanBase's `src/sql/engine`, avoiding over-fragmentation into tiny 4-file leaf dirs.
      const minParentFiles = baseDepth >= 3 ? 800 : ADAPTIVE_SPLIT_MIN_PARENT_FILES;
      if (files.length < minParentFiles) continue;

      let effectivePrefix = scopeId;
      let childCounts = countImmediateChildren(effectivePrefix, files);

      // Transparently unwrap single pass-through directory wrappers (e.g. `lib/include/srsran/...`)
      for (let hop = 0; hop < 2; hop++) {
        const entries = [...childCounts.entries()].sort((a, b) => b[1] - a[1]);
        if (entries.length === 1 && entries[0]![1] >= files.length * 0.85) {
          effectivePrefix = entries[0]![0];
          childCounts = countImmediateChildren(effectivePrefix, files);
        } else {
          break;
        }
      }

      const effectiveDepth = effectivePrefix.split('/').length;
      if (effectiveDepth >= ADAPTIVE_SPLIT_MAX_DEPTH) continue;

      const sortedChildren = [...childCounts.entries()].sort((a, b) => b[1] - a[1]);
      if (sortedChildren.length < ADAPTIVE_SPLIT_MIN_CHILDREN) continue;

      const isLargeMega = files.length >= ADAPTIVE_SPLIT_LARGE_PARENT_FILES;
      const balancedMinChild = isLargeMega ? 25 : 15;
      const balancedChildren = sortedChildren.filter(([, cnt]) => cnt >= balancedMinChild);
      const balancedCovered = balancedChildren.reduce((acc, [, cnt]) => acc + cnt, 0);

      let chosenChildren: Array<[string, number]> = [];
      if (
        files.length >= 250 &&
        balancedChildren.length >= ADAPTIVE_SPLIT_MIN_CHILDREN &&
        balancedCovered >= files.length * 0.5
      ) {
        chosenChildren = isLargeMega
          ? balancedChildren
          : sortedChildren.filter(([, cnt]) => cnt >= 4).slice(0, ADAPTIVE_SPLIT_MAX_CHILDREN_PER_CONTAINER);
      } else if (!isLargeMega) {
        // Imbalanced container check (e.g. `lib/src`: 380 PHY + 11 RLC + 7 MAC + 4 PDCP)
        const topChildShare = sortedChildren[0]![1] / files.length;
        const smallSiblings = sortedChildren.filter(([, cnt]) => cnt >= 4);
        const smallCovered = smallSiblings.reduce((acc, [, cnt]) => acc + cnt, 0);
        if (
          topChildShare >= 0.45 &&
          smallSiblings.length >= ADAPTIVE_SPLIT_MIN_CHILDREN &&
          smallCovered >= files.length * 0.75
        ) {
          chosenChildren = smallSiblings.slice(0, ADAPTIVE_SPLIT_MAX_CHILDREN_PER_CONTAINER);
        }
      }

      if (chosenChildren.length >= ADAPTIVE_SPLIT_MIN_CHILDREN) {
        promotedSplits.set(scopeId, {
          effectivePrefix,
          children: new Set(chosenChildren.map(([c]) => c)),
        });
        splitCount++;
        splitThisPass = true;
      }
    }

    if (!splitThisPass) break;

    scopeFileLists.clear();
    fileScopeMap.clear();
    for (const { rawPath, normPath } of activeFiles) {
      let scope = detectScopeForPath(normPath);
      for (let hop = 0; hop < ADAPTIVE_SPLIT_MAX_DEPTH; hop++) {
        const rule = promotedSplits.get(scope);
        if (!rule) break;
        const prefix = `${rule.effectivePrefix}/`;
        if (!normPath.startsWith(prefix)) break;
        const rest = normPath.slice(prefix.length);
        const slashIdx = rest.indexOf('/');
        if (slashIdx <= 0) break;
        const candidate = `${rule.effectivePrefix}/${rest.slice(0, slashIdx)}`;
        if (rule.children.has(candidate)) {
          scope = candidate;
        } else {
          break;
        }
      }
      fileScopeMap.set(rawPath, scope);
      fileScopeMap.set(normPath, scope);
      const list = scopeFileLists.get(scope);
      if (list) list.push(normPath);
      else scopeFileLists.set(scope, [normPath]);
    }
  }

  return splitCount;
}

/**
 * Derive the subsystem scope ID for a normalized relative file path.
 * E.g. `src/amf/gmm-sm.c` -> `src/amf`; `lib/pfcp/node.c` -> `lib/pfcp`;
 * `drivers/net/eth.c` -> `drivers/net`; `main.c` -> `_global`.
 */
export function detectScopeForPath(relPath: string, scopeDepth?: number): string {
  const norm = normalizeRelPath(relPath);
  const parts = norm.split('/').filter(Boolean);
  if (parts.length <= 1) return GLOBAL_SCOPE_ID;

  const dirParts = parts.slice(0, -1);
  if (scopeDepth !== undefined && scopeDepth >= 1) {
    return dirParts.slice(0, Math.min(scopeDepth, dirParts.length)).join('/');
  }

  const first = dirParts[0]!.toLowerCase();
  if (CONTAINER_DIRS.has(first) && dirParts.length >= 2) {
    return `${dirParts[0]}/${dirParts[1]}`;
  }
  return dirParts[0]!;
}

/**
 * Quickly read the first ~2560 bytes of a file to check for codegen banners
 * (reads past standard 20-line AGPL/Apache license headers).
 */
function hasCodegenHead(absPath: string, relPath: string): boolean {
  try {
    const fd = fs.openSync(absPath, 'r');
    try {
      const buf = Buffer.alloc(3584);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      const head = buf.subarray(0, n).toString('utf8');
      return detectGeneratedFile(relPath, head) || hasGeneratedHeader(head) || EXTRA_GENERATED_HEADER_RE.test(head);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

/**
 * Detect bulk codegen subdirectories (e.g., ASN.1 compiler output, OpenAPI
 * model generators, protobuf stubs) without hardcoding repo-specific names.
 *
 * Scans depth 2, 3, and 4 subdirectories (deepest first so e.g. `lib/sbi/openapi`
 * or `lib/include/srsran/asn1` is excluded without touching hand-written siblings).
 * Samples up to 5 evenly spaced files on disk; if >= 60% carry codegen banners,
 * excludes that generated subdirectory.
 */
function detectGeneratedSubtrees(
  projectRoot: string,
  files: RawFileRow[],
): Set<string> {
  const generatedDirs = new Set<string>();
  const dirBuckets = new Map<string, string[]>();

  const pushBucket = (key: string, norm: string) => {
    const b = dirBuckets.get(key);
    if (b) b.push(norm);
    else dirBuckets.set(key, [norm]);
  };

  for (const f of files) {
    const norm = normalizeRelPath(f.path);
    const parts = norm.split('/');
    if (parts.length < 3) continue;
    pushBucket(`${parts[0]}/${parts[1]}`, norm);
    if (parts.length >= 4) {
      pushBucket(`${parts[0]}/${parts[1]}/${parts[2]}`, norm);
    }
    if (parts.length >= 5) {
      pushBucket(`${parts[0]}/${parts[1]}/${parts[2]}/${parts[3]}`, norm);
    }
  }

  // Check deeper prefixes first so e.g. `lib/sbi/openapi` or `lib/include/srsran/asn1`
  // is filtered without dropping hand-written siblings!
  const sortedDirs = [...dirBuckets.entries()].sort((a, b) => {
    const depthDiff = b[0].split('/').length - a[0].split('/').length;
    if (depthDiff !== 0) return depthDiff;
    return b[1].length - a[1].length;
  });

  for (const [dir, list] of sortedDirs) {
    const depth = dir.split('/').length;
    const minFiles = depth >= 4 ? 12 : depth === 3 ? 20 : 50;
    if (list.length < minFiles) continue;
    // Exclude files already covered by a deeper generated dir before judging parent
    const remaining = list.filter(p => {
      for (const gd of generatedDirs) {
        if (p.startsWith(gd + '/')) return false;
      }
      return true;
    });
    if (remaining.length < minFiles) continue;

    // Pick 5 evenly spaced files in this directory
    const sampleCount = Math.min(5, remaining.length);
    let genHits = 0;
    for (let i = 0; i < sampleCount; i++) {
      const idx = Math.floor((i * remaining.length) / sampleCount);
      const rel = remaining[idx]!;
      const abs = path.join(projectRoot, rel);
      if (hasCodegenHead(abs, rel)) genHits++;
    }
    if (genHits >= Math.ceil(sampleCount * 0.6)) {
      generatedDirs.add(dir);
    }
  }

  return generatedDirs;
}

/**
 * Read nearby source lines around `startLine` to capture C/C++ inline comments
 * (e.g., `/* hash table (UPF-N4-SEID) *\/`), preceding comments, and nearby
 * descriptive log strings (`ogs_error("...")`).
 */
class SourceCommentReader {
  private readonly cache = new Map<string, string[] | null>();
  private readonly maxCachedFiles = 300;

  constructor(private readonly projectRoot: string) {}

  getNearbyComments(relPath: string, startLine: number, endLine: number): string[] {
    const lines = this.getLines(relPath);
    if (!lines || lines.length === 0) return [];

    const clues: string[] = [];
    const seen = new Set<string>();
    const addClue = (text: string) => {
      const cleaned = text.replace(/\s+/g, ' ').trim();
      if (cleaned.length < 3 || cleaned.length > 180) return;
      // Skip license / boilerplate / guard comments
      if (/copyright|spdx|license|gnu\s+affero|all\s+rights\s+reserved|warranty/i.test(cleaned)) return;
      if (seen.has(cleaned)) return;
      seen.add(cleaned);
      clues.push(cleaned);
    };

    // 1. Check up to 3 lines immediately preceding startLine for comments
    const idx0 = Math.max(0, startLine - 1);
    for (let i = Math.max(0, idx0 - 3); i < idx0; i++) {
      const line = lines[i] ?? '';
      const comment = extractCommentFromLine(line);
      if (comment) addClue(comment);
    }

    // 2. Check the declaration line itself for trailing inline comment
    const declLine = lines[idx0] ?? '';
    const inlineComment = extractCommentFromLine(declLine);
    if (inlineComment) addClue(inlineComment);

    // 3. For functions/structs, scan first ~12 lines inside body for brief comment or descriptive log string
    const scanEnd = Math.min(lines.length - 1, Math.min(Math.max(idx0, endLine - 1), idx0 + 12));
    for (let i = idx0 + 1; i <= scanEnd && clues.length < 3; i++) {
      const line = lines[i] ?? '';
      const c = extractCommentFromLine(line);
      if (c) addClue(c);
      else {
        // Capture informative C string literals in error/debug logs (e.g. "No PFCP FAR context")
        const strMatch = line.match(/"([A-Za-z][A-Za-z0-9 _\-/:()]{5,90})"/);
        if (strMatch?.[1] && !strMatch[1].includes('%s%s') && /[a-z]{3,}/.test(strMatch[1])) {
          addClue(`log: "${strMatch[1]}"`);
        }
      }
    }

    return clues.slice(0, 3);
  }

  private getLines(relPath: string): string[] | null {
    const cached = this.cache.get(relPath);
    if (cached !== undefined) return cached;
    if (this.cache.size >= this.maxCachedFiles) {
      const firstKey = this.cache.keys().next().value;
      if (firstKey !== undefined) this.cache.delete(firstKey);
    }
    try {
      const abs = path.join(this.projectRoot, relPath);
      const stat = fs.statSync(abs);
      if (!stat.isFile() || stat.size > 2 * 1024 * 1024) {
        this.cache.set(relPath, null);
        return null;
      }
      const content = fs.readFileSync(abs, 'utf8');
      const lines = content.split(/\r?\n/);
      this.cache.set(relPath, lines);
      return lines;
    } catch {
      this.cache.set(relPath, null);
      return null;
    }
  }
}

function extractCommentFromLine(line: string): string | null {
  const blockMatch = line.match(/\/\*\*?\s*(.*?)\s*\*\//);
  if (blockMatch?.[1]) {
    const txt = blockMatch[1].replace(/^\*+\s*/, '').trim();
    if (txt.length >= 3) return txt;
  }
  const slashMatch = line.match(/\/\/\/?\s*(.+)$/);
  if (slashMatch?.[1]) {
    const txt = slashMatch[1].trim();
    if (txt.length >= 3) return txt;
  }
  return null;
}

/**
 * Score how informative a symbol is as an LLM context example for a stem.
 */
function scoreSampleSymbol(row: RawNodeRow): number {
  let score = KIND_SAMPLE_PRIORITY[row.kind] ?? 3;
  // Prefer definitions over forward declarations
  if (!row.is_declaration) score += 4;
  // Prefer symbols with docstring or rich signature
  if (row.docstring && row.docstring.trim().length >= 6) score += 5;
  if (row.signature && row.signature.trim().length >= 10) score += 2;
  // Prefer header files slightly for struct/enum/macro definitions
  if (/\.(h|hpp|hh|hxx)$/i.test(row.file_path) && (row.kind === 'struct' || row.kind === 'enum' || row.kind === 'constant' || row.kind === 'type_alias')) {
    score += 2;
  }
  // Prefer medium-length descriptive symbol names (not too cryptic, not absurdly long)
  if (row.name.length >= 8 && row.name.length <= 45) score += 2;
  return score;
}

function insertIntoReservoir(
  reservoir: Array<{ row: RawNodeRow; score: number }>,
  row: RawNodeRow,
  score: number,
): void {
  if (reservoir.length < MAX_RESERVOIR_PER_STEM) {
    reservoir.push({ row, score });
    return;
  }
  // Find minimum-score entry
  let minIdx = 0;
  for (let i = 1; i < reservoir.length; i++) {
    if (reservoir[i]!.score < reservoir[minIdx]!.score) minIdx = i;
  }
  if (score > reservoir[minIdx]!.score) {
    reservoir[minIdx] = { row, score };
  }
}

/**
 * Select top-K diverse symbols from the reservoir (diversifying across kinds and files).
 */
function pickDiverseSamples(
  reservoir: Array<{ row: RawNodeRow; score: number }>,
  k: number,
): RawNodeRow[] {
  const sorted = [...reservoir].sort((a, b) =>
    b.score - a.score || a.row.file_path.localeCompare(b.row.file_path) || a.row.name.localeCompare(b.row.name),
  );
  const picked: RawNodeRow[] = [];
  const usedNames = new Set<string>();
  const kindCounts = new Map<string, number>();
  const fileCounts = new Map<string, number>();

  // Pass 1: maximize kind & file diversity
  for (const item of sorted) {
    if (picked.length >= k) break;
    const nameKey = item.row.name.toLowerCase();
    if (usedNames.has(nameKey)) continue;
    const kc = kindCounts.get(item.row.kind) ?? 0;
    const fc = fileCounts.get(item.row.file_path) ?? 0;
    if (kc >= 2 && picked.length < k - 1) continue;
    if (fc >= 2 && picked.length < k - 1) continue;
    usedNames.add(nameKey);
    kindCounts.set(item.row.kind, kc + 1);
    fileCounts.set(item.row.file_path, fc + 1);
    picked.push(item.row);
  }

  // Pass 2: backfill if diversity cap left empty slots
  if (picked.length < k) {
    for (const item of sorted) {
      if (picked.length >= k) break;
      const nameKey = item.row.name.toLowerCase();
      if (usedNames.has(nameKey)) continue;
      usedNames.add(nameKey);
      picked.push(item.row);
    }
  }

  return picked;
}

/**
 * Enrich sampled symbols with CodeGraph structural co-occurrence context:
 * parent struct/enum, sibling fields/members, callers/callees, and nearby source comments.
 */
function enrichSamples(
  db: SqliteDatabase,
  rows: RawNodeRow[],
  commentReader: SourceCommentReader,
): SampleSymbolContext[] {
  const parentStmt = db.prepare(
    `SELECT n.id, n.name, n.kind, n.start_line, n.end_line
     FROM edges e JOIN nodes n ON n.id = e.source
     WHERE e.target = ? AND e.kind = 'contains' AND n.kind != 'file'
     LIMIT 1`,
  );
  // Lossless fallback when C/C++ leaf `contains` edges are pruned (`idx_nodes_file_path`)
  const parentFallbackStmt = db.prepare(
    `SELECT id, name, kind, start_line, end_line
     FROM nodes
     WHERE file_path = ? AND id != ?
       AND kind IN ('class', 'struct', 'enum', 'union', 'interface', 'namespace')
       AND start_line <= ? AND end_line >= ?
     ORDER BY (end_line - start_line) ASC, start_line DESC
     LIMIT 1`,
  );
  const siblingsStmt = db.prepare(
    `SELECT n.name
     FROM edges e JOIN nodes n ON n.id = e.target
     WHERE e.source = ? AND e.kind = 'contains' AND n.id != ?
     ORDER BY n.start_line ASC
     LIMIT 6`,
  );
  const siblingsFallbackStmt = db.prepare(
    `SELECT name
     FROM nodes
     WHERE file_path = ? AND id != ? AND id != ?
       AND start_line >= ? AND end_line <= ?
       AND kind IN ('field', 'enum_member', 'method', 'property', 'constant', 'type_alias')
     ORDER BY start_line ASC
     LIMIT 6`,
  );
  const childrenStmt = db.prepare(
    `SELECT n.name
     FROM edges e JOIN nodes n ON n.id = e.target
     WHERE e.source = ? AND e.kind = 'contains'
     ORDER BY n.start_line ASC
     LIMIT 6`,
  );
  const childrenFallbackStmt = db.prepare(
    `SELECT name
     FROM nodes
     WHERE file_path = ? AND id != ?
       AND start_line >= ? AND end_line <= ?
       AND kind IN ('field', 'enum_member', 'method', 'property', 'constant', 'type_alias')
     ORDER BY start_line ASC
     LIMIT 6`,
  );
  const neighborOutStmt = db.prepare(
    `SELECT DISTINCT n.name
     FROM edges e JOIN nodes n ON n.id = e.target
     WHERE e.source = ? AND e.kind IN ('calls', 'references') AND n.kind != 'file'
     LIMIT 5`,
  );
  const neighborInStmt = db.prepare(
    `SELECT DISTINCT n.name
     FROM edges e JOIN nodes n ON n.id = e.source
     WHERE e.target = ? AND e.kind IN ('calls', 'references') AND n.kind != 'file'
     LIMIT 4`,
  );

  return rows.map((row) => {
    let parentName: string | undefined;
    let siblings: string[] | undefined;
    let neighbors: string[] | undefined;

    try {
      if (row.kind === 'struct' || row.kind === 'class' || row.kind === 'enum' || row.kind === 'union') {
        let kids = (childrenStmt.all(row.id) as Array<{ name: string }>).map(k => k.name).filter(Boolean);
        if (kids.length === 0 && row.end_line > row.start_line) {
          kids = (
            childrenFallbackStmt.all(row.file_path, row.id, row.start_line, row.end_line) as Array<{ name: string }>
          ).map(k => k.name).filter(Boolean);
        }
        if (kids.length > 0) siblings = kids;
      } else {
        let parent = parentStmt.get(row.id) as
          | { id: string; name: string; kind: string; start_line: number; end_line: number }
          | undefined;
        if (!parent && row.start_line > 0) {
          parent = parentFallbackStmt.get(row.file_path, row.id, row.start_line, row.end_line || row.start_line) as
            | { id: string; name: string; kind: string; start_line: number; end_line: number }
            | undefined;
        }
        if (parent?.name) {
          parentName = parent.name;
          let sibs = (siblingsStmt.all(parent.id, row.id) as Array<{ name: string }>).map(s => s.name).filter(Boolean);
          if (sibs.length === 0 && parent.end_line > parent.start_line) {
            sibs = (
              siblingsFallbackStmt.all(row.file_path, parent.id, row.id, parent.start_line, parent.end_line) as Array<{ name: string }>
            ).map(s => s.name).filter(Boolean);
          }
          if (sibs.length > 0) siblings = sibs;
        }
      }

      const outs = (neighborOutStmt.all(row.id) as Array<{ name: string }>).map(n => n.name);
      const ins = (neighborInStmt.all(row.id) as Array<{ name: string }>).map(n => n.name);
      const merged = [...new Set([...ins, ...outs])].filter(n => n && n !== row.name).slice(0, 6);
      if (merged.length > 0) neighbors = merged;
    } catch {
      // Non-fatal: still keep core symbol info if graph query fails
    }

    const nearbyComments = commentReader.getNearbyComments(row.file_path, row.start_line, row.end_line);

    return {
      nodeId: row.id,
      name: row.name,
      qualifiedName: row.qualified_name,
      kind: row.kind,
      filePath: normalizeRelPath(row.file_path),
      startLine: row.start_line,
      signature: row.signature?.trim() || undefined,
      docstring: row.docstring?.trim() || undefined,
      nearbyComments: nearbyComments.length > 0 ? nearbyComments : undefined,
      parentName,
      siblings,
      neighbors,
    };
  });
}

function computeContextHash(scope: string, stem: string, samples: SampleSymbolContext[]): string {
  const payload = JSON.stringify({
    scope,
    stem,
    samples: samples.map(s => ({
      n: s.name,
      k: s.kind,
      f: s.filePath,
      sig: s.signature ?? '',
      doc: s.docstring ?? '',
      c: s.nearbyComments ?? [],
      p: s.parentName ?? '',
      sib: s.siblings ?? [],
    })),
  });
  return crypto.createHash('sha256').update(payload).digest('hex').slice(0, 16);
}

function formatScopeTitle(scopeId: string, repoName: string): string {
  if (scopeId === GLOBAL_SCOPE_ID) return `${repoName} Global & Shared Terminology`;
  return scopeId;
}

/**
 * Extract subsystem-scoped stem candidates and CodeGraph co-occurrence contexts
 * from an indexed CodeGraph SQLite database.
 */
export function extractGlossaryCandidates(
  db: SqliteDatabase,
  options: ExtractOptions,
): ExtractionSnapshot {
  const {
    projectRoot,
    scopes: requestedScopes,
    excludePatterns = [],
    includeGenerated = false,
    scopeDepth,
    maxStemsPerScope = 80,
    maxGlobalStems = 120,
    minFreq = 3,
    minFileFreq = 1,
    samplesPerStem = 6,
    onProgress,
  } = options;

  const repoName = path.basename(path.resolve(projectRoot));
  const requestedSet = requestedScopes && requestedScopes.length > 0
    ? new Set(requestedScopes.map(s => s.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')))
    : null;

  // Check if `files.generated` column exists
  let hasGeneratedCol = false;
  try {
    const cols = db.prepare('PRAGMA table_info(files)').all() as Array<{ name: string }>;
    hasGeneratedCol = cols.some(c => c.name === 'generated');
  } catch {
    hasGeneratedCol = false;
  }

  const allFiles = (hasGeneratedCol
    ? db.prepare('SELECT path, language, generated FROM files').all()
    : db.prepare('SELECT path, language FROM files').all()
  ) as RawFileRow[];

  onProgress?.(`Loaded ${allFiles.length} indexed files from CodeGraph DB`);

  // Detect generated codegen subtrees (ASN.1, OpenAPI models, etc.) unless --include-generated
  const generatedSubtrees = includeGenerated
    ? new Set<string>()
    : detectGeneratedSubtrees(projectRoot, allFiles);

  if (generatedSubtrees.size > 0) {
    onProgress?.(`Auto-excluded ${generatedSubtrees.size} generated codegen subtrees: ${[...generatedSubtrees].join(', ')}`);
  }

  // Filter active files and assign each to a subsystem scope
  const fileScopeMap = new Map<string, string>();
  const scopeFileLists = new Map<string, string[]>();
  const activeFileEntries: Array<{ rawPath: string; normPath: string }> = [];

  for (const f of allFiles) {
    const norm = normalizeRelPath(f.path);
    if (!includeGenerated) {
      if (f.generated === 1) continue;
      if (isExcludedPath(norm, excludePatterns)) continue;
      let underGen = false;
      for (const gd of generatedSubtrees) {
        if (norm.startsWith(gd + '/')) { underGen = true; break; }
      }
      if (underGen) continue;
    } else if (excludePatterns.length > 0 && isExcludedPath(norm, excludePatterns)) {
      continue;
    }

    const scope = detectScopeForPath(norm, scopeDepth);
    activeFileEntries.push({ rawPath: f.path, normPath: norm });
    fileScopeMap.set(f.path, scope);
    fileScopeMap.set(norm, scope);

    const list = scopeFileLists.get(scope);
    if (list) list.push(norm);
    else scopeFileLists.set(scope, [norm]);
  }

  if (scopeDepth === undefined) {
    const splits = adaptivelySplitMegaScopes(activeFileEntries, fileScopeMap, scopeFileLists);
    if (splits > 0) {
      onProgress?.(`Adaptively split ${splits} large mega-scopes into ${scopeFileLists.size} bounded subsystem scopes`);
    }
  }

  // Read only high-value symbol kinds directly from SQLite to keep memory low on million-node repos
  const kindListSql = [...HIGH_VALUE_KINDS].map(k => `'${k}'`).join(', ');
  const allNodes = db.prepare(
    `SELECT id, kind, name, qualified_name, file_path, start_line, end_line, docstring, signature, is_declaration
     FROM nodes
     WHERE kind IN (${kindListSql})`,
  ).all() as RawNodeRow[];

  const activeNodes: Array<{ row: RawNodeRow; scope: string; normPath: string }> = [];
  const scopeSymbolCounts = new Map<string, number>();

  for (const row of allNodes) {
    const normPath = normalizeRelPath(row.file_path);
    const scope = fileScopeMap.get(row.file_path) ?? fileScopeMap.get(normPath);
    if (!scope) continue;
    activeNodes.push({ row, scope, normPath });
    scopeSymbolCounts.set(scope, (scopeSymbolCounts.get(scope) ?? 0) + 1);
  }

  const activeFileCount = [...scopeFileLists.values()].reduce((acc, l) => acc + l.length, 0);
  onProgress?.(`Retained ${activeNodes.length} symbols across ${scopeFileLists.size} scopes (${activeFileCount} active files)`);

  // ---------------------------------------------------------------------------
  // Pass 1: Stage-1 tokenization to build repository-specific frequency table
  // ---------------------------------------------------------------------------
  const repoStage1Freq = new Map<string, number>();
  for (const { row } of activeNodes) {
    const tokens = splitIdentifierStage1(row.name);
    const uniqueInSym = new Set<string>();
    for (const t of tokens) {
      if (uniqueInSym.has(t.stem)) continue;
      uniqueInSym.add(t.stem);
      repoStage1Freq.set(t.stem, (repoStage1Freq.get(t.stem) ?? 0) + 1);
    }
  }

  const ronin = new RoninSplitter(repoStage1Freq, {
    minPartLen: 2,
    minCompoundLen: 6,
    minPartRepoFreq: Math.max(3, Math.min(10, Math.floor(activeNodes.length / 4000) + 3)),
  });

  // ---------------------------------------------------------------------------
  // Pass 2: Full two-stage tokenization + per-scope aggregation
  // ---------------------------------------------------------------------------
  const perScopeBuckets = new Map<string, Map<string, StemBucket>>();
  const globalBuckets = new Map<string, StemBucket>();
  let roninSplitCount = 0;

  const updateBucket = (
    map: Map<string, StemBucket>,
    stem: string,
    normPath: string,
    row: RawNodeRow,
    sampleScore: number,
    wasUpper: boolean,
    rawForm: string,
    fromCompound: boolean,
  ) => {
    let b = map.get(stem);
    if (!b) {
      b = {
        stem,
        symbolCount: 0,
        files: new Set<string>(),
        uppercaseCount: 0,
        totalOccurrences: 0,
        compoundSplitCount: 0,
        formCounts: new Map<string, number>(),
        reservoir: [],
      };
      map.set(stem, b);
    }
    b.symbolCount++;
    b.files.add(normPath);
    b.totalOccurrences++;
    if (wasUpper) b.uppercaseCount++;
    if (fromCompound) b.compoundSplitCount++;
    b.formCounts.set(rawForm, (b.formCounts.get(rawForm) ?? 0) + 1);
    insertIntoReservoir(b.reservoir, row, sampleScore);
  };

  for (const { row, scope, normPath } of activeNodes) {
    const tokens = tokenizeIdentifier(row.name, ronin);
    if (tokens.length === 0) continue;

    let scopeMap = perScopeBuckets.get(scope);
    if (!scopeMap) {
      scopeMap = new Map<string, StemBucket>();
      perScopeBuckets.set(scope, scopeMap);
    }

    const sampleScore = scoreSampleSymbol(row);
    const seenInSym = new Set<string>();
    for (const tok of tokens) {
      if (tok.fromCompoundSplit) roninSplitCount++;
      if (seenInSym.has(tok.stem)) continue;
      seenInSym.add(tok.stem);
      updateBucket(scopeMap, tok.stem, normPath, row, sampleScore, tok.wasUppercase, tok.raw, tok.fromCompoundSplit);
      updateBucket(globalBuckets, tok.stem, normPath, row, sampleScore, tok.wasUppercase, tok.raw, tok.fromCompoundSplit);
    }
  }

  // Merge regular plural abbreviation buckets into their singular roots (e.g. `harqs` -> `harq`,
  // `erabs` -> `erab`, `cces` -> `cce`, `sdus` -> `sdu`, `pdus` -> `pdu`) so plural forms never
  // burn a second slot (even when a small scope only saw the plural form while `_global` has singular).
  const mergePluralStemBuckets = (
    buckets: Map<string, StemBucket>,
    knownSingulars?: ReadonlyMap<string, StemBucket>,
  ): number => {
    let merged = 0;
    const keys = [...buckets.keys()];
    for (const stem of keys) {
      if (stem.length < 4 || !stem.endsWith('s')) continue;
      if (/(?:ss|us|is|os)$/.test(stem)) continue;
      const singular = stem.slice(0, -1);
      if (singular.length < 3) continue;
      const pb = buckets.get(stem);
      if (!pb) continue;
      let sb = buckets.get(singular);
      const globalSingular = knownSingulars?.get(singular);
      const singularSupport = Math.max(sb?.symbolCount ?? 0, globalSingular?.symbolCount ?? 0);
      if (singularSupport < 2) continue;

      const hasLowerOrMixedPlural = [...pb.formCounts.keys()].some(
        f => f.endsWith('s') && f !== f.toUpperCase(),
      );
      // Guard against merging distinct ALL-CAPS acronyms (e.g. `DTLS` vs `DTL`) unless singular is well-established
      if (!hasLowerOrMixedPlural && singularSupport < pb.symbolCount * 0.4) continue;

      if (!sb) {
        sb = {
          stem: singular,
          symbolCount: 0,
          files: new Set<string>(),
          uppercaseCount: 0,
          totalOccurrences: 0,
          compoundSplitCount: 0,
          formCounts: new Map<string, number>(),
          reservoir: [],
        };
        buckets.set(singular, sb);
      }

      sb.symbolCount += pb.symbolCount;
      for (const f of pb.files) sb.files.add(f);
      sb.totalOccurrences += pb.totalOccurrences;
      sb.uppercaseCount += pb.uppercaseCount;
      sb.compoundSplitCount += pb.compoundSplitCount;
      for (const [form, cnt] of pb.formCounts) {
        sb.formCounts.set(form, (sb.formCounts.get(form) ?? 0) + cnt);
      }
      for (const item of pb.reservoir) {
        insertIntoReservoir(sb.reservoir, item.row, item.score);
      }
      buckets.delete(stem);
      merged++;
    }
    return merged;
  };

  const globalPluralsMerged = mergePluralStemBuckets(globalBuckets);
  for (const sMap of perScopeBuckets.values()) {
    mergePluralStemBuckets(sMap, globalBuckets);
  }

  onProgress?.(
    `Two-stage tokenization found ${globalBuckets.size} unique stems (${roninSplitCount} Ronin splits, ${globalPluralsMerged} plural roots merged)`,
  );

  // Compute cross-scope distribution for each stem
  const stemScopeCount = new Map<string, number>();
  const stemStrongScopeCount = new Map<string, number>();
  const activeScopeIds = [...perScopeBuckets.keys()].filter(s => s !== GLOBAL_SCOPE_ID);
  for (const scopeId of activeScopeIds) {
    const sMap = perScopeBuckets.get(scopeId)!;
    for (const [stem, bucket] of sMap) {
      if (bucket.symbolCount >= minFreq) {
        stemScopeCount.set(stem, (stemScopeCount.get(stem) ?? 0) + 1);
      }
      if (bucket.symbolCount >= 8 && bucket.files.size >= 2) {
        stemStrongScopeCount.set(stem, (stemStrongScopeCount.get(stem) ?? 0) + 1);
      }
    }
  }

  const totalNonGlobalScopes = Math.max(1, activeScopeIds.length);
  const commentReader = new SourceCommentReader(projectRoot);

  // Build candidate list for a single bucket map
  const buildCandidates = (
    scopeId: string,
    buckets: Map<string, StemBucket>,
    limit: number,
    isGlobalScope: boolean,
  ): StemCandidate[] => {
    const scored: Array<{
      bucket: StemBucket;
      category: 'domain' | 'engineering';
      scopeCount: number;
      uppercaseRatio: number;
      compoundSplitRatio: number;
      specificity: number;
      priorityScore: number;
    }> = [];

    for (const [stem, bucket] of buckets) {
      if (bucket.symbolCount < minFreq) continue;
      if (bucket.files.size < minFileFreq) continue;

      const globalBucket = globalBuckets.get(stem);
      const totalRepoFreq = globalBucket?.symbolCount ?? bucket.symbolCount;
      const scopeCount = stemScopeCount.get(stem) ?? 1;
      const uppercaseRatio = bucket.totalOccurrences > 0 ? bucket.uppercaseCount / bucket.totalOccurrences : 0;
      const globalUppercaseRatio = globalBucket && globalBucket.totalOccurrences > 0
        ? globalBucket.uppercaseCount / globalBucket.totalOccurrences
        : uppercaseRatio;
      const compoundSplitRatio = bucket.totalOccurrences > 0 ? bucket.compoundSplitCount / bucket.totalOccurrences : 0;
      const specificity = totalRepoFreq > 0 ? bucket.symbolCount / totalRepoFreq : 1;

      const cat = classifyStem(stem, {
        uppercaseRatio: Math.max(uppercaseRatio, globalUppercaseRatio),
        specificity,
      });
      if (cat === 'standard') continue;

      if (isGlobalScope) {
        // Global glossary collects:
        //   (a) generic engineering stems used across the repo
        //   (b) ubiquitous domain stems appearing in >= 25% of scopes, OR core sibling-shared
        //       domain stems strongly used (>= 8 symbols in >= 2 files) in >= 2 scopes so one
        //       smaller sibling (e.g. `srsgnb`) never monopolizes shared terms (`sched`, `harq`).
        const ubiquitousThreshold = totalNonGlobalScopes <= 3 ? 2 : Math.max(3, Math.ceil(totalNonGlobalScopes * 0.25));
        const strongScopes = stemStrongScopeCount.get(stem) ?? 0;
        const isSiblingSharedCore = strongScopes >= 2 && totalNonGlobalScopes <= 20;
        const isUbiquitousDomain =
          cat === 'domain' &&
          (scopeCount >= ubiquitousThreshold || isSiblingSharedCore || totalNonGlobalScopes === 1);
        if (cat !== 'engineering' && !isUbiquitousDomain) continue;

        // Prioritize ubiquitous domain stems over pure engineering boilerplate
        const catBoost = cat === 'domain' ? 1.6 : 0.85;
        const priorityScore =
          Math.log2(bucket.symbolCount + 1) *
          Math.log2(bucket.files.size + 1) *
          Math.log2(scopeCount + 1) *
          catBoost;

        scored.push({
          bucket,
          category: cat,
          scopeCount,
          uppercaseRatio,
          compoundSplitRatio,
          specificity,
          priorityScore,
        });
      } else {
        // Subsystem scope glossary focuses on DOMAIN stems (engineering suffixes live in _global).
        if (cat !== 'domain') continue;

        // IDF-like specificity boost so subsystem-unique terms (FAR/PDR/SEID in UPF,
        // GUAMI/GMM/NGAP in AMF, KAUSF/KSEAF in AUSF) rise to the top while softening the
        // specificity cliff for core stems shared across 2-3 sibling modules (`sched`, `harq`).
        const idf = Math.log2((totalNonGlobalScopes + 1) / (scopeCount + 0.5)) + 0.5;
        const scopeDominance = 0.65 + specificity * 1.15;
        const acronymBonus = uppercaseRatio >= 0.4 ? 1.25 : 1.0;

        // Skip stems that are purely ubiquitous repo-wide prefixes (like `ogs`) unless
        // this scope holds a significant share (>= 12%) or it's very frequent here.
        if (scopeCount >= Math.max(6, Math.ceil(totalNonGlobalScopes * 0.5)) && specificity < 0.12) {
          continue;
        }

        const priorityScore =
          Math.log2(bucket.symbolCount + 1) *
          Math.log2(bucket.files.size + 1) *
          idf *
          scopeDominance *
          acronymBonus;

        scored.push({
          bucket,
          category: 'domain',
          scopeCount,
          uppercaseRatio,
          compoundSplitRatio,
          specificity,
          priorityScore,
        });
      }
    }

    scored.sort((a, b) =>
      b.priorityScore - a.priorityScore ||
      b.bucket.symbolCount - a.bucket.symbolCount ||
      a.bucket.stem.localeCompare(b.bucket.stem),
    );

    const selected = scored.slice(0, limit);
    return selected.map((item) => {
      const topRows = pickDiverseSamples(item.bucket.reservoir, samplesPerStem);
      const samples = enrichSamples(db, topRows, commentReader);
      const exampleForms = [...item.bucket.formCounts.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 3)
        .map(([f]) => f);

      return {
        stem: item.bucket.stem,
        scope: scopeId,
        category: item.category,
        symbolFreq: item.bucket.symbolCount,
        fileFreq: item.bucket.files.size,
        scopeCount: item.scopeCount,
        uppercaseRatio: Number(item.uppercaseRatio.toFixed(3)),
        compoundSplitRatio: Number(item.compoundSplitRatio.toFixed(3)),
        specificity: Number(item.specificity.toFixed(3)),
        priorityScore: Number(item.priorityScore.toFixed(3)),
        exampleForms,
        samples,
        contextHash: computeContextHash(scopeId, item.bucket.stem, samples),
      };
    });
  };

  // Assemble ScopeSummary list
  const scopes: ScopeSummary[] = [];

  // 1. Global scope (included unless user explicitly excluded `_global` when passing `--scopes`)
  if (!requestedSet || requestedSet.has(GLOBAL_SCOPE_ID)) {
    const globalCandidates = buildCandidates(GLOBAL_SCOPE_ID, globalBuckets, maxGlobalStems, true);
    scopes.push({
      id: GLOBAL_SCOPE_ID,
      name: formatScopeTitle(GLOBAL_SCOPE_ID, repoName),
      paths: ['**/*'],
      fileCount: [...scopeFileLists.values()].reduce((acc, l) => acc + l.length, 0),
      symbolCount: activeNodes.length,
      sampleFiles: [...scopeFileLists.keys()].filter(k => k !== GLOBAL_SCOPE_ID).sort().slice(0, 12),
      candidates: globalCandidates,
    });
  }

  // 2. Subsystem scopes sorted by symbol count descending
  const sortedScopeIds = [...activeScopeIds].sort((a, b) =>
    (scopeSymbolCounts.get(b) ?? 0) - (scopeSymbolCounts.get(a) ?? 0) || a.localeCompare(b),
  );

  for (const scopeId of sortedScopeIds) {
    if (requestedSet && !requestedSet.has(scopeId)) continue;
    const filesInScope = scopeFileLists.get(scopeId) ?? [];
    const symCount = scopeSymbolCounts.get(scopeId) ?? 0;
    if (filesInScope.length < 1 || symCount < minFreq) continue;

    const buckets = perScopeBuckets.get(scopeId)!;
    const candidates = buildCandidates(scopeId, buckets, maxStemsPerScope, false);
    if (candidates.length === 0) continue;

    scopes.push({
      id: scopeId,
      name: formatScopeTitle(scopeId, repoName),
      paths: [`${scopeId}/**`],
      fileCount: filesInScope.length,
      symbolCount: symCount,
      sampleFiles: [...filesInScope].sort().slice(0, 10),
      candidates,
    });
  }

  return {
    projectRoot,
    repoName,
    totalFiles: allFiles.length,
    nonGeneratedFiles: [...scopeFileLists.values()].reduce((acc, l) => acc + l.length, 0),
    totalSymbols: activeNodes.length,
    totalUniqueStems: globalBuckets.size,
    roninSplitCount,
    scopes,
  };
}
