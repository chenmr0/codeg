/**
 * Types for the offline repository-scoped stem/abbreviation glossary pipeline
 * and online deterministic query expansion.
 */

export type StemCategory = 'domain' | 'engineering' | 'standard';

export type VerificationStatus = 'verified' | 'conventional' | 'needs_review' | 'unverified';

export type GlossaryConfidence = 'high' | 'medium' | 'low';

/**
 * Business/domain retrieval relevance on a 1–5 integer scale:
 *   5 = core domain entity / protocol / module (e.g. `dpm`, `urr`, `rrm`)
 *   4 = common business / domain term
 *   3 = weak domain / module-specific helper
 *   2 = generic engineering / data-structure / abbrev (e.g. `def`, `glob`, `iter`) — kept at 0.3x weight
 *   1 = noise / non-domain stopword — dropped from emitted YAML (cached only)
 */
export type GlossaryRelevance = 1 | 2 | 3 | 4 | 5;

export type VerificationMatchKind =
  | 'exact_word'
  | 'prefix_match'
  | 'subsequence_single'
  | 'acronym_initialism'
  | 'subsequence_multi'
  | 'conventional_alias'
  | 'mismatch';

export interface VerificationResult {
  passed: boolean;
  status: VerificationStatus;
  matchKind: VerificationMatchKind;
  reason: string;
}

export interface RawTokenOccurrence {
  /** Normalized lowercase stem */
  stem: string;
  /** Original raw casing as split before lowercasing */
  raw: string;
  /** Whether the raw token was all-uppercase (e.g. FAR, NGAP, UE) */
  wasUppercase: boolean;
  /** Whether this token was produced by Stage-2 Ronin compound splitting */
  fromCompoundSplit: boolean;
}

export interface SampleSymbolContext {
  nodeId: string;
  name: string;
  qualifiedName: string;
  kind: string;
  filePath: string;
  startLine: number;
  signature?: string;
  docstring?: string;
  /** Nearby inline / preceding comments or log strings from source */
  nearbyComments?: string[];
  /** Compact source code excerpt around the symbol definition for grounding */
  snippet?: string;
  /** Parent struct/enum/class name if member */
  parentName?: string;
  /** Sibling member names (struct fields / enum values / class methods) */
  siblings?: string[];
  /** Connected caller/callee symbol names from graph edges */
  neighbors?: string[];
}

export interface StemCandidate {
  stem: string;
  scope: string;
  category: 'domain' | 'engineering';
  /** Number of distinct symbols containing this stem in this scope */
  symbolFreq: number;
  /** Number of distinct files containing this stem in this scope */
  fileFreq: number;
  /** Total scopes where this stem appears across the repository */
  scopeCount: number;
  /** Fraction of occurrences that appeared in ALL_UPPERCASE */
  uppercaseRatio: number;
  /** Fraction of occurrences produced via Ronin compound splitting */
  compoundSplitRatio: number;
  /** Scope specificity score (higher = more concentrated in this subsystem) */
  specificity: number;
  /** Ranking priority score within the scope */
  priorityScore: number;
  /** Example original forms (e.g., FAR, far, Far) */
  exampleForms: string[];
  /** Targeted excerpts matched from module/parent DESIGN.md mentioning this stem */
  designDocEvidence?: string[];
  /** Sampled CodeGraph co-occurrence contexts for LLM grounding */
  samples: SampleSymbolContext[];
  /** Deterministic context fingerprint for caching/resumability */
  contextHash: string;
}

export interface ScopeSummary {
  /** Canonical scope ID, e.g. "_global", "src/amf", "lib/pfcp" */
  id: string;
  /** Human-readable scope title */
  name: string;
  /** Glob patterns matching files belonging to this scope (Contextive-compatible) */
  paths: string[];
  /** Number of non-generated source files in this scope */
  fileCount: number;
  /** Number of indexed symbols in this scope */
  symbolCount: number;
  /** Representative filenames for LLM domain framing */
  sampleFiles: string[];
  /** Relative path to module DESIGN.md (or parent DESIGN.md) when present */
  designDocPath?: string;
  /** Extracted compact summary of module DESIGN.md for scope-level grounding */
  designDocSummary?: string;
  /** Ranked stem candidates extracted for this scope */
  candidates: StemCandidate[];
}

export interface ExtractionSnapshot {
  projectRoot: string;
  repoName: string;
  totalFiles: number;
  nonGeneratedFiles: number;
  totalSymbols: number;
  totalUniqueStems: number;
  roninSplitCount: number;
  scopes: ScopeSummary[];
}

/** Raw expansion returned by an LLM (or offline batch import) before/after verification */
export interface RawStemExpansion {
  stem: string;
  scope: string;
  english: string;
  zh: string;
  aliases: string[];
  definition?: string;
  confidence?: GlossaryConfidence;
  relevance?: GlossaryRelevance;
  evidence?: string;
}

/** Verified glossary term entry stored in *.glossary.yml */
export interface GlossaryTermEntry {
  /** Canonical stem identifier (lowercase, e.g. "far", "pdu", "supi") */
  stem: string;
  /** Display name in Contextive format (e.g. "FAR (Forwarding Action Rule)") */
  name: string;
  /** Verified English full expansion */
  english: string;
  /** Primary Chinese business term */
  zh: string;
  /** Optional concise domain definition (empty string when omitted in compact YAML) */
  definition: string;
  /** All searchable aliases: stem, uppercase stem, English full/short, Chinese synonyms/colloquialisms */
  aliases: string[];
  /** Stem category */
  category: 'domain' | 'engineering';
  /** Verification result from deterministic supersequence post-condition checker */
  verification: VerificationStatus;
  /** Why verification passed or failed */
  verificationReason?: string;
  /** LLM grounding confidence (`high` | `medium` | `low`) */
  confidence?: GlossaryConfidence;
  /** Business/domain relevance score (`1`..`5`; 1 = noise dropped from YAML, 2 = 0.3x down-weighted) */
  relevance?: GlossaryRelevance;
  /** Short provenance clue explaining how the term was grounded (e.g. DESIGN.md / comment / code) */
  evidence?: string;
  /** Symbol frequency in this scope when generated */
  frequency?: number;
  /** Top representative symbols containing this stem */
  sampleSymbols?: string[];
  /** Human-reviewed marker: preserved across `glossary generate` re-runs */
  reviewed?: boolean;
  /** Explicit lock marker: never overwritten by automated LLM generation */
  locked?: boolean;
  /** Preserved unknown / user-authored YAML fields for lossless round-trips */
  extraFields?: Record<string, unknown>;
}

/** One Contextive-compatible scoped glossary document (*.glossary.yml) */
export interface ScopedGlossaryDocument {
  /** Scope ID (e.g. "_global", "src/amf", "lib/pfcp") */
  scope: string;
  /** Contextive context name */
  name: string;
  /** Contextive domainVisionStatement */
  domainVisionStatement: string;
  /** Contextive path globs */
  paths: string[];
  /** Optional source file path on disk */
  filePath?: string;
  /** Scope-specific triggers/aliases for online scope routing (e.g. ["amf", "接入和移动性管理", "移动性管理"]) */
  scopeAliases: string[];
  /** Terms defined in this scope */
  terms: GlossaryTermEntry[];
  /** Preserved unknown / user-authored context-level YAML fields */
  extraFields?: Record<string, unknown>;
}

export interface GlossaryManifest {
  version: number;
  generatedAt: string;
  repoName: string;
  provider: string;
  model?: string;
  totalScopes: number;
  totalTerms: number;
  verifiedTerms: number;
  conventionalTerms: number;
  needsReviewTerms: number;
  reviewedTerms?: number;
  files: Array<{
    scope: string;
    file: string;
    paths: string[];
    termCount: number;
    /** Whether this scope has a searchable Chinese term or alias. Absent in older manifests. */
    hasChineseTerms?: boolean;
    verifiedCount: number;
    needsReviewCount: number;
    reviewedCount?: number;
  }>;
}

export type GlossaryLLMProviderName =
  | 'auto'
  | 'agy'
  | 'codeagent'
  | 'claude'
  | 'codex'
  | 'openai'
  | 'ollama'
  | 'cmd'
  | 'none';

export interface GlossaryProviderConfig {
  provider: GlossaryLLMProviderName;
  model?: string;
  apiBase?: string;
  apiKey?: string;
  llmCmd?: string;
  /** Optional explicit path to harness executable (e.g. codeagentcli.exe) */
  llmBin?: string;
  effort?: 'none' | 'low' | 'medium' | 'high';
  timeoutMs?: number;
  cwd?: string;
  /** Optional progress/notice logger (e.g. for one-time legacy CLI flag downgrade notices) */
  onProgress?: (message: string) => void;
}

export interface GlossaryGenerationOptions {
  projectRoot: string;
  dataDir: string;
  providerConfig: GlossaryProviderConfig;
  scopes?: string[];
  excludePatterns?: string[];
  includeGenerated?: boolean;
  scopeDepth?: number;
  /** Repository-wide total stem budget across `_global` + all subsystem scopes (default: 1000; 0 = unlimited). */
  maxTotalStems?: number;
  maxStemsPerScope?: number;
  maxGlobalStems?: number;
  minFreq?: number;
  minFileFreq?: number;
  samplesPerStem?: number;
  batchSize?: number;
  concurrency?: number;
  retryFailedVerification?: boolean;
  /** Request and persist verbose per-term `definition` sentences (default: false to save ~40% LLM output tokens). */
  withDefinition?: boolean;
  /** Persist `sampleSymbols` lists inside generated YAML files (default: false for compact YAML). */
  includeSampleSymbols?: boolean;
  emitInRepo?: boolean;
  refreshCache?: boolean;
  /** Keep existing verified/reviewed terms & untouched scopes; only expand newly discovered stems */
  incremental?: boolean;
  /** Allow overwriting terms marked `reviewed: true` or `locked: true` */
  forceOverwriteReviewed?: boolean;
  dryRun?: boolean;
  exportPromptsPath?: string;
  importResponsesPath?: string;
  onProgress?: (message: string) => void;
  /** Invoked immediately after candidate extraction finishes reading SQLite so callers can release DB read pins before long-running LLM calls. */
  onSnapshotExtracted?: () => Promise<void> | void;
}

export type GlossaryMatchSource = 'exact_alias' | 'fuzzy_alias' | 'fuzzy_definition';

export interface GlossaryMatch {
  queryTerm: string;
  stem: string;
  english: string;
  zh: string;
  scope: string;
  scopePaths: string[];
  category: 'domain' | 'engineering';
  verification: VerificationStatus;
  confidence?: GlossaryConfidence;
  relevance?: GlossaryRelevance;
  matchStrength: number;
  matchSource?: GlossaryMatchSource;
}

export interface GlossarySeedCandidate {
  nodeId: string;
  name: string;
  qualifiedName: string;
  kind: string;
  filePath: string;
  startLine: number;
  matchedStems: string[];
  inRoutedScope: boolean;
  exemptedCrossScope?: boolean;
  roleTags: string[];
  score: number;
}

export interface GlossaryScopeHint {
  scope: string;
  terms: Array<{ stem: string; zh: string; english: string }>;
}

export interface GlossaryQueryExpansion {
  originalQuery: string;
  routedScopes: string[];
  routedPathPrefixes: string[];
  matches: GlossaryMatch[];
  expandedStems: string[];
  domainStems: string[];
  engineeringStems: string[];
  unmatchedTokens: string[];
  hintLine: string;
  scopeHints: GlossaryScopeHint[];
  seedCandidates: GlossarySeedCandidate[];
}
