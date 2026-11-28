/**
 * C/C++ function-pointer dispatch synthesis (#932, #991).
 *
 * Bridges indirect dispatch through struct fn-pointer fields, macro-built
 * registration tables, field←field hook propagation, and bare arrays of
 * function pointers into `provenance: 'heuristic'` (`synthesizedBy: 'fn-pointer-dispatch'`)
 * `calls` edges.
 *
 * Fuse-then-link architecture: sweeps every C/C++ file ONCE with survival
 * filters, then links struct layouts, registrations, propagations, and
 * dispatch sites using bounded LRU caches and non-evicting `scanFile` reads.
 */
import * as path from 'node:path';
import { getHeapStatistics } from 'node:v8';
import type { Edge, Node } from '../types';
import type { QueryBuilder } from '../db/queries';
import type { ResolutionContext } from './types';
import { LRUCache } from './lru-cache';
import { stripCommentsForRegex } from './strip-comments';

const C_CPP_EXT = /\.(c|h|cc|cpp|cxx|hpp|hh|hxx|cppm|ipp|inl|tcc)$/i;
const FN_KINDS = new Set(['function', 'method']);
const FANOUT_CAP = 300;
/** Skip extreme generated mega-blobs (> 16 MiB) while still covering 5–7 MiB telecom/emulator sources (e.g. ocl_CTRA.c). */
const MAX_SCAN_FILE_BYTES = 16 * 1024 * 1024;
/** Never retain multi-MiB stripped sources inside `srcCacheMap`; scan once and let V8 reclaim immediately. */
const MAX_CACHED_FILE_CHARS = 512 * 1024;

interface FieldInfo {
  name: string;
  index: number;
  isFnPtr: boolean;
  type: string;
}

interface RawFieldDecl {
  name: string | null;
  index: number;
  ptr: boolean;
  type: string;
}

function sliceLinesPre(lines: string[], startLine?: number, endLine?: number): string {
  if (!startLine) return '';
  return lines.slice(startLine - 1, endLine ?? startLine).join('\n');
}

function matchBrace(src: string, open: number): number {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitTopLevel(body: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (c === '{' || c === '(' || c === '[') depth++;
    else if (c === '}' || c === ')' || c === ']') depth--;
    else if (c === sep && depth === 0) {
      out.push(body.slice(start, i));
      start = i + 1;
    }
  }
  out.push(body.slice(start));
  return out;
}

function matchParen(src: string, open: number): number {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === '(') depth++;
    else if (c === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

interface MacroDef {
  params: string[];
  expansion: string;
}

function parseFunctionMacros(stripped: string): Map<string, MacroDef> {
  const out = new Map<string, MacroDef>();
  if (!stripped.includes('#define') && !stripped.includes('# define')) return out;
  const joined = stripped.replace(/\\\r?\n/g, ' ');
  const RE = /^[ \t]*#[ \t]*define[ \t]+(\w+)\(([^)]*)\)\s+(.+)$/gm;
  let m: RegExpExecArray | null;
  while ((m = RE.exec(joined))) {
    const params = m[2]!.split(',').map((p) => p.trim()).filter(Boolean);
    if (params.some((p) => p === '...' || p.endsWith('...'))) continue;
    out.set(m[1]!, { params, expansion: m[3]!.trim() });
  }
  return out;
}

function parseObjectMacros(stripped: string): Map<string, string> {
  const out = new Map<string, string>();
  if (!stripped.includes('#define') && !stripped.includes('# define')) return out;
  const joined = stripped.replace(/\\\r?\n/g, ' ');
  const RE = /^[ \t]*#[ \t]*define[ \t]+(\w+)[ \t]+(\S[^\n]*)$/gm;
  let m: RegExpExecArray | null;
  while ((m = RE.exec(joined))) out.set(m[1]!, m[2]!.trim());
  return out;
}

function parseDefinedNames(stripped: string): Set<string> {
  const out = new Set<string>();
  if (!stripped.includes('#define') && !stripped.includes('# define')) return out;
  const RE = /^[ \t]*#[ \t]*define[ \t]+(\w+)/gm;
  let m: RegExpExecArray | null;
  while ((m = RE.exec(stripped))) out.add(m[1]!);
  return out;
}

function evalConditionals(text: string, defined: Set<string>): string {
  if (!/#\s*if/.test(text)) return text;
  const lines = text.split('\n');
  const stack: { parentActive: boolean; active: boolean; taken: boolean }[] = [];
  const activeNow = (): boolean => (stack.length === 0 ? true : stack[stack.length - 1]!.active);
  const condDefined = (expr: string): boolean | null => {
    let mm = expr.match(/^defined\s*\(?\s*(\w+)\s*\)?$/);
    if (mm) return defined.has(mm[1]!);
    mm = expr.match(/^!\s*defined\s*\(?\s*(\w+)\s*\)?$/);
    if (mm) return !defined.has(mm[1]!);
    return null;
  };
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i]!.trim();
    let mm: RegExpMatchArray | null;
    if ((mm = t.match(/^#\s*ifdef\s+(\w+)/))) {
      const pa = activeNow();
      const cond = defined.has(mm[1]!);
      stack.push({ parentActive: pa, active: pa && cond, taken: cond });
      lines[i] = '';
      continue;
    }
    if ((mm = t.match(/^#\s*ifndef\s+(\w+)/))) {
      const pa = activeNow();
      const cond = !defined.has(mm[1]!);
      stack.push({ parentActive: pa, active: pa && cond, taken: cond });
      lines[i] = '';
      continue;
    }
    if ((mm = t.match(/^#\s*if\s+(.+)$/))) {
      const pa = activeNow();
      const c = condDefined(mm[1]!.trim());
      const cond = c === null ? true : c;
      stack.push({ parentActive: pa, active: pa && cond, taken: cond });
      lines[i] = '';
      continue;
    }
    if (/^#\s*elif\b/.test(t) || /^#\s*else\b/.test(t)) {
      const top = stack[stack.length - 1];
      if (top) { top.active = top.parentActive && !top.taken; top.taken = true; }
      lines[i] = '';
      continue;
    }
    if (/^#\s*endif\b/.test(t)) {
      stack.pop();
      lines[i] = '';
      continue;
    }
    if (!activeNow()) lines[i] = '';
  }
  return lines.join('\n');
}

function resolveTypeName(name: string, objEnv: Map<string, string> | undefined): string {
  let n = name;
  for (let i = 0; objEnv && i < 5; i++) {
    const v = objEnv.get(n);
    const t = v?.trim().match(/^(?:(?:struct|union)\s+)?(\w+)$/);
    if (!t) break;
    n = t[1]!;
  }
  return n;
}

function substituteMacro(def: MacroDef, args: string[]): string {
  const map = new Map<string, string>();
  def.params.forEach((p, i) => map.set(p, args[i] ?? ''));
  return def.expansion.replace(/\b\w+\b/g, (tok) => (map.has(tok) ? map.get(tok)! : tok));
}

function expandMacroCalls(text: string, env: Map<string, MacroDef>): string {
  if (env.size === 0 || !text.includes('(')) return text;
  let out = text;
  for (let pass = 0; pass < 6; pass++) {
    let changed = false;
    const RE = /\b(\w+)\s*\(/g;
    let m: RegExpExecArray | null;
    while ((m = RE.exec(out))) {
      const def = env.get(m[1]!);
      if (!def) continue;
      const open = m.index + m[0].length - 1;
      const close = matchParen(out, open);
      if (close < 0) continue;
      const args = splitTopLevel(out.slice(open + 1, close), ',').map((a) => a.trim());
      out = out.slice(0, m.index) + substituteMacro(def, args) + out.slice(close + 1);
      changed = true;
      break;
    }
    if (!changed) break;
  }
  return out;
}

const FNPTR_DECL_RE = /\(\s*(?:\w+\s+)*\*\s*(\w+)\s*\)\s*\(/;
const FNPTR_TYPEDEF_RE = /\btypedef\b[^;{}]*?\(\s*(?:\w+\s+)*\*\s*(\w+)\s*\)\s*\(/g;
const FNTYPE_TYPEDEF_STMT_RE = /\btypedef\b([^;{}]*);/g;
const C_TYPE_KEYWORDS = new Set([
  'void', 'int', 'char', 'short', 'long', 'unsigned', 'signed', 'float', 'double',
  'const', 'struct', 'union', 'enum', 'static', 'volatile', 'register', 'inline',
  'return', 'goto', 'case', 'sizeof', 'typeof', 'else', 'typedef', 'extern', 'auto',
  'decltype', 'alignof', 'alignas', '__typeof__', '__typeof', '__attribute__', '__declspec',
  'bool', 'size_t', 'ssize_t', 'ptrdiff_t', 'intptr_t', 'uintptr_t',
  'int8_t', 'int16_t', 'int32_t', 'int64_t', 'uint8_t', 'uint16_t', 'uint32_t', 'uint64_t',
]);
const FNTYPE_PAREN_NAME_RE = /\(\s*([A-Za-z_]\w*)\s*\)\s*\([^()]*\)\s*$/;
const FNTYPE_BARE_NAME_RE = /\b([A-Za-z_]\w*)\s*\([^()]*\)\s*$/;
const NON_FN_IDENTIFIERS = new Set([
  'NULL', 'nullptr', 'VOS_NULL_PTR', 'VOS_NULL', 'true', 'false', 'TRUE', 'FALSE',
]);
const LOCAL_VAR_DECL_RE = /(?:(?:struct|union)\s+)?(\w+)\s*(?:\*\s*)*\b(\w+)\b\s*(?:[,)=;]|\[)/g;
const COND_TESTED_RE = /^[ \t]*#[ \t]*(?:if(?:n?def)?[ \t]+(\w+)|(?:el)?if\b([^\n]*))/gm;
const DEFINED_ARG_RE = /\bdefined\s*\(?\s*(\w+)\s*\)?/g;
/** Cap in-memory stripped C/C++ source cache strictly inside V8 heap headroom (never OS RAM). */
const MAX_SRC_CACHE_BYTES = 96 * 1024 * 1024;
const MAX_SRC_CACHE_FILES = 1024;
const INCLUDE_RE = /#[ \t]*include[ \t]+"([^"\n]+)"/g;
const INCLUDABLE_EXT = /\.(def|inc|h|hh|hpp|hxx|c|cc|cpp|cxx|ipp|tcc|tbl)$/i;
const OBJ_ALIAS_RE = /^[ \t]*#[ \t]*define[ \t]+(\w+)[ \t]+(?:(?:struct|union)[ \t]+)*[A-Za-z_]\w*[ \t\r]*$/gm;
const INLINE_STRUCT_RE = /\b(?:struct|union)\s+(\w+)\s*\{/g;
// Punctuation-anchored scanners (10–38x faster in V8 Irregexp than leading `\w+`):
const EQ_BRACE_RE = /=\s*\{/g;
const INIT_HDR_RE =
  /^(?:(?:static|const|extern|register|volatile)\s+)*(?:(?:struct|union)\s+)?(\w+)\s+(\w+)\s*(\[[^\]]*\])?$/;
const ARRAY_TABLE_HDR_RE =
  /^(?:(?:static|const|extern|register|volatile)\s+)*(\w+)\s+(\*\s*)?(\w+)\s*\[[^\]]*\]$/;
const DISPATCH_ANCHOR_RE = /(?:->|\.)\s*([A-Za-z_]\w*)\s*\)?\s*\(/g;
const ARRAY_DISPATCH_ANCHOR_RE = /\[[^\][]*\]\s*\)?\s*\(/g;
const FIELD_ASSIGN_ANCHOR_RE = /(?:->|\.)\s*(\w+)\s*=\s*(\w+)\s*(?:->|\.)\s*(\w+)/g;

function isIdentCharCode(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

function isSpaceCode(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12;
}

function extractIdentBefore(src: string, idx: number): string {
  let end = idx;
  while (end > 0 && isSpaceCode(src.charCodeAt(end - 1))) end--;
  let start = end;
  while (start > 0 && isIdentCharCode(src.charCodeAt(start - 1))) start--;
  return start < end ? src.slice(start, end) : '';
}

function extractBaseChainBefore(src: string, dotOrArrowIdx: number): string {
  let end = dotOrArrowIdx;
  while (end > 0 && isSpaceCode(src.charCodeAt(end - 1))) end--;
  let cur = end;
  for (let segs = 0; segs < 8 && cur > 0; segs++) {
    if (src.charCodeAt(cur - 1) === 93 /* ] */) {
      let depth = 1;
      let k = cur - 2;
      while (k >= 0 && depth > 0) {
        const c = src.charCodeAt(k);
        if (c === 93) depth++;
        else if (c === 91) depth--;
        k--;
      }
      if (depth !== 0) break;
      cur = k + 1;
      while (cur > 0 && isSpaceCode(src.charCodeAt(cur - 1))) cur--;
    }
    const idEnd = cur;
    while (cur > 0 && isIdentCharCode(src.charCodeAt(cur - 1))) cur--;
    if (cur === idEnd) break;
    let sep = cur;
    while (sep > 0 && isSpaceCode(src.charCodeAt(sep - 1))) sep--;
    if (sep >= 2 && src.charCodeAt(sep - 2) === 45 /* - */ && src.charCodeAt(sep - 1) === 62 /* > */) {
      cur = sep - 2;
      while (cur > 0 && isSpaceCode(src.charCodeAt(cur - 1))) cur--;
      continue;
    }
    if (sep >= 1 && src.charCodeAt(sep - 1) === 46 /* . */) {
      cur = sep - 1;
      while (cur > 0 && isSpaceCode(src.charCodeAt(cur - 1))) cur--;
      continue;
    }
    break;
  }
  return cur < end ? src.slice(cur, end).trim() : '';
}

function extractInitHeaderBefore(src: string, eqIdx: number): string {
  const floor = Math.max(0, eqIdx - 200);
  let i = eqIdx - 1;
  while (i >= floor) {
    const c = src.charCodeAt(i);
    if (c === 59 /* ; */ || c === 123 /* { */ || c === 125 /* } */) {
      i++;
      break;
    }
    if (c === 10 /* \n */) {
      // Stop right after a preprocessor directive line (e.g. `#ifdef FOO\n`).
      let lineStart = i - 1;
      while (lineStart >= floor && src.charCodeAt(lineStart) !== 10) lineStart--;
      let p = lineStart + 1;
      while (p < i && (src.charCodeAt(p) === 32 || src.charCodeAt(p) === 9)) p++;
      if (p < i && src.charCodeAt(p) === 35 /* # */) {
        i++;
        break;
      }
    }
    i--;
  }
  const start = i < floor ? floor : i;
  return src.slice(start, eqIdx).trim();
}

interface FileFacts {
  initTokens: string[] | null;
  arrayElems: string[] | null;
  inlinePtr: boolean;
  inlineTypes: string[] | null;
  dPairs: string[] | null;
  dispatchFields: string[] | null;
  arrayDispatchNames: string[] | null;
  includes: string[];
}

const NO_INCLUDES: string[] = [];

const yieldEventLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

export async function cFnPointerDispatchEdges(
  queries: QueryBuilder,
  ctx: ResolutionContext,
): Promise<Edge[]> {
  let scannedFiles = 0;
  const files = ctx.getAllFiles().filter((f) => C_CPP_EXT.test(f));
  if (files.length === 0) return [];

  const tick = async (): Promise<void> => {
    if ((++scannedFiles & 15) === 0) await yieldEventLoop();
  };

  const tStart = Date.now();
  const timingOn = !!process.env.CODEGRAPH_SYNTH_TIMINGS;
  const readRaw = (file: string): string | null =>
    ctx.scanFile ? ctx.scanFile(file) : ctx.readFile(file);

  // Bound stripped-source cache strictly by V8 heap headroom, NOT OS free RAM.
  // Caching 30k+ stripped files on a 64 GiB host previously filled the 4 GiB V8
  // heap, causing Major-GC thrashing and triggering heap-headroom synthesis abort.
  const heap = getHeapStatistics();
  const v8Headroom = Math.max(0, heap.heap_size_limit - heap.used_heap_size);
  const srcByteBudget = Math.min(MAX_SRC_CACHE_BYTES, Math.floor(v8Headroom * 0.1));
  const srcCacheMap = new Map<string, string>();
  let srcCacheBytes = 0;
  const putSrcCache = (file: string, s: string): void => {
    if (
      srcByteBudget < 4 * 1024 * 1024 ||
      s.length === 0 ||
      s.length > MAX_CACHED_FILE_CHARS ||
      s.length * 2 > srcByteBudget / 4
    ) {
      return;
    }
    const prev = srcCacheMap.get(file);
    if (prev !== undefined) {
      srcCacheBytes -= prev.length * 2;
      srcCacheMap.delete(file);
    }
    const bytes = s.length * 2;
    while (srcCacheMap.size >= MAX_SRC_CACHE_FILES || (srcCacheBytes + bytes > srcByteBudget && srcCacheMap.size > 0)) {
      const oldest = srcCacheMap.keys().next().value;
      if (oldest === undefined) break;
      const oldVal = srcCacheMap.get(oldest)!;
      srcCacheBytes -= oldVal.length * 2;
      srcCacheMap.delete(oldest);
    }
    if (srcCacheBytes + bytes <= srcByteBudget) {
      srcCacheMap.set(file, s);
      srcCacheBytes += bytes;
    }
  };
  const src = (file: string, cacheResult = true): string | null => {
    const hit = srcCacheMap.get(file);
    if (hit !== undefined) {
      // Refresh LRU order.
      srcCacheMap.delete(file);
      srcCacheMap.set(file, hit);
      return hit;
    }
    const r = readRaw(file);
    if (r == null) return null;
    const s = r.length > MAX_SCAN_FILE_BYTES ? '' : stripCommentsForRegex(r, 'c');
    if (cacheResult && s) putSrcCache(file, s);
    return s;
  };

  const resolveInclude = (includer: string, inc: string): string | null => {
    const dir = path.posix.dirname(includer.replace(/\\/g, '/'));
    const cand = path.posix.normalize(path.posix.join(dir, inc));
    if (ctx.fileExists(cand)) return cand;
    if (ctx.fileExists(inc)) return inc;
    return null;
  };

  const interned = new Map<string, string>();
  const intern = (x: string): string => {
    let f = interned.get(x);
    if (f === undefined) {
      // V8 only retains parent-string SlicedStrings at length >= 13.
      f = x.length < 13 ? x : Buffer.from(x, 'utf8').toString('utf8');
      interned.set(f, f);
    }
    return f;
  };

  const fnPtrTypedefs = new Set<string>();
  const fnTypeTypedefs = new Set<string>();
  const factsByFile = new Map<string, FileFacts>();
  const inlineTags = new Set<string>();
  const aliasNames = new Set<string>();

  const parseStructFieldsRaw = (inner: string): RawFieldDecl[] => {
    const fields: RawFieldDecl[] = [];
    let idx = 0;
    for (const rawDecl of splitTopLevel(inner, ';')) {
      const decl = rawDecl.trim();
      if (!decl) continue;
      const parts = splitTopLevel(decl, ',');
      const firstTyped = parts[0]!.match(/(\w+)\s+\**\s*(\w+)\s*$/);
      const sharedType = firstTyped ? firstTyped[1]! : '';
      for (let pi = 0; pi < parts.length; pi++) {
        const p = parts[pi]!.trim();
        let name: string | null = null;
        let type = '';
        let ptr = false;
        const pm = p.match(FNPTR_DECL_RE);
        if (pm) {
          name = pm[1]!;
          ptr = true;
        } else if (pi === 0) {
          if (firstTyped) { name = firstTyped[2]!; type = sharedType; }
        } else {
          const dm = p.match(/^\**\s*(\w+)/);
          if (dm) { name = dm[1]!; type = sharedType; }
        }
        fields.push({ name, index: idx, ptr, type });
        idx++;
      }
    }
    return fields;
  };

  const classifyFields = (rawFields: RawFieldDecl[]): FieldInfo[] =>
    rawFields.map((f) => ({
      name: f.name ?? '',
      index: f.index,
      isFnPtr:
        !!f.name &&
        (f.ptr || (!!f.type && (fnPtrTypedefs.has(f.type) || fnTypeTypedefs.has(f.type)))),
      type: f.type,
    }));
  const parseStructFields = (inner: string): FieldInfo[] => classifyFields(parseStructFieldsRaw(inner));

  const scanIncludesFromText = (file: string, rawText: string | null): string[] => {
    if (!rawText || !rawText.includes('include')) return NO_INCLUDES;
    const out: string[] = [];
    INCLUDE_RE.lastIndex = 0;
    let im: RegExpExecArray | null;
    while ((im = INCLUDE_RE.exec(rawText))) {
      if (!INCLUDABLE_EXT.test(im[1]!)) continue;
      const t = resolveInclude(file, im[1]!);
      if (t) out.push(intern(t));
    }
    return out.length ? out : NO_INCLUDES;
  };
  const includeCache = new LRUCache<string, string[]>(1024);
  const localIncludesOf = (file: string): string[] => {
    const f = factsByFile.get(file);
    if (f) return f.includes;
    let out = includeCache.get(file);
    if (out) return out;
    out = scanIncludesFromText(file, readRaw(file));
    includeCache.set(file, out);
    return out;
  };

  const filesWithInlineFnPtrDecl = new Set<string>();
  const filesWithDefines = new Set<string>();
  const filesWithConditionals = new Set<string>();

  // Stage A: extraction sweep (one read + strip per file; never retains raw buffers)
  for (const file of files) {
    await tick();
    const rawText = readRaw(file);
    if (rawText == null) continue;
    const includes = scanIncludesFromText(file, rawText);
    const s = rawText.length > MAX_SCAN_FILE_BYTES ? '' : stripCommentsForRegex(rawText, 'c');
    if (!s) {
      if (includes.length > 0) {
        factsByFile.set(file, {
          initTokens: null, arrayElems: null, inlinePtr: false, inlineTypes: null,
          dPairs: null, dispatchFields: null, arrayDispatchNames: null, includes,
        });
      }
      continue;
    }

    if (s.includes('typedef')) {
      FNPTR_TYPEDEF_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = FNPTR_TYPEDEF_RE.exec(s))) fnPtrTypedefs.add(intern(m[1]!));
      FNTYPE_TYPEDEF_STMT_RE.lastIndex = 0;
      while ((m = FNTYPE_TYPEDEF_STMT_RE.exec(s))) {
        const guts = m[1]!.trim();
        if (guts.includes('(*') || guts.includes('( *') || !guts.endsWith(')')) continue;
        // Match either `typedef Ret (Name)(params)` or `typedef Ret Name(params)`.
        // Anchoring to the end prevents grabbing a return type (`ssize_t (cb)(...)`)
        // or compiler attribute (`__attribute__(...)` / `decltype(...)`).
        const pm = FNTYPE_PAREN_NAME_RE.exec(guts);
        if (pm) {
          const name = pm[1]!;
          if (!C_TYPE_KEYWORDS.has(name)) fnTypeTypedefs.add(intern(name));
          continue;
        }
        const bm = FNTYPE_BARE_NAME_RE.exec(guts);
        if (bm && bm.index > 0) {
          const name = bm[1]!;
          if (!C_TYPE_KEYWORDS.has(name)) fnTypeTypedefs.add(intern(name));
        }
      }
    }

    const initTokens = new Set<string>();
    const arrayElems = new Set<string>();
    const inlineTypes = new Set<string>();
    let inlinePtr = false;
    if (s.includes('{')) {
      if (s.includes('*') && s.includes('(') && FNPTR_DECL_RE.test(s)) {
        filesWithInlineFnPtrDecl.add(file);
      }
      if (s.includes('struct') || s.includes('union')) {
        INLINE_STRUCT_RE.lastIndex = 0;
        let im: RegExpExecArray | null;
        while ((im = INLINE_STRUCT_RE.exec(s))) {
          const sOpen = im.index + im[0].length - 1;
          const sClose = matchBrace(s, sOpen);
          if (sClose < 0) continue;
          const vm = s.slice(sClose + 1, sClose + 256).match(/^\s*(\w+)\s*(\[[^\]]*\])?\s*(=\s*\{)?/);
          if (!vm || !vm[1]) continue;
          inlineTags.add(intern(im[1]!));
          for (const f of parseStructFieldsRaw(s.slice(sOpen + 1, sClose))) {
            if (!f.name) continue;
            if (f.ptr) inlinePtr = true;
            else if (f.type) inlineTypes.add(intern(f.type));
          }
        }
      }
      if (s.includes('=')) {
        EQ_BRACE_RE.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = EQ_BRACE_RE.exec(s))) {
          const hdr = extractInitHeaderBefore(s, m.index);
          if (!hdr) continue;
          const im = INIT_HDR_RE.exec(hdr);
          if (im) initTokens.add(intern(im[1]!));
          const am = ARRAY_TABLE_HDR_RE.exec(hdr);
          if (am) arrayElems.add(intern((am[2] ? '*' : '') + am[1]!));
        }
      }
    }

    if (s.includes('#') && /#\s*if/.test(s)) {
      filesWithConditionals.add(file);
    }
    if (s.includes('#define') || s.includes('# define')) {
      filesWithDefines.add(file);
      const joined = s.includes('\\\n') || s.includes('\\\r\n') ? s.replace(/\\\r?\n/g, ' ') : s;
      OBJ_ALIAS_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = OBJ_ALIAS_RE.exec(joined))) aliasNames.add(intern(m[1]!));
    }

    const dPairs = new Set<string>();
    const hasMemberOp = s.includes('->') || s.includes('.');
    if (hasMemberOp && s.includes('=')) {
      FIELD_ASSIGN_ANCHOR_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = FIELD_ASSIGN_ANCHOR_RE.exec(s))) {
        if (extractIdentBefore(s, m.index)) {
          dPairs.add(intern(m[1]! + '\0' + m[3]!));
        }
      }
    }
    const dispatchFields = new Set<string>();
    const arrayNames = new Set<string>();
    if (s.includes('(')) {
      let dm: RegExpExecArray | null;
      if (hasMemberOp) {
        DISPATCH_ANCHOR_RE.lastIndex = 0;
        while ((dm = DISPATCH_ANCHOR_RE.exec(s))) dispatchFields.add(intern(dm[1]!));
      }
      if (s.includes('[')) {
        ARRAY_DISPATCH_ANCHOR_RE.lastIndex = 0;
        while ((dm = ARRAY_DISPATCH_ANCHOR_RE.exec(s))) {
          const arrName = extractIdentBefore(s, dm.index);
          if (arrName) arrayNames.add(intern(arrName));
        }
      }
    }

    if (
      initTokens.size || arrayElems.size || inlinePtr || inlineTypes.size ||
      dPairs.size || dispatchFields.size || arrayNames.size || includes.length
    ) {
      factsByFile.set(file, {
        initTokens: initTokens.size ? [...initTokens] : null,
        arrayElems: arrayElems.size ? [...arrayElems] : null,
        inlinePtr,
        inlineTypes: inlineTypes.size ? [...inlineTypes] : null,
        dPairs: dPairs.size ? [...dPairs] : null,
        dispatchFields: dispatchFields.size ? [...dispatchFields] : null,
        arrayDispatchNames: arrayNames.size ? [...arrayNames] : null,
        includes,
      });
    }
    // Keep only compact, high-value candidate files in the bounded V8 LRU.
    if (filesWithInlineFnPtrDecl.has(file) || initTokens.size > 0 || arrayElems.size > 0 || inlinePtr) {
      putSrcCache(file, s);
    }
  }
  const tAfterA = Date.now();

  // Stage B: struct field layouts — parse ONLY structs/classes whose body can
  // actually declare a fn-pointer field (`(*name)(` or a known fn-ptr typedef).
  // Non-fn-ptr structs needed for chained dispatch (`a->ops->run()`) are parsed
  // lazily on demand in `getStructFieldsForChain`.
  const structLayout = new Map<string, FieldInfo[]>();
  const allStructFields = new Map<string, FieldInfo[][]>();
  const fieldToStructs = new Map<string, Set<string>>();

  const registerStructLayout = (name: string, fields: FieldInfo[]): void => {
    if (!allStructFields.has(name)) allStructFields.set(name, []);
    allStructFields.get(name)!.push(fields);
    for (const f of fields) {
      if (f.name && f.isFnPtr) {
        if (!fieldToStructs.has(f.name)) fieldToStructs.set(f.name, new Set());
        fieldToStructs.get(f.name)!.add(name);
      }
    }
    if (fields.some((f) => f.isFnPtr)) structLayout.set(name, fields);
  };

  const fnTypedefSet = new Set<string>([...fnPtrTypedefs, ...fnTypeTypedefs]);
  const WORD_RE = /[A-Za-z_]\w*/g;
  const escapeRe = (x: string): string => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Large alternation regexes (>32 branches) degrade in V8; WORD_RE + Set.has is O(N).
  const fnTypedefRe = fnTypedefSet.size > 0 && fnTypedefSet.size <= 32
    ? new RegExp(`\\b(?:${[...fnTypedefSet].map(escapeRe).join('|')})\\b`)
    : null;
  const hasFnTypedefToken = (text: string): boolean => {
    if (fnTypedefSet.size === 0) return false;
    if (fnTypedefRe) return fnTypedefRe.test(text);
    WORD_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = WORD_RE.exec(text))) {
      if (fnTypedefSet.has(m[0]!)) return true;
    }
    return false;
  };
  const linesCache = new LRUCache<string, string[]>(256);
  const linesOfFile = (file: string): string[] | null => {
    const hit = linesCache.get(file);
    if (hit) return hit;
    const s = src(file);
    if (!s) return null;
    const lines = s.split('\n');
    linesCache.set(file, lines);
    return lines;
  };
  const fileMayHaveFnPtrFieldCache = new Map<string, boolean>();
  const fileMayHaveFnPtrField = (file: string): boolean => {
    const hit = fileMayHaveFnPtrFieldCache.get(file);
    if (hit !== undefined) return hit;
    if (filesWithInlineFnPtrDecl.has(file)) {
      fileMayHaveFnPtrFieldCache.set(file, true);
      return true;
    }
    if (fnTypedefSet.size === 0) {
      fileMayHaveFnPtrFieldCache.set(file, false);
      return false;
    }
    // Pre-check cached stripped source OR raw bytes without stripping comments:
    // eliminates comment-stripping on ~98% of headers that mention no fn-ptr typedef.
    const cached = srcCacheMap.get(file);
    if (cached !== undefined) {
      const ok = cached.includes('{') && hasFnTypedefToken(cached);
      fileMayHaveFnPtrFieldCache.set(file, ok);
      return ok;
    }
    const r = readRaw(file);
    const ok = !!r && r.length <= MAX_SCAN_FILE_BYTES && r.includes('{') && hasFnTypedefToken(r);
    fileMayHaveFnPtrFieldCache.set(file, ok);
    return ok;
  };

  const structBounds: Iterable<{ name: string; filePath: string; startLine: number; endLine: number }> =
    typeof queries.iterateStructBounds === 'function'
      ? queries.iterateStructBounds(['c', 'cpp'])
      : (function* () {
          for (const kind of ['struct', 'class'] as const) {
            for (const st of queries.iterateNodesByKind(kind)) {
              if (!st.isDeclaration) yield st;
            }
          }
        })();
  for (const st of structBounds) {
    if ((++scannedFiles & 255) === 0) await yieldEventLoop();
    if (!C_CPP_EXT.test(st.filePath)) continue;
    if (!fileMayHaveFnPtrField(st.filePath)) continue;
    const lines = linesOfFile(st.filePath);
    if (!lines) continue;
    const body = sliceLinesPre(lines, st.startLine, st.endLine);
    if (
      !(body.includes('*') && body.includes('(') && FNPTR_DECL_RE.test(body)) &&
      !hasFnTypedefToken(body)
    ) {
      continue;
    }
    const open = body.indexOf('{');
    const close = open >= 0 ? matchBrace(body, open) : -1;
    if (open < 0 || close < 0) continue;
    const fields = classifyFields(parseStructFieldsRaw(body.slice(open + 1, close)));
    if (fields.some((f) => f.isFnPtr)) registerStructLayout(st.name, fields);
  }
  fileMayHaveFnPtrFieldCache.clear();
  filesWithInlineFnPtrDecl.clear();
  const tAfterB = Date.now();

  const fnPtrFieldOf = (struct: string, field: string): boolean =>
    !!structLayout.get(struct)?.some((f) => f.name === field && f.isFnPtr);

  // Cache DB lookups for function names; skip NULL/boolean/numeric placeholders.
  const fnLookupCache = new LRUCache<string, Node[]>(8192);
  const resolveFn = (name: string, preferFile?: string): Node | null => {
    if (!name || NON_FN_IDENTIFIERS.has(name)) return null;
    const c0 = name.charCodeAt(0);
    if (c0 >= 48 && c0 <= 57) return null; // numeric literal
    let pool = fnLookupCache.get(name);
    if (!pool) {
      const nodes = ctx.getNodesByName(name);
      const defs = nodes.filter((n) => FN_KINDS.has(n.kind) && n.isDeclaration !== true);
      pool = defs.length > 0 ? defs : nodes.filter((n) => FN_KINDS.has(n.kind));
      fnLookupCache.set(name, pool);
    }
    if (pool.length === 0) return null;
    if (pool.length === 1) return pool[0]!;
    if (preferFile) {
      const same = pool.find((n) => n.filePath === preferFile);
      if (same) return same;
    }
    return pool[0]!;
  };

  // Stage C: registrations
  const reg = new Map<string, Set<string>>();
  const addReg = (struct: string, field: string, fn: Node): void => {
    const key = `${struct}.${field}`;
    if (!reg.has(key)) reg.set(key, new Set());
    reg.get(key)!.add(fn.id);
  };

  const arrayReg = new Map<string, { file: string; ids: Set<string> }[]>();
  const addArrayReg = (name: string, file: string, fn: Node): void => {
    let entries = arrayReg.get(name);
    if (!entries) { entries = []; arrayReg.set(name, entries); }
    let e = entries.find((x) => x.file === file);
    if (!e) { e = { file, ids: new Set() }; entries.push(e); }
    e.ids.add(fn.id);
  };

  const registerStructValue = (
    struct: string,
    valueBody: string,
    file: string,
    getEnv?: () => Map<string, MacroDef>,
  ): void => {
    const layout = structLayout.get(struct);
    if (!layout) return;
    if (getEnv && valueBody.includes('(')) {
      const env = getEnv();
      if (env.size) valueBody = expandMacroCalls(valueBody, env);
    }
    valueBody = valueBody.trim();
    if (valueBody.startsWith('{')) {
      const e = matchBrace(valueBody, 0);
      if (e > 0 && valueBody.slice(e + 1).trim() === '') valueBody = valueBody.slice(1, e);
    }
    const items = splitTopLevel(valueBody, ',');
    let pos = 0;
    for (const rawItem of items) {
      const item = rawItem.trim();
      if (!item) continue;
      const des = item.match(/^\.\s*(\w+)\s*=\s*(?:&\s*)?(\w+)\s*$/);
      if (des) {
        const field = des[1]!;
        if (fnPtrFieldOf(struct, field)) {
          const fn = resolveFn(des[2]!, file);
          if (fn) addReg(struct, field, fn);
        }
        continue;
      }
      const field = layout.find((f) => f.index === pos);
      if (field?.isFnPtr) {
        const id = item.match(/^&?\s*(\w+)\s*$/);
        if (id) {
          const fn = resolveFn(id[1]!, file);
          if (fn) addReg(struct, field.name, fn);
        }
      }
      pos++;
    }
  };

  const registerArrayValue = (
    name: string,
    body: string,
    file: string,
    getEnv?: () => Map<string, MacroDef>,
  ): void => {
    if (getEnv && body.includes('(')) {
      const env = getEnv();
      if (env.size) body = expandMacroCalls(body, env);
    }
    for (const rawItem of splitTopLevel(body, ',')) {
      let item = rawItem.trim();
      if (!item) continue;
      const des = item.match(/^\[[^\]]*\]\s*=\s*([\s\S]*)$/);
      if (des) item = des[1]!.trim();
      item = item.replace(/^\((?:[\w\s*]+)\)\s*/, '').replace(/^&\s*/, '').trim();
      const id = item.match(/^(\w+)$/);
      if (!id) continue;
      const fn = resolveFn(id[1]!, file);
      if (fn) addArrayReg(name, file, fn);
    }
  };

  const EMPTY_FN_MACROS = new Map<string, MacroDef>();
  const EMPTY_OBJ_MACROS = new Map<string, string>();
  const EMPTY_DEFINED = new Set<string>();
  const fnMacroCache = new LRUCache<string, Map<string, MacroDef>>(2048);
  const fileFnMacros = (file: string): Map<string, MacroDef> => {
    if (indexedSet.has(file) && !filesWithDefines.has(file)) return EMPTY_FN_MACROS;
    let m = fnMacroCache.get(file);
    if (!m) { m = parseFunctionMacros(src(file, false) ?? ''); fnMacroCache.set(file, m); }
    return m;
  };
  const objMacroCache = new LRUCache<string, Map<string, string>>(2048);
  const fileObjMacros = (file: string): Map<string, string> => {
    if (indexedSet.has(file) && !filesWithDefines.has(file)) return EMPTY_OBJ_MACROS;
    let m = objMacroCache.get(file);
    if (!m) { m = parseObjectMacros(src(file, false) ?? ''); objMacroCache.set(file, m); }
    return m;
  };
  const definedCache = new LRUCache<string, Set<string>>(2048);
  const fileDefinedNames = (file: string): Set<string> => {
    if (indexedSet.has(file) && !filesWithDefines.has(file)) return EMPTY_DEFINED;
    let d = definedCache.get(file);
    if (!d) { d = parseDefinedNames(src(file, false) ?? ''); definedCache.set(file, d); }
    return d;
  };
  // Extract the small set of macro names actually tested by #if/#ifdef/#ifndef
  // in an included header, so 10,000 .c files including the same header with
  // identical feature-flag truth values only evaluate that header ONCE.
  const condTestedCache = new Map<string, string[]>();
  const condTestedMacrosOf = (file: string, incSrc: string): string[] => {
    const hit = condTestedCache.get(file);
    if (hit !== undefined) return hit;
    const names = new Set<string>();
    if (/#\s*if/.test(incSrc)) {
      COND_TESTED_RE.lastIndex = 0;
      let cm: RegExpExecArray | null;
      while ((cm = COND_TESTED_RE.exec(incSrc))) {
        if (cm[1]) {
          names.add(cm[1]);
        } else if (cm[2]) {
          DEFINED_ARG_RE.lastIndex = 0;
          let dm: RegExpExecArray | null;
          while ((dm = DEFINED_ARG_RE.exec(cm[2]))) names.add(dm[1]!);
        }
      }
    }
    const arr = [...names].sort();
    condTestedCache.set(file, arr);
    return arr;
  };

  const buildDefined = (
    file: string,
    depth: number,
    seen: Set<string>,
    def: Set<string>,
  ): void => {
    if (depth < 0 || seen.has(file)) return;
    seen.add(file);
    for (const n of fileDefinedNames(file)) def.add(n);
    for (const inc of localIncludesOf(file)) buildDefined(inc, depth - 1, seen, def);
  };

  const buildMacros = (
    file: string,
    depth: number,
    seen: Set<string>,
    fn: Map<string, MacroDef>,
    obj: Map<string, string>,
  ): void => {
    if (depth < 0 || seen.has(file)) return;
    seen.add(file);
    for (const [k, v] of fileFnMacros(file)) if (!fn.has(k)) fn.set(k, v);
    for (const [k, v] of fileObjMacros(file)) if (!obj.has(k)) obj.set(k, v);
    for (const inc of localIncludesOf(file)) buildMacros(inc, depth - 1, seen, fn, obj);
  };

  interface Unit {
    text: string;
    file: string;
    getEnv: () => Map<string, MacroDef>;
    getObjEnv: () => Map<string, string>;
  }
  const indexedSet = new Set(files);
  const seenInclude = new Set<string>();
  const globalVarType = new Map<string, string>();

  const processInit = (
    struct: string,
    body: string,
    isArray: boolean,
    file: string,
    getEnv: () => Map<string, MacroDef>,
  ): void => {
    if (isArray) {
      for (const el of splitTopLevel(body, ',')) {
        const t = el.trim();
        if (t.startsWith('{')) {
          const e = matchBrace(t, 0);
          if (e > 0) registerStructValue(struct, t.slice(1, e), file, getEnv);
        } else if (t) {
          registerStructValue(struct, t, file, getEnv);
        }
      }
    } else {
      registerStructValue(struct, body, file, getEnv);
    }
  };

  const processUnit = (unit: Unit): void => {
    const s = unit.text;
    if (!s || !s.includes('{')) return;

    INLINE_STRUCT_RE.lastIndex = 0;
    let im: RegExpExecArray | null;
    while ((im = INLINE_STRUCT_RE.exec(s))) {
      const tag = im[1]!;
      const sOpen = im.index + im[0].length - 1;
      const sClose = matchBrace(s, sOpen);
      if (sClose < 0) continue;
      const after = s.slice(sClose + 1, sClose + 256);
      const vm = after.match(/^\s*(\w+)\s*(\[[^\]]*\])?\s*(=\s*\{)?/);
      if (!vm || !vm[1]) continue;
      const fields = parseStructFields(s.slice(sOpen + 1, sClose));
      if (!fields.some((f) => f.isFnPtr)) continue;
      if (!structLayout.has(tag)) registerStructLayout(tag, fields);
      globalVarType.set(vm[1]!, tag);
      if (vm[3]) {
        const aOpen = sClose + 1 + after.indexOf('{', vm[0].length - 1);
        const aClose = matchBrace(s, aOpen);
        if (aClose > 0) {
          processInit(tag, s.slice(aOpen + 1, aClose), !!vm[2], unit.file, unit.getEnv);
          INLINE_STRUCT_RE.lastIndex = aClose;
        }
      }
    }

    if (!s.includes('=')) return;
    EQ_BRACE_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = EQ_BRACE_RE.exec(s))) {
      const hdr = extractInitHeaderBefore(s, m.index);
      if (!hdr) continue;
      const open = m.index + m[0].length - 1;
      const im = INIT_HDR_RE.exec(hdr);
      if (im) {
        let struct = im[1]!;
        if (!structLayout.has(struct) && aliasNames.has(struct)) {
          struct = resolveTypeName(struct, unit.getObjEnv());
        }
        if (structLayout.has(struct)) {
          const close = matchBrace(s, open);
          if (close >= 0) {
            globalVarType.set(im[2]!, struct);
            processInit(struct, s.slice(open + 1, close), !!im[3], unit.file, unit.getEnv);
            EQ_BRACE_RE.lastIndex = close + 1;
            continue;
          }
        }
      }
      const am = ARRAY_TABLE_HDR_RE.exec(hdr);
      if (am) {
        const elemType = am[1]!;
        const hasStar = !!am[2];
        if ((fnTypeTypedefs.has(elemType) && hasStar) || fnPtrTypedefs.has(elemType)) {
          const close = matchBrace(s, open);
          if (close >= 0) {
            registerArrayValue(am[3]!, s.slice(open + 1, close), unit.file, unit.getEnv);
            EQ_BRACE_RE.lastIndex = close + 1;
          }
        }
      }
    }
  };

  const typedefHit = (t: string): boolean => fnPtrTypedefs.has(t) || fnTypeTypedefs.has(t);
  const regSurvives = (f: FileFacts): boolean =>
    f.inlinePtr ||
    (f.inlineTypes?.some(typedefHit) ?? false) ||
    (f.initTokens?.some((t) => structLayout.has(t) || inlineTags.has(t) || aliasNames.has(t)) ?? false) ||
    (f.arrayElems?.some((e) =>
      e.charCodeAt(0) === 42 ? typedefHit(e.slice(1)) : fnPtrTypedefs.has(e)
    ) ?? false);

  const targetCanRegisterCache = new Map<string, boolean>();
  const targetCanRegister = (target: string): boolean => {
    const hit = targetCanRegisterCache.get(target);
    if (hit !== undefined) return hit;
    // Unindexed `.def`/`.inc`/`.tbl` files were not swept in Stage A, so always
    // inspect them. Indexed headers only need conditional re-evaluation if
    // Stage A saw a candidate struct/array/inline registration in their full text
    // (`evalConditionals` only removes lines, never adds new candidates).
    const ok = !indexedSet.has(target)
      ? true
      : (() => {
          if (!filesWithConditionals.has(target)) return false;
          const tf = factsByFile.get(target);
          return !!tf && regSurvives(tf);
        })();
    targetCanRegisterCache.set(target, ok);
    return ok;
  };

  for (const file of files) {
    await tick();
    const facts = factsByFile.get(file);
    if (!facts) continue;
    const survives = regSurvives(facts);
    let relevantIncludes: string[] | null = null;
    if (facts.includes.length > 0) {
      for (const target of facts.includes) {
        if (targetCanRegister(target)) {
          relevantIncludes ??= [];
          relevantIncludes.push(target);
        }
      }
    }
    if (!survives && !relevantIncludes) continue;
    let env: Map<string, MacroDef> | null = null;
    let objEnv: Map<string, string> | null = null;
    let defined: Set<string> | null = null;
    const ensureMacros = (): { env: Map<string, MacroDef>; objEnv: Map<string, string> } => {
      if (!env || !objEnv) {
        env = new Map<string, MacroDef>();
        objEnv = new Map<string, string>();
        buildMacros(file, 2, new Set(), env, objEnv);
      }
      return { env, objEnv };
    };
    const ensureDefined = (): Set<string> => {
      if (!defined) {
        defined = new Set<string>();
        buildDefined(file, 2, new Set(), defined);
      }
      return defined;
    };
    const getEnv = (): Map<string, MacroDef> => ensureMacros().env;
    const getObjEnv = (): Map<string, string> => ensureMacros().objEnv;
    if (survives) {
      const s = src(file, false);
      if (s) processUnit({ text: s, file, getEnv, getObjEnv });
    }
    if (relevantIncludes) {
      for (const target of relevantIncludes) {
        const isIndexedTarget = indexedSet.has(target);
        if (!isIndexedTarget && seenInclude.has(`${file}>${target}`)) continue;
        const incSrc = src(target);
        if (!incSrc) continue;
        const defSet = ensureDefined();
        if (isIndexedTarget) {
          const tested = condTestedMacrosOf(target, incSrc);
          if (tested.length === 0) continue;
          const ownDef = fileDefinedNames(target);
          const activeExternal: string[] = [];
          for (const mName of tested) {
            if (defSet.has(mName) && !ownDef.has(mName)) activeExternal.push(mName);
          }
          if (activeExternal.length === 0) continue;
          const dedupeKey = `${target}\0${activeExternal.join('\0')}`;
          if (seenInclude.has(dedupeKey)) continue;
          seenInclude.add(dedupeKey);
        } else {
          seenInclude.add(`${file}>${target}`);
        }
        const text = evalConditionals(incSrc, defSet);
        const addedFn = parseFunctionMacros(text);
        const addedObj = parseObjectMacros(text);
        let incEnvCache: Map<string, MacroDef> | null = null;
        let incObjEnvCache: Map<string, string> | null = null;
        processUnit({
          text,
          file: target,
          getEnv: () => {
            if (!incEnvCache) {
              const base = getEnv();
              incEnvCache = addedFn.size > 0 ? new Map([...base, ...addedFn]) : base;
            }
            return incEnvCache;
          },
          getObjEnv: () => {
            if (!incObjEnvCache) {
              const base = getObjEnv();
              incObjEnvCache = addedObj.size > 0 ? new Map([...base, ...addedObj]) : base;
            }
            return incObjEnvCache;
          },
        });
      }
    }
  }
  const tAfterC = Date.now();
  // Release Stage-C-only macro/include caches before Stages D & E.
  fnMacroCache.clear();
  objMacroCache.clear();
  definedCache.clear();
  includeCache.clear();
  condTestedCache.clear();
  seenInclude.clear();
  filesWithDefines.clear();
  filesWithConditionals.clear();
  fnLookupCache.clear();

  // Stage D: field←field propagation (`a->f = b->g`)
  // Extract local variable/parameter type declarations ONCE per function body
  // instead of re-scanning the entire body with a RegExp on every dispatch site.
  interface FnLocalTypes {
    varTypes: Map<string, string>;
    structVarTypes: Map<string, string>;
  }
  const parseFnLocalTypes = (fnSrc: string): FnLocalTypes => {
    const varTypes = new Map<string, string>();
    const structVarTypes = new Map<string, string>();
    LOCAL_VAR_DECL_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = LOCAL_VAR_DECL_RE.exec(fnSrc))) {
      const ty = m[1]!;
      const v = m[2]!;
      if (!C_TYPE_KEYWORDS.has(ty) && !varTypes.has(v)) {
        varTypes.set(v, ty);
      }
      if (structLayout.has(ty) && !structVarTypes.has(v)) {
        structVarTypes.set(v, ty);
      }
    }
    return { varTypes, structVarTypes };
  };
  const recvTypeFrom = (locals: FnLocalTypes, recv: string): string | null =>
    locals.structVarTypes.get(recv) ?? null;
  const varTypeFrom = (locals: FnLocalTypes, v: string): string | null =>
    locals.varTypes.get(v) ?? globalVarType.get(v) ?? null;

  const getStructFieldsForChain = (typeName: string): FieldInfo[][] => {
    const hit = allStructFields.get(typeName);
    if (hit) return hit;
    const list: FieldInfo[][] = [];
    for (const st of ctx.getNodesByName(typeName)) {
      if ((st.kind !== 'struct' && st.kind !== 'class') || !C_CPP_EXT.test(st.filePath)) continue;
      const lines = linesOfFile(st.filePath);
      if (!lines) continue;
      const body = sliceLinesPre(lines, st.startLine, st.endLine);
      const open = body.indexOf('{');
      const close = open >= 0 ? matchBrace(body, open) : -1;
      if (open < 0 || close < 0) continue;
      list.push(classifyFields(parseStructFieldsRaw(body.slice(open + 1, close))));
    }
    allStructFields.set(typeName, list);
    return list;
  };

  const resolveChainType = (locals: FnLocalTypes, chain: string): string | null => {
    const segs = chain.replace(/\s*\[[^\]]*\]/g, '').split(/\s*(?:->|\.)\s*/).filter(Boolean);
    if (segs.length === 0) return null;
    let t = varTypeFrom(locals, segs[0]!);
    for (let i = 1; t && i < segs.length; i++) {
      let next: string | null = null;
      for (const fields of getStructFieldsForChain(t)) {
        const f = fields.find((fl) => fl.name === segs[i] && fl.type);
        if (f) { next = f.type; break; }
      }
      t = next;
    }
    return t;
  };

  if (reg.size === 0 && arrayReg.size === 0) {
    srcCacheMap.clear();
    linesCache.clear();
    factsByFile.clear();
    interned.clear();
    return [];
  }

  const propagations: { to: string; from: string }[] = [];
  if (reg.size > 0) {
    for (const file of files) {
      await tick();
      const facts = factsByFile.get(file);
      if (
        !facts?.dPairs?.some((p) => {
          const i = p.indexOf('\0');
          return fieldToStructs.has(p.slice(0, i)) && fieldToStructs.has(p.slice(i + 1));
        })
      ) continue;
      const s = src(file, false);
      if (!s || !s.includes('=')) continue;
      const fnsD = ctx.getNodesInFile(file);
      const dLines = s.split('\n');
      for (const fn of fnsD) {
        if (!FN_KINDS.has(fn.kind)) continue;
        const body = sliceLinesPre(dLines, fn.startLine, fn.endLine);
        if (!body.includes('=')) continue;
        let locals: FnLocalTypes | null = null;
        FIELD_ASSIGN_ANCHOR_RE.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = FIELD_ASSIGN_ANCHOR_RE.exec(body))) {
          const lfield = m[1]!;
          const rrecv = m[2]!;
          const rfield = m[3]!;
          if (!fieldToStructs.has(lfield) || !fieldToStructs.has(rfield)) continue;
          const lrecv = extractIdentBefore(body, m.index);
          if (!lrecv) continue;
          locals ??= parseFnLocalTypes(body);
          const lt = recvTypeFrom(locals, lrecv);
          const rt = recvTypeFrom(locals, rrecv);
          if (lt && rt && fnPtrFieldOf(lt, lfield) && fnPtrFieldOf(rt, rfield)) {
            propagations.push({ to: `${lt}.${lfield}`, from: `${rt}.${rfield}` });
          }
        }
      }
    }
    for (let pass = 0; pass < 3 && propagations.length; pass++) {
      let changed = false;
      for (const { to, from } of propagations) {
        const fromSet = reg.get(from);
        if (!fromSet) continue;
        if (!reg.has(to)) reg.set(to, new Set());
        const toSet = reg.get(to)!;
        for (const id of fromSet) {
          if (!toSet.has(id)) {
            toSet.add(id);
            changed = true;
          }
        }
      }
      if (!changed) break;
    }
  }
  const tAfterD = Date.now();

  // Stage E: dispatch sites → edges
  const registeredFields = new Set<string>();
  for (const key of reg.keys()) {
    const dot = key.indexOf('.');
    if (dot >= 0) registeredFields.add(key.slice(dot + 1));
  }
  const edges: Edge[] = [];
  const seen = new Set<string>();
  for (const file of files) {
    await tick();
    const facts = factsByFile.get(file);
    if (!facts) continue;
    const eSurvives =
      (registeredFields.size > 0 && (facts.dispatchFields?.some((f) => registeredFields.has(f)) ?? false)) ||
      (arrayReg.size > 0 && (facts.arrayDispatchNames?.some((n) => arrayReg.has(n)) ?? false));
    if (!eSurvives) continue;
    const s = src(file, false);
    if (!s) continue;
    const fnsE = ctx.getNodesInFile(file);
    const eLines = s.split('\n');
    for (const fn of fnsE) {
      if (!FN_KINDS.has(fn.kind)) continue;
      const body = sliceLinesPre(eLines, fn.startLine, fn.endLine);
      DISPATCH_ANCHOR_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      let added = 0;
      let lcIdx = 0;
      let lcLine = fn.startLine;
      const lineAt = (idx: number): number => {
        for (let i = lcIdx; i < idx; i++) if (body.charCodeAt(i) === 10) lcLine++;
        lcIdx = idx;
        return lcLine;
      };
      if (registeredFields.size > 0) {
        let locals: FnLocalTypes | null = null;
        while ((m = DISPATCH_ANCHOR_RE.exec(body)) && added < FANOUT_CAP) {
          const field = m[1]!;
          if (!registeredFields.has(field)) continue;
          const baseChain = extractBaseChainBefore(body, m.index);
          if (!baseChain) continue;
          const owners = fieldToStructs.get(field);
          if (!owners || owners.size === 0) continue;
          locals ??= parseFnLocalTypes(body);
          let struct = resolveChainType(locals, baseChain);
          if (!struct || !owners.has(struct)) {
            const lastSeg = baseChain.replace(/\s*\[[^\]]*\]/g, '').split(/\s*(?:->|\.)\s*/).pop()!;
            const t = recvTypeFrom(locals, lastSeg);
            struct = t && owners.has(t) ? t : null;
          }
          if (!struct || !owners.has(struct)) struct = owners.size === 1 ? [...owners][0]! : null;
          if (!struct) continue;
          const targets = reg.get(`${struct}.${field}`);
          if (!targets) continue;
          const line = lineAt(m.index);
          for (const tid of targets) {
            if (tid === fn.id) continue;
            const key = `${fn.id}>${tid}`;
            if (seen.has(key)) continue;
            seen.add(key);
            edges.push({
              source: fn.id,
              target: tid,
              kind: 'calls',
              line,
              provenance: 'heuristic',
              metadata: {
                synthesizedBy: 'fn-pointer-dispatch',
                via: `${struct}.${field}`,
                registeredAt: `${fn.filePath}:${line}`,
              },
            });
            if (++added >= FANOUT_CAP) break;
          }
        }
      }

      if (arrayReg.size && added < FANOUT_CAP) {
        lcIdx = 0;
        lcLine = fn.startLine;
        ARRAY_DISPATCH_ANCHOR_RE.lastIndex = 0;
        while ((m = ARRAY_DISPATCH_ANCHOR_RE.exec(body)) && added < FANOUT_CAP) {
          const arrName = extractIdentBefore(body, m.index);
          if (!arrName) continue;
          const entries = arrayReg.get(arrName);
          if (!entries) continue;
          const ids = entries.length === 1
            ? entries[0]!.ids
            : (entries.find((e) => e.file === fn.filePath)?.ids ?? null);
          if (!ids) continue;
          const line = lineAt(m.index);
          for (const tid of ids) {
            if (tid === fn.id) continue;
            const key = `${fn.id}>${tid}`;
            if (seen.has(key)) continue;
            seen.add(key);
            edges.push({
              source: fn.id,
              target: tid,
              kind: 'calls',
              line,
              provenance: 'heuristic',
              metadata: {
                synthesizedBy: 'fn-pointer-dispatch',
                via: `${arrName}[]`,
                registeredAt: `${fn.filePath}:${line}`,
              },
            });
            if (++added >= FANOUT_CAP) break;
          }
        }
      }
    }
  }
  const tAfterE = Date.now();
  // Explicitly drop all intermediate caches before returning so V8 can reclaim
  // memory ahead of the next synthesis pass's heap-headroom admission check.
  srcCacheMap.clear();
  linesCache.clear();
  factsByFile.clear();
  interned.clear();
  allStructFields.clear();
  structLayout.clear();
  fieldToStructs.clear();
  globalVarType.clear();
  reg.clear();
  arrayReg.clear();
  seen.clear();
  if (timingOn) {
    const hNow = getHeapStatistics();
    console.error(
      `[cFnPtr-stages] files=${files.length} A=${tAfterA - tStart}ms B=${tAfterB - tAfterA}ms ` +
        `C=${tAfterC - tAfterB}ms D=${tAfterD - tAfterC}ms E=${tAfterE - tAfterD}ms ` +
        `edges=${edges.length} heapMB=${Math.round(hNow.used_heap_size / 1024 / 1024)}/${Math.round(hNow.heap_size_limit / 1024 / 1024)}`
    );
  }
  return edges;
}
