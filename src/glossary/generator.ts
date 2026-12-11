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
import { extractGlossaryCandidates, GLOBAL_SCOPE_ID } from './extractor';
import {
  createGlossaryLLMProvider,
  extractJsonFromLLMText,
  type GlossaryLLMProvider,
} from './llm-provider';
import type {
  ExtractionSnapshot,
  GlossaryGenerationOptions,
  GlossaryManifest,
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
  scopeToGlossaryFilename,
  serializeGlossaryYaml,
} from './yaml-format';

export const GLOSSARIES_SUBDIR = 'glossaries';
export const GLOSSARY_MANIFEST_FILE = 'manifest.json';
const CACHE_FILENAME = 'expansions.jsonl';

interface CachedExpansionRecord {
  key: string;
  scope: string;
  stem: string;
  contextHash: string;
  english: string;
  zh: string;
  aliases: string[];
  definition: string;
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
    cacheHits: number;
    retriedItems: number;
    recoveredOnRetry: number;
    verifiedCount: number;
    conventionalCount: number;
    needsReviewCount: number;
    durationMs: number;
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
        } else if (parsed.key && parsed.stem && parsed.scope && parsed.english) {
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
 * Format compact co-occurrence context for one stem candidate inside the LLM prompt.
 */
function formatCandidateForPrompt(cand: StemCandidate): string {
  const forms = cand.exampleForms.join('/');
  const lines: string[] = [
    `- STEM: "${cand.stem}" (forms: ${forms}, category: ${cand.category}, symbols: ${cand.symbolFreq}, files: ${cand.fileFreq})`,
  ];
  for (const s of cand.samples.slice(0, 5)) {
    const parts: string[] = [`${s.kind} ${s.name} [${s.filePath}:${s.startLine}]`];
    if (s.signature && s.signature.length <= 120) parts.push(`sig: ${s.signature}`);
    if (s.parentName) parts.push(`in ${s.parentName}`);
    if (s.siblings && s.siblings.length > 0) parts.push(`siblings: ${s.siblings.slice(0, 4).join(', ')}`);
    if (s.docstring) parts.push(`doc: "${s.docstring.slice(0, 90)}"`);
    else if (s.nearbyComments && s.nearbyComments.length > 0) {
      parts.push(`comment: "${s.nearbyComments[0]!.slice(0, 90)}"`);
    }
    if (s.neighbors && s.neighbors.length > 0) {
      parts.push(`related: ${s.neighbors.slice(0, 3).join(', ')}`);
    }
    lines.push(`    * ${parts.join(' | ')}`);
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
): string {
  const scopeLabel = scope.id === GLOBAL_SCOPE_ID
    ? `_global (repository-wide shared & engineering terms across ${repoName})`
    : `${scope.id} (subsystem directory inside ${repoName}; sample files: ${scope.sampleFiles.slice(0, 8).join(', ')})`;

  const stemList = candidates.map(c => `"${c.stem}"`).join(', ');
  const contextBlocks = candidates.map(formatCandidateForPrompt).join('\n');

  const schemaDesc = includeScopeMeta
    ? `{
  "scopeSummary": "1-sentence English + Chinese summary of what this subsystem owns",
  "scopeAliases": ["lowercase/English/Chinese module names & domain keywords users might type to refer to this subsystem, 4-8 items"],
  "items": [
    {
      "stem": "exact lowercase stem from list",
      "english": "concise verified English full name (NOT a sentence, do NOT append (STEM) in parentheses)",
      "zh": "standard concise Chinese technical term",
      "aliases": ["2-6 high-precision Chinese synonyms/colloquialisms and common English short forms users search with"],
      "definition": "1 concise sentence (Chinese + English key term) explaining its role in this subsystem"
    }
  ]
}`
    : `{
  "items": [
    {
      "stem": "exact lowercase stem from list",
      "english": "concise verified English full name (NOT a sentence, do NOT append (STEM) in parentheses)",
      "zh": "standard concise Chinese technical term",
      "aliases": ["2-6 high-precision Chinese synonyms/colloquialisms and common English short forms users search with"],
      "definition": "1 concise sentence (Chinese + English key term) explaining its role in this subsystem"
    }
  ]
}`;

  return [
    'IMPORTANT: Do NOT call any tools, do NOT inspect files, do NOT run commands. Answer directly in a single response using ONLY the provided code context.',
    '',
    `Task: Expand the marked C/C++ source code identifier stems for repository "${repoName}" in scope: ${scopeLabel}.`,
    '',
    'Strict Rules:',
    '1. Every marked stem MUST have an entry in `items` with the exact lowercase `stem` string.',
    '2. `english` MUST be the exact canonical English expansion whose letters match the abbreviation in order (supersequence / initialism / prefix rule). Do NOT put the stem in parentheses inside `english`.',
    '3. Respect subsystem scope isolation: if a stem is polysemous (e.g. `sm` = State Machine vs Session Management, `up` = User Plane vs Update, `far` = Forwarding Action Rule), choose the exact meaning evidenced by THIS scope\'s symbol samples!',
    '4. `zh` and `aliases` should reflect authentic Chinese engineering/business terminology that developers use when asking questions about this codebase (e.g. "转发动作规则", "数据包检测规则", "PDU会话", "隧道端点标识", "鉴权向量", "寻呼", "切换").',
    '5. Output ONLY valid JSON matching the exact schema below. No markdown explanation outside JSON.',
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
): string {
  const blocks = failedItems.map(({ candidate, previous, failureReason }) => {
    return [
      `STEM: "${candidate.stem}" (forms: ${candidate.exampleForms.join('/')})`,
      `  Previous english: "${previous.english}"`,
      `  Verifier error: ${failureReason}`,
      formatCandidateForPrompt(candidate),
    ].join('\n');
  }).join('\n\n');

  return [
    'IMPORTANT: Do NOT call any tools, do NOT inspect files. Answer directly with ONLY valid JSON.',
    '',
    `Task: Fix the following abbreviation expansions for repository "${repoName}", scope "${scope.id}" that failed the deterministic supersequence verifier.`,
    'The English full expansion MUST structurally contain the abbreviation letters in order (as initialism, word-prefix acronym, or anchored subsequence) and match the provided symbol context. Do NOT echo `(STEM)` in parentheses.',
    '',
    blocks,
    '',
    'Return ONLY JSON: { "items": [{ "stem": "...", "english": "...", "zh": "...", "aliases": ["..."], "definition": "..." }] }',
  ].join('\n');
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
    const aliases = Array.isArray(e.aliases)
      ? e.aliases.filter((a): a is string => typeof a === 'string' && a.trim().length > 0).map(a => a.trim())
      : [];
    if (!stem || !english) continue;
    items.push({ stem, scope: scopeId, english, zh, aliases, definition });
  }

  return { scopeSummary, scopeAliases, items };
}

const TRANSIENT_LLM_ERROR_RE =
  /\b(?:eof|econnreset|etimedout|eai_again|enotfound|epipe|socket hang up|timed out|timeout|rate limit|429|500|502|503|504|temporarily unavailable|connection reset)\b/i;

const PERMANENT_LLM_ERROR_RE =
  /\b(?:401|402|403|billing_error|insufficient balance|invalid api key|unauthorized|not found)\b/i;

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

  const workers = Array.from({ length: Math.min(limit, tasks.length) }, async () => {
    while (true) {
      const idx = nextIndex++;
      if (idx >= tasks.length) break;
      results[idx] = await tasks[idx]!();
    }
  });

  await Promise.all(workers);
  return results;
}

/**
 * Build a fallback entry when running with `--provider none` (deterministic/static mode)
 * or if an LLM omits a stem from a batch response.
 */
function buildFallbackTermEntry(cand: StemCandidate): GlossaryTermEntry {
  const display = cand.exampleForms[0] ?? cand.stem.toUpperCase();
  const sampleNames = cand.samples.map(s => s.name).slice(0, 5);
  return {
    stem: cand.stem,
    name: display,
    english: display,
    zh: '',
    definition: `Unexpanded repository stem (${cand.symbolFreq} symbols in ${cand.fileFreq} files).`,
    aliases: dedupeAliases([cand.stem, ...cand.exampleForms]),
    category: cand.category,
    verification: 'unverified',
    verificationReason: 'Not yet expanded by an LLM.',
    frequency: cand.symbolFreq,
    sampleSymbols: sampleNames,
  };
}

function toGlossaryTermEntry(
  cand: StemCandidate,
  exp: RawStemExpansion,
  verification: VerificationResult,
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
  const definition = exp.definition || (exp.zh ? `${exp.zh} (${exp.english})` : exp.english);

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
    frequency: cand.symbolFreq,
    sampleSymbols: cand.samples.map(s => s.name).slice(0, 5),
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
    batchSize = 20,
    concurrency = 2,
    retryFailedVerification = true,
    emitInRepo = false,
    refreshCache = false,
    dryRun = false,
    exportPromptsPath,
    importResponsesPath,
    onProgress,
  } = options;

  const glossaryDir = path.join(dataDir, GLOSSARIES_SUBDIR);
  const cachePath = path.join(glossaryDir, '.cache', CACHE_FILENAME);

  // Step 1: Extract candidates & CodeGraph co-occurrence context
  const snapshot = extractGlossaryCandidates(db, {
    projectRoot,
    scopes: options.scopes,
    excludePatterns: options.excludePatterns,
    includeGenerated: options.includeGenerated,
    scopeDepth: options.scopeDepth,
    maxStemsPerScope: options.maxStemsPerScope,
    maxGlobalStems: options.maxGlobalStems,
    minFreq: options.minFreq,
    minFileFreq: options.minFileFreq,
    samplesPerStem: options.samplesPerStem,
    onProgress,
  });

  // Load cache unless --refresh
  const cache = refreshCache
    ? { expansions: new Map<string, CachedExpansionRecord>(), scopeMeta: new Map<string, ScopeMetaCacheRecord>() }
    : loadExpansionCache(cachePath);

  // Build batches for uncached candidates
  const batches: PromptBatch[] = [];
  let cacheHits = 0;

  for (const scope of snapshot.scopes) {
    const uncached: StemCandidate[] = [];
    for (const cand of scope.candidates) {
      const key = cacheKey(scope.id, cand.stem, cand.contextHash);
      if (cache.expansions.has(key)) {
        cacheHits++;
      } else {
        uncached.push(cand);
      }
    }
    const needMeta = !cache.scopeMeta.has(scope.id) && scope.id !== GLOBAL_SCOPE_ID;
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
        prompt: buildBatchPrompt(snapshot.repoName, scope, slice, includeScopeMeta),
      });
    }
  }

  onProgress?.(
    `Planned ${batches.length} LLM batches across ${snapshot.scopes.length} scopes (${cacheHits} stems served from cache)`,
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
        cacheHits,
        retriedItems: 0,
        recoveredOnRetry: 0,
        verifiedCount: 0,
        conventionalCount: 0,
        needsReviewCount: 0,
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
    });
    if (provider) {
      onProgress?.(`Using LLM provider: ${provider.name}${provider.model ? ` (${provider.model})` : ''}`);
    }
  }

  let batchesCalled = 0;
  let retriedItems = 0;
  let recoveredOnRetry = 0;

  const processBatch = async (batch: PromptBatch, batchIdx: number): Promise<void> => {
    let rawResponse: string | undefined = importedResponses.get(batch.batchId);
    if (!rawResponse && provider) {
      onProgress?.(
        `[${batchIdx + 1}/${batches.length}] Expanding ${batch.candidates.length} stems for scope "${batch.scope.id}" via ${provider.name}...`,
      );
      rawResponse = await completeWithTransientRetry(provider, batch.prompt, `batch ${batch.batchId}`, onProgress);
      batchesCalled++;
    }
    if (!rawResponse) return;

    let parsed: ReturnType<typeof parseBatchLLMResponse>;
    try {
      parsed = parseBatchLLMResponse(rawResponse, batch.scope.id);
    } catch (err) {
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
      if (!ver.passed && retryFailedVerification && provider) {
        failedForRetry.push({ candidate: cand, previous: item, failureReason: ver.reason });
      } else {
        const rec: CachedExpansionRecord = {
          key: cacheKey(batch.scope.id, cand.stem, cand.contextHash),
          scope: batch.scope.id,
          stem: cand.stem,
          contextHash: cand.contextHash,
          english: item.english,
          zh: item.zh,
          aliases: item.aliases,
          definition: item.definition,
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
      const retryPrompt = buildRetryPrompt(snapshot.repoName, batch.scope, failedForRetry);
      let retryItems = new Map<string, RawStemExpansion>();
      try {
        const retryText = await completeWithTransientRetry(provider, retryPrompt, `retry ${batch.batchId}`, onProgress);
        batchesCalled++;
        const retryParsed = parseBatchLLMResponse(retryText, batch.scope.id);
        retryItems = new Map(retryParsed.items.map(i => [i.stem, i]));
      } catch (err) {
        onProgress?.(`  Retry call failed for "${batch.scope.id}": ${(err as Error).message}`);
      }

      for (const failed of failedForRetry) {
        const corrected = retryItems.get(failed.candidate.stem);
        const finalExp = corrected ?? failed.previous;
        const finalVer = verifyAbbreviationExpansion(failed.candidate.stem, finalExp.english);
        if (corrected && finalVer.passed) recoveredOnRetry++;
        const rec: CachedExpansionRecord = {
          key: cacheKey(batch.scope.id, failed.candidate.stem, failed.candidate.contextHash),
          scope: batch.scope.id,
          stem: failed.candidate.stem,
          contextHash: failed.candidate.contextHash,
          english: finalExp.english,
          zh: finalExp.zh,
          aliases: finalExp.aliases,
          definition: finalExp.definition,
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
  }

  // Step 3: Assemble ScopedGlossaryDocument objects and emit YAML files
  fs.mkdirSync(glossaryDir, { recursive: true });
  const documents: ScopedGlossaryDocument[] = [];
  const emittedRepoFiles: string[] = [];

  let verifiedCount = 0;
  let conventionalCount = 0;
  let needsReviewCount = 0;
  const manifestFiles: GlossaryManifest['files'] = [];

  for (const scope of snapshot.scopes) {
    const terms: GlossaryTermEntry[] = [];
    let scopeVerified = 0;
    let scopeNeedsReview = 0;

    for (const cand of scope.candidates) {
      const key = cacheKey(scope.id, cand.stem, cand.contextHash);
      const cached = cache.expansions.get(key);
      let entry: GlossaryTermEntry;
      if (cached) {
        entry = toGlossaryTermEntry(
          cand,
          {
            stem: cached.stem,
            scope: cached.scope,
            english: cached.english,
            zh: cached.zh,
            aliases: cached.aliases,
            definition: cached.definition,
          },
          cached.verification,
        );
      } else {
        entry = buildFallbackTermEntry(cand);
      }

      if (entry.verification === 'verified') { verifiedCount++; scopeVerified++; }
      else if (entry.verification === 'conventional') { conventionalCount++; scopeVerified++; }
      else { needsReviewCount++; scopeNeedsReview++; }

      terms.push(entry);
    }

    const meta = cache.scopeMeta.get(scope.id);
    const scopeAliases = dedupeAliases([
      ...inferDefaultScopeAliases(scope),
      ...(meta?.scopeAliases ?? []),
    ]);

    const domainVisionStatement = meta?.domainVisionStatement
      || (scope.id === GLOBAL_SCOPE_ID
        ? `Repository-wide shared domain and engineering terminology for ${snapshot.repoName}.`
        : `Domain terminology scoped to ${scope.id} in ${snapshot.repoName}.`);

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
    };

    const yamlText = serializeGlossaryYaml(doc);
    fs.writeFileSync(outPath, yamlText, 'utf8');
    documents.push(doc);

    manifestFiles.push({
      scope: scope.id,
      file: fileName,
      paths: scope.paths,
      termCount: terms.length,
      verifiedCount: scopeVerified,
      needsReviewCount: scopeNeedsReview,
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
      fs.mkdirSync(path.dirname(repoOutPath), { recursive: true });
      fs.writeFileSync(repoOutPath, yamlText, 'utf8');
      emittedRepoFiles.push(repoOutPath);
    }
  }

  const manifest: GlossaryManifest = {
    version: 1,
    generatedAt: new Date().toISOString(),
    repoName: snapshot.repoName,
    provider: provider?.name ?? providerConfig.provider,
    model: provider?.model ?? providerConfig.model,
    totalScopes: documents.length,
    totalTerms: documents.reduce((sum, d) => sum + d.terms.length, 0),
    verifiedTerms: verifiedCount,
    conventionalTerms: conventionalCount,
    needsReviewTerms: needsReviewCount,
    files: manifestFiles,
  };

  fs.writeFileSync(
    path.join(glossaryDir, GLOSSARY_MANIFEST_FILE),
    JSON.stringify(manifest, null, 2) + '\n',
    'utf8',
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
      cacheHits,
      retriedItems,
      recoveredOnRetry,
      verifiedCount,
      conventionalCount,
      needsReviewCount,
      durationMs: Date.now() - startedAt,
    },
  };
}
