/**
 * Local C++ object construction -> the constructor it runs (#1839).
 *
 * `T obj;` / `T obj(args);` / `T obj{args};` carry no call node, so
 * extraction records a dedicated `calls` ref shaped `ns::T::T/<arity>`
 * (tree-sitter.ts cppStackConstructions). This module resolves it:
 *  - the type is looked up in the LEXICAL namespaces of the call site;
 *  - a type named through a `typedef` / `using` alias is followed via
 *    cpp-type-aliases.ts;
 *  - among that type's constructors, the single overload whose parameter
 *    count admits the argument count wins; two admitting overloads resolve
 *    to nothing rather than a guess;
 *  - a type with no indexed constructor yields no edge.
 * These refs never fall through to generic name strategies.
 */
import type { Node } from '../types';
import type { ResolvedRef, ResolutionContext, UnresolvedRef } from './types';
import { cppTemplateParameters, resolveCppAliasedType } from './cpp-type-aliases';
import { LRUCache } from './lru-cache';

const CONSTRUCTOR_REF = /^(.*)::([^:]+)\/(\d+)$/;

/**
 * Standard C/C++ primitive & fixed-width scalar type names that never have
 * user-defined constructors. Stack declarations such as `uint64_t x(0);` or
 * `size_t n(0);` can be discarded cleanly instead of lingering in `unresolved_refs`.
 */
export const CPP_CONSTRUCTOR_PRIMITIVE_TYPES: ReadonlySet<string> = new Set([
  'bool', 'char', 'wchar_t', 'char8_t', 'char16_t', 'char32_t',
  'short', 'int', 'long', 'float', 'double', 'void',
  'signed', 'unsigned',
  'size_t', 'ssize_t', 'ptrdiff_t', 'intptr_t', 'uintptr_t',
  'int8_t', 'int16_t', 'int32_t', 'int64_t',
  'uint8_t', 'uint16_t', 'uint32_t', 'uint64_t',
  'int_fast8_t', 'int_fast16_t', 'int_fast32_t', 'int_fast64_t',
  'uint_fast8_t', 'uint_fast16_t', 'uint_fast32_t', 'uint_fast64_t',
  'int_least8_t', 'int_least16_t', 'int_least32_t', 'int_least64_t',
  'uint_least8_t', 'uint_least16_t', 'uint_least32_t', 'uint_least64_t',
  'intmax_t', 'uintmax_t',
]);

type CtorMemoEntry = Node | 'no-ctor' | 'no-owner';
const CPP_CTOR_OWNER_MEMO = new WeakMap<ResolutionContext, LRUCache<string, CtorMemoEntry>>();

/** Clear per-context constructor resolution memos. */
export function clearCppConstructorMemos(context: ResolutionContext): void {
  CPP_CTOR_OWNER_MEMO.delete(context);
}

export type CppConstructorOutcome =
  | { status: 'resolved'; match: ResolvedRef }
  | { status: 'discarded' }
  | { status: 'unresolved' };

export function isCppConstructorRef(ref: UnresolvedRef): boolean {
  return ref.language === 'cpp' && ref.referenceKind === 'calls' && /::[^:]+\/\d+$/.test(ref.referenceName);
}

/** Admissible argument counts of a constructor signature (either `(params)` or `Cls::Cls(params)`); null when it can't be read. */
function constructorShape(signature: string | undefined): { min: number; max: number; key: string } | null {
  if (!signature) return null;
  const open = signature.indexOf('(');
  const close = signature.lastIndexOf(')');
  if (open < 0 || close <= open) return null;
  const text = signature.slice(open + 1, close).trim();
  if (!text || text === 'void') return { min: 0, max: 0, key: '' };
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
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
    if ('(<[{'.includes(c)) depth++;
    if (')>]}'.includes(c)) depth--;
    if (c === ',' && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  if (depth !== 0 || quote) return null;
  parts.push(text.slice(start));
  if (parts.some((p) => /[<>]=|==|!=/.test(p))) return null;
  const variadic = parts.some((p) => p.includes('...'));
  const types = parts.map((p) => {
    let type = p.split('=')[0]!.trim();
    type = type.replace(/(.*[\s*&>])([A-Za-z_]\w*)$/, (whole, prefix: string, name: string) =>
      /^(?:void|bool|char|short|int|long|float|double|signed|unsigned|const|volatile)$/.test(name)
        || /^(?:const|volatile|struct|class|enum)\s*$/.test(prefix) ? whole : prefix);
    return type.replace(/\s+/g, '');
  });
  return {
    key: types.join(','),
    min: parts.filter((p) => !p.includes('=') && !p.includes('...')).length,
    max: variadic ? Infinity : parts.length,
  };
}

export function matchCppConstructorDetailed(
  ref: UnresolvedRef,
  context: ResolutionContext,
): CppConstructorOutcome {
  const match = ref.referenceName.match(CONSTRUCTOR_REF);
  if (!match) return { status: 'unresolved' };
  const [, rawType, ctorName, count] = match;
  let type = rawType!.replace(/^::/, '');
  if (type.split('::').pop() !== ctorName) return { status: 'unresolved' };
  const argc = Number(count);

  if (type.startsWith('std::') || CPP_CONSTRUCTOR_PRIMITIVE_TYPES.has(type)) {
    return { status: 'discarded' };
  }

  const caller = context.getNodeById?.(ref.fromNodeId);
  if (!rawType!.startsWith('::') && caller) {
    const headSep = type.indexOf('::');
    const head = headSep >= 0 ? type.slice(0, headSep) : type;
    if (head && cppTemplateParameters(caller, context).has(head)) {
      return { status: 'unresolved' };
    }
  }

  let scopes = rawType!.startsWith('::') ? [] : (caller?.qualifiedName.split('::') ?? []);
  if (!rawType!.startsWith('::')) {
    const aliased = resolveCppAliasedType(type, ref, context);
    if (aliased === null) {
      // Alias expanded to a non-class/primitive/pointer/function type.
      // Preserve `'unresolved'` only inside a template (could be `using Item = T;`).
      if (caller && cppTemplateParameters(caller, context).size > 0) {
        return { status: 'unresolved' };
      }
      return { status: 'discarded' };
    }
    if (aliased) {
      if (aliased.pointer) return { status: 'discarded' };
      type = [...aliased.target, ...aliased.rest].join('::');
      scopes = aliased.scope ? aliased.scope.split('::') : [];
      if (type.startsWith('std::') || CPP_CONSTRUCTOR_PRIMITIVE_TYPES.has(type)) {
        return { status: 'discarded' };
      }
    }
  }

  const name = type.split('::').pop()!;
  const candidates: string[] = [];
  for (let i = scopes.length; i > 0; i--) candidates.push(`${scopes.slice(0, i).join('::')}::${type}`);
  candidates.push(type);

  let memo = CPP_CTOR_OWNER_MEMO.get(context);
  if (!memo) {
    memo = new LRUCache<string, CtorMemoEntry>(32_768);
    CPP_CTOR_OWNER_MEMO.set(context, memo);
  }

  for (const qualified of candidates) {
    const memoKey = `${qualified}\0${argc}`;
    const cached = memo.get(memoKey);
    if (cached !== undefined) {
      if (cached === 'no-owner') continue;
      if (cached === 'no-ctor') return { status: 'discarded' };
      return {
        status: 'resolved',
        match: { original: ref, targetNodeId: cached.id, confidence: 0.9, resolvedBy: 'qualified-name' },
      };
    }

    const qNodes = context.getNodesByQualifiedName(qualified);
    const owners = qNodes.filter((n) => n.language === 'cpp' && (n.kind === 'class' || n.kind === 'struct'));
    if (owners.length === 0) {
      if (qNodes.some((n) => (n.language === 'cpp' || n.language === 'c') && n.kind === 'enum')) {
        memo.set(memoKey, 'no-ctor');
        return { status: 'discarded' };
      }
      memo.set(memoKey, 'no-owner');
      continue;
    }

    const constructors = context
      .getNodesByName(name)
      .filter((n) => n.language === 'cpp' && n.kind === 'method' && n.qualifiedName === `${qualified}::${name}`);
    if (constructors.length === 0 || constructors.some((n) => /\binitializer_list\b/.test(n.signature ?? ''))) {
      memo.set(memoKey, 'no-ctor');
      return { status: 'discarded' };
    }
    const overloads = new Map<string, { nodes: Node[]; min: number; max: number }>();
    let unreadable = false;
    for (const node of constructors) {
      const shape = constructorShape(node.signature);
      if (!shape) {
        unreadable = true;
        break;
      }
      const prior = overloads.get(shape.key);
      if (prior) {
        prior.nodes.push(node);
        prior.min = Math.min(prior.min, shape.min);
      } else {
        overloads.set(shape.key, { nodes: [node], min: shape.min, max: shape.max });
      }
    }
    if (unreadable) {
      memo.set(memoKey, 'no-ctor');
      return { status: 'discarded' };
    }
    const admitting = [...overloads.values()].filter((o) => o.min <= argc && argc <= o.max);
    if (admitting.length !== 1) {
      memo.set(memoKey, 'no-ctor');
      return { status: 'discarded' };
    }
    const definitions = admitting[0]!.nodes.filter((n) => !n.isDeclaration && !n.signature?.endsWith(';'));
    const targets = definitions.length > 0 ? definitions : admitting[0]!.nodes;
    if (targets.length !== 1) {
      memo.set(memoKey, 'no-ctor');
      return { status: 'discarded' };
    }
    const chosen = targets[0]!;
    memo.set(memoKey, chosen);
    return {
      status: 'resolved',
      match: { original: ref, targetNodeId: chosen.id, confidence: 0.9, resolvedBy: 'qualified-name' },
    };
  }
  return { status: 'unresolved' };
}

export function matchCppConstructor(ref: UnresolvedRef, context: ResolutionContext): ResolvedRef | null {
  const outcome = matchCppConstructorDetailed(ref, context);
  return outcome.status === 'resolved' ? outcome.match : null;
}
