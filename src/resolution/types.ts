/**
 * Reference Resolution Types
 *
 * Types for the reference resolution system.
 */

import { Language, Node, ReferenceKind } from '../types';

/**
 * An unresolved reference from extraction
 */
export interface UnresolvedRef {
  /**
   * `unresolved_refs.id` when loaded from SQLite. Database-backed resolution
   * deletes this exact row instead of every same-key sibling call site.
   */
  rowId?: number;
  /** ID of the source node containing the reference */
  fromNodeId: string;
  /** The name being referenced */
  referenceName: string;
  /** Type of reference */
  referenceKind: ReferenceKind;
  /** Line where reference occurs */
  line: number;
  /** Column where reference occurs */
  column: number;
  /** File path where reference occurs */
  filePath: string;
  /** Language of the source file */
  language: Language;
  /** Possible qualified names it might resolve to */
  candidates?: string[];
}

/**
 * A resolved reference
 */
export interface ResolvedRef {
  /** Original unresolved reference */
  original: UnresolvedRef;
  /** ID of the target node */
  targetNodeId: string;
  /** Confidence score (0-1) */
  confidence: number;
  /** How it was resolved */
  resolvedBy: 'exact-match' | 'import' | 'qualified-name' | 'framework' | 'fuzzy' | 'instance-method' | 'file-path' | 'function-ref';
}

/**
 * Result of resolution attempt
 */
export interface ResolutionResult {
  /** Successfully resolved references */
  resolved: ResolvedRef[];
  /** References that couldn't be resolved */
  unresolved: UnresolvedRef[];
  /** Intentionally pruned references (e.g. macro expansions / built-ins) to delete without creating edges */
  discarded?: UnresolvedRef[];
  /** Statistics */
  stats: {
    total: number;
    resolved: number;
    unresolved: number;
    discarded?: number;
    byMethod: Record<string, number>;
  };
  /** Non-file diagnostics from resolution/synthesis that callers must surface. */
  diagnostics?: ResolutionDiagnostic[];
}

/** A user-visible resolution diagnostic; errors mean the graph is incomplete. */
export interface ResolutionDiagnostic {
  message: string;
  severity: 'error' | 'warning';
  code: string;
}

/** Serializable project-wide C++ namespace-opening macro summary (persisted in metadata). */
export interface CppNamespaceMacrosSnapshot {
  openers: Array<[string, string[]]>;
  openerFns: string[];
  closers: Array<[string, number]>;
  aliases: Array<[string, string]>;
}

/**
 * Context for resolution - provides access to the graph
 */
export interface ResolutionContext {
  /**
   * True when `nodes` and source snapshots stay immutable for the duration of a
   * resolution pass (explicitly invalidated via `clearCaches()` between passes).
   * Allows `inferCppReceiverRawType` to safely memoize `auto` / range-for /
   * header / member-field receiver types per `(sourceKey, fromNodeId, receiver, declLine)`.
   */
  readonly immutableNodes?: boolean;
  /** Get all nodes in a file */
  getNodesInFile(filePath: string): Node[];
  /** Look up a single node by its ID. */
  getNodeById?(id: string): Node | null | undefined;
  /** Get all nodes by name */
  getNodesByName(name: string): Node[];
  /** O(1) negative check: returns true only when proven no node in the graph has this exact name. */
  isAbsentName?(name: string): boolean;
  /** Fast covering-index count of nodes sharing `name` (avoids hydrating mega-cardinality arrays). */
  countNodesByName?(name: string): number;
  /** Load cached project-wide C++ namespace-opening macros when macro evidence is clean. */
  getCppNamespaceMacrosSnapshot?(): CppNamespaceMacrosSnapshot | null;
  /** Persist project-wide C++ namespace-opening macros for future cold incremental syncs. */
  saveCppNamespaceMacrosSnapshot?(snapshot: CppNamespaceMacrosSnapshot): void;
  /**
   * Get the method nodes whose qualified owner matches `typeName`.
   * Optional for external/test contexts; production memoizes the exact
   * ref-independent filter without changing candidate order.
   */
  getMethodMatches?(typeName: string, methodName: string, language: Language): Node[];
  /** Get all nodes by qualified name */
  getNodesByQualifiedName(qualifiedName: string): Node[];
  /** O(1) membership test for whether any C/C++ class/struct/union has this exact qualifiedName. */
  hasCppClassQualifiedName?(qualifiedName: string): boolean;
  /** O(1) membership test for whether any C/C++ `namespace` node has this exact qualifiedName. */
  hasCppNamespaceQualifiedName?(qualifiedName: string): boolean;
  /** O(1) lookup for pure C/C++ namespace names and header-defined namespace qualifiedNames. */
  getCppPureHeaderNamespaces?(): { names: ReadonlySet<string>; headerQualifiedNames: ReadonlySet<string> };
  /** Indexed point-lookup counterpart for `getCppPureHeaderNamespaces().names` in incremental sync. */
  isCppPureNamespaceName?(name: string): boolean;
  /** Indexed point-lookup counterpart for `getCppPureHeaderNamespaces().headerQualifiedNames` in incremental sync. */
  isCppHeaderNamespaceQualified?(qualifiedName: string): boolean;
  /** Get all nodes of a kind */
  getNodesByKind(kind: Node['kind']): Node[];
  /** Stream all nodes of a kind without materializing an array */
  iterateNodesByKind?(kind: Node['kind']): IterableIterator<Node>;
  /** Lightweight C/C++ `#include` import rows (avoids hydrating full Node rows). */
  getCppIncludeNodes?(): Array<{
    id: string;
    name: string;
    filePath: string;
    language: Language;
    startLine: number;
    startColumn: number;
  }>;
  /** Stream lightweight C/C++ `#include` import rows in O(1) memory. */
  iterateCppIncludeNodes?(): IterableIterator<{
    id: string;
    name: string;
    filePath: string;
    language: Language;
    startLine: number;
    startColumn: number;
  }>;
  /** Already-resolved C/C++ file-to-file `#include` edges. */
  getCppIncludeEdges?(): Array<{ source: string; target: string }>;
  /** On-demand direct file->file `#include` targets for one file (small sync mode). */
  getCppDirectIncludeTargetsForFile?(filePath: string): string[];
  /** When true (full index / large resolve), build the full bitset include graph up front. */
  preferFullCppIncludeGraph?(): boolean;
  /** On-demand pending C/C++ `#include` rows for one file (small sync mode). */
  getCppPendingIncludesForFile?(filePath: string): Array<{
    id: string;
    name: string;
    filePath: string;
    language: Language;
    startLine: number;
    startColumn: number;
  }>;
  /** On-demand legacy C/C++ `import` nodes for one file (small sync mode). */
  getCppImportNodesForFile?(filePath: string): Array<{
    id: string;
    name: string;
    filePath: string;
    language: Language;
    startLine: number;
    startColumn: number;
  }>;
  /** Pending C/C++ `#include` directives from `unresolved_refs`. */
  iterateCppUnresolvedIncludes?(): IterableIterator<{
    id: string;
    name: string;
    filePath: string;
    language: Language;
    startLine: number;
    startColumn: number;
  }>;
  /** Point-lookup check for whether `name` is an indexed C/C++ `type_alias` name. */
  hasCppTypeAliasName?(name: string): boolean;
  /** Resolve an import / #include reference to its target file node */
  resolveImport?(ref: UnresolvedRef): ResolvedRef | null;
  /** Check if a file exists */
  fileExists(filePath: string): boolean;
  /** Read file content */
  readFile(filePath: string): string | null;
  /** Read file content for whole-project scans without evicting the hot file LRU. */
  scanFile?(filePath: string): string | null;
  /** Optional read-only lines of the same content readFile would return. */
  getFileLines?(filePath: string): readonly string[] | null;
  /** Pure declaration evidence for large C++ sources; null uses the ordinary line scan. */
  getCppReceiverDeclarations?(filePath: string, receiver: string): import('./cpp-receiver-index').CppReceiverDeclarations | null;
  /** Optional pure name tokenization cache; callers must not mutate results. */
  getNameWords?(name: string): readonly string[];
  /** O(1) superset check for C/C++ macro names to skip `isVisibleCppMacro` on plain calls. */
  hasCppFunctionMacroName?(name: string): boolean;
  /** Pure case-insensitive scoring tokens; preserves token order and duplicates. */
  getLowerNameWords?(name: string): readonly string[];
  /** Get project root */
  getProjectRoot(): string;
  /** Get all files */
  getAllFiles(): string[];
  /** Get nodes by lowercase name (O(1) lookup for fuzzy matching) */
  getNodesByLowerName(lowerName: string): Node[];
  /**
   * Direct supertypes of the type named `typeName` (same language): the classes
   * it extends and the interfaces / protocols / traits it implements/conforms to,
   * by simple name. Backed by the resolved `implements`/`extends` edges, so it is
   * normally populated afterward. C++ additionally validates pending inheritance
   * references so the initial and incremental passes see the same relation.
   * The conformance pass uses it to resolve a chained method defined
   * on a supertype the receiver type conforms to (e.g. a protocol-extension
   * method). Optional so external/test contexts compile without it.
   */
  getSupertypes?(typeName: string, language: Language): string[];
  /** Includes unresolved base clauses: an empty resolved list alone is not proof
   * that a C++ type has no inherited members. Optional contexts keep old fallback. */
  hasCppInheritance?(typeName: string): boolean;
  /** Get cached import mappings for a file */
  getImportMappings(filePath: string, language: Language): ImportMapping[];
  /**
   * Project import-path aliases (tsconfig/jsconfig `paths`). Returns
   * `null` when the project doesn't define any. Cached per resolver
   * instance — safe to call from any resolver code path. Optional so
   * existing test fixtures and external context implementations
   * compile without modification; production resolver implements it.
   */
  getProjectAliases?(): import('./path-aliases').AliasMap | null;
  /**
   * Go module info from `go.mod` at the project root. Returns `null`
   * when the project has no `go.mod` (non-Go projects, pre-modules
   * Go code, or projects whose modules live in subdirectories). Used
   * by the Go branch of import resolution to distinguish in-module
   * cross-package imports from third-party packages.
   */
  getGoModule?(): import('./go-module').GoModule | null;
  /**
   * Monorepo workspace member packages, keyed by declared package name.
   * Returns `null` for single-package repos (no `workspaces` field).
   * Lets the resolver treat `@scope/ui/sub` as a local import into the
   * member's directory instead of an external npm package (#629).
   */
  getWorkspacePackages?(): import('./workspace-packages').WorkspacePackages | null;
  /**
   * Re-exports declared by a file (`export { x } from './other'`,
   * `export * from './other'`). Empty array when the file has none.
   * Optional so older callers compile; the import resolver follows
   * re-export chains when this is provided.
   */
  getReExports?(filePath: string, language: Language): ReExport[];
  /**
   * List immediate subdirectories of `relativePath` (relative to the
   * project root). Returns an empty array when the path doesn't exist
   * or isn't a directory. Used by framework resolvers that need to
   * walk build-system metadata (e.g. Cargo workspace globs). Optional
   * so external context implementations and test fixtures compile
   * without modification.
   */
  listDirectories?(relativePath: string): string[];
  /**
   * C/C++ include search directories (relative to project root),
   * extracted from compile_commands.json or discovered by heuristic.
   * Used by resolveCppIncludePath to search -I directories when
   * relative resolution fails. Optional so existing callers compile.
   */
  getCppIncludeDirs?(): string[];
}

/**
 * Result of framework-specific file extraction.
 */
export interface FrameworkExtractionResult {
  /** Framework-specific nodes (e.g. routes) */
  nodes: Node[];
  /** Framework-specific unresolved references (e.g. route -> handler) */
  references: UnresolvedRef[];
}

/**
 * Framework-specific resolver
 */
export interface FrameworkResolver {
  /** Framework name */
  name: string;
  /** Languages this framework applies to. If omitted, applies to all languages. */
  languages?: Language[];
  /** Detect if project uses this framework (project-level, called once at startup) */
  detect(context: ResolutionContext): boolean;
  /** Resolve a reference using framework-specific patterns */
  resolve(ref: UnresolvedRef, context: ResolutionContext): ResolvedRef | null;
  /**
   * Opt a reference NAME through the resolver's name-exists pre-filter, even when
   * no node is named that. Needed for dynamic dispatch where the call target is
   * an attribute/descriptor, not a declared symbol (e.g. Django's
   * `self._iterable_class(...)`, React effect callbacks). Returning true lets the
   * ref reach `resolve()` instead of being dropped for having no name match.
   */
  claimsReference?(name: string): boolean;
  /**
   * Extract framework-specific nodes and references from a file.
   *
   * Returns route nodes, middleware nodes, etc., plus unresolved references
   * that link those nodes to handlers (view classes, controller methods,
   * included modules). Unresolved references flow into the normal resolution
   * pipeline; the framework's own `resolve()` is one of the strategies tried.
   */
  extract?(filePath: string, content: string): FrameworkExtractionResult;
  /**
   * Cross-file finalization pass, called once after all per-file extraction
   * completes (and again on every incremental sync). Used by frameworks where
   * a symbol's final representation depends on a sibling file the per-file
   * `extract()` never saw — e.g. NestJS's `RouterModule.register([...])`
   * sets route prefixes for controllers declared elsewhere.
   *
   * Implementations return route/etc. nodes with mutated fields (typically
   * `name`); the orchestrator persists each via `updateNode`. The node `id`
   * MUST be preserved so existing edges (route → handler, etc.) stay intact;
   * `qualifiedName` SHOULD be preserved so the pass stays idempotent — a
   * second run can recover the original in-file form from `qualifiedName`.
   */
  postExtract?(context: ResolutionContext): Node[];
}

/**
 * Import mapping from a file
 */
export interface ImportMapping {
  /** Local name used in the file */
  localName: string;
  /** Original exported name (may differ due to aliasing) */
  exportedName: string;
  /** Source module/path */
  source: string;
  /** Whether it's a default import */
  isDefault: boolean;
  /** Whether it's a namespace import (import * as X) */
  isNamespace: boolean;
  /** Resolved file path (if local) */
  resolvedPath?: string;
}

/**
 * Re-export from a file: `export { x } from './other'` or
 * `export * from './other'`. Used by the resolver to chase
 * symbols through barrel files.
 */
export type ReExport =
  | {
      kind: 'named';
      /** Name as exported by THIS file. */
      exportedName: string;
      /** Name in the upstream module (differs when renamed: `as`). */
      originalName: string;
      /** Module specifier of the upstream module. */
      source: string;
    }
  | {
      kind: 'wildcard';
      /** Module specifier of the upstream module. */
      source: string;
    };
