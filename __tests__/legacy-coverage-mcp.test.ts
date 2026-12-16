import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import CodeGraph from '../src/index';
import type { QueryBuilder } from '../src/db/queries';
import { getCodeGraphDir } from '../src/directory';
import { PortableCoordinator } from '../src/sync/portable/protocol';
import { ToolHandler } from '../src/mcp/tools';

let directory: string;
let cg: CodeGraph;
let handler: ToolHandler;

function applyMetadata(changes: Record<string, string | null>): void {
  const coordinator = new PortableCoordinator(getCodeGraphDir(directory));
  const writer = coordinator.acquireWriter();
  try {
    coordinator.markMutation();
    const raw = CodeGraph.openPortableRaw(directory, cg.getDatabaseFilePath(), false);
    try {
      (raw as unknown as { queries: QueryBuilder }).queries.applyMetadataChanges(changes);
    } finally {
      raw.close();
    }
  } finally {
    writer.release();
  }
}

async function text(tool: string, args: Record<string, unknown> = {}): Promise<string> {
  const result = await handler.execute(tool, args);
  expect(result.isError).toBeFalsy();
  return result.content.map(item => item.text).join('\n');
}

beforeEach(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-legacy-coverage-mcp-'));
  fs.writeFileSync(path.join(directory, 'api.h'), 'int target(int value);\nint declaration_only(int value);\n');
  fs.writeFileSync(path.join(directory, 'api.c'), '#include "api.h"\nint target(int value) { return value; }\n');
  fs.writeFileSync(path.join(directory, 'caller.c'), '#include "api.h"\nint caller(void) { return target(1); }\n');
  cg = CodeGraph.initSync(directory);
  expect((await cg.indexAll()).complete).toBe(true);
  // Unit simulation of old metadata; real historical databases are tested separately.
  applyMetadata({
    indexed_with_version: '1.1.1', indexed_with_extraction_version: '34',
    index_completeness: 'complete', index_diagnostics: '[]',
    index_synthesis_completed_version: null, index_synthesis_verification_started: null,
    index_legacy_synthesis_unverified: '1',
  });
  cg.close(); await cg.whenIdle();
  cg = await CodeGraph.open(directory);
  handler = new ToolHandler(cg);
});

afterEach(async () => {
  handler?.closeAll();
  if (cg) {
    await cg.whenIdle();
    cg.close();
    await cg.whenIdle();
  }
  fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe('MCP legacy coverage messaging (simulated old metadata)', () => {
  it('serves symbols and relationships cleanly without spamming legacy banners on read tools', async () => {
    expect(cg.getIndexCompleteness()).toMatchObject({ status: 'unknown', legacyUnverified: true });
    for (const [tool, args] of [
      ['search', { query: 'target' }], ['callers', { symbol: 'target' }], ['files', {}],
    ] as const) {
      const output = await text(tool, args);
      expect(output).not.toContain('Legacy index is usable');
      expect(output).not.toContain('Run `codegraph index`');
      expect(output).not.toMatch(/⚠️|refresh is unfinished|refresh was incomplete|relationship data is incomplete/);
    }
    expect(await text('callers', { symbol: 'target' })).toContain('caller');
  });

  it('shows legacy coverage in status without calling the index unfinished', async () => {
    const output = await text('status');
    expect(output).toContain('**Coverage:** legacy index usable; synthesis coverage unverified');
    expect(output).toContain('Run `codegraph index`');
    expect(output).not.toMatch(/not ready|unfinished|\*\*Refresh:\*\* incomplete/);
  });

  it('does not certify missing definitions or call relationships', async () => {
    for (const tool of ['search', 'node']) {
      const output = await text(tool, tool === 'search'
        ? { query: 'declaration_only' }
        : { symbol: 'declaration_only', includeRelations: true });
      expect(output).toContain('absence has not been established');
      expect(output).not.toContain('Treat this as authoritative');
      expect(output).not.toContain('Treat that as authoritative');
      expect(output).not.toContain('relationships are not ready');
    }
    for (const tool of ['callers', 'callees']) {
      const output = await text(tool, { symbol: 'declaration_only' });
      expect(output).toContain('this is not a completed absence check');
    }
  });

  it('clears the status coverage notice after an explicit full verification', async () => {
    expect((await cg.indexAll()).complete).toBe(true);
    expect(await text('search', { query: 'target' })).not.toContain('Legacy index');
    expect(await text('status')).not.toContain('synthesis coverage unverified');
  });

  it('reports actual incomplete state in status rather than legacy availability without spamming read tools', async () => {
    applyMetadata({
      index_completeness: 'incomplete', index_synthesis_pending: 'complete',
      index_diagnostics: JSON.stringify([{
        severity: 'error', code: 'synthesis_failed', message: 'A real synthesis failure.',
      }]),
    });
    expect(cg.getIndexCompleteness().status).toBe('incomplete');
    expect(cg.getIndexCompleteness().legacyUnverified).toBeUndefined();
    const output = await text('callers', { symbol: 'target' });
    expect(output).toContain('caller');
    expect(output).not.toContain('Index refresh is unfinished');
    expect(output).not.toContain('Legacy index is usable');

    const status = await text('status');
    expect(status).not.toContain('Legacy index is usable');
  });
});
