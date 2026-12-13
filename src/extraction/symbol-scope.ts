import type { NodeKind } from '../types';

export const OPTIONAL_SYMBOL_KINDS = [
  'macro',
  'field',
  'enum_member',
  'type_alias',
] as const;

export type OptionalSymbolKind = (typeof OPTIONAL_SYMBOL_KINDS)[number];

const OPTIONAL_KIND_SET: ReadonlySet<string> = new Set(OPTIONAL_SYMBOL_KINDS);

/**
 * Resolve which optional symbol kinds (`macro`, `field`, `enum_member`, `type_alias`)
 * are enabled for indexing via `CODEGRAPH_INDEX_OPTIONAL_SYMBOLS`.
 *
 * - Default (unset, empty, `1`, `true`, `all`, `on`): all four enabled
 *   (preserves 100% symbol coverage and C++ field-type resolution).
 * - `0`, `false`, `none`, `off`: none enabled.
 * - Comma-separated list (e.g. `field,enum_member`): only listed optional kinds enabled.
 */
export function getEnabledOptionalSymbolKinds(
  raw: string | undefined = process.env.CODEGRAPH_INDEX_OPTIONAL_SYMBOLS,
): ReadonlySet<OptionalSymbolKind> {
  const normalized = raw?.trim().toLowerCase() ?? '';
  if (!normalized || normalized === '1' || normalized === 'true' || normalized === 'all' || normalized === 'on') {
    return ALL_OPTIONAL_KINDS;
  }
  if (normalized === '0' || normalized === 'false' || normalized === 'none' || normalized === 'off') {
    return EMPTY_OPTIONAL_KINDS;
  }
  const enabled = new Set<OptionalSymbolKind>();
  for (const part of normalized.split(',')) {
    const token = part.trim();
    if (OPTIONAL_KIND_SET.has(token)) {
      enabled.add(token as OptionalSymbolKind);
    }
  }
  return enabled;
}

const EMPTY_OPTIONAL_KINDS: ReadonlySet<OptionalSymbolKind> = new Set();
const ALL_OPTIONAL_KINDS: ReadonlySet<OptionalSymbolKind> = new Set(OPTIONAL_SYMBOL_KINDS);

/** True when `kind` should be materialized as a graph node. */
export function isSymbolKindEnabled(
  kind: NodeKind,
  raw: string | undefined = process.env.CODEGRAPH_INDEX_OPTIONAL_SYMBOLS,
): boolean {
  if (!OPTIONAL_KIND_SET.has(kind)) return true;
  return getEnabledOptionalSymbolKinds(raw).has(kind as OptionalSymbolKind);
}

/** Stable fingerprint key for index policy / worker env propagation. */
export function getSymbolScopeKey(
  raw: string | undefined = process.env.CODEGRAPH_INDEX_OPTIONAL_SYMBOLS,
): string {
  const enabled = getEnabledOptionalSymbolKinds(raw);
  if (enabled.size === 0) return 'none';
  if (enabled.size === OPTIONAL_SYMBOL_KINDS.length) return 'all';
  return OPTIONAL_SYMBOL_KINDS.filter((kind) => enabled.has(kind)).join(',');
}

/**
 * Part 1: Prune C/C++ macro expansion calls, C++ cast/operator keywords, and
 * built-in/external calls by cleanly deleting them from `unresolved_refs`
 * instead of emitting `calls -> macro` edges or retaining dead `failed` rows.
 *
 * Enabled by default; disable with `CODEGRAPH_PRUNE_MACRO_CALLS=0|false|off|none`.
 */
export function isPruneMacroCallsEnabled(
  raw: string | undefined = process.env.CODEGRAPH_PRUNE_MACRO_CALLS,
): boolean {
  const normalized = raw?.trim().toLowerCase() ?? '';
  if (normalized === '0' || normalized === 'false' || normalized === 'off' || normalized === 'none') {
    return false;
  }
  return true;
}

/**
 * Part 2: Restrict C/C++ `calls` edge resolution targets to callable/constructible
 * symbol kinds (`function`, `method`, `class`, `struct`, `union`, `type_alias`),
 * preventing `calls -> constant/variable/enum_member/field/macro/namespace/import`.
 *
 * Enabled by default; disable with `CODEGRAPH_CALL_TARGET_GATE=0|false|off|none`.
 */
export function isCallTargetGateEnabled(
  raw: string | undefined = process.env.CODEGRAPH_CALL_TARGET_GATE,
): boolean {
  const normalized = raw?.trim().toLowerCase() ?? '';
  if (normalized === '0' || normalized === 'false' || normalized === 'off' || normalized === 'none') {
    return false;
  }
  return true;
}

export type CppBodyValueRefMode = 'all' | 'globals' | 'off';

/**
 * Part 3: Control C/C++ bare identifier `references` extracted inside function
 * bodies (`OB_SUCCESS`, `is_inited_`, `WARN`, `g_*`, file-scope vars). Qualified
 * `Scope::Name` identifiers and explicit `function_ref` (`&fn`) always stay ON.
 *
 * Defaults to `'off'` (qualified + `&fn` only). Opt in to `'globals'` or `'all'`/`'1'`/`'true'`/`'on'`.
 */
export function getCppBodyValueRefMode(
  raw: string | undefined = process.env.CODEGRAPH_CPP_BODY_VALUE_REFS,
): CppBodyValueRefMode {
  const normalized = raw?.trim().toLowerCase() ?? '';
  if (normalized === 'all' || normalized === '1' || normalized === 'true' || normalized === 'on') {
    return 'all';
  }
  if (normalized === 'globals') {
    return 'globals';
  }
  return 'off';
}

/** Stable fingerprint combining all extraction/resolution pruning switches. */
export function getPruningScopeKey(): string {
  return `pm=${isPruneMacroCallsEnabled() ? '1' : '0'};cg=${isCallTargetGateEnabled() ? '1' : '0'};bvr=${getCppBodyValueRefMode()}`;
}
