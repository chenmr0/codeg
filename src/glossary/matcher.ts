/**
 * Online Deterministic Glossary Loader, Layered Fuzzy Matcher, Multi-Scope Router
 * & Candidate Symbol Resolver (v2).
 *
 * Key v2 capabilities:
 *   1. Field-layered CJK Bigram + English-stem fuzzy index (sub-2ms in-memory):
 *      - Layer 1 (`aliases` / `zh` / `english`, weight 1.0): exact + span-guarded
 *        substring match + high-overlap fuzzy alias/English match -> direct stem expansion.
 *      - Layer 2 (`domainVisionStatement`): ONLY assists Scope Routing score; NEVER
 *        directly injects code stems.
 *      - Layer 3 (`definition`, weight 0.35, boilerplate stopwords stripped): fallback-only
 *        when Layer 1 yields zero domain matches, or feeds Just-in-Time candidate hints.
 *   2. Multi-Scope Parallel Activation + Exclusive-Domain-Stem Penalty Exemption:
 *      - Co-activates Top-2/3 scopes when a multi-scope term matches (e.g. "移动性管理"
 *        across `src/amf` & `src/mme`) or Top-2 scope scores are within ~32%, with
 *        reserved seed slots per activated scope.
 *      - If a high-specificity `domain` stem (e.g. `far`, `attach`) does NOT exist
 *        inside the routed scope(s) but hits another scope, exempts that symbol from
 *        the 0.65x out-of-scope penalty.
 *   3. Broadened Just-in-Time Glossary Hints:
 *      - Triggers on empty/low-confidence hits, fallback fuzzy hits, OR when the query
 *        still has unmatched high-information tokens (e.g. `IMS`, `证书签发`), echoing
 *        unmatched tokens + Top-5 core domain stems for the active/closest scope(s).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { SqliteDatabase } from '../db/sqlite-adapter';
import { isGeneratedFile } from '../extraction/generated-detection';
import { GLOBAL_SCOPE_ID } from './extractor';
import { GLOSSARIES_SUBDIR } from './generator';
import type {
  GlossaryMatch,
  GlossaryQueryExpansion,
  GlossaryRelevance,
  GlossaryScopeHint,
  GlossarySeedCandidate,
  GlossaryTermEntry,
  ScopedGlossaryDocument,
} from './types';
import { parseGlossaryYaml } from './yaml-format';

const MAX_GLOSSARY_FILE_BYTES = 2 * 1024 * 1024;
const MAX_GLOSSARY_FILES = 512;
const MAX_CACHE_PROJECTS = 16;

function getRelevanceMultiplier(relevance: GlossaryRelevance | undefined, isReviewed: boolean): number {
  if (relevance === undefined) return 1.0;
  switch (relevance) {
    case 5: return 1.35;
    case 4: return 1.15;
    case 3: return 0.95;
    case 2: return 0.3;
    case 1: return isReviewed ? 0.3 : 0;
  }
}

const HAS_CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/;

/**
 * High-frequency generic CJK engineering/telecom boilerplate words stripped
 * ONLY from Layer 2/3 fuzzy `definition` and `domainVisionStatement` indexing
 * so generic prose never triggers cross-module false positives.
 */
const FUZZY_CJK_STOPWORDS = new Set<string>([
  '处理', '管理', '配置', '消息', '请求', '响应', '接口', '状态', '数据', '系统',
  '功能', '模块', '网络', '节点', '协议', '服务', '控制', '参数', '信息', '上下文',
  '操作', '执行', '支持', '用于', '负责', '实现', '进行', '包括', '相关', '以及',
  '通过', '可以', '当前', '主要', '结构', '定义', '表示', '存储', '维护', '核心',
  '网元', '子系统', '代码', '函数', '符号', '内部', '外部', '机制', '流程', '过程',
  '场景', '模式', '类型', '方式', '规则', '标准', '基于', '之间', '中的', '下的',
  '提供', '完成', '使用', '对应', '获取', '设置', '需要', '允许', '触发', '记录',
  '标识', '控制面', '用户面', '信令', '报文', '通信', '核心网', '架构', '基础',
  '通用', '默认', '全局', '局部', '交互', '转发', '传输', '连接', '会话', '单元',
  '算法', '计算', '技术', '机制', '方案', '方法', '策略', '数据', '比特', '定时', '时器',
]);

/**
 * High-frequency English boilerplate words stripped from fuzzy Layer 2/3 matching.
 */
const FUZZY_EN_STOPWORDS = new Set<string>([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'over', 'used',
  'using', 'handl', 'manag', 'config', 'messag', 'request', 'respons', 'interfac',
  'stat', 'data', 'system', 'funct', 'modul', 'network', 'nod', 'protocol',
  'servic', 'control', 'paramet', 'context', 'operat', 'support', 'bas',
  'between', 'open5gs', 'subsystem', 'cor', 'lay', 'plan', 'typ', 'mod', 'info',
  'inform', 'rul', 'identifi', 'id', 'are', 'not', 'can', 'has', 'its', 'via',
  'per', 'all', 'any', 'how', 'where', 'what', 'when', 'does', 'code', 'file',
]);

/**
 * Conversational / question filler words stripped when detecting unmatched
 * high-information query tokens for Just-in-Time Glossary Hints.
 */
const QUERY_FILLER_PHRASES = [
  '怎么实现', '如何实现', '在哪里', '在哪儿', '是什么', '为什么', '怎么做', '如何做',
  '怎么处理', '如何处理', '帮我查', '帮我找', '帮我看', '请帮我', '查一下', '看一下',
  '逻辑是什么', '流程是什么', '代码位置', '源码位置', '怎么', '如何', '哪里', '在哪',
  '什么', '哪个', '哪些', '请问', '帮我', '查看', '看看', '一下', '里面', '当中',
  '代码', '源码', '实现', '逻辑', '流程', '方法', '函数', '文件', '位置', '机制',
  '这个', '那个', '以及', '或者', '并且', '相关', '关于', '用来', '用于', '怎么',
];

const QUERY_FILLER_EN = new Set<string>([
  'how', 'what', 'where', 'when', 'why', 'which', 'who', 'does', 'did', 'is', 'are',
  'the', 'a', 'an', 'in', 'on', 'at', 'of', 'to', 'for', 'with', 'by', 'from', 'and',
  'or', 'not', 'be', 'do', 'can', 'code', 'file', 'func', 'function', 'method', 'class',
  'struct', 'find', 'show', 'check', 'get', 'set', 'logic', 'flow', 'impl', 'handle',
]);

/**
 * Generic structural directory leaf names excluded from symmetric `stem === scopeLeaf`
 * ownership boosting so layout folders (`src`, `common`, `util`, `api`, etc.) never steal
 * routing when a homonymous stem is matched.
 */
const GENERIC_STRUCTURAL_SCOPE_LEAVES = new Set<string>([
  'src', 'source', 'sources', 'inc', 'include', 'includes', 'hdr', 'hdrs', 'header', 'headers',
  'lib', 'libs', 'pkg', 'app', 'apps', 'cmd', 'bin', 'common', 'core', 'base', 'shared',
  'util', 'utils', 'helper', 'helpers', 'internal', 'detail', 'details', 'private', 'public',
  'api', 'apis', 'interface', 'interfaces', 'type', 'types', 'model', 'models', 'msg', 'msgs',
  'message', 'messages', 'proto', 'protos', 'config', 'configs', 'cfg', 'doc', 'docs',
  'test', 'tests', 'example', 'examples', 'tool', 'tools', 'script', 'scripts', 'vendor',
  'third-party', 'third_party', 'log', 'logs',
]);

/**
 * Compact English engineering synonym groups used ONLY inside fuzzy Layer 1/3
 * matching so an Agent guessing `"downlink cache"` or `"billing report"` still
 * connects to `"Buffering Action Rule"` (`bar`) or `"Usage Reporting Rule"` (`urr`).
 */
const EN_FUZZY_SYNONYMS: Record<string, string[]> = {
  cache: ['buffer', 'buff'],
  cach: ['buffer', 'buff'],
  buffer: ['cache', 'cach', 'buff'],
  buff: ['cache', 'cach', 'buffer'],
  route: ['forward'],
  rout: ['forward'],
  forward: ['route', 'rout'],
  proxy: ['relay'],
  prox: ['relay'],
  relay: ['proxy', 'prox'],
  bill: ['charge', 'charg', 'account'],
  charge: ['bill', 'account'],
  charg: ['bill', 'account'],
  account: ['charge', 'charg', 'bill'],
  quota: ['usage', 'limit', 'report'],
  roam: ['inter', 'plmn'],
  subscribe: ['user', 'ue'],
  subscrib: ['user', 'ue'],
  page: ['wake'],
  pag: ['wake'],
  handover: ['switch'],
  handov: ['switch'],
  verify: ['authent', 'authentic', 'auth'],
  verif: ['authent', 'authentic', 'auth'],
  authent: ['auth', 'verify', 'verif'],
  authentic: ['auth', 'verify', 'verif'],
  cipher: ['encrypt', 'crypt'],
  ciph: ['encrypt', 'crypt'],
  encrypt: ['cipher', 'ciph', 'crypt'],
  firewall: ['ipfw', 'filter'],
  firewal: ['ipfw', 'filter'],
  tunnel: ['gtp', 'tun', 'teid'],
  tunn: ['gtp', 'tun', 'teid'],
  packet: ['pkt', 'pkbuf'],
  pack: ['pkt', 'pkbuf'],
};

interface IndexedAlias {
  aliasNorm: string;
  aliasCompact: string;
  aliasRaw: string;
  isCjk: boolean;
  term: GlossaryTermEntry;
  doc: ScopedGlossaryDocument;
  /** Precomputed fuzzy features for Layer-1 fuzzy alias/English matching */
  cjkBigrams: Set<string>;
  enStems: Set<string>;
}

interface IndexedFuzzyTerm {
  term: GlossaryTermEntry;
  doc: ScopedGlossaryDocument;
  /** Filtered informative CJK bigrams from `definition` */
  defBigrams: Set<string>;
  /** Filtered informative English stems from `english` + `definition` */
  defEnStems: Set<string>;
  /** Informative CJK bigrams from `zh` + `aliases` */
  aliasBigrams: Set<string>;
  /** Informative English stems from `english` + `aliases` */
  aliasEnStems: Set<string>;
}

interface IndexedScopeVision {
  doc: ScopedGlossaryDocument;
  visionBigrams: Set<string>;
  visionEnStems: Set<string>;
}

export interface LoadedRepoGlossary {
  glossaryDir: string;
  documents: ScopedGlossaryDocument[];
  /** Sorted longest-first for greedy longest-match term resolution */
  aliases: IndexedAlias[];
  /** Scope routing triggers: lowercase trigger -> scope docs */
  scopeTriggers: Array<{
    triggerNorm: string;
    triggerCompact: string;
    isCjk: boolean;
    doc: ScopedGlossaryDocument;
  }>;
  /** Layer-2 scope vision index (Scope Routing ONLY — never injects code stems) */
  scopeVisions: IndexedScopeVision[];
  /** Layer-1/3 fuzzy term index */
  fuzzyTerms: IndexedFuzzyTerm[];
  /** Per-scope lookup into `fuzzyTerms` for O(|scope|) hint ranking */
  fuzzyTermsByScope: Map<string, IndexedFuzzyTerm[]>;
  /** IDF weights for CJK bigrams and English stems across glossary corpus */
  featureIdf: Map<string, number>;
  /** Map scopeId -> ScopedGlossaryDocument */
  byScope: Map<string, ScopedGlossaryDocument>;
  /** All stems known to this glossary */
  allStems: Set<string>;
}

const glossaryCache = new Map<string, { stamp: string; value: LoadedRepoGlossary }>();

/**
 * Lightweight CJK action/noun bridge used ONLY when a query contains Chinese
 * characters AND purely as secondary corroboration alongside scoped repo
 * glossary stems (never overrides repo glossary terms, never fires on pure
 * English/symbol queries).
 */
const CJK_CORE_ACTION_BRIDGE: ReadonlyArray<[string, string[]]> = [
  ['建立请求', ['establish', 'establishment', 'est', 'setup', 'request', 'req']],
  ['建立接受', ['establish', 'establishment', 'est', 'accept']],
  ['建立拒绝', ['establish', 'establishment', 'est', 'reject', 'rej']],
  ['修改请求', ['modify', 'modification', 'mod', 'request', 'req']],
  ['释放请求', ['release', 'rel', 'request', 'req']],
  ['注册请求', ['registration', 'register', 'reg', 'request', 'req']],
  ['注册接受', ['registration', 'register', 'reg', 'accept']],
  ['附着请求', ['attach', 'request', 'req']],
  ['附着接受', ['attach', 'accept']],
  ['去注册', ['deregistration', 'deregister', 'dereg']],
  ['注销', ['deregistration', 'deregister', 'dereg', 'detach']],
  ['建立', ['establish', 'establishment', 'est', 'setup', 'create']],
  ['创建', ['create', 'add', 'new', 'alloc', 'setup']],
  ['分配', ['alloc', 'allocate', 'assign', 'pool']],
  ['释放', ['release', 'rel', 'free', 'remove', 'delete']],
  ['删除', ['remove', 'delete', 'del', 'free']],
  ['查找', ['find', 'lookup', 'search', 'get']],
  ['查询', ['find', 'lookup', 'query', 'get', 'search']],
  ['搜索', ['find', 'search', 'lookup']],
  ['处理', ['handle', 'handler', 'recv', 'process', 'proc']],
  ['接收', ['recv', 'receive', 'handle', 'rx']],
  ['发送', ['send', 'tx', 'transmit', 'build']],
  ['构造', ['build', 'encode', 'pack', 'make']],
  ['构建', ['build', 'encode', 'create']],
  ['编译', ['compile', 'build', 'parse']],
  ['打开', ['open', 'init', 'setup']],
  ['关闭', ['close', 'fini', 'final']],
  ['转换', ['to', 'conv', 'convert', 'parse']],
  ['编码', ['encode', 'enc', 'build', 'pack']],
  ['解码', ['decode', 'dec', 'parse', 'unpack']],
  ['解析', ['decode', 'parse', 'dec', 'handle']],
  ['校验', ['verify', 'check', 'validate', 'auth']],
  ['验证', ['verify', 'check', 'validate', 'auth']],
  ['鉴权', ['auth', 'authentication', 'authenticate']],
  ['认证', ['auth', 'authentication', 'authenticate']],
  ['加密', ['cipher', 'encrypt', 'enc', 'security', 'sec']],
  ['完整性', ['integrity', 'mac', 'sec']],
  ['安全模式', ['security', 'mode', 'sec']],
  ['安全能力', ['security', 'capability']],
  ['握手', ['handshake']],
  ['派生', ['derive', 'kdf', 'key', 'gen']],
  ['生成', ['generate', 'gen', 'build', 'create', 'derive']],
  ['推导', ['derive', 'kdf', 'key']],
  ['密钥', ['key', 'kdf', 'kausf', 'kseaf', 'kamf', 'knas']],
  ['切换准备', ['handover', 'preparation', 'prepare', 'ho']],
  ['切换', ['handover', 'ho', 'switch']],
  ['寻呼', ['paging', 'page']],
  ['会话', ['session', 'sess']],
  ['上下文', ['context', 'ctx']],
  ['状态机', ['sm', 'fsm', 'state']],
  ['定时器', ['timer', 'tmr', 'timeout']],
  ['超时', ['timeout', 'tmo', 'expire', 'timer']],
  ['心跳', ['heartbeat']],
  ['关联', ['association', 'assoc', 'associate', 'setup']],
  ['修改', ['modify', 'modification', 'mod', 'update']],
  ['更新', ['update', 'upd', 'modify', 'mod']],
  ['激活', ['activate', 'activation', 'act']],
  ['去激活', ['deactivate', 'deactivation', 'deact']],
  ['附着', ['attach']],
  ['分离', ['detach']],
  ['注册', ['registration', 'register', 'reg']],
  ['请求', ['request', 'req']],
  ['响应', ['response', 'rsp', 'resp']],
  ['应答', ['reply', 'response', 'rsp', 'ack']],
  ['接受', ['accept']],
  ['拒绝', ['reject', 'rej']],
  ['失败', ['failure', 'fail', 'error', 'reject']],
  ['通知', ['notify', 'notification', 'ind']],
  ['上报', ['report', 'reporting', 'ind']],
  ['报告', ['report', 'reporting']],
  ['订阅', ['subscription', 'subscribe', 'sub']],
  ['签约', ['subscription', 'subscriber', 'sub', 'data']],
  ['用户面', ['upf', 'up']],
  ['控制面', ['cp']],
  ['隧道', ['tunnel', 'tun', 'teid', 'gtp']],
  ['承载', ['bearer']],
  ['规则', ['rule']],
  ['转发', ['forward', 'forwarding']],
  ['检测', ['detection', 'detect']],
  ['策略', ['policy']],
  ['计费', ['charging', 'acc']],
  ['切片', ['slice', 'nssai', 'snssai']],
  ['路由', ['route', 'routing', 'trie']],
  ['配置', ['config', 'cfg', 'configuration']],
  ['初始化', ['init', 'initialize', 'setup']],
  ['发现', ['discovery', 'discover']],
  ['选择', ['select', 'selection']],
  ['重传', ['retransmit', 'retry']],
  ['缓存', ['buffer', 'buffering', 'cache']],
  ['阻塞', ['block', 'wait']],
  ['等待', ['wait', 'block']],
  ['流控', ['flow', 'control', 'throttle']],
  ['两阶段提交', ['two', 'phase', 'commit', 'committer', '2pc']],
  ['提交', ['commit', 'submit']],
  ['回滚', ['rollback', 'abort']],
  ['冻结', ['freeze']],
  ['合并', ['merge', 'compact', 'compaction']],
  ['压缩', ['compact', 'compaction', 'compress']],
  ['转储', ['dump', 'minor', 'flush']],
  ['回放', ['replay']],
  ['追加', ['append']],
  ['扫描', ['scan', 'iter', 'iterator']],
  ['排序', ['sort']],
  ['加锁', ['lock', 'latch']],
  ['同步', ['sync']],
  ['异步', ['async']],
  ['恢复', ['recover', 'recovery', 'restore']],
  ['备份', ['backup']],
  ['调度', ['schedule', 'scheduler']],
  ['淘汰', ['evict', 'wash', 'gc']],
  ['写入', ['write', 'put', 'insert']],
  ['读取', ['read', 'get', 'fetch']],
];

// -----------------------------------------------------------------------------
// Normalization & Lightweight Fuzzy Feature Extractors (CJK Bigrams + EN Stems)
// -----------------------------------------------------------------------------

function normalizeQueryText(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * Strip whitespace adjacent to CJK characters so `"5G 会话管理"` matches `"5G会话管理"`,
 * `"N4 接口"` matches `"N4接口"`, and `"QoS 流标识"` matches `"QoS流标识"`.
 */
function normalizeCjkCompact(text: string): string {
  return text
    .toLowerCase()
    .replace(/\s+(?=[\u3400-\u9fff\uf900-\ufaff])/g, '')
    .replace(/(?<=[\u3400-\u9fff\uf900-\ufaff])\s+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Light English stemmer for fuzzy matching against `english` and `definition`.
 */
export function lightEnglishStem(word: string): string {
  let w = word.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (w.length <= 3) return w;
  for (const suffix of ['ation', 'ition', 'ment', 'ness', 'ing', 'ied', 'ies', 'ion', 'ity', 'ed', 'er', 'or', 'es', 's']) {
    if (w.endsWith(suffix) && w.length - suffix.length >= 3) {
      w = w.slice(0, -suffix.length);
      break;
    }
  }
  return w;
}

/**
 * Extract CJK character bigrams from `text`.
 * When `filterStopwords` is true (Layer 2 `domainVisionStatement` and Layer 3 `definition`),
 * strips high-frequency generic engineering/telecom boilerplate phrases BEFORE generating
 * bigrams so generic prose cannot pollute fuzzy matches.
 */
export function extractCjkBigrams(text: string, filterStopwords: boolean): Set<string> {
  const out = new Set<string>();
  if (!text) return out;
  let cleaned = text;
  if (filterStopwords) {
    // Replace multi-char stopwords first so boundary bigrams across removed boilerplate don't form falsely
    for (const sw of FUZZY_CJK_STOPWORDS) {
      if (sw.length >= 3 && cleaned.includes(sw)) {
        cleaned = cleaned.split(sw).join(' ');
      }
    }
    for (const sw of FUZZY_CJK_STOPWORDS) {
      if (sw.length === 2 && cleaned.includes(sw)) {
        cleaned = cleaned.split(sw).join(' ');
      }
    }
  }
  for (const run of cleaned.match(/[\u3400-\u9fff\uf900-\ufaff]{2,}/g) ?? []) {
    for (let i = 0; i < run.length - 1; i++) {
      const bg = run.slice(i, i + 2);
      if (filterStopwords && FUZZY_CJK_STOPWORDS.has(bg)) continue;
      out.add(`zh:${bg}`);
    }
  }
  return out;
}

/**
 * Extract stemmed English tokens from `text` (with optional stopword filtering).
 */
export function extractFuzzyEnStems(text: string, filterStopwords: boolean, expandSynonyms = false): Set<string> {
  const out = new Set<string>();
  if (!text) return out;
  for (const raw of text.toLowerCase().match(/[a-z][a-z0-9]{2,20}|[2-6]g[a-z]{0,4}/g) ?? []) {
    const stem = lightEnglishStem(raw);
    if (stem.length < 3) continue;
    if (filterStopwords && FUZZY_EN_STOPWORDS.has(stem)) continue;
    out.add(`en:${stem}`);
    if (expandSynonyms) {
      const syns = Object.hasOwn(EN_FUZZY_SYNONYMS, stem) ? EN_FUZZY_SYNONYMS[stem] : undefined;
      if (syns) {
        for (const s of syns) out.add(`en:${s}`);
      }
    }
  }
  return out;
}

/**
 * Compute IDF-weighted asymmetric overlap between query features and target features.
 * Returns { score, hitCount, precision, coverage }.
 */
function scoreFeatureOverlap(
  queryFeats: Set<string>,
  targetFeats: Set<string>,
  featureIdf: Map<string, number>,
): { score: number; hitCount: number; coverage: number; precision: number } {
  if (queryFeats.size === 0 || targetFeats.size === 0) {
    return { score: 0, hitCount: 0, coverage: 0, precision: 0 };
  }
  let hitCount = 0;
  let weightedHits = 0;
  let totalTargetWeight = 0;
  let totalQueryWeight = 0;

  for (const f of targetFeats) {
    const idf = featureIdf.get(f) ?? 1.5;
    totalTargetWeight += idf;
    if (queryFeats.has(f)) {
      hitCount++;
      weightedHits += idf;
    }
  }
  if (hitCount === 0) return { score: 0, hitCount: 0, coverage: 0, precision: 0 };

  for (const f of queryFeats) {
    totalQueryWeight += featureIdf.get(f) ?? 1.5;
  }

  const coverage = weightedHits / Math.max(1e-6, totalTargetWeight);
  const precision = weightedHits / Math.max(1e-6, totalQueryWeight);
  // F1-like blend scaled by raw IDF mass so rare specific bigrams beat generic ones
  const harmonic = (2 * coverage * precision) / Math.max(1e-6, coverage + precision);
  const score = weightedHits * 0.45 + harmonic * 4.0;
  return { score, hitCount, coverage, precision };
}

// -----------------------------------------------------------------------------
// Glossary Discovery & Stat-Cached Loader
// -----------------------------------------------------------------------------

export interface LoadRepoGlossaryOptions {
  /**
   * Explicitly opt into loading repo-checked-in `.contextive/*.glossary.yml` files.
   * Disabled by default to prevent untrusted repository prompt injection and
   * duplicate scope loading (can also be enabled via `CODEGRAPH_GLOSSARY_LOAD_CONTEXTIVE=1`).
   */
  includeContextive?: boolean;
}

function discoverGlossaryFiles(
  dataDir: string,
  projectRoot?: string,
  includeContextive = false,
): string[] {
  const dirs = [path.join(dataDir, GLOSSARIES_SUBDIR)];
  const allowContextive =
    includeContextive || process.env.CODEGRAPH_GLOSSARY_LOAD_CONTEXTIVE === '1';
  if (projectRoot && allowContextive) {
    const contextiveDir = path.join(projectRoot, '.contextive');
    if (fs.existsSync(contextiveDir)) dirs.push(contextiveDir);
  }

  const files: string[] = [];
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    try {
      const dirFiles: string[] = [];
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (files.length + dirFiles.length >= MAX_GLOSSARY_FILES) break;
        if (entry.isSymbolicLink() || !entry.isFile()) continue;
        if (!/\.glossary\.ya?ml$/i.test(entry.name)) continue;
        dirFiles.push(path.join(dir, entry.name));
      }
      // Sort within each directory so local `.codegraph-wx/glossaries/` always takes
      // precedence over `.contextive/` when deduplicating overlapping scopes.
      dirFiles.sort();
      files.push(...dirFiles);
    } catch {
      // Ignore unreadable directory
    }
  }
  return files;
}

/**
 * Load and compile all scoped `*.glossary.yml` files for a project (stat-cached),
 * including the in-memory field-layered CJK Bigram + English stem index.
 */
export function loadRepoGlossary(
  dataDir: string,
  projectRoot?: string,
  options: LoadRepoGlossaryOptions = {},
): LoadedRepoGlossary | null {
  const glossaryDir = path.join(dataDir, GLOSSARIES_SUBDIR);
  const includeContextive =
    options.includeContextive === true || process.env.CODEGRAPH_GLOSSARY_LOAD_CONTEXTIVE === '1';
  const files = discoverGlossaryFiles(dataDir, projectRoot, includeContextive);
  if (files.length === 0) {
    glossaryCache.delete(glossaryDir);
    return null;
  }

  const stampParts: string[] = [`ctx:${includeContextive ? '1' : '0'}`];
  const readableFiles: string[] = [];
  for (const file of files) {
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_GLOSSARY_FILE_BYTES) continue;
      stampParts.push(`${file}:${stat.size}:${stat.mtimeMs}`);
      readableFiles.push(file);
    } catch {
      // Skip disappeared file
    }
  }
  if (readableFiles.length === 0) return null;

  const stamp = stampParts.join('|');
  const hit = glossaryCache.get(glossaryDir);
  if (hit?.stamp === stamp) return hit.value;

  const documents: ScopedGlossaryDocument[] = [];
  const byScope = new Map<string, ScopedGlossaryDocument>();
  const aliases: IndexedAlias[] = [];
  const scopeTriggers: LoadedRepoGlossary['scopeTriggers'] = [];
  const scopeVisions: IndexedScopeVision[] = [];
  const fuzzyTerms: IndexedFuzzyTerm[] = [];
  const fuzzyTermsByScope = new Map<string, IndexedFuzzyTerm[]>();
  const allStems = new Set<string>();
  const featureDocFreq = new Map<string, number>();

  const bumpDf = (feats: Set<string>) => {
    for (const f of feats) {
      featureDocFreq.set(f, (featureDocFreq.get(f) ?? 0) + 1);
    }
  };

  for (const file of readableFiles) {
    try {
      const content = fs.readFileSync(file, 'utf8');
      const parsedDocs = parseGlossaryYaml(content, file);
      for (const doc of parsedDocs) {
        // Deduplicate scopes strictly: first-seen scope (local `.codegraph-wx/glossaries/`
        // ahead of `.contextive/`) owns the scope so duplicate files never double-index.
        if (byScope.has(doc.scope)) continue;
        byScope.set(doc.scope, doc);
        documents.push(doc);

        // Register scope routing triggers & Layer-2 domainVisionStatement index
        if (doc.scope !== GLOBAL_SCOPE_ID) {
          const leaf = doc.scope.split('/').filter(Boolean).pop() ?? doc.scope;
          const triggerList = new Set<string>([doc.scope, leaf, ...doc.scopeAliases]);
          for (const rawTrig of triggerList) {
            const norm = normalizeQueryText(rawTrig);
            if (norm.length < 2) continue;
            scopeTriggers.push({
              triggerNorm: norm,
              triggerCompact: normalizeCjkCompact(norm),
              isCjk: HAS_CJK_RE.test(norm),
              doc,
            });
          }

          const visionText = `${doc.domainVisionStatement} ${doc.scopeAliases.join(' ')}`;
          const visionBigrams = extractCjkBigrams(visionText, true);
          const visionEnStems = extractFuzzyEnStems(visionText, true, false);
          scopeVisions.push({ doc, visionBigrams, visionEnStems });
        }

        // Register term aliases (Layer 1) and filtered definition features (Layer 3)
        for (const term of doc.terms) {
          // Skip unreviewed noise entries (`relevance: 1`) if present in hand-edited/legacy YAML
          if (term.relevance === 1 && !term.reviewed && !term.locked) continue;
          allStems.add(term.stem);
          const candidateAliases = new Set<string>([
            term.stem,
            term.english,
            ...(term.zh ? [term.zh] : []),
            ...term.aliases,
          ]);

          const termAliasBigrams = new Set<string>();
          const termAliasEnStems = new Set<string>();

          for (const rawAlias of candidateAliases) {
            const norm = normalizeQueryText(rawAlias);
            if (norm.length < 2) continue;
            const isCjk = HAS_CJK_RE.test(norm);
            const cjkBigrams = isCjk ? extractCjkBigrams(norm, false) : new Set<string>();
            const enStems = extractFuzzyEnStems(norm, true, false);
            for (const b of cjkBigrams) termAliasBigrams.add(b);
            for (const e of enStems) termAliasEnStems.add(e);

            aliases.push({
              aliasNorm: norm,
              aliasCompact: normalizeCjkCompact(norm),
              aliasRaw: rawAlias.trim(),
              isCjk,
              term,
              doc,
              cjkBigrams,
              enStems,
            });
          }

          // Layer 3: filtered definition features (stopwords stripped!)
          const defBigrams = extractCjkBigrams(term.definition, true);
          const defEnStems = extractFuzzyEnStems(`${term.english} ${term.definition}`, true, false);

          const termAllFeats = new Set<string>([
            ...termAliasBigrams,
            ...termAliasEnStems,
            ...defBigrams,
            ...defEnStems,
          ]);
          bumpDf(termAllFeats);

          const indexedTerm: IndexedFuzzyTerm = {
            term,
            doc,
            defBigrams,
            defEnStems,
            aliasBigrams: termAliasBigrams,
            aliasEnStems: termAliasEnStems,
          };
          fuzzyTerms.push(indexedTerm);
          let scopeList = fuzzyTermsByScope.get(doc.scope);
          if (!scopeList) {
            scopeList = [];
            fuzzyTermsByScope.set(doc.scope, scopeList);
          }
          scopeList.push(indexedTerm);
        }
      }
    } catch {
      // Never let one malformed YAML break other glossaries
    }
  }

  if (documents.length === 0) return null;

  // Compute IDF over all glossary terms so rare technical bigrams (`漫游`, `前缀`, `寻呼`, `鉴权`)
  // vastly outweigh common bigrams.
  const totalTerms = Math.max(1, fuzzyTerms.length);
  const featureIdf = new Map<string, number>();
  for (const [feat, df] of featureDocFreq) {
    featureIdf.set(feat, Math.log((totalTerms + 1) / (df + 0.5)) + 0.5);
  }

  // Sort longest aliases first so specific multi-word phrases win over tiny substrings
  aliases.sort((a, b) => b.aliasCompact.length - a.aliasCompact.length);
  scopeTriggers.sort((a, b) => b.triggerCompact.length - a.triggerCompact.length);

  const compiled: LoadedRepoGlossary = {
    glossaryDir,
    documents,
    aliases,
    scopeTriggers,
    scopeVisions,
    fuzzyTerms,
    fuzzyTermsByScope,
    featureIdf,
    byScope,
    allStems,
  };

  if (glossaryCache.size >= MAX_CACHE_PROJECTS) {
    const oldest = glossaryCache.keys().next().value;
    if (oldest !== undefined) glossaryCache.delete(oldest);
  }
  glossaryCache.set(glossaryDir, { stamp, value: compiled });
  return compiled;
}

export function clearGlossaryCache(): void {
  glossaryCache.clear();
}

function matchesAliasInQuery(
  queryNorm: string,
  queryCompact: string,
  aliasNorm: string,
  aliasCompact: string,
  isCjk: boolean,
): boolean {
  if (!aliasNorm) return false;
  if (isCjk) {
    return queryCompact.includes(aliasCompact);
  }
  let pos = 0;
  while ((pos = queryNorm.indexOf(aliasNorm, pos)) !== -1) {
    const before = pos === 0 ? '' : queryNorm[pos - 1]!;
    const after = pos + aliasNorm.length >= queryNorm.length ? '' : queryNorm[pos + aliasNorm.length]!;
    const leftOk = !before || !/[a-z0-9_]/.test(before);
    const rightOk = !after || !/[a-z0-9_]/.test(after);
    if (leftOk && rightOk) return true;
    pos += 1;
  }
  return false;
}

function scopeToPathPrefix(scope: string): string | null {
  if (scope === GLOBAL_SCOPE_ID) return null;
  const cleaned = scope.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  return cleaned ? `${cleaned}/` : null;
}

function isCodeShapedIdentifier(tok: string): boolean {
  if (!tok || tok.length < 3) return false;
  if (tok.includes('_') || tok.includes('::') || tok.includes('.')) return true;
  // CamelCase / PascalCase with internal transition (e.g. `ObPlanCache`, `ObTxDesc`, `getMemHold`)
  if (/[a-z][A-Z]/.test(tok) || /[A-Z]{2,}[a-z]/.test(tok)) return true;
  return false;
}

/**
 * Extract high-information tokens from `query` that were NOT covered by any
 * matched alias, scope trigger, CJK action bridge, or conversational filler.
 * Used to trigger Just-in-Time Glossary Hints even on semi-hit queries (e.g. D04).
 */
function extractUnmatchedTokens(
  query: string,
  consumedPhrases: string[],
): string[] {
  // Collect literal code-shaped C/C++ identifiers (`ObPlanCache`, `rollback_to_explicit_savepoint`)
  // BEFORE lowercasing so we don't falsely call valid code symbols "Unmatched" in mixed queries.
  const codeIdentsLower = new Set<string>();
  if (consumedPhrases.length > 0) {
    for (const rawTok of query.split(/\s+/).filter(Boolean)) {
      const stripped = rawTok.replace(/^[("'\[`]+|[)"'\]`,;:.]+$/g, '');
      if (isCodeShapedIdentifier(stripped)) {
        codeIdentsLower.add(stripped.toLowerCase());
      }
    }
  }

  let residual = normalizeQueryText(query);
  // Strip consumed phrases longest-first
  const sortedConsumed = [...new Set(consumedPhrases)]
    .map(p => normalizeQueryText(p))
    .filter(p => p.length >= 2)
    .sort((a, b) => b.length - a.length);

  for (const p of sortedConsumed) {
    if (HAS_CJK_RE.test(p)) {
      const compactP = normalizeCjkCompact(p);
      if (compactP.length >= 2) {
        // Match the consumed CJK phrase even across optional internal spaces
        // (e.g. "N4 接口" / "5G 会话") WITHOUT collapsing spaces elsewhere in `residual`.
        const chars = [...compactP].map(ch => ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        residual = residual.replace(new RegExp(chars.join('\\s*'), 'gi'), ' ');
      }
    } else {
      const esc = p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      residual = residual.replace(new RegExp(`(?<![a-z0-9_])${esc}(?![a-z0-9_])`, 'gi'), ' ');
    }
  }

  // Strip Chinese question/conversational filler words
  for (const filler of QUERY_FILLER_PHRASES) {
    if (residual.includes(filler)) {
      residual = residual.split(filler).join(' ');
    }
  }
  // Remove punctuation & standalone 1-char CJK particles
  residual = residual.replace(/[？?！!，,。\.、；;：:（）()\[\]【】"'`<>《》/\\-]+/g, ' ');

  const unmatched: string[] = [];
  const seen = new Set<string>();

  for (const part of residual.split(/\s+/).filter(Boolean)) {
    // Extract CJK chunks of length >= 2 (ignoring 2-char pure generic boilerplate)
    for (const cjk of part.match(/[\u3400-\u9fff\uf900-\ufaff]{2,}/g) ?? []) {
      if (FUZZY_CJK_STOPWORDS.has(cjk)) continue;
      if (seen.has(cjk)) continue;
      seen.add(cjk);
      unmatched.push(cjk);
    }
    // Extract ASCII identifier/acronym tokens of length >= 2 (ignoring filler English & known code identifiers)
    for (const ascii of part.match(/[a-z0-9][a-z0-9_]{1,64}/gi) ?? []) {
      const low = ascii.toLowerCase();
      if (/^\d+$/.test(low)) continue;
      if (QUERY_FILLER_EN.has(low)) continue;
      if (codeIdentsLower.has(low)) continue;
      if (seen.has(low)) continue;
      seen.add(low);
      unmatched.push(ascii);
    }
  }

  return unmatched.slice(0, 6);
}

/**
 * Pick top core domain terms for a scope to display in a compact Just-in-Time Hint.
 * Ranks terms by lexical relevance to `unmatchedTokens` (primary) and `rawQuery`
 * (secondary) across `english`/`zh`/`aliases`/`definition`, skips stems already
 * displayed in the Glossary banner when alternatives exist, and fills remaining
 * slots by corpus frequency so high-value low-frequency terms (e.g. `bar`, `urr`,
 * `arp`) surface ahead of unrelated high-frequency boilerplate (`tlv`, `ies`).
 */
function selectHintDomainTermsForScope(
  glossary: LoadedRepoGlossary,
  doc: ScopedGlossaryDocument,
  options: {
    limit?: number;
    unmatchedTokens: string[];
    rawQuery: string;
    alreadyMatchedStems: ReadonlySet<string>;
    /** Stem frequencies observed in matched seed files & 1-hop graph neighbors */
    neighborhoodStemFreq?: ReadonlyMap<string, number>;
  },
): Array<{ stem: string; zh: string; english: string }> {
  const limit = options.limit ?? 5;
  const domainTerms = doc.terms.filter(t => t.category === 'domain' && t.stem.length >= 2);
  if (domainTerms.length === 0) return [];

  const unmatchedText = options.unmatchedTokens.join(' ');
  const primaryFeats = new Set<string>([
    ...extractCjkBigrams(unmatchedText, true),
    ...extractFuzzyEnStems(unmatchedText, true, true),
  ]);
  // Preserve 2-char unmatched CJK tokens even if not split into multiple bigrams
  const unmatchedCjkChunks: string[] = [];
  const unmatchedEnStems = new Set<string>();
  for (const tok of options.unmatchedTokens) {
    if (HAS_CJK_RE.test(tok)) {
      const compact = normalizeCjkCompact(tok);
      if (compact.length >= 2) {
        unmatchedCjkChunks.push(compact);
        for (const bg of extractCjkBigrams(compact, false)) {
          if (!FUZZY_CJK_STOPWORDS.has(bg.slice(3))) primaryFeats.add(bg);
        }
      }
    } else {
      for (const st of extractFuzzyEnStems(tok, false, true)) {
        unmatchedEnStems.add(st);
        primaryFeats.add(st);
      }
    }
  }

  const secondaryFeats = new Set<string>([
    ...extractCjkBigrams(options.rawQuery, true),
    ...extractFuzzyEnStems(options.rawQuery, true, true),
  ]);

  const indexedByStem = new Map<string, IndexedFuzzyTerm>();
  for (const ft of glossary.fuzzyTermsByScope.get(doc.scope) ?? []) {
    indexedByStem.set(ft.term.stem, ft);
  }

  const scored = domainTerms.map(term => {
    const ft = indexedByStem.get(term.stem);
    const aliasFeats = ft
      ? new Set<string>([...ft.aliasBigrams, ...ft.aliasEnStems])
      : new Set<string>([
          ...extractCjkBigrams(`${term.zh} ${term.aliases.join(' ')}`, false),
          ...extractFuzzyEnStems(`${term.english} ${term.aliases.join(' ')}`, true, false),
        ]);
    const defFeats = ft
      ? new Set<string>([...ft.defBigrams, ...ft.defEnStems])
      : new Set<string>([
          ...extractCjkBigrams(term.definition, true),
          ...extractFuzzyEnStems(`${term.english} ${term.definition}`, true, false),
        ]);

    let relevance = 0;
    if (primaryFeats.size > 0) {
      const aliasOv = scoreFeatureOverlap(primaryFeats, aliasFeats, glossary.featureIdf);
      const defOv = scoreFeatureOverlap(primaryFeats, defFeats, glossary.featureIdf);
      relevance += aliasOv.score * 2.2 + defOv.score * 1.1;
    }
    if (secondaryFeats.size > 0) {
      const secAliasOv = scoreFeatureOverlap(secondaryFeats, aliasFeats, glossary.featureIdf);
      const secDefOv = scoreFeatureOverlap(secondaryFeats, defFeats, glossary.featureIdf);
      relevance += secAliasOv.score * 0.55 + secDefOv.score * 0.25;
    }

    // Direct CJK substring match against zh/aliases/definition for unmatched tokens
    if (unmatchedCjkChunks.length > 0) {
      const zhAliasText = normalizeCjkCompact(`${term.zh} ${term.aliases.join(' ')}`);
      const defText = normalizeCjkCompact(term.definition);
      for (const chunk of unmatchedCjkChunks) {
        if (zhAliasText.includes(chunk)) {
          relevance += 3.5;
        } else if (defText.includes(chunk)) {
          relevance += 1.8;
        }
      }
    }

    // Direct English stem match against raw `english` words (captures e.g. `rule` in `* Rule`)
    if (unmatchedEnStems.size > 0) {
      const rawEngStems = extractFuzzyEnStems(term.english, false, false);
      for (const st of unmatchedEnStems) {
        if (rawEngStems.has(st)) relevance += 2.0;
      }
    }

    // Graph/file-neighborhood co-occurrence boost: when partial seeds already matched
    // (e.g. `sched_harq.cc`, `sched_ue.cc`), prefer domain stems actually used inside
    // those matched files and their 1-hop call/reference neighbors over unrelated top-level
    // high-frequency boilerplate (`eci`, `phich`, `ucs2`).
    const neighborCount = options.neighborhoodStemFreq?.get(term.stem) ?? 0;
    if (neighborCount > 0) {
      relevance += Math.min(5.5, Math.log2(neighborCount + 1) * 1.9);
    }

    const freq = term.frequency ?? 0;
    const freqPrior = Math.log10(freq + 1) * 0.55;
    const alreadyMatched = options.alreadyMatchedStems.has(term.stem);
    return {
      term,
      relevance,
      totalScore: relevance + freqPrior,
      freq,
      alreadyMatched,
    };
  });

  const compare = (a: (typeof scored)[number], b: (typeof scored)[number]): number =>
    b.totalScore - a.totalScore || b.freq - a.freq || a.term.stem.localeCompare(b.term.stem);

  const fresh = scored.filter(s => !s.alreadyMatched).sort(compare);
  const picked = fresh.length > 0
    ? fresh.slice(0, limit)
    : scored.sort(compare).slice(0, limit);

  return picked.map(s => ({
    stem: s.term.stem,
    zh: s.term.zh,
    english: s.term.english,
  }));
}

/**
 * Match a query against the loaded scoped glossary WITHOUT touching SQLite.
 * Implements:
 *   - Layer 1: Exact alias/zh/english match (with span-containment guard) + high-overlap fuzzy alias/English match
 *   - Layer 2: `domainVisionStatement` fuzzy scoring for Scope Routing ONLY
 *   - Layer 3: Boilerplate-filtered `definition` fuzzy fallback (weight 0.35, only if Layer 1 found 0 domain stems)
 *   - Multi-Scope Parallel Activation (co-activates tied/multi-scope terms like "移动性管理" across AMF & MME)
 *   - Unmatched token detection & candidate scope/term hints
 */
export function matchQueryAgainstGlossary(
  glossary: LoadedRepoGlossary,
  query: string,
): {
  routedScopes: string[];
  routedPathPrefixes: string[];
  matches: GlossaryMatch[];
  expandedStems: string[];
  domainStems: string[];
  engineeringStems: string[];
  cjkSupplementStems: string[];
  cjkConceptGroups: string[][];
  unmatchedTokens: string[];
  scopeHints: GlossaryScopeHint[];
  usedFuzzyFallback: boolean;
} {
  const queryNorm = normalizeQueryText(query);
  const queryCompact = normalizeCjkCompact(query);
  if (!queryNorm) {
    return {
      routedScopes: [],
      routedPathPrefixes: [],
      matches: [],
      expandedStems: [],
      domainStems: [],
      engineeringStems: [],
      cjkSupplementStems: [],
      cjkConceptGroups: [],
      unmatchedTokens: [],
      scopeHints: [],
      usedFuzzyFallback: false,
    };
  }

  const hasCjk = HAS_CJK_RE.test(queryNorm);
  const consumedPhrases: string[] = [];

  // ---------------------------------------------------------------------------
  // 1. Explicit Scope Routing via `scopeAliases` / directory leaf names
  // ---------------------------------------------------------------------------
  const scopeScores = new Map<string, number>();
  for (const trig of glossary.scopeTriggers) {
    if (!matchesAliasInQuery(queryNorm, queryCompact, trig.triggerNorm, trig.triggerCompact, trig.isCjk)) {
      continue;
    }
    const leaf = trig.doc.scope.split('/').pop()?.toLowerCase() ?? '';
    const weight = trig.triggerNorm === leaf ? 5.5 : trig.isCjk ? 3.5 : 2.5;
    scopeScores.set(trig.doc.scope, (scopeScores.get(trig.doc.scope) ?? 0) + weight);
    consumedPhrases.push(trig.triggerNorm);
  }
  // Snapshot scopes matched by explicit scopeTriggers BEFORE term/vision signals are blended in.
  const explicitTriggerScopes = new Set<string>(scopeScores.keys());

  // ---------------------------------------------------------------------------
  // 2. Layer 1A: Exact Alias / ZH / English Matching (longest-first + span guard)
  // ---------------------------------------------------------------------------
  interface RawHit {
    aliasRaw: string;
    aliasCompact: string;
    isCjk: boolean;
    term: GlossaryTermEntry;
    doc: ScopedGlossaryDocument;
    strength: number;
    source: 'exact_alias' | 'fuzzy_alias' | 'fuzzy_definition';
  }

  const rawHits: RawHit[] = [];
  const matchedDomainCjkSpans: string[] = [];
  const matchedLongCjkSpans: string[] = [];

  const isSwallowedByLongerSpans = (aliasCompact: string, spans: string[]): boolean => {
    if (spans.length === 0) return false;
    let masked = queryCompact;
    let strippedAny = false;
    for (const span of spans) {
      if (span.length > aliasCompact.length && span.includes(aliasCompact)) {
        masked = masked.split(span).join(' ');
        strippedAny = true;
      }
    }
    return strippedAny && !masked.includes(aliasCompact);
  };

  for (const entry of glossary.aliases) {
    if (!matchesAliasInQuery(queryNorm, queryCompact, entry.aliasNorm, entry.aliasCompact, entry.isCjk)) {
      continue;
    }

    // Full-category CJK span-containment guard (aliases are sorted longest-first):
    //   1) Skip any shorter `engineering` CJK alias (e.g. "接口"->api, "定时器"->timer)
    //      strictly swallowed inside an already-matched longer `domain` CJK alias
    //      (e.g. "数据库接口"->dbi, "寻呼定时器"->t3413).
    //   2) Skip ANY 2-char CJK alias (whether `engineering` OR `domain`, e.g. "定时"->timing)
    //      that only appears inside an already-matched >=3-char CJK alias (e.g. "定时器" or
    //      "寻呼定时器") and never occurs independently elsewhere in the query.
    if (entry.isCjk) {
      if (entry.term.category === 'engineering') {
        if (isSwallowedByLongerSpans(entry.aliasCompact, matchedDomainCjkSpans)) continue;
        if (entry.aliasCompact.length <= 2 && isSwallowedByLongerSpans(entry.aliasCompact, matchedLongCjkSpans)) {
          continue;
        }
      } else if (entry.aliasCompact.length <= 2) {
        if (isSwallowedByLongerSpans(entry.aliasCompact, matchedLongCjkSpans)) continue;
      }
    }
    if (entry.isCjk && entry.aliasCompact.length >= 3) {
      matchedLongCjkSpans.push(entry.aliasCompact);
      if (entry.term.category === 'domain') {
        matchedDomainCjkSpans.push(entry.aliasCompact);
      }
    }

    const isExactStemSelf = !entry.isCjk && entry.aliasNorm === entry.term.stem;
    const baseStrength = entry.isCjk
      ? 3.2 + Math.min(entry.aliasCompact.length, 10) * 0.22
      : isExactStemSelf
        ? 1.6
        : 2.6 + Math.min(entry.aliasNorm.length, 16) * 0.1;

    rawHits.push({
      aliasRaw: entry.aliasRaw,
      aliasCompact: entry.aliasCompact,
      isCjk: entry.isCjk,
      term: entry.term,
      doc: entry.doc,
      strength: baseStrength,
      source: 'exact_alias',
    });
    consumedPhrases.push(entry.aliasRaw);
  }

  // ---------------------------------------------------------------------------
  // 2b. Compound-interior 2-char CJK carve-out guard:
  //     Prevent false positives where a 2-char glossary alias (`计算`, `比特`)
  //     is merely sliced out of an unrelated 4+-char CJK compound (`量子计算`,
  //     `超导比特`) whose remaining characters are completely unmatched, when
  //     the query has NO explicit scope trigger and NO >=3-char/ASCII domain hit.
  // ---------------------------------------------------------------------------
  const hasExplicitScope = scopeScores.size > 0;
  const hasStrongDomainAlias = rawHits.some(
    h => h.term.category === 'domain' && (!h.isCjk || h.aliasCompact.length >= 3),
  );
  if (!hasExplicitScope && !hasStrongDomainAlias && rawHits.some(h => h.isCjk && h.term.category === 'domain')) {
    // IMPORTANT: Scan `queryNorm` (preserving user-provided spaces), NOT `queryCompact`,
    // so space-separated standalone 2-char domain terms (e.g. `"重建"` in
    // `"rlc_am 轮询重传 状态禁止 重建"`) are never glued to neighboring words and dropped!
    const cjkChunks = queryNorm.match(/[\u3400-\u9fff\uf900-\ufaff]+/g) ?? [];
    const exactCjkAliases = rawHits.filter(h => h.isCjk).map(h => h.aliasCompact);
    const isCarvedFromUnmatchedCompound = (alias2: string): boolean => {
      // If the 2-char alias appears anywhere as its own whitespace-delimited token, keep it!
      if (cjkChunks.some(chunk => chunk === alias2)) return false;
      let sawMatchingChunk = false;
      let allBuriedInUnmatched = true;
      for (const chunk of cjkChunks) {
        if (!chunk.includes(alias2)) continue;
        sawMatchingChunk = true;
        if (chunk.length < 4) {
          allBuriedInUnmatched = false;
          break;
        }
        // Strip ALL matched aliases + action bridge phrases from this chunk;
        // if >= 2 CJK chars remain unmatched inside the same word, `alias2` was carved out.
        let rem = chunk;
        for (const a of exactCjkAliases) rem = rem.split(a).join('');
        for (const [zhPhrase] of CJK_CORE_ACTION_BRIDGE) {
          const cp = normalizeCjkCompact(zhPhrase);
          if (rem.includes(cp)) rem = rem.split(cp).join('');
        }
        if (rem.length < 2) {
          allBuriedInUnmatched = false;
          break;
        }
      }
      return sawMatchingChunk && allBuriedInUnmatched;
    };

    const filteredHits = rawHits.filter(h => {
      if (h.isCjk && h.term.category === 'domain' && h.aliasCompact.length === 2) {
        if (isCarvedFromUnmatchedCompound(h.aliasCompact)) {
          return false;
        }
      }
      return true;
    });
    if (filteredHits.length < rawHits.length) {
      rawHits.length = 0;
      rawHits.push(...filteredHits);
      // Rebuild consumedPhrases without the dropped carved-out 2-char substrings
      consumedPhrases.length = 0;
      for (const h of rawHits) consumedPhrases.push(h.aliasRaw);
    }
  }

  // ---------------------------------------------------------------------------
  // 3. Layer 1B: High-Overlap Fuzzy Match on `aliases` / `zh` / `english`
  //    Runs ONLY on the residual query after removing already-exact-matched
  //    domain spans so e.g. exact "转发动作规则"->far does not also fuzzily
  //    match "缓存动作规则"->bar, and exact "接入和移动性管理"->amf does not
  //    also inject `namf`!
  // ---------------------------------------------------------------------------
  let fuzzyResidualCompact = queryCompact;
  for (const span of [...matchedLongCjkSpans].sort((a, b) => b.length - a.length)) {
    fuzzyResidualCompact = fuzzyResidualCompact.split(span).join(' ');
  }
  let fuzzyResidualNorm = queryNorm;
  for (const h of rawHits) {
    if (!h.isCjk && h.term.category === 'domain') {
      const esc = h.aliasCompact.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      fuzzyResidualNorm = fuzzyResidualNorm.replace(new RegExp(`(?<![a-z0-9_])${esc}(?![a-z0-9_])`, 'gi'), ' ');
    }
  }

  const queryCjkBigramsAll = extractCjkBigrams(fuzzyResidualCompact, false);
  const queryCjkBigramsFiltered = extractCjkBigrams(queryCompact, true);
  const queryEnStemsResidual = extractFuzzyEnStems(fuzzyResidualNorm, true, true);
  const queryEnStemsSyn = extractFuzzyEnStems(queryNorm, true, true);
  const queryFeatsResidual = new Set<string>([...queryCjkBigramsAll, ...queryEnStemsResidual]);
  const queryFeatsFiltered = new Set<string>([...queryCjkBigramsFiltered, ...queryEnStemsSyn]);

  const exactHitStemKeys = new Set<string>(rawHits.map(h => `${h.doc.scope}:${h.term.stem}`));
  const exactDomainHitCount = rawHits.filter(h => h.term.category === 'domain' && (h.isCjk || h.aliasCompact !== h.term.stem)).length;

  // Run Layer 1B fuzzy matching against individual aliases/english phrases on uncovered spans
  if (queryFeatsResidual.size >= 1 && (hasCjk || queryEnStemsResidual.size >= 1)) {
    const bestFuzzyByScopeStem = new Map<string, RawHit>();
    for (const entry of glossary.aliases) {
      if (entry.term.category !== 'domain') continue;
      const scopeStemKey = `${entry.doc.scope}:${entry.term.stem}`;
      if (exactHitStemKeys.has(scopeStemKey)) continue;

      // For mixed English+CJK aliases (e.g. "Configuration Update定时器"), evaluate coverage
      // over BOTH CJK bigrams and English stems so matching only the generic suffix ("定时器")
      // can never score 100% coverage while ignoring the distinguishing English tokens!
      const isMixedAlias = entry.isCjk && entry.enStems.size > 0;
      const targetFeats = isMixedAlias
        ? new Set<string>([...entry.cjkBigrams, ...entry.enStems])
        : entry.isCjk
          ? entry.cjkBigrams
          : entry.enStems;
      if (targetFeats.size < 1) continue;
      const qFeats = isMixedAlias
        ? queryFeatsResidual
        : entry.isCjk
          ? queryCjkBigramsAll
          : queryEnStemsResidual;
      if (qFeats.size === 0) continue;

      const ov = scoreFeatureOverlap(qFeats, targetFeats, glossary.featureIdf);
      // CJK aliases require >= 2 overlapping bigrams & coverage >= 0.45 + >= 1 non-stop bigram.
      // English aliases in an already-hinted scope allow 1 rare high-IDF stem (e.g. `cache->buffer` -> `Buffering Action Rule` in `lib/pfcp`).
      const inHintedScope = scopeScores.has(entry.doc.scope);
      let informativeHits = 0;
      let maxHitIdf = 0;
      for (const f of targetFeats) {
        if (!qFeats.has(f)) continue;
        const isStop = f.startsWith('zh:')
          ? FUZZY_CJK_STOPWORDS.has(f.slice(3))
          : FUZZY_EN_STOPWORDS.has(f.slice(3));
        if (!isStop) {
          informativeHits++;
          const idf = glossary.featureIdf.get(f) ?? 0;
          if (idf > maxHitIdf) maxHitIdf = idf;
        }
      }
      if (informativeHits < 1) continue;

      const passCjk = entry.isCjk && ov.hitCount >= 2 && ov.coverage >= 0.45;
      const passEn = !entry.isCjk && (
        (ov.hitCount >= 2 && ov.coverage >= 0.45) ||
        (inHintedScope && ov.hitCount === 1 && ov.coverage >= 0.40 && maxHitIdf >= 3.2)
      );
      if (!passCjk && !passEn) continue;

      const strength = Math.min(3.4, ov.score * 0.72);
      const prev = bestFuzzyByScopeStem.get(scopeStemKey);
      if (!prev || strength > prev.strength) {
        bestFuzzyByScopeStem.set(scopeStemKey, {
          aliasRaw: entry.aliasRaw,
          aliasCompact: entry.aliasCompact,
          isCjk: entry.isCjk,
          term: entry.term,
          doc: entry.doc,
          strength,
          source: 'fuzzy_alias',
        });
      }
    }
    const topFuzzyAliases = [...bestFuzzyByScopeStem.values()]
      .sort((a, b) => b.strength - a.strength)
      .slice(0, 3);
    for (const hit of topFuzzyAliases) {
      rawHits.push(hit);
    }
  }

  // ---------------------------------------------------------------------------
  // 4. Layer 2: `domainVisionStatement` Fuzzy Scope Routing (SCOPE ONLY!)
  //    Never directly injects code stems — only helps route colloquial queries.
  // ---------------------------------------------------------------------------
  const visionScopeScores = new Map<string, number>();
  if (queryFeatsFiltered.size >= 1) {
    for (const sv of glossary.scopeVisions) {
      const targetFeats = new Set<string>([...sv.visionBigrams, ...sv.visionEnStems]);
      const ov = scoreFeatureOverlap(queryFeatsFiltered, targetFeats, glossary.featureIdf);
      if (ov.hitCount >= 2 && ov.score >= 1.8) {
        // Capped so vision prose assists routing without overpowering explicit scope names
        const capped = Math.min(2.6, ov.score * 0.35);
        visionScopeScores.set(sv.doc.scope, capped);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 5. Layer 3: Boilerplate-Filtered `definition` Fuzzy Matcher (HINT-ONLY!)
  //    Never directly injects code stems into SQL retrieval (prevents false
  //    positives like "区块链 共识算法" -> `cbc` from matching "块链"+"算法" in
  //    definition prose). Feeds candidate scope hints for Agent 2nd-hop guidance.
  // ---------------------------------------------------------------------------
  let usedFuzzyFallback = rawHits.some(h => h.source === 'fuzzy_alias');
  const defHintMatches: Array<{ doc: ScopedGlossaryDocument; term: GlossaryTermEntry; score: number }> = [];

  if (queryFeatsFiltered.size >= 2) {
    for (const ft of glossary.fuzzyTerms) {
      if (ft.term.category !== 'domain') continue;
      const scopeStemKey = `${ft.doc.scope}:${ft.term.stem}`;
      if (exactHitStemKeys.has(scopeStemKey)) continue;

      const targetDefFeats = new Set<string>([...ft.defBigrams, ...ft.defEnStems]);
      const ov = scoreFeatureOverlap(queryFeatsFiltered, targetDefFeats, glossary.featureIdf);
      if (ov.hitCount >= 2 && ov.score >= 2.8) {
        defHintMatches.push({ doc: ft.doc, term: ft.term, score: ov.score });
      }
    }
    defHintMatches.sort((a, b) => b.score - a.score);
    if (defHintMatches.length > 0 && rawHits.filter(h => h.term.category === 'domain').length === 0) {
      usedFuzzyFallback = true;
    }
  }

  // ---------------------------------------------------------------------------
  // 6. Multi-Scope Parallel Activation (fixes A09 polysemous scope routing!)
  // ---------------------------------------------------------------------------
  // Always let Layer-1 domain term hits (concentrated in <= 4 scopes) contribute
  // to scopeScores — NOT only when `scopeScores.size === 0`!
  // E.g. "移动性管理" hits `src/amf` via scopeAliases AND `src/mme` via `emm`!
  //
  // Global-shadowing guard: stems already owned by `_global` (e.g. `sess`/"会话",
  // `ue`/"终端", `nf`/"网元", `plmn`) or 2-char CJK aliases defined in `_global`
  // represent ubiquitous repo-wide concepts. Even if a subsystem file also carries
  // a local copy for IDE hover, it must NOT hijack subsystem scope routing or
  // multi-scope co-activation away from genuinely subsystem-specific domain terms!
  const globalDoc = glossary.byScope.get(GLOBAL_SCOPE_ID);
  const globalStemSet = new Set<string>();
  const globalShortCjkAliases = new Set<string>();
  if (globalDoc) {
    for (const t of globalDoc.terms) {
      globalStemSet.add(t.stem);
      for (const a of [t.zh, ...t.aliases]) {
        const c = normalizeCjkCompact(normalizeQueryText(a));
        if (HAS_CJK_RE.test(c) && c.length === 2) {
          globalShortCjkAliases.add(c);
        }
      }
    }
  }
  const isGlobalShadowedHit = (hit: RawHit): boolean =>
    globalStemSet.has(hit.term.stem) ||
    (hit.isCjk && hit.aliasCompact.length <= 2 && globalShortCjkAliases.has(hit.aliasCompact));

  const termScopesByPhrase = new Map<string, Set<string>>();
  const maxFreqByStem = new Map<string, number>();
  for (const hit of rawHits) {
    if (hit.doc.scope === GLOBAL_SCOPE_ID || hit.term.category !== 'domain') continue;
    if (hit.source === 'fuzzy_definition') continue;
    let s = termScopesByPhrase.get(hit.aliasCompact);
    if (!s) { s = new Set(); termScopesByPhrase.set(hit.aliasCompact, s); }
    s.add(hit.doc.scope);
    const freq = hit.term.frequency ?? 0;
    if (freq > (maxFreqByStem.get(hit.term.stem) ?? 0)) {
      maxFreqByStem.set(hit.term.stem, freq);
    }
  }

  // Deduplicate term-driven scope votes by `(scope, aliasCompact)` so a single matched
  // query phrase (for `exact_alias`) cannot vote multiple times for the same scope via
  // several sibling stems sharing that alias (e.g. `ra` + `rach` both bound to the same term).
  const coActivatedByMultiScopeTerm = new Set<string>();
  const bestPhraseBoostByScope = new Map<string, number>();
  const addScopePhraseBoost = (scopeId: string, phraseKey: string, delta: number): void => {
    const key = `${scopeId}\0${phraseKey}`;
    const prev = bestPhraseBoostByScope.get(key);
    if (prev === undefined || delta > prev) {
      bestPhraseBoostByScope.set(key, delta);
    }
  };
  for (const hit of rawHits) {
    if (hit.doc.scope === GLOBAL_SCOPE_ID || hit.term.category !== 'domain') continue;
    if (hit.source === 'fuzzy_definition') continue;
    const scopesForPhrase = termScopesByPhrase.get(hit.aliasCompact);
    const spread = scopesForPhrase?.size ?? 1;
    if (isGlobalShadowedHit(hit)) {
      // Gentle tie-breaking nudge only; never activates a subsystem solo or triggers co-activation.
      const nudge = (hit.source === 'exact_alias' ? 0.35 : 0.2) / Math.sqrt(spread);
      addScopePhraseBoost(hit.doc.scope, hit.aliasCompact, nudge);
      continue;
    }
    if (spread <= 4) {
      // Incidental low-frequency reference guard: if the SAME stem appears in multiple scopes
      // and this scope holds < 12% of the primary owner's symbol frequency (e.g. `pdr` freq 3 in
      // `src/sgwc` vs freq 94 in `lib/pfcp`), dampen its boost and skip co-activation so it
      // cannot steal routed slots from primary subsystems.
      const maxStemFreq = maxFreqByStem.get(hit.term.stem) ?? 0;
      const hitFreq = hit.term.frequency ?? 0;
      const isIncidentalRef = spread >= 2 && maxStemFreq >= 10 && hitFreq > 0 && hitFreq / maxStemFreq < 0.12;
      if (isIncidentalRef) {
        const damped = (hit.source === 'exact_alias' ? 0.45 : 0.25) / Math.sqrt(spread);
        addScopePhraseBoost(hit.doc.scope, hit.aliasCompact, damped);
        continue;
      }
      // Multi-scope domain phrase (e.g. "移动性管理" in src/mme + lib/nas + src/amf)
      // explicitly co-activates sibling scopes so single-scope bias cannot bury MME!
      const boost = hit.source === 'exact_alias' ? (2.8 / Math.sqrt(spread)) : (1.5 / Math.sqrt(spread));
      addScopePhraseBoost(hit.doc.scope, hit.aliasCompact, boost);
      if (spread >= 2 && spread <= 3 && hit.source === 'exact_alias' && hit.isCjk) {
        coActivatedByMultiScopeTerm.add(hit.doc.scope);
      }
    }
  }
  for (const [key, delta] of bestPhraseBoostByScope) {
    const scopeId = key.slice(0, key.indexOf('\0'));
    scopeScores.set(scopeId, (scopeScores.get(scopeId) ?? 0) + delta);
  }

  // Symmetric directory-leaf ownership boost across all scopes: direct ASCII leaf mentions
  // already get +5.5 in `scopeTriggers` (and CJK `scopeAliases` get +3.5), whereas a
  // translated exact domain alias whose resolved stem equals a scope's directory leaf
  // (even when the alias itself matched inside a caller scope) would otherwise be dampened
  // by `_global` shadowing or `spread > 4` and lose to callers.
  const scopesByLeaf = new Map<string, string[]>();
  for (const doc of glossary.documents) {
    if (doc.scope === GLOBAL_SCOPE_ID) continue;
    const leaf = doc.scope.split('/').filter(Boolean).pop()?.toLowerCase() ?? '';
    if (leaf.length < 2 || GENERIC_STRUCTURAL_SCOPE_LEAVES.has(leaf)) continue;
    const list = scopesByLeaf.get(leaf);
    if (list) list.push(doc.scope);
    else scopesByLeaf.set(leaf, [doc.scope]);
  }
  const ownerBoostedStems = new Set<string>();
  for (const hit of rawHits) {
    if (hit.source !== 'exact_alias' || hit.term.category !== 'domain') continue;
    // Skip bare ASCII stem self-hits already counted by `scopeTriggers` above.
    if (!hit.isCjk && hit.aliasCompact === hit.term.stem) continue;
    const stem = hit.term.stem.toLowerCase();
    if (ownerBoostedStems.has(stem)) continue;
    const owners = scopesByLeaf.get(stem);
    if (!owners || owners.length === 0 || owners.length > 2) continue;
    ownerBoostedStems.add(stem);
    for (const ownerScope of owners) {
      if (explicitTriggerScopes.has(ownerScope)) continue;
      scopeScores.set(ownerScope, (scopeScores.get(ownerScope) ?? 0) + 3.5);
      explicitTriggerScopes.add(ownerScope);
    }
  }

  // Blend Layer-2 vision scores into scopeScores (secondary signal / fallback)
  for (const [scopeId, vScore] of visionScopeScores) {
    const existing = scopeScores.get(scopeId) ?? 0;
    scopeScores.set(scopeId, existing + (existing > 0 ? vScore * 0.45 : vScore));
  }

  const exactDomainStemsByScope = new Map<string, Set<string>>();
  for (const hit of rawHits) {
    if (hit.doc.scope === GLOBAL_SCOPE_ID || hit.term.category !== 'domain') continue;
    if (hit.source !== 'exact_alias' || isGlobalShadowedHit(hit)) continue;
    let st = exactDomainStemsByScope.get(hit.doc.scope);
    if (!st) { st = new Set(); exactDomainStemsByScope.set(hit.doc.scope, st); }
    st.add(hit.term.stem);
  }

  // Pick Multi-Scope routedScopes:
  //   - Top scope (if score >= 1.5)
  //   - Any sibling scope within 32% of topScore (score >= topScore * 0.68), UNLESS the top scope
  //     has overwhelming exact-domain dominance (>= 3 distinct stems vs <= 1 stray stem) and the
  //     sibling has neither an explicit scope trigger nor multi-scope phrase co-activation.
  //   - Any scope explicitly co-activated by a multi-scope domain phrase (up to 3 total)
  const sortedScopes = [...scopeScores.entries()].sort((a, b) => b[1] - a[1]);
  const topScopeId = sortedScopes[0]?.[0] ?? '';
  const topScopeScore = sortedScopes[0]?.[1] ?? 0;
  const topScopeExactCount = exactDomainStemsByScope.get(topScopeId)?.size ?? 0;
  const routedSet = new Set<string>();
  for (const [scopeId, sc] of sortedScopes) {
    if (routedSet.size >= 3) break;
    const isTop = scopeId === topScopeId;
    const isExplicit = explicitTriggerScopes.has(scopeId);
    const isCoActivated = coActivatedByMultiScopeTerm.has(scopeId);
    const siblingExactCount = exactDomainStemsByScope.get(scopeId)?.size ?? 0;

    if (isTop) {
      // After per-phrase deduplication, a single exact domain term shared across 4 scopes
      // scores 2.8 / sqrt(4) = 1.4; keep 1.5 for pure vision/fuzzy/global-shadowed hits.
      const minTopScore = topScopeExactCount > 0 ? 1.35 : 1.5;
      if (sc >= minTopScore) routedSet.add(scopeId);
      continue;
    }

    // Prevent a single stray shared stem (e.g. `sched [srsgnb]` when `srsenb` matched 4+ domain stems)
    // from co-activating an unrelated sibling scope and stealing guaranteed seed slots.
    const minSiblingScore = siblingExactCount > 0 ? 1.35 : 1.5;
    const overwhelmedByTop = !isExplicit && !isCoActivated && topScopeExactCount >= 3 && siblingExactCount <= 1;
    if (overwhelmedByTop) {
      if (sc >= Math.max(minSiblingScore, topScopeScore * 0.88)) routedSet.add(scopeId);
    } else if (sc >= Math.max(minSiblingScore, topScopeScore * 0.68)) {
      routedSet.add(scopeId);
    } else if (isCoActivated && sc >= Math.max(1.2, topScopeScore * 0.32)) {
      routedSet.add(scopeId);
    }
  }
  const routedScopes = [...routedSet];

  // ---------------------------------------------------------------------------
  // 7. Deduplicate & Disambiguate Matched Terms Using Routed Scopes
  // ---------------------------------------------------------------------------
  const bestByStem = new Map<string, GlossaryMatch>();
  for (const hit of rawHits) {
    const docScope = hit.doc.scope;
    const inRouted = routedSet.has(docScope);
    const isGlobal = docScope === GLOBAL_SCOPE_ID;

    const scopeMult = routedSet.size > 0
      ? (inRouted ? 2.2 : isGlobal ? 1.2 : 0.55)
      : (isGlobal ? 1.0 : 1.15);

    const verMult = hit.term.verification === 'verified'
      ? 1.15
      : hit.term.verification === 'conventional'
        ? 1.1
        : 0.75;

    const isReviewed = Boolean(hit.term.reviewed || hit.term.locked);
    const relMult = getRelevanceMultiplier(hit.term.relevance, isReviewed);
    if (relMult <= 0) continue;

    const confMult =
      isReviewed
        ? 1.05
        : hit.term.confidence === 'low'
          ? 0.35
          : hit.term.confidence === 'medium'
            ? 0.85
            : 1.0;

    const catMult = hit.term.category === 'domain' ? 1.25 : 0.75;
    const srcMult = hit.source === 'exact_alias' ? 1.0 : hit.source === 'fuzzy_alias' ? 0.85 : 0.45;
    // Break exact ties between co-routed scopes by favoring the stronger-scoring routed scope
    // (e.g. `pdr` resolves to `lib/pfcp` when `bar`+`far` also hit `lib/pfcp`, instead of `src/smf`).
    const scopeRankTieBreak = inRouted ? Math.min(0.4, (scopeScores.get(docScope) ?? 0) * 0.025) : 0;

    const score = hit.strength * scopeMult * verMult * relMult * confMult * catMult * srcMult + scopeRankTieBreak;
    const existing = bestByStem.get(hit.term.stem);
    if (!existing || score > existing.matchStrength) {
      bestByStem.set(hit.term.stem, {
        queryTerm: hit.aliasRaw,
        stem: hit.term.stem,
        english: hit.term.english,
        zh: hit.term.zh,
        scope: docScope,
        scopePaths: hit.doc.paths,
        category: hit.term.category,
        verification: hit.term.verification,
        ...(hit.term.confidence ? { confidence: hit.term.confidence } : {}),
        ...(hit.term.relevance !== undefined ? { relevance: hit.term.relevance } : {}),
        matchStrength: Number(score.toFixed(3)),
        matchSource: hit.source,
      });
    }
  }

  const matches = [...bestByStem.values()]
    .sort((a, b) => b.matchStrength - a.matchStrength)
    .slice(0, 14);

  const domainStems: string[] = [];
  const engineeringStems: string[] = [];
  for (const m of matches) {
    if (m.category === 'domain') domainStems.push(m.stem);
    else engineeringStems.push(m.stem);
  }

  // ---------------------------------------------------------------------------
  // 8. Co-expand Verified English Full-Word Stems + Uncovered CJK Action Bridge
  // ---------------------------------------------------------------------------
  const cjkConceptGroups: string[][] = [];
  const fullWordSupplements: string[] = [];
  const seenExpanded = new Set<string>([...domainStems, ...engineeringStems]);

  const ENGLISH_STOP = new Set([
    'a', 'an', 'the', 'of', 'and', 'or', 'for', 'in', 'on', 'to', 'by', 'with',
    'function', 'protocol', 'interface', 'system', 'layer', 'plane', 'network', 'node', 'data', 'unit',
  ]);

  for (const m of matches) {
    const group = [m.stem];
    const cleanEng = m.english.toLowerCase().replace(/-/g, '');
    const engTokens = m.english.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    if (engTokens.length === 1 && engTokens[0]!.length >= 3 && engTokens[0] !== m.stem) {
      group.push(engTokens[0]!);
      if (!seenExpanded.has(engTokens[0]!)) {
        seenExpanded.add(engTokens[0]!);
        fullWordSupplements.push(engTokens[0]!);
      }
    } else if (m.english.includes('-') && /^[a-z0-9]{5,24}$/.test(cleanEng) && cleanEng !== m.stem) {
      group.push(cleanEng);
      if (!seenExpanded.has(cleanEng)) {
        seenExpanded.add(cleanEng);
        fullWordSupplements.push(cleanEng);
      }
    } else if (engTokens.length === 2) {
      for (const tok of engTokens) {
        if (tok.length >= 4 && !ENGLISH_STOP.has(tok) && tok !== m.stem) {
          group.push(tok);
          if (!seenExpanded.has(tok)) {
            seenExpanded.add(tok);
            fullWordSupplements.push(tok);
          }
        }
      }
    }
    if (group.length > 1) cjkConceptGroups.push(group);
  }

  const cjkSupplementStems: string[] = [...fullWordSupplements];
  if (hasCjk) {
    let uncoveredQuery = queryCompact;
    const matchedCjkTerms = matches
      .filter(m => m.category === 'domain' && m.matchSource === 'exact_alias')
      .map(m => normalizeCjkCompact(m.queryTerm))
      .filter(t => HAS_CJK_RE.test(t) && t.length >= 3)
      .sort((a, b) => b.length - a.length);
    for (const term of matchedCjkTerms) {
      uncoveredQuery = uncoveredQuery.split(term).join(' ');
    }

    const seenSupp = new Set<string>([...domainStems, ...engineeringStems, ...fullWordSupplements]);
    for (const [zhPhrase, enStems] of CJK_CORE_ACTION_BRIDGE) {
      const compactPhrase = normalizeCjkCompact(zhPhrase);
      if (!uncoveredQuery.includes(compactPhrase)) continue;
      uncoveredQuery = uncoveredQuery.split(compactPhrase).join(' ');
      consumedPhrases.push(zhPhrase);
      const group: string[] = [];
      for (const s of enStems) {
        group.push(s);
        if (seenSupp.has(s)) continue;
        seenSupp.add(s);
        cjkSupplementStems.push(s);
      }
      if (group.length > 0) cjkConceptGroups.push(group);
    }
  }

  // ---------------------------------------------------------------------------
  // 9. Detect Unmatched High-Information Tokens & Build Candidate Scope Hints
  // ---------------------------------------------------------------------------
  const unmatchedTokens = extractUnmatchedTokens(query, consumedPhrases);
  const alreadyMatchedStems = new Set<string>(matches.map(m => m.stem));
  const scopeHints: GlossaryScopeHint[] = [];

  if (routedScopes.length > 0) {
    for (const sc of routedScopes.slice(0, 2)) {
      const doc = glossary.byScope.get(sc);
      if (!doc) continue;
      const topTerms = selectHintDomainTermsForScope(glossary, doc, {
        limit: 5,
        unmatchedTokens,
        rawQuery: query,
        alreadyMatchedStems,
      });
      if (topTerms.length > 0) scopeHints.push({ scope: sc, terms: topTerms });
    }
  } else {
    // No scope routed -> use Layer 2 vision + Layer 3 definition hits to propose Top-2 closest scopes!
    const hintScopeScores = new Map<string, number>(visionScopeScores);
    for (const dm of defHintMatches.slice(0, 8)) {
      if (dm.doc.scope === GLOBAL_SCOPE_ID) continue;
      hintScopeScores.set(dm.doc.scope, (hintScopeScores.get(dm.doc.scope) ?? 0) + dm.score * 0.4);
    }
    const topHintScopes = [...hintScopeScores.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 2);
    for (const [sc] of topHintScopes) {
      const doc = glossary.byScope.get(sc);
      if (!doc) continue;
      const topTerms = selectHintDomainTermsForScope(glossary, doc, {
        limit: 4,
        unmatchedTokens,
        rawQuery: query,
        alreadyMatchedStems,
      });
      if (topTerms.length > 0) scopeHints.push({ scope: sc, terms: topTerms });
    }
  }

  // Suppress exactDomainHitCount lint warning cleanly if not needed directly
  void exactDomainHitCount;

  const expandedStems = [...new Set([...domainStems, ...engineeringStems, ...cjkSupplementStems])];
  const routedPathPrefixes = routedScopes
    .map(scopeToPathPrefix)
    .filter((p): p is string => p !== null);

  return {
    routedScopes,
    routedPathPrefixes,
    matches,
    expandedStems,
    domainStems,
    engineeringStems,
    cjkSupplementStems,
    cjkConceptGroups,
    unmatchedTokens,
    scopeHints,
    usedFuzzyFallback,
  };
}

// -----------------------------------------------------------------------------
// SQLite Candidate Resolution + Multi-Scope Quota + Exclusive-Stem Exemption
// -----------------------------------------------------------------------------

interface CandidateNodeRow {
  id: string;
  kind: string;
  name: string;
  qualified_name: string;
  file_path: string;
  start_line: number;
  end_line: number;
  is_declaration: number;
  generated: number | null;
}

const ENTRY_HANDLER_NAME_RE =
  /(?:^|_)(?:handle|handler|hdlr|recv|receive|dispatch|state|sm|fsm|cb|callback|proc|process|entry|main|init|build|send|find|lookup|alloc|create|setup|add|mod|modify|del|remove|release|compile|open)(?:_|$)/i;

const TEST_OR_VENDOR_PATH_RE =
  /(?:^|\/)(?:tests?|specs?|__tests__|testdata|unittest|unittests|mittest|mittests|gtest|gmock|mocks?|fixtures?|subprojects|third[-_]party|vendor|asn1c|openapi)\//i;

const KIND_BOOST: Record<string, number> = {
  function: 3.0,
  method: 3.0,
  struct: 2.6,
  class: 2.6,
  enum: 2.2,
  type_alias: 1.8,
  constant: 1.6,
  enum_member: 1.4,
  field: 1.2,
  property: 1.2,
  variable: 0.9,
};

const smallRepoForLikeCache = new WeakMap<SqliteDatabase, boolean>();

function isSmallRepoForLike(db: SqliteDatabase): boolean {
  const cached = smallRepoForLikeCache.get(db);
  if (cached !== undefined) return cached;
  let small = false;
  try {
    const probe = db.prepare('SELECT 1 FROM nodes LIMIT 1 OFFSET 50000').get();
    small = probe === undefined;
  } catch {
    small = false;
  }
  smallRepoForLikeCache.set(db, small);
  return small;
}

function hasVocabTable(db: SqliteDatabase): boolean {
  try {
    const exists = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'name_segment_vocab'")
      .get();
    if (!exists) return false;
    return db.prepare('SELECT 1 FROM name_segment_vocab LIMIT 1').get() !== undefined;
  } catch {
    return false;
  }
}

function hasFilesGeneratedColumn(db: SqliteDatabase): boolean {
  try {
    const cols = db.prepare('PRAGMA table_info(files)').all() as Array<{ name: string }>;
    return cols.some(c => c.name === 'generated');
  } catch {
    return false;
  }
}

/**
 * Build a compact 1-line Just-in-Time Glossary Hint for empty/low-confidence hits,
 * fuzzy fallback hits, or semi-hit queries with unmatched substantive tokens.
 */
export function buildGlossaryHintLine(params: {
  unmatchedTokens: string[];
  routedScopes: string[];
  scopeHints: GlossaryScopeHint[];
  seedCount: number;
  topSeedScore: number;
  usedFuzzyFallback: boolean;
}): string {
  const { unmatchedTokens, routedScopes, scopeHints, seedCount, topSeedScore, usedFuzzyFallback } = params;
  const isLowConf = seedCount === 0 || topSeedScore < 18;
  const shouldEmit = isLowConf || unmatchedTokens.length > 0 || usedFuzzyFallback;
  if (!shouldEmit) return '';
  if (unmatchedTokens.length === 0 && scopeHints.length === 0) return '';

  const parts: string[] = [];
  if (unmatchedTokens.length > 0) {
    parts.push(`Unmatched: ${unmatchedTokens.map(t => `\`${t}\``).join(', ')}`);
  }
  if (scopeHints.length > 0) {
    const label = routedScopes.length > 0 ? 'Scope terms' : 'Closest scopes';
    const scopeStrs = scopeHints.map(sh => {
      const termList = sh.terms
        .map(t => (t.zh ? `${t.stem}(${t.zh})` : `${t.stem}(${t.english})`))
        .join(', ');
      return `\`${sh.scope}\`: ${termList}`;
    });
    parts.push(`${label}: ${scopeStrs.join(' ; ')}`);
  }
  if (parts.length === 0) return '';
  return `> **Glossary Hint**: ${parts.join(' | ')}`;
}

function isFileLikeToken(tok: string): boolean {
  if (tok.includes('/') || tok.includes('\\')) return true;
  return /\.(c|cc|cpp|cxx|h|hh|hpp|hxx|ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|rb|cs|swift|php|yml|yaml|json|md|txt)$/i.test(tok);
}

/**
 * Split a compound code-shaped identifier (`ue_cell_ctxt`, `getDlCqiOffset`, `rrc::foo_bar`)
 * into lowercase atomic stems for hallucinated-identifier recovery.
 */
function splitCompoundIdentifier(tok: string): string[] {
  const spaced = tok
    .replace(/::|\.|->|-|_/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
  return spaced
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(s => s.length >= 2);
}

/**
 * Check how many code-shaped tokens in a pure-ASCII query actually exist in the
 * indexed `nodes` table (sub-millisecond lookup via `idx_nodes_lower_name`).
 * Used to distinguish real exact symbol bags (`ra_proc response_error ...` -> stay silent)
 * from agent-hallucinated snake_case/CamelCase names (`ue_cell_ctxt olla_offsets ...` -> recover via glossary).
 */
function classifyCodeTokensInIndex(
  db: SqliteDatabase,
  rawTokens: string[],
): { codeTokens: string[]; indexedCount: number; missingTokens: string[] } {
  const codeTokens: string[] = [];
  const missingTokens: string[] = [];
  let indexedCount = 0;

  let stmt: ReturnType<SqliteDatabase['prepare']> | null = null;
  try {
    stmt = db.prepare('SELECT 1 FROM nodes WHERE lower(name) = ? LIMIT 1');
  } catch {
    return { codeTokens, indexedCount: rawTokens.length, missingTokens };
  }

  for (const raw of rawTokens) {
    const cleaned = raw.replace(/^[("'\[`]+|[)"'\]`,;:.]+$/g, '');
    if (!cleaned || isFileLikeToken(cleaned) || !isCodeShapedIdentifier(cleaned)) continue;
    codeTokens.push(cleaned);

    const candidates = new Set<string>([cleaned.toLowerCase()]);
    if (cleaned.includes('::')) {
      const tail = cleaned.split('::').pop();
      if (tail) candidates.add(tail.toLowerCase());
    }
    if (cleaned.includes('.')) {
      const tail = cleaned.split('.').pop();
      if (tail) candidates.add(tail.toLowerCase());
    }

    let found = false;
    for (const c of candidates) {
      try {
        if (stmt.get(c)) {
          found = true;
          break;
        }
      } catch {
        // Ignore transient SQL errors; treat as miss.
      }
    }
    if (found) indexedCount++;
    else missingTokens.push(cleaned);
  }

  return { codeTokens, indexedCount, missingTokens };
}

/**
 * Resolve expanded glossary stems + routed scopes to top concrete indexed symbols.
 */
export function expandQueryWithGlossary(
  glossary: LoadedRepoGlossary,
  db: SqliteDatabase,
  query: string,
  options: { maxSeeds?: number; onlyWhenCjkOrTranslated?: boolean } = {},
): GlossaryQueryExpansion | null {
  const maxSeeds = options.maxSeeds ?? 10;
  const hasCjk = HAS_CJK_RE.test(query);

  let effectiveQuery = query;
  let hallucinatedRecovery = false;

  // For pure-ASCII queries with code-shaped tokens (`ObTxDesc rollback_to_explicit_savepoint`,
  // `ra_proc response_error`, or hallucinated `ue_cell_ctxt olla_offsets cqi_offsets`):
  //   - If the tokens are REAL indexed symbols (majority exist in `nodes`), stay 100% silent so
  //     Explore's native exact resolver handles them untouched.
  //   - If majority/all code-shaped tokens do NOT exist in `nodes`, the agent likely guessed
  //     unverified snake_case/CamelCase identifiers from a Chinese/domain requirement — split them
  //     into atomic stems and recover real codebase symbols via the scoped glossary!
  if (options.onlyWhenCjkOrTranslated !== false && !hasCjk) {
    const rawTokens = query.trim().split(/\s+/).filter(Boolean);
    const cleanedTokens = rawTokens
      .map(t => t.replace(/^[("'\[`]+|[)"'\]`,;:.]+$/g, ''))
      .filter(Boolean);
    const hasFileToken = cleanedTokens.some(isFileLikeToken);
    // Pure-ASCII queries that explicitly name a source file path (e.g. `src/upf/context.c upf_sess_establish`)
    // should always flow directly to Explore's native file/symbol pinners without glossary injection.
    if (hasFileToken) {
      return null;
    }

    const allCodeOrFile =
      cleanedTokens.length > 0 &&
      cleanedTokens.every(t => isCodeShapedIdentifier(t) || isFileLikeToken(t));

    const { codeTokens, indexedCount, missingTokens } = classifyCodeTokensInIndex(db, cleanedTokens);

    if (allCodeOrFile) {
      const majorityMissing =
        missingTokens.length > 0 &&
        (indexedCount === 0 || missingTokens.length > codeTokens.length / 2);
      if (!majorityMissing) {
        return null;
      }
      const splitParts: string[] = [];
      const seenParts = new Set<string>();
      for (const tok of cleanedTokens) {
        if (isFileLikeToken(tok)) continue;
        for (const part of splitCompoundIdentifier(tok)) {
          if (!seenParts.has(part)) {
            seenParts.add(part);
            splitParts.push(part);
          }
        }
      }
      if (splitParts.length === 0) return null;
      effectiveQuery = splitParts.join(' ');
      hallucinatedRecovery = true;
    } else if (codeTokens.length >= 2 && indexedCount === 0 && missingTokens.length > codeTokens.length / 2) {
      // Mixed query like `ue_cell ul_olla dl_olla process_nack cqi report` where none of the
      // compound identifiers exist in the index: expand missing compounds into atomic stems.
      const missingSet = new Set(missingTokens);
      const rebuilt: string[] = [];
      const seenParts = new Set<string>();
      for (const tok of cleanedTokens) {
        const parts = missingSet.has(tok) ? splitCompoundIdentifier(tok) : [tok.toLowerCase()];
        for (const p of parts) {
          if (p.length >= 2 && !seenParts.has(p)) {
            seenParts.add(p);
            rebuilt.push(p);
          }
        }
      }
      if (rebuilt.length > 0) {
        effectiveQuery = rebuilt.join(' ');
        hallucinatedRecovery = true;
      }
    } else if (indexedCount > 0) {
      // Pure-ASCII query naming real indexed code symbols stays 100% silent.
      return null;
    }
  } else if (hasCjk) {
    // Mixed CJK + compound ASCII query (e.g. `"rlc_am 轮询重传 状态禁止 重建"`, `"ObDtlDfc 阻塞"`):
    // extract any atomic segments (`rlc`, `am`, `dtl`, `dfc`) from compound code identifiers
    // that match known stems in the repo glossary so they act as scoped domain/routing anchors!
    const rawTokens = query.trim().split(/\s+/).filter(Boolean);
    const cleanedTokens = rawTokens
      .map(t => t.replace(/^[("'\[`]+|[)"'\]`,;:.]+$/g, ''))
      .filter(Boolean);
    const extraParts: string[] = [];
    const existingLower = new Set(cleanedTokens.map(t => t.toLowerCase()));
    for (const tok of cleanedTokens) {
      if (isFileLikeToken(tok) || !isCodeShapedIdentifier(tok)) continue;
      for (const part of splitCompoundIdentifier(tok)) {
        if (part.length >= 2 && !existingLower.has(part) && glossary.allStems.has(part)) {
          existingLower.add(part);
          extraParts.push(part);
        }
      }
    }
    if (extraParts.length > 0) {
      effectiveQuery = `${query} ${extraParts.join(' ')}`;
    }
  }

  const matched = matchQueryAgainstGlossary(glossary, effectiveQuery);

  // On pure-ASCII Explore queries (`onlyWhenCjkOrTranslated !== false`), only treat an
  // EXACT multi-word English domain expansion (e.g. "Forwarding Action Rule" -> `far`,
  // "Packet Forwarding Control Protocol" -> `pfcp`) as a genuine translation — never bare
  // stem self-hits (`far`, `pfcp far handler`), single-word generic translations (`session`),
  // or fuzzy English synonym guesses (`session buffer forward rule`, `downlink cache rule`).
  const hasTranslation = matched.matches.some(m => {
    const qNorm = normalizeQueryText(m.queryTerm);
    if (HAS_CJK_RE.test(qNorm)) return true;
    return (
      m.category === 'domain' &&
      m.matchSource === 'exact_alias' &&
      qNorm !== m.stem &&
      /\s/.test(qNorm)
    );
  });

  // For pure-ASCII/code queries with no real domain translation and no hallucinated-identifier
  // recovery, stay 100% silent — NEVER let non-empty `scopeHints` break silence!
  if (
    options.onlyWhenCjkOrTranslated !== false &&
    !hasCjk &&
    !hasTranslation &&
    !hallucinatedRecovery
  ) {
    return null;
  }

  // On hallucinated-identifier recovery, require at least one real domain stem or routed scope
  // so completely nonexistent gibberish (`foo_bar_baz`) stays silent instead of noisy hints.
  if (hallucinatedRecovery && matched.domainStems.length === 0 && matched.routedScopes.length === 0) {
    return null;
  }

  // ---------------------------------------------------------------------------
  // Guardrail: Generic action/engineering terms ONLY (`处理`, `关联`, `分配`, `参数`)
  // must NEVER trigger standalone symbol seeding when there is NO domain anchor
  // (no domain stem, no routed subsystem scope, and no literal ASCII domain token).
  // Otherwise queries like "波束赋形 处理" or "卫星链路 分配" falsely dump random
  // `*_recv_handler` / `ogs_malloc_debug` code instead of reporting an honest miss!
  // ---------------------------------------------------------------------------
  const literalAsciiDomainTokens = hasCjk
    ? (query.match(/[A-Za-z][A-Za-z0-9_]{1,32}|[2-6][gG][A-Za-z0-9]{0,4}/g) ?? [])
        .map(t => t.toLowerCase())
        .filter(t => !QUERY_FILLER_EN.has(t))
    : [];
  const hasDomainAnchor =
    matched.domainStems.length > 0 ||
    matched.routedScopes.length > 0 ||
    literalAsciiDomainTokens.length > 0;

  if (!hasDomainAnchor) {
    let hintLine = buildGlossaryHintLine({
      unmatchedTokens: matched.unmatchedTokens,
      routedScopes: matched.routedScopes,
      scopeHints: matched.scopeHints,
      seedCount: 0,
      topSeedScore: 0,
      usedFuzzyFallback: matched.usedFuzzyFallback,
    });
    if (!hintLine && hasCjk) {
      const sampleScopes = glossary.documents
        .filter(d => d.scope !== GLOBAL_SCOPE_ID)
        .sort((a, b) => b.terms.length - a.terms.length)
        .slice(0, 6)
        .map(d => `\`${d.scope}\``)
        .join(', ');
      hintLine = sampleScopes
        ? `> **Glossary Hint**: Query has no subsystem or domain term (only generic action/engineering words). Add a domain term or scope (e.g. ${sampleScopes}).`
        : '';
    }
    if (!hintLine) return null;
    return {
      originalQuery: query,
      routedScopes: [],
      routedPathPrefixes: [],
      matches: [],
      expandedStems: [],
      domainStems: [],
      engineeringStems: [],
      unmatchedTokens: matched.unmatchedTokens,
      hintLine,
      scopeHints: matched.scopeHints,
      seedCandidates: [],
    };
  }

  // If no stems expanded at all, still return a hint-only expansion when CJK/hints exist!
  if (matched.expandedStems.length === 0) {
    const hintLine = buildGlossaryHintLine({
      unmatchedTokens: matched.unmatchedTokens,
      routedScopes: matched.routedScopes,
      scopeHints: matched.scopeHints,
      seedCount: 0,
      topSeedScore: 0,
      usedFuzzyFallback: matched.usedFuzzyFallback,
    });
    if (!hintLine) return null;
    return {
      originalQuery: query,
      routedScopes: matched.routedScopes,
      routedPathPrefixes: matched.routedPathPrefixes,
      matches: matched.matches,
      expandedStems: [],
      domainStems: [],
      engineeringStems: [],
      unmatchedTokens: matched.unmatchedTokens,
      hintLine,
      scopeHints: matched.scopeHints,
      seedCandidates: [],
    };
  }

  // Build weighted stem table
  const stemWeights = new Map<string, number>();
  const exclusiveDomainStems = new Set<string>();
  const addStemWeight = (stem: string, weight: number) => {
    const s = stem.toLowerCase().trim();
    if (s.length < 2) return;
    const prev = stemWeights.get(s) ?? 0;
    if (weight > prev) stemWeights.set(s, weight);
  };

  for (const m of matched.matches) {
    const baseW = m.category === 'domain'
      ? (m.matchSource === 'fuzzy_definition' ? 2.4 : m.matchSource === 'fuzzy_alias' ? 3.5 : 4.2)
      : 2.2;
    // Unreviewed `relevance: 1` entries were already dropped above; reviewed `relevance: 1` floors at 0.3x.
    const relMult = getRelevanceMultiplier(m.relevance, true);
    const confMult = m.confidence === 'low' ? 0.35 : m.confidence === 'medium' ? 0.85 : 1.0;
    addStemWeight(m.stem, baseW * relMult * confMult);
    if (m.category === 'domain' && m.matchSource !== 'fuzzy_definition' && (m.relevance ?? 3) >= 3) {
      exclusiveDomainStems.add(m.stem);
    }
  }
  for (const scope of matched.routedScopes) {
    const leaf = scope.split('/').pop();
    if (leaf) addStemWeight(leaf, 3.0);
  }
  // Literal ASCII tokens in mixed CJK+ASCII queries or fuzzy-translated English queries
  // (e.g., `N2`, `PDU`, `AMF`, `IMS`, `N32C`, or `build` in `PFCP downlink cache rule build`)
  if (hasCjk || hasTranslation) {
    for (const tok of query.match(/[A-Za-z][A-Za-z0-9]{1,15}|[2-6][gG][A-Za-z0-9]{0,4}/g) ?? []) {
      const low = tok.toLowerCase();
      if (QUERY_FILLER_EN.has(low)) continue;
      addStemWeight(low, hasCjk ? 3.8 : 2.2);
      if (hasCjk) exclusiveDomainStems.add(low);
    }
  }
  for (const s of matched.cjkSupplementStems) {
    addStemWeight(s, 2.0);
  }

  // Distinctive protocol action stems like `attach`, `detach`, `handover`, `paging`, `tau`
  // also qualify as exclusive-stem exemption triggers when absent in the routed scope!
  const PROTOCOL_DISTINCTIVE_ACTIONS = new Set([
    'attach', 'detach', 'handover', 'paging', 'tau', 'heartbeat', 'handshake', 'compile',
  ]);
  for (const s of matched.cjkSupplementStems) {
    if (PROTOCOL_DISTINCTIVE_ACTIONS.has(s)) exclusiveDomainStems.add(s);
  }

  const ACTION_QUERY_STEMS = new Set([
    'handle', 'handler', 'recv', 'process', 'build', 'encode', 'decode', 'parse',
    'create', 'add', 'alloc', 'find', 'lookup', 'send', 'update', 'modify', 'release',
    'delete', 'remove', 'init', 'setup', 'establish', 'establishment', 'attach', 'detach',
    'register', 'registration', 'deregister', 'deregistration', 'verify', 'check', 'derive',
    'compile', 'open', 'close', 'reply',
    'block', 'wait', 'commit', 'rollback', 'abort', 'freeze', 'merge', 'compact', 'compaction',
    'dump', 'flush', 'replay', 'append', 'scan', 'sort', 'lock', 'sync', 'recover', 'restore',
    'schedule', 'evict', 'write', 'read',
  ]);
  const hasActionIntent = matched.cjkSupplementStems.some(s => ACTION_QUERY_STEMS.has(s));

  const queryStems = [...stemWeights.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 28)
    .map(([s]) => s);

  if (queryStems.length === 0) return null;

  // Step A: Fast weighted B-tree intersection in `name_segment_vocab`
  const candidateNames = new Map<string, Set<string>>();
  const useVocab = hasVocabTable(db);

  if (useVocab) {
    const placeholders = queryStems.map(() => '?').join(',');
    // Weight each segment inside SQL so high-weight domain stems (e.g. `dtl`, `dfc`, `palf`)
    // always outrank ubiquitous low-weight stems (e.g. `get` + `add`) on million-symbol repos.
    const caseWhenSql = queryStems
      .map(s => `WHEN '${s.replace(/'/g, "''")}' THEN ${(stemWeights.get(s) ?? 1).toFixed(2)}`)
      .join(' ');
    const multiRows = db.prepare(
      `SELECT name, GROUP_CONCAT(segment) AS segs,
              COUNT(DISTINCT segment) AS cnt,
              SUM(CASE segment ${caseWhenSql} ELSE 1.0 END) AS wsum
       FROM name_segment_vocab
       WHERE segment IN (${placeholders})
       GROUP BY name
       HAVING cnt >= 2
       ORDER BY wsum DESC, cnt DESC, length(name) ASC
       LIMIT 500`,
    ).all(...queryStems) as Array<{ name: string; segs: string; cnt: number; wsum: number }>;

    for (const row of multiRows) {
      candidateNames.set(row.name, new Set(row.segs.split(',').filter(Boolean)));
    }

    // Always supplement with top single-stem hits for high-weight domain stems (so single-stem
    // C++ classes like `ObDtlDfc` or `ObPalfHandleImpl` are never crowded out by multi-stem noise),
    // and broaden to top 8 stems when multi-stem candidate count is small.
    const topDomainStems = [...stemWeights.entries()]
      .filter(([, w]) => w >= (candidateNames.size < 60 ? 3.0 : 3.5))
      .sort((a, b) => b[1] - a[1])
      .slice(0, candidateNames.size < 60 ? 8 : 5)
      .map(([s]) => s);
    const singleLimit = candidateNames.size < 60 ? 45 : 30;
    for (const st of topDomainStems) {
      const singleRows = db.prepare(
        `SELECT name FROM name_segment_vocab WHERE segment = ? ORDER BY length(name) ASC LIMIT ?`,
      ).all(st, singleLimit) as Array<{ name: string }>;
      for (const r of singleRows) {
        let s = candidateNames.get(r.name);
        if (!s) { s = new Set(); candidateNames.set(r.name, s); }
        s.add(st);
      }
    }
  }

  // Step B: Load concrete candidate nodes from `nodes`
  // When routed scopes are known, fetch in-scope definitions FIRST so test/unrelated
  // overloads on large C++ repos cannot exhaust the row cap before production symbols load.
  const hasGenCol = hasFilesGeneratedColumn(db);
  const genSelect = hasGenCol ? 'f.generated' : 'NULL AS generated';
  const nodeRowsById = new Map<string, CandidateNodeRow>();

  const loadNodesByNames = (names: string[]) => {
    const CHUNK = 150;
    const hasRouted = matched.routedPathPrefixes.length > 0;
    const pathClauses = hasRouted
      ? matched.routedPathPrefixes.map(() => "REPLACE(n.file_path, '\\', '/') LIKE ?").join(' OR ')
      : '';
    const pathArgs = hasRouted ? matched.routedPathPrefixes.map(p => `${p}%`) : [];

    for (let i = 0; i < names.length; i += CHUNK) {
      const chunk = names.slice(i, i + CHUNK);
      const ph = chunk.map(() => '?').join(',');
      if (hasRouted) {
        const scopedRows = db.prepare(
          `SELECT n.id, n.kind, n.name, n.qualified_name, n.file_path, n.start_line, n.end_line,
                  n.is_declaration, ${genSelect}
           FROM nodes n
           LEFT JOIN files f ON f.path = n.file_path
           WHERE n.name IN (${ph})
             AND (${pathClauses})
             AND n.kind NOT IN ('file', 'import', 'export', 'parameter')
           LIMIT 450`,
        ).all(...chunk, ...pathArgs) as CandidateNodeRow[];
        for (const r of scopedRows) nodeRowsById.set(r.id, r);
      }
      const rows = db.prepare(
        `SELECT n.id, n.kind, n.name, n.qualified_name, n.file_path, n.start_line, n.end_line,
                n.is_declaration, ${genSelect}
         FROM nodes n
         LEFT JOIN files f ON f.path = n.file_path
         WHERE n.name IN (${ph})
           AND n.kind NOT IN ('file', 'import', 'export', 'parameter')
         LIMIT 600`,
      ).all(...chunk) as CandidateNodeRow[];
      for (const r of rows) nodeRowsById.set(r.id, r);
    }
  };

  if (candidateNames.size > 0) {
    loadNodesByNames([...candidateNames.keys()]);
  }

  // Step B2 (C++ method rescue): In C++ codebases, method names (`block_on_increase_size`,
  // `commit`, `append`) rarely repeat their owning class name (`ObDtlDfc`, `ObPartTransCtx`,
  // `ObPalfHandleImpl`). Expand 1-hop `contains` methods of the top matched classes/structs
  // whenever they hit at least one query stem, so C++ methods compete directly as Top seeds.
  const splitIdentifierSegments = (text: string): Set<string> => {
    const out = new Set<string>();
    if (!text) return out;
    const spaced = text
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
      .toLowerCase();
    for (const seg of spaced.split(/[^a-z0-9]+/)) {
      if (seg.length >= 2) out.add(seg);
    }
    return out;
  };

  if (nodeRowsById.size > 0) {
    const routedLowerTmp = matched.routedPathPrefixes.map(p => p.toLowerCase());
    const classCandidates: Array<{ id: string; name: string; qualifiedName: string; score: number }> = [];
    for (const row of nodeRowsById.values()) {
      if (row.kind !== 'class' && row.kind !== 'struct') continue;
      if (row.is_declaration) continue;
      const normPath = row.file_path.replace(/\\/g, '/');
      if (row.generated === 1 || isGeneratedFile(normPath) || TEST_OR_VENDOR_PATH_RE.test(normPath)) continue;
      const pathLower = normPath.toLowerCase();
      const inScope = routedLowerTmp.length === 0 || routedLowerTmp.some(p => pathLower.startsWith(p));
      const segs = splitIdentifierSegments(row.name);
      let s = 0;
      for (const [st, w] of stemWeights) {
        if (segs.has(st)) s += w;
      }
      if (s < 3.0) continue;
      classCandidates.push({ id: row.id, name: row.name, qualifiedName: row.qualified_name, score: inScope ? s * 1.8 : s });
    }
    classCandidates.sort((a, b) => b.score - a.score);
    const topClasses = classCandidates.slice(0, 16);
    const topClassIds = topClasses.map(c => c.id);
    if (topClassIds.length > 0) {
      const addMatchingMethods = (rows: CandidateNodeRow[]) => {
        for (const mr of rows) {
          if (nodeRowsById.has(mr.id)) continue;
          const mSegs = splitIdentifierSegments(mr.name);
          const mLower = mr.name.toLowerCase();
          let hitsAnyQueryStem = false;
          for (const [st] of stemWeights) {
            if (mSegs.has(st) || (st.length >= 5 && mLower.includes(st))) {
              hitsAnyQueryStem = true;
              break;
            }
          }
          if (hitsAnyQueryStem) {
            nodeRowsById.set(mr.id, mr);
          }
        }
      };

      try {
        const ph = topClassIds.map(() => '?').join(',');
        const methodRows = db.prepare(
          `SELECT n.id, n.kind, n.name, n.qualified_name, n.file_path, n.start_line, n.end_line,
                  n.is_declaration, ${genSelect}
           FROM edges e
           JOIN nodes n ON n.id = e.target
           LEFT JOIN files f ON f.path = n.file_path
           WHERE e.source IN (${ph})
             AND e.kind = 'contains'
             AND n.kind = 'method'
             AND n.is_declaration = 0
           LIMIT 500`,
        ).all(...topClassIds) as CandidateNodeRow[];
        addMatchingMethods(methodRows);

        // C++ out-of-line method definitions in `.cpp` files do not have a cross-file
        // `contains` edge from the `.h` class node; look them up via the B-tree index
        // `idx_nodes_qualified_name` using an exact ASCII prefix range (`Class::` .. `Class:;`).
        const seenPrefixes = new Set<string>();
        const qnStmt = db.prepare(
          `SELECT n.id, n.kind, n.name, n.qualified_name, n.file_path, n.start_line, n.end_line,
                  n.is_declaration, ${genSelect}
           FROM nodes n
           LEFT JOIN files f ON f.path = n.file_path
           WHERE n.qualified_name >= ?
             AND n.qualified_name < ?
             AND n.kind = 'method'
             AND n.is_declaration = 0
           LIMIT 100`,
        );
        for (const cls of topClasses) {
          let foundForClass = false;
          if (cls.qualifiedName && !seenPrefixes.has(cls.qualifiedName)) {
            seenPrefixes.add(cls.qualifiedName);
            const outOfLineRows = qnStmt.all(`${cls.qualifiedName}::`, `${cls.qualifiedName}:;`) as CandidateNodeRow[];
            if (outOfLineRows.length > 0) {
              foundForClass = true;
              addMatchingMethods(outOfLineRows);
            }
          }
          // Fallback for `.cpp` files using `using namespace ...;` where tree-sitter
          // records `Class::method` without the enclosing namespace prefix.
          if (!foundForClass && cls.name && cls.name !== cls.qualifiedName && cls.name.length >= 4 && !seenPrefixes.has(cls.name)) {
            seenPrefixes.add(cls.name);
            const shortRows = qnStmt.all(`${cls.name}::`, `${cls.name}:;`) as CandidateNodeRow[];
            addMatchingMethods(shortRows);
          }
        }
      } catch {
        // Non-fatal
      }
    }
  }

  // Indexed prefix supplement via `name_segment_vocab` when exact segment hits are sparse,
  // avoiding unindexed `LIKE '%st%'` full-table scans on million-node repos.
  if (useVocab && nodeRowsById.size < 12) {
    const topStemsForPrefix = [...stemWeights.entries()]
      .filter(([s, w]) => w >= 2.2 && s.length >= 3)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 4)
      .map(([s]) => s);

    const extraPrefixNames = new Set<string>();
    for (const st of topStemsForPrefix) {
      const upperBound = `${st.slice(0, -1)}${String.fromCharCode(st.charCodeAt(st.length - 1) + 1)}`;
      try {
        // Bound the indexed prefix scan to 300 rows BEFORE sorting by length so hot prefixes
        // (`req`, `get`, `ctx`) never materialize tens of thousands of rows on huge repos.
        const prefixRows = db.prepare(
          `SELECT name FROM (
             SELECT name FROM name_segment_vocab
             WHERE segment >= ? AND segment < ?
             LIMIT 300
           )
           ORDER BY length(name) ASC
           LIMIT 60`,
        ).all(st, upperBound) as Array<{ name: string }>;
        for (const r of prefixRows) {
          if (!candidateNames.has(r.name)) extraPrefixNames.add(r.name);
          let segs = candidateNames.get(r.name);
          if (!segs) { segs = new Set(); candidateNames.set(r.name, segs); }
          segs.add(st);
        }
      } catch {
        // Non-fatal
      }
    }
    if (extraPrefixNames.size > 0) {
      loadNodesByNames([...extraPrefixNames]);
    }
  } else if (!useVocab) {
    // Legacy DB without `name_segment_vocab`: prefer FTS5 `nodes_fts` first, and only allow
    // a bounded `LIKE` fallback on small repos (< 50k nodes, cached per db) so large repos never full-scan.
    const smallRepoForLike = isSmallRepoForLike(db);

    const topStemsForFallback = [...stemWeights.entries()]
      .filter(([, w]) => w >= 2.2)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 4)
      .map(([s]) => s);

    if (smallRepoForLike) {
      for (const st of topStemsForFallback) {
        const pattern = `%${st}%`;
        let rows: CandidateNodeRow[];
        if (matched.routedPathPrefixes.length > 0) {
          const pathClauses = matched.routedPathPrefixes.map(() => "REPLACE(n.file_path, '\\', '/') LIKE ?").join(' OR ');
          const pathArgs = matched.routedPathPrefixes.map(p => `${p}%`);
          rows = db.prepare(
            `SELECT n.id, n.kind, n.name, n.qualified_name, n.file_path, n.start_line, n.end_line,
                    n.is_declaration, ${genSelect}
             FROM nodes n
             LEFT JOIN files f ON f.path = n.file_path
             WHERE lower(n.name) LIKE ?
               AND (${pathClauses})
               AND n.kind NOT IN ('file', 'import', 'export', 'parameter')
             LIMIT 120`,
          ).all(pattern, ...pathArgs) as CandidateNodeRow[];
        } else {
          rows = db.prepare(
            `SELECT n.id, n.kind, n.name, n.qualified_name, n.file_path, n.start_line, n.end_line,
                    n.is_declaration, ${genSelect}
             FROM nodes n
             LEFT JOIN files f ON f.path = n.file_path
             WHERE lower(n.name) LIKE ?
               AND n.kind NOT IN ('file', 'import', 'export', 'parameter')
             LIMIT 120`,
          ).all(pattern) as CandidateNodeRow[];
        }
        for (const r of rows) {
          nodeRowsById.set(r.id, r);
          let segs = candidateNames.get(r.name);
          if (!segs) { segs = new Set(); candidateNames.set(r.name, segs); }
          segs.add(st);
        }
      }
    } else {
      for (const st of topStemsForFallback) {
        if (!/^[a-z0-9_]+$/.test(st)) continue;
        try {
          const rows = db.prepare(
            `SELECT n.id, n.kind, n.name, n.qualified_name, n.file_path, n.start_line, n.end_line,
                    n.is_declaration, ${genSelect}
             FROM nodes_fts fts
             JOIN nodes n ON n.rowid = fts.rowid
             LEFT JOIN files f ON f.path = n.file_path
             WHERE nodes_fts MATCH ?
               AND n.kind NOT IN ('file', 'import', 'export', 'parameter')
             LIMIT 120`,
          ).all(`name:${st}*`) as CandidateNodeRow[];
          for (const r of rows) {
            nodeRowsById.set(r.id, r);
            let segs = candidateNames.get(r.name);
            if (!segs) { segs = new Set(); candidateNames.set(r.name, segs); }
            segs.add(st);
          }
        } catch {
          // Non-fatal if FTS5 table is unavailable
        }
      }
    }
  }

  if (nodeRowsById.size === 0) {
    const hintLine = buildGlossaryHintLine({
      unmatchedTokens: matched.unmatchedTokens,
      routedScopes: matched.routedScopes,
      scopeHints: matched.scopeHints,
      seedCount: 0,
      topSeedScore: 0,
      usedFuzzyFallback: matched.usedFuzzyFallback,
    });
    return {
      originalQuery: query,
      routedScopes: matched.routedScopes,
      routedPathPrefixes: matched.routedPathPrefixes,
      matches: matched.matches,
      expandedStems: matched.expandedStems,
      domainStems: matched.domainStems,
      engineeringStems: matched.engineeringStems,
      unmatchedTokens: matched.unmatchedTokens,
      hintLine,
      scopeHints: matched.scopeHints,
      seedCandidates: [],
    };
  }

  // Precompute which exclusive domain stems actually exist on ANY non-generated symbol
  // inside `routedPathPrefixes` (for Exclusive-Domain-Stem Penalty Exemption!).
  const stemsPresentInRoutedScopes = new Set<string>();
  const routedLowerPrefixes = matched.routedPathPrefixes.map(p => p.toLowerCase());

  if (routedLowerPrefixes.length > 0 && exclusiveDomainStems.size > 0) {
    for (const row of nodeRowsById.values()) {
      const normPath = row.file_path.replace(/\\/g, '/');
      const pathLower = normPath.toLowerCase();
      if (!routedLowerPrefixes.some(p => pathLower.startsWith(p))) continue;
      if (row.generated === 1 || isGeneratedFile(normPath) || TEST_OR_VENDOR_PATH_RE.test(normPath)) continue;

      const nameLower = row.name.toLowerCase();
      const segs = new Set<string>(candidateNames.get(row.name) ?? []);
      for (const seg of nameLower.split(/[^a-z0-9]+/)) if (seg.length >= 2) segs.add(seg);
      for (const ds of exclusiveDomainStems) {
        if (segs.has(ds) || (ds.length >= 5 && nameLower.includes(ds))) {
          stemsPresentInRoutedScopes.add(ds);
        }
      }
    }
  }

  // Group CJK synonym stems from the same phrase so synonyms don't double-count
  const stemToConcept = new Map<string, string>();
  matched.cjkConceptGroups.forEach((group, idx) => {
    const cid = `cjk_${idx}`;
    for (const s of group) {
      if (!stemToConcept.has(s)) stemToConcept.set(s, cid);
    }
  });

  // Step C: Score every candidate node
  const preScored: Array<{
    row: CandidateNodeRow;
    normPath: string;
    classKey: string | null;
    matchedScopePrefix: string | null;
    matchedStems: string[];
    matchedDomainStems: string[];
    inRoutedScope: boolean;
    exemptedCrossScope: boolean;
    scopeMult: number;
    cleanlinessMult: number;
    baseScore: number;
  }> = [];

  for (const row of nodeRowsById.values()) {
    const normPath = row.file_path.replace(/\\/g, '/');
    const nameLower = row.name.toLowerCase();
    const pathLower = normPath.toLowerCase();

    const nameSegs = new Set<string>(candidateNames.get(row.name) ?? []);
    for (const seg of splitIdentifierSegments(row.name)) {
      nameSegs.add(seg);
    }
    // Credit enclosing C++ class/namespace segments from `qualified_name` (e.g.
    // `oceanbase::sql::dtl::ObDtlDfc::block_on_increase_size`) at 0.85x stem weight.
    const qualSegs = row.qualified_name && row.qualified_name !== row.name
      ? splitIdentifierSegments(row.qualified_name)
      : new Set<string>();

    const hitStems: string[] = [];
    const hitConcepts = new Set<string>();
    let stemScore = 0;
    let domainHitCount = 0;
    let actionHitCount = 0;
    let ownNameHitCount = 0;

    // Pass 1: match symbol's own name segments
    for (const [stem, weight] of stemWeights) {
      let hit = nameSegs.has(stem);
      if (!hit && stem.length >= 5 && nameLower.includes(stem)) {
        hit = true;
      }
      if (!hit) continue;
      const conceptId = weight >= 2.2 ? `stem_${stem}` : (stemToConcept.get(stem) ?? `stem_${stem}`);
      if (hitConcepts.has(conceptId)) continue;
      hitConcepts.add(conceptId);
      hitStems.push(stem);
      stemScore += weight;
      ownNameHitCount++;
      if (weight >= 3.0) domainHitCount++;
      else actionHitCount++;
    }

    if (ownNameHitCount === 0) continue;

    // Pass 2: credit enclosing C++ class/namespace segments ONLY when the symbol's own name matched
    if (qualSegs.size > 0) {
      for (const [stem, weight] of stemWeights) {
        if (!qualSegs.has(stem)) continue;
        const conceptId = weight >= 2.2 ? `stem_${stem}` : (stemToConcept.get(stem) ?? `stem_${stem}`);
        if (hitConcepts.has(conceptId)) continue;
        hitConcepts.add(conceptId);
        hitStems.push(stem);
        stemScore += weight * 0.85;
        if (weight >= 3.0) domainHitCount++;
        else actionHitCount++;
      }
    }

    // Require at least one translated domain stem hit when domain stems exist
    const hasTranslatedDomainStems = matched.domainStems.length > 0;
    const hitTranslatedDomain = matched.domainStems.some(ds => hitStems.includes(ds));
    const domainCoverageMult = hasTranslatedDomainStems && !hitTranslatedDomain ? 0.5 : 1.0;

    // File path corroboration
    let pathStemBonus = 0;
    for (const [stem, weight] of stemWeights) {
      if (weight >= 3.0 && !hitStems.includes(stem)) {
        const segRe = new RegExp(`(?:^|[/\\-_.])${stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:[/\\-_.]|$)`);
        if (segRe.test(pathLower)) {
          pathStemBonus += weight * 0.45;
        }
      }
    }

    const matchedScopePrefix = routedLowerPrefixes.find(prefix => pathLower.startsWith(prefix)) ?? null;
    const inRoutedScope = matchedScopePrefix !== null;

    // Exclusive-Domain-Stem Out-of-Scope Penalty Exemption (Scenario 3 fix!):
    // If this non-routed symbol hits an exclusive domain/protocol stem (e.g. `far`, `attach`)
    // that does NOT exist anywhere in the routed scope(s), exempt it from the 0.65x penalty!
    let exemptedCrossScope = false;
    if (!inRoutedScope && routedLowerPrefixes.length > 0) {
      const hitsAbsentExclusiveStem = hitStems.some(
        st => exclusiveDomainStems.has(st) && !stemsPresentInRoutedScopes.has(st),
      );
      if (hitsAbsentExclusiveStem) {
        exemptedCrossScope = true;
      }
    }

    const multiStemBonus = hitConcepts.size >= 2 ? (hitConcepts.size - 1) * 4.2 : 0;
    const domainActionSynergy = domainHitCount >= 1 && actionHitCount >= 1 ? 4.0 : 0;

    let scopeMult = 1.0;
    if (routedLowerPrefixes.length > 0) {
      scopeMult = inRoutedScope ? 1.85 : exemptedCrossScope ? 1.25 : 0.65;
    }

    const isGen = row.generated === 1 || isGeneratedFile(normPath);
    const isTestOrVendor = TEST_OR_VENDOR_PATH_RE.test(normPath);
    const cleanlinessMult = isGen ? 0.15 : isTestOrVendor ? 0.18 : 1.0;

    const defMult = row.is_declaration ? 0.55 : 1.15;

    const kindBonus = KIND_BOOST[row.kind] ?? 1.0;
    const isCallableKind = row.kind === 'function' || row.kind === 'method';
    const isPassiveCounter = (row.kind === 'enum_member' || row.kind === 'constant')
      && /(?:metric|metr|ctr|counter|stat|stats)/i.test(row.name + ' ' + normPath);
    const actionKindMult = hasActionIntent
      ? (isCallableKind && !row.is_declaration ? 1.35 : isPassiveCounter ? 0.35 : (row.kind === 'enum_member' ? 0.55 : 0.9))
      : (isPassiveCounter ? 0.65 : 1.0);

    const brevityBonus = Math.max(0, 2.0 - Math.max(0, row.name.length - 28) * 0.04);

    const baseScore =
      (stemScore + pathStemBonus + multiStemBonus + domainActionSynergy + kindBonus + brevityBonus) *
      domainCoverageMult *
      scopeMult *
      cleanlinessMult *
      defMult *
      actionKindMult;

    const matchedDomainStems = hitStems.filter(st => (stemWeights.get(st) ?? 0) >= 3.0);
    let classKey: string | null = null;
    if (row.kind === 'class' || row.kind === 'struct') {
      classKey = `${normPath}#${(row.qualified_name || row.name).toLowerCase()}`;
    } else if (row.qualified_name && row.qualified_name.includes('::')) {
      const owner = row.qualified_name.slice(0, row.qualified_name.lastIndexOf('::')).toLowerCase();
      if (owner) classKey = `${normPath}#${owner}`;
    }

    preScored.push({
      row,
      normPath,
      classKey,
      matchedScopePrefix,
      matchedStems: hitStems,
      matchedDomainStems,
      inRoutedScope,
      exemptedCrossScope,
      scopeMult,
      cleanlinessMult,
      baseScore,
    });
  }

  // Step C2: File & Class-Level Multi-Stem Co-occurrence Aggregation (pure in-memory, <1ms).
  // In C/C++ modules (e.g. `sched_ue_cell.cc` / `sched_dl_cqi.h`), query domain stems like
  // `cqi`, `snr`, `mcs`, `retx`, `harq` often appear across different methods/fields of the
  // SAME class or file rather than all crammed into one function name. Aggregating distinct
  // domain stems per file & enclosing class lifts true multi-stem hubs into the Top-4 seeds.
  const fileDomainStems = new Map<string, Set<string>>();
  const classDomainStems = new Map<string, Set<string>>();
  for (const item of preScored) {
    if (item.cleanlinessMult < 0.5 || item.matchedDomainStems.length === 0) continue;
    let fsSet = fileDomainStems.get(item.normPath);
    if (!fsSet) { fsSet = new Set(); fileDomainStems.set(item.normPath, fsSet); }
    for (const ds of item.matchedDomainStems) fsSet.add(ds);

    if (item.classKey) {
      let csSet = classDomainStems.get(item.classKey);
      if (!csSet) { csSet = new Set(); classDomainStems.set(item.classKey, csSet); }
      for (const ds of item.matchedDomainStems) csSet.add(ds);
    }
  }

  for (const item of preScored) {
    if (item.cleanlinessMult < 0.5) continue;
    const fileDistinct = fileDomainStems.get(item.normPath)?.size ?? 0;
    const classDistinct = item.classKey ? (classDomainStems.get(item.classKey)?.size ?? 0) : 0;
    if (fileDistinct < 2 && classDistinct < 2) continue;
    const ownDistinct = item.matchedDomainStems.length;
    if (fileDistinct <= ownDistinct && classDistinct <= ownDistinct) continue;

    const fileBonus = fileDistinct >= 2 ? Math.min(9.0, (fileDistinct - 1) * 2.4) : 0;
    const classBonus = classDistinct >= 2 ? Math.min(8.5, (classDistinct - 1) * 2.8) : 0;
    const combined = Math.max(fileBonus, classBonus) + Math.min(fileBonus, classBonus) * 0.35;
    const isStrongDef =
      !item.row.is_declaration &&
      (item.row.kind === 'function' || item.row.kind === 'method' || item.row.kind === 'class' || item.row.kind === 'struct');
    const defFactor = isStrongDef ? 1.0 : 0.55;
    item.baseScore += combined * defFactor * item.scopeMult * item.cleanlinessMult;
  }

  preScored.sort((a, b) => b.baseScore - a.baseScore || a.normPath.localeCompare(b.normPath));

  // Step D: Lightweight Static Structural Role Boost on Top-60 candidates
  const topPool = preScored.slice(0, 60);
  const poolIds = topPool.map(item => item.row.id);

  const outCallCounts = new Map<string, number>();
  const inCallCounts = new Map<string, number>();
  const refFromTableOrFn = new Set<string>();

  if (poolIds.length > 0) {
    try {
      const ph = poolIds.map(() => '?').join(',');
      const outRows = db.prepare(
        `SELECT source AS id, COUNT(*) AS cnt FROM edges WHERE source IN (${ph}) AND kind = 'calls' GROUP BY source`,
      ).all(...poolIds) as Array<{ id: string; cnt: number }>;
      for (const r of outRows) outCallCounts.set(r.id, r.cnt);

      const inRows = db.prepare(
        `SELECT target AS id, COUNT(*) AS cnt FROM edges WHERE target IN (${ph}) AND kind = 'calls' GROUP BY target`,
      ).all(...poolIds) as Array<{ id: string; cnt: number }>;
      for (const r of inRows) inCallCounts.set(r.id, r.cnt);

      const refRows = db.prepare(
        `SELECT DISTINCT target AS id FROM edges WHERE target IN (${ph}) AND kind = 'references'`,
      ).all(...poolIds) as Array<{ id: string }>;
      for (const r of refRows) refFromTableOrFn.add(r.id);
    } catch {
      // Non-fatal
    }
  }

  const rankedWithScope = topPool.map((item) => {
    const roleTags: string[] = [];
    let roleBoost = 0;

    const isCallable = item.row.kind === 'function' || item.row.kind === 'method';
    const bodyLines = Math.max(0, item.row.end_line - item.row.start_line);
    const outCalls = outCallCounts.get(item.row.id) ?? 0;
    const inCalls = inCallCounts.get(item.row.id) ?? 0;

    if (isCallable && !item.row.is_declaration) {
      if (ENTRY_HANDLER_NAME_RE.test(item.row.name)) {
        roleTags.push('entry_handler');
        roleBoost += 2.2;
      }
      if (refFromTableOrFn.has(item.row.id)) {
        roleTags.push('callback_or_table_ref');
        roleBoost += 2.0;
      }
      if (outCalls >= 3 && bodyLines >= 10) {
        roleTags.push('hub');
        roleBoost += Math.min(3.5, Math.log2(outCalls + 1) * 1.1);
      }
      if (inCalls >= 1 && inCalls <= 20) {
        roleBoost += 0.8;
      }
    }

    if (/\.(h|hpp|hh|hxx)$/i.test(item.normPath) && (item.row.kind === 'struct' || item.row.kind === 'enum' || item.row.kind === 'class')) {
      roleTags.push('public_type');
      roleBoost += 1.8;
    }
    if (item.exemptedCrossScope) {
      roleTags.push('cross_scope_exempt');
    }

    const cand: GlossarySeedCandidate = {
      nodeId: item.row.id,
      name: item.row.name,
      qualifiedName: item.row.qualified_name,
      kind: item.row.kind,
      filePath: item.normPath,
      startLine: item.row.start_line,
      matchedStems: item.matchedStems,
      inRoutedScope: item.inRoutedScope,
      exemptedCrossScope: item.exemptedCrossScope,
      roleTags,
      score: Number((item.baseScore + roleBoost).toFixed(3)),
    };
    return { cand, scopePrefix: item.matchedScopePrefix };
  });

  rankedWithScope.sort((a, b) => b.cand.score - a.cand.score || a.cand.filePath.localeCompare(b.cand.filePath));

  // Relative score floor: drop noisy low-scoring tail seeds (< 30% of top seed score)
  // so e.g. 8-point OpenAPI garbage never pollutes a 55-point `ogs_dbi_ims_data` hit!
  const topSeedScore = rankedWithScope[0]?.cand.score ?? 0;
  const scoreFloor = topSeedScore * 0.30;

  const finalSeeds: GlossarySeedCandidate[] = [];
  const seenNames = new Set<string>();
  const fileCounts = new Map<string, number>();

  const tryAddSeed = (cand: GlossarySeedCandidate, respectFloor: boolean, maxPerFile: number): boolean => {
    if (finalSeeds.length >= maxSeeds) return false;
    if (respectFloor && finalSeeds.length >= 2 && cand.score < scoreFloor) return false;
    const nameKey = `${cand.filePath}:${cand.name}`;
    if (seenNames.has(nameKey)) return false;
    const fc = fileCounts.get(cand.filePath) ?? 0;
    if (fc >= maxPerFile) return false;
    seenNames.add(nameKey);
    fileCounts.set(cand.filePath, fc + 1);
    finalSeeds.push(cand);
    return true;
  };

  // Multi-Scope Guaranteed Slots: when >= 2 scopes are activated, reserve up to 2 top
  // seeds per activated scope first (above relative floor) so no single scope starves a sibling!
  if (routedLowerPrefixes.length >= 2) {
    for (const prefix of routedLowerPrefixes) {
      let taken = 0;
      for (const item of rankedWithScope) {
        if (taken >= 2) break;
        if (item.scopePrefix !== prefix) continue;
        if (item.cand.score < topSeedScore * 0.35) break;
        if (tryAddSeed(item.cand, false, 2)) taken++;
      }
    }
  }

  // Also guarantee at least 2 slots for cross-scope exempted hits when an exclusive stem was absent in routed scope
  let takenExempt = 0;
  for (const item of rankedWithScope) {
    if (takenExempt >= 2) break;
    if (!item.cand.exemptedCrossScope) continue;
    if (item.cand.score < topSeedScore * 0.35) break;
    if (tryAddSeed(item.cand, false, 2)) takenExempt++;
  }

  // Two-pass file-diversity fill (preserving the 0.30 * topSeedScore floor in both passes):
  //   Pass 1: cap each file at 2 seeds so giant struct/context tables cannot monopolize all slots.
  //   Pass 2: if slots remain unfilled (e.g. a query concentrated in 1-2 files), backfill up to 4 per file.
  for (const maxPerFile of [2, 4]) {
    for (const item of rankedWithScope) {
      if (finalSeeds.length >= maxSeeds) break;
      tryAddSeed(item.cand, true, maxPerFile);
    }
    if (finalSeeds.length >= maxSeeds) break;
  }

  // Final sort by score descending so Top-1..Top-4 seed order is preserved cleanly
  finalSeeds.sort((a, b) => b.score - a.score);

  // Upgrade Just-in-Time `Glossary Hint` scope terms with Graph/File-Neighborhood Co-occurrence:
  // when partial seeds matched (e.g. `sched_harq.cc`, `sched_ue.cc`), extract stems from symbols
  // living in those matched files and their 1-hop `calls`/`references` neighbors so Hint suggests
  // locally relevant domain stems instead of unrelated top-level high-frequency terms.
  let effectiveScopeHints = matched.scopeHints;
  const needsHint =
    finalSeeds.length === 0 ||
    topSeedScore < 18 ||
    matched.unmatchedTokens.length > 0 ||
    matched.usedFuzzyFallback;

  if (needsHint && finalSeeds.length > 0 && matched.routedScopes.length > 0) {
    const neighborhoodStemFreq = new Map<string, number>();
    const bumpNeighborName = (symName: string, weight: number) => {
      for (const seg of splitIdentifierSegments(symName)) {
        if (seg.length < 2 || !glossary.allStems.has(seg)) continue;
        neighborhoodStemFreq.set(seg, (neighborhoodStemFreq.get(seg) ?? 0) + weight);
      }
    };

    try {
      const topSeedSubset = finalSeeds.slice(0, 6);
      const rawFilePaths = [
        ...new Set(
          topSeedSubset
            .map(s => nodeRowsById.get(s.nodeId)?.file_path)
            .filter((fp): fp is string => Boolean(fp)),
        ),
      ];
      if (rawFilePaths.length > 0) {
        const fPh = rawFilePaths.map(() => '?').join(',');
        const localRows = db.prepare(
          `SELECT name FROM nodes
           WHERE file_path IN (${fPh})
             AND kind IN ('function', 'method', 'struct', 'class', 'enum', 'field', 'type_alias', 'constant')
           LIMIT 240`,
        ).all(...rawFilePaths) as Array<{ name: string }>;
        for (const r of localRows) bumpNeighborName(r.name, 1);
      }

      const seedIds = topSeedSubset.map(s => s.nodeId);
      if (seedIds.length > 0) {
        const sPh = seedIds.map(() => '?').join(',');
        const outNeighbors = db.prepare(
          `SELECT DISTINCT n.name
           FROM edges e
           JOIN nodes n ON n.id = e.target
           WHERE e.source IN (${sPh})
             AND e.kind IN ('calls', 'references')
             AND n.kind != 'file'
           LIMIT 100`,
        ).all(...seedIds) as Array<{ name: string }>;
        for (const r of outNeighbors) bumpNeighborName(r.name, 2);

        const inNeighbors = db.prepare(
          `SELECT DISTINCT n.name
           FROM edges e
           JOIN nodes n ON n.id = e.source
           WHERE e.target IN (${sPh})
             AND e.kind IN ('calls', 'references')
             AND n.kind != 'file'
           LIMIT 80`,
        ).all(...seedIds) as Array<{ name: string }>;
        for (const r of inNeighbors) bumpNeighborName(r.name, 2);
      }
    } catch {
      // Non-fatal: fall back cleanly to pure lexical scope hints
    }

    if (neighborhoodStemFreq.size > 0) {
      const alreadyMatchedStems = new Set<string>(matched.matches.map(m => m.stem));
      const refinedHints: GlossaryScopeHint[] = [];
      for (const sc of matched.routedScopes.slice(0, 2)) {
        const doc = glossary.byScope.get(sc);
        if (!doc) continue;
        const topTerms = selectHintDomainTermsForScope(glossary, doc, {
          limit: 5,
          unmatchedTokens: matched.unmatchedTokens,
          rawQuery: query,
          alreadyMatchedStems,
          neighborhoodStemFreq,
        });
        if (topTerms.length > 0) refinedHints.push({ scope: sc, terms: topTerms });
      }
      if (refinedHints.length > 0) effectiveScopeHints = refinedHints;
    }
  }

  const hintLine = buildGlossaryHintLine({
    unmatchedTokens: matched.unmatchedTokens,
    routedScopes: matched.routedScopes,
    scopeHints: effectiveScopeHints,
    seedCount: finalSeeds.length,
    topSeedScore,
    usedFuzzyFallback: matched.usedFuzzyFallback,
  });

  return {
    originalQuery: query,
    routedScopes: matched.routedScopes,
    routedPathPrefixes: matched.routedPathPrefixes,
    matches: matched.matches,
    expandedStems: matched.expandedStems,
    domainStems: matched.domainStems,
    engineeringStems: matched.engineeringStems,
    unmatchedTokens: matched.unmatchedTokens,
    hintLine,
    scopeHints: effectiveScopeHints,
    seedCandidates: finalSeeds,
  };
}

/**
 * Format a compact Glossary Expansion provenance banner (+ optional Just-in-Time Hint)
 * for `codegraph explore` output.
 */
export function formatGlossaryBanner(expansion: GlossaryQueryExpansion): string {
  const lines: string[] = [];
  const parts: string[] = [];
  for (const m of expansion.matches.slice(0, 6)) {
    const scopeHint = m.scope === GLOBAL_SCOPE_ID ? '' : ` [${m.scope}]`;
    const fuzzyTag = m.matchSource === 'fuzzy_definition'
      ? '~def'
      : m.matchSource === 'fuzzy_alias'
        ? '~'
        : '';
    const label = m.zh && m.queryTerm !== m.stem
      ? `${m.queryTerm}→${fuzzyTag}${m.stem} (${m.english})${scopeHint}`
      : `${m.stem}→${fuzzyTag}${m.english}${m.zh ? ` / ${m.zh}` : ''}${scopeHint}`;
    parts.push(label);
  }
  const scopeStr = expansion.routedScopes.length > 0
    ? ` | Scopes: ${expansion.routedScopes.join(', ')}`
    : '';
  if (parts.length > 0) {
    lines.push(`> **Glossary**: ${parts.join('; ')}${scopeStr}`);
  } else if (expansion.routedScopes.length > 0 && expansion.expandedStems.length > 0) {
    lines.push(`> **Glossary**: Scopes: ${expansion.routedScopes.join(', ')} | Stems: ${expansion.expandedStems.slice(0, 8).join(', ')}`);
  }

  if (expansion.hintLine) {
    lines.push(expansion.hintLine);
  }
  return lines.join('\n');
}
