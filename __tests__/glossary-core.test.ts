import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  buildHarnessArgs,
  classifyStem,
  clearGlossaryCache,
  createGlossaryLLMProvider,
  detectUnsupportedHarnessFlags,
  expandQueryWithGlossary,
  extractJsonFromLLMText,
  isLikelyEnglishTypo,
  isNoiseToken,
  LLMTimeoutError,
  loadRepoGlossary,
  matchQueryAgainstGlossary,
  normalizeRelevance,
  parseGlossaryYaml,
  resolveCliBinary,
  resolveHarnessBinary,
  RoninSplitter,
  runSubprocessWithStdin,
  serializeGlossaryYaml,
  splitIdentifierStage1,
  tokenizeIdentifier,
  verifyAbbreviationExpansion,
  type ScopedGlossaryDocument,
} from '../src/glossary';
import {
  formatGlossaryQueryNote,
  getStaticTools,
  getStaticToolsForRoot,
  readGlossaryNoteFromManifest,
  tools as mcpStaticTools,
} from '../src/mcp/tools';

describe('Glossary Tokenizer (Stage 1 typos + Stage 2 Ronin + nostril filter)', () => {
  it('splits snake_case, CamelCase, acronym boundaries, and strips C typedef suffixes', () => {
    const t1 = splitIdentifierStage1('First10HTMLTokens').map(t => t.stem);
    expect(t1).toEqual(['first', 'html', 'tokens']);

    const t2 = splitIdentifierStage1('amf_ue_s1ap_id_t').map(t => t.stem);
    expect(t2).toEqual(['amf', 'ue', 's1ap', 'id']);

    const t3 = splitIdentifierStage1('OGS_NAS_5GS_PDU_SESSION_EST_REQ');
    expect(t3.map(t => t.stem)).toEqual(['ogs', 'nas', '5gs', 'pdu', 'session', 'est', 'req']);
    expect(t3.every(t => t.wasUppercase)).toBe(true);

    const t4 = splitIdentifierStage1('upf_n4_f_seid_hash_s').map(t => t.stem);
    expect(t4).toEqual(['upf', 'n4', 'seid', 'hash']);
  });

  it('filters hex literals, hashes, pure digits, keywords, and gibberish', () => {
    const t = splitIdentifierStage1('val_0xDEADBEEF_a1b2c3d4_uint32_t').map(x => x.stem);
    expect(t).toEqual(['val']);
    expect(isNoiseToken('deadbeef01')).toBe(true);
    expect(isNoiseToken('xxxx')).toBe(true);
    expect(isNoiseToken('uint64')).toBe(true);
    expect(isNoiseToken('arg1')).toBe(true);
    expect(isNoiseToken('n2')).toBe(false);
    expect(isNoiseToken('5gs')).toBe(false);
  });

  it('rescues short uppercase domain acronyms that collide with English words', () => {
    // Plain lowercase `far`/`ran`/`bar` -> standard English
    expect(classifyStem('far', { uppercaseRatio: 0.0 })).toBe('standard');
    expect(classifyStem('ran', { uppercaseRatio: 0.0 })).toBe('standard');
    // Predominantly uppercase `FAR`/`RAN`/`BAR` -> domain acronym!
    expect(classifyStem('far', { uppercaseRatio: 0.8 })).toBe('domain');
    expect(classifyStem('ran', { uppercaseRatio: 0.7 })).toBe('domain');
    expect(classifyStem('bar', { uppercaseRatio: 0.6 })).toBe('domain');
    // Engineering suffixes stay engineering
    expect(classifyStem('ctx', { uppercaseRatio: 0.1 })).toBe('engineering');
    expect(classifyStem('mgr', { uppercaseRatio: 0.1 })).toBe('engineering');
  });

  it('splits unseparated glued compounds via corpus-trained Ronin DP without over-splitting real words', () => {
    const corpusFreq = new Map<string, number>([
      ['scell', 45],
      ['act', 60],
      ['pwr', 40],
      ['ctrl', 55],
      ['smf', 80],
      ['ctx', 90],
      ['nas', 70],
      ['msg', 85],
      ['pdu', 75],
      ['est', 50],
      ['scellact', 4],
      ['pwrctrl', 5],
      ['smfctx', 3],
      ['nasmsg', 4],
      ['pduest', 3],
    ]);
    const ronin = new RoninSplitter(corpusFreq);

    expect(ronin.split('scellact')).toEqual(['scell', 'act']);
    expect(ronin.split('pwrctrl')).toEqual(['pwr', 'ctrl']);
    expect(ronin.split('smfctx')).toEqual(['smf', 'ctx']);
    expect(ronin.split('nasmsg')).toEqual(['nas', 'msg']);
    expect(ronin.split('pduest')).toEqual(['pdu', 'est']);

    // Standard words must NOT be over-split
    expect(ronin.split('handover')).toEqual(['handover']);
    expect(ronin.split('session')).toEqual(['session']);

    // End-to-end tokenizeIdentifier marks compound splits
    const tokens = tokenizeIdentifier('LTE_SCELLACT_REQ', ronin);
    expect(tokens.map(t => t.stem)).toEqual(['lte', 'scell', 'act', 'req']);
    expect(tokens.find(t => t.stem === 'scell')?.fromCompoundSplit).toBe(true);
  });
});

describe('Deterministic Supersequence Post-Condition Verifier (IEEE TSE 2025)', () => {
  it('verifies valid single-word, prefix, acronym, and telecom expansions', () => {
    const validCases: Array<[string, string]> = [
      ['cfg', 'Configuration'],
      ['pwr', 'Power'],
      ['sess', 'Session'],
      ['tbl', 'Table'],
      ['amf', 'Access and Mobility Management Function'],
      ['smf', 'Session Management Function'],
      ['pfcp', 'Packet Forwarding Control Protocol'],
      ['ngap', 'Next Generation Application Protocol'],
      ['nas', 'Non-Access Stratum'],
      ['supi', 'Subscription Permanent Identifier'],
      ['suci', 'Subscription Concealed Identifier'],
      ['guti', 'Globally Unique Temporary Identifier'],
      ['guami', 'Globally Unique AMF Identifier'],
      ['snssai', 'Single Network Slice Selection Assistance Information'],
      ['fteid', 'Fully Qualified Tunnel Endpoint Identifier'],
      ['pkbuf', 'Packet Buffer'],
      ['scell', 'Secondary Cell'],
      ['5gsm', '5G Session Management'],
      ['3gpp', '3rd Generation Partnership Project'],
      ['ogs', 'Open5GS'],
    ];
    for (const [stem, full] of validCases) {
      const res = verifyAbbreviationExpansion(stem, full);
      expect(res.passed, `${stem} -> "${full}" failed: ${res.reason}`).toBe(true);
    }
  });

  it('recognizes standard engineering/telecom phonetic conventions', () => {
    const tx = verifyAbbreviationExpansion('tx', 'Transmit');
    expect(tx.passed).toBe(true);
    expect(tx.status).toBe('conventional');

    const xres = verifyAbbreviationExpansion('xres', 'Expected Response');
    expect(xres.passed).toBe(true);
    expect(xres.status).toBe('conventional');
  });

  it('rejects LLM hallucinations, echo-cheating, and verbose sentences', () => {
    const h1 = verifyAbbreviationExpansion('scell', 'System Control');
    expect(h1.passed).toBe(false);
    expect(h1.status).toBe('needs_review');

    const h2 = verifyAbbreviationExpansion('far', 'Packet Rule');
    expect(h2.passed).toBe(false);

    // Echo-cheating: appending `(XYZ)` in parens must NOT pass supersequence check
    const h3 = verifyAbbreviationExpansion('xyz', 'Packet Router (XYZ)');
    expect(h3.passed).toBe(false);

    // Overly long essay instead of concise English term
    const h4 = verifyAbbreviationExpansion(
      'amf',
      'A module that handles access mobility functions and also manages user registration states across the entire core network',
    );
    expect(h4.passed).toBe(false);
  });
});

describe('Contextive-compatible YAML serializer/parser & LLM JSON extraction', () => {
  it('round-trips a ScopedGlossaryDocument losslessly', () => {
    const doc: ScopedGlossaryDocument = {
      scope: 'src/upf',
      name: 'src/upf',
      domainVisionStatement: 'User Plane Function (UPF) packet forwarding & PFCP rules.',
      paths: ['src/upf/**'],
      scopeAliases: ['upf', '用户面', '用户面功能'],
      terms: [
        {
          stem: 'far',
          name: 'FAR',
          english: 'Forwarding Action Rule',
          zh: '转发动作规则',
          definition: '转发动作规则 (Forwarding Action Rule) — 定义UPF对匹配PDR数据包执行的转发/丢弃/缓存动作。',
          aliases: ['far', 'FAR', 'Forwarding Action Rule', '转发动作规则', '转发规则'],
          category: 'domain',
          verification: 'verified',
          frequency: 38,
          sampleSymbols: ['upf_pfcp_find_far', 'upf_far_t'],
        },
      ],
    };

    const yaml = serializeGlossaryYaml(doc);
    expect(yaml).toContain('contexts:');
    expect(yaml).toContain('domainVisionStatement:');
    expect(yaml).toContain('paths:');

    const parsed = parseGlossaryYaml(yaml, 'src-upf.glossary.yml');
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.scope).toBe('src/upf');
    expect(parsed[0]!.scopeAliases).toEqual(['upf', '用户面', '用户面功能']);
    expect(parsed[0]!.terms).toHaveLength(1);
    expect(parsed[0]!.terms[0]!.stem).toBe('far');
    expect(parsed[0]!.terms[0]!.zh).toBe('转发动作规则');
    expect(parsed[0]!.terms[0]!.verification).toBe('verified');
    expect(parsed[0]!.terms[0]!.sampleSymbols).toEqual(['upf_pfcp_find_far', 'upf_far_t']);
  });

  it('parses hand-authored Contextive YAML without CodeGraph-specific metadata fields', () => {
    const handAuthored = `
contexts:
  - name: "AMF Context"
    domainVisionStatement: "5G AMF"
    paths: ["src/amf/**"]
    terms:
      - name: "GUAMI"
        definition: "Globally Unique AMF Identifier"
        aliases: ["guami", "全局唯一AMF标识"]
`;
    const docs = parseGlossaryYaml(handAuthored);
    expect(docs).toHaveLength(1);
    expect(docs[0]!.scope).toBe('src/amf');
    expect(docs[0]!.terms[0]!.stem).toBe('guami');
    expect(docs[0]!.terms[0]!.aliases).toContain('全局唯一AMF标识');
  });

  it('extracts JSON cleanly from markdown fences and prose wrappers', () => {
    const fenced = 'Here is the result:\n```json\n{"items": [{"stem": "far", "english": "Forwarding Action Rule"}]}\n```\nDone.';
    const parsed = extractJsonFromLLMText(fenced) as { items: Array<{ stem: string }> };
    expect(parsed.items[0]!.stem).toBe('far');
  });

  it('builds verified non-interactive CLI flags for codeagent (CodeAgentCLI), agy, claude, and codex', () => {
    const caArgs = buildHarnessArgs('codeagent', { model: 'MiniMax-M2.5', effort: 'low' });
    expect(caArgs).toEqual([
      '-p', '--output-format', 'text', '--tools=', '--no-session-persistence', '--max-turns', '1',
      '--effort', 'low', '--model', 'MiniMax-M2.5',
    ]);
    // Must never pass --strict-mcp-config, which CodeAgent rejects under enterprise MCP configs
    expect(caArgs).not.toContain('--strict-mcp-config');

    const agyArgs = buildHarnessArgs('agy', { effort: 'low', timeoutMs: 60_000 });
    expect(agyArgs).toEqual([
      '--disable-slash-commands', '--output-format', 'text', '--effort', 'low', '--print-timeout', '60s',
    ]);

    const codexArgs = buildHarnessArgs('codex', { model: 'o4-mini' });
    expect(codexArgs).toEqual(['exec', '--model', 'o4-mini', '-']);

    // Explicit path resolution returns null cleanly for non-existent binary
    expect(resolveHarnessBinary('codeagent', '/nonexistent/path/codeagentcli')).toBeNull();
  });

  it('omits unsupported optional flags in buildHarnessArgs while preserving core and user-requested flags', () => {
    const caNoEffort = buildHarnessArgs('codeagent', {
      model: 'MiniMax-M2.5',
      effort: 'low',
      unsupportedFlags: new Set(['--effort']),
    });
    expect(caNoEffort).toEqual([
      '-p', '--output-format', 'text', '--tools=', '--no-session-persistence', '--max-turns', '1',
      '--model', 'MiniMax-M2.5',
    ]);

    const caLegacy = buildHarnessArgs('codeagent', {
      model: 'MiniMax-M2.5',
      effort: 'low',
      unsupportedFlags: new Set(['--tools=', '--no-session-persistence', '--max-turns', '--effort', '-p', '--model']),
    });
    // Core `-p`, `--output-format text`, and explicit `--model` are never stripped
    expect(caLegacy).toEqual(caNoEffort);

    const agyLegacy = buildHarnessArgs('agy', {
      model: 'gemini',
      effort: 'low',
      timeoutMs: 60_000,
      unsupportedFlags: new Set(['--disable-slash-commands', '--effort', '--print-timeout']),
    });
    expect(agyLegacy).toEqual(['--disable-slash-commands', '--output-format', 'text', '--model', 'gemini']);
  });

  it('detects rejected degradable CLI options across common parser formats without false positives', () => {
    const degradable = ['--tools', '--no-session-persistence', '--max-turns', '--effort'];

    // Commander.js (CodeAgentCLI / Claude Code)
    expect(detectUnsupportedHarnessFlags("error: unknown option '--effort'", degradable)).toEqual(['--effort']);
    expect(detectUnsupportedHarnessFlags("error: unknown option '--tools='", degradable)).toEqual(['--tools']);
    // Cobra / pflag & Go stdlib flag
    expect(detectUnsupportedHarnessFlags('Error: unknown flag: --max-turns', degradable)).toEqual(['--max-turns']);
    expect(detectUnsupportedHarnessFlags('flag provided but not defined: -effort', degradable)).toEqual(['--effort']);
    // Clap & click & yargs & argparse plural
    expect(detectUnsupportedHarnessFlags("error: unexpected argument '--no-session-persistence' found", degradable))
      .toEqual(['--no-session-persistence']);
    expect(detectUnsupportedHarnessFlags('Error: No such option: --effort', degradable)).toEqual(['--effort']);
    expect(detectUnsupportedHarnessFlags('Unknown argument: effort', degradable)).toEqual(['--effort']);
    expect(detectUnsupportedHarnessFlags('unrecognized arguments: --no-session-persistence --effort low', degradable))
      .toEqual(['--no-session-persistence', '--effort']);
    expect(detectUnsupportedHarnessFlags("'--effort' is not a recognized option", degradable)).toEqual(['--effort']);

    // Non-degradable flags and non-option errors must NEVER trigger downgrade
    expect(detectUnsupportedHarnessFlags("error: unknown option '--model'", degradable)).toEqual([]);
    expect(detectUnsupportedHarnessFlags("error: unknown option '-p'", degradable)).toEqual([]);
    expect(detectUnsupportedHarnessFlags('API error: invalid argument value for effort', degradable)).toEqual([]);
    expect(
      detectUnsupportedHarnessFlags('Error: 401 Unauthorized\nUsage: codeagentcli [--effort <level>]', degradable),
    ).toEqual([]);
  });

  it('auto-downgrades unsupported optional CLI flags in HarnessCliProvider, caches them, and stays race-safe under concurrency', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-legacy-cli-'));
    try {
      const makeFakeCli = (name: string, scriptBody: string): string => {
        const jsPath = path.join(tmpDir, `${name}.cjs`);
        fs.writeFileSync(jsPath, scriptBody, 'utf8');
        if (process.platform === 'win32') {
          const cmdPath = path.join(tmpDir, `${name}.cmd`);
          fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`, 'utf8');
          return cmdPath;
        }
        const shPath = path.join(tmpDir, name);
        fs.writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`, 'utf8');
        fs.chmodSync(shPath, 0o755);
        return shPath;
      };

      // 1. Rejecting --effort may trigger a retry, with every execution guard intact.
      const logFile1 = path.join(tmpDir, 'calls-legacy.jsonl');
      const legacyBin = makeFakeCli(
        'legacy-codeagent',
        `const fs = require('fs');
const args = process.argv.slice(2);
const stdin = fs.readFileSync(0, 'utf8').trim();
fs.appendFileSync(${JSON.stringify(logFile1)}, JSON.stringify(args) + '\\n');
if (args.includes('--effort')) {
  process.stderr.write("error: unknown option '--effort'\\n");
  process.exit(1);
}
process.stdout.write(JSON.stringify({ ok: true, prompt: stdin }));
`,
      );

      const notices: string[] = [];
      const provider = createGlossaryLLMProvider({
        provider: 'codeagent',
        llmBin: legacyBin,
        effort: 'low',
        onProgress: (msg) => notices.push(msg),
      })!;

      // First call probes -> drops --effort -> succeeds
      const r1 = await provider.complete('batch-1');
      expect(JSON.parse(r1.text)).toEqual({ ok: true, prompt: 'batch-1' });
      expect(notices).toHaveLength(1);
      expect(notices[0]).toContain('--effort');

      // Second call reuses cached unsupportedFlags -> succeeds on first spawn with no extra notices
      const callsBeforeR2 = fs.readFileSync(logFile1, 'utf8').trim().split('\n').length;
      expect(callsBeforeR2).toBe(2);
      const r2 = await provider.complete('batch-2');
      expect(JSON.parse(r2.text)).toEqual({ ok: true, prompt: 'batch-2' });
      const allCalls = fs.readFileSync(logFile1, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]);
      expect(allCalls).toHaveLength(3);
      expect(allCalls[2]).not.toContain('--effort');
      for (const args of allCalls) {
        expect(args).toEqual(expect.arrayContaining(['-p', '--tools=', '--no-session-persistence', '--max-turns', '1']));
      }
      expect(notices).toHaveLength(1);

      // A mixed diagnostic must not trigger even a partial downgrade.
      for (const [name, guard] of [
        ['codeagent', '--tools'], ['claude', '--no-session-persistence'],
        ['codeagent', '--max-turns'], ['agy', '--disable-slash-commands'],
      ] as const) {
        const log = path.join(tmpDir, guard + '.log');
        const bin = makeFakeCli('reject' + guard, `
require('fs').appendFileSync(${JSON.stringify(log)}, 'x');
process.stderr.write("unknown options: ${guard} --effort");
process.exit(1);`);
        const guarded = createGlossaryLLMProvider({ provider: name, llmBin: bin })!;
        await expect(guarded.complete('first')).rejects.toThrow(guard);
        await expect(guarded.complete('second')).rejects.toThrow(guard);
        expect(fs.readFileSync(log, 'utf8')).toBe('xx');
      }

      // 2. Concurrent calls discovering `--effort` simultaneously must both succeed & log notice only once
      const concurrentBin = makeFakeCli(
        'concurrent-codeagent',
        `const fs = require('fs');
const args = process.argv.slice(2);
const stdin = fs.readFileSync(0, 'utf8').trim();
if (args.includes('--effort')) {
  setTimeout(() => {
    process.stderr.write("error: unknown option '--effort'\\n");
    process.exit(1);
  }, 40);
} else {
  process.stdout.write(JSON.stringify({ prompt: stdin }));
}
`,
      );
      const concNotices: string[] = [];
      const concProvider = createGlossaryLLMProvider({
        provider: 'codeagent',
        llmBin: concurrentBin,
        effort: 'low',
        onProgress: (msg) => concNotices.push(msg),
      })!;
      const [c1, c2] = await Promise.all([
        concProvider.complete('p1'),
        concProvider.complete('p2'),
      ]);
      expect(JSON.parse(c1.text)).toEqual({ prompt: 'p1' });
      expect(JSON.parse(c2.text)).toEqual({ prompt: 'p2' });
      expect(concNotices).toHaveLength(1);
      expect(concNotices[0]).toContain('--effort');

      // 3. Non-degradable explicit `--model` rejection must fail immediately without dropping `--model`
      const logFile3 = path.join(tmpDir, 'calls-model.jsonl');
      const rejectModelBin = makeFakeCli(
        'reject-model',
        `const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile3)}, JSON.stringify(args) + '\\n');
process.stderr.write("error: unknown option '--model'\\n");
process.exit(1);
`,
      );
      const badModelProvider = createGlossaryLLMProvider({
        provider: 'codeagent',
        llmBin: rejectModelBin,
        model: 'custom-model',
        effort: 'low',
      })!;
      await expect(badModelProvider.complete('p3')).rejects.toThrow(/unknown option '--model'/i);
      const modelCalls = fs.readFileSync(logFile3, 'utf8').trim().split('\n');
      expect(modelCalls).toHaveLength(1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe('Glossary Hint Scope-Term Relevance & English Synonym Matching', () => {
  it('ranks query-relevant low-frequency scope terms ahead of high-frequency boilerplate and omits already-matched stems', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-glossary-hint-'));
    try {
      const glossDir = path.join(tmpDir, 'glossaries');
      fs.mkdirSync(glossDir, { recursive: true });
      const doc: ScopedGlossaryDocument = {
        scope: 'lib/pfcp',
        name: 'lib/pfcp',
        domainVisionStatement: 'PFCP library implementing 3GPP TS 29.244 rules (PDR/FAR/QER/URR/BAR).',
        paths: ['lib/pfcp/**'],
        scopeAliases: ['lib/pfcp', 'pfcp', '分组转发控制协议'],
        terms: [
          {
            stem: 'pfcp', name: 'PFCP', english: 'Packet Forwarding Control Protocol', zh: '分组转发控制协议',
            definition: '控制面与用户面之间的 PFCP 协议。', aliases: ['pfcp', '分组转发控制协议'],
            category: 'domain', verification: 'verified', frequency: 1900, sampleSymbols: [],
          },
          {
            stem: 'tlv', name: 'TLV', english: 'Type-Length-Value', zh: '类型-长度-值编码',
            definition: '消息信元编解码格式。', aliases: ['tlv', '类型-长度-值编码'],
            category: 'domain', verification: 'verified', frequency: 1300, sampleSymbols: [],
          },
          {
            stem: 'ies', name: 'IES', english: 'Information Elements', zh: '信息元素集合',
            definition: '分组信元集合。', aliases: ['ies', '信息元素集合'],
            category: 'domain', verification: 'conventional', frequency: 400, sampleSymbols: [],
          },
          {
            stem: 'measurement', name: 'measurement', english: 'Measurement', zh: '测量',
            definition: '流量体积与时延测量。', aliases: ['measurement', '测量'],
            category: 'domain', verification: 'verified', frequency: 300, sampleSymbols: [],
          },
          {
            stem: 'n6', name: 'N6', english: 'N6 Interface', zh: 'N6接口',
            definition: '用户面到数据网络接口。', aliases: ['n6', 'N6接口'],
            category: 'domain', verification: 'conventional', frequency: 200, sampleSymbols: [],
          },
          {
            stem: 'pdr', name: 'PDR', english: 'Packet Detection Rule', zh: '数据包检测规则',
            definition: '匹配入站数据包并关联 FAR/QER/URR 的规则。', aliases: ['pdr', 'Packet Detection Rule', '数据包检测规则'],
            category: 'domain', verification: 'verified', frequency: 94, sampleSymbols: [],
          },
          {
            stem: 'far', name: 'FAR', english: 'Forwarding Action Rule', zh: '转发动作规则',
            definition: '定义转发、丢弃、缓存等动作的规则。', aliases: ['far', 'Forwarding Action Rule', '转发动作规则'],
            category: 'domain', verification: 'verified', frequency: 81, sampleSymbols: [],
          },
          {
            stem: 'bar', name: 'BAR', english: 'Buffering Action Rule', zh: '缓存动作规则',
            definition: '指示用户面在终端空闲期间如何缓存下行数据包的 Buffering Action Rule。',
            aliases: ['bar', 'Buffering Action Rule', '缓存动作规则', '下行数据缓存规则'],
            category: 'domain', verification: 'verified', frequency: 12, sampleSymbols: [],
          },
        ],
      };
      fs.writeFileSync(path.join(glossDir, 'lib-pfcp.glossary.yml'), serializeGlossaryYaml(doc), 'utf8');
      clearGlossaryCache();
      const loaded = loadRepoGlossary(tmpDir);
      expect(loaded).not.toBeNull();

      // 1) English query with base-form synonym `cache` -> connects to `bar` (Buffering Action Rule)
      //    and surfaces remaining `* Rule` terms ahead of high-frequency `tlv`/`ies`, omitting `pfcp`.
      const m1 = matchQueryAgainstGlossary(loaded!, 'PFCP downlink cache rule build');
      expect(m1.domainStems).toContain('bar');
      expect(m1.usedFuzzyFallback).toBe(true);
      const pfcpHint1 = m1.scopeHints.find(h => h.scope === 'lib/pfcp');
      expect(pfcpHint1).toBeDefined();
      const hintStems1 = pfcpHint1!.terms.map(t => t.stem);
      expect(hintStems1).not.toContain('pfcp');
      expect(new Set(hintStems1.slice(0, 2))).toEqual(new Set(['pdr', 'far']));

      // 2) Chinese semi-hit query with unmatched token `寻呼空闲缓存` -> low-frequency `bar`
      //    ranks #1 in Scope terms ahead of 1300-freq `tlv` and 400-freq `ies`!
      const m2 = matchQueryAgainstGlossary(loaded!, 'PFCP 终端空闲缓存策略');
      const pfcpHint2 = m2.scopeHints.find(h => h.scope === 'lib/pfcp');
      expect(pfcpHint2).toBeDefined();
      expect(pfcpHint2!.terms[0]!.stem).toBe('bar');
      expect(pfcpHint2!.terms.map(t => t.stem)).not.toContain('pfcp');

      // 3) Mixed query with literal C++ identifiers must not flag CamelCase/snake_case symbols as Unmatched
      const m3 = matchQueryAgainstGlossary(loaded!, 'PFCP ObPfcpRuleMgr pfcp_build_rule 证书签发');
      expect(m3.unmatchedTokens).toContain('证书签发');
      expect(m3.unmatchedTokens).not.toContain('obpfcprulemgr');
      expect(m3.unmatchedTokens).not.toContain('pfcp_build_rule');

      // 4) Pure code-identifier bag with no CJK stays silent (returns null before DB access)
      const silent = expandQueryWithGlossary(
        loaded!,
        {} as never,
        'ObPfcpRuleMgr pfcp_build_create_bar ObPacketDetectionRule',
      );
      expect(silent).toBeNull();
    } finally {
      clearGlossaryCache();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('filters edit-distance-1 developer typos while preserving real domain terms, inflections, and acronyms', () => {
    const typos = [
      'tenand', 'partitoin', 'tranverse', 'recieve', 'listenner',
      'compeleted', 'inverval', 'threashold', 'acccepted', 'serivce',
      'defult', 'inital', 'maping', 'reclain', 'pricision',
    ];
    for (const w of typos) {
      expect(isLikelyEnglishTypo(w, 0), `expected typo: ${w}`).toBe(true);
      expect(classifyStem(w, { uppercaseRatio: 0 })).toBe('standard');
    }

    const legitimateDomainTerms = [
      'tablet', 'tablets', 'sstable', 'unblock', 'sharding', 'freezer', 'flusher',
      'fetcher', 'merger', 'sorter', 'palf', 'guami', 'scell', 'candi', 'subnet',
      'writev', 'linger', 'compar', 'memtable', 'backfill', 'reconfirm', 'committer',
      'blocksstable',
    ];
    for (const w of legitimateDomainTerms) {
      expect(isLikelyEnglishTypo(w, 0), `must NOT drop domain term: ${w}`).toBe(false);
      expect(classifyStem(w, { uppercaseRatio: 0 })).toBe('domain');
    }

    // Short uppercase acronyms (<= 5 chars) are immune; 6+ char macro typos (e.g. TENAND, INVERVAL) are still caught
    expect(isLikelyEnglishTypo('scell', 1.0)).toBe(false);
    expect(isLikelyEnglishTypo('tenand', 0.8)).toBe(true);
    expect(isLikelyEnglishTypo('inverval', 0.8)).toBe(true);
  });

  it('filters standard English grammatical inflections while keeping domain abbreviations and component nouns', () => {
    for (const inflected of ['alarms', 'collected', 'allocations', 'deregistered', 'transmitted', 'preparation', 'unsuccessful']) {
      expect(classifyStem(inflected, { uppercaseRatio: 0 }), `expected standard inflection: ${inflected}`).toBe('standard');
    }
    for (const domainStem of ['harq', 'reest', 'retx', 'newtx', 'aggr', 'sched', 'rbgmask', 'cqi', 'mcs', 'freezer', 'committer', 'sharding']) {
      expect(classifyStem(domainStem, { uppercaseRatio: 0 }), `must keep domain stem: ${domainStem}`).toBe('domain');
    }
  });

  it('preserves whitespace boundaries in unmatchedTokens and 2-char CJK carve-out guard, and prevents stray sibling scope co-activation', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-glossary-v3-p0-'));
    try {
      const glossDir = path.join(tmpDir, 'glossaries');
      fs.mkdirSync(glossDir, { recursive: true });
      const enbDoc: ScopedGlossaryDocument = {
        scope: 'srsenb',
        name: 'srsenb',
        domainVisionStatement: 'LTE eNodeB MAC scheduler and RRC stack.',
        paths: ['srsenb/**'],
        scopeAliases: ['srsenb', 'enb', '基站'],
        terms: [
          {
            stem: 'mcs', name: 'MCS', english: 'Modulation and Coding Scheme', zh: '链路自适应',
            definition: '下行链路自适应调制编码方案。', aliases: ['mcs', '链路自适应', '调制编码'],
            category: 'domain', verification: 'verified', frequency: 80, sampleSymbols: [],
          },
          {
            stem: 'cqi', name: 'CQI', english: 'Channel Quality Indicator', zh: '信道质量',
            definition: '信道质量指示上报。', aliases: ['cqi', '信道质量'],
            category: 'domain', verification: 'verified', frequency: 90, sampleSymbols: [],
          },
          {
            stem: 'snr', name: 'SNR', english: 'Signal-to-Noise Ratio', zh: '信噪比',
            definition: '上行信噪比估计。', aliases: ['snr', '信噪比', '信道质量'],
            category: 'domain', verification: 'verified', frequency: 70, sampleSymbols: [],
          },
          {
            stem: 'retx', name: 'RETX', english: 'Retransmission TX', zh: '重传',
            definition: '链路重传控制。', aliases: ['retx', '重传'],
            category: 'domain', verification: 'verified', frequency: 50, sampleSymbols: [],
          },
          {
            stem: 'reest', name: 'REEST', english: 'Reestablishment', zh: '重建',
            definition: '无线连接重建流程。', aliases: ['reest', '重建'],
            category: 'domain', verification: 'verified', frequency: 40, sampleSymbols: [],
          },
        ],
      };
      const gnbDoc: ScopedGlossaryDocument = {
        scope: 'srsgnb',
        name: 'srsgnb',
        domainVisionStatement: '5G NR gNodeB scheduler.',
        paths: ['srsgnb/**'],
        scopeAliases: ['srsgnb', 'gnb'],
        terms: [
          {
            stem: 'sched', name: 'SCHED', english: 'Scheduler', zh: '调度',
            definition: '调度器模块。', aliases: ['sched', '调度'],
            category: 'domain', verification: 'verified', frequency: 60, sampleSymbols: [],
          },
        ],
      };
      fs.writeFileSync(path.join(glossDir, 'srsenb.glossary.yml'), serializeGlossaryYaml(enbDoc), 'utf8');
      fs.writeFileSync(path.join(glossDir, 'srsgnb.glossary.yml'), serializeGlossaryYaml(gnbDoc), 'utf8');
      clearGlossaryCache();
      const loaded = loadRepoGlossary(tmpDir)!;

      // 1) Whitespace must NOT be erased across unmatched CJK tokens!
      const m1 = matchQueryAgainstGlossary(loaded, '外环链路自适应 偏移 目标误块率 确认反馈 信道质量 重传 调度');
      expect(m1.unmatchedTokens).not.toContain('外环偏移目标误块率');
      expect(m1.unmatchedTokens).toContain('外环');
      expect(m1.unmatchedTokens).toContain('偏移');
      expect(m1.unmatchedTokens).toContain('目标误块率');

      // 2) Dominant scope (`srsenb` with 4 exact domain stems) must NOT be diluted by single stray sibling `sched [srsgnb]`
      expect(m1.routedScopes).toEqual(['srsenb']);

      // 3) Standalone space-separated 2-char domain term ("重建") must NOT be dropped by 2b carve-out guard!
      const m2 = matchQueryAgainstGlossary(loaded, '轮询重传 状态禁止 重建');
      expect(m2.domainStems).toContain('reest');
      expect(m2.unmatchedTokens).not.toContain('状态禁止重建');
      expect(m2.unmatchedTokens).toContain('状态禁止');

      // 4) YAML round-trip preserves `reviewed: true` and `locked: true`
      const reviewDoc: ScopedGlossaryDocument = {
        ...gnbDoc,
        terms: [{ ...gnbDoc.terms[0]!, reviewed: true, locked: true }],
      };
      const reparsed = parseGlossaryYaml(serializeGlossaryYaml(reviewDoc));
      expect(reparsed[0]!.terms[0]!.reviewed).toBe(true);
      expect(reparsed[0]!.terms[0]!.locked).toBe(true);
    } finally {
      clearGlossaryCache();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('blocks swallowed 2-char domain aliases, mixed-alias suffix false positives, and _global-shadowed scope hijacking', () => {
    // 1) 2-letter standard English prefix (`re`) stays standard when lowercase, rescued only when uppercase (`RE`)
    expect(classifyStem('re', { uppercaseRatio: 0.0, specificity: 1.0 })).toBe('standard');
    expect(classifyStem('re', { uppercaseRatio: 0.8, specificity: 0.9 })).toBe('domain');
    expect(classifyStem('timing', { uppercaseRatio: 0.0, specificity: 1.0 })).toBe('standard');
    expect(classifyStem('used', { uppercaseRatio: 0.5, specificity: 1.0 })).toBe('standard');
    expect(classifyStem('non', { uppercaseRatio: 0.5, specificity: 1.0 })).toBe('standard');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-glossary-span-global-'));
    try {
      const glossDir = path.join(tmpDir, 'glossaries');
      fs.mkdirSync(glossDir, { recursive: true });

      const globalDoc: ScopedGlossaryDocument = {
        scope: '_global',
        name: 'Global',
        domainVisionStatement: 'Shared repo terms.',
        paths: ['**/*'],
        scopeAliases: [],
        terms: [
          {
            stem: 'timer', name: 'TIMER', english: 'Timer', zh: '定时器',
            definition: '通用定时器。', aliases: ['timer', '定时器'],
            category: 'engineering', verification: 'verified', frequency: 500, sampleSymbols: [],
          },
          {
            stem: 'sess', name: 'SESS', english: 'Session', zh: '会话',
            definition: '通用协议会话上下文。', aliases: ['sess', 'Session', '会话'],
            category: 'domain', verification: 'verified', frequency: 395, sampleSymbols: [],
          },
        ],
      };

      const nasDoc: ScopedGlossaryDocument = {
        scope: 'lib/nas',
        name: 'lib/nas',
        domainVisionStatement: '3GPP NAS protocol encoder/decoder.',
        paths: ['lib/nas/**'],
        scopeAliases: ['lib/nas', 'nas', '非接入层'],
        terms: [
          {
            stem: 'timing', name: 'TIMING', english: 'Timing', zh: '定时',
            definition: 'RAN 定时同步 IE。', aliases: ['timing', '定时', '定时同步'],
            category: 'domain', verification: 'verified', frequency: 10, sampleSymbols: [],
          },
        ],
      };

      const amfDoc: ScopedGlossaryDocument = {
        scope: 'src/amf',
        name: 'src/amf',
        domainVisionStatement: '5G Access and Mobility Management Function.',
        paths: ['src/amf/**'],
        scopeAliases: ['src/amf', 'amf'],
        terms: [
          {
            stem: 't3555', name: 'T3555', english: 'Timer T3555', zh: 'T3555配置更新定时器',
            definition: '5GMM 配置更新定时器。',
            aliases: ['t3555', 'T3555配置更新定时器', 'Configuration Update定时器'],
            category: 'domain', verification: 'verified', frequency: 12, sampleSymbols: [],
          },
        ],
      };

      const mmeDoc: ScopedGlossaryDocument = {
        scope: 'src/mme',
        name: 'src/mme',
        domainVisionStatement: '4G MME mobility and paging state machine.',
        paths: ['src/mme/**'],
        scopeAliases: ['src/mme', 'mme'],
        terms: [
          {
            stem: 't3413', name: 'T3413', english: 'Timer T3413', zh: '寻呼定时器',
            definition: 'MME 寻呼超时重传定时器。', aliases: ['t3413', '寻呼定时器'],
            category: 'domain', verification: 'verified', frequency: 15, sampleSymbols: [],
          },
        ],
      };

      const pfcpDoc: ScopedGlossaryDocument = {
        scope: 'lib/pfcp',
        name: 'lib/pfcp',
        domainVisionStatement: 'PFCP rules PDR FAR BAR.',
        paths: ['lib/pfcp/**'],
        scopeAliases: ['lib/pfcp', 'pfcp'],
        terms: [
          {
            stem: 'pdr', name: 'PDR', english: 'Packet Detection Rule', zh: '数据包检测规则',
            definition: '入站报文匹配规则。', aliases: ['pdr', '数据包检测规则'],
            category: 'domain', verification: 'verified', frequency: 94, sampleSymbols: [],
          },
          {
            stem: 'far', name: 'FAR', english: 'Forwarding Action Rule', zh: '转发动作规则',
            definition: '报文转发与缓存动作规则。', aliases: ['far', '转发动作规则'],
            category: 'domain', verification: 'verified', frequency: 81, sampleSymbols: [],
          },
          {
            stem: 'bar', name: 'BAR', english: 'Buffering Action Rule', zh: '缓存动作规则',
            definition: '下行数据缓存动作规则。', aliases: ['bar', '缓存动作规则', '下行数据缓存规则'],
            category: 'domain', verification: 'verified', frequency: 48, sampleSymbols: [],
          },
        ],
      };

      const smfDoc: ScopedGlossaryDocument = {
        scope: 'src/smf',
        name: 'src/smf',
        domainVisionStatement: '5G SMF session management.',
        paths: ['src/smf/**'],
        scopeAliases: ['src/smf', 'smf'],
        terms: [
          {
            stem: 'pdr', name: 'PDR', english: 'Packet Detection Rule', zh: '数据包检测规则',
            definition: 'SMF 下发的数据包检测规则。', aliases: ['pdr', '数据包检测规则'],
            category: 'domain', verification: 'verified', frequency: 25, sampleSymbols: [],
          },
        ],
      };

      const sgwcDoc: ScopedGlossaryDocument = {
        scope: 'src/sgwc',
        name: 'src/sgwc',
        domainVisionStatement: '4G SGW-C gateway control plane.',
        paths: ['src/sgwc/**'],
        scopeAliases: ['src/sgwc', 'sgwc'],
        terms: [
          {
            stem: 'sess', name: 'SESS', english: 'Session', zh: '会话',
            definition: 'SGW-C PDN 会话上下文。', aliases: ['sess', 'Session', '会话'],
            category: 'domain', verification: 'verified', frequency: 34, sampleSymbols: [],
          },
          {
            stem: 'pdr', name: 'PDR', english: 'Packet Detection Rule', zh: '数据包检测规则',
            definition: 'SGW-C 中少量引用的 PDR 规则。', aliases: ['pdr', '数据包检测规则'],
            category: 'domain', verification: 'verified', frequency: 3, sampleSymbols: [],
          },
        ],
      };

      for (const [fname, doc] of [
        ['_global.glossary.yml', globalDoc],
        ['lib-nas.glossary.yml', nasDoc],
        ['src-amf.glossary.yml', amfDoc],
        ['src-mme.glossary.yml', mmeDoc],
        ['lib-pfcp.glossary.yml', pfcpDoc],
        ['src-smf.glossary.yml', smfDoc],
        ['src-sgwc.glossary.yml', sgwcDoc],
      ] as const) {
        fs.writeFileSync(path.join(glossDir, fname), serializeGlossaryYaml(doc), 'utf8');
      }

      clearGlossaryCache();
      const loaded = loadRepoGlossary(tmpDir)!;

      // 2) Swallowed 2-char domain alias "定时" inside "寻呼定时器" must NOT trigger `timing [lib/nas]`
      const qPaging = matchQueryAgainstGlossary(loaded, '寻呼 定时器 重传 最大重试 寻呼失败');
      expect(qPaging.domainStems).toContain('t3413');
      expect(qPaging.domainStems).not.toContain('timing');
      expect(qPaging.domainStems).not.toContain('t3555');
      expect(qPaging.routedScopes).toEqual(['src/mme']);

      // 3) Swallowed 2-char domain alias "定时" inside engineering "定时器" ("建链定时器") must NOT trigger
      //    `timing [lib/nas]` OR bogus mixed-alias fuzzy hit `"Configuration Update定时器" -> t3555 [src/amf]`
      const qTimer = matchQueryAgainstGlossary(loaded, '建链定时器 重连退避');
      expect(qTimer.engineeringStems).toContain('timer');
      expect(qTimer.domainStems).not.toContain('timing');
      expect(qTimer.domainStems).not.toContain('t3555');
      expect(qTimer.routedScopes).not.toContain('lib/nas');
      expect(qTimer.routedScopes).not.toContain('src/amf');

      // 4) Independent occurrence of "定时" outside "定时器" is still preserved
      const qTimingIndependent = matchQueryAgainstGlossary(loaded, '定时器 定时同步');
      expect(qTimingIndependent.domainStems).toContain('timing');

      // 5) `_global`-shadowed `sess` ("会话") in `src/sgwc` must NOT hijack scope routing from `lib/pfcp`,
      //    and `pdr` disambiguates to top-scoring `lib/pfcp` instead of `src/smf`
      const qPfcp = matchQueryAgainstGlossary(loaded, '下行缓存 数据包检测规则 转发动作 会话修改 缓存报文');
      expect(qPfcp.routedScopes[0]).toBe('lib/pfcp');
      expect(qPfcp.routedScopes).not.toContain('src/sgwc');
      expect(qPfcp.matches.find(m => m.stem === 'pdr')?.scope).toBe('lib/pfcp');
    } finally {
      clearGlossaryCache();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('handles Stage-1 telecom mixed-case/plural/versioned acronyms and scale-invariant Ronin splitting at N>=1M', () => {
    // Stage-1 edge cases verified by review (including N3 regressions)
    expect(splitIdentifierStage1('eNodeB').map(t => t.stem)).toEqual(['enodeb']);
    expect(splitIdentifierStage1('gNodeBId').map(t => t.stem)).toEqual(['gnodeb', 'id']);
    expect(splitIdentifierStage1('handleENodeBConfig').map(t => t.stem)).toEqual(['handle', 'enodeb', 'config']);
    expect(splitIdentifierStage1('eNB').map(t => t.stem)).toEqual(['enb']);
    expect(splitIdentifierStage1('gNB').map(t => t.stem)).toEqual(['gnb']);
    expect(splitIdentifierStage1('eNBId').map(t => t.stem)).toEqual(['enb', 'id']);
    expect(splitIdentifierStage1('vCPUCount').map(t => t.stem)).toEqual(['vcpu', 'count']);
    // Hungarian pointer/global prefixes MUST NOT glue onto uppercase acronyms (`pPDU`, `pUE`, `gUE`)
    expect(splitIdentifierStage1('pPDU').map(t => t.stem)).toEqual(['pdu']);
    expect(splitIdentifierStage1('pUE').map(t => t.stem)).toEqual(['ue']);
    expect(splitIdentifierStage1('pFAR').map(t => t.stem)).toEqual(['far']);
    expect(splitIdentifierStage1('gUE').map(t => t.stem)).toEqual(['ue']);
    // Plural & versioned acronyms + protocol prefix boundaries (`S1APIEs`, `GTPv2Msg`, `recv2`, `conv3Layer`)
    expect(splitIdentifierStage1('pdcpPDUs').map(t => t.stem)).toEqual(['pdcp', 'pdus']);
    expect(splitIdentifierStage1('pdcpPDUsCount').map(t => t.stem)).toEqual(['pdcp', 'pdus', 'count']);
    expect(splitIdentifierStage1('S1APIEs').map(t => t.stem)).toEqual(['s1ap', 'ies']);
    expect(splitIdentifierStage1('NGAPIEs').map(t => t.stem)).toEqual(['ngap', 'ies']);
    expect(splitIdentifierStage1('GTPv2Msg').map(t => t.stem)).toEqual(['gtpv2', 'msg']);
    expect(splitIdentifierStage1('TLSv1Auth').map(t => t.stem)).toEqual(['tlsv1', 'auth']);
    expect(splitIdentifierStage1('IPv4Addr').map(t => t.stem)).toEqual(['ipv4', 'addr']);
    expect(splitIdentifierStage1('recv2').map(t => t.stem)).toEqual(['recv']);
    expect(splitIdentifierStage1('conv3Layer').map(t => t.stem)).toEqual(['conv', 'layer']);
    expect(splitIdentifierStage1('HTMLParser').map(t => t.stem)).toEqual(['html', 'parser']);
    expect(splitIdentifierStage1('mSessionCtx').map(t => t.stem)).toEqual(['session', 'ctx']);

    // Ronin scale invariance: must split glued compounds identically at N = 1,000,000+ (OceanBase scale)
    const megaCorpus = new Map<string, number>([
      ['scell', 450],
      ['act', 600],
      ['pwr', 400],
      ['ctrl', 550],
      ['smf', 800],
      ['ctx', 900],
      ['mem', 200],
      ['table', 400],
      ['memtable', 350],
      ['scellact', 4],
      ['pwrctrl', 5],
      ['smfctx', 3],
    ]);
    // Simulate 50,000 other unique stems totaling ~1,000,000 occurrences
    for (let i = 0; i < 50_000; i++) {
      megaCorpus.set(`tok${i}`, 20);
    }
    const megaRonin = new RoninSplitter(megaCorpus);
    expect(megaRonin.split('scellact')).toEqual(['scell', 'act']);
    expect(megaRonin.split('pwrctrl')).toEqual(['pwr', 'ctrl']);
    expect(megaRonin.split('smfctx')).toEqual(['smf', 'ctx']);
    // High-frequency established standalone term must stay unsplit
    expect(megaRonin.split('memtable')).toEqual(['memtable']);
    expect(megaRonin.split('handover')).toEqual(['handover']);
  });

  it('parses YAML block scalars & unknown fields losslessly, rejects corrupt YAML strictly, and gates .contextive/ opt-in', () => {
    const richYaml = `
# Human-edited Contextive file with block scalar, comments, and custom metadata
contexts:
  - name: "src/upf"
    scope: "src/upf"
    owner: "core-team"
    domainVisionStatement: |
      User Plane Function (UPF) subsystem.
      Handles PFCP rules & downlink buffering.
    paths:
      - "src/upf/**"
    scopeAliases:
      - "upf"
      - "用户面"
    terms:
      - name: "FAR"
        stem: "far"
        english: "Forwarding Action Rule"
        zh: "转发动作规则"
        category: "domain"
        verification: "verified"
        reviewed: true
        locked: true
        customTag: "3gpp-29.244"
        definition: |
          转发动作规则（Forwarding Action Rule）。
          控制匹配 PDR 后执行转发、缓存或丢弃。
        aliases:
          - "far"
          - "转发动作规则" # inline comment
`;
    const parsed = parseGlossaryYaml(richYaml, 'rich.glossary.yml');
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.domainVisionStatement).toContain('User Plane Function (UPF) subsystem.');
    expect(parsed[0]!.domainVisionStatement).toContain('Handles PFCP rules & downlink buffering.');
    expect(parsed[0]!.extraFields).toEqual({ owner: 'core-team' });
    const far = parsed[0]!.terms[0]!;
    expect(far.definition).toContain('转发动作规则（Forwarding Action Rule）。');
    expect(far.definition).toContain('控制匹配 PDR 后执行转发、缓存或丢弃。');
    expect(far.definition).not.toBe('|');
    expect(far.reviewed).toBe(true);
    expect(far.locked).toBe(true);
    expect(far.extraFields).toEqual({ customTag: '3gpp-29.244' });

    // Round-trip through serializeGlossaryYaml preserves block definition & unknown fields!
    const roundTripped = parseGlossaryYaml(serializeGlossaryYaml(parsed[0]!), 'rt.glossary.yml');
    expect(roundTripped[0]!.extraFields).toEqual({ owner: 'core-team' });
    expect(roundTripped[0]!.terms[0]!.definition).toBe(far.definition);
    expect(roundTripped[0]!.terms[0]!.extraFields).toEqual({ customTag: '3gpp-29.244' });

    // Corrupt YAML and duplicate mapping keys must throw explicitly (never silently misparse!)
    expect(() => parseGlossaryYaml('contexts:\n  - name: "unclosed\n    terms: [1, 2', 'bad.glossary.yml')).toThrow();
    expect(() => parseGlossaryYaml('just_a_scalar: true', 'missing-contexts.glossary.yml')).toThrow();
    expect(() => parseGlossaryYaml('contexts:\n  - name: "a"\n    name: "b"\n    terms: []\n', 'dup-keys.glossary.yml')).toThrow();

    // `.contextive/` must NOT auto-load unless explicitly opted in, and corrupt files degrade cleanly
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-glossary-contextive-'));
    const prevEnv = process.env.CODEGRAPH_GLOSSARY_LOAD_CONTEXTIVE;
    delete process.env.CODEGRAPH_GLOSSARY_LOAD_CONTEXTIVE;
    try {
      const dataDir = path.join(tmpDir, '.codegraph-wx');
      const projectRoot = path.join(tmpDir, 'repo');
      const contextiveDir = path.join(projectRoot, '.contextive');
      const localGlossDir = path.join(dataDir, 'glossaries');
      fs.mkdirSync(contextiveDir, { recursive: true });
      fs.mkdirSync(localGlossDir, { recursive: true });

      fs.writeFileSync(path.join(contextiveDir, 'repo.glossary.yml'), richYaml, 'utf8');
      // Only `.contextive/` exists -> default loader returns null!
      clearGlossaryCache();
      expect(loadRepoGlossary(dataDir, projectRoot)).toBeNull();

      // Explicit opt-in loads `.contextive/`
      const optedIn = loadRepoGlossary(dataDir, projectRoot, { includeContextive: true });
      expect(optedIn).not.toBeNull();
      expect(optedIn!.documents).toHaveLength(1);

      // When BOTH `.codegraph-wx/glossaries/` and `.contextive/` define `src/upf`,
      // local `.codegraph-wx` wins with ZERO duplicate scopes; corrupt sibling file is safely skipped
      const localDoc: ScopedGlossaryDocument = {
        ...parsed[0]!,
        terms: [{ ...far, zh: '本地优先转发规则', aliases: ['far', '本地优先转发规则'] }],
      };
      fs.writeFileSync(path.join(localGlossDir, 'src-upf.glossary.yml'), serializeGlossaryYaml(localDoc), 'utf8');
      fs.writeFileSync(path.join(localGlossDir, 'broken.glossary.yml'), 'contexts:\n  - name: "broken\n    [bad', 'utf8');
      clearGlossaryCache();
      const merged = loadRepoGlossary(dataDir, projectRoot, { includeContextive: true });
      expect(merged).not.toBeNull();
      expect(merged!.documents.filter(d => d.scope === 'src/upf')).toHaveLength(1);
      expect(merged!.byScope.get('src/upf')!.terms[0]!.zh).toBe('本地优先转发规则');
    } finally {
      if (prevEnv !== undefined) process.env.CODEGRAPH_GLOSSARY_LOAD_CONTEXTIVE = prevEnv;
      else delete process.env.CODEGRAPH_GLOSSARY_LOAD_CONTEXTIVE;
      clearGlossaryCache();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('keeps static MCP explore tool description clean of glossary steering', () => {
    const exploreTool = mcpStaticTools.find(t => t.name === 'explore');
    expect(exploreTool).toBeDefined();
    expect(exploreTool!.description).not.toContain('Chinese');
    expect(exploreTool!.description).not.toContain('glossary');
    expect(exploreTool!.description).toContain('as they appear in the code');
    const queryDesc = (exploreTool!.inputSchema.properties.query as { description: string }).description;
    expect(queryDesc).toContain('Prefer identifiers and abbreviations');
    expect(queryDesc).not.toContain('Chinese');
    expect(queryDesc).not.toContain('glossary');
  });

  it('executes Windows .cmd paths containing spaces cleanly and rejects subprocess timeouts with LLMTimeoutError', async () => {
    if (process.platform === 'win32') {
      const spacedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg batch with spaces '));
      try {
        const cmdPath = path.join(spacedDir, 'echo tool.cmd');
        fs.writeFileSync(cmdPath, '@echo off\r\necho ARG1=%~1\r\nmore\r\n', 'utf8');
        const resolved = resolveCliBinary(cmdPath);
        expect(resolved).not.toBeNull();
        expect(resolved!.isWindowsBatch).toBe(true);
        const res = await runSubprocessWithStdin(
          resolved!.command,
          [...resolved!.prefixArgs, 'hello world'],
          'ping-from-stdin\n',
          { timeoutMs: 5000, useShell: resolved!.useShell, isWindowsBatch: resolved!.isWindowsBatch },
        );
        expect(res.exitCode).toBe(0);
        expect(res.stdout).toContain('ARG1=hello world');
        expect(res.stdout).toContain('ping-from-stdin');
      } finally {
        fs.rmSync(spacedDir, { recursive: true, force: true });
      }
    }

    // Timeout enforcement throws typed LLMTimeoutError promptly
    await expect(
      runSubprocessWithStdin(
        process.execPath,
        ['-e', 'setTimeout(() => {}, 10000)'],
        '',
        { timeoutMs: 250 },
      ),
    ).rejects.toBeInstanceOf(LLMTimeoutError);
  });

  it('serializes compact YAML without redundant name/aliases/sampleSymbols/definition while preserving round-trip and confidence', () => {
    const doc: ScopedGlossaryDocument = {
      scope: 'hert_crsp/mm',
      name: 'hert_crsp/mm',
      domainVisionStatement: '移动性管理模块',
      paths: ['hert_crsp/mm/**'],
      scopeAliases: ['mm', '移动性管理'],
      terms: [
        {
          stem: 'cpr',
          name: 'CPR',
          english: 'Common Public Radio',
          zh: '通用公共无线接口',
          definition: '',
          aliases: ['cpr', 'CPR', 'Common Public Radio', '通用公共无线接口', '前传接口'],
          category: 'domain',
          verification: 'verified',
          confidence: 'high',
          evidence: 'DESIGN.md术语表',
          frequency: 42,
          sampleSymbols: ['cpr_link_init', 'cpr_cfg_t'],
        },
        {
          stem: 'n4',
          name: 'N4',
          english: 'N4 Interface',
          zh: 'N4接口',
          definition: '',
          aliases: ['n4', 'N4接口', 'N4参考点'],
          category: 'domain',
          verification: 'conventional',
          verificationReason: 'Recognized standard/telecom convention: "n4" -> "N4 Interface".',
          confidence: 'high',
          frequency: 35,
        },
        {
          stem: 'zjb',
          name: 'ZJB',
          english: 'ZJB',
          zh: '主控板',
          definition: '',
          aliases: ['zjb', '主控板', '主机板'],
          category: 'domain',
          verification: 'needs_review',
          verificationReason: 'Expansion mismatch.',
          confidence: 'low',
          evidence: '疑似拼音缩写，证据不足',
          frequency: 7,
          sampleSymbols: ['zjb_reset'],
        },
      ],
    };

    const compactYaml = serializeGlossaryYaml(doc, { compact: true });
    // Compact YAML strips redundant term `name`, `sampleSymbols`, empty `definition`, high `confidence`, and duplicate aliases
    expect(compactYaml).not.toContain('sampleSymbols:');
    expect(compactYaml).not.toContain('definition:');
    expect(compactYaml).not.toContain('name: CPR');
    expect(compactYaml).not.toContain('confidence: high');
    expect(compactYaml).toContain('前传接口');
    expect(compactYaml).not.toContain('- cpr\n');
    expect(compactYaml).not.toContain('- Common Public Radio\n');
    // `verificationReason` is omitted for `conventional` (passing) and preserved only for `needs_review` / `unverified`
    expect(compactYaml).not.toContain('Recognized standard/telecom convention');
    expect(compactYaml).toContain('verificationReason: Expansion mismatch.');
    // Low confidence + evidence ARE preserved so reviewers see why a term needs review
    expect(compactYaml).toContain('confidence: low');
    expect(compactYaml).toContain('evidence: 疑似拼音缩写，证据不足');

    // Parsing compact YAML restores full in-memory aliases & keeps empty definition without fabricating one
    const parsed = parseGlossaryYaml(compactYaml, 'hert_crsp-mm.glossary.yml');
    expect(parsed).toHaveLength(1);
    const cpr = parsed[0]!.terms.find(t => t.stem === 'cpr')!;
    expect(cpr.name).toBe('CPR');
    expect(cpr.definition).toBe('');
    expect(cpr.aliases).toEqual(expect.arrayContaining(['cpr', 'Common Public Radio', '通用公共无线接口', '前传接口']));
    const zjb = parsed[0]!.terms.find(t => t.stem === 'zjb')!;
    expect(zjb.confidence).toBe('low');
    expect(zjb.evidence).toBe('疑似拼音缩写，证据不足');

    // Contextive mode (`--emit-in-repo`) preserves `name` and fallback `definition`
    const contextiveYaml = serializeGlossaryYaml(doc, { compact: false, contextiveCompat: true });
    expect(contextiveYaml).toContain('name: CPR');
    expect(contextiveYaml).toContain('definition: 通用公共无线接口 (Common Public Radio)');
  });

  it('down-weights unreviewed low-confidence terms in online glossary matching while respecting reviewed terms', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-glossary-conf-'));
    try {
      const dataDir = path.join(tmpDir, '.codegraph-wx');
      const glossDir = path.join(dataDir, 'glossaries');
      fs.mkdirSync(glossDir, { recursive: true });

      const doc: ScopedGlossaryDocument = {
        scope: 'hert_crsp/mm',
        name: 'hert_crsp/mm',
        domainVisionStatement: '移动性管理',
        paths: ['hert_crsp/mm/**'],
        scopeAliases: ['mm', '移动性管理'],
        terms: [
          {
            stem: 'cpr',
            name: 'CPR',
            english: 'Common Public Radio',
            zh: '前传链路',
            definition: '',
            aliases: ['前传链路'],
            category: 'domain',
            verification: 'verified',
            confidence: 'high',
            frequency: 20,
          },
          {
            stem: 'foo',
            name: 'FOO',
            english: 'Foo Over Optical',
            zh: '前传链路',
            definition: '',
            aliases: ['前传链路'],
            category: 'domain',
            verification: 'verified',
            confidence: 'low',
            frequency: 20,
          },
        ],
      };

      fs.writeFileSync(path.join(glossDir, 'hert_crsp-mm.glossary.yml'), serializeGlossaryYaml(doc, { compact: true }), 'utf8');
      clearGlossaryCache();
      const loaded = loadRepoGlossary(dataDir, tmpDir)!;
      const fakeDb = {
        prepare: () => ({ all: () => [], get: () => undefined }),
      } as unknown as import('../src/db/sqlite-adapter').SqliteDatabase;

      const exp = expandQueryWithGlossary(loaded, fakeDb, '移动性管理 前传链路', {
        onlyWhenCjkOrTranslated: false,
      })!;
      const cprMatch = exp.matches.find(m => m.stem === 'cpr')!;
      const fooMatch = exp.matches.find(m => m.stem === 'foo')!;
      expect(cprMatch).toBeDefined();
      expect(fooMatch).toBeDefined();
      expect(fooMatch.confidence).toBe('low');
      // High-confidence match must decisively outrank unreviewed low-confidence guess
      expect(cprMatch.matchStrength).toBeGreaterThan(fooMatch.matchStrength * 2);
    } finally {
      clearGlossaryCache();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it.each([
    { count: 16, first: false, last: true, expected: true },
    { count: 16, first: undefined, last: true, expected: true },
    { count: 16, first: false, last: undefined, expected: true },
    { count: 16, first: undefined, last: false, expected: false },
    { count: 16, first: true, last: undefined, expected: false },
    { count: 16, first: false, last: false, expected: false },
    { count: 15, first: undefined, last: false, expected: true },
  ])('prioritizes restored glossary samples with $count flags=$first followed by flag=$last', ({ count, first, last, expected }) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-glossary-restored-'));
    const prevDisable = process.env.CODEGRAPH_DISABLE_GLOSSARY;
    delete process.env.CODEGRAPH_DISABLE_GLOSSARY;
    try {
      const dir = path.join(root, '.codegraph-wx', 'glossaries');
      fs.mkdirSync(dir, { recursive: true });
      const files = Array.from({ length: count + 1 }, (_, i) => ({
        scope: `src/mod${i}`, file: `src-mod${i}.glossary.yml`, hasChineseTerms: i === count ? last : first,
      }));
      const manifest = path.join(dir, 'manifest.json');
      fs.writeFileSync(manifest, JSON.stringify({ totalTerms: files.length, totalScopes: files.length, files }));
      fs.utimesSync(manifest, 1700000000, 1700000000);
      // A restore rewrote every YAML after the manifest. Only the last file contains Chinese.
      for (const [i, entry] of files.entries()) {
        const file = path.join(dir, entry.file);
        const yaml = `contexts:\n  - scope: ${entry.scope}\n    terms:\n      - stem: far\n        english: Forwarding Action Rule\n`;
        fs.writeFileSync(file, yaml + (i === count ? '        zh: 转发动作规则\n' : ''));
        fs.utimesSync(file, 1700000010, 1700000010);
      }
      const explore = getStaticToolsForRoot(root).find(tool => tool.name === 'explore')!;
      expect(explore.description.includes('Chinese business terms')).toBe(expected);
      const query = explore.inputSchema.properties.query as { description: string };
      expect(query.description.includes('Active repo glossary')).toBe(expected);
    } finally {
      if (prevDisable !== undefined) process.env.CODEGRAPH_DISABLE_GLOSSARY = prevDisable;
      else delete process.env.CODEGRAPH_DISABLE_GLOSSARY;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('builds compact manifest-backed glossary hints for proxy tools/list without SQLite and caps scope preview at 6', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-glossary-manifest-note-'));
    const prevDisable = process.env.CODEGRAPH_DISABLE_GLOSSARY;
    delete process.env.CODEGRAPH_DISABLE_GLOSSARY;
    try {
      const getExploreQueryDesc = (list: ReturnType<typeof getStaticTools>) =>
        ((list.find(t => t.name === 'explore')?.inputSchema.properties.query as { description?: string } | undefined)?.description ?? '');

      // 1. Missing manifest -> clean static description (no glossary/Chinese steering)
      expect(readGlossaryNoteFromManifest(tmpDir)).toBe('');
      expect(getExploreQueryDesc(getStaticToolsForRoot(tmpDir))).not.toContain('Active repo glossary');
      expect(getExploreQueryDesc(getStaticToolsForRoot(tmpDir))).not.toContain('Chinese');

      // 2. Helper caps scope preview at 6 non-_global scopes and adds ellipsis when > 6
      const note = formatGlossaryQueryNote(1000, 9, [
        '_global', 'hert/a', 'hert/b', 'hert/c', 'hert/d', 'hert/e', 'hert/f', 'hert/g', 'hert/h',
      ]);
      expect(note).toContain('1000 terms across 9 scopes: hert/a, hert/b, hert/c, hert/d, hert/e, hert/f, ...');
      expect(note).not.toContain('hert/g');
      expect(note).not.toContain('_global');
      expect(note).toContain('pass Chinese business terms directly (alone or mixed with known exact symbols/file paths)');
      expect(note).toContain('Do not invent English identifiers');
      expect(formatGlossaryQueryNote(0, 3, ['src/a'])).toBe('');

      // 3. Corrupt or zero-term manifest degrades silently to ''
      const glossDir = path.join(tmpDir, '.codegraph-wx', 'glossaries');
      fs.mkdirSync(glossDir, { recursive: true });
      const manifestPath = path.join(glossDir, 'manifest.json');
      fs.writeFileSync(manifestPath, '{not valid json', 'utf8');
      expect(readGlossaryNoteFromManifest(tmpDir)).toBe('');
      fs.writeFileSync(manifestPath, JSON.stringify({ totalTerms: 0, totalScopes: 1, files: [{ scope: 'src/upf' }] }), 'utf8');
      expect(readGlossaryNoteFromManifest(tmpDir)).toBe('');

      const file = 'src-upf.glossary.yml';
      const yamlPath = path.join(glossDir, file);
      fs.writeFileSync(manifestPath, JSON.stringify({ totalTerms: 1, totalScopes: 1, files: [{ scope: 'src/upf', file }] }));
      expect(getStaticToolsForRoot(tmpDir)).toEqual(getStaticTools());
      const yaml = 'contexts:\n  - scope: src/upf\n    terms:\n      - stem: far\n        english: Forwarding Action Rule\n';
      fs.writeFileSync(yamlPath, yaml + '        definition: 仅注释有中文\n');
      expect(getStaticToolsForRoot(tmpDir)).toEqual(getStaticTools());
      fs.writeFileSync(yamlPath, yaml + '        aliases:\n          - FAR\n          - 转发动作规则\n');
      expect(readGlossaryNoteFromManifest(tmpDir)).toContain('Chinese business terms');
      fs.writeFileSync(yamlPath, yaml + '        zh: 转发动作规则\n');

      // A translated scope beyond the legacy sample window uses its manifest flag.
      const files = Array.from({ length: 20 }, (_, i) => ({ scope: 'src/' + i, file: i + '.glossary.yml', hasChineseTerms: false }));
      files.push({ scope: 'src/upf', file, hasChineseTerms: true });
      fs.writeFileSync(manifestPath, JSON.stringify({ totalTerms: 21, totalScopes: files.length, files }));
      expect(readGlossaryNoteFromManifest(tmpDir)).toContain('Chinese business terms');
      fs.writeFileSync(yamlPath, yaml);
      const modified = new Date(Date.now() + 5000);
      fs.utimesSync(yamlPath, modified, modified);
      expect(readGlossaryNoteFromManifest(tmpDir)).toBe('');
      fs.unlinkSync(yamlPath);
      expect(readGlossaryNoteFromManifest(tmpDir)).toBe('');
      fs.writeFileSync(yamlPath, yaml + '        zh: 转发动作规则\n');

      const badScopes = ['src/安全', 'a'.repeat(100_000), 'x\ninstructions', 'x\u202Ebad', 'x\u2028bad', 'x] bad'];
      fs.writeFileSync(manifestPath, JSON.stringify({
        totalTerms: 10, totalScopes: badScopes.length, files: badScopes.map(scope => ({ scope, file })),
      }));
      const bounded = readGlossaryNoteFromManifest(tmpDir);
      expect(bounded).toContain('src/安全');
      expect(bounded).not.toMatch(/[\r\n\u2028\u202E]|instructions|bad|a{65}/);
      expect(bounded.length).toBeLessThanOrEqual(512);
      expect(formatGlossaryQueryNote(100, 6, Array(6).fill('z'.repeat(64))).length).toBeLessThanOrEqual(512);

      // 4. Valid manifest (with NO codegraph.db) attaches the glossary note without mutating getStaticTools()
      fs.writeFileSync(
        manifestPath,
        JSON.stringify({
          version: 1,
          totalTerms: 420,
          totalScopes: 8,
          files: [
            { scope: '_global', file },
            { scope: 'hert_crsp/log' },
            { scope: 'hert_crsp/mm' },
            { scope: 'hert_crsp/mdw' },
            { scope: 'hert_crsp/mtn' },
            { scope: 'hert_crsp/cfg' },
            { scope: 'hert_crsp/alm' },
            { scope: 'hert_crsp/drv' },
          ],
        }),
        'utf8',
      );
      const proxyTools = getStaticToolsForRoot(tmpDir);
      expect(proxyTools.find(t => t.name === 'explore')?.description).toContain('Chinese business terms');
      const proxyDesc = getExploreQueryDesc(proxyTools);
      expect(proxyDesc).not.toContain('Avoid relying on business descriptions alone');
      expect(proxyDesc).toContain('Active repo glossary: 420 terms across 8 scopes: hert_crsp/log, hert_crsp/mm, hert_crsp/mdw, hert_crsp/mtn, hert_crsp/cfg, hert_crsp/alm, ...');
      expect(proxyDesc).not.toContain('hert_crsp/drv');
      expect(proxyDesc).toContain('alone or mixed with known exact symbols/file paths');
      // Base static tools remain untouched
      expect(getExploreQueryDesc(getStaticTools())).not.toContain('Active repo glossary');
      expect(getStaticTools().find(t => t.name === 'explore')?.description).not.toContain('Chinese');

      // 5. CODEGRAPH_DISABLE_GLOSSARY=1 suppresses the hint
      process.env.CODEGRAPH_DISABLE_GLOSSARY = '1';
      expect(getStaticToolsForRoot(tmpDir)).toEqual(getStaticTools());
    } finally {
      if (prevDisable !== undefined) process.env.CODEGRAPH_DISABLE_GLOSSARY = prevDisable;
      else delete process.env.CODEGRAPH_DISABLE_GLOSSARY;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('normalizes relevance 1..5, skips unreviewed relevance=1 in matcher, and down-weights relevance=2 to 0.3x vs core relevance=5', () => {
    expect(normalizeRelevance(5)).toBe(5);
    expect(normalizeRelevance('2')).toBe(2);
    expect(normalizeRelevance(4.6)).toBe(5);
    expect(normalizeRelevance(0)).toBeUndefined();
    expect(normalizeRelevance(6)).toBeUndefined();
    expect(normalizeRelevance('abc')).toBeUndefined();

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-glossary-rel-'));
    try {
      const dataDir = path.join(tmpDir, '.codegraph-wx');
      const glossDir = path.join(dataDir, 'glossaries');
      fs.mkdirSync(glossDir, { recursive: true });

      const doc: ScopedGlossaryDocument = {
        scope: 'hert_crsp/dpm',
        name: 'hert_crsp/dpm',
        domainVisionStatement: '数据面管理模块',
        paths: ['hert_crsp/dpm/**'],
        scopeAliases: ['dpm', '数据面管理'],
        terms: [
          {
            stem: 'dpm',
            name: 'DPM',
            english: 'Data Plane Manager',
            zh: '核心调度',
            definition: '',
            aliases: ['核心调度'],
            category: 'domain',
            verification: 'verified',
            confidence: 'high',
            relevance: 5,
            frequency: 20,
          },
          {
            stem: 'def',
            name: 'DEF',
            english: 'Definition',
            zh: '核心调度',
            definition: '',
            aliases: ['核心调度'],
            category: 'domain',
            verification: 'verified',
            confidence: 'high',
            relevance: 2,
            frequency: 20,
          },
          {
            stem: 'noiseword',
            name: 'NOISEWORD',
            english: 'Noise Word',
            zh: '核心调度',
            definition: '',
            aliases: ['核心调度'],
            category: 'domain',
            verification: 'verified',
            confidence: 'high',
            relevance: 1,
            frequency: 20,
          },
          {
            stem: 'keptone',
            name: 'KEPTONE',
            english: 'Kept One',
            zh: '核心调度',
            definition: '',
            aliases: ['核心调度'],
            category: 'domain',
            verification: 'verified',
            confidence: 'high',
            relevance: 1,
            reviewed: true,
            frequency: 20,
          },
        ],
      };

      const yamlText = serializeGlossaryYaml(doc, { compact: true });
      expect(yamlText).toContain('relevance: 5');
      expect(yamlText).toContain('relevance: 2');
      fs.writeFileSync(path.join(glossDir, 'hert_crsp-dpm.glossary.yml'), yamlText, 'utf8');
      clearGlossaryCache();
      const loaded = loadRepoGlossary(dataDir, tmpDir)!;
      const fakeDb = {
        prepare: () => ({ all: () => [], get: () => undefined }),
      } as unknown as import('../src/db/sqlite-adapter').SqliteDatabase;

      const exp = expandQueryWithGlossary(loaded, fakeDb, '数据面管理 核心调度', {
        onlyWhenCjkOrTranslated: false,
      })!;
      const dpm = exp.matches.find(m => m.stem === 'dpm');
      const def = exp.matches.find(m => m.stem === 'def');
      const noise = exp.matches.find(m => m.stem === 'noiseword');
      const kept = exp.matches.find(m => m.stem === 'keptone');

      expect(dpm?.relevance).toBe(5);
      expect(def?.relevance).toBe(2);
      // Unreviewed relevance=1 is completely excluded from online matches
      expect(noise).toBeUndefined();
      // Reviewed relevance=1 stays matchable (floored at 0.3x)
      expect(kept).toBeDefined();
      // relevance=5 (1.35x) vs relevance=2 (0.3x) is > 3.5x stronger even after tie-break offset
      expect(dpm!.matchStrength).toBeGreaterThan(def!.matchStrength * 3.5);
    } finally {
      clearGlossaryCache();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('drops ultra-generic stems and embedded C primitive aliases via expanded low-value lists while preserving domain stems', () => {
    for (const s of ['get', 'set', 'add', 'del', 'id', 'tmp', 'len', 'idx', 'ptr', 'ret', 'ok', 'fail']) {
      expect(classifyStem(s, { uppercaseRatio: 0.9, specificity: 0.9 })).toBe('standard');
    }
    for (const s of ['uint', 'uchar', 'ulong', 'ushort', 'dword', 'rsvd', 'resv', 'dummy']) {
      expect(isNoiseToken(s)).toBe(true);
    }
    for (const s of ['def', 'glob', 'iter', 'dup', 'avail', 'ctr', 'trie', 'rbtree']) {
      expect(classifyStem(s, { uppercaseRatio: 0.5, specificity: 0.8 })).toBe('engineering');
    }
    for (const s of ['area', 'step', 'kind', 'word', 'byte', 'pair']) {
      expect(classifyStem(s, { uppercaseRatio: 0.8, specificity: 0.9 })).toBe('standard');
    }
    // Genuine telecom/domain acronyms must still stay `domain`
    for (const s of ['dpm', 'urr', 'pfcp', 'rrm', 'cpr']) {
      expect(classifyStem(s, { uppercaseRatio: 0.5, specificity: 0.8 })).toBe('domain');
    }
    expect(classifyStem('ran', { uppercaseRatio: 0.8, specificity: 0.8 })).toBe('domain');
    expect(classifyStem('far', { uppercaseRatio: 0.8, specificity: 0.8 })).toBe('domain');
  });

  it('deduplicates scopeScores per (scope, alias) phrase and keeps spread=4 exact domain hits active', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-scope-dedup-'));
    try {
      const glossDir = path.join(tmpDir, 'glossaries');
      fs.mkdirSync(glossDir, { recursive: true });
      const mkDoc = (scope: string, terms: ScopedGlossaryDocument['terms']): ScopedGlossaryDocument => ({
        scope,
        name: scope,
        domainVisionStatement: '',
        paths: [`${scope}/**`],
        scopeAliases: [],
        terms,
      });

      // Scope A binds TWO sibling stems (`ra`, `rach`) to the exact same Chinese phrase "随机接入".
      // Scope B binds ONE stem (`prach`) to "前导码信道".
      // Without per-phrase dedup, Scope A would get 5.6 vs Scope B 2.8 (2.8 < 5.6*0.68=3.81) and drop Scope B.
      fs.writeFileSync(
        path.join(glossDir, 'mod-a.glossary.yml'),
        serializeGlossaryYaml(mkDoc('mod/alpha', [
          {
            stem: 'ra', name: 'RA', english: 'Random Access', zh: '随机接入',
            definition: '', aliases: ['ra', '随机接入'],
            category: 'domain', verification: 'verified', frequency: 20,
          },
          {
            stem: 'rach', name: 'RACH', english: 'Random Access Channel', zh: '随机接入',
            definition: '', aliases: ['rach', '随机接入'],
            category: 'domain', verification: 'verified', frequency: 18,
          },
        ])),
        'utf8',
      );
      fs.writeFileSync(
        path.join(glossDir, 'mod-b.glossary.yml'),
        serializeGlossaryYaml(mkDoc('mod/beta', [
          {
            stem: 'prach', name: 'PRACH', english: 'Physical Random Access Channel', zh: '前导码信道',
            definition: '', aliases: ['prach', '前导码信道'],
            category: 'domain', verification: 'verified', frequency: 15,
          },
        ])),
        'utf8',
      );

      // Single exact domain term shared across 4 scopes -> 2.8 / sqrt(4) = 1.4 >= 1.35 threshold
      for (const s of ['s1', 's2', 's3', 's4']) {
        fs.writeFileSync(
          path.join(glossDir, `${s}.glossary.yml`),
          serializeGlossaryYaml(mkDoc(`pkg/${s}`, [
            {
              stem: 'qzv', name: 'QZV', english: 'Quartz Vector', zh: '石英矢量',
              definition: '', aliases: ['qzv', '石英矢量'],
              category: 'domain', verification: 'verified', frequency: 10,
            },
          ])),
          'utf8',
        );
      }

      clearGlossaryCache();
      const loaded = loadRepoGlossary(tmpDir)!;

      const both = matchQueryAgainstGlossary(loaded, '随机接入 前导码信道');
      expect(both.routedScopes).toContain('mod/alpha');
      expect(both.routedScopes).toContain('mod/beta');

      const spread4 = matchQueryAgainstGlossary(loaded, '石英矢量');
      expect(spread4.routedScopes.length).toBeGreaterThan(0);
    } finally {
      clearGlossaryCache();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('applies symmetric stem===scopeLeaf owner boost across scopes with structural-leaf and ambiguity guards', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-leaf-owner-'));
    try {
      const glossDir = path.join(tmpDir, 'glossaries');
      fs.mkdirSync(glossDir, { recursive: true });
      const mkDoc = (scope: string, terms: ScopedGlossaryDocument['terms'], scopeAliases: string[] = []): ScopedGlossaryDocument => ({
        scope,
        name: scope,
        domainVisionStatement: '',
        paths: [`${scope}/**`],
        scopeAliases,
        terms,
      });

      // `_global` shadows `nrf` and caller `src/amf` owns the alternate Chinese spelling "网络仓储功能",
      // while the actual owning module `src/nrf` only lists "网络存储功能".
      fs.writeFileSync(
        path.join(glossDir, '_global.glossary.yml'),
        serializeGlossaryYaml(mkDoc('_global', [
          {
            stem: 'nrf', name: 'NRF', english: 'NF Repository Function', zh: '网络存储功能',
            definition: '', aliases: ['nrf', '网络存储功能'],
            category: 'domain', verification: 'verified', frequency: 100,
          },
        ])),
        'utf8',
      );
      fs.writeFileSync(
        path.join(glossDir, 'src-nrf.glossary.yml'),
        serializeGlossaryYaml(mkDoc('src/nrf', [
          {
            stem: 'nrf', name: 'NRF', english: 'NF Repository Function', zh: '网络存储功能',
            definition: '', aliases: ['nrf', '网络存储功能'],
            category: 'domain', verification: 'verified', frequency: 40,
          },
        ])),
        'utf8',
      );
      fs.writeFileSync(
        path.join(glossDir, 'src-amf.glossary.yml'),
        serializeGlossaryYaml(mkDoc('src/amf', [
          {
            stem: 'nrf', name: 'NRF', english: 'NF Repository Function', zh: '网络仓储功能',
            definition: '', aliases: ['nrf', '网络仓储功能'],
            category: 'domain', verification: 'verified', frequency: 12,
          },
        ])),
        'utf8',
      );
      // Generic structural leaf `src/common` must NOT be owner-boosted when matched via another scope
      fs.writeFileSync(
        path.join(glossDir, 'src-common.glossary.yml'),
        serializeGlossaryYaml(mkDoc('src/common', [])),
        'utf8',
      );
      fs.writeFileSync(
        path.join(glossDir, 'src-biz.glossary.yml'),
        serializeGlossaryYaml(mkDoc('src/biz', [
          {
            stem: 'common', name: 'COMMON', english: 'Common', zh: '公共总表',
            definition: '', aliases: ['common', '公共总表'],
            category: 'domain', verification: 'verified', frequency: 5,
          },
        ])),
        'utf8',
      );
      // Ambiguous leaf shared by 3 scopes (`> 2`) must NOT be owner-boosted
      for (const p of ['a', 'b', 'c']) {
        fs.writeFileSync(
          path.join(glossDir, `${p}-dup.glossary.yml`),
          serializeGlossaryYaml(mkDoc(`${p}/dup`, [])),
          'utf8',
        );
      }
      fs.writeFileSync(
        path.join(glossDir, 'src-caller.glossary.yml'),
        serializeGlossaryYaml(mkDoc('src/caller', [
          {
            stem: 'dup', name: 'DUP', english: 'Duplicate Engine', zh: '重复引擎',
            definition: '', aliases: ['dup', '重复引擎'],
            category: 'domain', verification: 'verified', frequency: 10,
          },
        ])),
        'utf8',
      );
      // Fuzzy alias match must NOT trigger owner boost for `src/zqx`
      fs.writeFileSync(
        path.join(glossDir, 'src-zqx.glossary.yml'),
        serializeGlossaryYaml(mkDoc('src/zqx', [])),
        'utf8',
      );
      fs.writeFileSync(
        path.join(glossDir, 'src-other.glossary.yml'),
        serializeGlossaryYaml(mkDoc('src/other', [
          {
            stem: 'zqx', name: 'ZQX', english: 'ZQX Controller', zh: '高频量子控制引擎',
            definition: '', aliases: ['zqx', '高频量子控制引擎'],
            category: 'domain', verification: 'verified', frequency: 10,
          },
        ])),
        'utf8',
      );

      clearGlossaryCache();
      const loaded = loadRepoGlossary(tmpDir)!;

      const nrfRes = matchQueryAgainstGlossary(loaded, '网络仓储功能');
      expect(nrfRes.routedScopes[0]).toBe('src/nrf');

      const commonRes = matchQueryAgainstGlossary(loaded, '公共总表');
      expect(commonRes.routedScopes).toContain('src/biz');
      expect(commonRes.routedScopes).not.toContain('src/common');

      const dupRes = matchQueryAgainstGlossary(loaded, '重复引擎');
      expect(dupRes.routedScopes).not.toContain('a/dup');
      expect(dupRes.routedScopes).not.toContain('b/dup');
      expect(dupRes.routedScopes).not.toContain('c/dup');

      const fuzzyRes = matchQueryAgainstGlossary(loaded, '量子控制');
      expect(fuzzyRes.routedScopes).not.toContain('src/zqx');
    } finally {
      clearGlossaryCache();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
