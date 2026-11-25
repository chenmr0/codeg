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

interface Include {
  id: string;
  spec: string;
  file: string;
  language: Language;
  line: number;
  column: number;
}

interface Memo {
  byName: Map<string, Include[]> | null;
  byStem: Map<string, Include[]> | null;
  targets: Map<string, string | null>;
  includers: Map<string, ReadonlySet<string>>;
  sameStemHeaders: Map<string, string[]>;
}

const MEMO = new WeakMap<ResolutionContext, Memo>();

export function clearCppIncluderMemos(context: ResolutionContext): void {
  MEMO.delete(context);
}

function memoFor(context: ResolutionContext): Memo {
  let memo = MEMO.get(context);
  if (!memo) {
    memo = {
      byName: null,
      byStem: null,
      targets: new Map(),
      includers: new Map(),
      sameStemHeaders: new Map(),
    };
    MEMO.set(context, memo);
  }
  return memo;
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
  const hit = memo.targets.get(include.id);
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
  memo.targets.set(include.id, file);
  return file;
}

function includesByName(context: ResolutionContext, memo: Memo): Map<string, Include[]> {
  if (memo.byName) return memo.byName;
  const byName = new Map<string, Include[]>();
  const nodes = context.iterateNodesByKind?.('import') ?? context.getNodesByKind('import');
  for (const n of nodes) {
    if (!isCFamily(n.language)) continue;
    const name = fileName(n.name);
    const list = byName.get(name);
    if (list) list.push(toInclude(n));
    else byName.set(name, [toInclude(n)]);
  }
  memo.byName = byName;
  return byName;
}

function includesByStem(context: ResolutionContext, memo: Memo): Map<string, Include[]> {
  if (memo.byStem) return memo.byStem;
  const byStem = new Map<string, Include[]>();
  for (const [name, includes] of includesByName(context, memo)) {
    const stem = stemOf(name);
    const list = byStem.get(stem);
    if (list) list.push(...includes);
    else byStem.set(stem, [...includes]);
  }
  memo.byStem = byStem;
  return byStem;
}

/** Headers in `filePath`'s folder with the same stem that `filePath` includes. */
export function cppIncludedHeadersBeside(filePath: string, context: ResolutionContext): string[] {
  const memo = memoFor(context);
  const dir = dirOf(filePath);
  const found: string[] = [];
  for (const include of includesByStem(context, memo).get(stemOf(fileName(filePath))) ?? []) {
    const target = includedFile(include, context, memo);
    if (!target || target === filePath || found.includes(target) || dirOf(target) !== dir) continue;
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

/** Every file that includes `filePath`, directly or transitively. */
export function cppIncluders(filePath: string, context: ResolutionContext): ReadonlySet<string> {
  const memo = memoFor(context);
  const hit = memo.includers.get(filePath);
  if (hit) return hit;
  const byName = includesByName(context, memo);
  const found = new Set<string>();
  const queue = [filePath];
  for (let i = 0; i < queue.length; i++) {
    const target = queue[i]!;
    const name = fileName(target);
    const dot = name.lastIndexOf('.');
    for (const spelled of dot > 0 ? [name, name.slice(0, dot)] : [name]) {
      for (const include of byName.get(spelled) ?? []) {
        if (include.file === filePath || found.has(include.file)) continue;
        if (includedFile(include, context, memo) !== target) continue;
        found.add(include.file);
        queue.push(include.file);
      }
    }
  }
  memo.includers.set(filePath, found);
  return found;
}

/** Companion headers sharing the same stem as `filePath` that `filePath` includes. */
export function cppSameStemHeaders(filePath: string, context: ResolutionContext): string[] {
  const memo = memoFor(context);
  const hit = memo.sameStemHeaders.get(filePath);
  if (hit) return hit;
  const stem = stemOf(fileName(filePath));
  const found: string[] = [];
  for (const include of context.getNodesInFile(filePath)) {
    if (include.kind !== 'import' || stemOf(fileName(include.name)) !== stem) continue;
    const header = cppIncludedFile(include, context);
    if (header && header !== filePath && stemOf(fileName(header)) === stem && !found.includes(header)) {
      found.push(header);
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
