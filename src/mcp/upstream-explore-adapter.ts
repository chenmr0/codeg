import { createExploreGraphApi } from './upstream-explore-graph';
import type CodeGraph from '../index';
import type { ExploreGraph } from '../upstream-explore';
import { QueryBuilder } from '../upstream-explore/db/queries';
import type { SqliteDatabase } from '../upstream-explore/db/sqlite-adapter';
import { loadDeprioritizePatterns } from '../upstream-explore/project-config';
import { detectGeneratedFile } from '../upstream-explore/extraction/generated-detection';
import { ExploreSourceSnapshots } from './explore-source';
import {
  expandQueryWithGlossary,
  formatGlossaryBanner,
  loadRepoGlossary,
} from '../glossary';
import ignore from 'ignore';
import * as path from 'path';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { SqliteStatement } from '../upstream-explore/db/sqlite-adapter';

/** Compatibility only: retain the native graph and extraction; query it with
 * v1.6.2's ranking, traversal and context implementation. No persistent writes. */
class NativeExploreQueries extends QueryBuilder {
  private readonly request = new AsyncLocalStorage<{
    sources: ExploreSourceSnapshots;
    likePrefilter: boolean;
  }>();
  private readonly stampStatement: SqliteStatement;
  private readonly tempSchemaStatement: SqliteStatement;
  private readStamp: string | undefined;
  private schemaVersion: string | undefined;

  constructor(private readonly connection: SqliteDatabase) {
    super(connection);
    this.stampStatement = connection.prepare(
      'SELECT total_changes() AS changes, (SELECT data_version FROM pragma_data_version) AS version, '
      + '(SELECT schema_version FROM pragma_schema_version) AS schema_version',
    );
    this.tempSchemaStatement = connection.prepare('PRAGMA temp.schema_version');
  }

  /** All query methods are synchronous. The request facade scopes source
   * verification without retaining or replacing another request's snapshot. */
  forExploration(snapshots: ExploreSourceSnapshots, likePrefilter: boolean): QueryBuilder {
    const methods = new Map<PropertyKey, (...args: unknown[]) => unknown>();
    const request = { sources: snapshots, likePrefilter };
    return new Proxy(this, {
      get: (target, key) => {
        const value = Reflect.get(target, key, target);
        if (typeof value !== 'function') return value;
        if (!methods.has(key)) methods.set(key, (...args: unknown[]) => {
          target.refreshReadCaches();
          return target.request.run(request, () => value.apply(target, args));
        });
        return methods.get(key);
      },
    });
  }

  protected override shouldUseLikePrefilter(): boolean {
    return this.request.getStore()?.likePrefilter !== false;
  }

  private currentSources(): ExploreSourceSnapshots {
    const sources = this.request.getStore()?.sources;
    if (!sources) throw new Error('Explore source access outside a request');
    return sources;
  }

  private refreshReadCaches(): void {
    if (!this.connection.open) throw new Error('Explore database connection is closed');
    const row = this.stampStatement.get() as { changes: number; version: number; schema_version: number };
    const stamp = `${row.changes}:${row.version}`;
    const schemaVersion = `${row.schema_version}:${this.tempSchemaStatement.get().schema_version}`;
    if (this.schemaVersion !== undefined && this.schemaVersion !== schemaVersion) {
      // DDL/rebuild invalidates connection-derived statements, not just data.
      super.rebind(this.connection);
      this.hasGeneratedColumnFlag = undefined;
      this.readStamp = undefined;
    }
    this.schemaVersion = schemaVersion;
    // A rollback does not undo total_changes(). Never retain nodes read in a
    // transaction, including SAVEPOINT transactions or unknown backend state.
    if (this.connection.inTransaction !== false || this.readStamp !== stamp) this.clearCache();
    this.readStamp = this.connection.inTransaction === false ? stamp : undefined;
  }

  private hasGeneratedColumnFlag: boolean | undefined;

  private hasGeneratedColumn(): boolean {
    if (this.hasGeneratedColumnFlag !== undefined) return this.hasGeneratedColumnFlag;
    try {
      const cols = this.connection.prepare('PRAGMA table_info(files)').all() as Array<{ name: string }>;
      this.hasGeneratedColumnFlag = cols.some((c) => c.name === 'generated');
    } catch {
      this.hasGeneratedColumnFlag = false;
    }
    return this.hasGeneratedColumnFlag;
  }

  override getFileByPath(file: string) {
    const record = super.getFileByPath(file);
    return record ? { ...record, generated: this.getGeneratedPathsAmong([file]).has(file) } : null;
  }

  override getAllFiles() {
    const snapshots = this.currentSources();
    const persisted = this.hasGeneratedColumn() ? this.readGeneratedFlagsAll() : null;
    return super.getAllFiles().map(record => {
      const stored = persisted?.get(record.path);
      if (stored === 0 || stored === 1) return { ...record, generated: stored === 1 };
      return {
        ...record,
        // Delay absent legacy metadata until a caller asks for the flag.
        get generated() {
          const source = snapshots.get(record.path).content;
          return source !== undefined && detectGeneratedFile(record.path, source);
        },
      };
    });
  }

  private readGeneratedFlagsAll(): Map<string, number | null> {
    const map = new Map<string, number | null>();
    try {
      const rows = this.connection.prepare('SELECT path, generated FROM files').all() as Array<{
        path: string;
        generated: number | null;
      }>;
      for (const r of rows) map.set(r.path, r.generated);
    } catch { /* ignore */ }
    return map;
  }

  // Use the persisted files.generated column when populated (v11+), falling
  // back to hash-verified disk detection only for NULL/legacy rows.
  override getGeneratedPathsAmong(paths: Iterable<string>): Set<string> {
    const result = new Set<string>();
    const unique = [...new Set(paths)];
    if (unique.length === 0) return result;
    const unknown: string[] = [];
    if (this.hasGeneratedColumn()) {
      const CHUNK = 500;
      const seen = new Set<string>();
      for (let i = 0; i < unique.length; i += CHUNK) {
        const chunk = unique.slice(i, i + CHUNK);
        const placeholders = chunk.map(() => '?').join(',');
        const rows = this.connection
          .prepare(`SELECT path, generated FROM files WHERE path IN (${placeholders})`)
          .all(...chunk) as Array<{ path: string; generated: number | null }>;
        for (const r of rows) {
          seen.add(r.path);
          if (r.generated === 1) result.add(r.path);
          else if (r.generated === null || r.generated === undefined) unknown.push(r.path);
        }
      }
      for (const p of unique) if (!seen.has(p)) unknown.push(p);
    } else {
      unknown.push(...unique);
    }
    if (unknown.length > 0) {
      const snapshots = this.currentSources();
      for (const file of unknown) {
        const snapshot = snapshots.get(file);
        if (snapshot.content !== undefined && detectGeneratedFile(file, snapshot.content)) result.add(file);
      }
    }
    return result;
  }
}

const vocabStamps = new WeakMap<SqliteDatabase, string>();
const queryCaches = new WeakMap<CodeGraph, { db: SqliteDatabase; queries: NativeExploreQueries }>();
function vocabularyStamp(db: SqliteDatabase): { mainVersion: string; value: string } {
  const dataVersion = db.pragma('data_version', { simple: true });
  const schemaVersion = db.pragma('schema_version', { simple: true });
  const changes = db.prepare('SELECT total_changes() AS n').get().n;
  const tempSchemaVersion = db.pragma('temp.schema_version', { simple: true });
  return { mainVersion: `${dataVersion}:${schemaVersion}`, value: `${dataVersion}:${changes}:${schemaVersion}:${tempSchemaVersion}` };
}

/** True when the persistent `main.name_segment_vocab` is populated and not shadowed
 * by a connection-local `temp.name_segment_vocab`. Allows read-only Explore to
 * skip the cold-start full-graph TEMP scan on v10+ databases while preserving
 * transparent TEMP fallback on pre-v10 or empty-vocab databases. */
function hasPopulatedPersistentVocab(db: SqliteDatabase): boolean {
  const hasTemp = db
    .prepare("SELECT 1 FROM temp.sqlite_master WHERE type = 'table' AND name = 'name_segment_vocab'")
    .get();
  if (hasTemp) return false;
  const hasMain = db
    .prepare("SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = 'name_segment_vocab'")
    .get();
  if (!hasMain) return false;
  if (db.prepare('SELECT 1 FROM main.name_segment_vocab LIMIT 1').get()) return true;
  return db.prepare("SELECT 1 FROM nodes WHERE kind NOT IN ('file', 'import') LIMIT 1").get() === undefined;
}

/** Use the persistent index-time vocabulary when populated; otherwise build a
 * connection-local TEMP vocabulary without mutating a legacy/read-only DB.
 * Rebuild on either same-connection writes or another connection's commit. */
function ensureVocabulary(db: SqliteDatabase, queries: QueryBuilder): void {
  const current = vocabularyStamp(db);
  if (db.inTransaction === false && vocabStamps.get(db) === current.value) return;
  if (hasPopulatedPersistentVocab(db)) {
    if (db.inTransaction === false) vocabStamps.set(db, current.value);
    return;
  }
  vocabStamps.delete(db);
  let before = current;
  for (let attempt = 0; attempt < 2; attempt++) {
    const beganOutsideTransaction = db.inTransaction === false;
    queries.rebuildTemporaryNameSegmentVocab();
    // Read exactly one post-release stamp. A writer can commit while the
    // source snapshot is pinned or just after RELEASE: never label that old
    // snapshot with a separately read newer version. Retry once if it changed.
    const after = vocabularyStamp(db);
    if (before.mainVersion === after.mainVersion) {
      if (beganOutsideTransaction && db.inTransaction === false) vocabStamps.set(db, after.value);
      return;
    }
    before = after;
  }
  throw new Error('CodeGraph index changed repeatedly while rebuilding the Explore vocabulary; retry the query.');
}

export function createUpstreamExploreGraph(cg: CodeGraph, options: { likePrefilter?: boolean } = {}): ExploreGraph {
  const db = cg.getExploreQueryConnection();
  let cached = queryCaches.get(cg);
  if (!cached || cached.db !== db) {
    cached = { db, queries: new NativeExploreQueries(db) };
    queryCaches.set(cg, cached);
  }
  const snapshots = new ExploreSourceSnapshots(cg);
  const queries = cached.queries.forExploration(snapshots, options.likePrefilter !== false);
  queries.setProjectNameTokens(cg.getProjectNameTokens());
  // One config read per exploration, not per candidate/path. This adapter is
  // request-scoped, so the next call still observes configuration changes.
  // Keep the predicate pure: ranking loops can inspect thousands of paths.
  let matcher: ReturnType<typeof ignore> | undefined;
  try {
    const patterns = loadDeprioritizePatterns(cg.getProjectRoot());
    if (patterns.length > 0) matcher = ignore().add(patterns);
  } catch { /* Optional ranking policy must never prevent a query. */ }
  queries.setDeprioritizedPathMatcher((filePath: string): boolean => {
    if (!matcher) return false;
    try {
      const rel = path.isAbsolute(filePath) ? path.relative(cg.getProjectRoot(), filePath) : filePath;
      if (!rel || rel.startsWith('..')) return false;
      return matcher.ignores(rel.split(path.sep).join('/'));
    } catch { return false; }
  });
  const api = createExploreGraphApi(cg.getProjectRoot(), queries, () => ensureVocabulary(db, queries));
  let lastGlossaryExpansion: {
    banner: string;
    hintLine: string;
    expandedStems: string[];
    routedScopes: string[];
    seedNodeIds: string[];
  } | null = null;

  return {
    ...api,
    findRelevantContext: (query, findOptions) => {
      lastGlossaryExpansion = null;
      let glossarySeedNodes: Array<{ node: NonNullable<ReturnType<typeof queries.getNodeById>>; score: number }> = [];
      let glossaryStems: string[] = [];

      if (process.env.CODEGRAPH_DISABLE_GLOSSARY !== '1') {
        try {
          const glossary = loadRepoGlossary(cg.getDataDirectory(), cg.getProjectRoot());
          if (glossary) {
            ensureVocabulary(db, queries);
            const expansion = expandQueryWithGlossary(glossary, db, query, {
              maxSeeds: 10,
              onlyWhenCjkOrTranslated: true,
            });
            if (
              expansion &&
              (expansion.seedCandidates.length > 0 || expansion.matches.length > 0 || expansion.hintLine.length > 0)
            ) {
              const seen = new Set<string>();
              for (const cand of expansion.seedCandidates) {
                if (seen.has(cand.nodeId)) continue;
                const node = queries.getNodeById(cand.nodeId);
                if (!node) continue;
                seen.add(cand.nodeId);
                glossarySeedNodes.push({ node, score: cand.score });
              }
              glossaryStems = expansion.expandedStems;
              lastGlossaryExpansion = {
                banner: formatGlossaryBanner(expansion),
                hintLine: expansion.hintLine,
                expandedStems: expansion.expandedStems,
                routedScopes: expansion.routedScopes,
                seedNodeIds: glossarySeedNodes.map(s => s.node.id),
              };
            }
          }
        } catch {
          // Optional glossary assets must never prevent normal Explore retrieval.
        }
      }

      if (glossarySeedNodes.length > 0 || glossaryStems.length > 0) {
        return api.findRelevantContext(query, {
          ...findOptions,
          glossarySeedNodes,
          glossaryStems,
        });
      }
      return api.findRelevantContext(query, findOptions);
    },
    getLastGlossaryExpansion: () => lastGlossaryExpansion,
    getVerifiedSource: file => snapshots.get(file).content,
  };
}
