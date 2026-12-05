import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodeGraph, DatabaseConnection } from '../src';
import { EXTRACTION_VERSION } from '../src/extraction/extraction-version';

function readIndexedGraph(graph: CodeGraph) {
  const connection = DatabaseConnection.openReadOnly(graph.getDatabaseFilePath());
  try {
    const db = connection.getDb();
    return {
      nodes: db.prepare('SELECT id,kind,name,qualified_name,file_path,start_line,end_line FROM nodes ORDER BY id').all(),
      edges: db.prepare('SELECT kind,source,target FROM edges ORDER BY kind,source,target').all(),
      danglingEdges: db.prepare('SELECT COUNT(*) n FROM edges e LEFT JOIN nodes s ON e.source=s.id LEFT JOIN nodes t ON e.target=t.id WHERE s.id IS NULL OR t.id IS NULL').get()?.n,
    };
  } finally {
    connection.close();
  }
}

describe('C/C++ declaration identity persisted graph', () => {
  it('sync removes stale symbols and matches a fresh full index, including edges', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'declarator-sync-'));
    const incrementalDir = path.join(root, 'incremental'), freshDir = path.join(root, 'fresh');
    fs.mkdirSync(incrementalDir); fs.mkdirSync(freshDir);
    const before = 'typedef int OldType;\nstruct Device { enum OldEnum { OLD=1 }; };\n';
    const after = 'typedef int Existing;\ntypedef Existing Alias, *Pointer, Array[4], (*Callback)(int arg);\nusing u32 = unsigned;\nstruct Device { enum : u32 { READY=1 }; };\n';
    const consumer = '#include "types.hpp"\nint read() { return Device::READY; }\n';
    const cApi = 'typedef int Operation(void);\nOperation dispatch, *handle;\n';
    fs.writeFileSync(path.join(incrementalDir, 'types.hpp'), before);
    fs.writeFileSync(path.join(incrementalDir, 'api.h'), 'typedef int Operation;\nOperation dispatch;\n');
    const incremental = await CodeGraph.init(incrementalDir, { silent: true });
    let fresh: CodeGraph | undefined;
    try {
      expect((await incremental.indexAll()).complete).toBe(true);
      expect(incremental.getNodesInFile('api.h')).toContainEqual(expect.objectContaining({ name: 'dispatch', kind: 'variable' }));
      fs.writeFileSync(path.join(incrementalDir, 'types.hpp'), after);
      fs.writeFileSync(path.join(incrementalDir, 'api.h'), cApi);
      fs.writeFileSync(path.join(incrementalDir, 'use.cpp'), consumer);
      const synced = await incremental.sync();
      expect(synced.errors.filter(e => e.severity === 'error')).toEqual([]);
      fs.writeFileSync(path.join(freshDir, 'types.hpp'), after);
      fs.writeFileSync(path.join(freshDir, 'api.h'), cApi);
      fs.writeFileSync(path.join(freshDir, 'use.cpp'), consumer);
      fresh = await CodeGraph.init(freshDir, { silent: true });
      expect((await fresh.indexAll()).complete).toBe(true);
      const snapshot = readIndexedGraph(incremental);
      expect(snapshot).toEqual(readIndexedGraph(fresh));
      expect(snapshot.danglingEdges).toBe(0);
      const indexed = snapshot.nodes;
      expect(incremental.getNodesInFile('api.h').filter(n => n.name === 'dispatch')).toMatchObject([
        { kind: 'function', isDeclaration: true },
      ]);
      expect(indexed).toContainEqual(expect.objectContaining({ name: 'handle', kind: 'variable' }));
      expect(indexed.some(n => n.name === 'OldType' || n.name === 'OLD' || n.name === 'OldEnum')).toBe(false);
      expect(indexed.filter(n => n.kind === 'type_alias' && n.name === 'Existing')).toHaveLength(1);
      for (const name of ['Alias', 'Pointer', 'Array', 'Callback']) expect(indexed.some(n => n.kind === 'type_alias' && n.name === name)).toBe(true);
      expect(indexed.some(n => n.kind === 'enum_member' && n.qualified_name === 'Device::READY')).toBe(true);
      expect(EXTRACTION_VERSION).toBeGreaterThan(24);
    } finally {
      incremental.close();
      fresh?.close();
      await Promise.all([incremental.whenIdle(), fresh?.whenIdle()]);
      await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 30_000);
});
