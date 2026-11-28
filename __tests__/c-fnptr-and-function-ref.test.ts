import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { ToolHandler } from '../src/mcp/tools';

const dirs: string[] = [];

function makeRepo(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cpp-fnptr-'));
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

describe('C/C++ fn-pointer dispatch synthesis and function-ref capture (P0)', () => {
  it('synthesizes struct fn-pointer table dispatch and surfaces it in explore Flow', async () => {
    const dir = makeRepo({
      'src/cmd.h': `typedef int (*cmd_fn)(int argc);
struct cmd {
  const char *name;
  cmd_fn fn;
};
int cmd_add(int argc);
int run_builtin(struct cmd *p, int argc);
`,
      'src/cmd.c': `#include "cmd.h"

int cmd_add(int argc) {
  return argc + 1;
}

static struct cmd cmds[] = {
  { "add", cmd_add },
};

int run_builtin(struct cmd *p, int argc) {
  return p->fn(argc);
}
`,
    });

    const cg = await CodeGraph.init(dir);
    try {
      await cg.indexAll();
      const dispatcher = cg.getNodesByName('run_builtin').find((n) => n.filePath.endsWith('cmd.c'))!;
      const handler = cg.getNodesByName('cmd_add').find((n) => n.filePath.endsWith('cmd.c'))!;
      const synthEdges = cg
        .getOutgoingEdges(dispatcher.id)
        .filter((e) => e.target === handler.id && e.metadata?.synthesizedBy === 'fn-pointer-dispatch');
      expect(synthEdges.length).toBeGreaterThanOrEqual(1);

      const tools = new ToolHandler(cg);
      const res = await tools.execute('explore', { query: 'run_builtin cmd_add' });
      const text = res.content[0]?.text ?? '';
      expect(text).toContain('run_builtin');
      expect(text).toContain('cmd_add');
      expect(text).toContain('fn-pointer');
    } finally {
      cg.close();
    }
  });

  it('handles macro-built tables, field-to-field propagation, and bare fn-pointer arrays', async () => {
    const dir = makeRepo({
      'src/dispatch.c': `typedef void (*op_fn)(int x);
struct reg_entry {
  const char *name;
  op_fn fn;
};
struct hook {
  op_fn func;
};

void handle_set(int x) {}
void op_nop(int x) {}

#define MAKE_ENTRY(n, f) { n, f }
static struct reg_entry table[] = {
  MAKE_ENTRY("set", handle_set),
};

static op_fn opcodes[2] = { op_nop };

void wire_hook(struct hook *h, struct reg_entry *found) {
  h->func = found->fn;
}

void fire_hook(struct hook *h, int x) {
  h->func(x);
}

void exec_op(int op, int x) {
  opcodes[op](x);
}
`,
    });

    const cg = await CodeGraph.init(dir);
    try {
      await cg.indexAll();
      const fireHook = cg.getNodesByName('fire_hook')[0]!;
      const handleSet = cg.getNodesByName('handle_set')[0]!;
      const execOp = cg.getNodesByName('exec_op')[0]!;
      const opNop = cg.getNodesByName('op_nop')[0]!;

      expect(
        cg.getOutgoingEdges(fireHook.id).some(
          (e) => e.target === handleSet.id && e.metadata?.synthesizedBy === 'fn-pointer-dispatch',
        ),
      ).toBe(true);
      expect(
        cg.getOutgoingEdges(execOp.id).some(
          (e) => e.target === opNop.id && e.metadata?.synthesizedBy === 'fn-pointer-dispatch',
        ),
      ).toBe(true);
    } finally {
      cg.close();
    }
  });

  it('captures C callback registrations and C++ &fn / &Cls::method function-refs without bare-arg noise', async () => {
    const dir = makeRepo({
      'src/callbacks.c': `typedef void (*cb_t)(void);
void register_cb(cb_t cb) {}
void on_event(void) {}
void setup_c(void) {
  register_cb(on_event);
}
`,
      'src/widget.cpp': `class Widget {
 public:
  void on_click() {}
};

void free_handler() {}
void begin() {}

template <typename F>
void connect(F f) {}

void setup_cpp(int begin) {
  connect(&Widget::on_click);
  connect(&free_handler);
  connect(begin);
}
`,
    });

    const cg = await CodeGraph.init(dir);
    try {
      await cg.indexAll();
      const setupC = cg.getNodesByName('setup_c')[0]!;
      const onEvent = cg.getNodesByName('on_event')[0]!;
      expect(
        cg.getOutgoingEdges(setupC.id).some(
          (e) => e.kind === 'references' && e.target === onEvent.id && e.metadata?.fnRef === true,
        ),
      ).toBe(true);

      const setupCpp = cg.getNodesByName('setup_cpp')[0]!;
      const onClick = cg.getNodesByName('on_click')[0]!;
      const freeHandler = cg.getNodesByName('free_handler')[0]!;
      const beginFn = cg.getNodesByName('begin')[0]!;
      const cppFnRefs = cg.getOutgoingEdges(setupCpp.id).filter((e) => e.metadata?.fnRef === true);

      expect(cppFnRefs.some((e) => e.target === onClick.id)).toBe(true);
      expect(cppFnRefs.some((e) => e.target === freeHandler.id)).toBe(true);
      expect(cppFnRefs.some((e) => e.target === beginFn.id)).toBe(false);
    } finally {
      cg.close();
    }
  });

  it('preserves fn-pointer edges on untouched files and updates function-refs during incremental sync', async () => {
    const dir = makeRepo({
      'src/cmd.c': `typedef int (*cmd_fn)(int x);
struct cmd { cmd_fn fn; };
int handler_a(int x) { return x; }
static struct cmd cmds[] = { { handler_a } };
int dispatch_cmd(struct cmd *p, int x) { return p->fn(x); }
`,
      'src/cb.c': `typedef void (*cb_t)(void);
void reg(cb_t cb) {}
void cb_v1(void) {}
void cb_v2(void) {}
void setup_sync(void) { reg(cb_v1); }
`,
    });

    const cg = await CodeGraph.init(dir);
    try {
      await cg.indexAll();
      // Edit cb.c to switch callback from cb_v1 -> cb_v2 while leaving cmd.c untouched.
      fs.writeFileSync(
        path.join(dir, 'src/cb.c'),
        `typedef void (*cb_t)(void);
void reg(cb_t cb) {}
void cb_v1(void) {}
void cb_v2(void) {}
void setup_sync(void) { reg(cb_v2); }
`,
        'utf-8',
      );
      await cg.sync();

      const setup = cg.getNodesByName('setup_sync')[0]!;
      const cbV1 = cg.getNodesByName('cb_v1')[0]!;
      const cbV2 = cg.getNodesByName('cb_v2')[0]!;
      const fnRefs = cg.getOutgoingEdges(setup.id).filter((e) => e.metadata?.fnRef === true);
      expect(fnRefs.some((e) => e.target === cbV2.id)).toBe(true);
      expect(fnRefs.some((e) => e.target === cbV1.id)).toBe(false);

      const disp = cg.getNodesByName('dispatch_cmd')[0]!;
      const handlerA = cg.getNodesByName('handler_a')[0]!;
      expect(
        cg.getOutgoingEdges(disp.id).some(
          (e) => e.target === handlerA.id && e.metadata?.synthesizedBy === 'fn-pointer-dispatch',
        ),
      ).toBe(true);
    } finally {
      cg.close();
    }
  });

  it('handles #ifdef-guarded included registrations, chained struct dispatch, and NULL placeholders', async () => {
    const dir = makeRepo({
      'src/ops.h': `typedef int (*step_fn)(int v);
struct vtable {
  step_fn init;
  step_fn run;
};
struct holder {
  struct vtable *ops;
};
int fast_run(int v);
#ifdef ENABLE_FAST_TABLE
static struct vtable fast_vt = { .init = NULL, .run = fast_run };
#endif
`,
      'src/driver.c': `#define ENABLE_FAST_TABLE 1
#include "ops.h"

int fast_run(int v) {
  return v * 2;
}

int drive(const struct holder *h, int v) {
  return h->ops->run(v);
}
`,
    });

    const cg = await CodeGraph.init(dir);
    try {
      await cg.indexAll();
      const drive = cg.getNodesByName('drive').find((n) => n.filePath.endsWith('driver.c'))!;
      const fastRun = cg.getNodesByName('fast_run').find((n) => n.filePath.endsWith('driver.c'))!;
      const edges = cg
        .getOutgoingEdges(drive.id)
        .filter((e) => e.target === fastRun.id && e.metadata?.synthesizedBy === 'fn-pointer-dispatch');
      expect(edges.length).toBeGreaterThanOrEqual(1);
    } finally {
      cg.close();
    }
  });

  it('still synthesizes fn-pointer dispatch inside multi-MiB C sources (> 2 MiB, e.g. ocl_CTRA.c)', async () => {
    const padding = '/* ' + 'x'.repeat(2_300_000) + ' */\n';
    const dir = makeRepo({
      'src/ocl_CTRA.c': `${padding}typedef int (*ctra_fn)(int v);
struct ctra_ops {
  ctra_fn handle;
};
int ctra_impl(int v) { return v + 7; }
static struct ctra_ops g_ctra = { .handle = ctra_impl };
int ctra_entry(struct ctra_ops *ops, int v) { return ops->handle(v); }
`,
    });

    const cg = await CodeGraph.init(dir);
    try {
      await cg.indexAll();
      const entry = cg.getNodesByName('ctra_entry')[0]!;
      const impl = cg.getNodesByName('ctra_impl')[0]!;
      expect(
        cg.getOutgoingEdges(entry.id).some(
          (e) => e.target === impl.id && e.metadata?.synthesizedBy === 'fn-pointer-dispatch',
        ),
      ).toBe(true);
    } finally {
      cg.close();
    }
  });
});
