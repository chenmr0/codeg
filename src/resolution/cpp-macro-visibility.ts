/**
 * Is a C/C++ call's name a function-like macro visible at the call site (#1838)?
 *
 * `TRACE_POINT(1)` parses as a call_expression, so extraction records a
 * `calls` ref named `TRACE_POINT`. If the translation unit defines
 * `#define TRACE_POINT(value) ...` (in the file itself or through an
 * `#include`), the "call" is a macro expansion — and binding it to a
 * same-spelled free function in an unrelated file (or a case-insensitive fuzzy
 * match like `SWAP` -> `swap`) fabricates a false caller/callee edge.
 *
 * Adapted for this branch: function-like macros are indexed as `kind === 'macro'`
 * (or `constant` with `#define` signature), and file reads use non-evicting
 * `context.scanFile` to avoid thrashing the hot file LRU on large C++ repos.
 */
import * as path from 'path';
import type { ResolutionContext, UnresolvedRef } from './types';
import { resolveImportPath } from './import-resolver';
import { cppDirectIncludedFiles, cppIncluders } from './cpp-includers';

type Truth = boolean | undefined;
type FileEvent =
  | { kind: 'define' | 'undef'; name: string; line: number; functionLike: boolean; value: string; wrapsItself: boolean }
  | { kind: 'include'; quote: string; spec: string; line: number }
  | { kind: 'branch'; op: string; expression: string; guard: boolean; line: number }
  | { kind: 'once'; line: number };
type Event = { line: number; defined: Truth };
type Timeline = { events: Map<string, Event[]>; cutoff: number };
type FileSummary = {
  events: FileEvent[];
  /** Standard whole-file `#ifndef GUARD` / `#define GUARD` macro name, if detected. */
  includeGuard: string | null;
  /** Function-like macros defined unconditionally (outside `#if` except own include guard), not self-wrapping, and not `#undef`'d in this file. */
  unconditionalFnMacros: ReadonlySet<string>;
  /** All macro names `#define`'d or `#undef`'d in this file. */
  touchedMacros: ReadonlySet<string>;
  /** All macro names `#undef`'d anywhere in this file. */
  undefs: ReadonlySet<string>;
  /** Earliest `#include` line in this file (Infinity if none). */
  firstIncludeLine: number;
};
type Cache = {
  summaries: Map<string, FileSummary>;
  includes: Map<string, string | null>;
  /** `${language}\0${normalizedSpec}` -> resolved indexed file path (or null) for dir-independent `#include`s. */
  specIncludes: Map<string, string | null>;
  byBasename: Map<string, string[]> | null;
  /** Memoized transitive `#undef` sets per file (post-order DFS over `cppDirectIncludedFiles`). */
  transitiveUndefs: Map<string, ReadonlySet<string>>;
  roots: Map<string, Timeline>;
};

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

const memo = new WeakMap<ResolutionContext, Cache>();
const ROOT_TIMELINE_CAP = 256;
const WALK_EVENT_BUDGET = 40_000;
const NO_CUTS: string[] = [];

const CPP_FUNCTION_MACRO_SIG = /^\s*#\s*define\s+(?:\/\*[\s\S]*?\*\/\s*)*[A-Za-z_]\w*(?:\\\r?\n)*\(/;
const CPP_DEFINE_SIG = /^\s*#\s*define\b/;

const and = (a: Truth, b: Truth): Truth =>
  a === false || b === false ? false : a === true && b === true ? true : undefined;
const or = (a: Truth, b: Truth): Truth =>
  a === true || b === true ? true : a === false && b === false ? false : undefined;
const not = (a: Truth): Truth => (a === undefined ? undefined : !a);

export function clearCppMacroVisibility(context: ResolutionContext): void {
  memo.delete(context);
}

/** True when a node represents a `#define` macro (function-like or object-like). */
export function isCppMacroNode(n: { kind: string; signature?: string }): boolean {
  return n.kind === 'macro' || (n.kind === 'constant' && CPP_DEFINE_SIG.test(n.signature ?? ''));
}

/** True when a node represents a function-like `#define NAME(...)` macro. */
function isFunctionLikeMacroNode(n: { kind: string; signature?: string }): boolean {
  if (!isCppMacroNode(n)) return false;
  return CPP_FUNCTION_MACRO_SIG.test(n.signature ?? '');
}

/**
 * Is this C/C++ bare `calls` ref a function-like macro expansion visible at
 * the call site? Returns true when:
 *  - the index knows the name as a function-like `#define` macro AND either
 *    no non-macro node shares the name (prevents case-insensitive fuzzy matches
 *    such as `SWAP` -> `swap`), or
 *  - walking the translation unit's `#include` / `#ifdef` / `#define` / `#undef`
 *    timeline proves the function-like macro is definitely active at `ref.line`.
 */
export function isVisibleCppMacro(ref: UnresolvedRef, context: ResolutionContext): boolean {
  if (ref.language !== 'c' && ref.language !== 'cpp') return false;
  if (ref.referenceKind !== 'calls' || !/^\w+$/.test(ref.referenceName)) return false;

  const sameName = context.getNodesByName(ref.referenceName);
  const fnMacros = sameName.filter(isFunctionLikeMacroNode);
  if (fnMacros.length === 0) return false;
  if (!sameName.some((n) => !isCppMacroNode(n))) return true;
  // Fast skip: if none of the files declaring this function-like macro are
  // `ref.filePath` itself or transitively `#include`d by `ref.filePath`, the
  // macro cannot be visible here — skip the expensive preprocessor TU walk.
  let reachable = false;
  for (const m of fnMacros) {
    if (m.filePath === ref.filePath || cppIncluders(m.filePath, context).has(ref.filePath)) {
      reachable = true;
      break;
    }
  }
  if (!reachable) return false;

  const cache = cacheFor(context);

  // Fast path: if `ref.filePath` itself does not `#define`/`#undef` this macro,
  // no transitively included header `#undef`s it, and at least one transitively
  // included header defines it unconditionally (not self-wrapping) before
  // `ref.line` (via top-of-file includes), it is definitely visible — skip
  // walking the full preprocessor timeline of all 500+ headers.
  const rootSummary = summarize(ref.filePath, context, cache);
  if (
    !rootSummary.touchedMacros.has(ref.referenceName) &&
    rootSummary.firstIncludeLine < ref.line
  ) {
    let unconditionallyDefined = false;
    for (const m of fnMacros) {
      if (m.filePath === ref.filePath) continue;
      if (!cppIncluders(m.filePath, context).has(ref.filePath)) continue;
      if (summarize(m.filePath, context, cache).unconditionalFnMacros.has(ref.referenceName)) {
        unconditionallyDefined = true;
        break;
      }
    }
    if (
      unconditionallyDefined &&
      !transitiveUndefsOf(ref.filePath, context, cache).has(ref.referenceName)
    ) {
      return true;
    }
  }

  const rootKey = `${ref.language}\0${ref.filePath}`;
  let timeline = cache.roots.get(rootKey);
  if (!timeline) {
    timeline = walkTranslationUnit(ref.filePath, ref.language, context, cache);
    if (cache.roots.size >= ROOT_TIMELINE_CAP) {
      cache.roots.delete(cache.roots.keys().next().value!);
    }
    cache.roots.set(rootKey, timeline);
  }
  if (ref.line >= timeline.cutoff) return false;
  const before = (timeline.events.get(ref.referenceName) ?? []).filter((e) => e.line <= ref.line);
  return before.length > 0 && before[before.length - 1]!.defined === true;
}

function cacheFor(context: ResolutionContext): Cache {
  let cache = memo.get(context);
  if (!cache) {
    cache = {
      summaries: new Map(),
      includes: new Map(),
      specIncludes: new Map(),
      byBasename: null,
      transitiveUndefs: new Map(),
      roots: new Map(),
    };
    memo.set(context, cache);
  }
  return cache;
}

/** Post-order memoized set of all `#undef` macro names reachable from `filePath`. */
function transitiveUndefsOf(
  filePath: string,
  context: ResolutionContext,
  cache: Cache,
): ReadonlySet<string> {
  const hit = cache.transitiveUndefs.get(filePath);
  if (hit) return hit;
  const inProgress = new Set<string>();
  const resolveNode = (file: string, isRoot: boolean): ReadonlySet<string> => {
    const cached = cache.transitiveUndefs.get(file);
    if (cached) return cached;
    if (inProgress.has(file)) return EMPTY_STRING_SET;
    inProgress.add(file);

    const own = summarize(file, context, cache).undefs;
    let merged: Set<string> | null = own.size > 0 ? new Set(own) : null;
    let sawCycle = false;

    for (const target of cppDirectIncludedFiles(file, context)) {
      if (inProgress.has(target)) {
        sawCycle = true;
        continue;
      }
      const child = resolveNode(target, false);
      if (child.size === 0) continue;
      merged ??= new Set();
      for (const name of child) merged.add(name);
    }

    inProgress.delete(file);
    const result: ReadonlySet<string> = merged ?? EMPTY_STRING_SET;
    if (isRoot || !sawCycle) cache.transitiveUndefs.set(file, result);
    return result;
  };
  return resolveNode(filePath, true);
}

/** Blank C++ raw string literals (`R"delim(...)delim"`) preserving newlines. */
function maskRawStrings(source: string): string {
  if (source.indexOf('R"') === -1) return source;
  const re = /\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|\b(?:u8|[LuU])?R"([^ \t\v\f\r\n()\\]{0,16})\(|"(?:\\[\s\S]|[^"\\])*(?:"|$)|(?<!\w)(?:u8|[LuU])?'(?:\\[\s\S]|[^'\\])*(?:'|$)/g;
  const parts: string[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source)) !== null) {
    if (m[1] === undefined) continue;
    const closer = `)${m[1]}"`;
    const close = source.indexOf(closer, re.lastIndex);
    const end = close < 0 ? source.length : close + closer.length;
    parts.push(source.slice(last, m.index), source.slice(m.index, end).replace(/[^\r\n]/g, ' '));
    last = re.lastIndex = end;
  }
  if (last === 0) return source;
  parts.push(source.slice(last));
  return parts.join('');
}

function summarize(file: string, context: ResolutionContext, cache: Cache): FileSummary {
  const cached = cache.summaries.get(file);
  if (cached) return cached;
  const events: FileEvent[] = [];
  const raw = context.scanFile ? context.scanFile(file) : context.readFile(file);
  const lines = directiveLines(raw ?? '');
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i]!;
    const branch = text.match(/^\s*#\s*(ifdef|ifndef|if|elif|else|endif)\b(.*)$/);
    if (branch) {
      events.push({
        kind: 'branch',
        op: branch[1]!,
        expression: branch[2]!,
        guard: guardsItself(lines, i, branch[1]!, branch[2]!),
        line: i + 1,
      });
      continue;
    }
    const directive = text.match(/^\s*#\s*(define|undef)\s+(\w+)(\(?)/);
    if (directive) {
      events.push({
        kind: directive[1] as 'define' | 'undef',
        name: directive[2]!,
        line: i + 1,
        functionLike: directive[3] === '(',
        value: text.slice(directive[0].length),
        wrapsItself: directive[3] === '(' && callsItself(lines, i, directive[2]!),
      });
      continue;
    }
    const include = text.match(/^\s*#\s*include\s*([<"])([^>"]+)[>"]/);
    if (include) events.push({ kind: 'include', quote: include[1]!, spec: include[2]!, line: i + 1 });
    if (/^\s*#\s*pragma\s+once\b/.test(text)) events.push({ kind: 'once', line: i + 1 });
  }
  // Detect standard whole-file include guard (`#ifndef X_H` / `#define X_H` ... `#endif` as last event)
  // so repeated inclusions of already-guarded headers skip in O(1) without re-walking every event.
  let includeGuard: string | null = null;
  const firstEv = events[0];
  const secondEv = events[1];
  const lastEv = events[events.length - 1];
  if (
    events.length >= 3 &&
    firstEv?.kind === 'branch' &&
    firstEv.guard &&
    secondEv?.kind === 'define' &&
    lastEv?.kind === 'branch' &&
    lastEv.op === 'endif'
  ) {
    let depth = 0;
    let closedEarly = false;
    for (let k = 0; k < events.length - 1; k++) {
      const ev = events[k]!;
      if (ev.kind !== 'branch') continue;
      if (ev.op === 'if' || ev.op === 'ifdef' || ev.op === 'ifndef') depth++;
      else if (ev.op === 'endif') {
        depth--;
        if (depth <= 0) {
          closedEarly = true;
          break;
        }
      }
    }
    if (!closedEarly && depth === 1) {
      includeGuard = secondEv.name;
    }
  }
  let unconditional: Set<string> | null = null;
  let touched: Set<string> | null = null;
  let undefs: Set<string> | null = null;
  let firstIncludeLine = Infinity;
  let branchDepth = 0;
  const guardDepth = includeGuard ? 1 : 0;
  for (const ev of events) {
    if (ev.kind === 'branch') {
      if (ev.op === 'if' || ev.op === 'ifdef' || ev.op === 'ifndef') branchDepth++;
      else if (ev.op === 'endif') branchDepth = Math.max(0, branchDepth - 1);
      continue;
    }
    if (ev.kind === 'include') {
      if (ev.line < firstIncludeLine) firstIncludeLine = ev.line;
      continue;
    }
    if (ev.kind === 'define') {
      touched ??= new Set();
      touched.add(ev.name);
      if (ev.functionLike && !ev.wrapsItself && branchDepth <= guardDepth) {
        unconditional ??= new Set();
        unconditional.add(ev.name);
      }
    } else if (ev.kind === 'undef') {
      touched ??= new Set();
      touched.add(ev.name);
      undefs ??= new Set();
      undefs.add(ev.name);
      unconditional?.delete(ev.name);
    }
  }
  const summary: FileSummary = {
    events,
    includeGuard,
    unconditionalFnMacros: unconditional ?? EMPTY_STRING_SET,
    touchedMacros: touched ?? EMPTY_STRING_SET,
    undefs: undefs ?? EMPTY_STRING_SET,
    firstIncludeLine,
  };
  cache.summaries.set(file, summary);
  return summary;
}

export function directiveLines(source: string): string[] {
  const out: string[] = [];
  let inBlock = false;
  for (const raw of maskRawStrings(source).split(/\r?\n/)) {
    let text = raw;
    if (inBlock) {
      const end = text.indexOf('*/');
      if (end < 0) {
        out.push('');
        continue;
      }
      text = text.slice(end + 2);
      inBlock = false;
    }
    const directive = /^\s*#/.test(text);
    // Non-directive lines that cannot start a block comment need no char-by-char scan.
    if (!directive && !text.includes('/*')) {
      out.push(raw);
      continue;
    }
    let kept = '';
    let quote = '';
    for (let i = 0; i < text.length; i++) {
      const c = text[i]!;
      if (quote) {
        if (c === '\\') i++;
        else if (c === quote) quote = '';
        continue;
      }
      if (c === '"' || c === "'") {
        quote = c;
        continue;
      }
      if (c === '/' && text[i + 1] === '/') {
        kept = text.slice(0, i);
        break;
      }
      if (c === '/' && text[i + 1] === '*') {
        const end = text.indexOf('*/', i + 2);
        if (end < 0) {
          inBlock = true;
          kept = text.slice(0, i);
          break;
        }
        text = text.slice(0, i) + ' ' + text.slice(end + 2);
        i--;
        continue;
      }
    }
    out.push(directive ? kept || text : raw);
  }
  return out;
}

function callsItself(lines: string[], index: number, name: string): boolean {
  let text = lines[index]!;
  for (let j = index; /\\\s*$/.test(lines[j]!) && j + 1 < lines.length; j++) text += ' ' + lines[j + 1]!;
  const body = text.slice(text.indexOf('(') + 1);
  return new RegExp(`(?:\\b${name}\\s*\\(|\\(\\s*${name}\\s*\\)\\s*\\()`).test(body);
}

function guardsItself(lines: string[], index: number, op: string, expression: string): boolean {
  const name =
    op === 'ifndef'
      ? expression.trim()
      : expression.match(/^\s*!\s*defined\s*(?:\(\s*(\w+)\s*\)|(\w+))\s*$/)?.slice(1).find(Boolean);
  if (!name || !/^\w+$/.test(name)) return false;
  for (let j = index + 1; j < lines.length; j++) {
    const text = lines[j]!;
    if (!/^\s*#/.test(text)) continue;
    return new RegExp(`^\\s*#\\s*define\\s+${name}(?:\\s*$|\\()`).test(text);
  }
  return false;
}

function resolveInclude(
  file: string,
  quote: string,
  spec: string,
  language: UnresolvedRef['language'],
  context: ResolutionContext,
  cache: Cache
): string | null {
  const normalized = spec.replace(/\\/g, '/').replace(/\/+/g, '/');
  // Fast path 1: same-directory `"foo.h"` hit via O(1) `fileExists`.
  if (quote === '"' && !normalized.startsWith('.') && !normalized.includes('..')) {
    const slash = file.lastIndexOf('/');
    const dir = slash >= 0 ? file.slice(0, slash + 1) : '';
    if (context.fileExists(dir + normalized)) return dir + normalized;

    // Fast path 2: dir-independent cache + basename suffix lookup avoids calling
    // `resolveImportPath` (`fs.realpathSync`) on every new `.cpp` file for `-I` headers.
    const specKey = `${language}\0${normalized}`;
    const specHit = cache.specIncludes.get(specKey);
    if (specHit !== undefined) return specHit;
    if (context.fileExists(normalized)) {
      cache.specIncludes.set(specKey, normalized);
      return normalized;
    }
    if (!cache.byBasename) {
      cache.byBasename = new Map();
      for (const f of context.getAllFiles()) {
        const nf = f.replace(/\\/g, '/');
        const base = nf.slice(nf.lastIndexOf('/') + 1);
        const list = cache.byBasename.get(base);
        if (list) list.push(nf);
        else cache.byBasename.set(base, [nf]);
      }
    }
    if (cache.byBasename.size > 0) {
      const base = normalized.slice(normalized.lastIndexOf('/') + 1);
      const pool = cache.byBasename.get(base);
      const suffix = '/' + normalized;
      const matches = pool ? pool.filter((f) => f === normalized || f.endsWith(suffix)) : [];
      if (matches.length === 1) {
        cache.specIncludes.set(specKey, matches[0]!);
        return matches[0]!;
      }
      if (matches.length === 0) {
        cache.specIncludes.set(specKey, null);
        return null;
      }
    }
  } else if (quote === '<' && !normalized.startsWith('.') && !normalized.includes('..')) {
    const specKey = `${language}\0<\0${normalized}`;
    const specHit = cache.specIncludes.get(specKey);
    if (specHit !== undefined) return specHit;
    if (!cache.byBasename) {
      cache.byBasename = new Map();
      for (const f of context.getAllFiles()) {
        const nf = f.replace(/\\/g, '/');
        const base = nf.slice(nf.lastIndexOf('/') + 1);
        const list = cache.byBasename.get(base);
        if (list) list.push(nf);
        else cache.byBasename.set(base, [nf]);
      }
    }
    if (cache.byBasename.size > 0) {
      const base = normalized.slice(normalized.lastIndexOf('/') + 1);
      const pool = cache.byBasename.get(base);
      const suffix = '/' + normalized;
      const matches = pool ? pool.filter((f) => f === normalized || f.endsWith(suffix)) : [];
      if (matches.length === 1) {
        cache.specIncludes.set(specKey, matches[0]!);
        return matches[0]!;
      }
      if (matches.length === 0) {
        cache.specIncludes.set(specKey, null);
        return null;
      }
    }
  }

  const key = `${language}\0${file}\0${quote}${spec}`;
  const cached = cache.includes.get(key);
  if (cached !== undefined) return cached;
  const local = path.posix.normalize(path.posix.join(path.posix.dirname(file), normalized));
  let target =
    quote === '"' && !local.startsWith('../') && !path.posix.isAbsolute(local) && context.fileExists(local)
      ? local
      : resolveImportPath(spec, file, language, context);
  cache.includes.set(key, target);
  return target;
}

function walkTranslationUnit(
  rootFile: string,
  language: UnresolvedRef['language'],
  context: ResolutionContext,
  cache: Cache
): Timeline {
  const timeline = new Map<string, Event[]>();
  const definitions = new Map<string, { defined: Truth; value: Truth; macro: Truth }>();
  const scanning = new Set<string>();
  const macroNames = new Set<string>();
  const once = new Map<string, Truth>();
  const guardedUnderUnknown = new Set<string>();
  let version = 0;
  const cuts: string[] = [];
  const visits = new Map<string, { inherited: Truth; start: number; end: number; cuts: string[] }>();
  let budget = WALK_EVENT_BUDGET;
  let cutoff = Infinity;

  const condition = (expression: string): Truth => {
    const text = expression.trim();
    if (/^(?:0x[\da-f]+|\d+)[uUlL]*$/i.test(text)) return Number(text.replace(/[uUlL]+$/, '')) !== 0;
    const def = text.match(/^(!)?\s*defined\s*(?:\(\s*(\w+)\s*\)|(\w+))$/);
    if (def) {
      const known = definitions.get(def[2] ?? def[3]!)?.defined;
      return def[1] ? not(known) : known;
    }
    return /^\w+$/.test(text) ? definitions.get(text)?.value : undefined;
  };

  const scan = (file: string, inherited: Truth, includeLine?: number): void => {
    if (inherited === false || once.get(file) === true || cutoff !== Infinity) return;
    if (inherited === undefined && (once.has(file) || guardedUnderUnknown.has(file))) return;
    if (scanning.has(file)) {
      cuts.push(file);
      return;
    }
    const seen = visits.get(file);
    if (
      seen && seen.inherited === inherited && seen.start === seen.end && seen.end === version &&
      seen.cuts.every((c) => scanning.has(c))
    ) {
      cuts.push(...seen.cuts);
      return;
    }
    const summary = summarize(file, context, cache);
    if (summary.includeGuard) {
      const guardDef = definitions.get(summary.includeGuard)?.defined;
      if (guardDef === true) return;
      if (inherited === undefined && guardedUnderUnknown.has(file)) return;
      if (inherited === undefined) guardedUnderUnknown.add(file);
    }
    const start = version;
    const firstCut = cuts.length;
    scanning.add(file);
    let active: Truth = inherited;
    const frames: Array<{ parent: Truth; taken: Truth }> = [];
    for (const ev of summary.events) {
      const line = includeLine ?? ev.line;
      if (cutoff === Infinity && --budget < 0) cutoff = line;
      if (cutoff !== Infinity) break;
      if (ev.kind === 'branch') {
        if (ev.op === 'if' || ev.op === 'ifdef' || ev.op === 'ifndef') {
          const known = definitions.get(ev.expression.trim())?.defined;
          let selected = ev.op === 'if' ? condition(ev.expression) : ev.op === 'ifndef' ? not(known) : known;
          if (selected === undefined && ev.guard) selected = true;
          frames.push({ parent: active, taken: selected });
          active = and(active, selected);
        } else if (ev.op === 'endif') {
          active = frames.pop()?.parent ?? inherited;
        } else {
          const frame = frames[frames.length - 1];
          if (frame) {
            const test = ev.op === 'else' ? true : condition(ev.expression);
            active = and(frame.parent, and(not(frame.taken), test));
            frame.taken = or(frame.taken, test);
          }
        }
        continue;
      }
      if (active === false) continue;
      if (ev.kind === 'once') {
        const next = or(once.get(file) ?? false, active);
        if (next !== (once.get(file) ?? false)) version++;
        once.set(file, next);
        continue;
      }
      if (ev.kind === 'include') {
        const target = resolveInclude(file, ev.quote, ev.spec, language, context, cache);
        if (target) scan(target, active, line);
        continue;
      }
      const prior = definitions.get(ev.name);
      const defining = ev.kind === 'define';
      const macro = defining && ev.functionLike && !ev.wrapsItself;
      const now = active === true ? macro : prior?.macro === macro ? macro : undefined;
      const next = {
        defined: defining ? or(prior?.defined, active) : and(prior?.defined, not(active)),
        value: defining && active === true ? condition(ev.value) : undefined,
        macro: now,
      };
      if (next.defined !== prior?.defined || next.value !== prior?.value || next.macro !== prior?.macro) version++;
      definitions.set(ev.name, next);
      if (ev.functionLike && !macroNames.has(ev.name)) {
        macroNames.add(ev.name);
        version++;
      }
      if (macroNames.has(ev.name)) {
        const events = timeline.get(ev.name) ?? [];
        events.push({ line, defined: now });
        timeline.set(ev.name, events);
      }
    }
    scanning.delete(file);
    const own = cuts.length > firstCut ? [...new Set(cuts.splice(firstCut))] : NO_CUTS;
    cuts.push(...own);
    visits.set(file, { inherited, start, end: version, cuts: own });
  };

  scan(rootFile, true);
  return { events: timeline, cutoff };
}
