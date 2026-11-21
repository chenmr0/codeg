import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import CodeGraph from '../src';
import { openQueryGraph } from '../src/cli/query-graph';
import { createUpstreamExploreGraph } from '../src/mcp/upstream-explore-adapter';
import type { SqliteDatabase } from '../src/db/sqlite-adapter';

let root: string;
let project: CodeGraph;
let graph: CodeGraph;
let db: SqliteDatabase;

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-like-request-policy-'));
  fs.writeFileSync(path.join(root, 'fixture.cpp'), 'int ReadDeltaTail() { return 1; }\n');
  project = CodeGraph.initSync(root);
  expect((await project.indexAll()).complete).toBe(true);
  graph = await openQueryGraph(CodeGraph, root);
  db = graph.getExploreQueryConnection();
});

afterEach(async () => {
  vi.restoreAllMocks();
  graph?.close();
  await graph?.whenIdle();
  project?.close();
  await project?.whenIdle();
  const absolute = path.resolve(root);
  if (!absolute.startsWith(path.resolve(os.tmpdir()) + path.sep)) throw new Error('Unsafe fixture cleanup');
  fs.rmSync(absolute, { recursive: true, force: true });
});

function observeSql() {
  const prepared = vi.spyOn(db, 'prepare');
  return {
    likeScans: () => prepared.mock.calls.filter(([sql]) => sql.includes('WHEN name LIKE')).length,
    corpusReads: () => prepared.mock.calls.filter(([sql]) =>
      sql.includes('AS name_blob') && sql.includes('UNION ALL')).length,
  };
}

describe('request-scoped Explore LIKE policy', () => {
  it('isolates one-shot SQL queries from interleaved cached requests on the same graph', async () => {
    const direct = createUpstreamExploreGraph(graph, { likePrefilter: false });
    const cached = createUpstreamExploreGraph(graph);
    const observed = observeSql();
    const miss = 'NeverIndexedLongName';
    const results = await Promise.all([
      Promise.resolve().then(() => {
        const result = direct.searchNodes(miss);
        expect(observed.corpusReads()).toBe(0);
        expect(observed.likeScans()).toBe(1);
        return result;
      }),
      Promise.resolve().then(() => {
        const result = cached.searchNodes(miss);
        expect(observed.corpusReads()).toBe(1);
        expect(observed.likeScans()).toBe(1);
        return result;
      }),
      Promise.resolve().then(() => {
        const result = direct.searchNodes(miss);
        expect(observed.corpusReads()).toBe(1);
        expect(observed.likeScans()).toBe(2);
        return result;
      }),
      Promise.resolve().then(() => {
        const result = cached.searchNodes(miss);
        expect(observed.corpusReads()).toBe(1);
        expect(observed.likeScans()).toBe(2);
        return result;
      }),
    ]);
    expect(results).toEqual([[], [], [], []]);
    expect(direct.searchNodes('elta')).toEqual(cached.searchNodes('elta'));
    expect(direct.searchNodes('elta').map(result => result.node.name)).toEqual(['ReadDeltaTail']);
  });

  it('keeps the policy attached to its request when another facade is created or options are changed', async () => {
    const options = { likePrefilter: false };
    const direct = createUpstreamExploreGraph(graph, options);
    options.likePrefilter = true;
    const cached = createUpstreamExploreGraph(graph);
    const observed = observeSql();
    expect(direct.searchNodes('NeverIndexedLongName')).toEqual([]);
    expect(observed.corpusReads()).toBe(0);
    expect(cached.searchNodes('NeverIndexedLongName')).toEqual([]);
    expect(observed.corpusReads()).toBe(1);
    createUpstreamExploreGraph(graph, { likePrefilter: false });
    fs.writeFileSync(path.join(root, 'fixture.cpp'), 'int AddedDeltaTail() { return 1; }\n');
    expect((await project.sync({ paths: ['fixture.cpp'], adaptive: false })).complete).toBe(true);
    expect(cached.searchNodes('NeverIndexedLongName')).toEqual([]);
    expect(observed.corpusReads()).toBe(2);
    expect(direct.searchNodes('elta')).toEqual(cached.searchNodes('elta'));
    expect(cached.searchNodes('elta').map(result => result.node.name)).toEqual(['AddedDeltaTail']);
    expect(observed.corpusReads()).toBe(2);
  });

  it('still builds and reuses the separate substring index for one-shot requests', () => {
    const direct = createUpstreamExploreGraph(graph, { likePrefilter: false });
    const cached = createUpstreamExploreGraph(graph);
    const prepared = vi.spyOn(db, 'prepare');
    const readIndex = () => prepared.mock.calls.filter(([sql]) =>
      sql.includes('SELECT rowid AS rowid, kind, CAST(name AS BLOB)')).length;
    const first = direct.getNodesByNameSubstring('Delta', { kinds: ['function'] });
    expect(first.map(node => node.name)).toEqual(['ReadDeltaTail']);
    expect(readIndex()).toBe(1);
    expect(direct.getNodesByNameSubstring('Delta', { kinds: ['function'] })).toEqual(first);
    expect(cached.getNodesByNameSubstring('Delta', { kinds: ['function'] })).toEqual(first);
    expect(readIndex()).toBe(1);
  });
});
