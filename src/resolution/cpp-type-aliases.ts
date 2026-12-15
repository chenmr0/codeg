/**
 * C++ type aliases in a declared type: `typedef X Y;` and `using Y = X;`.
 *
 * A name is looked up the way C++ looks it up: from the innermost scope of
 * the code that uses it outwards. That is an alias declared earlier in the
 * calling function, then the caller's class and that class's bases, then the
 * classes and namespaces around it, and the global scope. The first scope
 * that declares the name decides; a class there is the type itself. An alias
 * there is read from its own declaration and followed from the alias's own
 * scope, for a few hops at most. A qualified name is resolved a segment at a
 * time, so `Table::Iterator` is `SkipList::Iterator` and `MemTable::Table`
 * is `SkipList`. Template arguments are dropped.
 */
import type { Node } from '../types';
import type { ResolutionContext, UnresolvedRef } from './types';
import { LRUCache } from './lru-cache';

/** Kinds that declare a type name in a scope, besides an alias. */
const DECLARING_KINDS: ReadonlySet<string> = new Set([
  'class', 'struct', 'union', 'enum', 'interface', 'namespace', 'module',
]);
const CLASS_KINDS: ReadonlySet<string> = new Set(['class', 'struct', 'union']);

const MAX_HOPS = 4;
const MAX_BASE_DEPTH = 4;
const HEAD_LINES = 12;

export interface CppAliasedType {
  target: string[];
  rest: string[];
  /** The qualified scope `target` is written in (`''` for the global scope). */
  scope: string;
  /** An alias on the way named a pointer (`using Field = const FieldDescriptor*;`). */
  pointer: boolean;
  /**
   * The type is a class template of the project (or a class nested in one),
   * whose specializations can declare members the primary template doesn't.
   */
  classTemplate: boolean;
}

interface TypeName {
  names: string[];
  templated: boolean[];
  global?: boolean;
}

/** `SkipList<const char*, Cmp<int>>::Iterator` → `SkipList::Iterator`. */
export function stripCppTemplateArguments(text: string): string {
  let out = '';
  let depth = 0;
  for (const c of text) {
    if (c === '<') depth++;
    else if (c === '>') depth = Math.max(0, depth - 1);
    else if (depth === 0) out += c;
  }
  return out;
}

/** The `::` segments of a written type, or null when it is not a plain (possibly qualified) type name. */
function cppTypeName(raw: string): TypeName | null {
  const parts: string[] = [];
  const templated: boolean[] = [];
  let depth = 0;
  let parens = 0;
  let part = '';
  let args = false;
  const text = raw.replace(/\b(?:const|volatile|mutable|typename|template|class|struct|union|enum)\b/g, ' ').replace(/[&*]+/g, ' ');
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (depth > 0 && (c === '(' || c === ')')) parens = Math.max(0, parens + (c === '(' ? 1 : -1));
    else if (parens > 0) continue;
    else if (c === '<') {
      depth++;
      args = true;
    } else if (c === '>') depth = Math.max(0, depth - 1);
    else if (depth > 0) continue;
    else if (c === ':' && text[i + 1] === ':') {
      parts.push(part.trim());
      templated.push(args);
      part = '';
      args = false;
      i++;
    } else part += c;
  }
  parts.push(part.trim());
  templated.push(args);
  const global = parts[0] === '';
  if (global) {
    parts.shift();
    templated.shift();
  }
  if (parts.length === 0 || !parts.every((p) => /^[A-Za-z_]\w*$/.test(p))) return null;
  return global ? { names: parts, templated, global } : { names: parts, templated };
}

function scopesFor(name: TypeName, scopes: readonly string[]): readonly string[] {
  return name.global ? [''] : scopes;
}

export function isCppPointerType(raw: string): boolean {
  return stripCppTemplateArguments(raw).includes('*');
}

export function cppTypeSegments(raw: string): string[] | null {
  return cppTypeName(raw)?.names ?? null;
}

export function cppTemplateArguments(raw: string): string[] | null {
  const open = raw.indexOf('<');
  if (open < 0) return null;
  let depth = 0;
  for (let i = open; i < raw.length; i++) {
    if (raw[i] === '<') depth++;
    else if (raw[i] === '>' && --depth === 0) return splitTopLevel(raw.slice(open + 1, i)).map((a) => a.trim());
  }
  return null;
}

function isCFamily(n: Node): boolean {
  return n.language === 'cpp' || n.language === 'c';
}

function scopesWithin(qualified: string): string[] {
  const parts = qualified ? qualified.split('::') : [];
  const scopes: string[] = [];
  for (let i = parts.length; i >= 0; i--) scopes.push(parts.slice(0, i).join('::'));
  return scopes;
}

function parentScope(qualified: string): string {
  const cut = qualified.lastIndexOf('::');
  return cut < 0 ? '' : qualified.slice(0, cut);
}

function callerScope(caller: Node | null | undefined): string {
  if (!caller || caller.kind === 'file') return '';
  return DECLARING_KINDS.has(caller.kind) ? caller.qualifiedName : parentScope(caller.qualifiedName);
}

function linesOf(filePath: string, context: ResolutionContext): readonly string[] | null {
  return context.getFileLines?.(filePath) ?? context.readFile(filePath)?.split(/\r?\n/) ?? null;
}

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function declarationText(node: Node, context: ResolutionContext): string | null {
  const lines = linesOf(node.filePath, context);
  if (!lines) return null;
  const span = lines.slice(node.startLine - 1, node.endLine ?? node.startLine);
  if (span.length === 0) return null;
  const whole = span.join('\n');
  if (span.length === 1) {
    span[0] = span[0]!.slice(node.startColumn, node.endColumn);
  } else {
    span[0] = span[0]!.slice(node.startColumn);
    span[span.length - 1] = span[span.length - 1]!.slice(0, node.endColumn);
  }
  const cut = span.join('\n');
  return /\b(?:typedef|using)\b/.test(cut) ? cut : whole;
}

function splitTopLevel(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if ('<([{'.includes(c)) depth++;
    else if ('>)]}'.includes(c)) depth = Math.max(0, depth - 1);
    else if (c === ',' && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

function aliasedTypeIn(text: string, name: string): string | null {
  const escaped = escapeRegExp(name);
  const using = new RegExp(String.raw`\busing\s+${escaped}\s*(?:\[\[[^\]]*\]\]\s*)?=\s*([^;]+)`).exec(text);
  if (using) return using[1]!.trim();
  const typedef = /\btypedef\b([^;]+)/.exec(text);
  if (!typedef) return null;
  const declared = new RegExp(String.raw`^([\s\S]*?)\b${escaped}\s*$`).exec(splitTopLevel(typedef[1]!)[0]!);
  return declared?.[1]?.trim() || null;
}

function isAliasTemplate(alias: Node, context: ResolutionContext): boolean {
  const lines = linesOf(alias.filePath, context);
  if (!lines) return false;
  const before = [
    ...lines.slice(Math.max(0, alias.startLine - 4), alias.startLine - 1),
    (lines[alias.startLine - 1] ?? '').slice(0, alias.startColumn),
  ].join(' ');
  return /\btemplate\s*<[^;{}]*>\s*$/.test(before);
}

const LOCAL_ALIAS_LINES = new WeakMap<ResolutionContext, LRUCache<string, number[]>>();
const FILE_HAS_LOCAL_ALIAS = new WeakMap<ResolutionContext, LRUCache<string, boolean>>();
const KNOWN_ALIAS_NAMES = new WeakMap<ResolutionContext, ReadonlySet<string>>();
const RESOLVED_ALIAS_MEMO = new WeakMap<ResolutionContext, Map<string, CppAliasedType | null | undefined>>();
const RESOLVED_ALIAS_MEMO_CAP = 16_384;

function knownAliasNames(context: ResolutionContext): ReadonlySet<string> {
  let set = KNOWN_ALIAS_NAMES.get(context);
  if (!set) {
    const names = new Set<string>();
    const iter = context.iterateNodesByKind?.('type_alias') ?? context.getNodesByKind('type_alias');
    for (const n of iter) {
      if (isCFamily(n)) names.add(n.name);
    }
    KNOWN_ALIAS_NAMES.set(context, names);
    set = names;
  }
  return set;
}

/** Whether any indexed C/C++ `type_alias` node has this unqualified name. */
export function hasCppTypeAliasName(name: string, context: ResolutionContext): boolean {
  if (context.hasCppTypeAliasName) return context.hasCppTypeAliasName(name);
  return knownAliasNames(context).has(name);
}

/** Fast per-file check for whether the file contains any `typedef` or `using` alias keyword. */
export function cppFileMayHaveLocalAlias(filePath: string, context: ResolutionContext): boolean {
  let memo = FILE_HAS_LOCAL_ALIAS.get(context);
  if (!memo) FILE_HAS_LOCAL_ALIAS.set(context, (memo = new LRUCache(16_384)));
  const hit = memo.get(filePath);
  if (hit !== undefined) return hit;
  const lines = linesOf(filePath, context);
  let has = false;
  if (lines) {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (line.includes('typedef') || (line.includes('using') && line.includes('='))) {
        has = true;
        break;
      }
    }
  }
  memo.set(filePath, has);
  return has;
}

function localAliasLines(caller: Node, lines: readonly string[], context: ResolutionContext): number[] {
  let memo = LOCAL_ALIAS_LINES.get(context);
  if (!memo) LOCAL_ALIAS_LINES.set(context, (memo = new LRUCache(16_384)));
  let found = memo.get(caller.id);
  if (!found) {
    found = [];
    const last = Math.min(caller.endLine ?? caller.startLine, lines.length);
    for (let i = last - 1; i >= caller.startLine - 1 && i >= 0; i--) {
      const line = lines[i]!;
      if ((line.includes('typedef') || line.includes('using')) && /\b(?:typedef\b|using\s+\w+\s*=)/.test(line)) {
        found.push(i);
      }
    }
    memo.set(caller.id, found);
  }
  return found;
}

export function cppDeclaresLocalAlias(written: string, ref: UnresolvedRef, context: ResolutionContext): boolean {
  const name = cppTypeName(written);
  return !!name && !written.trimStart().startsWith('::') &&
    localAliasedType(name.names[0]!, context.getNodeById?.(ref.fromNodeId), ref, context) !== undefined;
}

/**
 * Last local `typedef`/`using =` line (0-based) at or before `ref.line` within
 * the enclosing function/method, or `-1` when none exists. Used as a shadowing-safe
 * cache discriminator for per-function C++ raw-type resolution.
 */
export function cppCallerLastLocalAliasLine(ref: UnresolvedRef, context: ResolutionContext): number {
  if (!cppFileMayHaveLocalAlias(ref.filePath, context)) return -1;
  const caller = context.getNodeById?.(ref.fromNodeId);
  if (!caller || (caller.kind !== 'function' && caller.kind !== 'method') || caller.filePath !== ref.filePath) {
    return -1;
  }
  const lines = linesOf(ref.filePath, context);
  if (!lines) return -1;
  const candidateLines = localAliasLines(caller, lines, context);
  for (let idx = 0; idx < candidateLines.length; idx++) {
    const i = candidateLines[idx]!;
    if (i <= ref.line - 1) return i;
  }
  return -1;
}

function localAliasedType(name: string, caller: Node | null | undefined, ref: UnresolvedRef, context: ResolutionContext): string | null | undefined {
  if (!caller || (caller.kind !== 'function' && caller.kind !== 'method') || caller.filePath !== ref.filePath) return undefined;
  if (!cppFileMayHaveLocalAlias(ref.filePath, context)) return undefined;
  const lines = linesOf(ref.filePath, context);
  if (!lines) return undefined;
  const candidateLines = localAliasLines(caller, lines, context);
  if (candidateLines.length === 0) return undefined;
  const declares = new RegExp(String.raw`\b(?:using\s+${escapeRegExp(name)}\s*=|typedef\b[^;]*\b${escapeRegExp(name)}\s*[;,])`);
  for (const i of candidateLines) {
    if (i > ref.line - 1) continue;
    const line = lines[i]!;
    if (line.includes(name) && declares.test(line)) return aliasedTypeIn(line, name);
  }
  return undefined;
}

type Declared =
  | { alias: Node }
  | { cls: string }
  | 'other'
  | { ambiguous: Node[] }
  | undefined;

type Visible = ((n: Node) => boolean) & { readonly hasSees?: boolean };

function typeDeclarations(name: string, context: ResolutionContext, visible?: Visible): Node[] {
  return context.getNodesByName(name).filter((n) =>
    isCFamily(n) && (n.kind === 'type_alias' || DECLARING_KINDS.has(n.kind)) && (!visible || visible(n)));
}

function declaredIn(
  scope: string,
  name: string,
  named: readonly Node[],
  templated: boolean,
  ref: UnresolvedRef,
  context: ResolutionContext,
): Declared {
  const qualified = scope ? `${scope}::${name}` : name;
  let here = named.filter((n) => n.qualifiedName === qualified);
  if (!templated) here = here.filter((n) => n.kind !== 'type_alias' || !isAliasTemplate(n, context));
  if (here.length === 0) return undefined;
  if (here.some((n) => CLASS_KINDS.has(n.kind))) return { cls: qualified };
  if (here.some((n) => n.kind !== 'type_alias')) return 'other';
  const alias = pickAlias(here, ref, context);
  return alias ? { alias } : { ambiguous: here };
}

function pickAlias(aliases: Node[], ref: UnresolvedRef, context: ResolutionContext): Node | null {
  if (aliases.length === 1) return aliases[0]!;
  const sameFile = aliases.filter((a) => a.filePath === ref.filePath);
  if (sameFile.length === 1) return sameFile[0]!;
  const stem = (p: string): string => p.replace(/\.[^./\\]+$/, '');
  const header = aliases.filter((a) => stem(a.filePath) === stem(ref.filePath));
  if (header.length === 1) return header[0]!;
  const named = new Set(aliases.map((a) => {
    const text = declarationText(a, context);
    const type = text ? aliasedTypeIn(text, a.name) : null;
    return type ? (cppTypeSegments(type)?.join('::') ?? type) : null;
  }));
  return named.size === 1 && !named.has(null) ? aliases[0]! : null;
}

const BASES = new WeakMap<ResolutionContext, LRUCache<string, string[]>>();
const TEMPLATE_PARAMETERS = new WeakMap<ResolutionContext, LRUCache<string, ReadonlySet<string>>>();
const FILE_HAS_TEMPLATE = new WeakMap<ResolutionContext, LRUCache<string, boolean>>();

export function clearCppTypeAliasMemos(context: ResolutionContext): void {
  BASES.delete(context);
  TEMPLATE_PARAMETERS.delete(context);
  FILE_HAS_TEMPLATE.delete(context);
  LOCAL_ALIAS_LINES.delete(context);
  FILE_HAS_LOCAL_ALIAS.delete(context);
  KNOWN_ALIAS_NAMES.delete(context);
  RESOLVED_ALIAS_MEMO.delete(context);
}

function collectTemplateHeader(lines: readonly string[], startLine: number, startColumn: number, names: Set<string>): void {
  const before = [...lines.slice(Math.max(0, startLine - 9), startLine - 1), (lines[startLine - 1] ?? '').slice(0, startColumn)].join('\n');
  const at = before.lastIndexOf('template');
  const header = at < 0 ? null : /^template\s*<([\s\S]*)>(?:\s*(?:\[\[[^\]]*\]\]|(?:static|inline|constexpr|consteval|virtual|explicit|friend|extern)\b|[A-Z][A-Z0-9]*_[A-Z0-9_]*\b(?:\s*\([^()]*\))?))*\s*$/.exec(before.slice(at));
  if (!header) return;
  for (const item of splitTopLevel(header[1]!)) {
    const declared = stripCppTemplateArguments(item).split('=')[0]!;
    const name = /([A-Za-z_]\w*)\s*$/.exec(declared)?.[1];
    if (name && name !== 'typename' && name !== 'class') names.add(name);
  }
}

const EMPTY_TEMPLATE_PARAMS: ReadonlySet<string> = new Set();

function fileHasTemplateKeyword(filePath: string, context: ResolutionContext): boolean {
  let memo = FILE_HAS_TEMPLATE.get(context);
  if (!memo) FILE_HAS_TEMPLATE.set(context, (memo = new LRUCache(16_384)));
  const hit = memo.get(filePath);
  if (hit !== undefined) return hit;
  const source = context.readFile(filePath);
  const has = source !== null && source.includes('template');
  memo.set(filePath, has);
  return has;
}

function templateParametersAround(node: Node, context: ResolutionContext): ReadonlySet<string> {
  let memo = TEMPLATE_PARAMETERS.get(context);
  if (!memo) TEMPLATE_PARAMETERS.set(context, (memo = new LRUCache(16_384)));
  const hit = memo.get(node.id);
  if (hit) return hit;
  // Fast skip: if the file does not contain `template` anywhere, neither `node`
  // nor any enclosing class in the same file can have a `template<...>` header.
  if (!fileHasTemplateKeyword(node.filePath, context)) {
    memo.set(node.id, EMPTY_TEMPLATE_PARAMS);
    return EMPTY_TEMPLATE_PARAMS;
  }
  const names = new Set<string>();
  const lines = linesOf(node.filePath, context);
  if (lines) {
    collectTemplateHeader(lines, node.startLine, node.startColumn, names);
    const parentScopes = new Set<string>();
    for (let scope = parentScope(node.qualifiedName); scope; scope = parentScope(scope)) {
      parentScopes.add(scope);
    }
    if (parentScopes.size > 0) {
      // Scan only this file's nodes instead of calling getNodesByQualifiedName(scope)
      // on enclosing namespaces (`oceanbase` has 12K+ namespace nodes across the repo).
      for (const cls of context.getNodesInFile(node.filePath)) {
        if (!isCFamily(cls) || !CLASS_KINDS.has(cls.kind) || !parentScopes.has(cls.qualifiedName)) continue;
        if (node.startLine < cls.startLine || node.startLine > (cls.endLine ?? cls.startLine)) continue;
        collectTemplateHeader(lines, cls.startLine, cls.startColumn, names);
      }
    }
  }
  const result: ReadonlySet<string> = names.size > 0 ? names : EMPTY_TEMPLATE_PARAMS;
  memo.set(node.id, result);
  return result;
}

function isKnownCppClassQualified(qualified: string, context: ResolutionContext): boolean {
  if (context.hasCppClassQualifiedName) {
    return context.hasCppClassQualifiedName(qualified);
  }
  return context.getNodesByQualifiedName(qualified).some((n) => isCFamily(n) && CLASS_KINDS.has(n.kind));
}

function baseClassesOf(cls: string, context: ResolutionContext): string[] {
  if (!isKnownCppClassQualified(cls, context)) return [];
  let memo = BASES.get(context);
  if (!memo) BASES.set(context, (memo = new LRUCache(8_192)));
  const hit = memo.get(cls);
  if (hit) return hit;
  memo.set(cls, []);
  const bases: string[] = [];
  for (const decl of context.getNodesByQualifiedName(cls)) {
    if (!isCFamily(decl) || !CLASS_KINDS.has(decl.kind)) continue;
    const lines = linesOf(decl.filePath, context);
    if (!lines) continue;
    const head = lines.slice(decl.startLine - 1, decl.startLine - 1 + HEAD_LINES);
    if (head.length === 0) continue;
    head[0] = head[0]!.slice(decl.startColumn);
    const text = head.join('\n');
    const brace = text.indexOf('{');
    if (brace < 0 || text.slice(0, brace).includes(';')) continue;
    const colon = text.slice(0, brace).search(/(?<!:):(?!:)/);
    if (colon < 0) continue;
    for (const part of splitTopLevel(text.slice(colon + 1, brace))) {
      const name = cppTypeName(part.replace(/\b(?:public|protected|private|virtual)\b/g, ' '));
      if (!name) continue;
      const base = classNamed(name.names, scopesFor(name, scopesWithin(parentScope(cls))), context);
      if (base && base !== cls && !bases.includes(base)) bases.push(base);
    }
  }
  memo.set(cls, bases);
  return bases;
}

function classReached(names: readonly string[], scope: string, ref: UnresolvedRef, context: ResolutionContext): string | undefined {
  const spelled = classNamed(names, scopesWithin(scope), context);
  if (spelled) return spelled;
  const { found } = lookupSegments({ names: [...names], templated: names.map(() => false) }, scopesWithin(scope), ref, context);
  return found && typeof found === 'object' && 'cls' in found ? found.cls : undefined;
}

function classNamed(names: readonly string[], scopes: readonly string[], context: ResolutionContext): string | undefined {
  const spelled = names.join('::');
  for (const scope of scopes) {
    const qualified = scope ? `${scope}::${spelled}` : spelled;
    if (isKnownCppClassQualified(qualified, context)) return qualified;
  }
  return undefined;
}

function memberOf(
  cls: string,
  name: string,
  named: readonly Node[],
  templated: boolean,
  ref: UnresolvedRef,
  context: ResolutionContext,
  depth = 0,
  seen: Set<string> = new Set(),
): Declared {
  const own = declaredIn(cls, name, named, templated, ref, context);
  if (own !== undefined || depth >= MAX_BASE_DEPTH) return own;
  seen.add(cls);
  for (const base of baseClassesOf(cls, context)) {
    if (seen.has(base)) continue;
    const inherited = memberOf(base, name, named, templated, ref, context, depth + 1, seen);
    if (inherited !== undefined) return inherited;
  }
  return undefined;
}

function lookupUnqualified(
  name: string,
  templated: boolean,
  scopes: readonly string[],
  ref: UnresolvedRef,
  context: ResolutionContext,
  visible?: Visible,
): Declared {
  if (!visible || !visible.hasSees) {
    if (context.isCppPureNamespaceName && context.isCppHeaderNamespaceQualified) {
      if (context.isCppPureNamespaceName(name)) {
        for (const scope of scopes) {
          const qualified = scope ? `${scope}::${name}` : name;
          if (context.isCppHeaderNamespaceQualified(qualified)) return 'other';
        }
        if (
          !scopes.some((s) =>
            context.hasCppNamespaceQualifiedName?.(s ? `${s}::${name}` : name),
          )
        ) {
          return undefined;
        }
      }
    } else if (context.getCppPureHeaderNamespaces) {
      const pureNs = context.getCppPureHeaderNamespaces();
      if (pureNs.names.has(name)) {
        for (const scope of scopes) {
          const qualified = scope ? `${scope}::${name}` : name;
          if (pureNs.headerQualifiedNames.has(qualified)) return 'other';
        }
        if (
          !scopes.some((s) =>
            context.hasCppNamespaceQualifiedName?.(s ? `${s}::${name}` : name),
          )
        ) {
          return undefined;
        }
      }
    }
  }
  const named = typeDeclarations(name, context, visible);
  if (named.length === 0) return undefined;
  for (const scope of scopes) {
    const found = scope ? memberOf(scope, name, named, templated, ref, context) : declaredIn('', name, named, templated, ref, context);
    if (found !== undefined) return found;
  }
  return undefined;
}

export function resolveCppAliasedType(rawType: string, ref: UnresolvedRef, context: ResolutionContext): CppAliasedType | null | undefined {
  const name = cppTypeName(rawType);
  if (!name) return undefined;
  const caller = context.getNodeById?.(ref.fromNodeId);
  const scope = callerScope(caller);
  const local = name.global ? undefined : localAliasedType(name.names[0]!, caller, ref, context);
  if (local === undefined) {
    // Fast path: if none of the written type segments match ANY indexed C/C++
    // `type_alias` name in the codebase, `follow()` cannot hit an alias node.
    let anyAlias = false;
    for (let i = 0; i < name.names.length; i++) {
      if (hasCppTypeAliasName(name.names[i]!, context)) {
        anyAlias = true;
        break;
      }
    }
    if (!anyAlias) return undefined;

    let memo = RESOLVED_ALIAS_MEMO.get(context);
    if (!memo) RESOLVED_ALIAS_MEMO.set(context, (memo = new Map()));
    const memoKey = `${ref.filePath}\0${scope}\0${rawType}`;
    if (memo.has(memoKey)) return memo.get(memoKey);

    const followed = follow(name, scope, ref, context, 0);
    const out = followed && isCppPointerType(rawType) ? { ...followed, pointer: true } : followed;
    if (memo.size >= RESOLVED_ALIAS_MEMO_CAP) memo.clear();
    memo.set(memoKey, out);
    return out;
  }
  const resolved = expand(
    local,
    name.names.slice(1),
    name.templated.slice(1),
    scope,
    ref,
    context,
    1,
    caller ? templateParametersAround(caller, context) : undefined,
  );
  return resolved && isCppPointerType(rawType) ? { ...resolved, pointer: true } : resolved;
}

export function cppAliasedTypeName(resolved: CppAliasedType): string {
  return [resolved.target[resolved.target.length - 1]!, ...resolved.rest].join('::');
}

export function cppAliasedClass(resolved: CppAliasedType, context: ResolutionContext, ref?: UnresolvedRef): string | undefined {
  const names = [...resolved.target, ...resolved.rest];
  return ref ? classReached(names, resolved.scope, ref, context) : classNamed(names, scopesWithin(resolved.scope), context);
}

export type CppNamedClass =
  | { cls: string }
  | { alias: Node }
  | null
  | undefined;

export function cppClassNamed(
  written: string,
  scopes: readonly string[],
  ref: UnresolvedRef,
  context: ResolutionContext,
  visible?: Visible,
): CppNamedClass {
  const name = cppTypeName(written);
  if (!name) return null;
  const { found, next } = lookupSegments(name, scopes, ref, context, visible);
  if (found === undefined) return undefined;
  if (typeof found !== 'object') return null;
  if ('cls' in found) return found;
  if ('ambiguous' in found) {
    const [first] = [...found.ambiguous].sort((a, b) => a.filePath.localeCompare(b.filePath) || a.startLine - b.startLine);
    return next === name.names.length ? { alias: first! } : null;
  }
  const alias = found.alias;
  const text = declarationText(alias, context);
  const aliased = expand(text ? aliasedTypeIn(text, alias.name) : null, name.names.slice(next), name.templated.slice(next),
    parentScope(alias.qualifiedName), ref, context, 1, templateParametersAround(alias, context));
  const cls = aliased && !aliased.pointer && classReached([...aliased.target, ...aliased.rest], aliased.scope, ref, context);
  if (cls) return { cls };
  return next === name.names.length ? { alias } : null;
}

export function cppAliasedTypeWritten(
  written: string,
  scopes: readonly string[],
  ref: UnresolvedRef,
  context: ResolutionContext,
): { text: string; alias: Node } | null | undefined {
  const name = cppTypeName(written);
  if (!name) return undefined;
  const { found, next } = lookupSegments(name, scopesFor(name, scopes), ref, context);
  if (!found || typeof found !== 'object' || 'cls' in found) return undefined;
  if ('ambiguous' in found || next !== name.names.length || isAliasTemplate(found.alias, context)) return null;
  const text = declarationText(found.alias, context);
  const aliased = text ? aliasedTypeIn(text, found.alias.name) : null;
  if (!aliased || /\b(?:typename|decltype)\b/.test(aliased)) return null;
  return { text: aliased, alias: found.alias };
}

export function cppScopesWithin(qualified: string): string[] {
  return scopesWithin(qualified);
}

export function cppParentScope(qualified: string): string {
  return parentScope(qualified);
}

export function cppTemplateParameters(node: Node, context: ResolutionContext): ReadonlySet<string> {
  return templateParametersAround(node, context);
}

/** One parameter of a C++ `template <…>` head, in order: an unnamed one holds its place. */
export interface CppTemplateParameter {
  name: string | null;
  pack: boolean;
  fallback: string | null;
}

const MAX_TEMPLATE_HEADER = 1000;
const ONLY_SPECIFIERS = /^(?:\s*(?:\[\[[^\]]*\]\]|(?:static|inline|constexpr|consteval|virtual|explicit|friend|extern)\b|[A-Z][A-Z0-9]*_[A-Z0-9_]*\b(?:\s*\([^()]*\))?))*\s*$/;

function addTemplateParameter(item: string, names: Set<string>): void {
  const declared = stripCppTemplateArguments(item).split('=')[0]!;
  const name = /([A-Za-z_]\w*)\s*$/.exec(declared)?.[1];
  if (name && name !== 'typename' && name !== 'class') names.add(name);
}

function templateHeaderEnd(text: string, open: number): number {
  let depth = 0;
  let parens = 0;
  for (let i = open; i < text.length && i < open + MAX_TEMPLATE_HEADER; i++) {
    const c = text[i]!;
    if (c === '(' || c === '[') parens++;
    else if (c === ')' || c === ']') parens = Math.max(0, parens - 1);
    else if (parens > 0) continue;
    else if (c === '<') depth++;
    else if (c === '>') {
      if (--depth === 0) return i;
    } else if (c === ';' || c === '{' || c === '}') return -1;
  }
  return -1;
}

function typedefDeclarators(text: string, from: number): string {
  let depth = 0;
  let start = from;
  for (let i = from; i < text.length && i < from + 4 * MAX_TEMPLATE_HEADER; i++) {
    const c = text[i]!;
    if (c === '{') depth++;
    else if (c === '}') {
      if (--depth < 0) return '';
      if (depth === 0) start = i + 1;
    } else if (c === ';' && depth === 0) return text.slice(start, i);
  }
  return '';
}

export function cppTypeNamesDeclared(text: string): Set<string> {
  const names = new Set<string>();
  for (const m of text.matchAll(/\btemplate\s*</g)) {
    const open = m.index! + m[0].length - 1;
    const close = templateHeaderEnd(text, open);
    if (close > open) for (const item of splitTopLevel(text.slice(open + 1, close))) addTemplateParameter(item, names);
  }
  for (const m of text.matchAll(/\busing\s+([A-Za-z_]\w*)\s*(?:\[\[[^\]]*\]\]\s*)?=(?!=)/g)) names.add(m[1]!);
  for (const m of text.matchAll(/\btypedef\b/g)) {
    for (const declarator of splitTopLevel(typedefDeclarators(text, m.index! + m[0].length))) {
      const name = /\(\s*(?:[A-Za-z_]\w*\s*::\s*)*[*&^]+\s*(?:const\s+)?([A-Za-z_]\w*)\s*\)/.exec(declarator)?.[1] ??
        /([A-Za-z_]\w*)\s*(?:\[[^\]]*\]\s*)*$/.exec(declarator.replace(/\([^()]*\)\s*(?:const\s*)?$/, ''))?.[1];
      if (name) names.add(name);
    }
  }
  return names;
}

function templateParameter(item: string): CppTemplateParameter {
  const declared = stripCppTemplateArguments(item);
  const at = declared.indexOf('=');
  const name = /([A-Za-z_]\w*)\s*$/.exec(at < 0 ? declared : declared.slice(0, at))?.[1];
  const eq = item.indexOf('=');
  return {
    name: name && name !== 'typename' && name !== 'class' ? name : null,
    pack: declared.includes('...'),
    fallback: at < 0 || eq < 0 ? null : item.slice(eq + 1).trim(),
  };
}

export function cppTemplateParametersIn(inner: string): CppTemplateParameter[] {
  return inner.trim() ? splitTopLevel(inner).map(templateParameter) : [];
}

export function cppTemplateHeads(node: Node, context: ResolutionContext): CppTemplateParameter[][] {
  const lines = linesOf(node.filePath, context);
  if (!lines) return [];
  const before = [
    ...lines.slice(Math.max(0, node.startLine - 13), node.startLine - 1),
    (lines[node.startLine - 1] ?? '').slice(0, node.startColumn),
  ].join('\n');
  const heads: CppTemplateParameter[][] = [];
  const starts = [...before.matchAll(/\btemplate\s*</g)];
  let end = before.length;
  for (let i = starts.length - 1; i >= 0; i--) {
    const open = starts[i]!.index! + starts[i]![0].length - 1;
    const close = templateHeaderEnd(before, open);
    if (close < 0 || !ONLY_SPECIFIERS.test(before.slice(close + 1, end))) break;
    const inner = before.slice(open + 1, close);
    heads.unshift(cppTemplateParametersIn(inner));
    end = starts[i]!.index!;
  }
  return heads;
}

export function cppAliasWrittenAt(
  name: string,
  ref: UnresolvedRef,
  context: ResolutionContext,
): { text: string; alias?: Node } | undefined {
  const caller = context.getNodeById?.(ref.fromNodeId);
  const local = localAliasedType(name, caller, ref, context);
  if (local !== undefined) return local === null ? undefined : { text: local };
  const found = lookupUnqualified(name, false, scopesWithin(callerScope(caller)), ref, context);
  if (!found || typeof found !== 'object' || !('alias' in found)) return undefined;
  const text = declarationText(found.alias, context);
  const written = text ? aliasedTypeIn(text, found.alias.name) : null;
  return written ? { text: written, alias: found.alias } : undefined;
}

export type CppNamedType = CppNamedClass | { enums: Node[] };

export function cppTypeNamed(
  written: string,
  scopes: readonly string[],
  ref: UnresolvedRef,
  context: ResolutionContext,
  visible?: Visible,
): CppNamedType {
  const name = cppTypeName(written);
  if (!name) return null;
  const lookup = lookupSegments({ ...name, templated: name.names.map(() => true) }, scopes, ref, context, visible);
  const { found, next } = lookup;
  if (found && typeof found === 'object' && 'alias' in found && next === name.names.length) return found;
  if (found === 'other' && next === name.names.length) {
    const qualified = scopes
      .map((s) => (s ? `${s}::${name.names.join('::')}` : name.names.join('::')))
      .find((q) => context.getNodesByQualifiedName(q).some((n) => isCFamily(n) && n.kind === 'enum' && (!visible || visible(n))));
    if (qualified) {
      const enums = context.getNodesByQualifiedName(qualified).filter((n) => isCFamily(n) && n.kind === 'enum' && (!visible || visible(n)));
      if (enums.length > 0) return { enums };
    }
  }
  return cppClassNamed(written, scopes, ref, context, visible);
}

function lookupSegments(
  name: TypeName,
  scopes: readonly string[],
  ref: UnresolvedRef,
  context: ResolutionContext,
  visible?: Visible,
): { found: Declared; next: number } {
  let found = lookupUnqualified(name.names[0]!, name.templated[0]!, scopes, ref, context, visible);
  let next = 1;
  // NOTE: On this branch, C++ namespaces ARE indexed as `namespace` nodes,
  // which means `lookupUnqualified` returns `'other'` for a namespace head
  // (`internal::SymbolBase` → `internal` is a `namespace` node!). When more
  // segments follow a namespace head, fall through to multi-segment prefix lookup
  // so `internal::SymbolBase` resolves cleanly to `google::protobuf::internal::SymbolBase`.
  if ((found === undefined || found === 'other') && name.names.length > 1) {
    let qualifiedFound: Declared = undefined;
    let qualifiedNext = 1;
    for (let i = name.names.length; i >= 2 && qualifiedFound === undefined; i--) {
      const spelled = name.names.slice(0, i);
      const named = typeDeclarations(spelled[spelled.length - 1]!, context, visible);
      for (const s of scopes) {
        const candidate = declaredIn(
          s ? `${s}::${spelled.slice(0, -1).join('::')}` : spelled.slice(0, -1).join('::'),
          spelled[spelled.length - 1]!,
          named,
          name.templated[i - 1]!,
          ref,
          context,
        );
        if (candidate !== undefined) {
          qualifiedFound = candidate;
          break;
        }
      }
      qualifiedNext = i;
    }
    if (qualifiedFound !== undefined) {
      found = qualifiedFound;
      next = qualifiedNext;
    }
  }
  while (found && typeof found === 'object' && 'cls' in found && next < name.names.length) {
    found = memberOf(found.cls, name.names[next]!, typeDeclarations(name.names[next]!, context, visible), name.templated[next]!, ref, context);
    next++;
  }
  return { found, next };
}

function follow(
  name: TypeName,
  scope: string,
  ref: UnresolvedRef,
  context: ResolutionContext,
  hops: number,
): CppAliasedType | null | undefined {
  const { found, next } = lookupSegments(name, scopesFor(name, scopesWithin(scope)), ref, context);
  if (!found || typeof found !== 'object' || !('alias' in found)) return undefined;
  const alias = found.alias;
  if (hops >= MAX_HOPS) return null;
  const text = declarationText(alias, context);
  return expand(text ? aliasedTypeIn(text, alias.name) : null, name.names.slice(next), name.templated.slice(next),
    parentScope(alias.qualifiedName), ref, context, hops + 1, templateParametersAround(alias, context));
}

function expand(
  written: string | null,
  rest: readonly string[],
  restTemplated: readonly boolean[],
  scope: string,
  ref: UnresolvedRef,
  context: ResolutionContext,
  hops: number,
  parameters?: ReadonlySet<string>,
): CppAliasedType | null {
  if (!written || /\btypename\b/.test(written)) return null;
  const target = cppTypeName(written);
  if (!target || parameters?.has(target.names[0]!)) return null;
  const pointer = isCppPointerType(written);
  const names = [...target.names, ...rest];
  const further = follow({ names, templated: [...target.templated, ...restTemplated], global: target.global }, scope, ref, context, hops);
  if (further === null) return null;
  if (further) return { ...further, pointer: further.pointer || pointer };
  const from = target.global ? '' : scope;
  const cls = classNamed(names, scopesWithin(from), context);
  const classTemplate = !!cls && context.getNodesByQualifiedName(cls)
    .some((n) => isCFamily(n) && CLASS_KINDS.has(n.kind) && templateParametersAround(n, context).size > 0);
  return { target: target.names, rest: [...rest], scope: from, pointer, classTemplate };
}
