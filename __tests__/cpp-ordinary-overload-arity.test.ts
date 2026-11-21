import { afterEach, beforeEach, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import CodeGraph from '../src';
import { cppParameterKey } from '../src/resolution/cpp-signature';

let root: string;
let graph: CodeGraph;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-overload-arity-'));
  graph = CodeGraph.initSync(root);
});
afterEach(async () => {
  graph.close();
  await graph.whenIdle();
  fs.rmSync(root, { recursive: true, force: true });
});

async function index(files: Record<string, string[]>) {
  for (const [file, lines] of Object.entries(files)) {
    fs.writeFileSync(path.join(root, file), lines.join('\n') + '\n');
  }
  expect((await graph.indexAll()).complete).toBe(true);
}

function targets(caller: string, callee: string) {
  const sources = graph.getNodesByName(caller);
  expect(sources).toHaveLength(1);
  return graph.getCallees(sources[0]!.id)
    .map(({ node }) => node)
    .filter(node => node.name === callee);
}

it('uses overloads and defaults from the included header without admitting another file\'s static function', async () => {
  await index({
    'api.hpp': [
      '#pragma once', '#include "umbrella.hpp"', 'int route(int first, int second = 2);',
      'int route();', 'int read_value(int n = 1);',
    ],
    'umbrella.hpp': ['#pragma once', '#include "api.hpp"'],
    'indirect.cpp': ['#include "umbrella.hpp"', 'int via_umbrella() { return route(5); }'],
    'api.cpp': [
      '#include "api.hpp"',
      'int route() { return 0; }',
      'int route(int first, int second) { return first + second; }',
      'int read_value(int n) { return n; }',
    ],
    'client.cpp': [
      '#include "api.hpp"',
      'int route_zero() { return route(); }',
      'int route_one() { return route(1); }',
      'int route_two() { return route(1, 3); }',
      'int from_header() { return read_value(); }',
    ],
    'private.cpp': ['static int read_value() { return 3; }', 'int from_private() { return read_value(); }'],
  });

  expect(targets('route_zero', 'route').map(cppParameterKey)).toEqual(['']);
  expect(targets('route_one', 'route').map(cppParameterKey)).toEqual(['int , int']);
  expect(targets('route_two', 'route').map(cppParameterKey)).toEqual(['int , int']);
  expect(targets('via_umbrella', 'route').map(cppParameterKey)).toEqual(['int , int']);
  expect(targets('from_header', 'read_value').map(cppParameterKey)).toEqual(['int']);
  expect(targets('from_private', 'read_value').map(node => node.filePath)).toEqual(['private.cpp']);
});

it('counts the fixed part of a variadic signature and respects when a default makes a call ambiguous', async () => {
  await index({ 'api.cpp': [
    'int route(int first, ...) { return first; }',
    'int route() { return 0; }',
    'int variadic_use() { return route(1, 2, 3); }',
    'int empty_use() { return route(); }',
    'int visible(int value = 2) { return value; }',
    'int before_declaration() { return visible(); }',
    'int visible() { return 0; }',
    'int ambiguous() { return visible(); }',
    'int explicit_arg() { return visible(3); }',
    'struct Owner {',
    '  int method_leaf(int n) { return n; }',
    '  int from_member() { return method_leaf(); }',
    '  int method_leaf() { return 2; }',
    '};',
  ] });

  expect(targets('variadic_use', 'route').map(cppParameterKey)).toEqual(['int , ...']);
  expect(targets('empty_use', 'route').map(cppParameterKey)).toEqual(['']);
  expect(targets('before_declaration', 'visible').map(cppParameterKey)).toEqual(['int']);
  expect(targets('ambiguous', 'visible')).toEqual([]);
  expect(targets('explicit_arg', 'visible').map(cppParameterKey)).toEqual(['int']);
  expect(targets('from_member', 'method_leaf').map(cppParameterKey)).toEqual(['']);
});

it('rechecks an unchanged call when an edited header can change its argument count', async () => {
  await index({
    'args.hpp': ['#pragma once'],
    'api.cpp': [
      'constexpr int arg_value = 3;',
      '#include "args.hpp"',
      'int route(int x, int y) { return x + y; }',
      'int route(int x) { return x; }',
      'int call_route() { return route(arg_value); }',
      'int nested_comma() { return route((1, 2)); }',
      'int comparison(int x, int y) { return route(x < y); }',
    ],
  });
  const parameterKeys = () => targets('call_route', 'route').map(cppParameterKey);
  expect(parameterKeys()).toEqual(['int']);
  expect(targets('nested_comma', 'route').map(cppParameterKey)).toEqual(['int']);
  expect(targets('comparison', 'route').map(cppParameterKey)).toEqual(['int']);

  fs.writeFileSync(path.join(root, 'args.hpp'), '#pragma once\n#define arg_value 1, 2\n');
  expect((await graph.sync({ paths: ['args.hpp'] })).complete).toBe(true);
  expect(parameterKeys()).not.toContain('int');

  fs.writeFileSync(path.join(root, 'args.hpp'), '#pragma once\n');
  expect((await graph.sync({ paths: ['args.hpp'] })).complete).toBe(true);
  expect(parameterKeys()).toEqual(['int']);
});

it('rechecks a caller when the selected overload stays unchanged but a sibling gains a default', async () => {
  const declaration = 'int route(int n);';
  await index({
    'api.hpp': [declaration],
    'api.cpp': ['#include "api.hpp"', 'int route(int n) { return n; }'],
    'client.cpp': ['#include "api.hpp"', 'int call_route() { return route(1); }'],
  });
  const keys = () => targets('call_route', 'route').map(cppParameterKey);
  expect(keys()).toEqual(['int']);

  // Argument count alone cannot distinguish int from long when the second
  // overload accepts one argument. Changing only its header must invalidate
  // the existing edge, even if the edge targets the definition in api.cpp.
  for (const hasDefault of [true, false, true]) {
    const sibling = `int route(long n, int extra${hasDefault ? ' = 7' : ''});`;
    fs.writeFileSync(path.join(root, 'api.hpp'), declaration + '\n' + sibling + '\n');
    expect((await graph.sync({ paths: ['api.hpp'] })).complete).toBe(true);
    expect(keys()).toEqual(hasDefault ? [] : ['int']);
  }
});
