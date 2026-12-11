import { describe, it, expect } from 'vitest';
import {
  buildHarnessArgs,
  classifyStem,
  extractJsonFromLLMText,
  isNoiseToken,
  parseGlossaryYaml,
  resolveHarnessBinary,
  RoninSplitter,
  serializeGlossaryYaml,
  splitIdentifierStage1,
  tokenizeIdentifier,
  verifyAbbreviationExpansion,
  type ScopedGlossaryDocument,
} from '../src/glossary';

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
});
