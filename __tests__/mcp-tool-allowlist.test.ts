/**
 * An explicit CODEGRAPH_MCP_TOOLS allowlist replaces the discovery defaults
 * and restricts tool calls. Legacy direct calls remain available otherwise.
 */
import { describe, it, expect, afterEach } from 'vitest';
import type CodeGraph from '../src/index';
import { getStaticTools, ToolHandler } from '../src/mcp/tools';

const ENV = 'CODEGRAPH_MCP_TOOLS';
const EXPLORE_ENV = 'CODEGRAPH_ENABLE_EXPLORE';

describe('CODEGRAPH_MCP_TOOLS allowlist', () => {
  const allowlistOriginal = process.env[ENV];
  const exploreOriginal = process.env[EXPLORE_ENV];
  afterEach(() => {
    if (allowlistOriginal === undefined) delete process.env[ENV];
    else process.env[ENV] = allowlistOriginal;
    if (exploreOriginal === undefined) delete process.env[EXPLORE_ENV];
    else process.env[EXPLORE_ENV] = exploreOriginal;
  });

  const defaults = ['call_path', 'callers', 'explore', 'node', 'refs', 'search'];
  it.each([undefined, 'text_search', 'search,text_search'])(
    'keeps the removed text_search unlisted with allowlist %s', setting => {
      if (setting === undefined) delete process.env[ENV];
      else process.env[ENV] = setting;
      expect(getStaticTools().map(tool => tool.name)).not.toContain('text_search');
    },
  );
  const listed = (fileCount?: number) => {
    const graph = fileCount === undefined ? null : { getStats: () => ({ fileCount }) } as unknown as CodeGraph;
    return new ToolHandler(graph).getTools().map(t => t.name).sort();
  };

  it.each([undefined, 499, 500])('lists the same six defaults with %s indexed files', fileCount => {
    delete process.env[ENV];
    delete process.env[EXPLORE_ENV];
    expect(listed(fileCount)).toEqual(defaults);
    expect(getStaticTools().map(t => t.name).sort()).toEqual(defaults);
  });

  it('removes explore from the defaults when explicitly disabled', () => {
    delete process.env[ENV];
    process.env[EXPLORE_ENV] = '0';
    const remaining = defaults.filter(name => name !== 'explore');
    expect(listed()).toEqual(remaining);
    expect(getStaticTools().map(tool => tool.name).sort()).toEqual(remaining);
  });

  it.each(['0', 'false'])('honors the explicit Explore opt-out %s even when allowlisted', async value => {
    process.env[EXPLORE_ENV] = value;
    process.env[ENV] = 'explore,node';
    expect(listed()).toEqual(['node']);
    expect(getStaticTools().map(t => t.name)).toEqual(['node']);
    expect((await new ToolHandler(null).execute('explore', {})).content[0].text).toMatch(/disabled/);
  });

  it('filters ListTools to the allowlisted short names', () => {
    process.env[EXPLORE_ENV] = '1';
    process.env[ENV] = 'explore,search,node';
    expect(listed()).toEqual(['explore', 'node', 'search']);
  });

  it.each([undefined, 499, 500])('can list just the optional tools with %s indexed files', fileCount => {
    const optional = ['callees', 'context', 'files', 'impact', 'status'];
    process.env[ENV] = optional.join(',');
    expect(listed(fileCount)).toEqual(optional);
    expect(getStaticTools().map(tool => tool.name).sort()).toEqual(optional);
  });

  it('requires short raw names and ignores prefixed allowlist entries', () => {
    process.env[EXPLORE_ENV] = '1';
    process.env[ENV] = ' codegraph_explore , search ';
    expect(listed()).toEqual(['search']);
  });

  it('treats a whitespace allowlist as unset', () => {
    process.env[ENV] = '   ';
    delete process.env[EXPLORE_ENV];
    expect(listed()).toEqual(defaults);
  });

  it('rejects a disabled tool on execute (defense in depth)', async () => {
    process.env[ENV] = 'node';
    const res = await new ToolHandler(null).execute('explore', {});
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/disabled/);
  });

  it.each([undefined, 'status'])('allows a direct status call with allowlist %s', async setting => {
    if (setting === undefined) delete process.env[ENV];
    else process.env[ENV] = setting;
    // No CodeGraph attached, so it fails *after* the allowlist guard — the
    // "disabled" message must NOT appear, proving the guard passed it through.
    const result = await new ToolHandler(null).execute('status', {});
    expect(result.content[0].text).not.toMatch(/disabled/);
  });
});
