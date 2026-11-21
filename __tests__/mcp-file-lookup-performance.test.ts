import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type CodeGraph from '../src/index';
import { QueryBuilder } from '../src/db/queries';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { ToolHandler } from '../src/mcp/tools';
import { clearCanonicalCache } from '../src/utils';

describe('MCP indexed file lookup', () => {
  let root: string;
  let db: SqliteDatabase;
  let writer: SqliteDatabase;
  let queries: QueryBuilder;
  let handler: ToolHandler;
  let dependents: ReturnType<typeof vi.fn>;

  const addFile = (filePath: string, language = 'typescript') => {
    writer.prepare(`INSERT INTO files
      (path, content_hash, language, size, modified_at, indexed_at, node_count)
      VALUES (?, 'fixture', ?, 0, 1, 1, 0)`).run(filePath, language);
  };
  const output = async (tool: string, args: Record<string, unknown>) => {
    const result = await handler.execute(tool, args);
    expect(result.isError).not.toBe(true);
    return result.content.map((item) => item.text).join('\n');
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-file-lookup-'));
    clearCanonicalCache();
    db = createDatabase(path.join(root, 'fixture.db'), { nativeOnly: true }).db;
    db.pragma('journal_mode = WAL');
    db.exec(fs.readFileSync(path.resolve('src/db/schema.sql'), 'utf8'));
    writer = createDatabase(path.join(root, 'fixture.db'), { nativeOnly: true }).db;
    queries = new QueryBuilder(db);
    dependents = vi.fn(() => []);
    // Use the real SQL queries with a small facade so the test isolates lookup
    // work, without indexing/parser/startup costs or wall-clock assertions.
    handler = new ToolHandler({
      getProjectRoot: () => root,
      getFile: (file: string) => queries.getFileByPath(file),
      getFiles: () => queries.getAllFiles(),
      getNodesInFile: (file: string) => queries.getNodesByFile(file),
      getFileDependents: dependents,
      getPendingFiles: () => [],
    } as unknown as CodeGraph);
  });

  afterEach(() => {
    writer.close();
    db.close();
    clearCanonicalCache();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('uses indexed exact paths for single and batched outlines without loading the file list', async () => {
    writer.transaction(() => {
      for (let i = 0; i < 2_000; i++) addFile(`src/file-${i}.ts`);
    })();
    const allFiles = vi.spyOn(queries, 'getAllFiles');
    const exactFile = vi.spyOn(queries, 'getFileByPath');
    expect(await output('node', { file: './src\\file-1.ts', symbolsOnly: true }))
      .toContain('**src/file-1.ts**');
    const batch = await output('node', {
      targets: Array.from({ length: 8 }, (_, i) => ({ file: `src/file-${i}.ts` })),
    });
    expect(batch).toContain('8/8 targets resolved');
    expect(allFiles).not.toHaveBeenCalled();
    // The context renderer reuses its immediately resolved file, not a second lookup.
    expect(exactFile).toHaveBeenCalledTimes(9);
  });

  it('keeps case, basename and substring fallback, resolving each context outline only once', async () => {
    addFile('src/Only.ts');
    const allFiles = vi.spyOn(queries, 'getAllFiles');
    for (const file of ['SRC/ONLY.TS', 'Only.ts', 'src/On']) {
      const result = await output('context', { targets: [{ file }] });
      expect(result).toContain('**src/Only.ts**');
    }
    expect(allFiles).toHaveBeenCalledTimes(3);
  });

  it('selects the exact case-sensitive indexed path when case-folded names collide', async () => {
    // SQLite can represent both paths even on a case-insensitive test host.
    // No physical source files are needed for an indexed structural outline.
    addFile('src/Foo.ts');
    addFile('src/foo.ts');
    const allFiles = vi.spyOn(queries, 'getAllFiles');
    expect(await output('node', { file: 'src/foo.ts', symbolsOnly: true })).toContain('**src/foo.ts**');
    expect(await output('context', { targets: [{ file: 'src/Foo.ts' }] })).toContain('**src/Foo.ts**');
    expect(allFiles).not.toHaveBeenCalled();
  });

  it('keeps ambiguous basenames unresolved and never reads an unindexed disk file', async () => {
    addFile('first/shared.ts');
    addFile('second/shared.ts');
    const ambiguous = await output('node', { file: 'shared.ts', symbolsOnly: true });
    expect(ambiguous).toContain('matches 2 indexed files');
    expect(ambiguous).toContain('first/shared.ts');
    expect(ambiguous).toContain('second/shared.ts');
    const batch = await output('context', { targets: [{ file: 'shared.ts' }] });
    expect(batch).toContain('0/1 targets resolved');
    expect(batch).toContain('matches 2 indexed files');
    fs.writeFileSync(path.join(root, 'unindexed.ts'), 'const secret = "UNINDEXED_SECRET";');
    const absent = await output('node', { file: 'unindexed.ts', offset: 1, limit: 1 });
    expect(absent).toContain('No indexed file matches');
    expect(absent).not.toContain('UNINDEXED_SECRET');
  });

  it('preserves empty-index notices in both renderers', async () => {
    expect(await output('node', { file: 'missing.ts', symbolsOnly: true })).toContain('No files indexed.');
    expect(await output('context', { targets: [{ file: 'missing.ts' }] })).toContain('no files are indexed');
  });

  it('observes committed changes between requests instead of retaining a fallback file list', async () => {
    addFile('first/moving.ts');
    expect(await output('node', { file: 'moving.ts', symbolsOnly: true })).toContain('**first/moving.ts**');
    writer.prepare('DELETE FROM files WHERE path = ?').run('first/moving.ts');
    addFile('second/moving.ts');
    expect(await output('node', { file: 'moving.ts', symbolsOnly: true })).toContain('**second/moving.ts**');
  });

  it('observes a same-database WAL commit after an await between batch targets', async () => {
    addFile('src/first.ts');
    const allFiles = vi.spyOn(queries, 'getAllFiles');
    dependents.mockImplementationOnce(() => {
      queueMicrotask(() => addFile('src/later.ts'));
      return [];
    });
    const result = await output('context', { targets: [{ file: 'first.ts' }, { file: 'later.ts' }] });
    expect(result).toContain('2/2 targets resolved');
    expect(result).toContain('**src/later.ts**');
    expect(allFiles).toHaveBeenCalledTimes(2);
  });
});
