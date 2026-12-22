/**
 * Name Matcher
 *
 * Handles symbol name matching for reference resolution.
 */

import { Node } from '../types';
import { UnresolvedRef, ResolvedRef, ResolutionContext } from './types';
import { canonicalFilePath } from '../utils';
import { splitNameWords } from './text-cache';
import { hasSimpleCppLocalReceiver } from './cpp-local-receiver';
import { cppDeclaratorRegex as buildDeclaratorRegex, lastDeclarationBefore } from './cpp-receiver-index';
import {
  cppAliasedClass,
  cppAliasedTypeName,
  cppCallerLastLocalAliasLine,
  cppTemplateParameters,
  resolveCppAliasedType,
  stripCppTemplateArguments,
} from './cpp-type-aliases';
import {
  cppMacroNamespaceFrames,
  cppMacroNamespaceHeadSet,
  cppNamespaceAliasesForFile,
  hasCppFunctionMacroNamespaces,
  hasCppMacroNamespaces,
} from './cpp-namespaces';
import {
  cppQualifierArguments,
  cppQualifierSpecializationPool,
  cppSpecializationPool,
  cppTemplateArgumentsEnd,
  splitCppTopLevel,
} from './cpp-templates';
import { cppLiteralsBlanked, cppNonCodeLines } from './cpp-raw-strings';
import { isCppMacroNode, isVisibleCppMacro } from './cpp-macro-visibility';
import { cppIncluderChecker, cppTransitiveIncludes, isCppReachableViaInclude } from './cpp-includers';
import { isTestFile } from '../search/query-utils';
import {
  isCallTargetGateEnabled,
  isPruneMacroCallsEnabled,
  isRefTargetGateEnabled,
} from '../extraction/symbol-scope';
import { timeStage } from './resolve-profile';
import { LRUCache } from './lru-cache';

const DEFAULT_AMBIGUOUS_NAME_CEILING = 500;
function resolveAmbiguousNameCeiling(): number {
  const raw = process.env.CODEGRAPH_AMBIGUOUS_NAME_CEILING;
  if (!raw) return DEFAULT_AMBIGUOUS_NAME_CEILING;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_AMBIGUOUS_NAME_CEILING;
}
const AMBIGUOUS_NAME_CEILING = resolveAmbiguousNameCeiling();

/** GoogleTest case-definition macros (`TEST_F(Fixture, Name) { ... }`). */
export const GTEST_CASE_MACROS: ReadonlySet<string> = new Set([
  'TEST',
  'TEST_F',
  'TEST_P',
  'TYPED_TEST',
  'TYPED_TEST_P',
]);

const CPP_CALLABLE_TARGET_KINDS: ReadonlySet<string> = new Set([
  'function',
  'method',
  'class',
  'struct',
  'union',
  'type_alias',
]);

export const CPP_LOW_VALUE_REF_TARGET_KINDS: ReadonlySet<string> = new Set([
  'macro',
  'enum_member',
  'constant',
]);

export const CPP_TYPE_TARGET_KINDS: ReadonlySet<string> = new Set([
  'class',
  'struct',
  'union',
  'enum',
  'type_alias',
  'interface',
  'trait',
  'protocol',
]);

function isCppTypeRef(ref: UnresolvedRef): boolean {
  return ref.referenceKind === 'type_of' && (ref.language === 'c' || ref.language === 'cpp');
}

interface MethodWordIndex {
  candidates: Node[];
  hasSameLang: boolean;
  byWord: Map<string, number[]>;
}

const EMPTY_NODES: Node[] = [];
const CPP_FIELD_TYPE_MEMO = new WeakMap<ResolutionContext, LRUCache<string, string | null>>();
const CPP_METHOD_RET_MEMO = new WeakMap<ResolutionContext, LRUCache<string, string | null>>();
const CPP_SINGLETON_MACRO_MEMO = new WeakMap<ResolutionContext, LRUCache<string, string | null>>();
const CPP_RECEIVER_RAW_MEMO = new WeakMap<ResolutionContext, WeakMap<object, Map<string, string | null>>>();
const CPP_MEMBER_RECEIVER_MEMO = new WeakMap<ResolutionContext, LRUCache<string, string | null>>();
const CPP_RESOLVED_TYPE_MEMO = new WeakMap<ResolutionContext, LRUCache<string, string | null>>();
const INHERITED_METHOD_MATCH_MEMO = new WeakMap<ResolutionContext, LRUCache<string, Node[]>>();
const METHOD_WORD_INDEX_MEMO = new WeakMap<ResolutionContext, LRUCache<string, MethodWordIndex>>();

/** Clear name-matcher caches that depend on `context.getSupertypes`. */
export function clearNameMatcherSupertypeMemos(context: ResolutionContext): void {
  CPP_FIELD_TYPE_MEMO.delete(context);
  CPP_METHOD_RET_MEMO.delete(context);
  CPP_RECEIVER_RAW_MEMO.delete(context);
  CPP_MEMBER_RECEIVER_MEMO.delete(context);
  CPP_RESOLVED_TYPE_MEMO.delete(context);
  INHERITED_METHOD_MATCH_MEMO.delete(context);
}

/** Clear all per-context name-matcher memo caches. */
export function clearNameMatcherMemos(context: ResolutionContext): void {
  clearNameMatcherSupertypeMemos(context);
  CPP_SINGLETON_MACRO_MEMO.delete(context);
  METHOD_WORD_INDEX_MEMO.delete(context);
}

interface CppReceiverCandidate {
  lineIdx: number;
  line: string;
  rangeForContainer: string | null;
  rawType: string | undefined;
}

const EMPTY_RECEIVER_CANDIDATES: readonly CppReceiverCandidate[] = [];

/**
 * Per-`lines` array index of candidate declaration / range-for lines for
 * `receiverName`. Keyed by the immutable `lines` array from `ResolutionTextCache`
 * via WeakMap, so entries are GC'd automatically on eviction and can never serve
 * stale lines even if a caller replaces file contents without clearing caches.
 * Graph-dependent evaluations (`auto` return types, range-for container types)
 * remain live in `inferCppReceiverRawType`.
 */
const CPP_FILE_RECEIVER_DECLS = new WeakMap<readonly string[], Map<string, readonly CppReceiverCandidate[]>>();
/**
 * Per-`headerLines` memo of the first non-auto raw declarator type for
 * `receiverName` in a companion header. Keyed on the immutable `headerLines`
 * array so deletion or edits to a header immediately invalidate naturally.
 */
const CPP_HEADER_RECEIVER_MEMO = new WeakMap<readonly string[], Map<string, string | null>>();

function receiverCandidateDecls(
  lines: readonly string[],
  filePath: string,
  receiverName: string,
  context: ResolutionContext,
): readonly CppReceiverCandidate[] {
  let byReceiver = CPP_FILE_RECEIVER_DECLS.get(lines);
  if (!byReceiver) {
    byReceiver = new Map();
    CPP_FILE_RECEIVER_DECLS.set(lines, byReceiver);
  }
  const hit = byReceiver.get(receiverName);
  if (hit !== undefined) return hit;

  const matched: CppReceiverCandidate[] = [];
  let regexes: CppReceiverRegexes | null = null;
  let nonCode: ReturnType<typeof cppNonCodeLines> | null = null;
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!;
    if (rawLine.indexOf(receiverName) < 0) continue;
    regexes ??= getCppReceiverRegexes(receiverName);
    if (!regexes.receiverPattern.test(rawLine)) continue;
    nonCode ??= cppNonCodeLines(filePath, context);
    const line = maybeBlankCppLiterals(rawLine, i + 1, nonCode);
    if (!line.trim()) continue;

    let rangeForContainer: string | null = null;
    if (line.includes('for') && line.includes('auto') && line.includes(':')) {
      const rf = line.match(regexes.rangeForRegex);
      if (rf && rf[1] && rf[1] !== receiverName) rangeForContainer = rf[1];
    }

    let rawType =
      line.match(regexes.declaratorRegex)?.[1] ??
      matchMultiDeclarator(line, receiverName) ??
      undefined;

    // Multi-line declaration: type on line `i - 1`, declarator on line `i`.
    if (rawType === undefined && i > 0 && regexes.bareDeclaratorLineRegex.test(line)) {
      const prevLine = maybeBlankCppLiterals(lines[i - 1]!, i, nonCode);
      const prevType = prevLine.match(/([A-Za-z_][\w:]*(?:\s*<[^;=(){}]+>)?(?:\s*[*&]+)?)\s*$/)?.[1];
      if (prevType && normalizeCppTypeName(prevType)) rawType = prevType;
    }

    if (rangeForContainer !== null || rawType !== undefined) {
      matched.push({ lineIdx: i, line, rangeForContainer, rawType });
    }
  }
  const result = matched.length > 0 ? matched : EMPTY_RECEIVER_CANDIDATES;
  if (byReceiver.size < 256) byReceiver.set(receiverName, result);
  return result;
}

function lastCandidateAtOrBefore(sorted: readonly CppReceiverCandidate[], target: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid]!.lineIdx <= target) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

function headerReceiverRawType(
  headerPath: string,
  receiverName: string,
  context: ResolutionContext,
): string | null {
  const headerIndex = context.getCppReceiverDeclarations?.(headerPath, receiverName);
  if (headerIndex) {
    for (const declaration of headerIndex.declarations) {
      const normalized = normalizeCppTypeName(declaration.rawType);
      if (normalized && normalized !== 'auto') {
        return declaration.rawType.trim();
      }
    }
    return null;
  }

  const headerLines = context.getFileLines
    ? context.getFileLines(headerPath)
    : context.readFile(headerPath)?.split(/\r?\n/);
  if (!headerLines || headerLines.length === 0) return null;

  let byReceiver = CPP_HEADER_RECEIVER_MEMO.get(headerLines);
  if (!byReceiver) {
    byReceiver = new Map();
    CPP_HEADER_RECEIVER_MEMO.set(headerLines, byReceiver);
  }
  const hit = byReceiver.get(receiverName);
  if (hit !== undefined) return hit;

  let found: string | null = null;
  let regexes: CppReceiverRegexes | null = null;
  let headerNonCode: ReturnType<typeof cppNonCodeLines> | null = null;
  for (let h = 0; h < headerLines.length; h++) {
    const rawLine = headerLines[h]!;
    if (rawLine.indexOf(receiverName) < 0) continue;
    regexes ??= getCppReceiverRegexes(receiverName);
    if (!regexes.receiverPattern.test(rawLine)) continue;
    headerNonCode ??= cppNonCodeLines(headerPath, context);
    const line = maybeBlankCppLiterals(rawLine, h + 1, headerNonCode);
    const rawHeaderType = line.match(regexes.declaratorRegex)?.[1] ?? matchMultiDeclarator(line, receiverName);
    if (!rawHeaderType) continue;
    const normalized = normalizeCppTypeName(rawHeaderType);
    if (normalized && normalized !== 'auto') {
      found = rawHeaderType.trim();
      break;
    }
  }
  if (byReceiver.size < 256) byReceiver.set(receiverName, found);
  return found;
}

/**
 * Try to resolve a path-like reference (e.g., "snippets/drawer-menu.liquid")
 * by matching the filename against file nodes.
 */
export function matchByFilePath(
  ref: UnresolvedRef,
  context: ResolutionContext
): ResolvedRef | null {
  if (ref.referenceKind === 'instantiates') return null;

  const hasSlash = ref.referenceName.includes('/');
  // A dot-member call (`obj.get`, `req.url`, `vec.size`) has no `/` and is
  // never a file path — skip before touching `canonicalFilePath` or `nameCache`.
  if (ref.referenceKind === 'calls' && !hasSlash) return null;

  // Path-like (`a/b.liquid`) OR a bare filename ending in a short extension
  // (`Foo.h` — an Objective-C `#import "Foo.h"`, resolved to the header by
  // basename). A bare ref WITHOUT an extension is a symbol name, not a file, so
  // leave it to the symbol-matching strategies.
  if (!hasSlash && !/\.[A-Za-z][A-Za-z0-9]{0,3}$/.test(ref.referenceName)) {
    return null;
  }

  // Canonicalize only when the path actually exists on disk (e.g. via a symlink);
  // otherwise keep the normalized logical path without throwing ENOENT in realpathSync.
  const logicalPath = ref.referenceName.includes('\\')
    ? ref.referenceName.replace(/\\/g, '/')
    : ref.referenceName;
  const refPath = context.fileExists(logicalPath)
    ? canonicalFilePath(context.getProjectRoot(), logicalPath)
    : logicalPath;

  // Extract the filename from the path
  const fileName = refPath.split('/').pop();
  if (!fileName) return null;

  // Search for file nodes with this name
  const candidates = context.getNodesByName(fileName);
  const fileNodes = candidates.filter(n => n.kind === 'file');

  if (fileNodes.length === 0) return null;

  // Prefer exact path match on qualified_name
  const exactMatch = fileNodes.find(n => n.qualifiedName === refPath || n.filePath === refPath);
  if (exactMatch) {
    return {
      original: ref,
      targetNodeId: exactMatch.id,
      confidence: 0.95,
      resolvedBy: 'file-path',
    };
  }

  // Fall back to suffix match (e.g., ref="snippets/foo.liquid" matches
  // "src/snippets/foo.liquid"). When several files share the basename — a
  // `#include "RNCAsyncStorage.h"` with a same-named header on another platform
  // (windows/code/ vs apple/) — prefer the one in the includer's own directory,
  // then by directory proximity / same language family. A C/C++ include (and any
  // bare-filename import) resolves relative to the including file, not to an
  // arbitrary same-named header elsewhere in the tree.
  const suffixMatches = fileNodes.filter(
    n => n.qualifiedName.endsWith(refPath) || n.filePath.endsWith(refPath)
  );
  if (suffixMatches.length > 0) {
    return {
      original: ref,
      targetNodeId: pickClosestFileNode(suffixMatches, ref).id,
      confidence: 0.85,
      resolvedBy: 'file-path',
    };
  }

  // If only one file node with this name, use it with lower confidence
  if (fileNodes.length === 1) {
    return {
      original: ref,
      targetNodeId: fileNodes[0]!.id,
      confidence: 0.7,
      resolvedBy: 'file-path',
    };
  }

  return null;
}

/**
 * Among several file nodes that all match a bare include/import by basename,
 * pick the one closest to the referencing file: same directory first, then by
 * directory-tree proximity, with the same language family as a tiebreak. A
 * C/C++ `#include "X.h"` (and any bare-filename import) resolves relative to the
 * including file — not to an arbitrary same-named header on another platform.
 */
function pickClosestFileNode(candidates: Node[], ref: UnresolvedRef): Node {
  const dirOf = (p: string): string => {
    const i = p.lastIndexOf('/');
    return i >= 0 ? p.slice(0, i) : '';
  };
  const refDir = dirOf(ref.filePath);
  const sameDir = candidates.filter((c) => dirOf(c.filePath) === refDir);
  const pool = sameDir.length > 0 ? sameDir : candidates;
  let best = pool[0]!;
  let bestScore = -Infinity;
  for (const c of pool) {
    const score =
      computePathProximity(ref.filePath, c.filePath) +
      (sameLanguageFamily(c.language, ref.language) ? 5 : 0);
    if (score > bestScore) {
      bestScore = score;
      best = c;
    }
  }
  return best;
}

/**
 * Language families that share a type system / runtime, so a same-language-only
 * reference may still resolve across them (a Kotlin `Foo.BAR` can name a Java
 * `Foo`). Anything not listed forms its own singleton family.
 */
const LANGUAGE_FAMILY: Record<string, string> = {
  java: 'jvm', kotlin: 'jvm', scala: 'jvm',
  swift: 'apple', objc: 'apple',
  typescript: 'web', tsx: 'web', javascript: 'web', jsx: 'web',
  c: 'c', cpp: 'c',
  // Razor/Blazor markup names C# types — same family so `@model Foo` /
  // `<MyComponent/>` resolve to their `.cs` class through the cross-family gate.
  csharp: 'dotnet', razor: 'dotnet',
};
export function sameLanguageFamily(a: string, b: string): boolean {
  if (a === b) return true;
  const fa = LANGUAGE_FAMILY[a];
  return fa !== undefined && fa === LANGUAGE_FAMILY[b];
}

/**
 * Construction compatibility is normally the same as the shared language
 * family, with one directional exception: an Objective-C++ (`.mm`) source is
 * tagged `objc` by the grammar but can directly construct C and C++ types.
 * Plain Objective-C (`.m`) cannot, and both share the `objc` tag, so the
 * exception is gated on the source file path ending in `.mm`. A missing path
 * is treated conservatively (no exception). This preserves real ObjC++ interop
 * without broadly merging the Apple and C/C++ language families.
 */
export function sameInstantiationLanguageFamily(
  targetLanguage: string,
  sourceLanguage: string,
  sourceFilePath?: string,
): boolean {
  return sameLanguageFamily(targetLanguage, sourceLanguage) || (
    sourceLanguage === 'objc' &&
    (targetLanguage === 'c' || targetLanguage === 'cpp') &&
    !!sourceFilePath &&
    sourceFilePath.toLowerCase().endsWith('.mm')
  );
}
/**
 * True when `lang` belongs to a known multi-language family (jvm/apple/web/c).
 * Languages not listed (php, python, go, ruby, rust, dart, …) and config
 * formats (yaml/xml/blade) form their own singleton families and return
 * `false` — used to leave config↔code framework bridges (whose config side is
 * never a known programming-language family) out of the cross-family gate.
 */
export function isKnownLanguageFamily(lang: string): boolean {
  return LANGUAGE_FAMILY[lang] !== undefined;
}
/**
 * True when `a` and `b` are two DIFFERENT *known* language families — the
 * signature of a coincidental cross-language name collision (a TS `import
 * React` matching a Swift `import React`, a C++ `#include "X.h"` matching a
 * same-named ObjC header on another platform). The both-*known* test is
 * deliberately weaker than {@link sameLanguageFamily}'s negation: a
 * single-file-component language that carries its own tag (`vue`/`svelte`)
 * importing a `.ts` module, or any singleton-family language (php/go/ruby/…),
 * returns `false` here and is left alone.
 */
export function crossesKnownFamily(a: string, b: string): boolean {
  return isKnownLanguageFamily(a) && isKnownLanguageFamily(b) && !sameLanguageFamily(a, b);
}
/**
 * Drop cross-language candidates from a name lookup. Two regimes:
 *  - `references` / `instantiates` (type-usage/construction): a type named in
 *    language X resolves to a SAME-family type, never a coincidentally
 *    same-named symbol in another language (the Android `BatteryManager`
 *    system class vs a JS one). Strict compatible-family filter — including
 *    the Objective-C++-to-C/C++ construction exception — prevents unrelated
 *    cross-language collisions while retaining direct language interop.
 *  - `imports` (import binding): an `import`/`#include` never crosses two
 *    KNOWN families (TS `import React` ↮ Swift `import React`). Weaker
 *    both-known filter so `.vue`/`.svelte` (own tag) importing `.ts` survives.
 */
function applyLanguageGate(candidates: Node[], ref: UnresolvedRef): Node[] {
  if (ref.referenceKind === 'references' || ref.referenceKind === 'type_of') {
    return candidates.filter((c) => sameLanguageFamily(c.language, ref.language));
  }
  if (ref.referenceKind === 'instantiates') {
    return candidates.filter((c) =>
      sameInstantiationLanguageFamily(c.language, ref.language, ref.filePath));
  }
  if (ref.referenceKind === 'imports') {
    return candidates.filter((c) => !crossesKnownFamily(c.language, ref.language));
  }
  return candidates;
}

/**
 * Whether a symbol can be the target of an explicit construction expression.
 *
 * Keep this a semantic allow-list rather than a score bonus: `new Widget()`
 * must never resolve to a same-named method, field, variable, or import merely
 * because that symbol happens to be closer to the call site. The allowed kinds
 * are language-aware (see the switch below): class/struct are universally
 * constructible; type_alias only in C/C++ (alias-chain resolution to an
 * underlying constructible type is a follow-up); interface only in Java
 * (anonymous implementations like `new Runnable() { ... }`); trait only in
 * Scala; enum_member only in Rust (struct-style variants share struct
 * construction syntax); protocol is rejected by default.
 */
export function isValidInstantiationTarget(candidate: Node, ref: UnresolvedRef): boolean {
  // Language-aware allow-list: a construction expression may only target a type
  // whose kind is constructible in the *source* language. class/struct are
  // universally constructible; the rest are gated to the language(s) with a
  // real construction syntax for that kind, so a same-named Swift `protocol`,
  // Rust `trait`, or TS `interface`/`type_alias` no longer swallows a call that
  // should resolve to a class. C/C++ `type_alias` is kept for now (resolving an
  // alias chain to an underlying constructible type is a follow-up).
  switch (candidate.kind) {
    case 'class':
    case 'struct':
      return true;
    case 'type_alias':
      return ref.language === 'c' || ref.language === 'cpp';
    case 'interface':
      return ref.language === 'java';
    case 'trait':
      return ref.language === 'scala';
    case 'enum_member':
      return ref.language === 'rust';
    // `protocol` has no standalone construction syntax worth keeping without
    // explicit evidence per language; reject by default.
    default:
      return false;
  }
}

function isCppInheritance(ref: UnresolvedRef): boolean {
  return (ref.language === 'c' || ref.language === 'cpp') &&
    (ref.referenceKind === 'extends' || ref.referenceKind === 'implements');
}

function isCppForwardTypeDecl(node: Node): boolean {
  return (
    (node.language === 'c' || node.language === 'cpp') &&
    node.isDeclaration === true &&
    (node.kind === 'class' || node.kind === 'struct' || node.kind === 'enum')
  );
}

/**
 * When concrete C/C++ type definitions exist alongside forward declarations
 * (`class device_t;` in an unrelated header), never let a forward declaration
 * compete for `extends`, `implements`, `instantiates`, or type `references`.
 */
function preferCppConcreteTypes(candidates: Node[], ref: UnresolvedRef): Node[] {
  if (ref.language !== 'c' && ref.language !== 'cpp') return candidates;
  if (candidates.length <= 1) return candidates;
  const hasConcrete = candidates.some((n) => !isCppForwardTypeDecl(n));
  if (!hasConcrete) return candidates;
  return candidates.filter((n) => !isCppForwardTypeDecl(n));
}

function applyTargetKindGate(candidates: Node[], ref: UnresolvedRef): Node[] {
  if (isCppInheritance(ref)) {
    return preferCppConcreteTypes(
      candidates.filter(n => n.kind === 'class' || n.kind === 'struct' || n.kind === 'type_alias'),
      ref,
    );
  }
  if (isCppTypeRef(ref)) {
    return preferCppConcreteTypes(
      candidates.filter((n) => CPP_TYPE_TARGET_KINDS.has(n.kind) && n.id !== ref.fromNodeId),
      ref,
    );
  }
  if (
    ref.referenceKind === 'calls' &&
    (ref.language === 'c' || ref.language === 'cpp') &&
    isCallTargetGateEnabled()
  ) {
    return preferCppConcreteTypes(
      candidates.filter((n) => CPP_CALLABLE_TARGET_KINDS.has(n.kind)),
      ref,
    );
  }
  if (
    ref.referenceKind === 'references' &&
    (ref.language === 'c' || ref.language === 'cpp')
  ) {
    const dropLowValue = isRefTargetGateEnabled();
    if (!ref.referenceName.includes('::')) {
      // Bare C/C++ value references inside function bodies must never bind to
      // unrelated namespaces/imports/callables, and lowercase bare names must
      // never bind to type_alias or cross-file lowercase enum_members (`other`,
      // `expr`, `tenant_id`, `ret`, `session`).
      const startsUpper = /^[A-Z]/.test(ref.referenceName);
      return preferCppConcreteTypes(candidates.filter((n) => {
        if (dropLowValue && CPP_LOW_VALUE_REF_TARGET_KINDS.has(n.kind)) {
          return false;
        }
        if (n.kind === 'namespace' || n.kind === 'import' || n.kind === 'function' || n.kind === 'method') {
          return false;
        }
        if (!startsUpper) {
          if (n.kind === 'type_alias' || n.kind === 'class' || n.kind === 'struct' || n.kind === 'enum') {
            return false;
          }
          if (n.kind === 'enum_member' && n.filePath !== ref.filePath) {
            return false;
          }
        }
        return true;
      }), ref);
    }
    if (dropLowValue) {
      return preferCppConcreteTypes(
        candidates.filter((n) => !CPP_LOW_VALUE_REF_TARGET_KINDS.has(n.kind)),
        ref,
      );
    }
  }
  if (ref.referenceKind !== 'instantiates') return preferCppConcreteTypes(candidates, ref);
  return preferCppConcreteTypes(candidates.filter((candidate) => isValidInstantiationTarget(candidate, ref)), ref);
}

function applyReferenceGates(candidates: Node[], ref: UnresolvedRef): Node[] {
  return applyTargetKindGate(applyLanguageGate(candidates, ref), ref);
}

/** A bare C/C++ identifier cannot name an unrelated class member in another file. */
function applyCppMemberScopeGate(candidates: Node[], ref: UnresolvedRef, context: ResolutionContext): Node[] {
  if ((ref.language !== 'c' && ref.language !== 'cpp') || !/^\w+$/.test(ref.referenceName)
    || !candidates.some(n => (n.kind === 'field' || n.kind === 'method') && n.filePath !== ref.filePath)) return candidates;
  const source = context.getNodesInFile(ref.filePath).find(n => n.id === ref.fromNodeId);
  const qualified = source?.qualifiedName ?? '';
  const owner = qualified.includes('::') ? qualified.slice(0, qualified.lastIndexOf('::')) : '';
  let bases: Set<string> | undefined;
  const inherited = (candidateOwner: string): boolean => {
    if (!owner || !context.getSupertypes) return false;
    if (!bases) {
      bases = new Set<string>();
      let frontier = [owner];
      for (let depth = 0; depth < 4 && frontier.length; depth++) {
        const next: string[] = [];
        for (const type of frontier) for (const base of context.getSupertypes(type, ref.language)) {
          if (!bases.has(base)) { bases.add(base); next.push(base); }
        }
        frontier = next;
      }
    }
    return bases.has(candidateOwner);
  };
  return candidates.filter(candidate => {
    if ((candidate.kind !== 'field' && candidate.kind !== 'method') || candidate.filePath === ref.filePath) return true;
    const cut = candidate.qualifiedName.lastIndexOf('::');
    if (cut < 0) return false;
    const candidateOwner = candidate.qualifiedName.slice(0, cut);
    return (!!qualified && qualified.startsWith(candidateOwner + '::')) || inherited(candidateOwner);
  });
}

const C_SOURCE_EXT = /\.(?:c|cc|cpp|cxx)$/i;
const CPP_TEST_PATH_CACHE = new Map<string, boolean>();
const CPP_TEST_PATH_CACHE_CAP = 32_768;

function isCppTestPath(filePath: string): boolean {
  const hit = CPP_TEST_PATH_CACHE.get(filePath);
  if (hit !== undefined) return hit;
  let result = isTestFile(filePath);
  if (!result) {
    const lower = filePath.replace(/\\/g, '/').toLowerCase();
    result =
      lower.startsWith('unittest/') || lower.includes('/unittest/') ||
      lower.startsWith('mittest/') || lower.includes('/mittest/') ||
      lower.startsWith('gtest/') || lower.includes('/gtest/');
  }
  if (CPP_TEST_PATH_CACHE.size >= CPP_TEST_PATH_CACHE_CAP) CPP_TEST_PATH_CACHE.clear();
  CPP_TEST_PATH_CACHE.set(filePath, result);
  return result;
}

/**
 * Filter C/C++ candidates by translation-unit visibility (#2684):
 * - Production callers do not link to test-file symbols unless the caller
 *   includes that file (directly or through a companion header).
 * - `static` C/C++ functions defined in another `.c`/`.cpp` file are
 *   translation-unit local and invisible unless that file is included.
 */
function applyCppVisibilityGate(
  candidates: Node[],
  ref: UnresolvedRef,
  context: ResolutionContext,
): Node[] {
  if (ref.language !== 'c' && ref.language !== 'cpp') return candidates;
  if (candidates.length === 0) return candidates;
  const callerIsTest = isCppTestPath(ref.filePath);
  let isIncludedBy: ((targetFile: string, callerFile: string) => boolean) | null = null;
  return candidates.filter((c) => {
    if (c.language !== 'c' && c.language !== 'cpp') return true;
    if (c.filePath === ref.filePath) return true;
    if (!callerIsTest && isCppTestPath(c.filePath)) {
      isIncludedBy ??= cppIncluderChecker(context);
      if (!isIncludedBy(c.filePath, ref.filePath)) return false;
    }
    if (c.kind === 'function' && c.isExported === false && C_SOURCE_EXT.test(c.filePath)) {
      isIncludedBy ??= cppIncluderChecker(context);
      if (!isIncludedBy(c.filePath, ref.filePath)) return false;
    }
    return true;
  });
}

/**
 * Try to resolve a reference by exact name match
 */
export function matchByExactName(
  ref: UnresolvedRef,
  context: ResolutionContext
): ResolvedRef | null {
  // GoogleTest case-definition macros (`TEST_F(Fixture, Name) { ... }`) are
  // preserved as `function` nodes named literally `TEST_F` in C++, producing
  // 180k+ same-named nodes on Chromium. A bare `calls` reference to one (e.g.
  // from ObjC++ `.mm` test files or unexpanded macros) is a macro expansion,
  // never a real call to an unrelated test function across the codebase.
  if (
    ref.referenceKind === 'calls' &&
    (ref.language === 'c' || ref.language === 'cpp' || ref.language === 'objc') &&
    GTEST_CASE_MACROS.has(ref.referenceName) &&
    isPruneMacroCallsEnabled()
  ) {
    return null;
  }

  if (context.isAbsentName?.(ref.referenceName)) {
    return null;
  }

  // Avoid hydrating mega-cardinality candidate arrays (e.g. 10k-190k rows) from
  // SQLite when only a same-file definition can disambiguate them. Keep C/C++
  // type/inheritance/instantiation refs on the concrete-definition filter path
  // because hundreds of `class Foo;` forward declarations can surround a single
  // concrete definition (the post-gate AMBIGUOUS_NAME_CEILING check below still
  // bounds concrete ties).
  const mayHaveCppForwardDecls =
    (ref.language === 'c' || ref.language === 'cpp') &&
    (isCppTypeRef(ref) || isCppInheritance(ref) || ref.referenceKind === 'instantiates');
  let namedNodes: Node[];
  const totalCount = mayHaveCppForwardDecls ? undefined : context.countNodesByName?.(ref.referenceName);
  if (totalCount !== undefined && totalCount > AMBIGUOUS_NAME_CEILING) {
    namedNodes = context
      .getNodesInFile(ref.filePath)
      .filter((n) => n.name === ref.referenceName);
    if (namedNodes.length === 0) {
      return null;
    }
  } else {
    namedNodes = context.getNodesByName(ref.referenceName);
  }

  let rawCandidates = applyCppVisibilityGate(
    applyCppMemberScopeGate(applyReferenceGates(namedNodes, ref), ref, context),
    ref,
    context,
  );
  // When a function-like `#define` macro is definitely visible at a C/C++ call
  // site, never bind the expansion to an unrelated same-named function (#1838).
  // Conversely, if a function-like macro is NOT active here (e.g. `#undef`'d or
  // un-included) and a real non-macro symbol exists, prefer the real symbol.
  // Skip the check when `rawCandidates` is empty or already contains zero
  // non-macro nodes (both branches would leave `rawCandidates` unchanged).
  if (
    ref.referenceKind === 'calls' &&
    (ref.language === 'c' || ref.language === 'cpp') &&
    rawCandidates.length > 0 &&
    rawCandidates.some((n) => !isCppMacroNode(n))
  ) {
    // O(1) skip when the project defines no C/C++ macro with this name.
    const maybeMacro = !context.hasCppFunctionMacroName || context.hasCppFunctionMacroName(ref.referenceName);
    if (maybeMacro && isVisibleCppMacro(ref, context)) {
      rawCandidates = isPruneMacroCallsEnabled()
        ? []
        : rawCandidates.filter(isCppMacroNode);
    } else if (rawCandidates.some(isCppMacroNode)) {
      rawCandidates = rawCandidates.filter((n) => !isCppMacroNode(n));
    }
  }
  const candidates = cppSpecializationPool(rawCandidates, ref, context);

  if (candidates.length === 0) {
    return null;
  }

  // If only one match, use it — but penalize cross-language matches
  if (candidates.length === 1) {
    const isCrossLanguage = candidates[0]!.language !== ref.language;
    return {
      original: ref,
      targetNodeId: candidates[0]!.id,
      confidence: isCrossLanguage ? 0.5 : 0.9,
      resolvedBy: 'exact-match',
    };
  }

  // Ubiquitous-name ceiling (#999): if > AMBIGUOUS_NAME_CEILING candidates
  // remain (e.g. when `countNodesByName` is unavailable on mock contexts),
  // resolve only against same-file definitions rather than O(K) scoring.
  let pool = candidates;
  if (pool.length > AMBIGUOUS_NAME_CEILING) {
    const sameFile = pool.filter((c) => c.filePath === ref.filePath);
    if (sameFile.length === 0) return null;
    pool = sameFile;
  }

  // Multiple matches - try to narrow down
  const bestMatch = pool.length === 1 ? pool[0]! : findBestMatch(ref, pool, context);
  if (bestMatch) {
    // Lower confidence when the match is from a distant/unrelated module
    const proximity = computePathProximity(ref.filePath, bestMatch.filePath);
    const confidence = proximity >= 30 ? 0.7 : 0.4;
    return {
      original: ref,
      targetNodeId: bestMatch.id,
      confidence,
      resolvedBy: 'exact-match',
    };
  }

  return null;
}

/**
 * Resolve a C/C++ function-as-value reference (`&fn`, `&Cls::method`,
 * callback argument, or file-scope initializer table entry).
 */
export function matchFunctionRef(
  ref: UnresolvedRef,
  context: ResolutionContext,
): ResolvedRef | null {
  if (ref.referenceName.startsWith('this.')) return null;

  // Qualified member-pointer (`&Widget::on_click` → "Widget::on_click"):
  // resolve the member on that scope; unique-or-drop across files.
  if (ref.referenceName.includes('::')) {
    const memberName = ref.referenceName.slice(ref.referenceName.lastIndexOf('::') + 2);
    const scoped = context
      .getNodesByName(memberName)
      .filter(
        (n) =>
          (n.kind === 'function' || n.kind === 'method') &&
          sameLanguageFamily(n.language, ref.language) &&
          n.id !== ref.fromNodeId &&
          (n.qualifiedName === ref.referenceName ||
            n.qualifiedName.endsWith(`::${ref.referenceName}`)),
      );
    if (scoped.length === 0) return null;
    const defs = scoped.filter((n) => n.isDeclaration !== true);
    const pool0 = defs.length > 0 ? defs : scoped;
    const sameFileScoped = pool0.filter((n) => n.filePath === ref.filePath);
    const pool = sameFileScoped.length > 0 ? sameFileScoped : pool0;
    if (sameFileScoped.length === 0 && pool0.length > 1) return null;
    const target = pool.reduce((a, b) => (a.startLine <= b.startLine ? a : b));
    return {
      original: ref,
      targetNodeId: target.id,
      confidence: 0.9,
      resolvedBy: 'function-ref',
    };
  }

  // In C++ a bare identifier can only be a free function (member pointers need `&Cls::m`).
  const bareFnOnly = ref.language === 'cpp';
  const named = context
    .getNodesByName(ref.referenceName)
    .filter(
      (n) =>
        (n.kind === 'function' || (!bareFnOnly && n.kind === 'method')) &&
        sameLanguageFamily(n.language, ref.language) &&
        n.id !== ref.fromNodeId,
    );
  if (named.length === 0) return null;

  // Prefer concrete definitions over header prototypes when both exist.
  const defs = named.filter((n) => n.isDeclaration !== true);
  const candidates = defs.length > 0 ? defs : named;

  const sameFile = candidates.filter((n) => n.filePath === ref.filePath);
  if (sameFile.length > 0) {
    const target = sameFile.reduce((a, b) => (a.startLine <= b.startLine ? a : b));
    return {
      original: ref,
      targetNodeId: target.id,
      confidence: sameFile.length === 1 ? 0.95 : 0.9,
      resolvedBy: 'function-ref',
    };
  }

  // Cross-file: resolve only when unambiguous.
  if (candidates.length === 1) {
    return {
      original: ref,
      targetNodeId: candidates[0]!.id,
      confidence: 0.8,
      resolvedBy: 'function-ref',
    };
  }
  return null;
}

/**
 * Try to resolve by qualified name
 */
export function matchByQualifiedName(
  ref: UnresolvedRef,
  context: ResolutionContext
): ResolvedRef | null {
  // Check if the reference name looks qualified (contains :: or .)
  if (!ref.referenceName.includes('::') && !ref.referenceName.includes('.')) {
    return null;
  }
  // C/C++ qualified names are `::`-separated. A `recv.member` / `a->b.m`
  // receiver chain (no `::`) can never equal or suffix-match one, so skip the
  // qualified-name and name-suffix lookups (measured on OceanBase: 0 of ~900K
  // dotted C++ calls resolved here, at ~330us each).
  if (
    (ref.language === 'c' || ref.language === 'cpp') &&
    !ref.referenceName.includes('::') &&
    ref.referenceKind !== 'imports'
  ) {
    return null;
  }

  const lookupName =
    (ref.language === 'cpp' || ref.language === 'c') && ref.referenceName.startsWith('::')
      ? ref.referenceName.slice(2)
      : ref.referenceName;

  // A C++ name qualified by a template parameter of the enclosing scope
  // (`CacheShard::ComputeHash` inside `template <class CacheShard>`) names a
  // dependent member — never match an unrelated class via suffix (#2723).
  if (ref.language === 'cpp' && lookupName.includes('::') && !ref.referenceName.startsWith('::')) {
    const caller = context.getNodeById?.(ref.fromNodeId);
    const head = lookupName.slice(0, lookupName.indexOf('::'));
    if (caller && head && cppTemplateParameters(caller, context).has(head)) {
      return null;
    }
  }

  const applyQualifiedGates =
    ref.referenceKind === 'instantiates' ||
    isCppInheritance(ref) ||
    isCppTypeRef(ref) ||
    (ref.referenceKind === 'calls' && (ref.language === 'c' || ref.language === 'cpp') && isCallTargetGateEnabled()) ||
    (ref.referenceKind === 'references' && (ref.language === 'c' || ref.language === 'cpp') && isRefTargetGateEnabled());
  const qualifiedCandidates = context.getNodesByQualifiedName(lookupName);
  const gatedCandidates = applyCppVisibilityGate(
    applyQualifiedGates
      ? applyReferenceGates(qualifiedCandidates, ref)
      : qualifiedCandidates,
    ref,
    context,
  );
  const candidates = cppSpecializationPool(
    cppQualifierSpecializationPool(gatedCandidates, ref, context),
    ref,
    context,
  );

  if (candidates.length === 1) {
    return {
      original: ref,
      targetNodeId: candidates[0]!.id,
      confidence: 0.95,
      resolvedBy: 'qualified-name',
    };
  }
  if (candidates.length > 1) {
    const ownLang = candidates.filter((c) => sameLanguageFamily(c.language, ref.language));
    const pool = ownLang.length > 0 ? ownLang : candidates;
    const chosen = pool.length === 1 ? pool[0]! : findBestMatch(ref, pool, context) ?? pool[0]!;
    return {
      original: ref,
      targetNodeId: chosen.id,
      confidence: 0.9,
      resolvedBy: 'qualified-name',
    };
  }

  // Try partial qualified name match.
  // Filter by qualifiedName suffix BEFORE running visibility/specialization
  // gates so a common method name (e.g. 7,000+ `device_start` methods in MAME)
  // never runs `applyCppVisibilityGate` over thousands of unrelated classes.
  const parts = lookupName.split(/[:.]/);
  const lastName = parts[parts.length - 1];
  if (lastName) {
    const namedCandidates = context.getNodesByName(lastName);
    const isCppScoped = (ref.language === 'cpp' || ref.language === 'c') && lookupName.includes('::');
    const suffix = `::${lookupName}`;
    const dotSuffix = `.${lookupName}`;
    const suffixMatched = namedCandidates.filter((candidate) =>
      isCppScoped
        ? candidate.qualifiedName === lookupName || candidate.qualifiedName.endsWith(suffix)
        : candidate.qualifiedName === lookupName ||
          candidate.qualifiedName.endsWith(suffix) ||
          candidate.qualifiedName.endsWith(dotSuffix),
    );
    if (suffixMatched.length > 0) {
      const partialCandidates = applyCppVisibilityGate(
        applyQualifiedGates
          ? applyReferenceGates(suffixMatched, ref)
          : suffixMatched,
        ref,
        context,
      );
      const matchedList = cppSpecializationPool(
        cppQualifierSpecializationPool(partialCandidates, ref, context),
        ref,
        context,
      );
      if (matchedList.length > 0) {
        const ownLang = matchedList.filter((c) => sameLanguageFamily(c.language, ref.language));
        const pool = ownLang.length > 0 ? ownLang : matchedList;
        const chosen = pool.length === 1 ? pool[0]! : findBestMatch(ref, pool, context) ?? pool[0]!;
        return {
          original: ref,
          targetNodeId: chosen.id,
          confidence: 0.85,
          resolvedBy: 'qualified-name',
        };
      }
    }
  }

  // C/C++ namespace alias (`py::str` under `namespace py = pybind11;`) and
  // macro-opened namespace (`fmt::detail::fn` under `FMT_BEGIN_NAMESPACE`).
  if ((ref.language === 'cpp' || ref.language === 'c') && lookupName.includes('::')) {
    const macroHit = matchCppMacroNamespaced(ref, lookupName, context);
    if (macroHit) return macroHit;
  }

  return null;
}

const MACRO_NS_ALLOWED_KINDS: ReadonlySet<string> = new Set([
  'function', 'method', 'class', 'struct', 'enum', 'type_alias', 'variable', 'constant',
]);

function matchCppMacroNamespaced(
  ref: UnresolvedRef,
  lookupName: string,
  context: ResolutionContext,
): ResolvedRef | null {
  // Trailing symbol name never changes under head-segment namespace alias
  // expansion (`py::str` -> `pybind11::str`). Check existence before invoking
  // expensive project-wide macro scans or transitive `#include` graph walks.
  const name = lookupName.slice(lookupName.lastIndexOf('::') + 2);
  if (!/^[A-Za-z_~]\w*$/.test(name)) return null;
  if (context.isAbsentName?.(name)) return null;

  const dropLowValueRef = ref.referenceKind === 'references' && isRefTargetGateEnabled();
  const typeRefOnly = isCppTypeRef(ref);
  const eligible: Node[] = [];
  for (const n of context.getNodesByName(name)) {
    if (n.language !== 'cpp' && n.language !== 'c') continue;
    if (!MACRO_NS_ALLOWED_KINDS.has(n.kind)) continue;
    if (typeRefOnly && (!CPP_TYPE_TARGET_KINDS.has(n.kind) || n.id === ref.fromNodeId)) continue;
    if (dropLowValueRef && CPP_LOW_VALUE_REF_TARGET_KINDS.has(n.kind)) continue;
    if (ref.referenceKind === 'instantiates' && !isValidInstantiationTarget(n, ref)) continue;
    eligible.push(n);
  }
  if (eligible.length === 0) return null;

  let target = lookupName;
  const head = target.slice(0, target.indexOf('::'));
  const alias = cppNamespaceAliasesForFile(ref.filePath, context).get(head);
  const hasMacros = hasCppMacroNamespaces(context);
  if (!alias && !hasMacros) return null;
  if (alias) target = alias + target.slice(head.length);

  // If no namespace alias matched and the project has no parameterized
  // `NS_BEGIN(arg)` macro, a macro-opened namespace can only match when
  // `target`'s leading segment is one of the project's known opener heads.
  const targetHead = target.slice(0, target.indexOf('::'));
  const canUseMacroPrefix =
    hasMacros &&
    (hasCppFunctionMacroNamespaces(context) || cppMacroNamespaceHeadSet(context).has(targetHead));
  if (!alias && !canUseMacroPrefix) return null;

  const matches: Node[] = [];
  for (const n of eligible) {
    if (alias && n.qualifiedName === target) {
      matches.push(n);
      continue;
    }
    if (!canUseMacroPrefix) continue;
    // `effective` is `${prefix.join('::')}::${n.qualifiedName}`, so `effective === target`
    // is impossible unless `target` ends with `::${n.qualifiedName}` (strictly longer).
    // Checking this in O(1) before reading `n.filePath` avoids scanning thousands of
    // unrelated files on common virtual method names (e.g. MAME `device_start`).
    if (
      n.qualifiedName.length + 2 >= target.length ||
      !target.endsWith(n.qualifiedName) ||
      target.charCodeAt(target.length - n.qualifiedName.length - 1) !== 58 ||
      target.charCodeAt(target.length - n.qualifiedName.length - 2) !== 58
    ) {
      continue;
    }
    const prefix = cppMacroNamespaceFrames(n.filePath, context)
      .filter((f) => f.start <= n.startLine && f.end >= n.startLine)
      .sort((a, b) => a.start - b.start)
      .flatMap((f) => f.path);
    if (prefix.length > 0 && `${prefix.join('::')}::${n.qualifiedName}` === target) {
      matches.push(n);
    }
  }
  if (matches.length === 0) return null;
  const best = matches.length === 1 ? matches[0]! : findBestMatch(ref, matches, context) ?? matches[0]!;
  return {
    original: ref,
    targetNodeId: best.id,
    confidence: 0.85,
    resolvedBy: 'qualified-name',
  };
}

function directMethodMatches(
  typeName: string,
  methodName: string,
  language: UnresolvedRef['language'],
  context: ResolutionContext,
): Node[] {
  if (context.getMethodMatches) {
    return context.getMethodMatches(typeName, methodName, language);
  }
  const methodCandidates = context.getNodesByName(methodName);
  const want = `${typeName}::${methodName}`;
  const matches: Node[] = [];
  for (const m of methodCandidates) {
    if (m.kind !== 'method' || m.language !== language) continue;
    const qn = m.qualifiedName;
    if (qn === want || qn.endsWith(`::${want}`)) matches.push(m);
  }
  return matches;
}

/**
 * Memoized DFS over `getSupertypes` (depth < 4) returning the first supertype's
 * direct method matches for `(typeName, methodName, language)`. Cleared whenever
 * `supertypeGeneration` advances or caches are cleared.
 */
function resolveInheritedMethodNodes(
  typeName: string,
  methodName: string,
  language: UnresolvedRef['language'],
  context: ResolutionContext,
  depth = 0,
): Node[] {
  if (depth === 0) {
    let memo = INHERITED_METHOD_MATCH_MEMO.get(context);
    if (!memo) {
      memo = new LRUCache<string, Node[]>(32_768);
      INHERITED_METHOD_MATCH_MEMO.set(context, memo);
    }
    const key = `${language}\0${typeName}\0${methodName}`;
    const hit = memo.get(key);
    if (hit !== undefined) return hit;
    const found = resolveInheritedMethodNodes(typeName, methodName, language, context, 1);
    memo.set(key, found);
    return found;
  }
  if (depth > 4 || !context.getSupertypes) return EMPTY_NODES;
  for (const supertype of context.getSupertypes(typeName, language)) {
    const direct = directMethodMatches(supertype, methodName, language, context);
    if (direct.length > 0) return direct;
    const deeper = resolveInheritedMethodNodes(supertype, methodName, language, context, depth + 1);
    if (deeper.length > 0) return deeper;
  }
  return EMPTY_NODES;
}

function resolveMethodOnType(
  typeName: string,
  methodName: string,
  ref: UnresolvedRef,
  context: ResolutionContext,
  confidence: number,
  resolvedBy: ResolvedRef['resolvedBy'],
  preferredFqn?: string,
  depth = 0,
  preferredOwner?: string,
): ResolvedRef | null {
  let matches = directMethodMatches(typeName, methodName, ref.language, context);
  let inherited = false;
  if (matches.length === 0) {
    if (depth === 0 && context.getSupertypes) {
      matches = resolveInheritedMethodNodes(typeName, methodName, ref.language, context);
      inherited = matches.length > 0;
    } else if (depth < 4 && context.getSupertypes) {
      for (const supertype of context.getSupertypes(typeName, ref.language)) {
        const via = resolveMethodOnType(
          supertype, methodName, ref, context, confidence, resolvedBy, preferredFqn, depth + 1,
        );
        if (via) return via;
      }
      return null;
    }
    if (matches.length === 0) return null;
  }
  if (ref.language === 'cpp' && matches.length > 0) {
    matches = cppSpecializationPool(cppQualifierSpecializationPool(matches, ref, context), ref, context);
    if (matches.length === 0) return null;
  }

  if (ref.language === 'cpp' && matches.length > 1 && preferredOwner && !inherited) {
    const ownerOf = (m: Node): string => {
      const stripped = stripCppTemplateArguments(m.qualifiedName);
      const sep = stripped.lastIndexOf('::');
      return sep >= 0 ? stripped.slice(0, sep) : '';
    };
    const exactOwner = matches.filter((m) => ownerOf(m) === preferredOwner);
    if (exactOwner.length > 0) {
      matches = exactOwner;
    } else {
      const suffixOwner = matches.filter((m) => {
        const o = ownerOf(m);
        return o.endsWith(`::${preferredOwner}`) || preferredOwner.endsWith(`::${o}`);
      });
      if (suffixOwner.length > 0) matches = suffixOwner;
    }
  }

  if (matches.length > 1 && preferredFqn) {
    const ext = ref.language === 'kotlin' ? '.kt' : '.java';
    const fqnPath = preferredFqn.replace(/\./g, '/') + ext;
    const chosen = matches.find((m) => {
      const fp = m.filePath.replace(/\\/g, '/');
      return fp.endsWith(fqnPath) || fp.endsWith('/' + fqnPath);
    });
    if (chosen) {
      return {
        original: ref,
        targetNodeId: chosen.id,
        confidence,
        resolvedBy,
      };
    }
  }

  const chosen =
    matches.length === 1
      ? matches[0]!
      : (ref.language === 'cpp' ? findBestMatch(ref, matches, context) ?? matches[0]! : matches[0]!);
  return {
    original: ref,
    targetNodeId: chosen.id,
    confidence,
    resolvedBy,
  };
}

// C++ keywords/control-flow tokens that can appear right before a receiver
// (e.g. `return ptr->m()`) and must NOT be treated as a type.
const CPP_NON_TYPE_TOKENS = new Set([
  'return', 'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'default',
  'break', 'continue', 'goto', 'throw', 'new', 'delete', 'co_await', 'co_yield',
  'co_return', 'static_cast', 'const_cast', 'dynamic_cast', 'reinterpret_cast',
  'sizeof', 'alignof', 'typeid', 'and', 'or', 'not', 'xor',
]);

function normalizeCppTypeName(typeName: string): string | null {
  const unwrapped = unwrapCppHolderType(typeName);
  const normalized = stripCppTemplateArguments(unwrapped)
    .replace(/\b(const|volatile|mutable|typename|class|struct)\b/g, ' ')
    .replace(/[&*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!normalized) return null;
  const parts = normalized.split(/::/).filter(Boolean);
  const last = parts[parts.length - 1];
  if (!last) return null;
  if (CPP_NON_TYPE_TOKENS.has(last)) return null;
  return last;
}

/** Extract top-level template arguments from a written C++ type like `std::map<K, V>`. */
function extractCppTemplateArgs(rawType: string): string[] | null {
  const open = rawType.indexOf('<');
  if (open < 0) return null;
  const end = cppTemplateArgumentsEnd(rawType, open);
  if (end <= open) return null;
  const args = splitCppTopLevel(rawType.slice(open + 1, end));
  return args.length > 0 ? args : null;
}

const CPP_HOLDER_WRAPPERS = new Set([
  'unique_ptr', 'shared_ptr', 'weak_ptr', 'optional', 'StatusOr', 'reference_wrapper',
]);

const CPP_SEQ_CONTAINERS = new Set([
  'vector', 'list', 'deque', 'set', 'multiset', 'unordered_set', 'flat_hash_set',
  'array', 'span', 'small_vector', 'autovector',
]);

const CPP_MAP_CONTAINERS = new Set([
  'map', 'multimap', 'unordered_map', 'flat_hash_map', 'btree_map',
]);

/**
 * Unwrap C++ standard smart-pointer / holder wrappers (`std::unique_ptr<T>`,
 * `std::shared_ptr<T>`, `std::optional<T>`, `absl::StatusOr<T>`) and container
 * iterators (`std::vector<T>::iterator` -> `T`, `std::map<K, V>::iterator` ->
 * `std::pair<K, V>`) so member calls resolve on the held/element type.
 */
function unwrapCppHolderType(rawType: string, depth = 0): string {
  if (depth > 2) return rawType;
  const clean = rawType
    .replace(/\b(?:const|volatile|mutable|typename|struct|class)\b/g, ' ')
    .replace(/[*&]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean.includes('<')) return rawType;

  // Container iterator: `std::vector<T>::const_iterator` or `std::map<K, V>::iterator`
  const iterMatch = clean.match(/^(.+?)\s*::\s*(?:const_)?(?:reverse_)?iterator$/);
  if (iterMatch && iterMatch[1]) {
    const container = iterMatch[1].trim();
    const containerHead = stripCppTemplateArguments(container).split('::').filter(Boolean).pop() ?? '';
    const args = extractCppTemplateArgs(container);
    if (args && args.length >= 1) {
      if (CPP_SEQ_CONTAINERS.has(containerHead)) {
        return unwrapCppHolderType(args[0]!, depth + 1);
      }
      if (CPP_MAP_CONTAINERS.has(containerHead) && args.length >= 2) {
        return `std::pair<${args[0]!}, ${args[1]!}>`;
      }
    }
  }

  // Smart pointer / optional / StatusOr wrapper: `std::unique_ptr<Foo, Del>`
  const open = clean.indexOf('<');
  if (open > 0) {
    const end = cppTemplateArgumentsEnd(clean, open);
    // Only unwrap when the `<...>` reaches the end of the type (not `SkipList<K, V>::Iterator`).
    if (end > open && clean.slice(end + 1).trim() === '') {
      const head = clean.slice(0, open).split('::').filter(Boolean).pop() ?? '';
      if (CPP_HOLDER_WRAPPERS.has(head)) {
        const args = splitCppTopLevel(clean.slice(open + 1, end));
        if (args[0]) return unwrapCppHolderType(args[0], depth + 1);
      }
    }
  }
  return rawType;
}

/** Extract the element type of a C++ container for range-based `for` loops. */
function unwrapCppContainerElement(rawType: string): string | null {
  const clean = rawType
    .replace(/\b(?:const|volatile|mutable|typename|struct|class)\b/g, ' ')
    .replace(/[*&]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const open = clean.indexOf('<');
  if (open <= 0) return null;
  const end = cppTemplateArgumentsEnd(clean, open);
  if (end <= open) return null;
  const head = clean.slice(0, open).split('::').filter(Boolean).pop() ?? '';
  const args = splitCppTopLevel(clean.slice(open + 1, end));
  if (args.length >= 1 && CPP_SEQ_CONTAINERS.has(head)) return args[0]!;
  if (args.length >= 2 && CPP_MAP_CONTAINERS.has(head)) return `std::pair<${args[0]!}, ${args[1]!}>`;
  return null;
}

const MULTI_DECL_HEAD_RE =
  /^\s*(?:(?:const|volatile|static|mutable|extern|thread_local|register|typename|struct|class)\s+)*([A-Za-z_][\w:]*(?:\s*<[^;=(){}]+>)?)\s+/;
const MULTI_DECL_ITEM_RE = /^[*&\s]*([A-Za-z_]\w*)\s*(?:[=[\]{(]|$)/;

/**
 * Linear-time (non-backtracking) matcher for multi-declarator statements such
 * as `Widget first, *second;`. Avoids per-line RegExp compilation and
 * backtracking on comma-heavy macro/log calls (`LOG_WARN(..., K(a), K(b))`).
 */
function matchMultiDeclarator(line: string, receiverName: string): string | null {
  if (!line.includes(',')) return null;
  // Find the statement slice containing `receiverName` (delimited by `;` or `{`).
  const pos = line.indexOf(receiverName);
  if (pos < 0) return null;
  const stmtStart = Math.max(line.lastIndexOf(';', pos), line.lastIndexOf('{', pos)) + 1;
  const semiEnd = line.indexOf(';', pos);
  const stmt = semiEnd >= 0 ? line.slice(stmtStart, semiEnd) : line.slice(stmtStart);
  if (!stmt.includes(',')) return null;
  // A function/macro call (`LOG_WARN("...", K(x), K(y))`) has `(` before the
  // first comma; variable multi-declarators (`Type a, *b;`) do not.
  const firstComma = stmt.indexOf(',');
  const firstParen = stmt.indexOf('(');
  if (firstParen >= 0 && firstParen < firstComma) return null;

  const head = MULTI_DECL_HEAD_RE.exec(stmt);
  if (!head) return null;
  const rest = stmt.slice(head[0].length);
  if (!rest.includes(',')) return null;
  const items = splitCppTopLevel(rest);
  if (items.length < 2) return null;
  for (let i = 1; i < items.length; i++) {
    const m = MULTI_DECL_ITEM_RE.exec(items[i]!);
    if (m && m[1] === receiverName) return head[1]!;
  }
  return null;
}

interface CppReceiverRegexes {
  receiverPattern: RegExp;
  declaratorRegex: RegExp;
  rangeForRegex: RegExp;
  bareDeclaratorLineRegex: RegExp;
}

const CPP_RECEIVER_REGEX_CACHE = new Map<string, CppReceiverRegexes>();
const CPP_RECEIVER_REGEX_CACHE_CAP = 4_096;

function getCppReceiverRegexes(receiverName: string): CppReceiverRegexes {
  let cached = CPP_RECEIVER_REGEX_CACHE.get(receiverName);
  if (cached) return cached;
  const escaped = receiverName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  cached = {
    receiverPattern: new RegExp(`\\b${escaped}\\b`),
    declaratorRegex: buildDeclaratorRegex(escaped),
    rangeForRegex: new RegExp(
      `\\bfor\\s*\\(\\s*(?:const\\s+)?auto\\s*[&*]*\\s*\\b${escaped}\\b\\s*:\\s*([A-Za-z_]\\w*)`,
    ),
    bareDeclaratorLineRegex: new RegExp(`^\\s*[*&]*\\s*${escaped}\\b\\s*(?=[;=,)\\[{(]|$)`),
  };
  if (CPP_RECEIVER_REGEX_CACHE.size >= CPP_RECEIVER_REGEX_CACHE_CAP) {
    CPP_RECEIVER_REGEX_CACHE.clear();
  }
  CPP_RECEIVER_REGEX_CACHE.set(receiverName, cached);
  return cached;
}

function maybeBlankCppLiterals(
  rawLine: string,
  lineNum: number,
  nonCode: ReturnType<typeof cppNonCodeLines>,
): string {
  if (
    !nonCode.has(lineNum) &&
    !rawLine.includes('"') &&
    !rawLine.includes("'") &&
    !rawLine.includes('//') &&
    !rawLine.includes('/*')
  ) {
    return rawLine;
  }
  return cppLiteralsBlanked(rawLine, lineNum, nonCode);
}

/**
 * Infer the full written raw C++ type of `receiverName` (retaining template
 * arguments such as `UnownedPtr<DB>` or `std::map<K, V>::iterator`), using
 * `CppReceiverDeclarationCache` on large files and raw-string/block-comment
 * masking on ordinary source scans.
 */
function inferCppReceiverRawType(
  receiverName: string,
  ref: UnresolvedRef,
  context: ResolutionContext,
  depth = 0,
): string | null {
  if (depth > 3) return null;
  const indexed = context.getCppReceiverDeclarations?.(ref.filePath, receiverName);
  const lines = indexed ? null : context.getFileLines
    ? context.getFileLines(ref.filePath)
    : context.readFile(ref.filePath)?.split(/\r?\n/);
  if (!indexed && (!lines || lines.length === 0 || (lines.length === 1 && lines[0] === ''))) return null;
  const lineCount = indexed?.lineCount ?? lines!.length;
  if (indexed && lineCount === 1 && indexed.lineText(0) === '') return null;
  const callLineIndex = Math.max(0, Math.min(lineCount - 1, ref.line - 1));

  const candidates = indexed ? null : receiverCandidateDecls(lines!, ref.filePath, receiverName, context);
  const start = indexed
    ? lastDeclarationBefore(indexed.declarations, callLineIndex)
    : lastCandidateAtOrBefore(candidates!, callLineIndex);
  const declLine = start >= 0
    ? (indexed ? indexed.declarations[start]!.line : candidates![start]!.lineIdx)
    : -1;

  let sourceMemo: Map<string, string | null> | null = null;
  let receiverCacheKey = '';
  if (depth === 0 && context.immutableNodes) {
    const sourceKey: object = indexed ?? lines!;
    let bySource = CPP_RECEIVER_RAW_MEMO.get(context);
    if (!bySource) {
      bySource = new WeakMap<object, Map<string, string | null>>();
      CPP_RECEIVER_RAW_MEMO.set(context, bySource);
    }
    sourceMemo = bySource.get(sourceKey) ?? null;
    if (!sourceMemo) {
      sourceMemo = new Map<string, string | null>();
      bySource.set(sourceKey, sourceMemo);
    }
    receiverCacheKey = `${ref.language}\0${ref.fromNodeId}\0${receiverName}\0${declLine}`;
    const hit = sourceMemo.get(receiverCacheKey);
    if (hit !== undefined) return hit;
  }

  let resolved: string | null = null;
  if (indexed) {
    for (let k = start; k >= 0; k--) {
      const declaration = indexed.declarations[k]!;
      const rawLine = indexed.lineText(declaration.line);
      if (!rawLine || !rawLine.trim()) continue;
      const normalized = normalizeCppTypeName(declaration.rawType);
      if (normalized === 'auto') {
        const initType = inferCppAutoInitializerType(rawLine, receiverName, ref, context, depth);
        if (initType) {
          resolved = initType;
          break;
        }
      } else if (normalized) {
        resolved = declaration.rawType.trim();
        break;
      }
    }
  } else {
    for (let k = start; k >= 0; k--) {
      const cand = candidates![k]!;
      if (cand.rangeForContainer !== null) {
        const containerType = inferCppReceiverRawType(cand.rangeForContainer, ref, context, depth + 1);
        const elem = containerType ? unwrapCppContainerElement(containerType) : null;
        if (elem) {
          resolved = elem;
          break;
        }
      }
      if (cand.rawType !== undefined) {
        const normalized = normalizeCppTypeName(cand.rawType);
        if (normalized === 'auto') {
          const initType = inferCppAutoInitializerType(cand.line, receiverName, ref, context, depth);
          if (initType) {
            resolved = initType;
            break;
          }
        } else if (normalized) {
          resolved = cand.rawType.trim();
          break;
        }
      }
    }
  }

  if (resolved === null) {
    const dotExt = ref.filePath.match(/\.(?:c|cc|cpp|cxx)$/i);
    if (dotExt) {
      const stem = ref.filePath.slice(0, ref.filePath.length - dotExt[0].length);
      for (const ext of ['.h', '.hpp', '.hxx']) {
        const headerPath = stem + ext;
        if (!context.fileExists(headerPath)) continue;
        const found = headerReceiverRawType(headerPath, receiverName, context);
        if (found) {
          resolved = found;
          break;
        }
      }
    }
  }

  // Enclosing class (and base-class) data member fallback: catches inherited
  // fields like `ObMPBase::gctx_` or `m_slot` whose declaration lives in a base
  // header rather than the caller's same-stem header.
  if (resolved === null && depth < 3) {
    let memberMemo: LRUCache<string, string | null> | null = null;
    let memberKey = '';
    if (depth === 0) {
      memberMemo = CPP_MEMBER_RECEIVER_MEMO.get(context) ?? null;
      if (!memberMemo) {
        memberMemo = new LRUCache<string, string | null>(8_192);
        CPP_MEMBER_RECEIVER_MEMO.set(context, memberMemo);
      }
      memberKey = `${ref.language}\0${ref.fromNodeId}\0${receiverName}`;
      const memberHit = memberMemo.get(memberKey);
      if (memberHit !== undefined) {
        if (sourceMemo) {
          if (sourceMemo.size >= 4_096) sourceMemo.clear();
          sourceMemo.set(receiverCacheKey, memberHit);
        }
        return memberHit;
      }
    }

    const caller = context.getNodeById?.(ref.fromNodeId);
    if (caller && (caller.kind === 'method' || caller.kind === 'function') && caller.qualifiedName.includes('::')) {
      const callerClass = stripCppTemplateArguments(
        caller.qualifiedName.slice(0, caller.qualifiedName.lastIndexOf('::')),
      );
      if (callerClass) {
        const fieldRaw = lookupCppFieldRawType(callerClass, receiverName, ref, context);
        if (fieldRaw) resolved = fieldRaw;
      }
    }

    // Object-like singleton macro fallback (`#define GCTX (::ns::ObGlobalContext::get_instance())`):
    // only for ALL-CAPS identifiers without macro parameters.
    if (resolved === null && ref.language === 'cpp' && /^[A-Z][A-Z0-9_]{1,}$/.test(receiverName)) {
      const macroType = resolveCppSingletonMacroType(receiverName, ref, context, depth);
      if (macroType) resolved = macroType;
    }

    if (memberMemo) memberMemo.set(memberKey, resolved);
  }

  if (sourceMemo) {
    if (sourceMemo.size >= 4_096) sourceMemo.clear();
    sourceMemo.set(receiverCacheKey, resolved);
  }
  return resolved;
}

/**
 * Resolve an object-like C++ singleton/accessor macro such as
 * `#define GCTX (::oceanbase::share::ObGlobalContext::get_instance())` to the
 * return type of the call it expands to. Never matches function-like macros.
 */
function resolveCppSingletonMacroType(
  macroName: string,
  ref: UnresolvedRef,
  context: ResolutionContext,
  depth: number,
): string | null {
  let memo = CPP_SINGLETON_MACRO_MEMO.get(context);
  if (!memo) {
    memo = new LRUCache<string, string | null>(4_096);
    CPP_SINGLETON_MACRO_MEMO.set(context, memo);
  }
  const cacheKey = `${ref.language}\0${macroName}`;
  const cached = memo.get(cacheKey);
  if (cached !== undefined) return cached;

  const macros = context.getNodesByName(macroName).filter(
    (n) => n.kind === 'macro' && (n.language === 'cpp' || n.language === 'c') && !!n.signature,
  );
  if (macros.length === 0) {
    memo.set(cacheKey, null);
    return null;
  }
  const escaped = macroName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const defRe = new RegExp(`#\\s*define\\s+${escaped}[ \\t]+(.+)$`);
  const resolvedTypes = new Set<string>();
  let allCallerIndependent = true;
  for (const m of macros) {
    const sig = m.signature!.replace(/\\\r?\n/g, ' ').trim();
    const dm = defRe.exec(sig);
    if (!dm || !dm[1]) continue;
    let body = dm[1].trim();
    // Peel balanced outer parens: `(::ns::Cls::get_instance())` -> `::ns::Cls::get_instance()`
    while (body.startsWith('(') && body.endsWith(')')) {
      let bal = 0;
      let wrapsWhole = true;
      for (let i = 0; i < body.length - 1; i++) {
        if (body[i] === '(') bal++;
        else if (body[i] === ')') bal--;
        if (bal === 0) { wrapsWhole = false; break; }
      }
      if (!wrapsWhole) break;
      body = body.slice(1, -1).trim();
    }
    if (body.startsWith('*')) body = body.slice(1).trim();
    const call = /^(?:::)?([A-Za-z_][\w:]*(?:\.[A-Za-z_]\w*)*)\s*\(\s*\)$/.exec(body);
    if (!call || !call[1]) continue;
    if (!call[1].includes('::')) allCallerIndependent = false;
    const ret = resolveCppCallResultType(call[1], ref, context, depth + 1);
    if (ret) resolvedTypes.add(ret);
  }
  const result = resolvedTypes.size === 1 ? [...resolvedTypes][0]! : null;
  if (allCallerIndependent) memo.set(cacheKey, result);
  return result;
}

/** Resolve a written C++ raw type (aliases + holder/iterator unwrapping) to a class name. */
function resolveCppTypeFromRaw(
  rawType: string,
  ref: UnresolvedRef,
  context: ResolutionContext,
): string | null {
  if (ref.language === 'cpp') {
    let memo = CPP_RESOLVED_TYPE_MEMO.get(context);
    if (!memo) {
      memo = new LRUCache<string, string | null>(8_192);
      CPP_RESOLVED_TYPE_MEMO.set(context, memo);
    }
    const localAliasLine = cppCallerLastLocalAliasLine(ref, context);
    const cacheKey = `${ref.filePath}\0${ref.fromNodeId}\0${localAliasLine}\0${rawType}`;
    const hit = memo.get(cacheKey);
    if (hit !== undefined) return hit;

    const unwrapped = unwrapCppHolderType(rawType);
    const aliased = resolveCppAliasedType(unwrapped, ref, context);
    let result: string | null;
    if (aliased === null) {
      result = null;
    } else if (aliased) {
      result = cppAliasedClass(aliased, context, ref) ?? cppAliasedTypeName(aliased);
    } else {
      result = normalizeCppTypeName(unwrapped);
    }
    memo.set(cacheKey, result);
    return result;
  }
  return normalizeCppTypeName(rawType);
}

// Large sources use compact declaration evidence. Small sources and external
// contexts retain the same backward scan and forward header fallback.
function inferCppReceiverType(
  receiverName: string,
  ref: UnresolvedRef,
  context: ResolutionContext,
  depth = 0,
): string | null {
  const rawType = inferCppReceiverRawType(receiverName, ref, context, depth);
  return rawType ? resolveCppTypeFromRaw(rawType, ref, context) : null;
}

/**
 * Look up the raw declared type of field `fieldName` on C++ class `ownerType`
 * or one of its supertypes (up to depth 4). Supports inherited member chains
 * such as `options.statistics->getTickerCount()` (#2628).
 */
export function lookupCppFieldRawType(
  ownerType: string,
  fieldName: string,
  ref: UnresolvedRef,
  context: ResolutionContext,
  depth = 0,
  seen: Set<string> = new Set(),
): string | null {
  if (depth === 0) {
    let memo = CPP_FIELD_TYPE_MEMO.get(context);
    if (!memo) {
      memo = new LRUCache<string, string | null>(32_768);
      CPP_FIELD_TYPE_MEMO.set(context, memo);
    }
    const key = `${ref.language}\0${ownerType}\0${fieldName}`;
    const hit = memo.get(key);
    if (hit !== undefined) return hit;
    const found = lookupCppFieldRawTypeUncached(ownerType, fieldName, ref, context, 0, seen);
    memo.set(key, found);
    return found;
  }
  return lookupCppFieldRawTypeUncached(ownerType, fieldName, ref, context, depth, seen);
}

function lookupCppFieldRawTypeUncached(
  ownerType: string,
  fieldName: string,
  ref: UnresolvedRef,
  context: ResolutionContext,
  depth: number,
  seen: Set<string>,
): string | null {
  if (depth > 4 || seen.has(ownerType)) return null;
  seen.add(ownerType);
  const want = `${ownerType}::${fieldName}`;
  const candidates = context.getNodesByName(fieldName).filter(
    (n) =>
      (n.kind === 'field' || n.kind === 'property') &&
      (n.language === 'cpp' || n.language === 'c') &&
      (n.qualifiedName === want ||
        n.qualifiedName.endsWith(`::${want}`) ||
        want.endsWith(`::${n.qualifiedName}`)),
  );
  for (const field of candidates) {
    if (field.signature) {
      const idx = field.signature.lastIndexOf(fieldName);
      if (idx > 0) {
        const raw = field.signature.slice(0, idx).trim();
        if (raw && normalizeCppTypeName(raw)) return raw;
      }
    }
    const lines = context.getFileLines?.(field.filePath) ?? context.readFile(field.filePath)?.split(/\r?\n/);
    const line = lines?.[field.startLine - 1];
    if (line) {
      const escaped = fieldName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const m = line.match(buildDeclaratorRegex(escaped))?.[1] ?? matchMultiDeclarator(line, fieldName);
      if (m && normalizeCppTypeName(m)) return m.trim();
    }
  }
  if (context.getSupertypes) {
    let bases = context.getSupertypes(ownerType, ref.language);
    if (bases.length === 0 && ownerType.includes('::')) {
      bases = context.getSupertypes(cppLastSegment(ownerType), ref.language);
    }
    for (const base of bases) {
      const via = lookupCppFieldRawTypeUncached(base, fieldName, ref, context, depth + 1, seen);
      if (via) return via;
    }
  }
  return null;
}

/**
 * Follow a dotted C++ receiver chain (`options.statistics`, `it.second`,
 * `gctx_.sql_engine_`, `m_slot.m_program`) to the raw type of its final segment (#2601, #2628).
 */
function resolveCppMemberChainRawType(
  chain: string,
  ref: UnresolvedRef,
  context: ResolutionContext,
): string | null {
  const parts = chain.split('.').filter(Boolean);
  if (parts.length < 2) return null;
  let currentRaw = parts[0]!.endsWith('()')
    ? resolveCppCallResultType(parts[0]!.slice(0, -2), ref, context, 1)
    : inferCppReceiverRawType(parts[0]!, ref, context);
  if (!currentRaw) return null;

  for (let i = 1; i < parts.length; i++) {
    const step = parts[i]!;
    const unwrapped = unwrapCppHolderType(currentRaw);
    if (step === 'first' || step === 'second') {
      const head = stripCppTemplateArguments(unwrapped).split('::').filter(Boolean).pop() ?? '';
      if (head === 'pair') {
        const args = extractCppTemplateArgs(unwrapped);
        if (args && args.length >= 2) {
          currentRaw = step === 'first' ? args[0]! : args[1]!;
          continue;
        }
      }
    }
    const owner = resolveCppTypeFromRaw(unwrapped, ref, context);
    if (!owner) return null;
    if (step.endsWith('()')) {
      const ret = lookupCppMethodReturnType(owner, step.slice(0, -2), ref, context);
      if (!ret) return null;
      currentRaw = ret;
      continue;
    }
    let nextRaw = lookupCppFieldRawType(owner, step, ref, context);
    if (!nextRaw) {
      const arrowTarget = resolveCppOperatorArrowRawType(currentRaw, ref, context, 0);
      const arrowOwner = arrowTarget ? resolveCppTypeFromRaw(arrowTarget, ref, context) : null;
      if (arrowOwner) nextRaw = lookupCppFieldRawType(arrowOwner, step, ref, context);
    }
    if (!nextRaw) return null;
    currentRaw = nextRaw;
  }
  return currentRaw;
}

/**
 * Follow a project C++ class's `operator->` (or `operator*`) to its target raw
 * type, binding the class's template parameters to the written arguments of
 * `rawType` (`UnownedPtr<DB>`'s `T* operator->()` -> `DB*`, `FileSystemPtr`'s
 * `std::shared_ptr<FileSystem> operator->()` -> `FileSystem`) (#2735).
 */
function resolveCppOperatorArrowRawType(
  rawType: string,
  ref: UnresolvedRef,
  context: ResolutionContext,
  hops = 0,
  knownOwner?: string,
): string | null {
  if (hops > 2) return null;
  const unwrapped = unwrapCppHolderType(rawType);
  const owner = knownOwner ?? resolveCppTypeFromRaw(unwrapped, ref, context);
  if (!owner) return null;

  const arrowOps = context.getMethodMatches
    ? context.getMethodMatches(owner, 'operator->', 'cpp')
    : context.getNodesByName('operator->').filter(
        (n) => n.kind === 'method' && n.language === 'cpp' &&
          (n.qualifiedName === `${owner}::operator->` || n.qualifiedName.endsWith(`::${owner}::operator->`)),
      );
  const ops = arrowOps.length > 0
    ? arrowOps
    : (context.getMethodMatches
      ? context.getMethodMatches(owner, 'operator*', 'cpp')
      : context.getNodesByName('operator*').filter(
          (n) => n.kind === 'method' && n.language === 'cpp' &&
            (n.qualifiedName === `${owner}::operator*` || n.qualifiedName.endsWith(`::${owner}::operator*`)),
        ));
  if (ops.length === 0) return null;

  const op = ops[0]!;
  // Read full return type from source head so template parameters (`T*`) and
  // wrappers (`std::shared_ptr<FileSystem>`) are preserved even when returnType
  // stripped template arguments.
  let retRaw: string | null = null;
  const lines = context.getFileLines?.(op.filePath) ?? context.readFile(op.filePath)?.split(/\r?\n/);
  const head = lines?.slice(Math.max(0, op.startLine - 1), op.startLine + 2).join(' ') ?? '';
  const opMatch = head.match(/([A-Za-z_][\w:]*(?:\s*<[^;{}]+>)?(?:\s*[*&]+)?)\s*(?:[A-Za-z_]\w*::)*operator\s*(?:->|\*)\s*\(/);
  if (opMatch && opMatch[1]) {
    retRaw = opMatch[1].trim();
  } else if (op.returnType) {
    retRaw = op.returnType;
  }
  if (!retRaw) return null;

  // Bind the class's template parameters (`UnownedPtr<DB>` -> `T` => `DB`).
  const clsNode = context.getNodesByName(owner).find(
    (n) => n.language === 'cpp' && (n.kind === 'class' || n.kind === 'struct') && n.typeParameters && n.typeParameters.length > 0,
  );
  const writtenArgs = extractCppTemplateArgs(unwrapped);
  if (clsNode?.typeParameters && writtenArgs && writtenArgs.length > 0) {
    let bound = retRaw;
    for (let i = 0; i < clsNode.typeParameters.length; i++) {
      const param = clsNode.typeParameters[i];
      const arg = writtenArgs[i]?.trim();
      if (param && arg) {
        bound = bound.replace(new RegExp(`(?<![\\w$])${param.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w$])`, 'g'), arg);
      }
    }
    retRaw = bound;
  }

  const nextUnwrapped = unwrapCppHolderType(retRaw);
  const nextOwner = resolveCppTypeFromRaw(nextUnwrapped, ref, context);
  if (!nextOwner || nextOwner === owner) return null;
  // If `operator->` returns a non-pointer class (another smart pointer), chain `->`.
  if (arrowOps.length > 0 && !retRaw.includes('*') && nextUnwrapped === retRaw) {
    const deeper = resolveCppOperatorArrowRawType(retRaw, ref, context, hops + 1);
    if (deeper) return deeper;
  }
  return nextUnwrapped;
}

/**
 * Last `::`-separated segment of a (possibly namespace-qualified) C++ name.
 */
function cppLastSegment(name: string): string {
  const parts = name.split('::').filter(Boolean);
  return parts[parts.length - 1] ?? name;
}

/**
 * Look up the recorded `returnType` of method `methodName` on `ownerType` or
 * one of its supertypes (up to depth 4). Supports implicit-`this` calls like
 * `zorro_space().install_read_handler(...)` and inherited getters (`machine().scheduler()`).
 */
function lookupCppMethodReturnType(
  ownerType: string,
  methodName: string,
  ref: UnresolvedRef,
  context: ResolutionContext,
  depth = 0,
  seen: Set<string> = new Set(),
): string | null {
  if (depth === 0 && context.immutableNodes) {
    let memo = CPP_METHOD_RET_MEMO.get(context);
    if (!memo) {
      memo = new LRUCache<string, string | null>(32_768);
      CPP_METHOD_RET_MEMO.set(context, memo);
    }
    const key = `${ref.language}\0${ownerType}\0${methodName}`;
    const hit = memo.get(key);
    if (hit !== undefined) return hit;
    const found = lookupCppMethodReturnTypeUncached(ownerType, methodName, ref, context, 0, seen);
    memo.set(key, found);
    return found;
  }
  return lookupCppMethodReturnTypeUncached(ownerType, methodName, ref, context, depth, seen);
}

function lookupCppMethodReturnTypeUncached(
  ownerType: string,
  methodName: string,
  ref: UnresolvedRef,
  context: ResolutionContext,
  depth: number,
  seen: Set<string>,
): string | null {
  if (depth > 4 || seen.has(ownerType)) return null;
  seen.add(ownerType);
  const want = `${ownerType}::${methodName}`;
  const candidates = context.getNodesByName(methodName).filter(
    (n) => n.kind === 'method' && n.language === ref.language && !!n.returnType,
  );
  const direct = candidates.find(
    (n) =>
      n.qualifiedName === want ||
      n.qualifiedName.endsWith(`::${want}`) ||
      want.endsWith(`::${n.qualifiedName}`),
  );
  if (direct?.returnType) return direct.returnType;
  if (context.getSupertypes) {
    let bases = context.getSupertypes(ownerType, ref.language);
    if (bases.length === 0 && ownerType.includes('::')) {
      bases = context.getSupertypes(cppLastSegment(ownerType), ref.language);
    }
    for (const base of bases) {
      const inherited = lookupCppMethodReturnTypeUncached(base, methodName, ref, context, depth + 1, seen);
      if (inherited) return inherited;
    }
  }
  return null;
}

/**
 * Return type captured at extraction for `Class::method` (or a free function),
 * read off the indexed node's `returnType` — used by the C++ (#645) and PHP
 * (#608) chained-call resolvers. Language-filtered. Null when not indexed or no
 * return type was recorded (a `void`/primitive return).
 */
function lookupCalleeReturnType(
  callee: string,
  ref: UnresolvedRef,
  context: ResolutionContext,
): string | null {
  let method = callee;
  let cls: string | null = null;
  if (callee.includes('::')) {
    const parts = callee.split('::').filter(Boolean);
    method = parts[parts.length - 1] ?? callee;
    cls = parts.slice(0, -1).join('::');
  }
  if (cls) {
    const methodRet = lookupCppMethodReturnType(cls, method, ref, context);
    if (methodRet) return methodRet;
    const candidates = context.getNodesByName(method).filter(
      (n) =>
        (n.kind === 'method' || n.kind === 'function') &&
        n.language === ref.language &&
        !!n.returnType,
    );
    const want = `${cls}::${method}`;
    const m = candidates.find(
      (n) =>
        n.qualifiedName === want ||
        n.qualifiedName.endsWith(`::${want}`) ||
        want.endsWith(`::${n.qualifiedName}`),
    );
    return m?.returnType ?? null;
  }
  // Bare call inside a C++ member function (`zorro_space()`, `space()`, `machine()`):
  // check the caller's own class and its base classes before falling back to free functions.
  if (ref.language === 'cpp') {
    const caller = context.getNodeById?.(ref.fromNodeId);
    if (caller && (caller.kind === 'method' || caller.kind === 'function') && caller.qualifiedName.includes('::')) {
      const callerClass = stripCppTemplateArguments(
        caller.qualifiedName.slice(0, caller.qualifiedName.lastIndexOf('::')),
      );
      if (callerClass) {
        const ownRet = lookupCppMethodReturnType(callerClass, method, ref, context);
        if (ownRet) return ownRet;
      }
    }
  }
  const candidates = context.getNodesByName(method).filter(
    (n) => n.kind === 'function' && n.language === ref.language && !!n.returnType,
  );
  return candidates[0]?.returnType ?? null;
}

/** Does the graph contain a class/struct named `name`'s last segment? */
function cppClassExists(name: string, ref: UnresolvedRef, context: ResolutionContext): boolean {
  const last = cppLastSegment(name);
  return context
    .getNodesByName(last)
    .some((n) => (n.kind === 'class' || n.kind === 'struct') && n.language === ref.language);
}

/**
 * Infer the class produced by a C++ call/construction expression, using return
 * types captured at extraction (#645). Handles, in order:
 *   - `make_unique<T>()` / `make_shared<T>()`        → T
 *   - member call `recv.method()` / `a.b.method()` / `a().method()` → recv's type, then method's return
 *   - `Class::method()` / implicit-`this` `method()` / free `func()` → recorded return type
 *   - direct construction `Type()` / `ns::Type()`    → Type
 */
function resolveCppCallResultType(
  inner: string,
  ref: UnresolvedRef,
  context: ResolutionContext,
  depth = 0,
): string | null {
  if (depth > 3) return null; // guard against pathological mutual recursion
  const expr = inner.trim();

  const make = expr.match(/(?:^|::)(?:make_unique|make_shared)\s*<\s*([A-Za-z_]\w*)/);
  if (make) return make[1] ?? null;

  // Member call `recv.method` (including `a.b.method()` and `a().method()`).
  const dotIdx = expr.lastIndexOf('.');
  if (dotIdx > 0) {
    const recv = expr.slice(0, dotIdx);
    const method = expr.slice(dotIdx + 1);
    let recvType: string | null = null;
    if (recv.endsWith('()')) {
      recvType = resolveCppCallResultType(recv.slice(0, -2), ref, context, depth + 1);
    } else if (!recv.includes('(') && !recv.includes('::')) {
      if (recv.includes('.')) {
        const chainRaw = resolveCppMemberChainRawType(recv, ref, context);
        recvType = chainRaw ? resolveCppTypeFromRaw(chainRaw, ref, context) : null;
      } else {
        recvType = inferCppReceiverType(recv, ref, context, depth + 1);
      }
    }
    if (!recvType) return null;
    return lookupCalleeReturnType(`${recvType}::${method}`, ref, context);
  }

  const ret = lookupCalleeReturnType(expr, ref, context);
  if (ret) return ret;

  // Direct construction — the callee itself names a class/struct.
  if (cppClassExists(expr, ref, context)) return cppLastSegment(expr);

  return null;
}

/** Exported helpers used by `cpp-template-instantiations.ts`. */
export function cppArgumentRawType(
  arg: string,
  ref: UnresolvedRef,
  context: ResolutionContext,
): string | null {
  const trimmed = arg.trim().replace(/^[*&]+/, '').trim();
  if (!trimmed) return null;
  if (/^[A-Za-z_]\w*$/.test(trimmed)) {
    return inferCppReceiverRawType(trimmed, ref, context);
  }
  if (/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+$/.test(trimmed)) {
    return resolveCppMemberChainRawType(trimmed, ref, context);
  }
  return null;
}

export function cppMethodOf(
  cls: Node,
  name: string,
  ref: UnresolvedRef,
  context: ResolutionContext,
  depth = 0,
  seen: Set<string> = new Set(),
): Node | null {
  if (depth > 4 || seen.has(cls.qualifiedName)) return null;
  seen.add(cls.qualifiedName);
  const owner = cls.qualifiedName;
  const want = `${owner}::${name}`;
  const matches = context.getNodesByName(name).filter(
    (n) =>
      (n.kind === 'method' || n.kind === 'function') &&
      (n.language === 'cpp' || n.language === 'c') &&
      (n.qualifiedName === want ||
        n.qualifiedName.endsWith(`::${want}`) ||
        want.endsWith(`::${n.qualifiedName}`)),
  );
  if (matches.length > 0) {
    // Prefer concrete definition over header prototype.
    return matches.find((n) => n.isDeclaration !== true) ?? matches[0]!;
  }
  if (context.getSupertypes) {
    let bases = context.getSupertypes(owner, ref.language);
    if (bases.length === 0 && owner.includes('::')) {
      bases = context.getSupertypes(cls.name, ref.language);
    }
    for (const base of bases) {
      const baseNodes = context.getNodesByQualifiedName(base).filter(
        (n) => (n.kind === 'class' || n.kind === 'struct') && (n.language === 'cpp' || n.language === 'c'),
      );
      for (const bn of baseNodes) {
        const hit = cppMethodOf(bn, name, ref, context, depth + 1, seen);
        if (hit) return hit;
      }
    }
  }
  return null;
}

/**
 * Recover the type of an `auto`-declared local from its initializer on the
 * declaration line — `auto x = Foo::instance();`, `auto w = make_unique<W>();`,
 * `auto p = new W();`, `auto w = Widget();` (#645).
 */
function inferCppAutoInitializerType(
  line: string,
  receiverName: string,
  ref: UnresolvedRef,
  context: ResolutionContext,
  depth: number,
): string | null {
  const escaped = receiverName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = line.match(new RegExp(`\\b${escaped}\\b\\s*=\\s*([^;]+)`));
  if (!m || !m[1]) return null;
  const init = m[1].trim();

  const neu = init.match(/^new\s+([A-Za-z_][\w:]*)/);
  if (neu && neu[1]) return cppLastSegment(neu[1]);

  // A call or construction: `Foo(...)`, `A::b(...)`, `make_unique<T>(...)`.
  const call = init.match(/^([A-Za-z_][\w:]*(?:\s*<[^>;]*>)?)\s*\(/);
  if (call && call[1]) return resolveCppCallResultType(call[1].replace(/\s+/g, ''), ref, context, depth + 1);

  return null;
}

/**
 * Resolve a C++ chained call whose receiver is itself a call — encoded by the
 * extractor as `<innerCallee>().<method>` (#645). The receiver's type is what
 * the inner call returns; the outer method is then resolved and VALIDATED on it
 * (resolveMethodOnType requires `cls::method` to exist), so a wrong inference
 * produces no edge rather than a wrong one.
 */
export function matchCppCallChain(
  ref: UnresolvedRef,
  context: ResolutionContext,
): ResolvedRef | null {
  const m = ref.referenceName.match(/^(.+)\(\)\.(\w+)$/);
  if (!m || !m[1] || !m[2]) return null;
  const cls = resolveCppCallResultType(m[1], ref, context);
  if (!cls) return null;
  return resolveMethodOnType(cls, m[2], ref, context, 0.85, 'instance-method');
}

/**
 * Resolve a `::`-scoped factory chain whose receiver is a scoped/static call —
 * PHP `Cls::for($x)->method()` (#608, the per-credential Laravel client idiom) or
 * Rust `Foo::new().bar()` (an associated-function call) — both encoded by the
 * extractor as `Cls::factory().method`. The receiver's type is what `Cls::factory`
 * returns: a `self` marker (PHP `: self`/`: static`, Rust `-> Self`) resolves to
 * the factory's own type, a concrete return type to that type. The outer method is
 * then resolved and VALIDATED on it (resolveMethodOnType requires the method to
 * exist on the type or a supertype it conforms to), so a wrong inference yields no
 * edge rather than a wrong one. Shared by the `::`-receiver languages (PHP, Rust).
 */
export function matchScopedCallChain(
  ref: UnresolvedRef,
  context: ResolutionContext,
): ResolvedRef | null {
  const m = ref.referenceName.match(/^(.+)\(\)\.(\w+)$/);
  if (!m || !m[1] || !m[2]) return null;
  const inner = m[1];
  const method = m[2];
  if (!inner.includes('::')) return null; // only static-factory (`Cls::method`) chains
  const factoryClass = inner.slice(0, inner.lastIndexOf('::'));
  const ret = lookupCalleeReturnType(inner, ref, context);
  if (!ret) return null;
  // `self` (the extractor's marker for self/static/$this) → the factory's class.
  const resolvedClass = ret === 'self' ? factoryClass : ret;
  return resolveMethodOnType(resolvedClass, method, ref, context, 0.85, 'instance-method');
}

/**
 * Languages where an unprefixed capitalized call `Foo(args)` constructs the
 * class (so a `Foo(args).method()` receiver's type is `Foo`). Java/C# need `new`,
 * so a bare `Foo()` there is a method call, not construction — excluded. Scala's
 * `Foo(args)` is a case-class / companion `apply`, which conventionally returns
 * `Foo` — and resolveMethodOnType validates, so a non-conventional `apply` that
 * returns another type simply yields no edge rather than a wrong one.
 */
const CONSTRUCTS_VIA_BARE_CALL = new Set(['kotlin', 'swift', 'scala', 'dart']);

/**
 * Resolve a dotted chained call whose receiver is a static factory / fluent call —
 * `Foo.getInstance().bar()`, encoded by the extractor as `Foo.getInstance().bar`
 * (#645/#608 mechanism). The receiver's type is what `Foo.getInstance` returns
 * (its declared return type); the outer method is then resolved and VALIDATED on
 * it (resolveMethodOnType requires `Type::method` to exist), so a wrong inference
 * yields no edge rather than a wrong one (e.g. a same-named `bar()` on an
 * unrelated class is never matched). Shared by the dot-notation languages
 * (Java, Kotlin, C#, Swift) — same receiver shape, same `Class::method` qualified names.
 */
export function matchDottedCallChain(
  ref: UnresolvedRef,
  context: ResolutionContext,
): ResolvedRef | null {
  const m = ref.referenceName.match(/^(.+)\(\)\.(\w+)$/);
  if (!m || !m[1] || !m[2]) return null;
  const inner = m[1]; // `Foo.getInstance`
  const method = m[2]; // `bar`
  const lastDot = inner.lastIndexOf('.');

  if (lastDot <= 0) {
    // Go: bare package-level factory FUNCTION `New().method()` — the receiver's
    // type is what `New` returns; resolve the method on that.
    if (ref.language === 'go') {
      const ret = lookupCalleeReturnType(inner, ref, context);
      if (ret) {
        return resolveMethodOnType(ret, method, ref, context, 0.85, 'instance-method', importedFqnOf(ret, ref, context));
      }
      // `inner` isn't a function with a captured return type — typically a
      // package-level VARIABLE holding a function value (e.g. gin's `engine()`),
      // whose type we can't recover. Fall back to bare-name resolution of the
      // method so we don't DROP an edge the un-re-encoded bare path would have
      // found. (When `inner` IS a real factory function but the method doesn't
      // exist on its return type, `ret` is truthy and we returned no edge above —
      // the absent-method safety guarantee is preserved.)
      //
      // CRITICAL: resolve the TARGET via a synthetic bare-name ref, but return the
      // match tied to the ORIGINAL `ref` (referenceName `inner().method`). The
      // batched resolver (resolveAndPersistBatched) reads unresolved rows from
      // offset 0 every pass and relies on deleteSpecificResolvedReferences —
      // keyed on referenceName — to clear each resolved row so the batch empties.
      // If we propagated the synthetic ref's bare `method` as `.original`, the
      // delete would never match the stored `inner().method` row, the batch would
      // never drain, and the loop would re-resolve + re-insert forever (a runaway
      // that grew gin's graph to 5M edges / 1.4 GB before this fix).
      const bareRef = { ...ref, referenceName: method };
      const bareMatch = matchByExactName(bareRef, context) ?? matchFuzzy(bareRef, context);
      return bareMatch ? { ...bareMatch, original: ref } : null;
    }
    // Constructor receiver `Foo(args).method()` (encoded `Foo().method`): a bare,
    // capitalized inner is a class construction, so the receiver's type is the
    // class itself — resolve the method on it. Only in languages where an
    // unprefixed capitalized call constructs the class (Kotlin, Swift); in Java/C#
    // a bare `Foo()` is a method call (constructors need `new`), so we must not
    // assume construction. A lowercase bare inner is a top-level `factory().method()`
    // whose type we can't recover — bail.
    if (!CONSTRUCTS_VIA_BARE_CALL.has(ref.language) || !/^[A-Z]/.test(inner)) return null;
    return resolveMethodOnType(inner, method, ref, context, 0.85, 'instance-method', importedFqnOf(inner, ref, context));
  }

  // Factory/fluent receiver `Receiver.factory(args).method()`: the receiver's
  // type is what `Receiver.factory` returns (its declared return type).
  const factoryClass = inner.slice(0, lastDot).split('.').pop(); // simple class name
  const factoryMethod = inner.slice(lastDot + 1);
  if (!factoryClass || !factoryMethod) return null;
  const ret = lookupCalleeReturnType(`${factoryClass}::${factoryMethod}`, ref, context);
  if (!ret) return null;
  return resolveMethodOnType(ret, method, ref, context, 0.85, 'instance-method', importedFqnOf(ret, ref, context));
}

/**
 * When several classes share a simple type name, the caller file's import of
 * that type is the only signal that names WHICH one (#314). Returns the imported
 * FQN for `typeName` in the ref's file, or undefined.
 */
function importedFqnOf(
  typeName: string,
  ref: UnresolvedRef,
  context: ResolutionContext,
): string | undefined {
  const imports = context.getImportMappings(ref.filePath, ref.language);
  return imports.find((i) => i.localName === typeName)?.source;
}

/**
 * Java/Kotlin: infer a receiver's declared type by walking field declarations
 * in the class enclosing the call site. The field's `signature` is already in
 * the form "<TypeName> <fieldName>" (set by tree-sitter.ts extractField), so we
 * pull the type from there. Handles Spring `@Resource UserBO userbo;` /
 * `@Autowired private UserService userService;` where the receiver field name
 * doesn't match the class name by Java naming convention.
 *
 * Returns the bare type name (generics stripped, dotted package stripped) or
 * null when no matching field is in the enclosing class.
 */
function inferJavaFieldReceiverType(
  receiverName: string,
  ref: UnresolvedRef,
  context: ResolutionContext,
): string | null {
  const inFile = context.getNodesInFile(ref.filePath);
  if (inFile.length === 0) return null;

  // Find the class enclosing the call line (tightest match by latest start).
  let enclosing: Node | null = null;
  for (const n of inFile) {
    if (n.kind !== 'class' && n.kind !== 'interface') continue;
    if (n.language !== ref.language) continue;
    const end = n.endLine ?? n.startLine;
    if (n.startLine <= ref.line && end >= ref.line) {
      if (!enclosing || n.startLine >= enclosing.startLine) enclosing = n;
    }
  }
  if (!enclosing) return null;

  const enclosingEnd = enclosing.endLine ?? enclosing.startLine;
  const field = inFile.find(
    (n) =>
      n.kind === 'field' &&
      n.name === receiverName &&
      n.language === ref.language &&
      n.startLine >= enclosing.startLine &&
      (n.endLine ?? n.startLine) <= enclosingEnd,
  );
  if (!field || !field.signature) return null;

  // Signature shape: "<TypeName> <fieldName>" (extractField). Pull the type,
  // strip generics + dotted package, drop array/varargs markers.
  const beforeName = field.signature.slice(
    0,
    field.signature.lastIndexOf(field.name),
  );
  const typeRaw = beforeName.trim();
  if (!typeRaw) return null;

  const typeNoGenerics = typeRaw.replace(/<[^>]*>/g, '').trim();
  const typeNoArray = typeNoGenerics.replace(/\[\s*\]/g, '').replace(/\.\.\.$/, '').trim();
  const parts = typeNoArray.split(/[.\s]+/).filter(Boolean);
  const lastPart = parts[parts.length - 1];
  if (!lastPart) return null;
  if (!/^[A-Z]/.test(lastPart)) return null; // primitives / lowercase → skip
  return lastPart;
}

/**
 * Try to resolve by method name on a class/object
 */
export function matchMethodCall(
  ref: UnresolvedRef,
  context: ResolutionContext
): ResolvedRef | null {
  if (ref.referenceKind === 'instantiates') return null;

  // Parse method call patterns like "obj.method" or "Class::method". The method
  // part allows trailing `:` keywords so Objective-C selectors resolve
  // (`SDImageCache.storeImage:`, `obj.setX:y:`); colons never appear in other
  // languages' method refs, so this is a no-op for them.
  // The receiver allows dots (`builder.Services.AddCoreServices`) so a CHAINED
  // call resolves by its last segment — Strategy 3 below name-matches the method
  // (with its existing single-candidate / receiver-overlap guards). Without this
  // a multi-dot extension-method call (C# DI `builder.Services.AddCoreServices()`,
  // `Guard.Against.X()`) matched no pattern and never resolved.
  const dotMatch = ref.referenceName.match(/^([\w.]+)\.(\w+:?(?:\w+:)*)$/);
  const colonMatch = ref.referenceName.match(/^(\w+)::(\w+)$/);

  const match = dotMatch || colonMatch;
  if (!match) {
    return null;
  }

  const [, objectOrClass, methodName] = match;

  // In C/C++/ObjC, every method call resolves to a node whose exact name is
  // `methodName`. When no node in the index has that name (e.g. external STL or
  // generated protobuf methods), skip receiver typing and all class strategies.
  if (
    (ref.language === 'cpp' || ref.language === 'c' || ref.language === 'objc') &&
    context.isAbsentName?.(methodName!)
  ) {
    return null;
  }

  if (ref.language === 'cpp' && colonMatch) {
    const aliased = resolveCppAliasedType(objectOrClass!, ref, context);
    if (aliased === null) return null;
    if (aliased) {
      const resolvedOwner = cppAliasedClass(aliased, context, ref) ?? cppAliasedTypeName(aliased);
      return resolveMethodOnType(resolvedOwner, methodName!, ref, context, 0.85, 'qualified-name');
    }
    if (!context.getNodesByName(objectOrClass!).some(n => n.kind === 'type_alias')) {
      // An explicit C++ owner is not a variable-name similarity hint. If the
      // member is missing, keep it unresolved rather than selecting Other::name.
      // Inheritance remains supported; existing alias heuristics stay unchanged.
      return resolveMethodOnType(objectOrClass!, methodName!, ref, context, 0.85, 'qualified-name');
    }
    // A qualified call through a class template specialization (`formatter<int>::format`)
    // never falls through to another class's method (#2725).
    if (
      cppQualifierArguments(ref, context) !== null &&
      context.getNodesByName(objectOrClass!).some((n) => n.language === 'cpp' && (n.kind === 'class' || n.kind === 'struct'))
    ) {
      return null;
    }
  }

  if (ref.language === 'cpp' && dotMatch) {
    const rawInferredType = objectOrClass!.includes('.')
      ? resolveCppMemberChainRawType(objectOrClass!, ref, context)
      : inferCppReceiverRawType(objectOrClass!, ref, context);
    const inferredType = rawInferredType ? resolveCppTypeFromRaw(rawInferredType, ref, context) : null;
    if (inferredType) {
      const typedMatch = resolveMethodOnType(
        inferredType,
        methodName!,
        ref,
        context,
        0.9,
        'instance-method',
      );
      if (typedMatch) {
        return typedMatch;
      }
      // Project smart pointers / iterators implementing `operator->` / `operator*` (#2735).
      if (rawInferredType) {
        const arrowRaw = resolveCppOperatorArrowRawType(rawInferredType, ref, context, 0, inferredType);
        const arrowType = arrowRaw ? resolveCppTypeFromRaw(arrowRaw, ref, context) : null;
        if (arrowType) {
          const arrowMatch = resolveMethodOnType(
            arrowType,
            methodName!,
            ref,
            context,
            0.9,
            'instance-method',
          );
          if (arrowMatch) return arrowMatch;
        }
      }
      // A source-spelled PARAMETER is strong receiver evidence. If its
      // indexed class has no such method, don't fall back to another class's
      // same-name member. For value/reference parameters require a literal dot
      // access: operator-> proxies must keep the existing conservative fallback.
      const source = context.getNodesInFile(ref.filePath).find(n => n.id === ref.fromNodeId);
      const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (source?.signature && cppClassExists(inferredType, ref, context)) {
        const type = escape(inferredType), receiver = escape(objectOrClass!);
        const pointer = new RegExp(`\\b${type}\\s*\\*\\s*(?:const\\s+)?${receiver}\\b`).test(source.signature);
        const line = context.getFileLines?.(ref.filePath)?.[ref.line - 1];
        const dot = line !== undefined && new RegExp(`^${receiver}\\s*\\.`).test(line.slice(ref.column));
        const valueOrReference = dot && new RegExp(`\\b${type}\\s*(?:&\\s*)?(?:const\\s+)?${receiver}\\b`).test(source.signature);
        if (pointer || valueOrReference) return null;
        // The helper is bounded and source-only; run it only on failed typed
        // lookups. Inherited/template/indirect types keep the old path: a
        // depth-capped typed lookup is not evidence that their method is absent.
        const types = context.getNodesByName(inferredType);
        if (!types.some(n => n.kind === 'type_alias' || n.kind === 'macro' || n.typeParameters?.length) &&
            context.hasCppInheritance?.(inferredType) === false) {
          const lines = context.getFileLines?.(ref.filePath);
          if (lines && hasSimpleCppLocalReceiver(objectOrClass!, inferredType, ref, source, lines)) return null;
        }
      }
    }
    // A multi-segment C++ member chain (`a.b->m()`) is resolved ONLY when its
    // field chain actually typed the receiver; never fall through to Strategy 3
    // word-overlap guessing on an untyped field name (`in_arg.tenant_ids_.at`).
    if (objectOrClass!.includes('.')) return null;
  }

  // Java/Kotlin: receiver may be a field whose name doesn't match the type by
  // Java naming convention (`userbo` → class `UserBO`, abbreviated). Look up
  // the field in the enclosing class to get its declared type, then resolve
  // the method on that type. Covers Spring `@Resource`/`@Autowired` field
  // injection where the field type is the concrete bean class.
  if ((ref.language === 'java' || ref.language === 'kotlin') && dotMatch) {
    const inferredType = inferJavaFieldReceiverType(objectOrClass!, ref, context);
    if (inferredType) {
      // When two classes share the same simple name, the caller file's
      // import is the only signal that names WHICH one — pass the
      // imported FQN so resolveMethodOnType can disambiguate (#314).
      const imports = context.getImportMappings(ref.filePath, ref.language);
      const importedFqn = imports.find((i) => i.localName === inferredType)?.source;
      const typedMatch = resolveMethodOnType(
        inferredType,
        methodName!,
        ref,
        context,
        0.9,
        'instance-method',
        importedFqn,
      );
      if (typedMatch) {
        return typedMatch;
      }
    }
  }

  // On real SQLite-backed contexts (`getMethodMatches` present), pre-index
  // candidate methods for `methodName` by `filePath` so Strategy 1 & Strategy 2
  // never issue hundreds/thousands of `getNodesInFile(classNode.filePath)`
  // queries (which thrash `nodeCache` on ubiquitous class names like `Profile`).
  // When `methodName` itself exceeds AMBIGUOUS_NAME_CEILING (e.g. `empty`,
  // `size`, `begin`, `end` with 10k+ methods), avoid hydrating all rows —
  // Strategy 1/2 only touch `getNodesInFile` if the receiver class actually
  // exists, and Strategy 3 bails immediately.
  const useIndexedMethodScan = Boolean(context.getMethodMatches);
  const methodNameCount = methodName ? context.countNodesByName?.(methodName) : undefined;
  const ubiquitousMethodName =
    methodNameCount !== undefined && methodNameCount > AMBIGUOUS_NAME_CEILING;
  let preloadedMethodCandidates: Node[] | null = null;
  let methodsByFile: Map<string, Node[]> | null = null;
  if (useIndexedMethodScan && methodName && !ubiquitousMethodName) {
    if (context.isAbsentName?.(methodName)) return null;
    preloadedMethodCandidates = context.getNodesByName(methodName);
    let anyMethod = false;
    for (const candidate of preloadedMethodCandidates) {
      if (candidate.kind !== 'method' || candidate.name !== methodName) continue;
      anyMethod = true;
      methodsByFile ??= new Map<string, Node[]>();
      const bucket = methodsByFile.get(candidate.filePath);
      if (bucket) bucket.push(candidate);
      else methodsByFile.set(candidate.filePath, [candidate]);
    }
    if (!anyMethod) return null;
  }

  const findClassMethodInFile = (classNode: Node): Node | undefined => {
    if (methodsByFile) {
      const bucket = methodsByFile.get(classNode.filePath);
      if (!bucket) return undefined;
      for (let i = 0; i < bucket.length; i++) {
        const candidate = bucket[i]!;
        if (candidate.qualifiedName.includes(classNode.name)) return candidate;
      }
      return undefined;
    }
    const nodesInFile = context.getNodesInFile(classNode.filePath);
    return nodesInFile.find(
      (n) =>
        n.kind === 'method' &&
        n.name === methodName &&
        n.qualifiedName.includes(classNode.name)
    );
  };

  // Strategy 1: Direct class name match (existing logic)
  const classCandidates = context.getNodesByName(objectOrClass!);

  for (const classNode of classCandidates) {
    if (classNode.kind === 'class' || classNode.kind === 'struct' || classNode.kind === 'interface') {
      // Skip cross-language class matches and C/C++ forward declarations (no body/methods)
      if (classNode.language !== ref.language || isCppForwardTypeDecl(classNode)) continue;

      const methodNode = findClassMethodInFile(classNode);
      if (methodNode) {
        return {
          original: ref,
          targetNodeId: methodNode.id,
          confidence: 0.85,
          resolvedBy: 'qualified-name',
        };
      }
    }
  }

  // Strategy 2: Instance variable receiver - try capitalized form to find class
  // e.g., "permissionEngine" → look for classes containing "PermissionEngine"
  const capitalizedReceiver = objectOrClass!.charAt(0).toUpperCase() + objectOrClass!.slice(1);
  if (capitalizedReceiver !== objectOrClass) {
    const fuzzyClassCandidates = context.getNodesByName(capitalizedReceiver);
    for (const classNode of fuzzyClassCandidates) {
      if (classNode.kind === 'class' || classNode.kind === 'struct' || classNode.kind === 'interface') {
        // Skip cross-language class matches and C/C++ forward declarations (no body/methods)
        if (classNode.language !== ref.language || isCppForwardTypeDecl(classNode)) continue;

        const methodNode = findClassMethodInFile(classNode);
        if (methodNode) {
          return {
            original: ref,
            targetNodeId: methodNode.id,
            confidence: 0.8,
            resolvedBy: 'instance-method',
          };
        }
      }
    }
  }

  // Strategy 3: Find methods by name across the codebase, match by receiver
  // name similarity with the containing class. Handles abbreviated variable
  // names like permissionEngine → PermissionRuleEngine.
  if (methodName) {
    if (ubiquitousMethodName) {
      return null;
    }
    const methodCandidates = preloadedMethodCandidates ?? context.getNodesByName(methodName!);
    // Ubiquitous-method ceiling (#999): bail before O(K) scoring when a method
    // name is re-declared across hundreds of classes (Strategy 1/2 already ran).
    if (methodCandidates.length > AMBIGUOUS_NAME_CEILING) {
      return null;
    }
    let methodCount = 0;
    let sameLanguageCount = 0;
    let singleSameLanguage: Node | undefined;
    // Count without allocating two filtered arrays for every reference. The
    // scoring pass below keeps the exact original candidate order.
    for (const candidate of methodCandidates) {
      if (candidate.kind !== 'method' || candidate.name !== methodName) continue;
      methodCount++;
      if (candidate.language === ref.language) {
        sameLanguageCount++;
        singleSameLanguage = candidate;
      }
    }
    const targetCount = sameLanguageCount || methodCount;

    // If only one same-language method with this name exists, use it
    if (sameLanguageCount === 1) {
      return {
        original: ref,
        targetNodeId: singleSameLanguage!.id,
        confidence: 0.7,
        resolvedBy: 'instance-method',
      };
    }

    // Multiple methods: score by receiver name word overlap with class name
    if (targetCount > 1) {
      const receiverWords = context.getLowerNameWords?.(objectOrClass!) ??
        (context.getNameWords?.(objectOrClass!) ?? splitNameWords(objectOrClass!)).map(word => word.toLowerCase());
      const maxScore = receiverWords.length + (sameLanguageCount > 0 ? 1 : 0);
      if (maxScore < 2) return null;
      let bestMatch: Node | undefined;
      let bestScore = 0;

      if (targetCount > 64) {
        let memo = METHOD_WORD_INDEX_MEMO.get(context);
        if (!memo) {
          memo = new LRUCache<string, MethodWordIndex>(512);
          METHOD_WORD_INDEX_MEMO.set(context, memo);
        }
        const indexKey = `${ref.language}\0${methodName!}`;
        let wordIndex = memo.get(indexKey);
        if (!wordIndex) {
          const filtered: Node[] = [];
          const byWord = new Map<string, number[]>();
          const hasSameLang = sameLanguageCount > 0;
          for (const method of methodCandidates) {
            if (method.kind !== 'method' || method.name !== methodName ||
                (hasSameLang && method.language !== ref.language)) continue;
            const idx = filtered.length;
            filtered.push(method);
            const classWords = context.getLowerNameWords?.(method.qualifiedName) ??
              (context.getNameWords?.(method.qualifiedName) ?? splitNameWords(method.qualifiedName)).map(word => word.toLowerCase());
            const seenWords = new Set<string>();
            for (const w of classWords) {
              if (seenWords.has(w)) continue;
              seenWords.add(w);
              const list = byWord.get(w);
              if (list) list.push(idx);
              else byWord.set(w, [idx]);
            }
          }
          wordIndex = { candidates: filtered, hasSameLang, byWord };
          memo.set(indexKey, wordIndex);
        }

        if (receiverWords.length === 1 && wordIndex.hasSameLang) {
          const list = wordIndex.byWord.get(receiverWords[0]!);
          if (list && list.length > 0) {
            bestMatch = wordIndex.candidates[list[0]!];
            bestScore = 2;
          }
        } else {
          const weights = new Map<string, number>();
          for (const w of receiverWords) {
            weights.set(w, (weights.get(w) ?? 0) + 1);
          }
          const overlapByIdx = new Map<number, number>();
          for (const [w, weight] of weights) {
            const list = wordIndex.byWord.get(w);
            if (!list) continue;
            for (let i = 0; i < list.length; i++) {
              const idx = list[i]!;
              overlapByIdx.set(idx, (overlapByIdx.get(idx) ?? 0) + weight);
            }
          }
          const langBonus = wordIndex.hasSameLang ? 1 : 0;
          let bestIdx = Infinity;
          for (const [idx, overlap] of overlapByIdx) {
            const score = overlap + langBonus;
            if (score > bestScore || (score === bestScore && idx < bestIdx)) {
              bestScore = score;
              bestIdx = idx;
              bestMatch = wordIndex.candidates[idx];
            }
          }
        }
      } else {
        for (const method of methodCandidates) {
          if (method.kind !== 'method' || method.name !== methodName ||
              (sameLanguageCount > 0 && method.language !== ref.language)) continue;
          const classWords = context.getLowerNameWords?.(method.qualifiedName) ??
            (context.getNameWords?.(method.qualifiedName) ?? splitNameWords(method.qualifiedName)).map(word => word.toLowerCase());
          let score = 0;
          // Duplicate receiver words each contribute, but a class word matches
          // only once per receiver word, exactly as filter(...some(...)) did.
          for (const word of receiverWords) {
            if (classWords.includes(word)) score++;
          }
          // Bonus for same language
          if (method.language === ref.language) score += 1;
          if (score > bestScore) {
            bestScore = score;
            bestMatch = method;
            // No later candidate can beat this score; ties keep the first match.
            if (score === maxScore) break;
          }
        }
      }

      if (bestMatch && bestScore >= 2) {
        return {
          original: ref,
          targetNodeId: bestMatch.id,
          confidence: 0.65,
          resolvedBy: 'instance-method',
        };
      }
    }
  }

  return null;
}

/**
 * Compute directory proximity between two file paths.
 * Returns a score based on the number of shared directory segments.
 * Higher score = closer in directory tree.
 */
function computePathProximity(filePath1: string, filePath2: string): number {
  let pos1 = 0;
  let pos2 = 0;
  let shared = 0;
  // Cap at 6 shared segments since 6 * 15 = 90 already saturates the 80-point cap.
  while (shared < 6) {
    const slash1 = filePath1.indexOf('/', pos1);
    if (slash1 < 0) break;
    const slash2 = filePath2.indexOf('/', pos2);
    if (slash2 < 0) break;
    const len = slash1 - pos1;
    if (len !== slash2 - pos2) break;
    let equal = true;
    for (let i = 0; i < len; i++) {
      if (filePath1.charCodeAt(pos1 + i) !== filePath2.charCodeAt(pos2 + i)) {
        equal = false;
        break;
      }
    }
    if (!equal) break;
    shared++;
    pos1 = slash1 + 1;
    pos2 = slash2 + 1;
  }

  // Each shared directory segment contributes 15 points, capped at 80
  return Math.min(shared * 15, 80);
}

/**
 * Find the best matching node when there are multiple candidates
 */
function findBestMatch(
  ref: UnresolvedRef,
  candidates: Node[],
  context: ResolutionContext
): Node | null {
  // Prioritization rules:
  // 1. Same file > different file
  // 2. C/C++ `#include` transitive reachability (declared in an included header)
  // 3. Directory proximity (same module/package > different module)
  // 4. Same language > different language
  // 5. Functions/methods > classes/types (for call references)
  // 6. Exported > non-exported

  let bestScore = -1;
  let bestNode: Node | null = null;
  const isCppRef = ref.language === 'c' || ref.language === 'cpp';
  // Cap include-closure scoring to bounded candidate pools so mega-overloaded
  // names (`init`, `reset`, `is_valid` with 1,000+ candidates) never thrash
  // the include/node caches on large C++ repos.
  const checkCppInclude =
    isCppRef &&
    candidates.length > 1 &&
    candidates.length <= 32;

  // For large candidate pools (`checkCppInclude === false`), a different-file
  // cross-language-family candidate scores at most:
  //   - non-C/C++: -80 (lang) + 80 (prox) + 25 (kind) + 10 (exported) = 35
  //   - C/C++ `calls`: 35 + 15 (non-decl) = 50
  // Any same-family candidate scores >= 45 (and >= 60 if non-decl or >= 70 if
  // callable), so dominated cross-family rows can be skipped without scoring.
  let skipCrossFamilyDiffFile = false;
  if (candidates.length > 32 && (!isCppRef || ref.referenceKind === 'calls')) {
    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i]!;
      if (!sameLanguageFamily(c.language, ref.language)) continue;
      if (
        !isCppRef ||
        c.isDeclaration !== true ||
        c.kind === 'function' ||
        c.kind === 'method'
      ) {
        skipCrossFamilyDiffFile = true;
        break;
      }
    }
  }

  // When a caller `#include`s a header that declares a candidate (`api.h`),
  // any definition `.cpp` that ALSO `#include`s that same header (even with a
  // different stem like `middle.cpp` implementing `api.h`) is reachable through
  // that shared declaration header and should beat the header prototype.
  const callerIncludes = checkCppInclude ? cppTransitiveIncludes(ref.filePath, context) : null;
  let sharedDeclHeaders: string[] | null = null;
  if (checkCppInclude && ref.referenceKind === 'calls' && callerIncludes && callerIncludes.size > 0) {
    for (const c of candidates) {
      if (c.isDeclaration === true && c.filePath !== ref.filePath && callerIncludes.has(c.filePath)) {
        sharedDeclHeaders ??= [];
        if (!sharedDeclHeaders.includes(c.filePath)) sharedDeclHeaders.push(c.filePath);
      }
    }
  }

  for (const candidate of candidates) {
    const sameFile = candidate.filePath === ref.filePath;
    // Language matching: strongly prefer same language / same language family
    // (e.g. C `.h` headers included by C++ `.cpp` files), penalize cross-language.
    let score: number;
    if (candidate.language === ref.language) {
      score = 50;
    } else if (sameLanguageFamily(candidate.language, ref.language)) {
      score = 45;
    } else {
      if (skipCrossFamilyDiffFile && !sameFile) continue;
      score = -80;
    }

    // Same file bonus
    if (sameFile) {
      score += 100;
    } else if (
      checkCppInclude &&
      ((callerIncludes !== null && callerIncludes.has(candidate.filePath)) ||
        (candidates.length <= 16 && isCppReachableViaInclude(candidate.filePath, ref.filePath, context)) ||
        (candidate.isDeclaration !== true &&
          sharedDeclHeaders !== null &&
          sharedDeclHeaders.some((hdr) => cppTransitiveIncludes(candidate.filePath, context).has(hdr))))
    ) {
      score += 60;
    }

    // Directory proximity bonus — strongly prefer same module/package
    score += computePathProximity(ref.filePath, candidate.filePath);

    // For call references, prefer functions/methods, and in C/C++ break ties
    // in favor of definitions over forward declarations.
    if (ref.referenceKind === 'calls') {
      if (candidate.kind === 'function' || candidate.kind === 'method') {
        score += 25;
      }
      if (isCppRef && candidate.isDeclaration !== true) {
        score += 15;
      }
    } else if (isCppRef && !isCppForwardTypeDecl(candidate)
      && (candidate.kind === 'class' || candidate.kind === 'struct' || candidate.kind === 'enum')) {
      // Concrete class/struct/enum definitions always beat forward declarations.
      score += 120;
    }

    // For instantiation references (`new Foo()`), prefer class-like
    // targets — without this, a function named `Foo` in another module
    // could outscore the actual class.
    if (ref.referenceKind === 'instantiates' && isValidInstantiationTarget(candidate, ref)) {
      score += 25;
    }

    // For decorator references (`@Foo`), prefer functions. Class
    // decorators (Python `@SomeClass`, Java annotation interfaces)
    // also resolve here, hence the smaller class bonus.
    if (ref.referenceKind === 'decorates') {
      if (candidate.kind === 'function' || candidate.kind === 'method') {
        score += 25;
      } else if (candidate.kind === 'class' || candidate.kind === 'interface') {
        score += 15;
      }
    }

    // Exported bonus
    if (candidate.isExported) {
      score += 10;
    }

    // Closer line number (within same file)
    if (sameFile && candidate.startLine) {
      const distance = Math.abs(candidate.startLine - ref.line);
      score += Math.max(0, 20 - distance / 10);
    }

    if (score > bestScore) {
      bestScore = score;
      bestNode = candidate;
    }
  }

  return bestNode;
}

/**
 * Fuzzy match - last resort with lower confidence
 */
export function matchFuzzy(
  ref: UnresolvedRef,
  context: ResolutionContext
): ResolvedRef | null {
  if (
    ref.referenceKind === 'calls' &&
    (ref.language === 'c' || ref.language === 'cpp' || ref.language === 'objc') &&
    GTEST_CASE_MACROS.has(ref.referenceName) &&
    isPruneMacroCallsEnabled()
  ) {
    return null;
  }

  // `matchFuzzy` only emits a match when a single unique candidate survives.
  // When the exact-case symbol name already exceeds AMBIGUOUS_NAME_CEILING,
  // `getNodesByLowerName` would hydrate tens/hundreds of thousands of rows
  // (e.g. `TEST_F`, `empty`, `size`, `GURL`) only to discard them.
  if (
    context.countNodesByName &&
    context.countNodesByName(ref.referenceName) > AMBIGUOUS_NAME_CEILING
  ) {
    return null;
  }

  const lowerName = ref.referenceName.toLowerCase();

  // Use pre-built lowercase index for O(1) lookup instead of scanning all nodes
  const candidates = context.getNodesByLowerName(lowerName);
  if (candidates.length === 0) return null;

  // A visible function-like C/C++ macro (`SWAP(a, b)`) must never fuzzy-match
  // a differently-cased function (`swap`) (#1838).
  if (isVisibleCppMacro(ref, context)) return null;

  // Calls fuzzily match callable symbols. Explicit construction instead uses
  // the same hard semantic target gate as exact/qualified matching, including
  // structs and type aliases that the historical callable list omitted.
  const callableKinds = new Set(['function', 'method', 'class']);
  const kindCandidates = ref.referenceKind === 'instantiates' || isCppInheritance(ref)
    ? applyTargetKindGate(candidates, ref)
    : candidates.filter((n) => callableKinds.has(n.kind));
  const callableCandidates = cppSpecializationPool(
    applyCppVisibilityGate(
      applyCppMemberScopeGate(applyLanguageGate(kindCandidates, ref), ref, context),
      ref,
      context,
    ),
    ref,
    context,
  );

  // Prefer same-language matches
  const sameLanguageCandidates = callableCandidates.filter(n => n.language === ref.language);
  const finalCandidates = sameLanguageCandidates.length > 0 ? sameLanguageCandidates : callableCandidates;

  if (finalCandidates.length === 1) {
    const isCrossLanguage = finalCandidates[0]!.language !== ref.language;
    return {
      original: ref,
      targetNodeId: finalCandidates[0]!.id,
      confidence: isCrossLanguage ? 0.3 : 0.5,
      resolvedBy: 'fuzzy',
    };
  }

  return null;
}

/**
 * Resolve a bare C++ call inside a class method (`device_t::start()` calling
 * `device_start()`) against the caller's own class and its base classes before
 * falling back to whole-project exact-name matching. Without this, an
 * out-of-line method in `.cpp` calling a virtual/declared member in `.h` can
 * be stolen by an unrelated free function of the same name elsewhere in the
 * repo (e.g. `device_t::start` -> `teletex800.cpp:device_start`).
 */
function matchCppImplicitThisCall(
  ref: UnresolvedRef,
  context: ResolutionContext,
): ResolvedRef | null {
  if (ref.language !== 'cpp' || ref.referenceKind !== 'calls' || !/^\w+$/.test(ref.referenceName)) {
    return null;
  }
  const caller =
    context.getNodeById?.(ref.fromNodeId) ??
    context.getNodesInFile(ref.filePath).find((n) => n.id === ref.fromNodeId);
  if (!caller || caller.kind !== 'method' || !caller.qualifiedName.includes('::')) {
    return null;
  }
  if (
    (!context.hasCppFunctionMacroName || context.hasCppFunctionMacroName(ref.referenceName)) &&
    isVisibleCppMacro(ref, context)
  ) {
    return null;
  }
  const stripped = stripCppTemplateArguments(caller.qualifiedName);
  const lastSep = stripped.lastIndexOf('::');
  if (lastSep <= 0) return null;
  const fullOwner = stripped.slice(0, lastSep);
  const ownerParts = fullOwner.split('::').filter(Boolean);
  const ownerClass = ownerParts[ownerParts.length - 1];
  if (!ownerClass) return null;
  return resolveMethodOnType(
    ownerClass,
    ref.referenceName,
    ref,
    context,
    0.9,
    'instance-method',
    undefined,
    0,
    fullOwner,
  );
}

/**
 * Match all strategies in order of confidence
 */
export function matchReference(
  ref: UnresolvedRef,
  context: ResolutionContext
): ResolvedRef | null {
  // C/C++ imports are #include paths, not symbol bindings. A missing header
  // must stay unresolved: exact/fuzzy lookup can otherwise select the include's
  // own import node and persist a "successful" edge that survives restoration.
  // Keep the existing file-path fallback (include-directory/suffix matches),
  // and leave symbol imports in all other languages on their normal path.
  if (ref.referenceKind === 'imports' && (ref.language === 'c' || ref.language === 'cpp')) {
    return matchByFilePath(ref, context);
  }
  if (
    ref.referenceKind === 'calls' &&
    (ref.language === 'c' || ref.language === 'cpp' || ref.language === 'objc') &&
    GTEST_CASE_MACROS.has(ref.referenceName) &&
    isPruneMacroCallsEnabled()
  ) {
    return null;
  }
  // Try strategies in order of confidence
  let result: ResolvedRef | null;

  // Construction expressions, C++ inheritance, and C/C++ AST type references name types.
  // Do not run file/receiver/call-chain strategies: a qualified `A::B` must not resolve to method `A::B`.
  if (ref.referenceKind === 'instantiates' || isCppInheritance(ref) || isCppTypeRef(ref)) {
    result = timeStage('nm:qualifiedName', () => matchByQualifiedName(ref, context));
    if (result) return result;
    result = timeStage('nm:exactName', () => matchByExactName(ref, context));
    if (result) return result;
    if (isCppTypeRef(ref)) return null;
    return timeStage('nm:fuzzy', () => matchFuzzy(ref, context));
  }

  // 0. File path match (e.g., "snippets/drawer-menu.liquid" → file node)
  result = timeStage('nm:filePath', () => matchByFilePath(ref, context));
  if (result) return result;

  // 1. Qualified name match (highest confidence)
  result = timeStage('nm:qualifiedName', () => matchByQualifiedName(ref, context));
  if (result) return result;

  // 1b. C++ chained call whose receiver is another call — `Foo::instance().bar()`
  // encoded as `Foo::instance().bar` by the extractor (#645). Resolve the
  // receiver's type from what the inner call returns, then the method on it.
  if (ref.language === 'cpp' || ref.language === 'c') {
    result = timeStage('nm:cppCallChain', () => matchCppCallChain(ref, context));
    if (result) return result;
  }

  // 1c. `::`-scoped factory chain — PHP `Cls::for($x)->method()` (#608) or Rust
  // `Foo::new().bar()`, both encoded as `Cls::factory().method`. The receiver's
  // type is the factory's `self` (PHP `: self`/`: static`, Rust `-> Self`) or
  // concrete return type.
  if (ref.language === 'php' || ref.language === 'rust') {
    result = matchScopedCallChain(ref, context);
    if (result) return result;
  }

  // 1d. Dotted chained static-factory / fluent call (Java / Kotlin / C# / Swift /
  // Go / Scala / Dart) — `Foo.getInstance().bar()` encoded as `Foo.getInstance().bar`,
  // Go's bare-factory `New().Method()` as `New().Method`, Scala's companion factory
  // `Foo.create().bar()`, or Dart's static factory / factory-constructor
  // `Foo.create().bar()` (#645/#608 mechanism). Resolve the method's class from the
  // inner call's declared return type, then validate it.
  if (
    ref.language === 'java' ||
    ref.language === 'kotlin' ||
    ref.language === 'csharp' ||
    ref.language === 'swift' ||
    ref.language === 'go' ||
    ref.language === 'scala' ||
    ref.language === 'dart'
  ) {
    result = matchDottedCallChain(ref, context);
    if (result) return result;
  }

  // 2. Method call pattern
  result = timeStage('nm:methodCall', () => matchMethodCall(ref, context));
  if (result) return result;

  // 2b. C++ implicit-`this` bare member call inside a class method
  if (ref.language === 'cpp') {
    result = timeStage('nm:cppImplicitThis', () => matchCppImplicitThisCall(ref, context));
    if (result) return result;
  }

  // 3. Exact name match
  result = timeStage('nm:exactName', () => matchByExactName(ref, context));
  if (result) return result;

  // 4. Fuzzy match (lowest confidence)
  result = timeStage('nm:fuzzy', () => matchFuzzy(ref, context));
  if (result) return result;

  return null;
}
