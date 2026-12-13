import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { extractFromSource } from '../src/extraction/tree-sitter';
import { getSymbolScopeKey, isSymbolKindEnabled } from '../src/extraction/symbol-scope';

const SAMPLE_CPP = `
#define MY_CONST 42
#define MY_MACRO(x) ((x) + 1)

typedef int MyInt;
typedef struct {
  int a;
  int b;
} MyPoint;

enum Color {
  COLOR_RED = 0,
  COLOR_BLUE = 1,
};

const int g_limit = 100;
int g_count = 0;

class Widget {
public:
  enum InnerKind { INNER_A, INNER_B };
  using AliasType = MyInt;
  int value_;
  void draw(int x);
  int get() const { return value_; }
};
`;

describe('symbol-scope switch', () => {
  const prev = process.env.CODEGRAPH_INDEX_OPTIONAL_SYMBOLS;

  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['c', 'cpp']);
  });

  afterEach(() => {
    if (prev === undefined) delete process.env.CODEGRAPH_INDEX_OPTIONAL_SYMBOLS;
    else process.env.CODEGRAPH_INDEX_OPTIONAL_SYMBOLS = prev;
  });

  it('defaults to enabling all four optional kinds and allows disabling them via none', () => {
    delete process.env.CODEGRAPH_INDEX_OPTIONAL_SYMBOLS;
    expect(getSymbolScopeKey()).toBe('all');
    expect(isSymbolKindEnabled('macro')).toBe(true);
    expect(isSymbolKindEnabled('field')).toBe(true);
    expect(isSymbolKindEnabled('enum_member')).toBe(true);
    expect(isSymbolKindEnabled('type_alias')).toBe(true);
    expect(isSymbolKindEnabled('constant')).toBe(true);
    expect(isSymbolKindEnabled('function')).toBe(true);

    process.env.CODEGRAPH_INDEX_OPTIONAL_SYMBOLS = 'none';
    expect(getSymbolScopeKey()).toBe('none');
    expect(isSymbolKindEnabled('macro')).toBe(false);
    expect(isSymbolKindEnabled('field')).toBe(false);
    expect(isSymbolKindEnabled('enum_member')).toBe(false);
    expect(isSymbolKindEnabled('type_alias')).toBe(false);

    const res = extractFromSource('sample.hpp', SAMPLE_CPP, 'cpp');
    const kinds = new Set(res.nodes.map((n) => n.kind));
    expect(kinds.has('macro')).toBe(false);
    expect(kinds.has('field')).toBe(false);
    expect(kinds.has('enum_member')).toBe(false);
    expect(kinds.has('type_alias')).toBe(false);

    // Core symbols, typedef struct/enum, nested enum, class method prototype & definition remain intact
    expect(res.nodes.some((n) => n.kind === 'struct' && n.name === 'MyPoint')).toBe(true);
    expect(res.nodes.some((n) => n.kind === 'enum' && n.name === 'Color')).toBe(true);
    expect(res.nodes.some((n) => n.kind === 'enum' && n.name === 'InnerKind')).toBe(true);
    expect(res.nodes.some((n) => n.kind === 'class' && n.name === 'Widget')).toBe(true);
    expect(res.nodes.some((n) => n.kind === 'method' && n.name === 'draw')).toBe(true);
    expect(res.nodes.some((n) => n.kind === 'method' && n.name === 'get')).toBe(true);
    expect(res.nodes.some((n) => n.kind === 'constant' && n.name === 'g_limit')).toBe(true);
    expect(res.nodes.some((n) => n.kind === 'variable' && n.name === 'g_count')).toBe(true);
  });

  it('enables all four optional kinds when set to all', () => {
    process.env.CODEGRAPH_INDEX_OPTIONAL_SYMBOLS = 'all';
    expect(getSymbolScopeKey()).toBe('all');

    const res = extractFromSource('sample.hpp', SAMPLE_CPP, 'cpp');
    expect(res.nodes.some((n) => n.kind === 'macro' && n.name === 'MY_CONST')).toBe(true);
    expect(res.nodes.some((n) => n.kind === 'macro' && n.name === 'MY_MACRO')).toBe(true);
    expect(res.nodes.some((n) => n.kind === 'field' && n.name === 'value_')).toBe(true);
    expect(res.nodes.some((n) => n.kind === 'enum_member' && n.name === 'COLOR_RED')).toBe(true);
    expect(res.nodes.some((n) => n.kind === 'enum_member' && n.name === 'INNER_A')).toBe(true);
    expect(res.nodes.some((n) => n.kind === 'type_alias' && n.name === 'MyInt')).toBe(true);
    expect(res.nodes.some((n) => n.kind === 'type_alias' && n.name === 'AliasType')).toBe(true);
  });

  it('supports selective comma-separated optional kinds', () => {
    process.env.CODEGRAPH_INDEX_OPTIONAL_SYMBOLS = 'enum_member,type_alias';
    expect(getSymbolScopeKey()).toBe('enum_member,type_alias');

    const res = extractFromSource('sample.hpp', SAMPLE_CPP, 'cpp');
    expect(res.nodes.some((n) => n.kind === 'macro')).toBe(false);
    expect(res.nodes.some((n) => n.kind === 'field')).toBe(false);
    expect(res.nodes.some((n) => n.kind === 'enum_member' && n.name === 'COLOR_RED')).toBe(true);
    expect(res.nodes.some((n) => n.kind === 'type_alias' && n.name === 'MyInt')).toBe(true);
  });
});
