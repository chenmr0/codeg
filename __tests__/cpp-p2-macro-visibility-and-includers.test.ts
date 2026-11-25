import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

const dirs: string[] = [];

function makeRepo(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cpp-p2-'));
  dirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf-8');
  }
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop()!;
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // best-effort cleanup on Windows
    }
  }
});

describe('P2-1: C/C++ macro visibility filtering (#1838)', () => {
  it('suppresses false calls to unrelated functions when a function-like macro is active, respects #undef, and blocks fuzzy matches', async () => {
    const dir = makeRepo({
      'src/macros.h': `#pragma once
#define TRACE_POINT(x) ((void)(x))
#define SWAP_VALS(a, b) do { auto _t = (a); (a) = (b); (b) = _t; } while (0)
`,
      'src/unrelated.cpp': `void TRACE_POINT(int x) {}
void swap_vals(int a, int b) {}
`,
      'src/caller.cpp': `#include "macros.h"

void active_macro_user(int a, int b) {
  TRACE_POINT(a);
  SWAP_VALS(a, b);
}

#undef TRACE_POINT
void after_undef_user(int a) {
  TRACE_POINT(a);
}
`,
    });

    const cg = await CodeGraph.init(dir);
    try {
      await cg.indexAll();
      const unrelatedTrace = cg.getNodesByName('TRACE_POINT').find((n) => n.kind === 'function')!;
      const unrelatedSwap = cg.getNodesByName('swap_vals').find((n) => n.kind === 'function')!;

      const activeCaller = cg.getNodesByName('active_macro_user')[0]!;
      const activeCalls = cg.getOutgoingEdges(activeCaller.id).filter((e) => e.kind === 'calls');
      expect(activeCalls.some((e) => e.target === unrelatedTrace.id)).toBe(false);
      expect(activeCalls.some((e) => e.target === unrelatedSwap.id)).toBe(false);

      const afterUndef = cg.getNodesByName('after_undef_user')[0]!;
      const afterCalls = cg.getOutgoingEdges(afterUndef.id).filter((e) => e.kind === 'calls');
      expect(afterCalls.some((e) => e.target === unrelatedTrace.id)).toBe(true);
    } finally {
      cg.close();
    }
  });
});

describe('P2-2: C/C++ transitive #include visibility and test/static isolation (#2684)', () => {
  it('isolates production callers from un-included test files and static functions, and prefers transitively included headers', async () => {
    const dir = makeRepo({
      'unittest/mock_only.cpp': `void test_only_helper() {}
`,
      'src/a.cpp': `static void tu_local_fn() {}
void use_a() { tu_local_fn(); }
`,
      'src/mod_alpha/util.h': `#pragma once
int compute_hash(int x);
`,
      'src/mod_alpha/util.cpp': `#include "util.h"
int compute_hash(int x) { return x + 1; }
`,
      'src/mod_beta/util.h': `#pragma once
int compute_hash(int x);
`,
      'src/mod_beta/wrapper.h': `#pragma once
#include "util.h"
`,
      'src/app/main.cpp': `#include "../mod_beta/wrapper.h"

void run_prod() {
  test_only_helper();
  tu_local_fn();
  compute_hash(7);
}
`,
    });

    const cg = await CodeGraph.init(dir);
    try {
      await cg.indexAll();
      const runProd = cg.getNodesByName('run_prod')[0]!;
      const calls = cg.getOutgoingEdges(runProd.id).filter((e) => e.kind === 'calls');

      const testOnly = cg.getNodesByName('test_only_helper')[0]!;
      const tuLocal = cg.getNodesByName('tu_local_fn')[0]!;
      const betaCompute = cg.getNodesByName('compute_hash').find((n) => n.filePath.includes('mod_beta'))!;
      const alphaCompute = cg.getNodesByName('compute_hash').find((n) => n.filePath.includes('mod_alpha'))!;

      expect(calls.some((e) => e.target === testOnly.id)).toBe(false);
      expect(calls.some((e) => e.target === tuLocal.id)).toBe(false);
      expect(calls.some((e) => e.target === betaCompute.id)).toBe(true);
      expect(calls.some((e) => e.target === alphaCompute.id)).toBe(false);
    } finally {
      cg.close();
    }
  });
});
