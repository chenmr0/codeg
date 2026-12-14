/**
 * A C or C++ base class — `class DynamicMessage final : public Message` — is
 * the class C++ name lookup finds for it.
 *
 * The name is looked up as C++ looks it up:
 *  - from the scope the class is declared in (its own members are not in
 *    scope in its base clause), outwards to the outermost namespace; a class
 *    scope includes its bases, a qualified name is resolved a segment at a
 *    time and an alias is followed to the class it names
 *    (cpp-type-aliases.ts); `::Base` is the global one;
 *  - then through what the file writes before the class: a namespace alias,
 *    a using-declaration, a using-directive;
 *  - then the global scope, and a namespace a macro opens;
 *  - a class a source file (`.cc`, `.cpp`, `.c`) defines belongs to that
 *    translation unit, so only that file sees it;
 *  - a template parameter or a member of one yields no edge.
 */
import type { Node } from '../types';
import type { ResolvedRef, ResolutionContext, UnresolvedRef } from './types';
import {
  cppClassNamed,
  cppParentScope,
  cppScopesWithin,
  cppTemplateParameters,
  cppTypeSegments,
  stripCppTemplateArguments,
  type CppNamedClass,
} from './cpp-type-aliases';
import { cppMacroNamespaceFrames, cppNamespaceAliasesForFile, hasCppMacroNamespaces } from './cpp-namespaces';
import { stripCommentsForRegex } from './strip-comments';
import { LRUCache } from './lru-cache';

const CLASS_KINDS: ReadonlySet<string> = new Set(['class', 'struct', 'union']);
const SOURCE_FILE = /\.(?:c|cc|cpp|cxx|c\+\+|cu|metal)$/i;

/** Does `ref` name a C or C++ class's base? */
export function isCppSupertypeRef(ref: UnresolvedRef): boolean {
  return (ref.language === 'cpp' || ref.language === 'c') &&
    (ref.referenceKind === 'extends' || ref.referenceKind === 'implements');
}

function isCFamily(n: Node): boolean {
  return n.language === 'cpp' || n.language === 'c';
}

type CppVisiblePredicate = ((n: Node) => boolean) & { readonly hasSees?: boolean };

function seenFrom(site: CppNameSite, context: ResolutionContext): CppVisiblePredicate {
  const visible = visibleFrom(site.file);
  const pred: ((n: Node) => boolean) & { hasSees?: boolean } = (n) => {
    if (!visible(n)) return false;
    if (site.sees && !site.sees(n)) return false;
    const fn = cppFunctionAround(n, context);
    return !fn || (fn.filePath === site.file && site.line >= fn.startLine && site.line <= fn.endLine);
  };
  if (site.sees) pred.hasSees = true;
  return pred;
}

const LOCAL_TO = new WeakMap<ResolutionContext, LRUCache<string, Node | null>>();

function cppFunctionAround(cls: Node, context: ResolutionContext): Node | null {
  // In C++, a namespace cannot be declared inside a function body.
  if (cls.kind === 'namespace') return null;
  const scope = cppParentScope(cls.qualifiedName);
  if (!scope) return null;
  // Fast path: if the parent scope is a known namespace or class/struct/union,
  // it cannot be an enclosing function/method — avoids loading thousands of
  // files via `getNodesInFile` and thrashing the resolver's node cache.
  if (
    context.hasCppNamespaceQualifiedName?.(scope) ||
    context.hasCppClassQualifiedName?.(scope)
  ) {
    return null;
  }
  let memo = LOCAL_TO.get(context);
  if (!memo) LOCAL_TO.set(context, (memo = new LRUCache(16_384)));
  const hit = memo.get(cls.id);
  if (hit !== undefined) return hit;
  // A function enclosing `cls` must live in `cls.filePath`; scanning the file's
  // nodes avoids querying thousands of repo-wide namespace nodes (e.g. `oceanbase`).
  const fn =
    context.getNodesInFile(cls.filePath).find((f) =>
      f.qualifiedName === scope &&
      (f.kind === 'function' || f.kind === 'method') &&
      f.startLine <= cls.startLine &&
      f.endLine >= cls.startLine) ?? null;
  memo.set(cls.id, fn);
  return fn;
}

function visibleFrom(file: string): (n: Node) => boolean {
  return (n) => n.filePath === file || !SOURCE_FILE.test(n.filePath);
}

export function matchCppSupertype(ref: UnresolvedRef, context: ResolutionContext): ResolvedRef | null {
  const derived = context.getNodeById?.(ref.fromNodeId);
  if (!derived || !isCFamily(derived) || !CLASS_KINDS.has(derived.kind)) return null;
  const found = cppClassWritten(writtenBase(ref, context), {
    scope: cppParentScope(derived.qualifiedName),
    file: derived.filePath,
    line: ref.line,
    parameters: cppTemplateParameters(derived, context),
    self: derived,
  }, ref, context);
  if (!found) return null;
  return found.exact
    ? { original: ref, targetNodeId: found.node.id, confidence: 0.9, resolvedBy: 'qualified-name' }
    : { original: ref, targetNodeId: found.node.id, confidence: 0.7, resolvedBy: 'exact-match' };
}

export interface CppNameSite {
  scope: string;
  file: string;
  line: number;
  parameters: ReadonlySet<string>;
  self?: Node;
  classScope?: string;
  sees?: (n: Node) => boolean;
}

export interface CppWrittenClass {
  node: Node;
  exact: boolean;
}

export function cppClassWritten(written: string, site: CppNameSite, ref: UnresolvedRef, context: ResolutionContext): CppWrittenClass | null | undefined {
  const segments = cppTypeSegments(written);
  if (!segments) return null;
  const global = written.startsWith('::');
  if (!global && site.parameters.has(segments[0]!)) return null;

  const visible = seenFrom(site, context);
  const scopes = cppScopesWithin(site.scope);
  if (site.classScope) scopes.splice(1, 0, site.classScope);
  const resolved = (node: Node): CppWrittenClass => ({ node, exact: true });

  const lexical = classNode(cppClassNamed(written, global ? [''] : scopes.slice(0, -1), ref, context, visible), site, context);
  if (lexical !== undefined) return lexical && resolved(lexical);

  const path = segments.join('::');
  const first = /^\s*(?:::\s*)?[A-Za-z_]\w*/.exec(written)?.[0] ?? '';
  const after = written.slice(first.length);
  const usings = usingsIn(site.file, context).filter((u) => u.line < site.line).reverse();
  const lookUp = (spelled: string): Node | undefined => {
    const absolute = spelled.startsWith('::');
    return classNode(cppClassNamed(spelled, absolute ? [''] : scopes, ref, context, visible), site, context) ?? undefined;
  };
  if (segments.length > 1) {
    const local = usings.find((u) => u.kind === 'alias' && u.name === segments[0]);
    const target = local?.path ?? cppNamespaceAliasesForFile(site.file, context).get(segments[0]!);
    const hit = target ? lookUp(target + after) : undefined;
    if (hit) return resolved(hit);
  }
  if (!global) {
    for (const u of usings) {
      if (u.kind !== 'declaration' || u.name !== segments[0]) continue;
      const hit = lookUp(u.path + after);
      if (hit) return resolved(hit);
    }
    for (const u of usings) {
      if (u.kind !== 'directive') continue;
      const hit = lookUp(`${u.path}::${written}`);
      if (hit) return resolved(hit);
    }
    const outermost = classNode(cppClassNamed(written, [''], ref, context, visible), site, context);
    if (outermost !== undefined) return outermost && resolved(outermost);
  }
  if (segments.length > 1 && hasCppMacroNamespaces(context)) {
    const hit = pick(namedClasses(segments, site, context, visible)
      .filter((n) => macroQualifiedName(n, context) === path), site.file);
    if (hit) return resolved(hit);
  }
  const tail = namedClasses(segments, site, context, visible)
    .filter((n) => n.qualifiedName === path || n.qualifiedName.endsWith(`::${path}`));
  const own = tail.filter((n) => n.filePath === site.file);
  const sole = own.length > 0 ? own : tail;
  return sole.length === 1 ? { node: sole[0]!, exact: false } : undefined;
}

function writtenBase(ref: UnresolvedRef, context: ResolutionContext): string {
  const lines = context.getFileLines?.(ref.filePath) ?? context.readFile(ref.filePath)?.split(/\r?\n/);
  const text = lines?.slice(ref.line - 1, ref.line + 11).join('\n').slice(Math.max(0, ref.column)) ?? '';
  let depth = 0;
  let end = text.length;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    const opens = c === '(' || (c === '<' && /\w/.test(text[i - 1] ?? '') && text[i + 1] !== '=' && text[i + 1] !== '<');
    const closes = c === ')' || (c === '>' && text[i - 1] !== '-' && text[i + 1] !== '=');
    if (opens) depth++;
    else if (closes) {
      if (depth === 0) {
        end = i;
        break;
      }
      depth--;
    } else if (depth === 0 && (c === ',' || c === '{' || c === ';')) {
      end = i;
      break;
    }
  }
  const written = text.slice(0, end).trim();
  const squash = (s: string): string => s.replace(/\s+/g, '');
  return squash(stripCppTemplateArguments(written)) === squash(ref.referenceName) ? written : ref.referenceName.trim();
}

function classNode(named: CppNamedClass, site: CppNameSite, context: ResolutionContext): Node | null | undefined {
  if (named === null || named === undefined) return named;
  if ('alias' in named) return named.alias;
  const classes = context
    .getNodesByQualifiedName(named.cls)
    .filter((n) => isCFamily(n) && CLASS_KINDS.has(n.kind) && n.id !== site.self?.id);
  if (classes.length === 0) return undefined;
  const visible = classes.filter(seenFrom(site, context));
  return pick(visible.length > 0 ? visible : classes, site.file);
}

function pick(classes: Node[], file: string): Node | undefined {
  if (classes.length <= 1) return classes[0];
  // Concrete class/struct definitions always win over forward declarations
  // (`class Foo;`), even when a forward declaration lives in a closer folder.
  const concrete = classes.filter((n) => n.isDeclaration !== true);
  if (concrete.length > 0) classes = concrete;
  if (classes.length === 1) return classes[0];
  const own = classes.find((n) => n.filePath === file);
  if (own) return own;
  const stem = (p: string): string => p.replace(/\.[^./\\]+$/, '');
  const header = classes.find((n) => stem(n.filePath) === stem(file));
  if (header) return header;
  const shared = (p: string): number => {
    const a = p.split('/');
    const b = file.split('/');
    let i = 0;
    while (i < a.length - 1 && i < b.length - 1 && a[i] === b[i]) i++;
    return i;
  };
  return classes.reduce((best, n) => (shared(n.filePath) > shared(best.filePath) ? n : best));
}

function namedClasses(segments: readonly string[], site: CppNameSite, context: ResolutionContext, visible: (n: Node) => boolean): Node[] {
  const all = context
    .getNodesByName(segments[segments.length - 1]!)
    .filter((n) => isCFamily(n) && CLASS_KINDS.has(n.kind) && n.id !== site.self?.id && visible(n));
  const concrete = all.filter((n) => n.isDeclaration !== true);
  return concrete.length > 0 ? concrete : all;
}

function macroQualifiedName(n: Node, context: ResolutionContext): string {
  const prefix = cppMacroNamespaceFrames(n.filePath, context)
    .filter((f) => f.start <= n.startLine && f.end >= n.startLine)
    .sort((a, b) => a.start - b.start)
    .flatMap((f) => f.path);
  return prefix.length > 0 ? `${prefix.join('::')}::${n.qualifiedName}` : n.qualifiedName;
}

interface CppUsing {
  line: number;
  kind: 'declaration' | 'directive' | 'alias';
  name: string;
  path: string;
}

const USINGS = new WeakMap<ResolutionContext, LRUCache<string, CppUsing[]>>();

export function clearCppSupertypeMemos(context: ResolutionContext): void {
  USINGS.delete(context);
  LOCAL_TO.delete(context);
}

const PATH = String.raw`(?:::\s*)?[A-Za-z_]\w*(?:\s*::\s*[A-Za-z_]\w*)*`;
const USING = new RegExp(
  String.raw`\busing\s+namespace\s+(${PATH})\s*;` +
  String.raw`|\busing\s+(${PATH}\s*::\s*[A-Za-z_]\w*)\s*;` +
  String.raw`|\bnamespace\s+([A-Za-z_]\w*)\s*=\s*(${PATH})\s*;`,
  'g',
);

function usingsIn(file: string, context: ResolutionContext): CppUsing[] {
  let memo = USINGS.get(context);
  if (!memo) USINGS.set(context, (memo = new LRUCache(4_096)));
  const hit = memo.get(file);
  if (hit) return hit;
  const found: CppUsing[] = [];
  const source = context.readFile(file);
  if (source && (source.includes('using') || source.includes('namespace'))) {
    const text = stripCommentsForRegex(source, 'cpp');
    let line = 1;
    let at = 0;
    for (const m of text.matchAll(USING)) {
      for (; at < m.index; at++) if (text.charCodeAt(at) === 10) line++;
      const squash = (s: string): string => s.replace(/\s+/g, '');
      if (m[1]) {
        found.push({ line, kind: 'directive', name: '', path: squash(m[1]) });
      } else if (m[2]) {
        const path = squash(m[2]);
        found.push({ line, kind: 'declaration', name: path.slice(path.lastIndexOf('::') + 2), path });
      } else if (m[3] && m[4]) {
        found.push({ line, kind: 'alias', name: m[3], path: squash(m[4]) });
      }
    }
  }
  memo.set(file, found);
  return found;
}
