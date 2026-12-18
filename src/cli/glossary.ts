/**
 * CLI handlers for `codegraph glossary` subcommands:
 *   - `codegraph glossary generate [path]`
 *   - `codegraph glossary check [path]`
 *   - `codegraph glossary lookup <query...> [--path <path>]`
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { SqliteDatabase } from '../db/sqlite-adapter';
import {
  DEFAULT_MAX_TOTAL_STEMS,
  detectAvailableProviders,
  expandQueryWithGlossary,
  formatGlossaryBanner,
  generateRepoGlossary,
  GLOSSARIES_SUBDIR,
  loadRepoGlossary,
  verifyAbbreviationExpansion,
  type GlossaryLLMProviderName,
  type VerificationStatus,
} from '../glossary';

export interface GlossaryGenerateCliOptions {
  provider?: string;
  model?: string;
  apiBase?: string;
  apiKey?: string;
  llmCmd?: string;
  llmBin?: string;
  effort?: string;
  timeout?: string;
  scopes?: string;
  exclude?: string;
  includeGenerated?: boolean;
  scopeDepth?: string;
  maxTotalStems?: string;
  maxStemsPerScope?: string;
  maxGlobalStems?: string;
  minFreq?: string;
  minFileFreq?: string;
  samples?: string;
  batchSize?: string;
  concurrency?: string;
  noRetry?: boolean;
  withDefinition?: boolean;
  includeSampleSymbols?: boolean;
  emitInRepo?: boolean;
  refresh?: boolean;
  incremental?: boolean;
  forceOverwriteReviewed?: boolean;
  dryRun?: boolean;
  exportPrompts?: string;
  importResponses?: string;
  json?: boolean;
  onSnapshotExtracted?: () => Promise<void> | void;
}

const VALID_PROVIDERS = new Set<GlossaryLLMProviderName>([
  'auto', 'agy', 'codeagent', 'claude', 'codex', 'openai', 'ollama', 'cmd', 'none',
]);

function parsePositiveInt(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`--${name} must be a positive integer (got "${raw}")`);
  }
  return n;
}

function parseNonNegativeInt(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`--${name} must be a non-negative integer (got "${raw}")`);
  }
  return n;
}

export async function runGlossaryGenerate(
  db: SqliteDatabase,
  projectRoot: string,
  dataDir: string,
  opts: GlossaryGenerateCliOptions,
): Promise<number> {
  const providerRaw = (opts.provider || 'auto').toLowerCase() as GlossaryLLMProviderName;
  if (!VALID_PROVIDERS.has(providerRaw)) {
    throw new Error(`Invalid --provider "${opts.provider}". Valid values: ${[...VALID_PROVIDERS].join(', ')}`);
  }

  const effortRaw = (opts.effort || 'low').toLowerCase();
  if (!['none', 'low', 'medium', 'high'].includes(effortRaw)) {
    throw new Error(`Invalid --effort "${opts.effort}". Valid values: none, low, medium, high`);
  }

  const scopes = opts.scopes
    ? opts.scopes.split(',').map(s => s.trim()).filter(Boolean)
    : undefined;
  const excludePatterns = opts.exclude
    ? opts.exclude.split(',').map(s => s.trim()).filter(Boolean)
    : undefined;

  const log = opts.json ? undefined : (msg: string) => process.stderr.write(`[glossary] ${msg}\n`);

  const result = await generateRepoGlossary(db, {
    projectRoot,
    dataDir,
    providerConfig: {
      provider: providerRaw,
      model: opts.model,
      apiBase: opts.apiBase,
      apiKey: opts.apiKey,
      llmCmd: opts.llmCmd,
      llmBin: opts.llmBin,
      effort: effortRaw as 'none' | 'low' | 'medium' | 'high',
      timeoutMs: opts.timeout ? parsePositiveInt(opts.timeout, 180, 'timeout') * 1000 : 180_000,
      cwd: projectRoot,
    },
    scopes,
    excludePatterns,
    includeGenerated: Boolean(opts.includeGenerated),
    scopeDepth: opts.scopeDepth !== undefined ? parsePositiveInt(opts.scopeDepth, 2, 'scope-depth') : undefined,
    maxTotalStems: parseNonNegativeInt(opts.maxTotalStems, DEFAULT_MAX_TOTAL_STEMS, 'max-total-stems'),
    maxStemsPerScope: parsePositiveInt(opts.maxStemsPerScope, 80, 'max-stems-per-scope'),
    maxGlobalStems: parsePositiveInt(opts.maxGlobalStems, 120, 'max-global-stems'),
    minFreq: parsePositiveInt(opts.minFreq, 3, 'min-freq'),
    minFileFreq: parsePositiveInt(opts.minFileFreq, 1, 'min-file-freq'),
    samplesPerStem: parsePositiveInt(opts.samples, 6, 'samples'),
    batchSize: parsePositiveInt(opts.batchSize, 12, 'batch-size'),
    concurrency: parsePositiveInt(opts.concurrency, 2, 'concurrency'),
    retryFailedVerification: !opts.noRetry,
    withDefinition: Boolean(opts.withDefinition),
    includeSampleSymbols: Boolean(opts.includeSampleSymbols),
    emitInRepo: Boolean(opts.emitInRepo),
    refreshCache: Boolean(opts.refresh),
    incremental: Boolean(opts.incremental),
    forceOverwriteReviewed: Boolean(opts.forceOverwriteReviewed),
    dryRun: Boolean(opts.dryRun),
    exportPromptsPath: opts.exportPrompts,
    importResponsesPath: opts.importResponses,
    onProgress: log,
    onSnapshotExtracted: opts.onSnapshotExtracted,
  });

  if (opts.json) {
    console.log(JSON.stringify({
      projectRoot,
      glossaryDir: result.glossaryDir,
      dryRun: Boolean(opts.dryRun),
      availableProviders: detectAvailableProviders(),
      snapshot: {
        repoName: result.snapshot.repoName,
        totalFiles: result.snapshot.totalFiles,
        nonGeneratedFiles: result.snapshot.nonGeneratedFiles,
        totalSymbols: result.snapshot.totalSymbols,
        totalUniqueStems: result.snapshot.totalUniqueStems,
        roninSplitCount: result.snapshot.roninSplitCount,
        scopes: result.snapshot.scopes.map(s => ({
          id: s.id,
          fileCount: s.fileCount,
          symbolCount: s.symbolCount,
          candidateCount: s.candidates.length,
          ...(s.designDocPath ? { designDocPath: s.designDocPath } : {}),
          topStems: s.candidates.slice(0, 12).map(c => c.stem),
        })),
      },
      manifest: result.manifest,
      emittedRepoFiles: result.emittedRepoFiles,
      stats: result.stats,
    }, null, 2));
    return 0;
  }

  console.log(`\nRepository Glossary (${result.snapshot.repoName})`);
  console.log(`  Indexed files:      ${result.snapshot.totalFiles} (${result.snapshot.nonGeneratedFiles} active hand-written)`);
  console.log(`  Active symbols:     ${result.snapshot.totalSymbols}`);
  console.log(`  Unique stems:       ${result.snapshot.totalUniqueStems} (Ronin compound splits: ${result.snapshot.roninSplitCount})`);
  console.log(`  Scopes extracted:   ${result.snapshot.scopes.length}`);
  console.log(`  Selected stems:     ${result.manifest.totalTerms}`);
  console.log(`  LLM batches:        ${result.stats.batchesCalled}/${result.stats.batchesPlanned} called (${result.stats.cacheHits} cached${result.stats.failedBatches > 0 ? `, ${result.stats.failedBatches} failed` : ''})`);

  if (opts.dryRun) {
    console.log('\nDry-run scope breakdown (top stems per scope):');
    for (const s of result.snapshot.scopes) {
      const top = s.candidates.slice(0, 10).map(c => `${c.stem}(${c.symbolFreq})`).join(', ');
      const docTag = s.designDocPath ? ' [DESIGN.md]' : '';
      console.log(`  - ${s.id.padEnd(22)} files=${String(s.fileCount).padStart(4)}  stems=${String(s.candidates.length).padStart(3)}${docTag}  top: ${top}`);
    }
    return 0;
  }

  console.log(`  Total terms:        ${result.manifest.totalTerms}`);
  console.log(`  Verified:           ${result.stats.verifiedCount} verified + ${result.stats.conventionalCount} conventional`);
  if (result.stats.preservedReviewedCount > 0) {
    console.log(`  Reviewed locked:    ${result.stats.preservedReviewedCount} human-reviewed term(s) preserved`);
  }
  console.log(`  Needs review:       ${result.stats.needsReviewCount}${result.stats.lowConfidenceCount > 0 ? ` (${result.stats.lowConfidenceCount} low-confidence)` : ''}`);
  if (result.stats.droppedNoiseCount > 0) {
    console.log(`  Noise dropped:      ${result.stats.droppedNoiseCount} stem(s) with relevance=1 omitted from YAML (cached)`);
  }
  if (result.stats.failedBatches > 0) {
    console.log(`  Warning:            ${result.stats.failedBatches} batch(es) timed out or failed; partial results saved — re-run to resume from cache.`);
  }
  if (result.stats.retriedItems > 0) {
    console.log(`  Self-corrected:     ${result.stats.recoveredOnRetry}/${result.stats.retriedItems} recovered on supersequence retry`);
  }
  console.log(`  Duration:           ${(result.stats.durationMs / 1000).toFixed(1)}s`);
  console.log(`  Output directory:   ${result.glossaryDir}`);
  if (result.emittedRepoFiles.length > 0) {
    console.log(`  In-repo Contextive: ${result.emittedRepoFiles.length} file(s) emitted`);
  }
  return 0;
}

export interface GlossaryCheckReport {
  glossaryDir: string;
  exists: boolean;
  scopeCount: number;
  totalTerms: number;
  byStatus: Record<VerificationStatus, number>;
  liveVerificationFailures: Array<{
    scope: string;
    stem: string;
    english: string;
    reason: string;
  }>;
  zeroHitStems: Array<{
    scope: string;
    stem: string;
  }>;
  scopes: Array<{
    scope: string;
    file: string;
    termCount: number;
    verified: number;
    needsReview: number;
  }>;
}

export function runGlossaryCheck(
  db: SqliteDatabase,
  projectRoot: string,
  dataDir: string,
  options: { json?: boolean } = {},
): number {
  const glossaryDir = path.join(dataDir, GLOSSARIES_SUBDIR);
  const loaded = loadRepoGlossary(dataDir, projectRoot);

  const byStatus: Record<VerificationStatus, number> = {
    verified: 0,
    conventional: 0,
    needs_review: 0,
    unverified: 0,
  };

  if (!loaded) {
    const empty: GlossaryCheckReport = {
      glossaryDir,
      exists: fs.existsSync(glossaryDir),
      scopeCount: 0,
      totalTerms: 0,
      byStatus,
      liveVerificationFailures: [],
      zeroHitStems: [],
      scopes: [],
    };
    if (options.json) console.log(JSON.stringify(empty, null, 2));
    else console.log(`No glossary files found under ${glossaryDir}. Run "codegraph glossary generate" first.`);
    return 2;
  }

  let hasVocab = false;
  try {
    hasVocab = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='name_segment_vocab'").get())
      && Boolean(db.prepare('SELECT 1 FROM name_segment_vocab LIMIT 1').get());
  } catch {
    hasVocab = false;
  }

  const vocabProbe = hasVocab
    ? db.prepare('SELECT 1 FROM name_segment_vocab WHERE segment = ? LIMIT 1')
    : null;
  const likeProbe = db.prepare("SELECT 1 FROM nodes WHERE lower(name) LIKE ? AND kind NOT IN ('file','import') LIMIT 1");

  const liveVerificationFailures: GlossaryCheckReport['liveVerificationFailures'] = [];
  const zeroHitStems: GlossaryCheckReport['zeroHitStems'] = [];
  const scopes: GlossaryCheckReport['scopes'] = [];

  for (const doc of loaded.documents) {
    let scVer = 0;
    let scReview = 0;

    for (const term of doc.terms) {
      byStatus[term.verification]++;
      if (term.verification === 'verified' || term.verification === 'conventional') scVer++;
      else scReview++;

      // Re-run deterministic supersequence verification to validate human edits too
      const check = verifyAbbreviationExpansion(term.stem, term.english);
      if (!check.passed) {
        liveVerificationFailures.push({
          scope: doc.scope,
          stem: term.stem,
          english: term.english,
          reason: check.reason,
        });
      }

      // Check stem presence in live CodeGraph index
      const hitVocab = vocabProbe ? Boolean(vocabProbe.get(term.stem)) : false;
      const hitLike = hitVocab ? true : Boolean(likeProbe.get(`%${term.stem}%`));
      if (!hitLike) {
        zeroHitStems.push({ scope: doc.scope, stem: term.stem });
      }
    }

    scopes.push({
      scope: doc.scope,
      file: doc.filePath ?? '',
      termCount: doc.terms.length,
      verified: scVer,
      needsReview: scReview,
    });
  }

  const totalTerms = loaded.documents.reduce((acc, d) => acc + d.terms.length, 0);
  const report: GlossaryCheckReport = {
    glossaryDir,
    exists: true,
    scopeCount: loaded.documents.length,
    totalTerms,
    byStatus,
    liveVerificationFailures,
    zeroHitStems,
    scopes,
  };

  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`\nGlossary Check (${glossaryDir})`);
    console.log(`  Scopes:             ${report.scopeCount}`);
    console.log(`  Total terms:        ${report.totalTerms}`);
    console.log(`  Verified:           ${byStatus.verified} verified, ${byStatus.conventional} conventional`);
    console.log(`  Needs review:       ${byStatus.needs_review} needs_review, ${byStatus.unverified} unverified`);
    console.log(`  Index zero-hits:    ${zeroHitStems.length}`);
    console.log('\nPer-scope summary:');
    for (const s of scopes) {
      console.log(`  - ${s.scope.padEnd(20)} terms=${String(s.termCount).padStart(3)}  verified=${String(s.verified).padStart(3)}  review=${String(s.needsReview).padStart(3)}`);
    }
    if (liveVerificationFailures.length > 0) {
      console.log('\nTerms needing review (supersequence check):');
      for (const f of liveVerificationFailures.slice(0, 20)) {
        console.log(`  [${f.scope}] ${f.stem} -> "${f.english}" (${f.reason})`);
      }
      if (liveVerificationFailures.length > 20) {
        console.log(`  ... and ${liveVerificationFailures.length - 20} more`);
      }
    }
  }

  return liveVerificationFailures.length > 0 || zeroHitStems.length > 0 ? 1 : 0;
}

export function runGlossaryLookup(
  db: SqliteDatabase,
  projectRoot: string,
  dataDir: string,
  query: string,
  options: { limit?: number; json?: boolean } = {},
): number {
  const loaded = loadRepoGlossary(dataDir, projectRoot);
  if (!loaded) {
    if (options.json) {
      console.log(JSON.stringify({ query, error: 'No glossary loaded' }, null, 2));
    } else {
      console.log(`No glossary files found under ${path.join(dataDir, GLOSSARIES_SUBDIR)}. Run "codegraph glossary generate" first.`);
    }
    return 2;
  }

  const expansion = expandQueryWithGlossary(loaded, db, query, {
    maxSeeds: options.limit ?? 12,
    onlyWhenCjkOrTranslated: false,
  });

  if (options.json) {
    console.log(JSON.stringify(expansion ?? { query, matches: [], seedCandidates: [] }, null, 2));
    return 0;
  }

  if (!expansion) {
    console.log(`No glossary matches for "${query}".`);
    return 0;
  }

  const banner = formatGlossaryBanner(expansion);
  if (banner) console.log(`\n${banner}`);
  console.log(`  Routed scopes:   ${expansion.routedScopes.length > 0 ? expansion.routedScopes.join(', ') : '(all scopes)'}`);
  console.log(`  Domain stems:    ${expansion.domainStems.join(', ') || '(none)'}`);
  console.log(`  Expanded stems:  ${expansion.expandedStems.join(', ') || '(none)'}`);
  if (expansion.unmatchedTokens.length > 0) {
    console.log(`  Unmatched:       ${expansion.unmatchedTokens.join(', ')}`);
  }

  if (expansion.matches.length > 0) {
    console.log('\nMatched Glossary Terms:');
    for (const m of expansion.matches) {
      const src = m.matchSource && m.matchSource !== 'exact_alias' ? `, ${m.matchSource}` : '';
      const rel = m.relevance !== undefined ? `, rel=${m.relevance}` : '';
      console.log(`  - "${m.queryTerm}" -> ${m.stem} (${m.english}${m.zh ? ` / ${m.zh}` : ''}) [${m.scope}, ${m.verification}${rel}${src}]`);
    }
  }

  if (expansion.seedCandidates.length > 0) {
    console.log('\nTop Resolved Symbol Seeds:');
    for (const s of expansion.seedCandidates) {
      const roles = s.roleTags.length > 0 ? ` [${s.roleTags.join(',')}]` : '';
      const scoped = s.inRoutedScope ? ' *scope*' : '';
      console.log(
        `  - ${s.kind.padEnd(10)} ${s.name} (${s.filePath}:${s.startLine})  score=${s.score.toFixed(1)}  stems=[${s.matchedStems.join(',')}]${scoped}${roles}`,
      );
    }
  } else {
    console.log('\nNo matching indexed symbols found.');
  }

  return 0;
}

export interface GlossaryExportReviewOptions {
  top?: string;
  scopes?: string;
  output?: string;
  onlyUnreviewed?: boolean;
}

function escapeMdCell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

/**
 * Export a compact Markdown review checklist of the highest-frequency terms per
 * scope so domain veterans can audit core repository terminology in ~1 hour.
 * Terms edited in YAML and tagged `reviewed: true` (or `locked: true`) are
 * preserved automatically across future `codegraph glossary generate` runs.
 */
export function runGlossaryExportReview(
  projectRoot: string,
  dataDir: string,
  options: GlossaryExportReviewOptions = {},
): number {
  const glossaryDir = path.join(dataDir, GLOSSARIES_SUBDIR);
  const loaded = loadRepoGlossary(dataDir, projectRoot);
  if (!loaded) {
    console.log(`No glossary files found under ${glossaryDir}. Run "codegraph glossary generate" first.`);
    return 2;
  }

  const topN = parsePositiveInt(options.top, 30, 'top');
  const scopeFilter = options.scopes
    ? new Set(options.scopes.split(',').map(s => s.trim().toLowerCase()).filter(Boolean))
    : null;

  const docs = loaded.documents
    .filter(d => !scopeFilter || scopeFilter.has(d.scope.toLowerCase()))
    .sort((a, b) => {
      if (a.scope === '_global') return -1;
      if (b.scope === '_global') return 1;
      return a.scope.localeCompare(b.scope);
    });

  const repoName = path.basename(path.resolve(projectRoot));
  const lines: string[] = [
    `# Repository Glossary Review Checklist — ${repoName}`,
    '',
    `> Source directory: \`${glossaryDir}\``,
    `> Tip: After correcting any term in its \`*.glossary.yml\` file, add \`reviewed: true\` (or \`locked: true\`) under that term so future \`codegraph glossary generate\` runs preserve your edits automatically.`,
    '',
  ];

  let exportedTerms = 0;
  for (const doc of docs) {
    const reviewRank = (t: typeof doc.terms[number]) => (t.relevance ?? 3) * Math.log2((t.frequency ?? 0) + 2);
    const candidates = doc.terms
      .filter(t => !options.onlyUnreviewed || (!t.reviewed && !t.locked))
      .sort((a, b) => reviewRank(b) - reviewRank(a) || (b.frequency ?? 0) - (a.frequency ?? 0) || a.stem.localeCompare(b.stem))
      .slice(0, topN);

    if (candidates.length === 0) continue;

    lines.push(`## Scope: \`${doc.scope}\` (${candidates.length}/${doc.terms.length} terms)`);
    if (doc.filePath) lines.push(`File: \`${doc.filePath}\``);
    if (doc.domainVisionStatement) lines.push(`> ${doc.domainVisionStatement}`);
    lines.push('');
    lines.push('| Reviewed | Stem | English | 中文 | Aliases | Freq | Rel | Confidence | Evidence | Status |');
    lines.push('| :---: | :--- | :--- | :--- | :--- | ---: | :---: | :--- | :--- | :--- |');

    for (const term of candidates) {
      exportedTerms++;
      const mark = term.reviewed || term.locked ? '[x]' : '[ ]';
      const displayAliases = term.aliases
        .filter(a => a.toLowerCase() !== term.stem && a !== term.english && a !== term.zh)
        .slice(0, 5)
        .join(', ');
      const rel = term.relevance !== undefined ? `${term.relevance}/5` : '-';
      const conf = term.confidence ?? 'high';
      const evidence = term.evidence ?? '';
      const status = term.locked
        ? `${term.verification} (locked)`
        : term.reviewed
          ? `${term.verification} (reviewed)`
          : term.verification;
      lines.push(
        `| ${mark} | \`${escapeMdCell(term.stem)}\` | ${escapeMdCell(term.english)} | ${escapeMdCell(term.zh)} | ${escapeMdCell(displayAliases)} | ${term.frequency ?? 0} | ${rel} | ${escapeMdCell(conf)} | ${escapeMdCell(evidence)} | ${escapeMdCell(status)} |`,
      );
    }
    lines.push('');
  }

  const markdown = lines.join('\n');
  if (options.output) {
    const outPath = path.resolve(options.output);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, markdown, 'utf8');
    console.log(`Exported ${exportedTerms} terms across ${docs.length} scope(s) to ${outPath}`);
  } else {
    process.stdout.write(markdown);
  }
  return 0;
}
