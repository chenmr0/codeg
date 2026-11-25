/** Real CLI -> stdio MCP -> production query dispatch. Run `npm run build`
 * before this suite, as for the existing mcp-initialize integration suite.
 * Native backend only; this does not claim daemon or Windows/WASM validation.
 */
import { afterEach, expect, it } from 'vitest';
import { execFileSync, spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import * as readline from 'node:readline';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import CodeGraph from '../src';

const roots: string[] = [], children: ChildProcessWithoutNullStreams[] = [];
function defaultEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.CODEGRAPH_ENABLE_EXPLORE;
  delete env.CODEGRAPH_MCP_TOOLS;
  return env;
}

function client(root: string, toolNames?: string) {
  const env = defaultEnvironment();
  if (toolNames !== undefined) env.CODEGRAPH_MCP_TOOLS = toolNames;
  const child = spawn(process.execPath, [path.resolve(__dirname, '../dist/bin/codegraph.js'), 'serve', '--mcp'], {
    cwd: root, stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...env, CODEGRAPH_NO_DAEMON: '1' },
  });
  children.push(child);
  let stderr = '', nextId = 1;
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });
  const pending = new Map<number, { resolve(value: any): void; reject(error: Error): void }>();
  readline.createInterface({ input: child.stdout }).on('line', line => {
    try { const response = JSON.parse(line); if (typeof response.id === 'number') pending.get(response.id)?.resolve(response); } catch { /* CLI diagnostics cannot satisfy an RPC. */ }
  });
  child.on('error', error => { for (const entry of pending.values()) entry.reject(error); });
  child.on('exit', code => { for (const entry of pending.values()) entry.reject(new Error(`MCP exited ${code}: ${stderr}`)); });
  async function request(method: string, params: unknown, expectError = false) {
    const id = nextId++;
    const result = await new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`MCP ${method} timeout: ${stderr}`)); }, 30000);
      pending.set(id, { resolve(value) { clearTimeout(timer); pending.delete(id); resolve(value); }, reject(error) { clearTimeout(timer); pending.delete(id); reject(error); } });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
    if (expectError) {
      expect(result.error, JSON.stringify(result)).toBeDefined();
      return result.error;
    }
    expect(result.error, JSON.stringify(result)).toBeUndefined(); return result.result;
  }
  return { request, async initialize() {
    const initialized = await request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'explore-acceptance', version: '1' }, rootUri: pathToFileURL(root).href });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    return initialized.instructions as string;
  } };
}
afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    const exited = once(child, 'exit'); child.stdin.end();
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
    try { await exited; } finally { clearTimeout(timer); }
  }
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

it('rejects the retired CLI option for using a document as the query', () => {
  const cli = path.resolve(__dirname, '../dist/bin/codegraph.js');
  const result = spawnSync(process.execPath, [cli, 'explore', 'entry.ts', '--query-file', 'requirements.md'], {
    env: defaultEnvironment(), timeout: 30000, encoding: 'utf8',
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(/unknown option.*--query-file/i);
});

it('explores symbols and source files over the CLI and MCP without cross-session suppression', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-explore-wire-')); roots.push(root);
  fs.writeFileSync(path.join(root, 'wire.ts'), 'export function wireAcceptanceLeaf() { return 71493; }\nexport function wireAcceptanceEntry() { return wireAcceptanceLeaf(); }\n');
  const graph = CodeGraph.initSync(root);
  try { await graph.indexAll(); } finally { graph.close(); await graph.whenIdle(); }
  const cli = execFileSync(process.execPath, [path.resolve(__dirname, '../dist/bin/codegraph.js'),
    'explore', 'wireAcceptanceEntry', 'wireAcceptanceLeaf', 'wire.ts', '--path', root, '--max-files', '2'],
    { encoding: 'utf8', env: defaultEnvironment(), timeout: 30000 });
  expect(cli).toContain('return 71493;');
  expect(cli).toContain('wireAcceptanceLeaf()');
  // Different processes are different real sessions. Calls are sequential, not a performance benchmark.
  for (let session = 0; session < 2; session++) {
    const rpc = client(root, session === 1 ? 'explore,search,node,callers,refs,call_path,text_search' : undefined);
    const instructions = await rpc.initialize();
    expect(instructions).toContain('`callers`');
    expect(instructions).toContain('`call_path(');
    expect(instructions).toContain('`refs`');
    expect(instructions).not.toContain('text_search');
    expect(instructions).not.toContain('`impact`');
    const listed = await rpc.request('tools/list', {});
    expect(listed.tools.map((tool: { name: string }) => tool.name).sort())
      .toEqual(['call_path', 'callers', 'explore', 'node', 'refs', 'search']);
    const removed = await rpc.request('tools/call', {
      name: 'text_search', arguments: { queries: ['wireAcceptanceEntry'], path: 'wire.ts' },
    }, true);
    expect(removed.code).toBe(-32602);
    expect(removed.message).toMatch(/unknown tool/i);
    const explore = listed.tools.find((tool: any) => tool.name === 'explore');
    expect(explore.inputSchema.required).toContain('query');
    expect(explore.inputSchema.properties.query.type).toBe('string');
    expect(explore.inputSchema.properties).toHaveProperty('maxFiles');
    const result = await rpc.request('tools/call', { name: 'explore', arguments: { query: 'wire.ts wireAcceptanceEntry wireAcceptanceLeaf', maxFiles: 2 } });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    expect(JSON.stringify(result)).not.toMatch(/_cgExploreEmission|_cgAnswerFiles|_cgExploreSession/);
    const text = result.content.map((item: any) => item.text ?? '').join('\n');
    expect(text).toContain('return 71493;'); expect(text).toContain('wireAcceptanceLeaf()');
    expect(text.length).toBeLessThanOrEqual(25000);
    const invalid = await rpc.request('tools/call', { name: 'explore', arguments: { query: '' } });
    expect(invalid.isError).toBe(true);
  }
}, 90000);

it('serves callers and refs by default and executes the five optional tools when selected', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-optional-tools-')); roots.push(root);
  fs.writeFileSync(path.join(root, 'flow.cpp'), [
    'int leaf() { return 42; }',
    'int entry() { return leaf(); }',
  ].join('\n') + '\n');
  const graph = CodeGraph.initSync(root);
  try { await graph.indexAll(); } finally { graph.close(); await graph.whenIdle(); }

  const defaults = client(root);
  await defaults.initialize();
  const leaf = { symbol: 'leaf', file: 'flow.cpp', line: 1 };
  const callers = await defaults.request('tools/call', { name: 'callers', arguments: leaf });
  expect(callers.isError, JSON.stringify(callers)).not.toBe(true);
  expect(callers.content[0].text).toContain('- `flow.cpp:2:22` — calls in `entry`（调用方范围 2 行）');
  const refs = await defaults.request('tools/call', { name: 'refs', arguments: leaf });
  expect(refs.isError, JSON.stringify(refs)).not.toBe(true);
  expect(refs.content[0].text).toContain('flow.cpp:2:22');
  const callPath = await defaults.request('tools/call', {
    name: 'call_path',
    arguments: { from: { symbol: 'entry', file: 'flow.cpp', line: 2 }, to: leaf },
  });
  expect(callPath.isError, JSON.stringify(callPath)).not.toBe(true);
  expect(callPath.content[0].text).toContain('从静态索引找到调用路径 · 1 次调用');
  expect(callPath.content[0].text).toContain('entry [flow.cpp:2]');
  expect(callPath.content[0].text).toContain('→ leaf');
  const legacyFrom = await defaults.request('tools/call', {
    name: 'callers',
    arguments: { ...leaf, from: { symbol: 'entry' } },
  });
  expect(legacyFrom.isError).toBe(true);
  expect(legacyFrom.content[0].text).toContain('call_path');

  const requests = [
    { name: 'callees', arguments: { symbol: 'entry' }, expected: 'leaf' },
    { name: 'context', arguments: { targets: [{ symbol: 'entry' }] }, expected: 'return leaf()' },
    { name: 'files', arguments: {}, expected: 'flow.cpp' },
    { name: 'impact', arguments: { ...leaf, depth: 1 }, expected: 'entry' },
    { name: 'status', arguments: {}, expected: 'CodeGraph Status' },
  ];
  const names = requests.map(request => request.name);
  const rpc = client(root, names.join(','));
  const instructions = await rpc.initialize();
  expect(instructions).toContain('`impact`');
  expect(instructions).not.toContain('`callers`');
  expect(instructions).not.toContain('`refs`');
  const listed = await rpc.request('tools/list', {});
  expect(listed.tools.map((tool: { name: string }) => tool.name).sort()).toEqual(names);
  for (const { name, arguments: args, expected } of requests) {
    const result = await rpc.request('tools/call', { name, arguments: args });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    expect(result.content.map((item: { text?: string }) => item.text).join('\n')).toContain(expected);
  }
}, 30000);

it('selects each C++ overload over MCP and reports the indexed call sites', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-overloaded-callers-')); roots.push(root);
  fs.writeFileSync(path.join(root, 'probe.cpp'), [
    'int leaf() { return 0; }',
    'int leaf(int value) { return value; }',
    'int leaf_zero() { return leaf(); }',
    'int leaf_one() { return leaf(1); }',
    'int both() { return leaf() + leaf(2); }',
  ].join('\n') + '\n');
  const graph = CodeGraph.initSync(root);
  try { expect((await graph.indexAll()).complete).toBe(true); } finally { graph.close(); await graph.whenIdle(); }

  const rpc = client(root);
  await rpc.initialize();
  const names: string[] = [];
  for (const signature of ['leaf()', 'leaf(int value)']) {
    const result = await rpc.request('tools/call', { name: 'callers', arguments: { symbol: 'leaf', signature } });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    const text: string = result.content[0].text;
    expect(text).toContain(signature);
    names.push(...Array.from(text.matchAll(/ — calls in `([^`]+)`/g), match => match[1]!));
  }
  expect(names.sort()).toEqual(['both', 'both', 'leaf_one', 'leaf_zero']);
}, 30000);

it.each(['explore', 'explore,node'])('makes the rendered follow-up executable over MCP (%s), without rewriting source', async toolNames => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-explore-followup-')); roots.push(root);
  const lines = [
    'export function wireOversized(value: number) {',
    '  const originalToolNames = "codegraph_node codegraph_explore";',
    ...Array.from({ length: 1600 }, (_, i) => `  value += ${i}; // ${'wire detailed evidence '.repeat(4)}`),
    '  return value + originalToolNames.length;',
    '}',
  ];
  fs.writeFileSync(path.join(root, 'oversized.ts'), lines.join('\n') + '\n');
  const graph = CodeGraph.initSync(root);
  try { await graph.indexAll(); } finally { graph.close(); await graph.whenIdle(); }
  const rpc = client(root, toolNames); await rpc.initialize();
  const listed = await rpc.request('tools/list', {});
  const names: string[] = listed.tools.map((tool: any) => tool.name);
  expect(new Set(names).size).toBe(names.length);
  expect(names).toEqual(expect.arrayContaining(toolNames.split(',')));
  expect(names.some(name => name.startsWith('codegraph_'))).toBe(false);
  const result = await rpc.request('tools/call', { name: 'explore', arguments: { query: 'wireOversized', maxFiles: 1 } });
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
  const text = result.content.map((item: any) => item.text ?? '').join('\n');
  // The identifiers below are literal user source, not recommendations. A global
  // string replacement would corrupt them while making superficial naming tests pass.
  expect(text).toContain('const originalToolNames = "codegraph_node codegraph_explore";');
  const recommendation = text.match(/elided — ([a-z_]+) `(oversized\.ts:(\d+)-(\d+))` returns them/);
  expect(recommendation, text.slice(-2500)).not.toBeNull();
  const [, name, query, from] = recommendation!;
  expect(names).toContain(name);
  const continued = await rpc.request('tools/call', { name, arguments: { query } });
  expect(continued.isError, JSON.stringify(continued)).not.toBe(true);
  expect(continued.content.map((item: any) => item.text ?? '').join('\n')).toContain(lines[Number(from) - 1]!.trim());
  const nodeSuggestion = text.match(/\(or `([a-z_]+)`\)/);
  if (toolNames.includes(',node')) {
    expect(nodeSuggestion, text.slice(-2500)).not.toBeNull();
    const suggestedNode = nodeSuggestion![1]!;
    expect(names).toContain(suggestedNode);
    const nodeResult = await rpc.request('tools/call', { name: suggestedNode, arguments: { symbol: 'wireOversized', includeCode: true } });
    expect(nodeResult.isError, JSON.stringify(nodeResult)).not.toBe(true);
    const nodeText = nodeResult.content.map((item: any) => item.text ?? '').join('\n');
    expect(nodeText).toContain('export function wireOversized');
    expect(nodeText).toMatch(/Source truncated at line \d+[^]*oversized\.ts:\d+-\d+[^]*use native Read/i);
    const rejectedWindow = await rpc.request('tools/call', { name: suggestedNode, arguments: { file: 'oversized.ts', offset: Number(from), limit: 3 } });
    expect(rejectedWindow.isError).toBe(true);
    expect(rejectedWindow.content.map((item: any) => item.text ?? '').join('\n')).toMatch(/offset\/limit|native Read/i);
  } else {
    expect(nodeSuggestion).toBeNull();
  }
}, 90000);

it('serves an explicitly named C++ enum value and field over the real MCP entry', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-explore-data-wire-')); roots.push(root);
  fs.writeFileSync(path.join(root, 'metric.h'), 'enum Metrics { DTL_BLOCKING_TIME = 73191 };\nstruct ChannelOptions { int retry_count; };\n');
  fs.writeFileSync(path.join(root, 'entry.cpp'), 'int channelEntry() { return 821; }\n');
  const graph = CodeGraph.initSync(root);
  try { await graph.indexAll(); } finally { graph.close(); await graph.whenIdle(); }
  const rpc = client(root); await rpc.initialize();
  const result = await rpc.request('tools/call', { name: 'explore', arguments: {
    query: 'channelEntry DTL_BLOCKING_TIME ChannelOptions::retry_count', maxFiles: 4,
  } });
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
  const text = result.content.map((item: any) => item.text ?? '').join('\n');
  expect(text).toContain('DTL_BLOCKING_TIME = 73191');
  expect(text).toContain('int retry_count;');
  expect(text).not.toContain('Not in the index');
  expect(JSON.stringify(result)).not.toMatch(/_cgExploreEmission|_cgAnswerFiles|_cgExploreSession/);
  expect(text.length).toBeLessThanOrEqual(25000);
}, 30000);
