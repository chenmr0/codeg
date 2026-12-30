import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import {
  decodeSourceBuffer,
  detectSourceEncoding,
  readSourceFile,
  readSourceFileSync,
} from '../src/text-encoding';
import { EXTRACTION_VERSION } from '../src/extraction/extraction-version';
import { buildMacroContext } from '../src/extraction/macro-scan';
import { rustMacroBinaryPath } from '../src/extraction/rust-macros';
import { extractFromSource } from '../src/extraction/tree-sitter';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { ExploreSourceSnapshots } from '../src/mcp/explore-source';
import { ToolHandler } from '../src/mcp/tools';
import { formatRawSourceEvidence, scanRawSourceSnapshot } from '../src/mcp/raw-source-evidence';
import { buildNodeView } from '../src/cli/node-view';
import { loadTimeoutSkipMap, recordTimeoutSkip, TIMEOUT_SKIP_PREFIX } from '../src/extraction/timeout-skip';
import { getCodeGraphDir } from '../src/directory';
import { PortableCoordinator } from '../src/sync/portable/protocol';
import type { QueryBuilder } from '../src/db/queries';

function encodeUtf16Le(text: string, withBom = true): Buffer {
  const body = Buffer.from(text, 'utf16le');
  return withBom ? Buffer.concat([Buffer.from([0xff, 0xfe]), body]) : body;
}

function encodeUtf16Be(text: string, withBom = true): Buffer {
  const le = Buffer.from(text, 'utf16le');
  le.swap16();
  return withBom ? Buffer.concat([Buffer.from([0xfe, 0xff]), le]) : le;
}

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore transient Windows handle release
    }
  }
});

describe('text-encoding: UTF-16 / UTF-8 detection and decoding', () => {
  it('preserves UTF-8 (with and without BOM) verbatim', () => {
    expect(decodeSourceBuffer(Buffer.alloc(0))).toBe('');
    expect(decodeSourceBuffer(Buffer.from('x', 'utf8'))).toBe('x');

    const plain = '#define FOO 1 // 中文注释 😀\r\n';
    const plainBuf = Buffer.from(plain, 'utf8');
    expect(detectSourceEncoding(plainBuf)).toEqual({ encoding: 'utf-8', bomLength: 0 });
    expect(decodeSourceBuffer(plainBuf)).toBe(plain);

    const utf8BomBuf = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), plainBuf]);
    expect(detectSourceEncoding(utf8BomBuf)).toEqual({ encoding: 'utf-8', bomLength: 0 });
    expect(decodeSourceBuffer(utf8BomBuf)).toBe('\uFEFF' + plain);
  });

  it('decodes UTF-16 LE with BOM and strips the BOM', () => {
    const text = '#ifndef DEMO_H\r\n#define DEMO_H\r\n/* 中文注释 😀 */\r\n#define VAL 42\r\n#endif\r\n';
    const buf = encodeUtf16Le(text, true);
    expect(detectSourceEncoding(buf)).toEqual({ encoding: 'utf-16le', bomLength: 2 });
    expect(decodeSourceBuffer(buf)).toBe(text);

    // BOM-only buffer decodes to empty string cleanly
    expect(decodeSourceBuffer(Buffer.from([0xff, 0xfe]))).toBe('');
  });

  it('decodes UTF-16 BE with BOM and strips the BOM', () => {
    const text = '#define BE_VAL 123\n/* 字节序测试 */\n';
    const buf = encodeUtf16Be(text, true);
    expect(detectSourceEncoding(buf)).toEqual({ encoding: 'utf-16be', bomLength: 2 });
    expect(decodeSourceBuffer(buf)).toBe(text);

    expect(decodeSourceBuffer(Buffer.from([0xfe, 0xff]))).toBe('');
  });

  it('decodes BOM-less UTF-16 LE and UTF-16 BE source files (including CJK-heavy banners)', () => {
    const asciiText = '#ifndef NO_BOM_H\r\n#define NO_BOM_H\r\n#define M1 1\r\n#endif\r\n';
    const leNoBom = encodeUtf16Le(asciiText, false);
    const beNoBom = encodeUtf16Be(asciiText, false);
    expect(detectSourceEncoding(leNoBom)).toEqual({ encoding: 'utf-16le', bomLength: 0 });
    expect(decodeSourceBuffer(leNoBom)).toBe(asciiText);
    expect(detectSourceEncoding(beNoBom)).toEqual({ encoding: 'utf-16be', bomLength: 0 });
    expect(decodeSourceBuffer(beNoBom)).toBe(asciiText);

    // CJK-heavy comment header (~8% ASCII, invalid UTF-8 bytes) without BOM
    const cjkHeavy = '/* ' + '系统配置与模块错误码定义说明文字'.repeat(20) + ' */\n#define CN_MACRO 1\n';
    const cjkLe = encodeUtf16Le(cjkHeavy, false);
    const cjkBe = encodeUtf16Be(cjkHeavy, false);
    expect(detectSourceEncoding(cjkLe)).toEqual({ encoding: 'utf-16le', bomLength: 0 });
    expect(decodeSourceBuffer(cjkLe)).toBe(cjkHeavy);
    expect(detectSourceEncoding(cjkBe)).toEqual({ encoding: 'utf-16be', bomLength: 0 });
    expect(decodeSourceBuffer(cjkBe)).toBe(cjkHeavy);
  });

  it('does not falsely classify UTF-32, binary structs, single-NUL UTF-8, or non-UTF-8 bytes as UTF-16', () => {
    // UTF-32 LE BOM (`FF FE 00 00`)
    const utf32Le = Buffer.from([0xff, 0xfe, 0x00, 0x00, 0x41, 0x00, 0x00, 0x00]);
    expect(detectSourceEncoding(utf32Le).encoding).toBe('utf-8');

    // UTF-32 BE (`00 00 00 41 ...`)
    const utf32Be = Buffer.from([0x00, 0x00, 0x00, 0x41, 0x00, 0x00, 0x00, 0x42]);
    expect(detectSourceEncoding(utf32Be).encoding).toBe('utf-8');

    // Zero-padded binary 32-bit integers
    const binaryInts = Buffer.from([1, 0, 0, 0, 2, 0, 0, 0, 3, 0, 0, 0, 4, 0, 0, 0]);
    expect(detectSourceEncoding(binaryInts).encoding).toBe('utf-8');

    // Valid UTF-8 containing one embedded NUL byte
    const singleNul = Buffer.from('#define LONG_MACRO_NAME "a\0b"\n', 'utf8');
    expect(detectSourceEncoding(singleNul).encoding).toBe('utf-8');
    expect(decodeSourceBuffer(singleNul)).toBe('#define LONG_MACRO_NAME "a\0b"\n');

    // Invalid UTF-8 byte without NUL (e.g. Latin-1 / GBK byte 0xFF)
    const invalidUtf8 = Buffer.from([35, 100, 101, 102, 105, 110, 101, 32, 78, 32, 255]);
    expect(detectSourceEncoding(invalidUtf8).encoding).toBe('utf-8');

    // Odd-length NUL-containing buffer without BOM
    const oddBuf = Buffer.from([0x41, 0x00, 0x42, 0x00, 0x43]);
    expect(detectSourceEncoding(oddBuf).encoding).toBe('utf-8');
  });

  it('supports sync and async disk readers identically', async () => {
    const dir = makeTempDir('cg-enc-io-');
    const file = path.join(dir, 'sample.h');
    const text = '#define SAMPLE_OK 1\r\n';
    fs.writeFileSync(file, encodeUtf16Le(text, true));
    expect(readSourceFileSync(file)).toBe(text);
    expect(await readSourceFile(file)).toBe(text);
  });
});

describe('UTF-16 LE/BE end-to-end indexing, fast path, sync, and queries', () => {
  it.each(['LE', 'BE'])('renders readable source for single, mixed and pinned UTF-16 %s explore queries', async order => {
    const encode = order === 'LE' ? encodeUtf16Le : encodeUtf16Be;
    const dir = makeTempDir('cg-utf16-explore-');
    const source = 'int helperReview(void) { return 13579; }\r\nint callerReview(void) { return helperReview(); }\r\n';
    const file = path.join(dir, 'demo.c');
    fs.writeFileSync(file, encode(source));
    const cg = await CodeGraph.init(dir, { index: true });
    try {
      // Force the mtime-mismatch hash check without changing the indexed bytes.
      const future = new Date(Date.now() + 5000);
      fs.utimesSync(file, future, future);
      for (const query of ['helperReview', 'helperReview callerReview', 'demo.c callerReview']) {
        const result = await new ToolHandler(cg).execute('explore', { query, maxFiles: 2 });
        const text = result.content.map(c => c.text).join('\n');
        expect(text, query).not.toMatch(/[\0\uFFFD]/);
        expect(text, query).toContain('return 13579;');
      }
    } finally {
      cg.close();
      await cg.whenIdle();
    }
  }, 30_000);

  it.each(['node', 'ripgrep'])('handles CJK zero bytes and reports uncertain encodings conservatively (%s)', async backend => {
    const dir = makeTempDir('cg-utf16-cjk-');
    // U+4E00 has a zero low byte, on the opposite side from ASCII syntax.
    const source = '/* ' + '第一次初始化。统一处理。\n'.repeat(20) + '*/\n#define REVIEW_TOKEN 1\n';
    const bytes = [encodeUtf16Le(source, false), encodeUtf16Be(source, false), Buffer.from('// plain\n')];
    const files = bytes.map((buf, i) => {
      const name = 'src' + i + '.h';
      fs.writeFileSync(path.join(dir, name), buf);
      return { path: name, size: buf.length };
    });
    const task = {
      projectRoot: dir, files, backend, timeoutMs: 8000, maxScannedBytes: 100_000, omittedQueries: 0,
      specs: [{ label: 'REVIEW_TOKEN', needle: 'REVIEW_TOKEN' }],
    };
    const report = await scanRawSourceSnapshot(task);
    expect(report.states[0]?.matchingLines).toBe(2);
    expect(formatRawSourceEvidence(report)).not.toContain('CONFIRMED_ABSENT');
    for (const buf of bytes.slice(0, 2)) expect(decodeSourceBuffer(buf)).toBe(source);
    const longBanner = '/* ' + '一'.repeat(3000) + ' */\n#define REVIEW_TOKEN 1\n';
    for (const encode of [encodeUtf16Le, encodeUtf16Be]) {
      expect(decodeSourceBuffer(encode(longBanner, false))).toBe(longBanner);
    }

    const truncated = bytes[0]!.subarray(0, -1);
    fs.writeFileSync(path.join(dir, 'bad.h'), truncated);
    const partial = await scanRawSourceSnapshot({
      ...task, files: [...files, { path: 'bad.h', size: truncated.length }],
      specs: [{ label: 'absent', needle: 'absent' }, { label: 'scoped', needle: 'absent', path: 'src2.h' }],
    });
    const message = formatRawSourceEvidence(partial);
    expect(message).toMatch(/absent.*INCONCLUSIVE/);
    expect(message).toMatch(/scoped.*CONFIRMED_ABSENT/);
  });

  it('indexes a 90KB UTF-16 LE pure-macro header via fast path without 30s timeout', async () => {
    const dir = makeTempDir('cg-utf16-macro-e2e-');
    let header = '#ifndef _ERR_CODES_H\r\n#define _ERR_CODES_H\r\n\r\n';
    for (let i = 0; i < 1500; i++) {
      header += `#define ERR_CODE_${String(i).padStart(4, '0')} 0x${i.toString(16).padStart(4, '0')}\r\n`;
    }
    header += '\r\n#endif\r\n';

    // Include a sibling 1-letter bodyless macro (`#define E`) that previously
    // amplified the UTF-16 LE misread past the 30s hard-kill parse timeout.
    fs.writeFileSync(path.join(dir, 'common.h'), '#ifndef _COMMON_H\n#define _COMMON_H\n#define E\n#endif\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'err_codes.h'), encodeUtf16Le(header, true));

    const cg = await CodeGraph.init(dir);
    try {
      const started = Date.now();
      const result = await cg.indexAll();
      const elapsedMs = Date.now() - started;

      expect(result.success).toBe(true);
      expect(result.complete).toBe(true);
      expect(result.filesErrored).toBe(0);
      expect(result.filesIndexed).toBe(2);
      expect(elapsedMs).toBeLessThan(15_000);
      expect(result.errors.some((e) => e.filePath === 'err_codes.h' && e.code === 'skipped_macro_data_header')).toBe(true);
      expect(result.errors.some((e) => e.severity === 'error')).toBe(false);

      const errNodes = cg.getNodesInFile('err_codes.h').filter((n) => n.kind === 'macro');
      expect(errNodes.length).toBe(1501); // _ERR_CODES_H + 1500 ERR_CODE_*
      expect(errNodes.some((n) => n.name === 'ERR_CODE_0000')).toBe(true);
      expect(errNodes.some((n) => n.name === 'ERR_CODE_1499')).toBe(true);

      // Explore source snapshot verifies contentHash against decoded text cleanly.
      const snapshot = new ExploreSourceSnapshots(cg).get('err_codes.h');
      expect(snapshot.status).toBe('fresh');
      expect(snapshot.content).toContain('#define ERR_CODE_0000 0x0000');
      expect(snapshot.content).not.toContain('\0');

      // Touching mtime without editing bytes must keep sync a no-op (hash matches).
      const future = new Date(Date.now() + 5_000);
      fs.utimesSync(path.join(dir, 'err_codes.h'), future, future);
      const noopSync = await cg.sync();
      expect(noopSync.filesModified).toBe(0);
      expect(noopSync.filesAdded).toBe(0);
      expect(noopSync.filesErrored ?? 0).toBe(0);

      // Editing the UTF-16 LE file and syncing picks up the new macro.
      const updated = header.replace('#endif', '#define ERR_CODE_NEW 0x9999\r\n#endif');
      fs.writeFileSync(path.join(dir, 'err_codes.h'), encodeUtf16Le(updated, true));
      const editSync = await cg.sync();
      expect(editSync.filesModified).toBe(1);
      expect(editSync.filesErrored ?? 0).toBe(0);
      expect(cg.getNodesInFile('err_codes.h').some((n) => n.name === 'ERR_CODE_NEW')).toBe(true);
    } finally {
      await cg.close();
    }
  }, 30_000);

  it('handles BOM-less UTF-16 LE and UTF-16 BE headers, C++ detection, macro scan, and CLI node view', async () => {
    const dir = makeTempDir('cg-utf16-cpp-');
    const cppHeader = [
      '/* 中文注释: 业务服务头文件 */',
      '#pragma once',
      'namespace demo {',
      'class Widget {',
      'public:',
      '  int compute(const int& value = 1);',
      '};',
      '} // namespace demo',
      '',
    ].join('\r\n');

    let beMacros = '#ifndef BE_H\n#define BE_H\n';
    for (let i = 0; i < 25; i++) beMacros += `#define BE_M${i} ${i}\n`;
    beMacros += '#endif\n';

    fs.writeFileSync(path.join(dir, 'widget.h'), encodeUtf16Le(cppHeader, false));
    fs.writeFileSync(path.join(dir, 'be_macros.h'), encodeUtf16Be(beMacros, true));

    // Macro scan sees macros from UTF-16 LE/BE files.
    const macroCtx = await buildMacroContext(dir, ['widget.h', 'be_macros.h']);
    expect(macroCtx.names.has('BE_M0')).toBe(true);
    expect(macroCtx.names.has('BE_M24')).toBe(true);

    const cg = await CodeGraph.init(dir);
    try {
      const res = await cg.indexAll();
      expect(res.success).toBe(true);
      expect(res.filesErrored).toBe(0);

      // widget.h was correctly detected as C++ (not degraded to C).
      const widgetFile = cg.getFile('widget.h');
      expect(widgetFile?.language).toBe('cpp');

      const widgetNodes = cg.getNodesInFile('widget.h');
      expect(widgetNodes.some((n) => n.kind === 'class' && n.name === 'Widget')).toBe(true);
      expect(widgetNodes.some((n) => n.kind === 'method' && n.name === 'compute')).toBe(true);

      // be_macros.h hit fast path and extracted all 26 macros.
      const beNodes = cg.getNodesInFile('be_macros.h').filter((n) => n.kind === 'macro');
      expect(beNodes.length).toBe(26);

      // CLI node-view reads clean UTF-16 LE source without NUL garbage.
      const view = await buildNodeView(cg, { file: 'widget.h' });
      expect(view.text).toContain('class Widget');
      expect(view.text).toContain('中文注释');
      expect(view.text).not.toContain('\0');
    } finally {
      await cg.close();
    }
  }, 30_000);

  it('invalidates pre-fix v52 timeout-skip records for UTF-16 headers', async () => {
    expect(EXTRACTION_VERSION).toBeGreaterThanOrEqual(53);

    const dir = makeTempDir('cg-utf16-skip-inval-');
    fs.writeFileSync(path.join(dir, 'ok.c'), 'int ok_fn(void) { return 0; }\n', 'utf8');
    const cg = await CodeGraph.init(dir);
    await cg.indexAll();
    await cg.close();

    // Add a UTF-16 LE header and simulate a pre-fix v52 sync-timeout-skip record
    // left behind by an older engine that hung for 30s on it.
    let legacyHeader = '#ifndef _LEGACY_UTF16_H\r\n#define _LEGACY_UTF16_H\r\n';
    for (let i = 0; i < 30; i++) legacyHeader += `#define LEGACY_M_${i} ${i}\r\n`;
    legacyHeader += '#endif\r\n';
    const legacyPath = path.join(dir, 'legacy_utf16.h');
    fs.writeFileSync(legacyPath, encodeUtf16Le(legacyHeader, true));
    const st = fs.statSync(legacyPath);

    const raw = CodeGraph.openPortableRaw(
      dir,
      new PortableCoordinator(getCodeGraphDir(dir)).active,
      false,
    );
    try {
      const queries = (raw as unknown as { queries: QueryBuilder }).queries;
      queries.setMetadata(
        `${TIMEOUT_SKIP_PREFIX}legacy_utf16.h`,
        JSON.stringify({
          version: '52',
          size: st.size,
          mtimeMs: Math.floor(st.mtimeMs),
          contentHash: 'a'.repeat(64),
          message: 'Parse timed out after 30000ms',
        }),
      );
      expect(loadTimeoutSkipMap(queries).has('legacy_utf16.h')).toBe(false);
    } finally {
      await raw.close();
    }

    // Subsequent sync must NOT skip legacy_utf16.h — it indexes it cleanly.
    const reopened = await CodeGraph.open(dir);
    try {
      const syncRes = await reopened.sync();
      expect(syncRes.filesAdded).toBe(1);
      expect(syncRes.filesErrored ?? 0).toBe(0);
      const macros = reopened.getNodesInFile('legacy_utf16.h').filter((n) => n.kind === 'macro');
      expect(macros.length).toBe(31);
    } finally {
      await reopened.close();
    }
  }, 30_000);

  it('clears stale sync_file_failed and timeout-skip when a UTF-16 LE file matches its indexed V1 hash', async () => {
    const dir = makeTempDir('cg-utf16-sync-recover-');
    const fileV1 = '#ifndef _STABLE_H\r\n#define _STABLE_H\r\nint stable_utf16_v1(void) { return 1; }\r\n#endif\r\n';
    const filePath = path.join(dir, 'stable.h');
    fs.writeFileSync(filePath, encodeUtf16Le(fileV1, true));

    const facade = CodeGraph.initSync(dir);
    await facade.indexAll();
    await facade.resolveReferences();
    facade.close();
    await facade.whenIdle();

    const cg = CodeGraph.openPortableRaw(
      dir,
      new PortableCoordinator(getCodeGraphDir(dir)).active,
      false,
    );
    try {
      const q = (cg as unknown as { queries: QueryBuilder }).queries;
      const stV1 = fs.statSync(filePath);
      recordTimeoutSkip(q, 'stable.h', stV1, fileV1, 'Parse timed out after 1000ms');
      q.applyMetadataChanges({
        index_sync_failure_baseline: 'complete',
        index_completeness: 'incomplete',
        index_diagnostics: JSON.stringify([
          { code: 'sync_file_failed', severity: 'error', filePath: 'stable.h', message: 'Parse timed out after 1000ms' },
        ]),
      });

      const syncSame = await cg.sync({ adaptive: false });
      expect(syncSame.complete).toBe(true);
      expect(cg.getIndexCompleteness().status).toBe('complete');
      expect(loadTimeoutSkipMap(q).has('stable.h')).toBe(false);
    } finally {
      cg.close();
      await cg.whenIdle();
    }
  }, 30_000);

  it('preserves cross-file declaration-macro recovery from BOM-less UTF-16 LE headers in both TS and Rust macro modes', async () => {
    const nativeBinary = rustMacroBinaryPath();
    const modes: Array<'0' | '1'> = fs.existsSync(nativeBinary) ? ['0', '1'] : ['0'];

    for (const mode of modes) {
      vi.stubEnv('CODEGRAPH_RUST_MACROS', mode);
      if (mode === '1') vi.stubEnv('CODEGRAPH_RUST_MACROS_PATH', nativeBinary);

      const dir = makeTempDir(`cg-utf16-macro-expand-${mode}-`);
      const defsH = '#define DECLARE_API(name) int name(void);\r\n';
      const userCpp = '#include "defs.h"\nDECLARE_API(recovered)\n';
      fs.writeFileSync(path.join(dir, 'defs.h'), encodeUtf16Le(defsH, false));
      fs.writeFileSync(path.join(dir, 'user.cpp'), userCpp, 'utf8');

      const cg = await CodeGraph.init(dir);
      try {
        const res = await cg.indexAll();
        expect(res.success).toBe(true);
        expect(res.filesErrored).toBe(0);
        const recovered = cg.getNodesByName('recovered');
        expect(recovered.length, `mode=${mode}`).toBeGreaterThanOrEqual(1);
      } finally {
        await cg.close();
      }
    }
  }, 30_000);

  it('ripgrep raw-source evidence falls back to Node for BOM-less UTF-16 LE/BE files and never falsely claims CONFIRMED_ABSENT', async () => {
    const dir = makeTempDir('cg-utf16-rg-evidence-');
    const utf8Text = '#define UTF8_ONLY_TOKEN 1\n';
    const leBomText = '#define UTF16_LE_BOM_TOKEN 2\r\n';
    const leNoBomText = '#define UTF16_LE_NOBOM_TOKEN 3\r\n';
    const beNoBomText = '#define UTF16_BE_NOBOM_TOKEN 4\n';

    const utf8Bytes = Buffer.from(utf8Text, 'utf8');
    const leBomBytes = encodeUtf16Le(leBomText, true);
    const leNoBomBytes = encodeUtf16Le(leNoBomText, false);
    const beNoBomBytes = encodeUtf16Be(beNoBomText, false);

    fs.writeFileSync(path.join(dir, 'a_utf8.h'), utf8Bytes);
    fs.writeFileSync(path.join(dir, 'b_le_bom.h'), leBomBytes);
    fs.writeFileSync(path.join(dir, 'c_le_nobom.h'), leNoBomBytes);
    fs.writeFileSync(path.join(dir, 'd_be_nobom.h'), beNoBomBytes);

    const files = [
      { path: 'a_utf8.h', size: utf8Bytes.length },
      { path: 'b_le_bom.h', size: leBomBytes.length },
      { path: 'c_le_nobom.h', size: leNoBomBytes.length },
      { path: 'd_be_nobom.h', size: beNoBomBytes.length },
    ];

    // 1. Mixed UTF-8 + BOM UTF-16 + BOM-less UTF-16 LE/BE with ripgrep backend:
    //    must find matches inside BOM-less UTF-16 LE & BE via hybrid Node fallback.
    const mixedReport = await scanRawSourceSnapshot({
      projectRoot: dir,
      files,
      specs: [
        { label: 'UTF16_LE_BOM_TOKEN', needle: 'UTF16_LE_BOM_TOKEN', mode: 'identifier' },
        { label: 'UTF16_LE_NOBOM_TOKEN', needle: 'UTF16_LE_NOBOM_TOKEN', mode: 'identifier' },
        { label: 'UTF16_BE_NOBOM_TOKEN', needle: 'UTF16_BE_NOBOM_TOKEN', mode: 'identifier' },
      ],
      omittedQueries: 0,
      timeoutMs: 8_000,
      maxScannedBytes: 512 * 1024 * 1024,
      backend: 'ripgrep',
    });
    expect(mixedReport.backend).toBe('hybrid');
    expect(mixedReport.totalScannedFiles).toBe(4);
    expect(mixedReport.states.map((s) => s.matchingLines)).toEqual([1, 1, 1]);
    const mixedFormatted = formatRawSourceEvidence(mixedReport);
    expect(mixedFormatted).toContain('UTF16_LE_NOBOM_TOKEN');
    expect(mixedFormatted).toContain('UTF16_BE_NOBOM_TOKEN');
    expect(mixedFormatted).not.toContain('CONFIRMED_ABSENT');

    // 2. When ALL target files are BOM-less UTF-16, ripgrep delegates cleanly to Node.
    const allNoBomReport = await scanRawSourceSnapshot({
      projectRoot: dir,
      files: [
        { path: 'c_le_nobom.h', size: leNoBomBytes.length },
        { path: 'd_be_nobom.h', size: beNoBomBytes.length },
      ],
      specs: [{ label: 'UTF16_LE_NOBOM_TOKEN', needle: 'UTF16_LE_NOBOM_TOKEN', mode: 'identifier' }],
      omittedQueries: 0,
      timeoutMs: 8_000,
      maxScannedBytes: 512 * 1024 * 1024,
      backend: 'ripgrep',
    });
    expect(allNoBomReport.backend).toBe('node');
    expect(allNoBomReport.totalScannedFiles).toBe(2);
    expect(allNoBomReport.states[0]?.matchingLines).toBe(1);
    expect(formatRawSourceEvidence(allNoBomReport)).not.toContain('CONFIRMED_ABSENT');

    // 3. Truly absent needle across UTF-8 + BOM-less UTF-16 LE/BE scans all 4 files
    //    before emitting CONFIRMED_ABSENT.
    const absentReport = await scanRawSourceSnapshot({
      projectRoot: dir,
      files,
      specs: [{ label: 'GENUINELY_MISSING_SYMBOL_XYZ', needle: 'GENUINELY_MISSING_SYMBOL_XYZ', mode: 'identifier' }],
      omittedQueries: 0,
      timeoutMs: 8_000,
      maxScannedBytes: 512 * 1024 * 1024,
      backend: 'ripgrep',
    });
    expect(absentReport.backend).toBe('hybrid');
    expect(absentReport.totalScannedFiles).toBe(4);
    expect(absentReport.states[0]?.matchingLines).toBe(0);
    expect(formatRawSourceEvidence(absentReport)).toContain('CONFIRMED_ABSENT');
  });

  it('tracks hybrid Node fallback byte budget independently of ripgrep bytes and accounts raw UTF-16 byte lengths', async () => {
    const dir = makeTempDir('cg-utf16-rg-budget-');
    // 120-byte UTF-8 file scanned by ripgrep + 30-byte BOM-less UTF-16 LE file
    // scanned by Node fallback (15 ASCII chars * 2 bytes = 30 bytes).
    const utf8Text = '// ' + 'x'.repeat(116) + '\n';
    const utf16Text = '#define HIT 1\r\n';
    const utf8Bytes = Buffer.from(utf8Text, 'utf8');
    const utf16Bytes = encodeUtf16Le(utf16Text, false);
    expect(utf8Bytes.length).toBe(120);
    expect(utf16Bytes.length).toBe(30);

    fs.writeFileSync(path.join(dir, 'big_utf8.h'), utf8Bytes);
    fs.writeFileSync(path.join(dir, 'small_utf16.h'), utf16Bytes);

    // 1. Hybrid mode with Node budget = 30 bytes: ripgrep's 120 bytes must NOT
    //    exhaust the Node fallback budget for the 30-byte UTF-16 file.
    const hybridReport = await scanRawSourceSnapshot({
      projectRoot: dir,
      files: [
        { path: 'big_utf8.h', size: utf8Bytes.length },
        { path: 'small_utf16.h', size: utf16Bytes.length },
      ],
      specs: [{ label: 'HIT', needle: 'HIT', mode: 'identifier' }],
      omittedQueries: 0,
      timeoutMs: 8_000,
      maxScannedBytes: 30,
      backend: 'ripgrep',
    });
    expect(hybridReport.backend).toBe('hybrid');
    expect(hybridReport.budgetReached).toBe(false);
    expect(hybridReport.totalScannedFiles).toBe(2);
    expect(hybridReport.totalScannedBytes).toBe(150);
    expect(hybridReport.states[0]?.matchingLines).toBe(1);
    expect(formatRawSourceEvidence(hybridReport)).not.toContain('INCONCLUSIVE');

    // 2. Node byte accounting uses raw on-disk byte length (not shrunk decoded
    //    UTF-8 length): two 40-byte UTF-16 files under a 60-byte budget stop
    //    after the first file with budgetReached = true.
    const fortyA = encodeUtf16Le('#define AAA_40 123\r\n', false);
    const fortyB = encodeUtf16Le('#define BBB_40 456\r\n', false);
    expect(fortyA.length).toBe(40);
    expect(fortyB.length).toBe(40);
    fs.writeFileSync(path.join(dir, 'forty_a.h'), fortyA);
    fs.writeFileSync(path.join(dir, 'forty_b.h'), fortyB);

    const budgetReport = await scanRawSourceSnapshot({
      projectRoot: dir,
      files: [
        { path: 'forty_a.h', size: fortyA.length },
        { path: 'forty_b.h', size: fortyB.length },
      ],
      specs: [{ label: 'BBB_40', needle: 'BBB_40', mode: 'identifier' }],
      omittedQueries: 0,
      timeoutMs: 8_000,
      maxScannedBytes: 60,
      backend: 'node',
    });
    expect(budgetReport.budgetReached).toBe(true);
    expect(budgetReport.totalScannedFiles).toBe(1);
    expect(budgetReport.totalScannedBytes).toBe(40);
    expect(formatRawSourceEvidence(budgetReport)).toContain('INCONCLUSIVE');
    expect(formatRawSourceEvidence(budgetReport)).not.toContain('CONFIRMED_ABSENT');
  });
});

describe('tree-sitter ERROR-tree linear traversal guard', () => {
  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['c']);
  });

  it('avoids O(k^2) TS extraction blowup even on a giant flat ERROR tree', () => {
    // Feed raw NUL-interleaved bytes directly into extractFromSource (bypassing
    // disk decoding) to simulate any malformed/corrupted file that produces a
    // single flat ERROR node with ~25k children. Before switching child(i)/
    // namedChild(i) to children/namedChildren, primaryExtractionMs alone took
    // ~3.8s and measureParseDamage added ~1.3s at this size.
    let raw = '#ifndef _H\r\n#define _H\r\n';
    for (let i = 0; i < 1000; i++) {
      raw += `#define CONST_${String(i).padStart(4, '0')} (0x${i.toString(16).padStart(4, '0')}U)\r\n`;
    }
    raw += '#endif\r\n';
    const nulGarbled = encodeUtf16Le(raw, true).toString('utf8');

    const result = extractFromSource('corrupt.h', nulGarbled, 'c');
    expect(result.nodes.length).toBeGreaterThanOrEqual(1);
    expect(result.timings?.primaryExtractionMs ?? 0).toBeLessThan(1_500);
  });
});
