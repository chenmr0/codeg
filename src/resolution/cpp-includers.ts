/**
 * Transitive C/C++ `#include` reverse closure (`cppIncluders`) and same-stem
 * companion header discovery (#2684).
 *
 * Reads the `import` nodes extraction records for `#include` directives and
 * resolves each through the same import lookup used for include edges. Walks
 * backwards from the included file so rarely-queried files (e.g. test files)
 * cost a single map lookup.
 */
import type { Language, Node } from '../types';
import type { ResolutionContext } from './types';
import { LRUCache } from './lru-cache';

interface Include {
  id: string;
  spec: string;
  file: string;
  language: Language;
  line: number;
  column: number;
}

const TARGET_CACHE_CAP = 32_768;
const INCLUDER_CACHE_CAP = 8_192;
const SAME_STEM_CACHE_CAP = 8_192;
/** Sentinel in `specTargets` for ambiguous specs (multiple matching paths) so we skip rescanning `byName`. */
const AMBIGUOUS_SPEC = '\0ambiguous';

interface Memo {
  indexedFiles: Set<string> | null;
  filesByName: Map<string, string[]> | null;
  filesByLowerName: Map<string, string[]> | null;
  /** `${language}\0${normalizedSpec}` -> resolved indexed file path (or null) for dir-independent `#include`s. */
  specTargets: Map<string, string | null>;
  /** `${language}\0${dir}\0${spec}` -> resolved indexed file path (or null) for relative/ambiguous `#include`s. */
  targets: LRUCache<string, string | null>;
  /** Pre-resolved forward adjacency: file -> direct included files. */
  directIncluded: Map<string, string[]> | null;
  /** Pre-resolved reverse adjacency: targetFile -> direct includer files. */
  directIncluders: Map<string, string[]> | null;
  /**
   * `${dirOf(target)}\0${stemOf(fileName(includeSpec))}` -> resolved target headers.
   * Replaces retaining full `byName`/`byStem` include-node maps (~1+ GB/worker on
   * 150k-file repos) while answering `cppIncludedHeadersBeside` in O(1).
   */
  targetsByDirStem: Map<string, string[]> | null;
  /** Dense file ID table for compact Uint32Array transitive includer bitsets (~200x smaller than Set<string>). */
  fileToId: Map<string, number> | null;
  idToFile: string[] | null;
  wordCount: number;
  includers: LRUCache<string, ReadonlySet<string>>;
  sameStemHeaders: LRUCache<string, string[]>;
}

const EMPTY_SET: ReadonlySet<string> = new Set();
const EMPTY_LIST: readonly string[] = [];
const MEMO = new WeakMap<ResolutionContext, Memo>();

/**
 * Compact ReadonlySet<string> backed by a Uint32Array bitset over dense file IDs.
 * Cuts transitive include-closure memory per worker by ~200x on 15k+ file C++ repos
 * while making bitwise-OR closure merges ~50x faster than copying Set<string>s.
 */
class FileBitsetSet implements ReadonlySet<string> {
  private _size = -1;

  constructor(
    readonly bits: Uint32Array,
    private readonly fileToId: Map<string, number>,
    private readonly idToFile: readonly string[],
  ) {}

  get size(): number {
    if (this._size < 0) {
      let c = 0;
      const b = this.bits;
      for (let i = 0; i < b.length; i++) {
        let v = b[i]!;
        while (v !== 0) {
          v &= v - 1;
          c++;
        }
      }
      this._size = c;
    }
    return this._size;
  }

  has(value: string): boolean {
    const id = this.fileToId.get(value);
    if (id === undefined) return false;
    return (this.bits[id >>> 5]! & (1 << (id & 31))) !== 0;
  }

  forEach(
    callbackfn: (value: string, value2: string, set: ReadonlySet<string>) => void,
    thisArg?: unknown,
  ): void {
    for (const v of this.values()) callbackfn.call(thisArg, v, v, this);
  }

  *values(): IterableIterator<string> {
    const b = this.bits;
    for (let w = 0; w < b.length; w++) {
      let v = b[w]!;
      while (v !== 0) {
        const lsb = v & -v;
        const bit = 31 - Math.clz32(lsb);
        const idx = (w << 5) | bit;
        if (idx < this.idToFile.length) yield this.idToFile[idx]!;
        v ^= lsb;
      }
    }
  }

  keys(): IterableIterator<string> {
    return this.values();
  }

  *entries(): IterableIterator<[string, string]> {
    for (const v of this.values()) yield [v, v];
  }

  [Symbol.iterator](): IterableIterator<string> {
    return this.values();
  }
}

export function clearCppIncluderMemos(context: ResolutionContext): void {
  MEMO.delete(context);
}

function memoFor(context: ResolutionContext): Memo {
  let memo = MEMO.get(context);
  if (!memo) {
    memo = {
      indexedFiles: null,
      filesByName: null,
      filesByLowerName: null,
      specTargets: new Map(),
      targets: new LRUCache(TARGET_CACHE_CAP),
      directIncluded: null,
      directIncluders: null,
      targetsByDirStem: null,
      fileToId: null,
      idToFile: null,
      wordCount: 0,
      includers: new LRUCache(INCLUDER_CACHE_CAP),
      sameStemHeaders: new LRUCache(SAME_STEM_CACHE_CAP),
    };
    MEMO.set(context, memo);
  }
  return memo;
}

function ensureFileIndexes(context: ResolutionContext, memo: Memo): {
  indexedFiles: Set<string>;
  byName: Map<string, string[]>;
  byLowerName: Map<string, string[]>;
} {
  if (memo.indexedFiles && memo.filesByName && memo.filesByLowerName) {
    return { indexedFiles: memo.indexedFiles, byName: memo.filesByName, byLowerName: memo.filesByLowerName };
  }
  const indexedFiles = new Set<string>();
  const byName = new Map<string, string[]>();
  const byLowerName = new Map<string, string[]>();
  for (const rawFile of context.getAllFiles()) {
    const f = rawFile.replace(/\\/g, '/');
    indexedFiles.add(f);
    const name = fileName(f);
    const list = byName.get(name);
    if (list) list.push(f);
    else byName.set(name, [f]);
    const lower = name.toLowerCase();
    const lowerList = byLowerName.get(lower);
    if (lowerList) lowerList.push(f);
    else byLowerName.set(lower, [f]);
  }
  memo.indexedFiles = indexedFiles;
  memo.filesByName = byName;
  memo.filesByLowerName = byLowerName;
  return { indexedFiles, byName, byLowerName };
}

const isCFamily = (language: string): boolean => language === 'c' || language === 'cpp';
const fileName = (filePath: string): string =>
  filePath.slice(Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\')) + 1);
const stemOf = (name: string): string => {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
};
const dirOf = (filePath: string): string => filePath.slice(0, filePath.lastIndexOf('/') + 1);

const toInclude = (n: Pick<Node, 'id' | 'name' | 'filePath' | 'language' | 'startLine' | 'startColumn'>): Include => ({
  id: n.id,
  spec: n.name,
  file: n.filePath,
  language: n.language,
  line: n.startLine,
  column: n.startColumn,
});

function includedFile(include: Include, context: ResolutionContext, memo: Memo): string | null {
  const normalizedSpec = include.spec.replace(/\\/g, '/').replace(/\/+/g, '/');
  const dir = dirOf(include.file);
  const { indexedFiles, byName, byLowerName } = ensureFileIndexes(context, memo);
  const hasIndexed = indexedFiles.size > 0;

  // Fast path 1: non-relative `#include "foo.h"` matching a sibling file in `dir`.
  // Check the in-memory `indexedFiles` set directly (O(1), zero disk `lstat`/`realpathSync`)
  // whenever the context has indexed files; fall back to `fileExists` only for minimal mocks.
  if (!normalizedSpec.startsWith('.') && !normalizedSpec.includes('..')) {
    const sibling = dir + normalizedSpec;
    if (hasIndexed ? indexedFiles.has(sibling) : context.fileExists(sibling)) {
      return sibling;
    }

    // Fast path 2: dir-independent cache + indexed file-suffix lookup.
    // Avoids calling `context.resolveImport` (and `fs.realpathSync`) across
    // hundreds of caller directories for `-I`-rooted specs like `share/ob_define.h`.
    const specKey = `${include.language}\0${normalizedSpec}`;
    const specHit = memo.specTargets.get(specKey);
    if (specHit !== undefined && specHit !== AMBIGUOUS_SPEC) return specHit;

    if (specHit === undefined) {
      if (hasIndexed ? indexedFiles.has(normalizedSpec) : context.fileExists(normalizedSpec)) {
        memo.specTargets.set(specKey, normalizedSpec);
        return normalizedSpec;
      }

      if (byName.size > 0) {
        const base = fileName(normalizedSpec);
        const exactPool = byName.get(base);
        const suffix = '/' + normalizedSpec;
        const matches = exactPool
          ? exactPool.filter((f) => f === normalizedSpec || f.endsWith(suffix))
          : [];
        if (matches.length === 1) {
          memo.specTargets.set(specKey, matches[0]!);
          return matches[0]!;
        }
        if (matches.length > 1) {
          memo.specTargets.set(specKey, AMBIGUOUS_SPEC);
        } else {
          const lowerPool = byLowerName.get(base.toLowerCase());
          const lowerSpec = normalizedSpec.toLowerCase();
          const lowerSuffix = '/' + lowerSpec;
          const lowerMatches = lowerPool
            ? lowerPool.filter((f) => {
                const lf = f.toLowerCase();
                return lf === lowerSpec || lf.endsWith(lowerSuffix);
              })
            : [];
          if (lowerMatches.length === 0) {
            memo.specTargets.set(specKey, null);
            return null;
          }
          memo.specTargets.set(specKey, AMBIGUOUS_SPEC);
        }
      }
    }
  }

  const key = `${include.language}\0${dir}\0${include.spec}`;
  const hit = memo.targets.get(key);
  if (hit !== undefined) return hit;

  const resolved = context.resolveImport?.({
    fromNodeId: include.id,
    referenceName: include.spec,
    referenceKind: 'imports',
    line: include.line,
    column: include.column,
    filePath: include.file,
    language: include.language,
  });
  const target = resolved ? context.getNodeById?.(resolved.targetNodeId) : null;
  const file = target?.kind === 'file' ? target.filePath : null;
  memo.targets.set(key, file);
  return file;
}

/**
 * Stream C/C++ `import` nodes ONCE to build forward (`file -> direct included
 * files`), reverse (`targetFile -> direct includer files`), and same-dir-stem
 * companion-header maps without retaining millions of raw `Include` objects.
 */
function ensureIncludeGraph(context: ResolutionContext, memo: Memo): {
  directIncluded: Map<string, string[]>;
  directIncluders: Map<string, string[]>;
  targetsByDirStem: Map<string, string[]>;
} {
  if (memo.directIncluded && memo.directIncluders && memo.targetsByDirStem) {
    return {
      directIncluded: memo.directIncluded,
      directIncluders: memo.directIncluders,
      targetsByDirStem: memo.targetsByDirStem,
    };
  }
  const directIncluded = new Map<string, string[]>();
  const directIncluders = new Map<string, string[]>();
  const targetsByDirStem = new Map<string, string[]>();
  const nodes =
    context.iterateCppIncludeNodes?.() ??
    context.getCppIncludeNodes?.() ??
    context.iterateNodesByKind?.('import') ??
    context.getNodesByKind('import');
  for (const n of nodes) {
    if (!isCFamily(n.language)) continue;
    const inc = toInclude(n);
    const target = includedFile(inc, context, memo);
    if (!target) continue;
    const dirStemKey = `${dirOf(target)}\0${stemOf(fileName(inc.spec))}`;
    let besideList = targetsByDirStem.get(dirStemKey);
    if (!besideList) targetsByDirStem.set(dirStemKey, (besideList = [target]));
    else if (!besideList.includes(target)) besideList.push(target);

    if (target === inc.file) continue;
    let fwd = directIncluded.get(inc.file);
    if (!fwd) {
      directIncluded.set(inc.file, [target]);
    } else if (fwd.includes(target)) {
      // (inc.file -> target) was already recorded in both directIncluded and
      // directIncluders; skip to avoid an O(deg^2) `rev.includes(inc.file)`
      // linear scan over 50k+ includers of popular core headers.
      continue;
    } else {
      fwd.push(target);
    }

    let rev = directIncluders.get(target);
    if (!rev) directIncluders.set(target, [inc.file]);
    else rev.push(inc.file);
  }
  memo.directIncluded = directIncluded;
  memo.directIncluders = directIncluders;
  memo.targetsByDirStem = targetsByDirStem;
  // Build dense file ID table for compact bitset closures.
  const fileToId = new Map<string, number>();
  const idToFile: string[] = [];
  const register = (f: string): void => {
    if (!fileToId.has(f)) {
      fileToId.set(f, idToFile.length);
      idToFile.push(f);
    }
  };
  for (const [k, list] of directIncluders) {
    register(k);
    for (let i = 0; i < list.length; i++) register(list[i]!);
  }
  memo.fileToId = fileToId;
  memo.idToFile = idToFile;
  memo.wordCount = Math.ceil(idToFile.length / 32);
  return { directIncluded, directIncluders, targetsByDirStem };
}

/** Direct indexed files that `filePath` `#include`s (uses pre-resolved adjacency list). */
export function cppDirectIncludedFiles(filePath: string, context: ResolutionContext): readonly string[] {
  const memo = memoFor(context);
  return ensureIncludeGraph(context, memo).directIncluded.get(filePath) ?? EMPTY_LIST;
}

/** Headers in `filePath`'s folder with the same stem that `filePath` includes. */
export function cppIncludedHeadersBeside(filePath: string, context: ResolutionContext): string[] {
  const memo = memoFor(context);
  const { targetsByDirStem } = ensureIncludeGraph(context, memo);
  const candidates = targetsByDirStem.get(`${dirOf(filePath)}\0${stemOf(fileName(filePath))}`);
  if (!candidates || candidates.length === 0) return [];
  const found: string[] = [];
  for (const target of candidates) {
    if (target === filePath) continue;
    if (cppIncluders(target, context).has(filePath)) found.push(target);
  }
  return found;
}

/** The indexed file that an `#include` import node points to, or null. */
export function cppIncludedFile(include: Node, context: ResolutionContext): string | null {
  return include.kind === 'import' && isCFamily(include.language)
    ? includedFile(toInclude(include), context, memoFor(context))
    : null;
}

/**
 * Build a fast `(targetFile, callerFile) => boolean` predicate bound to
 * `context`'s memo once, avoiding repeated `WeakMap` lookups inside large
 * candidate `.filter()` loops.
 */
export function cppIncluderChecker(
  context: ResolutionContext,
): (targetFile: string, callerFile: string) => boolean {
  const memo = memoFor(context);
  return (targetFile: string, callerFile: string): boolean => {
    const hit = memo.includers.get(targetFile);
    if (hit) return hit.size > 0 && hit.has(callerFile);
    return cppIncluders(targetFile, context).has(callerFile);
  };
}

/** Every file that includes `filePath`, directly or transitively. */
export function cppIncluders(filePath: string, context: ResolutionContext): ReadonlySet<string> {
  const memo = memoFor(context);
  const hit = memo.includers.get(filePath);
  if (hit) return hit;
  const { directIncluders } = ensureIncludeGraph(context, memo);
  if (!directIncluders.has(filePath)) {
    memo.includers.set(filePath, EMPTY_SET);
    return EMPTY_SET;
  }
  const fileToId = memo.fileToId!;
  const idToFile = memo.idToFile!;
  const bits = new Uint32Array(memo.wordCount);
  let anyBit = false;
  const queue = [filePath];
  for (let i = 0; i < queue.length; i++) {
    const target = queue[i]!;
    if (target !== filePath) {
      const cached = memo.includers.get(target);
      if (cached instanceof FileBitsetSet) {
        const cb = cached.bits;
        for (let w = 0; w < cb.length; w++) {
          if (cb[w] !== 0) {
            bits[w]! |= cb[w]!;
            anyBit = true;
          }
        }
        continue;
      }
      if (cached === EMPTY_SET) continue;
    }
    const rev = directIncluders.get(target);
    if (!rev) continue;
    for (let j = 0; j < rev.length; j++) {
      const incFile = rev[j]!;
      if (incFile === filePath) continue;
      const id = fileToId.get(incFile);
      if (id === undefined) continue;
      const w = id >>> 5;
      const mask = 1 << (id & 31);
      if ((bits[w]! & mask) !== 0) continue;
      bits[w]! |= mask;
      anyBit = true;
      queue.push(incFile);
    }
  }
  const selfId = fileToId.get(filePath);
  if (selfId !== undefined) {
    bits[selfId >>> 5]! &= ~(1 << (selfId & 31));
  }
  const result: ReadonlySet<string> = anyBit ? new FileBitsetSet(bits, fileToId, idToFile) : EMPTY_SET;
  memo.includers.set(filePath, result);
  return result;
}

/** Companion headers sharing the same stem as `filePath` that `filePath` includes. */
export function cppSameStemHeaders(filePath: string, context: ResolutionContext): string[] {
  const memo = memoFor(context);
  const hit = memo.sameStemHeaders.get(filePath);
  if (hit) return hit;
  const stem = stemOf(fileName(filePath));
  const found: string[] = [];
  const { directIncluded } = ensureIncludeGraph(context, memo);
  if (directIncluded.size > 0) {
    // Fast path: read from the pre-resolved in-memory adjacency list instead of
    // hitting SQLite `getNodesInFile` and thrashing the worker's `nodeCache` LRU.
    for (const header of directIncluded.get(filePath) ?? EMPTY_LIST) {
      if (header !== filePath && stemOf(fileName(header)) === stem) {
        found.push(header);
      }
    }
  } else {
    for (const include of context.getNodesInFile(filePath)) {
      if (include.kind !== 'import' || stemOf(fileName(include.name)) !== stem) continue;
      const header = cppIncludedFile(include, context);
      if (header && header !== filePath && stemOf(fileName(header)) === stem && !found.includes(header)) {
        found.push(header);
      }
    }
  }
  const dir = dirOf(filePath);
  let beside = found.filter((header) => dirOf(header) === dir);
  if (beside.length === 0) beside = cppIncludedHeadersBeside(filePath, context);
  const result = beside.length > 0 ? beside : found;
  memo.sameStemHeaders.set(filePath, result);
  return result;
}

/**
 * Whether `candidateFile` (or one of its same-stem companion headers) is part
 * of `callerFile`'s `#include` closure.
 */
export function isCppReachableViaInclude(
  candidateFile: string,
  callerFile: string,
  context: ResolutionContext,
): boolean {
  if (candidateFile === callerFile) return true;
  if (cppIncluders(candidateFile, context).has(callerFile)) return true;
  return cppSameStemHeaders(candidateFile, context).some(
    (header) => header === callerFile || cppIncluders(header, context).has(callerFile),
  );
}
