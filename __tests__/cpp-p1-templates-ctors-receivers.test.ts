import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { detectLanguage, findCppDeclarationSyntax } from '../src/extraction/grammars';

const dirs: string[] = [];

function makeRepo(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cpp-p1-'));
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

describe('P1-1: Declaration-only C++ header detection', () => {
  it('detects declaration-only C++ headers without misclassifying C or Objective-C headers', () => {
    expect(detectLanguage('api.h', 'extern CComPtr<IDiaDataSource> g_ptr;\n')).toBe('cpp');
    expect(detectLanguage('api.h', 'bool get_path(qstring& out);\n')).toBe('cpp');
    expect(detectLanguage('api.h', 'int parse_depth(int depth = 0);\n')).toBe('cpp');
    expect(detectLanguage('api.h', 'void inspect(const qstring &name);\n')).toBe('cpp');

    expect(detectLanguage('pure.h', '#define MIN(a, b) ((a) < (b) ? (a) : (b))\nint add(int a, int b);\nint mask(int x);\n')).toBe('c');
    expect(findCppDeclarationSyntax('int f(int a, int b) { return a & b; }\n')).toBeNull();
    expect(detectLanguage('objc.h', '#import <Foundation/Foundation.h>\nNSArray<NSString *> *items(void);\n')).toBe('c');
  });
});

describe('P1-1: C++ explicit template specializations and qualifier guards', () => {
  it('names explicit specializations after their template and matches call-site template arguments', async () => {
    const dir = makeRepo({
      'src/wire.h': `class WireFormatLite {
 public:
  enum FieldType { TYPE_INT32 = 1, TYPE_INT64 = 2 };
  template <typename T, FieldType F>
  static bool ReadPrimitive(T* out) { return false; }
};

template <>
inline bool WireFormatLite::ReadPrimitive<int32_t, WireFormatLite::TYPE_INT32>(int32_t* out) {
  return true;
}

template <>
inline bool WireFormatLite::ReadPrimitive<int64_t, WireFormatLite::TYPE_INT64>(int64_t* out) {
  return true;
}

template <typename T>
T Deserialize() { return T(); }

template <>
int Deserialize<int>() { return 42; }

void use_templates(int32_t* a, int64_t* b) {
  WireFormatLite::ReadPrimitive<int32_t, WireFormatLite::TYPE_INT32>(a);
  WireFormatLite::ReadPrimitive<int64_t, WireFormatLite::TYPE_INT64>(b);
  Deserialize<int>();
  Deserialize<double>();
}
`,
    });

    const cg = await CodeGraph.init(dir);
    try {
      await cg.indexAll();
      const reads = cg.getNodesByName('ReadPrimitive');
      // Primary + 2 explicit specializations — all named `ReadPrimitive`, NOT `TYPE_INT32>`.
      expect(reads.length).toBeGreaterThanOrEqual(3);
      expect(cg.getNodesByName('TYPE_INT32>').length).toBe(0);

      const useFn = cg.getNodesByName('use_templates')[0]!;
      const calls = cg.getOutgoingEdges(useFn.id).filter((e) => e.kind === 'calls');
      const targetLines = calls.map((e) => {
        const n = cg.getNode(e.target);
        return `${n?.name}@${n?.startLine}`;
      });
      const spec32 = reads.find((n) => n.startLine >= 8 && n.startLine <= 11)!;
      const spec64 = reads.find((n) => n.startLine >= 13 && n.startLine <= 16)!;
      expect(calls.some((e) => e.target === spec32.id)).toBe(true);
      expect(calls.some((e) => e.target === spec64.id)).toBe(true);

      const desers = cg.getNodesByName('Deserialize');
      const deserPrimary = desers.find((n) => n.startLine >= 18 && n.startLine <= 20)!;
      const deserInt = desers.find((n) => n.startLine >= 21 && n.startLine <= 23)!;
      expect(calls.some((e) => e.target === deserInt.id)).toBe(true);
      expect(calls.some((e) => e.target === deserPrimary.id)).toBe(true);
      expect(targetLines.length).toBeGreaterThanOrEqual(4);
    } finally {
      cg.close();
    }
  });

  it('prevents cross-specialization leakage and template-parameter suffix false positives', async () => {
    const dir = makeRepo({
      'src/fmt.h': `struct incomplete_type {};
template <typename T>
struct formatter {};

template <>
struct formatter<incomplete_type> {
  void format();
};
void formatter<incomplete_type>::format() {}

namespace clock_cache {
class ClockCacheShard {
 public:
  static int ComputeHash(int x) { return x; }
};
}

template <class CacheShard>
class ShardedCache {
 public:
  int lookup(int x) {
    return CacheShard::ComputeHash(x);
  }
};

void call_other_spec() {
  formatter<int>::format();
}
`,
    });

    const cg = await CodeGraph.init(dir);
    try {
      await cg.indexAll();
      const lookup = cg.getNodesByName('lookup')[0]!;
      const clockHash = cg.getNodesByName('ComputeHash')[0]!;
      expect(cg.getOutgoingEdges(lookup.id).some((e) => e.target === clockHash.id)).toBe(false);

      const callOther = cg.getNodesByName('call_other_spec')[0]!;
      const incFormat = cg.getNodesByName('format').find((n) => n.startLine >= 9)!;
      expect(cg.getOutgoingEdges(callOther.id).some((e) => e.target === incFormat.id)).toBe(false);
    } finally {
      cg.close();
    }
  });
});

describe('P1-2: C++ stack object construction resolution', () => {
  it('links stack declarations T obj / T obj(args) / T obj{args} and aliased types to the exact constructor overload', async () => {
    const dir = makeRepo({
      'src/widget.h': `namespace ui {
class Widget {
 public:
  Widget();
  Widget(int w);
  Widget(int w, int h);
};

using Panel = Widget;
}
`,
      'src/widget.cpp': `#include "widget.h"
namespace ui {
Widget::Widget() {}
Widget::Widget(int w) {}
Widget::Widget(int w, int h) {}

void build_ui() {
  Widget a;
  Widget b(10);
  Panel c{10, 20};
}
}
`,
    });

    const cg = await CodeGraph.init(dir);
    try {
      await cg.indexAll();
      const build = cg.getNodesByName('build_ui')[0]!;
      const ctors = cg.getNodesByName('Widget').filter((n) => n.kind === 'method' && n.filePath.endsWith('widget.cpp'));
      expect(ctors.length).toBe(3);

      const ctor0 = ctors.find((n) => n.signature?.endsWith('()'))!;
      const ctor1 = ctors.find((n) => n.signature?.endsWith('(int w)'))!;
      const ctor2 = ctors.find((n) => n.signature?.endsWith('(int w, int h)'))!;

      const calls = cg.getOutgoingEdges(build.id).filter((e) => e.kind === 'calls');
      expect(calls.some((e) => e.target === ctor0.id)).toBe(true);
      expect(calls.some((e) => e.target === ctor1.id)).toBe(true);
      expect(calls.some((e) => e.target === ctor2.id)).toBe(true);

      const widgetCls = cg.getNodesByName('Widget').find((n) => n.kind === 'class')!;
      expect(cg.getOutgoingEdges(build.id).some((e) => e.kind === 'instantiates' && e.target === widgetCls.id)).toBe(true);
    } finally {
      cg.close();
    }
  });
});

describe('P1-3: C++ receiver inference upgrades (raw strings, smart ptrs, iterators, chains, operator->)', () => {
  it('ignores raw-string noise and resolves smart pointers, iterators, chains, and project operator->', async () => {
    const dir = makeRepo({
      'src/types.h': `class Worker {
 public:
  void work() {}
};

class Entry {
 public:
  void flush() {}
};

class Stats {
 public:
  void record() {}
};

class BaseOptions {
 public:
  Stats* stats;
};

class Options : public BaseOptions {};

class DB {
 public:
  void put() {}
};

template <typename T>
class UnownedPtr {
 public:
  T* operator->() { return ptr_; }
 private:
  T* ptr_;
};

class FileSystem {
 public:
  void open_file() {}
};

class FileSystemPtr {
 public:
  std::shared_ptr<FileSystem> operator->() { return fs_; }
 private:
  std::shared_ptr<FileSystem> fs_;
};

class Fake {
 public:
  void run() {}
};

class Real {
 public:
  void run() {}
};

class UnfinishTableIds {
 public:
  int at(int i) { return i; }
};
`,
      'src/use.cpp': `#include "types.h"

void run_all(
    Real item,
    Options options,
    std::unique_ptr<Worker> uptr,
    std::map<int, Entry>::iterator mit,
    std::vector<Entry>::iterator vit,
    UnownedPtr<DB> db_ptr,
    FileSystemPtr fs_ptr,
    ExternalArg unknown_arg) {
  const char* tpl = R"cc(
    Fake item;
  )cc";
  item.run();

  Worker first, second;
  second.work();

  uptr->work();
  options.stats->record();
  mit->second.flush();
  (*vit)->flush();
  db_ptr->put();
  fs_ptr->open_file();
  unknown_arg.tenant_ids_.at(0);
}
`,
    });

    const cg = await CodeGraph.init(dir);
    try {
      await cg.indexAll();
      const runAll = cg.getNodesByName('run_all')[0]!;
      const calls = cg.getOutgoingEdges(runAll.id).filter((e) => e.kind === 'calls');
      const targetQns = new Set(calls.map((e) => cg.getNode(e.target)?.qualifiedName));

      expect(targetQns.has('Real::run')).toBe(true);
      expect(targetQns.has('Fake::run')).toBe(false);
      expect(targetQns.has('Worker::work')).toBe(true);
      expect(targetQns.has('Stats::record')).toBe(true);
      expect(targetQns.has('Entry::flush')).toBe(true);
      expect(targetQns.has('DB::put')).toBe(true);
      expect(targetQns.has('FileSystem::open_file')).toBe(true);
      expect(targetQns.has('UnfinishTableIds::at')).toBe(false);
    } finally {
      cg.close();
    }
  });
});
