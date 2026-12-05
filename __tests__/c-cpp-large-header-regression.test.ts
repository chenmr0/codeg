import { beforeAll, describe, expect, it } from 'vitest';
import { EXTRACTION_VERSION } from '../src/extraction/extraction-version';
import {
  detectLanguage,
  initGrammars,
  loadGrammarsForLanguages,
} from '../src/extraction/grammars';
import { extractFromSource } from '../src/extraction/tree-sitter';

describe('C/C++ large header & vmlinux.h regressions', () => {
  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['c', 'cpp', 'javascript', 'typescript']);
  });

  it('bumps EXTRACTION_VERSION so existing pre-fix indexes refresh stale language and visibility data', () => {
    expect(EXTRACTION_VERSION).toBeGreaterThanOrEqual(50);
  });

  describe('.h C vs C++ disambiguation for kernel/C identifiers', () => {
    it.each([
      [
        'function pointer field named namespace',
        'struct kobj_type {\n  const void * (*namespace)(struct kobject *);\n};\n',
      ],
      [
        'variable named namespace',
        'int namespace = 0;\n',
      ],
      [
        'C23 attributed variable named namespace',
        'int namespace[[maybe_unused]] = 0;\n',
      ],
      [
        'GNU attributed variable named namespace',
        'int namespace __attribute__((unused)) = 0;\n',
      ],
      [
        'GNU attributed struct named namespace',
        'struct namespace __attribute__((packed)) { int x; };\n',
      ],
      [
        'C typedef class with declspec variable',
        'typedef unsigned class;\nclass __declspec(dllexport) total;\n',
      ],
      [
        'C typedef unsigned __int64 class with declspec variable',
        'typedef unsigned __int64 class;\nclass __declspec(dllexport) total;\n',
      ],
      [
        'C typedef _Atomic(unsigned) class with declspec variable',
        'typedef _Atomic(unsigned) class;\nclass __declspec(dllexport) total;\n',
      ],
      [
        'C function-type typedef class with declspec declaration',
        'typedef int class(void);\nclass __declspec(dllexport) total;\n',
      ],
      [
        '#if __cplusplus == 0 C branch with typedef class and variable',
        '#if __cplusplus == 0\ntypedef unsigned class;\nclass total;\n#endif\n',
      ],
      [
        '#ifdef __cplusplus / #elif FEATURE / #else C-only else branch',
        '#ifdef __cplusplus\ntypedef int cpp_only;\n#elif FEATURE\ntypedef int c_feat;\n#else\ntypedef unsigned class;\nclass total;\n#endif\n',
      ],
      [
        'struct tag separated from namespace by long comment (>32 chars)',
        'struct /* a very long comment exceeding thirty-two characters in length */ namespace {\n  int x;\n};\n',
      ],
      [
        'struct tag separated from class by long comment (>32 chars)',
        'struct /* another very long comment exceeding thirty-two characters here */ class {\n  int x;\n};\n',
      ],
      [
        'C typedef nested struct class with plain variable',
        'typedef struct { struct { int b; } inner; } class;\nclass total;\n',
      ],
      [
        'C typedef namespace with variable initializer',
        'typedef unsigned namespace;\nint y = 1;\nnamespace x = y;\n',
      ],
      [
        'array named namespace',
        'int namespace[4] = {0};\n',
      ],
      [
        'struct named namespace',
        'struct namespace ns = {0};\n',
      ],
      [
        'struct class field named class',
        'struct device {\n  struct class class;\n};\n',
      ],
      [
        'struct class field with another name',
        'struct holder {\n  struct class dev_class;\n  union class u_class;\n};\n',
      ],
    ])('keeps pure C .h as c (%s)', (_label, src) => {
      expect(detectLanguage('vmlinux.h', src)).toBe('c');
    });

    it.each([
      ['named namespace', 'namespace foo {\n  int x;\n}\n'],
      ['non-ASCII Unicode namespace', 'namespace café {\n  void ping();\n}\n'],
      ['anonymous namespace', 'namespace {\n  int x;\n}\n'],
      ['inline namespace', 'inline namespace v1 {\n  int x;\n}\n'],
      ['nested namespace', 'namespace a::b {\n  int x;\n}\n'],
      ['nested inline namespace', 'namespace a::inline b {\n  int x;\n}\n'],
      ['attributed namespace', 'namespace [[deprecated]] legacy {\n  int x;\n}\n'],
      ['no-space attributed namespace', 'namespace[[deprecated]] legacy {\n  void ping();\n}\n'],
      ['trailing C++ attributed namespace', 'namespace legacy [[deprecated]] {\n  void ping();\n}\n'],
      ['trailing GNU visibility attributed namespace', 'namespace lib __attribute__((visibility("default"))) {\n  void ping();\n}\n'],
      ['GNU visibility attribute with nested macro call', '#define STR(x) #x\nnamespace api __attribute__((visibility(STR(default)))) {\n  void ping() {}\n}\n'],
      ['GNU visibility attribute with deeply nested macro calls', '#define WRAP(x) x\n#define STR(x) #x\nnamespace api __attribute__((visibility(WRAP(STR(default))))) {\n  void ping() {}\n}\n'],
      ['leading GNU visibility attributed namespace', 'namespace __attribute__((visibility("default"))) lib {\n  void ping();\n}\n'],
      ['trailing declspec attributed namespace', 'namespace lib __declspec(dllexport) {\n  void ping();\n}\n'],
      ['no-space attributed anonymous namespace', 'namespace[[deprecated]] {\n  void ping();\n}\n'],
      ['namespace alias', 'namespace fs = std::filesystem;\n'],
      ['class forward decl', 'class Widget;\n'],
      ['C++ elaborated typedef class does not block class forward decl', 'typedef class Foo Bar;\nclass Bar;\n'],
      ['trailing macro annotation LABEL(class) on typedef does not shadow class', '#define LABEL(x)\ntypedef int Count LABEL(class);\nclass Widget;\n'],
      ['#ifdef __cplusplus class not shadowed by #else C typedef class', '#ifdef __cplusplus\nclass Widget;\n#else\ntypedef unsigned class;\n#endif\n'],
      ['#ifndef __cplusplus typedef class does not shadow #else class', '#ifndef __cplusplus\ntypedef unsigned class;\n#else\nclass Widget;\n#endif\n'],
      ['#if defined(__cplusplus) class not shadowed by #else C typedef class', '#if defined(__cplusplus)\nclass Widget;\n#else\ntypedef unsigned class;\n#endif\n'],
      ['#if (defined(__cplusplus)) with outer parens not shadowed by #else C typedef class', '#if (defined(__cplusplus))\nclass Widget;\n#else\ntypedef unsigned class;\n#endif\n'],
      ['non-ASCII Unicode class', 'class Café {};\n'],
      ['no-space attributed class', 'class[[nodiscard]] Handle {};\n'],
      ['GNU visibility attributed class', 'class __attribute__((visibility("default"))) Exported {};\n'],
      ['final class', 'class Widget final : public Base {};\n'],
      ['friend class inside struct', 'struct Holder {\n  friend class Accessor;\n};\n'],
    ])('still detects C++ .h as cpp (%s)', (_label, src) => {
      expect(detectLanguage('header.h', src)).toBe('cpp');
    });

    it('extracts qualified C++ symbols from .h headers using Unicode or no-space attributed namespaces', () => {
      const unicodeHeader = 'namespace café {\n  void ping();\n}\n';
      const unicodeLang = detectLanguage('cafe.h', unicodeHeader);
      expect(unicodeLang).toBe('cpp');
      const unicodeRes = extractFromSource('cafe.h', unicodeHeader, unicodeLang!);
      expect(unicodeRes.nodes.find((n) => n.name === 'ping')?.qualifiedName).toBe('café::ping');

      const attrHeader = 'namespace[[deprecated]] legacy {\n  void ping();\n}\n';
      const attrLang = detectLanguage('legacy.h', attrHeader);
      expect(attrLang).toBe('cpp');
      const attrRes = extractFromSource('legacy.h', attrHeader, attrLang!);
      expect(attrRes.nodes.find((n) => n.name === 'ping')?.qualifiedName).toBe('legacy::ping');

      const gnuHeader = 'namespace lib __attribute__((visibility("default"))) {\n  void ping() {}\n}\n';
      const gnuLang = detectLanguage('lib.h', gnuHeader);
      expect(gnuLang).toBe('cpp');
      const gnuRes = extractFromSource('lib.h', gnuHeader, gnuLang!);
      expect(gnuRes.nodes.find((n) => n.name === 'ping')?.qualifiedName).toBe('lib::ping');

      const macroGnuHeader = '#define STR(x) #x\nnamespace api __attribute__((visibility(STR(default)))) {\n  void ping() {}\n}\n';
      const macroGnuLang = detectLanguage('api.h', macroGnuHeader);
      expect(macroGnuLang).toBe('cpp');
      const macroGnuRes = extractFromSource('api.h', macroGnuHeader, macroGnuLang!);
      expect(macroGnuRes.nodes.find((n) => n.name === 'ping')?.qualifiedName).toBe('api::ping');

      const cTypedefClassHeader = 'typedef unsigned class;\nclass __declspec(dllexport) total;\n';
      const cTypedefLang = detectLanguage('c-typedef-class.h', cTypedefClassHeader);
      expect(cTypedefLang).toBe('c');
      const cTypedefRes = extractFromSource('c-typedef-class.h', cTypedefClassHeader, cTypedefLang!);
      expect(cTypedefRes.nodes.find((n) => n.name === 'total')?.kind).toBe('variable');

      const cFnTypedefHeader = 'typedef int class(void);\nclass __declspec(dllexport) total;\n';
      const cFnTypedefLang = detectLanguage('c-fn-typedef-class.h', cFnTypedefHeader);
      expect(cFnTypedefLang).toBe('c');
      const cFnTypedefRes = extractFromSource('c-fn-typedef-class.h', cFnTypedefHeader, cFnTypedefLang!);
      expect(cFnTypedefRes.nodes).toContainEqual(expect.objectContaining({
        name: 'total', kind: 'function', isDeclaration: true,
      }));

      const cInt64TypedefHeader = 'typedef unsigned __int64 class;\nclass __declspec(dllexport) total;\n';
      const cInt64Lang = detectLanguage('c-int64-typedef.h', cInt64TypedefHeader);
      expect(cInt64Lang).toBe('c');
      const cInt64Res = extractFromSource('c-int64-typedef.h', cInt64TypedefHeader, cInt64Lang!);
      expect(cInt64Res.nodes.find((n) => n.name === 'total')?.kind).toBe('variable');

      const cAtomicTypedefHeader = 'typedef _Atomic(unsigned) class;\nclass __declspec(dllexport) total;\n';
      const cAtomicLang = detectLanguage('c-atomic-typedef.h', cAtomicTypedefHeader);
      expect(cAtomicLang).toBe('c');
      const cAtomicRes = extractFromSource('c-atomic-typedef.h', cAtomicTypedefHeader, cAtomicLang!);
      expect(cAtomicRes.nodes.find((n) => n.name === 'total')?.kind).toBe('variable');

      const parenCppGuardHeader = '#if (defined(__cplusplus))\nclass Widget;\n#else\ntypedef unsigned class;\n#endif\n';
      const parenCppGuardLang = detectLanguage('paren-cpp-guard.h', parenCppGuardHeader);
      expect(parenCppGuardLang).toBe('cpp');
      const parenCppGuardRes = extractFromSource('paren-cpp-guard.h', parenCppGuardHeader, parenCppGuardLang!);
      expect(parenCppGuardRes.nodes.find((n) => n.name === 'Widget')?.kind).toBe('class');

      const elifElseCHeader = '#ifdef __cplusplus\ntypedef int cpp_only;\n#elif FEATURE\ntypedef int c_feat;\n#else\ntypedef unsigned class;\nclass total;\n#endif\n';
      const elifElseCLang = detectLanguage('elif-else-c.h', elifElseCHeader);
      expect(elifElseCLang).toBe('c');
      const elifElseCRes = extractFromSource('elif-else-c.h', elifElseCHeader, elifElseCLang!);
      expect(elifElseCRes.nodes.find((n) => n.name === 'total')?.kind).toBe('variable');

      const labelMacroHeader = '#define LABEL(x)\ntypedef int Count LABEL(class);\nclass Widget;\n';
      const labelMacroLang = detectLanguage('label-macro.h', labelMacroHeader);
      expect(labelMacroLang).toBe('cpp');
      const labelMacroRes = extractFromSource('label-macro.h', labelMacroHeader, labelMacroLang!);
      expect(labelMacroRes.nodes.find((n) => n.name === 'Widget')?.kind).toBe('class');

      const dualGuardHeader = '#ifdef __cplusplus\nclass Widget;\n#else\ntypedef unsigned class;\n#endif\n';
      const dualGuardLang = detectLanguage('dual-guard.h', dualGuardHeader);
      expect(dualGuardLang).toBe('cpp');
      const dualGuardRes = extractFromSource('dual-guard.h', dualGuardHeader, dualGuardLang!);
      expect(dualGuardRes.nodes.find((n) => n.name === 'Widget')?.kind).toBe('class');
    });
  });

  describe('preprocessor reachability of header declarations', () => {
    it.each([
      ['empty delimiter, LF', 'R"(foo)\\\n"bar)"'],
      ['encoded literal, custom delimiter, CRLF', 'u8R"tag(foo)ta\\\r\ng"bar)tag"'],
    ])('keeps the namespace after a split apparent raw terminator (%s)', (_label, literal) => {
      const source = 'const auto *text = ' + literal + ';\nnamespace api { void ping() {} }\n';
      const lang = detectLanguage('raw.h', source);
      expect(lang).toBe('cpp');
      expect(extractFromSource('raw.h', source, lang).nodes).toContainEqual(
        expect.objectContaining({ kind: 'function', qualifiedName: 'api::ping', startLine: 3 }),
      );
    });

    it('splices ordinary tokens and comments around an encoded raw string', () => {
      const source = [
        '// A continued comment with a fake raw opener R"bogus(\\',
        'namespace hidden { }',
        'const auto text = u8R\\',
        '"tag(false )tag\\',
        '" namespace fake {} )tag";',
        'cl\\',
        'ass Widget;',
      ].join('\n');
      expect(detectLanguage('raw.h', source)).toBe('cpp');
      expect(detectLanguage('raw.h', source.replace('ass Widget;', 'ock_t value;'))).toBe('c');
    });

    it('reads the condition after a multiline comment without taking the next directive', () => {
      const source = '#if /* first\n second */ 0\nclass Fake;\n#endif\nint ok;\n';
      const lang = detectLanguage('disabled.h', source);
      expect(lang).toBe('c');
      const { nodes } = extractFromSource('disabled.h', source, lang);
      expect(nodes).toContainEqual(expect.objectContaining({ name: 'ok', kind: 'variable' }));
      expect(nodes).not.toContainEqual(expect.objectContaining({ name: 'Fake', kind: 'class' }));
      expect(detectLanguage('next.h', '#if 0 /* comment\n ends */\n#endif\nclass Live;\n')).toBe('cpp');
    });

    it.each([
      '#if /* a\n b */ defined(__cplusplus)',
      '#ifdef /* a\r\n b */ __cplusplus',
      '#if 0\n#elif /* a\n b */ defined(__cplusplus)',
      '# /* a\n b */ if defined /* c\n d */ (__cplusplus)',
    ])('recognizes the C++ arm across block comments in %s', guard => {
      const source = '#ifndef __cplusplus\ntypedef unsigned class;\n#endif\n' + guard + '\nclass Widget;\n#endif\n';
      const lang = detectLanguage('guard.h', source);
      expect(lang).toBe('cpp');
      expect(extractFromSource('guard.h', source, lang).nodes).toContainEqual(
        expect.objectContaining({ kind: 'class', name: 'Widget' }),
      );
    });

    it.each([true, false])('keeps a closed typedef scope independent of conditional braces (helper first: %s)', first => {
      const helper = 'static inline void helper(void) { typedef unsigned class; class local; }\n';
      const alternate = '#if LEGACY\nvoid foo(void) {\n#else\nvoid foo(int x) {\n#endif\nreturn;\n}\n';
      const source = (first ? helper + alternate : alternate + helper) + 'class Widget;\n';
      const lang = detectLanguage('scope.h', source);
      expect(lang).toBe('cpp');
      expect(extractFromSource('scope.h', source, lang).nodes).toContainEqual(
        expect.objectContaining({ kind: 'class', name: 'Widget' }),
      );
    });

    it.each([
      ['0', false],
      ['1', true],
      ['0x2000000000000001ULL == 0x2000000000000000ULL', false],
      ['9007199254740993LL > 9007199254740992LL', true],
      ['-1 < 1U', false],
      ['0xffffffffffffffffULL + 1U == 0', true],
      ['((~0U & 3) << 1) == 6', true],
      ['(1 ? -1 : 0U) < 0', false],
    ])('respects the integer condition %s when collecting typedefs', (condition, active) => {
      const code = '#if ' + condition + '\ntypedef unsigned class;\n#endif\nclass Widget;\n';
      expect(detectLanguage('types.h', code)).toBe(active ? 'c' : 'cpp');
    });

    it.each([
      'defined(__cplusplus) && (API_FLAGS & 1)',
      '(API_FLAGS & 1) && defined(__cplusplus)',
      'defined(__cplusplus) && ((API_FLAGS >> 1) | ENABLED)',
      'defined(__cplusplus) &\\\n& API_FLAGS',
      'defined(__cplus\\\nplus)',
      'defined(__cplus\\\r\nplus)',
    ])('keeps the C++ class behind %s', condition => {
      const code = '#ifndef __cplusplus\ntypedef unsigned class;\n#endif\n#if ' +
        condition + '\nclass Widget;\n#endif\n';
      const lang = detectLanguage('api.h', code);
      expect(lang).toBe('cpp');
      expect(extractFromSource('api.h', code, lang).nodes).toContainEqual(
        expect.objectContaining({ kind: 'class', name: 'Widget' }),
      );
    });

    it('does not use declarations from C-only or dead branches as evidence for C++', () => {
      const code = '#ifndef __cplusplus\n#include "c_types.h"\nclass __declspec(dllexport) total;\n#endif\n' +
        '#if 0\nnamespace Hidden { class Gone {}; }\nconstexpr int unused = 0;\n' +
        'int dead(int &ref);\n#endif\nvoid reset(void);\n';
      const lang = detectLanguage('api.h', code);
      expect(lang).toBe('c');
      expect(extractFromSource('api.h', code, lang).nodes).toContainEqual(
        expect.objectContaining({ kind: 'variable', name: 'total' }),
      );
    });

    it('resets typedef visibility between siblings and merges reachable branches after #endif', () => {
      const branches = '#if ABI\ntypedef unsigned class;\n#else\nclass Widget;\n#endif\n';
      expect(detectLanguage('dual.h', branches)).toBe('cpp');
      expect(detectLanguage('merged.h',
        '#if ABI\n#if MODE\ntypedef unsigned class;\n#endif\n#endif\nclass value;\n')).toBe('c');
      expect(detectLanguage('dead.h',
        '#if 0\ntypedef unsigned namespace;\n#endif\nnamespace api = lib;\n')).toBe('cpp');
    });

    it('splices the directive keyword and excludes incomplete typedefs from dead source', () => {
      const source = '#i\\\nf 0\ntypedef struct { unfinished\n#endif\n' +
        'typedef unsigned class;\nclass __declspec(dllexport) value;\n';
      expect(detectLanguage('types.h', source)).toBe('c');
    });

    it('expires a block-local C typedef before the following file-scope declaration', () => {
      const local = 'static inline void helper(void) { typedef unsigned class; class local; }\n';
      expect(detectLanguage('local.h', local)).toBe('c');
      const source = '#ifndef __cplusplus\n' + local + '#define class struct\n#endif\nclass Widget;\n';
      const language = detectLanguage('widget.h', source);
      expect(language).toBe('cpp');
      expect(extractFromSource('widget.h', source, language).nodes).toContainEqual(
        expect.objectContaining({ kind: 'class', name: 'Widget' }),
      );
      const alternateClose = 'typedef unsigned class;\nvoid helper(void) {\n#if DEBUG\n}\n#else\n}\n#endif\nclass value;\n';
      expect(detectLanguage('alternates.h', alternateClose)).toBe('c');
    });
  });

  it('distinguishes C function-type declarations from pointer objects and sibling typedefs', () => {
    const source = [
      'typedef int *Factory(void), (*Callback)(void), Object;',
      'typedef Factory Make;',
      'Make (create), *handle;',
      'Callback callback;',
      'Object value;',
      '#if FEATURE',
      'typedef void Choice(void);',
      'Choice in_feature;',
      '#else',
      'typedef int Choice;',
      'Choice in_other;',
      '#endif',
    ].join('\n');
    const result = extractFromSource('types.c', source, 'c');
    const kinds = Object.fromEntries(result.nodes.map(n => [n.name, n.kind]));
    expect(kinds).toMatchObject({
      create: 'function', handle: 'variable', callback: 'variable', value: 'variable',
      in_feature: 'function', in_other: 'variable',
    });
  });

  it('retains C declarators with attributes on names, functions, and pointer objects', () => {
    const source = [
      'typedef int Op(void);',
      'Op dispatch [[nodiscard]], *handle [[maybe_unused]];',
      'extern int status [[deprecated]];',
      'int (*callback [[maybe_unused]])(void);',
      'int query [[deprecated]] (void);',
      'int lookup(void) [[deprecated]];',
      'const int limit [[maybe_unused]] = 1;',
    ].join('\n');
    const { nodes } = extractFromSource('attributes.h', source, 'c');
    expect(nodes).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'dispatch', kind: 'function', isDeclaration: true }),
      expect.objectContaining({ name: 'handle', kind: 'variable' }),
      expect.objectContaining({ name: 'status', kind: 'variable', isDeclaration: true }),
      expect.objectContaining({ name: 'callback', kind: 'variable' }),
      expect.objectContaining({ name: 'query', kind: 'function', isDeclaration: true }),
      expect.objectContaining({ name: 'lookup', kind: 'function', isDeclaration: true }),
      expect.objectContaining({ name: 'limit', kind: 'constant' }),
    ]));
    expect(nodes.filter(n => ['nodiscard', 'maybe_unused', 'deprecated'].includes(n.name))).toHaveLength(0);
  });

  describe('C++ member visibility resolution', () => {
    it('tracks preceding access specifiers accurately across sections, templates, and #ifdef blocks', () => {
      const code = [
        'class Service {',
        '  int before_spec;',
        'public:',
        '  int pub_field;',
        '  void pub_method() {}',
        '  template <typename T>',
        '  void pub_template(T v) {}',
        '#ifdef ENABLE_EXTRA',
        '  int pub_ifdef_field;',
        'private:',
        '  int priv_ifdef_field;',
        '#endif',
        'protected:',
        '  int prot_field;',
        'private:',
        '  int priv_field;',
        '  void priv_method() {}',
        '};',
      ].join('\n');

      const result = extractFromSource('service.hpp', code, 'cpp');
      const byName = new Map(result.nodes.map((n) => [n.name, n]));

      expect(byName.get('before_spec')?.visibility).toBeUndefined();
      expect(byName.get('pub_field')?.visibility).toBe('public');
      expect(byName.get('pub_method')?.visibility).toBe('public');
      expect(byName.get('pub_template')?.visibility).toBe('public');
      expect(byName.get('pub_ifdef_field')?.visibility).toBe('public');
      expect(byName.get('priv_ifdef_field')?.visibility).toBe('private');
      expect(byName.get('prot_field')?.visibility).toBe('protected');
      expect(byName.get('priv_field')?.visibility).toBe('private');
      expect(byName.get('priv_method')?.visibility).toBe('private');
    });

    it('does not leak access specifiers across mutually exclusive #if / #elif / #else branches', () => {
      const code = [
        'class BranchVis {',
        'public:',
        '#if MODE_A',
        'private:',
        '  int in_if;',
        '#elif MODE_B',
        'protected:',
        '  int in_elif_b;',
        '#elif MODE_C',
        '  int in_elif_c;',
        '#else',
        '  int in_else_pub;',
        'protected:',
        '#if NESTED_D',
        '  int in_else_nested_prot;',
        '#endif',
        '#endif',
        '};',
      ].join('\n');

      const result = extractFromSource('branch-vis.hpp', code, 'cpp');
      const byName = new Map(result.nodes.map((n) => [n.name, n]));

      expect(byName.get('in_if')?.visibility).toBe('private');
      expect(byName.get('in_elif_b')?.visibility).toBe('protected');
      expect(byName.get('in_elif_c')?.visibility).toBe('public');
      expect(byName.get('in_else_pub')?.visibility).toBe('public');
      expect(byName.get('in_else_nested_prot')?.visibility).toBe('protected');
    });

    it('propagates visibility after #endif when all exhaustive branches agree', () => {
      const code = [
        'class UniformBranchVis {',
        'public:',
        '#if MODE_A',
        '  int before_switch_in_if;',
        'private:',
        '  int in_if;',
        '#elif MODE_B',
        'private:',
        '  int in_elif;',
        '#else',
        'private:',
        '  int in_else;',
        '#endif',
        '  int after_uniform_endif;',
        '#if ONLY_SPEC_A',
        'protected:',
        '#else',
        'protected:',
        '#endif',
        '  int after_spec_only_endif;',
        '};',
      ].join('\n');

      const result = extractFromSource('uniform-branch-vis.hpp', code, 'cpp');
      const byName = new Map(result.nodes.map((n) => [n.name, n]));

      expect(byName.get('before_switch_in_if')?.visibility).toBe('public');
      expect(byName.get('in_if')?.visibility).toBe('private');
      expect(byName.get('in_elif')?.visibility).toBe('private');
      expect(byName.get('in_else')?.visibility).toBe('private');
      expect(byName.get('after_uniform_endif')?.visibility).toBe('private');
      expect(byName.get('after_spec_only_endif')?.visibility).toBe('protected');
    });

    it('never computes an impossible visibility when nested conditionals override prior specifiers across branches', () => {
      const code = [
        'class NestedKillBox {',
        'public:',
        '#if A',
        'private:',
        '  #if B',
        '  public:',
        '  #else',
        '  protected:',
        '  #endif',
        '  int after_inner_ambig;',
        '#else',
        'private:',
        '  #if C',
        '  public:',
        '  #else',
        '  protected:',
        '  #endif',
        '#endif',
        '  int result;',
        '};',
        'class NestedUniformBox {',
        'public:',
        '#if A',
        '  #if B',
        '  private:',
        '  #else',
        '  private:',
        '  #endif',
        '#else',
        'private:',
        '#endif',
        '  int uniform_result;',
        '};',
      ].join('\n');

      const result = extractFromSource('nested-vis.hpp', code, 'cpp');
      const byName = new Map(result.nodes.map((n) => [n.name, n]));

      expect(byName.get('after_inner_ambig')?.visibility).toBeUndefined();
      expect(byName.get('result')?.visibility).toBeUndefined();
      expect(byName.get('uniform_result')?.visibility).toBe('private');
    });

    it('clears prior visibility after partial or complementary #ifdef/#ifndef blocks that may change access', () => {
      const code = [
        'class ComplementaryBox {',
        '#if A',
        'public:',
        '#else',
        'public:',
        '#endif',
        '#ifdef LOCKED',
        'private:',
        '#endif',
        '#ifndef LOCKED',
        'private:',
        '#endif',
        '  int secret;',
        'public:',
        '#ifdef DEBUG',
        '  int debug_only;',
        '#endif',
        '  int still_public;',
        '};',
      ].join('\n');

      const result = extractFromSource('complementary-vis.hpp', code, 'cpp');
      const byName = new Map(result.nodes.map((n) => [n.name, n]));

      expect(byName.get('secret')?.visibility).toBeUndefined();
      expect(byName.get('debug_only')?.visibility).toBe('public');
      expect(byName.get('still_public')?.visibility).toBe('public');
    });

    it('preserves known outer visibility when a nested optional conditional repeats the same access specifier', () => {
      const code = [
        'class RedundantNestedVis {',
        'public:',
        '#ifdef OUTER',
        '  #ifdef INNER',
        '  public:',
        '  #endif',
        '  int data;',
        '  #ifdef INNER_CONFLICT',
        '  private:',
        '  #endif',
        '  int conflicted;',
        '#endif',
        '};',
      ].join('\n');

      const result = extractFromSource('redundant-nested-vis.hpp', code, 'cpp');
      const byName = new Map(result.nodes.map((n) => [n.name, n]));

      expect(byName.get('data')?.visibility).toBe('public');
      expect(byName.get('conflicted')?.visibility).toBeUndefined();
    });
  });

  describe('Same-line same-name nested scope tracking', () => {
    it('preserves active enclosing scope for single-line nested JS functions and TS classes', () => {
      const jsSimple = 'function a() { function a() {} function tail() {} }';
      const jsSimpleRes = extractFromSource('same-line.js', jsSimple, 'javascript');
      expect(jsSimpleRes.nodes.find((n) => n.name === 'tail')?.qualifiedName).toBe('a::tail');

      const jsDeep = 'function a() { function a() { function deep() {} } function tail() {} }';
      const jsDeepRes = extractFromSource('same-line-deep.js', jsDeep, 'javascript');
      expect(jsDeepRes.nodes.find((n) => n.name === 'deep')?.qualifiedName).toBe('a::a::deep');
      expect(jsDeepRes.nodes.find((n) => n.name === 'tail')?.qualifiedName).toBe('a::tail');

      const tsNestedClass = 'class A { m() { class A { x() {} } } tail() {} }';
      const tsRes = extractFromSource('same-line-class.ts', tsNestedClass, 'typescript');
      expect(tsRes.nodes.find((n) => n.name === 'x')?.qualifiedName).toBe('A::m::A::x');
      expect(tsRes.nodes.find((n) => n.name === 'tail')?.qualifiedName).toBe('A::tail');
    });
  });

  describe('Linear extraction scaling on large #ifndef-wrapped headers and large classes', () => {
    it('handles branch-local typedefs in a generated platform table without rescanning its sibling branches', () => {
      const branches = Array.from({ length: 12_000 }, (_, i) =>
        (i ? '#elif' : '#if') + ' TARGET == ' + i + '\ntypedef unsigned class;\nclass value_' + i + ';');
      const source = branches.join('\n') + '\n#endif\n';
      const start = performance.now();
      expect(detectLanguage('platform.h', source)).toBe('c');
      expect(performance.now() - start).toBeLessThan(600);
    });

    it('detects .h language in linear time on single-line generated headers with 16k typedefs', () => {
      const parts: string[] = [];
      for (let i = 0; i < 16_000; i++) {
        parts.push(`typedef int t_${i};`);
      }
      parts.push('class Widget;');
      const oneLine = parts.join(' ');

      const start = performance.now();
      const lang = detectLanguage('generated-one-line.h', oneLine);
      const elapsedMs = performance.now() - start;

      expect(lang).toBe('cpp');
      expect(elapsedMs).toBeLessThan(250);
    });

    it('detects .h language in linear time across thousands of comment lines and long backslash-continued #define tables', () => {
      // 4,000 consecutive comment lines + typedef + class forward decl
      const commentLines = Array.from({ length: 4_000 }, (_, i) => `// generated comment line ${i} padding padding padding`);
      commentLines.push('typedef int dummy_t;', 'class Widget;');
      const commentSrc = commentLines.join('\n') + '\n';
      const t0 = performance.now();
      expect(detectLanguage('many-comments.h', commentSrc)).toBe('cpp');
      expect(performance.now() - t0).toBeLessThan(250);

      // 16,000-line backslash-continued #define macro table + typedef + class forward decl
      const macroLines = ['#define BIG_TABLE \\'];
      for (let i = 0; i < 16_000; i++) {
        macroLines.push(`  ENTRY(${i}) \\`);
      }
      macroLines.push('  END_TABLE', 'typedef int dummy_t;', 'class Widget;');
      const macroSrc = macroLines.join('\n') + '\n';
      const t1 = performance.now();
      expect(detectLanguage('big-macro-table.h', macroSrc)).toBe('cpp');
      expect(performance.now() - t1).toBeLessThan(250);
    });

    it('extracts a large #ifndef-wrapped struct header linearly in both c and cpp modes', () => {
      const structCount = 2_000;
      const parts = ['#ifndef __LARGE_HEADER_H__', '#define __LARGE_HEADER_H__'];
      for (let i = 0; i < structCount; i++) {
        parts.push(
          `struct s_${i} { int f0_${i}; int f1_${i}; int f2_${i}; int f3_${i}; };`
        );
      }
      parts.push('#endif');
      const src = parts.join('\n');

      for (const lang of ['c', 'cpp'] as const) {
        const start = performance.now();
        const result = extractFromSource('large.h', src, lang);
        const elapsedMs = performance.now() - start;

        // 1 file + 1 macro + 2,000 structs + 8,000 fields = 10,002 nodes
        expect(result.errors).toHaveLength(0);
        expect(result.nodes.length).toBeGreaterThanOrEqual(structCount * 5);
        expect(elapsedMs).toBeLessThan(10_000);
      }
    });

    it('extracts a large C++ class with thousands of members linearly and with accurate visibility', () => {
      const perSection = 500;
      const lines = ['class HugeClass {', 'public:'];
      for (let i = 0; i < perSection; i++) lines.push(`  int pub_${i};`);
      lines.push('protected:');
      for (let i = 0; i < perSection; i++) lines.push(`  int prot_${i};`);
      lines.push('private:');
      for (let i = 0; i < perSection; i++) lines.push(`  int priv_${i};`);
      lines.push('};');
      const src = lines.join('\n');

      const start = performance.now();
      const result = extractFromSource('huge.hpp', src, 'cpp');
      const elapsedMs = performance.now() - start;

      const byName = new Map(result.nodes.map((n) => [n.name, n]));
      expect(byName.get('pub_0')?.visibility).toBe('public');
      expect(byName.get(`pub_${perSection - 1}`)?.visibility).toBe('public');
      expect(byName.get('prot_0')?.visibility).toBe('protected');
      expect(byName.get(`prot_${perSection - 1}`)?.visibility).toBe('protected');
      expect(byName.get('priv_0')?.visibility).toBe('private');
      expect(byName.get(`priv_${perSection - 1}`)?.visibility).toBe('private');
      expect(elapsedMs).toBeLessThan(10_000);
    });

    it('extracts many functions under a large C ERROR container and decorated TS classes in linear time', () => {
      // Simulates php-upb.h where an unclosed/damaged construct leaves thousands
      // of C inline functions inside one ERROR parent.
      const cLines = ['int broken_prefix('];
      for (let i = 0; i < 1_500; i++) {
        cLines.push(`static inline int upb_fn_${i}(int x) { return x + ${i}; }`);
      }
      const cStart = performance.now();
      const cResult = extractFromSource('php-upb.h', cLines.join('\n'), 'c');
      const cElapsedMs = performance.now() - cStart;
      expect(cResult.nodes.length).toBeGreaterThanOrEqual(1_500);
      expect(cElapsedMs).toBeLessThan(5_000);

      // Large TypeScript file with sibling decorators: O(1) previousNamedSibling
      // walk must remain fast and preserve exact decorator attribution.
      const tsLines = ['function Dec(t: any) { return t; }'];
      for (let i = 0; i < 600; i++) {
        tsLines.push(`@Dec\nclass Cls_${i} { m_${i}() { return ${i}; } }`);
      }
      const tsStart = performance.now();
      const tsResult = extractFromSource('many-decorated.ts', tsLines.join('\n'), 'typescript');
      const tsElapsedMs = performance.now() - tsStart;
      const decorates = tsResult.unresolvedReferences.filter(
        (r) => r.referenceKind === 'decorates' && r.referenceName === 'Dec'
      );
      expect(decorates).toHaveLength(600);
      expect(tsElapsedMs).toBeLessThan(5_000);
    });
  });
});
