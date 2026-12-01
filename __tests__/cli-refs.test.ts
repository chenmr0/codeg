import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import CodeGraph from '../src/index';

const bin = path.resolve(__dirname, '../dist/bin/codegraph.js');
let directory: string;

beforeAll(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cli-refs-'));
  fs.mkdirSync(path.join(directory, 'pkgA'), { recursive: true });
  fs.mkdirSync(path.join(directory, 'pkgB'), { recursive: true });
  fs.writeFileSync(path.join(directory, 'defs.ts'), [
    'export function sharedHelper() { return 42; }',
    'export function dupTarget() { return 1; }',
  ].join('\n') + '\n');
  fs.writeFileSync(path.join(directory, 'other.ts'), [
    'export function dupTarget() { return 2; }',
  ].join('\n') + '\n');
  fs.writeFileSync(path.join(directory, 'pkgA', 'a.ts'), [
    'import { sharedHelper, dupTarget } from "../defs";',
    'export function runA1() { return sharedHelper(); }',
    'export function runA2() { return dupTarget(); }',
  ].join('\n') + '\n');
  fs.writeFileSync(path.join(directory, 'pkgB', 'b.ts'), [
    'import { sharedHelper } from "../defs";',
    'export function runB1() { return sharedHelper(); }',
    'export function runB2() { return sharedHelper(); }',
  ].join('\n') + '\n');
  const graph = CodeGraph.initSync(directory);
  try { await graph.indexAll(); }
  finally { graph.close(); await graph.whenIdle(); }
});

afterAll(() => fs.rmSync(directory, { recursive: true, force: true }));

function run(...args: string[]) {
  const result = spawnSync(process.execPath, ['--liftoff-only', bin, 'refs', ...args, '-p', directory], {
    cwd: directory, encoding: 'utf8', timeout: 30_000,
    // MCP-only tool configuration must not disable a CLI command.
    env: { ...process.env, CI: '1', CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_MCP_TOOLS: 'search' },
  });
  expect(result.error).toBeUndefined();
  return result;
}

describe('refs CLI (built distribution)', () => {
  it('returns readable text and structured JSON reference sites with pagination', () => {
    const text = run('sharedHelper');
    expect(text.status, text.stderr).toBe(0);
    expect(text.stdout).toContain('## References to');
    expect(text.stdout).toContain('pkgA/a.ts');
    expect(text.stdout).toContain('pkgB/b.ts');

    const page1 = run('sharedHelper', '--limit', '1', '--offset', '0', '--json');
    expect(page1.status, page1.stderr).toBe(0);
    const json1 = JSON.parse(page1.stdout);
    expect(json1.status).toBe('OK');
    expect(json1.sites).toHaveLength(1);
    expect(json1.nextOffset).toBe(1);

    const page2 = run('sharedHelper', '--limit', '1', '--offset', String(json1.nextOffset), '--json');
    expect(page2.status, page2.stderr).toBe(0);
    const json2 = JSON.parse(page2.stdout);
    expect(json2.status).toBe('OK');
    expect(json2.sites).toHaveLength(1);
    expect(json2.sites[0]).not.toEqual(json1.sites[0]);
  });

  it('supports --filter-path scoping and --file/--line disambiguation', () => {
    const filtered = run('sharedHelper', '--filter-path', 'pkgA', '--json');
    expect(filtered.status, filtered.stderr).toBe(0);
    const filteredJson = JSON.parse(filtered.stdout);
    expect(filteredJson.status).toBe('OK');
    expect(filteredJson.filterPath).toBe('pkgA');
    expect(filteredJson.sites.length).toBeGreaterThan(0);
    expect(filteredJson.sites.every((s: any) => s.file.startsWith('pkgA/'))).toBe(true);

    const ambiguous = run('dupTarget', '--json');
    expect(ambiguous.status, ambiguous.stderr).toBe(0);
    expect(JSON.parse(ambiguous.stdout)).toMatchObject({ status: 'TARGET_UNRESOLVED', symbol: 'dupTarget' });

    const disambiguated = run('dupTarget', '--file', 'defs.ts', '--line', '2', '--json');
    expect(disambiguated.status, disambiguated.stderr).toBe(0);
    const disJson = JSON.parse(disambiguated.stdout);
    expect(disJson.status).toBe('OK');
    expect(disJson.target).toMatchObject({ file: 'defs.ts', line: 2 });
    expect(disJson.sites.some((s: any) => s.file === 'pkgA/a.ts')).toBe(true);
  });

  it('validates integer/path flags and advertises CLI options in --help', () => {
    expect(run('sharedHelper', '--line', '0').status).toBe(1);
    expect(run('sharedHelper', '--line', '2bad').status).toBe(1);
    expect(run('sharedHelper', '--offset', '-1').status).toBe(1);
    expect(run('sharedHelper', '--limit', '0').status).toBe(1);
    expect(run('sharedHelper', '--limit', '101').status).toBe(1);
    expect(run('sharedHelper', '--filter-path', '../outside').status).toBe(1);

    const help = spawnSync(process.execPath, ['--liftoff-only', bin, 'refs', '--help'], {
      cwd: directory, encoding: 'utf8', timeout: 15_000,
    });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('--filter-path <path>');
    expect(help.stdout).toContain('--offset <number>');
    expect(help.stdout).toContain('--limit <number>');
    expect(help.stdout).toContain('--signature <signature>');
  });
});
