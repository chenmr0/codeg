import { describe, it, expect, beforeAll } from 'vitest';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages, getParser } from '../src/extraction/grammars';
import { scanCppBraceScopes } from '../src/extraction/languages/cpp-brace-scopes';
import type { ExtractionResult, Node } from '../src/types';

/** protocolbuffers/protobuf descriptor.h: an unknown attribute macro in front of a member. */
const PROTOBUF_SHAPE = `namespace google {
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
  int index() const;
};

}  // namespace protobuf
}  // namespace google
`;

/** facebook/rocksdb cache/clock_cache.h: a macro call in a nested struct's head. */
const ROCKSDB_SHAPE = `namespace rocksdb {
namespace clock_cache {

class FixedTable : public BaseTable {
 public:
  struct cacheline_aligned(64U) HandleImpl : public ClockHandle {
    RelaxedAtomic<uint32_t> displacements{};
    bool standalone = false;
  };

  struct Opts : public BaseOpts {
    explicit Opts(size_t size) : BaseOpts(0), size(size) {}
    size_t size;
  };

  void Insert(const Opts& opts);
};

class AutoTable : public BaseTable {
 public:
  void Erase();
};

}  // namespace clock_cache
}  // namespace rocksdb
`;

/** A function head per #if branch: recovery keeps the class open past its own `}`. */
const BRANCHES_SHAPE = `namespace net {

class Socket {
 public:
#ifdef _WIN32
  int Open(SOCKET handle) {
#else
  int Open(int fd) {
#endif
    return Bind();
  }

  int Bind();
};

class Listener {
 public:
  void Accept() {}
};

}  // namespace net
`;

/** fmtlib/fmt core.h: \`unsigned(id) < unsigned(…)\` read as a template turns the namespaces into an ERROR. */
const FMT_SHAPE = `namespace fmt {
namespace detail {

template <typename Context> class basic_format_args {
 public:
  FMT_CONSTEXPR auto get(int id) const -> format_arg {
    auto arg = format_arg();
    if (!is_packed()) {
      if (unsigned(id) < unsigned(max_size())) arg = args_[id];
      return arg;
    }
    if (unsigned(id) >= detail::max_packed_args) return arg;
    return arg;
  }

  auto max_size() const -> int { return 0; }
};

class context {
 public:
  void advance_to(int it) {}
};

}  // namespace detail
}  // namespace fmt
`;

const named = (result: ExtractionResult, kind: string): string[] =>
  result.nodes.filter((n) => n.kind === kind).map((n) => n.qualifiedName);

const nodeAt = (result: ExtractionResult, qualifiedName: string): Node | undefined =>
  result.nodes.find((n) => n.qualifiedName === qualifiedName);

describe('C++ scopes from the source braces of a file whose tree has errors', () => {
  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['cpp']);
  });

  it('a class after one closed early keeps its namespaces (protobuf FieldDescriptor)', () => {
    const result = extractFromSource('src/google/protobuf/descriptor.h', PROTOBUF_SHAPE, 'cpp');
    expect(named(result, 'class')).toEqual(['google::protobuf::Names', 'google::protobuf::FieldDescriptor']);
    expect(nodeAt(result, 'google::protobuf::Names')!.endLine).toBe(12);
  });

  it('a nested struct keeps its class and the next class its namespaces (rocksdb clock_cache)', () => {
    const result = extractFromSource('cache/clock_cache.h', ROCKSDB_SHAPE, 'cpp');
    expect(named(result, 'class')).toEqual(['rocksdb::clock_cache::FixedTable', 'rocksdb::clock_cache::AutoTable']);
    expect(named(result, 'struct')).toContain('rocksdb::clock_cache::FixedTable::Opts');
    expect(named(result, 'method')).toContain('rocksdb::clock_cache::FixedTable::Opts::Opts');
    const fixed = nodeAt(result, 'rocksdb::clock_cache::FixedTable')!;
    expect([fixed.startLine, fixed.endLine]).toEqual([4, 17]);
    const contains = result.edges.find(
      (e) => e.kind === 'contains' && e.target === nodeAt(result, 'rocksdb::clock_cache::FixedTable::Opts')!.id
    );
    expect(contains?.source).toBe(fixed.id);
  });

  it('a class the tree kept open past its `}` lets go of the next class', () => {
    const result = extractFromSource('net/socket.h', BRANCHES_SHAPE, 'cpp');
    expect(named(result, 'class')).toEqual(['net::Socket', 'net::Listener']);
    expect(named(result, 'method')).toContain('net::Listener::Accept');
    expect(nodeAt(result, 'net::Socket')!.endLine).toBe(14);
  });

  it('namespaces the tree swallowed into an ERROR still prefix what they hold (fmt core.h)', () => {
    const result = extractFromSource('include/fmt/core.h', FMT_SHAPE, 'cpp');
    expect(named(result, 'class')).toContain('fmt::detail::context');
    expect(named(result, 'method')).toContain('fmt::detail::context::advance_to');
  });

  it('a file that parses cleanly keeps the tree scopes', () => {
    const clean = PROTOBUF_SHAPE.replace('NODISCARD ', '');
    const tree = getParser('cpp')!.parse(clean)!;
    expect(tree.rootNode.hasError).toBe(false);
    tree.delete();
    const result = extractFromSource('src/google/protobuf/descriptor.h', clean, 'cpp');
    expect(named(result, 'class')).toEqual(['google::protobuf::Names', 'google::protobuf::FieldDescriptor']);
    expect(named(result, 'method')).toContain('google::protobuf::Names::name');
  });
});

describe('scanCppBraceScopes', () => {
  it('matches braces past comments, literals and preprocessor lines', () => {
    const source = [
      'namespace a {',
      '// } a comment',
      '/* { */ const char* s = "}{";',
      "char c = '}'; int n = 1'000'000;",
      'auto r = R"x(})x";',
      '#define OPEN {',
      'struct S { int x; };',
      '}',
      '',
    ].join('\n');
    const scopes = scanCppBraceScopes(source)!;
    expect(scopes).not.toBeNull();
    const open = source.indexOf('{');
    expect(scopes.closeOf(open)).toBe(source.lastIndexOf('}'));
    const structBrace = source.indexOf('S {') + 2;
    expect(source.slice(structBrace, scopes.closeOf(structBrace)! + 1)).toBe('{ int x; }');
    expect(scopes.namespacesAt(structBrace)).toEqual(['a']);
  });

  it('reads each #if branch from the braces open at the #if', () => {
    const source = [
      'namespace a {',
      '#if defined(X)',
      'struct S : Base {',
      '#else',
      'struct S {',
      '#endif',
      '  int x;',
      '};',
      '}',
    ].join('\n');
    const scopes = scanCppBraceScopes(source)!;
    expect(scopes).not.toBeNull();
    const field = source.indexOf('int x');
    expect(scopes.namespacesAt(field)).toEqual(['a']);
  });
});
