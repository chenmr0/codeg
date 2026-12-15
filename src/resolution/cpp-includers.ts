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

const TARGET_CACHE_CAP = 65_536;
const TRANSITIVE_INCLUDED_CAP = 8_192;
const TRANSITIVE_INCLUDED_MIN_CAP = 512;
const TRANSITIVE_INCLUDED_BUDGET_BYTES = 32 * 1024 * 1024;
const INCLUDER_CACHE_CAP = 8_192;
const SAME_STEM_CACHE_CAP = 32_768;
const ON_DEMAND_PROMOTE_LIMIT = 256;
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
  /** Per-file on-demand direct includes (small sync mode — avoids loading 1M+ `imports` edges). */
  onDemandDirect: Map<string, string[]>;
  /** Per-file on-demand transitive closures (small sync mode). */
  onDemandTransitive: Map<string, ReadonlySet<string>>;
  /** Set true once distinct on-demand roots exceed ON_DEMAND_PROMOTE_LIMIT to switch to full bitset graph. */
  onDemandPromoted: boolean;
  /** Pre-resolved forward adjacency: file -> direct included files. */
  directIncluded: Map<string, string[]> | null;
  /**
   * `${dirOf(target)}\0${stemOf(fileName(includeSpec))}` -> resolved target headers.
   * Replaces retaining full `byName`/`byStem` include-node maps (~1+ GB/worker on
   * 150k-file repos) while answering `cppIncludedHeadersBeside` in O(1).
   */
  targetsByDirStem: Map<string, string[]> | null;
  /**
   * Forward transitive closure (`file -> all transitively included files`), backed
   * by compact `FileBitsetSet` bitsets so both caller files and candidate `.cpp`
   * files (e.g. `findBestMatch` shared-header tie-breaking) stay hot in cache
   * within a bounded ~32 MiB/worker budget instead of thrashing a 512-entry Set LRU.
   */
  transitiveIncluded: LRUCache<string, ReadonlySet<string>> | null;
  /** Lazily inverted reverse graph, only built if legacy `cppIncluders()` is called directly. */
  directIncluders: Map<string, string[]> | null;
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
      onDemandDirect: new Map(),
      onDemandTransitive: new Map(),
      onDemandPromoted: false,
      directIncluded: null,
      targetsByDirStem: null,
      transitiveIncluded: null,
      directIncluders: null,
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
 * files`) and same-dir-stem companion-header maps without retaining millions
 * of raw `Include` objects or a reverse adjacency table.
 */
function ensureIncludeGraph(context: ResolutionContext, memo: Memo): {
  directIncluded: Map<string, string[]>;
  targetsByDirStem: Map<string, string[]>;
} {
  if (memo.directIncluded && memo.targetsByDirStem) {
    return {
      directIncluded: memo.directIncluded,
      targetsByDirStem: memo.targetsByDirStem,
    };
  }
  const directIncluded = new Map<string, string[]>();
  const targetsByDirStem = new Map<string, string[]>();
  const addLink = (includer: string, target: string, specName?: string): void => {
    const dirStemKey = `${dirOf(target)}\0${stemOf(fileName(specName ?? target))}`;
    let besideList = targetsByDirStem.get(dirStemKey);
    if (!besideList) targetsByDirStem.set(dirStemKey, (besideList = [target]));
    else if (!besideList.includes(target)) besideList.push(target);

    if (target === includer) return;
    let fwd = directIncluded.get(includer);
    if (!fwd) directIncluded.set(includer, [target]);
    else if (!fwd.includes(target)) fwd.push(target);
  };

  // 1. Already-resolved file->file `imports` edges (zero re-resolution overhead)
  if (context.getCppIncludeEdges) {
    for (const edge of context.getCppIncludeEdges()) {
      if (edge.source && edge.target) addLink(edge.source, edge.target);
    }
  }

  // 2. Pending C/C++ `#include` rows in `unresolved_refs` (present during indexAll/sync
  //    before `imports` edges are created, without needing persisted `import` pseudo-nodes)
  if (context.iterateCppUnresolvedIncludes) {
    for (const n of context.iterateCppUnresolvedIncludes()) {
      if (!isCFamily(n.language)) continue;
      const inc = toInclude(n);
      const target = includedFile(inc, context, memo);
      if (target) addLink(inc.file, target, inc.spec);
    }
  }

  // 3. Legacy / opt-out (`CODEGRAPH_PRUNE_IMPORT_NODES=0`) / mock `import` nodes
  const nodes =
    context.iterateCppIncludeNodes?.() ??
    context.getCppIncludeNodes?.() ??
    context.iterateNodesByKind?.('import') ??
    context.getNodesByKind('import');
  for (const n of nodes) {
    if (!isCFamily(n.language)) continue;
    const inc = toInclude(n);
    const target = includedFile(inc, context, memo);
    if (target) addLink(inc.file, target, inc.spec);
  }
  memo.directIncluded = directIncluded;
  memo.targetsByDirStem = targetsByDirStem;
  // Assign dense file IDs once for both forward (`cppTransitiveIncludes`) and
  // reverse (`cppIncluders`) bitset closures.
  const fileToId = new Map<string, number>();
  const idToFile: string[] = [];
  const register = (f: string): void => {
    if (!fileToId.has(f)) {
      fileToId.set(f, idToFile.length);
      idToFile.push(f);
    }
  };
  for (const [includer, targets] of directIncluded) {
    register(includer);
    for (let i = 0; i < targets.length; i++) {
      register(targets[i]!);
    }
  }
  memo.fileToId = fileToId;
  memo.idToFile = idToFile;
  memo.wordCount = Math.ceil(idToFile.length / 32);
  const bytesPerBitset = Math.max(256, memo.wordCount * 4 + 128);
  const transitiveCap = Math.max(
    TRANSITIVE_INCLUDED_MIN_CAP,
    Math.min(TRANSITIVE_INCLUDED_CAP, Math.floor(TRANSITIVE_INCLUDED_BUDGET_BYTES / bytesPerBitset)),
  );
  memo.transitiveIncluded = new LRUCache(transitiveCap);
  // Release temporary basename/spec lookup tables used only while constructing
  // the include graph (~120 MB/worker on 150k-file repos). They rebuild lazily
  // only if `cppIncludedFile()` is invoked directly afterwards.
  memo.indexedFiles = null;
  memo.filesByName = null;
  memo.filesByLowerName = null;
  memo.specTargets.clear();
  memo.targets.clear();
  return { directIncluded, targetsByDirStem };
}

/** Lazily invert `directIncluded` only when legacy `cppIncluders()` is explicitly invoked. */
function ensureReverseGraph(context: ResolutionContext, memo: Memo): Map<string, string[]> {
  if (memo.directIncluders) return memo.directIncluders;
  const { directIncluded } = ensureIncludeGraph(context, memo);
  const directIncluders = new Map<string, string[]>();
  for (const [includer, targets] of directIncluded) {
    for (let i = 0; i < targets.length; i++) {
      const target = targets[i]!;
      let rev = directIncluders.get(target);
      if (!rev) directIncluders.set(target, [includer]);
      else rev.push(includer);
    }
  }
  memo.directIncluders = directIncluders;
  return directIncluders;
}

function canUseOnDemandIncludes(context: ResolutionContext, memo: Memo): boolean {
  return (
    memo.directIncluded === null &&
    !memo.onDemandPromoted &&
    typeof context.getCppDirectIncludeTargetsForFile === 'function' &&
    context.preferFullCppIncludeGraph?.() !== true
  );
}

function directIncludesOnDemand(
  filePath: string,
  context: ResolutionContext,
  memo: Memo,
): readonly string[] {
  const cached = memo.onDemandDirect.get(filePath);
  if (cached !== undefined) return cached;
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (target: string | null | undefined): void => {
    if (!target || target === filePath || seen.has(target)) return;
    seen.add(target);
    out.push(target);
  };
  for (const target of context.getCppDirectIncludeTargetsForFile!(filePath)) {
    add(target);
  }
  if (context.getCppPendingIncludesForFile) {
    for (const n of context.getCppPendingIncludesForFile(filePath)) {
      if (!isCFamily(n.language)) continue;
      add(includedFile(toInclude(n), context, memo));
    }
  }
  if (context.getCppImportNodesForFile) {
    for (const n of context.getCppImportNodesForFile(filePath)) {
      if (!isCFamily(n.language)) continue;
      add(includedFile(toInclude(n), context, memo));
    }
  }
  memo.onDemandDirect.set(filePath, out);
  return out;
}

/** Direct indexed files that `filePath` `#include`s (uses pre-resolved adjacency list). */
export function cppDirectIncludedFiles(filePath: string, context: ResolutionContext): readonly string[] {
  const memo = memoFor(context);
  if (canUseOnDemandIncludes(context, memo)) {
    return directIncludesOnDemand(filePath, context, memo);
  }
  return ensureIncludeGraph(context, memo).directIncluded.get(filePath) ?? EMPTY_LIST;
}

/**
 * Every indexed file that `filePath` `#include`s, directly or transitively.
 * Mathematically dual to `cppIncluders`: `target ∈ cppTransitiveIncludes(caller)`
 * iff `caller ∈ cppIncluders(target)`. Backed by a compact `FileBitsetSet`
 * (`Uint32Array`) so bitwise-OR merges of cached closures are ~50x faster and
 * memory per cached closure is ~80x smaller than `Set<string>`.
 */
export function cppTransitiveIncludes(filePath: string, context: ResolutionContext): ReadonlySet<string> {
  const memo = memoFor(context);
  if (canUseOnDemandIncludes(context, memo)) {
    const hitOnDemand = memo.onDemandTransitive.get(filePath);
    if (hitOnDemand !== undefined) return hitOnDemand;
    if (memo.onDemandTransitive.size < ON_DEMAND_PROMOTE_LIMIT) {
      const direct = directIncludesOnDemand(filePath, context, memo);
      if (direct.length === 0) {
        memo.onDemandTransitive.set(filePath, EMPTY_SET);
        return EMPTY_SET;
      }
      const visited = new Set<string>();
      const queue: string[] = [];
      for (let i = 0; i < direct.length; i++) {
        const next = direct[i]!;
        if (next !== filePath && !visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
      for (let i = 0; i < queue.length; i++) {
        const cur = queue[i]!;
        const cachedClosure = memo.onDemandTransitive.get(cur);
        if (cachedClosure !== undefined) {
          for (const h of cachedClosure) {
            if (h !== filePath) visited.add(h);
          }
          continue;
        }
        const kids = directIncludesOnDemand(cur, context, memo);
        for (let j = 0; j < kids.length; j++) {
          const next = kids[j]!;
          if (next !== filePath && !visited.has(next)) {
            visited.add(next);
            queue.push(next);
          }
        }
      }
      const result: ReadonlySet<string> = visited.size > 0 ? visited : EMPTY_SET;
      memo.onDemandTransitive.set(filePath, result);
      return result;
    }
    memo.onDemandPromoted = true;
    memo.onDemandDirect.clear();
    memo.onDemandTransitive.clear();
  }
  const hit = memo.transitiveIncluded?.get(filePath);
  if (hit) return hit;
  const { directIncluded } = ensureIncludeGraph(context, memo);
  const direct = directIncluded.get(filePath);
  if (!direct || direct.length === 0) return EMPTY_SET;
  const fileToId = memo.fileToId!;
  const idToFile = memo.idToFile!;
  const cache = memo.transitiveIncluded!;
  const bits = new Uint32Array(memo.wordCount);
  let anyBit = false;
  const queue: string[] = [];
  for (let i = 0; i < direct.length; i++) {
    const next = direct[i]!;
    if (next === filePath) continue;
    const id = fileToId.get(next);
    if (id === undefined) continue;
    const w = id >>> 5;
    const mask = 1 << (id & 31);
    if ((bits[w]! & mask) !== 0) continue;
    bits[w]! |= mask;
    anyBit = true;
    queue.push(next);
  }
  for (let i = 0; i < queue.length; i++) {
    const cur = queue[i]!;
    const cached = cache.get(cur);
    if (cached instanceof FileBitsetSet) {
      const cb = cached.bits;
      for (let w = 0; w < cb.length; w++) {
        const v = cb[w]!;
        if (v !== 0) {
          bits[w]! |= v;
          anyBit = true;
        }
      }
      continue;
    }
    const kids = directIncluded.get(cur);
    if (!kids) continue;
    for (let j = 0; j < kids.length; j++) {
      const next = kids[j]!;
      if (next === filePath) continue;
      const id = fileToId.get(next);
      if (id === undefined) continue;
      const w = id >>> 5;
      const mask = 1 << (id & 31);
      if ((bits[w]! & mask) !== 0) continue;
      bits[w]! |= mask;
      anyBit = true;
      queue.push(next);
    }
  }
  const selfId = fileToId.get(filePath);
  if (selfId !== undefined) {
    bits[selfId >>> 5]! &= ~(1 << (selfId & 31));
  }
  if (!anyBit) return EMPTY_SET;
  const result: ReadonlySet<string> = new FileBitsetSet(bits, fileToId, idToFile);
  cache.set(filePath, result);
  return result;
}

/** Headers in `filePath`'s folder with the same stem that `filePath` includes. */
export function cppIncludedHeadersBeside(filePath: string, context: ResolutionContext): string[] {
  const memo = memoFor(context);
  if (canUseOnDemandIncludes(context, memo)) {
    const includes = cppTransitiveIncludes(filePath, context);
    if (includes === EMPTY_SET) return [];
    const dir = dirOf(filePath);
    const stem = stemOf(fileName(filePath));
    const found: string[] = [];
    for (const target of includes) {
      if (target !== filePath && dirOf(target) === dir && stemOf(fileName(target)) === stem) {
        found.push(target);
      }
    }
    return found;
  }
  const { targetsByDirStem } = ensureIncludeGraph(context, memo);
  const candidates = targetsByDirStem.get(`${dirOf(filePath)}\0${stemOf(fileName(filePath))}`);
  if (!candidates || candidates.length === 0) return [];
  const includes = cppTransitiveIncludes(filePath, context);
  if (includes === EMPTY_SET) return [];
  const found: string[] = [];
  for (const target of candidates) {
    if (target !== filePath && includes.has(target)) found.push(target);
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
 * Build a fast `(targetFile, callerFile) => boolean` predicate using the
 * forward `#include` closure of `callerFile` with single-slot last-caller
 * memoization for zero overhead inside large candidate `.filter()` loops.
 */
export function cppIncluderChecker(
  context: ResolutionContext,
): (targetFile: string, callerFile: string) => boolean {
  let lastCaller = '';
  let lastIncludes: ReadonlySet<string> = EMPTY_SET;
  return (targetFile: string, callerFile: string): boolean => {
    if (callerFile !== lastCaller) {
      lastCaller = callerFile;
      lastIncludes = cppTransitiveIncludes(callerFile, context);
    }
    return lastIncludes !== EMPTY_SET && lastIncludes.has(targetFile);
  };
}

/** Every file that includes `filePath`, directly or transitively. */
export function cppIncluders(filePath: string, context: ResolutionContext): ReadonlySet<string> {
  const memo = memoFor(context);
  const hit = memo.includers.get(filePath);
  if (hit) return hit;
  const directIncluders = ensureReverseGraph(context, memo);
  if (!directIncluders.has(filePath)) return EMPTY_SET;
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
  if (!anyBit) return EMPTY_SET;
  const result: ReadonlySet<string> = new FileBitsetSet(bits, fileToId, idToFile);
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
  if (canUseOnDemandIncludes(context, memo)) {
    for (const header of directIncludesOnDemand(filePath, context, memo)) {
      if (header !== filePath && stemOf(fileName(header)) === stem) {
        found.push(header);
      }
    }
  } else {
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
  const callerIncludes = cppTransitiveIncludes(callerFile, context);
  if (callerIncludes.has(candidateFile)) return true;
  if (callerIncludes === EMPTY_SET) return false;
  return cppSameStemHeaders(candidateFile, context).some(
    (header) => header === callerFile || callerIncludes.has(header),
  );
}
