import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

const dirs: string[] = [];

function makeRepo(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cpp-p0-'));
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

describe('C++ supertypes, type aliases, and macro/alias namespaces (P0)', () => {
  it('resolves a C++ base class by lexical scope and brace-scope recovery', async () => {
    const dir = makeRepo({
      'src/google/protobuf/symbol_base.h': `namespace google {
namespace protobuf {
namespace internal {
class SymbolBase {
 public:
  int kind() const { return 1; }
};
}  // namespace internal
}  // namespace protobuf
}  // namespace google
`,
      'src/other/symbol_base.h': `namespace other {
namespace internal {
class SymbolBase {
 public:
  int kind() const { return 2; }
};
}  // namespace internal
}  // namespace other
`,
      'src/google/protobuf/descriptor.h': `namespace google {
namespace protobuf {

class Names {
 public:
  NODISCARD absl::string_view name() const {
    return absl::string_view(payload_);
  }
 private:
  const char* payload_;
};

class FieldDescriptor : private internal::SymbolBase {
 public:
  int index() const { return 0; }
};

}  // namespace protobuf
}  // namespace google
`,
    });

    const cg = await CodeGraph.init(dir);
    try {
      await cg.indexAll();
      const derived = cg.getNodesByName('FieldDescriptor').find((n) => n.kind === 'class')!;
      expect(derived.qualifiedName).toBe('google::protobuf::FieldDescriptor');
      const bases = cg
        .getOutgoingEdges(derived.id)
        .filter((e) => e.kind === 'extends')
        .map((e) => cg.getNode(e.target)?.qualifiedName);
      expect(bases).toEqual(['google::protobuf::internal::SymbolBase']);
    } finally {
      cg.close();
    }
  });

  it('does not link a template parameter base class to an unrelated project class', async () => {
    const dir = makeRepo({
      'src/base.h': `class Base { public: void run() {} };\n`,
      'src/mixin.h': `template <class Base>
class Mixin : public Base {
 public:
  void exec() {}
};
`,
    });

    const cg = await CodeGraph.init(dir);
    try {
      await cg.indexAll();
      const mixin = cg.getNodesByName('Mixin').find((n) => n.kind === 'class')!;
      const bases = cg.getOutgoingEdges(mixin.id).filter((e) => e.kind === 'extends');
      expect(bases).toHaveLength(0);
    } finally {
      cg.close();
    }
  });

  it('follows class-scoped typedef and local using aliases for receiver method calls', async () => {
    const dir = makeRepo({
      'src/skiplist.h': `namespace leveldb {
template <typename K, typename C>
class SkipList {
 public:
  class Iterator {
   public:
    void Next() {}
  };
  void Insert(const char* key) {}
};
}  // namespace leveldb
`,
      'src/table.h': `namespace leveldb {
class Table {
 public:
  void Insert(const char* key) {}
};
}  // namespace leveldb
`,
      'src/memtable.h': `namespace leveldb {
class MemTable {
 public:
  void Add(const char* buf);
 private:
  typedef SkipList<const char*, int> Table;
  Table table_;
};
}  // namespace leveldb
`,
      'src/memtable.cc': `#include "memtable.h"
namespace leveldb {
void MemTable::Add(const char* buf) {
  table_.Insert(buf);
  using Iter = Table::Iterator;
  Iter it;
  it.Next();
}
}  // namespace leveldb
`,
    });

    const cg = await CodeGraph.init(dir);
    try {
      await cg.indexAll();
      const add = cg.getNodesByName('Add').find((n) => n.filePath.endsWith('memtable.cc'))!;
      const callees = cg
        .getOutgoingEdges(add.id)
        .filter((e) => e.kind === 'calls')
        .map((e) => cg.getNode(e.target)?.qualifiedName);
      expect(callees).toContain('leveldb::SkipList::Insert');
      expect(callees).not.toContain('leveldb::Table::Insert');
      expect(callees).toContain('leveldb::SkipList::Iterator::Next');
    } finally {
      cg.close();
    }
  });

  it('resolves namespace aliases and macro-opened namespaces', async () => {
    const dir = makeRepo({
      'include/fmt/core.h': `#define FMT_BEGIN_NAMESPACE namespace fmt { inline namespace v10 {
#define FMT_END_NAMESPACE } }

FMT_BEGIN_NAMESPACE
namespace detail {
class Buffer {
 public:
  void append() {}
};
void write_value() {}
}  // namespace detail
FMT_END_NAMESPACE
`,
      'src/user.cc': `#include "fmt/core.h"
namespace f = fmt::detail;

class MyBuf : public fmt::detail::Buffer {
 public:
  void flush() {
    fmt::detail::write_value();
    f::write_value();
  }
};
`,
    });

    const cg = await CodeGraph.init(dir);
    try {
      await cg.indexAll();
      const myBuf = cg.getNodesByName('MyBuf').find((n) => n.kind === 'class')!;
      const bases = cg
        .getOutgoingEdges(myBuf.id)
        .filter((e) => e.kind === 'extends')
        .map((e) => cg.getNode(e.target)?.qualifiedName);
      expect(bases).toEqual(['detail::Buffer']);

      const flush = cg.getNodesByName('flush').find((n) => n.kind === 'method')!;
      const callees = cg
        .getOutgoingEdges(flush.id)
        .filter((e) => e.kind === 'calls')
        .map((e) => cg.getNode(e.target)?.qualifiedName);
      expect(callees).toContain('detail::write_value');
    } finally {
      cg.close();
    }
  });
});
