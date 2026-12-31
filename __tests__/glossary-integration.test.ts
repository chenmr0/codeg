import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, it, expect } from 'vitest';
import CodeGraph from '../src/index';
import { removeDirectory } from '../src/directory';
import {
  buildBatchPrompt,
  clearGlossaryCache,
  expandQueryWithGlossary,
  extractGlossaryCandidates,
  generateRepoGlossary,
  getGlossaryStatusSummary,
  loadRepoGlossary,
  parseGlossaryYaml,
  serializeGlossaryYaml,
} from '../src/glossary';
import { runGlossaryExportReview } from '../src/cli/glossary';
import { createUpstreamExploreGraph } from '../src/mcp/upstream-explore-adapter';
import { ToolHandler as UpstreamExplore } from '../src/upstream-explore/mcp/tools';

const tempDirs: string[] = [];

function makeTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-glossary-test-'));
  tempDirs.push(dir);
  return dir;
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

afterEach(() => {
  clearGlossaryCache();
  delete process.env.CODEGRAPH_DISABLE_GLOSSARY;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('Scoped Repository Glossary End-to-End Integration', () => {
  it('keeps both explore descriptions lexical before translation and accepts mixed input without a glossary', async () => {
    const projectRoot = makeTempRepo();
    writeFiles(projectRoot, { 'src/dpm/service.c': 'int dpm_open(void);\nint dpm_read(void);\nint dpm_free(void);\n' });
    const cg = await CodeGraph.init(projectRoot, { index: true });
    try {
      const { ToolHandler, getStaticToolsForRoot } = require('../dist/mcp/tools') as typeof import('../src/mcp/tools');
      const handler = new ToolHandler(cg);
      const expectLexical = () => {
        for (const list of [handler.getTools(), getStaticToolsForRoot(projectRoot)]) {
          const explore = list.find(t => t.name === 'explore')!;
          expect(explore.description).not.toContain('Chinese');
          expect(explore.inputSchema.properties.query).toMatchObject({
            description: expect.stringContaining('Prefer identifiers and abbreviations'),
          });
        }
      };
      expectLexical();
      const mixed = await handler.execute('explore', { query: '数据面管理 dpm_open', includeCode: false });
      expect(mixed.isError).not.toBe(true);
      expect(mixed.content[0]?.text).toContain('src/dpm/service.c');
      const dataDir = cg.getDataDirectory();
      const result = await generateRepoGlossary(cg.getExploreQueryConnection(), {
        projectRoot, dataDir, minFreq: 3, scopes: ['src/dpm'], providerConfig: { provider: 'none' },
      });
      expect(result.manifest.totalTerms).toBeGreaterThan(0);
      expect(result.manifest.files[0]?.hasChineseTerms).toBe(false);
      expectLexical();
    } finally {
      cg.close();
      await cg.whenIdle();
    }
  });

  it('extracts scoped candidates, runs offline batch import + verification, isolates polysemy, and lifts Chinese explore retrieval', async () => {
    const repoRoot = makeTempRepo();

    writeFiles(repoRoot, {
      'src/upf/context.h': `
/* User Plane Function context */
typedef struct upf_far_s {
    unsigned int far_id; /* Forwarding Action Rule ID */
    unsigned int apply_action;
} upf_far_t;

typedef struct upf_pdr_s {
    unsigned int pdr_id; /* Packet Detection Rule ID */
    upf_far_t *far;
} upf_pdr_t;

upf_far_t *upf_pfcp_find_far(unsigned int far_id);
upf_pdr_t *upf_pfcp_find_pdr(unsigned int pdr_id);
`,
      'src/upf/pfcp-far.c': `
#include "context.h"

static upf_far_t g_far_tbl[16];
static upf_pdr_t g_pdr_tbl[16];

/* Look up Forwarding Action Rule (FAR) in UPF session */
upf_far_t *upf_pfcp_find_far(unsigned int far_id) {
    for (int i = 0; i < 16; i++) {
        if (g_far_tbl[i].far_id == far_id) {
            return &g_far_tbl[i];
        }
    }
    return 0;
}

int upf_pfcp_apply_far_action(upf_far_t *far) {
    if (!far) return -1;
    return (int)far->apply_action;
}

upf_pdr_t *upf_pfcp_find_pdr(unsigned int pdr_id) {
    for (int i = 0; i < 16; i++) {
        if (g_pdr_tbl[i].pdr_id == pdr_id) {
            return &g_pdr_tbl[i];
        }
    }
    return 0;
}
`,
      'src/amf/amf-sm.c': `
/* AMF Finite State Machine handlers */
int amf_sm_dispatch_event(int state, int event) {
    return state + event;
}

int amf_sm_enter_state(int state) {
    return amf_sm_dispatch_event(state, 1);
}

int amf_sm_exit_state(int state) {
    return amf_sm_dispatch_event(state, 2);
}

int amf_gmm_handle_registration_request(int ue_id) {
    return amf_sm_enter_state(ue_id);
}
`,
      'src/smf/smf-sess.c': `
/* SMF Session Management context */
typedef struct smf_sm_ctx_s {
    unsigned int pdu_sess_id;
    unsigned int teid; /* Tunnel Endpoint Identifier */
} smf_sm_ctx_t;

smf_sm_ctx_t *smf_sm_alloc_context(unsigned int pdu_sess_id) {
    static smf_sm_ctx_t ctx;
    ctx.pdu_sess_id = pdu_sess_id;
    return &ctx;
}

int smf_sm_modify_session(smf_sm_ctx_t *ctx, unsigned int teid) {
    if (!ctx) return -1;
    ctx->teid = teid;
    return 0;
}

int smf_sm_release_session(smf_sm_ctx_t *ctx) {
    if (!ctx) return -1;
    ctx->pdu_sess_id = 0;
    return 0;
}
`,
    });

    const cg = await CodeGraph.init(repoRoot);
    await cg.indexAll();

    const db = cg.getExploreQueryConnection();
    const dataDir = cg.getDataDirectory();

    // 1. Verify extraction detects subsystem scopes and captures inline comments + siblings
    const snapshot = extractGlossaryCandidates(db, {
      projectRoot: repoRoot,
      minFreq: 2,
      minFileFreq: 1,
    });
    const scopeIds = snapshot.scopes.map(s => s.id);
    expect(scopeIds).toContain('src/upf');
    expect(scopeIds).toContain('src/amf');
    expect(scopeIds).toContain('src/smf');

    const upfScope = snapshot.scopes.find(s => s.id === 'src/upf')!;
    const farCand = upfScope.candidates.find(c => c.stem === 'far');
    expect(farCand).toBeDefined();
    expect(farCand!.samples.length).toBeGreaterThan(0);

    // 2. Test offline export-prompts -> import-responses + supersequence verification + emit-in-repo
    const promptsPath = path.join(repoRoot, 'prompts.jsonl');
    const responsesPath = path.join(repoRoot, 'responses.jsonl');

    const exportRes = await generateRepoGlossary(db, {
      projectRoot: repoRoot,
      dataDir,
      providerConfig: { provider: 'none' },
      minFreq: 2,
      exportPromptsPath: promptsPath,
    });
    expect(fs.existsSync(promptsPath)).toBe(true);
    expect(exportRes.stats.batchesPlanned).toBeGreaterThan(0);

    // Build mock LLM responses matching exported batchIds (including polysemous `sm`!)
    const exportedBatches = fs.readFileSync(promptsPath, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .map(line => JSON.parse(line) as { batchId: string; scope: string; stems: string[] });

    const mockResponses = exportedBatches.map(b => {
      if (b.scope === 'src/upf') {
        return {
          batchId: b.batchId,
          response: JSON.stringify({
            scopeSummary: 'UPF User Plane packet forwarding and PFCP rules.',
            scopeAliases: ['upf', '用户面', '用户面功能'],
            items: [
              {
                stem: 'far',
                english: 'Forwarding Action Rule',
                zh: '转发动作规则',
                aliases: ['转发动作规则', '转发规则'],
                definition: 'UPF转发动作规则 (Forwarding Action Rule)',
              },
              {
                stem: 'pdr',
                english: 'Packet Detection Rule',
                zh: '数据包检测规则',
                aliases: ['数据包检测规则', '包检测规则'],
                definition: 'UPF数据包检测规则 (Packet Detection Rule)',
              },
              {
                stem: 'pfcp',
                english: 'Packet Forwarding Control Protocol',
                zh: '数据包转发控制协议',
                aliases: ['数据包转发控制协议', 'N4协议'],
                definition: 'SMF与UPF间N4接口控制协议',
              },
              {
                stem: 'upf',
                english: 'User Plane Function',
                zh: '用户面功能',
                aliases: ['用户面功能', '用户面'],
                definition: '5G核心网用户面网元',
              },
            ],
          }),
        };
      }
      if (b.scope === 'src/amf') {
        return {
          batchId: b.batchId,
          response: JSON.stringify({
            scopeSummary: 'AMF Access & Mobility Management and State Machine.',
            scopeAliases: ['amf', '接入和移动性管理'],
            items: [
              {
                stem: 'sm',
                english: 'State Machine',
                zh: '状态机',
                aliases: ['状态机', '有限状态机'],
                definition: 'AMF内部状态机调度',
              },
              {
                stem: 'amf',
                english: 'Access and Mobility Management Function',
                zh: '接入和移动性管理功能',
                aliases: ['接入和移动性管理'],
                definition: '5G核心网接入和移动性管理网元',
              },
            ],
          }),
        };
      }
      if (b.scope === 'src/smf') {
        return {
          batchId: b.batchId,
          response: JSON.stringify({
            scopeSummary: 'SMF Session Management.',
            scopeAliases: ['smf', '会话管理'],
            items: [
              {
                stem: 'sm',
                english: 'Session Management',
                zh: '会话管理',
                aliases: ['会话管理'],
                definition: 'SMF中的PDU会话管理逻辑',
              },
              {
                stem: 'teid',
                english: 'Tunnel Endpoint Identifier',
                zh: '隧道端点标识',
                aliases: ['隧道端点标识', '隧道标识'],
                definition: 'GTP隧道端点标识',
              },
              {
                stem: 'pdu',
                english: 'Protocol Data Unit',
                zh: '协议数据单元',
                aliases: ['PDU会话', '协议数据单元'],
                definition: '5G PDU会话数据单元',
              },
            ],
          }),
        };
      }
      return {
        batchId: b.batchId,
        response: JSON.stringify({
          items: [
            {
              stem: 'ctx',
              english: 'Context',
              zh: '上下文',
              aliases: ['上下文'],
              definition: '运行上下文结构',
            },
            {
              stem: 'tbl',
              english: 'Table',
              zh: '表',
              aliases: ['表', '路由表'],
              definition: '查找表',
            },
          ],
        }),
      };
    });

    fs.writeFileSync(
      responsesPath,
      mockResponses.map(r => JSON.stringify(r)).join('\n') + '\n',
      'utf8',
    );

    const genRes = await generateRepoGlossary(db, {
      projectRoot: repoRoot,
      dataDir,
      providerConfig: { provider: 'none' },
      minFreq: 2,
      importResponsesPath: responsesPath,
      emitInRepo: true,
    });

    expect(genRes.documents.length).toBeGreaterThanOrEqual(3);
    expect(genRes.stats.verifiedCount + genRes.stats.conventionalCount).toBeGreaterThan(0);
    expect(genRes.emittedRepoFiles.some(p => p.endsWith(path.join('src', 'upf', 'upf.glossary.yml')))).toBe(true);

    // 3. Verify online polysemy routing: `AMF 状态机` -> src/amf vs `SMF 会话管理` -> src/smf
    clearGlossaryCache();
    const loaded = loadRepoGlossary(dataDir, repoRoot)!;
    expect(loaded).not.toBeNull();

    const amfExp = expandQueryWithGlossary(loaded, db, 'AMF 状态机 事件处理')!;
    expect(amfExp.routedScopes).toContain('src/amf');
    expect(amfExp.matches.find(m => m.stem === 'sm')?.english).toBe('State Machine');
    expect(amfExp.seedCandidates[0]!.filePath).toContain('src/amf/');

    const smfExp = expandQueryWithGlossary(loaded, db, 'SMF 会话管理 上下文分配')!;
    expect(smfExp.routedScopes).toContain('src/smf');
    expect(smfExp.matches.find(m => m.stem === 'sm')?.english).toBe('Session Management');
    expect(smfExp.seedCandidates[0]!.filePath).toContain('src/smf/');

    // 4. A/B test real `codegraph explore` on a pure Chinese query (no C identifier at all!)
    process.env.CODEGRAPH_DISABLE_GLOSSARY = '1';
    const beforeRes = await new UpstreamExplore(createUpstreamExploreGraph(cg, { likePrefilter: false }), {
      names: { explore: 'codegraph explore', node: 'codegraph node' },
      served: new Set(['explore', 'node']),
    }).execute('codegraph_explore', { query: '用户面 转发动作规则 查找' });
    const beforeText = beforeRes.content.map(c => c.text).join('\n');
    expect(beforeText).not.toContain('upf_pfcp_find_far');

    delete process.env.CODEGRAPH_DISABLE_GLOSSARY;
    const afterRes = await new UpstreamExplore(createUpstreamExploreGraph(cg, { likePrefilter: false }), {
      names: { explore: 'codegraph explore', node: 'codegraph node' },
      served: new Set(['explore', 'node']),
    }).execute('codegraph_explore', { query: '用户面 转发动作规则 查找' });
    const afterText = afterRes.content.map(c => c.text).join('\n');
    expect(afterText).toContain('**Glossary**');
    expect(afterText).toContain('upf_pfcp_find_far');
    expect(afterText).toContain('src/upf/pfcp-far.c');

    // 4b. Verify v2 cross-scope exclusive-stem exemption (Scenario 3: wrong subsystem + right domain term!)
    // Query asks for `AMF 转发动作规则` where `far` does NOT exist in `src/amf`, only in `src/upf`.
    const wrongSubsysExp = expandQueryWithGlossary(loaded, db, 'AMF 转发动作规则')!;
    expect(wrongSubsysExp.routedScopes).toContain('src/amf');
    const farSeed = wrongSubsysExp.seedCandidates.find(s => s.name === 'upf_pfcp_find_far');
    expect(farSeed).toBeDefined();
    expect(farSeed!.exemptedCrossScope).toBe(true);

    // 4c. Verify v2 Just-in-Time Glossary Hint on semi-hit query with unmatched token
    const semiHitExp = expandQueryWithGlossary(loaded, db, 'UPF 证书签发')!;
    expect(semiHitExp.routedScopes).toContain('src/upf');
    expect(semiHitExp.unmatchedTokens).toContain('证书签发');
    expect(semiHitExp.hintLine).toContain('Glossary Hint');
    expect(semiHitExp.hintLine).toContain('证书签发');
    expect(semiHitExp.hintLine).toContain('src/upf');

    // 4d. Verify v2 boilerplate guard: generic prose like "控制面 消息处理 上下文管理"
    // must NOT falsely trigger domain stems via definition fuzzy matching
    const noisyProse = expandQueryWithGlossary(loaded, db, '控制面 消息处理 规则配置');
    if (noisyProse) {
      expect(noisyProse.matches.some(m => m.matchSource === 'fuzzy_definition')).toBe(false);
    }

    // 4e. Verify negative-rejection guardrails:
    //   - Unmatched domain word + generic action word ("波束赋形 处理", "卫星链路 分配")
    //     MUST NOT inject standalone action/engineering seeds; returns honest miss + Hint.
    const negAction = expandQueryWithGlossary(loaded, db, '波束赋形 处理');
    expect(negAction).not.toBeNull();
    expect(negAction!.seedCandidates).toHaveLength(0);
    expect(negAction!.unmatchedTokens).toContain('波束赋形');
    expect(negAction!.hintLine).toContain('Glossary Hint');

    const negExplore = await new UpstreamExplore(createUpstreamExploreGraph(cg, { likePrefilter: false }), {
      names: { explore: 'codegraph explore', node: 'codegraph node' },
      served: new Set(['explore', 'node']),
    }).execute('codegraph_explore', { query: '波束赋形 处理' });
    const negExploreText = negExplore.content.map(c => c.text).join('\n');
    expect(negExploreText).toContain('No relevant code found');
    expect(negExploreText).toContain('Glossary Hint');
    expect(negExploreText).toContain('波束赋形');

    //   - Pure generic action word ("处理") yields 0 seeds and suggests available scopes
    const pureAction = expandQueryWithGlossary(loaded, db, '处理');
    expect(pureAction).not.toBeNull();
    expect(pureAction!.seedCandidates).toHaveLength(0);
    expect(pureAction!.hintLine).toContain('src/upf');

    //   - Long non-existent ASCII identifier is NOT truncated in unmatchedTokens
    const longMiss = expandQueryWithGlossary(loaded, db, 'nonexistent_xyz_handler_999', {
      onlyWhenCjkOrTranslated: false,
    });
    expect(longMiss?.unmatchedTokens).toContain('nonexistent_xyz_handler_999');

    // 4f. Verify Pure-Code & Pure-ASCII Prose Silence vs Exact Multi-Word & Hallucinated Recovery:
    //   - Real indexed exact symbol bag, bare stems, explicit file paths, and fuzzy English prose
    //     MUST stay 100% silent (zero glossary seed injection or scope hijacking!).
    expect(expandQueryWithGlossary(loaded, db, 'upf_pfcp_find_far')).toBeNull();
    expect(expandQueryWithGlossary(loaded, db, 'far')).toBeNull();
    expect(expandQueryWithGlossary(loaded, db, 'pfcp far handler')).toBeNull();
    expect(expandQueryWithGlossary(loaded, db, 'src/upf/pfcp-far.c upf_sess_establish')).toBeNull();
    expect(expandQueryWithGlossary(loaded, db, 'session buffer forward rule')).toBeNull();
    expect(expandQueryWithGlossary(loaded, db, 'downlink cache rule')).toBeNull();

    //   - Explicit exact multi-word English domain expansion (`Forwarding Action Rule` -> `far`)
    //     still translates cleanly!
    const exactFullEn = expandQueryWithGlossary(loaded, db, 'Forwarding Action Rule');
    expect(exactFullEn).not.toBeNull();
    expect(exactFullEn!.domainStems).toContain('far');

    const pureCodeRes = await new UpstreamExplore(createUpstreamExploreGraph(cg, { likePrefilter: false }), {
      names: { explore: 'codegraph explore', node: 'codegraph node' },
      served: new Set(['explore', 'node']),
    }).execute('codegraph_explore', { query: 'pfcp far handler' });
    const pureCodeText = pureCodeRes.content.map(c => c.text).join('\n');
    expect(pureCodeText).not.toContain('**Glossary**');

    //   - Completely nonexistent gibberish snake_case stays silent (no false seeding)
    const gibberishBag = expandQueryWithGlossary(loaded, db, 'foobar_baz_qux nonexistent_fake_fn');
    expect(gibberishBag).toBeNull();

    //   - Hallucinated snake_case identifiers built from real domain stems (`upf_far_rule_lookup`)
    //     are split and recovered via the scoped glossary, even in locate mode (`includeCode: false`)!
    const hallucinatedExp = expandQueryWithGlossary(loaded, db, 'upf_far_rule_lookup pfcp_far_handler');
    expect(hallucinatedExp).not.toBeNull();
    expect(hallucinatedExp!.seedCandidates.some(s => s.name === 'upf_pfcp_find_far')).toBe(true);

    const locateRecoveredRes = await new UpstreamExplore(createUpstreamExploreGraph(cg, { likePrefilter: false }), {
      names: { explore: 'codegraph explore', node: 'codegraph node' },
      served: new Set(['explore', 'node']),
    }).execute('codegraph_explore', { query: 'upf_far_rule_lookup pfcp_far_handler', includeCode: false });
    const locateRecoveredText = locateRecoveredRes.content.map(c => c.text).join('\n');
    expect(locateRecoveredText).toContain('**Glossary**');
    expect(locateRecoveredText).toContain('upf_pfcp_find_far');

    // 4g. Verify P1 lifecycle: review-lock preservation, export-review, status summary, and CODEGRAPH_NO_CATCHUP
    const upfYamlPath = path.join(dataDir, 'glossaries', 'src-upf.glossary.yml');
    const upfDocs = parseGlossaryYaml(fs.readFileSync(upfYamlPath, 'utf8'), upfYamlPath);
    const farEntry = upfDocs[0]!.terms.find(t => t.stem === 'far');
    expect(farEntry).toBeDefined();
    farEntry!.zh = '人工锁定转发动作规则';
    farEntry!.aliases.push('人工锁定转发规则');
    farEntry!.reviewed = true;
    farEntry!.locked = true;
    fs.writeFileSync(upfYamlPath, serializeGlossaryYaml(upfDocs[0]!), 'utf8');

    // Re-running generate with --refresh must preserve reviewed/locked human edits!
    const regen = await generateRepoGlossary(db, {
      projectRoot: repoRoot,
      dataDir,
      providerConfig: { provider: 'none' },
      minFreq: 2,
      refreshCache: true,
      scopes: ['src/upf'],
    });
    expect(regen.stats.preservedReviewedCount).toBeGreaterThanOrEqual(1);
    expect(regen.manifest.files.find(f => f.scope === 'src/upf')?.hasChineseTerms).toBe(true);
    expect(regen.manifest.files.find(f => f.scope === 'src/amf')?.hasChineseTerms).toBe(true);
    const upfAfter = parseGlossaryYaml(fs.readFileSync(upfYamlPath, 'utf8'), upfYamlPath)[0]!;
    const farAfter = upfAfter.terms.find(t => t.stem === 'far');
    expect(farAfter?.zh).toBe('人工锁定转发动作规则');
    expect(farAfter?.reviewed).toBe(true);
    expect(farAfter?.locked).toBe(true);

    // Corrupted existing YAML must make `generateRepoGlossary` fail loudly instead of silently wiping locks
    const brokenPath = path.join(dataDir, 'glossaries', 'src-broken.glossary.yml');
    fs.writeFileSync(brokenPath, 'contexts:\n  - name: "broken\n    terms: [bad', 'utf8');
    await expect(
      generateRepoGlossary(db, {
        projectRoot: repoRoot,
        dataDir,
        providerConfig: { provider: 'none' },
        minFreq: 2,
        scopes: ['src/upf'],
      }),
    ).rejects.toThrow(/Refusing to overwrite corrupted glossary file/i);
    fs.unlinkSync(brokenPath);

    // Export Markdown review checklist
    const reviewMdPath = path.join(dataDir, 'glossaries', 'review.md');
    expect(runGlossaryExportReview(repoRoot, dataDir, { top: '10', output: reviewMdPath })).toBe(0);
    const reviewMd = fs.readFileSync(reviewMdPath, 'utf8');
    expect(reviewMd).toContain('# Repository Glossary Review Checklist');
    expect(reviewMd).toContain('人工锁定转发动作规则');
    expect(reviewMd).toContain('[x]');

    // Status summary reports scopes, reviewed count, and zero uncovered dirs
    const statusSum = getGlossaryStatusSummary(db, repoRoot, dataDir);
    expect(statusSum.exists).toBe(true);
    expect(statusSum.scopeCount).toBeGreaterThanOrEqual(2);
    expect(statusSum.reviewedTerms).toBeGreaterThanOrEqual(1);

    // MCPEngine with catchUp: false opens the project cleanly and does NOT arm a pending catch-up gate
    const { MCPEngine: DistMCPEngine } = require('../dist/mcp/engine') as typeof import('../src/mcp/engine');
    const mcpEngine = new DistMCPEngine({ watch: false, catchUp: false });
    await mcpEngine.ensureInitialized(repoRoot, true);
    expect(mcpEngine.hasDefaultCodeGraph()).toBe(true);
    const mcpStatusRes = await mcpEngine.getToolHandler().execute('status', {});
    expect(mcpStatusRes.content.map(c => c.text).join('\n')).not.toContain('Index refresh is still running');
    // Dynamic tool description: `tools/list` appends glossary guidance ONLY when glossary exists & enabled
    const listedWithGlossary = mcpEngine.getToolHandler().getTools();
    const exploreWithGloss = listedWithGlossary.find(t => t.name === 'explore');
    expect(exploreWithGloss?.description).toContain('Chinese business terms');
    expect(exploreWithGloss?.description).toContain('Exploration guidance');
    expect(exploreWithGloss!.description.length).toBeLessThanOrEqual(500);
    const qDescWith = (exploreWithGloss?.inputSchema.properties.query as { description: string } | undefined)?.description ?? '';
    expect(qDescWith).toContain('Active repo glossary');
    expect(qDescWith).toContain('alone or mixed with known exact symbols/file paths');

    // Local-handshake proxy `tools/list` matches the same manifest-backed glossary note without opening SQLite
    const proxyScript = `
      const { runLocalHandshakeProxy } = require(${JSON.stringify(path.resolve(__dirname, '../dist/mcp/proxy.js'))});
      runLocalHandshakeProxy({
        root: ${JSON.stringify(repoRoot)},
        getDaemonSocket: () => new Promise(() => {}),
        makeEngine: () => { throw new Error('must not instantiate engine for tools/list'); },
      });
    `;
    const { spawnSync } = require('node:child_process') as typeof import('node:child_process');
    const proxyRun = spawnSync(process.execPath, ['-e', proxyScript], {
      input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) + '\n',
      encoding: 'utf8',
      timeout: 5000,
    });
    expect(proxyRun.status).toBe(0);
    const proxyReply = JSON.parse(proxyRun.stdout.trim().split(/\r?\n/)[0]!) as {
      result?: { tools?: Array<{ name: string; description: string; inputSchema?: { properties?: { query?: { description?: string } } } }> };
    };
    const proxyExplore = proxyReply.result?.tools?.find(t => t.name === 'explore');
    expect(proxyExplore?.description).toContain('Chinese business terms');
    expect(exploreWithGloss?.description).toContain(proxyExplore!.description);
    expect(proxyExplore?.inputSchema?.properties?.query?.description).toBe(qDescWith);
    const prevDisable = process.env.CODEGRAPH_DISABLE_GLOSSARY;
    process.env.CODEGRAPH_DISABLE_GLOSSARY = '1';
    try {
      const listedDisabled = mcpEngine.getToolHandler().getTools();
      const exploreDisabled = listedDisabled.find(t => t.name === 'explore');
      expect(exploreDisabled?.description).not.toContain('Chinese');
      expect(exploreDisabled?.description).toContain('as they appear in the code');
      const qDescDisabled = (exploreDisabled?.inputSchema.properties.query as { description: string } | undefined)?.description ?? '';
      expect(qDescDisabled).not.toContain('Active repo glossary');
      expect(qDescDisabled).not.toContain('Chinese');
    } finally {
      if (prevDisable !== undefined) process.env.CODEGRAPH_DISABLE_GLOSSARY = prevDisable;
      else delete process.env.CODEGRAPH_DISABLE_GLOSSARY;
    }

    // Verify atomic YAML writes left no lingering `.tmp.*` artifacts
    const glossDirEntries = fs.readdirSync(path.join(dataDir, 'glossaries'));
    expect(glossDirEntries.some(f => f.includes('.tmp.'))).toBe(false);

    // Verify subprocess timeout fails fast (throws promptly without 3x retry amplification)
    const tTimeout0 = Date.now();
    await expect(
      generateRepoGlossary(db, {
        projectRoot: repoRoot,
        dataDir,
        providerConfig: {
          provider: 'cmd',
          llmCmd: `"${process.execPath}" -e "setTimeout(()=>{}, 10000)"`,
          timeoutMs: 300,
        },
        minFreq: 2,
        refreshCache: true,
        scopes: ['src/amf'],
      }),
    ).rejects.toThrow(/timed out/i);
    // If timeouts were retried 3x with 2.5s+5s backoff, this would take >8.4s; fail-fast completes in <3.5s
    expect(Date.now() - tTimeout0).toBeLessThan(3500);
    await mcpEngine.stopAndDrain();

    // 5. Verify `removeDirectory` (`codegraph uninit`) preserves `glossaries/`
    cg.close();
    await cg.whenIdle();
    removeDirectory(repoRoot);
    expect(fs.existsSync(path.join(dataDir, 'glossaries', 'src-upf.glossary.yml'))).toBe(true);
  }, 60_000);

  it('recovers struct/enum children and field/enum_member parentName+siblings even when leaf contains edges are pruned', async () => {
    const repoRoot = makeTempRepo();
    writeFiles(repoRoot, {
      'src/upf/pfcp_sess.h': `
typedef enum pfcp_state_e {
  PFCP_STATE_IDLE = 0,
  PFCP_STATE_ACTIVE = 1,
  PFCP_STATE_CLOSING = 2,
} pfcp_state_t;

typedef struct pfcp_pdr_s {
  int pdr_id;
  int far_id;
  pfcp_state_t pdr_state;
} pfcp_pdr_t;
`,
      'src/upf/pfcp_sess.c': `
#include "pfcp_sess.h"
int pfcp_pdr_activate(pfcp_pdr_t *pdr) {
  pdr->pdr_state = PFCP_STATE_ACTIVE;
  return pdr->pdr_id + pdr->far_id;
}
`,
    });

    const cg = await CodeGraph.init(repoRoot, { silent: true });
    await cg.indexAll();
    const db = cg.getExploreQueryConnection();

    // Confirm leaf contains edges (`struct -> field`, `enum -> enum_member`) really are pruned by default
    const leafContains = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM edges e
         JOIN nodes t ON t.id = e.target
         WHERE e.kind = 'contains' AND t.kind IN ('field', 'enum_member')`,
      )
      .get() as { cnt: number };
    expect(leafContains.cnt).toBe(0);

    const extracted = extractGlossaryCandidates(db, { projectRoot: repoRoot, minFreq: 2 });
    const allSamples = extracted.scopes.flatMap(s => s.candidates.flatMap(c => c.samples));

    // Struct sample still recovers its child field names via line-range fallback
    const structSample = allSamples.find(s => s.kind === 'struct' && s.name === 'pfcp_pdr_t');
    expect(structSample).toBeDefined();
    expect(structSample?.siblings).toEqual(expect.arrayContaining(['pdr_id', 'far_id']));

    // Field or enum_member sample still recovers parentName and siblings via line-range fallback
    const memberSample = allSamples.find(
      s => (s.kind === 'field' && s.name === 'pdr_id') || (s.kind === 'enum_member' && s.name === 'PFCP_STATE_ACTIVE'),
    );
    expect(memberSample).toBeDefined();
    expect(memberSample?.parentName).toBeTruthy();
    expect((memberSample?.siblings ?? []).length).toBeGreaterThan(0);

    cg.close();
    await cg.whenIdle();
  }, 30_000);

  it('aligns scopes to module DESIGN.md, extracts multi-line C comments/Chinese logs/snippets, enforces maxTotalStems, and survives partial batch failures', async () => {
    const repoRoot = makeTempRepo();
    writeFiles(repoRoot, {
      'hert_crsp/mm/DESIGN.md': `# 移动性管理模块 (MM) 设计文档

## 1. 模块概述
MM 模块负责基带单元 (BBU) 的无线移动性管理、切换控制与前传链路调度。

## 2. 缩略语表
| 缩写 | 英文全称 | 中文业务名 | 说明 |
| --- | --- | --- | --- |
| CPR | Common Public Radio | 通用公共无线接口 | 前传数据帧与光纤链路控制 |
| RRM | Radio Resource Management | 无线资源管理 | 小区无线资源分配与切换判决 |
`,
      'hert_crsp/mm/cpr_ctrl.h': `
/**
 * 前传光纤链路配置结构体
 * 负责维护 CPR 通道状态和定时参数
 */
typedef struct cpr_link_cfg_s {
  int cpr_link_id;
  int cpr_tx_power;
  int rrm_cell_id;
} cpr_link_cfg_t;

int cpr_link_setup(cpr_link_cfg_t *cfg);
int cpr_link_release(cpr_link_cfg_t *cfg);
int rrm_cell_handover(cpr_link_cfg_t *cfg);
int rrm_cell_measure(cpr_link_cfg_t *cfg);
int rrm_cell_release(cpr_link_cfg_t *cfg);
`,
      'hert_crsp/mm/cpr_ctrl.c': `
#include "cpr_ctrl.h"
int cpr_link_setup(cpr_link_cfg_t *cfg) {
  const char *msg = "前传链路配置初始化失败";
  if (!cfg) return -1;
  return cfg->cpr_link_id + cfg->cpr_tx_power + (int)msg[0];
}
int cpr_link_release(cpr_link_cfg_t *cfg) {
  return cfg ? cfg->cpr_link_id : 0;
}
int rrm_cell_handover(cpr_link_cfg_t *cfg) {
  return cfg ? cfg->rrm_cell_id : 0;
}
int rrm_cell_measure(cpr_link_cfg_t *cfg) {
  return cfg ? cfg->rrm_cell_id + 1 : 0;
}
int rrm_cell_release(cpr_link_cfg_t *cfg) {
  return cfg ? cfg->rrm_cell_id + 2 : 0;
}
`,
      'hert_crsp/log/DESIGN.md': `【模块概述】
LOG 日志子系统负责基带黑匣子日志采集与环形缓存落盘。
BBL - Black Box Log (黑匣子日志)，用于单板异常复位现场记录。
`,
      'hert_crsp/log/bbl_ring.c': `
typedef struct bbl_ring_s {
  int bbl_head;
  int bbl_tail;
  int bbl_depth;
} bbl_ring_t;
int bbl_ring_write(bbl_ring_t *r) { return r ? r->bbl_head : 0; }
int bbl_ring_flush(bbl_ring_t *r) { return r ? r->bbl_tail : 0; }
`,
    });

    const cg = await CodeGraph.init(repoRoot, { silent: true });
    await cg.indexAll();
    const db = cg.getExploreQueryConnection();
    const dataDir = cg.getDataDirectory();

    // 1. Verify DESIGN.md scope alignment, two-layer DESIGN.md extraction, multi-line comments, Chinese logs, and code snippets
    const extracted = extractGlossaryCandidates(db, {
      projectRoot: repoRoot,
      minFreq: 2,
      maxTotalStems: 1000,
    });
    const mmScope = extracted.scopes.find(s => s.id === 'hert_crsp/mm');
    const logScope = extracted.scopes.find(s => s.id === 'hert_crsp/log');
    expect(mmScope).toBeDefined();
    expect(logScope).toBeDefined();
    expect(mmScope!.designDocPath).toBe('hert_crsp/mm/DESIGN.md');
    expect(mmScope!.designDocSummary).toContain('无线移动性管理');
    expect(logScope!.designDocPath).toBe('hert_crsp/log/DESIGN.md');
    expect(logScope!.designDocSummary).toContain('黑匣子日志');

    const cprCand = mmScope!.candidates.find(c => c.stem === 'cpr')!;
    expect(cprCand).toBeDefined();
    expect((cprCand.designDocEvidence ?? []).some(line => line.includes('通用公共无线接口'))).toBe(true);
    // Multi-line C block comment and Chinese log string must both be captured
    const allComments = cprCand.samples.flatMap(s => s.nearbyComments ?? []);
    expect(allComments.some(c => c.includes('前传光纤链路配置结构体') || c.includes('前传链路配置初始化失败'))).toBe(true);
    // Compact code snippet attached for struct/function samples
    expect(cprCand.samples.some(s => Boolean(s.snippet && s.snippet.includes('cpr_link_id')))).toBe(true);

    // Prompt contains DESIGN.md overview, stem evidence, snippet, confidence, and omits definition by default
    const defaultPrompt = buildBatchPrompt(extracted.repoName, mmScope!, [cprCand], true, false);
    expect(defaultPrompt).toContain('Module Design Document (hert_crsp/mm/DESIGN.md)');
    expect(defaultPrompt).toContain('[DESIGN.md]');
    expect(defaultPrompt).toContain('code:');
    expect(defaultPrompt).toContain('"confidence":');
    expect(defaultPrompt).not.toContain('"definition":');

    const defPrompt = buildBatchPrompt(extracted.repoName, mmScope!, [cprCand], false, true);
    expect(defPrompt).toContain('"definition":');

    // 2. Enforce strict `maxTotalStems` global cap
    const capped = extractGlossaryCandidates(db, {
      projectRoot: repoRoot,
      minFreq: 2,
      maxTotalStems: 2,
    });
    const cappedTotal = capped.scopes.reduce((acc, s) => acc + s.candidates.length, 0);
    expect(cappedTotal).toBeLessThanOrEqual(2);

    // 3. Fault-tolerant batching: batch 1 succeeds, batch 2 fails -> partial results still written + cached!
    const counterFile = path.join(repoRoot, '.batch-counter.txt');
    const mockScriptPath = path.join(repoRoot, '.mock-llm.cjs');
    fs.writeFileSync(
      mockScriptPath,
      `const fs = require('fs');
const input = fs.readFileSync(0, 'utf8');
const counterFile = ${JSON.stringify(counterFile)};
const n = (fs.existsSync(counterFile) ? Number(fs.readFileSync(counterFile, 'utf8')) : 0) + 1;
fs.writeFileSync(counterFile, String(n), 'utf8');
if (n === 2) {
  process.stderr.write('simulated transient stall\\n');
  process.exit(1);
}
const m = input.match(/Marked stems to expand \\(\\d+\\): (.+)/);
const stems = m ? [...m[1].matchAll(/"([^"]+)"/g)].map(x => x[1]) : [];
const items = stems.map(stem => ({
  stem,
  english: stem === 'cpr' ? 'Common Public Radio' : stem === 'rrm' ? 'Radio Resource Management' : stem === 'bbl' ? 'Black Box Log' : stem.toUpperCase(),
  zh: stem === 'cpr' ? '通用公共无线接口' : stem === 'rrm' ? '无线资源管理' : stem === 'bbl' ? '黑匣子日志' : stem,
  aliases: stem === 'cpr' ? ['前传接口'] : [],
  confidence: stem === 'cpr' || stem === 'rrm' || stem === 'bbl' ? 'high' : 'low',
  evidence: 'DESIGN.md术语表',
}));
process.stdout.write(JSON.stringify({ scopeSummary: '测试模块', scopeAliases: ['测试模块'], items }));
`,
      'utf8',
    );

    const genRes = await generateRepoGlossary(db, {
      projectRoot: repoRoot,
      dataDir,
      providerConfig: {
        provider: 'cmd',
        llmCmd: `"${process.execPath}" "${mockScriptPath}"`,
      },
      minFreq: 2,
      batchSize: 1,
      concurrency: 1,
      scopes: ['hert_crsp/mm'],
    });

    expect(genRes.stats.batchesPlanned).toBeGreaterThanOrEqual(2);
    expect(genRes.stats.failedBatches).toBe(1);
    expect(genRes.stats.verifiedCount + genRes.stats.conventionalCount).toBeGreaterThanOrEqual(1);

    // Local YAML is compact (no sampleSymbols, no definition, no duplicate aliases)
    const mmYamlPath = path.join(dataDir, 'glossaries', 'hert_crsp-mm.glossary.yml');
    const mmYaml = fs.readFileSync(mmYamlPath, 'utf8');
    expect(mmYaml).not.toContain('sampleSymbols:');
    expect(mmYaml).not.toContain('definition:');

    cg.close();
    await cg.whenIdle();
  }, 30_000);

  it('rescores pre-relevance cache entries once, including incremental YAML, without dropping offline translations', async () => {
    const projectRoot = makeTempRepo();
    writeFiles(projectRoot, { 'src/dpm/service.c': 'int dpm_open(void);\nint dpm_read(void);\nint dpm_free(void);\n' });
    const cg = await CodeGraph.init(projectRoot, { index: true });
    try {
      const db = cg.getExploreQueryConnection();
      const dataDir = cg.getDataDirectory();
      const opts = { projectRoot, dataDir, minFreq: 3, scopes: ['src/dpm'], providerConfig: { provider: 'none' as const } };
      const snapshot = extractGlossaryCandidates(db, opts);
      const scope = snapshot.scopes.find(s => s.id === 'src/dpm')!;
      const candidate = scope.candidates.find(c => c.stem === 'dpm')!;
      const legacy = {
        key: [scope.id, 'dpm', candidate.contextHash].join('\t'), scope: scope.id, stem: 'dpm',
        contextHash: candidate.contextHash, english: 'Data Plane Manager', zh: '数据面管理', aliases: [],
        verification: { status: 'verified', passed: true }, updatedAt: new Date().toISOString(),
      };
      writeFiles(dataDir, { 'glossaries/.cache/expansions.jsonl': JSON.stringify(legacy) + '\n' });
      const offline = await generateRepoGlossary(db, opts);
      expect(offline.documents.flatMap(d => d.terms).find(t => t.stem === 'dpm')?.zh).toBe('数据面管理');
      for (const incremental of [false, true]) {
        const preview = await generateRepoGlossary(db, { ...opts, dryRun: true, incremental });
        expect(preview.stats.batchesPlanned).toBe(1);
      }
      const importResponsesPath = path.join(projectRoot, 'answers.jsonl');
      fs.writeFileSync(importResponsesPath, JSON.stringify({
        batchId: 'src/dpm#1', response: JSON.stringify({ items: [{ ...legacy, relevance: 5 }] }),
      }));
      const updated = await generateRepoGlossary(db, { ...opts, incremental: true, importResponsesPath });
      expect(updated.documents.flatMap(d => d.terms).find(t => t.stem === 'dpm')?.relevance).toBe(5);
      const next = await generateRepoGlossary(db, { ...opts, dryRun: true });
      expect(next.stats.batchesPlanned).toBe(0);
      expect(next.stats.cacheHits).toBe(1);
    } finally {
      cg.close();
      await cg.whenIdle();
    }
  });

  it('boosts DESIGN.md stems before maxTotalStems cutoff, drops relevance=1 from YAML (cached), keeps relevance=2, and ranks export-review by relevance', async () => {
    const repoRoot = makeTempRepo();
    writeFiles(repoRoot, {
      'hert_crsp/dpm/DESIGN.md': `# 数据面管理模块 (DPM)
## 缩略语表
| 缩写 | 英文全称 | 中文 |
| --- | --- | --- |
| DPM | Data Plane Manager | 数据面管理 |
`,
      'hert_crsp/dpm/dpm_core.c': `
int dpm_open(void) { return 1; }
int dpm_read(void) { return 2; }
int dpm_free(void) { return 3; }
int brm_open(void) { return 1; }
int brm_read(void) { return 2; }
int brm_free(void) { return 3; }
int lmt_open(void) { return 1; }
int lmt_read(void) { return 2; }
int lmt_free(void) { return 3; }
`,
    });

    const cg = await CodeGraph.init(repoRoot, { silent: true });
    await cg.indexAll();
    const db = cg.getExploreQueryConnection();
    const dataDir = cg.getDataDirectory();

    // 1. Pre-cutoff DESIGN.md boost: `dpm` (in DESIGN.md table) beats equal-frequency `brm` and `lmt`
    const extracted = extractGlossaryCandidates(db, {
      projectRoot: repoRoot,
      scopes: ['hert_crsp/dpm'],
      minFreq: 3,
    });
    const dpmScope = extracted.scopes.find(s => s.id === 'hert_crsp/dpm')!;
    const dpmCand = dpmScope.candidates.find(c => c.stem === 'dpm')!;
    const brmCand = dpmScope.candidates.find(c => c.stem === 'brm')!;
    expect(dpmCand.priorityScore).toBeGreaterThan(brmCand.priorityScore * 1.4);

    // Prompt requests `relevance` 1..5
    const prompt = buildBatchPrompt(extracted.repoName, dpmScope, [dpmCand], false, false);
    expect(prompt).toContain('"relevance":');
    expect(prompt).toContain('Separate accuracy');

    // Tight maxTotalStems=1 keeps `dpm` over equal-frequency undocumented stems
    const capped = extractGlossaryCandidates(db, {
      projectRoot: repoRoot,
      scopes: ['hert_crsp/dpm'],
      minFreq: 3,
      maxTotalStems: 1,
    });
    expect(capped.scopes[0]!.candidates.map(c => c.stem)).toEqual(['dpm']);

    // 2. Generate with mock LLM returning relevance=5 (dpm), relevance=2 (brm), relevance=1 (lmt)
    const mockScriptPath = path.join(repoRoot, '.mock-rel-llm.cjs');
    fs.writeFileSync(
      mockScriptPath,
      `process.stdout.write(JSON.stringify({
        scopeSummary: '数据面管理',
        scopeAliases: ['dpm', '数据面管理'],
        items: [
          { stem: 'dpm', english: 'Data Plane Manager', zh: '数据面管理', aliases: ['数据面'], confidence: 'high', relevance: 5, evidence: 'DESIGN.md术语表' },
          { stem: 'brm', english: 'Buffer Resource Module', zh: '缓冲资源模块', aliases: ['缓冲模块'], confidence: 'high', relevance: 2, evidence: '通用工程词' },
          { stem: 'lmt', english: '', zh: '', aliases: [], confidence: 'high', relevance: 1, evidence: '无检索价值噪音' }
        ]
      }));`,
      'utf8',
    );

    const first = await generateRepoGlossary(db, {
      projectRoot: repoRoot,
      dataDir,
      providerConfig: { provider: 'cmd', llmCmd: `"${process.execPath}" "${mockScriptPath}"` },
      scopes: ['hert_crsp/dpm'],
      minFreq: 3,
      retryFailedVerification: false,
    });
    expect(first.stats.droppedNoiseCount).toBe(1);
    const yamlPath = path.join(dataDir, 'glossaries', 'hert_crsp-dpm.glossary.yml');
    const yamlText = fs.readFileSync(yamlPath, 'utf8');
    expect(yamlText).toContain('stem: dpm');
    expect(yamlText).toContain('relevance: 5');
    expect(yamlText).toContain('stem: brm');
    expect(yamlText).toContain('relevance: 2');
    // relevance=1 is omitted from emitted YAML
    expect(yamlText).not.toContain('stem: lmt');

    // 3. Re-running hits cache for ALL 3 stems (including dropped relevance=1!) -> 0 LLM calls
    const second = await generateRepoGlossary(db, {
      projectRoot: repoRoot,
      dataDir,
      providerConfig: { provider: 'cmd', llmCmd: `"${process.execPath}" -e "process.exit(99)"` },
      scopes: ['hert_crsp/dpm'],
      minFreq: 3,
    });
    expect(second.stats.batchesCalled).toBe(0);
    expect(second.stats.cacheHits).toBe(3);
    expect(second.stats.droppedNoiseCount).toBe(1);

    // 4. export-review displays `Rel` column and ranks relevance=5 ahead of relevance=2
    const reviewPath = path.join(dataDir, 'glossaries', 'review-rel.md');
    runGlossaryExportReview(repoRoot, dataDir, { output: reviewPath });
    const reviewMd = fs.readFileSync(reviewPath, 'utf8');
    expect(reviewMd).toContain('| Rel |');
    expect(reviewMd).toContain('5/5');
    expect(reviewMd).toContain('2/5');
    expect(reviewMd.indexOf('`dpm`')).toBeLessThan(reviewMd.indexOf('`brm`'));

    // 5. Supersequence retry preserves first-pass `relevance` and never asks for literal `"relevance": 1`
    const retryPromptCapture = path.join(repoRoot, '.retry-prompt.txt');
    const retryMockPath = path.join(repoRoot, '.mock-retry-rel.cjs');
    fs.writeFileSync(
      retryMockPath,
      `const fs = require('fs');
const input = fs.readFileSync(0, 'utf8');
if (input.includes('failed the deterministic supersequence verifier')) {
  fs.writeFileSync(${JSON.stringify(retryPromptCapture)}, input, 'utf8');
  // Even if retry omits or echoes relevance=1, generator must keep first-pass relevance=5
  process.stdout.write(JSON.stringify({
    items: [
      { stem: 'dpm', english: 'Data Plane Manager', zh: '数据面管理', aliases: ['数据面'], confidence: 'high', relevance: 1, evidence: 'retry fix' }
    ]
  }));
} else {
  process.stdout.write(JSON.stringify({
    scopeSummary: '数据面管理',
    scopeAliases: ['dpm', '数据面管理'],
    items: [
      { stem: 'dpm', english: 'Wrong Plane Manager', zh: '数据面管理', aliases: ['数据面'], confidence: 'high', relevance: 5, evidence: 'DESIGN.md术语表' },
      { stem: 'brm', english: 'Buffer Resource Module', zh: '缓冲资源模块', aliases: ['缓冲模块'], confidence: 'high', relevance: 2, evidence: '通用工程词' },
      { stem: 'lmt', english: 'Limit Marker Tag', zh: '临时标记', aliases: [], confidence: 'high', relevance: 1, evidence: '无检索价值噪音' }
    ]
  }));
}`,
      'utf8',
    );
    const retryRun = await generateRepoGlossary(db, {
      projectRoot: repoRoot,
      dataDir,
      providerConfig: { provider: 'cmd', llmCmd: `"${process.execPath}" "${retryMockPath}"` },
      scopes: ['hert_crsp/dpm'],
      minFreq: 3,
      refreshCache: true,
      retryFailedVerification: true,
    });
    expect(retryRun.stats.retriedItems).toBe(1);
    expect(retryRun.stats.recoveredOnRetry).toBe(1);
    expect(fs.readFileSync(retryPromptCapture, 'utf8')).not.toContain('"relevance"');
    const retryYaml = fs.readFileSync(yamlPath, 'utf8');
    expect(retryYaml).toContain('stem: dpm');
    expect(retryYaml).toContain('relevance: 5');
    expect(retryYaml).not.toContain('stem: lmt');

    cg.close();
    await cg.whenIdle();
  }, 30_000);

  it('caps per-file seeds at 2 in pass 1 before backfilling to 4, and aligns C++ header-to-definition glossary boosts via cppAliases', async () => {
    const repoRoot = makeTempRepo();
    const write = (rel: string, content: string) => {
      const abs = path.join(repoRoot, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, 'utf8');
    };

    // 1. Three dense context files (5 `qrz_*` symbols each) + two sparse implementation files
    for (const i of [1, 2, 3]) {
      write(
        `src/ctx/ctx_${i}.c`,
        [1, 2, 3, 4, 5].map(j => `int qrz_ctx_${i}_item_${j}(int x) { return x + ${j}; }`).join('\n') + '\n',
      );
    }
    write('src/ctx/rule_match.c', 'int z_qrz_apply(int x) { return x * 2; }\n');
    write('src/ctx/handler.c', 'int z_qrz_handle(int x) { return x * 3; }\n');

    // 2. C++ header-only glossary scope (`inc/qwx`) paired with an implementation file (`impl/qwx`)
    //    plus a decoy file (`other/decoy.cpp`) that is NOT in the glossary scope.
    write(
      'inc/qwx/engine.hpp',
      'namespace demo {\nclass QwxEngine {\npublic:\n  int qwx_dispatch(int value);\n};\n}\n',
    );
    write(
      'impl/qwx/engine.cpp',
      '#include "../../inc/qwx/engine.hpp"\nnamespace demo {\nint QwxEngine::qwx_dispatch(int value) { return value + 42; }\n}\n',
    );
    write(
      'other/decoy.cpp',
      'int qwx_decoy(int v) { return v + 1; }\n',
    );

    const cg = await CodeGraph.init(repoRoot);
    try {
      await cg.indexAll();
      const dataDir = cg.getDataDirectory();
      const glossDir = path.join(dataDir, 'glossaries');
      fs.mkdirSync(glossDir, { recursive: true });

      const writeDoc = (fname: string, doc: import('../src/glossary').ScopedGlossaryDocument) => {
        fs.writeFileSync(path.join(glossDir, fname), serializeGlossaryYaml(doc), 'utf8');
      };
      writeDoc('src-ctx.glossary.yml', {
        scope: 'src/ctx',
        name: 'src/ctx',
        domainVisionStatement: 'QRZ context and matching',
        paths: ['src/ctx/**'],
        scopeAliases: ['src/ctx', 'ctx'],
        terms: [
          {
            stem: 'qrz', name: 'QRZ', english: 'Query Rule Zone', zh: '规则区域',
            definition: '', aliases: ['qrz', '规则区域'],
            category: 'domain', verification: 'verified', frequency: 17,
          },
        ],
      });
      writeDoc('inc-qwx.glossary.yml', {
        scope: 'inc/qwx',
        name: 'inc/qwx',
        domainVisionStatement: 'QWX engine interface',
        paths: ['inc/qwx/**'],
        scopeAliases: ['inc/qwx'],
        terms: [
          {
            stem: 'qwx', name: 'QWX', english: 'Quantum Wire Exchange', zh: '量子交换',
            definition: '', aliases: ['qwx', '量子交换'],
            category: 'domain', verification: 'verified', frequency: 5,
          },
        ],
      });

      clearGlossaryCache();
      const db = cg.getExploreQueryConnection();
      const loaded = loadRepoGlossary(dataDir, repoRoot)!;

      // Pass 1 keeps 2 per dense context file (2*3=6), leaving room for the 2 sparse files
      const exp = expandQueryWithGlossary(loaded, db, '规则区域', { maxSeeds: 10 })!;
      const seedFiles = exp.seedCandidates.map(s => s.filePath.replace(/\\/g, '/'));
      const uniqueFiles = new Set(seedFiles);
      expect(uniqueFiles.has('src/ctx/rule_match.c')).toBe(true);
      expect(uniqueFiles.has('src/ctx/handler.c')).toBe(true);
      expect(exp.seedCandidates).toHaveLength(10);
      // Pass 2 backfills remaining 2 slots up to <= 4 per file
      const counts = new Map<string, number>();
      for (const f of seedFiles) counts.set(f, (counts.get(f) ?? 0) + 1);
      for (const c of counts.values()) expect(c).toBeLessThanOrEqual(4);

      // C++ declaration in `inc/qwx/engine.hpp` -> definition in `impl/qwx/engine.cpp` keeps glossary boost
      const exploreRes = await new UpstreamExplore(createUpstreamExploreGraph(cg, { likePrefilter: false }), {
        names: { explore: 'codegraph explore', node: 'codegraph node' },
        served: new Set(['explore', 'node']),
      }).execute('codegraph_explore', { query: '量子交换', includeCode: false });
      const text = exploreRes.content.map(c => c.text).join('\n');
      const implIdx = text.indexOf('impl/qwx/engine.cpp');
      const decoyIdx = text.indexOf('other/decoy.cpp');
      expect(implIdx).toBeGreaterThan(-1);
      if (decoyIdx !== -1) {
        expect(implIdx).toBeLessThan(decoyIdx);
      }
    } finally {
      clearGlossaryCache();
      cg.close();
      await cg.whenIdle();
    }
  }, 30_000);

  it('auto-downgrades legacy codeagentcli missing --effort across concurrent batches, and fails fast on non-degradable CLI errors', async () => {
    const repoRoot = makeTempRepo();
    const write = (rel: string, content: string) => {
      const abs = path.join(repoRoot, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, 'utf8');
    };
    write(
      'src/dsp/srs_ctrl.c',
      `
int srs_datactrl_init(void) { return 0; }
int srs_datactrl_start(void) { return 0; }
int srs_datactrl_stop(void) { return 0; }
int uudp_pkt_send(void) { return 0; }
int uudp_pkt_recv(void) { return 0; }
int uudp_pkt_drop(void) { return 0; }
int prach_slot_cfg(void) { return 0; }
int prach_slot_run(void) { return 0; }
int prach_slot_clr(void) { return 0; }
`,
    );

    const makeFakeBin = (name: string, scriptBody: string): string => {
      const jsPath = path.join(repoRoot, `${name}.cjs`);
      fs.writeFileSync(jsPath, scriptBody, 'utf8');
      if (process.platform === 'win32') {
        const cmdPath = path.join(repoRoot, `${name}.cmd`);
        fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`, 'utf8');
        return cmdPath;
      }
      const shPath = path.join(repoRoot, name);
      fs.writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`, 'utf8');
      fs.chmodSync(shPath, 0o755);
      return shPath;
    };

    const cg = await CodeGraph.init(repoRoot, { silent: true });
    try {
      await cg.indexAll();
      const db = cg.getExploreQueryConnection();
      const dataDir = cg.getDataDirectory();

      // 1. Legacy `codeagentcli` rejecting `--effort` succeeds across all concurrent batches with 0 failures
      const legacyBin = makeFakeBin(
        '.fake-legacy-codeagent',
        `const fs = require('fs');
const args = process.argv.slice(2);
const input = fs.readFileSync(0, 'utf8');
if (args.includes('--effort')) {
  process.stderr.write("error: unknown option '--effort'\\n");
  process.exit(1);
}
const m = input.match(/Marked stems to expand \\(\\d+\\): (.+)/);
const stems = m ? [...m[1].matchAll(/"([^"]+)"/g)].map(x => x[1]) : [];
const map = {
  srs: ['Sounding Reference Signal', '探测参考信号'],
  uudp: ['User Plane UDP', '用户面UDP'],
  prach: ['Physical Random Access Channel', '物理随机接入信道'],
};
const items = stems.map(stem => ({
  stem,
  english: map[stem] ? map[stem][0] : stem.toUpperCase(),
  zh: map[stem] ? map[stem][1] : stem,
  aliases: [],
  confidence: 'high',
  relevance: 5,
  evidence: '3GPP常识',
}));
process.stdout.write(JSON.stringify({ scopeSummary: 'NR DSP 控制模块', scopeAliases: ['dsp', 'srs'], items }));
`,
      );

      const logs: string[] = [];
      const res = await generateRepoGlossary(db, {
        projectRoot: repoRoot,
        dataDir,
        providerConfig: {
          provider: 'codeagent',
          llmBin: legacyBin,
          effort: 'low',
        },
        minFreq: 3,
        batchSize: 1,
        concurrency: 2,
        scopes: ['src/dsp'],
        onProgress: (m) => logs.push(m),
      });

      expect(res.stats.batchesPlanned).toBeGreaterThanOrEqual(3);
      expect(res.stats.failedBatches).toBe(0);
      expect(res.stats.verifiedCount + res.stats.conventionalCount).toBeGreaterThanOrEqual(3);
      const downgradeLogs = logs.filter((l) => l.includes('does not support --effort'));
      expect(downgradeLogs).toHaveLength(1);

      // 2. Non-degradable CLI usage error (`unknown option '--model'`) fails fast instead of spawning every batch
      const failFastCounter = path.join(repoRoot, '.failfast-count.txt');
      const brokenBin = makeFakeBin(
        '.fake-broken-codeagent',
        `const fs = require('fs');
const c = ${JSON.stringify(failFastCounter)};
const n = (fs.existsSync(c) ? Number(fs.readFileSync(c, 'utf8')) : 0) + 1;
fs.writeFileSync(c, String(n), 'utf8');
process.stderr.write("error: unknown option '--model'\\n");
process.exit(1);
`,
      );

      await expect(
        generateRepoGlossary(db, {
          projectRoot: repoRoot,
          dataDir,
          refreshCache: true,
          providerConfig: {
            provider: 'codeagent',
            llmBin: brokenBin,
            model: 'unsupported-model',
            effort: 'low',
          },
          minFreq: 3,
          batchSize: 1,
          concurrency: 1,
          scopes: ['src/dsp'],
        }),
      ).rejects.toThrow(/unknown option '--model'/i);

      // Must stop after the very first batch instead of running all >= 3 batches
      expect(Number(fs.readFileSync(failFastCounter, 'utf8'))).toBe(1);
    } finally {
      cg.close();
      await cg.whenIdle();
    }
  }, 30_000);
});
