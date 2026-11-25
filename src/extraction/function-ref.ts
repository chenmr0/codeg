/**
 * Function-as-value capture for C/C++ — registration-linking for callbacks.
 *
 * A function name used as a VALUE — passed as a call argument
 * (`register_handler(target_cb)`, `signal(SIGINT, handler)`), assigned to a
 * field or function pointer (`o->cb = target_cb`), placed in a struct
 * initializer (`{ .recv_cb = my_cb }`), or listed in a function table
 * (`static cb_t table[] = { cb_a, cb_b }`) — is captured as a `function_ref`
 * candidate, gated at end-of-file extraction, and resolved by `matchFunctionRef`
 * into a `references` edge with `metadata.fnRef = true`.
 */
import type { Node as SyntaxNode } from 'web-tree-sitter';
import { getNodeText, getChildByField } from './tree-sitter-helpers';

export interface FnRefCandidate {
  name: string;
  line: number;
  column: number;
  mode: CaptureMode;
  /** True when written as an explicit reference form (`&fn`, `&Cls::method`). */
  explicitRef: boolean;
}

export type CaptureMode = 'args' | 'rhs' | 'value' | 'list' | 'varinit';

export interface CaptureRule {
  mode: CaptureMode;
  field?: string;
}

export interface FnRefSpec {
  idTypes: Set<string>;
  dispatch: Map<string, CaptureRule>;
  unwrap?: Map<string, string | null>;
  ungatedModes?: Set<CaptureMode>;
  addressOfOnly?: boolean;
}

const NAME_STOPLIST = new Set([
  'this', 'self', 'super', 'null', 'nil', 'true', 'false', 'undefined', 'new', 'NULL', 'nullptr', 'None',
]);

function cFamilySpec(extra?: { addressOfOnly?: boolean }): FnRefSpec {
  return {
    idTypes: new Set(['identifier']),
    dispatch: new Map<string, CaptureRule>([
      ['argument_list', { mode: 'args' }],
      ['assignment_expression', { mode: 'rhs', field: 'right' }],
      ['init_declarator', { mode: 'varinit', field: 'value' }],
      ['initializer_list', { mode: 'list' }],
      ['initializer_pair', { mode: 'value', field: 'value' }],
    ]),
    unwrap: new Map([['pointer_expression', 'argument']]),
    ungatedModes: new Set<CaptureMode>(['value', 'list']),
    addressOfOnly: extra?.addressOfOnly,
  };
}

export const FN_REF_SPECS: Partial<Record<string, FnRefSpec>> = {
  c: cFamilySpec(),
  cpp: cFamilySpec({ addressOfOnly: true }),
};

interface NormalizedRef {
  name: string;
  node: SyntaxNode;
  explicitRef: boolean;
}

export function captureFnRefCandidates(
  node: SyntaxNode,
  rule: CaptureRule,
  spec: FnRefSpec,
  source: string,
): FnRefCandidate[] {
  const valueNodes: SyntaxNode[] = [];
  if (rule.mode === 'args' || rule.mode === 'list') {
    for (let i = 0; i < node.namedChildCount; i++) {
      const child = node.namedChild(i);
      if (child) valueNodes.push(child);
    }
  } else {
    const val = rule.field
      ? getChildByField(node, rule.field)
      : node.namedChild(node.namedChildCount - 1);
    if (val) valueNodes.push(val);
  }
  if (valueNodes.length === 0) return [];

  // Skip self-assignment noise `x->foo = foo` in rhs mode.
  let lhsName: string | null = null;
  if (rule.mode === 'rhs') {
    const left = getChildByField(node, 'left') ?? node.namedChild(0);
    if (left) {
      const lastId = left.type === 'field_expression'
        ? getChildByField(left, 'field')
        : left.type === 'identifier' ? left : null;
      if (lastId) lhsName = getNodeText(lastId, source).trim();
    }
  }

  const out: FnRefCandidate[] = [];
  for (const val of valueNodes) {
    for (const ref of normalizeValue(val, spec, source, 0, false)) {
      if (!ref.name || ref.name.length < 2 || NAME_STOPLIST.has(ref.name)) continue;
      if (lhsName && !ref.explicitRef && ref.name === lhsName) continue;
      out.push({
        name: ref.name,
        line: ref.node.startPosition.row + 1,
        column: ref.node.startPosition.column,
        mode: rule.mode,
        explicitRef: ref.explicitRef,
      });
    }
  }
  return out;
}

function normalizeValue(
  node: SyntaxNode,
  spec: FnRefSpec,
  source: string,
  depth: number,
  explicitRef: boolean,
): NormalizedRef[] {
  if (depth > 4) return [];
  const type = node.type;

  if (spec.idTypes.has(type)) {
    return [{ name: getNodeText(node, source).trim(), node, explicitRef }];
  }

  // Unwrap C/C++ cast expressions `(cb_t)fn` or `reinterpret_cast<...>(&fn)`? Keep simple C casts.
  if (type === 'cast_expression') {
    const value = getChildByField(node, 'value');
    return value ? normalizeValue(value, spec, source, depth + 1, explicitRef) : [];
  }
  if (type === 'parenthesized_expression') {
    const inner = node.namedChild(0);
    return inner ? normalizeValue(inner, spec, source, depth + 1, explicitRef) : [];
  }

  const unwrapField = spec.unwrap?.get(type);
  if (spec.unwrap?.has(type)) {
    // Only `&x` (address-of), never `*x` (dereference).
    if (type === 'pointer_expression' && node.child(0)?.type !== '&') return [];
    const inner = unwrapField ? getChildByField(node, unwrapField) : node.namedChild(0);
    if (!inner) return [];
    if (inner.type === 'qualified_identifier') {
      const text = getNodeText(inner, source).trim().replace(/^::/, '');
      return /^[A-Za-z_][\w:]*$/.test(text) ? [{ name: text, node: inner, explicitRef: true }] : [];
    }
    return normalizeValue(inner, spec, source, depth + 1, true);
  }

  return [];
}
