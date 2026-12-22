/**
 * Database Queries
 *
 * Prepared statements for CRUD operations on the knowledge graph.
 */

import { SqliteDatabase, SqliteStatement } from './sqlite-adapter';
import picomatch from 'picomatch';
import { createHash, randomUUID } from 'crypto';
import { gzipSync, gunzipSync } from 'zlib';
import * as fs from 'fs';
import * as path from 'path';
import {
  Node,
  Edge,
  FileRecord,
  UnresolvedReference,
  SavedCrossFileEdge,
  NodeKind,
  EdgeKind,
  Language,
  GraphStats,
  SearchOptions,
  SearchResult,
  ReferenceSite,
  ReferenceSiteOptions,
  ReferenceSitePage,
} from '../types';
import { safeJsonParse } from '../utils';
import {
  comparePathSimilarity,
  comparePathSimilarityScores,
  kindBonus,
  nameMatchBonus,
  scorePathRelevance,
  scorePathSimilarity,
} from '../search/query-utils';
import { parseQuery, boundedEditDistance } from '../search/query-parser';
import {
  canonicalQualifiedName,
  isQualifiedSymbol,
  lastQualifierPart,
  matchesSymbol,
} from '../search/symbol-match';
import { isGeneratedFile } from '../extraction/generated-detection';
import { detectGeneratedFile } from '../upstream-explore/extraction/generated-detection';
import {
  isCppOverloadGroupEligible,
  isFunctionLikeMacro,
  type CppOverloadEligibilityNode,
} from '../resolution/cpp-overload';
import { splitIdentifierSegments } from '../upstream-explore/search/identifier-segments';

/**
 * Path-only heuristic for files that should not be candidates for
 * "dominant file" detection: test/spec files and tool-generated files.
 * Generated files (`*.pb.go`, `*.pulsar.go`, mock outputs, …) often
 * have huge in-file edge counts that dwarf the real source — etcd's
 * `rpc.pb.go` has 4× the in-file edges of `server.go`.
 */
function isLowValueFile(filePath: string): boolean {
  const lp = filePath.toLowerCase();
  return (
    /(?:^|\/)(tests?|__tests?__|spec)\//.test(lp) ||
    /_test\.go$/.test(lp) ||
    /(?:^|\/)test_[^/]+\.py$/.test(lp) ||
    /_test\.py$/.test(lp) ||
    /_spec\.rb$/.test(lp) ||
    /_test\.rb$/.test(lp) ||
    /\.(test|spec)\.[jt]sx?$/.test(lp) ||
    /(test|spec|tests)\.(java|kt|scala)$/.test(lp) ||
    /(tests?|spec)\.cs$/.test(lp) ||
    /tests?\.swift$/.test(lp) ||
    /_test\.dart$/.test(lp) ||
    isGeneratedFile(filePath)
  );
}

const SQLITE_PARAM_CHUNK_SIZE = 500;
/** Keep SQL candidate filtering and resolver validation on the same kind set. */
export const SUPERTYPE_NODE_KINDS: readonly Node['kind'][] = [
  'class', 'struct', 'interface', 'trait', 'protocol', 'enum',
];

/** Bounds rows, not just SQL parameters, for incremental reference resolution. */
export const SCOPED_REFERENCE_BATCH_SIZE = 10000;

export interface PendingReferenceFileChunk {
  filePaths: string[];
  total: number;
  maxRowId: number;
}

export interface PendingReferenceCursor {
  filePath: string;
  rowId: number;
}

/**
 * Database row types (snake_case from SQLite)
 */
interface NodeRow {
  id: string;
  kind: string;
  name: string;
  qualified_name: string;
  file_path: string;
  language: string;
  start_line: number;
  end_line: number;
  start_column: number;
  end_column: number;
  docstring: string | null;
  signature: string | null;
  visibility: string | null;
  is_exported: number;
  is_async: number;
  is_static: number;
  is_abstract: number;
  is_declaration: number;
  decorators: string | null;
  type_parameters: string | null;
  return_type: string | null;
  updated_at: number;
}

interface EdgeRow {
  id: number;
  source: string;
  target: string;
  kind: string;
  metadata: string | null;
  line: number | null;
  col: number | null;
  provenance: string | null;
}

interface FileRow {
  path: string;
  content_hash: string;
  language: string;
  size: number;
  modified_at: number;
  indexed_at: number;
  node_count: number;
  errors: string | null;
}

interface UnresolvedRefRow {
  id: number;
  from_node_id: string;
  reference_name: string;
  reference_kind: string;
  line: number;
  col: number;
  candidates: string | null;
  file_path: string;
  language: string;
  status: string;
  name_tail: string;
}

/** Stable snapshot of one failed-reference name selected for retry. */
export interface FailedReferenceRetryGroup {
  nameTail: string;
  total: number;
  maxRowId: number;
}

/** Failed references matching symbols contributed by changed files. */
export interface FailedReferenceRetryPlan {
  groups: FailedReferenceRetryGroup[];
  total: number;
  skippedGroups?: number;
  skippedRefs?: number;
}

/** Last qualified segment that can match a newly-added plain node name. */
function referenceNameTail(referenceName: string): string {
  const separator = Math.max(referenceName.lastIndexOf('.'), referenceName.lastIndexOf(':'));
  return separator >= 0 ? referenceName.slice(separator + 1) : referenceName;
}

/**
 * Convert database row to Node object
 */
function rowToNode(row: NodeRow): Node {
  return {
    id: row.id,
    kind: row.kind as NodeKind,
    name: row.name,
    qualifiedName: row.qualified_name,
    filePath: row.file_path,
    language: row.language as Language,
    startLine: row.start_line,
    endLine: row.end_line,
    startColumn: row.start_column,
    endColumn: row.end_column,
    docstring: row.docstring ?? undefined,
    signature: row.signature ?? undefined,
    visibility: row.visibility as Node['visibility'],
    isExported: row.is_exported === 1,
    isAsync: row.is_async === 1,
    isStatic: row.is_static === 1,
    isAbstract: row.is_abstract === 1,
    isDeclaration: row.is_declaration === 1,
    decorators: row.decorators ? safeJsonParse(row.decorators, undefined) : undefined,
    typeParameters: row.type_parameters ? safeJsonParse(row.type_parameters, undefined) : undefined,
    returnType: row.return_type ?? undefined,
    updatedAt: row.updated_at,
  };
}

/**
 * Convert database row to Edge object
 */
function rowToEdge(row: EdgeRow): Edge {
  return {
    source: row.source,
    target: row.target,
    kind: row.kind as EdgeKind,
    metadata: row.metadata ? safeJsonParse(row.metadata, undefined) : undefined,
    line: row.line ?? undefined,
    column: row.col ?? undefined,
    provenance: row.provenance as Edge['provenance'],
  };
}

/**
 * Convert database row to FileRecord object
 */
function rowToFileRecord(row: FileRow): FileRecord {
  return {
    path: row.path,
    contentHash: row.content_hash,
    language: row.language as Language,
    size: row.size,
    modifiedAt: row.modified_at,
    indexedAt: row.indexed_at,
    nodeCount: row.node_count,
    errors: row.errors ? safeJsonParse(row.errors, undefined) : undefined,
  };
}

/**
 * Preserve relevance as the primary search order while making equal-score
 * results stable. Definitions precede declarations so callers that select the
 * first exact-name hit do not accidentally inspect a prototype with no edges.
 */
function compareSearchResultsDeterministically(a: SearchResult, b: SearchResult): number {
  if (a.score !== b.score) return b.score - a.score;

  const declarationOrder =
    Number(a.node.isDeclaration === true) - Number(b.node.isDeclaration === true);
  if (declarationOrder !== 0) return declarationOrder;

  const lengthOrder = a.node.name.length - b.node.name.length;
  if (lengthOrder !== 0) return lengthOrder;

  const textFields: Array<[string, string]> = [
    [a.node.name, b.node.name],
    [a.node.qualifiedName ?? a.node.name, b.node.qualifiedName ?? b.node.name],
    [a.node.kind, b.node.kind],
    [a.node.filePath, b.node.filePath],
  ];
  for (const [left, right] of textFields) {
    if (left < right) return -1;
    if (left > right) return 1;
  }

  const lineOrder = (a.node.startLine ?? 0) - (b.node.startLine ?? 0);
  if (lineOrder !== 0) return lineOrder;

  const columnOrder = (a.node.startColumn ?? 0) - (b.node.startColumn ?? 0);
  if (columnOrder !== 0) return columnOrder;

  if (a.node.id < b.node.id) return -1;
  if (a.node.id > b.node.id) return 1;
  return 0;
}

function compareNodesDeterministically(a: Node, b: Node): number {
  return compareSearchResultsDeterministically(
    { node: a, score: 0 },
    { node: b, score: 0 }
  );
}

/** Compile the public SearchOptions path globs once per query. */
function createSearchPathMatcher(
  includePatterns: string[] = [],
  excludePatterns: string[] = []
): ((filePath: string) => boolean) | undefined {
  const normalizePattern = (pattern: string) => pattern.trim().replace(/\\/g, '/');
  const compilePattern = (pattern: string) => picomatch(
    pattern.includes('/') ? pattern : `**/${pattern}`,
    { dot: true, nocase: true }
  );
  const includes = includePatterns
    .map(normalizePattern)
    .filter(Boolean)
    .map(compilePattern);
  const excludes = excludePatterns
    .map(normalizePattern)
    .filter(Boolean)
    .map(compilePattern);
  if (includes.length === 0 && excludes.length === 0) return undefined;

  return (filePath: string): boolean => {
    const normalized = filePath.replace(/\\/g, '/');
    if (includes.length > 0 && !includes.some((matches) => matches(normalized))) return false;
    return !excludes.some((matches) => matches(normalized));
  };
}

function nodeContainsLine(node: Node, line: number | undefined): boolean {
  if (line === undefined) return true;
  return node.startLine <= line && (node.endLine ?? node.startLine) >= line;
}

function deterministicNodeOrderSql(tableAlias = ''): string {
  const column = (name: string) => `${tableAlias}${name}`;
  return [
    `${column('is_declaration')} ASC`,
    `length(${column('name')}) ASC`,
    `${column('name')} ASC`,
    `${column('qualified_name')} ASC`,
    `${column('kind')} ASC`,
    `${column('file_path')} ASC`,
    `${column('start_line')} ASC`,
    `${column('start_column')} ASC`,
    `${column('id')} ASC`,
  ].join(', ');
}

/** File metadata observed around a read whose content still matches the index. */
export interface UnchangedFileStatUpdate {
  path: string;
  contentHash: string;
  previousSize: number;
  previousModifiedAt: number;
  indexedAt: number;
  size: number;
  modifiedAt: number;
}

/** Conservative admission work; this is not a SQLite WAL-byte prediction. */
export interface RemovalCost {
  nodes: number;
  workRows: number;
  payloadBytes: number;
}

/** Query builder for the knowledge graph database. */
export class QueryBuilder {
  private db: SqliteDatabase;

  // Project-name tokens (go.mod / package.json / repo dir), normalized. A query
  // word matching one is dropped from path-relevance scoring — it names the
  // whole project, not a symbol, so it carries no discriminative signal (#720).
  // Set once by the CodeGraph instance; empty by default (no down-weighting).
  private projectNameTokens: Set<string> = new Set();

  // Node cache for frequently accessed nodes (LRU-style, max 1000 entries)
  private nodeCache: Map<string, Node> = new Map();
  private readonly maxCacheSize = 1000;
  // Reader connections can outlive commits made by another connection/process.
  // data_version is connection-local and follows SQLite's read-transaction view;
  // never compare it between two different connections.
  private externalCacheVersion: number | undefined;
  private externalCacheEpoch = 0;

  /**
   * Swap the underlying SQLite connection (used when read-only resolver workers
   * reopen their connection to release WAL checkpoint read marks). Prepared
   * statements are cleared and re-prepared lazily; in-memory caches survive.
   */
  rebind(db: SqliteDatabase): void {
    this.db = db;
    this.stmts = {};
    this.batchStmts.clear();
    this.edgeQueryStmts.clear();
    this.scopedRefStmts.clear();
    this.stageSynthBatchStmt = null;
  }

  /** Independent consumers must not lose invalidation when a node lookup probes first. */
  getExternalCacheEpoch(): number { return this.externalCacheEpoch; }

  enableExternalCacheInvalidation(): void {
    this.clearCache();
    this.externalCacheVersion = Number(this.db.pragma('data_version', { simple: true }));
  }

  invalidateExternalCaches(): boolean {
    if (this.externalCacheVersion === undefined) return false;
    const version = Number(this.db.pragma('data_version', { simple: true }));
    if (version === this.externalCacheVersion) return false;
    this.clearCache();
    this.externalCacheVersion = version;
    this.externalCacheEpoch++;
    return true;
  }

  // Prepared statements (lazily initialized)
  private stmts: {
    insertNode?: SqliteStatement;
    updateNode?: SqliteStatement;
    deleteNode?: SqliteStatement;
    deleteNodesByFile?: SqliteStatement;
    getNodeById?: SqliteStatement;
    getNodesByFile?: SqliteStatement;
    hasMacrosInFile?: SqliteStatement;
    getNodesByKind?: SqliteStatement;
    getCppIncludeNodes?: SqliteStatement;
    getClassesContainingMethod?: SqliteStatement;
    insertEdge?: SqliteStatement;
    upsertFile?: SqliteStatement;
    refreshUnchangedFileStats?: SqliteStatement;
    deleteEdgesBySource?: SqliteStatement;
    deleteEdgesByTarget?: SqliteStatement;
    getEdgesBySource?: SqliteStatement;
    getEdgesByTarget?: SqliteStatement;
    insertFile?: SqliteStatement;
    updateFile?: SqliteStatement;
    deleteFile?: SqliteStatement;
    getFileByPath?: SqliteStatement;
    getAllFiles?: SqliteStatement;
    insertUnresolved?: SqliteStatement;
    deleteUnresolvedByNode?: SqliteStatement;
    getUnresolvedByName?: SqliteStatement;
    getPendingSupertypes?: SqliteStatement;
    getNodesByName?: SqliteStatement;
    countNodesByName?: SqliteStatement;
    getNodesByQualifiedNameExact?: SqliteStatement;
    getSupertypeNodesByName?: SqliteStatement;
    getSupertypeNodesByQualifiedName?: SqliteStatement;
    getNodesByLowerName?: SqliteStatement;
    getUnresolvedCount?: SqliteStatement;
    getUnresolvedBatch?: SqliteStatement;
    getUnresolvedBatchAfter?: SqliteStatement;
    getFailedRetryBatch?: SqliteStatement;
    deleteRefsByRowIdsFull?: SqliteStatement;
    markRefFailedByRowId?: SqliteStatement;
    getAllFilePaths?: SqliteStatement;
    getAllNodeNames?: SqliteStatement;
    hasNodeName?: SqliteStatement;
    getDominantFile?: SqliteStatement;
    getTopRouteFile?: SqliteStatement;
    getRoutingManifest?: SqliteStatement;
  } = {};

  // Multi-row INSERT statements cached by operation and row count. A maximum
  // batch of 32 keeps even the 22-column node insert below sql.js's commonly
  // compiled 999-variable limit while removing most JS-to-SQLite call overhead.
  private batchStmts: Map<string, SqliteStatement> = new Map();
  private edgeQueryStmts: Map<string, SqliteStatement> = new Map();

  // Keys depend only on query shape and <=500 placeholders, never paths or
  // page numbers. sql.js retains prepared statements until connection close.
  private scopedRefStmts: Map<string, SqliteStatement> = new Map();
  private removalCostStmts?: Record<'nodes' | 'incoming' | 'outgoing' | 'refs' | 'file' | 'metadata', SqliteStatement>;

  private scopedRefStatement(key: string, sql: string): SqliteStatement {
    let stmt = this.scopedRefStmts.get(key);
    if (!stmt) { stmt = this.db.prepare(sql); this.scopedRefStmts.set(key, stmt); }
    return stmt;
  }
  private static readonly BATCH_SIZES: readonly number[] = [32, 8, 1];
  private static readonly EDGE_BATCH_SIZES: readonly number[] = [128, 32, 8, 1];

  private runBatched(
    kind: string,
    head: string,
    tuple: string,
    rows: unknown[][],
    sizes: readonly number[] = QueryBuilder.BATCH_SIZES
  ): void {
    if (rows.length === 0) return;
    let offset = 0;
    const batchSizes =
      process.env.CODEGRAPH_NO_BATCH_WRITES === '1'
        ? ([1] as const)
        : sizes;
    for (const size of batchSizes) {
      while (rows.length - offset >= size) {
        const key = `${kind}:${size}`;
        let stmt = this.batchStmts.get(key);
        if (!stmt) {
          stmt = this.db.prepare(head + new Array(size).fill(tuple).join(','));
          this.batchStmts.set(key, stmt);
        }
        if (size === 1) {
          stmt.run(...rows[offset]!);
        } else {
          const params: unknown[] = [];
          for (let rowIndex = 0; rowIndex < size; rowIndex++) {
            params.push(...rows[offset + rowIndex]!);
          }
          stmt.run(...params);
        }
        offset += size;
      }
    }
  }

  constructor(db: SqliteDatabase) {
    this.db = db;
  }

  /** Set the normalized project-name tokens used to down-weight non-discriminative
   * query words in path scoring (#720). Called once when the project opens. */
  setProjectNameTokens(tokens: Set<string>): void {
    this.projectNameTokens = tokens;
  }

  /** The normalized project-name tokens (#720); empty if none were derived. */
  getProjectNameTokens(): Set<string> {
    return this.projectNameTokens;
  }

  // ===========================================================================
  // Node Operations
  // ===========================================================================

  /**
   * Insert a new node
   */
  insertNode(node: Node): void {
    if (!this.stmts.insertNode) {
      this.stmts.insertNode = this.db.prepare(`
        INSERT OR REPLACE INTO nodes (
          id, kind, name, qualified_name, file_path, language,
          start_line, end_line, start_column, end_column,
          docstring, signature, visibility,
          is_exported, is_async, is_static, is_abstract, is_declaration,
          decorators, type_parameters, return_type, updated_at
        ) VALUES (
          @id, @kind, @name, @qualifiedName, @filePath, @language,
          @startLine, @endLine, @startColumn, @endColumn,
          @docstring, @signature, @visibility,
          @isExported, @isAsync, @isStatic, @isAbstract, @isDeclaration,
          @decorators, @typeParameters, @returnType, @updatedAt
        )
      `);
    }

    // Validate required fields to prevent SQLite bind errors
    if (!node.id || !node.kind || !node.name || !node.filePath || !node.language) {
      console.error('[CodeGraph] Skipping node with missing required fields:', {
        id: node.id,
        kind: node.kind,
        name: node.name,
        filePath: node.filePath,
        language: node.language,
      });
      return;
    }

    // INSERT OR REPLACE may overwrite a node we have cached. Drop the
    // stale entry so the next getNodeById sees the new row, not the old
    // one (matches the cache-invalidation pattern used by updateNode and
    // deleteNode below).
    this.nodeCache.delete(node.id);

    this.stmts.insertNode.run({
      id: node.id,
      kind: node.kind,
      name: node.name,
      qualifiedName: node.qualifiedName ?? node.name,
      filePath: node.filePath,
      language: node.language,
      startLine: node.startLine ?? 0,
      endLine: node.endLine ?? 0,
      startColumn: node.startColumn ?? 0,
      endColumn: node.endColumn ?? 0,
      docstring: node.docstring ?? null,
      signature: node.signature ?? null,
      visibility: node.visibility ?? null,
      isExported: node.isExported ? 1 : 0,
      isAsync: node.isAsync ? 1 : 0,
      isStatic: node.isStatic ? 1 : 0,
      isAbstract: node.isAbstract ? 1 : 0,
      isDeclaration: node.isDeclaration ? 1 : 0,
      decorators: node.decorators ? JSON.stringify(node.decorators) : null,
      typeParameters: node.typeParameters ? JSON.stringify(node.typeParameters) : null,
      returnType: node.returnType ?? null,
      updatedAt: node.updatedAt ?? Date.now(),
    });
  }

  /**
   * Insert multiple nodes in a transaction
   */
  insertNodes(nodes: Node[]): void {
    this.db.transaction(() => {
      const rows: unknown[][] = [];
      for (const node of nodes) {
        if (!node.id || !node.kind || !node.name || !node.filePath || !node.language) {
          console.error('[CodeGraph] Skipping node with missing required fields:', {
            id: node.id,
            kind: node.kind,
            name: node.name,
            filePath: node.filePath,
            language: node.language,
          });
          continue;
        }
        this.nodeCache.delete(node.id);
        rows.push([
          node.id,
          node.kind,
          node.name,
          node.qualifiedName ?? node.name,
          node.filePath,
          node.language,
          node.startLine ?? 0,
          node.endLine ?? 0,
          node.startColumn ?? 0,
          node.endColumn ?? 0,
          node.docstring ?? null,
          node.signature ?? null,
          node.visibility ?? null,
          node.isExported ? 1 : 0,
          node.isAsync ? 1 : 0,
          node.isStatic ? 1 : 0,
          node.isAbstract ? 1 : 0,
          node.isDeclaration ? 1 : 0,
          node.decorators ? JSON.stringify(node.decorators) : null,
          node.typeParameters ? JSON.stringify(node.typeParameters) : null,
          node.returnType ?? null,
          node.updatedAt ?? Date.now(),
        ]);
      }
      this.runBatched(
        'insertNodes',
        `INSERT OR REPLACE INTO nodes (
          id, kind, name, qualified_name, file_path, language,
          start_line, end_line, start_column, end_column,
          docstring, signature, visibility,
          is_exported, is_async, is_static, is_abstract, is_declaration,
          decorators, type_parameters, return_type, updated_at
        ) VALUES `,
        '(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        rows
      );
    })();
  }

  /**
   * Store one fresh-index file as one transaction. Callers must pre-filter
   * edges and refs to the valid node ids in this bundle.
   */
  storeFileBundle(bundle: {
    nodes: Node[];
    edges: Edge[];
    refs: UnresolvedReference[];
    file: FileRecord;
  }): void {
    this.db.transaction(() => {
      this.insertNodes(bundle.nodes);
      this.insertEdgesUnchecked(bundle.edges);
      this.insertUnresolvedRefsBatch(bundle.refs);
      this.upsertFile(bundle.file);
    })();
  }

  /**
   * Update an existing node
   */
  updateNode(node: Node): void {
    if (!this.stmts.updateNode) {
      this.stmts.updateNode = this.db.prepare(`
        UPDATE nodes SET
          kind = @kind,
          name = @name,
          qualified_name = @qualifiedName,
          file_path = @filePath,
          language = @language,
          start_line = @startLine,
          end_line = @endLine,
          start_column = @startColumn,
          end_column = @endColumn,
          docstring = @docstring,
          signature = @signature,
          visibility = @visibility,
          is_exported = @isExported,
          is_async = @isAsync,
          is_static = @isStatic,
          is_abstract = @isAbstract,
          is_declaration = @isDeclaration,
          decorators = @decorators,
          type_parameters = @typeParameters,
          return_type = @returnType,
          updated_at = @updatedAt
        WHERE id = @id
      `);
    }

    // Invalidate cache before update
    this.nodeCache.delete(node.id);

    // Validate required fields
    if (!node.id || !node.kind || !node.name || !node.filePath || !node.language) {
      console.error('[CodeGraph] Skipping node update with missing required fields:', node.id);
      return;
    }

    this.stmts.updateNode.run({
      id: node.id,
      kind: node.kind,
      name: node.name,
      qualifiedName: node.qualifiedName ?? node.name,
      filePath: node.filePath,
      language: node.language,
      startLine: node.startLine ?? 0,
      endLine: node.endLine ?? 0,
      startColumn: node.startColumn ?? 0,
      endColumn: node.endColumn ?? 0,
      docstring: node.docstring ?? null,
      signature: node.signature ?? null,
      visibility: node.visibility ?? null,
      isExported: node.isExported ? 1 : 0,
      isAsync: node.isAsync ? 1 : 0,
      isStatic: node.isStatic ? 1 : 0,
      isAbstract: node.isAbstract ? 1 : 0,
      isDeclaration: node.isDeclaration ? 1 : 0,
      decorators: node.decorators ? JSON.stringify(node.decorators) : null,
      typeParameters: node.typeParameters ? JSON.stringify(node.typeParameters) : null,
      returnType: node.returnType ?? null,
      updatedAt: node.updatedAt ?? Date.now(),
    });
  }

  /** Bounded candidate facts used only by the narrow append-retention proof. */
  getAppendNameCandidates(name: string, limit: number): Node[] {
    return (this.db.prepare('SELECT * FROM nodes WHERE name=? LIMIT ?').all(name, limit) as NodeRow[]).map(rowToNode);
  }

  /** Indexed target-name probes also find affected callers in unchanged files. */
  getExactMatchSourceFilesForNames(names: readonly string[]): string[] {
    if (!names.length) return [];
    const rows = this.db.prepare(`SELECT DISTINCT s.file_path FROM nodes t INDEXED BY idx_nodes_lower_name
      JOIN edges e ON e.target=t.id JOIN nodes s ON s.id=e.source
      WHERE lower(t.name) IN (SELECT value FROM json_each(?)) AND s.language IN ('c','cpp')
      AND json_extract(CASE WHEN json_valid(e.metadata) THEN e.metadata ELSE '{}' END,'$.resolvedBy')='exact-match'`)
      .all(JSON.stringify(names)) as Array<{file_path:string}>;
    return rows.map(row => row.file_path);
  }

  /** Stamped exact resolutions only; unknown/legacy edges are rebuilt normally. */
  getAppendResolutionEdges(filePath: string, limit: number): Array<{ id: number; ref: UnresolvedReference }> {
    const rows = this.db.prepare(`SELECT e.id,e.source,e.kind,e.line,e.col,e.metadata,n.language
      FROM nodes n JOIN edges e ON e.source=n.id JOIN nodes t ON t.id=e.target WHERE n.file_path=? AND
      t.name=json_extract(CASE WHEN json_valid(e.metadata) THEN e.metadata ELSE '{}' END,'$.refName') AND
      json_extract(CASE WHEN json_valid(e.metadata) THEN e.metadata ELSE '{}' END,'$.resolvedBy')='exact-match'
      ORDER BY e.id LIMIT ?`).all(filePath, limit) as Array<{
        id:number; source:string; kind:EdgeKind; line:number|null; col:number|null; metadata:string; language:Language;
      }>;
    return rows.flatMap(row => {
      const meta = safeJsonParse<Record<string, unknown>>(row.metadata, {});
      if (typeof meta.refName !== 'string' || typeof meta.confidence !== 'number' ||
          row.line === null || row.col === null || (row.language !== 'c' && row.language !== 'cpp')) return [];
      return [{ id: row.id, ref: { fromNodeId: row.source, referenceName: meta.refName,
        referenceKind: (typeof meta.refKind === 'string' ? meta.refKind : row.kind) as EdgeKind,
        line: row.line, column: row.col, filePath, language: row.language } }];
    });
  }

  /** Keep stable node rows and selected stamped edges in one atomic file write. */
  storeAppendDelta(bundle: {
    file: FileRecord; fileNode: Node; added: Node[]; edges: Edge[];
    refs: UnresolvedReference[]; retainedEdgeIds: number[]; journalKey: string;
  }): void {
    try {
      this.db.transaction(() => {
        // Until admission finishes, a crash must replay the retained references.
        this.setMetadata(bundle.journalKey, '1');
        this.db.prepare(`DELETE FROM edges WHERE source IN (SELECT id FROM nodes WHERE file_path=?)
          AND id NOT IN (SELECT value FROM json_each(?))`)
          .run(bundle.file.path, JSON.stringify(bundle.retainedEdgeIds));
        this.db.prepare('DELETE FROM unresolved_refs WHERE from_node_id IN (SELECT id FROM nodes WHERE file_path=?)')
          .run(bundle.file.path);
        this.updateNode(bundle.fileNode);
        this.insertNodes(bundle.added);
        this.insertEdges(bundle.edges);
        this.insertUnresolvedRefsBatch(bundle.refs);
        this.upsertFile(bundle.file);
      })();
    } catch (error) { this.clearCache(); throw error; }
  }

  /**
   * Re-admit retained resolutions after dependency invalidation or a crash.
   * Page by primary key; each page atomically inserts refs before deleting its
   * edges. An interruption leaves the marker and unvisited edges recoverable.
   * No unbounded reference array or original-source cache is retained.
   */
  async requeueAppendDeltaEdges(filePath: string, names?: readonly string[]): Promise<number> {
    if (names && names.length === 0) return 0;
    const meta = "CASE WHEN json_valid(e.metadata) THEN e.metadata ELSE '{}' END";
    const statement = this.db.prepare(`SELECT e.id,e.source,e.kind,e.line,e.col,e.metadata,n.language
      FROM nodes n JOIN edges e ON e.source=n.id WHERE n.file_path=? AND e.id>?
      AND json_extract(${meta},'$.resolvedBy')='exact-match'
      ${names ? `AND lower(json_extract(${meta},'$.refName')) IN (SELECT value FROM json_each(?))` : ''}
      ORDER BY e.id LIMIT 1000`);
    const namesJson = names ? JSON.stringify(names) : undefined;
    let after = 0, count = 0;
    for (;;) {
      const rows = statement.all(filePath, after, ...(namesJson ? [namesJson] : [])) as Array<{
        id:number; source:string; kind:EdgeKind; line:number|null; col:number|null; metadata:string; language:Language;
      }>;
      if (!rows.length) break;
      const refs: UnresolvedReference[] = [], ids: number[] = [];
      for (const row of rows) {
        const data = safeJsonParse<Record<string, unknown>>(row.metadata, {});
        if (typeof data.refName !== 'string' || row.line === null || row.col === null) continue;
        refs.push({ fromNodeId: row.source, referenceName: data.refName,
          referenceKind: (typeof data.refKind === 'string' ? data.refKind : row.kind) as EdgeKind,
          line: row.line, column: row.col, filePath, language: row.language });
        ids.push(row.id);
      }
      this.db.transaction(() => {
        this.insertUnresolvedRefsBatch(refs);
        this.db.prepare('DELETE FROM edges WHERE id IN (SELECT value FROM json_each(?))').run(JSON.stringify(ids));
      })();
      after = rows[rows.length - 1]!.id;
      count += refs.length;
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    return count;
  }


  /** Refresh a file whose node IDs/target identities were verified unchanged. */
  refreshFileNodes(filePath: string, nodes: Node[]): void {
    this.db.transaction(() => {
      // Rebuild everything owned by this file, including failed refs. Incoming
      // edges from other files still point to the exact same target identities.
      this.db.prepare('DELETE FROM edges WHERE source IN (SELECT id FROM nodes WHERE file_path = ?)')
        .run(filePath);
      this.db.prepare('DELETE FROM unresolved_refs WHERE from_node_id IN (SELECT id FROM nodes WHERE file_path = ?)')
        .run(filePath);
      for (const node of nodes) this.updateNode(node);
    })();
  }

  /**
   * Delete a node by ID
   */
  deleteNode(id: string): void {
    if (!this.stmts.deleteNode) {
      this.stmts.deleteNode = this.db.prepare('DELETE FROM nodes WHERE id = ?');
    }
    // Invalidate cache
    this.nodeCache.delete(id);
    this.stmts.deleteNode.run(id);
  }

  /**
   * Delete all nodes for a file
   */
  deleteNodesByFile(filePath: string): void {
    if (!this.stmts.deleteNodesByFile) {
      this.stmts.deleteNodesByFile = this.db.prepare('DELETE FROM nodes WHERE file_path = ?');
    }
    // Invalidate cache for nodes in this file
    for (const [id, node] of this.nodeCache) {
      if (node.filePath === filePath) {
        this.nodeCache.delete(id);
      }
    }
    this.stmts.deleteNodesByFile.run(filePath);
  }

  /**
   * Get a node by ID
   */
  getNodeById(id: string): Node | null {
    this.invalidateExternalCaches();
    // Check cache first
    if (this.nodeCache.has(id)) {
      const cached = this.nodeCache.get(id)!;
      // Move to end to implement LRU (delete and re-add)
      this.nodeCache.delete(id);
      this.nodeCache.set(id, cached);
      return cached;
    }

    if (!this.stmts.getNodeById) {
      this.stmts.getNodeById = this.db.prepare('SELECT * FROM nodes WHERE id = ?');
    }
    const row = this.stmts.getNodeById.get(id) as NodeRow | undefined;
    if (!row) {
      return null;
    }

    const node = rowToNode(row);
    this.cacheNode(node);
    return node;
  }

  /**
   * Batch lookup: fetch many nodes by ID in a single SQL round-trip.
   *
   * Replaces the N+1 pattern in graph traversal where every edge would
   * trigger its own `getNodeById` call. For a function with 50 callers
   * this collapses 50 point reads into one IN-list query (~10-50x
   * faster end-to-end).
   *
   * Returns a Map keyed by id so callers can preserve their own ordering
   * (typically the order edges were returned from the graph). Missing IDs
   * are simply absent from the map.
   *
   * Cache-aware: ids already in the LRU cache are served from memory and
   * the SQL query only touches the misses.
   */
  getNodesByIds(ids: readonly string[]): Map<string, Node> {
    this.invalidateExternalCaches();
    const out = new Map<string, Node>();
    if (ids.length === 0) return out;

    // Serve cache hits first; build the miss list for SQL.
    const misses: string[] = [];
    for (const id of ids) {
      const cached = this.nodeCache.get(id);
      if (cached !== undefined) {
        // LRU touch
        this.nodeCache.delete(id);
        this.nodeCache.set(id, cached);
        out.set(id, cached);
      } else {
        misses.push(id);
      }
    }
    if (misses.length === 0) return out;

    // Chunk under SQLite's parameter limit (default 999, raised to 32766
    // in better-sqlite3 builds — chunk at 500 for safety across both
    // backends and to keep the query plan simple).
    for (let i = 0; i < misses.length; i += SQLITE_PARAM_CHUNK_SIZE) {
      const chunk = misses.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(`SELECT * FROM nodes WHERE id IN (${placeholders})`)
        .all(...chunk) as NodeRow[];
      for (const row of rows) {
        const node = rowToNode(row);
        out.set(node.id, node);
        this.cacheNode(node);
      }
    }
    return out;
  }

  private getExistingNodeIds(ids: readonly string[]): Set<string> {
    const out = new Set<string>();
    if (ids.length === 0) return out;

    const uniqueIds = [...new Set(ids)];
    for (let i = 0; i < uniqueIds.length; i += SQLITE_PARAM_CHUNK_SIZE) {
      const chunk = uniqueIds.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(`SELECT id FROM nodes WHERE id IN (${placeholders})`)
        .all(...chunk) as { id: string }[];
      for (const row of rows) {
        out.add(row.id);
      }
    }

    return out;
  }

  /**
   * Add a node to the cache, evicting oldest if needed
   */
  private cacheNode(node: Node): void {
    if (this.nodeCache.size >= this.maxCacheSize) {
      // Evict oldest (first) entry
      const firstKey = this.nodeCache.keys().next().value;
      if (firstKey) {
        this.nodeCache.delete(firstKey);
      }
    }
    this.nodeCache.set(node.id, node);
  }

  /**
   * Clear the node cache
   */
  clearCache(): void {
    this.nodeCache.clear();
  }

  /**
   * Get all nodes in a file
   */
  getNodesByFile(filePath: string): Node[] {
    if (!this.stmts.getNodesByFile) {
      this.stmts.getNodesByFile = this.db.prepare(
        'SELECT * FROM nodes WHERE file_path = ? ORDER BY start_line'
      );
    }
    const rows = this.stmts.getNodesByFile.all(filePath) as NodeRow[];
    return rows.map(rowToNode);
  }

  /** Avoid materializing all symbols just to invalidate cached macro context. */
  hasMacrosInFile(filePath: string): boolean {
    this.stmts.hasMacrosInFile ??= this.db.prepare(
      "SELECT 1 FROM nodes WHERE file_path = ? AND kind = 'macro' LIMIT 1",
    );
    return Boolean(this.stmts.hasMacrosInFile.get(filePath));
  }

  /**
   * Find the file that holds the densest concentration of the project's
   * internal call graph — the "core" file. Used by context-builder to
   * boost ranking of symbols in that file's directory (so e.g. sinatra
   * queries surface `lib/sinatra/base.rb`'s `route!` instead of
   * `sinatra-contrib/lib/sinatra/multi_route.rb`'s `route` extension).
   *
   * Returns null if no file has a meaningful concentration (e.g. spread
   * evenly across many files, or empty index).
   *
   * "Internal" = source and target are in the same file. Cross-file
   * edges aren't useful here — they don't tell us which file is the
   * functional center.
   *
   * Excludes test/spec files from candidacy via path-pattern. The agent's
   * typical question is "how does X work", not "how is X tested", so
   * boosting a test file's directory would be a misfire.
   */
  getDominantFile(): { filePath: string; edgeCount: number; nextEdgeCount: number } | null {
    if (!this.stmts.getDominantFile) {
      // Pull top 20 candidates; we then filter out test/generated files
      // in code (regex-grade matching that SQL LIKE can't express). The
      // generated-file filter is critical — without it, etcd's
      // `api/etcdserverpb/rpc.pb.go` (1916 in-file edges, generated
      // protobuf stub) outranks the real `server/etcdserver/server.go`
      // (470 edges) by 4×, and the boost would push the agent toward
      // generated code.
      this.stmts.getDominantFile = this.db.prepare(`
        SELECT n.file_path AS file_path, COUNT(*) AS edge_count
        FROM edges e
        JOIN nodes n ON e.source = n.id
        JOIN nodes m ON e.target = m.id
        WHERE n.file_path = m.file_path
        GROUP BY n.file_path
        ORDER BY edge_count DESC
        LIMIT 20
      `);
    }
    const rows = this.stmts.getDominantFile.all() as Array<{ file_path: string; edge_count: number }>;
    const filtered = rows.filter(r => !isLowValueFile(r.file_path));
    if (filtered.length === 0 || filtered[0]!.edge_count < 20) return null;
    return {
      filePath: filtered[0]!.file_path,
      edgeCount: filtered[0]!.edge_count,
      nextEdgeCount: filtered[1]?.edge_count ?? 0,
    };
  }

  /**
   * Find the file that holds the densest concentration of the project's
   * `route` nodes (framework-emitted: Express/Gin/Flask/Rails/Drupal/etc.).
   * Used by handleContext on small repos to inline the project's routing
   * config when the agent's query is about request flow — eliminating the
   * "Glob + Read routes.rb" pattern that beats codegraph on tiny realworld
   * template repos.
   *
   * Excludes test/generated files from candidacy. Returns null if there
   * are fewer than 3 non-test routes total, or if no file holds at least
   * 30% of them (diffuse routing → no single answer file).
   */
  getTopRouteFile(): { filePath: string; routeCount: number; totalRoutes: number } | null {
    if (!this.stmts.getTopRouteFile) {
      this.stmts.getTopRouteFile = this.db.prepare(`
        SELECT file_path, COUNT(*) AS cnt
        FROM nodes
        WHERE kind = 'route'
        GROUP BY file_path
        ORDER BY cnt DESC
        LIMIT 20
      `);
    }
    const rows = this.stmts.getTopRouteFile.all() as Array<{ file_path: string; cnt: number }>;
    const filtered = rows.filter(r => !isLowValueFile(r.file_path));
    if (filtered.length === 0) return null;
    const totalRoutes = filtered.reduce((sum, r) => sum + r.cnt, 0);
    const top = filtered[0]!;
    if (totalRoutes < 3 || top.cnt < 3) return null;
    if (top.cnt / totalRoutes < 0.30) return null;
    return { filePath: top.file_path, routeCount: top.cnt, totalRoutes };
  }

  /**
   * Build a URL → handler manifest from the index. Each route node's
   * `references` edge points at the function/method that handles the
   * request. We join them in one pass; the agent gets the canonical
   * routing answer ("POST /users/login → AuthController#login") without
   * having to parse the framework's route DSL itself.
   *
   * Also returns the file with the most handler endpoints — used as the
   * "top handler file" to inline source for, so the agent has both the
   * mapping AND the handler implementations.
   */
  getRoutingManifest(limit: number = 40): {
    entries: Array<{ url: string; handler: string; handlerFile: string; handlerLine: number; handlerKind: string }>;
    topHandlerFile: string | null;
    topHandlerFileCount: number;
    totalRoutes: number;
  } | null {
    if (!this.stmts.getRoutingManifest) {
      // Edge kind varies across framework resolvers: Spring/Rails/
      // Laravel/Drupal emit `references`, Express emits `calls`. Accept
      // both — the semantic is the same (route → its handler).
      this.stmts.getRoutingManifest = this.db.prepare(`
        SELECT
          r.name AS url,
          h.name AS handler,
          h.file_path AS handler_file,
          h.start_line AS handler_line,
          h.kind AS handler_kind
        FROM nodes r
        JOIN edges e ON e.source = r.id
        JOIN nodes h ON e.target = h.id
        WHERE r.kind = 'route'
          AND e.kind IN ('references', 'calls')
          AND h.kind IN ('function', 'method', 'class')
        ORDER BY r.file_path, r.start_line
        LIMIT ?
      `);
    }
    const rows = this.stmts.getRoutingManifest.all(limit) as Array<{
      url: string; handler: string; handler_file: string; handler_line: number; handler_kind: string;
    }>;
    // Drop test/generated handlers — same hygiene as elsewhere.
    const filtered = rows.filter(r => !isLowValueFile(r.handler_file));
    if (filtered.length < 3) return null;
    // Identify the file holding the most handlers (the "primary handler file").
    const fileCounts = new Map<string, number>();
    for (const r of filtered) {
      fileCounts.set(r.handler_file, (fileCounts.get(r.handler_file) ?? 0) + 1);
    }
    let topHandlerFile: string | null = null;
    let topHandlerFileCount = 0;
    for (const [file, count] of fileCounts) {
      if (count > topHandlerFileCount) {
        topHandlerFile = file;
        topHandlerFileCount = count;
      }
    }
    return {
      entries: filtered.map(r => ({
        url: r.url,
        handler: r.handler,
        handlerFile: r.handler_file,
        handlerLine: r.handler_line,
        handlerKind: r.handler_kind,
      })),
      topHandlerFile,
      topHandlerFileCount,
      totalRoutes: filtered.length,
    };
  }

  /**
   * Get all nodes of a specific kind
   */
  getNodesByKind(kind: NodeKind): Node[] {
    if (!this.stmts.getNodesByKind) {
      this.stmts.getNodesByKind = this.db.prepare('SELECT * FROM nodes WHERE kind = ?');
    }
    const rows = this.stmts.getNodesByKind.all(kind) as NodeRow[];
    return rows.map(rowToNode);
  }

  /** Find render/build-style owners without materializing every class. */
  getClassesContainingMethod(name: string): Node[] {
    if (!this.stmts.getClassesContainingMethod) {
      // Fix the traversal at the selective name lookup. Without statistics,
      // SQLite can otherwise start at every class and test an IN subquery.
      this.stmts.getClassesContainingMethod = this.db.prepare(`
        SELECT DISTINCT owner.* FROM nodes AS method INDEXED BY idx_nodes_name
        CROSS JOIN edges AS edge ON edge.target = method.id AND edge.kind = 'contains'
        CROSS JOIN nodes AS owner ON owner.id = edge.source
        WHERE method.name = ? AND method.kind = 'method' AND owner.kind = 'class'
        ORDER BY owner.rowid
      `);
    }
    const rows = this.stmts.getClassesContainingMethod.all(name) as NodeRow[];
    return rows.map(rowToNode);
  }

  /**
   * Lightweight C/C++ `#include` import rows for include-graph construction
   * (avoids hydrating 60k–90k full `Node` rows with JSON metadata).
   */
  getCppIncludeNodes(): Array<{
    id: string;
    name: string;
    filePath: string;
    language: Language;
    startLine: number;
    startColumn: number;
  }> {
    if (!this.stmts.getCppIncludeNodes) {
      this.stmts.getCppIncludeNodes = this.db.prepare(
        "SELECT id, name, file_path, language, start_line, start_column FROM nodes WHERE kind = 'import' AND language IN ('c', 'cpp')"
      );
    }
    const rows = this.stmts.getCppIncludeNodes.all() as Array<{
      id: string;
      name: string;
      file_path: string;
      language: Language;
      start_line: number;
      start_column: number;
    }>;
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      filePath: r.file_path,
      language: r.language,
      startLine: r.start_line,
      startColumn: r.start_column,
    }));
  }

  /** Current SQLite journal mode (lowercased, e.g. `'wal'` or `'memory'`). */
  getJournalMode(): string {
    try {
      const mode = this.db.pragma('journal_mode', { simple: true });
      return typeof mode === 'string' ? mode.toLowerCase() : '';
    } catch {
      return '';
    }
  }

  /**
   * Stream lightweight C/C++ `#include` import rows one-by-one without
   * materializing multi-million-row `.all()` + `.map()` arrays on huge repos.
   */
  *iterateCppIncludeNodes(): IterableIterator<{
    id: string;
    name: string;
    filePath: string;
    language: Language;
    startLine: number;
    startColumn: number;
  }> {
    const stmt = this.db.prepare(
      "SELECT id, name, file_path, language, start_line, start_column FROM nodes WHERE kind = 'import' AND language IN ('c', 'cpp')"
    );
    for (const r of stmt.iterate() as IterableIterator<{
      id: string;
      name: string;
      file_path: string;
      language: Language;
      start_line: number;
      start_column: number;
    }>) {
      yield {
        id: r.id,
        name: r.name,
        filePath: r.file_path,
        language: r.language,
        startLine: r.start_line,
        startColumn: r.start_column,
      };
    }
  }

  /**
   * Stream pending C/C++ `#include` rows from `unresolved_refs` so include-graph
   * visibility works without persisting `kind = 'import'` pseudo-nodes.
   */
  *iterateCppUnresolvedIncludes(): IterableIterator<{
    id: string;
    name: string;
    filePath: string;
    language: Language;
    startLine: number;
    startColumn: number;
  }> {
    const stmt = this.db.prepare(
      "SELECT from_node_id AS id, reference_name AS name, file_path, language, line AS start_line, col AS start_column FROM unresolved_refs WHERE status = 'pending' AND reference_kind = 'imports' AND language IN ('c', 'cpp')"
    );
    for (const r of stmt.iterate() as IterableIterator<{
      id: string;
      name: string;
      file_path: string;
      language: Language;
      start_line: number;
      start_column: number;
    }>) {
      yield {
        id: r.id,
        name: r.name,
        filePath: r.file_path,
        language: r.language,
        startLine: r.start_line,
        startColumn: r.start_column,
      };
    }
  }

  /**
   * Stream every node of a kind one at a time (lazy) instead of materializing
   * them all like {@link getNodesByKind}. For unbounded kinds (`function`,
   * `method`) on a symbol-dense project the full array is gigabytes; the
   * dynamic-edge synthesizers only scan-and-filter, so they iterate to keep
   * memory O(1) in the node count rather than O(nodes) (#610).
   */
  *iterateNodesByKind(kind: NodeKind): IterableIterator<Node> {
    // Fresh statement per call (not a cached one): an iterator holds an open
    // cursor, so a shared statement would conflict across overlapping scans.
    const stmt = this.db.prepare('SELECT * FROM nodes WHERE kind = ?');
    for (const row of stmt.iterate(kind)) {
      yield rowToNode(row as NodeRow);
    }
  }

  /**
   * Get all nodes in the database
   */
  getAllNodes(): Node[] {
    const rows = this.db.prepare('SELECT * FROM nodes').all() as NodeRow[];
    return rows.map(rowToNode);
  }

  /**
   * Get nodes by exact name match (uses idx_nodes_name index)
   */
  getNodesByName(name: string): Node[] {
    if (!this.stmts.getNodesByName) {
      this.stmts.getNodesByName = this.db.prepare('SELECT * FROM nodes WHERE name = ?');
    }
    const rows = this.stmts.getNodesByName.all(name) as NodeRow[];
    // Re-indexing changes SQLite row order. Many resolver strategies retain
    // the first equally ranked candidate, so use stable symbol order rather
    // than insertion order (which made comment-only sync change targets).
    return rows.map(rowToNode).sort(compareNodesDeterministically);
  }

  /** Fast covering-index count of nodes sharing `name` (uses idx_nodes_name). */
  countNodesByName(name: string): number {
    if (!this.stmts.countNodesByName) {
      this.stmts.countNodesByName = this.db.prepare('SELECT COUNT(*) AS c FROM nodes WHERE name = ?');
    }
    const row = this.stmts.countNodesByName.get(name) as { c: number } | undefined;
    return row?.c ?? 0;
  }

  /** Fetch only eligible type nodes, before constructing/sorting Node objects. */
  getSupertypeNodes(name: string, language: Language, qualified: boolean): Node[] {
    const key = qualified ? 'getSupertypeNodesByQualifiedName' : 'getSupertypeNodesByName';
    if (!this.stmts[key]) {
      // Fresh indexes have no planner statistics until after resolution. Without
      // the hint SQLite may scan every node of this language for each type name.
      const column = qualified ? 'qualified_name' : 'name';
      const index = qualified ? 'idx_nodes_qualified_name' : 'idx_nodes_name';
      this.stmts[key] = this.db.prepare(
        `SELECT * FROM nodes INDEXED BY ${index} WHERE ${column} = ? ` +
        `AND language = ? AND kind IN (${SUPERTYPE_NODE_KINDS.map(kind => `'${kind}'`).join(',')})`
      );
    }
    const rows = this.stmts[key]!.all(name, language) as NodeRow[];
    return rows.map(rowToNode).sort(compareNodesDeterministically);
  }

  /**
   * Get nodes by exact qualified name match (uses idx_nodes_qualified_name index)
   */
  getNodesByQualifiedNameExact(qualifiedName: string): Node[] {
    if (!this.stmts.getNodesByQualifiedNameExact) {
      this.stmts.getNodesByQualifiedNameExact = this.db.prepare(
        'SELECT * FROM nodes WHERE qualified_name = ?'
      );
    }
    const rows = this.stmts.getNodesByQualifiedNameExact.all(qualifiedName) as NodeRow[];
    return rows.map(rowToNode).sort(compareNodesDeterministically);
  }

  /**
   * Get nodes by lowercase name match (uses idx_nodes_lower_name expression index)
   */
  getNodesByLowerName(lowerName: string): Node[] {
    if (!this.stmts.getNodesByLowerName) {
      this.stmts.getNodesByLowerName = this.db.prepare(
        'SELECT * FROM nodes WHERE lower(name) = ?'
      );
    }
    const rows = this.stmts.getNodesByLowerName.all(lowerName) as NodeRow[];
    return rows.map(rowToNode).sort(compareNodesDeterministically);
  }

  /**
   * Enumerate every exact candidate for a bare or qualified symbol.
   *
   * Qualified lookups never go through FTS and therefore cannot lose the
   * wanted overload behind an arbitrary FTS/limit cut. Semantic qualified
   * names (`A::B::name`, `A.B.name`) use `qualified_name`; module-qualified
   * languages whose hierarchy lives in the path use exact tail-name
   * candidates followed by the shared path matcher.
   */
  getNodesBySymbolExact(symbol: string): Node[] {
    if (!isQualifiedSymbol(symbol)) return this.getNodesByName(symbol);

    const candidates = new Map<string, Node>();
    const directQualifiedIds = new Set<string>();
    const add = (nodes: Node[]) => {
      for (const node of nodes) candidates.set(node.id, node);
    };
    const addDirectQualified = (nodes: Node[]) => {
      for (const node of nodes) {
        candidates.set(node.id, node);
        directQualifiedIds.add(node.id);
      }
    };

    addDirectQualified(this.getNodesByQualifiedNameExact(symbol));
    const canonical = canonicalQualifiedName(symbol);
    if (canonical && canonical !== symbol) {
      addDirectQualified(this.getNodesByQualifiedNameExact(canonical));
    }

    // Namespace nodes produced from `namespace A::B` can retain the complete
    // qualifier in `name`; ordinary symbols use the final segment.
    add(this.getNodesByName(symbol));
    const tail = lastQualifierPart(symbol);
    if (tail && tail !== symbol) add(this.getNodesByName(tail));

    return [...candidates.values()]
      // An indexed byte-exact qualified name is authoritative. This also
      // covers C++ template spellings containing `...`, where the dots are
      // syntax rather than qualification separators.
      .filter((node) => directQualifiedIds.has(node.id) || matchesSymbol(node, symbol))
      .sort(compareNodesDeterministically);
  }

  /**
   * Search nodes by name using FTS with fallback to LIKE for better matching
   *
   * Search strategy:
   * 1. Try FTS5 prefix match (query*) for word-start matching
   * 2. If no results, try LIKE for substring matching (e.g., "signIn" finds "signInWithGoogle")
   * 3. Score results based on match quality
   */
  searchNodes(query: string, options: SearchOptions = {}): SearchResult[] {
    const { limit = 100, offset = 0 } = options;
    const pathHint = options.pathHint?.trim() || undefined;
    const pathPatternMatcher = createSearchPathMatcher(
      options.includePatterns,
      options.excludePatterns
    );
    const line = Number.isInteger(options.line) && options.line! > 0
      ? options.line
      : undefined;

    // Parse field-qualified bits out of the raw query (kind:, lang:,
    // path:, name:). Anything not recognised stays in `text` and goes
    // to FTS unchanged. Filters compose with the SearchOptions arg —
    // both are applied (intersection-style).
    const parsed = parseQuery(query);
    const mergedKinds = parsed.kinds.length > 0
      ? options.kinds && options.kinds.length > 0
        ? parsed.kinds.filter((kind) => options.kinds!.includes(kind))
        : parsed.kinds
      : options.kinds;
    const mergedLanguages = parsed.languages.length > 0
      ? options.languages && options.languages.length > 0
        ? parsed.languages.filter((language) => options.languages!.includes(language))
        : parsed.languages
      : options.languages;
    // Structured options and inline filters compose by intersection. An empty
    // intersection is a real conflict, not "no filter".
    if (
      (parsed.kinds.length > 0 && options.kinds?.length && mergedKinds?.length === 0) ||
      (parsed.languages.length > 0 && options.languages?.length && mergedLanguages?.length === 0)
    ) {
      return [];
    }
    const pathFilters = parsed.pathFilters;
    const nameFilters = parsed.nameFilters;
    // The text portion drives FTS/LIKE; if all the user typed was
    // filters (`kind:function`), we still need *some* candidate set,
    // so synthesise an empty-text path that returns everything matching
    // the filters.
    // With no inline fields, exact mode must preserve the query byte-for-byte
    // (apart from outer whitespace). C++ template qualified names can contain
    // spaces/newlines and `...`; tokenizing and joining them changes the
    // indexed qualified name and makes an otherwise exact lookup fail.
    const hasInlineFilters =
      parsed.kinds.length > 0 ||
      parsed.languages.length > 0 ||
      pathFilters.length > 0 ||
      nameFilters.length > 0;
    const text = options.exact && !hasInlineFilters ? query.trim() : parsed.text;
    const kinds = mergedKinds;
    const languages = mergedLanguages;

    // Strict exact-match mode: skip the FTS/LIKE/fuzzy chain entirely. Bare
    // names are byte-equal; qualified names use semantic/path qualification.
    // Used by the CLI `query` command so a symbol lookup is case-sensitive and
    // isn't buried under prefix / case-folded / fuzzy matches.
    if (options.exact) {
      return this.searchNodesExact(text, {
        kinds,
        languages,
        limit,
        offset,
        pathFilters,
        nameFilters,
        pathPatternMatcher,
        line,
        pathHint,
      });
    }

    // Globs and source-span checks are evaluated in JavaScript so they behave
    // identically on better-sqlite3 and sql.js. Pull a wider window and apply
    // caller-visible pagination only after these hard gates.
    const hasPostQueryFilters = pathPatternMatcher !== undefined || line !== undefined;
    const candidateLimit = hasPostQueryFilters
      ? Math.max((limit + offset) * 5, 100)
      : limit;
    const candidateOffset = hasPostQueryFilters ? 0 : offset;
    const candidateOptions: SearchOptions = {
      kinds,
      languages,
      limit: candidateLimit,
      offset: candidateOffset,
    };

    // First try FTS5 with prefix matching
    let results = text
      ? this.searchNodesFTS(text, candidateOptions, pathFilters, nameFilters)
      // Over-fetch by 5× when running filter-only (no text). The
      // post-scoring path: + name: filters can be very selective, so
      // a smaller multiplier risks returning fewer than `limit`
      // results despite the DB having plenty of matches.
      : this.searchAllByFilters({
          kinds,
          languages,
          pathFilters,
          nameFilters,
          limit: hasPostQueryFilters ? candidateLimit : limit * 5,
          offset: candidateOffset,
        });

    // If no FTS results, try LIKE-based substring search
    if (results.length === 0 && text.length >= 2) {
      results = this.searchNodesLike(
        text,
        candidateOptions,
        pathFilters,
        nameFilters
      );
    }

    // Final fuzzy fallback: scan all known names and keep those within
    // a tight Levenshtein distance. Only fires when both FTS and LIKE
    // returned nothing AND there's a text portion long enough to be
    // worth fuzzing (1-char queries would match too much).
    if (results.length === 0 && text.length >= 3) {
      results = this.searchNodesFuzzy(
        text,
        { kinds, languages, limit: candidateLimit },
        pathFilters,
        nameFilters
      );
    }

    // Supplement: ensure exact name matches are always candidates.
    // BM25 can bury short exact-match names (e.g. "getBean") under hundreds of
    // compound names (e.g. "getBeanDescriptor") in large codebases,
    // pushing them past the FTS fetch limit before post-hoc scoring can help.
    // Use the max BM25 score as the base so the nameMatchBonus (exact=30 vs
    // prefix=20) actually differentiates them after rescoring.
    if (results.length > 0 && query) {
      const existingIds = new Set(results.map(r => r.node.id));
      const maxFtsScore = Math.max(...results.map(r => r.score));
      const terms = query.split(/\s+/).filter(t => t.length >= 2);
      for (const term of terms) {
        let sql = 'SELECT * FROM nodes WHERE name = ? COLLATE NOCASE';
        const params: (string | number)[] = [term];
        if (kinds && kinds.length > 0) {
          sql += ` AND kind IN (${kinds.map(() => '?').join(',')})`;
          params.push(...kinds);
        }
        if (languages && languages.length > 0) {
          sql += ` AND language IN (${languages.map(() => '?').join(',')})`;
          params.push(...languages);
        }
        if (pathFilters.length > 0) {
          sql += ` AND (${pathFilters.map(() => 'instr(lower(file_path), ?) > 0').join(' OR ')})`;
          params.push(...pathFilters.map((path) => path.toLowerCase()));
        }
        if (nameFilters.length > 0) {
          sql += ` AND (${nameFilters.map(() => 'instr(lower(name), ?) > 0').join(' OR ')})`;
          params.push(...nameFilters.map((name) => name.toLowerCase()));
        }
        sql += ` ORDER BY ${deterministicNodeOrderSql()} LIMIT 20`;
        const rows = this.db.prepare(sql).all(...params) as NodeRow[];
        for (const row of rows) {
          if (!existingIds.has(row.id)) {
            results.push({ node: rowToNode(row), score: maxFtsScore });
            existingIds.add(row.id);
          }
        }
      }
    }

    // Apply multi-signal scoring
    if (results.length > 0 && (text || query)) {
      const scoringQuery = text || query;
      results = results.map(r => ({
        ...r,
        score: r.score
          + kindBonus(r.node.kind)
          + scorePathRelevance(r.node.filePath, scoringQuery, this.projectNameTokens)
          + nameMatchBonus(r.node.name, scoringQuery),
      }));
      results.sort((left, right) => {
        if (left.score !== right.score) return right.score - left.score;
        const pathOrder = pathHint
          ? comparePathSimilarity(left.node.filePath, right.node.filePath, pathHint)
          : 0;
        return pathOrder || compareSearchResultsDeterministically(left, right);
      });
    }

    // Apply path: + name: filters AFTER scoring. Scoring already uses
    // path/name as a soft signal; the explicit filters here are a hard
    // gate. Done last so the FTS limit fetched plenty of candidates to
    // narrow from.
    if (pathFilters.length > 0) {
      const lowered = pathFilters.map((p) => p.toLowerCase());
      results = results.filter((r) => {
        const fp = r.node.filePath.toLowerCase();
        return lowered.some((p) => fp.includes(p));
      });
    }
    if (nameFilters.length > 0) {
      const lowered = nameFilters.map((n) => n.toLowerCase());
      results = results.filter((r) => {
        const nm = r.node.name.toLowerCase();
        return lowered.some((n) => nm.includes(n));
      });
    }

    if (pathPatternMatcher) {
      results = results.filter((result) => pathPatternMatcher(result.node.filePath));
    }
    if (line !== undefined) {
      results = results.filter((result) => nodeContainsLine(result.node, line));
    }

    results = hasPostQueryFilters
      ? results.slice(offset, offset + limit)
      : results.slice(0, limit);

    return results;
  }

  /**
   * Strict exact-match lookup used when `SearchOptions.exact` is set.
   *
   * Bare names use the case-sensitive `idx_nodes_name` equality probe.
   * Qualified names enumerate exact tail candidates and apply semantic/path
   * qualification before pagination. `kind`/`language`/`path:`/`name:` narrow
   * the set before LIMIT so selective filters cannot hide a valid result.
   */
  private searchNodesExact(
    text: string,
    options: {
      kinds?: NodeKind[];
      languages?: Language[];
      limit: number;
      offset: number;
      pathFilters: string[];
      nameFilters: string[];
      pathPatternMatcher?: (filePath: string) => boolean;
      line?: number;
      pathHint?: string;
    }
  ): SearchResult[] {
    const {
      kinds,
      languages,
      limit,
      offset,
      pathFilters,
      nameFilters,
      pathPatternMatcher,
      line,
      pathHint,
    } = options;

    const filterNodes = (input: Node[]): Node[] => {
      let nodes = input;
      if (kinds && kinds.length > 0) nodes = nodes.filter((node) => kinds.includes(node.kind));
      if (languages && languages.length > 0) {
        nodes = nodes.filter((node) => languages.includes(node.language));
      }
      if (pathFilters.length > 0) {
        const lowered = pathFilters.map((path) => path.toLowerCase());
        nodes = nodes.filter((node) => {
          const filePath = node.filePath.toLowerCase();
          return lowered.some((path) => filePath.includes(path));
        });
      }
      if (nameFilters.length > 0) {
        const lowered = nameFilters.map((name) => name.toLowerCase());
        nodes = nodes.filter((node) => {
          const name = node.name.toLowerCase();
          return lowered.some((filter) => name.includes(filter));
        });
      }
      if (pathPatternMatcher) {
        nodes = nodes.filter((node) => pathPatternMatcher(node.filePath));
      }
      if (line !== undefined) nodes = nodes.filter((node) => nodeContainsLine(node, line));
      if (!pathHint) return nodes.sort(compareNodesDeterministically);
      const pathScores = new Map<string, ReturnType<typeof scorePathSimilarity>>();
      const scoreFor = (filePath: string): ReturnType<typeof scorePathSimilarity> => {
        let score = pathScores.get(filePath);
        if (!score) {
          score = scorePathSimilarity(filePath, pathHint);
          pathScores.set(filePath, score);
        }
        return score;
      };
      return nodes.sort((left, right) => {
        const leftPathScore = scoreFor(left.filePath);
        const rightPathScore = scoreFor(right.filePath);
        const pathOrder = comparePathSimilarityScores(leftPathScore, rightPathScore);
        if (pathOrder !== 0) return pathOrder;
        const hasPathSignal = [leftPathScore, rightPathScore].some((score) =>
          score.completeSuffixMatch > 0 ||
          score.commonSuffixSegments > 0 ||
          score.sharedDirectorySegments > 0
        );
        if (!hasPathSignal) return compareNodesDeterministically(left, right);
        const declarationOrder = Number(left.isDeclaration === true) - Number(right.isDeclaration === true);
        if (declarationOrder !== 0) return declarationOrder;
        const generatedOrder = Number(isGeneratedFile(left.filePath)) - Number(isGeneratedFile(right.filePath));
        return generatedOrder || compareNodesDeterministically(left, right);
      });
    };

    // No text (e.g. `kind:function` alone) — reuse the filter-only path.
    if (!text) {
      const needsPostFilter = pathPatternMatcher !== undefined || line !== undefined;
      let results = this.searchAllByFilters({
        kinds,
        languages,
        pathFilters,
        nameFilters,
        limit: needsPostFilter ? Math.max((limit + offset) * 5, 100) : limit,
        offset: needsPostFilter ? 0 : offset,
      });
      if (pathPatternMatcher) {
        results = results.filter((result) => pathPatternMatcher(result.node.filePath));
      }
      if (line !== undefined) {
        results = results.filter((result) => nodeContainsLine(result.node, line));
      }
      return needsPostFilter ? results.slice(offset, offset + limit) : results;
    }

    // Enumerate every same-name candidate before hard filters and pagination.
    // This keeps a target reachable even for TEST_F-style names with thousands
    // of physical occurrences.
    const candidates = isQualifiedSymbol(text)
      ? this.getNodesBySymbolExact(text)
      : this.getNodesByName(text);
    return filterNodes(candidates)
      .slice(offset, offset + limit)
      .map((node) => ({ node, score: 1 }));
  }

  /**
   * Match-everything path used when the user supplied only field
   * filters (`kind:function lang:typescript`) with no text. Returns
   * candidates ordered by name; the caller's filter pass narrows to
   * what was asked for.
   */
  private searchAllByFilters(options: {
    kinds?: NodeKind[];
    languages?: Language[];
    pathFilters?: string[];
    nameFilters?: string[];
    limit: number;
    offset?: number;
  }): SearchResult[] {
    const {
      kinds,
      languages,
      pathFilters = [],
      nameFilters = [],
      limit,
      offset = 0,
    } = options;
    let sql = 'SELECT * FROM nodes WHERE 1=1';
    const params: (string | number)[] = [];
    if (kinds && kinds.length > 0) {
      sql += ` AND kind IN (${kinds.map(() => '?').join(',')})`;
      params.push(...kinds);
    }
    if (languages && languages.length > 0) {
      sql += ` AND language IN (${languages.map(() => '?').join(',')})`;
      params.push(...languages);
    }
    if (pathFilters.length > 0) {
      sql += ` AND (${pathFilters.map(() => 'instr(lower(file_path), ?) > 0').join(' OR ')})`;
      params.push(...pathFilters.map((path) => path.toLowerCase()));
    }
    if (nameFilters.length > 0) {
      sql += ` AND (${nameFilters.map(() => 'instr(lower(name), ?) > 0').join(' OR ')})`;
      params.push(...nameFilters.map((name) => name.toLowerCase()));
    }
    sql += ` ORDER BY ${deterministicNodeOrderSql()} LIMIT ? OFFSET ?`;
    params.push(limit, offset);
    const rows = this.db.prepare(sql).all(...params) as NodeRow[];
    return rows.map((row) => ({ node: rowToNode(row), score: 1 }));
  }

  /**
   * Fuzzy fallback: when zero FTS/LIKE hits, try an edit-distance
   * sweep over the distinct symbol-name set. Caps `maxDist` at 2 so
   * `getUssr` finds `getUser` but `process` doesn't match `prosody`.
   * Bounded edit distance keeps each comparison cheap; the per-query
   * scan is O(distinct-name-count) which is far smaller than total
   * node count on any real codebase.
   */
  private searchNodesFuzzy(
    text: string,
    options: { kinds?: NodeKind[]; languages?: Language[]; limit: number },
    pathFilters: string[] = [],
    nameFilters: string[] = []
  ): SearchResult[] {
    const { kinds, languages, limit } = options;
    const lowered = text.toLowerCase();
    const maxDist = lowered.length <= 4 ? 1 : 2;

    // Pull the distinct name list once. The set is cached on QueryBuilder
    // by getAllNodeNames(); even on a 200k-node project the distinct
    // name set is typically O(10k) because most names repeat. The
    // candidate-cap below bounds memory regardless.
    const allNames = this.getAllNodeNames();
    const candidates: Array<{ name: string; dist: number }> = [];
    for (const name of allNames) {
      const dist = boundedEditDistance(name.toLowerCase(), lowered, maxDist);
      if (dist <= maxDist) candidates.push({ name, dist });
    }
    candidates.sort((a, b) => {
      const distanceOrder = a.dist - b.dist;
      if (distanceOrder !== 0) return distanceOrder;
      if (a.name < b.name) return -1;
      if (a.name > b.name) return 1;
      return 0;
    });

    // Cap the per-name follow-up queries. Each survivor triggers a
    // separate `SELECT * FROM nodes WHERE name = ?`; without this cap
    // a project with many similar names (`getUser1`, `getUser2`...)
    // could fan out far beyond `limit` queries before the inner-loop
    // limit kicks in.
    const FUZZY_FOLLOWUP_CAP = Math.max(limit * 2, 50);
    const cappedCandidates = candidates.slice(0, FUZZY_FOLLOWUP_CAP);

    const results: SearchResult[] = [];
    const seen = new Set<string>();
    for (const c of cappedCandidates) {
      if (results.length >= limit) break;
      let sql = 'SELECT * FROM nodes WHERE name = ?';
      const params: (string | number)[] = [c.name];
      if (kinds && kinds.length > 0) {
        sql += ` AND kind IN (${kinds.map(() => '?').join(',')})`;
        params.push(...kinds);
      }
      if (languages && languages.length > 0) {
        sql += ` AND language IN (${languages.map(() => '?').join(',')})`;
        params.push(...languages);
      }
      if (pathFilters.length > 0) {
        sql += ` AND (${pathFilters.map(() => 'instr(lower(file_path), ?) > 0').join(' OR ')})`;
        params.push(...pathFilters.map((path) => path.toLowerCase()));
      }
      if (nameFilters.length > 0) {
        sql += ` AND (${nameFilters.map(() => 'instr(lower(name), ?) > 0').join(' OR ')})`;
        params.push(...nameFilters.map((name) => name.toLowerCase()));
      }
      sql += ` ORDER BY ${deterministicNodeOrderSql()} LIMIT 5`;
      const rows = this.db.prepare(sql).all(...params) as NodeRow[];
      for (const row of rows) {
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        // Lower the score for each edit step away from the query so
        // exact-match fallbacks (dist 0) outrank dist-2 typos.
        results.push({ node: rowToNode(row), score: 1 / (1 + c.dist) });
        if (results.length >= limit) break;
      }
    }
    return results;
  }

  /**
   * FTS5 search with prefix matching
   */
  private searchNodesFTS(
    query: string,
    options: SearchOptions,
    pathFilters: string[] = [],
    nameFilters: string[] = []
  ): SearchResult[] {
    const { kinds, languages, limit = 100, offset = 0 } = options;

    // Add prefix wildcard for better matching (e.g., "auth" matches "AuthService", "authenticate")
    // Escape special FTS5 characters and add prefix wildcard.
    //
    // `::` is a qualifier separator in Rust/C++/Ruby, not a token char,
    // so treat it as whitespace before the strip step. Otherwise queries
    // like `stage_apply::run` collapse to `stage_applyrun` (the colons
    // are stripped without splitting) and find nothing. See #173.
    const ftsQuery = query
      .replace(/::/g, ' ') // Rust/C++/Ruby qualifier separator
      .replace(/['"*():^]/g, '') // Remove FTS5 special chars
      .split(/\s+/)
      .filter(term => term.length > 0)
      // Strip FTS5 boolean operators to prevent query manipulation
      .filter(term => !/^(AND|OR|NOT|NEAR)$/i.test(term))
      .map(term => `"${term}"*`) // Prefix match each term
      .join(' OR ');

    if (!ftsQuery) {
      return [];
    }

    // BM25 column weights: id=0, name=20, qualified_name=5, docstring=1, signature=2
    // Heavy name weight ensures exact/prefix name matches rank above incidental
    // mentions in long docstrings or qualified names of nested symbols.
    // Fetch 5x requested limit so post-hoc rescoring (kindBonus, pathRelevance,
    // nameMatchBonus) can promote results that BM25 alone undervalues.
    const ftsLimit = Math.max(limit * 5, 100);

    let sql = `
      SELECT nodes.*, bm25(nodes_fts, 0, 20, 5, 1, 2) as score
      FROM nodes_fts
      JOIN nodes ON nodes_fts.id = nodes.id
      WHERE nodes_fts MATCH ?
    `;

    const params: (string | number)[] = [ftsQuery];

    if (kinds && kinds.length > 0) {
      sql += ` AND nodes.kind IN (${kinds.map(() => '?').join(',')})`;
      params.push(...kinds);
    }

    if (languages && languages.length > 0) {
      sql += ` AND nodes.language IN (${languages.map(() => '?').join(',')})`;
      params.push(...languages);
    }
    if (pathFilters.length > 0) {
      sql += ` AND (${pathFilters.map(() => 'instr(lower(nodes.file_path), ?) > 0').join(' OR ')})`;
      params.push(...pathFilters.map((path) => path.toLowerCase()));
    }
    if (nameFilters.length > 0) {
      sql += ` AND (${nameFilters.map(() => 'instr(lower(nodes.name), ?) > 0').join(' OR ')})`;
      params.push(...nameFilters.map((name) => name.toLowerCase()));
    }

    sql += ` ORDER BY score, ${deterministicNodeOrderSql('nodes.')} LIMIT ? OFFSET ?`;
    params.push(ftsLimit, offset);

    try {
      const rows = this.db.prepare(sql).all(...params) as (NodeRow & { score: number })[];
      return rows.map((row) => ({
        node: rowToNode(row),
        score: Math.abs(row.score), // bm25 returns negative scores
      }));
    } catch {
      // FTS query failed, return empty
      return [];
    }
  }

  /**
   * LIKE-based substring search for cases where FTS doesn't match
   * Useful for camelCase matching (e.g., "signIn" finds "signInWithGoogle")
   */
  private searchNodesLike(
    query: string,
    options: SearchOptions,
    pathFilters: string[] = [],
    nameFilters: string[] = []
  ): SearchResult[] {
    const { kinds, languages, limit = 100, offset = 0 } = options;

    let sql = `
      SELECT nodes.*,
        CASE
          WHEN name = ? THEN 1.0
          WHEN name LIKE ? THEN 0.9
          WHEN name LIKE ? THEN 0.8
          WHEN qualified_name LIKE ? THEN 0.7
          ELSE 0.5
        END as score
      FROM nodes
      WHERE (
        name LIKE ? OR
        qualified_name LIKE ? OR
        name LIKE ?
      )
    `;

    // Pattern variants for better matching
    const exactMatch = query;
    const startsWith = `${query}%`;
    const contains = `%${query}%`;

    const params: (string | number)[] = [
      exactMatch,     // Exact match score
      startsWith,     // Starts with score
      contains,       // Contains score
      contains,       // Qualified name score
      contains,       // WHERE: name contains
      contains,       // WHERE: qualified_name contains
      startsWith,     // WHERE: name starts with
    ];

    if (kinds && kinds.length > 0) {
      sql += ` AND kind IN (${kinds.map(() => '?').join(',')})`;
      params.push(...kinds);
    }

    if (languages && languages.length > 0) {
      sql += ` AND language IN (${languages.map(() => '?').join(',')})`;
      params.push(...languages);
    }
    if (pathFilters.length > 0) {
      sql += ` AND (${pathFilters.map(() => 'instr(lower(file_path), ?) > 0').join(' OR ')})`;
      params.push(...pathFilters.map((path) => path.toLowerCase()));
    }
    if (nameFilters.length > 0) {
      sql += ` AND (${nameFilters.map(() => 'instr(lower(name), ?) > 0').join(' OR ')})`;
      params.push(...nameFilters.map((name) => name.toLowerCase()));
    }

    sql += ` ORDER BY score DESC, ${deterministicNodeOrderSql()} LIMIT ? OFFSET ?`;
    params.push(limit, offset);

    const rows = this.db.prepare(sql).all(...params) as (NodeRow & { score: number })[];

    return rows.map((row) => ({
      node: rowToNode(row),
      score: row.score,
    }));
  }

  /**
   * Find nodes by exact name match
   *
   * Used for hybrid search - looks up symbols by exact name or case-insensitive match.
   * Returns high-confidence matches for known symbol names extracted from query.
   *
   * @param names - Array of symbol names to look up
   * @param options - Search options (kinds, languages, limit)
   * @returns SearchResult array with exact matches scored at 1.0
   */
  findNodesByExactName(names: string[], options: SearchOptions = {}): SearchResult[] {
    if (names.length === 0) return [];

    const { kinds, languages, limit = 50 } = options;

    // Two-pass approach to handle common names (e.g., "run" has 40+ matches):
    // Pass 1: Find which files contain distinctive (rare) symbols from the query.
    // Pass 2: Query each name, boosting results that co-locate with distinctive symbols.

    // Pass 1: Find files containing each queried name, identify distinctive names
    const nameToFiles = new Map<string, Set<string>>();
    for (const name of names) {
      let sql = 'SELECT DISTINCT file_path FROM nodes WHERE name COLLATE NOCASE = ?';
      const params: (string | number)[] = [name];
      if (kinds && kinds.length > 0) {
        sql += ` AND kind IN (${kinds.map(() => '?').join(',')})`;
        params.push(...kinds);
      }
      sql += ' LIMIT 100';
      const rows = this.db.prepare(sql).all(...params) as { file_path: string }[];
      nameToFiles.set(name.toLowerCase(), new Set(rows.map(r => r.file_path)));
    }

    // Distinctive names are those with fewer than 10 file matches (e.g., "scrapeLoop" = 1 file)
    const distinctiveFiles = new Set<string>();
    for (const [, files] of nameToFiles) {
      if (files.size > 0 && files.size < 10) {
        for (const f of files) distinctiveFiles.add(f);
      }
    }

    // Pass 2: Query each name with per-name limit, scoring by co-location
    const perNameLimit = Math.max(8, Math.ceil(limit / names.length));
    const allResults: SearchResult[] = [];
    const seenIds = new Set<string>();

    for (const name of names) {
      let sql = `
        SELECT nodes.*, 1.0 as score
        FROM nodes
        WHERE name COLLATE NOCASE = ?
      `;
      const params: (string | number)[] = [name];

      if (kinds && kinds.length > 0) {
        sql += ` AND kind IN (${kinds.map(() => '?').join(',')})`;
        params.push(...kinds);
      }

      if (languages && languages.length > 0) {
        sql += ` AND language IN (${languages.map(() => '?').join(',')})`;
        params.push(...languages);
      }

      // Fetch enough to find co-located results among common names
      sql += ' LIMIT ?';
      params.push(Math.max(perNameLimit * 3, 50));

      const rows = this.db.prepare(sql).all(...params) as (NodeRow & { score: number })[];
      const nameResults: SearchResult[] = [];
      for (const row of rows) {
        const node = rowToNode(row);
        if (seenIds.has(node.id)) continue;
        // Boost results in files that also contain distinctive symbols
        const coLocationBoost = distinctiveFiles.has(node.filePath) ? 20 : 0;
        nameResults.push({ node, score: row.score + coLocationBoost });
      }

      // Sort by score (co-located first), take per-name limit
      nameResults.sort((a, b) => b.score - a.score);
      for (const r of nameResults.slice(0, perNameLimit)) {
        seenIds.add(r.node.id);
        allResults.push(r);
      }
    }

    // Sort all results by score so co-located results bubble up
    allResults.sort((a, b) => b.score - a.score);
    return allResults.slice(0, limit);
  }

  /**
   * Find nodes whose name contains a substring (LIKE-based).
   * Useful for CamelCase-part matching where FTS fails because
   * e.g. "TransportSearchAction" is one FTS token, not matchable by "Search"*.
   *
   * Results are ordered by name length (shorter = more likely to be the core type).
   */
  findNodesByNameSubstring(
    substring: string,
    options: SearchOptions & { excludePrefix?: boolean } = {}
  ): SearchResult[] {
    const { kinds, languages, limit = 30, excludePrefix } = options;

    let sql = `
      SELECT nodes.*, 1.0 as score
      FROM nodes
      WHERE name LIKE ?
    `;
    const params: (string | number)[] = [`%${substring}%`];

    // Exclude prefix matches (handled by FTS-based prefix search in Step 2b)
    if (excludePrefix) {
      sql += ` AND name NOT LIKE ?`;
      params.push(`${substring}%`);
    }

    if (kinds && kinds.length > 0) {
      sql += ` AND kind IN (${kinds.map(() => '?').join(',')})`;
      params.push(...kinds);
    }

    if (languages && languages.length > 0) {
      sql += ` AND language IN (${languages.map(() => '?').join(',')})`;
      params.push(...languages);
    }

    sql += ' ORDER BY length(name) ASC LIMIT ?';
    params.push(limit);

    const rows = this.db.prepare(sql).all(...params) as (NodeRow & { score: number })[];
    return rows.map((row) => ({
      node: rowToNode(row),
      score: row.score,
    }));
  }

  // ===========================================================================
  // Edge Operations
  // ===========================================================================

  /**
   * Insert a new edge
   */
  insertEdge(edge: Edge): void {
    if (!this.stmts.insertEdge) {
      this.stmts.insertEdge = this.db.prepare(`
        INSERT OR IGNORE INTO edges (source, target, kind, metadata, line, col, provenance)
        VALUES (@source, @target, @kind, @metadata, @line, @col, @provenance)
      `);
    }

    this.stmts.insertEdge.run({
      source: edge.source,
      target: edge.target,
      kind: edge.kind,
      metadata: edge.metadata ? JSON.stringify(edge.metadata) : null,
      line: edge.line ?? null,
      col: edge.column ?? null,
      provenance: edge.provenance ?? null,
    });
  }

  /**
   * Insert multiple edges in a transaction
   */
  insertEdges(edges: Edge[]): void {
    if (edges.length === 0) return;

    this.db.transaction(() => {
      const endpointIds = new Set<string>();
      for (const edge of edges) {
        endpointIds.add(edge.source);
        endpointIds.add(edge.target);
      }
      const existingNodeIds = this.getExistingNodeIds([...endpointIds]);

      this.insertEdgesUnchecked(
        edges.filter(
          (edge) => existingNodeIds.has(edge.source) && existingNodeIds.has(edge.target)
        )
      );
    })();
  }

  /**
   * Stream nodes matching a language and decorator without hydrating the
   * entire node table. The LIKE is only a cheap JSON-text prefilter; callers
   * retain the exact `decorators.includes()` check.
   */
  *iterateNodesByLanguageWithDecorator(
    language: Language,
    decorator: string
  ): IterableIterator<Node> {
    const stmt = this.db.prepare(
      "SELECT * FROM nodes WHERE language = ? AND decorators LIKE '%' || ? || '%'"
    );
    for (const row of stmt.iterate(language, `"${decorator}"`)) {
      yield rowToNode(row as NodeRow);
    }
  }

  /** Remove only explicitly owned heuristic edges before a full synthesis replay. */
  deleteSynthesizedEdges(owners: readonly string[]): number {
    if (owners.length === 0) return 0;
    const placeholders = owners.map(() => '?').join(',');
    return this.db.prepare(`DELETE FROM edges WHERE provenance = 'heuristic'
      AND CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.synthesizedBy') END
        IN (${placeholders})`).run(...owners).changes;
  }

  /**
   * Start a SQLite-backed staging area for optional synthesis edges. Main
   * synthesis passes must all read the same committed graph snapshot; staging
   * avoids retaining their results in JS while keeping them invisible until
   * every pass has run. The source/target uniqueness matches the synthesizer's
   * historical first-pass-wins deduplication.
   */
  private stageSynthBatchStmt: SqliteStatement | null = null;
  private static readonly STAGE_SYNTH_CHUNK = 140; // 980 bind params < SQLite's 999 limit

  beginSynthesisEdgeStaging(): void {
    this.stageSynthBatchStmt = null;
    // Prefer a temp file over SQLite's process heap for graph-sized staging.
    // Builds compiled with a fixed temp-store policy may ignore this pragma.
    try { this.db.pragma('temp_store = FILE'); } catch { /* best effort */ }
    this.db.exec(`
      DROP TABLE IF EXISTS _codegraph_synthesis_edges;
      CREATE TEMP TABLE _codegraph_synthesis_edges (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        source TEXT NOT NULL,
        target TEXT NOT NULL,
        kind TEXT NOT NULL,
        metadata TEXT,
        line INTEGER,
        col INTEGER,
        provenance TEXT,
        UNIQUE(source, target)
      )
    `);
  }

  /** Stage one bounded synthesis chunk; returns newly accepted edge count. */
  stageSynthesisEdges(edges: Edge[]): number {
    if (edges.length === 0) return 0;
    const CHUNK = QueryBuilder.STAGE_SYNTH_CHUNK;
    if (!this.stageSynthBatchStmt) {
      const placeholders = Array.from({ length: CHUNK }, () => '(?,?,?,?,?,?,?)').join(',');
      this.stageSynthBatchStmt = this.db.prepare(
        `INSERT OR IGNORE INTO _codegraph_synthesis_edges (source, target, kind, metadata, line, col, provenance) VALUES ${placeholders}`
      );
    }
    const fullStmt = this.stageSynthBatchStmt;
    const params = new Array<string | number | null>(CHUNK * 7);
    return this.db.transaction(() => {
      let changed = 0;
      let i = 0;
      for (; i + CHUNK <= edges.length; i += CHUNK) {
        for (let j = 0; j < CHUNK; j++) {
          const edge = edges[i + j]!;
          const base = j * 7;
          params[base] = edge.source;
          params[base + 1] = edge.target;
          params[base + 2] = edge.kind;
          params[base + 3] = edge.metadata ? JSON.stringify(edge.metadata) : null;
          params[base + 4] = edge.line ?? null;
          params[base + 5] = edge.column ?? null;
          params[base + 6] = edge.provenance ?? null;
        }
        changed += fullStmt.run(...params).changes;
      }
      const rem = edges.length - i;
      if (rem > 0) {
        const tailPlaceholders = Array.from({ length: rem }, () => '(?,?,?,?,?,?,?)').join(',');
        const tailParams = new Array<string | number | null>(rem * 7);
        for (let j = 0; j < rem; j++) {
          const edge = edges[i + j]!;
          const base = j * 7;
          tailParams[base] = edge.source;
          tailParams[base + 1] = edge.target;
          tailParams[base + 2] = edge.kind;
          tailParams[base + 3] = edge.metadata ? JSON.stringify(edge.metadata) : null;
          tailParams[base + 4] = edge.line ?? null;
          tailParams[base + 5] = edge.column ?? null;
          tailParams[base + 6] = edge.provenance ?? null;
        }
        changed += this.db
          .prepare(
            `INSERT OR IGNORE INTO _codegraph_synthesis_edges (source, target, kind, metadata, line, col, provenance) VALUES ${tailPlaceholders}`
          )
          .run(...tailParams).changes;
      }
      return changed;
    })();
  }

  private prepareSynthesisStagingSliceOps() {
    const firstBoundStmt = this.db.prepare(`
      SELECT source, target FROM (
        SELECT source, target FROM _codegraph_synthesis_edges
        ORDER BY source, target LIMIT ?
      ) ORDER BY source DESC, target DESC LIMIT 1
    `);
    const nextBoundStmt = this.db.prepare(`
      SELECT source, target FROM (
        SELECT source, target FROM _codegraph_synthesis_edges
        WHERE (source, target) > (?, ?)
        ORDER BY source, target LIMIT ?
      ) ORDER BY source DESC, target DESC LIMIT 1
    `);
    const insertFirstSlice = this.db.transaction((endSource: string, endTarget: string) => {
      this.db
        .prepare(`
          INSERT OR IGNORE INTO edges (source, target, kind, metadata, line, col, provenance)
          SELECT s.source, s.target, s.kind, s.metadata, s.line, s.col, s.provenance
          FROM _codegraph_synthesis_edges s
          WHERE (s.source, s.target) <= (?, ?)
            AND EXISTS (SELECT 1 FROM nodes n WHERE n.id = s.source)
            AND EXISTS (SELECT 1 FROM nodes n WHERE n.id = s.target)
          ORDER BY s.source, s.target
        `)
        .run(endSource, endTarget);
    });
    const insertNextSlice = this.db.transaction(
      (afterSource: string, afterTarget: string, endSource: string, endTarget: string) => {
        this.db
          .prepare(`
            INSERT OR IGNORE INTO edges (source, target, kind, metadata, line, col, provenance)
            SELECT s.source, s.target, s.kind, s.metadata, s.line, s.col, s.provenance
            FROM _codegraph_synthesis_edges s
            WHERE (s.source, s.target) > (?, ?)
              AND (s.source, s.target) <= (?, ?)
              AND EXISTS (SELECT 1 FROM nodes n WHERE n.id = s.source)
              AND EXISTS (SELECT 1 FROM nodes n WHERE n.id = s.target)
            ORDER BY s.source, s.target
          `)
          .run(afterSource, afterTarget, endSource, endTarget);
      }
    );
    return { firstBoundStmt, nextBoundStmt, insertFirstSlice, insertNextSlice };
  }

  /**
   * Flush staged synthesis edges to the graph in bounded `(source, target)`-ordered
   * keyset transactions. Preserves B-tree sequential locality without holding a
   * single multi-dozen-second write lock.
   */
  flushSynthesisEdgeStaging(batchSize: number = 10_000): number {
    this.stageSynthBatchStmt = null;
    const limit = Math.max(1, Math.floor(batchSize));
    const stats = this.db
      .prepare('SELECT COUNT(*) AS count FROM _codegraph_synthesis_edges')
      .get() as { count: number };
    const total = stats.count;
    try {
      if (total > 0) {
        const { firstBoundStmt, nextBoundStmt, insertFirstSlice, insertNextSlice } =
          this.prepareSynthesisStagingSliceOps();
        let after: { source: string; target: string } | undefined;
        for (;;) {
          const bound = (
            after === undefined
              ? firstBoundStmt.get(limit)
              : nextBoundStmt.get(after.source, after.target, limit)
          ) as { source: string; target: string } | undefined;
          if (!bound) break;
          if (after === undefined) {
            insertFirstSlice(bound.source, bound.target);
          } else {
            insertNextSlice(after.source, after.target, bound.source, bound.target);
          }
          after = bound;
        }
      }
    } finally {
      this.db.exec('DROP TABLE IF EXISTS _codegraph_synthesis_edges');
      try { this.db.pragma('temp_store = MEMORY'); } catch { /* best effort */ }
    }
    return total;
  }

  /**
   * Cooperative async counterpart of `flushSynthesisEdgeStaging`: yields to the
   * event loop between bounded `(source, target)` keyset transactions so large
   * flushes on slow storage never starve heartbeats, signals, or WAL timers.
   */
  async flushSynthesisEdgeStagingCooperative(
    batchSize: number = 10_000,
    onYield?: () => Promise<void>
  ): Promise<number> {
    this.stageSynthBatchStmt = null;
    const limit = Math.max(1, Math.floor(batchSize));
    const stats = this.db
      .prepare('SELECT COUNT(*) AS count FROM _codegraph_synthesis_edges')
      .get() as { count: number };
    const total = stats.count;
    try {
      if (total > 0) {
        const { firstBoundStmt, nextBoundStmt, insertFirstSlice, insertNextSlice } =
          this.prepareSynthesisStagingSliceOps();
        let after: { source: string; target: string } | undefined;
        for (;;) {
          const bound = (
            after === undefined
              ? firstBoundStmt.get(limit)
              : nextBoundStmt.get(after.source, after.target, limit)
          ) as { source: string; target: string } | undefined;
          if (!bound) break;
          if (after === undefined) {
            insertFirstSlice(bound.source, bound.target);
          } else {
            insertNextSlice(after.source, after.target, bound.source, bound.target);
          }
          after = bound;
          if (onYield) await onYield();
        }
      }
    } finally {
      this.db.exec('DROP TABLE IF EXISTS _codegraph_synthesis_edges');
      try { this.db.pragma('temp_store = MEMORY'); } catch { /* best effort */ }
    }
    return total;
  }

  /** Remove an abandoned staging area after a normal exception. */
  discardSynthesisEdgeStaging(): void {
    this.stageSynthBatchStmt = null;
    this.db.exec('DROP TABLE IF EXISTS _codegraph_synthesis_edges');
    // configureConnection() normally keeps transient query work in memory.
    // Restore that connection policy after the graph-sized staging table is
    // gone so later interactive queries do not inherit disk-backed temp work.
    try { this.db.pragma('temp_store = MEMORY'); } catch { /* best effort */ }
  }

  private insertEdgesUnchecked(edges: Edge[]): void {
    const rows = edges.map((edge) => [
      edge.source,
      edge.target,
      edge.kind,
      edge.metadata ? JSON.stringify(edge.metadata) : null,
      edge.line ?? null,
      edge.column ?? null,
      edge.provenance ?? null,
    ]);
    this.runBatched(
      'insertEdges',
      'INSERT OR IGNORE INTO edges (source, target, kind, metadata, line, col, provenance) VALUES ',
      '(?,?,?,?,?,?,?)',
      rows,
      QueryBuilder.EDGE_BATCH_SIZES
    );
  }

  /**
   * Delete all edges from a source node
   */
  deleteEdgesBySource(sourceId: string): void {
    if (!this.stmts.deleteEdgesBySource) {
      this.stmts.deleteEdgesBySource = this.db.prepare('DELETE FROM edges WHERE source = ?');
    }
    this.stmts.deleteEdgesBySource.run(sourceId);
  }

  /**
   * Get outgoing edges from a node
   */
  /** Bounded adjacency for call paths, including explicit declaration bindings. */
  getCallPathEdges(id: string, direction: 'outgoing' | 'incoming', limit: number): Edge[] {
    const column = direction === 'outgoing' ? 'source' : 'target';
    const rows = this.db.prepare(`SELECT * FROM edges WHERE
      (${column} = ? AND kind = 'calls') OR
      ((source = ? OR target = ?) AND kind = 'defines') LIMIT ?`)
      .all(id, id, id, Math.max(1, Math.min(20001, Math.floor(limit)))) as EdgeRow[];
    return rows.map(rowToEdge);
  }

  getOutgoingEdges(sourceId: string, kinds?: EdgeKind[], provenance?: string): Edge[] {
    if ((kinds && kinds.length > 0) || provenance) {
      const stmtKey = `out:${kinds ? kinds.join(',') : ''}:${provenance ? '1' : '0'}`;
      let stmt = this.edgeQueryStmts.get(stmtKey);
      if (!stmt) {
        let sql = 'SELECT * FROM edges WHERE source = ?';
        if (kinds && kinds.length > 0) {
          sql += ` AND kind IN (${kinds.map(() => '?').join(',')})`;
        }
        if (provenance) {
          sql += ' AND provenance = ?';
        }
        stmt = this.db.prepare(sql);
        this.edgeQueryStmts.set(stmtKey, stmt);
      }
      const params: (string | number)[] = [sourceId];
      if (kinds && kinds.length > 0) params.push(...kinds);
      if (provenance) params.push(provenance);
      const rows = stmt.all(...params) as EdgeRow[];
      return rows.map(rowToEdge);
    }

    if (!this.stmts.getEdgesBySource) {
      this.stmts.getEdgesBySource = this.db.prepare('SELECT * FROM edges WHERE source = ?');
    }
    const rows = this.stmts.getEdgesBySource.all(sourceId) as EdgeRow[];
    return rows.map(rowToEdge);
  }

  /**
   * Get incoming edges to a node
   */
  getIncomingEdges(targetId: string, kinds?: EdgeKind[]): Edge[] {
    if (kinds && kinds.length > 0) {
      const stmtKey = `in:${kinds.join(',')}`;
      let stmt = this.edgeQueryStmts.get(stmtKey);
      if (!stmt) {
        const sql = `SELECT * FROM edges WHERE target = ? AND kind IN (${kinds.map(() => '?').join(',')})`;
        stmt = this.db.prepare(sql);
        this.edgeQueryStmts.set(stmtKey, stmt);
      }
      const rows = stmt.all(targetId, ...kinds) as EdgeRow[];
      return rows.map(rowToEdge);
    }

    if (!this.stmts.getEdgesByTarget) {
      this.stmts.getEdgesByTarget = this.db.prepare('SELECT * FROM edges WHERE target = ?');
    }
    const rows = this.stmts.getEdgesByTarget.all(targetId) as EdgeRow[];
    return rows.map(rowToEdge);
  }

  /** Locate direct uses of the selected definition and its paired declarations. */
  getReferenceSites(targetIds: string[], options: ReferenceSiteOptions): ReferenceSitePage {
    const { offset, limit, path: scope } = options;
    if (!Number.isSafeInteger(offset) || offset < 0 ||
        !Number.isSafeInteger(limit) || limit < 1 || limit >= Number.MAX_SAFE_INTEGER) {
      throw new RangeError('Reference pagination requires a nonnegative offset and a positive limit');
    }
    if (targetIds.length === 0) return { sites: [], hasMore: false };

    // Each selected edge already supplies its source node, so compare its path
    // literally. SQL wildcard characters in file or directory names stay literal.
    const params: (string | number)[] = [JSON.stringify(targetIds)];
    let pathFilter = '';
    if (scope && scope !== '.') {
      pathFilter = 'AND (src.file_path = ? OR instr(src.file_path, ?) = 1)';
      params.push(scope, scope + '/');
    }
    params.push(limit + 1, offset);

    // One source occurrence can have edges to both a declaration and its
    // definition, or parallel generic and specific edges. Pick one actual edge
    // deterministically before pagination. Synthetic dispatch links do not
    // describe occurrences, even when they carry a representative source line.
    const rows = this.db.prepare(`WITH occurrences AS (
      SELECT src.file_path AS filePath, e.line, e.col AS column, e.kind,
             src.qualified_name AS sourceQualifiedName,
             row_number() OVER (
               PARTITION BY src.file_path, e.line, e.col
               ORDER BY (e.kind = 'references'), src.end_line - src.start_line, e.kind, src.id, e.id
             ) AS occurrence
        FROM edges e
        JOIN nodes src ON src.id = e.source
        JOIN nodes target ON target.id = e.target
       WHERE e.target IN (SELECT value FROM json_each(?))
         AND e.kind IN ('calls', 'references', 'imports', 'instantiates', 'decorates', 'extends', 'implements', 'type_of', 'returns')
         AND e.line > 0 AND e.provenance IS NOT 'heuristic'
         -- Framework dispatch and fuzzy name fallback can point at inferred targets.
         AND coalesce(CASE WHEN json_valid(e.metadata)
                           THEN json_extract(e.metadata, '$.resolvedBy') END, '') NOT IN ('framework', 'fuzzy')
         -- A generic file-to-file dependency may record only a placeholder location.
         AND NOT (e.kind = 'references' AND src.kind = 'file' AND target.kind = 'file')
         ${pathFilter}
    )
    SELECT filePath, line, column, kind, sourceQualifiedName FROM occurrences
     WHERE occurrence = 1 ORDER BY filePath, line, column LIMIT ? OFFSET ?`)
      .all(...params) as ReferenceSite[];
    const hasMore = rows.length > limit;
    if (hasMore) rows.pop();
    return { sites: rows, hasMore };
  }

  /**
   * Find all edges where both source and target are in the given node set.
   * Useful for recovering inter-node connectivity after BFS.
   */
  findEdgesBetweenNodes(nodeIds: string[], kinds?: EdgeKind[]): Edge[] {
    if (nodeIds.length === 0) return [];

    const idsJson = JSON.stringify(nodeIds);
    let sql = `SELECT * FROM edges WHERE source IN (SELECT value FROM json_each(?)) AND target IN (SELECT value FROM json_each(?))`;
    const params: string[] = [idsJson, idsJson];

    if (kinds && kinds.length > 0) {
      sql += ` AND kind IN (${kinds.map(() => '?').join(',')})`;
      params.push(...kinds);
    }

    const rows = this.db.prepare(sql).all(...params) as EdgeRow[];
    return rows.map(rowToEdge);
  }

  /**
   * Distinct file paths that DEPEND ON `filePath`: every file containing a
   * symbol with a cross-file edge (any kind except `contains`) into a symbol
   * of this file. This is the file-level projection of the symbol dependency
   * graph and the basis for blast-radius / `affected` test selection.
   *
   * It deliberately does NOT restrict to `imports` edges. In this graph an
   * `imports` edge connects a file to its own local import declarations
   * (it is always same-file), so an imports-only lookup returns zero
   * cross-file dependents for every file. The real cross-file dependency
   * signal is the resolved call/reference graph — calls, references,
   * instantiates, extends, implements, overrides, type_of, returns,
   * decorates — exactly what {@link GraphTraverser.getImpactRadius} traverses.
   * `contains` is excluded: a parent containing a symbol does not *depend* on
   * it. One indexed query (idx_nodes_file_path + idx_edges_target_kind).
   */
  getDependentFilePaths(filePath: string): string[] {
    const sql = `SELECT DISTINCT src.file_path AS fp
      FROM edges e
      JOIN nodes tgt ON tgt.id = e.target
      JOIN nodes src ON src.id = e.source
      WHERE tgt.file_path = ?
        AND e.kind != 'contains'
        AND src.file_path != ?`;
    const rows = this.db.prepare(sql).all(filePath, filePath) as Array<{ fp: string }>;
    return rows.map((r) => r.fp);
  }

  /**
   * Distinct file paths that `filePath` DEPENDS ON — the inverse of
   * {@link getDependentFilePaths}: every file containing a symbol that a
   * symbol of this file has a cross-file edge into. Same edge-kind rules
   * (all kinds except `contains`); same reason imports-only is insufficient.
   */
  getDependencyFilePaths(filePath: string): string[] {
    const sql = `SELECT DISTINCT tgt.file_path AS fp
      FROM edges e
      JOIN nodes src ON src.id = e.source
      JOIN nodes tgt ON tgt.id = e.target
      WHERE src.file_path = ?
        AND e.kind != 'contains'
        AND tgt.file_path != ?`;
    const rows = this.db.prepare(sql).all(filePath, filePath) as Array<{ fp: string }>;
    return rows.map((r) => r.fp);
  }

  // ===========================================================================
  // File Operations
  // ===========================================================================

  /**
   * Insert or update a file record
   */
  upsertFile(file: FileRecord): void {
    if (!this.stmts.upsertFile) {
      this.stmts.upsertFile = this.db.prepare(`
        INSERT INTO files (path, content_hash, language, size, modified_at, indexed_at, node_count, errors, generated)
        VALUES (@path, @contentHash, @language, @size, @modifiedAt, @indexedAt, @nodeCount, @errors, @generated)
        ON CONFLICT(path) DO UPDATE SET
          content_hash = @contentHash,
          language = @language,
          size = @size,
          modified_at = @modifiedAt,
          indexed_at = @indexedAt,
          node_count = @nodeCount,
          errors = @errors,
          generated = @generated
      `);
    }

    this.stmts.upsertFile.run({
      path: file.path,
      contentHash: file.contentHash,
      language: file.language,
      size: file.size,
      modifiedAt: file.modifiedAt,
      indexedAt: file.indexedAt,
      nodeCount: file.nodeCount,
      errors: file.errors ? JSON.stringify(file.errors) : null,
      generated: file.generated === undefined ? null : (file.generated ? 1 : 0),
    });
  }

  /** Refresh verified unchanged files without touching their indexing result. */
  refreshUnchangedFileStats(files: readonly UnchangedFileStatUpdate[]): number {
    if (files.length === 0) return 0;
    const stmt = this.stmts.refreshUnchangedFileStats ??= this.db.prepare(`
      UPDATE files SET size = ?, modified_at = ?
      WHERE path = ? AND content_hash = ? AND size = ? AND modified_at = ? AND indexed_at = ?
    `);
    // Only acknowledge the version that was actually compared. Never recreate
    // a deleted row or overwrite a newer indexer/recovery result with an upsert.
    // Keep indexed_at, node_count, language, errors and all graph data intact.
    return this.db.transaction(() => {
      let updated = 0;
      for (const file of files) {
        updated += stmt.run(file.size, file.modifiedAt, file.path, file.contentHash,
          file.previousSize, file.previousModifiedAt, file.indexedAt).changes;
      }
      return updated;
    })();
  }

  /** Compose synchronous deletion/proof/reference helpers in one transaction. */
  runRemovalTransaction(operation: () => void): void {
    this.db.transaction(operation)();
  }

  /**
   * Lazy, bounded admission probe for a potential multi-file removal batch.
   * Include every variable-length core-row column and caller journal overhead.
   * Incident edges are counted twice when internal to a file, conservatively.
   * Payload/work bounds do not predict B-tree/index/FTS dirty-page bytes.
   */
  getRemovalCost(filePath: string, maxNodes: number, maxWorkRows: number): RemovalCost {
    if (!this.removalCostStmts) {
      const bytes = (columns: string[]): string => columns
        .map(column => `COALESCE(length(CAST(${column} AS BLOB)),0)`).join('+');
      const aggregate = (rows: string): string =>
        `SELECT COUNT(*) AS n, COALESCE(SUM(bytes),0) AS bytes FROM (${rows})`;
      const edgeBytes = bytes(['e.source', 'e.target', 'e.kind', 'e.metadata', 'e.provenance']);
      this.removalCostStmts = {
        nodes: this.db.prepare(aggregate(`SELECT ${bytes(['id', 'kind', 'name', 'qualified_name',
          'file_path', 'language', 'docstring', 'signature', 'visibility', 'decorators',
          'type_parameters', 'return_type'])}+96 AS bytes FROM nodes WHERE file_path=? LIMIT ?`)),
        incoming: this.db.prepare(aggregate(`SELECT ${edgeBytes}+${bytes(['s.file_path', 'm.key', 'm.value'])}
          +128 AS bytes FROM nodes n JOIN edges e ON e.target=n.id
          JOIN nodes s ON s.id=e.source
          LEFT JOIN project_metadata m ON m.key='sync-retry:rewire:'||s.file_path
          WHERE n.file_path=? LIMIT ?`)),
        outgoing: this.db.prepare(aggregate(`SELECT ${edgeBytes}+40 AS bytes
          FROM nodes n JOIN edges e ON e.source=n.id WHERE n.file_path=? LIMIT ?`)),
        refs: this.db.prepare(aggregate(`SELECT ${bytes(['r.from_node_id', 'r.reference_name',
          'r.reference_kind', 'r.candidates', 'r.file_path', 'r.language', 'r.status', 'r.name_tail'])}
          +64 AS bytes FROM nodes n JOIN unresolved_refs r ON r.from_node_id=n.id
          WHERE n.file_path=? LIMIT ?`)),
        file: this.db.prepare(aggregate(`SELECT ${bytes(['path', 'content_hash', 'language', 'errors'])}
          +64 AS bytes FROM files WHERE path=?`)),
        metadata: this.db.prepare(aggregate(`SELECT ${bytes(['key', 'value'])}+32 AS bytes
          FROM project_metadata WHERE key IN ('sync-retry:done:'||?, 'sync-retry:pending:'||?,
          'sync-retry:rewire:'||?, 'sync-append-delta:pending:'||?)`)),
      };
    }
    type CostRow = { n: number; bytes: number };
    const stmts = this.removalCostStmts;
    const nodes = stmts.nodes.get(filePath, maxNodes + 1) as CostRow;
    const incoming = stmts.incoming.get(filePath, maxWorkRows + 1) as CostRow;
    const outgoing = stmts.outgoing.get(filePath, maxWorkRows + 1) as CostRow;
    const refs = stmts.refs.get(filePath, maxWorkRows + 1) as CostRow;
    const file = stmts.file.get(filePath) as CostRow;
    const metadata = stmts.metadata.get(filePath, filePath, filePath, filePath) as CostRow;
    return { nodes: nodes.n, workRows: nodes.n + incoming.n + outgoing.n + refs.n,
      payloadBytes: nodes.bytes + incoming.bytes + outgoing.bytes + refs.bytes + file.bytes + metadata.bytes };
  }

  /** Delete a file and atomically retain any callers that need source recovery. */
  deleteFile(filePath: string, recoveryMetadata?: Record<string, string>): void {
    this.db.transaction(() => {
      if (recoveryMetadata) {
        for (const [key, value] of Object.entries(recoveryMetadata)) this.setMetadata(key, value);
      }
      this.deleteNodesByFile(filePath);
      if (!this.stmts.deleteFile) {
        this.stmts.deleteFile = this.db.prepare('DELETE FROM files WHERE path = ?');
      }
      this.stmts.deleteFile.run(filePath);
    })();
  }

  /**
   * Get a file record by path
   */
  getFileByPath(filePath: string): FileRecord | null {
    if (!this.stmts.getFileByPath) {
      this.stmts.getFileByPath = this.db.prepare('SELECT * FROM files WHERE path = ?');
    }
    const row = this.stmts.getFileByPath.get(filePath) as FileRow | undefined;
    return row ? rowToFileRecord(row) : null;
  }

  /**
   * Get all tracked files
   */
  getAllFiles(): FileRecord[] {
    if (!this.stmts.getAllFiles) {
      this.stmts.getAllFiles = this.db.prepare('SELECT * FROM files ORDER BY path');
    }
    const rows = this.stmts.getAllFiles.all() as FileRow[];
    return rows.map(rowToFileRecord);
  }

  /**
   * Most recent index timestamp (ms since epoch) across all tracked files, or
   * null when nothing is indexed yet. One indexed aggregate, no per-row scan. (#329)
   */
  getLastIndexedAt(): number | null {
    const row = this.db
      .prepare('SELECT MAX(indexed_at) AS last FROM files')
      .get() as { last: number | null } | undefined;
    return row?.last ?? null;
  }

  /**
   * Get files that need re-indexing (hash changed)
   */
  getStaleFiles(currentHashes: Map<string, string>): FileRecord[] {
    const files = this.getAllFiles();
    return files.filter((f) => {
      const currentHash = currentHashes.get(f.path);
      return currentHash && currentHash !== f.contentHash;
    });
  }

  // ===========================================================================
  // Unresolved References
  // ===========================================================================

  /**
   * Insert an unresolved reference
   */
  insertUnresolvedRef(ref: UnresolvedReference): void {
    if (!this.stmts.insertUnresolved) {
      this.stmts.insertUnresolved = this.db.prepare(`
        INSERT INTO unresolved_refs (from_node_id, reference_name, reference_kind, line, col, candidates, file_path, language)
        VALUES (@fromNodeId, @referenceName, @referenceKind, @line, @col, @candidates, @filePath, @language)
      `);
    }

    this.stmts.insertUnresolved.run({
      fromNodeId: ref.fromNodeId,
      referenceName: ref.referenceName,
      referenceKind: ref.referenceKind,
      line: ref.line,
      col: ref.column,
      candidates: ref.candidates ? JSON.stringify(ref.candidates) : null,
      filePath: ref.filePath ?? '',
      language: ref.language ?? 'unknown',
    });
  }

  /**
   * Insert multiple unresolved references in a transaction
   */
  insertUnresolvedRefsBatch(refs: UnresolvedReference[]): void {
    if (refs.length === 0) return;
    const insert = this.db.transaction(() => {
      const rows = refs.map((ref) => [
        ref.fromNodeId,
        ref.referenceName,
        ref.referenceKind,
        ref.line,
        ref.column,
        ref.candidates ? JSON.stringify(ref.candidates) : null,
        ref.filePath ?? '',
        ref.language ?? 'unknown',
      ]);
      this.runBatched(
        'insertUnresolvedRefs',
        'INSERT INTO unresolved_refs (from_node_id, reference_name, reference_kind, line, col, candidates, file_path, language) VALUES ',
        '(?,?,?,?,?,?,?,?)',
        rows
      );
    });
    insert();
  }

  /**
   * Delete unresolved references from a node
   */
  deleteUnresolvedByNode(nodeId: string): void {
    if (!this.stmts.deleteUnresolvedByNode) {
      this.stmts.deleteUnresolvedByNode = this.db.prepare(
        'DELETE FROM unresolved_refs WHERE from_node_id = ?'
      );
    }
    this.stmts.deleteUnresolvedByNode.run(nodeId);
  }

  /**
   * Get unresolved references by name (for resolution)
   */
  getUnresolvedByName(name: string): UnresolvedReference[] {
    if (!this.stmts.getUnresolvedByName) {
      this.stmts.getUnresolvedByName = this.db.prepare(
        'SELECT * FROM unresolved_refs WHERE reference_name = ?'
      );
    }
    const rows = this.stmts.getUnresolvedByName.all(name) as UnresolvedRefRow[];
    return rows.map((row) => ({
      rowId: row.id,
      fromNodeId: row.from_node_id,
      referenceName: row.reference_name,
      referenceKind: row.reference_kind as EdgeKind,
      line: row.line,
      column: row.col,
      candidates: row.candidates ? safeJsonParse(row.candidates, undefined) : undefined,
      filePath: row.file_path,
      language: row.language as Language,
    }));
  }

  /**
   * Get all unresolved references
   */
  getUnresolvedReferences(): UnresolvedReference[] {
    const rows = this.db.prepare('SELECT * FROM unresolved_refs').all() as UnresolvedRefRow[];
    return rows.map((row) => ({
      rowId: row.id,
      fromNodeId: row.from_node_id,
      referenceName: row.reference_name,
      referenceKind: row.reference_kind as EdgeKind,
      line: row.line,
      column: row.col,
      candidates: row.candidates ? safeJsonParse(row.candidates, undefined) : undefined,
      filePath: row.file_path,
      language: row.language as Language,
    }));
  }

  /**
   * Get the count of unresolved references without loading them into memory
   */
  getUnresolvedReferencesCount(): number {
    if (!this.stmts.getUnresolvedCount) {
      this.stmts.getUnresolvedCount = this.db.prepare(
        "SELECT COUNT(*) as count FROM unresolved_refs WHERE status = 'pending'"
      );
    }
    const row = this.stmts.getUnresolvedCount.get() as { count: number };
    return row.count;
  }

  /**
   * Get a batch of unresolved references using LIMIT/OFFSET pagination.
   * Used to process references in bounded memory chunks.
   */
  getUnresolvedReferencesBatch(offset: number, limit: number): UnresolvedReference[] {
    if (!this.stmts.getUnresolvedBatch) {
      this.stmts.getUnresolvedBatch = this.db.prepare(
        "SELECT * FROM unresolved_refs WHERE status = 'pending' ORDER BY id LIMIT ? OFFSET ?"
      );
    }
    const rows = this.stmts.getUnresolvedBatch.all(limit, offset) as UnresolvedRefRow[];
    return rows.map((row) => ({
      rowId: row.id,
      fromNodeId: row.from_node_id,
      referenceName: row.reference_name,
      referenceKind: row.reference_kind as EdgeKind,
      line: row.line,
      column: row.col,
      candidates: row.candidates ? safeJsonParse(row.candidates, undefined) : undefined,
      filePath: row.file_path,
      language: row.language as Language,
    }));
  }

  /**
   * Get the next unresolved-reference batch by primary-key seek.
   *
   * This preserves the row order used by the legacy OFFSET reader while
   * avoiding repeated scans from the beginning of the table. The row id also
   * gives the resolver an exact cleanup key for duplicate same-name call sites.
   */
  getUnresolvedReferencesBatchAfter(afterRowId: number, limit: number): UnresolvedReference[] {
    if (!this.stmts.getUnresolvedBatchAfter) {
      this.stmts.getUnresolvedBatchAfter = this.db.prepare(
        "SELECT * FROM unresolved_refs WHERE status = 'pending' AND id > ? ORDER BY id LIMIT ?"
      );
    }
    const rows = this.stmts.getUnresolvedBatchAfter.all(afterRowId, limit) as UnresolvedRefRow[];
    return rows.map((row) => ({
      rowId: row.id,
      fromNodeId: row.from_node_id,
      referenceName: row.reference_name,
      referenceKind: row.reference_kind as EdgeKind,
      line: row.line,
      column: row.col,
      candidates: row.candidates ? safeJsonParse(row.candidates, undefined) : undefined,
      filePath: row.file_path,
      language: row.language as Language,
    }));
  }

  /**
   * Get all tracked file paths (lightweight — no full FileRecord objects)
   */
  getAllFilePaths(): string[] {
    if (!this.stmts.getAllFilePaths) {
      this.stmts.getAllFilePaths = this.db.prepare('SELECT path FROM files ORDER BY path');
    }
    const rows = this.stmts.getAllFilePaths.all() as Array<{ path: string }>;
    return rows.map((r) => r.path);
  }

  /**
   * Get all distinct node names (lightweight — just name strings for pre-filtering)
   */
  getAllNodeNames(): string[] {
    if (!this.stmts.getAllNodeNames) {
      this.stmts.getAllNodeNames = this.db.prepare('SELECT DISTINCT name FROM nodes');
    }
    const rows = this.stmts.getAllNodeNames.all() as Array<{ name: string }>;
    return rows.map((r) => r.name);
  }

  /** Read the unpersisted inheritance of this exact source type. Failed rows
   * also matter: a newly restored base can be queried before its retry group. */
  getPendingSupertypes(nodeId: string): UnresolvedReference[] {
    if (!this.stmts.getPendingSupertypes) this.stmts.getPendingSupertypes = this.db.prepare(
      "SELECT * FROM unresolved_refs WHERE from_node_id=? AND status IN ('pending','failed') " +
      "AND reference_kind IN ('extends','implements') ORDER BY line,col,reference_name"
    );
    const rows = this.stmts.getPendingSupertypes.all(nodeId) as UnresolvedRefRow[];
    return rows.map(row => ({rowId:row.id, fromNodeId:row.from_node_id,
      referenceName:row.reference_name, referenceKind:row.reference_kind as EdgeKind,
      line:row.line, column:row.col, filePath:row.file_path, language:row.language as Language}));
  }

  /** Exact Set-like membership using idx_nodes_name; no full node materialization. */
  hasNodeName(name: string): boolean {
    if (!this.stmts.hasNodeName) {
      this.stmts.hasNodeName = this.db.prepare('SELECT 1 FROM nodes WHERE name = ? COLLATE BINARY LIMIT 1');
    }
    return Boolean(this.stmts.hasNodeName.get(name));
  }

  /**
   * Get unresolved references scoped to specific file paths.
   * Uses the idx_unresolved_file_path index for efficient lookup.
   */
  getUnresolvedReferencesByFiles(filePaths: string[]): UnresolvedReference[] {
    if (filePaths.length === 0) return [];

    // Chunk under SQLite's parameter limit: the first sync of a very large repo
    // passes every changed file here, which an unbounded `IN (...)` would bind
    // as one parameter each — exceeding MAX_VARIABLE_NUMBER and aborting with
    // "too many SQL variables". (#540)
    const rows: UnresolvedRefRow[] = [];
    for (let i = 0; i < filePaths.length; i += SQLITE_PARAM_CHUNK_SIZE) {
      const chunk = filePaths.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const chunkRows = this.db
        .prepare(
          `SELECT * FROM unresolved_refs WHERE status = 'pending' AND file_path IN (${placeholders})`
        )
        .all(...chunk) as UnresolvedRefRow[];
      // This compatibility API still materializes the whole result. Never
      // expand an unbounded SQL result into function arguments; sync uses the
      // bounded readers below instead.
      for (const row of chunkRows) rows.push(row);
    }

    return rows.map((row) => ({
      rowId: row.id,
      fromNodeId: row.from_node_id,
      referenceName: row.reference_name,
      referenceKind: row.reference_kind as EdgeKind,
      line: row.line,
      column: row.col,
      candidates: row.candidates ? safeJsonParse(row.candidates, undefined) : undefined,
      filePath: row.file_path,
      language: row.language as Language,
    }));
  }

  /**
   * Snapshot incoming cross-file edges pointing TO nodes in `filePath`,
   * before those nodes are deleted.  These edges are from nodes in OTHER
   * files to nodes in THIS file — edge re-wiring will try to re-create them
   * after re-insertion by matching target (name, kind) to new node IDs.
   *
   * Returns an empty array when there are no incoming cross-file edges.
   */
  getIncomingCrossFileEdges(filePath: string): SavedCrossFileEdge[] {
    const sql = `SELECT e.source, e.kind, e.metadata, e.line, e.col, e.provenance,
       nt.name  AS target_name,
       nt.kind  AS target_kind,
       nt.id AS target_id,
       nt.qualified_name AS target_qualified_name,
       nt.signature AS target_signature,
       nt.is_declaration AS target_is_declaration,
       ns.file_path AS source_file_path,
       ns.language AS source_language
FROM nodes nt
JOIN edges e ON e.target = nt.id
JOIN nodes ns ON ns.id = e.source
WHERE nt.file_path = ?
  AND ns.file_path != ?`;

    const rows = this.db
      .prepare(sql)
      .all(filePath, filePath) as Array<{
      source: string;
      kind: string;
      metadata: string | null;
      line: number | null;
      col: number | null;
      provenance: string | null;
      target_name: string;
      target_kind: string;
      target_id: string;
      target_qualified_name: string;
      target_signature: string | null;
      target_is_declaration: number | null;
      source_file_path: string;
      source_language: string;
    }>;

    return rows.map((r) => ({
      sourceId: r.source,
      sourceFilePath: r.source_file_path,
      sourceLanguage: r.source_language as Language,
      targetName: r.target_name,
      targetKind: r.target_kind,
      targetId: r.target_id,
      targetQualifiedName: r.target_qualified_name,
      targetSignature: r.target_signature,
      targetIsDeclaration: Boolean(r.target_is_declaration),
      edgeKind: r.kind,
      metadata: r.metadata,
      line: r.line,
      col: r.col,
      provenance: r.provenance,
    }));
  }

  /** Bounded fan-in probe before moving an expensive file replacement off-loop. */
  hasManyIncomingEdges(filePath: string): boolean {
    const row = this.db.prepare(`SELECT COUNT(*) AS count FROM (
      SELECT 1 FROM nodes n JOIN edges e ON e.target = n.id
      WHERE n.file_path = ? LIMIT 2000
    )`).get(filePath) as { count: number };
    return row.count >= 2000;
  }

  /**
   * Find files that should be re-resolved when the given files change.
   *
   * Strategy: for each changed file, find the headers it imports (outgoing
   * `imports` edges to file nodes), then find every other file that imports
   * those same headers. These co-importers share the same declaration surface
   * as the changed file — when a definition moves, their cross-file edges
   * (calls → function, references → variable) are cascade-deleted during
   * re-index and need to be restored.
   *
   * Returns file paths distinct from the input set.
   */
  getCoImporters(changedFilePaths: string[]): string[] {
    if (changedFilePaths.length === 0) return [];
    const fpPlaceholders = changedFilePaths.map(() => '?').join(',');
    const sql = `SELECT DISTINCT n.file_path
FROM edges e
JOIN nodes n ON n.id = e.source
WHERE e.kind = 'imports'
  AND e.target IN (
    SELECT DISTINCT e2.target
    FROM edges e2
    JOIN nodes s2 ON s2.id = e2.source
    WHERE e2.kind = 'imports'
      AND s2.file_path IN (${fpPlaceholders})
  )
  AND n.file_path NOT IN (${fpPlaceholders})`;
    const allPaths = changedFilePaths.concat(changedFilePaths); // for two IN clauses
    const rows = this.db.prepare(sql).all(...allPaths) as Array<{ file_path: string }>;
    return rows.map(r => r.file_path);
  }

  /**
   * Delete all unresolved references (after resolution)
   */
  clearUnresolvedReferences(): void {
    this.db.exec('DELETE FROM unresolved_refs');
  }

  /**
   * Delete resolved references by their IDs
   */
  deleteResolvedReferences(fromNodeIds: string[]): void {
    if (fromNodeIds.length === 0) return;
    const placeholders = fromNodeIds.map(() => '?').join(',');
    this.db.prepare(`DELETE FROM unresolved_refs WHERE from_node_id IN (${placeholders})`).run(...fromNodeIds);
  }

  /**
   * Delete specific resolved references by (fromNodeId, referenceName, referenceKind) tuples.
   * More precise than deleteResolvedReferences — only removes refs that were actually resolved.
   */
  deleteSpecificResolvedReferences(refs: Array<{ fromNodeId: string; referenceName: string; referenceKind: string }>): void {
    if (refs.length === 0) return;
    const stmt = this.db.prepare(
      'DELETE FROM unresolved_refs WHERE from_node_id = ? AND reference_name = ? AND reference_kind = ?'
    );
    const deleteMany = this.db.transaction((items: typeof refs) => {
      for (const ref of items) {
        stmt.run(ref.fromNodeId, ref.referenceName, ref.referenceKind);
      }
    });
    deleteMany(refs);
  }

  /**
   * Delete exactly the unresolved-reference rows that were processed.
   *
   * The legacy tuple delete intentionally remains for references constructed
   * outside SQLite, but database batches always carry row ids. A tuple omits
   * line/column and can therefore remove a same-key sibling that belongs to a
   * later batch, silently losing that sibling's edge.
   */
  private deleteReferencesByRowIdsInTx(rowIds: number[]): number {
    if (rowIds.length === 0) return 0;
    let changed = 0;
    for (let i = 0; i < rowIds.length; i += SQLITE_PARAM_CHUNK_SIZE) {
      const chunk = rowIds.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
      if (chunk.length === SQLITE_PARAM_CHUNK_SIZE) {
        if (!this.stmts.deleteRefsByRowIdsFull) {
          const placeholders = new Array(SQLITE_PARAM_CHUNK_SIZE).fill('?').join(',');
          this.stmts.deleteRefsByRowIdsFull = this.db.prepare(
            `DELETE FROM unresolved_refs WHERE id IN (${placeholders})`
          );
        }
        changed += this.stmts.deleteRefsByRowIdsFull.run(...chunk).changes;
      } else {
        const placeholders = chunk.map(() => '?').join(',');
        changed += this.db
          .prepare(`DELETE FROM unresolved_refs WHERE id IN (${placeholders})`)
          .run(...chunk).changes;
      }
    }
    return changed;
  }

  deleteReferencesByRowIds(rowIds: number[]): number {
    if (rowIds.length === 0) return 0;
    return this.db.transaction(() => this.deleteReferencesByRowIdsInTx(rowIds))();
  }

  /** Preserve exact deferred rows before first-pass cleanup parks them. */
  journalDeferredConformanceReferences(rowIds: readonly number[]): void {
    if (rowIds.length === 0) return;
    const changes: Record<string, string> = { index_conformance_pending: '1' };
    for (const id of rowIds) changes[`resolution-deferred:${id}`] = String(id);
    this.applyMetadataChanges(changes);
  }

  /** Recover only journaled rows, never every historical failed reference. */
  recoverDeferredConformanceReferences(): void {
    if (this.getMetadata('index_conformance_pending') === null) return;
    const rows = this.db.prepare(`SELECT key,value FROM project_metadata
      WHERE key >= 'resolution-deferred:' AND key < 'resolution-deferred;'`);
    const update = this.db.prepare("UPDATE unresolved_refs SET status = 'pending' WHERE id = ?");
    this.db.transaction(() => {
      for (const row of rows.iterate() as Iterable<{ key: string; value: string }>) {
        const id = Number(row.value);
        if (!Number.isSafeInteger(id) || id < 1 || row.key !== `resolution-deferred:${id}`) {
          throw new Error('Invalid deferred-reference journal; run "codegraph index --force" to rebuild it.');
        }
        update.run(id);
      }
    })();
  }

  /** A complete full synthesis and conformance pass has covered this journal. */
  clearDeferredConformanceReferences(): void {
    if (this.getMetadata('index_conformance_pending') === null) return;
    this.db.transaction(() => {
      this.db.exec(`DELETE FROM project_metadata WHERE key >= 'resolution-deferred:' AND key < 'resolution-deferred;'`);
      this.db.exec("DELETE FROM project_metadata WHERE key = 'index_conformance_pending'");
    })();
  }

  /** Write ahead of a required final resolution pass, using its exact row IDs. */
  markReferencesPendingByRowIds(rowIds: number[]): void {
    if (rowIds.length === 0) return;
    const statement = this.db.prepare("UPDATE unresolved_refs SET status = 'pending' WHERE id = ?");
    this.db.transaction(() => {
      for (const id of rowIds) statement.run(id);
    })();
  }

  private markReferencesFailedByRowIdsInTx(
    refs: Array<{ rowId: number; referenceName: string }>
  ): number {
    if (refs.length === 0) return 0;
    if (!this.stmts.markRefFailedByRowId) {
      this.stmts.markRefFailedByRowId = this.db.prepare(
        "UPDATE unresolved_refs SET status = 'failed', name_tail = CASE " +
        "WHEN reference_kind = 'imports' AND language IN ('c', 'cpp') THEN ? ELSE ? END WHERE id = ?"
      );
    }
    const statement = this.stmts.markRefFailedByRowId;
    let changed = 0;
    for (const ref of refs) {
      const name = ref.referenceName;
      const slash = name.lastIndexOf('/');
      const baseName = slash >= 0 ? name.slice(slash + 1) : name;
      changed += statement.run(baseName, referenceNameTail(name), ref.rowId).changes;
    }
    return changed;
  }

  /** Park database-backed references that a completed pass could not resolve. */
  markReferencesFailedByRowIds(
    refs: Array<{ rowId: number; referenceName: string }>
  ): number {
    if (refs.length === 0) return 0;
    return this.db.transaction(() => this.markReferencesFailedByRowIdsInTx(refs))();
  }

  /**
   * Commit one resolved batch atomically in a single SQLite transaction:
   * insert resolved edges (skipping redundant PK existence probes when endpoints
   * come from the DB, with an automatic FK-error fallback), delete resolved ref
   * rows, and mark unresolved ref rows as failed.
   */
  commitResolutionBatch(
    edges: Edge[],
    resolvedRowIds: number[],
    failedByRowId: Array<{ rowId: number; referenceName: string }>
  ): number {
    const runCleanup = (): number => {
      let removed = 0;
      if (resolvedRowIds.length > 0) removed += this.deleteReferencesByRowIdsInTx(resolvedRowIds);
      if (failedByRowId.length > 0) removed += this.markReferencesFailedByRowIdsInTx(failedByRowId);
      return removed;
    };
    try {
      return this.db.transaction(() => {
        if (edges.length > 0) this.insertEdgesUnchecked(edges);
        return runCleanup();
      })();
    } catch (err) {
      if (err instanceof Error && /FOREIGN KEY/i.test(err.message)) {
        return this.db.transaction(() => {
          if (edges.length > 0) {
            const endpointIds = new Set<string>();
            for (const edge of edges) {
              endpointIds.add(edge.source);
              endpointIds.add(edge.target);
            }
            const existing = this.getExistingNodeIds([...endpointIds]);
            this.insertEdgesUnchecked(
              edges.filter((edge) => existing.has(edge.source) && existing.has(edge.target))
            );
          }
          return runCleanup();
        })();
      }
      throw err;
    }
  }

  /**
   * Batch-fetch `(id, kind)` pairs without hydrating full Node rows (used by
   * ReferenceResolver.createEdges to avoid millions of single-row SELECT *).
   */
  getNodeKindsByIds(ids: readonly string[]): Map<string, NodeKind> {
    const result = new Map<string, NodeKind>();
    if (ids.length === 0) return result;
    for (let i = 0; i < ids.length; i += SQLITE_PARAM_CHUNK_SIZE) {
      const chunk = ids.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(`SELECT id, kind FROM nodes WHERE id IN (${placeholders})`)
        .all(...chunk) as Array<{ id: string; kind: string }>;
      for (const row of rows) {
        result.set(row.id, row.kind as NodeKind);
      }
    }
    return result;
  }

  /**
   * Superset of C/C++ macro symbol names (`kind = 'macro'` or `#define` constants)
   * for O(1) skipping of `isVisibleCppMacro` on ordinary C/C++ function calls.
   */
  getCppFunctionMacroNames(): Set<string> {
    const out = new Set<string>();
    const rows = this.db
      .prepare(
        `SELECT DISTINCT name FROM nodes WHERE kind = 'macro' AND language IN ('c', 'cpp')
         UNION
         SELECT DISTINCT name FROM nodes WHERE kind = 'constant' AND language IN ('c', 'cpp') AND signature LIKE '%define%'`
      )
      .all() as Array<{ name: string }>;
    for (const row of rows) out.add(row.name);
    return out;
  }

  /** Indexed point-lookup counterpart of `getCppFunctionMacroNames()` for incremental sync. */
  hasCppFunctionMacroNameExact(name: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 FROM nodes
         WHERE name = ? AND language IN ('c', 'cpp')
           AND (kind = 'macro' OR (kind = 'constant' AND signature LIKE '%define%'))
         LIMIT 1`
      )
      .get(name);
    return row !== undefined;
  }

  /** Indexed point-lookup counterpart of `getCppClassQualifiedNames()` for incremental sync. */
  hasCppClassQualifiedNameExact(qualifiedName: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 FROM nodes
         WHERE qualified_name = ? AND language IN ('c', 'cpp')
           AND kind IN ('class', 'struct', 'union')
         LIMIT 1`
      )
      .get(qualifiedName);
    return row !== undefined;
  }

  /** Indexed point-lookup counterpart of `getCppNamespaceQualifiedNames()` for incremental sync. */
  hasCppNamespaceQualifiedNameExact(qualifiedName: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 FROM nodes
         WHERE qualified_name = ? AND language IN ('c', 'cpp')
           AND kind = 'namespace'
         LIMIT 1`
      )
      .get(qualifiedName);
    return row !== undefined;
  }

  /** Indexed point-lookup counterpart of `getCppTypeAliasNames()` for incremental sync. */
  hasCppTypeAliasNameExact(name: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 FROM nodes
         WHERE name = ? AND language IN ('c', 'cpp')
           AND kind = 'type_alias'
         LIMIT 1`
      )
      .get(name);
    return row !== undefined;
  }

  /** Distinct C/C++ `type_alias` unqualified names (lightweight string set without `rowToNode`). */
  getCppTypeAliasNames(): Set<string> {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT name FROM nodes
         WHERE language IN ('c', 'cpp') AND kind = 'type_alias'`
      )
      .all() as Array<{ name: string }>;
    const names = new Set<string>();
    for (const row of rows) names.add(row.name);
    return names;
  }

  /** Indexed point-lookup counterpart of `getCppPureHeaderNamespaces().names` for incremental sync. */
  isCppPureNamespaceNameExact(name: string): boolean {
    const row = this.db
      .prepare(
        `SELECT (
           EXISTS(
             SELECT 1 FROM nodes
             WHERE name = ? AND language IN ('c', 'cpp') AND kind = 'namespace'
           )
           AND NOT EXISTS(
             SELECT 1 FROM nodes
             WHERE name = ? AND language IN ('c', 'cpp')
               AND kind IN ('class', 'struct', 'union', 'enum', 'interface', 'module', 'type_alias')
           )
         ) AS ok`
      )
      .get(name, name) as { ok: number } | undefined;
    return row?.ok === 1;
  }

  /** Indexed point-lookup counterpart of `getCppPureHeaderNamespaces().headerQualifiedNames` for incremental sync. */
  isCppHeaderNamespaceQualifiedExact(qualifiedName: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 FROM nodes
         WHERE qualified_name = ? AND language IN ('c', 'cpp')
           AND kind = 'namespace'
           AND lower(file_path) NOT LIKE '%.cpp'
           AND lower(file_path) NOT LIKE '%.cc'
           AND lower(file_path) NOT LIKE '%.cxx'
           AND lower(file_path) NOT LIKE '%.c'
           AND lower(file_path) NOT LIKE '%.c++'
           AND lower(file_path) NOT LIKE '%.cu'
           AND lower(file_path) NOT LIKE '%.metal'
         LIMIT 1`
      )
      .get(qualifiedName);
    return row !== undefined;
  }

  /** Indexed point-lookup counterpart of `getCppPureMacroNames()` for incremental sync. */
  isCppPureMacroNameExact(name: string): boolean {
    const row = this.db
      .prepare(
        `SELECT (
           (
             EXISTS(SELECT 1 FROM nodes WHERE name = ? AND kind = 'macro' AND language IN ('c', 'cpp'))
             OR EXISTS(SELECT 1 FROM nodes WHERE name = ? AND kind = 'constant' AND language IN ('c', 'cpp') AND signature LIKE '%define%')
           )
           AND NOT EXISTS(
             SELECT 1 FROM nodes
             WHERE name = ? AND language IN ('c', 'cpp', 'objc')
               AND kind IN ('function', 'method', 'class', 'struct', 'union', 'type_alias')
           )
         ) AS ok`
      )
      .get(name, name, name) as { ok: number } | undefined;
    return row?.ok === 1;
  }

  /**
   * Distinct `qualified_name` values of C/C++ class/struct/union declarations.
   * Lets C++ type-alias and supertype helpers skip namespace scopes (such as
   * `oceanbase` with 12k+ namespace rows) in O(1) without querying SQLite.
   */
  getCppClassQualifiedNames(): Set<string> {
    const out = new Set<string>();
    const rows = this.db
      .prepare(
        `SELECT DISTINCT qualified_name FROM nodes
         WHERE language IN ('c', 'cpp')
           AND kind IN ('class', 'struct', 'union')`
      )
      .all() as Array<{ qualified_name: string }>;
    for (const row of rows) out.add(row.qualified_name);
    return out;
  }

  /**
   * Distinct `qualified_name` values of C/C++ `namespace` nodes (typically a few
   * hundred rows even on 15k-file repos). Lets `cppFunctionAround` rule out
   * namespace parent scopes in O(1) without calling `getNodesInFile`.
   */
  getCppNamespaceQualifiedNames(): Set<string> {
    const out = new Set<string>();
    const rows = this.db
      .prepare(
        `SELECT DISTINCT qualified_name FROM nodes
         WHERE language IN ('c', 'cpp')
           AND kind = 'namespace'`
      )
      .all() as Array<{ qualified_name: string }>;
    for (const row of rows) out.add(row.qualified_name);
    return out;
  }

  /**
   * Pure C/C++ namespace names (unqualified `name`s that never collide with any
   * class/struct/union/enum/interface/module/type_alias) and header-defined
   * namespace `qualified_name`s. Lets `lookupUnqualified` resolve pure namespace
   * prefixes like `oceanbase`/`common`/`sql`/`share` in O(1) without loading
   * tens of thousands of `namespace` rows from SQLite.
   */
  getCppPureHeaderNamespaces(): { names: Set<string>; headerQualifiedNames: Set<string> } {
    const names = new Set<string>();
    const headerQualifiedNames = new Set<string>();
    const pureRows = this.db
      .prepare(
        `SELECT m.name FROM (
           SELECT DISTINCT name FROM nodes
           WHERE language IN ('c', 'cpp') AND kind = 'namespace'
         ) m
         WHERE NOT EXISTS (
           SELECT 1 FROM nodes n
           WHERE n.name = m.name
             AND n.language IN ('c', 'cpp')
             AND n.kind IN ('class', 'struct', 'union', 'enum', 'interface', 'module', 'type_alias')
         )`
      )
      .all() as Array<{ name: string }>;
    for (const row of pureRows) names.add(row.name);
    if (names.size > 0) {
      const qRows = this.db
        .prepare(
          `SELECT DISTINCT qualified_name FROM nodes
           WHERE language IN ('c', 'cpp')
             AND kind = 'namespace'
             AND lower(file_path) NOT LIKE '%.cpp'
             AND lower(file_path) NOT LIKE '%.cc'
             AND lower(file_path) NOT LIKE '%.cxx'
             AND lower(file_path) NOT LIKE '%.c'
             AND lower(file_path) NOT LIKE '%.c++'
             AND lower(file_path) NOT LIKE '%.cu'
             AND lower(file_path) NOT LIKE '%.metal'`
        )
        .all() as Array<{ qualified_name: string }>;
      for (const row of qRows) headerQualifiedNames.add(row.qualified_name);
    }
    return { names, headerQualifiedNames };
  }

  /**
   * C/C++ macro names that do NOT collide with any C/C++/ObjC callable or
   * constructible symbol (`function`, `method`, `class`, `struct`, `union`,
   * `type_alias`). Bare C/C++ `calls` refs to these names can be discarded in
   * O(1) without querying SQLite or walking preprocessor timelines.
   */
  getCppPureMacroNames(): Set<string> {
    const out = new Set<string>();
    const rows = this.db
      .prepare(
        `SELECT m.name FROM (
           SELECT DISTINCT name FROM nodes WHERE kind = 'macro' AND language IN ('c', 'cpp')
           UNION
           SELECT DISTINCT name FROM nodes WHERE kind = 'constant' AND language IN ('c', 'cpp') AND signature LIKE '%define%'
         ) m
         WHERE NOT EXISTS (
           SELECT 1 FROM nodes n
           WHERE n.name = m.name
             AND n.language IN ('c', 'cpp', 'objc')
             AND n.kind IN ('function', 'method', 'class', 'struct', 'union', 'type_alias')
         )`
      )
      .all() as Array<{ name: string }>;
    for (const row of rows) out.add(row.name);
    return out;
  }

  /**
   * Bulk-delete pending C/C++ bare `calls` references whose target name is a
   * pure macro (no callable/constructible C/C++/ObjC symbol shares the name).
   *
   * Matches the exact predicate in `ReferenceResolver.resolveOneDetailed`
   * (`referenceKind === 'calls'`, `language IN ('c', 'cpp')`, `/^\w+$/`, and
   * `getCppPureMacroNames()`), so running it after node indexes are built and
   * before `unresolved_refs` indexes are created avoids building secondary
   * indexes, shipping, and deleting millions of guaranteed-discarded rows.
   */
  prunePureCppMacroPendingCalls(): number {
    const pureMacros = this.getCppPureMacroNames();
    const bareNames: string[] = [];
    for (const name of pureMacros) {
      if (/^\w+$/.test(name)) bareNames.push(name);
    }
    if (bareNames.length === 0) return 0;

    return this.db.transaction(() => {
      this.db.exec(`CREATE TEMP TABLE IF NOT EXISTS _pure_cpp_macro_names (name TEXT PRIMARY KEY)`);
      this.db.exec(`DELETE FROM temp._pure_cpp_macro_names`);
      const insert = this.db.prepare(
        `INSERT OR IGNORE INTO temp._pure_cpp_macro_names (name) VALUES (?)`
      );
      for (let i = 0; i < bareNames.length; i++) {
        insert.run(bareNames[i]!);
      }
      const deleted = this.db
        .prepare(
          `DELETE FROM unresolved_refs
           WHERE status = 'pending'
             AND reference_kind = 'calls'
             AND language IN ('c', 'cpp', 'objc')
             AND reference_name IN (SELECT name FROM temp._pure_cpp_macro_names)`
        )
        .run().changes;
      this.db.exec(`DROP TABLE IF EXISTS temp._pure_cpp_macro_names`);
      return deleted;
    })();
  }

  /** Tuple-key fallback for references constructed outside the database. */
  markReferencesFailed(
    refs: Array<{ fromNodeId: string; referenceName: string; referenceKind: string }>
  ): number {
    if (refs.length === 0) return 0;
    const statement = this.db.prepare(
      "UPDATE unresolved_refs SET status = 'failed', name_tail = CASE " +
        "WHEN reference_kind = 'imports' AND language IN ('c', 'cpp') THEN ? ELSE ? END " +
        'WHERE from_node_id = ? AND reference_name = ? AND reference_kind = ?'
    );
    let changed = 0;
    this.db.transaction(() => {
      for (const ref of refs) {
        changed += statement.run(
          ref.referenceName.split('/').pop()!,
          referenceNameTail(ref.referenceName),
          ref.fromNodeId,
          ref.referenceName,
          ref.referenceKind
        ).changes;
      }
    })();
    return changed;
  }

  /**
   * Plan a stable retry snapshot for failed references whose final name
   * segment matches symbols introduced by changed files.
   *
   * Callers can cap historical retry work per name. Excluded groups stay
   * failed in the database; pending references are never affected by this cap.
   * Keep counts/high-water marks only; selected rows are streamed in batches.
   */
  getFailedReferenceRetryPlan(names: string[], perNameCeiling = Infinity): FailedReferenceRetryPlan {
    if (perNameCeiling !== Infinity && (!Number.isSafeInteger(perNameCeiling) || perNameCeiling < 1)) {
      throw new Error('Failed-reference name ceiling must be a positive integer or Infinity');
    }
    const uniqueNames = [...new Set(names.filter((name) => name.length > 0))];
    const plan: FailedReferenceRetryPlan = { groups: [], total: 0 };
    if (perNameCeiling !== Infinity) { plan.skippedGroups = 0; plan.skippedRefs = 0; }
    if (uniqueNames.length === 0) return plan;
    // Sampled statistics can make SQLite prefer the status index and scan the
    // entire failed backlog for EVERY name batch. The partial tail index is a
    // covering lookup for this query. Bulk loading may temporarily remove it;
    // detect availability per call, keeping the legacy query in that window.
    const failedTailIndex = this.db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='index' AND tbl_name='unresolved_refs' " +
      "AND name='idx_unresolved_failed_tail'"
    ).get() ? ' INDEXED BY idx_unresolved_failed_tail' : '';
    for (let i = 0; i < uniqueNames.length; i += SQLITE_PARAM_CHUNK_SIZE) {
      const chunk = uniqueNames.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          `SELECT name_tail, COUNT(*) AS count, MAX(id) AS max_id ` +
            `FROM unresolved_refs${failedTailIndex} WHERE status = 'failed' ` +
            `AND name_tail IN (${placeholders}) GROUP BY name_tail`
        )
        .all(...chunk) as Array<{
          name_tail: string;
          count: number;
          max_id: number;
        }>;
      for (const row of rows) {
        const count = Number(row.count);
        if (count > perNameCeiling) {
          plan.skippedGroups = (plan.skippedGroups ?? 0) + 1;
          plan.skippedRefs = (plan.skippedRefs ?? 0) + count;
          continue;
        }
        plan.groups.push({
          nameTail: row.name_tail,
          total: count,
          maxRowId: Number(row.max_id),
        });
        plan.total += count;
      }
    }

    plan.groups.sort((left, right) => left.nameTail.localeCompare(right.nameTail));
    return plan;
  }

  /**
   * Snapshot only counts/high-water marks for a scoped resolution pass. The
   * caller holds the index mutex; later inserts cannot extend this pass.
   * Use the existing file index: scanning all pending rows for EVERY group of
   * 500 files makes a small sync depend on unrelated historical backlog.
   */
  planPendingReferencesByFiles(filePaths: readonly string[]): {
    chunks: PendingReferenceFileChunk[]; total: number;
  } {
    const files = [...new Set(filePaths)];
    const chunks: PendingReferenceFileChunk[] = [];
    let total = 0;
    // A recovered journal can contain thousands of files after all pending
    // refs were already consumed. Do not scan their historical failed rows.
    if (files.length === 0 || !this.scopedRefStatement('exists',
      "SELECT 1 FROM unresolved_refs WHERE status='pending' LIMIT 1"
    ).get()) return { chunks, total };
    for (let offset = 0; offset < files.length; offset += SQLITE_PARAM_CHUNK_SIZE) {
      const chunk = files.slice(offset, offset + SQLITE_PARAM_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const row = this.scopedRefStatement(`count:${chunk.length}`,
        `SELECT COUNT(*) AS count, MAX(id) AS max_id FROM unresolved_refs ` +
        `INDEXED BY idx_unresolved_file_path ` +
        `WHERE status='pending' AND file_path IN (${placeholders})`
      ).get(...chunk) as { count: number; max_id: number | null };
      const count = Number(row.count);
      if (count > 0) {
        chunks.push({ filePaths: chunk, total: count, maxRowId: Number(row.max_id) });
        total += count;
      }
    }
    return { chunks, total };
  }

  /**
   * At most `limit` rows in (file_path BINARY, id) order within a file chunk.
   * SQLite's file_path index already orders equal paths by rowid. Finish the
   * current file with an id seek, then seek later paths; a single OR cursor or
   * ORDER BY id across many files can repeatedly scan/sort a giant macro file.
   * No live iterator/read transaction survives a returned page or its writes.
   */
  getPendingReferenceFileBatch(
    chunk: PendingReferenceFileChunk,
    after?: PendingReferenceCursor,
    limit: number = SCOPED_REFERENCE_BATCH_SIZE,
  ): UnresolvedReference[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > SCOPED_REFERENCE_BATCH_SIZE) {
      throw new Error(`Reference batch size must be between 1 and ${SCOPED_REFERENCE_BATCH_SIZE}`);
    }
    if (chunk.filePaths.length === 0) return [];
    if (chunk.filePaths.length > SQLITE_PARAM_CHUNK_SIZE ||
        (after && !chunk.filePaths.includes(after.filePath))) {
      throw new Error('Invalid scoped reference chunk/cursor');
    }
    const rows: UnresolvedRefRow[] = after ? this.scopedRefStatement('file',
      `SELECT * FROM unresolved_refs INDEXED BY idx_unresolved_file_path ` +
      `WHERE file_path=? AND id>? AND id<=? AND status='pending' ORDER BY id LIMIT ?`
    ).all(after.filePath, after.rowId, chunk.maxRowId, limit) as UnresolvedRefRow[] : [];
    if (rows.length < limit) {
      const placeholders = chunk.filePaths.map(() => '?').join(',');
      const laterRows = this.scopedRefStatement(`page:${chunk.filePaths.length}:${!!after}`,
        `SELECT * FROM unresolved_refs INDEXED BY idx_unresolved_file_path ` +
        `WHERE file_path IN (${placeholders}) ${after ? 'AND file_path>? ' : ''}` +
        `AND id<=? AND status='pending' ORDER BY file_path,id LIMIT ?`
      ).all(...chunk.filePaths, ...(after ? [after.filePath] : []),
        chunk.maxRowId, limit - rows.length) as UnresolvedRefRow[];
      for (const row of laterRows) rows.push(row);
    }
    return rows.map((row) => ({
      rowId: row.id, fromNodeId: row.from_node_id, referenceName: row.reference_name,
      referenceKind: row.reference_kind as EdgeKind, line: row.line, column: row.col,
      candidates: row.candidates ? safeJsonParse(row.candidates, undefined) : undefined,
      filePath: row.file_path, language: row.language as Language,
    }));
  }

  /**
   * One-time, transactional content repair for pre-fix C/C++ include edges.
   * Recreate only source-stamped references: never guess a lost include path.
   * The stamp is committed with the pending rows, so an interrupted resolver
   * is handled by the existing pending-reference recovery on the next sync.
   * No schema change or per-sync scan of the edge table is required.
   */
  repairLegacyCppIncludes(): string[] {
    const key = 'repair:cpp-include-targets-v1';
    if (this.getMetadata(key) === 'done') return [];
    const files = new Set<string>();
    this.db.transaction(() => {
      const invalid = this.db.prepare(`SELECT e.id,e.source,e.line,e.col,e.metadata,s.file_path,s.language
        FROM edges e JOIN nodes s ON s.id=e.source JOIN nodes t ON t.id=e.target
        WHERE e.kind='imports' AND s.kind='file' AND s.language IN ('c','cpp') AND t.kind!='file'`).all() as Array<{
        id:number; source:string; line:number|null; col:number|null; metadata:string|null; file_path:string; language:Language;
      }>;
      const remove = this.db.prepare('DELETE FROM edges WHERE id=?');
      for (const edge of invalid) {
        const metadata = edge.metadata ? safeJsonParse<Record<string, unknown>>(edge.metadata, {}) : {};
        if (typeof metadata.refName !== 'string' || !metadata.refName) continue;
        this.insertUnresolvedRefsBatch([{fromNodeId:edge.source, referenceName:metadata.refName,
          referenceKind:'imports', line:edge.line??0, column:edge.col??0,
          filePath:edge.file_path, language:edge.language}]);
        remove.run(edge.id);
        files.add(edge.file_path);
      }
      // The old generic tail key turned "dir/api.h" into "h". Only replay
      // stale keys: a fresh index already stores basenames, so replaying all
      // failed includes would make its first no-change sync resolve them again.
      const old = this.db.prepare(`SELECT id,file_path,reference_name,name_tail FROM unresolved_refs WHERE status='failed'
        AND reference_kind='imports' AND language IN ('c','cpp')`).all() as Array<{
          id:number; file_path:string; reference_name:string; name_tail:string;
        }>;
      const pending = this.db.prepare("UPDATE unresolved_refs SET status='pending',name_tail='' WHERE id=?");
      for (const row of old) {
        // Match both markReferencesFailed entry points exactly, including
        // extensionless headers and case. The normal sync retry path still
        // handles a missing header added after this repair has been stamped.
        if (row.name_tail === row.reference_name.split('/').pop()!) continue;
        pending.run(row.id);
        files.add(row.file_path);
      }
      this.setMetadata(key, 'done');
    })();
    return [...files];
  }

  /**
   * Build the 2-bit macro-kind map for C++ overload guard monotonicity:
   * - bit 1: object-like macro definition (`!isFunctionLikeMacro`)
   * - bit 2: function-like macro definition (`isFunctionLikeMacro`)
   *
   * `hasPossibleMacroExpansion` blocks a token iff it has bit 1 (anywhere) or
   * any bit when followed by `(`. Adding bits can never unblock a `failed` ref;
   * only removing a previously set bit can make a `failed` ref resolvable.
   */
  private buildCppMacroKindMap(
    macros: ReadonlyArray<{ name: string; signature: string | null }>,
  ): Map<string, number> {
    const kinds = new Map<string, number>();
    for (const m of macros) {
      const bit = isFunctionLikeMacro(m.signature ?? '', m.name) ? 2 : 1;
      kinds.set(m.name, (kinds.get(m.name) ?? 0) | bit);
    }
    return kinds;
  }

  private encodeCppMacroKinds(kinds: Map<string, number>): string {
    const payload = JSON.stringify([...kinds.entries()]);
    return `g1:${gzipSync(Buffer.from(payload, 'utf8'), { level: 1 }).toString('base64')}`;
  }

  private decodeCppMacroKinds(raw: string | null): Map<string, number> | null {
    if (!raw || !raw.startsWith('g1:')) return null;
    try {
      const json = gunzipSync(Buffer.from(raw.slice(3), 'base64')).toString('utf8');
      const parsed = JSON.parse(json) as unknown;
      if (!Array.isArray(parsed)) return null;
      const map = new Map<string, number>();
      for (const entry of parsed) {
        if (
          !Array.isArray(entry) ||
          entry.length !== 2 ||
          typeof entry[0] !== 'string' ||
          typeof entry[1] !== 'number'
        ) {
          return null;
        }
        map.set(entry[0], entry[1]);
      }
      return map;
    } catch {
      return null;
    }
  }

  private hasAnyCppMacroKindRemoved(
    prevKinds: Map<string, number>,
    currKinds: Map<string, number>,
  ): boolean {
    for (const [name, prevMask] of prevKinds) {
      const currMask = currKinds.get(name) ?? 0;
      if ((prevMask & ~currMask) !== 0) return true;
    }
    return false;
  }

  /**
   * The C++ macro-overload guard consults macro names/signatures across the
   * graph, including headers which have no edge to a resolved call. Requeue
   * its calls when that evidence changes, even outside a scoped sync's paths.
   * Keep the old fingerprint until every edge page is durably replaced by its
   * original reference. A crash either leaves pending work or repeats this
   * invalidation; it cannot certify an unvisited edge as current.
   */
  async invalidateCppMacroCalls(options: { baselineOnly?: boolean } = {}): Promise<string[]> {
    const key = 'resolution:cpp-macro-evidence-v1';
    const cleanKey = 'resolution:cpp-macro-evidence-clean-v1';
    const kindsKey = 'resolution:cpp-macro-kinds-v1';
    const SMALL_MACRO_KIND_PERSIST_LIMIT = 20_000;
    const previous = this.getMetadata(key);
    if (previous !== null && this.getMetadata(cleanKey) === previous) return [];

    // Schema triggers revoke this token on node writes, including worker writes
    // and REPLACE. A token left by a failed/interrupted check is never clean.
    // Conditional publication also prevents a write during an async edge page
    // from being certified by the fingerprint computed before that write.
    const token = `checking:${randomUUID()}`;
    this.setMetadata(cleanKey, token);
    const macros = this.db.prepare(`SELECT DISTINCT name,signature FROM nodes
      WHERE kind='macro' ORDER BY name,signature`).all() as Array<{ name: string; signature: string | null }>;
    const fingerprint = createHash('sha256').update(JSON.stringify(macros)).digest('hex');
    const publishClean = (): void => {
      this.db.prepare(`UPDATE project_metadata SET value=?, updated_at=? WHERE key=? AND value=?`)
        .run(fingerprint, Date.now(), cleanKey, token);
    };
    const clearKinds = (): void => {
      this.db.prepare('DELETE FROM project_metadata WHERE key = ?').run(kindsKey);
    };
    if (previous === fingerprint) {
      publishClean();
      return [];
    }
    if (previous === null || options.baselineOnly) {
      // Establish a pre-extraction or fresh-index post-parse baseline. A fresh
      // database has no previously resolved `calls` edges to invalidate, and
      // scanning `edges` before `idx_edges_kind` is built would full-scan all
      // parse-time `contains` edges for zero matches.
      const encodedKinds = macros.length <= SMALL_MACRO_KIND_PERSIST_LIMIT
        ? this.encodeCppMacroKinds(this.buildCppMacroKindMap(macros))
        : null;
      this.db.transaction(() => {
        this.setMetadata(key, fingerprint);
        if (encodedKinds !== null) this.setMetadata(kindsKey, encodedKinds);
        else clearKinds();
        publishClean();
      })();
      return [];
    }

    // Match refineCppOverload's exact scope: multiple C++ callables at one anchor
    // containing NO non-static methods, where every member passes `callable(node)`
    // and at least one member has syntactically eligible scalar/callback parameters.
    // Groups failing this necessary condition unconditionally return `null` from
    // `refineCppOverload` regardless of active macros, so invalidating them or
    // re-queueing their `status='failed'` refs can never change any resolution result.
    // Drive from `idx_nodes_file_line` as a covering index scan first so lines
    // with a single node (99%+ of rows) never touch the `nodes` table heap, and
    // fetch all member columns in the same query instead of N+1 per-group probes.
    const groupedRows = this.db.prepare(`
      WITH multi_anchors AS (
        SELECT file_path, start_line
        FROM nodes
        GROUP BY file_path, start_line
        HAVING COUNT(*) > 1
      ),
      candidate_groups AS (
        SELECT n.qualified_name, n.file_path, n.start_line, n.start_column, n.name
        FROM multi_anchors a
        JOIN nodes n ON n.file_path = a.file_path AND n.start_line = a.start_line
        WHERE n.language='cpp' AND (n.kind='function' OR (n.kind='method' AND n.is_static=1))
        GROUP BY n.qualified_name, n.file_path, n.start_line, n.start_column
        HAVING COUNT(*)>1
      )
      SELECT
        g.qualified_name AS g_qn,
        g.file_path AS g_file,
        g.start_line AS g_line,
        g.start_column AS g_col,
        g.name AS g_name,
        n.id, n.name, n.qualified_name, n.signature, n.is_declaration, n.type_parameters, n.kind, n.is_static
      FROM candidate_groups g
      JOIN nodes n
        ON n.file_path = g.file_path
       AND n.start_line = g.start_line
       AND n.start_column = g.start_column
       AND n.qualified_name = g.qualified_name
       AND n.language = 'cpp'
       AND n.kind IN ('function','method')
    `).all() as Array<{
      g_qn: string;
      g_file: string;
      g_line: number;
      g_col: number;
      g_name: string;
      id: string;
      name: string;
      qualified_name: string;
      signature: string | null;
      is_declaration: number | null;
      type_parameters: string | null;
      kind: string;
      is_static: number | null;
    }>;

    const groupsMap = new Map<string, { name: string; rows: typeof groupedRows }>();
    for (const r of groupedRows) {
      const gKey = `${r.g_file}\0${r.g_line}\0${r.g_col}\0${r.g_qn}`;
      let bucket = groupsMap.get(gKey);
      if (!bucket) {
        bucket = { name: r.g_name, rows: [] };
        groupsMap.set(gKey, bucket);
      }
      bucket.rows.push(r);
    }

    const targetIds: string[] = [];
    const groupNames = new Set<string>();
    for (const group of groupsMap.values()) {
      const eligibilityNodes: CppOverloadEligibilityNode[] = group.rows.map((r) => ({
        name: r.name,
        qualifiedName: r.qualified_name,
        signature: r.signature ?? undefined,
        isDeclaration: Boolean(r.is_declaration),
        typeParameters: r.type_parameters ? safeJsonParse<string[] | undefined>(r.type_parameters, undefined) : undefined,
        kind: r.kind as NodeKind,
        isStatic: Boolean(r.is_static),
      }));
      if (!isCppOverloadGroupEligible(eligibilityNodes)) continue;
      groupNames.add(group.name);
      for (const r of group.rows) targetIds.push(r.id);
    }

    if (targetIds.length === 0) {
      const encodedKinds = macros.length <= SMALL_MACRO_KIND_PERSIST_LIMIT
        ? this.encodeCppMacroKinds(this.buildCppMacroKindMap(macros))
        : null;
      this.db.transaction(() => {
        this.setMetadata(key, fingerprint);
        if (encodedKinds !== null) this.setMetadata(kindsKey, encodedKinds);
        else clearKinds();
        publishClean();
      })();
      return [];
    }

    const insert = this.db.prepare(`INSERT INTO unresolved_refs
      (from_node_id,reference_name,reference_kind,line,col,file_path,language)
      SELECT ?,?,'calls',?,?,?,'cpp' WHERE NOT EXISTS (
        SELECT 1 FROM unresolved_refs WHERE from_node_id=? AND reference_name=?
          AND reference_kind='calls' AND line=? AND col=?)`);
    const remove = this.db.prepare('DELETE FROM edges WHERE id=?');
    const files = new Set<string>();

    // Drive incoming `calls` edges via idx_edges_target_kind instead of scanning
    // every `calls` edge in the database. Always invalidate incoming edges for
    // eligible groups because macro additions or body edits can retract them.
    for (let offset = 0; offset < targetIds.length; offset += SQLITE_PARAM_CHUNK_SIZE) {
      const chunk = targetIds.slice(offset, offset + SQLITE_PARAM_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.db.prepare(`
        SELECT e.id, e.source, e.line, e.col, e.metadata, s.file_path
        FROM edges e
        JOIN nodes s ON s.id = e.source
        WHERE e.target IN (${placeholders})
          AND e.kind = 'calls'
          AND s.language = 'cpp'
          AND e.metadata IS NOT NULL
        ORDER BY e.id
      `).all(...chunk) as Array<{
        id: number; source: string; line: number | null; col: number | null; metadata: string; file_path: string;
      }>;
      if (rows.length > 0) {
        this.db.transaction(() => {
          for (const edge of rows) {
            const metadata = safeJsonParse<Record<string, unknown>>(edge.metadata, {});
            if (typeof metadata.refName !== 'string' || !metadata.refName || edge.line === null || edge.col === null) continue;
            insert.run(edge.source, metadata.refName, edge.line, edge.col, edge.file_path,
              edge.source, metadata.refName, edge.line, edge.col);
            remove.run(edge.id);
            files.add(edge.file_path);
          }
        })();
        await new Promise<void>(resolve => setImmediate(resolve));
      }
    }

    // Re-queueing `status='failed'` refs is only useful when a macro lost its
    // object-like or function-like kind bit (monotone additions cannot unblock
    // `hasPossibleMacroExpansion`). Fall back conservatively when no prior kind
    // snapshot exists (e.g. upgraded DB or first eligible group on a huge repo).
    const prevKinds = this.decodeCppMacroKinds(this.getMetadata(kindsKey));
    const currKinds = this.buildCppMacroKindMap(macros);
    const shouldRequeueFailed = prevKinds === null || this.hasAnyCppMacroKindRemoved(prevKinds, currKinds);
    const encodedKinds = this.encodeCppMacroKinds(currKinds);

    const eligibleNames = [...groupNames];
    this.db.transaction(() => {
      if (shouldRequeueFailed) {
        for (let offset = 0; offset < eligibleNames.length; offset += SQLITE_PARAM_CHUNK_SIZE) {
          const chunk = eligibleNames.slice(offset, offset + SQLITE_PARAM_CHUNK_SIZE);
          const placeholders = chunk.map(() => '?').join(',');
          const rows = this.db.prepare(`
            SELECT DISTINCT file_path FROM unresolved_refs
            WHERE status='failed' AND name_tail IN (${placeholders})
              AND language='cpp' AND reference_kind='calls'
          `).all(...chunk) as Array<{ file_path: string }>;
          for (const row of rows) files.add(row.file_path);
          this.db.prepare(`
            UPDATE unresolved_refs SET status='pending', name_tail=''
            WHERE status='failed' AND name_tail IN (${placeholders})
              AND language='cpp' AND reference_kind='calls'
          `).run(...chunk);
        }
      }
      this.setMetadata(key, fingerprint);
      this.setMetadata(kindsKey, encodedKinds);
      publishClean();
    })();
    return [...files];
  }

  /** Conservative recovery when a sync retry journal cannot be decoded. */
  getFailedReferenceNames(): string[] {
    const rows = this.db.prepare("SELECT DISTINCT name_tail FROM unresolved_refs WHERE status = 'failed'")
      .all() as Array<{ name_tail: string }>;
    return rows.map(row => row.name_tail);
  }

  /**
   * Read one bounded failed-reference retry batch using primary-key seek.
   * maxRowId fixes the plan's high-water mark, so rows written during a retry
   * cannot extend the current pass or cause an infinite loop.
   */
  getFailedReferenceRetryBatch(
    nameTail: string,
    afterRowId: number,
    maxRowId: number,
    limit: number = 500
  ): UnresolvedReference[] {
    if (!nameTail || afterRowId >= maxRowId) return [];
    const safeLimit = Math.max(1, Math.floor(limit));
    if (!this.stmts.getFailedRetryBatch) {
      this.stmts.getFailedRetryBatch = this.db.prepare(
        `SELECT * FROM unresolved_refs WHERE status = 'failed' ` +
          `AND name_tail = ? AND id > ? AND id <= ? ORDER BY id LIMIT ?`
      );
    }
    const rows = this.stmts.getFailedRetryBatch.all(
      nameTail,
      afterRowId,
      maxRowId,
      safeLimit
    ) as UnresolvedRefRow[];

    return rows.map((row) => ({
      rowId: row.id,
      fromNodeId: row.from_node_id,
      referenceName: row.reference_name,
      referenceKind: row.reference_kind as EdgeKind,
      line: row.line,
      column: row.col,
      candidates: row.candidates ? safeJsonParse(row.candidates, undefined) : undefined,
      filePath: row.file_path,
      language: row.language as Language,
    }));
  }

  /** Distinct symbol names currently contributed by changed files. */
  getNodeNamesByFiles(filePaths: string[]): string[] {
    if (filePaths.length === 0) return [];
    const names = new Set<string>();
    for (let i = 0; i < filePaths.length; i += SQLITE_PARAM_CHUNK_SIZE) {
      const chunk = filePaths.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(`SELECT DISTINCT name FROM nodes WHERE file_path IN (${placeholders})`)
        .all(...chunk) as Array<{ name: string }>;
      for (const row of rows) names.add(row.name);
    }
    return [...names];
  }

  // ===========================================================================
  // Statistics
  // ===========================================================================

  /**
   * Lightweight (nodes, edges) count snapshot. Used around an index/sync
   * run to compute true additions across extraction + resolution +
   * synthesis — the per-phase counter in the orchestrator only sees
   * extraction's contribution, which is why the CLI summary under-reported
   * the edge count (resolution + synthesizer edges were invisible).
   */
  getNodeAndEdgeCount(): { nodes: number; edges: number } {
    return this.db
      .prepare('SELECT (SELECT COUNT(*) FROM nodes) AS nodes, (SELECT COUNT(*) FROM edges) AS edges')
      .get() as { nodes: number; edges: number };
  }

  /** Lightweight node count (avoids scanning millions of edges). */
  getNodeCount(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS count FROM nodes').get() as { count: number } | undefined;
    return row?.count ?? 0;
  }

  /** O(threshold) check whether `nodes` has at least `threshold` rows (<1ms on multi-GB DBs). */
  hasAtLeastNodes(threshold: number): boolean {
    if (threshold <= 0) return true;
    return this.db.prepare('SELECT 1 FROM nodes LIMIT 1 OFFSET ?').get(threshold - 1) !== undefined;
  }

  /**
   * Languages present in the indexed file set. Dynamic-edge synthesis uses
   * this indexed query to skip passes whose result is provably empty.
   */
  getDistinctFileLanguages(): Set<string> {
    const rows = this.db
      .prepare('SELECT DISTINCT language FROM files')
      .all() as Array<{ language: string }>;
    return new Set(rows.map((row) => row.language));
  }

  /**
   * Indexed file paths for one language (uses `idx_files_language`).
   */
  getFilePathsByLanguage(language: Language): string[] {
    const rows = this.db
      .prepare('SELECT path FROM files WHERE language = ?')
      .all(language) as Array<{ path: string }>;
    return rows.map((row) => row.path);
  }

  /**
   * Narrow projection for C/C++ decl-def synthesis — avoids hydrating large
   * docstring/signature/decorators columns across hundreds of thousands of nodes.
   */
  *iterateDeclDefNodes(
    kind: NodeKind,
    languages: readonly Language[]
  ): IterableIterator<{ id: string; name: string; filePath: string; startLine: number; isDeclaration: boolean }> {
    if (languages.length === 0) return;
    const placeholders = languages.map(() => '?').join(',');
    const stmt = this.db.prepare(
      `SELECT id, name, file_path, start_line, is_declaration
       FROM nodes
       WHERE kind = ? AND language IN (${placeholders}) AND name != ''`
    );
    for (const row of stmt.iterate(kind, ...languages) as IterableIterator<{
      id: string;
      name: string;
      file_path: string;
      start_line: number;
      is_declaration: number;
    }>) {
      yield {
        id: row.id,
        name: row.name,
        filePath: row.file_path,
        startLine: row.start_line,
        isDeclaration: row.is_declaration === 1,
      };
    }
  }

  /**
   * Distinct C++ class/struct simple names for narrow `cppDeclDefEdges`
   * filtering without streaming full `Node` objects.
   */
  getCppClassStructNames(): Set<string> {
    const rows = this.db
      .prepare(`SELECT DISTINCT name FROM nodes WHERE language = 'cpp' AND kind IN ('class', 'struct') AND name != ''`)
      .all() as Array<{ name: string }>;
    const names = new Set<string>();
    for (const row of rows) {
      names.add(row.name);
    }
    return names;
  }

  /**
   * Narrow projection for full-graph `cppDeclDefEdges` synthesis — streams only
   * the columns required to match out-of-line C++ method definitions with their
   * in-class declarations, avoiding materializing millions of full `Node` rows.
   */
  *iterateCppMethodDeclDefNodes(): IterableIterator<{
    id: string;
    name: string;
    qualifiedName: string;
    filePath: string;
    startLine: number;
    isDeclaration: boolean;
    signature?: string;
  }> {
    const stmt = this.db.prepare(
      `SELECT id, name, qualified_name, file_path, start_line, is_declaration, signature
       FROM nodes
       WHERE kind = 'method' AND +language = 'cpp' AND instr(qualified_name, '::') > 0`
    );
    for (const row of stmt.iterate() as IterableIterator<{
      id: string;
      name: string;
      qualified_name: string;
      file_path: string;
      start_line: number;
      is_declaration: number;
      signature: string | null;
    }>) {
      yield {
        id: row.id,
        name: row.name,
        qualifiedName: row.qualified_name,
        filePath: row.file_path,
        startLine: row.start_line,
        isDeclaration: row.is_declaration === 1,
        signature: row.signature ?? undefined,
      };
    }
  }

  /**
   * Narrow `(id, qualified_name)` lookup for incremental C++ decl-def synthesis:
   * uses `+kind` / `+language` so SQLite drives the query via `idx_nodes_name`
   * instead of scanning all `language = 'cpp'` rows per chunk.
   */
  getCppMethodStubsByNames(
    names: readonly string[]
  ): Array<{ id: string; qualifiedName: string }> {
    const out: Array<{ id: string; qualifiedName: string }> = [];
    if (names.length === 0) return out;
    for (let i = 0; i < names.length; i += SQLITE_PARAM_CHUNK_SIZE) {
      const chunk = names.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          `SELECT id, qualified_name FROM nodes WHERE name IN (${placeholders}) AND +kind = 'method' AND +language = 'cpp'`
        )
        .all(...chunk) as Array<{ id: string; qualified_name: string }>;
      for (const row of rows) {
        out.push({ id: row.id, qualifiedName: row.qualified_name });
      }
    }
    return out;
  }

  /**
   * Direct narrow projection for incremental `cppDeclDefEdges` synthesis:
   * fetches only the columns required to match declarations and definitions in
   * one `idx_nodes_name`-driven pass (avoiding both full-table `language='cpp'`
   * scans and a second `SELECT * FROM nodes WHERE id IN (...)` hydration pass).
   */
  getCppDeclDefMethodsByNames(
    names: readonly string[]
  ): Array<{
    id: string;
    name: string;
    qualifiedName: string;
    filePath: string;
    startLine: number;
    isDeclaration: boolean;
    signature?: string;
  }> {
    const out: Array<{
      id: string;
      name: string;
      qualifiedName: string;
      filePath: string;
      startLine: number;
      isDeclaration: boolean;
      signature?: string;
    }> = [];
    if (names.length === 0) return out;
    for (let i = 0; i < names.length; i += SQLITE_PARAM_CHUNK_SIZE) {
      const chunk = names.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          `SELECT id, name, qualified_name, file_path, start_line, is_declaration, signature
           FROM nodes
           WHERE name IN (${placeholders}) AND +kind = 'method' AND +language = 'cpp'`
        )
        .all(...chunk) as Array<{
          id: string;
          name: string;
          qualified_name: string;
          file_path: string;
          start_line: number;
          is_declaration: number;
          signature: string | null;
        }>;
      for (const row of rows) {
        out.push({
          id: row.id,
          name: row.name,
          qualifiedName: row.qualified_name,
          filePath: row.file_path,
          startLine: row.start_line,
          isDeclaration: row.is_declaration === 1,
          signature: row.signature ?? undefined,
        });
      }
    }
    return out;
  }

  /**
   * Narrow projection for struct/class definitions (cFnPtr Stage B).
   */
  *iterateStructBounds(
    languages: readonly Language[]
  ): IterableIterator<{ name: string; filePath: string; startLine: number; endLine: number }> {
    if (languages.length === 0) return;
    const placeholders = languages.map(() => '?').join(',');
    const stmt = this.db.prepare(
      `SELECT name, file_path, start_line, end_line
       FROM nodes
       WHERE kind IN ('struct', 'class') AND is_declaration = 0 AND language IN (${placeholders})`
    );
    for (const row of stmt.iterate(...languages) as IterableIterator<{
      name: string;
      file_path: string;
      start_line: number;
      end_line: number;
    }>) {
      yield {
        name: row.name,
        filePath: row.file_path,
        startLine: row.start_line,
        endLine: row.end_line,
      };
    }
  }

  /**
   * Lightweight indexed file count (avoids full-table GROUP BY in getStats).
   */
  getFileCount(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS count FROM files').get() as { count: number } | undefined;
    return row?.count ?? 0;
  }

  /**
   * Get graph statistics
   */
  getStats(): GraphStats {
    // Derive total counts from the GROUP BY scans directly instead of running
    // three additional full-table COUNT(*) queries on multi-million-row tables.
    const nodesByKind = {} as Record<NodeKind, number>;
    let nodeCount = 0;
    const nodeKindRows = this.db
      .prepare('SELECT kind, COUNT(*) as count FROM nodes GROUP BY kind')
      .all() as Array<{ kind: string; count: number }>;
    for (const row of nodeKindRows) {
      nodesByKind[row.kind as NodeKind] = row.count;
      nodeCount += row.count;
    }

    const edgesByKind = {} as Record<EdgeKind, number>;
    let edgeCount = 0;
    const edgeKindRows = this.db
      .prepare('SELECT kind, COUNT(*) as count FROM edges GROUP BY kind')
      .all() as Array<{ kind: string; count: number }>;
    for (const row of edgeKindRows) {
      edgesByKind[row.kind as EdgeKind] = row.count;
      edgeCount += row.count;
    }

    const filesByLanguage = {} as Record<Language, number>;
    let fileCount = 0;
    const languageRows = this.db
      .prepare('SELECT language, COUNT(*) as count FROM files GROUP BY language')
      .all() as Array<{ language: string; count: number }>;
    for (const row of languageRows) {
      filesByLanguage[row.language as Language] = row.count;
      fileCount += row.count;
    }

    return {
      nodeCount,
      edgeCount,
      fileCount,
      nodesByKind,
      edgesByKind,
      filesByLanguage,
      dbSizeBytes: 0, // Set by caller using DatabaseConnection.getSize()
      lastUpdated: Date.now(),
    };
  }

  /**
   * Load the cached project-wide C++ namespace-opening macro summary when the
   * database's macro evidence fingerprint is clean and matches the stored entry.
   */
  getCppNamespaceMacrosCache(): {
    openers: Array<[string, string[]]>;
    openerFns: string[];
    closers: Array<[string, number]>;
    aliases: Array<[string, string]>;
  } | null {
    const macroEvidence = this.getMetadata('resolution:cpp-macro-evidence-v1');
    if (!macroEvidence || this.getMetadata('resolution:cpp-macro-evidence-clean-v1') !== macroEvidence) {
      return null;
    }
    const raw = this.getMetadata('resolution:cpp-namespace-macros-v1');
    if (!raw) return null;
    const parsed = safeJsonParse<{
      evidence?: string;
      openers?: Array<[string, string[]]>;
      openerFns?: string[];
      closers?: Array<[string, number]>;
      aliases?: Array<[string, string]>;
    } | null>(raw, null);
    if (
      !parsed ||
      parsed.evidence !== macroEvidence ||
      !Array.isArray(parsed.openers) ||
      !Array.isArray(parsed.openerFns) ||
      !Array.isArray(parsed.closers) ||
      !Array.isArray(parsed.aliases)
    ) {
      return null;
    }
    return {
      openers: parsed.openers,
      openerFns: parsed.openerFns,
      closers: parsed.closers,
      aliases: parsed.aliases,
    };
  }

  /**
   * Persist the compact C++ namespace-opening macro summary tied to the active
   * clean macro evidence fingerprint. Best-effort no-op on read-only connections.
   */
  saveCppNamespaceMacrosCache(snapshot: {
    openers: Array<[string, string[]]>;
    openerFns: string[];
    closers: Array<[string, number]>;
    aliases: Array<[string, string]>;
  }): void {
    const macroEvidence = this.getMetadata('resolution:cpp-macro-evidence-v1');
    if (!macroEvidence || this.getMetadata('resolution:cpp-macro-evidence-clean-v1') !== macroEvidence) {
      return;
    }
    try {
      this.setMetadata(
        'resolution:cpp-namespace-macros-v1',
        JSON.stringify({
          evidence: macroEvidence,
          openers: snapshot.openers,
          openerFns: snapshot.openerFns,
          closers: snapshot.closers,
          aliases: snapshot.aliases,
        }),
      );
    } catch {
      // Read-only workers / query connections ignore persistence cleanly.
    }
  }

  // ===========================================================================
  // Project Metadata
  // ===========================================================================

  /**
   * Get a metadata value by key
   */
  getMetadata(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM project_metadata WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  /**
   * Set a metadata key-value pair (upsert)
   */
  setMetadata(key: string, value: string): void {
    this.db.prepare(
      'INSERT INTO project_metadata (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
    ).run(key, value, Date.now());
  }

  /**
   * Get all metadata as a key-value record
   */
  getAllMetadata(): Record<string, string> {
    const rows = this.db.prepare('SELECT key, value FROM project_metadata').all() as { key: string; value: string }[];
    const result: Record<string, string> = {};
    for (const row of rows) {
      result[row.key] = row.value;
    }
    return result;
  }

  /** Indexed prefix range; do not load every per-file sync proof on a no-op. */
  getMetadataByPrefix(prefix: string): Array<{ key: string; value: string }> {
    if (!prefix) throw new Error('Metadata prefix must not be empty');
    const upper = prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
    return this.db.prepare('SELECT key, value FROM project_metadata WHERE key >= ? AND key < ?')
      .all(prefix, upper) as Array<{ key: string; value: string }>;
  }

  /** Atomically promote completed work and remove its write-ahead journal. */
  applyMetadataChanges(changes: Record<string, string | null>): void {
    if (Object.keys(changes).length === 0) return;
    this.db.transaction(() => {
      for (const [key, value] of Object.entries(changes)) {
        if (value === null) this.db.prepare('DELETE FROM project_metadata WHERE key = ?').run(key);
        else this.setMetadata(key, value);
      }
    })();
  }

  // ===========================================================================
  // C++ Template Instantiation Synthesis Queries
  // ===========================================================================

  /** File-to-file `#include` edges for C/C++ visibility checks. */
  getCppIncludeEdges(): Array<{ source: string; target: string }> {
    return this.db
      .prepare(
        `SELECT s.file_path AS source, t.file_path AS target
         FROM edges e
         JOIN nodes s ON s.id = e.source
         JOIN nodes t ON t.id = e.target
         WHERE e.kind = 'imports' AND s.kind = 'file' AND t.kind = 'file'
           AND s.language IN ('c', 'cpp')`
      )
      .all() as Array<{ source: string; target: string }>;
  }

  /**
   * Covering-index point lookup for direct file->file `#include` targets of one
   * C/C++ file (`idx_edges_identity(source, kind, target, ...)`), avoiding
   * loading all 1M+ `imports` edges during small incremental syncs.
   */
  getCppDirectIncludeTargetsForFile(filePath: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT target
         FROM edges
         WHERE source = ? AND kind = 'imports'`
      )
      .all(`file:${filePath}`) as Array<{ target: string }>;
    const out: string[] = [];
    for (let i = 0; i < rows.length; i++) {
      const target = rows[i]!.target;
      if (target.startsWith('file:')) {
        out.push(target.slice(5));
      }
    }
    return out;
  }

  /** Pending C/C++ `#include` rows for a single file (uses `idx_unresolved_file_path`). */
  getCppPendingIncludesForFile(filePath: string): Array<{
    id: string;
    name: string;
    filePath: string;
    language: Language;
    startLine: number;
    startColumn: number;
  }> {
    const rows = this.db
      .prepare(
        `SELECT id, reference_name, file_path, language, line, col
         FROM unresolved_refs
         WHERE file_path = ? AND status = 'pending' AND reference_kind = 'imports'
           AND language IN ('c', 'cpp')`
      )
      .all(filePath) as Array<{
        id: number;
        reference_name: string;
        file_path: string;
        language: Language;
        line: number;
        col: number;
      }>;
    return rows.map((r) => ({
      id: `pending-import:${r.id}`,
      name: r.reference_name,
      filePath: r.file_path,
      language: r.language,
      startLine: r.line,
      startColumn: r.col,
    }));
  }

  /** Whether any legacy/opt-out C/C++ `import` pseudo-nodes exist in `nodes`. */
  hasAnyCppImportNodes(): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 FROM nodes
         WHERE kind = 'import' AND language IN ('c', 'cpp')
         LIMIT 1`
      )
      .get();
    return row !== undefined;
  }

  /** Legacy C/C++ `import` pseudo-nodes in a single file (`idx_nodes_file_path`). */
  getCppImportNodesForFile(filePath: string): Array<{
    id: string;
    name: string;
    filePath: string;
    language: Language;
    startLine: number;
    startColumn: number;
  }> {
    const rows = this.db
      .prepare(
        `SELECT id, name, file_path, language, start_line, start_column
         FROM nodes
         WHERE file_path = ? AND kind = 'import' AND language IN ('c', 'cpp')`
      )
      .all(filePath) as Array<{
        id: string;
        name: string;
        file_path: string;
        language: Language;
        start_line: number;
        start_column: number;
      }>;
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      filePath: r.file_path,
      language: r.language,
      startLine: r.start_line,
      startColumn: r.start_column,
    }));
  }

  /**
   * Failed C++ references (`calls` / `instantiates` / `function_ref`) in `files`,
   * read chunked through `idx_unresolved_file_path` so non-template files are skipped.
   */
  *iterateFailedCppTypeReferences(files: readonly string[]): IterableIterator<UnresolvedReference> {
    if (files.length === 0) return;
    for (let i = 0; i < files.length; i += SQLITE_PARAM_CHUNK_SIZE) {
      const chunk = files.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          `SELECT * FROM unresolved_refs INDEXED BY idx_unresolved_file_path
           WHERE file_path IN (${placeholders})
             AND status = 'failed'
             AND language = 'cpp'
             AND reference_kind IN ('calls', 'instantiates', 'function_ref')`
        )
        .all(...chunk) as UnresolvedRefRow[];
      for (const row of rows) {
        yield {
          rowId: row.id,
          fromNodeId: row.from_node_id,
          referenceName: row.reference_name,
          referenceKind: row.reference_kind as EdgeKind,
          line: row.line,
          column: row.col,
          candidates: row.candidates ? safeJsonParse(row.candidates, undefined) : undefined,
          filePath: row.file_path,
          language: row.language as Language,
        };
      }
    }
  }

  // ===========================================================================
  // Persistent Name-Segment Vocabulary (Explore cold-start elimination)
  // ===========================================================================

  hasPersistentNameSegmentVocab(): boolean {
    return (
      this.db
        .prepare("SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = 'name_segment_vocab'")
        .get() !== undefined
    );
  }

  isNameSegmentVocabEmpty(): boolean {
    if (!this.hasPersistentNameSegmentVocab()) return true;
    return this.db.prepare('SELECT 1 FROM main.name_segment_vocab LIMIT 1').get() === undefined;
  }

  private createVocabBatchInserter(): (batch: Array<[string, string]>) => void {
    const CHUNK = 450; // 900 bind params < SQLite's 999 limit
    const fullPlaceholders = Array.from({ length: CHUNK }, () => '(?,?)').join(',');
    const fullStmt = this.db.prepare(
      `INSERT OR IGNORE INTO main.name_segment_vocab (segment, name) VALUES ${fullPlaceholders}`
    );
    const params = new Array<string>(CHUNK * 2);
    return (batch: Array<[string, string]>): void => {
      if (batch.length === 0) return;
      // Sorting by PRIMARY KEY (segment, name) turns random WITHOUT ROWID
      // B-tree insertions into sequential clustered-index appends.
      if (batch.length > 64) {
        batch.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
      }
      let i = 0;
      for (; i + CHUNK <= batch.length; i += CHUNK) {
        for (let j = 0; j < CHUNK; j++) {
          const pair = batch[i + j]!;
          params[j * 2] = pair[0];
          params[j * 2 + 1] = pair[1];
        }
        fullStmt.run(...params);
      }
      const rem = batch.length - i;
      if (rem > 0) {
        const tailPlaceholders = Array.from({ length: rem }, () => '(?,?)').join(',');
        const tailParams = new Array<string>(rem * 2);
        for (let j = 0; j < rem; j++) {
          const pair = batch[i + j]!;
          tailParams[j * 2] = pair[0];
          tailParams[j * 2 + 1] = pair[1];
        }
        this.db
          .prepare(`INSERT OR IGNORE INTO main.name_segment_vocab (segment, name) VALUES ${tailPlaceholders}`)
          .run(...tailParams);
      }
    };
  }

  private insertPersistentNameSegments(names: Iterable<string>): number {
    const insertRows = this.createVocabBatchInserter();
    const rows: Array<[string, string]> = [];
    let totalPairs = 0;
    const seenNames = new Set<string>();
    for (const name of names) {
      if (!name || seenNames.has(name)) continue;
      seenNames.add(name);
      for (const seg of splitIdentifierSegments(name)) {
        rows.push([seg, name]);
        totalPairs++;
        if (rows.length >= 45_000) {
          insertRows(rows);
          rows.length = 0;
        }
      }
    }
    if (rows.length > 0) insertRows(rows);
    return totalPairs;
  }

  /**
   * Rebuild the persistent `main.name_segment_vocab` table from `nodes`.
   * Uses keyset pagination over `idx_nodes_name` (BINARY collation) so no
   * temporary DISTINCT/ORDER BY B-tree is needed and NUL/encoding are preserved.
   */
  rebuildNameSegmentVocab(pageSize = 20_000): number {
    if (!this.hasPersistentNameSegmentVocab()) return 0;
    const firstStmt = this.db.prepare(
      "SELECT CAST(name AS BLOB) AS name_bytes FROM (SELECT DISTINCT name COLLATE BINARY AS name FROM nodes WHERE kind NOT IN ('file', 'import') ORDER BY name COLLATE BINARY LIMIT ?)"
    );
    const nextStmt = this.db.prepare(
      "SELECT CAST(name AS BLOB) AS name_bytes FROM (SELECT DISTINCT name COLLATE BINARY AS name FROM nodes WHERE kind NOT IN ('file', 'import') AND name COLLATE BINARY > ? ORDER BY name COLLATE BINARY LIMIT ?)"
    );
    const encoding = this.db.pragma('encoding', { simple: true }) as string;
    const decoder = new TextDecoder(encoding, { fatal: true, ignoreBOM: true });

    let totalPairs = 0;
    const CHUNK = 450; // 900 bind params < SQLite's 999 limit
    const fullPlaceholders = Array.from({ length: CHUNK }, () => '(?,?)').join(',');
    const params = new Array<string>(CHUNK * 2);
    // Spill graph-sized vocab staging + ORDER BY B-tree to disk temp file rather
    // than holding millions of pairs in SQLite's `temp_store = MEMORY` C heap.
    let prevTempStore: number | null = null;
    try {
      const cur = Number(this.db.pragma('temp_store', { simple: true }));
      if (Number.isFinite(cur)) prevTempStore = cur;
      this.db.pragma('temp_store = FILE');
    } catch {
      /* best effort (e.g. inside an outer transaction) */
    }
    try {
      this.db.transaction(() => {
        this.db.exec('DELETE FROM main.name_segment_vocab');
        // Stage sequentially into an unindexed TEMP table, then let SQLite sort
        // globally by (segment, name) in C before monotonic right-edge append into
        // the WITHOUT ROWID clustered index — avoids JS tuple allocations and
        // multi-GB random B-tree page splits.
        this.db.exec('DROP TABLE IF EXISTS _codegraph_vocab_stage');
        this.db.exec('CREATE TEMP TABLE _codegraph_vocab_stage (segment TEXT NOT NULL, name TEXT NOT NULL)');
        const stageFullStmt = this.db.prepare(
          `INSERT INTO _codegraph_vocab_stage (segment, name) VALUES ${fullPlaceholders}`
        );
        let pending = 0;
        let after: string | undefined;
        for (;;) {
          const rawRows = (after === undefined
            ? firstStmt.all(pageSize)
            : nextStmt.all(after, pageSize)) as Array<{ name_bytes: Uint8Array }>;
          if (rawRows.length === 0) break;
          const pageNames = rawRows.map((row) => decoder.decode(row.name_bytes));
          const next = pageNames[pageNames.length - 1]!;
          if (next === after) {
            throw new Error('Name segment vocabulary cursor did not advance');
          }
          for (const name of pageNames) {
            if (!name) continue;
            for (const seg of splitIdentifierSegments(name)) {
              params[pending * 2] = seg;
              params[pending * 2 + 1] = name;
              totalPairs++;
              if (++pending === CHUNK) {
                stageFullStmt.run(...params);
                pending = 0;
              }
            }
          }
          after = next;
        }
        if (pending > 0) {
          const tailPlaceholders = Array.from({ length: pending }, () => '(?,?)').join(',');
          this.db
            .prepare(`INSERT INTO _codegraph_vocab_stage (segment, name) VALUES ${tailPlaceholders}`)
            .run(...params.slice(0, pending * 2));
        }
        if (totalPairs > 0) {
          this.db.exec(
            'INSERT OR IGNORE INTO main.name_segment_vocab (segment, name) SELECT segment, name FROM _codegraph_vocab_stage ORDER BY segment, name'
          );
        }
        this.db.exec('DROP TABLE IF EXISTS _codegraph_vocab_stage');
      })();
    } finally {
      try {
        this.db.exec('DROP TABLE IF EXISTS _codegraph_vocab_stage');
      } catch {
        /* best effort */
      }
      try {
        this.db.pragma(`temp_store = ${prevTempStore !== null ? prevTempStore : 'MEMORY'}`);
      } catch {
        /* best effort */
      }
    }
    return totalPairs;
  }

  /**
   * Incrementally add identifier segments for symbols in `filePaths` into
   * `main.name_segment_vocab` (used by small incremental syncs to avoid a full scan).
   */
  insertNameSegmentsForFiles(filePaths: readonly string[]): number {
    if (!this.hasPersistentNameSegmentVocab() || filePaths.length === 0) return 0;
    const uniqueFiles = [...new Set(filePaths)];
    const names = new Set<string>();
    for (let i = 0; i < uniqueFiles.length; i += SQLITE_PARAM_CHUNK_SIZE) {
      const chunk = uniqueFiles.slice(i, i + SQLITE_PARAM_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          `SELECT DISTINCT name FROM nodes WHERE file_path IN (${placeholders}) AND kind NOT IN ('file', 'import')`
        )
        .all(...chunk) as Array<{ name: string }>;
      for (const row of rows) names.add(row.name);
    }
    if (names.size === 0) return 0;
    let added = 0;
    this.db.transaction(() => {
      added = this.insertPersistentNameSegments(names);
    })();
    return added;
  }

  /**
   * Collect distinct vocabulary-eligible symbol names currently indexed for one
   * file (called right before deleting the file during small incremental syncs).
   */
  getVocabNamesForFile(filePath: string): string[] {
    if (!this.hasPersistentNameSegmentVocab()) return [];
    const rows = this.db
      .prepare("SELECT DISTINCT name FROM nodes WHERE file_path = ? AND kind NOT IN ('file', 'import')")
      .all(filePath) as Array<{ name: string }>;
    return rows.map((row) => row.name).filter((name) => name.length > 0);
  }

  /**
   * Incrementally remove `(segment, name)` entries from `main.name_segment_vocab`
   * for candidate symbol names that no longer appear in any remaining node.
   * Preserves exact equivalence with `rebuildNameSegmentVocab()` for small file
   * deletions without scanning the full `nodes` table.
   */
  pruneOrphanNameSegments(candidateNames: readonly string[]): number {
    if (!this.hasPersistentNameSegmentVocab() || candidateNames.length === 0) return 0;
    const uniqueNames = [...new Set(candidateNames)].filter((n) => n.length > 0);
    if (uniqueNames.length === 0) return 0;

    const existsStmt = this.db.prepare(
      "SELECT 1 FROM nodes WHERE name = ? AND kind NOT IN ('file', 'import') LIMIT 1"
    );
    const deleteStmt = this.db.prepare(
      'DELETE FROM main.name_segment_vocab WHERE segment = ? AND name = ?'
    );
    let removed = 0;
    this.db.transaction(() => {
      for (const name of uniqueNames) {
        if (existsStmt.get(name) !== undefined) continue;
        for (const seg of splitIdentifierSegments(name)) {
          removed += Number(deleteStmt.run(seg, name).changes);
        }
      }
    })();
    return removed;
  }

  hasNullGeneratedFiles(): boolean {
    try {
      return this.db.prepare('SELECT 1 FROM files WHERE generated IS NULL LIMIT 1').get() !== undefined;
    } catch {
      return false;
    }
  }

  /**
   * One-time upgrade backfill for pre-v11 rows whose `files.generated` is NULL.
   * Reads at most the first 4 KiB of each file (matching detectGeneratedFile's
   * header scan window) so upgrading a 23k-file repo completes in ~1-2 seconds.
   */
  backfillGeneratedFlags(projectRoot: string): number {
    let rows: Array<{ path: string }>;
    try {
      rows = this.db.prepare('SELECT path FROM files WHERE generated IS NULL').all() as Array<{ path: string }>;
    } catch {
      return 0;
    }
    if (rows.length === 0) return 0;
    const buf = Buffer.alloc(4096);
    const updates: Array<[number, string]> = [];
    for (const { path: relPath } of rows) {
      let generated = false;
      if (isGeneratedFile(relPath)) {
        generated = true;
      } else {
        try {
          const abs = path.resolve(projectRoot, relPath);
          const fd = fs.openSync(abs, 'r');
          try {
            const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
            generated = detectGeneratedFile(relPath, buf.toString('utf8', 0, bytes));
          } finally {
            fs.closeSync(fd);
          }
        } catch {
          generated = detectGeneratedFile(relPath, '');
        }
      }
      updates.push([generated ? 1 : 0, relPath]);
    }
    const stmt = this.db.prepare('UPDATE files SET generated = ? WHERE path = ?');
    this.db.transaction(() => {
      for (const [flag, relPath] of updates) stmt.run(flag, relPath);
    })();
    return updates.length;
  }

  /**
   * Clear all data from the database
   */
  clear(): void {
    this.nodeCache.clear();
    this.db.transaction(() => {
      this.db.exec('DELETE FROM unresolved_refs');
      this.db.exec('DELETE FROM edges');
      this.db.exec('DELETE FROM nodes');
      this.db.exec('DELETE FROM files');
      if (this.hasPersistentNameSegmentVocab()) {
        this.db.exec('DELETE FROM main.name_segment_vocab');
      }
      this.db.exec("DELETE FROM project_metadata WHERE key GLOB 'sync-retry:*'");
      this.db.exec("DELETE FROM project_metadata WHERE key GLOB 'resolution-deferred:*' OR key = 'index_conformance_pending'");
    })();
  }
}
