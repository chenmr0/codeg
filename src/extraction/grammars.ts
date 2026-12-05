/**
 * Grammar Loading and Caching
 *
 * Uses web-tree-sitter (WASM) for universal cross-platform support.
 * Grammars are loaded lazily — only languages actually present in the project
 * are compiled, keeping V8 WASM memory pressure low on large codebases.
 */

import * as path from 'path';
import * as fsp from 'fs/promises';
import { Parser, Language as WasmLanguage } from 'web-tree-sitter';
import { Language } from '../types';
import { headerCondition } from './c-header-condition';
import { getLanguageScope, isLanguageEnabled, type LanguageScope } from './language-scope';

export type GrammarLanguage = Exclude<Language, 'svelte' | 'vue' | 'liquid' | 'razor' | 'yaml' | 'twig' | 'xml' | 'properties' | 'unknown'>;

/**
 * WASM filename map — maps each language to its .wasm grammar file
 * in the tree-sitter-wasms package.
 */
const WASM_GRAMMAR_FILES: Record<GrammarLanguage, string> = {
  typescript: 'tree-sitter-typescript.wasm',
  tsx: 'tree-sitter-tsx.wasm',
  javascript: 'tree-sitter-javascript.wasm',
  jsx: 'tree-sitter-javascript.wasm',
  python: 'tree-sitter-python.wasm',
  go: 'tree-sitter-go.wasm',
  rust: 'tree-sitter-rust.wasm',
  java: 'tree-sitter-java.wasm',
  c: 'tree-sitter-c.wasm',
  cpp: 'tree-sitter-cpp.wasm',
  csharp: 'tree-sitter-c_sharp.wasm',
  php: 'tree-sitter-php.wasm',
  ruby: 'tree-sitter-ruby.wasm',
  swift: 'tree-sitter-swift.wasm',
  kotlin: 'tree-sitter-kotlin.wasm',
  dart: 'tree-sitter-dart.wasm',
  pascal: 'tree-sitter-pascal.wasm',
  scala: 'tree-sitter-scala.wasm',
  lua: 'tree-sitter-lua.wasm',
  luau: 'tree-sitter-luau.wasm',
  objc: 'tree-sitter-objc.wasm',
};

/**
 * File extension to Language mapping
 */
export const EXTENSION_MAP: Record<string, Language> = {
  '.ts': 'typescript',
  '.tsx': 'tsx',
  // ESM/CJS TypeScript module extensions — parsed as TS (no JSX). (#366)
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  // SAP HANA XS Classic server-side JavaScript. (#556)
  '.xsjs': 'javascript',
  '.xsjslib': 'javascript',
  '.jsx': 'jsx',
  '.py': 'python',
  '.pyw': 'python',
  '.go': 'go',
  '.rs': 'rust',
  '.java': 'java',
  '.c': 'c',
  '.h': 'c', // Could also be C++, defaulting to C
  '.cpp': 'cpp',
  '.cc': 'cpp',
  '.cxx': 'cpp',
  '.hpp': 'cpp',
  '.hxx': 'cpp',
  // Common C++ header/template implementation extensions. These files contain
  // real declarations and frequently own macros consumed by .cpp/.h files.
  '.hh': 'cpp',
  '.ipp': 'cpp',
  '.inl': 'cpp',
  '.tcc': 'cpp',
  '.cs': 'csharp',
  // ASP.NET Razor / Blazor markup — custom RazorExtractor (links @model/@inject/
  // component tags to their C# types; markup isn't a tree-sitter grammar).
  '.cshtml': 'razor',
  '.razor': 'razor',
  '.php': 'php',
  // Drupal-specific PHP file extensions
  '.module': 'php',
  '.install': 'php',
  '.theme': 'php',
  '.inc': 'php',
  // YAML (used for Drupal routing files; no symbol extraction, file-level tracking only)
  '.yml': 'yaml',
  '.yaml': 'yaml',
  // Twig templates (file-level tracking only, no symbol extraction)
  '.twig': 'twig',
  '.rb': 'ruby',
  '.rake': 'ruby',
  '.swift': 'swift',
  '.kt': 'kotlin',
  '.kts': 'kotlin',
  '.dart': 'dart',
  '.liquid': 'liquid',
  '.svelte': 'svelte',
  '.vue': 'vue',
  '.pas': 'pascal',
  '.dpr': 'pascal',
  '.dpk': 'pascal',
  '.lpr': 'pascal',
  '.dfm': 'pascal',
  '.fmx': 'pascal',
  '.scala': 'scala',
  '.sc': 'scala',
  '.lua': 'lua',
  '.luau': 'luau',
  '.m': 'objc',
  '.mm': 'objc',
  // XML: file-level tracking; the MyBatis extractor matches `<mapper namespace="...">`
  // shape and emits SQL-statement nodes (other XML returns empty).
  '.xml': 'xml',
  // Spring config: `application.properties` / `application-*.properties`. Same
  // shape as the `.yml` variants — the YAML/properties extractor emits one node
  // per leaf key, and the Spring resolver links `@Value("${k}")` references.
  '.properties': 'properties',
};

/**
 * Whether a recognized source file belongs to the current indexing scope.
 * Grammar availability and explicit low-level extraction stay independent.
 */
export function isSourceFile(filePath: string, scope: LanguageScope = getLanguageScope()): boolean {
  if (isPlayRoutesFile(filePath)) return isLanguageEnabled('yaml', scope);
  if (isShopifyLiquidJson(filePath)) return isLanguageEnabled('liquid', scope);
  const dot = filePath.lastIndexOf('.');
  if (dot < 0) return false;
  const language = EXTENSION_MAP[filePath.slice(dot).toLowerCase()];
  return language !== undefined && isLanguageEnabled(language, scope);
}

/**
 * Shopify OS 2.0 JSON template (`templates/*.json`) or section group
 * (`sections/*.json`) — these reference sections by `"type"`, so the Liquid
 * extractor links them. (config/ + locales/ JSON have no section refs.)
 */
export function isShopifyLiquidJson(filePath: string): boolean {
  // Allow nested template dirs (`templates/customers/login.json`), not just
  // top-level (`templates/product.json`).
  return /(^|\/)(templates|sections)\/.+\.json$/i.test(filePath);
}

/**
 * Play Framework routes file: the extensionless `conf/routes` (and included
 * `conf/*.routes`). No grammar — route extraction is done by the Play framework
 * resolver, so it's processed through the no-grammar (`yaml`-style) path.
 */
export function isPlayRoutesFile(filePath: string): boolean {
  return (
    filePath === 'conf/routes' ||
    filePath.endsWith('/conf/routes') ||
    filePath.endsWith('.routes')
  );
}

/**
 * Caches for loaded grammars and parsers
 */
const parserCache = new Map<Language, Parser>();
const languageCache = new Map<Language, WasmLanguage>();
const unavailableGrammarErrors = new Map<Language, string>();

let parserInitialized = false;

/**
 * Initialize the tree-sitter WASM runtime. Must be called before loading grammars.
 * Does NOT load any grammar WASM files — use loadGrammarsForLanguages() for that.
 * Idempotent — safe to call multiple times.
 */
export async function initGrammars(): Promise<void> {
  if (parserInitialized) return;

  await Parser.init();

  parserInitialized = true;
}

/**
 * Resolve the on-disk path of a language's grammar WASM file.
 *
 * Some grammars ship their own WASMs (not in tree-sitter-wasms, or the
 * tree-sitter-wasms build is too old). Lua: tree-sitter-wasms ships an
 * ABI-13 build that corrupts the shared WASM heap under web-tree-sitter
 * 0.25 (drops nested calls/imports on every file after the first); we
 * vendor the upstream ABI-15 wasm instead. C#: the tree-sitter-wasms
 * build (ABI 13) has no primary-constructor support and parses
 * `class Foo(...)` as an ERROR that swallows the whole class (#237); we
 * vendor the upstream ABI-15 tree-sitter-c-sharp 0.23.5 wasm, which parses
 * primary constructors natively.
 */
export function resolveWasmPath(lang: GrammarLanguage): string {
  const wasmFile = WASM_GRAMMAR_FILES[lang];
  // tree-sitter-wasms' old C++ grammar mistakes member comparisons such as
  // `a.x < 1 || a.y < 1` for template arguments, swallowing later functions.
  // Vendor upstream 0.23.4; see docs/grammars/tree-sitter-cpp.md.
  return (lang === 'cpp' || lang === 'pascal' || lang === 'scala' || lang === 'lua' || lang === 'luau' || lang === 'csharp')
    ? path.join(__dirname, 'wasm', wasmFile)
    : require.resolve(`tree-sitter-wasms/out/${wasmFile}`);
}

/**
 * Pre-read grammar WASM bytes for the given languages, keyed by language.
 * Forwarding these to a worker's `load-grammars` message lets a spawn/respawn
 * load grammars from memory instead of re-reading them from disk — on slow
 * storage each respawn's grammar re-read otherwise amplifies the very I/O
 * contention that caused the respawn (#1231). Best-effort: a language whose
 * WASM can't be read is simply omitted, and the worker falls back to its own
 * disk read via {@link resolveWasmPath}.
 */
export async function readGrammarWasmBytes(languages: Language[]): Promise<Record<string, Uint8Array>> {
  const out: Record<string, Uint8Array> = {};
  const langs = [...new Set(languages)].filter(
    (lang): lang is GrammarLanguage => lang in WASM_GRAMMAR_FILES
  );
  await Promise.all(langs.map(async (lang) => {
    try {
      out[lang] = await fsp.readFile(resolveWasmPath(lang));
    } catch {
      // best-effort — worker falls back to its own disk read
    }
  }));
  return out;
}

/**
 * Load grammar WASM files for specific languages only.
 * Skips languages that are already loaded or have no WASM grammar.
 * Must be called after initGrammars().
 *
 * `wasmBytes` (when provided) supplies in-memory WASM bytes keyed by language,
 * so a worker that already has the bytes can load from memory instead of
 * re-reading the file from disk — see {@link readGrammarWasmBytes}.
 */
export async function loadGrammarsForLanguages(
  languages: Language[],
  wasmBytes?: Record<string, Uint8Array>
): Promise<void> {
  if (!parserInitialized) {
    await initGrammars();
  }

  // Deduplicate and filter to languages that have WASM grammars and aren't already loaded
  const toLoad = [...new Set(languages)].filter(
    (lang): lang is GrammarLanguage =>
      lang in WASM_GRAMMAR_FILES &&
      !languageCache.has(lang) &&
      !unavailableGrammarErrors.has(lang)
  );

  // Load grammars sequentially to avoid web-tree-sitter WASM race condition on Node 20+
  // See: https://github.com/tree-sitter/tree-sitter/issues/2338
  for (const lang of toLoad) {
    try {
      const language = await WasmLanguage.load(wasmBytes?.[lang] ?? resolveWasmPath(lang));
      languageCache.set(lang, language);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[CodeGraph] Failed to load ${lang} grammar — parsing will be unavailable: ${message}`);
      unavailableGrammarErrors.set(lang, message);
    }
  }
}

/**
 * Load ALL grammar WASM files. Convenience function for tests and
 * backward compatibility. Prefer loadGrammarsForLanguages() in production.
 */
export async function loadAllGrammars(): Promise<void> {
  const allLanguages = Object.keys(WASM_GRAMMAR_FILES) as GrammarLanguage[];
  await loadGrammarsForLanguages(allLanguages);
}

/**
 * Check if grammars have been initialized
 */
export function isGrammarsInitialized(): boolean {
  return parserInitialized;
}

/**
 * Get a parser for the specified language.
 * Returns synchronously from pre-loaded cache.
 */
export function getParser(language: Language): Parser | null {
  if (parserCache.has(language)) {
    return parserCache.get(language)!;
  }

  const parser = createParser(language);
  if (!parser) return null;
  parserCache.set(language, parser);
  return parser;
}

/**
 * Create an uncached parser for an isolated auxiliary parse.
 *
 * Declaration-macro recovery may need to parse transformed source while the
 * primary extraction is still active. Giving that work its own Parser keeps a
 * failure from corrupting the long-lived parser cached by the worker.
 * The immutable Language and underlying WASM instance are still shared; a
 * runtime-level trap is therefore handled by terminating and retrying with a
 * fresh worker (see wasm-errors.ts and parse-worker.ts).
 * The caller owns the returned parser and must delete it.
 */
export function createParser(language: Language): Parser | null {
  const lang = languageCache.get(language);
  if (!lang) {
    return null;
  }

  const parser = new Parser();
  parser.setLanguage(lang);
  return parser;
}

/**
 * Detect language from file extension
 */
export function detectLanguage(filePath: string, source?: string): Language {
  // Play `conf/routes` has no grammar — route through the no-symbol path; the
  // Play framework resolver extracts route nodes from it.
  if (isPlayRoutesFile(filePath)) return 'yaml';
  const ext = filePath.substring(filePath.lastIndexOf('.')).toLowerCase();
  // Shopify OS 2.0 JSON templates / section groups → the Liquid extractor (it
  // links each section `"type"` to its `sections/<type>.liquid`).
  if (isShopifyLiquidJson(filePath)) return 'liquid';
  const lang = EXTENSION_MAP[ext] || 'unknown';

  // .h files could be C, C++, or Objective-C — check source content
  if (lang === 'c' && ext === '.h' && source) {
    // Directives use spliced tokens. Raw strings still end at the delimiter
    // in the physical source, so the lexer needs both spellings.
    const code = maskCSource(source.replace(HEADER_LINE_SPLICE, ''), source);
    const view = cppHeaderView(code);
    if (looksLikeCpp(view)) return 'cpp';
    if (looksLikeObjc(code)) return 'objc';
    // Declaration-only C++ headers (#3397) — checked after Objective-C,
    // whose `NSArray<NSString *> *` generics and block parameter lists share
    // its shapes.
    if (findCppDeclarationSyntax(view.code) !== null) return 'cpp';
  }

  return lang;
}

const HEADER_LINE_SPLICE = /\\[ \t]*\r?\n/g;
const RAW_DELIMITER_OPEN = /([^\s()\\]{0,16})\(/y;

function rawStringEnd(source: string, quote: number): number {
  RAW_DELIMITER_OPEN.lastIndex = quote + 1;
  const open = RAW_DELIMITER_OPEN.exec(source);
  if (!open) return -1;
  const terminator = ')' + open[1] + '"';
  const close = source.indexOf(terminator, RAW_DELIMITER_OPEN.lastIndex);
  return close === -1 ? -1 : close + terminator.length;
}

/** Raw delimiters and contents keep their physical spelling. Match them there,
 * then resume the logical scan after the real terminator. Both cursors advance. */
function rawStringEndAfterSplicing(physical: string): (quote: number) => number {
  const splices = physical.matchAll(HEADER_LINE_SPLICE);
  let next = splices.next().value;
  let removed = 0;
  function consumeSplice(): void {
    removed += next![0].length;
    next = splices.next().value;
  }
  return quote => {
    while (next && next.index - removed <= quote) consumeSplice();
    const end = rawStringEnd(physical, quote + removed);
    if (end < 0) return -1;
    while (next && next.index < end) consumeSplice();
    return end - removed;
  };
}

/**
 * Mask comments and literals before applying content-based language heuristics.
 *
 * `.h` files can be very large generated/macro tables, so looking only at a
 * prefix misses real C++ declarations later in the file. Scanning the complete
 * source is still linear and cheap compared with parsing it, but only if words
 * such as `namespace` in a license comment, diagnostic string, or raw string do
 * not promote an otherwise-C header to C++. Newlines are retained for future
 * line-oriented heuristics and diagnostics.
 *
 * The mask is length-preserving in JavaScript UTF-16 CODE UNITS (each
 * comment/literal code unit becomes one space, `\r\n` kept) — NOT in UTF-8
 * bytes, which shrink when multi-byte characters are replaced. String
 * indexes in the masked text therefore address the original source
 * identically, which is what web-tree-sitter's `startIndex` and the regex
 * match offsets use. `isPureMacroDataHeader` / `extractMacrosByRegex` in
 * tree-sitter.ts rely on that invariant to detect pure-macro data headers
 * whose semicolons live only inside comments and to keep ghost `#define`s in
 * comments out of the graph. Do not reuse this function where real byte
 * offsets are required.
 */
export function maskCStyleCommentsAndLiterals(source: string): string {
  return maskCSource(source);
}

function maskCSource(source: string, physicalHeader?: string): string {
  const forHeader = physicalHeader !== undefined;
  const splicedRawEnd = forHeader && physicalHeader.length !== source.length && source.includes('R"')
    ? rawStringEndAfterSplicing(physicalHeader) : undefined;
  let out = '';
  let codeStart = 0;
  let i = 0;

  const appendMasked = (start: number, end: number, literal = false): void => {
    out += source.slice(codeStart, start);
    if (forHeader) {
      // A comment contributes one space, including any embedded newlines. A
      // literal remains one opaque operand when evaluating a directive.
      out += literal ? '""' : ' ';
    } else {
      out += source.slice(start, end).replace(/[^\r\n]/g, ' ');
    }
    codeStart = end;
  };

  while (i < source.length) {
    const c = source[i]!;
    const next = source[i + 1] ?? '';

    if (c === '/' && next === '/') {
      const newline = source.indexOf('\n', i + 2);
      const end = newline === -1 ? source.length : newline;
      appendMasked(i, end);
      i = end;
      continue;
    }

    if (c === '/' && next === '*') {
      const close = source.indexOf('*/', i + 2);
      const end = close === -1 ? source.length : close + 2;
      appendMasked(i, end);
      i = end;
      continue;
    }

    // An encoding prefix can itself span a continuation before the opening quote.
    if (c === 'R' && next === '"') {
      let prefix = i;
      if (i >= 2 && source.startsWith('u8', i - 2)) prefix -= 2;
      else if (i > 0 && 'uUL'.includes(source[i - 1]!)) prefix--;
      if (!isIdentContinueBefore(source, prefix)) {
        const end = splicedRawEnd ? splicedRawEnd(i + 1) : rawStringEnd(source, i + 1);
        if (end !== -1) {
          appendMasked(forHeader ? prefix : i, end, true);
          i = end;
          continue;
        }
      }
    }

    // Apostrophes within numeric tokens are C++ digit separators, not the
    // start of a character literal. Do not mask the rest of a function/file.
    if (c === "'" && /[0-9a-fA-F]/.test(next)
      && /\b(?:0[xX][\da-fA-F']*|\d[\d']*)$/.test(source.slice(Math.max(0, i - 128), i))) {
      i++;
      continue;
    }
    if (c === '"' || c === "'") {
      const quote = c;
      let end = i + 1;
      while (end < source.length) {
        const q = source[end]!;
        if (q === '\\') {
          end = Math.min(source.length, end + 2);
          continue;
        }
        end++;
        if (q === quote) break;
      }
      appendMasked(i, end, true);
      i = end;
      continue;
    }

    i++;
  }

  out += source.slice(codeStart);
  return out;
}

const CPP_UNICODE_IDENT_STICKY = /[\p{ID_Start}_$][\p{ID_Continue}$]*/uy;
const UNICODE_IDENT_CONT_RE = /[\p{ID_Continue}$]/u;
const CPP_OTHER_RE =
  /\btemplate\s*<|\b(?:public|private|protected)\s*:|\bvirtual\b|\busing\s+(?:namespace\b|\w+\s*=|\w+::)|\b(?:constexpr|consteval|constinit|noexcept|decltype|nullptr)\b|\benum\s+(?:class|struct)\s+\w+|\b(?:static_cast|reinterpret_cast|const_cast|dynamic_cast)\s*<|\bstd::/;

function isAsciiIdentContinue(code: number): boolean {
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 95 || // _
    code === 36 // $
  );
}

function isIdentContinueAt(src: string, idx: number): boolean {
  if (idx < 0 || idx >= src.length) return false;
  const code = src.charCodeAt(idx);
  if (code < 128) return isAsciiIdentContinue(code);
  const cp = src.codePointAt(idx);
  if (cp === undefined) return false;
  return UNICODE_IDENT_CONT_RE.test(String.fromCodePoint(cp));
}

function isIdentContinueBefore(src: string, idx: number): boolean {
  if (idx <= 0) return false;
  const prev = src.charCodeAt(idx - 1);
  if (prev < 128) return isAsciiIdentContinue(prev);
  // Handle surrogate pair when scanning backwards across non-ASCII code points.
  const start =
    prev >= 0xdc00 && prev <= 0xdfff && idx >= 2 ? idx - 2 : idx - 1;
  const cp = src.codePointAt(start);
  if (cp === undefined) return false;
  return UNICODE_IDENT_CONT_RE.test(String.fromCodePoint(cp));
}

function skipWs(src: string, pos: number): number {
  while (pos < src.length) {
    const c = src.charCodeAt(pos);
    if (c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11) {
      pos++;
    } else {
      break;
    }
  }
  return pos;
}

function skipBalancedDelim(
  src: string,
  openPos: number,
  openCh: string,
  closeCh: string,
): number {
  if (src[openPos] !== openCh) return -1;
  let depth = 0;
  for (let i = openPos; i < src.length; i++) {
    const ch = src[i];
    if (ch === openCh) depth++;
    else if (ch === closeCh) {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

function matchUnicodeIdent(src: string, pos: number): number {
  CPP_UNICODE_IDENT_STICKY.lastIndex = pos;
  const match = CPP_UNICODE_IDENT_STICKY.exec(src);
  return match ? pos + match[0].length : -1;
}

/**
 * Skip zero or more C++ / GNU / MSVC declaration attributes starting at `pos`:
 * `[[...]]`, `__attribute__((...))` / `__attribute((...))`, `__declspec(...)`.
 * Uses balanced delimiter scanning so arbitrary macro call nesting inside
 * attribute arguments (e.g. `visibility(STR(default))`) is handled in linear time.
 */
function skipCppDeclAttrs(
  src: string,
  pos: number,
  requireBoundaryForKeywordAttr: boolean,
): { end: number; count: number } {
  let cursor = pos;
  let count = 0;
  while (cursor < src.length) {
    const next = skipWs(src, cursor);
    if (next >= src.length) break;

    if (src[next] === '[' && src[next + 1] === '[') {
      const closed = skipBalancedDelim(src, next, '[', ']');
      if (closed === -1) break;
      cursor = closed;
      count++;
      continue;
    }

    const canStartKeywordAttr =
      !requireBoundaryForKeywordAttr ||
      next > cursor ||
      count > 0 ||
      !isIdentContinueBefore(src, next);

    if (canStartKeywordAttr && src.startsWith('__attribute', next)) {
      let afterKw = next + '__attribute'.length;
      if (src.startsWith('__', afterKw)) afterKw += 2;
      if (!isIdentContinueAt(src, afterKw)) {
        const open1 = skipWs(src, afterKw);
        if (src[open1] === '(') {
          const open2 = skipWs(src, open1 + 1);
          if (src[open2] === '(') {
            const closed = skipBalancedDelim(src, open1, '(', ')');
            if (closed !== -1) {
              cursor = closed;
              count++;
              continue;
            }
          }
        }
      }
    }

    if (canStartKeywordAttr && src.startsWith('__declspec', next)) {
      const afterKw = next + '__declspec'.length;
      if (!isIdentContinueAt(src, afterKw)) {
        const open = skipWs(src, afterKw);
        if (src[open] === '(') {
          const closed = skipBalancedDelim(src, open, '(', ')');
          if (closed !== -1) {
            cursor = closed;
            count++;
            continue;
          }
        }
      }
    }

    break;
  }
  return { end: cursor, count };
}

function isPrecededByTagKeyword(
  src: string,
  pos: number,
  allowEnum: boolean,
): boolean {
  // Walk back over the full whitespace run (which includes masked comments of
  // arbitrary length) and inspect the immediately preceding identifier token.
  let end = pos;
  while (end > 0) {
    const c = src.charCodeAt(end - 1);
    if (c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11) {
      end--;
    } else {
      break;
    }
  }
  if (end === pos || end === 0) return false;
  let start = end;
  while (start > 0 && isIdentContinueBefore(src, start)) {
    const prev = src.charCodeAt(start - 1);
    start -= prev >= 0xdc00 && prev <= 0xdfff && start >= 2 ? 2 : 1;
  }
  const word = src.slice(start, end);
  return word === 'struct' || word === 'union' || (allowEnum && word === 'enum');
}

const C_TYPE_SPECIFIER_KEYWORDS = new Set([
  'void', 'char', 'short', 'int', 'long', 'float', 'double',
  'signed', 'unsigned', '_Bool', 'bool', '_Complex', '_Imaginary',
  '__int8', '__int16', '__int32', '__int64', '__int128',
  '__int128_t', '__uint128_t',
  '_Float16', '_Float32', '_Float64', '_Float128',
  '__float80', '__float128',
  '_Decimal32', '_Decimal64', '_Decimal128',
  'wchar_t', 'char8_t', 'char16_t', 'char32_t',
  '__auto_type', '_BitInt',
  'typeof', 'typeof_unqual', '__typeof', '__typeof__',
]);

const C_TYPE_SPECIFIER_WITH_PARENS = new Set([
  'typeof', 'typeof_unqual', '__typeof', '__typeof__', '_BitInt',
]);

const C_DECL_QUALIFIERS = new Set([
  'const', 'volatile', 'restrict', '__restrict', '__restrict__',
  '_Atomic', '_Alignas', 'alignas',
  'inline', '__inline', '__inline__', 'extern', 'static',
  'register', 'auto', '__extension__', '__signed', '__signed__',
]);

const C_DECLARATOR_MODIFIERS = new Set([
  'const', 'volatile', 'restrict', '__restrict', '__restrict__',
  '_Atomic', '__cdecl', '__stdcall', '__fastcall', '__vectorcall',
  '__thiscall', '__ptr32', '__ptr64', '__unaligned', '_Nonnull', '_Nullable',
]);

type TypedefToken =
  | { kind: 'ident'; text: string }
  | { kind: 'star' }
  | { kind: 'comma' }
  | { kind: 'paren'; innerStart: number; innerEnd: number }
  | { kind: 'bracket' }
  | { kind: 'brace' }
  | { kind: 'other' };

function tokenizeTypedefRange(
  code: string,
  start: number,
  end: number,
): TypedefToken[] {
  const tokens: TypedefToken[] = [];
  let i = start;
  while (i < end) {
    i = skipWs(code, i);
    if (i >= end) break;

    const attrs = skipCppDeclAttrs(code, i, false);
    if (attrs.count > 0 && attrs.end <= end) {
      i = attrs.end;
      continue;
    }

    const ch = code[i]!;
    if (ch === ';') break;
    if (ch === ',') {
      tokens.push({ kind: 'comma' });
      i++;
      continue;
    }
    if (ch === '*') {
      tokens.push({ kind: 'star' });
      i++;
      continue;
    }
    if (ch === '{') {
      const closed = skipBalancedDelim(code, i, '{', '}');
      if (closed === -1 || closed > end) break;
      tokens.push({ kind: 'brace' });
      i = closed;
      continue;
    }
    if (ch === '[') {
      const closed = skipBalancedDelim(code, i, '[', ']');
      if (closed === -1 || closed > end) break;
      tokens.push({ kind: 'bracket' });
      i = closed;
      continue;
    }
    if (ch === '(') {
      const closed = skipBalancedDelim(code, i, '(', ')');
      if (closed === -1 || closed > end) break;
      tokens.push({ kind: 'paren', innerStart: i + 1, innerEnd: closed - 1 });
      i = closed;
      continue;
    }

    const identEnd = matchUnicodeIdent(code, i);
    if (identEnd !== -1 && identEnd <= end) {
      tokens.push({ kind: 'ident', text: code.slice(i, identEnd) });
      i = identEnd;
      continue;
    }

    tokens.push({ kind: 'other' });
    i++;
  }
  return tokens;
}

function extractDeclaratorNameFromTokens(
  code: string,
  tokens: TypedefToken[],
  startIndex: number,
): string | null {
  let i = startIndex;
  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (tok.kind === 'star') {
      i++;
      continue;
    }
    if (tok.kind === 'ident' && C_DECLARATOR_MODIFIERS.has(tok.text)) {
      i++;
      continue;
    }
    break;
  }
  if (i >= tokens.length) return null;
  const first = tokens[i]!;
  if (first.kind === 'ident') {
    // Everything following the declared identifier (`(void)`, `[4]`, trailing
    // macro annotations such as `LABEL(class)`) is suffix/annotation, never
    // the declarator's own name.
    return first.text;
  }
  if (first.kind === 'paren') {
    // Parenthesized declarators such as `(*class)(void)` or `(class)`.
    const inner = tokenizeTypedefRange(code, first.innerStart, first.innerEnd);
    return extractDeclaratorNameFromTokens(code, inner, 0);
  }
  return null;
}

/**
 * Extract the declared alias names from a single C `typedef ... ;` statement
 * spanning `[afterTypedef, semiPos)`.
 */
function extractCTypedefNames(
  code: string,
  afterTypedef: number,
  semiPos: number,
): string[] {
  const allTokens = tokenizeTypedefRange(code, afterTypedef, semiPos);
  if (allTokens.length === 0) return [];

  // Split top-level declarators on commas.
  const groups: TypedefToken[][] = [[]];
  for (const tok of allTokens) {
    if (tok.kind === 'comma') {
      groups.push([]);
    } else {
      groups[groups.length - 1]!.push(tok);
    }
  }

  const firstGroup = groups[0]!;
  let i = 0;
  let hasTypeSpecifier = false;

  // Consume declaration specifiers from the first declarator group.
  while (i < firstGroup.length) {
    const tok = firstGroup[i]!;
    if (tok.kind === 'ident' && C_DECL_QUALIFIERS.has(tok.text)) {
      i++;
      if (tok.text === '_Atomic' && firstGroup[i]?.kind === 'paren') {
        // C11 `_Atomic(type-name)` is a type specifier, not a parenthesized declarator.
        hasTypeSpecifier = true;
        i++;
      } else if (
        (tok.text === '_Alignas' || tok.text === 'alignas') &&
        firstGroup[i]?.kind === 'paren'
      ) {
        i++;
      }
      continue;
    }
    if (tok.kind === 'ident' && C_TYPE_SPECIFIER_KEYWORDS.has(tok.text)) {
      hasTypeSpecifier = true;
      i++;
      if (
        C_TYPE_SPECIFIER_WITH_PARENS.has(tok.text) &&
        firstGroup[i]?.kind === 'paren'
      ) {
        i++;
      }
      continue;
    }
    if (
      tok.kind === 'ident' &&
      (tok.text === 'struct' || tok.text === 'union' || tok.text === 'enum')
    ) {
      hasTypeSpecifier = true;
      i++;
      if (
        firstGroup[i]?.kind === 'ident' &&
        (firstGroup[i + 1]?.kind === 'brace' || i + 1 < firstGroup.length)
      ) {
        i++;
      }
      if (firstGroup[i]?.kind === 'brace') i++;
      continue;
    }
    // C++ elaborated class typedef: `typedef [const] class Foo Bar;`
    if (
      tok.kind === 'ident' &&
      tok.text === 'class' &&
      !hasTypeSpecifier &&
      firstGroup[i + 1]?.kind === 'ident'
    ) {
      hasTypeSpecifier = true;
      i += 2;
      if (firstGroup[i]?.kind === 'brace') i++;
      continue;
    }
    // User-defined type name (e.g. `typedef size_t class;`) — at most one when
    // no built-in/tag type specifier was seen yet, and only if another token
    // remains to serve as the declarator.
    if (tok.kind === 'ident' && !hasTypeSpecifier && i + 1 < firstGroup.length) {
      hasTypeSpecifier = true;
      i++;
      continue;
    }
    break;
  }

  if (!hasTypeSpecifier) return [];

  const names: string[] = [];
  const firstName = extractDeclaratorNameFromTokens(code, firstGroup, i);
  if (firstName) names.push(firstName);
  for (let g = 1; g < groups.length; g++) {
    const name = extractDeclaratorNameFromTokens(code, groups[g]!, 0);
    if (name) names.push(name);
  }
  return names;
}

const CLASS_TYPEDEF = 1;
const NAMESPACE_TYPEDEF = 2;

interface HeaderDirective {
  end: number;
  kind: 'if' | 'alternate' | 'endif';
  cActive: boolean;
}

interface ConditionalFrame {
  parentC: boolean;
  parentCpp: boolean;
  remainingC: boolean;
  remainingCpp: boolean;
}

interface HeaderTypedef {
  at: number;
  mask: number;
  until: number;
}

interface AliasScope {
  classEnd: number;
  namespaceEnd: number;
}

const NO_HEADER_ALIASES: AliasScope = { classEnd: 0, namespaceEnd: 0 };

interface CppHeaderView {
  code: string;
  aliases: Array<AliasScope & { at: number }>;
}

// Only detection uses this view. Replacing an entire logical line preserves
// offsets for the typedef cursor and the line boundary for the regex heuristics.
function blankHeaderRange(code: string, start: number, end: number): string {
  if (start === end) return '';
  return code[end - 1] === '\n'
    ? ' '.repeat(end - start - 1) + '\n' : ' '.repeat(end - start);
}

function readHeaderDirectives(code: string, collectTypedefs: boolean) {
  const directives: HeaderDirective[] = [];
  const declarations: string[] = [];
  const cppParts: string[] = [];
  const stack: ConditionalFrame[] = [];
  let copiedC = 0;
  let copiedCpp = 0;
  let c = true;
  let cpp = true;
  const line = /^[ \t\v\f\r]*#[ \t\v\f\r]*([a-zA-Z_]\w*)?/gm;
  let match: RegExpExecArray | null;
  while ((match = line.exec(code)) !== null) {
    const args = line.lastIndex;
    const newline = code.indexOf('\n', args);
    const end = newline < 0 ? code.length : newline + 1;
    line.lastIndex = end;
    if (collectTypedefs) {
      declarations.push(c ? code.slice(copiedC, match.index) : blankHeaderRange(code, copiedC, match.index),
        blankHeaderRange(code, match.index, end));
      copiedC = end;
    }

    const keyword = match[1];
    let condition: readonly [boolean | undefined, boolean | undefined];
    if (keyword === 'if' || keyword === 'elif') {
      condition = headerCondition(code.slice(args, end));
    } else if (keyword === 'ifdef' || keyword === 'ifndef' || keyword === 'elifdef' || keyword === 'elifndef') {
      const negated = keyword.endsWith('ndef');
      condition = code.slice(args, end).trim() === '__cplusplus' ? [negated, !negated] : [undefined, undefined];
    } else if (keyword === 'else' || keyword === 'endif') {
      condition = [true, true];
    } else {
      continue;
    }

    cppParts.push(cpp ? code.slice(copiedCpp, match.index) : blankHeaderRange(code, copiedCpp, match.index),
      blankHeaderRange(code, match.index, end));
    copiedCpp = end;

    const [cTest, cppTest] = condition;
    let kind: HeaderDirective['kind'];
    if (keyword === 'if' || keyword === 'ifdef' || keyword === 'ifndef') {
      kind = 'if';
      stack.push({
        parentC: c, parentCpp: cpp,
        remainingC: c && cTest !== true, remainingCpp: cpp && cppTest !== true,
      });
      c = c && cTest !== false;
      cpp = cpp && cppTest !== false;
    } else {
      const frame = stack.at(-1);
      if (!frame) continue;
      if (keyword === 'endif') {
        kind = 'endif';
        stack.pop();
        c = frame.parentC;
        cpp = frame.parentCpp;
      } else {
        kind = 'alternate';
        c = frame.remainingC && cTest !== false;
        cpp = frame.remainingCpp && cppTest !== false;
        if (cTest === true) frame.remainingC = false;
        if (cppTest === true) frame.remainingCpp = false;
      }
    }
    directives.push({ end, kind, cActive: c });
  }
  if (declarations.length) declarations.push(c ? code.slice(copiedC) : blankHeaderRange(code, copiedC, code.length));
  if (cppParts.length) cppParts.push(cpp ? code.slice(copiedCpp) : blankHeaderRange(code, copiedCpp, code.length));
  return {
    directives,
    declarations: declarations.length ? declarations.join('') : code,
    cppCode: cppParts.length ? cppParts.join('') : code,
  };
}

/** Scan disjoint typedef statements once; only two names affect language selection. */
function collectHeaderAliases(code: string): HeaderTypedef[] {
  const aliases: HeaderTypedef[] = [];
  let pos = 0;
  while ((pos = code.indexOf('typedef', pos)) !== -1) {
    const after = pos + 'typedef'.length;
    if (isIdentContinueBefore(code, pos) || isIdentContinueAt(code, after)) {
      pos = after;
      continue;
    }
    let end = after;
    while (end < code.length && code[end] !== ';') {
      if (code[end] === '{') {
        const close = skipBalancedDelim(code, end, '{', '}');
        if (close < 0) return aliases;
        end = close;
      } else {
        end++;
      }
    }
    if (end === code.length) break;
    if (/class|namespace/.test(code.slice(after, end))) {
      const names = extractCTypedefNames(code, after, end);
      const mask = (names.includes('class') ? CLASS_TYPEDEF : 0)
        | (names.includes('namespace') ? NAMESPACE_TYPEDEF : 0);
      if (mask) aliases.push({ at: end + 1, mask, until: code.length });
    }
    pos = end + 1;
  }
  return aliases;
}

/** Restrict aliases to proven brace scopes. Some generated headers spell a
 * single closing brace in multiple #if arms. A brace that crosses an arm
 * boundary cannot prove where an alias expires for every C configuration. */
function limitAliasScopes(code: string, directives: HeaderDirective[], aliases: HeaderTypedef[]): void {
  if (!code.includes('}')) return;
  interface BraceScope { outer?: BraceScope; aliases: HeaderTypedef[] }
  let scope: BraceScope | undefined;
  const branches: Array<{ entry?: BraceScope; balanced: boolean }> = [];
  let alias = 0;
  let directive = 0;
  for (let i = 0; i <= code.length; i++) {
    const next = directives[directive];
    if (next?.end === i) {
      directive++;
      if (next.kind === 'if') {
        branches.push({ entry: scope, balanced: true });
      } else {
        const branch = branches[branches.length - 1]!;
        if (scope !== branch.entry) branch.balanced = false;
        if (next.kind === 'alternate') {
          scope = branch.entry;
        } else {
          branches.pop();
          if (!branch.balanced) scope = undefined;
        }
      }
    }
    if (code[i] === '{') {
      scope = { outer: scope, aliases: [] };
    } else if (code[i] === '}' && scope) {
      const branch = branches.at(-1);
      if (branch && scope === branch.entry) {
        branch.balanced = false;
        scope = undefined;
      } else {
        for (const local of scope.aliases) local.until = i;
        scope = scope.outer;
      }
    } else if (aliases[alias]?.at === i + 1) {
      scope?.aliases.push(aliases[alias]!);
      alias++;
    }
  }
}

function mergeAliasScopes(a: AliasScope, b: AliasScope): AliasScope {
  return { classEnd: Math.max(a.classEnd, b.classEnd), namespaceEnd: Math.max(a.namespaceEnd, b.namespaceEnd) };
}

/**
 * Merge typedefs and conditional directives in source order. Siblings start
 * with the same incoming typedefs. At #endif, any typedef in a reachable C
 * branch can be visible afterwards. C++-only code sees none of these aliases.
 */
function cppHeaderView(code: string): CppHeaderView {
  const needsAliases = code.includes('typedef') && /class|namespace/.test(code);
  const { directives, declarations, cppCode } = readHeaderDirectives(code, needsAliases);
  const definitions = needsAliases ? collectHeaderAliases(declarations) : [];
  const aliases: CppHeaderView['aliases'] = [];
  if (!definitions.length) return { code: cppCode, aliases };
  limitAliasScopes(declarations, directives, definitions);
  const stack: Array<{ entry: AliasScope; exits: AliasScope }> = [];
  let nextAlias = 0;
  let current = NO_HEADER_ALIASES;
  let visible = NO_HEADER_ALIASES;
  let cActive = true;

  function record(at: number): void {
    const next = cActive ? current : NO_HEADER_ALIASES;
    if (next.classEnd !== visible.classEnd || next.namespaceEnd !== visible.namespaceEnd) {
      aliases.push({ at, ...next });
      visible = next;
    }
  }

  function consumeAliases(end: number): void {
    while (nextAlias < definitions.length && definitions[nextAlias]!.at <= end) {
      const alias = definitions[nextAlias++]!;
      current = mergeAliasScopes(current, {
        classEnd: alias.mask & CLASS_TYPEDEF ? alias.until : 0,
        namespaceEnd: alias.mask & NAMESPACE_TYPEDEF ? alias.until : 0,
      });
      record(alias.at);
    }
  }

  for (const directive of directives) {
    consumeAliases(directive.end);
    if (directive.kind === 'if') {
      stack.push({ entry: current, exits: current });
    } else {
      const frame = stack[stack.length - 1]!;
      if (cActive) frame.exits = mergeAliasScopes(frame.exits, current);
      if (directive.kind === 'endif') {
        current = frame.exits;
        stack.pop();
      } else {
        current = frame.entry;
      }
    }
    cActive = directive.cActive;
    record(directive.end);
  }
  consumeAliases(code.length);
  return { code: cppCode, aliases };
}

function hasNamespaceDeclarator(code: string, afterName: number, aliasMask: number): boolean {
  let cur = afterName;
  while (true) {
    const separator = skipWs(code, cur);
    if (!code.startsWith('::', separator)) break;
    let next = skipWs(code, separator + 2);
    if (code.startsWith('inline', next) && !isIdentContinueAt(code, next + 6)) {
      next = skipWs(code, next + 6);
    }
    cur = matchUnicodeIdent(code, next);
    if (cur < 0) return false;
  }
  const end = skipWs(code, skipCppDeclAttrs(code, cur, true).end);
  if (code[end] === '{') return true;
  if (code[end] !== '=' || (aliasMask & NAMESPACE_TYPEDEF)) return false;
  const rhs = skipWs(code, end + 1);
  return code.startsWith('::', rhs) || matchUnicodeIdent(code, rhs) !== -1;
}

function looksLikeCpp({ code, aliases }: CppHeaderView): boolean {
  if (CPP_OTHER_RE.test(code)) return true;
  let nextAlias = 0;
  let visible = NO_HEADER_ALIASES;
  for (const match of code.matchAll(/class|namespace/g)) {
    const pos = match.index!;
    const after = pos + match[0].length;
    const namespace = match[0] === 'namespace';
    if (isIdentContinueBefore(code, pos) || isIdentContinueAt(code, after)
      || isPrecededByTagKeyword(code, pos, namespace)) continue;

    while (nextAlias < aliases.length && aliases[nextAlias]!.at <= pos) {
      visible = aliases[nextAlias++]!;
    }
    const mask = (pos < visible.classEnd ? CLASS_TYPEDEF : 0) | (pos < visible.namespaceEnd ? NAMESPACE_TYPEDEF : 0);
    const leading = skipCppDeclAttrs(code, after, true);
    const name = skipWs(code, leading.end);
    if (namespace && code[name] === '{') return true;
    if (!leading.count && name === after) continue;
    const endName = matchUnicodeIdent(code, name);
    if (endName < 0) continue;
    if (namespace) {
      if (hasNamespaceDeclarator(code, endName, mask)) return true;
    } else {
      const end = skipWs(code, skipCppDeclAttrs(code, endName, true).end);
      const final = code.startsWith('final', end) && !isIdentContinueAt(code, end + 5);
      const term = code[final ? skipWs(code, end + 5) : end];
      if (term === '{' || ((term === ';' || term === ':') && (final || !(mask & CLASS_TYPEDEF)))) return true;
    }
  }
  return false;
}

const C_NOISE_RE = /\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:[^"\\\n]|\\(?:\r\n|[\s\S]))*"|'(?:[^'\\\n]|\\(?:\r\n|[\s\S]))*'/g;
const C_DIRECTIVE_RE = /^[ \t]*#(?:[^\\\n]|\\(?:\r\n|[\s\S]))*/gm;

function cDeclarationView(source: string): string {
  return source.replace(C_NOISE_RE, ' ').replace(C_DIRECTIVE_RE, '');
}

const CPP_ID = String.raw`[A-Za-z_]\w*`;
const CPP_QID = String.raw`${CPP_ID}(?:::${CPP_ID})*`;
const CPP_TEMPLATE_ARGS = String.raw`<[\w\s:*,]*(?:<[\w\s:*,]*>[\w\s:*,]*)*>`;
const C_STATEMENT_START = String.raw`(?:^|[;{}])\s*`;

const CPP_CONST_REF_RE = new RegExp(
  String.raw`\bconst\s+(?:(?:unsigned|signed|short|long|struct|union|enum|class|typename)\s+)*` +
    String.raw`${CPP_QID}(?:${CPP_TEMPLATE_ARGS})?(?:\s*\*)*\s*&(?![&=])|\bconst\s*&(?![&=])`
);

const CPP_TEMPLATE_DECLARATION_RE = new RegExp(
  C_STATEMENT_START +
    String.raw`(?:(?:extern|static|inline|const|volatile|typedef|constexpr|thread_local|mutable)\s+)*` +
    String.raw`${CPP_QID}${CPP_TEMPLATE_ARGS}[\s*&]*(?:const\b[\s*&]*)?${CPP_ID}\s*[;=(\[{]`
);

const CPP_FUNCTION_HEAD_RE = new RegExp(
  C_STATEMENT_START + String.raw`((?:${CPP_QID}(?:${CPP_TEMPLATE_ARGS})?[\s*&]+){1,8})(${CPP_ID})\s*\(`,
  'g'
);

const C_STATEMENT_KEYWORDS = new Set([
  'return', 'else', 'if', 'while', 'for', 'switch', 'do', 'case', 'default', 'goto', 'break', 'continue',
  'sizeof', 'asm', '__asm', '__asm__',
]);

const C_DECL_SPECIFIERS = new Set([
  'extern', 'static', 'inline', '__inline', '__inline__', 'const', 'volatile', 'register', 'typedef',
  'restrict', '__restrict', '__extension__', 'thread_local', '_Thread_local', '__thread', 'constexpr',
]);

const C_NOT_FUNCTION_NAMES = new Set([
  'if', 'while', 'for', 'switch', 'return', 'sizeof', 'typeof', '__typeof', '__typeof__', 'typeof_unqual',
  '_Alignof', 'alignof', '__alignof__', '_Alignas', 'alignas', '_Atomic', '_Generic', '_Static_assert',
  'static_assert', '__attribute', '__attribute__', '__declspec', 'asm', '__asm', '__asm__', 'volatile',
  '__volatile__', 'decltype', 'noexcept', 'throw', 'defined', '__builtin_offsetof', '__builtin_va_arg',
]);

function topLevelParameters(code: string, open: number): string | null {
  let depth = 0;
  let nested = false;
  let close = -1;
  const end = Math.min(code.length, open + 4000);
  for (let i = open + 1; i < end && close < 0; i++) {
    const ch = code.charCodeAt(i);
    if (ch === 0x3b /* ; */ || ch === 0x7b /* { */ || ch === 0x7d /* } */) return null;
    if (ch === 0x28 /* ( */ || ch === 0x5b /* [ */) {
      depth++;
      nested = true;
    } else if (ch === 0x29 /* ) */ || ch === 0x5d /* ] */) {
      if (depth === 0) {
        if (ch !== 0x29) return null;
        close = i;
      } else depth--;
    }
  }
  if (close < 0) return null;
  let params = code.slice(open + 1, close);
  if (!/[&=<]/.test(params)) return null;
  while (nested && /[([]/.test(params)) {
    const flat = params.replace(/\([^()[\]]*\)|\[[^()[\]]*\]/g, ' ');
    if (flat === params) return null;
    params = flat;
  }
  return params;
}

const CPP_REFERENCE_PARAMETER_RE = /[\w>*]&(?=[\s,]|$)|[\w>*]\s+&(?=[A-Za-z_])|[\w>*]\s*&\s*(?:,|$)/;
const CPP_DEFAULT_ARGUMENT_RE = new RegExp(
  String.raw`(?:^|,)\s*(?:${CPP_QID}(?:${CPP_TEMPLATE_ARGS})?[\s*&]+)+${CPP_ID}\s*=(?!=)`
);
const CPP_TEMPLATE_PARAMETER_RE = new RegExp(
  String.raw`(?:^|,)\s*(?:(?:const|volatile|struct|class|typename|enum)\s+)*${CPP_QID}${CPP_TEMPLATE_ARGS}`
);

function hasCppParameterSyntax(params: string): boolean {
  return (
    CPP_REFERENCE_PARAMETER_RE.test(params) ||
    CPP_DEFAULT_ARGUMENT_RE.test(params) ||
    CPP_TEMPLATE_PARAMETER_RE.test(params)
  );
}

/**
 * Heuristic: does a `.h` file declare something with syntax only C++ has
 * (#3397)? Covers declaration-only C++ headers with reference parameters,
 * default arguments, or template-instantiated types.
 */
export function findCppDeclarationSyntax(source: string): string | null {
  if (/^[ \t]*#[ \t]*import\b/m.test(source)) return null;
  const code = cDeclarationView(source);
  if (code.includes('@')) return null;

  const constRef = CPP_CONST_REF_RE.exec(code);
  if (constRef) return constRef[0].trim();
  const templateDecl = CPP_TEMPLATE_DECLARATION_RE.exec(code);
  if (templateDecl) return templateDecl[0].replace(/^[;{}]/, '').trim();

  CPP_FUNCTION_HEAD_RE.lastIndex = 0;
  for (let m = CPP_FUNCTION_HEAD_RE.exec(code); m; m = CPP_FUNCTION_HEAD_RE.exec(code)) {
    const name = m[2]!;
    if (C_NOT_FUNCTION_NAMES.has(name) || /^_*[A-Z][A-Z0-9_]*$/.test(name)) continue;
    const words = m[1]!.replace(/<[^<>]*(?:<[^<>]*>[^<>]*)*>/g, ' ').match(/[A-Za-z_]\w*/g) ?? [];
    if (words.some((w) => C_STATEMENT_KEYWORDS.has(w))) continue;
    if (words.every((w) => C_DECL_SPECIFIERS.has(w))) continue;
    const open = m.index + m[0].length - 1;
    const params = topLevelParameters(code, open);
    if (params !== null && hasCppParameterSyntax(params)) {
      return `${m[0].replace(/^[;{}]/, '').trim()}${params})`;
    }
  }
  return null;
}

/**
 * Heuristic: does a .h file contain Objective-C constructs?
 */
function looksLikeObjc(code: string): boolean {
  return /@(?:interface|implementation|protocol|synthesize)\b/.test(code);
}

/**
 * Check if a language is supported (has a grammar defined).
 * Returns true if the grammar exists, even if not yet loaded.
 */
export function isLanguageSupported(language: Language): boolean {
  if (language === 'svelte') return true; // custom extractor (script block delegation)
  if (language === 'vue') return true; // custom extractor (script block delegation)
  if (language === 'liquid') return true; // custom regex extractor
  if (language === 'razor') return true; // custom RazorExtractor (.cshtml/.razor markup)
  if (language === 'yaml') return true; // file-level tracking only; Drupal routing extraction via framework resolver
  if (language === 'twig') return true; // file-level tracking only
  if (language === 'xml') return true; // MyBatis mapper extractor
  if (language === 'properties') return true; // Spring config keys
  if (language === 'unknown') return false;
  return language in WASM_GRAMMAR_FILES;
}

/**
 * Check if a grammar has been loaded and is ready for parsing.
 */
export function isGrammarLoaded(language: Language): boolean {
  if (language === 'svelte' || language === 'vue' || language === 'liquid' || language === 'razor') return true;
  if (language === 'yaml' || language === 'twig') return true; // no WASM grammar needed
  if (language === 'xml' || language === 'properties') return true; // no WASM grammar needed
  return languageCache.has(language);
}

/**
 * Languages tracked at the file-record level only: parsing emits zero symbol
 * nodes, but the file is still stored (and framework resolvers may add per-file
 * references later, e.g. Drupal routing yml, Spring `@Value` against
 * application.properties). This is the canonical set behind the no-symbol
 * branch in `tree-sitter.ts`; `xml` is intentionally excluded because its
 * MyBatis extractor emits a file node. Callers use this to count such files as
 * indexed rather than skipped, so it must stay in sync with that branch.
 */
export function isFileLevelOnlyLanguage(language: Language): boolean {
  return language === 'yaml' || language === 'twig' || language === 'properties';
}

/**
 * Get all supported languages (those with grammar definitions).
 */
export function getSupportedLanguages(): Language[] {
  return [...(Object.keys(WASM_GRAMMAR_FILES) as GrammarLanguage[]), 'svelte', 'vue', 'liquid'];
}

/**
 * Reset the cached parser for a language to reclaim WASM heap memory.
 * The tree-sitter WASM runtime accumulates fragmented memory over thousands
 * of parses. Deleting and recreating the Parser instance forces the WASM
 * heap to reset, preventing "memory access out of bounds" crashes in
 * large repos.
 */
export function resetParser(language: Language): void {
  const old = parserCache.get(language);
  if (old) {
    old.delete();
    parserCache.delete(language);
  }
}

/**
 * Clear parser/grammar caches (useful for testing)
 */
export function clearParserCache(): void {
  for (const parser of parserCache.values()) {
    parser.delete();
  }
  parserCache.clear();
  // Note: languageCache is NOT cleared — WASM languages persist.
  // To fully re-init, set parserInitialized = false and call initGrammars() again.
  unavailableGrammarErrors.clear();
}

/**
 * Report grammars that failed to load.
 */
export function getUnavailableGrammarErrors(): Partial<Record<Language, string>> {
  const out: Partial<Record<Language, string>> = {};
  for (const [language, message] of unavailableGrammarErrors.entries()) {
    out[language] = message;
  }
  return out;
}

/**
 * Get language display name
 */
export function getLanguageDisplayName(language: Language): string {
  const names: Record<Language, string> = {
    typescript: 'TypeScript',
    javascript: 'JavaScript',
    tsx: 'TypeScript (TSX)',
    jsx: 'JavaScript (JSX)',
    python: 'Python',
    go: 'Go',
    rust: 'Rust',
    java: 'Java',
    c: 'C',
    cpp: 'C++',
    csharp: 'C#',
    razor: 'Razor/Blazor',
    php: 'PHP',
    ruby: 'Ruby',
    swift: 'Swift',
    kotlin: 'Kotlin',
    dart: 'Dart',
    svelte: 'Svelte',
    vue: 'Vue',
    liquid: 'Liquid',
    pascal: 'Pascal / Delphi',
    scala: 'Scala',
    lua: 'Lua',
    luau: 'Luau',
    objc: 'Objective-C',
    yaml: 'YAML',
    twig: 'Twig',
    xml: 'XML',
    properties: 'Java properties',
    unknown: 'Unknown',
  };
  return names[language] || language;
}
