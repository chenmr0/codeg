/**
 * C++ explicit template specialization and class-template specialization
 * resolution helpers (#2609, #2725).
 *
 * When a function or member function template has explicit specializations
 * (e.g. `template <> bool WireFormatLite::ReadPrimitive<int32_t, TYPE_INT32>`),
 * extraction names them after the template (`ReadPrimitive`). This module
 * matches call-site template arguments against specialization definitions and
 * prevents cross-specialization leakage (`formatter<int>::format` vs
 * `formatter<incomplete_type>::format`).
 */
import type { Node } from '../types';
import type { ResolutionContext, UnresolvedRef } from './types';
import { cppTemplateParameters } from './cpp-type-aliases';
import { LRUCache } from './lru-cache';

const CPP_SPECIALIZATION_ARGUMENTS = new WeakMap<ResolutionContext, LRUCache<string, string[] | null>>();
const CPP_SPECIALIZATION_OWNER_ARGUMENTS = new WeakMap<ResolutionContext, LRUCache<string, string[] | null>>();

export function clearCppTemplateMemos(context: ResolutionContext): void {
  CPP_SPECIALIZATION_ARGUMENTS.delete(context);
  CPP_SPECIALIZATION_OWNER_ARGUMENTS.delete(context);
}

/**
 * Closing `>` index of the C++ template argument list opening at `text[at]`,
 * or -1 if `text[at]` is not a balanced template argument list.
 */
export function cppTemplateArgumentsEnd(text: string, at: number): number {
  if (text[at] !== '<' || !/\w/.test(text[at - 1] ?? '') || text[at + 1] === '<' || text[at + 1] === '=') return -1;
  let angles = 0;
  let others = 0;
  for (let i = at; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < text.length && text[j] !== ch) j += text[j] === '\\' ? 2 : 1;
      i = j;
    } else if (ch === '(' || ch === '[' || ch === '{') {
      others++;
    } else if (ch === ')' || ch === ']' || ch === '}') {
      if (--others < 0) return -1;
    } else if (others > 0) {
      continue;
    } else if (ch === '<') {
      angles++;
    } else if (ch === '>' && text[i - 1] !== '-' && --angles === 0) {
      return i;
    }
  }
  return -1;
}

/** Split a C++ template/argument list on top-level commas only. */
export function splitCppTopLevel(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  const closes: number[] = [];
  let cur = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < text.length && text[j] !== ch) j += text[j] === '\\' ? 2 : 1;
      cur += text.slice(i, j + 1);
      i = j;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      depth++;
    } else if (ch === ')' || ch === ']' || ch === '}') {
      depth = Math.max(0, depth - 1);
    } else if (ch === '<') {
      const end = cppTemplateArgumentsEnd(text, i);
      if (end > i) closes.push(end);
    } else if (ch === '>' && closes.length > 0 && closes[closes.length - 1] === i) {
      closes.pop();
    } else if (ch === ',' && depth === 0 && closes.length === 0) {
      out.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** Normalize a C++ template argument for comparison: spacing only between words. */
export function cppTemplateArgumentKey(arg: string): string {
  return arg.replace(/\s*([^\w\s])\s*/g, '$1').replace(/\s+/g, ' ').trim();
}

/**
 * Whether a call's template arguments match a specialization's written arguments:
 * exact match or same name qualified further on one side (`TYPE_INT64` vs `WireFormatLite::TYPE_INT64`).
 */
export function cppTemplateArgumentsMatch(written: string[], call: string[]): boolean {
  return written.length === call.length && written.every((w, i) => {
    const c = call[i]!;
    return w === c || w.endsWith(`::${c}`) || c.endsWith(`::${w}`);
  });
}

/**
 * Extract template arguments written right after `name` in `text` starting from `from`,
 * normalized via {@link cppTemplateArgumentKey}. Returns null when none or `<>`.
 */
export function cppTemplateArgumentsAfter(text: string, name: string, from: number): string[] | null {
  for (let at = text.indexOf(name, from); at >= 0; at = text.indexOf(name, at + 1)) {
    const open = at + name.length;
    if (/[\w$]/.test(text[at - 1] ?? '') || /[\w$]/.test(text[open] ?? '')) continue;
    const end = text[open] === '<' ? cppTemplateArgumentsEnd(text, open) : -1;
    const args = end < 0 ? [] : splitCppTopLevel(text.slice(open + 1, end)).map(cppTemplateArgumentKey);
    return args.length > 0 ? args : null;
  }
  return null;
}

function fileLines(filePath: string, context: ResolutionContext): readonly string[] {
  return (
    context.getFileLines?.(filePath) ??
    (context.scanFile ? context.scanFile(filePath) : context.readFile(filePath))?.split(/\r?\n/) ??
    []
  );
}

/**
 * Template arguments that C++ function/method `n` is an explicit specialization
 * for, as written after its name in source (`ReadPrimitive<int32_t, TYPE_INT32>`).
 * Null for primary templates and ordinary functions.
 */
export function cppSpecializationArguments(n: Node, context: ResolutionContext): string[] | null {
  if (n.language !== 'cpp' || (n.kind !== 'function' && n.kind !== 'method')) return null;
  // A constructor's signature is its parameter list `(const Action<Func>&)` — never specialized by name.
  if (n.signature?.startsWith('(')) return null;
  // Fast path: C++ definitions and prototypes store `retType name<args>(params)` in
  // `n.signature`. When a non-truncated signature has no `<`, the symbol cannot be
  // an explicit specialization — avoid reading the source file completely.
  if (n.signature && !n.signature.includes('<') && n.signature.length < 195) return null;

  let memo = CPP_SPECIALIZATION_ARGUMENTS.get(context);
  if (!memo) CPP_SPECIALIZATION_ARGUMENTS.set(context, (memo = new LRUCache(16_384)));
  const hit = memo.get(n.id);
  if (hit !== undefined) return hit;

  let head: string;
  if (n.signature && n.signature.length < 195) {
    head = n.signature;
  } else {
    const lines = fileLines(n.filePath, context);
    head = lines.slice(Math.max(0, n.startLine - 1), n.startLine + 11).join('\n').slice(n.startColumn);
  }
  const args = cppTemplateArgumentsAfter(head, n.name, 0);
  if (args) {
    const namePos = head.indexOf(n.name);
    const parenPos = head.indexOf('(');
    if (parenPos >= 0 && namePos >= 0 && parenPos < namePos) {
      memo.set(n.id, null);
      return null;
    }
    const openPos = head.indexOf('<', Math.max(0, namePos));
    if (parenPos >= 0 && openPos > parenPos) {
      memo.set(n.id, null);
      return null;
    }
  }
  memo.set(n.id, args);
  return args;
}

/**
 * Template arguments written at the call site right after the callee's own name:
 * `unsigned short` for `num_bits<unsigned short>()`, or null when none.
 */
export function cppCallTemplateArguments(ref: UnresolvedRef, context: ResolutionContext): string[] | null {
  const lines = fileLines(ref.filePath, context);
  const text = lines.slice(Math.max(0, ref.line - 1), ref.line + 3).join('\n');
  const callee = ref.referenceName.split(/::|\.|->/).pop() ?? ref.referenceName;
  return cppTemplateArgumentsAfter(text, callee, Math.max(0, ref.column));
}

/**
 * Filter C++ candidates by explicit template specialization arguments (#2609):
 * - If no candidate is an explicit specialization, returns `candidates` unchanged.
 * - If the call writes template arguments, picks matching specializations; if none
 *   match, returns non-specialization candidates (the primary template / overloads).
 * - If the call writes no template arguments, prefers non-specializations and falls
 *   back to specializations only when nothing else has the name.
 */
export function cppSpecializationPool(candidates: Node[], ref: UnresolvedRef, context: ResolutionContext): Node[] {
  if (ref.language !== 'cpp' || candidates.length === 0) return candidates;
  const written = candidates.map((n) => cppSpecializationArguments(n, context));
  if (written.every((w) => w === null)) return candidates;
  const others = candidates.filter((_, i) => written[i] === null);
  const args = cppCallTemplateArguments(ref, context);
  if (args === null) return others.length > 0 ? others : candidates;
  const named = candidates.filter((_, i) => written[i] !== null && cppTemplateArgumentsMatch(written[i]!, args));
  return named.length > 0 ? named : others;
}

/** Template arguments written on the qualifier before the member name: `int` for `formatter<int>::format(...)`. */
export function cppQualifierArguments(ref: UnresolvedRef, context: ResolutionContext): string[] | null {
  const segments = ref.referenceName.split('::');
  if (segments.length < 2) return null;
  const lines = fileLines(ref.filePath, context);
  const text = lines.slice(Math.max(0, ref.line - 1), ref.line + 3).join('\n');
  return cppTemplateArgumentsAfter(text, segments[segments.length - 2]!, Math.max(0, ref.column));
}

/**
 * Template arguments of the full class specialization that out-of-line member `n`
 * is defined for: `incomplete_type` for `auto fmt::formatter<incomplete_type>::format(...)`.
 * Null for primary class template members (`Foo<T>::bar`) or partial specializations.
 */
export function cppSpecializationOwnerArguments(n: Node, context: ResolutionContext): string[] | null {
  if (n.language !== 'cpp' || (n.kind !== 'method' && n.kind !== 'function')) return null;
  if (n.signature && !n.signature.includes('<') && n.signature.length < 195) return null;
  const segments = n.qualifiedName.split('::');
  if (segments.length < 2) return null;
  let memo = CPP_SPECIALIZATION_OWNER_ARGUMENTS.get(context);
  if (!memo) CPP_SPECIALIZATION_OWNER_ARGUMENTS.set(context, (memo = new LRUCache(16_384)));
  const hit = memo.get(n.id);
  if (hit !== undefined) return hit;

  const owner = segments[segments.length - 2]!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const name = n.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const lines = fileLines(n.filePath, context);
  const head = lines.slice(Math.max(0, n.startLine - 1), n.startLine + 11).join('\n').slice(n.startColumn);
  let found: string[] | null = null;
  for (const m of head.matchAll(new RegExp(`(?<![\\w$])${owner}<`, 'g'))) {
    const open = m.index! + m[0].length - 1;
    const end = cppTemplateArgumentsEnd(head, open);
    if (end < 0 || !new RegExp(`^\\s*::\\s*~?${name}(?![\\w$])`).test(head.slice(end + 1))) continue;
    const args = splitCppTopLevel(head.slice(open + 1, end)).map(cppTemplateArgumentKey);
    const before = `${lines.slice(Math.max(0, n.startLine - 3), Math.max(0, n.startLine - 1)).join('\n')}\n${head.slice(0, m.index)}`;
    const header = /\btemplate\s*<\s*(>)?(?![\s\S]*\btemplate\s*<)/.exec(before);
    const parameters = [...cppTemplateParameters(n, context)];
    const dependent = (header !== null && header[1] === undefined) ||
      args.some((a) => parameters.some((p) => new RegExp(`(?<![\\w$])${p}(?![\\w$])`).test(a)));
    found = dependent || args.length === 0 ? null : args;
    break;
  }
  memo.set(n.id, found);
  return found;
}

/**
 * Filter C++ candidates by qualifier class-template specialization arguments (#2725):
 * `formatter<int>::format(...)` never reaches `formatter<incomplete_type>::format`.
 */
export function cppQualifierSpecializationPool(candidates: Node[], ref: UnresolvedRef, context: ResolutionContext): Node[] {
  if (ref.language !== 'cpp' || candidates.length === 0) return candidates;
  const args = cppQualifierArguments(ref, context);
  if (args === null) return candidates;
  return candidates.filter((n) => {
    const owner = cppSpecializationOwnerArguments(n, context);
    return owner === null || cppTemplateArgumentsMatch(owner, args);
  });
}
