import { beforeAll, describe, expect, it } from 'vitest';
import {
  detectLanguage,
  initGrammars,
  loadGrammarsForLanguages,
} from '../src/extraction/grammars';
import { extractFromSource } from '../src/extraction/tree-sitter';

describe('C/C++ large header & vmlinux.h regressions', () => {
  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['c', 'cpp', 'typescript']);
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
      ['anonymous namespace', 'namespace {\n  int x;\n}\n'],
      ['inline namespace', 'inline namespace v1 {\n  int x;\n}\n'],
      ['nested namespace', 'namespace a::b {\n  int x;\n}\n'],
      ['nested inline namespace', 'namespace a::inline b {\n  int x;\n}\n'],
      ['attributed namespace', 'namespace [[deprecated]] legacy {\n  int x;\n}\n'],
      ['namespace alias', 'namespace fs = std::filesystem;\n'],
      ['class forward decl', 'class Widget;\n'],
      ['final class', 'class Widget final : public Base {};\n'],
      ['friend class inside struct', 'struct Holder {\n  friend class Accessor;\n};\n'],
    ])('still detects C++ .h as cpp (%s)', (_label, src) => {
      expect(detectLanguage('header.h', src)).toBe('cpp');
    });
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
  });

  describe('Linear extraction scaling on large #ifndef-wrapped headers and large classes', () => {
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
