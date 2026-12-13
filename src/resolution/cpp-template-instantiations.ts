/**
 * A C++ template parameter reaches the classes the template is instantiated
 * with (#3196).
 *
 * Whole-graph synthesis pass over failed C++ references that go through a
 * template parameter (`T::method()`, `var.method()` where `T var`, constructor
 * calls `T x(a, b)`, or type instantiations). Bounded by `CPP_TEMPLATE_ARGUMENT_CAP`
 * (40 classes per slot) and `CPP_TEMPLATE_SITE_CAP` (1024 naming files / call
 * sites per template) so generic containers never fan out into noise.
 */
import type { Edge, EdgeKind, Node } from '../types';
import type { QueryBuilder } from '../db/queries';
import type { ResolutionContext, UnresolvedRef } from './types';
import { matchCppConstructor } from './cpp-constructor';
import { cppMacroNamespaceFrames, cppNamespaceAliasWalk } from './cpp-namespaces';
import { cppLiteralsBlanked, cppNonCodeLines } from './cpp-raw-strings';
import { cppClassWritten, type CppNameSite } from './cpp-supertypes';
import {
  cppAliasWrittenAt,
  cppAliasedClass,
  cppClassNamed,
  cppDeclaresLocalAlias,
  cppParentScope,
  cppTemplateHeads,
  cppTemplateParametersIn,
  cppTypeNamed,
  cppTypeNamesDeclared,
  cppTypeSegments,
  isCppPointerType,
  resolveCppAliasedType,
  stripCppTemplateArguments,
  type CppTemplateParameter,
} from './cpp-type-aliases';
import { cppCallTemplateArguments, splitCppTopLevel } from './cpp-templates';
import { cppArgumentRawType, cppMethodOf, lookupCppFieldRawType } from './name-matcher';
import { LRUCache } from './lru-cache';
import { stripCommentsForRegex } from './strip-comments';

export const CPP_TEMPLATE_ARGUMENT_CAP = 40;
export const CPP_TEMPLATE_SITE_CAP = 1024;

const MAX_TEMPLATE_HOPS = 4;
const MAX_ARGUMENT_LIST = 64 * 1024;
const HEAD_WINDOW = 400;
const MAX_FILES_HELD = 2048;
const MAX_TEMPLATES_HELD = 1024;
const MAX_SEEN_HELD = 65_536;
const EMPTY_BITS = new Uint32Array(0);

const CLASS_KINDS: ReadonlySet<string> = new Set(['class', 'struct', 'union']);
const FUNCTION_KINDS: ReadonlySet<string> = new Set(['function', 'method']);
const DECLARATION_KINDS: ReadonlySet<string> = new Set([
  ...CLASS_KINDS,
  ...FUNCTION_KINDS,
  'type_alias',
  'variable',
  'constant',
]);

// Exclude lowercase `.c` files (pure C translation units cannot hold C++ templates or instantiations).
// Note: `.C` (uppercase, Unix C++) is checked case-sensitively so `/i` cannot match `.c`.
const CPP_EXT_CI = /\.(?:h|cc|cpp|cxx|hpp|hh|hxx|cppm|ipp|inl|tcc)$/i;
const isCppTemplateFile = (file: string): boolean => file.endsWith('.C') || CPP_EXT_CI.test(file);
const IDENTIFIER = /^[A-Za-z_]\w*$/;
const VALUE_CALL = /^([A-Za-z_]\w*)\.([A-Za-z_]\w*)$/;
const CV_QUALIFIER = /\b(?:const|volatile|typename|mutable|static)\b/g;
const DECLARED_VALUE =
  /\b([A-Za-z_]\w*)(?:\s*::\s*[A-Za-z_]\w*)*(?:\s*<[^<>;{}()]*>)?[\s*&]+(?:[A-Z][A-Z0-9_]*\s+)*(?=([A-Za-z_]\w*)\b)/g;

const TYPED_SUITE =
  /\b(?:TYPED_TEST_(?:SUITE|CASE)\s*\(|INSTANTIATE_TYPED_TEST_(?:SUITE|CASE)_P\s*\(\s*[A-Za-z_]\w*\s*,)\s*((?:::\s*)?[A-Za-z_]\w*(?:\s*::\s*[A-Za-z_]\w*)*)\s*,/g;
const ANONYMOUS = '<anonymous>';
const SPECIALIZATION_HEAD =
  /^(?:class|struct|union)\s+(?:[A-Z][A-Z0-9_]*(?:\([^()]*\))?\s+)*((?:[A-Za-z_]\w*\s*::\s*)*[A-Za-z_]\w*)\s*</;
const CLASS_HEAD = /\b(?:class|struct|union)\s+(?:[A-Z][A-Z0-9_]*(?:\([^()]*\))?\s+)*(?:[\w:]+::\s*)?$/;
const CONDITION = /\b(?:enable_if|void_t|disjunction|conjunction|negation|conditional|requires)\w*|\bis_\w+/;

type MaybeYield = () => Promise<void>;

interface Template {
  key: string;
  kind: 'class' | 'alias' | 'function';
  name: string;
  node: Node;
  parameters: readonly CppTemplateParameter[];
  pattern: readonly string[] | null;
}

interface Slot {
  template: Template;
  index: number;
}

interface Through {
  slot: Slot;
  parameter: string;
  types: readonly string[];
  member: string | null;
  arity: number | null;
}

interface Place {
  file: string;
  line: number;
  scope: string;
  around: Node | null;
  templates: readonly Template[];
  parameters: ReadonlySet<string>;
  ref: UnresolvedRef;
}

interface Argument {
  text: string;
  place: Place;
}

interface Instantiation {
  args: readonly Argument[];
}

interface Call {
  ref: UnresolvedRef;
  place: Place;
  args: readonly Argument[] | null;
}

interface PatternItem {
  text: string;
  parameter?: string;
  pack?: boolean;
  condition?: boolean;
  shape?: RegExp;
  words: readonly string[];
}

interface Specialization {
  pattern: readonly PatternItem[];
  written: string;
}

interface WrittenTemplate {
  instantiations: Instantiation[];
  specializations: Specialization[];
}

interface Source {
  text: string;
  lineAt: (offset: number) => number;
}

function makeLineAt(text: string, startLine = 1): (offset: number) => number {
  const starts: number[] = [0];
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) {
    starts.push(i + 1);
  }
  return (offset: number): number => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid]! <= offset) lo = mid;
      else hi = mid - 1;
    }
    return startLine + lo;
  };
}

function balancedParenBody(text: string, open: number): string | null {
  if (text[open] !== '(') return null;
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < text.length && text[j] !== ch) j += text[j] === '\\' ? 2 : 1;
      i = j;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')' && --depth === 0) return text.slice(open + 1, i);
  }
  return null;
}

function cppOverloadParameters(node: Node, name: string, ctx: ResolutionContext): string | null {
  const head = node.signature && node.signature.includes('(')
    ? node.signature
    : (ctx.getFileLines?.(node.filePath) ?? ctx.readFile(node.filePath)?.split(/\r?\n/) ?? [])
        .slice(Math.max(0, node.startLine - 1), node.startLine + 6)
        .join('\n')
        .slice(node.startColumn);
  const re = new RegExp(`(?<![\\w$])${escapeRegExp(name)}\\s*(?:<[^>]*>\\s*)?\\(`);
  const m = re.exec(head);
  if (!m) return null;
  return balancedParenBody(head, m.index + m[0].length - 1);
}

function cppCallArguments(ref: UnresolvedRef, name: string, ctx: ResolutionContext): string[] | null {
  const lines = ctx.getFileLines?.(ref.filePath) ?? ctx.readFile(ref.filePath)?.split(/\r?\n/) ?? [];
  const text = lines.slice(Math.max(0, ref.line - 1), ref.line + 4).join('\n');
  const start = Math.max(0, ref.column);
  const re = new RegExp(`(?<![\\w$])${escapeRegExp(name)}\\s*(?:<[^>]*>\\s*)?\\(`, 'g');
  re.lastIndex = Math.max(0, start - name.length - 4);
  const m = re.exec(text);
  if (!m) return null;
  const body = balancedParenBody(text, m.index + m[0].length - 1);
  return body === null ? null : splitCppTopLevel(body);
}

function isCppLocalName(name: string, caller: Node, ref: UnresolvedRef, ctx: ResolutionContext): boolean {
  if (caller.filePath !== ref.filePath) return false;
  const lines = ctx.getFileLines?.(caller.filePath) ?? ctx.readFile(caller.filePath)?.split(/\r?\n/);
  if (!lines) return false;
  const slice = lines.slice(Math.max(0, caller.startLine - 1), Math.min(ref.line, lines.length)).join('\n');
  const escaped = escapeRegExp(name);
  return new RegExp(`\\b[A-Za-z_][\\w:]*(?:\\s*<[^<>;{}()]*>)?[\\s*&]+(?:const\\s+)?${escaped}\\s*(?:[=,;\\)\\[]|\\{)`).test(slice);
}

function cppCallersMemberRaw(name: string, caller: Node, ref: UnresolvedRef, ctx: ResolutionContext): string | null {
  if (!caller.qualifiedName.includes('::')) return null;
  const owner = stripCppTemplateArguments(caller.qualifiedName.slice(0, caller.qualifiedName.lastIndexOf('::')));
  return owner ? lookupCppFieldRawType(owner, name, ref, ctx) : null;
}

function argumentsBetween(text: string, open: number, close: number): Array<{ text: string; offset: number }> {
  const out: Array<{ text: string; offset: number }> = [];
  let depth = 0;
  let parens = 0;
  let start = open + 1;
  const push = (end: number): void => {
    const raw = text.slice(start, end);
    const trimmed = raw.trim();
    if (trimmed) out.push({ text: trimmed, offset: start + raw.indexOf(trimmed) });
  };
  for (let i = open + 1; i < close; i++) {
    const c = text[i]!;
    if (c === '(' || c === '[') parens++;
    else if (c === ')' || c === ']') parens--;
    else if (parens > 0) continue;
    else if (c === '<') depth++;
    else if (c === '>' && text[i - 1] !== '-') depth--;
    else if (c === ',' && depth === 0) {
      push(i);
      start = i + 1;
    }
  }
  push(close);
  return out;
}

function closingAngle(text: string, open: number): number {
  let depth = 0;
  let parens = 0;
  const end = Math.min(text.length, open + MAX_ARGUMENT_LIST);
  for (let i = open; i < end; i++) {
    const c = text[i]!;
    if (c === '(' || c === '[') parens++;
    else if (c === ')' || c === ']') {
      if (--parens < 0) return -1;
    } else if (parens > 0) continue;
    else if (c === '<') depth++;
    else if (c === '>') {
      if (text[i - 1] === '-') continue;
      if (--depth === 0) return i;
    } else if (c === ';' || c === '{' || c === '}') return -1;
  }
  return -1;
}

const isWord = (code: number): boolean =>
  (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
const isSpace = (code: number): boolean => code === 32 || code === 9 || code === 10 || code === 13;
const detached = (name: string): string => `_${name}`.slice(1);

function addNamesBeforeAngle(text: string, names: Set<string>): void {
  for (let open = text.indexOf('<'); open >= 0; open = text.indexOf('<', open + 1)) {
    let end = open;
    while (end > 0 && isSpace(text.charCodeAt(end - 1))) end--;
    let start = end;
    while (start > 0 && isWord(text.charCodeAt(start - 1))) start--;
    if (start < end) names.add(text.slice(start, end));
  }
}

function qualifiersBefore(text: string, end: number): Array<{ name: string; args: string[] | null }> {
  const out: Array<{ name: string; args: string[] | null }> = [];
  let at = end;
  for (;;) {
    while (at > 0 && isSpace(text.charCodeAt(at - 1))) at--;
    if (text.slice(at - 2, at) !== '::') return out;
    at -= 2;
    while (at > 0 && isSpace(text.charCodeAt(at - 1))) at--;
    let args: string[] | null = null;
    if (text[at - 1] === '>') {
      let depth = 0;
      let i = at - 1;
      const floor = Math.max(0, at - MAX_ARGUMENT_LIST);
      for (; i >= floor; i--) {
        if (text[i] === '>') depth++;
        else if (text[i] === '<' && --depth === 0) break;
      }
      if (i < floor) return out;
      args = argumentsBetween(text, i, at - 1).map((a) => a.text);
      at = i;
      while (at > 0 && isSpace(text.charCodeAt(at - 1))) at--;
    }
    let start = at;
    while (start > 0 && isWord(text.charCodeAt(start - 1))) start--;
    if (start === at) return out;
    out.unshift({ name: text.slice(start, at), args });
    at = start;
  }
}

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const argumentKey = (arg: string): string => arg.replace(/\s*([^\w\s])\s*/g, '$1').replace(/\s+/g, ' ');
const slotKey = (slot: Slot): string => `${slot.template.key}#${slot.index}#${slot.template.pattern?.join() ?? ''}`;

function isOwnHead(args: readonly string[], head: readonly CppTemplateParameter[]): boolean {
  return args.length === head.length && args.every((a, k) => a.replace(/\s*\.\.\.$/, '') === head[k]!.name);
}

function specializationOf(args: readonly string[], parameters: readonly CppTemplateParameter[]): Specialization {
  const names = new Set(parameters.flatMap((p) => (p.name ? [p.name] : [])));
  const pattern = args.map((text): PatternItem => {
    const bare = text.replace(/\.\.\.$/, '');
    if (names.has(bare)) return { text, parameter: bare, pack: bare !== text, words: [] };
    const words = (text.match(/[A-Za-z_]\w*/g) ?? []).filter((w) => names.has(w));
    if (words.length === 0) return { text, words };
    if (CONDITION.test(text)) return { text, condition: true, words };
    return {
      text,
      words,
      shape: new RegExp(
        `^${text
          .split(/([A-Za-z_]\w*)/)
          .map((part) => (names.has(part) ? '(.+)' : escapeRegExp(part)))
          .join('')}$`,
      ),
    };
  });
  return { pattern, written: args.join() };
}

export function cppNamespaceBlocks(text: string): Array<{ start: number; end: number; path: readonly string[] }> {
  const blocks: Array<{ start: number; end: number; path: readonly string[] }> = [];
  const open: Array<{ start: number; end: number; path: readonly string[] } | null> = [];
  let nsPath: readonly string[] = [];
  for (const m of text.matchAll(/\bnamespace\b(?:\s+([A-Za-z_][\w:]*(?:\s+[\w:]+)*))?\s*\{|[{}]/g)) {
    if (m[0] === '{') open.push(null);
    else if (m[0] === '}') {
      const block = open.pop();
      if (block) {
        block.end = m.index!;
        nsPath = open.reduce<readonly string[]>((p, b) => b?.path ?? p, []);
      }
    } else {
      const names = m[1]?.replace(/\s+/g, '') ?? '';
      const block = { start: m.index!, end: text.length, path: names ? [...nsPath, ...names.split('::')] : nsPath };
      blocks.push(block);
      open.push(block);
      nsPath = block.path;
    }
  }
  return blocks;
}

class TemplateInstantiations {
  private readonly sources = new LRUCache<string, Source | null>(MAX_FILES_HELD);
  private readonly declarations = new LRUCache<string, Node[]>(MAX_FILES_HELD);
  private readonly namespaces = new LRUCache<string, ReturnType<typeof cppNamespaceBlocks>>(MAX_FILES_HELD);
  private readonly templates = new Map<string, readonly Template[]>();
  private readonly written = new LRUCache<string, WrittenTemplate>(MAX_TEMPLATES_HELD);
  private readonly calls = new Map<string, readonly Call[] | null>();
  private readonly seen = new LRUCache<string, boolean>(MAX_SEEN_HELD);
  private fileToId: Map<string, number> | null = null;
  private includeWordCount = 0;
  private includedByIds: Map<number, number[]> | null = null;
  private readonly includerBits = new LRUCache<number, Uint32Array>(8192);
  private readonly values = new Map<string, ReadonlySet<string>>();
  /** `null` sentinel marks names exceeding `CPP_TEMPLATE_SITE_CAP` so hot names (`vector`, `static_cast`) don't retain 100k+ file lists. */
  private readonly filesNaming = new Map<string, string[] | null>();
  private readonly typedFiles: string[] = [];
  private suites: Map<string, Array<{ file: string; offset: number; fixture: string }>> | null = null;
  private blanked: { file: string; line: number; text: string } | null = null;
  private scanned = 0;
  private scannedFiles = new Set<string>();
  private cppFilesRead = 0;
  private finishFilesRead = 0;
  private aliasesWalk: ReturnType<typeof cppNamespaceAliasWalk> = null;

  constructor(
    private readonly queries: QueryBuilder,
    private readonly ctx: ResolutionContext,
    private readonly onYield: MaybeYield,
  ) {}

  clear(): void {
    this.sources.clear();
    this.declarations.clear();
    this.namespaces.clear();
    this.templates.clear();
    this.written.clear();
    this.calls.clear();
    this.seen.clear();
    this.fileToId = null;
    this.includeWordCount = 0;
    this.includedByIds = null;
    this.includerBits.clear();
    this.values.clear();
    this.filesNaming.clear();
    this.typedFiles.length = 0;
    this.suites = null;
    this.blanked = null;
    this.scannedFiles.clear();
    this.aliasesWalk = null;
  }

  private scanFileForIndex(file: string, text: string): void {
    this.aliasesWalk?.add(file, text);
    if (text.includes('<')) {
      const names = new Set<string>();
      addNamesBeforeAngle(text, names);
      for (const name of names) {
        const list = this.filesNaming.get(name);
        if (list === null) continue;
        if (list) {
          if (list.length >= CPP_TEMPLATE_SITE_CAP) {
            this.filesNaming.set(name, null);
          } else {
            list.push(file);
          }
        } else {
          this.filesNaming.set(detached(name), [file]);
        }
      }
    }
    if (text.includes('TYPED_TEST')) this.typedFiles.push(file);
  }

  /**
   * Stage 1: scan only `language = 'cpp'` files (the only files that can hold
   * failed C++ template refs) to find template/TYPED_TEST declarations. Avoids
   * reading tens of thousands of pure-C `.c`/`.h` files on C-heavy codebases.
   */
  async readDeclared(): Promise<Map<string, ReadonlySet<string>>> {
    const declared = new Map<string, ReadonlySet<string>>();
    this.aliasesWalk = cppNamespaceAliasWalk(this.ctx);
    const hasTrackedFiles =
      typeof this.queries.getFileCount === 'function' &&
      typeof this.queries.getFilePathsByLanguage === 'function' &&
      this.queries.getFileCount() > 0;
    const candidateFiles = hasTrackedFiles
      ? this.queries.getFilePathsByLanguage('cpp')
      : this.ctx.getAllFiles().filter(isCppTemplateFile);

    for (const file of candidateFiles) {
      if (!isCppTemplateFile(file)) continue;
      this.scannedFiles.add(file);
      this.cppFilesRead++;
      if ((++this.scanned & 63) === 0) await this.onYield();
      const text = this.ctx.scanFile ? this.ctx.scanFile(file) : this.ctx.readFile(file);
      if (!text) continue;
      this.scanFileForIndex(file, text);
      const typed = text.includes('TYPED_TEST');
      if (!typed && !text.includes('template')) continue;
      const types = new Set([...cppTypeNamesDeclared(text)].map(detached));
      if (typed) types.add('TypeParam');
      // Skip files where `template` only appeared in comments/strings with no template params.
      if (types.size === 0) continue;
      declared.set(file, types);
    }
    return declared;
  }

  get scannedCppCount(): number {
    return this.cppFilesRead;
  }

  get finishedHeaderCount(): number {
    return this.finishFilesRead;
  }

  /**
   * Stage 2: only when failed template refs actually exist, finish indexing
   * any remaining non-`.c` headers for template instantiations and namespace aliases.
   */
  async finishScan(): Promise<void> {
    for (const file of this.ctx.getAllFiles()) {
      if (!isCppTemplateFile(file) || this.scannedFiles.has(file)) continue;
      this.scannedFiles.add(file);
      this.finishFilesRead++;
      if ((++this.scanned & 63) === 0) await this.onYield();
      const text = this.ctx.scanFile ? this.ctx.scanFile(file) : this.ctx.readFile(file);
      if (!text) continue;
      this.scanFileForIndex(file, text);
    }
    this.aliasesWalk?.finish();
  }

  private lines(file: string): readonly string[] {
    return this.ctx.getFileLines?.(file) ?? this.ctx.readFile(file)?.split(/\r?\n/) ?? [];
  }

  private classesNamed(qualified: string): Node[] {
    return this.ctx
      .getNodesByQualifiedName(qualified)
      .filter((n) => CLASS_KINDS.has(n.kind) && n.isDeclaration !== true)
      .sort((a, b) => (a.filePath < b.filePath ? -1 : a.filePath > b.filePath ? 1 : 0) || a.startLine - b.startLine);
  }

  private declarationAround(node: Node): Node | null {
    for (let scope = cppParentScope(node.qualifiedName); scope; scope = cppParentScope(scope)) {
      const around = this.ctx
        .getNodesByQualifiedName(scope)
        .find(
          (n) =>
            n.id !== node.id &&
            (CLASS_KINDS.has(n.kind) || FUNCTION_KINDS.has(n.kind)) &&
            n.filePath === node.filePath &&
            n.startLine <= node.startLine &&
            (n.endLine ?? n.startLine) >= (node.endLine ?? node.startLine),
        );
      if (around) return around;
    }
    return null;
  }

  private templateOfClass(decl: Node, head: readonly CppTemplateParameter[]): Template | null {
    const text = this.lines(decl.filePath)
      .slice(decl.startLine - 1, decl.startLine + 7)
      .join('\n')
      .slice(decl.startColumn);
    const written = SPECIALIZATION_HEAD.exec(text);
    const close = written ? closingAngle(text, written[0].length - 1) : -1;
    const args = close < 0 ? null : argumentsBetween(text, written![0].length - 1, close).map((a) => a.text);
    const pattern = args && !isOwnHead(args, head) ? args : null;
    const nested = close >= 0 && /^\s*::/.test(text.slice(close + 1));
    if (decl.name !== ANONYMOUS && !nested) return this.classTemplate(decl, head, pattern);
    if (!args) return null;
    const place = this.placeIn(decl, decl.startLine);
    const found = cppClassWritten(
      written![1]!.replace(/\s+/g, ''),
      { ...this.site(place), scope: cppParentScope(decl.qualifiedName) },
      place.ref,
      this.ctx,
    );
    return found?.exact && CLASS_KINDS.has(found.node.kind) ? this.classTemplate(found.node, head, pattern) : null;
  }

  private classTemplate(decl: Node, parameters: readonly CppTemplateParameter[], pattern: readonly string[] | null): Template {
    return { key: `class:${decl.qualifiedName}@${decl.filePath}`, kind: 'class', name: decl.name, node: decl, parameters, pattern };
  }

  private functionTemplate(node: Node, parameters: readonly CppTemplateParameter[]): Template {
    return { key: `function:${node.id}`, kind: 'function', name: node.name, node, parameters, pattern: null };
  }

  private outOfLineTemplates(node: Node, heads: ReadonlyArray<readonly CppTemplateParameter[]>): Template[] {
    const text = this.lines(node.filePath)
      .slice(node.startLine - 1, node.startLine + 11)
      .join('\n')
      .slice(node.startColumn);
    const name = new RegExp(String.raw`::\s*(?:template\s+)?~?${escapeRegExp(node.name)}\s*[(<]`).exec(text);
    const written = name ? qualifiersBefore(text, name.index + 2).filter((q) => q.args) : [];
    const out: Template[] = [];
    if (heads.length !== written.length && heads.length !== written.length + 1) return out;
    if (heads.length === written.length + 1) out.push(this.functionTemplate(node, heads[heads.length - 1]!));
    const segments = node.qualifiedName.split('::');
    for (let i = written.length - 1; i >= 0; i--) {
      const q = written[i]!;
      const head = heads[i]!;
      const at = segments.lastIndexOf(q.name, segments.length - 2);
      const decls = at < 0 ? [] : this.classesNamed(segments.slice(0, at + 1).join('::'));
      const decl = decls.find((n) => n.filePath === node.filePath) ?? decls.find((n) => this.sees(node.filePath, n));
      if (!decl || head.length === 0) continue;
      out.push(this.classTemplate(decl, head, isOwnHead(q.args!, head) ? null : q.args));
    }
    return out;
  }

  private typedTestTemplate(caller: Node): Template | null {
    if (caller.kind !== 'function' || !/^TYPED_TEST(?:_P)?$/.test(caller.name)) return null;
    const head = this.lines(caller.filePath).slice(caller.startLine - 1, caller.startLine + 1).join(' ');
    const fixture = /\bTYPED_TEST(?:_P)?\s*\(\s*((?:::\s*)?[A-Za-z_]\w*(?:\s*::\s*[A-Za-z_]\w*)*)\s*,/.exec(head)?.[1];
    if (!fixture) return null;
    const place = this.placeIn(caller, caller.startLine);
    const found = cppClassWritten(fixture.replace(/\s+/g, ''), this.site(place), place.ref, this.ctx);
    if (!found?.exact || !CLASS_KINDS.has(found.node.kind)) return null;
    return this.classTemplate(found.node, [{ name: 'TypeParam', pack: false, fallback: null }], null);
  }

  templatesAround(node: Node): readonly Template[] {
    const hit = this.templates.get(node.id);
    if (hit) return hit;
    const out: Template[] = [];
    this.templates.set(node.id, out);
    const heads = cppTemplateHeads(node, this.ctx);
    const around = this.declarationAround(node);
    if (heads.length > 0) {
      const own = heads[heads.length - 1]!;
      if (CLASS_KINDS.has(node.kind)) {
        const template = this.templateOfClass(node, own);
        if (template) out.push(template);
      } else if (node.kind === 'type_alias') {
        out.push({ key: `alias:${node.qualifiedName}`, kind: 'alias', name: node.name, node, parameters: own, pattern: null });
      } else if (FUNCTION_KINDS.has(node.kind)) {
        if (around || !cppParentScope(node.qualifiedName)) out.push(this.functionTemplate(node, own));
        else out.push(...this.outOfLineTemplates(node, heads));
      }
    }
    const typed = this.typedTestTemplate(node);
    if (typed) out.push(typed);
    if (around) out.push(...this.templatesAround(around));
    return out;
  }

  private slotNamed(name: string, templates: readonly Template[]): Slot | null {
    for (const template of templates) {
      const index = template.parameters.findIndex((p) => p.name === name);
      if (index >= 0) return { template, index };
    }
    return null;
  }

  private parameterOf(segments: readonly string[], ref: UnresolvedRef, caller: Node): { slot: Slot; parameter: string; types: string[] } | null {
    const head = segments[0]!;
    const direct = this.slotNamed(head, this.templatesAround(caller));
    if (direct) return { slot: direct, parameter: head, types: segments.slice(1) };
    const alias = cppAliasWrittenAt(head, ref, this.ctx);
    const written = alias && cppTypeSegments(alias.text);
    if (!written) return null;
    const slot = this.slotNamed(written[0]!, this.templatesAround(alias.alias ?? caller));
    return slot ? { slot, parameter: written[0]!, types: [...written.slice(1), ...segments.slice(1)] } : null;
  }

  private localValues(caller: Node, types: ReadonlySet<string>): ReadonlySet<string> {
    const hit = this.values.get(caller.id);
    if (hit) return hit;
    const values = new Set<string>();
    const text = this.lines(caller.filePath)
      .slice(caller.startLine - 1, caller.endLine ?? caller.startLine)
      .join('\n')
      .replace(CV_QUALIFIER, ' ');
    for (const m of text.matchAll(DECLARED_VALUE)) if (types.has(m[1]!)) values.add(m[2]!);
    this.values.set(caller.id, values);
    return values;
  }

  private throughValue(ref: UnresolvedRef, caller: Node, receiver: string, member: string, types: ReadonlySet<string>): Through | null {
    if (this.templatesAround(caller).length === 0) return null;
    let text: string | undefined;
    if (this.localValues(caller, types).has(receiver)) {
      text = cppArgumentRawType(receiver, ref, this.ctx) ?? undefined;
    } else {
      const field = cppCallersMemberRaw(receiver, caller, ref, this.ctx);
      const head = field ? cppTypeSegments(field)?.[0] : undefined;
      if (head && types.has(head) && !isCppLocalName(receiver, caller, ref, this.ctx)) text = field ?? undefined;
    }
    const written = text ? cppTypeSegments(text) : null;
    const type = written && this.parameterOf(written, ref, caller);
    if (!type) return null;
    const line = this.lines(ref.filePath)[ref.line - 1] ?? '';
    const arrow = new RegExp(String.raw`\b${receiver}\s*->\s*(?:template\s+)?${member}\b`).test(line);
    return arrow !== isCppPointerType(text!) ? null : { ...type, member, arity: null };
  }

  through(ref: UnresolvedRef, caller: Node, types: ReadonlySet<string>): Through | null {
    const value = VALUE_CALL.exec(ref.referenceName);
    if (value) return this.throughValue(ref, caller, value[1]!, value[2]!, types);
    const constructor = /^(.*)::([^:]+)\/(\d+)$/.exec(ref.referenceName);
    const segments = (constructor ? constructor[1]! : ref.referenceName).replace(/::\s*template\s+/g, '::').split('::');
    if (!segments.every((s) => IDENTIFIER.test(s))) return null;
    const type = this.parameterOf(segments, ref, caller);
    if (!type) return null;
    if (constructor) return { ...type, member: null, arity: Number(constructor[3]) };
    if (ref.referenceKind === 'instantiates') return { ...type, member: null, arity: null };
    if (type.types.length === 0) return null;
    return { ...type, types: type.types.slice(0, -1), member: type.types[type.types.length - 1]!, arity: null };
  }

  private source(file: string): Source | null {
    let source = this.sources.get(file);
    if (source === undefined) {
      const raw = this.ctx.readFile(file);
      const text = raw === null ? null : stripCommentsForRegex(raw, 'cpp');
      source = text === null ? null : { text, lineAt: makeLineAt(text, 1) };
      this.sources.set(file, source);
    }
    return source;
  }

  private declarationsIn(file: string): Node[] {
    let decls = this.declarations.get(file);
    if (!decls) {
      decls = this.ctx.getNodesInFile(file).filter((n) => DECLARATION_KINDS.has(n.kind) && (n.language === 'cpp' || n.language === 'c'));
      this.declarations.set(file, decls);
    }
    return decls;
  }

  private declarationAt(file: string, line: number): Node | null {
    let best: Node | null = null;
    for (const n of this.declarationsIn(file)) {
      if (n.startLine > line || (n.endLine ?? n.startLine) < line) continue;
      if (
        !best ||
        n.startLine > best.startLine ||
        (n.startLine === best.startLine && (n.endLine ?? n.startLine) < (best.endLine ?? best.startLine))
      ) {
        best = n;
      }
    }
    return best;
  }

  private namespaceAt(file: string, offset: number, line: number): string {
    const source = this.source(file);
    if (!source) return '';
    let blocks = this.namespaces.get(file);
    if (!blocks) this.namespaces.set(file, (blocks = cppNamespaceBlocks(source.text)));
    let nsPath: readonly string[] = [];
    for (const block of blocks) {
      if (block.start > offset) break;
      if (offset < block.end) nsPath = block.path;
    }
    const macros = cppMacroNamespaceFrames(file, this.ctx)
      .filter((f) => f.start <= line && f.end >= line)
      .flatMap((f) => f.path);
    return [...macros, ...nsPath].join('::');
  }

  private placeIn(around: Node, line: number): Place {
    const file = around.filePath;
    const scope = CLASS_KINDS.has(around.kind) ? around.qualifiedName : cppParentScope(around.qualifiedName);
    const ref: UnresolvedRef = { fromNodeId: around.id, referenceName: '', referenceKind: 'references', line, column: 0, filePath: file, language: 'cpp' };
    return { file, line, scope, around, templates: [], parameters: new Set(), ref };
  }

  private parametersOf(templates: readonly Template[]): Set<string> {
    const parameters = new Set<string>();
    for (const t of templates) for (const p of t.parameters) if (p.name) parameters.add(p.name);
    return parameters;
  }

  private placeOfCaller(caller: Node, line: number): Place {
    const templates = this.templatesAround(caller);
    return { ...this.placeIn(caller, line), templates, parameters: this.parametersOf(templates) };
  }

  private placeAt(file: string, offset: number): Place {
    const source = this.source(file)!;
    const line = source.lineAt(offset);
    const around = this.declarationAt(file, line);
    const place: Place = around
      ? this.placeOfCaller(around, line)
      : {
          file,
          line,
          around: null,
          templates: [],
          parameters: new Set<string>(),
          scope: this.namespaceAt(file, offset, line),
          ref: { fromNodeId: '', referenceName: '', referenceKind: 'references', line, column: 0, filePath: file, language: 'cpp' },
        };
    const before = source.text.slice(Math.max(0, offset - HEAD_WINDOW), offset);
    const statement = before.slice(Math.max(before.lastIndexOf(';'), before.lastIndexOf('{'), before.lastIndexOf('}')) + 1);
    if (statement.includes('template')) {
      const parameters = new Set(place.parameters);
      for (const name of cppTypeNamesDeclared(`${statement}>`)) parameters.add(name);
      place.parameters = parameters;
    }
    return place;
  }

  private site(place: Place): CppNameSite {
    return { scope: place.scope, file: place.file, line: place.line, parameters: place.parameters, sees: (n) => this.sees(place.file, n) };
  }

  private ensureIncludeGraph(): void {
    if (this.includedByIds && this.fileToId) return;
    const fileToId = new Map<string, number>();
    const idOf = (file: string): number => {
      let id = fileToId.get(file);
      if (id === undefined) {
        id = fileToId.size;
        fileToId.set(file, id);
      }
      return id;
    };
    const includedByIds = new Map<number, number[]>();
    for (const { source, target } of this.queries.getCppIncludeEdges()) {
      const sId = idOf(source);
      const tId = idOf(target);
      if (sId === tId) continue;
      const list = includedByIds.get(tId);
      if (list) list.push(sId);
      else includedByIds.set(tId, [sId]);
    }
    this.fileToId = fileToId;
    this.includedByIds = includedByIds;
    this.includeWordCount = Math.ceil(fileToId.size / 32);
  }

  private includersBitsOf(fileId: number): Uint32Array {
    const direct = this.includedByIds!.get(fileId);
    if (!direct || direct.length === 0) {
      // Never insert EMPTY_BITS into the LRU: 100k+ `.cc` translation units have
      // no includers and would evict hot header bitsets on Chromium-scale repos.
      return EMPTY_BITS;
    }
    const hit = this.includerBits.get(fileId);
    if (hit !== undefined) return hit;
    const words = this.includeWordCount;
    const bits = new Uint32Array(words);
    const queue: number[] = [fileId];
    for (let i = 0; i < queue.length; i++) {
      const cur = queue[i]!;
      if (cur !== fileId) {
        const cached = this.includerBits.get(cur);
        if (cached !== undefined) {
          for (let w = 0; w < cached.length; w++) bits[w]! |= cached[w]!;
          continue;
        }
      }
      const rev = this.includedByIds!.get(cur);
      if (!rev) continue;
      for (let j = 0; j < rev.length; j++) {
        const src = rev[j]!;
        if (src === fileId) continue;
        const w = src >>> 5;
        const mask = 1 << (src & 31);
        if ((bits[w]! & mask) !== 0) continue;
        bits[w]! |= mask;
        queue.push(src);
      }
    }
    // Never mark self as an includer even on cyclic includes.
    bits[fileId >>> 5]! &= ~(1 << (fileId & 31));
    this.includerBits.set(fileId, bits);
    return bits;
  }

  private sees(file: string, decl: Node): boolean {
    if (decl.filePath === file) return true;
    const key = `${file}\0${decl.filePath}`;
    let seen = this.seen.get(key);
    if (seen === undefined) {
      this.ensureIncludeGraph();
      const fileId = this.fileToId!.get(file);
      const declId = this.fileToId!.get(decl.filePath);
      if (fileId === undefined || declId === undefined) {
        seen = false;
      } else {
        const incDecl = this.includersBitsOf(declId);
        if (incDecl.length > 0 && (incDecl[fileId >>> 5]! & (1 << (fileId & 31))) !== 0) {
          seen = true;
        } else {
          const incFile = this.includersBitsOf(fileId);
          if (incFile.length > 0 && (incFile[declId >>> 5]! & (1 << (declId & 31))) !== 0) {
            seen = true;
          } else if (incDecl.length === 0 || incFile.length === 0) {
            seen = false;
          } else {
            seen = false;
            const len = Math.min(incDecl.length, incFile.length);
            for (let w = 0; w < len; w++) {
              if ((incDecl[w]! & incFile[w]!) !== 0) {
                seen = true;
                break;
              }
            }
          }
        }
      }
      this.seen.set(key, seen);
    }
    return seen;
  }

  private isDirective(file: string, line: number): boolean {
    const lines = this.lines(file);
    let at = line - 1;
    while (at > 0 && /\\\s*$/.test(lines[at - 1] ?? '')) at--;
    return /^\s*#/.test(lines[at] ?? '');
  }

  private isCode(file: string, line: number, column: number, name: string): boolean {
    if (this.blanked?.file !== file || this.blanked.line !== line) {
      const text = cppLiteralsBlanked(this.lines(file)[line - 1] ?? '', line, cppNonCodeLines(file, this.ctx));
      this.blanked = { file, line, text };
    }
    return this.blanked.text.startsWith(name, column);
  }

  private isTemplate(found: Node, template: Template, file: string): boolean {
    return found.qualifiedName === template.node.qualifiedName && this.sees(file, template.node);
  }

  private async writtenAs(template: Template): Promise<WrittenTemplate> {
    const hit = this.written.get(template.key);
    if (hit) return hit;
    const out: WrittenTemplate = { instantiations: [], specializations: [] };
    this.written.set(template.key, out);
    const { name } = template;
    for (const file of this.filesNaming.get(name) ?? []) {
      // Visibility gate BEFORE reading/stripping/parsing the candidate file:
      // `isTemplate()` below requires `this.sees(file, template.node)`, so a
      // file that cannot see the template declaration can never contribute.
      if (!this.sees(file, template.node)) continue;
      if ((++this.scanned & 15) === 0) await this.onYield();
      const source = this.source(file);
      if (!source) continue;
      const { text } = source;
      let lineStart = { line: 0, offset: 0 };
      for (let at = text.indexOf(name); at >= 0; at = text.indexOf(name, at + name.length)) {
        if (at > 0 && isWord(text.charCodeAt(at - 1))) continue;
        let open = at + name.length;
        while (open < text.length && isSpace(text.charCodeAt(open))) open++;
        if (text[open] !== '<') continue;
        const close = closingAngle(text, open);
        if (close < 0) continue;
        const before = text.slice(Math.max(0, at - HEAD_WINDOW), at);
        if (/(?:\.|->)\s*(?:template\s+)?$/.test(before) || /\bfriend\s+(?:class|struct)\s+[\w:\s]*$/.test(before)) continue;
        const line = source.lineAt(at);
        if (lineStart.line !== line) lineStart = { line, offset: text.lastIndexOf('\n', at) + 1 };
        if (this.isDirective(file, line) || !this.isCode(file, line, at - lineStart.offset, name)) continue;
        const place = this.placeAt(file, at);
        const written = [...qualifiersBefore(text, at).map((q) => q.name), name].join('::');
        const found = cppClassWritten(written, this.site(place), place.ref, this.ctx);
        if (!found?.exact || !this.isTemplate(found.node, template, file)) continue;
        const args = argumentsBetween(text, open, close).map((a) => ({ text: a.text, place: { ...place, line: source.lineAt(a.offset) } }));
        const after = text.slice(close + 1, close + 8);
        const keyword = CLASS_HEAD.exec(before);
        const head =
          keyword && /^\s*(?:[{;]|:(?!:)|final\b)/.test(after)
            ? /\btemplate\s*<([^;{}]*)>\s*$/.exec(before.slice(0, keyword.index))
            : null;
        if (head) {
          out.specializations.push(specializationOf(args.map((a) => argumentKey(a.text)), cppTemplateParametersIn(head[1]!)));
          continue;
        }
        out.instantiations.push({ args });
      }
    }
    if (template.kind === 'class') for (const list of this.typedLists(template)) out.instantiations.push(list);
    return out;
  }

  private typedSuites(): Map<string, Array<{ file: string; offset: number; fixture: string }>> {
    if (this.suites) return this.suites;
    const suites = new Map<string, Array<{ file: string; offset: number; fixture: string }>>();
    for (const file of this.typedFiles) {
      const source = this.source(file);
      if (!source) continue;
      for (const m of source.text.matchAll(TYPED_SUITE)) {
        if (this.isDirective(file, source.lineAt(m.index!))) continue;
        const fixture = m[1]!.replace(/\s+/g, '');
        const last = fixture.slice(fixture.lastIndexOf(':') + 1);
        const list = suites.get(last);
        const suite = { file, offset: m.index! + m[0].length, fixture };
        if (list) list.push(suite);
        else suites.set(last, [suite]);
      }
    }
    this.suites = suites;
    return suites;
  }

  private typedLists(template: Template): Instantiation[] {
    const out: Instantiation[] = [];
    for (const suite of this.typedSuites().get(template.name) ?? []) {
      const place = this.placeAt(suite.file, suite.offset);
      const found = cppClassWritten(suite.fixture, this.site(place), place.ref, this.ctx);
      if (!found?.exact || !this.isTemplate(found.node, template, suite.file)) continue;
      for (const arg of this.typeList(suite.file, suite.offset, 0)) out.push({ args: [arg] });
    }
    return out;
  }

  private typeList(file: string, offset: number, hops: number): Argument[] {
    const source = this.source(file);
    if (!source || hops > 3) return [];
    const { text } = source;
    const from = text.slice(offset, offset + HEAD_WINDOW);
    const list = /\bTypes\s*</.exec(from);
    const end = /[,;)]/.exec(from)?.index ?? 0;
    if (list && list.index < Math.max(end, 1)) {
      const open = offset + list.index + list[0].length - 1;
      const close = closingAngle(text, open);
      if (close < 0) return [];
      const place = this.placeAt(file, open);
      return argumentsBetween(text, open, close).map((a) => ({ text: a.text, place: { ...place, line: source.lineAt(a.offset) } }));
    }
    const name = from.slice(0, end).replace(/\s+/g, '');
    if (!cppTypeSegments(name)) return [];
    const place = this.placeAt(file, offset);
    const found = cppClassWritten(name, this.site(place), place.ref, this.ctx);
    if (!found || found.node.kind !== 'type_alias') return [];
    const alias = found.node;
    const aliased = this.source(alias.filePath);
    if (!aliased) return [];
    let start = 0;
    for (let i = 1; i < alias.startLine; i++) start = aliased.text.indexOf('\n', start) + 1;
    return this.typeList(alias.filePath, start + alias.startColumn, hops + 1);
  }

  private callsOf(template: Template): readonly Call[] | null {
    const hit = this.calls.get(template.key);
    if (hit !== undefined) return hit;
    const edges = this.queries.getIncomingEdges(template.node.id, ['calls', 'references']);
    if (edges.length > CPP_TEMPLATE_SITE_CAP) {
      this.calls.set(template.key, null);
      return null;
    }
    const out: Call[] = [];
    for (const edge of edges) {
      const caller = this.ctx.getNodeById?.(edge.source);
      if (!caller || edge.line === undefined || edge.line === null || !this.sees(caller.filePath, template.node)) continue;
      const ref: UnresolvedRef = {
        fromNodeId: caller.id,
        referenceName: template.name,
        referenceKind: 'calls',
        line: edge.line,
        column: edge.column ?? 0,
        filePath: caller.filePath,
        language: 'cpp',
      };
      const place = this.placeOfCaller(caller, edge.line);
      const args = cppCallTemplateArguments(ref, this.ctx)?.map((text) => ({ text, place })) ?? null;
      out.push({ ref, place, args });
    }
    out.sort(
      (a, b) =>
        (a.ref.filePath < b.ref.filePath ? -1 : a.ref.filePath > b.ref.filePath ? 1 : 0) ||
        a.ref.line - b.ref.line ||
        a.ref.column - b.ref.column,
    );
    this.calls.set(template.key, out);
    return out;
  }

  private deduced(template: Template, index: number, call: Call): Argument | null {
    const name = template.parameters[index]!.name;
    if (!name) return null;
    const list = cppOverloadParameters(template.node, template.name, this.ctx);
    if (list === null) return null;
    const type = new RegExp(
      String.raw`^(?:const\s+)?${escapeRegExp(name)}\s*(?:const\s*)?(\*|&&?)?\s*(?:const\s+)?(?:[A-Za-z_]\w*)?\s*(?:=.*)?$`,
      's',
    );
    const parameters = splitCppTopLevel(list).map((p) => p.trim().replace(/\s+/g, ' '));
    const position = parameters.findIndex((p) => type.test(p));
    if (position < 0) return null;
    const given = cppCallArguments(call.ref, template.name, this.ctx)?.[position];
    const argument = given === undefined ? null : cppArgumentRawType(given, call.ref, this.ctx);
    if (!argument) return null;
    const value = argument.replace(/&+\s*$/, '').trim();
    if (type.exec(parameters[position]!)?.[1] !== '*') return { text: value, place: call.place };
    return /\*\s*(?:const\s*)?$/.test(value) ? { text: value.replace(/\*\s*(?:const\s*)?$/, '').trim(), place: call.place } : null;
  }

  private argumentsFor(slot: Slot, args: readonly Argument[]): readonly Argument[] {
    const parameter = slot.template.parameters[slot.index]!;
    if (parameter.pack) return args.slice(slot.index);
    const given = args[slot.index];
    if (given) return [given];
    if (parameter.fallback === null || slot.template.kind === 'function') return [];
    const decl = slot.template.node;
    return [{ text: parameter.fallback, place: this.placeOfCaller(decl, decl.startLine) }];
  }

  private bindings(spec: Specialization, primary: readonly CppTemplateParameter[], args: readonly string[]): Map<string, string[]> | null {
    const bound = new Map<string, string[]>();
    for (let i = 0; i < spec.pattern.length; i++) {
      const item = spec.pattern[i]!;
      if (item.parameter) {
        const given = item.pack ? args.slice(i) : args[i] !== undefined ? [args[i]!] : [];
        bound.set(item.parameter, [...(bound.get(item.parameter) ?? []), ...given]);
        continue;
      }
      if (item.condition) continue;
      const given = args[i] ?? (primary[i]?.fallback ? argumentKey(primary[i]!.fallback!) : null);
      if (given === null) return null;
      if (!item.shape) {
        if (given !== item.text && !given.endsWith(`::${item.text}`) && !item.text.endsWith(`::${given}`)) return null;
        continue;
      }
      const m = item.shape.exec(given);
      if (!m) return null;
      item.words.forEach((w, k) => bound.set(w, [m[k + 1]!]));
    }
    return bound;
  }

  private async argumentsOf(slot: Slot): Promise<Argument[] | null> {
    const { template, index } = slot;
    if (template.kind === 'function') {
      return (
        this.callsOf(template)?.flatMap((call) => {
          const written = this.argumentsFor(slot, call.args ?? []);
          const deduced = written.length === 0 ? this.deduced(template, index, call) : null;
          return deduced ? [deduced] : written;
        }) ?? null
      );
    }
    const namingFiles = this.filesNaming.get(template.name);
    if (namingFiles === null || (namingFiles?.length ?? 0) > CPP_TEMPLATE_SITE_CAP) return null;
    const { instantiations, specializations } = await this.writtenAs(template);
    const primary = specializations.length === 0 ? template.parameters : this.primaryParameters(template);
    const own = template.pattern?.map(argumentKey).join() ?? null;
    const out: Argument[] = [];
    for (const site of instantiations) {
      const given = specializations.length > 0 ? site.args.map((a) => argumentKey(a.text)) : [];
      const taken = specializations.flatMap((spec) => {
        const bound = this.bindings(spec, primary, given);
        return bound ? [{ spec, bound }] : [];
      });
      if (own === null) {
        if (taken.length === 0) out.push(...this.argumentsFor(slot, site.args));
        continue;
      }
      if (taken.length !== 1 || taken[0]!.spec.written !== own) continue;
      const name = template.parameters[index]?.name;
      const place = site.args[0]?.place;
      if (name && place) for (const text of taken[0]!.bound.get(name) ?? []) out.push({ text, place });
    }
    return out;
  }

  private primaryParameters(template: Template): readonly CppTemplateParameter[] {
    if (!template.pattern) return template.parameters;
    for (const decl of this.classesNamed(template.node.qualifiedName)) {
      const heads = cppTemplateHeads(decl, this.ctx);
      const head = heads[heads.length - 1];
      if (head && !this.templateOfClass(decl, head)?.pattern) return head;
    }
    return [];
  }

  async classesOf(start: Slot): Promise<Map<string, { node: Node; at: Argument }> | null> {
    const classes = new Map<string, { node: Node; at: Argument }>();
    const seen = new Set([slotKey(start)]);
    let frontier = [start];
    for (let hop = 0; hop <= MAX_TEMPLATE_HOPS && frontier.length > 0; hop++) {
      const next: Slot[] = [];
      for (const slot of frontier) {
        const args = await this.argumentsOf(slot);
        if (!args) return null;
        for (const arg of args) {
          const text = arg.text.replace(/\s*\.\.\.$/, '').trim();
          const name = text.replace(/\b(?:const|volatile|typename)\b/g, ' ').trim();
          const outer = IDENTIFIER.test(name) ? this.slotNamed(name, arg.place.templates) : null;
          if (outer) {
            if (!seen.has(slotKey(outer))) next.push(outer);
            seen.add(slotKey(outer));
            continue;
          }
          const node = this.classWritten(text, arg.place);
          if (node && !classes.has(node.id)) classes.set(node.id, { node, at: arg });
          if (classes.size > CPP_TEMPLATE_ARGUMENT_CAP) return classes;
        }
      }
      frontier = next;
    }
    return classes;
  }

  private classWritten(text: string, place: Place): Node | null {
    const plain = stripCppTemplateArguments(text);
    if (/[&*()[\]]/.test(plain) || isCppPointerType(text) || /\bdecltype\b/.test(plain)) return null;
    const segments = cppTypeSegments(text);
    if (!segments) return null;
    if (place.around && FUNCTION_KINDS.has(place.around.kind)) {
      const fn = place.around;
      if (segments.length === 1) {
        const local = this.declarationsIn(place.file).filter(
          (n) =>
            CLASS_KINDS.has(n.kind) &&
            n.name === segments[0] &&
            n.startLine >= fn.startLine &&
            (n.endLine ?? n.startLine) <= (fn.endLine ?? fn.startLine) &&
            n.startLine <= place.line,
        );
        if (local.length > 0) return local[local.length - 1]!;
      }
      if (cppDeclaresLocalAlias(text, place.ref, this.ctx)) {
        const aliased = resolveCppAliasedType(text, place.ref, this.ctx);
        const named = aliased && !aliased.pointer ? cppAliasedClass(aliased, this.ctx, place.ref) : undefined;
        return named ? this.classesNamed(named).find((n) => this.sees(place.file, n)) ?? null : null;
      }
    }
    const found = cppClassWritten(text, this.site(place), place.ref, this.ctx);
    return found?.exact && CLASS_KINDS.has(found.node.kind) && this.sees(place.file, found.node) ? found.node : null;
  }

  target(cls: Node, through: Through, ref: UnresolvedRef): Node | null {
    const { types, member, arity } = through;
    const spelled = types.join('::');
    const visible = (n: Node): boolean => this.sees(cls.filePath, n);
    if (member === null && arity === null) {
      if (types.length === 0) return cls;
      const named = cppTypeNamed(spelled, [cls.qualifiedName], ref, this.ctx, visible);
      if (!named) return null;
      if ('alias' in named) return named.alias;
      if ('enums' in named) return named.enums[0] ?? null;
      return this.classNode(named.cls, cls);
    }
    let owner: Node | null = cls;
    if (types.length > 0) {
      const named = cppClassNamed(spelled, [cls.qualifiedName], ref, this.ctx, visible);
      owner = named && 'cls' in named ? this.classNode(named.cls, cls) : null;
    }
    if (!owner) return null;
    if (arity !== null) {
      const made = matchCppConstructor({ ...ref, referenceName: `::${owner.qualifiedName}::${owner.name}/${arity}` }, this.ctx);
      return made ? this.ctx.getNodeById?.(made.targetNodeId) ?? null : null;
    }
    return cppMethodOf(owner, member!, ref, this.ctx);
  }

  private classNode(qualified: string, near: Node): Node | null {
    const classes = this.classesNamed(qualified);
    return classes.find((n) => n.filePath === near.filePath) ?? classes.find((n) => this.sees(near.filePath, n)) ?? null;
  }
}

const position = (a: UnresolvedRef, b: UnresolvedRef): number =>
  (a.filePath < b.filePath ? -1 : a.filePath > b.filePath ? 1 : 0) ||
  a.line - b.line ||
  a.column - b.column ||
  (a.referenceName < b.referenceName ? -1 : a.referenceName > b.referenceName ? 1 : 0) ||
  (a.referenceKind < b.referenceKind ? -1 : a.referenceKind > b.referenceKind ? 1 : 0);

const EDGE_KIND: Readonly<Record<string, EdgeKind>> = {
  calls: 'calls',
  instantiates: 'instantiates',
  function_ref: 'references',
};

/**
 * One edge per class a failed C++ reference through a template parameter reaches.
 */
export async function cppTemplateArgumentEdges(
  queries: QueryBuilder,
  ctx: ResolutionContext,
  onYield: MaybeYield,
): Promise<Edge[]> {
  const timingOn = !!process.env.CODEGRAPH_SYNTH_TIMINGS;
  const t0 = Date.now();
  const reader = new TemplateInstantiations(queries, ctx, onYield);
  try {
  const declared = await reader.readDeclared();
  const tRead = Date.now();
  if (declared.size === 0) {
    if (timingOn) {
      console.error(`[cppTemplateArgs-stages] cppFiles=${reader.scannedCppCount} declared=0 readMs=${tRead - t0}`);
    }
    return [];
  }
  const refs: UnresolvedRef[] = [];
  for (const ref of queries.iterateFailedCppTypeReferences([...declared.keys()])) {
    const head = /^[A-Za-z_]\w*/.exec(ref.referenceName)?.[0];
    if (head && (ref.referenceName.includes('.') || declared.get(ref.filePath as string)!.has(head))) {
      refs.push(ref as UnresolvedRef);
    }
  }
  const tRefs = Date.now();
  if (refs.length === 0) {
    if (timingOn) {
      console.error(
        `[cppTemplateArgs-stages] cppFiles=${reader.scannedCppCount} declared=${declared.size} refs=0 ` +
          `readMs=${tRead - t0} refsMs=${tRefs - tRead}`
      );
    }
    return [];
  }
  // Small repos (<=64 files, e.g. unit tests) use whole-project namespace aliases
  // during `through()`, so finish scanning before `through()`. Larger repos use
  // per-file `#include` closure aliases, letting us defer scanning remaining C
  // headers until `groups.size > 0` proves template-parameter calls actually exist.
  const isSmallRepo = ctx.getAllFiles().length <= 64;
  let tFinishMs = 0;
  if (isSmallRepo) {
    const tf0 = Date.now();
    await reader.finishScan();
    tFinishMs = Date.now() - tf0;
  }
  refs.sort(position);
  const groups = new Map<string, { slot: Slot; refs: Array<{ ref: UnresolvedRef; through: Through }> }>();
  let scanned = 0;
  for (const ref of refs) {
    if ((++scanned & 255) === 0) await onYield();
    const caller = ctx.getNodeById?.(ref.fromNodeId);
    if (!caller) continue;
    const through = reader.through(ref, caller, declared.get(ref.filePath)!);
    if (!through) continue;
    const key = slotKey(through.slot);
    const group = groups.get(key);
    if (group) group.refs.push({ ref, through });
    else groups.set(key, { slot: through.slot, refs: [{ ref, through }] });
  }
  const tThrough = Date.now();
  if (groups.size === 0) {
    if (timingOn) {
      console.error(
        `[cppTemplateArgs-stages] cppFiles=${reader.scannedCppCount} declared=${declared.size} ` +
          `refs=${refs.length} groups=0 readMs=${tRead - t0} refsMs=${tRefs - tRead} throughMs=${tThrough - tRefs}`
      );
    }
    return [];
  }
  if (!isSmallRepo) {
    const tf0 = Date.now();
    await reader.finishScan();
    tFinishMs = Date.now() - tf0;
  }
  const tResolve0 = Date.now();
  const edges: Edge[] = [];
  for (const group of groups.values()) {
    await onYield();
    const classes = await reader.classesOf(group.slot);
    if (!classes || classes.size > CPP_TEMPLATE_ARGUMENT_CAP) continue;
    for (const { ref, through } of group.refs) {
      for (const { node, at } of classes.values()) {
        const target = reader.target(node, through, ref);
        if (!target || target.id === ref.fromNodeId) continue;
        const kind = EDGE_KIND[ref.referenceKind] ?? 'calls';
        edges.push({
          source: ref.fromNodeId,
          target: target.id,
          kind,
          line: ref.line,
          column: ref.column,
          provenance: 'heuristic',
          metadata: {
            synthesizedBy: 'cpp-template-argument',
            via: through.parameter,
            argument: node.name,
            registeredAt: `${at.place.file}:${at.place.line}`,
            ...(ref.referenceKind === 'function_ref' ? { fnRef: true } : {}),
          },
        });
      }
    }
  }
  if (timingOn) {
    console.error(
      `[cppTemplateArgs-stages] cppFiles=${reader.scannedCppCount} finishFiles=${reader.finishedHeaderCount} ` +
        `declared=${declared.size} refs=${refs.length} groups=${groups.size} edges=${edges.length} ` +
        `readMs=${tRead - t0} refsMs=${tRefs - tRead} throughMs=${tThrough - tRefs} ` +
        `finishMs=${tFinishMs} resolveMs=${Date.now() - tResolve0}`
    );
  }
  return edges;
  } finally {
    reader.clear();
  }
}
