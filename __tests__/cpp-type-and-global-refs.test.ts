import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import CodeGraph from '../src/index';
import {
  getCppBodyValueRefMode,
  getPruningScopeKey,
  isCppTypeRefsEnabled,
} from '../src/extraction/symbol-scope';

describe('Option B: C/C++ AST type references and mutable global variable references', () => {
  const dirs: string[] = [];
  const graphs: CodeGraph[] = [];

  const makeDir = (prefix: string): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  };

  afterEach(async () => {
    for (const cg of graphs.splice(0)) {
      await cg.whenIdle();
      cg.close();
      await cg.whenIdle();
    }
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('defaults CODEGRAPH_CPP_BODY_VALUE_REFS to globals and CODEGRAPH_CPP_TYPE_REFS to enabled', () => {
    expect(getCppBodyValueRefMode()).toBe('globals');
    expect(isCppTypeRefsEnabled()).toBe(true);
    expect(getPruningScopeKey()).toContain('bvr=globals');
    expect(getPruningScopeKey()).toContain(';tr=1');

    vi.stubEnv('CODEGRAPH_CPP_BODY_VALUE_REFS', 'off');
    vi.stubEnv('CODEGRAPH_CPP_TYPE_REFS', '0');
    expect(getCppBodyValueRefMode()).toBe('off');
    expect(isCppTypeRefsEnabled()).toBe(false);
    expect(getPruningScopeKey()).toContain('bvr=off');
    expect(getPruningScopeKey()).toContain(';tr=0');

    vi.stubEnv('CODEGRAPH_CPP_BODY_VALUE_REFS', 'all');
    expect(getCppBodyValueRefMode()).toBe('all');
  });

  it('extracts and resolves lowercase C struct/typedef type refs (member, alias, decl, cast, sizeof) with zero noise', async () => {
    const dir = makeDir('cg-optb-c-');
    fs.writeFileSync(
      path.join(dir, 'types.h'),
      `
#define MAGIC_FLAG 0x10
enum status_e { ST_OK = 0, ST_ERR = 1 };

struct inner_tag {
  int count;
};

typedef struct inner_tag inner_alias_t;

typedef struct smf_sess_s {
  inner_alias_t *inner;
  struct inner_tag *raw_inner;
  struct smf_sess_s *next;
  uint32_t id;
} smf_sess_t;

typedef struct OpenAPI_binary_s {
  char *data;
  size_t len;
} OpenAPI_binary_t;
`
    );
    fs.writeFileSync(
      path.join(dir, 'sess.c'),
      `
#include <stdlib.h>
#include "types.h"

static smf_sess_t active_ctx;
int g_total_sessions = 0;
const int g_max_sessions = 1024;
static const int file_limit = 512;

void *make_sess(void *raw) {
  smf_sess_t *sess = (smf_sess_t *)raw;
  void *buf = malloc(sizeof(OpenAPI_binary_t));
  g_total_sessions++;
  active_ctx.id = g_max_sessions + file_limit + MAGIC_FLAG + ST_OK;
  if (sess && buf) return sess;
  return buf;
}
`
    );

    const cg = await CodeGraph.init(dir, { silent: true });
    graphs.push(cg);
    await cg.indexAll();
    const db = cg.getExploreQueryConnection();

    // Persisted edge kind must stay `references` (zero raw `type_of` edges -> Schema v12 / c-typedef compat)
    const rawTypeOf = db
      .prepare("SELECT COUNT(*) AS cnt FROM edges WHERE kind = 'type_of'")
      .get() as { cnt: number };
    expect(rawTypeOf.cnt).toBe(0);

    const refRows = db
      .prepare(
        `SELECT s.name AS src, s.kind AS sk, t.name AS tgt, t.kind AS tk, e.metadata AS meta
         FROM edges e
         JOIN nodes s ON s.id = e.source
         JOIN nodes t ON t.id = e.target
         WHERE e.kind = 'references'`
      )
      .all() as Array<{ src: string; sk: string; tgt: string; tk: string; meta: string }>;

    // 1. Typedef alias target (`inner_alias_t` -> `inner_tag`)
    expect(refRows.some((r) => r.src === 'inner_alias_t' && r.tgt === 'inner_tag' && r.tk === 'struct')).toBe(true);
    // 2. Struct member field types (`smf_sess_t` -> `inner_alias_t` and `inner_tag`), NO self-loop
    expect(refRows.some((r) => r.src === 'smf_sess_t' && r.tgt === 'inner_alias_t')).toBe(true);
    expect(refRows.some((r) => r.src === 'smf_sess_t' && r.tgt === 'inner_tag')).toBe(true);
    expect(refRows.some((r) => r.src === 'smf_sess_t' && r.tgt === 'smf_sess_t')).toBe(false);
    // 3. Lowercase C function-body declaration + cast (`make_sess` -> `smf_sess_t`), deduplicated to 1 edge
    const sessRefs = refRows.filter((r) => r.src === 'make_sess' && r.tgt === 'smf_sess_t');
    expect(sessRefs).toHaveLength(1);
    expect(JSON.parse(sessRefs[0]!.meta).refKind).toBe('type_of');
    // 4. Bare `sizeof(OpenAPI_binary_t)` in function body (`make_sess` -> `OpenAPI_binary_t`)
    expect(refRows.some((r) => r.src === 'make_sess' && r.tgt === 'OpenAPI_binary_t')).toBe(true);
    // 5. Mutable globals (`g_total_sessions` and file-scope `active_ctx` accessed via `active_ctx.id`)
    expect(refRows.some((r) => r.src === 'make_sess' && r.tgt === 'g_total_sessions' && r.tk === 'variable')).toBe(true);
    expect(refRows.some((r) => r.src === 'make_sess' && r.tgt === 'active_ctx' && r.tk === 'variable')).toBe(true);
    // 6. Zero low-value noise edges (`macro`, `enum_member`, `constant`, `field`)
    expect(refRows.filter((r) => ['macro', 'enum_member', 'constant', 'field'].includes(r.tk))).toEqual([]);
  });

  it('extracts C++ member/using/cast/destructor/template-arg type refs without template-param or noise bloat', async () => {
    const dir = makeDir('cg-optb-cpp-');
    fs.writeFileSync(
      path.join(dir, 'model.hpp'),
      `
#include <vector>
namespace demo {
class Payload {
public:
  virtual ~Payload() {}
};
class Handler {
public:
  void run(void *raw);
private:
  std::vector<Payload> items_;
};
using PayloadList = std::vector<Payload>;

template <typename ElementType>
class Box {
public:
  ElementType *ptr_;
  Payload *meta_;
  void reset() {
    ElementType *tmp = ptr_;
    (void)tmp;
  }
};
}
`
    );
    fs.writeFileSync(
      path.join(dir, 'model.cpp'),
      `
#include "model.hpp"
namespace demo {
int g_invocations = 0;
void Handler::run(void *raw) {
  auto *p = reinterpret_cast<Payload *>(raw);
  if (p) {
    p->~Payload();
  }
  g_invocations++;
}
}
`
    );

    const cg = await CodeGraph.init(dir, { silent: true });
    graphs.push(cg);
    await cg.indexAll();
    const db = cg.getExploreQueryConnection();

    const refRows = db
      .prepare(
        `SELECT s.name AS src, s.kind AS sk, t.name AS tgt, t.kind AS tk
         FROM edges e
         JOIN nodes s ON s.id = e.source
         JOIN nodes t ON t.id = e.target
         WHERE e.kind = 'references'`
      )
      .all() as Array<{ src: string; sk: string; tgt: string; tk: string }>;

    // Member template arg (`Handler` -> `Payload`), `using` alias (`PayloadList` -> `Payload`),
    // template class concrete member (`Box` -> `Payload`), cast/destructor (`run` -> `Payload`),
    // and global variable (`run` -> `g_invocations`) all resolve!
    expect(refRows.some((r) => r.src === 'Handler' && r.tgt === 'Payload' && r.tk === 'class')).toBe(true);
    expect(refRows.some((r) => r.src === 'PayloadList' && r.tgt === 'Payload' && r.tk === 'class')).toBe(true);
    expect(refRows.some((r) => r.src === 'Box' && r.tgt === 'Payload' && r.tk === 'class')).toBe(true);
    expect(refRows.some((r) => r.src === 'run' && r.tgt === 'Payload' && r.tk === 'class')).toBe(true);
    expect(refRows.some((r) => r.src === 'run' && r.tgt === 'g_invocations' && r.tk === 'variable')).toBe(true);

    // Template parameter `ElementType` never leaks into unresolved_refs
    const leakedTplParam = db
      .prepare(`SELECT reference_name FROM unresolved_refs WHERE reference_name = 'ElementType'`)
      .all();
    expect(leakedTplParam).toEqual([]);
  });

  it('respects CODEGRAPH_CPP_TYPE_REFS=0 opt-out', async () => {
    vi.stubEnv('CODEGRAPH_CPP_TYPE_REFS', '0');
    const dir = makeDir('cg-optb-off-');
    fs.writeFileSync(
      path.join(dir, 'a.c'),
      `
typedef struct item_s { int v; } item_t;
struct box { item_t *p; };
void use_item(void *raw) { item_t *x = (item_t *)raw; (void)x; }
`
    );
    const cg = await CodeGraph.init(dir, { silent: true });
    graphs.push(cg);
    await cg.indexAll();
    const db = cg.getExploreQueryConnection();
    const typeRefs = db
      .prepare(`SELECT COUNT(*) AS cnt FROM edges WHERE kind = 'references'`)
      .get() as { cnt: number };
    expect(typeRefs.cnt).toBe(0);
  });
});
