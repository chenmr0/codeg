import type { Edge, Language, Node, NodeKind } from '../types';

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
 * Defaults to `'globals'` (mutable file-scope vars + `g_*`/`s_*` globals + qualified + `&fn`).
 * Override with `'off'`/`'0'`/`'false'`/`'none'` or `'all'`/`'1'`/`'true'`/`'on'`.
 */
export function getCppBodyValueRefMode(
  raw: string | undefined = process.env.CODEGRAPH_CPP_BODY_VALUE_REFS,
): CppBodyValueRefMode {
  const normalized = raw?.trim().toLowerCase() ?? '';
  if (normalized === 'off' || normalized === '0' || normalized === 'false' || normalized === 'none') {
    return 'off';
  }
  if (normalized === 'all' || normalized === '1' || normalized === 'true' || normalized === 'on') {
    return 'all';
  }
  return 'globals';
}

/**
 * AST-level C/C++ type references (`struct`/`class`/`union` member types,
 * `typedef`/`using` targets, function-body local declaration types, casts,
 * `sizeof(T)`), emitted as `type_of` and persisted as deduplicated `references`
 * edges targeting concrete type definitions (including lowercase C structs/typedefs).
 *
 * Enabled by default; disable with `CODEGRAPH_CPP_TYPE_REFS=0|false|off|none`.
 */
export function isCppTypeRefsEnabled(
  raw: string | undefined = process.env.CODEGRAPH_CPP_TYPE_REFS,
): boolean {
  const normalized = raw?.trim().toLowerCase() ?? '';
  if (normalized === '0' || normalized === 'false' || normalized === 'off' || normalized === 'none') {
    return false;
  }
  return true;
}

/**
 * C/C++ leaf/non-structural node kinds whose `contains` edges are redundant
 * with `nodes(file_path, start_line)` / `qualified_name` and dominate edge
 * storage (300K–800K edges on OceanBase/MAME).
 *
 * Structural containment (`class/struct/interface -> method`, nested types,
 * `file -> function/class/struct`) is always preserved.
 */
export const CPP_LEAF_CONTAINS_TARGET_KINDS: ReadonlySet<string> = new Set([
  'import',
  'macro',
  'field',
  'enum_member',
  'constant',
  'variable',
  'type_alias',
]);

/**
 * C/C++ container source kinds whose outgoing `contains` edges are redundant
 * with `nodes.file_path` (`idx_nodes_file_path`) and `nodes.qualified_name` /
 * line ranges. Keeping only `class`/`struct`/`interface`/`union` containment
 * (methods & nested types) eliminates `file -> X` and `namespace -> X` edge
 * bloat while preserving `cppOverrideEdges`, `getClassesContainingMethod`,
 * and `getImpactRadius`.
 */
export const CPP_REDUNDANT_CONTAINS_SOURCE_KINDS: ReadonlySet<string> = new Set([
  'file',
  'namespace',
]);

/**
 * Batch 2.1 + 3.2: Skip persisting C/C++ redundant `contains` edges (targets in
 * `import`/`macro`/`field`/`enum_member`/`constant`/`variable`/`type_alias`,
 * plus `file -> *` and `namespace -> *` sources) into SQLite while keeping
 * in-memory `extractFromSource()` and `class/struct -> method` intact.
 *
 * Enabled by default; disable with `CODEGRAPH_PRUNE_LEAF_CONTAINS=0|false|off|none`.
 */
export function isPruneLeafContainsEnabled(
  raw: string | undefined = process.env.CODEGRAPH_PRUNE_LEAF_CONTAINS,
): boolean {
  const normalized = raw?.trim().toLowerCase() ?? '';
  if (normalized === '0' || normalized === 'false' || normalized === 'off' || normalized === 'none') {
    return false;
  }
  return true;
}

/**
 * Batch 3.3: Skip persisting C/C++ `kind = 'import'` pseudo-nodes into SQLite
 * (file-to-file `#include` dependencies are represented by `imports` edges and
 * pending `unresolved_refs`, avoiding ~7% node/FTS/vocab bloat). In-memory
 * `extractFromSource()` remains untouched.
 *
 * Enabled by default; disable with `CODEGRAPH_PRUNE_IMPORT_NODES=0|false|off|none`.
 */
export function isPruneImportNodesEnabled(
  raw: string | undefined = process.env.CODEGRAPH_PRUNE_IMPORT_NODES,
): boolean {
  const normalized = raw?.trim().toLowerCase() ?? '';
  if (normalized === '0' || normalized === 'false' || normalized === 'off' || normalized === 'none') {
    return false;
  }
  return true;
}

/**
 * Filter extracted nodes for persistence: when `CODEGRAPH_PRUNE_IMPORT_NODES`
 * is enabled, omit C/C++ `kind = 'import'` pseudo-nodes (`#include` edges still
 * attach directly to the enclosing `file` node).
 */
export function filterPersistedExtractionNodes(
  language: Language,
  nodes: readonly Node[],
): Node[] {
  if (nodes.length === 0) return [];
  if ((language === 'c' || language === 'cpp') && isPruneImportNodesEnabled()) {
    return nodes.filter((n) => n.kind !== 'import');
  }
  return nodes as Node[];
}

/**
 * Filter extracted edges for persistence: keep only edges whose endpoints
 * exist in `nodes`, and when `CODEGRAPH_PRUNE_LEAF_CONTAINS` is enabled, omit
 * C/C++ `contains` edges pointing at leaf/non-structural node kinds or coming
 * from `file`/`namespace` containers (derivable via `idx_nodes_file_path`).
 */
export function filterPersistedExtractionEdges(
  language: Language,
  nodes: readonly Node[],
  edges: readonly Edge[],
): Edge[] {
  if (edges.length === 0) return [];
  const pruneLeaf =
    (language === 'c' || language === 'cpp') && isPruneLeafContainsEnabled();
  if (!pruneLeaf) {
    const insertedIds = new Set(nodes.map((n) => n.id));
    return edges.filter((e) => insertedIds.has(e.source) && insertedIds.has(e.target));
  }
  const kindById = new Map<string, NodeKind>();
  for (const n of nodes) kindById.set(n.id, n.kind);
  const out: Edge[] = [];
  for (const edge of edges) {
    const sourceKind = kindById.get(edge.source);
    if (sourceKind === undefined) continue;
    const targetKind = kindById.get(edge.target);
    if (targetKind === undefined) continue;
    if (
      edge.kind === 'contains' &&
      (CPP_LEAF_CONTAINS_TARGET_KINDS.has(targetKind) ||
        CPP_REDUNDANT_CONTAINS_SOURCE_KINDS.has(sourceKind))
    ) {
      continue;
    }
    out.push(edge);
  }
  return out;
}

/**
 * Batch 2.2a: Deduplicate repeated C/C++ `(source, target, kind)` edges for
 * `calls`, `references`, and `instantiates` (keeping the first call-site's
 * `(line, column)` and metadata). Eliminates 14%–21% duplicate edge bloat.
 *
 * Enabled by default; disable with `CODEGRAPH_DEDUP_EDGES=0|false|off|none`.
 */
export function isDedupEdgesEnabled(
  raw: string | undefined = process.env.CODEGRAPH_DEDUP_EDGES,
): boolean {
  const normalized = raw?.trim().toLowerCase() ?? '';
  if (normalized === '0' || normalized === 'false' || normalized === 'off' || normalized === 'none') {
    return false;
  }
  return true;
}

/**
 * Batch 2.2c: Restrict C/C++ plain `references` edges away from noisy
 * `macro`, `enum_member`, and `constant` targets (while keeping `function_ref`
 * and type/callable/variable/field references intact).
 *
 * Enabled by default; disable with `CODEGRAPH_REF_TARGET_GATE=0|false|off|none`.
 */
export function isRefTargetGateEnabled(
  raw: string | undefined = process.env.CODEGRAPH_REF_TARGET_GATE,
): boolean {
  const normalized = raw?.trim().toLowerCase() ?? '';
  if (normalized === '0' || normalized === 'false' || normalized === 'off' || normalized === 'none') {
    return false;
  }
  return true;
}

export type CppTemplateArgsMode = 'auto' | 'on' | 'off';

/**
 * Max C++ file count where `cppTemplateArgs` runs automatically under `'auto'`
 * mode. Small/medium repos (and all unit tests) run it in milliseconds; huge
 * repos (>2,000 C++ files such as OceanBase/MAME, where it spends 11–44s for
 * ~0.1% heuristic edges) skip it unless opted in via `CODEGRAPH_CPP_TEMPLATE_ARGS=on`.
 */
export const CPP_TEMPLATE_ARGS_AUTO_MAX_FILES = 2_000;

/**
 * Batch 2.3: Control the `cppTemplateArgs` whole-graph synthesis pass.
 * - Default (`auto`): enabled when C++ file count <= 2,000, skipped above.
 * - `on` / `1` / `true`: always run.
 * - `off` / `0` / `false` / `none`: always skip.
 */
export function getCppTemplateArgsMode(
  raw: string | undefined = process.env.CODEGRAPH_CPP_TEMPLATE_ARGS,
): CppTemplateArgsMode {
  const normalized = raw?.trim().toLowerCase() ?? '';
  if (normalized === 'on' || normalized === '1' || normalized === 'true' || normalized === 'all') {
    return 'on';
  }
  if (normalized === 'off' || normalized === '0' || normalized === 'false' || normalized === 'none') {
    return 'off';
  }
  return 'auto';
}

/** Stable fingerprint combining all extraction/resolution pruning switches. */
export function getPruningScopeKey(): string {
  return (
    `pm=${isPruneMacroCallsEnabled() ? '1' : '0'}` +
    `;cg=${isCallTargetGateEnabled() ? '1' : '0'}` +
    `;bvr=${getCppBodyValueRefMode()}` +
    `;lc=${isPruneLeafContainsEnabled() ? '1' : '0'}` +
    `;pi=${isPruneImportNodesEnabled() ? '1' : '0'}` +
    `;de=${isDedupEdgesEnabled() ? '1' : '0'}` +
    `;rg=${isRefTargetGateEnabled() ? '1' : '0'}` +
    `;ta=${getCppTemplateArgsMode()}` +
    `;tr=${isCppTypeRefsEnabled() ? '1' : '0'}`
  );
}
