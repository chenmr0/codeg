/**
 * Offline Scoped Repository Glossary Generator.
 *
 * End-to-end pipeline:
 *   1. Extract subsystem-scoped stem candidates & CodeGraph co-occurrence contexts
 *   2. Build explicit-marking prompts per (scope, batch) — IEEE TSE 2025 design
 *   3. Invoke pluggable LLM provider (Agent Harness `agy`/`codeagent`/`claude`/`codex`,
 *      OpenAI-compatible HTTP, Ollama, custom command, or offline JSONL export/import)
 *   4. Run deterministic Supersequence Post-Condition Verifier on every English expansion
 *   5. One-shot targeted self-correction retry for any items failing supersequence check
 *   6. Persist resumable cache (`.cache/expansions.jsonl`) & emit Contextive-compatible
 *      `*.glossary.yml` files + `manifest.json` (plus optional `--emit-in-repo`)
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { SqliteDatabase } from '../db/sqlite-adapter';
import {
  DEFAULT_MAX_TOTAL_STEMS,
  detectScopeForPath,
  extractGlossaryCandidates,
  GLOBAL_SCOPE_ID,
} from './extractor';
import {
  createGlossaryLLMProvider,
  extractJsonFromLLMText,
  HarnessPolicyError,
  LLMTimeoutError,
  type GlossaryLLMProvider,
} from './llm-provider';
import type {
  ExtractionSnapshot,
  GlossaryConfidence,
  GlossaryGenerationOptions,
  GlossaryManifest,
  GlossaryRelevance,
  GlossaryTermEntry,
  RawStemExpansion,
  ScopedGlossaryDocument,
  ScopeSummary,
  StemCandidate,
  VerificationResult,
} from './types';
import { verifyAbbreviationExpansion } from './verifier';
import {
  dedupeAliases,
  normalizeRelevance,
  parseGlossaryYaml,
  scopeToGlossaryFilename,
  serializeGlossaryYaml,
} from './yaml-format';

export const GLOSSARIES_SUBDIR = 'glossaries';
export const GLOSSARY_MANIFEST_FILE = 'manifest.json';
const CACHE_FILENAME = 'expansions.jsonl';
const RELEVANCE_RUBRIC_VERSION = 1;

/** Mirror the matcher's alias and relevance filters without compiling a search index. */
function hasChineseTerms(terms: GlossaryTermEntry[]): boolean {
  return terms.some(term => {
    if (term.relevance === 1 && !term.reviewed && !term.locked) return false;
    return [term.zh, term.name, term.english, term.stem, ...term.aliases].some(
      alias => alias.trim().length >= 2 && /[\u3400-\u9fff\uf900-\ufaff]/.test(alias),
    );
  });
}

interface CachedExpansionRecord {
  key: string;
  rubricVersion?: number;
  scope: string;
  stem: string;
  contextHash: string;
  english: string;
  zh: string;
  aliases: string[];
  definition?: string;
  confidence?: GlossaryConfidence;
  relevance?: GlossaryRelevance;
  evidence?: string;
  verification: VerificationResult;
  updatedAt: string;
}

interface ScopeMetaCacheRecord {
  key: string;
  scope: string;
  domainVisionStatement: string;
  scopeAliases: string[];
  updatedAt: string;
}

interface PromptBatch {
  batchId: string;
  scope: ScopeSummary;
  candidates: StemCandidate[];
  includeScopeMeta: boolean;
  prompt: string;
}

export interface GlossaryGenerationResult {
  snapshot: ExtractionSnapshot;
  documents: ScopedGlossaryDocument[];
  manifest: GlossaryManifest;
  glossaryDir: string;
  emittedRepoFiles: string[];
  stats: {
    batchesPlanned: number;
    batchesCalled: number;
    failedBatches: number;
    cacheHits: number;
    preservedReviewedCount: number;
    retriedItems: number;
    recoveredOnRetry: number;
    verifiedCount: number;
    conventionalCount: number;
    needsReviewCount: number;
    lowConfidenceCount: number;
    droppedNoiseCount: number;
    durationMs: number;
  };
}

export interface GlossaryStatusSummary {
  exists: boolean;
  glossaryDir: string;
  scopeCount: number;
  totalTerms: number;
  verifiedTerms: number;
  conventionalTerms: number;
  needsReviewTerms: number;
  reviewedTerms: number;
  generatedAt: string | null;
  provider: string | null;
  model: string | null;
  uncoveredScopes: string[];
}

function writeFileAtomic(targetPath: string, content: string): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(targetPath)}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`,
  );
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    // On Windows, AV scanners/indexers can briefly hold a handle on the target or tmp file
    // causing transient EPERM/EBUSY on `renameSync`; retry briefly before failing.
    let lastErr: unknown;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        fs.renameSync(tmpPath, targetPath);
        return;
      } catch (err) {
        lastErr = err;
        const code = (err as NodeJS.ErrnoException)?.code;
        if (process.platform === 'win32' && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && attempt < 3) {
          const until = Date.now() + 25 * (attempt + 1);
          while (Date.now() < until) { /* brief sync backoff */ }
          continue;
        }
        throw err;
      }
    }
    throw lastErr;
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failure
    }
    throw err;
  }
}

function loadExistingGlossaryDocs(
  glossaryDir: string,
  options: { strict?: boolean } = {},
): Map<string, ScopedGlossaryDocument> {
  const map = new Map<string, ScopedGlossaryDocument>();
  if (!fs.existsSync(glossaryDir)) return map;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(glossaryDir, { withFileTypes: true });
  } catch (err) {
    if (options.strict) throw err;
    return map;
  }
  for (const entry of entries) {
    if (!entry.isFile() || entry.isSymbolicLink()) continue;
    if (!/\.glossary\.ya?ml$/i.test(entry.name)) continue;
    const fullPath = path.join(glossaryDir, entry.name);
    try {
      const docs = parseGlossaryYaml(fs.readFileSync(fullPath, 'utf8'), fullPath);
      for (const doc of docs) {
        if (!map.has(doc.scope)) map.set(doc.scope, doc);
      }
    } catch (err) {
      if (options.strict) {
        throw new Error(
          `Refusing to overwrite corrupted glossary file "${fullPath}" (fix YAML syntax first so human-reviewed entries are not lost): ${(err as Error).message}`,
        );
      }
      // Read-only callers (e.g. `codegraph status`) safely skip malformed files
    }
  }
  return map;
}

const STATUS_EXCLUDED_SEGMENTS = new Set<string>([
  'test', 'tests', '__tests__', 'testdata', 'fixtures', 'mocks', 'mock',
  'unittest', 'unittests', 'mittest', 'mittests', 'gtest', 'gmock',
  'third-party', 'third_party', 'thirdparty', 'vendor', 'vendors',
  'subprojects', 'external', 'deps', 'node_modules', 'dist', 'build',
  'target', 'out', 'docs', 'doc', 'examples', 'example', 'samples',
  'bench', 'benchmarks', 'fuzz', 'script', 'scripts',
]);

/**
 * Lightweight, read-only status summary of a project's scoped repository glossary
 * (used by `codegraph status` and lifecycle checks). Zero LLM calls, <10ms.
 */
export function getGlossaryStatusSummary(
  db: SqliteDatabase,
  _projectRoot: string,
  dataDir: string,
): GlossaryStatusSummary {
  const glossaryDir = path.join(dataDir, GLOSSARIES_SUBDIR);
  const existingDocs = loadExistingGlossaryDocs(glossaryDir);

  let manifest: Partial<GlossaryManifest> | null = null;
  const manifestPath = path.join(glossaryDir, GLOSSARY_MANIFEST_FILE);
  if (fs.existsSync(manifestPath)) {
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Partial<GlossaryManifest>;
    } catch {
      manifest = null;
    }
  }

  if (existingDocs.size === 0) {
    return {
      exists: false,
      glossaryDir,
      scopeCount: 0,
      totalTerms: 0,
      verifiedTerms: 0,
      conventionalTerms: 0,
      needsReviewTerms: 0,
      reviewedTerms: 0,
      generatedAt: manifest?.generatedAt ?? null,
      provider: manifest?.provider ?? null,
      model: manifest?.model ?? null,
      uncoveredScopes: [],
    };
  }

  let totalTerms = 0;
  let verifiedTerms = 0;
  let conventionalTerms = 0;
  let needsReviewTerms = 0;
  let reviewedTerms = 0;
  const coveredNonGlobalScopes: string[] = [];

  for (const doc of existingDocs.values()) {
    if (doc.scope !== GLOBAL_SCOPE_ID) {
      coveredNonGlobalScopes.push(doc.scope.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase());
    }
    for (const term of doc.terms) {
      totalTerms++;
      if (term.verification === 'verified') verifiedTerms++;
      else if (term.verification === 'conventional') conventionalTerms++;
      else needsReviewTerms++;
      if (term.reviewed || term.locked) reviewedTerms++;
    }
  }

  // Detect substantial indexed directories (>= 5 active files) not covered by any non-global scope
  const uncoveredScopes: string[] = [];
  try {
    const cols = db.prepare('PRAGMA table_info(files)').all() as Array<{ name: string }>;
    const hasGen = cols.some(c => c.name === 'generated');
    const rows = (hasGen
      ? db.prepare('SELECT path FROM files WHERE COALESCE(generated, 0) = 0').all()
      : db.prepare('SELECT path FROM files').all()) as Array<{ path: string }>;

    const dirCounts = new Map<string, number>();
    for (const r of rows) {
      const norm = r.path.replace(/\\/g, '/').replace(/^\/+/, '');
      const segs = norm.toLowerCase().split('/');
      if (segs.length <= 1) continue;
      if (segs.slice(0, -1).some(s => s.startsWith('.') || STATUS_EXCLUDED_SEGMENTS.has(s))) continue;
      const scope = detectScopeForPath(norm);
      if (scope === GLOBAL_SCOPE_ID) continue;
      dirCounts.set(scope, (dirCounts.get(scope) ?? 0) + 1);
    }

    for (const [scope, count] of [...dirCounts.entries()].sort((a, b) => b[1] - a[1])) {
      if (count < 5) continue;
      const scLower = scope.toLowerCase();
      const isCovered = coveredNonGlobalScopes.some(
        c => c === scLower || scLower.startsWith(`${c}/`) || c.startsWith(`${scLower}/`),
      );
      if (!isCovered) uncoveredScopes.push(scope);
    }
  } catch {
    // Non-fatal
  }

  // Fall back to latest YAML mtime if manifest.json is missing
  let generatedAt: string | null = manifest?.generatedAt ?? null;
  if (!generatedAt) {
    let newestMs = 0;
    for (const doc of existingDocs.values()) {
      if (!doc.filePath) continue;
      try {
        const m = fs.statSync(doc.filePath).mtimeMs;
        if (m > newestMs) newestMs = m;
      } catch { /* ignore */ }
    }
    if (newestMs > 0) generatedAt = new Date(newestMs).toISOString();
  }

  return {
    exists: true,
    glossaryDir,
    scopeCount: existingDocs.size,
    totalTerms,
    verifiedTerms,
    conventionalTerms,
    needsReviewTerms,
    reviewedTerms,
    generatedAt,
    provider: manifest?.provider ?? null,
    model: manifest?.model ?? null,
    uncoveredScopes,
  };
}

function cacheKey(scope: string, stem: string, contextHash: string): string {
  return `${scope}\t${stem}\t${contextHash}`;
}

function loadExpansionCache(cachePath: string): {
  expansions: Map<string, CachedExpansionRecord>;
  scopeMeta: Map<string, ScopeMetaCacheRecord>;
} {
  const expansions = new Map<string, CachedExpansionRecord>();
  const scopeMeta = new Map<string, ScopeMetaCacheRecord>();
  if (!fs.existsSync(cachePath)) return { expansions, scopeMeta };
  try {
    const lines = fs.readFileSync(cachePath, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as Partial<CachedExpansionRecord & ScopeMetaCacheRecord & { kind?: string }>;
        if (parsed.kind === 'scope_meta' && parsed.scope) {
          scopeMeta.set(parsed.scope, {
            key: parsed.key ?? parsed.scope,
            scope: parsed.scope,
            domainVisionStatement: parsed.domainVisionStatement ?? '',
            scopeAliases: Array.isArray(parsed.scopeAliases) ? parsed.scopeAliases : [],
            updatedAt: parsed.updatedAt ?? '',
          });
        } else if (parsed.key && parsed.stem && parsed.scope &&
            (parsed.english || parsed.zh || parsed.relevance === 1)) {
          expansions.set(parsed.key, parsed as CachedExpansionRecord);
        }
      } catch {
        // Ignore malformed cache line
      }
    }
  } catch {
    // Non-fatal
  }
  return { expansions, scopeMeta };
}

function appendCacheLine(cachePath: string, record: object): void {
  fs.mkdirSync(path.dirname(cachePath), { recursive: true });
  fs.appendFileSync(cachePath, JSON.stringify(record) + '\n', 'utf8');
}

/**
 * Format rich co-occurrence context for one stem candidate inside the LLM prompt,
 * combining targeted `DESIGN.md` excerpts, nearby Chinese/English comments & logs,
 * structural siblings/neighbors, and compact source code snippets.
 */
function formatCandidateForPrompt(cand: StemCandidate): string {
  const forms = cand.exampleForms.join('/');
  const lines: string[] = [
    `- STEM: "${cand.stem}" (forms: ${forms}, category: ${cand.category}, symbols: ${cand.symbolFreq}, files: ${cand.fileFreq})`,
  ];
  if (cand.designDocEvidence && cand.designDocEvidence.length > 0) {
    for (const excerpt of cand.designDocEvidence.slice(0, 3)) {
      lines.push(`    [DESIGN.md] ${excerpt}`);
    }
  }

  let snippetsIncluded = 0;
  for (const s of cand.samples.slice(0, 5)) {
    const parts: string[] = [`${s.kind} ${s.name} [${s.filePath}:${s.startLine}]`];
    if (s.signature && s.signature.length <= 140) parts.push(`sig: ${s.signature}`);
    if (s.parentName) parts.push(`in ${s.parentName}`);
    if (s.siblings && s.siblings.length > 0) parts.push(`siblings: ${s.siblings.slice(0, 5).join(', ')}`);
    if (s.docstring) parts.push(`doc: "${s.docstring.slice(0, 160)}"`);
    else if (s.nearbyComments && s.nearbyComments.length > 0) {
      const joined = s.nearbyComments.slice(0, 2).join(' ; ').slice(0, 180);
      parts.push(`comment: "${joined}"`);
    }
    if (s.neighbors && s.neighbors.length > 0) {
      parts.push(`related: ${s.neighbors.slice(0, 3).join(', ')}`);
    }
    lines.push(`    * ${parts.join(' | ')}`);
    if (s.snippet && snippetsIncluded < 3) {
      snippetsIncluded++;
      const indentedSnippet = s.snippet
        .split('\n')
        .map(l => `        ${l}`)
        .join('\n');
      lines.push('      code:');
      lines.push(indentedSnippet);
    }
  }
  return lines.join('\n');
}

/**
 * Build an IEEE TSE 2025 explicit-marking prompt for a batch of stems in one scope.
 * Instructs agent harnesses NOT to invoke tools and to output strict JSON only.
 */
export function buildBatchPrompt(
  repoName: string,
  scope: ScopeSummary,
  candidates: StemCandidate[],
  includeScopeMeta: boolean,
  withDefinition = false,
): string {
  const scopeLabel = scope.id === GLOBAL_SCOPE_ID
    ? `_global (repository-wide shared & engineering terms across ${repoName})`
    : `${scope.id} (subsystem directory inside ${repoName}; sample files: ${scope.sampleFiles.slice(0, 8).join(', ')})`;

  const stemList = candidates.map(c => `"${c.stem}"`).join(', ');
  const contextBlocks = candidates.map(formatCandidateForPrompt).join('\n');

  const itemSchemaLines = [
    '      "stem": "exact lowercase stem from list",',
    '      "english": "concise verified English full name (NOT a sentence; do NOT append (STEM) in parentheses)",',
    '      "zh": "authentic concise Chinese business/engineering term used in this codebase",',
    '      "aliases": ["2-6 high-precision Chinese synonyms/colloquialisms and common short forms users search with (do NOT repeat stem/english/zh)"],',
    ...(withDefinition
      ? ['      "definition": "1 concise sentence (Chinese + English key term) explaining its role in this subsystem",']
      : []),
    '      "confidence": "high | medium | low",',
    '      "relevance": "integer 1-5 business retrieval value (5=core domain entity/protocol/module e.g. dpm/urr/rrm, 4=common domain term, 3=weak domain/module helper, 2=generic engineering/data-structure/abbrev e.g. def/glob/iter/trie, 1=noise/non-domain stopword with zero retrieval value)",',
    '      "evidence": "brief 3-15 word source cue (e.g. DESIGN.md术语表 / struct中文注释 / 枚举字段 / 3GPP常识 / 证据不足)"',
  ].join('\n');

  const schemaDesc = includeScopeMeta
    ? `{
  "scopeSummary": "1-sentence English + Chinese summary of what this subsystem owns",
  "scopeAliases": ["lowercase/English/Chinese module names & domain keywords users might type to refer to this subsystem, 4-8 items"],
  "items": [
    {
${itemSchemaLines}
    }
  ]
}`
    : `{
  "items": [
    {
${itemSchemaLines}
    }
  ]
}`;

  const designBlock = scope.designDocSummary
    ? [
        '',
        `Module Design Document (${scope.designDocPath ?? 'DESIGN.md'}):`,
        scope.designDocSummary,
      ]
    : [];

  return [
    'IMPORTANT: Do NOT call any tools, do NOT inspect files, do NOT run commands. Answer directly in a single response using ONLY the provided design doc & code context.',
    '',
    `Task: Expand the marked source code identifier stems for repository "${repoName}" in scope: ${scopeLabel}.`,
    ...designBlock,
    '',
    'Strict Rules:',
    '1. Every marked stem MUST have an entry in `items` with the exact lowercase `stem` string.',
    '2. Grounding priority: ALWAYS prefer exact Chinese business terminology & abbreviations explicitly documented in `[DESIGN.md]`, Chinese comments/logs, and code snippets over generic dictionary translations.',
    '3. `english` MUST be the concise canonical English expansion whose letters match the abbreviation in order (supersequence / initialism / prefix rule). Do NOT put `(STEM)` in parentheses inside `english`.',
    '4. Respect subsystem scope isolation: if a stem is polysemous (e.g. `sm` = State Machine vs Session Management, `mm` = Mobility Management vs Memory Management), choose the exact meaning evidenced by THIS scope\'s DESIGN.md and code samples.',
    '5. Honesty / anti-hallucination: If a proprietary internal abbreviation or Chinese pinyin acronym has NO clear support in DESIGN.md, comments, or code context, do NOT invent a confident fake expansion — set `"confidence": "low"` and note `"证据不足"` in `evidence`. For clear pinyin abbreviations supported by Chinese comments/DESIGN.md, provide the exact Chinese term in `zh` and set `"confidence": "medium"`.',
    '6. Separate accuracy (`confidence`) from business value (`relevance`): a generic word like `def` ("定义") or `glob` ("全局") may be `confidence: "high"` because its translation is certain, yet `relevance: 2` (or `1` for pure noise like `go`/`tmp`) because it has little or no domain retrieval value. Reserve `4`–`5` strictly for genuine business/domain concepts of this repository (note: `relevance: 1` items are automatically dropped from the YAML).',
    '7. Output ONLY valid JSON matching the exact schema below. No markdown explanation outside JSON.',
    '',
    `Marked stems to expand (${candidates.length}): ${stemList}`,
    '',
    'CodeGraph Co-occurrence Context:',
    contextBlocks,
    '',
    'Required JSON Output Schema:',
    schemaDesc,
  ].join('\n');
}

/**
 * Build a targeted 1-shot self-correction prompt for items whose English
 * expansion failed the deterministic supersequence post-condition verifier.
 */
function buildRetryPrompt(
  repoName: string,
  scope: ScopeSummary,
  failedItems: Array<{
    candidate: StemCandidate;
    previous: RawStemExpansion;
    failureReason: string;
  }>,
  withDefinition = false,
): string {
  const blocks = failedItems.map(({ candidate, previous, failureReason }) => {
    return [
      `STEM: "${candidate.stem}" (forms: ${candidate.exampleForms.join('/')})`,
      `  Previous english: "${previous.english}"`,
      `  Verifier error: ${failureReason}`,
      formatCandidateForPrompt(candidate),
    ].join('\n');
  }).join('\n\n');

  const defField = withDefinition ? ', "definition": "..."' : '';

  return [
    'IMPORTANT: Do NOT call any tools, do NOT inspect files. Answer directly with ONLY valid JSON.',
    '',
    `Task: Fix the following abbreviation expansions for repository "${repoName}", scope "${scope.id}" that failed the deterministic supersequence verifier.`,
    'The English full expansion MUST structurally contain the abbreviation letters in order (as initialism, word-prefix acronym, or anchored subsequence) and match the provided DESIGN.md / symbol context. Do NOT echo `(STEM)` in parentheses. If the stem is a proprietary or pinyin code with no valid English supersequence, keep the accurate `zh` and set `"confidence": "low"`.',
    '',
    blocks,
    '',
    `Return ONLY JSON: { "items": [{ "stem": "...", "english": "...", "zh": "...", "aliases": ["..."]${defField}, "confidence": "high|medium|low", "evidence": "..." }] }`,
  ].join('\n');
}

function normalizeConfidenceValue(raw: unknown): GlossaryConfidence | undefined {
  if (typeof raw !== 'string') return undefined;
  const lower = raw.trim().toLowerCase();
  if (lower === 'high' || lower === 'medium' || lower === 'low') return lower;
  return undefined;
}

function parseBatchLLMResponse(
  rawText: string,
  scopeId: string,
): {
  scopeSummary?: string;
  scopeAliases?: string[];
  items: RawStemExpansion[];
} {
  const parsed = extractJsonFromLLMText(rawText);
  let rawItems: unknown[] = [];
  let scopeSummary: string | undefined;
  let scopeAliases: string[] | undefined;

  if (Array.isArray(parsed)) {
    rawItems = parsed;
  } else if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.scopeSummary === 'string') scopeSummary = obj.scopeSummary.trim();
    if (Array.isArray(obj.scopeAliases)) {
      scopeAliases = obj.scopeAliases.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
    }
    if (Array.isArray(obj.items)) rawItems = obj.items;
    else if (Array.isArray(obj.terms)) rawItems = obj.terms;
  }

  const items: RawStemExpansion[] = [];
  for (const entry of rawItems) {
    if (!entry || typeof entry !== 'object') continue;
    const e = entry as Record<string, unknown>;
    const stem = typeof e.stem === 'string' ? e.stem.trim().toLowerCase() : '';
    const english = typeof e.english === 'string' ? e.english.trim() : '';
    const zh = typeof e.zh === 'string' ? e.zh.trim() : '';
    const definition = typeof e.definition === 'string' ? e.definition.trim() : '';
    const confidence = normalizeConfidenceValue(e.confidence);
    const relevance = normalizeRelevance(e.relevance);
    const evidence = typeof e.evidence === 'string' ? e.evidence.trim().slice(0, 120) : undefined;
    const aliases = Array.isArray(e.aliases)
      ? e.aliases.filter((a): a is string => typeof a === 'string' && a.trim().length > 0).map(a => a.trim())
      : [];
    if (!stem || (!english && !zh && relevance !== 1)) continue;
    items.push({
      stem,
      scope: scopeId,
      english: english || stem.toUpperCase(),
      zh,
      aliases,
      ...(definition ? { definition } : {}),
      ...(confidence ? { confidence } : {}),
      ...(relevance !== undefined ? { relevance } : {}),
      ...(evidence ? { evidence } : {}),
    });
  }

  return { scopeSummary, scopeAliases, items };
}

// Retry ONLY short transient transport/rate-limit errors — NEVER subprocess timeouts
// (which already waited `timeoutMs` and would multiply stalls & orphan risk by 3x).
const TRANSIENT_LLM_ERROR_RE =
  /\b(?:eof|econnreset|eai_again|enotfound|epipe|socket hang up|rate limit|429|500|502|503|504|temporarily unavailable|connection reset)\b/i;

const PERMANENT_LLM_ERROR_RE =
  /\b(?:401|402|403|billing_error|insufficient balance|invalid api key|unauthorized|not found|unknown option|unknown flag|unknown arguments?|unrecognized option|unrecognized arguments?|unexpected argument|flag provided but not defined|no such option)\b/i;

async function completeWithTransientRetry(
  provider: GlossaryLLMProvider,
  prompt: string,
  label: string,
  onProgress?: (msg: string) => void,
): Promise<string> {
  const maxAttempts = 3;
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await provider.complete(prompt);
      return res.text;
    } catch (err) {
      lastErr = err;
      if (err instanceof LLMTimeoutError || err instanceof HarnessPolicyError) {
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);
      const isPermanent = PERMANENT_LLM_ERROR_RE.test(msg);
      const isTransient = !isPermanent && TRANSIENT_LLM_ERROR_RE.test(msg);
      if (!isTransient || attempt >= maxAttempts) {
        throw err;
      }
      const delayMs = attempt * 2500;
      onProgress?.(`  Transient error on ${label} (attempt ${attempt}/${maxAttempts}), retrying in ${(delayMs / 1000).toFixed(1)}s: ${msg.slice(0, 140)}`);
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  }
  throw lastErr;
}

/**
 * Run async worker pool with bounded concurrency.
 */
async function runWithConcurrency<T>(
  tasks: Array<() => Promise<T>>,
  concurrency: number,
): Promise<T[]> {
  const limit = Math.max(1, concurrency);
  const results = new Array<T>(tasks.length);
  let nextIndex = 0;
  let aborted = false;

  const workers = Array.from({ length: Math.min(limit, tasks.length) }, async () => {
    while (!aborted) {
      const idx = nextIndex++;
      if (idx >= tasks.length) break;
      try {
        results[idx] = await tasks[idx]!();
      } catch (err) {
        aborted = true;
        throw err;
      }
    }
  });

  await Promise.all(workers);
  return results;
}

/**
 * Build a fallback entry when running with `--provider none` (deterministic/static mode)
 * or if an LLM omits a stem from a batch response.
 */
function buildFallbackTermEntry(
  cand: StemCandidate,
  options: { withDefinition?: boolean; includeSampleSymbols?: boolean } = {},
): GlossaryTermEntry {
  const display = cand.exampleForms[0] ?? cand.stem.toUpperCase();
  const sampleNames = cand.samples.map(s => s.name).slice(0, 5);
  return {
    stem: cand.stem,
    name: display,
    english: display,
    zh: '',
    definition: options.withDefinition
      ? `Unexpanded repository stem (${cand.symbolFreq} symbols in ${cand.fileFreq} files).`
      : '',
    aliases: dedupeAliases([cand.stem, ...cand.exampleForms]),
    category: cand.category,
    verification: 'unverified',
    verificationReason: 'Not yet expanded by an LLM.',
    confidence: 'low',
    frequency: cand.symbolFreq,
    ...(options.includeSampleSymbols && sampleNames.length > 0 ? { sampleSymbols: sampleNames } : {}),
  };
}

function toGlossaryTermEntry(
  cand: StemCandidate,
  exp: RawStemExpansion,
  verification: VerificationResult,
  options: { withDefinition?: boolean; includeSampleSymbols?: boolean } = {},
): GlossaryTermEntry {
  const primaryForm = cand.exampleForms[0] ?? cand.stem.toUpperCase();
  const displayName = primaryForm.length <= 8 ? primaryForm.toUpperCase() : primaryForm;
  const aliases = dedupeAliases([
    cand.stem,
    ...cand.exampleForms,
    exp.english,
    ...(exp.zh ? [exp.zh] : []),
    ...exp.aliases,
  ]);
  const rawDef = (exp.definition ?? '').trim();
  const definition = rawDef || (options.withDefinition ? (exp.zh ? `${exp.zh} (${exp.english})` : exp.english) : '');
  const sampleNames = cand.samples.map(s => s.name).slice(0, 5);

  return {
    stem: cand.stem,
    name: displayName,
    english: exp.english,
    zh: exp.zh,
    definition,
    aliases,
    category: cand.category,
    verification: verification.status,
    verificationReason: verification.reason,
    ...(exp.confidence ? { confidence: exp.confidence } : {}),
    ...(exp.relevance !== undefined ? { relevance: exp.relevance } : {}),
    ...(exp.evidence ? { evidence: exp.evidence } : {}),
    frequency: cand.symbolFreq,
    ...(options.includeSampleSymbols && sampleNames.length > 0 ? { sampleSymbols: sampleNames } : {}),
  };
}

function inferDefaultScopeAliases(scope: ScopeSummary): string[] {
  if (scope.id === GLOBAL_SCOPE_ID) return [];
  const parts = scope.id.split('/').filter(Boolean);
  const leaf = parts[parts.length - 1] ?? scope.id;
  return dedupeAliases([scope.id, leaf, leaf.toUpperCase()]);
}

/**
 * Execute the full offline glossary generation pipeline.
 */
export async function generateRepoGlossary(
  db: SqliteDatabase,
  options: GlossaryGenerationOptions,
): Promise<GlossaryGenerationResult> {
  const startedAt = Date.now();
  const {
    projectRoot,
    dataDir,
    providerConfig,
    batchSize = 12,
    concurrency = 2,
    retryFailedVerification = true,
    withDefinition = false,
    includeSampleSymbols = false,
    emitInRepo = false,
    refreshCache = false,
    incremental = false,
    forceOverwriteReviewed = false,
    dryRun = false,
    exportPromptsPath,
    importResponsesPath,
    onProgress,
  } = options;

  const glossaryDir = path.join(dataDir, GLOSSARIES_SUBDIR);
  const cachePath = path.join(glossaryDir, '.cache', CACHE_FILENAME);

  // Load any existing `*.glossary.yml` documents strictly so human-reviewed (`reviewed: true` /
  // `locked: true`) entries and untouched scopes in `--incremental` / `--scopes` runs
  // are preserved, and corrupted hand-edited files fail loudly rather than getting clobbered.
  const existingDocsByScope = loadExistingGlossaryDocs(glossaryDir, { strict: true });
  const protectedTermsByScope = new Map<string, Map<string, GlossaryTermEntry>>();
  const incrementalTermsByScope = new Map<string, Map<string, GlossaryTermEntry>>();

  const collectExistingTerms = (docsByScope: Map<string, ScopedGlossaryDocument>) => {
    for (const [scopeId, doc] of docsByScope) {
      let protMap = protectedTermsByScope.get(scopeId);
      let incMap = incrementalTermsByScope.get(scopeId);
      for (const term of doc.terms) {
        if (!forceOverwriteReviewed && (term.reviewed || term.locked)) {
          if (!protMap) { protMap = new Map(); protectedTermsByScope.set(scopeId, protMap); }
          protMap.set(term.stem, term);
        }
        if (incremental && (term.verification === 'verified' || term.verification === 'conventional')) {
          if (!incMap) { incMap = new Map(); incrementalTermsByScope.set(scopeId, incMap); }
          incMap.set(term.stem, term);
        }
      }
    }
  };
  collectExistingTerms(existingDocsByScope);

  // Step 1: Extract candidates & CodeGraph co-occurrence context
  const snapshot = extractGlossaryCandidates(db, {
    projectRoot,
    scopes: options.scopes,
    excludePatterns: options.excludePatterns,
    includeGenerated: options.includeGenerated,
    scopeDepth: options.scopeDepth,
    maxTotalStems: options.maxTotalStems ?? DEFAULT_MAX_TOTAL_STEMS,
    maxStemsPerScope: options.maxStemsPerScope,
    maxGlobalStems: options.maxGlobalStems,
    minFreq: options.minFreq,
    minFileFreq: options.minFileFreq,
    samplesPerStem: options.samplesPerStem,
    onProgress,
  });

  // DB is no longer needed after Step 1; allow callers to close the read pin
  // before multi-minute LLM batches so background rebuilds and WAL truncation aren't blocked.
  await options.onSnapshotExtracted?.();

  // Load cache unless --refresh
  const cache = refreshCache
    ? { expansions: new Map<string, CachedExpansionRecord>(), scopeMeta: new Map<string, ScopeMetaCacheRecord>() }
    : loadExpansionCache(cachePath);

  // Build batches for uncached, non-protected candidates
  const batches: PromptBatch[] = [];
  let cacheHits = 0;
  let preservedReviewedCount = 0;

  for (const scope of snapshot.scopes) {
    const protMap = protectedTermsByScope.get(scope.id);
    const incMap = incrementalTermsByScope.get(scope.id);
    const existingDoc = existingDocsByScope.get(scope.id);
    const uncached: StemCandidate[] = [];
    for (const cand of scope.candidates) {
      if (protMap?.has(cand.stem)) {
        preservedReviewedCount++;
        continue;
      }
      const key = cacheKey(scope.id, cand.stem, cand.contextHash);
      const cached = cache.expansions.get(key);
      // Pre-rubric records remain available as a fallback for offline/partial
      // runs. Only a scored term or a response to the current prompt can skip
      // rescoring. Avoid repeatedly asking a provider that omits the score.
      const current = cached?.rubricVersion === RELEVANCE_RUBRIC_VERSION ||
        (cached?.rubricVersion === undefined && normalizeRelevance(cached?.relevance) !== undefined);
      const scoredYaml = incremental && !refreshCache && incMap?.get(cand.stem)?.relevance !== undefined;
      if (current || scoredYaml) {
        cacheHits++;
      } else {
        uncached.push(cand);
      }
    }
    const hasExistingMeta = Boolean(existingDoc?.domainVisionStatement && existingDoc.scopeAliases.length > 0);
    const needMeta =
      !cache.scopeMeta.has(scope.id) &&
      !(incremental && hasExistingMeta) &&
      scope.id !== GLOBAL_SCOPE_ID;
    for (let i = 0; i < uncached.length; i += batchSize) {
      const slice = uncached.slice(i, i + batchSize);
      const batchIndex = Math.floor(i / batchSize) + 1;
      const includeScopeMeta = needMeta && i === 0;
      const batchId = `${scope.id}#${batchIndex}`;
      batches.push({
        batchId,
        scope,
        candidates: slice,
        includeScopeMeta,
        prompt: buildBatchPrompt(snapshot.repoName, scope, slice, includeScopeMeta, withDefinition),
      });
    }
  }

  onProgress?.(
    `Planned ${batches.length} LLM batches across ${snapshot.scopes.length} scopes (${cacheHits} cached, ${preservedReviewedCount} human-reviewed preserved)`,
  );

  // Export-only mode (for air-gapped offline batch processing)
  if (exportPromptsPath) {
    fs.mkdirSync(path.dirname(path.resolve(exportPromptsPath)), { recursive: true });
    const lines = batches.map(b => JSON.stringify({
      batchId: b.batchId,
      scope: b.scope.id,
      stems: b.candidates.map(c => c.stem),
      prompt: b.prompt,
    }));
    fs.writeFileSync(exportPromptsPath, lines.join('\n') + (lines.length ? '\n' : ''), 'utf8');
    onProgress?.(`Exported ${batches.length} prompt batches to ${exportPromptsPath}`);
  }

  // Dry-run or export-only without LLM/import: return preview without writing glossaries
  if (dryRun || (exportPromptsPath && !importResponsesPath)) {
    const emptyManifest: GlossaryManifest = {
      version: 1,
      generatedAt: new Date().toISOString(),
      repoName: snapshot.repoName,
      provider: providerConfig.provider,
      model: providerConfig.model,
      totalScopes: snapshot.scopes.length,
      totalTerms: snapshot.scopes.reduce((sum, s) => sum + s.candidates.length, 0),
      verifiedTerms: 0,
      conventionalTerms: 0,
      needsReviewTerms: 0,
      files: [],
    };
    return {
      snapshot,
      documents: [],
      manifest: emptyManifest,
      glossaryDir,
      emittedRepoFiles: [],
      stats: {
        batchesPlanned: batches.length,
        batchesCalled: 0,
        failedBatches: 0,
        cacheHits,
        preservedReviewedCount,
        retriedItems: 0,
        recoveredOnRetry: 0,
        verifiedCount: 0,
        conventionalCount: 0,
        needsReviewCount: 0,
        lowConfidenceCount: 0,
        droppedNoiseCount: 0,
        durationMs: Date.now() - startedAt,
      },
    };
  }

  // Step 2: Acquire LLM responses (either from --import-responses JSONL or live provider)
  let provider: GlossaryLLMProvider | null = null;
  const importedResponses = new Map<string, string>();

  if (importResponsesPath) {
    const lines = fs.readFileSync(importResponsesPath, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const t = line.trim();
      if (!t) continue;
      const obj = JSON.parse(t) as { batchId?: string; response?: string; text?: string };
      if (obj.batchId && (obj.response || obj.text)) {
        importedResponses.set(obj.batchId, (obj.response ?? obj.text)!);
      }
    }
    onProgress?.(`Loaded ${importedResponses.size} imported batch responses from ${importResponsesPath}`);
  } else if (batches.length > 0 && providerConfig.provider !== 'none') {
    provider = createGlossaryLLMProvider({
      ...providerConfig,
      cwd: providerConfig.cwd ?? projectRoot,
      onProgress: providerConfig.onProgress ?? onProgress,
    });
    if (provider) {
      onProgress?.(`Using LLM provider: ${provider.name}${provider.model ? ` (${provider.model})` : ''}`);
    }
  }

  let batchesCalled = 0;
  let failedBatches = 0;
  let firstBatchError: Error | null = null;
  let retriedItems = 0;
  let recoveredOnRetry = 0;

  const processBatch = async (batch: PromptBatch, batchIdx: number): Promise<void> => {
    let rawResponse: string | undefined = importedResponses.get(batch.batchId);
    if (!rawResponse && provider) {
      onProgress?.(
        `[${batchIdx + 1}/${batches.length}] Expanding ${batch.candidates.length} stems for scope "${batch.scope.id}" via ${provider.name}...`,
      );
      try {
        rawResponse = await completeWithTransientRetry(provider, batch.prompt, `batch ${batch.batchId}`, onProgress);
        batchesCalled++;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (err instanceof HarnessPolicyError || PERMANENT_LLM_ERROR_RE.test(msg)) {
          throw err;
        }
        failedBatches++;
        if (!firstBatchError) {
          firstBatchError = err instanceof Error ? err : new Error(msg);
        }
        onProgress?.(
          `  Warning: batch ${batch.batchId} failed (${msg.slice(0, 200)}); continuing remaining batches (re-run to resume from cache).`,
        );
        return;
      }
    }
    if (!rawResponse) return;

    let parsed: ReturnType<typeof parseBatchLLMResponse>;
    try {
      parsed = parseBatchLLMResponse(rawResponse, batch.scope.id);
    } catch (err) {
      failedBatches++;
      if (!firstBatchError) {
        firstBatchError = err instanceof Error ? err : new Error(String(err));
      }
      onProgress?.(`Warning: failed to parse JSON for batch ${batch.batchId}: ${(err as Error).message}`);
      return;
    }

    if (batch.includeScopeMeta && (parsed.scopeSummary || (parsed.scopeAliases && parsed.scopeAliases.length > 0))) {
      const metaRec: ScopeMetaCacheRecord = {
        key: batch.scope.id,
        scope: batch.scope.id,
        domainVisionStatement: parsed.scopeSummary ?? '',
        scopeAliases: parsed.scopeAliases ?? [],
        updatedAt: new Date().toISOString(),
      };
      cache.scopeMeta.set(batch.scope.id, metaRec);
      appendCacheLine(cachePath, { kind: 'scope_meta', ...metaRec });
    }

    const candByStem = new Map<string, StemCandidate>(batch.candidates.map(c => [c.stem, c]));
    const failedForRetry: Array<{
      candidate: StemCandidate;
      previous: RawStemExpansion;
      failureReason: string;
    }> = [];

    for (const item of parsed.items) {
      const cand = candByStem.get(item.stem);
      if (!cand) continue;
      const ver = verifyAbbreviationExpansion(cand.stem, item.english);
      if (!ver.passed && item.confidence !== 'low' && item.relevance !== 1 && retryFailedVerification && provider) {
        failedForRetry.push({ candidate: cand, previous: item, failureReason: ver.reason });
      } else {
        const rec: CachedExpansionRecord = {
          key: cacheKey(batch.scope.id, cand.stem, cand.contextHash),
          rubricVersion: RELEVANCE_RUBRIC_VERSION,
          scope: batch.scope.id,
          stem: cand.stem,
          contextHash: cand.contextHash,
          english: item.english,
          zh: item.zh,
          aliases: item.aliases,
          ...(item.definition ? { definition: item.definition } : {}),
          ...(item.confidence ? { confidence: item.confidence } : {}),
          ...(item.relevance !== undefined ? { relevance: item.relevance } : {}),
          ...(item.evidence ? { evidence: item.evidence } : {}),
          verification: ver,
          updatedAt: new Date().toISOString(),
        };
        cache.expansions.set(rec.key, rec);
        appendCacheLine(cachePath, rec);
      }
    }

    // One-shot targeted retry for any items failing deterministic supersequence verification
    if (failedForRetry.length > 0 && provider) {
      retriedItems += failedForRetry.length;
      onProgress?.(
        `  Retrying ${failedForRetry.length} supersequence-failed stem(s) in "${batch.scope.id}": ${failedForRetry.map(f => f.candidate.stem).join(', ')}`,
      );
      const retryPrompt = buildRetryPrompt(snapshot.repoName, batch.scope, failedForRetry, withDefinition);
      let retryItems = new Map<string, RawStemExpansion>();
      try {
        const retryText = await completeWithTransientRetry(provider, retryPrompt, `retry ${batch.batchId}`, onProgress);
        batchesCalled++;
        const retryParsed = parseBatchLLMResponse(retryText, batch.scope.id);
        retryItems = new Map(retryParsed.items.map(i => [i.stem, i]));
      } catch (err) {
        if (err instanceof HarnessPolicyError) throw err;
        onProgress?.(`  Retry call failed for "${batch.scope.id}": ${(err as Error).message}`);
      }

      for (const failed of failedForRetry) {
        const corrected = retryItems.get(failed.candidate.stem);
        const finalExp = corrected ?? failed.previous;
        // Supersequence retry only fixes English spelling — preserve the first-pass `relevance`
        // scored under the full 1-5 rubric so a retry can never downgrade a core stem to noise.
        const preservedRelevance = failed.previous.relevance ?? corrected?.relevance;
        const finalVer = verifyAbbreviationExpansion(failed.candidate.stem, finalExp.english);
        if (corrected && finalVer.passed) recoveredOnRetry++;
        const rec: CachedExpansionRecord = {
          key: cacheKey(batch.scope.id, failed.candidate.stem, failed.candidate.contextHash),
          rubricVersion: RELEVANCE_RUBRIC_VERSION,
          scope: batch.scope.id,
          stem: failed.candidate.stem,
          contextHash: failed.candidate.contextHash,
          english: finalExp.english,
          zh: finalExp.zh,
          aliases: finalExp.aliases,
          ...(finalExp.definition ? { definition: finalExp.definition } : {}),
          ...(finalExp.confidence ? { confidence: finalExp.confidence } : {}),
          ...(preservedRelevance !== undefined ? { relevance: preservedRelevance } : {}),
          ...(finalExp.evidence ? { evidence: finalExp.evidence } : {}),
          verification: finalVer,
          updatedAt: new Date().toISOString(),
        };
        cache.expansions.set(rec.key, rec);
        appendCacheLine(cachePath, rec);
      }
    }
  };

  if (batches.length > 0 && (provider || importedResponses.size > 0)) {
    const tasks = batches.map((b, idx) => () => processBatch(b, idx));
    await runWithConcurrency(tasks, provider ? concurrency : 1);
    // If EVERY single planned live batch failed (e.g. broken CLI/network), surface the root error immediately
    if (provider && failedBatches === batches.length && firstBatchError) {
      throw firstBatchError;
    }
  }

  // Step 3: Re-read existing YAML right before writing so any human edits / `reviewed` /
  // `locked` entries saved while LLM batches were running are merged cleanly and never lost.
  fs.mkdirSync(glossaryDir, { recursive: true });
  const latestDocsByScope = loadExistingGlossaryDocs(glossaryDir, { strict: true });
  for (const [scopeId, latestDoc] of latestDocsByScope) {
    existingDocsByScope.set(scopeId, latestDoc);
  }
  collectExistingTerms(latestDocsByScope);

  const documents: ScopedGlossaryDocument[] = [];
  const emittedRepoFiles: string[] = [];

  let verifiedCount = 0;
  let conventionalCount = 0;
  let needsReviewCount = 0;
  let lowConfidenceCount = 0;
  let droppedNoiseCount = 0;
  let reviewedTotalCount = 0;
  const manifestFiles: GlossaryManifest['files'] = [];
  const emittedScopeIds = new Set<string>();

  for (const scope of snapshot.scopes) {
    emittedScopeIds.add(scope.id);
    const terms: GlossaryTermEntry[] = [];
    const seenStems = new Set<string>();
    const protMap = protectedTermsByScope.get(scope.id);
    const incMap = incrementalTermsByScope.get(scope.id);
    const existingDoc = existingDocsByScope.get(scope.id);
    let scopeVerified = 0;
    let scopeNeedsReview = 0;
    let scopeReviewed = 0;

    const tallyTerm = (entry: GlossaryTermEntry) => {
      if (entry.verification === 'verified') { verifiedCount++; scopeVerified++; }
      else if (entry.verification === 'conventional') { conventionalCount++; scopeVerified++; }
      else { needsReviewCount++; scopeNeedsReview++; }
      if (entry.confidence === 'low' && !entry.reviewed && !entry.locked) { lowConfidenceCount++; }
      if (entry.reviewed || entry.locked) { reviewedTotalCount++; scopeReviewed++; }
      terms.push(entry);
      seenStems.add(entry.stem);
    };

    for (const cand of scope.candidates) {
      const protectedTerm = protMap?.get(cand.stem);
      if (protectedTerm) {
        tallyTerm({
          ...protectedTerm,
          frequency: cand.symbolFreq,
          ...(includeSampleSymbols
            ? {
                sampleSymbols:
                  protectedTerm.sampleSymbols && protectedTerm.sampleSymbols.length > 0
                    ? protectedTerm.sampleSymbols
                    : cand.samples.map(s => s.name).slice(0, 5),
              }
            : {}),
        });
        continue;
      }

      const key = cacheKey(scope.id, cand.stem, cand.contextHash);
      const cached = cache.expansions.get(key);
      const incTerm = incremental && !refreshCache ? incMap?.get(cand.stem) : undefined;
      let entry: GlossaryTermEntry;
      // A pre-rubric cache entry must not overwrite an already scored YAML term.
      if (incTerm && (!cached || (incTerm.relevance !== undefined && cached.relevance === undefined))) {
        entry = {
          ...incTerm,
          frequency: cand.symbolFreq,
          ...(includeSampleSymbols
            ? {
                sampleSymbols:
                  incTerm.sampleSymbols && incTerm.sampleSymbols.length > 0
                    ? incTerm.sampleSymbols
                    : cand.samples.map(s => s.name).slice(0, 5),
              }
            : {}),
        };
      } else if (cached) {
        if (cached.relevance === 1) {
          // Drop unreviewed noise stems (`relevance: 1`) from emitted YAML; keep in `.cache/expansions.jsonl`
          // so future runs hit cache and do not re-query the LLM.
          droppedNoiseCount++;
          continue;
        }
        entry = toGlossaryTermEntry(
          cand,
          {
            stem: cached.stem,
            scope: cached.scope,
            english: cached.english,
            zh: cached.zh,
            aliases: cached.aliases,
            definition: cached.definition,
            confidence: cached.confidence,
            relevance: cached.relevance,
            evidence: cached.evidence,
          },
          cached.verification,
          { withDefinition, includeSampleSymbols },
        );
      } else {
        entry = buildFallbackTermEntry(cand, { withDefinition, includeSampleSymbols });
      }

      tallyTerm(entry);
    }

    // Preserve any human-authored / manually-added reviewed or locked terms in this scope
    // even if their stem fell outside the top-N extracted candidates!
    if (protMap) {
      for (const [stem, protTerm] of protMap) {
        if (seenStems.has(stem)) continue;
        tallyTerm(protTerm);
      }
    }

    const meta = cache.scopeMeta.get(scope.id);
    const scopeAliases = dedupeAliases([
      ...inferDefaultScopeAliases(scope),
      ...(existingDoc?.scopeAliases ?? []),
      ...(meta?.scopeAliases ?? []),
    ]);

    const domainVisionStatement = meta?.domainVisionStatement
      || existingDoc?.domainVisionStatement
      || (scope.id === GLOBAL_SCOPE_ID
        ? `Repository-wide shared domain and engineering terminology for ${snapshot.repoName}.`
        : `Domain terminology scoped to ${scope.id} in ${snapshot.repoName}.`);

    // If all candidates in this scope were dropped as noise (and no reviewed terms exist), skip emitting an empty file
    if (terms.length === 0 && !existingDoc && scope.candidates.length > 0) {
      continue;
    }

    const fileName = scopeToGlossaryFilename(scope.id);
    const outPath = path.join(glossaryDir, fileName);

    const doc: ScopedGlossaryDocument = {
      scope: scope.id,
      name: scope.name,
      domainVisionStatement,
      paths: scope.paths,
      filePath: outPath,
      scopeAliases,
      terms,
      ...(existingDoc?.extraFields ? { extraFields: existingDoc.extraFields } : {}),
    };

    const localYamlText = serializeGlossaryYaml(doc, {
      compact: true,
      includeSampleSymbols,
    });
    writeFileAtomic(outPath, localYamlText);
    documents.push(doc);

    manifestFiles.push({
      scope: scope.id,
      file: fileName,
      paths: scope.paths,
      termCount: terms.length,
      hasChineseTerms: hasChineseTerms(terms),
      verifiedCount: scopeVerified,
      needsReviewCount: scopeNeedsReview,
      reviewedCount: scopeReviewed,
    });

    // Optional `--emit-in-repo`: write Contextive-discoverable *.glossary.yml into subsystem dirs
    if (emitInRepo) {
      let repoOutPath: string;
      if (scope.id === GLOBAL_SCOPE_ID) {
        repoOutPath = path.join(projectRoot, '.contextive', 'definitions.glossary.yml');
      } else {
        const leaf = scope.id.split('/').filter(Boolean).pop() ?? 'module';
        repoOutPath = path.join(projectRoot, scope.id, `${leaf}.glossary.yml`);
      }
      const contextiveYamlText = serializeGlossaryYaml(doc, {
        compact: false,
        contextiveCompat: true,
        includeSampleSymbols,
      });
      writeFileAtomic(repoOutPath, contextiveYamlText);
      emittedRepoFiles.push(repoOutPath);
    }
  }

  // When running with `--incremental` or `--scopes`, keep untouched existing scope files
  // accounted for in `manifest.json` so overall statistics stay consistent.
  if (incremental || (options.scopes && options.scopes.length > 0)) {
    for (const [scopeId, existingDoc] of existingDocsByScope) {
      if (emittedScopeIds.has(scopeId)) continue;
      let scVer = 0;
      let scRev = 0;
      let scNeeds = 0;
      for (const term of existingDoc.terms) {
        if (term.verification === 'verified') { verifiedCount++; scVer++; }
        else if (term.verification === 'conventional') { conventionalCount++; scVer++; }
        else { needsReviewCount++; scNeeds++; }
        if (term.reviewed || term.locked) { reviewedTotalCount++; scRev++; }
      }
      manifestFiles.push({
        scope: existingDoc.scope,
        file: existingDoc.filePath ? path.basename(existingDoc.filePath) : scopeToGlossaryFilename(existingDoc.scope),
        paths: existingDoc.paths,
        termCount: existingDoc.terms.length,
        hasChineseTerms: hasChineseTerms(existingDoc.terms),
        verifiedCount: scVer,
        needsReviewCount: scNeeds,
        reviewedCount: scRev,
      });
    }
  }

  const manifest: GlossaryManifest = {
    version: 1,
    generatedAt: new Date().toISOString(),
    repoName: snapshot.repoName,
    provider: provider?.name ?? providerConfig.provider,
    model: provider?.model ?? providerConfig.model,
    totalScopes: manifestFiles.length,
    totalTerms: manifestFiles.reduce((sum, f) => sum + f.termCount, 0),
    verifiedTerms: verifiedCount,
    conventionalTerms: conventionalCount,
    needsReviewTerms: needsReviewCount,
    reviewedTerms: reviewedTotalCount,
    files: manifestFiles,
  };

  writeFileAtomic(
    path.join(glossaryDir, GLOSSARY_MANIFEST_FILE),
    JSON.stringify(manifest, null, 2) + '\n',
  );

  return {
    snapshot,
    documents,
    manifest,
    glossaryDir,
    emittedRepoFiles,
    stats: {
      batchesPlanned: batches.length,
      batchesCalled,
      failedBatches,
      cacheHits,
      preservedReviewedCount,
      retriedItems,
      recoveredOnRetry,
      verifiedCount,
      conventionalCount,
      needsReviewCount,
      lowConfidenceCount,
      droppedNoiseCount,
      durationMs: Date.now() - startedAt,
    },
  };
}
