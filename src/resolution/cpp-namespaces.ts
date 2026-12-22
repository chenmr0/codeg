/**
 * C and C++ namespaces the source spells in ways the index cannot see: a
 * namespace alias (`namespace py = pybind11;`) and a macro that opens a
 * namespace (`FMT_BEGIN_NAMESPACE`). Shared by name matching and the C++
 * class lookup (cpp-supertypes.ts).
 */
import type { ResolutionContext } from './types';
import { stripCommentsForRegex } from './strip-comments';
import { cppDirectIncludedFiles } from './cpp-includers';
import { LRUCache } from './lru-cache';

const CPP_NS_MACROS = new WeakMap<
  ResolutionContext,
  {
    openers: Map<string, string[]>;
    openerFns: Set<string>;
    closers: Map<string, number>;
    aliases: Map<string, string>;
    heads: Set<string>;
    openerRegexes: RegExp[];
  }
>();
const EMPTY_FRAMES: ReadonlyArray<{ start: number; end: number; path: string[] }> = [];
/** Per-file namespace macro frames (~99%+ share `EMPTY_FRAMES`; uncapped Map avoids disk re-reads on 150k-file repos). */
const CPP_NS_FRAMES = new WeakMap<ResolutionContext, Map<string, ReadonlyArray<{ start: number; end: number; path: string[] }>>>();
/** A closing macro's body: `}` / `} }`, maybe beside a pragma macro (`PYBIND11_WARNING_POP }`). */
const CPP_CLOSER_BODY = /^(?:[A-Za-z_]\w*\s+)*\}(?:\s*\})*\s*;?$/;
const CPP_NS_ALIASES = new WeakMap<ResolutionContext, Map<string, string>>();
const FILE_NS_ALIASES = new WeakMap<ResolutionContext, Map<string, ReadonlyMap<string, string>>>();
const TRANSITIVE_NS_ALIASES = new WeakMap<ResolutionContext, LRUCache<string, ReadonlyMap<string, string>>>();
const IS_SMALL_REPO = new WeakMap<ResolutionContext, boolean>();
const TRANSITIVE_NS_ALIASES_CAP = 16_384;
const EMPTY_ALIAS_MAP: ReadonlyMap<string, string> = new Map();
const HEADER_EXT = /\.(?:h|hh|hpp|hxx|h\+\+|inl|ipp|tcc)$/i;
const NS_ALIAS_RE = /^[ \t]*namespace[ \t]+([A-Za-z_]\w*)[ \t]*=[ \t]*(?:::)?([A-Za-z_][\w:]*)[ \t]*;/gm;
const MACRO_DEF_RE = /^[ \t]*#[ \t]*define[ \t]+([A-Za-z_]\w*)(\(\s*([A-Za-z_]\w*)?\s*\))?[ \t]+([^\n]*)$/gm;

/** Read a file during whole-project scanning without thrashing the hot file LRU. */
function readForScan(file: string, context: ResolutionContext): string | null {
  return context.scanFile ? context.scanFile(file) : context.readFile(file);
}

function directNamespaceAliases(
  file: string,
  context: ResolutionContext,
  useHotRead: boolean,
): ReadonlyMap<string, string> {
  let memo = FILE_NS_ALIASES.get(context);
  if (!memo) {
    memo = new Map();
    FILE_NS_ALIASES.set(context, memo);
  }
  const hit = memo.get(file);
  if (hit) return hit;
  const source = useHotRead ? context.readFile(file) : readForScan(file, context);
  if (!source || !source.includes('namespace') || !source.includes('=')) {
    memo.set(file, EMPTY_ALIAS_MAP);
    return EMPTY_ALIAS_MAP;
  }
  let aliases: Map<string, string> | null = null;
  NS_ALIAS_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = NS_ALIAS_RE.exec(source))) {
    aliases ??= new Map();
    if (!aliases.has(m[1]!)) aliases.set(m[1]!, m[2]!);
  }
  const result = aliases ?? EMPTY_ALIAS_MAP;
  memo.set(file, result);
  return result;
}

/** The project's namespace aliases: `namespace py = pybind11;`. */
export function cppNamespaceAliases(context: ResolutionContext): Map<string, string> {
  const hit = CPP_NS_ALIASES.get(context);
  if (hit) return hit;
  const aliases = new Map<string, string>();
  for (const file of context.getAllFiles()) {
    if (!/\.(?:h|hh|hpp|hxx|inl|c|cc|cpp|cxx)$/i.test(file)) continue;
    for (const [k, v] of directNamespaceAliases(file, context, false)) {
      if (!aliases.has(k)) aliases.set(k, v);
    }
  }
  CPP_NS_ALIASES.set(context, aliases);
  return aliases;
}

/**
 * Incremental feeder for a caller that already scans every C/C++ file once:
 * records `namespace x = y;` aliases without re-reading the codebase.
 */
export function cppNamespaceAliasWalk(
  context: ResolutionContext,
): { add(file: string, source: string): void; finish(): void } | null {
  if (CPP_NS_ALIASES.has(context)) return null;
  const aliases = new Map<string, string>();
  return {
    add: (_file, source) => {
      if (!source || !source.includes('namespace') || !source.includes('=')) return;
      NS_ALIAS_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = NS_ALIAS_RE.exec(source))) {
        if (!aliases.has(m[1]!)) aliases.set(m[1]!, m[2]!);
      }
    },
    finish: () => {
      CPP_NS_ALIASES.set(context, aliases);
    },
  };
}

/**
 * Namespace aliases visible from `filePath`: its own `namespace x = y;`
 * declarations plus any declared in its transitive `#include` closure.
 * Memoizes EVERY visited header in post-order DFS so shared core headers
 * are traversed at most once per worker.
 */
export function cppNamespaceAliasesForFile(
  filePath: string,
  context: ResolutionContext,
): ReadonlyMap<string, string> {
  let memo = TRANSITIVE_NS_ALIASES.get(context);
  if (!memo) {
    memo = new LRUCache(TRANSITIVE_NS_ALIASES_CAP);
    TRANSITIVE_NS_ALIASES.set(context, memo);
  }
  const hit = memo.get(filePath);
  if (hit) return hit;

  // Small repos (unit tests / tiny projects): keep whole-project visibility so
  // synthetic tests without explicit `#include` wiring still match.
  let isSmall = IS_SMALL_REPO.get(context);
  if (isSmall === undefined) {
    isSmall = context.getAllFiles().length <= 64;
    IS_SMALL_REPO.set(context, isSmall);
  }
  if (isSmall) {
    const all = cppNamespaceAliases(context);
    memo.set(filePath, all);
    return all;
  }

  const inProgress = new Set<string>();
  const resolveNode = (file: string, isRoot: boolean): ReadonlyMap<string, string> => {
    const cached = memo!.get(file);
    if (cached) return cached;
    if (inProgress.has(file)) return EMPTY_ALIAS_MAP;
    inProgress.add(file);

    const own = directNamespaceAliases(file, context, isRoot);
    let single: ReadonlyMap<string, string> | null = own.size > 0 ? own : null;
    let merged: Map<string, string> | null = null;
    let sawCycle = false;

    for (const target of cppDirectIncludedFiles(file, context)) {
      if (inProgress.has(target)) {
        sawCycle = true;
        continue;
      }
      const child = resolveNode(target, false);
      if (child.size === 0) continue;
      if (!merged) {
        if (!single) {
          single = child;
          continue;
        }
        if (single === child) continue;
        merged = new Map(single);
      }
      for (const [k, v] of child) {
        if (!merged.has(k)) merged.set(k, v);
      }
    }

    inProgress.delete(file);
    const result = merged ?? single ?? EMPTY_ALIAS_MAP;
    // Only skip caching an intermediate node if a cycle truncated its result
    // (root is always safe to cache because its whole reachable component finished).
    if (isRoot || !sawCycle) {
      memo!.set(file, result);
    }
    return result;
  };

  return resolveNode(filePath, true);
}

function classifyMacroLine(
  name: string,
  paramsGroup: string | undefined,
  firstParam: string | undefined,
  rawBody: string,
  openersBodies: Array<[string, string]>,
  openerFns: Set<string>,
  closers: Map<string, number>,
  aliases: Map<string, string>,
): void {
  const body = rawBody.trim();
  if (!body) return;
  if (paramsGroup !== undefined) {
    if (firstParam && new RegExp(`^namespace\\s+${firstParam}\\s*\\{[\\w\\s]*$`).test(body)) openerFns.add(name);
    else if (CPP_CLOSER_BODY.test(body)) closers.set(name, (body.match(/\}/g) ?? []).length);
    return;
  }
  if (/^[A-Za-z_]\w*$/.test(body)) aliases.set(name, body);
  else if (CPP_CLOSER_BODY.test(body)) closers.set(name, (body.match(/\}/g) ?? []).length);
  else if (/^(?:inline\s+namespace\s+[^{}]*\{\s*|namespace\s+[A-Za-z_]\w*\s*\{\s*)+[\w\s]*$/.test(body)) {
    openersBodies.push([name, body]);
  }
}

/**
 * The project's namespace-opening macros — `#define FMT_BEGIN_NAMESPACE
 * namespace fmt { inline namespace v12 {`, `#define RAPIDJSON_NAMESPACE_BEGIN
 * namespace RAPIDJSON_NAMESPACE {` (through `#define RAPIDJSON_NAMESPACE
 * rapidjson`) — as the namespace path each opens (inline namespaces are
 * transparent), and the closing macros as how many scopes each closes.
 */
function cppNamespaceMacros(context: ResolutionContext): {
  openers: Map<string, string[]>;
  openerFns: Set<string>;
  closers: Map<string, number>;
  aliases: Map<string, string>;
  heads: Set<string>;
  openerRegexes: RegExp[];
} {
  const hit = CPP_NS_MACROS.get(context);
  if (hit) return hit;

  const persisted = context.getCppNamespaceMacrosSnapshot?.();
  if (persisted) {
    const openers = new Map<string, string[]>(persisted.openers);
    const openerFns = new Set<string>(persisted.openerFns);
    const closers = new Map<string, number>(persisted.closers);
    const aliases = new Map<string, string>(persisted.aliases);
    const heads = new Set<string>();
    for (const path of openers.values()) {
      if (path[0]) heads.add(path[0]);
    }
    const allOpenerNames = [...openers.keys(), ...openerFns];
    const openerRegexes: RegExp[] = [];
    for (let i = 0; i < allOpenerNames.length; i += 64) {
      openerRegexes.push(new RegExp(`\\b(?:${allOpenerNames.slice(i, i + 64).join('|')})\\b`));
    }
    const macros = { openers, openerFns, closers, aliases, heads, openerRegexes };
    CPP_NS_MACROS.set(context, macros);
    return macros;
  }

  const openers = new Map<string, string[]>();
  const openerFns = new Set<string>();
  const closers = new Map<string, number>();
  const aliases = new Map<string, string>();
  const bodies: Array<[string, string]> = [];

  // Prefer indexed `macro` nodes (already parsed by tree-sitter with full
  // `#define` signatures) to avoid reading thousands of header files from disk.
  const macroIter = context.iterateNodesByKind?.('macro') ?? context.getNodesByKind('macro');
  let seenMacroNodes = 0;
  for (const n of macroIter) {
    seenMacroNodes++;
    if (!n.signature || !HEADER_EXT.test(n.filePath)) continue;
    const rawSig = n.signature;
    const joined = rawSig.includes('\\') ? rawSig.replace(/\\\r?\n/g, ' ') : rawSig;
    const cleaned =
      joined.includes('/*') || joined.includes('//')
        ? stripCommentsForRegex(joined, 'cpp')
        : joined;
    MACRO_DEF_RE.lastIndex = 0;
    const m = MACRO_DEF_RE.exec(cleaned);
    if (!m) continue;
    classifyMacroLine(m[1]!, m[2], m[3], m[4]!, bodies, openerFns, closers, aliases);
  }

  // Fallback for minimal mock contexts that don't index `macro` nodes.
  if (seenMacroNodes === 0) {
    const headers = context.getAllFiles().filter((file) => HEADER_EXT.test(file));
    if (headers.length <= 64) {
      for (const file of headers) {
        const raw = readForScan(file, context);
        if (!raw || !raw.includes('#') || !raw.includes('define')) continue;
        const source = stripCommentsForRegex(raw.replace(/\\\r?\n/g, ' '), 'cpp');
        MACRO_DEF_RE.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = MACRO_DEF_RE.exec(source))) {
          classifyMacroLine(m[1]!, m[2], m[3], m[4]!, bodies, openerFns, closers, aliases);
        }
      }
    }
  }

  for (const [name, body] of bodies) {
    if (openers.has(name)) continue;
    const path = [...body.replace(/inline\s+namespace\s+[^{}]*\{/g, '').matchAll(/namespace\s+([A-Za-z_]\w*)/g)]
      .map((m) => aliases.get(m[1]!) ?? m[1]!);
    if (path.length > 0) openers.set(name, path);
  }
  const heads = new Set<string>();
  for (const path of openers.values()) {
    if (path[0]) heads.add(path[0]);
  }
  const allOpenerNames = [...openers.keys(), ...openerFns];
  // Chunk into regexes of 64 names so even repos with >64 namespace-opening
  // macros (e.g. Chromium) still skip splitting files that mention none of them.
  const openerRegexes: RegExp[] = [];
  for (let i = 0; i < allOpenerNames.length; i += 64) {
    openerRegexes.push(new RegExp(`\\b(?:${allOpenerNames.slice(i, i + 64).join('|')})\\b`));
  }
  const macros = { openers, openerFns, closers, aliases, heads, openerRegexes };
  CPP_NS_MACROS.set(context, macros);
  if (seenMacroNodes > 0) {
    context.saveCppNamespaceMacrosSnapshot?.({
      openers: [...openers.entries()],
      openerFns: [...openerFns],
      closers: [...closers.entries()],
      aliases: [...aliases.entries()],
    });
  }
  return macros;
}

/** Whether the project defines any namespace-opening macro (`FMT_BEGIN_NAMESPACE`, etc.). */
export function hasCppMacroNamespaces(context: ResolutionContext): boolean {
  const { openers, openerFns } = cppNamespaceMacros(context);
  return openers.size > 0 || openerFns.size > 0;
}

/** Whether the project defines any parameterized namespace-opening macro (`NS_BEGIN(foo)`). */
export function hasCppFunctionMacroNamespaces(context: ResolutionContext): boolean {
  return cppNamespaceMacros(context).openerFns.size > 0;
}

/** The outermost namespaces the project's object-like namespace-opening macros open: `fmt` for `FMT_BEGIN_NAMESPACE`. */
export function cppMacroNamespaceHeads(context: ResolutionContext): string[] {
  return [...cppNamespaceMacros(context).heads];
}

/** Fast O(1) check for whether `head` is opened by any object-like namespace macro. */
export function cppMacroNamespaceHeadSet(context: ResolutionContext): ReadonlySet<string> {
  return cppNamespaceMacros(context).heads;
}

/** The project's macros that stand for a single name, by the macro's name. */
export function cppNameMacros(context: ResolutionContext): ReadonlyMap<string, string> {
  return cppNamespaceMacros(context).aliases;
}

/** The line ranges of a C / C++ file each namespace macro opens, with the namespace path it opens. */
export function cppMacroNamespaceFrames(file: string, context: ResolutionContext): ReadonlyArray<{ start: number; end: number; path: string[] }> {
  let memo = CPP_NS_FRAMES.get(context);
  if (!memo) {
    memo = new Map();
    CPP_NS_FRAMES.set(context, memo);
  }
  const hit = memo.get(file);
  if (hit) return hit;
  const { openers, openerFns, closers, aliases, openerRegexes } = cppNamespaceMacros(context);
  let frames: Array<{ start: number; end: number; path: string[] }> | null = null;
  if (openerRegexes.length > 0) {
    // Use non-evicting `readForScan` so scanning candidate files does not thrash
    // the hot `fileCache` LRU during qualified-name resolution.
    const source = readForScan(file, context);
    if (source && openerRegexes.some((re) => re.test(source))) {
      const lines = source.split(/\r?\n/);
      const open: Array<{ start: number; path: string[] }> = [];
      for (let i = 0; i < lines.length; i++) {
        const text = lines[i]!;
        const m = /^[ \t]*([A-Z_][A-Z0-9_]*)(?:\(\s*([A-Za-z_]\w*)?\s*\))?[ \t]*;?[ \t]*(?:\/\/.*|\/\*.*\*\/[ \t]*)?\r?$/.exec(text);
        const token = m?.[1];
        if (!token) continue;
        const arg = m[2];
        const path = arg !== undefined && openerFns.has(token) ? [aliases.get(arg) ?? arg] : arg === undefined ? openers.get(token) : undefined;
        if (path) open.push({ start: i + 1, path });
        else if (closers.has(token) && open.length > 0) {
          frames ??= [];
          frames.push({ ...open.pop()!, end: i + 1 });
        }
      }
      for (const frame of open) {
        frames ??= [];
        frames.push({ ...frame, end: lines.length });
      }
    }
  }
  const result = frames ?? EMPTY_FRAMES;
  memo.set(file, result);
  return result;
}

/** Drop the per-context namespace memos (see ReferenceResolver.clearCaches). */
export function clearCppNamespaceMemos(context: ResolutionContext): void {
  CPP_NS_MACROS.delete(context);
  CPP_NS_FRAMES.delete(context);
  CPP_NS_ALIASES.delete(context);
  FILE_NS_ALIASES.delete(context);
  TRANSITIVE_NS_ALIASES.delete(context);
  IS_SMALL_REPO.delete(context);
}
