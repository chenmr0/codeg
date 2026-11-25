import { afterEach, describe, expect, it, vi } from 'vitest';
import { CODEGRAPH_INSTRUCTIONS_BLOCK } from '../src/installer/instructions-template';
import { getCodeGraphPermissions } from '../src/installer/targets/shared';
import { getServerInstructions } from '../src/mcp/server-instructions';
import { MCPEngine } from '../src/mcp/engine';
import { MCPSession } from '../src/mcp/session';
import { ErrorCodes, StdioTransport } from '../src/mcp/transport';
import { getStaticTools, tools } from '../src/mcp/tools';

// Match recommendations and call examples, including host-prefixed names,
// without mistaking ordinary words such as "files" or "context" for tools.
const mentionsTool = (name: string) =>
  new RegExp('`' + name + '\\b|\\b' + name + '\\(|\\b(?:mcp__codegraph__(?:codegraph_)?|codegraph_)' + name + '\\b');
const hiddenByDefault = ['context', 'callees', 'impact', 'files', 'status'];

describe('MCP codegraph_node context-budget guidance', () => {
  afterEach(() => vi.unstubAllEnvs());

  const nodeTool = () => getStaticTools().find((tool) => tool.name === 'node')!;

  it('advertises symbol-first structured extraction without plain file windows', () => {
    const tool = nodeTool();
    expect(tool.description).toMatch(/Prefer SYMBOL MODE/i);
    expect(tool.description).toMatch(/Plain line-range and bare\/full-file reads are rejected/i);
    expect(tool.description).toMatch(/native Read/i);
    expect(tool.description).not.toMatch(/use it whenever you would Read/i);
  });

  it('publishes structured node schema without top-level or batch offset/limit file windows', () => {
    const properties = nodeTool().inputSchema.properties;
    expect(properties.targets?.minItems).toBe(1);
    expect(properties.targets?.maxItems).toBe(8);
    const nodeTarget = properties.targets?.items as any;
    expect(nodeTarget.properties.symbols.maxItems).toBe(32);
    expect(nodeTarget.properties.texts.maxItems).toBe(8);
    expect(nodeTarget.properties.outlineQueries.maxItems).toBe(8);
    expect(nodeTarget.properties.outlineLimit.maximum).toBe(80);
    expect(nodeTarget.properties.offset).toBeUndefined();
    expect(nodeTarget.properties.limit).toBeUndefined();
    expect(properties.expand?.enum).toEqual(['declaration_definition', 'none']);
    expect(properties.expectedMissing?.maxItems).toBe(8);
    expect(nodeTool().description).toMatch(/Native BATCH MODE/i);
    expect(properties.limit).toBeUndefined();
    expect(properties.offset).toBeUndefined();
    expect(properties.outlineLimit?.maximum).toBe(80);
    expect(properties.includeRelations?.default).toBe(false);
    expect(properties.includeCode?.description).toMatch(/safely truncated/i);
    expect(nodeTool().description).toMatch(/relations omitted by default/i);
  });

  it('publishes bounded batch-context and symbol-search schemas', () => {
    const search = getStaticTools().find((tool) => tool.name === 'search')!;
    const context = tools.find((tool) => tool.name === 'context')!;
    expect(search.inputSchema.properties.includeCode?.enum).toEqual(['never', 'if_unique']);
    expect(search.inputSchema.properties.signature?.type).toBe('string');
    expect(search.inputSchema.properties.queries?.maxItems).toBe(8);
    expect(search.inputSchema.required).toEqual([]);
    expect(context.inputSchema.properties.targets?.minItems).toBe(1);
    expect(context.inputSchema.properties.targets?.maxItems).toBe(8);
    const contextTarget = context.inputSchema.properties.targets?.items as any;
    expect(contextTarget.properties.members.maxItems).toBe(32);
    expect(contextTarget.properties.offset).toBeUndefined();
    expect(contextTarget.properties.limit).toBeUndefined();
    expect(contextTarget.properties.text.description).toMatch(/edit anchor/i);
    expect(contextTarget.properties.symbolsOnly.type).toBe('boolean');
    expect(contextTarget.properties.outlineQueries.maxItems).toBe(8);
    expect(contextTarget.properties.outlineLimit.maximum).toBe(80);
    expect(context.description).toMatch(/members.*text/i);
    expect(context.description).toMatch(/preflight/i);
    expect(context.description).toMatch(/bare.*file.*compact symbol outline/i);
    expect(context.description).toMatch(/JSON-stringified targets array is parsed automatically/i);
    expect(context.description).toMatch(/native Read/i);
  });

  it('publishes exact overload hints for every relationship tool', () => {
    for (const name of ['callers', 'callees', 'impact']) {
      const tool = tools.find((candidate) => candidate.name === name)!;
      expect(tool.inputSchema.properties.file?.type).toBe('string');
      expect(tool.inputSchema.properties.line?.minimum).toBe(1);
      expect(tool.inputSchema.properties.signature?.type).toBe('string');
      expect(tool.description).toMatch(/no graph traversal|no impact traversal/i);
    }
    const callers = tools.find((candidate) => candidate.name === 'callers')!;
    expect(callers.inputSchema.properties.from).toBeUndefined();
    const callPath = tools.find((candidate) => candidate.name === 'call_path')!;
    expect(callPath.inputSchema.required).toEqual(['from', 'to']);
    for (const field of ['from', 'to']) {
      const endpoint = callPath.inputSchema.properties[field];
      expect(endpoint?.type).toBe('object');
      expect(endpoint?.required).toEqual(['symbol']);
      expect(endpoint?.properties?.file?.type).toBe('string');
      expect(endpoint?.properties?.line?.minimum).toBe(1);
      expect(endpoint?.properties?.signature?.type).toBe('string');
    }
    expect(callPath.inputSchema.properties.limit).toBeUndefined();
    expect(callPath.inputSchema.properties.maxDepth).toBeUndefined();
  });

  it('keeps server instructions aligned with runtime guards', () => {
    const instructions = getServerInstructions();
    expect(Buffer.byteLength(instructions, 'utf8')).toBeLessThan(5_000);
    expect(instructions).toMatch(mentionsTool('refs'));
    expect(instructions).toMatch(mentionsTool('call_path'));
    expect(instructions).toContain('nextOffset');
    for (const tool of hiddenByDefault) {
      expect(instructions).not.toMatch(mentionsTool(tool));
      expect(JSON.stringify(getStaticTools())).not.toMatch(mentionsTool(tool));
    }
    expect(instructions).not.toMatch(/node\(file=.*offset=/i);
    expect(instructions).not.toContain('use the host Read tool');
    expect(instructions).toContain('{ file, symbolsOnly: true }');
    expect(instructions).not.toContain('{ file, offset, limit<=500 }');
    expect(instructions).toMatch(/rejects bare\/full-file\s+and plain line-range/i);
    expect(instructions).toMatch(/ONE `node.*targets/i);
    expect(instructions).toContain('node(targets=[...])');
    expect(instructions).toMatch(/Preflight is decided by the 20K\s+character budget/i);
    expect(instructions).toMatch(/"queries":[^]*multi-pattern raw-source scan/i);
    expect(instructions).toMatch(/implementation\s+source[^]*compact[^]*declaration pointer/i);
    expect(instructions).toMatch(/virtual-dispatch[^]*family/i);
    expect(instructions).toContain('"includeCode": "if_unique"');
    expect(instructions).toMatch(/safely truncated[^]*missing portion/i);
    expect(instructions).toMatch(/trails are off by default/i);
    expect(instructions).toMatch(/container with members[^]*text anchor[^]*file outline/i);
    expect(instructions).toMatch(/bare[^]*file[^]*compact symbol outline/i);
    expect(instructions).toMatch(/JSON-stringified[^]*parsed automatically/i);
    expect(instructions).not.toContain(`text_search`);
    expect(instructions).toContain('Use native Grep');
    expect(instructions).toContain('Use native Read');
    expect(instructions).toContain('DECLARATION_ONLY');
    expect(instructions).toMatch(/compact\s+raw-source matches/i);
    expect(instructions).toMatch(/backend[^]*cache details[^]*omitted/i);
    expect(instructions).toMatch(/file[^]*line[^]*signature/i);
    expect(instructions).toMatch(/Distinct overloads are kept separate/i);
    expect(instructions).not.toMatch(/any time you'd use the `Read` tool/i);
  });

  it('recommends only tools listed for this handshake', () => {
    for (const tool of tools) {
      vi.stubEnv('CODEGRAPH_MCP_TOOLS', tool.name);
      const instructions = getServerInstructions();
      const schemas = JSON.stringify(getStaticTools());
      for (const { name } of tools) {
        expect(mentionsTool(name).test(instructions), name).toBe(name === tool.name);
        if (name !== tool.name) expect(schemas).not.toMatch(mentionsTool(name));
      }
    }
    vi.stubEnv('CODEGRAPH_MCP_TOOLS', 'explore,node');
    vi.stubEnv('CODEGRAPH_ENABLE_EXPLORE', '0');
    expect(getServerInstructions()).not.toContain('`explore`');
    expect(getServerInstructions()).toContain('`node(');
  });

  it('keeps raw text fallback guidance out of refs-only and call_path-only handshakes', () => {
    for (const name of ['refs', 'call_path']) {
      vi.stubEnv('CODEGRAPH_MCP_TOOLS', name);
      const instructions = getServerInstructions();
      expect(instructions).toMatch(mentionsTool(name));
      expect(instructions).not.toMatch(/RAW_MATCHES|CONFIRMED_ABSENT/);
    }
  });

  it('keeps the reviewed Chinese exploration protocol with the advertised short tool names', () => {
    expect(CODEGRAPH_INSTRUCTIONS_BLOCK).toContain('## codegraph 源码探索协议');
    expect(CODEGRAPH_INSTRUCTIONS_BLOCK).toContain('<!-- CODEGRAPH_START -->');
    expect(CODEGRAPH_INSTRUCTIONS_BLOCK).toContain('<!-- CODEGRAPH_END -->');
    expect(CODEGRAPH_INSTRUCTIONS_BLOCK).not.toContain('CODEGRAPH_WX_');
    expect(CODEGRAPH_INSTRUCTIONS_BLOCK).not.toContain('codegraph_wx_');
    expect(CODEGRAPH_INSTRUCTIONS_BLOCK).toContain('最小充分上下文');
    expect(CODEGRAPH_INSTRUCTIONS_BLOCK).toContain('symbolsOnly=true');
    expect(CODEGRAPH_INSTRUCTIONS_BLOCK).not.toContain('limit<=500');
    expect(CODEGRAPH_INSTRUCTIONS_BLOCK).toContain('直接使用原生 `Read`');
    expect(CODEGRAPH_INSTRUCTIONS_BLOCK).toMatch(mentionsTool('refs'));
    expect(CODEGRAPH_INSTRUCTIONS_BLOCK).toMatch(mentionsTool('call_path'));
    for (const tool of hiddenByDefault) {
      expect(CODEGRAPH_INSTRUCTIONS_BLOCK).not.toMatch(mentionsTool(tool));
    }
    expect(CODEGRAPH_INSTRUCTIONS_BLOCK).toContain('"includeCode": "if_unique"');
    expect(CODEGRAPH_INSTRUCTIONS_BLOCK).toContain('实现源码和紧凑的声明位置指针');
    expect(CODEGRAPH_INSTRUCTIONS_BLOCK).toContain('CODEGRAPH_SEARCH_FUZZY=1');
    expect(CODEGRAPH_INSTRUCTIONS_BLOCK).toContain('search(queries=[...])');
    expect(CODEGRAPH_INSTRUCTIONS_BLOCK).toContain('默认 `includeRelations=false`');
    expect(CODEGRAPH_INSTRUCTIONS_BLOCK).toMatch(/outlineQueries/i);
    expect(CODEGRAPH_INSTRUCTIONS_BLOCK).toContain('基类声明和派生实现两端的调用方');
    expect(CODEGRAPH_INSTRUCTIONS_BLOCK).not.toContain('text_search');
    expect(CODEGRAPH_INSTRUCTIONS_BLOCK).toContain('node');
    expect(CODEGRAPH_INSTRUCTIONS_BLOCK).toContain('node(targets=[...])');
    expect(CODEGRAPH_INSTRUCTIONS_BLOCK).toContain('DECLARATION_ONLY');
    expect(CODEGRAPH_INSTRUCTIONS_BLOCK).toContain('Scan incomplete');
    expect(CODEGRAPH_INSTRUCTIONS_BLOCK).toContain('项目级提示');
    expect(CODEGRAPH_INSTRUCTIONS_BLOCK).toContain('file');
    expect(CODEGRAPH_INSTRUCTIONS_BLOCK).toContain('line');
    expect(CODEGRAPH_INSTRUCTIONS_BLOCK).toContain('signature');
    expect(CODEGRAPH_INSTRUCTIONS_BLOCK).toContain('`callers` 会分别处理不同逻辑重载');
    expect(CODEGRAPH_INSTRUCTIONS_BLOCK).not.toContain('codegraph_node');
    expect(CODEGRAPH_INSTRUCTIONS_BLOCK).toContain('裸调用 `node(file=<文件>)`');
    expect(CODEGRAPH_INSTRUCTIONS_BLOCK).toContain('**不得再调用 `node` 重读。**');
    expect(CODEGRAPH_INSTRUCTIONS_BLOCK).toContain('信息充分后停止重复探索');
    expect(CODEGRAPH_INSTRUCTIONS_BLOCK).not.toMatch(/Use it INSTEAD of Read/i);
  });

  it('auto-allows the optimized batch tools for Claude-compatible clients', () => {
    const permissions = getCodeGraphPermissions();
    expect(permissions).toContain('mcp__codegraph__context');
    expect(permissions).toContain('mcp__codegraph__refs');
    expect(permissions).toContain('mcp__codegraph__call_path');
    expect(permissions).not.toContain('mcp__codegraph__text_search');
    expect(permissions).toContain('mcp__codegraph__explore');
    expect(permissions.some((permission) => permission.startsWith('mcp__codegraph__codegraph_'))).toBe(false);
  });

  it('does not accept the removed prefixed raw MCP names', async () => {
    const transport = new StdioTransport();
    const start = vi.spyOn(transport, 'start').mockImplementation(() => {});
    const sendError = vi.spyOn(transport, 'sendError').mockImplementation(() => {});
    const session = new MCPSession(transport, new MCPEngine());
    session.start();
    const [[receive]] = start.mock.calls;
    await receive({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'codegraph_node', arguments: { symbol: 'Widget' } },
    });
    expect(sendError).toHaveBeenCalledWith(1, ErrorCodes.InvalidParams, 'Unknown tool: codegraph_node');
    session.stop();
  });
});
