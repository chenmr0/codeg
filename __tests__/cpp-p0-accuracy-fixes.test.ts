import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { CodeGraph } from '../src';
import { ToolHandler } from '../src/mcp/tools';

describe('C++ P0 accuracy fixes (decl-def noise, forward decls, implicit-this, template decl-def, TEST_F)', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpp-p0-accuracy-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('excludes cpp-decl-def from Dynamic-dispatch links and Relationships while keeping cpp-override', async () => {
    fs.writeFileSync(
      path.join(dir, 'handler.h'),
      `#pragma once
class BaseHandler {
public:
  virtual int switch_to_leader();
};
class MViewService : public BaseHandler {
public:
  MViewService();
  int switch_to_leader() override;
};
`,
    );
    fs.writeFileSync(
      path.join(dir, 'handler.cpp'),
      `#include "handler.h"
int BaseHandler::switch_to_leader() { return 0; }
MViewService::MViewService() {}
int MViewService::switch_to_leader() { return 1; }
`,
    );

    const cg = await CodeGraph.init(dir, { silent: true });
    await cg.indexAll();
    const tools = new ToolHandler(cg);
    try {
      const res = await tools.execute('explore', { query: 'MViewService switch_to_leader' });
      const text = res.content.map((c) => c.text).join('\n');
      expect(text).not.toContain('cpp decl def');
      expect(text).not.toContain('**defines:**');
      expect(text).toContain('cpp override');
      expect(text).toContain('BaseHandler.switch_to_leader → MViewService.switch_to_leader');
    } finally {
      await cg.whenIdle();
      cg.close();
      await cg.whenIdle();
    }
  });

  it('links extends to concrete class definition instead of closer forward declaration and hides forward-decl headers in explore', async () => {
    fs.mkdirSync(path.join(dir, 'src/emu'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'src/devices/sound'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'src/devices/bus'), { recursive: true });

    fs.writeFileSync(
      path.join(dir, 'src/emu/device.h'),
      `#pragma once
class device_t {
public:
  void start();
  virtual void device_start();
};
`,
    );
    // Closer directory forward declaration — must NOT steal `extends` edges or explore slots.
    fs.writeFileSync(
      path.join(dir, 'src/devices/sound/fwd_only.h'),
      `#pragma once
class device_t;
void sound_helper(int x);
`,
    );
    fs.writeFileSync(
      path.join(dir, 'src/devices/bus/bus_dev.h'),
      `#pragma once
#include "../../emu/device.h"
class bus_card_device : public device_t {
public:
  void device_start() override;
};
`,
    );
    fs.writeFileSync(
      path.join(dir, 'src/devices/bus/bus_dev.cpp'),
      `#include "bus_dev.h"
void bus_card_device::device_start() {}
`,
    );

    const cg = await CodeGraph.init(dir, { silent: true });
    try {
      await cg.indexAll();
      const db = cg.getExploreQueryConnection();
      const extTargets = db
        .prepare(
          `SELECT t.file_path, t.is_declaration FROM edges e
           JOIN nodes s ON s.id = e.source
           JOIN nodes t ON t.id = e.target
           WHERE e.kind = 'extends' AND s.name = 'bus_card_device'`,
        )
        .all() as Array<{ file_path: string; is_declaration: number }>;

      expect(extTargets).toHaveLength(1);
      expect(extTargets[0]!.file_path).toBe('src/emu/device.h');
      expect(extTargets[0]!.is_declaration).toBe(0);

      const tools = new ToolHandler(cg);
      const res = await tools.execute('explore', { query: 'device_t bus_card_device device_start' });
      const text = res.content.map((c) => c.text).join('\n');
      expect(text).toContain('src/emu/device.h');
      expect(text).not.toContain('src/devices/sound/fwd_only.h');
    } finally {
      await cg.whenIdle();
      cg.close();
      await cg.whenIdle();
    }
  });

  it('resolves bare implicit-this member calls inside out-of-line C++ methods to own class instead of unrelated free function', async () => {
    fs.mkdirSync(path.join(dir, 'src/emu'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'src/devices/rs232'), { recursive: true });

    fs.writeFileSync(
      path.join(dir, 'src/emu/device.h'),
      `#pragma once
class device_t {
public:
  void start();
  virtual void device_start();
};
`,
    );
    fs.writeFileSync(
      path.join(dir, 'src/emu/device.cpp'),
      `#include "device.h"
void device_t::start() {
  device_start();
}
`,
    );
    // Unrelated free function with the same name that previously stole the bare call.
    fs.writeFileSync(
      path.join(dir, 'src/devices/rs232/teletex.cpp'),
      `void device_start() {
}
`,
    );

    const cg = await CodeGraph.init(dir, { silent: true });
    try {
      await cg.indexAll();
      const db = cg.getExploreQueryConnection();
      const targets = db
        .prepare(
          `SELECT t.qualified_name, t.file_path FROM edges e
           JOIN nodes s ON s.id = e.source
           JOIN nodes t ON t.id = e.target
           WHERE e.kind = 'calls' AND s.qualified_name = 'device_t::start' AND t.name = 'device_start'`,
        )
        .all() as Array<{ qualified_name: string; file_path: string }>;

      expect(targets).toHaveLength(1);
      expect(targets[0]!.qualified_name).toBe('device_t::device_start');
      expect(targets[0]!.file_path).toBe('src/emu/device.h');
    } finally {
      await cg.whenIdle();
      cg.close();
      await cg.whenIdle();
    }
  });

  it('pairs same-header template out-of-line definitions via cpp-decl-def and aggregates declaration callers in Blast radius', async () => {
    fs.writeFileSync(
      path.join(dir, 'my_array.h'),
      `#pragma once
namespace common {
template <typename T, int N = 4>
class MySEArray {
public:
  int push_back(const T &obj);
};

template <typename T, int N>
int MySEArray<T, N>::push_back(const T &obj) {
  return N;
}
}
`,
    );
    fs.writeFileSync(
      path.join(dir, 'user_a.cpp'),
      `#include "my_array.h"
int use_a() {
  common::MySEArray<int, 8> arr;
  return arr.push_back(1);
}
`,
    );
    fs.writeFileSync(
      path.join(dir, 'user_b.cpp'),
      `#include "my_array.h"
int use_b() {
  common::MySEArray<int, 8> arr;
  return arr.push_back(2);
}
`,
    );

    const cg = await CodeGraph.init(dir, { silent: true });
    try {
      await cg.indexAll();
      const db = cg.getExploreQueryConnection();
      const defines = db
        .prepare(
          `SELECT s.start_line sline, t.start_line tline, json_extract(e.metadata, '$.synthesizedBy') synth
           FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
           WHERE e.kind = 'defines' AND s.name = 'push_back'`,
        )
        .all() as Array<{ sline: number; tline: number; synth: string }>;

      expect(defines).toHaveLength(1);
      expect(defines[0]!.synth).toBe('cpp-decl-def');
      expect(defines[0]!.sline).toBeGreaterThan(defines[0]!.tline);

      const tools = new ToolHandler(cg);
      const res = await tools.execute('explore', { query: 'MySEArray push_back' });
      const text = res.content.map((c) => c.text).join('\n');
      expect(text).toContain('**Blast radius');
      expect(text).toMatch(/`push_back` \(my_array\.h:\d+\) — 2 callers/);
    } finally {
      await cg.whenIdle();
      cg.close();
      await cg.whenIdle();
    }
  });

  it('extracts GoogleTest TEST_F / TEST_P cases as distinct function callers even when macros are defined', async () => {
    // Mirror GoogleTest's multi-macro chain (`GTEST_TEST_`), which is in macroNames
    // without expanding directly to a single function signature.
    fs.writeFileSync(
      path.join(dir, 'gtest_stub.h'),
      `#pragma once
#define TEST_F(fixture, name) GTEST_TEST_(fixture, name, fixture, ::testing::internal::GetTypeId<fixture>())
#define TEST_P(fixture, name) GTEST_TEST_P_(fixture, name)
`,
    );
    fs.writeFileSync(
      path.join(dir, 'merger.h'),
      `#pragma once
namespace storage {
class PartitionMerger {
public:
  int merge_partition(int x);
};
}
`,
    );
    fs.writeFileSync(
      path.join(dir, 'merger.cpp'),
      `#include "merger.h"
namespace storage {
int PartitionMerger::merge_partition(int x) { return x + 1; }
}
`,
    );
    fs.writeFileSync(
      path.join(dir, 'test_merger.cpp'),
      `#include "gtest_stub.h"
#include "merger.h"
namespace storage {
TEST_F(MergerTest, case_one) {
  PartitionMerger m;
  m.merge_partition(1);
}
TEST_F(MergerTest, case_two) {
  PartitionMerger m;
  m.merge_partition(2);
}
TEST_P(MergerParamTest, case_three) {
  PartitionMerger m;
  m.merge_partition(3);
}
}
`,
    );

    const cg = await CodeGraph.init(dir, { silent: true });
    try {
      await cg.indexAll();
      const db = cg.getExploreQueryConnection();
      const testFns = db
        .prepare(`SELECT name, start_line FROM nodes WHERE file_path = 'test_merger.cpp' AND kind = 'function' ORDER BY start_line`)
        .all() as Array<{ name: string; start_line: number }>;

      expect(testFns.map((r) => r.name)).toEqual(['TEST_F', 'TEST_F', 'TEST_P']);

      const callers = db
        .prepare(
          `SELECT DISTINCT s.id, s.kind, s.name FROM edges e
           JOIN nodes s ON s.id = e.source
           JOIN nodes t ON t.id = e.target
           WHERE e.kind = 'calls' AND t.name = 'merge_partition' AND s.file_path = 'test_merger.cpp'`,
        )
        .all() as Array<{ id: string; kind: string; name: string }>;

      expect(callers).toHaveLength(3);
      expect(callers.every((c) => c.kind === 'function')).toBe(true);
    } finally {
      await cg.whenIdle();
      cg.close();
      await cg.whenIdle();
    }
  });
});
