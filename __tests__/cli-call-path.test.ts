import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import CodeGraph from '../src/index';

const bin = path.resolve(__dirname, '../dist/bin/codegraph.js');
let directory: string;

beforeAll(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cli-path-'));
  fs.writeFileSync(path.join(directory, 'flow.ts'), [
    'export function leaf() { return 1; }',
    'export function middle() { return leaf(); }',
    'export function entry() { return middle(); }',
  ].join('\n'));
  fs.writeFileSync(path.join(directory, 'other.ts'), 'export function entry() { return 2; }\n');
  const graph = CodeGraph.initSync(directory);
  try { await graph.indexAll(); }
  finally { graph.close(); await graph.whenIdle(); }
});

afterAll(() => fs.rmSync(directory, { recursive: true, force: true }));

function runCmd(command: string, ...args: string[]) {
  const result = spawnSync(process.execPath, ['--liftoff-only', bin, command, ...args, '-p', directory], {
    cwd: directory, encoding: 'utf8', timeout: 30_000,
    // MCP-only tool configuration must not disable a CLI command.
    env: { ...process.env, CI: '1', CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_MCP_TOOLS: 'search' },
  });
  expect(result.error).toBeUndefined();
  return result;
}

function run(...args: string[]) {
  return runCmd('call-path', ...args);
}

describe('call-path CLI (built distribution)', () => {
  it('returns a directed path and structured hops, with endpoint disambiguation', () => {
    const result = run('--from', 'entry', '--from-file', 'flow.ts', '--from-line', '3', '--to', 'leaf', '--to-file', 'flow.ts', '--to-line', '1', '--json');
    expect(result.status, result.stderr).toBe(0);
    const output = JSON.parse(result.stdout);
    expect(output.status).toBe('PATH_FOUND');
    expect(output).toMatchObject({ callCount: 2 });
    expect(output.nodes.map((node: any) => node.name)).toEqual(['entry', 'middle', 'leaf']);
    expect(output.calls).toEqual([{ file: 'flow.ts', line: 3, inferred: false }, { file: 'flow.ts', line: 2, inferred: false }]);
  });

  it('distinguishes a missing path from an unresolved endpoint', () => {
    const reverse = run('--from', 'leaf', '--to', 'entry', '--to-file', 'flow.ts', '--json');
    expect(reverse.status, reverse.stderr).toBe(0);
    expect(JSON.parse(reverse.stdout).status).toBe('PATH_NOT_FOUND_IN_INDEX');
    const ambiguous = run('--from', 'entry', '--to', 'leaf', '--json');
    expect(ambiguous.status, ambiguous.stderr).toBe(0);
    expect(JSON.parse(ambiguous.stdout)).toMatchObject({ status: 'PATH_ENDPOINT_UNRESOLVED', endpoint: 'from' });
    const ambiguousTo = run('--from', 'leaf', '--to', 'entry', '--json');
    expect(ambiguousTo.status, ambiguousTo.stderr).toBe(0);
    expect(JSON.parse(ambiguousTo.stdout)).toMatchObject({ status: 'PATH_ENDPOINT_UNRESOLVED', endpoint: 'to' });
  });

  it('prints a readable path and keeps the original direct callers JSON shape', () => {
    const text = run('--from', 'entry', '--from-file', 'flow.ts', '--to', 'leaf');
    expect(text.status, text.stderr).toBe(0);
    expect(text.stdout).toContain('从静态索引找到调用路径 · 2 次调用');
    expect(text.stdout).toContain('位置表示该函数调用下一步的位置。\n\nentry [flow.ts:3]\n  → middle [flow.ts:2]\n  → leaf');
    const direct = runCmd('callers', 'leaf', '--json');
    expect(direct.status, direct.stderr).toBe(0);
    expect(JSON.parse(direct.stdout)).toMatchObject({ symbol: 'leaf', callers: [expect.any(Object)] });
  });

  it('rejects missing endpoints, malformed line numbers, and removed callers --from; exposes no depth flag', () => {
    expect(run('--from', 'entry').status).toBe(1);
    expect(run('--to', 'leaf').status).toBe(1);
    expect(run('--from', 'entry', '--from-line', '3junk', '--to', 'leaf').status).toBe(1);
    expect(run('--from', 'entry', '--to', 'leaf', '--to-line', '0').status).toBe(1);
    expect(runCmd('callers', 'leaf', '--from', 'entry').status).toBe(1);
    const help = run('--help');
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('--from <symbol>');
    expect(help.stdout).toContain('--to <symbol>');
    expect(help.stdout).not.toContain('--max-depth');
    const callersHelp = runCmd('callers', '--help');
    expect(callersHelp.status).toBe(0);
    expect(callersHelp.stdout).not.toContain('--from');
  });
});
