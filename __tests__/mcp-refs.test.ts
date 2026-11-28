import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import CodeGraph from '../src';
import { createDatabase } from '../src/db/sqlite-adapter';
import { ToolHandler } from '../src/mcp/tools';
import { PortableCoordinator } from '../src/sync/portable/protocol';

describe('MCP references to one indexed definition', () => {
  let root: string;
  let graph: CodeGraph;
  let handler: ToolHandler;
  const noArgs = { symbol: 'Channel::flush', file: 'defs.cpp', line: 2 };
  const expected = ['useXsites/c.cpp:2:21', 'use_sites/a.cpp:3:10', 'use_sites/a.cpp:3:29', 'use_sites_extra/b.cpp:2:23'];

  beforeAll(async () => {
    vi.stubEnv('CODEGRAPH_MCP_TOOLS', 'refs');
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-refs-'));
    const files: Record<string, string[]> = {
      'defs.hpp': [
        'struct Channel { static int flush(); static int flush(int n); static int flush_with_hint(int n); };',
        'struct Cache { static int flush(); };',
      ],
      'defs.cpp': [
        '#include "defs.hpp"',
        'int Channel::flush() { return 0; }',
        'int Channel::flush(int n) { return n; }',
        'int Cache::flush() { return 7; }',
        'int g_pending = 0;',
        'int read_pending() { return g_pending; }',
        'int Channel::flush_with_hint(int n) { return n; }',
      ],
      'use_sites/a.cpp': [
        '#include "../defs.hpp"',
        'int first() {',
        '  return Channel::flush() + Channel::flush();',
        '}',
        '// Channel::flush() mentioned in a comment',
      ],
      'use_sites_extra/b.cpp': [
        '#include "../defs.hpp"',
        'int second() { return Channel::flush(); }',
        'int write_hint() { return Channel::flush_with_hint(2); }',
        'int other() { return Cache::flush(); }',
      ],
      'useXsites/c.cpp': [
        '#include "../defs.hpp"',
        'int also() { return Channel::flush(); }',
      ],
      'virtual.hpp': [
        'struct Base { virtual int run(int n) = 0; };',
        'struct Derived : Base { int run(int n) override; };',
      ],
      'virtual.cpp': [
        '#include "virtual.hpp"',
        'int Derived::run(int n) { return n; }',
        'int via_base(Base *ptr) { return ptr->run(7); }',
        'int via_derived(Derived *ptr) { return ptr->run(9); }',
      ],
      'Missing/counter.cpp': [
        'struct Counter { static int flush() { return 0; } };',
        'int via_counter() { return Counter::flush(); }',
      ],
      'legacy.cpp': [
        'int old_target();',
        'int old_target() { return 0; }',
        'int old_use() { return old_target(); }',
      ],
    };
    for (const [file, lines] of Object.entries(files)) {
      const fullPath = path.join(root, file);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, lines.join('\n') + '\n');
    }
    graph = CodeGraph.initSync(root);
    expect((await graph.indexAll()).complete).toBe(true);
    handler = new ToolHandler(graph);
  });

  afterAll(async () => {
    handler?.closeAll();
    await handler?.whenIdle();
    graph?.close();
    await graph?.whenIdle();
    vi.unstubAllEnvs();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  async function refs(args: Record<string, unknown>) {
    const result = await handler.execute('refs', args);
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    return result.content.map(item => item.text).join('\n');
  }

  function locations(text: string) {
    return Array.from(text.matchAll(/^- `([^`]+)`/gm), match => match[1]);
  }

  it('selects the requested definition and keeps owners and stored reference sites separate', async () => {
    expect(locations(await refs(noArgs))).toEqual(expected);
    expect(locations(await refs({ symbol: 'Channel::flush', signature: 'flush()' }))).toEqual(expected);
    expect(locations(await refs({ symbol: 'Channel::flush', signature: 'flush(int n)' })))
      .toEqual([]);
    expect(locations(await refs({ symbol: 'Channel::flush_with_hint' })))
      .toEqual(['use_sites_extra/b.cpp:3:27']);
    expect(locations(await refs({ symbol: 'Cache::flush' }))).toEqual(['use_sites_extra/b.cpp:4:22']);
    expect(locations(await refs({ symbol: 'flush', signature: 'Cache::flush()' })))
      .toEqual(['use_sites_extra/b.cpp:4:22']);
    const conflict = await refs({ ...noArgs, signature: 'Cache::flush()' });
    expect(conflict).toMatch(/signature hint did not match/i);
    expect(conflict).not.toContain('use_sites/a.cpp:3:10');
  });

  it('asks for a definition on ambiguous names and never guesses an unknown owner', async () => {
    const ambiguous = await refs({ symbol: 'flush' });
    expect(ambiguous).toMatch(/ambiguous/i);
    expect(ambiguous).toContain('Cache::flush');
    expect(ambiguous).toContain('Channel::flush');
    expect(ambiguous).not.toContain('use_sites/a.cpp:3:10');
    expect(locations(await refs({ symbol: 'Counter::flush' }))).toEqual(['Missing/counter.cpp:2:28']);
    for (const symbol of ['Missing::flush', 'flus']) {
      const missing = await refs({ symbol });
      expect(missing).toContain(symbol);
      expect(locations(missing)).toEqual([]);
      expect(missing).not.toContain('RAW_MATCHES');
      expect(missing).not.toContain('References to');
    }
  });

  it('filters call sites by an exact file or a directory before paginating', async () => {
    const inDirectory = await refs({ ...noArgs, path: 'use_sites', limit: 1 });
    expect(locations(inDirectory)).toEqual(['use_sites/a.cpp:3:10']);
    expect(inDirectory).toMatch(/nextOffset: 1\b/);
    const last = await refs({ ...noArgs, path: 'use_sites', offset: 1, limit: 1 });
    expect(locations(last)).toEqual(['use_sites/a.cpp:3:29']);
    expect(last).not.toMatch(/nextOffset/);
    expect(locations(await refs({ ...noArgs, path: 'use_sites/a.cpp' })))
      .toEqual(['use_sites/a.cpp:3:10', 'use_sites/a.cpp:3:29']);
    expect(locations(await refs({ ...noArgs, path: 'defs.cpp' }))).toEqual([]);
  });

  it('returns consecutive pages in source order and stops at the end', async () => {
    const page1 = await refs({ ...noArgs, limit: 2 });
    const page2 = await refs({ ...noArgs, limit: 2, offset: 2 });
    expect(locations(page1)).toEqual(expected.slice(0, 2));
    expect(page1).toMatch(/nextOffset: 2\b/);
    expect(locations(page2)).toEqual(expected.slice(2));
    expect(page2).not.toMatch(/nextOffset/);
    const pastEnd = await refs({ ...noArgs, limit: 2, offset: expected.length });
    expect(locations(pastEnd)).toEqual([]);
    expect(pastEnd).not.toMatch(/nextOffset/);
  });

  it.each([{ limit: 0 }, { limit: 101 }, { offset: -1 }, { offset: 0.5 }])(
    'rejects invalid pagination %o', async args => {
      const result = await handler.execute('refs', { ...noArgs, ...args });
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toMatch(/limit|offset/);
    },
  );

  it('returns indexed non-call references as well', async () => {
    expect(locations(await refs({ symbol: 'g_pending' }))).toEqual(['defs.cpp:6:29']);
  });

  it('keeps references through a virtual base separate from direct references to the override', async () => {
    expect(locations(await refs({ symbol: 'Base::run' }))).toEqual(['virtual.cpp:3:34']);
    expect(locations(await refs({ symbol: 'Derived::run' }))).toEqual(['virtual.cpp:4:40']);
  });

  it('includes inheritance and type-use reference sites when querying a base class/struct', async () => {
    const out = await refs({ symbol: 'Base', file: 'virtual.hpp', line: 1 });
    expect(out).not.toContain('No indexed reference sites');
    const locs = locations(out);
    expect(locs.some((loc) => loc.startsWith('virtual.hpp:2'))).toBe(true);
  });

  it('deduplicates legacy edges with a line but no column and skips edges with no source location', async () => {
    const source = graph.getNodesByName('old_use')[0]!;
    const endpoints = graph.getNodesByName('old_target');
    expect(endpoints).toHaveLength(2);
    const lease = graph.isPortableStorage() ? new PortableCoordinator(graph.getDataDirectory()).acquireWriter() : undefined;
    try {
      const writer = lease ? createDatabase(graph.getDatabaseFilePath(), { nativeOnly: true }).db : undefined;
      try {
        const db = writer ?? graph.getExploreQueryConnection();
        db.transaction(() => {
          db.prepare("UPDATE edges SET col = NULL WHERE source = ? AND kind = 'calls'").run(source.id);
          const insert = db.prepare("INSERT INTO edges(source,target,kind,line) VALUES (?,?,'references',?)");
          for (const endpoint of endpoints) insert.run(source.id, endpoint.id, 3);
          insert.run(source.id, endpoints[0]!.id, null);
        })();
      } finally { writer?.close(); }
    } finally { lease?.release(); }
    const output = await refs({ symbol: 'old_target', limit: 1 });
    expect(locations(output)).toEqual(['legacy.cpp:3']);
    expect(output).not.toMatch(/nextOffset/);
  });
});
