import { findCallPath } from './call-path';
import { formatCallPath } from './call-path-output';
import { isStrictProjectBindingCurrent, type StrictProjectBinding } from './strict-project-binding';
import { getListedMcpToolNames, isMcpToolAllowed } from './tool-visibility';
import { getExploreBudget } from '../upstream-explore/mcp/budget-policy';
export { getExploreBudget, getExploreOutputBudget } from '../upstream-explore/mcp/budget-policy';
export type { ExploreOutputBudget } from '../upstream-explore/mcp/budget-policy';
import type { ExploreEmission, ExploreSessionState } from '../upstream-explore/mcp/explore-session-state';
/**
 * MCP Tool Definitions
 *
 * Defines the tools exposed by the CodeGraph MCP server.
 */

import type CodeGraph from '../index';
import type { IndexDataReadiness } from '../index';
import { AsyncLocalStorage } from 'async_hooks';
import { codeGraphDirName, findNearestCodeGraphRoot, getCodeGraphDir, isInitialized } from '../directory';
import { acquireCurrentGenerationLease } from '../sync/generation-store';
// Lazy-load the heavy CodeGraph chain off the MCP startup path — see the same
// helper in engine.ts. ToolHandler must load to answer tools/list (static
// schemas), but it must NOT drag in sqlite/query layers before the daemon binds;
// CodeGraph is pulled in only when a tool actually opens a project. require() is
// sync + cached (CommonJS build).
const loadCodeGraph = (): typeof import('../index').default =>
  (require('../index') as typeof import('../index')).default;
import {
  detectWorktreeIndexMismatch,
  worktreeMismatchWarning,
  worktreeMismatchNotice,
  type WorktreeIndexMismatch,
} from '../sync/worktree';
import type { PendingFile } from '../sync';
import type { Node, Edge, SearchResult, Subgraph, NodeKind } from '../types';
import { NODE_KINDS } from '../types';
import { canonicalQualifiedName } from '../search/symbol-match';
import {
  comparePathSimilarity,
  comparePathSimilarityScores,
  isDistinctiveIdentifier,
  isNaturalLanguageQuery,
  normalizePathForComparison,
  pathContainsHint,
  scorePathSimilarity,
} from '../search/query-utils';
import {
  existsSync,
  readFileSync,
  lstatSync, openSync, fstatSync, readSync, closeSync, realpathSync, constants,
} from 'fs';
import { clamp, validatePathWithinRoot, validateProjectPath, CONFIG_LEAF_LANGUAGES, canonicalFilePath } from '../utils';
import { readSourceFileSync } from '../text-encoding';
import { isGeneratedFile } from '../extraction/generated-detection';
import {
  cppCallableOwnersMatch,
  cppOverloadKey,
  cppParameterKeysMatch,
} from '../resolution/cpp-signature';
import { resolve as resolvePath, join as joinPath, posix } from 'path';
import {
  boundNumberedSource,
  CONTAINER_NODE_KINDS,
  displaySymbol,
  numberSourceLines,
  SYMBOL_SOURCE_MAX_CHARS,
  synthEdgeNote,
} from './node-helpers';
import {
  formatRawSourceEvidence,
  scanRawSourceEvidence,
  type RawEvidenceSpec,
} from './raw-source-evidence';
import {
  formatCallerSites,
  formatDefinitionLocation,
  formatRelationshipSites,
  mergeDirectRelationshipGroups,
  sortRelatedSymbolRelationships,
  type RelatedSymbolRelationships,
} from '../relationship-output';
import { formatSourceRange } from '../source-location';

/** Maximum output length to prevent context bloat (characters) */
const MAX_OUTPUT_LENGTH = 15000;

/**
 * Startup catch-up runs in the background by default. Ordinary read tools use
 * the current index without prepending global refresh banners (status reports
 * refresh state and failures); callers can explicitly opt into a bounded wait
 * through CODEGRAPH_MCP_CATCHUP_BUDGET_MS.
 */
export const MCP_CATCH_UP_DEFAULT_BUDGET_MS = 0;
const MCP_CATCH_UP_MAX_BUDGET_MS = 60_000;

/** Resolve the optional startup wait; invalid input retains the nonblocking default. */
export function resolveMcpCatchUpBudgetMs(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return MCP_CATCH_UP_DEFAULT_BUDGET_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) {
    return MCP_CATCH_UP_DEFAULT_BUDGET_MS;
  }
  if (parsed < 0 || parsed > MCP_CATCH_UP_MAX_BUDGET_MS) {
    return MCP_CATCH_UP_DEFAULT_BUDGET_MS;
  }
  return parsed;
}

/** Default/maximum number of entries in a file structural outline. */
const MCP_NODE_DEFAULT_OUTLINE_SYMBOLS = 60;
const MCP_NODE_MAX_OUTLINE_SYMBOLS = 80;

/** A non-selective outline filter should not dump most of a large file. */
const MCP_NODE_BROAD_OUTLINE_MIN_MATCHES = 20;
const MCP_NODE_BROAD_OUTLINE_MATCH_RATIO = 0.5;
const MCP_NODE_BROAD_OUTLINE_RESULT_LIMIT = 12;

/** A named container should stay materially smaller than a file outline. */
const MCP_NODE_CONTAINER_OUTLINE_SYMBOLS = 40;

/** Narrow multi-symbol context budgets; kept below common inline-result caps. */
const MCP_CONTEXT_MAX_TARGETS = 8;
const MCP_CONTEXT_MAX_OUTPUT_CHARS = 20_000;
const MCP_CONTEXT_MAX_CHARS_PER_TARGET = 6_000;
const MCP_CONTEXT_MAX_MEMBERS = 32;
const MCP_CONTEXT_MAX_OUTLINE_SYMBOLS_PER_FILE = 20;
const MCP_CONTEXT_MAX_OUTLINE_SYMBOLS_TOTAL = 60;
const MCP_CONTEXT_MAX_TEXT_CONTEXT_LINES = 60;
const MCP_CONTEXT_MAX_TEXT_MATCHES = 3;
const MCP_CONTEXT_MAX_FILE_SYMBOLS = 32;
const MCP_CONTEXT_MAX_FILE_TEXTS = 8;
const MCP_CONTEXT_MAX_EXPECTED_MISSING = 8;
const MCP_CONTEXT_MEMBER_NEIGHBOR_LINES = 2;

/** Symbol search can resolve several exact lookups and one raw fallback scan. */
const MCP_SEARCH_MAX_QUERIES = 8;

/** Keep synchronous overload grouping bounded for ubiquitous names such as process. */
const MCP_RELATIONSHIP_MAX_GROUPING_CANDIDATES = 64;
const MCP_RELATIONSHIP_MAX_FALLBACK_COMPARISONS = 50_000;
const MCP_RELATIONSHIP_SITE_LIMIT_PER_NODE = 5;

/**
 * Maximum length for free-form string inputs (query, task, symbol).
 * Bounds memory and CPU when a buggy or hostile MCP client sends a
 * huge payload — without this an attacker could ship a 100MB string
 * and force a full FTS5 scan / OOM the server. 10 000 characters is
 * far beyond any realistic legitimate query.
 */
const MAX_INPUT_LENGTH = 10_000;

/**
 * Maximum length for path-like string inputs (projectPath, path
 * filter, glob pattern). Paths beyond a few thousand chars are
 * never legitimate and signal abuse or a bug upstream.
 */
const MAX_PATH_LENGTH = 4_096;

/**
 * Split a copied callable signature into the symbol lookup key and the full
 * signature assertion. Handles return types and common trailing C++ qualifiers
 * while leaving natural-language questions untouched for the normal guard.
 */
function parseCallableLookup(value: string): { symbol: string; signature?: string } {
  const open = value.indexOf('(');
  const close = value.lastIndexOf(')');
  if (open <= 0 || close < open) return { symbol: value };

  const suffix = value.slice(close + 1).trim();
  const callableSuffix = /^(?:(?:const|volatile|&&?|override|final|noexcept(?:\s*\([^)]*\))?|=\s*(?:0|default|delete))\s*)*;?$/;
  if (!callableSuffix.test(suffix)) return { symbol: value };

  const prefix = value.slice(0, open).trim();
  const match = prefix.match(/([~A-Za-z_$][\w$~]*(?:(?:::|\.)[~A-Za-z_$][\w$~]*)*)$/);
  if (!match) return { symbol: value };
  const leading = prefix.slice(0, match.index).trim();
  if (/\b(?:how|what|why|where|when|does|do|did|works?|explain|find|show|tell|please|who|calls?)\b/i.test(leading)) {
    return { symbol: value };
  }
  return { symbol: match[1]!, signature: value };
}

/** Exact symbol/signature grammar without the distinctiveness gate used by recovery scans. */
function isExactSymbolLookup(value: string): boolean {
  const parsed = parseCallableLookup(value.trim());
  return /^[~A-Za-z_$][\w$~]*(?:(?:::|\.)[~A-Za-z_$][\w$~]*)*$/.test(parsed.symbol);
}

/**
 * Match response delimiters rather than raw substring includes(): prevents a
 * pending `src/app.ts` from triggering on `src/app.tsx` or `other/src/app.ts`.
 */
export function mentionsPath(text: string, relPath: string): boolean {
  const delimiter = /[\s`"'()[\]{}*]/;
  for (let at = text.indexOf(relPath); at !== -1; at = text.indexOf(relPath, at + 1)) {
    if (at > 0 && !delimiter.test(text[at - 1] ?? '')) continue;
    const end = at + relPath.length;
    if (end === text.length || delimiter.test(text[end] ?? '')) return true;
    const suffix = text.slice(end);
    if (/^:(?:\d+(?::\d+|[-–]\d+)?|未知)?(?=$|[\s`"'()[\]{}*.,;])/.test(suffix)) return true;
    if (/^\.(?=$|\s)/.test(suffix)) return true;
    if (/^[,;](?=$|\s)/.test(suffix)) return true;
  }
  return false;
}

/**
 * Paths already flagged by explore's own on-disk hash drift epilogue, so
 * withStalenessNotice does not prepend a duplicate or contradictory banner.
 */
function extractExploreDriftPaths(text: string): Set<string> {
  const match = text.match(/^> ⚠ Changed on disk after the last index sync: (.+?)\. Line numbers referencing /m);
  if (!match?.[1]) return new Set();
  return new Set(match[1].split(', ').map((entry) => entry.trim()).filter(Boolean));
}

/**
 * Per-file staleness note emitted at the top of a tool response when the
 * file watcher has pending events for files referenced by the response.
 * Kept calm and strictly scoped to the listed files so agents do not abandon
 * CodeGraph for unrelated files (issue #403).
 */
export function formatStaleBanner(
  stale: PendingFile[],
  startupCatchUpPending = false,
): string {
  const now = Date.now();
  const lines = stale.map((p) => {
    const ageMs = Math.max(0, now - p.lastSeenMs);
    const label = p.indexing ? 'indexing in progress' : 'pending sync';
    return `>   - ${p.path} (edited ${ageMs}ms ago, ${label})`;
  });
  const scope = startupCatchUpPending
    ? '> These are watcher-confirmed pending files. Background startup refresh is also in progress, so additional recently changed files may be catching up. '
    : '> Scope: ONLY the files listed above are awaiting sync; do not treat any other indexed file as stale. ' +
      'Every unlisted file in this response is fresh. ';
  return (
    '> Note: Some files referenced below were edited since the last index sync and are auto-syncing in the background:\n' +
    lines.join('\n') +
    `\n${scope}` +
    'For accurate content of a listed file, read only the required range directly.'
  );
}

type CatchUpStatus = 'running' | 'complete' | 'failed';

export interface CatchUpOutcome {
  changedFiles?: number;
  nodesUpdated?: number;
}

interface CatchUpState {
  minimumDataGeneration: number;
  status: CatchUpStatus;
  startedAt: number;
  budgetMs: number;
  release: Promise<void>;
  releaseNow: () => void;
  timer: ReturnType<typeof setTimeout> | null;
  error?: string;
  changedFiles?: number;
  nodesUpdated?: number;
}

interface CatchUpAdmission {
  minimumDataGeneration: number;
  status: 'running' | 'failed';
  startedAt: number;
  budgetMs: number;
  error?: string;
  state?: CatchUpState;
}

interface QueryDataView {
  symbolsOnly: boolean;
  legacyUnverified?: boolean;
  graph?: CodeGraph;
  readinessGraph?: CodeGraph;
  readiness?: IndexDataReadiness | null;
  admission?: CatchUpAdmission | null;
  observed?: IndexDataReadiness | null;
}

interface GenerationReader {
  graph: CodeGraph;
  owned: boolean;
  references: number;
  retired: boolean;
}

interface GenerationRequest {
  portablePins?: Array<{release(): void}>;
  generations: Map<string, GenerationReader>;
  // Includes non-query facades used by readiness/staleness postprocessing.
  retained: Set<GenerationReader>;
}

const LEGACY_INDEX_COVERAGE_NOTICE =
  '⚠️ Legacy index is usable; synthesis coverage is unverified. ' +
  'Run `codegraph index` to verify and upgrade coverage.';

/** Low-distraction freshness warning used after the bounded startup gate releases. */
function formatCatchUpNotice(
  admission: CatchUpAdmission,
  includeFailureDetail = false,
): string {
  if (admission.status === 'failed') {
    const notice =
      '⚠️ Startup index refresh was incomplete; results for recently changed files may be stale.';
    if (!includeFailureDetail) return notice;
    const safeError = admission.error?.replace(/\s+/g, ' ').trim().slice(0, 300);
    return safeError ? `${notice} Details: ${safeError}` : notice;
  }
  return '⚠️ Index refresh is still running; results for recently changed files may be stale.';
}

/**
 * MCP Tool definition
 */
export interface ToolDefinition {
  _meta?: Record<string, unknown>;
  /** Behavioral hints for MCP hosts; these do not override host permissions. */
  annotations?: {
    readOnlyHint?: boolean;
    idempotentHint?: boolean;
    destructiveHint?: boolean;
    openWorldHint?: boolean;
  };
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, PropertySchema>;
    required?: string[];
  };
}

interface PropertySchema {
  type: string;
  description?: string;
  enum?: string[];
  default?: unknown;
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
  items?: PropertySchema;
  properties?: Record<string, PropertySchema>;
  required?: string[];
}

/**
 * Tool execution result
 */
export interface ToolResult {
  content: Array<{
    type: 'text';
    text: string;
  }>;
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
}

export interface ToolExecutionOptions {
  /** Internal CLI reuse; MCP's tool allowlist does not configure local commands. */
  transport?: 'cli';
  /** Internal strict-session binding; never supplied through tool arguments. */
  boundProject?: StrictProjectBinding;
  /** Internal commit-on-send sink; never returned on the wire. */
  onExploreEmission?: (emission: ExploreEmission) => void;
  exploreSession?: ExploreSessionState;
  signal?: AbortSignal;
}

interface ResolvedRelationshipTarget {
  symbol: string;
  signature?: string;
  nodes: Node[];
  primary: Node;
  lookupNote: string;
}

/** Per-grouping memoization; never survives a request or graph mutation. */
interface RelationshipOverloadCache {
  parameterKeys: Map<string, string | null>;
  definitionsByDeclaration: Map<string, Node | null>;
  candidatesByName: Map<string, Node[]>;
  remainingFallbackComparisons: number;
}

interface ContextSymbolTarget {
  mode: 'symbol';
  symbol: string;
  file?: string;
  line?: number;
  signature?: string;
  members?: string[];
}

interface ContextFileTarget {
  mode: 'file';
  file: string;
  outline: boolean;
  outlineLimit?: number;
  outlineQueries?: string[];
  symbols?: Array<{ symbol: string; signature?: string }>;
  texts?: string[];
  text?: string;
  contextLines: number;
  maxMatches: number;
}

type ContextTarget = ContextSymbolTarget | ContextFileTarget;

interface ResolvedIndexedFile {
  path: string;
  language: string;
}

interface ContextFileRange {
  start: number;
  end: number;
  labels: string[];
}

interface ContextSectionCandidate {
  label: string;
  section: string;
  estimatedChars: number;
  targetIndexes: Set<number>;
  file?: ResolvedIndexedFile;
  ranges?: ContextFileRange[];
}

type RenderedContentMode = 'metadata' | 'source' | 'source_truncated' | 'outline' | 'mixed';

interface RenderedNodeSection {
  text: string;
  contentMode: Exclude<RenderedContentMode, 'mixed'>;
}

interface RenderedImplementationGroup {
  text: string;
  contentMode: RenderedContentMode;
}

interface FormattedNodeDetails {
  text: string;
  sourceTruncated: boolean;
}

type RelationshipTool = 'callers' | 'callees' | 'impact' | 'refs' | 'call_path';

type RelationshipTargetResolution =
  | { target: ResolvedRelationshipTarget }
  | { result: ToolResult };

/**
 * Common projectPath property for cross-project queries
 */
const projectPathProperty: PropertySchema = {
  type: 'string',
  description: 'Optional path to another indexed project; omit for current.',
};

const relationshipTargetProperties: Record<string, PropertySchema> = {
  symbol: {
    type: 'string',
    description: 'Exact symbol name or callable signature.',
  },
  file: {
    type: 'string',
    description: 'Optional file path/basename.',
  },
  line: {
    type: 'number',
    description: 'Optional 1-based line inside the symbol.',
    minimum: 1,
  },
  signature: {
    type: 'string',
    description: 'Optional callable signature for overload disambiguation.',
  },
};

/**
 * NodeKinds exposed as the `kind` filter enum in codegraph_search.
 * Derived from NODE_KINDS so new kinds appear automatically — a hardcoded
 * list is exactly how macro/enum/enum_member were silently omitted before.
 * Excluded: file/parameter/import/export (no user-facing search value).
 */
const SEARCHABLE_KINDS = NODE_KINDS.filter(
  k => k !== 'file' && k !== 'parameter' && k !== 'import' && k !== 'export'
);

/**
 * Loaded eagerly in both Claude Code and CodeAgent (main + subagents) instead
 * of staying deferred behind a ToolSearch round-trip.
 */
const ALWAYS_LOAD_META: Record<string, unknown> = {
  'anthropic/alwaysLoad': true,
  'codeagent/alwaysLoad': true,
};

function exploreDescription(hasChineseGlossary: boolean): string {
  const guidance = hasChineseGlossary
    ? 'Explore code using Chinese business terms from the project glossary, exact symbols, file names/paths, or code keywords.'
    : 'Explore code using exact symbols, file names/paths, or short keywords as they appear in the code.';
  return guidance + ' Default returns call flow + relevant source; set includeCode=false for lightweight locate mode (~2–4KB: Flow, ranked files with symbol :start-end ranges, Subtypes, Callers/Tests, no source bodies).';
}

/**
 * All CodeGraph MCP tools
 *
 * Designed for minimal context usage - use codegraph_explore as the primary tool
 * (one call usually answers the whole question), and only use other tools for
 * targeted follow-up queries.
 *
 * All tools support cross-project queries via the optional `projectPath` parameter.
 */
export const tools: ToolDefinition[] = [
  {
    name: 'search',
    annotations: { readOnlyHint: true },
    _meta: ALWAYS_LOAD_META,
    description:
      'Case-sensitive lookup for 1–8 exact symbol names, qualified names, or callable signatures (1 via `query`, or 1–8 via `queries`). `path` is a soft ranking hint; use `line`/`signature` for strict overload selection. Set `"includeCode": "if_unique"` as a JSON field to inline one implementation body + compact declaration pointers (truncated if oversized). Rejects natural-language questions and literals.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description:
            'Single symbol name, qualified name, or callable signature (e.g. "signIn", "rtl::OString", "Session.request"). Do not append options or pass literals/questions.',
        },
        queries: {
          type: 'array',
          description: 'Batch 1–8 exact queries in one call; items may override kind/limit/path/line/signature/includeCode.',
          minItems: 1,
          maxItems: MCP_SEARCH_MAX_QUERIES,
          items: {
            type: 'object',
            properties: {
              query: { type: 'string', description: 'Symbol name, qualified name, or signature.' },
              kind: { type: 'string', enum: SEARCHABLE_KINDS },
              limit: { type: 'number', minimum: 1, maximum: 100 },
              path: { type: 'string', description: 'Soft file-path hint.' },
              line: { type: 'number', minimum: 1 },
              signature: { type: 'string' },
              includeCode: { type: 'string', enum: ['never', 'if_unique'] },
            },
            required: ['query'],
          },
        },
        kind: {
          type: 'string',
          description: 'Filter by node kind.',
          enum: SEARCHABLE_KINDS,
        },
        limit: {
          type: 'number',
          description: 'Max results per query (default: 10).',
          default: 10,
        },
        path: {
          type: 'string',
          description: 'Soft file-path hint: narrows/ranks matching candidates; keeps all exact candidates with a warning on miss.',
        },
        line: {
          type: 'number',
          description: 'Optional 1-based line (with `path`) for overload disambiguation.',
        },
        signature: {
          type: 'string',
          description: 'Optional callable signature for overload disambiguation.',
        },
        includeCode: {
          type: 'string',
          description: 'Inline implementation source + compact declaration pointers when a single logical overload matches (truncated if oversized).',
          enum: ['never', 'if_unique'],
          default: 'never',
        },
        projectPath: projectPathProperty,
      },
      required: [],
    },
  },
  {
    name: 'context',
    annotations: { readOnlyHint: true },
    description: 'Bounded 1–8 structured target manifest. Supports symbols, container members, text anchors, and grouped `{file, symbols, texts}` anchors. Decl/def partners and ranges are deduplicated; `expectedMissing` verifies new names. A bare file returns a compact symbol outline with name-only filters. A JSON-stringified targets array is parsed automatically. Preflight stops over-budget non-manifest batches before partial source. Use native Read for plain line ranges.',
    inputSchema: {
      type: 'object',
      properties: {
        targets: {
          type: 'array',
          description: 'One to eight explicit manifest groups. Prefer one `{file, symbols:[...]}` per implementation file or `{symbol:<container>, members:[...]}` per class. A bare `{file}` becomes an outline. Runtime also accepts a JSON-stringified array. Adjacent/overlapping current-source ranges are merged.',
          minItems: 1,
          maxItems: MCP_CONTEXT_MAX_TARGETS,
          items: {
            type: 'object',
            description: 'Choose symbol mode (`symbol`, optional hints/members) OR file mode (`file` alone for an outline, or with `symbols`/`texts`/`text` for structured source).',
            properties: {
              symbol: {
                type: 'string',
                description: 'Exact symbol name; qualified when available.',
              },
              file: {
                type: 'string',
                description: 'Path/basename. With `symbol` it disambiguates. With `symbols`/`texts`/`text` it defines one manifest or anchor group. By itself it returns a compact outline.',
              },
              symbols: {
                type: 'array',
                description: 'File-manifest mode: 1–32 exact symbol names or callable signatures expected in this file. Matching declarations/definitions in other files are included when expand=`declaration_definition`. Do not put natural-language phrases here.',
                minItems: 1,
                maxItems: MCP_CONTEXT_MAX_FILE_SYMBOLS,
                items: { type: 'string', description: 'Exact symbol name, qualified name, or callable signature.' },
              },
              texts: {
                type: 'array',
                description: 'File-manifest mode: 1–8 literal edit anchors searched together in this exact file. Useful for macros/schema markers/non-symbol boundaries.',
                minItems: 1,
                maxItems: MCP_CONTEXT_MAX_FILE_TEXTS,
                items: { type: 'string', description: 'Exact literal text anchor.' },
              },
              line: {
                type: 'number',
                description: 'Optional 1-based line that must fall inside the intended symbol. A miss returns exact candidates instead of choosing the nearest overload.',
                minimum: 1,
              },
              signature: {
                type: 'string',
                description: 'Optional exact or distinctive signature text used to narrow same-file overloads, e.g. `push_back_send_list(ObDtlLinkedBuffer *buffer)`.',
              },
              members: {
                type: 'array',
                description: 'Symbol mode: 1–32 exact member names inside the named container. Returns declarations and matching out-of-line definitions together, bounded by the existing context output budget.',
                minItems: 1,
                maxItems: MCP_CONTEXT_MAX_MEMBERS,
                items: { type: 'string', description: 'Exact member name inside the container.' },
              },
              text: {
                type: 'string',
                description: 'File mode: literal edit anchor to locate in this exact indexed file.',
              },
              contextLines: {
                type: 'number',
                description: 'Text-anchor mode: lines before/after each match (default 20, maximum 60).',
                minimum: 0,
                maximum: MCP_CONTEXT_MAX_TEXT_CONTEXT_LINES,
                default: 20,
              },
              maxMatches: {
                type: 'number',
                description: 'Text-anchor mode: maximum matching windows (default 1, maximum 3).',
                minimum: 1,
                maximum: MCP_CONTEXT_MAX_TEXT_MATCHES,
                default: 1,
              },
              symbolsOnly: {
                type: 'boolean',
                description: 'Return a compact symbol outline for this file.',
              },
              outlineQuery: {
                type: 'string',
                description: 'File outline mode: one leaf-name substring or `a|b|c` OR expression. Parameter/signature text is not matched.',
              },
              outlineQueries: {
                type: 'array',
                description: 'File outline mode: 1–8 case-insensitive OR filters.',
                minItems: 1,
                maxItems: 8,
                items: { type: 'string', description: 'Partial symbol/member token.' },
              },
              outlineLimit: {
                type: 'number',
                description: 'File outline mode: maximum entries for this file (maximum 80).',
                minimum: 1,
                maximum: MCP_NODE_MAX_OUTLINE_SYMBOLS,
              },
            },
          },
        },
        includeRelations: {
          type: 'boolean',
          description: 'Include incoming and outgoing calls for every target (default: false).',
          default: false,
        },
        expand: {
          type: 'string',
          description: 'Deterministic expansion for file-scoped `symbols`: include matching declaration/definition partners, or only nodes in the named file. No natural-language or semantic inference is performed.',
          enum: ['declaration_definition', 'none'],
          default: 'declaration_definition',
        },
        expectedMissing: {
          type: 'array',
          description: 'Explicit identifiers expected to be new/absent before the edit. They are verified with current-source evidence but never used to discover implementation targets.',
          minItems: 1,
          maxItems: MCP_CONTEXT_MAX_EXPECTED_MISSING,
          items: { type: 'string', description: 'Exact identifier expected not to exist yet.' },
        },
        projectPath: projectPathProperty,
      },
      required: ['targets'],
    },
  },
  {
    name: 'callers',
    annotations: { readOnlyHint: true },
    _meta: ALWAYS_LOAD_META,
    description: 'List callers of one exact symbol/overload (1-based sites, enclosing range). Disambiguate with file+line or signature; ambiguous lookups return candidates with no graph traversal. C++ overrides include base virtual call sites.',
    inputSchema: {
      type: 'object',
      properties: {
        ...relationshipTargetProperties,
        limit: {
          type: 'number',
          description: 'Max callers (default: 20).',
          default: 20,
          minimum: 1,
          maximum: 100,
        },
        projectPath: projectPathProperty,
      },
      required: ['symbol'],
    },
  },
  {
    name: 'call_path',
    annotations: { readOnlyHint: true },
    _meta: ALWAYS_LOAD_META,
    description: 'Find an indexed directed call path from one exact function/method (`from`) to another (`to`), with call sites and explicit incomplete/not-found outcomes. Use file and line or signature inside `from` and `to` to select an overload. Ambiguous lookups return candidates with no path traversal. Bounded search (up to 16 calls internally; no depth parameter) reports incomplete explicitly and does not treat budget limits as proof of disconnection.',
    inputSchema: {
      type: 'object',
      properties: {
        from: {
          type: 'object',
          description: 'Exact starting function/method of the directed call path.',
          properties: { ...relationshipTargetProperties },
          required: ['symbol'],
        },
        to: {
          type: 'object',
          description: 'Exact target function/method of the directed call path.',
          properties: { ...relationshipTargetProperties },
          required: ['symbol'],
        },
        projectPath: projectPathProperty,
      },
      required: ['from', 'to'],
    },
  },
  {
    name: 'refs',
    annotations: { readOnlyHint: true },
    _meta: ALWAYS_LOAD_META,
    description: 'List indexed reference sites for one definition: calls, references, inheritance, type uses, imports, instantiations, decorators. Narrow with file/line/signature and path; paginate with nextOffset as offset.',
    inputSchema: {
      type: 'object',
      properties: {
        ...relationshipTargetProperties,
        path: {
          type: 'string',
          description: 'Project-relative file or directory filter.',
        },
        offset: { type: 'integer', description: 'Sites to skip.', minimum: 0, default: 0 },
        limit: { type: 'integer', description: 'Max sites per page.', minimum: 1, maximum: 100, default: 20 },
        projectPath: projectPathProperty,
      },
      required: ['symbol'],
    },
  },
  {
    name: 'callees',
    annotations: { readOnlyHint: true },
    description: 'List functions called by one exact symbol/overload. Optional `file`, `line`, and `signature` hints disambiguate overloaded or same-named symbols. If more than one logical overload remains, no graph traversal is run; exact candidates are returned instead of aggregating unrelated callees.',
    inputSchema: {
      type: 'object',
      properties: {
        ...relationshipTargetProperties,
        limit: {
          type: 'number',
          description: 'Maximum number of callees to return (default: 20)',
          default: 20,
          minimum: 1,
          maximum: 100,
        },
        projectPath: projectPathProperty,
      },
      required: ['symbol'],
    },
  },
  {
    name: 'impact',
    annotations: { readOnlyHint: true },
    description: 'List symbols affected by changing one exact symbol/overload. Optional `file`, `line`, and `signature` hints disambiguate overloaded or same-named symbols. If more than one logical overload remains, no impact traversal is run; exact candidates are returned instead of merging unrelated impact graphs.',
    inputSchema: {
      type: 'object',
      properties: {
        ...relationshipTargetProperties,
        depth: {
          type: 'number',
          description: 'How many levels of dependencies to traverse (default: 2)',
          default: 2,
          minimum: 1,
          maximum: 10,
        },
        projectPath: projectPathProperty,
      },
      required: ['symbol'],
    },
  },
  {
    name: 'node',
    annotations: { readOnlyHint: true },
    _meta: ALWAYS_LOAD_META,
    description: 'Structured indexed source extraction. Prefer SYMBOL MODE for one named implementation (paired decl/def; oversized source truncated with remaining range for native Read; relations omitted by default). Native BATCH MODE takes 1–8 symbol, member, manifest, text-anchor, or file-outline targets (deduped). FILE OUTLINE MODE (`{ file, symbolsOnly: true }`) returns a filtered symbol map. Plain line-range and bare/full-file reads are rejected; use native Read for raw ranges.',
    inputSchema: {
      type: 'object',
      properties: {
        targets: {
          type: 'array',
          description: 'Batch 1–8 targets: `{symbol, file?, line?, signature?, members?}`, `{file, symbols?, texts?}`, `{file, text, contextLines?, maxMatches?}`, or `{file, symbolsOnly?, outlineQuery?, outlineQueries?, outlineLimit?}`.',
          minItems: 1,
          maxItems: MCP_CONTEXT_MAX_TARGETS,
          items: {
            type: 'object',
            properties: {
              symbol: { type: 'string', description: 'Exact symbol/qualified name.' },
              file: { type: 'string', description: 'File path/basename.' },
              symbols: {
                type: 'array',
                description: '1–32 symbols/signatures in file.',
                minItems: 1,
                maxItems: MCP_CONTEXT_MAX_FILE_SYMBOLS,
                items: { type: 'string' },
              },
              texts: {
                type: 'array',
                description: '1–8 literal anchors in file.',
                minItems: 1,
                maxItems: MCP_CONTEXT_MAX_FILE_TEXTS,
                items: { type: 'string' },
              },
              line: { type: 'number', description: '1-based line.', minimum: 1 },
              signature: { type: 'string', description: 'Callable signature.' },
              members: {
                type: 'array',
                description: '1–32 container member names.',
                minItems: 1,
                maxItems: MCP_CONTEXT_MAX_MEMBERS,
                items: { type: 'string' },
              },
              text: { type: 'string', description: 'Literal anchor in file.' },
              contextLines: {
                type: 'number',
                minimum: 0,
                maximum: MCP_CONTEXT_MAX_TEXT_CONTEXT_LINES,
              },
              maxMatches: {
                type: 'number',
                minimum: 1,
                maximum: MCP_CONTEXT_MAX_TEXT_MATCHES,
              },
              symbolsOnly: { type: 'boolean', description: 'Compact file outline.' },
              outlineQuery: { type: 'string', description: 'Outline filter (`a|b` OR).' },
              outlineQueries: {
                type: 'array',
                description: '1–8 OR outline filters.',
                minItems: 1,
                maxItems: 8,
                items: { type: 'string' },
              },
              outlineLimit: {
                type: 'number',
                minimum: 1,
                maximum: MCP_NODE_MAX_OUTLINE_SYMBOLS,
              },
            },
          },
        },
        symbol: { type: 'string', description: 'Exact symbol name.' },
        includeCode: {
          type: 'boolean',
          description: 'Include source (default: false; oversized source is safely truncated).',
          default: false,
        },
        includeRelations: {
          type: 'boolean',
          description: 'Include call trail (default: false).',
          default: false,
        },
        expand: {
          type: 'string',
          description: 'Batch decl/def partner expansion.',
          enum: ['declaration_definition', 'none'],
          default: 'declaration_definition',
        },
        expectedMissing: {
          type: 'array',
          description: 'Batch: identifiers expected absent.',
          minItems: 1,
          maxItems: MCP_CONTEXT_MAX_EXPECTED_MISSING,
          items: { type: 'string' },
        },
        file: { type: 'string', description: 'Disambiguate `symbol`, or outline file with `symbolsOnly=true`.' },
        symbolsOnly: { type: 'boolean', description: 'Return compact file outline.', default: false },
        outlineQuery: { type: 'string', description: 'Leaf-name substring or `a|b` OR filter.' },
        outlineQueries: {
          type: 'array',
          description: '1–8 OR leaf-name filters.',
          minItems: 1,
          maxItems: 8,
          items: { type: 'string' },
        },
        outlineLimit: {
          type: 'number',
          description: 'Max outline entries (default: 60, max: 80).',
          default: MCP_NODE_DEFAULT_OUTLINE_SYMBOLS,
          minimum: 1,
          maximum: MCP_NODE_MAX_OUTLINE_SYMBOLS,
        },
        line: { type: 'number', description: '1-based line disambiguator.' },
        projectPath: projectPathProperty,
      },
      required: [],
    },
  },
  {
    name: 'explore',
    description: exploreDescription(false),
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Separate symbols, file names/paths, or short code keywords with spaces. Prefer identifiers and abbreviations found in the code. Avoid relying on business descriptions alone.',
        },
        includeCode: {
          type: 'boolean',
          default: true,
          description: 'true (default): return source bodies. false: lightweight locate mode (~2–4KB, locations/flow/subtypes only).',
        },
        maxFiles: {
          type: 'number',
          description: 'Max files (1–20; omit for adaptive default, 12 in locate mode).',
        },
        projectPath: projectPathProperty,
      },
      required: ['query'],
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: ALWAYS_LOAD_META,
  },
  {
    name: 'status',
    annotations: { readOnlyHint: true },
    description: 'Index health check (files / nodes / edges). Skip unless debugging.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: projectPathProperty,
      },
    },
  },
  {
    name: 'files',
    annotations: { readOnlyHint: true },
    description: 'Indexed file tree with language + symbol counts. Faster than Glob for project layout.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Filter to files under this directory path (e.g., "src/components"). Returns all files if not specified.',
        },
        pattern: {
          type: 'string',
          description: 'Filter files matching this glob pattern (e.g., "*.tsx", "**/*.test.ts")',
        },
        format: {
          type: 'string',
          description: 'Output format: "tree" (hierarchical, default), "flat" (simple list), "grouped" (by language)',
          enum: ['tree', 'flat', 'grouped'],
          default: 'tree',
        },
        includeMetadata: {
          type: 'boolean',
          description: 'Include file metadata like language and symbol count (default: true)',
          default: true,
        },
        maxDepth: {
          type: 'number',
          description: 'Maximum directory depth to show (default: unlimited)',
        },
        projectPath: projectPathProperty,
      },
    },
  },
];

/**
 * Allowlist-filtered tool definitions WITHOUT an engine — the static surface the
 * proxy can use before any project is known. Project-specific guidance is
 * applied to copies so one project's glossary never affects another.
 */
export function getStaticTools(): ToolDefinition[] {
  const listed = getListedMcpToolNames();
  return tools.filter(tool => listed.has(tool.name));
}

const MAX_GLOSSARY_MANIFEST_BYTES = 512 * 1024;
const MAX_GLOSSARY_SAMPLES = 16;
const GLOSSARY_SAMPLE_BYTES = 32 * 1024;
const MAX_GLOSSARY_SCOPE_PREVIEW = 6;
const MAX_GLOSSARY_SCOPE_LENGTH = 64;
const MAX_GLOSSARY_NOTE_LENGTH = 512;

/**
 * Format the bounded glossary hint appended to `explore.query.description`
 * when a repository has an active glossary. Contains only counts and up to 6 scope
 * names — never individual terms — so prompt size stays constant regardless of size.
 */
export function formatGlossaryQueryNote(
  totalTerms: number,
  totalScopes: number,
  scopeIds: string[],
): string {
  if (!Number.isSafeInteger(totalTerms) || totalTerms <= 0 || !Number.isSafeInteger(totalScopes) || totalScopes <= 0) {
    return '';
  }
  const prefix = ` [Active repo glossary: ${totalTerms} terms across ${totalScopes} scopes`;
  const guidance = ' — pass Chinese business terms directly (alone or mixed with known exact symbols/file paths). Do not invent English identifiers.]';
  const ellipsis = ', ...';
  const budget = MAX_GLOSSARY_NOTE_LENGTH - prefix.length - guidance.length - ellipsis.length;
  let preview = '';
  let count = 0;
  for (const scope of scopeIds) {
    // Repository metadata is not free-form instruction text. Omit unsafe or
    // oversized names entirely instead of presenting a truncated path.
    if (!scope || scope === '_global' || scope.length > MAX_GLOSSARY_SCOPE_LENGTH ||
        !/^[\p{L}\p{M}\p{N}._+@/-]+$/u.test(scope)) continue;
    if (count >= MAX_GLOSSARY_SCOPE_PREVIEW || preview.length + 2 + scope.length > budget) {
      preview += ellipsis;
      break;
    }
    preview += (count++ ? ', ' : ': ') + scope;
  }
  return prefix + preview + guidance;
}

// Restoring a directory can make every YAML newer than the manifest. Spend
// the shared sample budget on likely translations first, preserving order
// within each group. Only the in-memory entries are traversed more than once.
function* prioritizedGlossaryFiles(files: unknown[]) {
  const entries = files.slice(0, 512);
  for (const translated of [true, undefined, false]) {
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object' || !('file' in entry)) continue;
      if (('hasChineseTerms' in entry ? entry.hasChineseTerms : undefined) !== translated) continue;
      const name = entry.file;
      if (typeof name !== 'string' || !/^[\w.-]+\.glossary\.ya?ml$/i.test(name)) continue;
      yield { name, translated };
    }
  }
}

/**
 * A manifest can outlive its YAML files or describe untranslated stems. Check
 * the per-scope capability against files on disk. For older or edited scopes,
 * sample generated zh/alias fields without loading the YAML parser or index.
 */
function hasChineseGlossaryFiles(dir: string, files: unknown[], manifestMtime: number): boolean {
  let sample: Buffer | undefined;
  let samples = 0;
  for (const { name, translated } of prioritizedGlossaryFiles(files)) {
    // An unchanged true flag can still confirm support without a sample.
    if (samples >= MAX_GLOSSARY_SAMPLES && translated !== true) break;
    const file = joinPath(dir, name);
    try {
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.size === 0 || stat.size > 2 * 1024 * 1024) continue;
      if (translated !== undefined && stat.mtimeMs <= manifestMtime) {
        if (translated) return true;
        continue;
      }
      if (samples >= MAX_GLOSSARY_SAMPLES) continue;
      samples++;
      sample ??= Buffer.allocUnsafe(GLOSSARY_SAMPLE_BYTES);
      const fd = openSync(file, 'r');
      try {
        const size = readSync(fd, sample, 0, sample.length, 0);
        const text = sample.toString('utf8', 0, size);
        if (/^ +zh: +[^#\r\n]*[\u3400-\u9fff\uf900-\ufaff]/m.test(text) ||
            /^ +aliases: *\r?\n(?: +- [^\r\n]*\r?\n)* +- [^#\r\n]*[\u3400-\u9fff\uf900-\ufaff]/m.test(text)) return true;
      } finally {
        closeSync(fd);
      }
    } catch {
      // A scope can be missing or unreadable while another is available.
    }
  }
  return false;
}

/** Read optional glossary guidance without opening SQLite or parsing YAML. */
export function readGlossaryNoteFromManifest(projectRoot: string, dataDir?: string): string {
  if (process.env.CODEGRAPH_DISABLE_GLOSSARY === '1') return '';
  try {
    const resolvedDataDir = dataDir ?? getCodeGraphDir(projectRoot);
    const dir = joinPath(resolvedDataDir, 'glossaries');
    const manifestPath = joinPath(dir, 'manifest.json');
    const stat = lstatSync(manifestPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size === 0 || stat.size > MAX_GLOSSARY_MANIFEST_BYTES) {
      return '';
    }
    const raw = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      totalTerms?: unknown;
      totalScopes?: unknown;
      files?: unknown;
    };
    const totalTerms = typeof raw.totalTerms === 'number' ? raw.totalTerms : 0;
    const files = Array.isArray(raw.files) ? raw.files : [];
    const scopeIds = files
      .map(entry => (entry && typeof entry === 'object' && typeof (entry as { scope?: unknown }).scope === 'string'
        ? (entry as { scope: string }).scope
        : ''))
      .filter(Boolean);
    const totalScopes = typeof raw.totalScopes === 'number' && raw.totalScopes > 0
      ? raw.totalScopes
      : scopeIds.length;
    const note = formatGlossaryQueryNote(totalTerms, totalScopes, scopeIds);
    return note && hasChineseGlossaryFiles(dir, files, stat.mtimeMs) ? note : '';
  } catch {
    return '';
  }
}

/**
 * Switch both descriptions together, replacing the lexical-only query advice.
 */
export function attachGlossaryNoteToTools(toolList: ToolDefinition[], glossaryNote: string): ToolDefinition[] {
  if (!glossaryNote) return toolList;
  return toolList.map(tool => {
    if (tool.name !== 'explore') return tool;
    const queryProp = tool.inputSchema.properties.query as { type: string; description: string } | undefined;
    if (!queryProp) return tool;
    return {
      ...tool,
      description: exploreDescription(true),
      inputSchema: {
        ...tool.inputSchema,
        properties: {
          ...tool.inputSchema.properties,
          query: {
            ...queryProp,
            description: `Separate terms with spaces. Prefer known exact symbols or file paths when available.${glossaryNote}`,
          },
        },
      },
    };
  });
}

/**
 * Lightweight `tools/list` builder for the local-handshake proxy.
 * Keeps SQLite and YAML parsing off the cold start path.
 */
export function getStaticToolsForRoot(projectRoot?: string): ToolDefinition[] {
  const visible = getStaticTools();
  if (!projectRoot || !visible.some(tool => tool.name === 'explore')) return visible;
  return attachGlossaryNoteToTools(visible, readGlossaryNoteFromManifest(projectRoot));
}

/**
 * Tool handler that executes tools against a CodeGraph instance
 *
 * Supports cross-project queries via the projectPath parameter.
 * Other projects are opened on-demand and cached for performance.
 */
export class ToolHandler {
  // Cache of opened CodeGraph instances for cross-project queries
  private projectCache: Map<string, CodeGraph> = new Map();
  // The directory the server last searched for a default project. Surfaced in
  // the "not initialized" error so users can see why detection missed.
  private defaultProjectHint: string | null = null;
  // Per-start-path cache of the git worktree/index mismatch (issue #155). The
  // mismatch is a fixed property of (where the request came from → which
  // .codegraph-wx/ it resolves to), so the up-to-two `git rev-parse` spawns run
  // once and every later tool call reuses the result — never shelling out to
  // git on the hot path. `undefined` = not computed yet; `null` = no mismatch.
  private worktreeMismatchCache: Map<string, WorktreeIndexMismatch | null> = new Map();
  // Shared startup-reconcile state. Queries proceed immediately by default;
  // an explicit positive budget makes requests share one wait deadline.
  // Refresh status and failures are surfaced in `status` (and suppress
  // authoritative absence claims), without spamming banners on read tools.
  private catchUpState: CatchUpState | null = null;
  // Daemon sessions may execute concurrently. AsyncLocalStorage keeps one
  // request's cancellation signal attached to its raw-evidence subprocess
  // without leaking it into another client's tool call.
  private exploreSession = new AsyncLocalStorage<ToolExecutionOptions>();
  private executionSignal = new AsyncLocalStorage<AbortSignal | undefined>();
  private dataView = new AsyncLocalStorage<QueryDataView>();
  // Pin the whole facade, not just a SQLite handle: traversers, resolvers and
  // prepared statements must all refer to the same published generation.
  private generationRequest = new AsyncLocalStorage<GenerationRequest>();
  private generationReaders = new Map<string, GenerationReader>();
  private readerEntries = new Map<CodeGraph, GenerationReader>();
  private readerRoots = new Map<string, { dataDirectory: string; observed?: string }>();
  private readerRetirementTimer?: ReturnType<typeof setInterval>;

  private observeReaderRoot(root: string, dataDirectory: string): void {
    if (!this.readerRoots.has(root)) this.readerRoots.set(root, { dataDirectory });
    if (this.readerRetirementTimer) return;
    this.readerRetirementTimer = setInterval(() => {
      for (const [key, state] of this.readerRoots) {
        try {
          const file = joinPath(state.dataDirectory, 'CURRENT');
          const stat = lstatSync(file);
          if (!stat.isFile() || stat.size > 4096) continue;
          const fd = openSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
          let manifest: string | undefined;
          try {
            const opened = fstatSync(fd);
            if (!opened.isFile() || opened.size > 4096) continue;
            const bytes = Buffer.alloc(4097);
            const count = readSync(fd, bytes, 0, bytes.length, 0);
            if (count <= 4096) manifest = bytes.toString('utf8', 0, count);
          } finally { closeSync(fd); }
          if (manifest === undefined || manifest === state.observed) continue;
          // Manifest text is only a cheap change detector. Strict admission
          // validates and pins the target atomically against publication/GC.
          const current = acquireCurrentGenerationLease(state.dataDirectory);
          try {
            const entry = this.generationReaders.get(key);
            if (entry && entry.graph.getDatabaseFilePath() !== current.databasePath &&
                entry.graph.getDatabaseFilePath() !== realpathSync(current.databasePath)) this.retireReader(entry);
            state.observed = manifest;
          } finally { current.release(); }
        } catch { /* retry later; requests still perform strict admission */ }
      }
    }, 250);
    this.readerRetirementTimer.unref();
  }

  private closing = false;
  private activeExecutions = 0;
  private idleWaiters: Array<() => void> = [];

  /** Includes admission waits and all response postprocessing, not only SQL leases. */
  whenIdle(): Promise<void> {
    return this.activeExecutions === 0 ? Promise.resolve()
      : new Promise(resolve => this.idleWaiters.push(resolve));
  }

  constructor(private cg: CodeGraph | null) {}

  /**
   * Update the default CodeGraph instance (e.g. after lazy initialization)
   */
  setDefaultCodeGraph(cg: CodeGraph): void {
    this.cg = cg;
  }

  /**
   * Engine-only: register background catch-up and track its state for `status`
   * and absence-claim guards. Queries proceed immediately unless a positive
   * wait budget is configured. Rejections never become tool errors.
   */
  setCatchUpGate(p: Promise<void | CatchUpOutcome> | null, budgetMs?: number): void {
    const previous = this.catchUpState;
    if (previous?.timer) clearTimeout(previous.timer);
    // Wake requests captured on the old generation so they can observe the
    // replacement (or shutdown) instead of waiting forever on an abandoned gate.
    previous?.releaseNow();
    this.catchUpState = null;
    if (!p) return;

    let releaseNow!: () => void;
    const release = new Promise<void>((resolve) => {
      releaseNow = resolve;
    });
    const readiness = this.cg?.getIndexDataReadiness?.();
    const inFlight = this.cg?.isIndexing?.() && readiness &&
      (!readiness.symbolsReady || !readiness.relationshipsReady);
    const state: CatchUpState = {
      minimumDataGeneration: (readiness?.generation ?? 0) + (inFlight ? 0 : 1),
      status: 'running',
      startedAt: Date.now(),
      budgetMs: budgetMs === undefined
        ? resolveMcpCatchUpBudgetMs(process.env.CODEGRAPH_MCP_CATCHUP_BUDGET_MS)
        : resolveMcpCatchUpBudgetMs(String(budgetMs)),
      release,
      releaseNow,
      timer: null,
    };
    this.catchUpState = state;

    if (state.budgetMs === 0) {
      // No timer/event-loop turn is needed for the default nonblocking path.
      state.releaseNow();
    } else {
      state.timer = setTimeout(() => {
        state.timer = null;
        state.releaseNow();
      }, state.budgetMs);
      state.timer.unref?.();
    }

    // Attach both handlers immediately so even an already-rejected promise is
    // observed. The completion branch only clears this exact generation; a
    // later catch-up registered through retry initialization wins.
    void p.then(
      (outcome) => {
        state.status = 'complete';
        if (outcome && typeof outcome === 'object') {
          if (typeof outcome.changedFiles === 'number') state.changedFiles = outcome.changedFiles;
          if (typeof outcome.nodesUpdated === 'number') state.nodesUpdated = outcome.nodesUpdated;
        }
        if (state.timer) clearTimeout(state.timer);
        state.timer = null;
        state.releaseNow();
        if (this.catchUpState === state) this.catchUpState = null;
      },
      (error: unknown) => {
        state.status = 'failed';
        state.error = error instanceof Error ? error.message : String(error);
        if (state.timer) clearTimeout(state.timer);
        state.timer = null;
        state.releaseNow();
      },
    );
  }

  /**
   * Record the directory the server tried to resolve the default project from.
   * Used only to make the "no default project" error actionable.
   */
  setDefaultProjectHint(searchedPath: string): void {
    this.defaultProjectHint = searchedPath;
  }

  /**
   * Whether a default CodeGraph instance is available
   */
  hasDefaultCodeGraph(): boolean {
    return this.cg !== null;
  }

  /**
   * Get tool definitions with dynamic descriptions based on project size.
   * The codegraph_explore tool description includes a budget recommendation
   * scaled to the number of indexed files. Honors the CODEGRAPH_MCP_TOOLS
   * allowlist so a trimmed surface is reflected in ListTools.
   */
  getTools(): ToolDefinition[] {
    const visible = getStaticTools();
    if (!this.cg || !visible.some(tool => tool.name === 'explore')) return visible;

    let glossaryNote = '';
    if (process.env.CODEGRAPH_DISABLE_GLOSSARY !== '1') {
      try {
        const dataDir = this.cg.getDataDirectory();
        const projectRoot = this.cg.getProjectRoot();
        glossaryNote = readGlossaryNoteFromManifest(projectRoot, dataDir);
        if (!glossaryNote) {
          const { loadRepoGlossary } = require('../glossary') as typeof import('../glossary');
          const glossary = loadRepoGlossary(dataDir, projectRoot);
          if (glossary?.aliases.some(alias => alias.isCjk)) {
            glossaryNote = formatGlossaryQueryNote(
              glossary.documents.reduce((sum, d) => sum + d.terms.length, 0),
              glossary.documents.length,
              glossary.documents.map(d => d.scope),
            );
          }
        }
      } catch {
        // Optional glossary lookup must not suppress the exploration budget.
      }
    }

    const projectTools = attachGlossaryNoteToTools(visible, glossaryNote);
    try {
      const fileCount = typeof this.cg.getFileCount === 'function'
        ? this.cg.getFileCount()
        : this.cg.getStats().fileCount;
      const budget = getExploreBudget(fileCount);
      return projectTools.map(tool => {
        if (tool.name === 'explore') {
          return {
            ...tool,
            description: `${tool.description} Exploration guidance — advisory only, NOT a quota: ~${budget} focused calls usually cover this project (${fileCount.toLocaleString()} files indexed), and extra calls are never rejected or rate-limited.`,
          };
        }
        return tool;
      });
    } catch {
      return projectTools;
    }
  }

  /**
   * Get CodeGraph instance for a project
   *
   * If projectPath is provided, opens that project's CodeGraph (cached).
   * Otherwise returns the default CodeGraph instance.
   *
   * Walks up parent directories to find the nearest .codegraph-wx/ folder,
   * similar to how git finds .git/ directories.
   */
  private getCodeGraph(projectPath?: string): CodeGraph {
    const graph = this.getRequestReader(projectPath);
    const binding = this.exploreSession.getStore()?.boundProject;
    if (binding && (!isStrictProjectBindingCurrent(binding) || !this.matchesBoundDirectories(graph, binding))) {
      throw new Error('Strict session reader belongs to a different project or index');
    }
    return graph;
  }

  private matchesBoundDirectories(graph: CodeGraph, binding: StrictProjectBinding): boolean {
    const opened = graph.getOpenedDirectories();
    return opened.rootId === binding.rootId && opened.dataId === binding.dataId;
  }

  private getRequestReader(projectPath?: string): CodeGraph {
    const request = this.generationRequest.getStore();
    if (this.closing && !request?.retained.size) throw new Error('CodeGraph tool handler is closing');
    // The default root is stable even while its writer forwards to a newer
    // generation. Explicit aliases are resolved by the existing project cache.
    const base = this.getProjectCodeGraph(projectPath);
    // Keep legacy embedding adapters/test facades working without the newer
    // generation API; only actual generation-aware facades need root lookup.
    if (!request) return base;
    this.retainRequestFacade(request, base);
    if (typeof base.getDatabaseFilePath !== 'function') return base;
    const root = resolvePath(base.getProjectRoot());
    const pinned = request.generations.get(root);
    if (pinned) return pinned.graph;
    if (this.closing) throw new Error('CodeGraph tool handler is closing');

    if (typeof base.isPortableStorage === 'function' && base.isPortableStorage()) {
      const pin = base.acquirePortableRead();
      (request.portablePins ??= []).push(pin);
      const entry = { graph: pin.graph, owned: false, references: 0, retired: false };
      request.generations.set(root, entry);
      return pin.graph;
    }

    const dataDirectory = typeof base.getDataDirectory === 'function'
      ? base.getDataDirectory() : getCodeGraphDir(root);
    // Protect the manifest target while comparing cached readers. A naked
    // resolve can validate a directory after another process has reclaimed it.
    const admission = acquireCurrentGenerationLease(dataDirectory);
    try {
      const currentPath = admission.databasePath;
      let entry = this.generationReaders.get(root);
      if (!entry || (entry.graph.getDatabaseFilePath() !== currentPath &&
          entry.graph.getDatabaseFilePath() !== realpathSync(currentPath))) {
        // SDK facades may forward reads after publication. Native MCP readers
        // must therefore be independently pinned even for the first/legacy DB.
        // Their WAL connection still observes ordinary same-generation syncs.
        const constructor = base.constructor as typeof import('../index').CodeGraph;
        const graph = base.getBackend?.() === 'node-sqlite' || base.getDatabaseFilePath() !== currentPath
          ? (typeof constructor.openReadOnlyAtLease === 'function'
            ? constructor.openReadOnlyAtLease(root, dataDirectory, admission)
            : constructor.openReadOnlySync(root, dataDirectory)) : base;
        let replacement = this.readerEntries.get(graph);
        if (!replacement) {
          replacement = { graph, owned: graph !== this.cg, references: 0, retired: false };
          this.readerEntries.set(graph, replacement);
        }
        // The engine owns the default facade and its watcher; never close it
        // here. Cross-project base facades remain in projectCache until shutdown.
        if (entry && entry !== replacement && ![...this.projectCache.values()].includes(entry.graph)) {
          this.retireReader(entry);
        }
        entry = replacement;
        this.generationReaders.set(root, entry);
        this.observeReaderRoot(root, dataDirectory);
      }
      this.retainRequestEntry(request, entry);
      request.generations.set(root, entry);
      return entry.graph;
    } finally { admission.release(); }
  }

  private retainRequestEntry(request: GenerationRequest, entry: GenerationReader): void {
    if (request.retained.has(entry)) return;
    entry.references++;
    request.retained.add(entry);
  }

  private retainRequestFacade(request: GenerationRequest, graph: CodeGraph): void {
    let entry = this.readerEntries.get(graph);
    if (!entry) {
      if (this.closing) throw new Error('CodeGraph tool handler is closing');
      entry = { graph, owned: graph !== this.cg, references: 0, retired: false };
      this.readerEntries.set(graph, entry);
    }
    this.retainRequestEntry(request, entry);
  }

  private retireReader(entry: GenerationReader): void {
    entry.retired = true;
    if (entry.references === 0) {
      this.readerEntries.delete(entry.graph);
      for (const [root, cached] of this.generationReaders) {
        if (cached === entry) this.generationReaders.delete(root);
      }
      if (entry.owned) entry.graph.close();
    }
  }

  private releaseGenerationRequest(request: GenerationRequest): void {
    for (const pin of request.portablePins ?? []) pin.release();
    request.portablePins = [];
    for (const entry of request.retained) {
      entry.references--;
      if (entry.retired && entry.references === 0) this.retireReader(entry);
    }
    request.generations.clear();
    request.retained.clear();
    if (this.closing && ![...this.readerEntries.values()].some(entry => entry.references > 0)) {
      this.projectCache.clear();
    }
  }

  private freshnessGraph(graph: CodeGraph): CodeGraph {
    // Pending watcher events belong to the project, while SQL reads remain
    // pinned to their request's generation. Never substitute the query facade.
    if (graph === this.cg) return graph;
    const binding = this.exploreSession.getStore()?.boundProject;
    if (binding && this.cg && !this.matchesBoundDirectories(this.cg, binding)) return graph;
    const freshness = this.cg && resolvePath(this.cg.getProjectRoot()) === resolvePath(graph.getProjectRoot())
      ? this.cg : graph;
    const request = this.generationRequest.getStore();
    if (request) this.retainRequestFacade(request, freshness);
    return freshness;
  }

  private getProjectCodeGraph(projectPath?: string): CodeGraph {
    const binding = this.exploreSession.getStore()?.boundProject;
    if (binding) {
      if (!isStrictProjectBindingCurrent(binding)) throw new Error('Bound shared-service project identity changed');
      const boundRoot = binding.root;
      // Never discover upward for strict sessions, even if their index is
      // removed after validation. Reuse only an instance of the bound root.
      const pathError = validateProjectPath(boundRoot);
      if (pathError) throw new Error(pathError);
      if (this.cg && this.matchesBoundDirectories(this.cg, binding)) return this.cg;
      const cached = this.projectCache.get(boundRoot);
      if (cached) {
        if (this.matchesBoundDirectories(cached, binding)) return cached;
        throw new Error('Cached strict reader belongs to a different project or index');
      }
      if (!isInitialized(boundRoot)) throw new Error('Bound shared-service project is no longer initialized');
      const graph = loadCodeGraph().openSync(boundRoot);
      if (!this.matchesBoundDirectories(graph, binding)) {
        graph.close();
        throw new Error('Bound shared-service index changed during open');
      }
      this.projectCache.set(boundRoot, graph);
      return graph;
    }

    if (!projectPath) {
      if (!this.cg) {
        const searched = this.defaultProjectHint ?? process.cwd();
        throw new Error(
          'No CodeGraph project is loaded for this session.\n' +
          `Searched for a ${codeGraphDirName()}/ directory starting from: ${searched}\n` +
          'The index is likely fine — this is a working-directory detection issue: ' +
          "the MCP client launched the server outside your project and didn't report the " +
          'workspace root. Fix it either way:\n' +
          '  • Pass projectPath to the tool call, e.g. projectPath: "/absolute/path/to/your/project"\n' +
          '  • Or add --path to the server\'s MCP config args: ["serve", "--mcp", "--path", "/absolute/path/to/your/project"]'
        );
      }
      return this.cg;
    }

    // Check cache first (using original path as key)
    if (this.projectCache.has(projectPath)) {
      return this.projectCache.get(projectPath)!;
    }

    // Reject sensitive system directories before opening. Only validate a
    // path that actually exists — a nested or not-yet-created sub-path of a
    // real project must still be allowed to resolve UP to its .codegraph-wx/
    // root below (issue #238), so we don't run the existence-checking
    // validator on paths that are meant to walk up.
    if (existsSync(projectPath)) {
      const pathError = validateProjectPath(projectPath);
      if (pathError) {
        throw new Error(pathError);
      }
    }

    // Walk up parent directories to find nearest .codegraph-wx/
    const resolvedRoot = findNearestCodeGraphRoot(projectPath);

    if (!resolvedRoot) {
      throw new Error(`CodeGraph not initialized in ${projectPath}. Run 'codegraph init' in that project first.`);
    }

    // If the path resolves to the default project, reuse the already-open
    // default instance rather than opening a SECOND connection to the same DB.
    // A duplicate connection serializes reads against the watcher's auto-sync
    // writes; on the wasm backend (no WAL) that surfaces as intermittent
    // "database is locked" on concurrent tool calls. See issue #238. Deliberately
    // not cached under projectPath — the server owns and closes the default
    // instance, so routing it through projectCache.closeAll() would double-close it.
    if (this.cg && this.cg.getProjectRoot() === resolvedRoot) {
      return this.cg;
    }

    // Check if we already have this resolved root cached (different path, same project)
    if (this.projectCache.has(resolvedRoot)) {
      const cg = this.projectCache.get(resolvedRoot)!;
      // Cache under original path too for faster future lookups
      this.projectCache.set(projectPath, cg);
      return cg;
    }

    // Open and cache under both paths
    const cg = loadCodeGraph().openSync(resolvedRoot);
    this.projectCache.set(resolvedRoot, cg);
    if (projectPath !== resolvedRoot) {
      this.projectCache.set(projectPath, cg);
    }
    return cg;
  }

  /**
   * Close all cached project connections
   */
  closeAll(): void {
    this.setCatchUpGate(null);
    this.closing = true;
    if (this.readerRetirementTimer) clearInterval(this.readerRetirementTimer);
    this.readerRetirementTimer = undefined;
    this.readerRoots.clear();
    for (const cg of new Set(this.projectCache.values())) {
      let entry = this.readerEntries.get(cg);
      if (!entry) {
        entry = { graph: cg, owned: true, references: 0, retired: false };
        this.readerEntries.set(cg, entry);
      }
    }
    for (const entry of [...this.readerEntries.values()]) this.retireReader(entry);
    this.generationReaders.clear();
    // Keep alias resolution alive for requests that already hold a lease.
    // New requests are rejected; the final release clears these references.
    if (![...this.readerEntries.values()].some(entry => entry.references > 0)) this.projectCache.clear();
    this.worktreeMismatchCache.clear();
  }

  /**
   * Engine shutdown transfers the default facade's ownership here after it
   * stops watching and cancels work. Already admitted requests may finish on
   * their pinned SQL generation AND readiness/staleness facade before either
   * connection is closed. Native readers are separate from the default facade.
   */
  closeOwnedDefaultWhenIdle(graph: CodeGraph): void {
    const entry = this.readerEntries.get(graph);
    if (!entry) {
      graph.close();
      return;
    }
    entry.owned = true;
    this.retireReader(entry);
  }

  /**
   * Validate that a value is a non-empty string within length bounds.
   *
   * The `maxLength` cap protects against MCP clients that ship huge
   * payloads (10MB+ query strings either by accident or maliciously).
   * Without this, a single oversized input can pin the FTS5 index or
   * exhaust memory before any real work runs.
   */
  private validateString(
    value: unknown,
    name: string,
    maxLength: number = MAX_INPUT_LENGTH
  ): string | ToolResult {
    if (typeof value !== 'string' || value.length === 0) {
      return this.errorResult(`${name} must be a non-empty string`);
    }
    if (value.length > maxLength) {
      return this.errorResult(
        `${name} exceeds maximum length of ${maxLength} characters (got ${value.length})`
      );
    }
    return value;
  }

  /**
   * Validate an optional path-like string input. Returns the value if
   * valid (or undefined), or a ToolResult with the error.
   */
  private validateOptionalPath(
    value: unknown,
    name: string
  ): string | undefined | ToolResult {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string') {
      return this.errorResult(`${name} must be a string`);
    }
    if (value.length > MAX_PATH_LENGTH) {
      return this.errorResult(
        `${name} exceeds maximum length of ${MAX_PATH_LENGTH} characters (got ${value.length})`
      );
    }
    return value;
  }

  /**
   * Cached git worktree/index mismatch for a tool call's effective project.
   *
   * The "effective project" is what the request targets: an explicit
   * `projectPath` arg, else the directory the server resolved its default
   * project from (`defaultProjectHint`), else cwd. Memoized per start path —
   * see `worktreeMismatchCache`. Best-effort: if the project can't be resolved
   * (e.g. nothing initialized yet), it reports "no mismatch" so a tool is never
   * broken by this check.
   */
  private worktreeMismatchFor(projectPath?: string): WorktreeIndexMismatch | null {
    const startPath = projectPath ?? this.defaultProjectHint ?? process.cwd();
    const cached = this.worktreeMismatchCache.get(startPath);
    if (cached !== undefined) return cached;

    let mismatch: WorktreeIndexMismatch | null = null;
    try {
      mismatch = detectWorktreeIndexMismatch(startPath, this.getCodeGraph(projectPath).getProjectRoot());
    } catch {
      // No resolvable project (or any other resolution error) → nothing to warn.
      mismatch = null;
    }
    this.worktreeMismatchCache.set(startPath, mismatch);
    return mismatch;
  }

  /**
   * Prefix a successful read-tool result with a compact worktree-mismatch
   * notice when the resolved index belongs to a different git working tree than
   * the caller's (issue #155). Without this, an agent in a nested worktree
   * silently trusts main-branch results. No-op on error results and when there
   * is no mismatch. `codegraph_status` is excluded — it embeds its own verbose
   * warning — so it stays out of this path.
   */
  private withWorktreeNotice(result: ToolResult, projectPath?: string): ToolResult {
    if (result.isError) return result;
    const mismatch = this.worktreeMismatchFor(projectPath);
    if (!mismatch) return result;

    const notice = worktreeMismatchNotice(mismatch);
    const [first, ...rest] = result.content;
    if (first && first.type === 'text') {
      return { ...result, content: [{ type: 'text', text: `${notice}\n\n${first.text}` }, ...rest] };
    }
    return result;
  }

  /**
   * Annotate a successful read-tool result with per-file staleness — the
   * non-blocking answer to issue #403. The file watcher tracks every event
   * it sees per path; here we intersect "files referenced in this response"
   * against that pending set and prepend a compact banner so the agent can
   * fall back to Read for those *specific* files without waiting for the
   * debounced sync to fire. Pending files not referenced by the current
   * answer are deliberately silent: they do not affect this result and a
   * project-wide list on every call is pure context noise. codegraph_status
   * remains the explicit place to inspect every pending file.
   *
   * Cost when nothing is pending — the common case — is one boolean check.
   * No I/O, no parsing of markdown beyond a per-pending-file substring scan.
   */
  private withStalenessNotice(
    result: ToolResult,
    projectPath?: string,
    startupCatchUpPending = false,
    dedupeExploreDrift = false,
  ): ToolResult {
    if (result.isError) return result;

    let cg: CodeGraph;
    try {
      cg = this.getCodeGraph(projectPath);
    } catch {
      return result; // no default project — leave as is
    }

    // Cross-project `projectPath` calls open a cached CodeGraph WITHOUT a
    // watcher (watchers are only attached to the default session project).
    // When the cross-project path happens to be the same project as the
    // default cg, the cached instance is the wrong one — its pendingFiles is
    // permanently empty. Detect the equal-path case and prefer the default
    // cg so the staleness signal still fires when an agent passes the
    // explicit projectPath form of its own project.
    if (this.cg && cg !== this.cg) {
      try {
        const sameProject =
          resolvePath(this.cg.getProjectRoot()) === resolvePath(cg.getProjectRoot());
        if (sameProject) cg = this.cg;
      } catch {
        /* getProjectRoot may throw on a closed instance — leave cg as is */
      }
    }

    // Defensive: some test fakes inject a partial CodeGraph stub without the
    // newer pending-files API. Treat missing/throwing as "no pending files."
    let pending: PendingFile[] = [];
    try {
      pending = cg.getPendingFiles?.() ?? [];
    } catch {
      return result;
    }
    if (pending.length === 0) return result;

    const [first, ...rest] = result.content;
    if (!first || first.type !== 'text') return result;

    const text = first.text;
    const exploreDriftPaths = dedupeExploreDrift ? extractExploreDriftPaths(text) : null;
    const inResponse: PendingFile[] = [];
    for (const p of pending) {
      if (exploreDriftPaths?.has(p.path)) continue;
      if (mentionsPath(text, p.path)) inResponse.push(p);
    }

    if (inResponse.length === 0) return result;

    const composed = [
      formatStaleBanner(inResponse, startupCatchUpPending),
      text,
    ].join('\n\n');
    return { ...result, content: [{ type: 'text', text: composed }, ...rest] };
  }

  /** Wait for the shared catch-up deadline and return the warning snapshot, if any. */
  private async awaitCatchUpBudget(): Promise<CatchUpAdmission | null> {
    // A retry initialization can replace the gate while a request is waiting.
    // Loop so that request also observes the newer generation.
    while (this.catchUpState) {
      const state = this.catchUpState;
      await state.release;
      if (this.catchUpState !== state) continue;
      if (state.status === 'complete') {
        this.catchUpState = null;
        return null;
      }
      return {
        minimumDataGeneration: state.minimumDataGeneration,
        status: state.status,
        startedAt: state.startedAt,
        budgetMs: state.budgetMs,
        error: state.error,
        state,
      };
    }
    return null;
  }

  /**
   * True when the catch-up generation that was running at request admission
   * has since completed as a verified no-op (0 changed files and 0 updated
   * nodes). In that case the snapshot this request read was already current,
   * so prepending a stale warning would be a false alarm.
   */
  private isCatchUpNoOpComplete(admission: CatchUpAdmission | null | undefined): boolean {
    return admission?.status === 'running' &&
      admission.state?.status === 'complete' &&
      admission.state.changedFiles === 0 &&
      (admission.state.nodesUpdated ?? 0) === 0;
  }

  private effectiveCatchUpAdmission(admission: CatchUpAdmission | null | undefined): CatchUpAdmission | null {
    if (!admission) return null;
    return this.isCatchUpNoOpComplete(admission) ? null : admission;
  }

  /**
   * Execute a tool by name
   */
  async execute(
    toolName: string,
    args: Record<string, unknown>,
    options: ToolExecutionOptions = {},
  ): Promise<ToolResult> {
    if (this.closing) return this.errorResult('CodeGraph tool handler is closing');
    this.activeExecutions++;
    const request: GenerationRequest = { generations: new Map(), retained: new Set() };
    try {
      return await this.exploreSession.run(options, () => this.generationRequest.run(request, () => this.executionSignal.run(
        options.signal,
        () => this.dataView.run({
          symbolsOnly: toolName === 'search' || toolName === 'files' ||
            (toolName === 'node' && args.includeRelations !== true && args.targets === undefined),
        }, () => this.executeWithSignal(toolName, args)),
      )));
    } finally {
      try { this.releaseGenerationRequest(request); }
      finally {
        this.activeExecutions--;
        if (this.activeExecutions === 0) this.idleWaiters.splice(0).forEach(resolve => resolve());
      }
    }

  }

  private async executeWithSignal(
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    try {
      // Capture startup freshness immediately by default (or after an explicit
      // shared wait budget). This does not cancel sync; admission is attached
      // to this response even if catch-up finishes while the query is running,
      // because the query may already have observed the previous index state.
      const catchUpAdmission = await this.awaitCatchUpBudget();
      // Honor the optional tool allowlist (CODEGRAPH_MCP_TOOLS): a trimmed
      // surface rejects ablated tools defensively even if a client cached them.
      if (this.exploreSession.getStore()?.transport !== 'cli' && !isMcpToolAllowed(toolName)) {
        return this.errorResult(`Tool ${toolName} is disabled via CODEGRAPH_MCP_TOOLS`);
      }
      // Cross-cutting input validation. All tools accept an optional
      // `projectPath` and most accept either `query`, `task`, or
      // `symbol` — bound their lengths centrally so individual handlers
      // can stay focused on tool-specific logic.
      const pathCheck = this.validateOptionalPath(args.projectPath, 'projectPath');
      if (typeof pathCheck === 'object' && pathCheck !== undefined) {
        return pathCheck;
      }
      const portableBase = this.getProjectCodeGraph(args.projectPath as string | undefined);
      if (typeof portableBase.isPortableStorage === 'function' && portableBase.isPortableStorage()) {
        const request = this.generationRequest.getStore()!;
        const root = resolvePath(portableBase.getProjectRoot());
        if (!request.generations.has(root)) {
          const pin = await portableBase.acquirePortableReadAsync();
          (request.portablePins ??= []).push(pin);
          request.generations.set(root, { graph: pin.graph, owned: false, references: 0, retired: false });
          this.retainRequestFacade(request, portableBase);
        }
      }
      const view = this.dataView.getStore()!;
      view.admission = catchUpAdmission;
      try {
        const graph = this.getCodeGraph(args.projectPath as string | undefined);
        const freshness = this.freshnessGraph(graph);
        const readiness = freshness.getIndexDataReadiness?.();
        const completeness = graph.getIndexCompleteness?.();
        view.graph = graph;
        view.readinessGraph = freshness;
        view.observed = readiness;
        view.legacyUnverified = completeness?.legacyUnverified === true;
        const sameProject = freshness === this.cg;
        if (readiness && (catchUpAdmission && sameProject
          ? readiness.generation >= catchUpAdmission.minimumDataGeneration
          : freshness.isIndexing?.() || completeness?.status === 'incomplete' ||
            (!view.symbolsOnly && !readiness.relationshipsReady) ||
            (!readiness.symbolsReady && (freshness.getPendingFiles?.().length ?? 0) === 0))) {
          view.readiness = readiness;
        }
        // A different project's data must not inherit this session's refresh state.
        if (!sameProject) view.admission = null;
      } catch { /* The tool's normal project error remains authoritative. */ }
      // The `path` and `pattern` properties used by codegraph_files are
      // also path-shaped — apply the same cap.
      if (args.path !== undefined) {
        const check = this.validateOptionalPath(args.path, 'path');
        if (typeof check === 'object' && check !== undefined) return check;
      }
      if (args.pattern !== undefined) {
        const check = this.validateOptionalPath(args.pattern, 'pattern');
        if (typeof check === 'object' && check !== undefined) return check;
      }
      if (args.outlineQuery !== undefined) {
        const check = this.validateString(args.outlineQuery, 'outlineQuery', 256);
        if (typeof check !== 'string') return check;
      }

      // Read tools resolve through a single result variable so cross-cutting
      // notices — worktree-index mismatch (issue #155) and per-file
      // staleness (issue #403) — can be applied in one place. status embeds
      // its own verbose worktree warning but still flows through the
      // staleness wrapper so its pending-files section stays consistent
      // with what the read tools surface.
      let result: ToolResult;
      switch (toolName) {
        case 'search':
          result = await this.handleSearch(args); break;
        case 'context':
          result = await this.handleContext(args); break;
        case 'callers':
          result = await this.handleCallers(args); break;
        case 'call_path':
          result = await this.handleCallPath(args); break;
        case 'refs':
          result = await this.handleRefs(args); break;
        case 'callees':
          result = await this.handleCallees(args); break;
        case 'impact':
          result = await this.handleImpact(args); break;
        case 'explore':
          result = await this.handleExplore(args); break;
        case 'node':
          result = await this.handleNode(args); break;
        case 'status':
          // status embeds the pending-files list as a first-class section
          // (see handleStatus), so we skip the auto-banner wrapper here to
          // avoid duplicating the same info at the top of the response.
          return await this.handleStatus(args, view.admission ?? null);
        case 'files':
          result = await this.handleFiles(args); break;
        default:
          return this.errorResult(`Unknown tool: ${toolName}`);
      }
      const withWorktree = this.withWorktreeNotice(result, args.projectPath as string | undefined);
      const effectiveAdmission = this.effectiveCatchUpAdmission(view.admission);
      const latestReadiness = view.readinessGraph?.getIndexDataReadiness?.();
      const symbolsReady = view.readiness?.symbolsReady && latestReadiness?.symbolsReady &&
        view.readiness.generation === latestReadiness.generation;
      // Project-wide refresh/readiness and legacy coverage notices live in
      // `status` and stderr rather than prepending noisy banners on every read
      // call (which causes agents on large repos to abandon CodeGraph). Inline
      // absence-claim guards (`relationshipsPending` / `legacyCoverageUnverified`)
      // and per-file staleness notes still protect accuracy where needed.
      return symbolsReady ? withWorktree : this.withStalenessNotice(
        withWorktree,
        args.projectPath as string | undefined,
        effectiveAdmission != null,
        toolName === 'explore',
      );
    } catch (err) {
      return this.errorResult(`Tool execution failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private relationshipsPending(): boolean {
    const view = this.dataView.getStore();
    const latest = view?.readinessGraph?.getIndexDataReadiness?.();
    if (view?.observed && latest && (latest.generation !== view.observed.generation ||
        (view.observed.relationshipsReady && !latest.relationshipsReady))) return true;
    const effectiveAdmission = this.effectiveCatchUpAdmission(view?.admission);
    return view?.readiness ? !view.readiness.relationshipsReady : effectiveAdmission != null;
  }

  private legacyCoverageUnverified(): boolean {
    return this.dataView.getStore()?.legacyUnverified === true;
  }

  private omitRelationshipDetails(): boolean {
    return this.dataView.getStore()?.symbolsOnly === true && this.relationshipsPending();
  }

  /**
   * Handle codegraph_search
   */
  private async handleSearch(args: Record<string, unknown>): Promise<ToolResult> {
    if (args.queries === undefined) {
      if (args.query === undefined) return this.errorResult('Provide query for one symbol or queries for a batch of 1 to 8 symbols');
      return this.handleSearchSingle(args);
    }
    if (args.query !== undefined) return this.errorResult('search cannot combine query with queries; choose single or batch mode');
    if (!Array.isArray(args.queries) || args.queries.length < 1 || args.queries.length > MCP_SEARCH_MAX_QUERIES) {
      return this.errorResult(`queries must contain 1 to ${MCP_SEARCH_MAX_QUERIES} symbol queries`);
    }

    const deferredRawEvidence: RawEvidenceSpec[] = [];
    const sections: Array<{ label: string; text: string }> = [];
    const defaults = { ...args };
    delete defaults.queries;
    for (let i = 0; i < args.queries.length; i++) {
      const raw = args.queries[i];
      const item = typeof raw === 'string'
        ? { query: raw }
        : raw && typeof raw === 'object' && !Array.isArray(raw)
          ? raw as Record<string, unknown>
          : null;
      if (!item) return this.errorResult(`queries[${i}] must be a string or query object`);
      const result = await this.handleSearchSingle({ ...defaults, ...item }, deferredRawEvidence);
      if (result.isError) return result;
      const queryLabel = typeof item.query === 'string' ? item.query : `queries[${i}]`;
      sections.push({
        label: queryLabel,
        text: `## ${queryLabel}\n\n${result.content.map((entry) => entry.text).join('\n')}`,
      });
    }

    const cg = this.getCodeGraph(args.projectPath as string | undefined);
    const evidence = await this.renderRawEvidence(cg, deferredRawEvidence);
    const deduplicatedSections = this.dedupeBatchSourceBlocks(sections);
    const out = [
      `# Batch symbol search (${args.queries.length} queries)`,
      '',
      '> Exact resolution completed for all queries; true graph misses share one raw-source fallback scan below.',
      '',
      deduplicatedSections.join('\n\n---\n\n'),
      evidence,
    ].filter(Boolean).join('\n\n');
    return this.textResult(this.truncateOutput(out));
  }

  /** Remove repeated fenced source bodies across independent batch queries. */
  private dedupeBatchSourceBlocks(sections: Array<{ label: string; text: string }>): string[] {
    const seen = new Map<string, string>();
    return sections.map(({ label, text }) => text.replace(
      /```([^\r\n]*)\r?\n([\s\S]*?)\r?\n```/g,
      (block, language: string, body: string) => {
        const key = `${language.trim().toLowerCase()}\n${body.replace(/\r\n/g, '\n').trimEnd()}`;
        const firstLabel = seen.get(key);
        if (firstLabel !== undefined) {
          return `> Identical source already included for \`${firstLabel}\`; duplicate block omitted.`;
        }
        seen.set(key, label);
        return block;
      },
    ));
  }

  private async handleSearchSingle(
    args: Record<string, unknown>,
    deferredRawEvidence?: RawEvidenceSpec[],
  ): Promise<ToolResult> {
    const queryValue = this.validateString(args.query, 'query');
    if (typeof queryValue !== 'string') return queryValue;
    const queryText = queryValue.trim();
    const fuzzyEnabled = process.env.CODEGRAPH_SEARCH_FUZZY?.trim() === '1';
    const parsedQuery = parseCallableLookup(queryText);
    const implicitSignature = parsedQuery.signature;
    const query = parsedQuery.symbol;
    const signatureValue = args.signature === undefined
      ? implicitSignature
      : this.validateString(args.signature, 'signature', 1024);
    if (signatureValue !== undefined && typeof signatureValue !== 'string') return signatureValue;
    const signature = signatureValue?.trim() || undefined;
    if (args.signature !== undefined && !signature) return this.errorResult('signature must not be blank');
    let includeCode = args.includeCode === undefined ? 'never' : args.includeCode;
    let includeCodeCorrection = '';
    if (typeof includeCode === 'string') {
      const stripped = includeCode.trim().replace(/^["']+|["']+$/g, '');
      if ((stripped === 'never' || stripped === 'if_unique') && stripped !== includeCode) {
        includeCodeCorrection = `> Automatically corrected includeCode=${JSON.stringify(includeCode)} to ${JSON.stringify(stripped)}.`;
        includeCode = stripped;
      }
    }
    if (includeCode !== 'never' && includeCode !== 'if_unique') {
      return this.errorResult('includeCode must be "never" or "if_unique"');
    }

    // Fast-fail: reject natural-language queries so the agent corrects
    // course before the FTS→LIKE→fuzzy chain wastes time on bad input.
    const nlCheck = isNaturalLanguageQuery(query);
    if (nlCheck.isNatural) {
      return this.textResult([
        includeCodeCorrection,
        `search 的每个 query 字段只接收一个符号名、限定名或可调用签名，不支持自然语言描述或附加工具参数。\n\n` +
        `收到的查询: "${query}"\n` +
        `检测到: ${nlCheck.reason}\n\n` +
        `→ includeCode 等选项必须作为独立 JSON 字段，不能拼进 query 字符串。\n` +
        `单查参数示例：{"query":"SymbolA","includeCode":"if_unique"}\n` +
        `已知 2–8 个独立符号时，使用一次 queries 批量调用，不要逐个调用：\n` +
        `{"queries":[{"query":"SymbolA"},{"query":"SymbolB"}],"includeCode":"if_unique"}\n`,
      ].filter(Boolean).join('\n\n'));
    }

    const cg = this.getCodeGraph(args.projectPath as string | undefined);
    const validatedPath = this.validateOptionalPath(args.path, 'path');
    if (validatedPath !== undefined && typeof validatedPath !== 'string') return validatedPath;
    const pathHint = validatedPath
      ? normalizePathForComparison(validatedPath) || undefined
      : undefined;
    const lineHint = typeof args.line === 'number' && Number.isInteger(args.line) && args.line > 0
      ? args.line
      : undefined;
    const kind = args.kind as string | undefined;
    const rawLimit = Number(args.limit) || 10;
    const limit = clamp(rawLimit, 1, 100);
    const kinds = kind ? [kind as NodeKind] : undefined;

    // Exact by default; only search explicitly opts into fuzzy fallback. A bare name is
    // resolved through the direct exact-name index (idx_nodes_name), NOT FTS:
    // FTS caps + BM25-ranks, so a heavily-overloaded name (tokio's `poll`,
    // 50+ defs) buries the wanted def below the fetch limit and the agent
    // Reads to find it. The direct index returns EVERY exact-name definition,
    // ranked (generated files down, definitions before declarations). Only
    // when fuzzy mode is enabled and no exact match exists do we try the
    // FTS→LIKE→edit-distance chain, flagged so the agent knows the candidates are
    // closest matches, not the queried name (no silent wrong-symbol surfacing).
    const isQualified = /[.\/]|::/.test(query);
    // Backward-compatible with small embedders/test doubles that implement
    // the pre-qualified-lookup CodeGraph surface only.
    let exactAll = typeof cg.getNodesBySymbolExact === 'function'
      ? cg.getNodesBySymbolExact(query)
      : isQualified
        ? []
        : cg.getNodesByName(query);
    let caseCorrected = false;
    if (exactAll.length === 0 && fuzzyEnabled) {
      exactAll = this.findCaseInsensitiveSymbolMatches(cg, query);
      caseCorrected = exactAll.length > 0;
    }
    const kindExact = exactAll.filter((node) => !kinds || kinds.includes(node.kind));
    const pathMatches = pathHint
      ? kindExact.filter((node) => pathContainsHint(node.filePath, pathHint))
      : kindExact;
    const pathMatched = !pathHint || pathMatches.length > 0;
    const pathFallback = Boolean(pathHint && kindExact.length > 0 && !pathMatched);
    let exact = pathHint && pathMatches.length > 0 ? pathMatches : kindExact;
    const lineSkippedForPathFallback = pathFallback && lineHint !== undefined;
    if (lineHint !== undefined && !lineSkippedForPathFallback) {
      exact = exact.filter((node) =>
        node.startLine <= lineHint && (node.endLine ?? node.startLine) >= lineHint
      );
    }
    const pathStatusNotice = pathHint && kindExact.length > 0
      ? pathMatched
        ? `> Path hint ${JSON.stringify(validatedPath)} matched ${pathMatches.length} of ${kindExact.length} exact candidate(s); that subset was ranked by path similarity.`
        : `> Path hint ${JSON.stringify(validatedPath)} matched no exact candidate; showing all ${kindExact.length} exact candidate(s) ranked by path similarity.`
      : '';
    const lineStatusNotice = lineSkippedForPathFallback
      ? `> Line hint ${lineHint} was not applied because the path hint matched no exact candidate.`
      : '';
    if (signature && exact.length > 0) {
      const signatureMatches = this.matchingNodesBySignature(exact, signature);
      if (signatureMatches.length === 0) {
        const candidates = this.rankSearchCandidatesByPath(exact, pathHint).slice(0, limit);
        const formatted = this.formatSearchResults(cg, candidates.map((node) => ({ node, score: 1.0 })));
        return this.textResult(this.truncateOutput([
          includeCodeCorrection,
          pathStatusNotice,
          lineStatusNotice,
          `> Signature hint did not match \`${signature}\`. No source was inlined and no overload was guessed.`,
          '',
          formatted,
          '',
          '> Raw-source fallback was skipped: exact structured symbol candidates already exist, so this is a signature assertion mismatch rather than a graph miss.',
          '',
          '> Copy one returned signature exactly, or use its path plus line.',
        ].join('\n')));
      }
      exact = signatureMatches;
    }
    if (exact.length > 0) {
      // Same-name source occurrences cannot resolve an unpaired indexed declaration.
      // Only a graph miss below needs a raw-source search.
      const ranked = this.rankSearchCandidatesByPath(
        this.preferContainerMatches(exact, lineHint, signature),
        pathHint,
      );
      const groups = includeCode === 'if_unique' ? this.relationshipOverloadGroups(cg, ranked, exactAll) : [];
      if (groups.length === 1) {
        const primary = this.rankExactSymbolNodes(groups[0]!)[0]!;
        const section = await this.renderImplementationGroup(cg, groups[0]!, false);
        const correctionNotice = caseCorrected
          ? `> Case-insensitive unique correction: \`${queryText}\` → \`${primary.signature ?? displaySymbol(primary)}\`.`
          : '';
        const deliveryNotice = section.contentMode === 'source'
          ? '> Unique exact result; source included in this response.'
          : section.contentMode === 'source_truncated'
            ? '> Unique exact result; source included and safely truncated to the response budget.'
          : section.contentMode === 'outline'
            ? '> Unique exact result; a structural outline was explicitly requested.'
            : section.contentMode === 'mixed'
              ? '> Unique exact result; a mixed source/outline/metadata result was included.'
              : '> Unique exact result, but indexed source was unavailable; structural metadata is included.';
        return this.textResult(this.truncateOutput([
          includeCodeCorrection,
          correctionNotice,
          pathStatusNotice,
          lineStatusNotice,
          deliveryNotice,
          '',
          section.text,
          this.formatOtherOverloadSummary(cg, query, primary),
        ].filter(Boolean).join('\n')));
      }
      const total = ranked.length;
      const capped = ranked.slice(0, limit);
      const qualifier = isQualified ? 'qualified ' : '';
      const lineNote = lineHint !== undefined && !lineSkippedForPathFallback ? ` at line ${lineHint}` : '';
      const caseNote = caseCorrected
        ? `\n\n> Case-insensitive exact-name correction applied for "${queryText}".`
        : '';
      const sourceNote = groups.length > 1
        ? this.omitRelationshipDetails()
          ? '\n\n> Multiple indexed candidates remain; use a path, line or signature to select source.'
          : `\n\n> Source was not inlined because ${groups.length} distinct logical symbols/overloads remain; use a matching path hint, line, or signature to make the target unique. A path miss keeps all exact candidates visible.`
        : '';
      const note = total > limit
        ? `\n\n> Showing ${capped.length} of ${total} exact ${qualifier}matches${lineNote}. Raise \`limit\`, provide a closer path hint, or use line/signature to see the intended symbol.`
        : '';
      const formatted = this.formatSearchResults(cg, capped.map((node) => ({ node, score: 1.0 })), ranked.slice(limit));
      return this.textResult(this.truncateOutput([
        includeCodeCorrection,
        pathStatusNotice,
        lineStatusNotice,
        formatted + caseNote + sourceNote + note,
      ].filter(Boolean).join('\n\n')));
    }

    if (!fuzzyEnabled) {
      // A kind/line constraint can exclude an indexed exact symbol. That is
      // not a graph miss and must not trigger an absence scan or suggestions.
      if (exactAll.length > 0) {
        return this.textResult([
          includeCodeCorrection,
          pathStatusNotice,
          lineStatusNotice,
          `No exact matches for "${query}" satisfy the requested kind/line constraints.`,
        ].filter(Boolean).join('\n\n'));
      }
      const needle = this.rawEvidenceNeedle(query);
      const evidence = needle
        ? await this.renderSearchRawEvidence(cg, [{ label: queryText, needle }], deferredRawEvidence)
        : '';
      return this.textResult([
        includeCodeCorrection,
        `No exact, case-sensitive match found in the indexed graph for "${query}".`,
        evidence,
      ].filter(Boolean).join('\n\n'));
    }

    // A qualified query is already an explicit disambiguation request. Never
    // silently degrade it to an unrelated fuzzy symbol.
    if (isQualified) {
      const ownerRecovery = await this.renderQualifiedOwnerRecovery(
        cg,
        queryText,
        query,
        kinds,
        pathHint,
        validatedPath,
        lineHint,
        signature,
        limit,
        includeCode === 'if_unique',
      );
      if (ownerRecovery) {
        return this.textResult(this.truncateOutput([includeCodeCorrection, ownerRecovery].filter(Boolean).join('\n\n')));
      }
      const needle = this.rawEvidenceNeedle(query);
      const evidence = needle
        ? await this.renderSearchRawEvidence(cg, [{ label: queryText, needle }], deferredRawEvidence)
        : '';
      return this.textResult([includeCodeCorrection, `No results found in the indexed graph for "${query}"`, evidence].filter(Boolean).join('\n\n'));
    }

    // No exact bare-name match — fuzzy fallback, visibly labelled.
    const fuzzy = cg.searchNodes(query, {
      limit,
      kinds,
      line: pathHint ? undefined : lineHint,
      pathHint,
    });
    if (fuzzy.length === 0) {
      const needle = this.rawEvidenceNeedle(query);
      const evidence = needle
        ? await this.renderSearchRawEvidence(cg, [{ label: queryText, needle }], deferredRawEvidence)
        : '';
      return this.textResult([includeCodeCorrection, `No results found in the indexed graph for "${query}"`, evidence].filter(Boolean).join('\n\n'));
    }
    const pathRankingNote = pathHint
      ? `\n> Path hint ${JSON.stringify(validatedPath)} was used as a secondary ranking signal; it did not filter fuzzy candidates.`
      : '';
    const note = `\n\n> ⚠️ No exact match for "${query}". Showing closest matches:${pathRankingNote}`;
    const formatted = this.formatSearchResults(cg, this.rankSearchResults(fuzzy, pathHint));
    const needle = exactAll.length === 0 ? this.rawEvidenceNeedle(query) : undefined;
    const evidence = needle
      ? await this.renderSearchRawEvidence(cg, [{ label: `exact identifier behind fuzzy results: ${queryText}`, needle }], deferredRawEvidence)
      : '';
    return this.textResult(this.truncateOutput([
      includeCodeCorrection,
      note + '\n' + formatted,
      evidence,
    ].filter(Boolean).join('\n\n')));
  }

  /**
   * Exact, bounded multi-symbol context for implementation tasks whose target
   * symbols are already named. This avoids N separate codegraph_node calls and
   * deliberately omits repetitive relation trails unless explicitly requested.
   */
  private async handleContext(args: Record<string, unknown>): Promise<ToolResult> {
    const corrections: string[] = [];
    const expand = args.expand === undefined ? 'declaration_definition' : args.expand;
    if (expand !== 'declaration_definition' && expand !== 'none') {
      return this.errorResult('expand must be "declaration_definition" or "none"');
    }
    const expectedMissing: string[] = [];
    if (args.expectedMissing !== undefined) {
      if (!Array.isArray(args.expectedMissing) || args.expectedMissing.length < 1 ||
          args.expectedMissing.length > MCP_CONTEXT_MAX_EXPECTED_MISSING) {
        return this.errorResult(`expectedMissing must contain 1 to ${MCP_CONTEXT_MAX_EXPECTED_MISSING} exact identifiers`);
      }
      for (let i = 0; i < args.expectedMissing.length; i++) {
        const value = this.validateString(args.expectedMissing[i], `expectedMissing[${i}]`, 256);
        if (typeof value !== 'string') return value;
        const identifier = value.trim();
        if (!identifier) return this.errorResult(`expectedMissing[${i}] must not be blank`);
        if (!isExactSymbolLookup(identifier)) {
          return this.errorResult(`expectedMissing[${i}] must be an exact identifier, qualified name, or callable signature`);
        }
        expectedMissing.push(identifier);
      }
    }
    let rawTargetsValue = args.targets;
    if (typeof rawTargetsValue === 'string') {
      if (rawTargetsValue.length > 32_000) {
        return this.errorResult('targets JSON string is too long');
      }
      const source = rawTargetsValue.trim();
      let parsed: unknown;
      let repaired = false;
      try {
        parsed = JSON.parse(source);
      } catch {
        // Common tool-serialization typo observed in OpenCode/GLM output:
        // `[{"file":"x", offset":1}]`. Repair only an unquoted identifier
        // key that still has its closing quote, then require valid JSON.
        const repairedSource = source.replace(
          /([,{]\s*)([A-Za-z_$][\w$]*)"\s*:/g,
          '$1"$2":',
        );
        if (repairedSource !== source) {
          try {
            parsed = JSON.parse(repairedSource);
            repaired = true;
          } catch { /* handled below */ }
        }
      }
      if (!Array.isArray(parsed)) {
        return this.errorResult('targets must be an array of 1 to 8 precise symbol or file objects; a JSON string is accepted only when it decodes to that array');
      }
      rawTargetsValue = parsed;
      corrections.push(repaired
        ? 'parsed JSON-stringified targets and repaired a missing opening quote on an object key'
        : 'parsed JSON-stringified targets');
    }
    if (!Array.isArray(rawTargetsValue)) {
      return this.errorResult('targets must be an array of 1 to 8 precise symbol or file objects');
    }
    const rawTargets = rawTargetsValue;
    if (rawTargets.length < 1 || rawTargets.length > MCP_CONTEXT_MAX_TARGETS) {
      return this.errorResult(`targets must contain 1 to ${MCP_CONTEXT_MAX_TARGETS} precise requests`);
    }

    const targets: ContextTarget[] = [];
    for (let i = 0; i < rawTargets.length; i++) {
      const raw = rawTargets[i];
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return this.errorResult(`targets[${i}] must be an object`);
      }
      const target = raw as Record<string, unknown>;
      const file = this.validateOptionalPath(target.file, `targets[${i}].file`);
      if (file !== undefined && typeof file !== 'string') return file;
      if (typeof file === 'string' && file.trim().length === 0) {
        return this.errorResult(`targets[${i}].file must not be blank`);
      }
      const symbolValue = target.symbol === undefined
        ? undefined
        : this.validateString(target.symbol, `targets[${i}].symbol`, 512);
      if (symbolValue !== undefined && typeof symbolValue !== 'string') return symbolValue;
      const symbolText = symbolValue?.trim() || '';

      if (target.offset !== undefined || target.limit !== undefined) {
        return this.errorResult(
          `targets[${i}] does not support plain file windows (offset/limit); use native Read for known line ranges, ` +
          'or pass a symbol, container members, { file, symbols }, { file, text }, or { file, symbolsOnly: true }.',
        );
      }
      if (symbolText) {
        if (target.text !== undefined ||
            target.texts !== undefined || target.symbols !== undefined ||
            target.contextLines !== undefined || target.maxMatches !== undefined ||
            target.symbolsOnly !== undefined || target.outlineQuery !== undefined ||
            target.outlineQueries !== undefined || target.outlineLimit !== undefined) {
          return this.errorResult(`targets[${i}] mixes symbol mode with file/text mode`);
        }
        if (target.line !== undefined &&
            (typeof target.line !== 'number' || !Number.isInteger(target.line) || target.line < 1)) {
          return this.errorResult(`targets[${i}].line must be a positive integer`);
        }
        const parsedSymbol = parseCallableLookup(symbolText);
        const implicitSignature = parsedSymbol.signature;
        const symbol = parsedSymbol.symbol;
        const signature = target.signature === undefined
          ? implicitSignature
          : this.validateString(target.signature, `targets[${i}].signature`, 1024);
        if (signature !== undefined && typeof signature !== 'string') return signature;
        if (typeof signature === 'string' && signature.trim().length === 0) {
          return this.errorResult(`targets[${i}].signature must not be blank`);
        }
        let members: string[] | undefined;
        if (target.members !== undefined) {
          if (!Array.isArray(target.members) || target.members.length < 1 || target.members.length > MCP_CONTEXT_MAX_MEMBERS) {
            return this.errorResult(`targets[${i}].members must contain 1 to ${MCP_CONTEXT_MAX_MEMBERS} names`);
          }
          members = [];
          for (let j = 0; j < target.members.length; j++) {
            const member = this.validateString(target.members[j], `targets[${i}].members[${j}]`, 256);
            if (typeof member !== 'string') return member;
            if (!member.trim()) return this.errorResult(`targets[${i}].members[${j}] must not be blank`);
            members.push(member.trim());
          }
        }
        targets.push({
          mode: 'symbol',
          symbol,
          file: file?.trim() || undefined,
          line: target.line as number | undefined,
          signature: signature?.trim() || undefined,
          members,
        });
        continue;
      }

      const fileText = file?.trim();
      if (!fileText) return this.errorResult(`targets[${i}] requires either symbol or file`);
      if (target.signature !== undefined || target.line !== undefined || target.members !== undefined) {
        return this.errorResult(`targets[${i}] uses symbol-only hints without a symbol`);
      }
      if (target.symbolsOnly !== undefined && typeof target.symbolsOnly !== 'boolean') {
        return this.errorResult(`targets[${i}].symbolsOnly must be a boolean`);
      }
      const outlineQueries: string[] = [];
      if (target.outlineQuery !== undefined) {
        const value = this.validateString(target.outlineQuery, `targets[${i}].outlineQuery`, 256);
        if (typeof value !== 'string') return value;
        for (const token of value.split('|').map((part) => part.trim()).filter(Boolean)) {
          if (!outlineQueries.includes(token)) outlineQueries.push(token);
        }
      }
      if (target.outlineQueries !== undefined) {
        if (!Array.isArray(target.outlineQueries) || target.outlineQueries.length < 1 || target.outlineQueries.length > 8) {
          return this.errorResult(`targets[${i}].outlineQueries must contain 1 to 8 filters`);
        }
        for (let j = 0; j < target.outlineQueries.length; j++) {
          const value = this.validateString(target.outlineQueries[j], `targets[${i}].outlineQueries[${j}]`, 256);
          if (typeof value !== 'string') return value;
          const token = value.trim();
          if (!token) return this.errorResult(`targets[${i}].outlineQueries[${j}] must not be blank`);
          if (!outlineQueries.includes(token)) outlineQueries.push(token);
        }
      }
      if (outlineQueries.length > 8) return this.errorResult(`targets[${i}] has more than 8 outline filters after expanding outlineQuery OR terms`);
      if (target.outlineLimit !== undefined &&
          (typeof target.outlineLimit !== 'number' || !Number.isInteger(target.outlineLimit) || target.outlineLimit < 1)) {
        return this.errorResult(`targets[${i}].outlineLimit must be a positive integer`);
      }
      let symbols: Array<{ symbol: string; signature?: string }> | undefined;
      if (target.symbols !== undefined) {
        if (!Array.isArray(target.symbols) || target.symbols.length < 1 || target.symbols.length > MCP_CONTEXT_MAX_FILE_SYMBOLS) {
          return this.errorResult(`targets[${i}].symbols must contain 1 to ${MCP_CONTEXT_MAX_FILE_SYMBOLS} exact names or signatures`);
        }
        symbols = [];
        for (let j = 0; j < target.symbols.length; j++) {
          const value = this.validateString(target.symbols[j], `targets[${i}].symbols[${j}]`, 1024);
          if (typeof value !== 'string') return value;
          const text = value.trim();
          if (!text) return this.errorResult(`targets[${i}].symbols[${j}] must not be blank`);
          const parsed = parseCallableLookup(text);
          if (!isExactSymbolLookup(text)) {
            return this.errorResult(`targets[${i}].symbols[${j}] must be an exact symbol name or callable signature, not natural language`);
          }
          symbols.push({ symbol: parsed.symbol, signature: parsed.signature });
        }
      }
      const textValue = target.text === undefined
        ? undefined
        : this.validateString(target.text, `targets[${i}].text`, 1024);
      if (textValue !== undefined && typeof textValue !== 'string') return textValue;
      const text = textValue?.trim() || undefined;
      let texts: string[] | undefined;
      if (target.texts !== undefined) {
        if (!Array.isArray(target.texts) || target.texts.length < 1 || target.texts.length > MCP_CONTEXT_MAX_FILE_TEXTS) {
          return this.errorResult(`targets[${i}].texts must contain 1 to ${MCP_CONTEXT_MAX_FILE_TEXTS} literals`);
        }
        if (text) return this.errorResult(`targets[${i}] cannot combine text with texts`);
        texts = [];
        for (let j = 0; j < target.texts.length; j++) {
          const value = this.validateString(target.texts[j], `targets[${i}].texts[${j}]`, 1024);
          if (typeof value !== 'string') return value;
          const literal = value.trim();
          if (!literal) return this.errorResult(`targets[${i}].texts[${j}] must not be blank`);
          texts.push(literal);
        }
      }
      const hasManifest = Boolean(symbols?.length || texts?.length);
      const requestedOutline = target.symbolsOnly === true || outlineQueries.length > 0 || target.outlineLimit !== undefined;
      if (requestedOutline && (text || hasManifest)) {
        return this.errorResult(`targets[${i}] cannot combine outline controls with symbols/text mode`);
      }
      const outline = requestedOutline || (!text && !hasManifest);
      if (outline && !requestedOutline) corrections.push(`targets[${i}]: treated bare file as a compact symbol outline`);
      if (outline && requestedOutline && target.symbolsOnly !== true) corrections.push(`targets[${i}]: inferred symbolsOnly=true from outline filters/limit`);
      if (target.contextLines !== undefined &&
          (typeof target.contextLines !== 'number' || !Number.isInteger(target.contextLines) || target.contextLines < 0)) {
        return this.errorResult(`targets[${i}].contextLines must be a non-negative integer`);
      }
      if (target.maxMatches !== undefined &&
          (typeof target.maxMatches !== 'number' || !Number.isInteger(target.maxMatches) || target.maxMatches < 1)) {
        return this.errorResult(`targets[${i}].maxMatches must be a positive integer`);
      }
      targets.push({
        mode: 'file',
        file: fileText,
        outline,
        outlineQueries: outlineQueries.length > 0 ? outlineQueries : undefined,
        outlineLimit: target.outlineLimit === undefined
          ? undefined
          : clamp(target.outlineLimit as number, 1, MCP_NODE_MAX_OUTLINE_SYMBOLS),
        symbols,
        texts,
        text,
        contextLines: clamp((target.contextLines as number | undefined) ?? 20, 0, MCP_CONTEXT_MAX_TEXT_CONTEXT_LINES),
        maxMatches: clamp((target.maxMatches as number | undefined) ?? 1, 1, MCP_CONTEXT_MAX_TEXT_MATCHES),
      });
    }

    const outlineTargets = targets.filter((target): target is ContextFileTarget =>
      target.mode === 'file' && target.outline
    );
    if (outlineTargets.length > 0) {
      const perFileLimit = clamp(
        Math.floor(MCP_CONTEXT_MAX_OUTLINE_SYMBOLS_TOTAL / outlineTargets.length),
        8,
        MCP_CONTEXT_MAX_OUTLINE_SYMBOLS_PER_FILE,
      );
      for (const target of outlineTargets) {
        target.outlineLimit = Math.min(target.outlineLimit ?? perFileLimit, perFileLimit);
      }
    }

    const cg = this.getCodeGraph(args.projectPath as string | undefined);
    const includeRelations = args.includeRelations === true;
    const sectionCandidates: ContextSectionCandidate[] = [];
    const misses: string[] = [];
    const rawEvidenceSpecs: RawEvidenceSpec[] = [];
    const fileRanges = new Map<string, { file: ResolvedIndexedFile; ranges: ContextFileRange[]; targetIndexes: Set<number> }>();
    const resolvedTargets = new Set<number>();
    const addNodeRange = (node: Node, label: string, targetIndex: number) => {
      if (CONFIG_LEAF_LANGUAGES.has(node.language)) return;
      const file: ResolvedIndexedFile = { path: node.filePath, language: node.language };
      const entry = fileRanges.get(file.path) ?? { file, ranges: [], targetIndexes: new Set<number>() };
      entry.ranges.push({ start: node.startLine, end: node.endLine, labels: [label] });
      entry.targetIndexes.add(targetIndex);
      fileRanges.set(file.path, entry);
    };
    for (const expected of expectedMissing) {
      const parsed = parseCallableLookup(expected);
      const exact = typeof cg.getNodesBySymbolExact === 'function'
        ? cg.getNodesBySymbolExact(parsed.symbol)
        : cg.getNodesByName(parsed.symbol);
      if (exact.length > 0) {
        misses.push(`- expected-new \`${expected}\`: already exists as ${exact.length} indexed symbol node(s)`);
      }
      const needle = this.rawEvidenceNeedle(parsed.symbol);
      if (needle) rawEvidenceSpecs.push({ label: `expected-new: ${expected}`, needle });
    }

    for (let targetIndex = 0; targetIndex < targets.length; targetIndex++) {
      const target = targets[targetIndex]!;
      if (target.mode === 'file') {
        const resolved = this.resolveIndexedFile(cg, target.file);
        if ('result' in resolved) {
          misses.push(`- file \`${target.file}\`: ${resolved.result}`);
          continue;
        }
        if (target.outline) {
          const outlineResult = await this.handleFileView(cg, resolved.file.path, {
            symbolsOnly: true,
            outlineLimit: target.outlineLimit,
            outlineQueries: target.outlineQueries,
            notice: '> Automatically converted bare file target to a compact symbol outline.',
          }, resolved.file);
          const section = outlineResult.content.map((item) => item.text).join('\n');
          sectionCandidates.push({
            label: `outline \`${resolved.file.path}\``,
            section,
            estimatedChars: section.length,
            targetIndexes: new Set([targetIndex]),
            file: resolved.file,
          });
          resolvedTargets.add(targetIndex);
          continue;
        }
        let resolvedAnyManifestItem = false;
        if (target.symbols?.length) {
          for (const wanted of target.symbols) {
            const allMatches = typeof cg.getNodesBySymbolExact === 'function'
              ? cg.getNodesBySymbolExact(wanted.symbol)
              : cg.getNodesByName(wanted.symbol);
            if (allMatches.length === 0) {
              const label = wanted.signature ?? wanted.symbol;
              misses.push(`- symbol \`${label}\` expected in ${resolved.file.path}: not found in the graph`);
              const needle = this.rawEvidenceNeedle(wanted.symbol);
              if (needle) rawEvidenceSpecs.push({ label, needle, path: resolved.file.path });
              continue;
            }
            const narrowed = this.narrowSymbolMatches(allMatches, resolved.file.path, undefined);
            if (!narrowed.fileMatched) {
              const label = wanted.signature ?? wanted.symbol;
              misses.push(`- symbol \`${label}\`: exact candidates exist, but none in ${resolved.file.path}`);
              const needle = this.rawEvidenceNeedle(wanted.symbol);
              if (needle) rawEvidenceSpecs.push({ label, needle, path: resolved.file.path });
              continue;
            }
            let selected = this.preferContainerMatches(narrowed.matches, undefined, wanted.signature);
            selected = this.narrowMatchesBySignature(selected, wanted.signature);
            if (selected.length === 0) {
              const label = wanted.signature ?? wanted.symbol;
              misses.push(`- symbol \`${label}\` in ${resolved.file.path}: signature did not match any exact candidate`);
              const needle = this.rawEvidenceNeedle(wanted.symbol);
              if (needle) rawEvidenceSpecs.push({ label, needle, path: resolved.file.path });
              continue;
            }
            const expanded = expand === 'declaration_definition'
              ? this.relationshipOverloadGroups(cg, selected, allMatches).flat()
              : selected;
            if (expanded.some((node) =>
              node.isDeclaration === true && cppOverloadKey(node) !== null &&
              this.indexedDefinitionForDeclaration(cg, node) === null
            )) {
              const needle = this.rawEvidenceNeedle(wanted.symbol);
              if (needle) rawEvidenceSpecs.push({
                label: `declaration-only: ${wanted.signature ?? wanted.symbol}`,
                needle,
                purpose: 'declaration_only',
              });
            }
            const seen = new Set<string>();
            for (const node of expanded) {
              if (seen.has(node.id)) continue;
              seen.add(node.id);
              addNodeRange(node, `manifest symbol: ${wanted.signature ?? wanted.symbol}`, targetIndex);
            }
            resolvedAnyManifestItem = true;
          }
        }
        const requestedTexts = target.texts ?? (target.text ? [target.text] : []);
        if (requestedTexts.length === 0) {
          if (resolvedAnyManifestItem) resolvedTargets.add(targetIndex);
          continue;
        }
        if (CONFIG_LEAF_LANGUAGES.has(resolved.file.language)) {
          misses.push(`- file \`${resolved.file.path}\`: configuration/data values are withheld; read it directly only if a value is required`);
          if (resolvedAnyManifestItem) resolvedTargets.add(targetIndex);
          continue;
        }
        const abs = validatePathWithinRoot(cg.getProjectRoot(), resolved.file.path);
        let content: string | null = null;
        if (abs) {
          try { content = readSourceFileSync(abs); } catch { content = null; }
        }
        if (content === null) {
          misses.push(`- file \`${resolved.file.path}\`: current source could not be read`);
          if (resolvedAnyManifestItem) resolvedTargets.add(targetIndex);
          continue;
        }
        const lines = content.split('\n');
        const ranges: ContextFileRange[] = [];
        for (const wanted of requestedTexts) {
          const matched: number[] = [];
          for (let line = 0; line < lines.length && matched.length < target.maxMatches; line++) {
            if (lines[line]!.includes(wanted)) matched.push(line + 1);
          }
          if (matched.length === 0) {
            misses.push(`- text \`${wanted}\` in ${resolved.file.path}: CONFIRMED_ABSENT in the complete current file`);
            continue;
          }
          for (const line of matched) {
            ranges.push({
              start: Math.max(1, line - target.contextLines),
              end: Math.min(lines.length, line + target.contextLines),
              labels: [`text: ${wanted}`],
            });
          }
        }
        if (ranges.length > 0) {
          const entry = fileRanges.get(resolved.file.path) ?? { file: resolved.file, ranges: [], targetIndexes: new Set<number>() };
          entry.ranges.push(...ranges);
          entry.targetIndexes.add(targetIndex);
          fileRanges.set(resolved.file.path, entry);
          resolvedAnyManifestItem = true;
        }
        if (resolvedAnyManifestItem) resolvedTargets.add(targetIndex);
        continue;
      }

      const allMatches = this.findSymbolMatches(cg, target.symbol);
      let matches = allMatches;
      const narrowed = this.narrowSymbolMatches(matches, target.file, target.line);
      matches = narrowed.matches;
      matches = this.preferContainerMatches(matches, target.line, target.signature);
      matches = this.narrowMatchesBySignature(matches, target.signature);
      if (matches.length === 0) {
        misses.push(`- \`${target.symbol}\`${target.file ? ` in ${target.file}` : ''}: not found`);
        const needle = this.rawEvidenceNeedle(target.symbol);
        if (needle) rawEvidenceSpecs.push({ label: target.signature ?? target.symbol, needle, path: target.file });
        continue;
      }

      if (target.members?.length) {
        // A full C/C++ class definition and its forward declarations share the
        // same exact symbol/qualified name. Member focus needs the definition's
        // containment range, so select it automatically when it is the only
        // concrete container. Keep true multiple definitions ambiguous.
        if (narrowed.fileMatched && narrowed.lineMatched && matches.length > 1) {
          const concreteContainers = matches.filter((node) =>
            CONTAINER_NODE_KINDS.has(node.kind) && node.isDeclaration !== true
          );
          if (concreteContainers.length === 1) matches = concreteContainers;
        }
        if (matches.length !== 1 || !CONTAINER_NODE_KINDS.has(matches[0]!.kind)) {
          misses.push(`- \`${target.symbol}\` members: container target is not unique`);
          continue;
        }
        const container = matches[0]!;
        const fileNodes = cg.getNodesInFile(container.filePath).filter((node) =>
          node.id !== container.id &&
          node.startLine >= container.startLine && node.endLine <= container.endLine
        );
        const missingMembers: string[] = [];
        let foundAnyMember = false;
        for (const wanted of target.members) {
          let localMatches = fileNodes.filter((node) => node.name === wanted);
          let corrected = false;
          if (localMatches.length === 0) {
            const insensitive = fileNodes.filter((node) => node.name.toLowerCase() === wanted.toLowerCase());
            if (insensitive.length > 0) {
              localMatches = insensitive;
              corrected = true;
            }
          }
          if (localMatches.length === 0) {
            missingMembers.push(wanted);
            const needle = this.rawEvidenceNeedle(wanted);
            if (needle) rawEvidenceSpecs.push({
              label: `${displaySymbol(container)}::${wanted}`,
              needle,
              path: target.file,
            });
            continue;
          }

          // Include out-of-line definitions that belong to the declarations in
          // this container. This is the key C++ call-saving path: one member
          // target returns the header declaration and .cpp implementation.
          const actualNames = [...new Set(localMatches.map((node) => node.name))];
          const memberMatches = [...localMatches];
          const selectedIds = new Set(memberMatches.map((node) => node.id));
          for (const actualName of actualNames) {
            for (const candidate of this.findSymbolMatches(cg, actualName)) {
              const sameQualifiedMember = localMatches.some((local) =>
                (candidate.language === 'cpp' && local.language === 'cpp'
                  ? cppCallableOwnersMatch(candidate, local)
                  : candidate.filePath === local.filePath && candidate.qualifiedName === local.qualifiedName)
              );
              if (sameQualifiedMember && !selectedIds.has(candidate.id)) {
                selectedIds.add(candidate.id);
                memberMatches.push(candidate);
              }
            }
          }

          if (memberMatches.some((node) =>
            node.isDeclaration === true && cppOverloadKey(node) !== null &&
            this.indexedDefinitionForDeclaration(cg, node) === null
          )) {
            const needle = this.rawEvidenceNeedle(wanted);
            if (needle) rawEvidenceSpecs.push({
              label: `declaration-only: ${displaySymbol(container)}::${wanted}`,
              needle,
              purpose: 'declaration_only',
            });
          }

          for (const member of memberMatches) {
            if (CONFIG_LEAF_LANGUAGES.has(member.language)) continue;
            const file: ResolvedIndexedFile = { path: member.filePath, language: member.language };
            const entry = fileRanges.get(file.path) ?? { file, ranges: [], targetIndexes: new Set<number>() };
            if (member.filePath === container.filePath) {
              const accessLine = this.findCppAccessBoundaryLine(cg, container, member.startLine);
              if (accessLine !== undefined) {
                entry.ranges.push({
                  start: accessLine,
                  end: accessLine,
                  labels: [`access boundary for member: ${wanted}`],
                });
              }
            }
            entry.ranges.push({
              start: Math.max(1, member.startLine - MCP_CONTEXT_MEMBER_NEIGHBOR_LINES),
              end: member.endLine + MCP_CONTEXT_MEMBER_NEIGHBOR_LINES,
              labels: [`member: ${wanted}${corrected ? ` → ${member.name}` : ''}; includes edit-ready comments/neighbors`],
            });
            entry.targetIndexes.add(targetIndex);
            fileRanges.set(file.path, entry);
            foundAnyMember = true;
          }
        }
        if (!foundAnyMember) {
          misses.push(`- \`${target.symbol}\` members: none found (${missingMembers.join(', ')})`);
          continue;
        }
        if (missingMembers.length > 0) misses.push(`- \`${target.symbol}\` members not found: ${missingMembers.join(', ')}`);
        resolvedTargets.add(targetIndex);
        continue;
      }

      let section: string;
      if (matches.some((node) =>
        node.isDeclaration === true && cppOverloadKey(node) !== null &&
        this.indexedDefinitionForDeclaration(cg, node) === null
      )) {
        const needle = this.rawEvidenceNeedle(target.symbol);
        if (needle) rawEvidenceSpecs.push({
          label: `declaration-only: ${target.signature ?? target.symbol}`,
          needle,
          purpose: 'declaration_only',
        });
      }
      const overloadGroups = this.relationshipOverloadGroups(cg, matches, allMatches);
      if (overloadGroups.length === 1) {
        const selected = this.rankExactSymbolNodes(overloadGroups[0]!)[0]!;
        const implementation = await this.renderImplementationGroup(cg, overloadGroups[0]!, includeRelations);
        section = [
          implementation.text,
          this.formatOtherOverloadSummary(cg, target.symbol, selected),
        ].filter(Boolean).join('\n\n');
      } else {
        section = await this.renderContextOverloads(cg, target.symbol, matches, includeRelations);
      }
      const hintWarning = this.formatSymbolHintWarning(target.symbol, narrowed);
      if (hintWarning) section = `${hintWarning}\n\n${section}`;
      const estimatedChars = section.length;
      if (section.length > MCP_CONTEXT_MAX_CHARS_PER_TARGET) {
        section = this.truncateAtLine(section, MCP_CONTEXT_MAX_CHARS_PER_TARGET) +
          '\n\n... (target truncated; omitted overload locations are listed above when space permits; use `signature` or `file`/`line` only if the missing body is required)';
      }
      sectionCandidates.push({
        label: `symbol \`${target.symbol}\``,
        section,
        estimatedChars,
        targetIndexes: new Set([targetIndex]),
      });
      resolvedTargets.add(targetIndex);
    }

    for (const entry of fileRanges.values()) {
      let section = this.renderContextFileRanges(cg, entry.file, entry.ranges);
      const estimatedChars = section.length;
      if (section.length > MCP_CONTEXT_MAX_CHARS_PER_TARGET * 1.5) {
        section = this.truncateAtLine(section, Math.floor(MCP_CONTEXT_MAX_CHARS_PER_TARGET * 1.5)) +
          '\n\n... (precise file batch truncated by the per-file budget; narrow only the missing range or use native Read)';
      }
      sectionCandidates.push({
        label: `file \`${entry.file.path}\``,
        section,
        estimatedChars,
        targetIndexes: new Set(entry.targetIndexes),
        file: entry.file,
        ranges: entry.ranges,
      });
    }

    const estimatedOutputChars = sectionCandidates.reduce((total, candidate) => total + candidate.estimatedChars, 0) +
      Math.max(0, sectionCandidates.length - 1) * 7;
    const evidenceText = await this.renderRawEvidence(cg, rawEvidenceSpecs);
    const manifestDriven = expectedMissing.length > 0 || targets.some((target) =>
      (target.mode === 'file' && Boolean(target.symbols?.length || target.texts?.length)) ||
      (target.mode === 'symbol' && Boolean(target.members?.length))
    );
    let renderedCandidates = sectionCandidates;
    let omittedCandidates: ContextSectionCandidate[] = [];
    if (sectionCandidates.length > 0 &&
        estimatedOutputChars + evidenceText.length > MCP_CONTEXT_MAX_OUTPUT_CHARS) {
      if (!manifestDriven) {
        const preflight = this.renderContextPreflight(
          cg,
          sectionCandidates,
          estimatedOutputChars + evidenceText.length,
          corrections,
          misses,
        );
        return this.textResult([preflight, evidenceText].filter(Boolean).join('\n\n'));
      }
      const sourceBudget = Math.max(8_000, MCP_CONTEXT_MAX_OUTPUT_CHARS - evidenceText.length - 2_000);
      const kept: ContextSectionCandidate[] = [];
      const omitted: ContextSectionCandidate[] = [];
      let used = 0;
      for (const candidate of sectionCandidates) {
        const cost = candidate.section.length + (kept.length > 0 ? 7 : 0);
        if (kept.length === 0 || used + cost <= sourceBudget) {
          kept.push(candidate);
          used += cost;
        } else {
          omitted.push(candidate);
        }
      }
      renderedCandidates = kept;
      omittedCandidates = omitted;
    }
    const sections = renderedCandidates.map((candidate) => candidate.section);

    const out: string[] = [
      `${manifestDriven ? '# Manifest-driven implementation context' : '# Precise implementation context'} (${resolvedTargets.size}/${targets.length} targets resolved)`,
      '',
      sections.join('\n\n---\n\n'),
    ];
    if (omittedCandidates.length > 0) {
      out.push('', '## Complete sections omitted by output budget');
      for (const candidate of omittedCandidates) {
        out.push(`- ${candidate.label}: about ${candidate.section.length} rendered characters`);
      }
      out.push('', '> The sections above are complete. Request the omitted labels together in the next `targets` array.');
    }
    if (misses.length > 0) out.push('', '## Unresolved / omitted targets', ...misses);
    if (corrections.length > 0) {
      out.push('', `> Automatically corrected: ${corrections.join('; ')}.`);
    }
    if (evidenceText) out.push('', evidenceText);
    out.push(
      '',
      includeRelations
        ? '> Source and requested relation trails are included above. Merged file ranges are current on-disk source.'
        : '> Exact symbols and merged file ranges are included above without repetitive dependency metadata.',
    );
    return this.textResult(out.join('\n'));
  }

  /**
   * Bounded batch literal search over the set of indexed source files. This is
   * intentionally not regex search: literal matching is predictable, cheap,
   * and covers the macros/strings/registrations that AST symbol search cannot.
   */
  /**
   * Handle call_path
   */
  private async handleCallPath(args: Record<string, unknown>): Promise<ToolResult> {
    const parseEndpoint = (value: unknown, field: 'from' | 'to'): Record<string, unknown> | ToolResult => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return this.errorResult(`${field} must be an object containing an exact symbol and optional file/line/signature.`);
      }
      const endpoint = value as Record<string, unknown>;
      if (Object.keys(endpoint).some(key => !['symbol', 'file', 'line', 'signature'].includes(key))) {
        return this.errorResult(`${field} accepts only symbol, file, line, signature.`);
      }
      return endpoint;
    };
    const from = parseEndpoint(args.from, 'from');
    if ('content' in from) return from as ToolResult;
    const to = parseEndpoint(args.to, 'to');
    if ('content' in to) return to as ToolResult;

    const cg = this.getCodeGraph(args.projectPath as string | undefined);
    // call_path uses strict owner assertions and never scans raw text on endpoint misses.
    const start = await this.resolveRelationshipTarget(cg, from, 'call_path');
    const unresolved = (endpoint: 'from' | 'to', result: ToolResult) => {
      const detail = result.content.map(c => c.text).join('\n');
      const hint = endpoint === 'from'
        ? 'MCP: set file/line/signature inside from. CLI: use --from-file/--from-line/--from-signature.'
        : 'MCP: set file/line/signature inside to. CLI: use --to-file/--to-line/--to-signature.';
      return this.callPathResponse('调用路径端点未确定 (' + endpoint + ')\n\n' + detail + '\n' + hint,
        { status: 'PATH_ENDPOINT_UNRESOLVED', endpoint, message: detail, hint });
    };
    if ('result' in start) return unresolved('from', start.result);
    const end = await this.resolveRelationshipTarget(cg, to, 'call_path');
    if ('result' in end) return unresolved('to', end.result);
    if ([...start.target.nodes, ...end.target.nodes].some(n => !['function', 'method'].includes(n.kind))) {
      return this.callPathResponse('调用路径端点未确定：起点和终点必须是函数或方法。',
        { status: 'PATH_ENDPOINT_UNRESOLVED', reason: 'non_callable_endpoint' });
    }
    const result = findCallPath(cg, start.target.nodes, end.target.nodes,
      (a, b) => this.sameRelationshipOverload(cg, a, b));
    if (result.status === 'not_found' && (this.relationshipsPending() || this.legacyCoverageUnverified())) {
      result.status = 'incomplete';
      result.reason = 'relationship_coverage_unverified';
    }

    const formatted = formatCallPath(result, start.target.primary, end.target.primary);
    return this.callPathResponse(formatted.text, formatted.json);
  }

  private callPathResponse(text: string, data: Record<string, unknown>): ToolResult {
    return {
      ...this.textResult(text),
      ...(this.exploreSession.getStore()?.transport === 'cli' ? { structuredContent: data } : {}),
    };
  }

  /**
   * Handle callers
   */
  private async handleCallers(args: Record<string, unknown>): Promise<ToolResult> {
    if (args.from !== undefined) {
      return this.errorResult('callers does not accept `from`; use `call_path` with `from` and `to` endpoints instead.');
    }
    const cg = this.getCodeGraph(args.projectPath as string | undefined);
    const limit = clamp((args.limit as number) || 20, 1, 100);
    const resolved = await this.resolveRelationshipTarget(cg, args, 'callers');
    if ('result' in resolved) return resolved.result;
    const { target } = resolved;

    // A declaration and its matching definition represent one logical
    // overload. Virtual/override dispatch can attach real call sites to the
    // base endpoint while the user asks for the derived implementation, so
    // walk only explicit synthesized-dispatch links for the same overload.
    const dispatchNodes = this.relationshipDispatchFamily(cg, target.nodes);
    const dispatchIds = new Set(dispatchNodes.map((node) => node.id));
    const callerGroups = new Map<string, RelatedSymbolRelationships>();
    for (const node of dispatchNodes) {
      mergeDirectRelationshipGroups(
        callerGroups,
        node,
        'incoming',
        cg.getDirectRelationshipGroups(node.id, 'incoming'),
        dispatchIds,
      );
    }

    if (callerGroups.size === 0) {
      const needle = this.rawEvidenceNeedle(target.symbol);
      const evidence = needle
        ? await this.renderRawEvidence(cg, [{ label: `zero callers: ${target.signature ?? target.symbol}`, needle }])
        : '';
      return this.textResult([
        `${this.relationshipsPending() || this.legacyCoverageUnverified() ? 'No callers in the currently available relationship data; this is not a completed absence check' : 'No callers found'} for ${this.formatRelationshipTarget(target)}${target.lookupNote}`,
        evidence,
        evidence ? '> Raw matches can include declarations, definitions, references, macros, or calls. They are shown to expose possible graph/index gaps; raw text alone is not classified as a caller.' : '',
      ].filter(Boolean).join('\n\n'));
    }

    const dispatchNote = dispatchNodes.length > target.nodes.length
      ? `\n\n> Virtual dispatch family expanded ${target.nodes.length} selected declaration/definition endpoint(s) to ${dispatchNodes.length} exact base/override endpoint(s); callers were deduplicated across that family.`
      : '';
    const formatted = this.formatRelationshipList(
      sortRelatedSymbolRelationships(callerGroups.values()).slice(0, limit),
      `Callers of ${this.formatRelationshipTarget(target)}`,
      'callers',
    ) + dispatchNote + target.lookupNote;
    return this.textResult(this.truncateOutput(formatted));
  }

  /**
   * One row per indexed occurrence, with no virtual-family expansion or text fallback.
   */
  private async handleRefs(args: Record<string, unknown>): Promise<ToolResult> {
    const { limit = 20, offset = 0 } = args;
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 100) {
      return this.errorResult('limit must be an integer from 1 to 100');
    }
    if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) {
      return this.errorResult('offset must be a non-negative safe integer');
    }
    let path: string | undefined;
    if (args.path !== undefined) {
      if (typeof args.path !== 'string' || !args.path.trim()) {
        return this.errorResult('path must be a non-blank project-relative file or directory');
      }
      const relativePath = args.path.replace(/\\/g, '/');
      path = posix.normalize(relativePath).replace(/\/$/, '');
      if (/^(?:[A-Za-z]:|\/)/.test(relativePath) || path === '..' || path.startsWith('../')) {
        return this.errorResult('path must be inside the project and relative to its root');
      }
    }

    const cg = this.getCodeGraph(args.projectPath as string | undefined);
    const resolved = await this.resolveRelationshipTarget(cg, args, 'refs');
    const isCli = this.exploreSession.getStore()?.transport === 'cli';
    if ('result' in resolved) {
      if (!isCli) return resolved.result;
      const detail = resolved.result.content.map(c => c.text).join('\n');
      return {
        ...resolved.result,
        structuredContent: { status: 'TARGET_UNRESOLVED', symbol: args.symbol, message: detail },
      };
    }
    const { target } = resolved;
    const { sites, hasMore } = cg.getReferenceSites(target.nodes.map(node => node.id), { path, limit, offset });
    const lines = [`## References to ${this.formatRelationshipTarget(target)}`, ''];
    if (sites.length === 0) {
      lines.push(offset ? 'No further indexed reference sites at this offset.' : 'No indexed reference sites in this scope.');
    }
    let chars = lines.join('\n').length;
    let shown = 0;
    const shownSites: typeof sites = [];
    for (const site of sites) {
      const column = site.column === null ? '' : `:${site.column + 1}`;
      const row = `- \`${site.filePath}:${site.line}${column}\` — ${site.kind} in \`${site.sourceQualifiedName}\``;
      // Stop on a complete site so the continuation never skips a truncated row.
      if (shown > 0 && chars + row.length + 64 > MAX_OUTPUT_LENGTH) break;
      lines.push(row);
      shownSites.push(site);
      chars += row.length + 1;
      shown++;
    }
    const nextOffset = hasMore || shown < sites.length ? offset + shown : null;
    if (nextOffset !== null) lines.push('', `nextOffset: ${nextOffset}`);
    const response = this.textResult(lines.join('\n'));
    if (!isCli) return response;
    return {
      ...response,
      structuredContent: {
        status: 'OK',
        symbol: target.primary.qualifiedName || target.primary.name,
        target: {
          name: target.primary.qualifiedName || target.primary.name,
          kind: target.primary.kind,
          file: target.primary.filePath,
          line: target.primary.startLine,
        },
        filterPath: path ?? null,
        offset,
        limit,
        nextOffset,
        sites: shownSites.map(site => ({
          file: site.filePath,
          line: site.line,
          column: site.column === null ? null : site.column + 1,
          kind: site.kind,
          source: site.sourceQualifiedName,
        })),
      },
    };
  }

  /**
   * Handle codegraph_callees
   */
  private async handleCallees(args: Record<string, unknown>): Promise<ToolResult> {
    const cg = this.getCodeGraph(args.projectPath as string | undefined);
    const limit = clamp((args.limit as number) || 20, 1, 100);
    const resolved = await this.resolveRelationshipTarget(cg, args, 'callees');
    if ('result' in resolved) return resolved.result;
    const { target } = resolved;

    const calleeGroups = new Map<string, RelatedSymbolRelationships>();
    for (const node of target.nodes) {
      mergeDirectRelationshipGroups(
        calleeGroups,
        node,
        'outgoing',
        cg.getDirectRelationshipGroups(node.id, 'outgoing'),
      );
    }

    if (calleeGroups.size === 0) {
      const needle = this.rawEvidenceNeedle(target.symbol);
      const evidence = needle
        ? await this.renderRawEvidence(cg, [{ label: `zero callees: ${target.signature ?? target.symbol}`, needle }])
        : '';
      return this.textResult([
        `${this.relationshipsPending() || this.legacyCoverageUnverified() ? 'No callees in the currently available relationship data; this is not a completed absence check' : 'No callees found'} for ${this.formatRelationshipTarget(target)}${target.lookupNote}`,
        evidence,
        evidence ? '> Raw matches can include declarations, definitions, references, macros, or calls. They are shown to expose possible graph/index gaps; raw text alone is not classified as a callee.' : '',
      ].filter(Boolean).join('\n\n'));
    }

    const formatted = this.formatRelationshipList(
      sortRelatedSymbolRelationships(calleeGroups.values()).slice(0, limit),
      `Callees of ${this.formatRelationshipTarget(target)}`,
      'callees',
    ) + target.lookupNote;
    return this.textResult(this.truncateOutput(formatted));
  }

  /**
   * Handle codegraph_impact
   */
  private async handleImpact(args: Record<string, unknown>): Promise<ToolResult> {
    const cg = this.getCodeGraph(args.projectPath as string | undefined);
    const depth = clamp((args.depth as number) || 2, 1, 10);
    const resolved = await this.resolveRelationshipTarget(cg, args, 'impact');
    if ('result' in resolved) return resolved.result;
    const { target } = resolved;

    const mergedNodes = new Map<string, Node>();
    const mergedEdges: Edge[] = [];
    const seenEdges = new Set<string>();

    for (const node of target.nodes) {
      const impact = cg.getImpactRadius(node.id, depth);
      for (const [id, n] of impact.nodes) {
        mergedNodes.set(id, n);
      }
      for (const e of impact.edges) {
        const key = `${e.source}->${e.target}:${e.kind}`;
        if (!seenEdges.has(key)) {
          seenEdges.add(key);
          mergedEdges.push(e);
        }
      }
    }

    const mergedImpact = {
      nodes: mergedNodes,
      edges: mergedEdges,
      roots: target.nodes.map(n => n.id),
    };

    const formatted = this.formatImpact(this.formatRelationshipTarget(target), mergedImpact) + target.lookupNote;
    return this.textResult(this.truncateOutput(formatted));
  }
  private async handleExplore(args: Record<string, unknown>): Promise<ToolResult> {
    const cg = this.getCodeGraph(args.projectPath as string | undefined);
    // Lazy loading keeps the existing MCP startup and batch tool path intact.
    const { createUpstreamExploreGraph } = await import('./upstream-explore-adapter');
    const { ToolHandler: UpstreamExplore } = await import('../upstream-explore/mcp/tools');
    return new UpstreamExplore(createUpstreamExploreGraph(cg), {
      names: { explore: 'explore', node: 'node' },
      // Only the names are needed here. Keep glossary discovery in tools/list.
      served: new Set(getStaticTools().map(tool => tool.name)),
      onEmission: emission => {
        const execution = this.exploreSession.getStore();
        if (execution?.signal?.aborted) return;
        if (execution?.onExploreEmission) execution.onExploreEmission(emission);
        else execution?.exploreSession?.record(emission);
      },
    }).execute(
      'codegraph_explore', args, this.exploreSession.getStore()?.exploreSession,
    );
  }

  /**
   * Handle codegraph_node
   */
  private async handleNode(args: Record<string, unknown>): Promise<ToolResult> {
    if (args.targets !== undefined) {
      const conflicting = [
        'symbol', 'file', 'line', 'offset', 'limit', 'symbolsOnly', 'outlineQuery', 'outlineQueries', 'outlineLimit',
      ].filter((key) => args[key] !== undefined);
      if (conflicting.length > 0) {
        return this.errorResult(
          `node batch mode cannot combine targets with top-level ${conflicting.join(', ')}. ` +
          'Move each precise symbol, member, text-anchor, or outline request inside targets (use native Read for plain line ranges).',
        );
      }
      const bundled = await this.handleContext({
        targets: args.targets,
        includeRelations: args.includeRelations,
        expand: args.expand,
        expectedMissing: args.expectedMissing,
        projectPath: args.projectPath,
      });
      if (!bundled.isError && bundled.content[0]?.type === 'text') {
        bundled.content[0].text =
          '> Native node batch mode used one merged implementation bundle. Treat every source range below as already read.\n\n' +
          bundled.content[0].text;
      }
      return bundled;
    }

    if (args.expand !== undefined || args.expectedMissing !== undefined) {
      return this.errorResult('node expand and expectedMissing are batch-only; provide targets=[...].');
    }

    const fileHint = typeof args.file === 'string' && args.file.trim() ? args.file.trim() : undefined;
    const lineHint = typeof args.line === 'number' && args.line > 0 ? args.line : undefined;
    const symbolRaw = typeof args.symbol === 'string' ? args.symbol.trim() : '';
    if (args.offset !== undefined || args.limit !== undefined) {
      const symbolExample = symbolRaw
        ? `{ symbol: ${JSON.stringify(symbolRaw)}, file: ${JSON.stringify(fileHint ?? 'path/to/file.cpp')}, line: 123, includeCode: true }`
        : `{ symbol: "SymbolName", file: ${JSON.stringify(fileHint ?? 'path/to/file.cpp')}, includeCode: true }`;
      const outlineExample = `{ file: ${JSON.stringify(fileHint ?? 'path/to/file.cpp')}, symbolsOnly: true, outlineQuery: "optional-name" }`;
      return this.errorResult(
        'node does not support plain file-window reads (offset/limit). Use native Read for known line ranges, or choose a structured node call:\n' +
        `- Known symbol: ${symbolExample}\n` +
        `- Unknown symbol in file: ${outlineExample}`,
      );
    }
    const inferredOutlineMode = Boolean(
      !symbolRaw && fileHint && args.symbolsOnly === undefined &&
      (args.outlineQuery !== undefined || args.outlineQueries !== undefined || args.outlineLimit !== undefined)
    );
    const symbolsOnly = args.symbolsOnly === true || inferredOutlineMode;
    const outlineQuery = typeof args.outlineQuery === 'string' ? args.outlineQuery.trim() : undefined;
    const outlineQueries: string[] = [];
    if (outlineQuery) {
      for (const token of outlineQuery.split('|').map((part) => part.trim()).filter(Boolean)) {
        if (!outlineQueries.includes(token)) outlineQueries.push(token);
      }
    }
    if (args.outlineQueries !== undefined) {
      if (!Array.isArray(args.outlineQueries) || args.outlineQueries.length < 1 || args.outlineQueries.length > 8) {
        return this.errorResult('outlineQueries must contain 1 to 8 filters');
      }
      for (let i = 0; i < args.outlineQueries.length; i++) {
        const value = this.validateString(args.outlineQueries[i], `outlineQueries[${i}]`, 256);
        if (typeof value !== 'string') return value;
        const token = value.trim();
        if (!token) return this.errorResult(`outlineQueries[${i}] must not be blank`);
        if (!outlineQueries.includes(token)) outlineQueries.push(token);
      }
    }
    if (outlineQueries.length > 8) return this.errorResult('outline filters exceed 8 after expanding outlineQuery OR terms');
    const outlineLimit = typeof args.outlineLimit === 'number' && Number.isFinite(args.outlineLimit)
      ? clamp(Math.floor(args.outlineLimit), 1, MCP_NODE_MAX_OUTLINE_SYMBOLS)
      : MCP_NODE_DEFAULT_OUTLINE_SYMBOLS;
    const hasOutlineArgs = symbolsOnly || args.outlineQuery !== undefined || args.outlineQueries !== undefined || args.outlineLimit !== undefined;
    // A surprisingly common agent call supplies an exact symbol and also carries
    // file-outline knobs copied from a previous call. This is not ambiguous: the
    // exact symbol is the smaller context target, so accept it and ignore only
    // the outline-only knobs.
    const autoCorrectedOutlineArgs = Boolean(symbolRaw && hasOutlineArgs);
    // `symbolsOnly=true` expresses an intent to inspect structure, so preserve
    // that intent by rendering the named container outline in symbol mode.
    const includeCode = args.includeCode === true || autoCorrectedOutlineArgs;
    const forceOutline = autoCorrectedOutlineArgs;
    const includeRelations = args.includeRelations === true;
    const preciseSymbolTarget = /[.]|::/.test(symbolRaw) || Boolean(fileHint && lineHint !== undefined);
    const relationshipRouteNotice = preciseSymbolTarget && !includeRelations
      ? '> For a compact trail of incoming and outgoing calls, set `includeRelations` to true.'
      : '';

    // MCP file mode only renders structural outlines; plain line ranges and
    // bare/full-file reads belong to native Read.
    if (!symbolRaw && fileHint) {
      if (includeCode) {
        return this.errorResult(
          'includeCode is only valid in symbol mode. For a file outline use ' +
          '{ file, symbolsOnly: true }; for raw file lines use native Read.'
        );
      }
      if (args.includeRelations !== undefined) {
        return this.errorResult('includeRelations is only valid in symbol mode.');
      }
      if (!symbolsOnly) {
        return this.errorResult(
          'MCP file mode rejects bare/full-file reads and only supports structural outlines. ' +
          'Use { file, symbolsOnly: true } for a symbol map, or native Read for raw file lines.'
        );
      }
      const cg = this.getCodeGraph(args.projectPath as string | undefined);
      return this.handleFileView(cg, fileHint, {
        symbolsOnly: true,
        outlineQuery,
        outlineQueries: outlineQueries.length > 0 ? outlineQueries : undefined,
        outlineLimit,
        notice: inferredOutlineMode
          ? '> Automatically inferred `symbolsOnly=true` because a file plus `outlineQuery`/`outlineLimit` was supplied.'
          : undefined,
      });
    }

    const symbol = this.validateString(args.symbol, 'symbol');
    if (typeof symbol !== 'string') return symbol;

    const cg = this.getCodeGraph(args.projectPath as string | undefined);

    const allMatches = this.findSymbolMatches(cg, symbol);
    let matches = allMatches;
    if (matches.length === 0) {
      const needle = this.rawEvidenceNeedle(symbol);
      const evidence = needle
        ? await this.renderRawEvidence(cg, [{ label: symbol, needle, path: fileHint }])
        : '';
      return this.textResult([`Symbol "${symbol}" not found in the codebase`, evidence].filter(Boolean).join('\n\n'));
    }

    // Disambiguate a heavily-overloaded name to a specific definition the caller
    // pinned by file/line (the `file:start-end` a trail or another tool showed it) —
    // so it can fetch e.g. `Harness::poll` at harness.rs:153 out of 50+ `poll`s
    // instead of Reading. A supplied line is an assertion, not a nearest-line
    // guess: when it falls outside every same-file match, preserve the candidates
    // and surface a warning instead of silently returning an unrelated overload.
    const narrowed = this.narrowSymbolMatches(matches, fileHint, lineHint);
    matches = narrowed.matches;
    matches = this.preferContainerMatches(matches, lineHint);
    const hintWarning = this.formatSymbolHintWarning(symbol, narrowed);
    const autoCorrectionNotice = autoCorrectedOutlineArgs
      ? '> Automatically used symbol mode with a named-container outline and ignored `outlineQuery`/`outlineLimit` because an exact `symbol` was supplied.'
      : '';

    // Single definition — the common case.
    const overloadGroups = this.relationshipOverloadGroups(cg, matches, allMatches);
    if (overloadGroups.length === 1) {
      const primary = this.rankExactSymbolNodes(overloadGroups[0]!)[0]!;
      const renderedSection = includeCode
        ? await this.renderImplementationGroup(cg, overloadGroups[0]!, includeRelations, forceOutline)
        : await this.renderNodeSection(cg, primary, false, includeRelations);
      const overloadSummary = this.formatOtherOverloadSummary(cg, symbol, primary);
      return this.textResult(this.truncateOutput(
        [autoCorrectionNotice, hintWarning, renderedSection.text, overloadSummary, relationshipRouteNotice].filter(Boolean).join('\n\n')
      ));
    }

    // Multiple definitions share this name — overloads, or same-named methods on
    // different types (Alamofire `didCompleteTask`/`task`/`validate`, gin
    // `reset`). Returning ONE forces the agent to guess, and when it guesses
    // wrong it READS the file to find the right overload — the dominant
    // codegraph_node read cause on Swift/Go. So return them ALL: pack as many
    // FULL bodies as fit a char budget (the agent gets the one it needs in this
    // one call, no follow-up parameter to learn), and list any remainder by
    // file:start-end so a large overload set can't overflow the per-tool cap.
    const header = [
      autoCorrectionNotice,
      `**${matches.length} ${this.relationshipsPending() ? 'indexed symbols' : 'definitions'} named "${symbol}"**`,
    ].filter(Boolean).join('\n\n');
    if (!includeCode) {
      const list = matches.map((n) => `- \`${displaySymbol(n)}\` (${n.kind}) — ${formatDefinitionLocation(n)}`);
      return this.textResult(this.truncateOutput(
        [header, '', 'Re-query with `includeCode: true` to get every body in one call — no need to pick one first.', '', ...list].join('\n'),
      ));
    }

    const BODY_BUDGET = 12000; // leaves room under MAX_OUTPUT_LENGTH for the header + list
    // The CHAR budget is the real limiter — keep the count cap high so a set of
    // SHORT overloads (Alamofire's 10 `validate` variants, each a few lines) all
    // render in full rather than relegating the one the agent wanted to a
    // bodiless list. Only a set of many LARGE bodies hits the char budget first.
    const HARD_CAP = 16;
    const rendered: string[] = [];
    const listed: Node[] = [];
    let used = 0;
    for (const n of matches) {
      if (rendered.length >= HARD_CAP) { listed.push(n); continue; }
      const section = await this.renderNodeSection(cg, n, true, includeRelations, forceOutline);
      // Always emit the first; emit the rest only while within the char budget.
      if (rendered.length === 0 || used + section.text.length <= BODY_BUDGET) {
        rendered.push(section.text);
        used += section.text.length;
      } else {
        listed.push(n);
      }
    }

    const out: string[] = [
      hintWarning,
      header,
      `Returning ${rendered.length} in full${listed.length ? `; ${listed.length} more listed below` : ''} — pick the one you need (no Read required).`,
      '',
      rendered.join('\n\n---\n\n'),
    ];
    if (listed.length) {
      const LIST_CAP = 20;
      const shownList = listed.slice(0, LIST_CAP);
      out.push(
        '',
        '### Other definitions',
        ...shownList.map((n) => `- \`${displaySymbol(n)}\` (${n.kind}) — ${formatDefinitionLocation(n)}`),
      );
      if (listed.length > LIST_CAP) out.push(`- … +${listed.length - LIST_CAP} more`);
      out.push(
        '',
        `> For a full definition, call \`node\` with the same \`symbol\` plus \`file\` (e.g. \`"${listed[0]!.filePath.split('/').pop()}"\`) and/or \`line\`. Do not read the whole file.`,
      );
    }
    if (relationshipRouteNotice) out.push('', relationshipRouteNotice);
    return this.textResult(this.truncateOutput(out.filter(Boolean).join('\n')));
  }

  /**
   * MCP structural file outline: resolve `fileArg` (path or basename) to an
   * indexed file, then return its compact symbol map + dependent count without
   * dumping raw file source. Plain line-range reads belong to native Read.
   */
  private async handleFileView(
    cg: CodeGraph,
    fileArg: string,
    opts: {
      symbolsOnly?: boolean;
      outlineQuery?: string;
      outlineQueries?: string[];
      outlineLimit?: number;
      notice?: string;
    } = {},
    indexedFile?: ResolvedIndexedFile,
  ): Promise<ToolResult> {
    // Context resolves the file immediately before calling this renderer, with
    // no intervening await. Reuse that result, not a request-wide stale list:
    // same-generation WAL commits must remain visible to later targets.
    const lookup = indexedFile
      ? { file: indexedFile, candidates: [], noIndexedFiles: false }
      : this.lookupIndexedFile(cg, fileArg);
    const { file: resolved, candidates } = lookup;
    if (lookup.noIndexedFiles) return this.textResult('No files indexed. Run `codegraph index` first.');

    if (!resolved && candidates.length > 1) {
      return this.textResult(
        [`"${fileArg}" matches ${candidates.length} indexed files — pass a longer path:`, '',
          ...candidates.slice(0, 25).map((f) => `- ${f.path}`)].join('\n'),
      );
    }
    if (!resolved) {
      return this.textResult(
        `No indexed file matches "${fileArg}". Codegraph indexes source files; configs/docs it doesn't parse won't appear — Read those directly.`,
      );
    }

    const filePath = resolved.path;
    const nodes = cg.getNodesInFile(filePath)
      .filter((n) => n.kind !== 'file' && n.kind !== 'import' && n.kind !== 'export')
      .sort((a, b) => a.startLine - b.startLine);
    const includeDependencySummary = !this.omitRelationshipDetails();
    const dependents = includeDependencySummary ? cg.getFileDependents(filePath) : [];
    const compactDepSummary = dependents.length
      ? `used by ${dependents.length} file${dependents.length === 1 ? '' : 's'}`
      : 'no other indexed file depends on it';

    const fileNamespacePrefixes = nodes
      .filter((n) => n.kind === 'namespace')
      .map((n) => `${displaySymbol(n)}::`)
      .sort((a, b) => b.length - a.length);
    const compactOutlineLabel = (n: Node): string => {
      const full = displaySymbol(n);
      if (n.kind === 'namespace') return full;
      for (const prefix of fileNamespacePrefixes) {
        if (full.startsWith(prefix) && full.length > prefix.length) {
          return full.slice(prefix.length);
        }
      }
      return full;
    };
    const nameCounts = new Map<string, number>();
    for (const n of nodes) {
      if (n.kind === 'namespace') continue;
      nameCounts.set(n.name, (nameCounts.get(n.name) ?? 0) + 1);
    }
    const compactOutlineSignature = (n: Node): string => {
      if (!n.signature) return '';
      // In a structural outline, parameter lists are only needed to disambiguate
      // overloads; unique names already have exact symbol + line range.
      const overloaded = (nameCounts.get(n.name) ?? 0) > 1;
      if (!overloaded) return '';
      const norm = n.signature.replace(/\s+/g, ' ').trim();
      const open = norm.indexOf('(');
      const close = norm.lastIndexOf(')');
      if (open >= 0 && close > open) {
        const suffix = norm.slice(close + 1).trim();
        const params = norm.slice(open, close + 1) + (suffix === 'const' ? ' const' : '');
        return params.length > 72 ? ` ${params.slice(0, 69)}…)` : ` ${params}`;
      }
      return norm.length > 64 ? ` ${norm.slice(0, 61)}…` : ` ${norm}`;
    };

    const symbolMap = (mapNodes: Node[], heading: string, limit: number): string[] => {
      const lines: string[] = [heading];
      for (const n of mapNodes.slice(0, limit)) {
        const sig = compactOutlineSignature(n);
        lines.push(`- \`${compactOutlineLabel(n)}\` (${n.kind})${sig} — :${formatSourceRange(n.startLine, n.endLine)}`);
      }
      if (mapNodes.length > limit) lines.push(`- … +${mapNodes.length - limit} more`);
      return lines;
    };

    const queries = (opts.outlineQueries?.length
      ? opts.outlineQueries
      : opts.outlineQuery ? opts.outlineQuery.split('|') : [])
      .map((query) => query.trim().toLowerCase())
      .filter(Boolean);
    const matchesByQuery = queries.map((needle) => nodes.filter((node) =>
      node.name.toLowerCase().includes(needle)
    ));
    const hasNonNamespace = nodes.some((node) => node.kind !== 'namespace');
    const filtered = queries.length > 0
      ? [...new Map(matchesByQuery.flat().map((node) => [node.id, node])).values()]
      : (hasNonNamespace ? nodes.filter((node) => node.kind !== 'namespace') : nodes);
    const outlineLimit = clamp(
      opts.outlineLimit ?? MCP_NODE_DEFAULT_OUTLINE_SYMBOLS,
      1,
      MCP_NODE_MAX_OUTLINE_SYMBOLS,
    );
    const broadQuery = matchesByQuery.some((matches) =>
      matches.length >= MCP_NODE_BROAD_OUTLINE_MIN_MATCHES &&
      matches.length / Math.max(nodes.length, 1) >= MCP_NODE_BROAD_OUTLINE_MATCH_RATIO
    );
    const rankFor = (needle: string, candidates: Node[]): Node[] => [...candidates].sort((a, b) => {
      const score = (node: Node): number => {
        const name = node.name.toLowerCase();
        if (name === needle) return 0;
        if (name.startsWith(needle)) return 1;
        return 2;
      };
      return score(a) - score(b) || a.startLine - b.startLine || a.name.localeCompare(b.name);
    });
    const ranked = queries.length === 0
      ? filtered
      : (() => {
        const queues = matchesByQuery.map((matches, index) => rankFor(queries[index]!, matches));
        const seen = new Set<string>();
        const interleaved: Node[] = [];
        for (let offset = 0; queues.some((queue) => offset < queue.length); offset++) {
          for (const queue of queues) {
            const node = queue[offset];
            if (!node || seen.has(node.id)) continue;
            seen.add(node.id);
            interleaved.push(node);
          }
        }
        return interleaved;
      })();
    const effectiveOutlineLimit = broadQuery
      ? Math.min(outlineLimit, MCP_NODE_BROAD_OUTLINE_RESULT_LIMIT)
      : outlineLimit;
    const filterLabel = queries.join('|');
    const filterDescription = queries.length === 1
      ? `outlineQuery="${filterLabel}"`
      : `outline OR="${filterLabel}"`;
    const filterNote = queries.length > 0 ? `; ${filtered.length} match ${filterDescription}` : '';
    const out = [
      ...(opts.notice ? [opts.notice, ''] : []),
      `**${filePath}** — ${nodes.length} symbol${nodes.length === 1 ? '' : 's'}${filterNote}${includeDependencySummary ? `, ${compactDepSummary}` : ''}`,
      '',
    ];
    if (broadQuery) {
      const percentage = Math.round((filtered.length / Math.max(nodes.length, 1)) * 100);
      out.push(
        `> Query too broad: outline filter="${filterLabel}" matched ${filtered.length}/${nodes.length} symbols (${percentage}%). ` +
        `Showing only the ${effectiveOutlineLimit} best leaf-name candidates. ` +
        'Refine with a more specific leaf symbol/member token.',
        '',
      );
    }
    if (filtered.length) out.push(...symbolMap(ranked, '### Symbols', effectiveOutlineLimit));
    else if (queries.length > 0) out.push(`_No indexed symbols match outline OR="${filterLabel}"._`);
    else out.push('_No indexed symbols in this file._');
    if (!broadQuery && filtered.length > outlineLimit) {
      out.push('', `> Outline capped at ${outlineLimit} of ${filtered.length} matching symbols. Narrow with \`outlineQuery\`; do not read the file to recover the omitted list.`);
    }
    const batchTool = getListedMcpToolNames().has('node') ? 'node' : 'context';
    out.push('', `> Choose exact names from this outline. Batch 1–8 precise symbol/member/text targets with one \`${batchTool}(targets=[...])\` call, or issue parallel native Read calls for the listed line ranges.`);
    return this.textResult(this.truncateOutput(out.join('\n')));
  }

  /** Render one symbol: details + (optional) body/outline + its caller/callee trail. */
  private async renderNodeSection(
    cg: CodeGraph,
    node: Node,
    includeCode: boolean,
    includeRelations: boolean = false,
    forceOutline: boolean = false,
    sourceCharBudget: number = SYMBOL_SOURCE_MAX_CHARS,
  ): Promise<RenderedNodeSection> {
    let code: string | null = null;
    let outline: string | null = null;
    if (includeCode) {
      if (forceOutline && CONTAINER_NODE_KINDS.has(node.kind)) {
        outline = this.buildContainerOutlineFromChildren(this.containerChildren(cg, node));
      }
      if (!outline) code = await cg.getCode(node.id);
    }
    const details = this.formatNodeDetails(node, code, outline, sourceCharBudget);
    return {
      text: details.text +
        (includeRelations ? this.formatTrail(cg, node) : this.formatDeclDef(cg, node, false)),
      contentMode: outline
        ? 'outline'
        : code
          ? details.sourceTruncated ? 'source_truncated' : 'source'
          : 'metadata',
    };
  }

  /** Render implementation bodies once; declarations remain compact pointers. */
  private async renderImplementationGroup(
    cg: CodeGraph,
    nodes: Node[],
    includeRelations: boolean,
    forceOutline: boolean = false,
  ): Promise<RenderedImplementationGroup> {
    const unique = this.rankExactSymbolNodes(
      [...new Map(nodes.map((node) => [node.id, node])).values()],
    );
    const definitions = unique.filter((node) => node.isDeclaration !== true);
    const sourceNodes = definitions.length > 0 ? definitions : unique;
    const compactDeclarationCount = definitions.length > 0 ? unique.length - definitions.length : 0;
    const reservedChars = 2_000 + sourceNodes.length * 300;
    const perEndpointSourceBudget = Math.min(
      SYMBOL_SOURCE_MAX_CHARS,
      Math.max(256, Math.floor((MAX_OUTPUT_LENGTH - reservedChars) / Math.max(1, sourceNodes.length))),
    );
    const rendered: RenderedNodeSection[] = [];
    for (const node of sourceNodes) {
      rendered.push(await this.renderNodeSection(
        cg,
        node,
        true,
        includeRelations,
        forceOutline,
        perEndpointSourceBudget,
      ));
    }
    const missingDeclarationPointers = unique
      .filter((node) => node.isDeclaration === true)
      .filter((node) => !rendered.some((section) => section.text.includes(`(${formatDefinitionLocation(node)})`)));
    const modes = new Set(rendered.map((section) => section.contentMode));
    const sourceOnly = [...modes].every((mode) => mode === 'source' || mode === 'source_truncated');
    const contentMode: RenderedContentMode = sourceOnly
      ? modes.has('source_truncated') ? 'source_truncated' : 'source'
      : modes.size === 1
        ? rendered[0]?.contentMode ?? 'metadata'
        : 'mixed';
    if (unique.length <= 1) {
      return { text: rendered[0]?.text ?? '', contentMode };
    }
    const delivery = contentMode === 'source'
      ? compactDeclarationCount > 0
        ? `implementation source included; ${compactDeclarationCount} declaration endpoint${compactDeclarationCount === 1 ? '' : 's'} referenced compactly.`
        : 'all endpoint source included below.'
      : contentMode === 'source_truncated'
        ? compactDeclarationCount > 0
          ? `implementation source safely truncated; ${compactDeclarationCount} declaration endpoint${compactDeclarationCount === 1 ? '' : 's'} referenced compactly.`
          : 'all endpoints include source, safely truncated to the response budget where necessary.'
        : contentMode === 'outline'
          ? 'all endpoints are represented by structural outlines below.'
          : contentMode === 'metadata'
            ? 'indexed source was unavailable, so structural metadata is included below.'
            : 'a mixture of source, outline, and/or structural metadata is included below.';
    return {
      text: [
        `> One logical overload; ${delivery}`,
        '',
        rendered.map((section) => section.text).join('\n\n---\n\n'),
        ...(missingDeclarationPointers.length > 0
          ? [
            '',
            '### Declaration endpoints',
            ...missingDeclarationPointers.map((node) => `- ${this.formatCompactEndpointRef(cg, node)}`),
          ]
          : []),
      ].join('\n'),
      contentMode,
    };
  }

  /**
   * A wrong C++/Java owner is not a graph miss when the exact leaf symbol is
   * already indexed. Surface those structured candidates before considering a
   * repository scan; this turns `OldOwner::create` into a cheap correction.
   */
  private async renderQualifiedOwnerRecovery(
    cg: CodeGraph,
    queryText: string,
    query: string,
    kinds: NodeKind[] | undefined,
    pathHint: string | undefined,
    pathValue: string | undefined,
    lineHint: number | undefined,
    signature: string | undefined,
    limit: number,
    includeCode: boolean,
  ): Promise<string> {
    const normalized = query.replace(/\./g, '::');
    const parts = normalized.split('::').filter(Boolean);
    const leaf = parts.at(-1);
    if (!leaf || parts.length < 2) return '';

    let candidates = cg.getNodesByName(leaf).filter((node) => !kinds || kinds.includes(node.kind));
    if (candidates.length === 0) return '';
    const requestedOwner = parts.slice(0, -1).join('::').toLowerCase();
    const requestedOwnerText = parts.slice(0, -1).join('::');
    const requestedOwnerLeaf = parts.at(-2)!;
    const normalizeQualified = (value: string): string => value.replace(/\./g, '::').toLowerCase();
    const ownerNodes = this.findSymbolMatches(cg, requestedOwnerText).filter((node) => {
      if (!CONTAINER_NODE_KINDS.has(node.kind)) return false;
      const qualified = normalizeQualified(node.qualifiedName);
      return qualified === requestedOwner || (
        node.name.toLowerCase() === requestedOwnerLeaf.toLowerCase() &&
        qualified.endsWith(`::${requestedOwner}`)
      );
    });
    if (ownerNodes.length > 0) {
      const ownerLocations = ownerNodes.slice(0, 3)
        .map((node) => formatDefinitionLocation(node))
        .join(', ');
      const otherOwners = this.rankExactSymbolNodes(candidates)
        .filter((node) => normalizeQualified(node.qualifiedName)
          .split('::').slice(0, -1).join('::') !== requestedOwner)
        .slice(0, Math.min(limit, 5));
      const out = [
        `> Qualified owner mismatch: owner \`${requestedOwnerText}\` is indexed at ${ownerLocations}, but it has no direct member \`${leaf}\`.`,
        '> No unrelated leaf source was inlined.',
      ];
      if (otherOwners.length > 0) {
        out.push('', '### Same leaf on other owners (summary only)');
        for (const node of otherOwners) {
          const signatureText = node.signature?.replace(/\s+/g, ' ').trim() || displaySymbol(node);
          out.push(`- \`${signatureText}\` — ${formatDefinitionLocation(node)}`);
        }
      }
      out.push('', `Inspect \`${requestedOwnerText}\` with a filtered owner outline or search one listed qualified candidate explicitly.`);
      return out.join('\n');
    }
    const commonPrefix = (left: string, right: string): number => {
      let i = 0;
      while (i < left.length && i < right.length && left[i] === right[i]) i++;
      return i;
    };
    const pathScores = new Map<string, ReturnType<typeof scorePathSimilarity>>();
    const pathScoreFor = (filePath: string): ReturnType<typeof scorePathSimilarity> => {
      let score = pathScores.get(filePath);
      if (!score) {
        score = scorePathSimilarity(filePath, pathHint ?? '');
        pathScores.set(filePath, score);
      }
      return score;
    };
    candidates = [...candidates].sort((left, right) => {
      const pathOrder = pathHint
        ? comparePathSimilarityScores(pathScoreFor(left.filePath), pathScoreFor(right.filePath))
        : 0;
      if (pathOrder !== 0) return pathOrder;
      const owner = (node: Node) => node.qualifiedName.replace(/\./g, '::').split('::').slice(0, -1).join('::').toLowerCase();
      const score = (node: Node) => {
        const candidateOwner = owner(node);
        const lineScore = lineHint !== undefined && node.startLine <= lineHint && (node.endLine ?? node.startLine) >= lineHint ? 5_000 : 0;
        return lineScore + commonPrefix(requestedOwner, candidateOwner) * 10 - Math.abs(requestedOwner.length - candidateOwner.length);
      };
      return score(right) - score(left) || left.filePath.localeCompare(right.filePath) || left.startLine - right.startLine;
    });

    const assertedPath = pathHint
      ? candidates.filter((node) => pathContainsHint(node.filePath, pathHint))
      : candidates;
    const assertedLine = lineHint !== undefined
      ? assertedPath.filter((node) => node.startLine <= lineHint && (node.endLine ?? node.startLine) >= lineHint)
      : assertedPath;
    let scoped = assertedLine.length > 0 ? assertedLine : assertedPath.length > 0 ? assertedPath : candidates;
    let signatureAssertionMiss = false;
    if (signature) {
      const signatureMatches = this.matchingNodesBySignature(scoped, signature);
      if (signatureMatches.length > 0) scoped = signatureMatches;
      else signatureAssertionMiss = true;
    }
    // relationshipOverloadGroups is intentionally exact but quadratic in the
    // selected set. A wrong owner on `reuse` can yield 1,000+ leaf candidates;
    // grouping all of them is both expensive and unnecessary. Surface ranked
    // structured candidates and ask for one narrowing assertion instead.
    const groupingSkipped = scoped.length > MCP_RELATIONSHIP_MAX_GROUPING_CANDIDATES;
    const legacyFallbackSkipped = !groupingSkipped &&
      this.relationshipFallbackExceedsBudget(scoped.length, candidates.length);
    const groups = groupingSkipped
      ? []
      : this.relationshipOverloadGroups(cg, scoped, candidates);
    const out: string[] = [
      `> Qualified owner mismatch: no exact symbol named \`${query}\`, but the exact leaf \`${leaf}\` has structured candidates. Raw-source fallback was skipped.`,
    ];
    if (pathHint && assertedPath.length === 0) out.push(`> Path hint \`${pathValue}\` matched none of those candidates; all structured candidates remain visible and are ranked by path similarity.`);
    if (lineHint !== undefined && assertedLine.length === 0) out.push(`> Line assertion ${lineHint} matched none of those candidates.`);
    if (signatureAssertionMiss) {
      out.push(`> Signature assertion \`${signature}\` was not used to guess a different overload.`);
    }
    if (groupingSkipped) {
      out.push(
        `> High-frequency leaf guard: ${scoped.length} candidates remain, above the ${MCP_RELATIONSHIP_MAX_GROUPING_CANDIDATES}-candidate overload-grouping cap. ` +
        'Only ranked structured candidates are shown; no repository text scan or all-pairs overload comparison was run.'
      );
    } else if (legacyFallbackSkipped) {
      out.push(
        `> High-frequency leaf guard: ${scoped.length} scoped candidates × ${candidates.length} same-leaf candidates exceeds the ` +
        `${MCP_RELATIONSHIP_MAX_FALLBACK_COMPARISONS}-comparison legacy pairing budget. ` +
        'Direct declaration/definition edges are still expanded; the all-candidates legacy fallback was skipped.'
      );
    }
    if (includeCode && !groupingSkipped && groups.length === 1) {
      const implementation = await this.renderImplementationGroup(cg, groups[0]!, false);
      out.push('', implementation.text);
    } else {
      const shown = this.rankExactSymbolNodes(scoped).slice(0, limit);
      out.push('', this.formatSearchResults(cg, shown.map((node) => ({ node, score: 1.0 }))));
      if (includeCode && (groupingSkipped || groups.length > 1)) {
        const remaining = groupingSkipped ? scoped.length : groups.length;
        out.push('', `> Source was not inlined because ${remaining} logical leaf candidate${remaining === 1 ? '' : 's'} remain. Copy one qualified name/signature or add path/line.`);
      }
    }
    out.push('', `> Correct \`${queryText}\` using one candidate above; do not Grep merely to verify the owner.`);
    return out.join('\n');
  }

  /**
   * Build the "trail" for a symbol: its direct callees (what it calls) and
   * callers (what calls it), each with file:start-end — so codegraph_node doubles as
   * the structural Grep→Read→expand primitive: a spot PLUS where to go next.
   * Capped to stay cheap. Walk the graph by calling codegraph_node on a trail
   * entry; no Read needed for covered hops. Empty edges on a non-leaf often mean
   * dynamic dispatch the static graph couldn't resolve — that absence is itself
   * a signal (read that one hop) rather than a dead end.
   */
  private formatTrail(cg: CodeGraph, node: Node): string {
    const TRAIL_CAP = 12;
    const fmt = (e: { node: Node; edge: Edge }) => {
      const base = `${e.node.name} (${formatDefinitionLocation(e.node)})`;
      const synth = synthEdgeNote(e.edge);
      return synth ? `${base} [${synth.compact}]` : base;
    };
    const collect = (edges: Array<{ node: Node; edge: Edge }>): Array<{ node: Node; edge: Edge }> => {
      const seen = new Set<string>([node.id]);
      const out: Array<{ node: Node; edge: Edge }> = [];
      for (const e of edges) {
        if (seen.has(e.node.id)) continue;
        seen.add(e.node.id);
        out.push(e);
      }
      return out;
    };
    const callees = collect(cg.getCallees(node.id));
    const callers = collect(cg.getCallers(node.id));
    const declDefSection = this.formatDeclDef(cg, node, true);
    if (callees.length === 0 && callers.length === 0) return declDefSection;
    const lines: string[] = ['', '### Trail — direct calls'];
    if (callees.length > 0) {
      lines.push(`**Calls →** ${callees.slice(0, TRAIL_CAP).map(fmt).join(', ')}${callees.length > TRAIL_CAP ? `, +${callees.length - TRAIL_CAP} more` : ''}`);
    }
    if (callers.length > 0) {
      lines.push(`**Called by ←** ${callers.slice(0, TRAIL_CAP).map(fmt).join(', ')}${callers.length > TRAIL_CAP ? `, +${callers.length - TRAIL_CAP} more` : ''}`);
    }
    return (declDefSection ? declDefSection + '\n' : '') + lines.join('\n');
  }

  /** One-line endpoint reference that preserves declaration-only qualifiers/defaults. */
  private formatCompactEndpointRef(cg: CodeGraph, node: Node): string {
    let label = node.signature?.replace(/\s+/g, ' ').trim() || node.name;
    if (node.isDeclaration === true) {
      const abs = validatePathWithinRoot(cg.getProjectRoot(), node.filePath);
      if (abs) {
        try {
          const lines = readSourceFileSync(abs).split('\n');
          const source = lines
            .slice(Math.max(0, node.startLine - 1), Math.max(node.startLine, node.endLine ?? node.startLine))
            .join(' ')
            .replace(/\s+/g, ' ')
            .trim();
          if (source && source.length <= 500) label = source;
        } catch { /* retain the indexed signature */ }
      }
    }
    return `\`${label}\` (${formatDefinitionLocation(node)})`;
  }

  /**
   * Format the declaration/definition link for a C++ node. When a method's
   * .h declaration and .cpp definition are paired (cppDeclDefEdges
   * synthesizer), this surfaces the other end as a pointer. On a dead-end
   * declaration node (no callers/callees of its own), it also surfaces the
   * definition's real call trail so the agent isn't misled into thinking
   * the method is unused.
   */
  private formatDeclDef(cg: CodeGraph, node: Node, includeDefinitionTrail: boolean = true): string {
    if (this.omitRelationshipDetails()) return '';
    const CAP = 6;
    const parameters = cppOverloadKey(node);
    const sameOverload = (candidateId: string): boolean => {
      if (parameters === null) return true;
      const candidate = cg.getNode(candidateId);
      const candidateParameters = candidate ? cppOverloadKey(candidate) : null;
      return Boolean(candidateParameters !== null && cppParameterKeysMatch(parameters, candidateParameters));
    };
    // Filter in SQLite so a popular symbol's call edges are not materialized
    // just to find its declaration/definition pointers.
    const out = cg.getOutgoingEdges(node.id, ['defines'])
      .filter((e) => e.kind === 'defines' && sameOverload(e.target))
      // Preserve the relationship-identity order for this capped summary. The
      // filtered lookup may use source/kind instead of the identity index.
      .sort((left, right) => Buffer.compare(Buffer.from(left.target), Buffer.from(right.target)) ||
        (left.line ?? -1) - (right.line ?? -1) || (left.column ?? -1) - (right.column ?? -1));
    const inc = cg.getIncomingEdges(node.id, ['defines'])
      .filter((e) => e.kind === 'defines' && sameOverload(e.source));
    const fallbackDefinition = inc.length === 0 && node.isDeclaration
      ? this.indexedDefinitionForDeclaration(cg, node)
      : null;
    if (out.length === 0 && inc.length === 0 && !fallbackDefinition) {
      if (node.isDeclaration && parameters !== null) {
        return [
          '',
          '### Declaration / Definition',
          this.relationshipsPending()
            ? '**Definition:** Declaration/definition relationships are not ready; absence has not been established.'
            : this.legacyCoverageUnverified()
              ? '**Definition:** No indexed definition found for this exact overload; legacy synthesis coverage is unverified, so absence has not been established.'
              : '**Definition:** No indexed definition found for this exact overload. Treat this as authoritative for the current index; do not use Grep or text search merely to verify absence.',
        ].join('\n');
      }
      return '';
    }

    const ref = (id: string): string => {
      const n = cg.getNode(id);
      return n ? this.formatCompactEndpointRef(cg, n) : id;
    };
    const trailFmt = (e: { node: Node; edge: Edge }): string => {
      const base = `${e.node.name} (${formatDefinitionLocation(e.node)})`;
      const synth = synthEdgeNote(e.edge);
      return synth ? `${base} [${synth.compact}]` : base;
    };

    const lines: string[] = ['', '### Declaration / Definition'];

    // Definition node → outgoing defines point at its declarations.
    if (out.length > 0) {
      const refs = out.slice(0, CAP).map((e) => ref(e.target)).join(', ');
      const more = out.length > CAP ? `, +${out.length - CAP} more` : '';
      const label = out.length === 1 ? '**Declaration:**' : '**Declarations:**';
      lines.push(`${label} ${refs}${more}`);
    }

    // Declaration node → incoming defines come from its definition(s). Surface
    // the first definition's real call trail to fix the dead-end trap.
    const definitionIds = inc.length > 0
      ? inc.map((edge) => edge.source)
      : fallbackDefinition ? [fallbackDefinition.id] : [];
    if (definitionIds.length > 0) {
      const refs = definitionIds.slice(0, CAP).map(ref).join(', ');
      const more = definitionIds.length > CAP ? `, +${definitionIds.length - CAP} more` : '';
      const label = definitionIds.length === 1 ? '**Definition:**' : '**Definitions:**';
      lines.push(`${label} ${refs}${more}`);

      const defId = definitionIds[0];
      if (defId && includeDefinitionTrail) {
        const defCallees = cg.getCallees(defId);
        const defCallers = cg.getCallers(defId);
        if (defCallees.length > 0) {
          const shown = defCallees.slice(0, CAP);
          lines.push(`**Definition calls →** ${shown.map(trailFmt).join(', ')}${defCallees.length > CAP ? `, +${defCallees.length - CAP} more` : ''}`);
        }
        if (defCallers.length > 0) {
          const shown = defCallers.slice(0, CAP);
          lines.push(`**Definition called by ←** ${shown.map(trailFmt).join(', ')}${defCallers.length > CAP ? `, +${defCallers.length - CAP} more` : ''}`);
        }
      }
    }

    return lines.join('\n');
  }

  /**
   * Handle codegraph_status
   */
  private async handleStatus(
    args: Record<string, unknown>,
    catchUpAdmission: CatchUpAdmission | null = null,
  ): Promise<ToolResult> {
    const cg = this.getCodeGraph(args.projectPath as string | undefined);
    const stats = cg.getStats();

    // Warn when this index actually belongs to a different git working tree
    // (e.g. the server resolved up from a nested worktree to the main checkout).
    // Queries then reflect that tree's branch, not the worktree being edited.
    // status shows the verbose, multi-line form; the read tools get the compact
    // one-liner via withWorktreeNotice. Both share the cached detection.
    const mismatch = this.worktreeMismatchFor(args.projectPath as string | undefined);

    const lines: string[] = [
      '## CodeGraph Status',
      '',
    ];
    if (this.legacyCoverageUnverified()) {
      lines.push('**Coverage:** legacy index usable; synthesis coverage unverified',
        LEGACY_INDEX_COVERAGE_NOTICE, '');
    }
    const effectiveAdmission = this.effectiveCatchUpAdmission(catchUpAdmission);
    const readiness = this.dataView.getStore()?.readiness;
    if (readiness) {
      lines.push(`**Symbol data:** ${readiness.symbolsReady ? 'ready' : 'not ready'}`,
        `**Relationship data:** ${readiness.relationshipsReady
          ? this.legacyCoverageUnverified() ? 'available (legacy synthesis coverage unverified)' : 'ready'
          : 'not ready'}`, '');
      if (effectiveAdmission?.status === 'failed') {
        const detail = effectiveAdmission.error?.replace(/\s+/g, ' ').trim().slice(0, 300);
        lines.push(`**Refresh:** incomplete${detail ? ` — ${detail}` : ''}`, '');
      } else if (effectiveAdmission?.status === 'running' && (!readiness.symbolsReady || !readiness.relationshipsReady)) {
        lines.push('**Refresh:** running', '');
      }
    } else if (effectiveAdmission) {
      lines.push(
        `> ${formatCatchUpNotice(effectiveAdmission, true).replace(/\n/g, '\n> ')}`,
        '',
      );
    }
    if (mismatch) {
      lines.push(`> ⚠ ${worktreeMismatchWarning(mismatch).replace(/\n/g, '\n> ')}`, '');
    }
    lines.push(
      `**Files indexed:** ${stats.fileCount}`,
      `**Total nodes:** ${stats.nodeCount}`,
      `**Total edges:** ${stats.edgeCount}`,
      `**Database size:** ${(stats.dbSizeBytes / 1024 / 1024).toFixed(2)} MB`,
    );

    // Surface the active SQLite backend.
    const backend = cg.getBackend();
    if (backend === 'node-sqlite') {
      lines.push(`**Backend:** node:sqlite (Node built-in) — full WAL + FTS5`);
    } else {
      lines.push(`**Backend:** sql.js (WASM fallback) — FTS5, no WAL — performance may be reduced`);
    }

    // Effective journal mode. 'wal' ⇒ concurrent reads never block on a writer;
    // anything else ⇒ they can ("database is locked"). node:sqlite supports WAL
    // everywhere, so a non-wal mode means the filesystem can't (network/
    // virtualized mounts, WSL2 /mnt). See issue #238.
    const journalMode = cg.getJournalMode();
    if (journalMode === 'wal') {
      lines.push(`**Journal mode:** wal (concurrent reads safe)`);
    } else {
      lines.push(
        `**Journal mode:** ⚠ ${journalMode || 'unknown'} — WAL not active, so reads ` +
        `can block on a concurrent write (WAL appears unsupported on this filesystem)`
      );
    }

    lines.push('', '### Nodes by Kind:');

    for (const [kind, count] of Object.entries(stats.nodesByKind)) {
      if ((count as number) > 0) {
        lines.push(`- ${kind}: ${count}`);
      }
    }

    lines.push('', '### Languages:');
    for (const [lang, count] of Object.entries(stats.filesByLanguage)) {
      if ((count as number) > 0) {
        lines.push(`- ${lang}: ${count}`);
      }
    }

    // Per-file freshness — the inverse of the auto-prepended staleness banner
    // (issue #403). Surfacing it inside `status` gives the agent a single
    // place to ask "is the index caught up?" rather than inferring from
    // banners on other tool calls.
    const pending = this.freshnessGraph(cg).getPendingFiles();
    if (pending.length > 0) {
      lines.push('', '### Pending sync:');
      const now = Date.now();
      for (const p of pending) {
        const ageMs = Math.max(0, now - p.lastSeenMs);
        const label = p.indexing ? 'indexing in progress' : 'pending sync';
        lines.push(`- ${p.path} (edited ${ageMs}ms ago, ${label})`);
      }
    }

    return this.textResult(lines.join('\n'));
  }

  /**
   * Handle codegraph_files - get project file structure from the index
   */
  private async handleFiles(args: Record<string, unknown>): Promise<ToolResult> {
    const cg = this.getCodeGraph(args.projectPath as string | undefined);
    const pathFilter = args.path as string | undefined;
    const pattern = args.pattern as string | undefined;
    const format = (args.format as 'tree' | 'flat' | 'grouped') || 'tree';
    const includeMetadata = args.includeMetadata !== false;
    const maxDepth = args.maxDepth != null ? clamp(args.maxDepth as number, 1, 20) : undefined;

    // Get all files from the index
    const allFiles = cg.getFiles();

    if (allFiles.length === 0) {
      return this.textResult('No files indexed. Run `codegraph index` first.');
    }

    // Filter by path prefix. Stored paths are project-relative POSIX (e.g.
    // "src/foo.ts"), but agents commonly pass project-root variants like "/",
    // ".", "./", "" or Windows-style "src\foo" — and prefixes with leading
    // "/", "./" or "\". Normalize all of those before matching so the agent
    // gets results instead of falling back to Read/Glob (see #426).
    const normalizedFilter = pathFilter
      ? canonicalFilePath(
          cg.getProjectRoot(),
          pathFilter
            .replace(/\\/g, '/')
            .replace(/^(?:\.?\/+)+/, '')
            .replace(/^\.$/, '')
            .replace(/\/+$/, ''),
        )
      : '';
    let files = normalizedFilter
      ? allFiles.filter(f => f.path === normalizedFilter || f.path.startsWith(normalizedFilter + '/'))
      : allFiles;

    // Filter by glob pattern
    if (pattern) {
      const regex = this.globToRegex(pattern);
      files = files.filter(f => regex.test(f.path));
    }

    if (files.length === 0) {
      return this.textResult(`No files found matching the criteria.`);
    }

    // Format output
    let output: string;
    switch (format) {
      case 'flat':
        output = this.formatFilesFlat(files, includeMetadata);
        break;
      case 'grouped':
        output = this.formatFilesGrouped(files, includeMetadata);
        break;
      case 'tree':
      default:
        output = this.formatFilesTree(files, includeMetadata, maxDepth);
        break;
    }

    return this.textResult(this.truncateOutput(output));
  }

  /**
   * Convert glob pattern to regex
   */
  private globToRegex(pattern: string): RegExp {
    const escaped = pattern
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')  // Escape special regex chars except * and ?
      .replace(/\*\*/g, '{{GLOBSTAR}}')       // Temp placeholder for **
      .replace(/\*/g, '[^/]*')                // * matches anything except /
      .replace(/\?/g, '[^/]')                 // ? matches single char except /
      .replace(/\{\{GLOBSTAR\}\}/g, '.*');    // ** matches anything including /
    return new RegExp(escaped);
  }

  /**
   * Format files as a flat list
   */
  private formatFilesFlat(files: { path: string; language: string; nodeCount: number }[], includeMetadata: boolean): string {
    const lines: string[] = [`## Files (${files.length})`, ''];

    for (const file of files.sort((a, b) => a.path.localeCompare(b.path))) {
      if (includeMetadata) {
        lines.push(`- ${file.path} (${file.language}, ${file.nodeCount} symbols)`);
      } else {
        lines.push(`- ${file.path}`);
      }
    }

    return lines.join('\n');
  }

  /**
   * Format files grouped by language
   */
  private formatFilesGrouped(files: { path: string; language: string; nodeCount: number }[], includeMetadata: boolean): string {
    const byLang = new Map<string, typeof files>();

    for (const file of files) {
      const existing = byLang.get(file.language) || [];
      existing.push(file);
      byLang.set(file.language, existing);
    }

    const lines: string[] = [`## Files by Language (${files.length} total)`, ''];

    // Sort languages by file count (descending)
    const sortedLangs = [...byLang.entries()].sort((a, b) => b[1].length - a[1].length);

    for (const [lang, langFiles] of sortedLangs) {
      lines.push(`### ${lang} (${langFiles.length})`);
      for (const file of langFiles.sort((a, b) => a.path.localeCompare(b.path))) {
        if (includeMetadata) {
          lines.push(`- ${file.path} (${file.nodeCount} symbols)`);
        } else {
          lines.push(`- ${file.path}`);
        }
      }
      lines.push('');
    }

    return lines.join('\n');
  }

  /**
   * Format files as a tree structure
   */
  private formatFilesTree(
    files: { path: string; language: string; nodeCount: number }[],
    includeMetadata: boolean,
    maxDepth?: number
  ): string {
    // Build tree structure
    interface TreeNode {
      name: string;
      children: Map<string, TreeNode>;
      file?: { language: string; nodeCount: number };
    }

    const root: TreeNode = { name: '', children: new Map() };

    for (const file of files) {
      const parts = file.path.split('/');
      let current = root;

      for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        if (!part) continue;

        if (!current.children.has(part)) {
          current.children.set(part, { name: part, children: new Map() });
        }
        current = current.children.get(part)!;

        // If this is the last part, it's a file
        if (i === parts.length - 1) {
          current.file = { language: file.language, nodeCount: file.nodeCount };
        }
      }
    }

    // Render tree
    const lines: string[] = [`## Project Structure (${files.length} files)`, ''];

    const renderNode = (node: TreeNode, prefix: string, isLast: boolean, depth: number): void => {
      if (maxDepth !== undefined && depth > maxDepth) return;

      const connector = isLast ? '└── ' : '├── ';
      const childPrefix = isLast ? '    ' : '│   ';

      if (node.name) {
        let line = prefix + connector + node.name;
        if (node.file && includeMetadata) {
          line += ` (${node.file.language}, ${node.file.nodeCount} symbols)`;
        }
        lines.push(line);
      }

      const children = [...node.children.values()];
      // Sort: directories first, then files, both alphabetically
      children.sort((a, b) => {
        const aIsDir = a.children.size > 0 && !a.file;
        const bIsDir = b.children.size > 0 && !b.file;
        if (aIsDir !== bIsDir) return aIsDir ? -1 : 1;
        return a.name.localeCompare(b.name);
      });

      for (let i = 0; i < children.length; i++) {
        const child = children[i]!;
        const nextPrefix = node.name ? prefix + childPrefix : prefix;
        renderNode(child, nextPrefix, i === children.length - 1, depth + 1);
      }
    };

    renderNode(root, '', true, 0);

    return lines.join('\n');
  }

  // =========================================================================
  // Symbol resolution helpers
  // =========================================================================

  /** Prefer a canonical exact path before loading the compatibility candidates. */
  private lookupIndexedFile(
    cg: CodeGraph,
    fileArg: string,
  ): { file?: ResolvedIndexedFile; candidates: ResolvedIndexedFile[]; noIndexedFiles: boolean } {
    const normalized = fileArg.replace(/\\/g, '/').replace(/^(?:\.?\/+)+/, '').replace(/\/+$/, '');
    // Resolve symlinks to the indexed canonical path, retaining the supplied
    // case. If two case-sensitive paths exist, an exact path must select itself.
    const wanted = canonicalFilePath(cg.getProjectRoot(), normalized);
    const exact = typeof cg.getFile === 'function' ? cg.getFile(wanted) : null;
    if (exact) return { file: exact, candidates: [], noIndexedFiles: false };

    // Basenames, case corrections and partial paths retain their existing
    // ordered fallback. Do not cache across awaits: the generation lease pins
    // the database file, not a perpetual SQLite snapshot.
    const files = cg.getFiles();
    const wantedLower = wanted.toLowerCase();
    let file = files.find((candidate) => candidate.path.toLowerCase() === wantedLower);
    let candidates: typeof files = [];
    if (!file) {
      candidates = files.filter((candidate) => candidate.path.toLowerCase().endsWith('/' + wantedLower));
      if (candidates.length === 1) file = candidates[0];
    }
    if (!file && candidates.length === 0) {
      candidates = files.filter((candidate) => candidate.path.toLowerCase().includes(wantedLower));
      if (candidates.length === 1) file = candidates[0];
    }
    return { file, candidates, noIndexedFiles: files.length === 0 };
  }

  /** Resolve a user-supplied indexed source path without reading arbitrary disk paths. */
  private resolveIndexedFile(
    cg: CodeGraph,
    fileArg: string,
  ): { file: ResolvedIndexedFile } | { result: string } {
    const { file: resolved, candidates, noIndexedFiles } = this.lookupIndexedFile(cg, fileArg);
    if (noIndexedFiles) return { result: 'no files are indexed; run `codegraph index` first' };
    if (!resolved && candidates.length > 1) {
      return {
        result: `matches ${candidates.length} indexed files; pass a longer path (${candidates.slice(0, 8).map((file) => file.path).join(', ')})`,
      };
    }
    if (!resolved) {
      return { result: `no indexed source file matches "${fileArg}"` };
    }
    return { file: { path: resolved.path, language: resolved.language } };
  }

  /** Render merged current-source ranges with no repeated dependency metadata. */
  private renderContextFileRanges(
    cg: CodeGraph,
    file: ResolvedIndexedFile,
    ranges: ContextFileRange[],
  ): string {
    if (CONFIG_LEAF_LANGUAGES.has(file.language)) {
      return `## ${file.path}\n\n> Configuration/data values are withheld for safety.`;
    }
    const abs = validatePathWithinRoot(cg.getProjectRoot(), file.path);
    let content: string | null = null;
    if (abs) {
      try { content = readSourceFileSync(abs); } catch { content = null; }
    }
    if (content === null) {
      return `## ${file.path}\n\n> Current source could not be read; the file may have moved since indexing.`;
    }

    const lines = content.split('\n');
    const ordered = ranges
      .filter((range) => range.start <= lines.length && range.end >= 1)
      .map((range) => ({
        start: Math.max(1, range.start),
        end: Math.min(lines.length, range.end),
        labels: [...new Set(range.labels)],
      }))
      .filter((range) => range.end >= range.start)
      .sort((left, right) => left.start - right.start || left.end - right.end);
    const merged: ContextFileRange[] = [];
    for (const range of ordered) {
      const previous = merged.at(-1);
      if (previous && range.start <= previous.end + 1) {
        previous.end = Math.max(previous.end, range.end);
        previous.labels = [...new Set([...previous.labels, ...range.labels])];
      } else {
        merged.push({ ...range, labels: [...range.labels] });
      }
    }

    if (merged.length === 0) {
      return `## ${file.path}\n\n> Requested indexed ranges are outside the current file; refresh the index or request a current exact boundary.`;
    }

    const summary = merged.map((range) => `${range.start}-${range.end}`).join(', ');
    const out = [`## ${file.path} — merged current-source ranges ${summary}`];
    for (const range of merged) {
      const labels = range.labels.length > 0 ? ` — ${range.labels.join('; ')}` : '';
      out.push(
        '',
        `### lines ${range.start}-${range.end}${labels}`,
        '',
        numberSourceLines(lines.slice(range.start - 1, range.end).join('\n'), range.start),
      );
    }
    return out.join('\n');
  }

  /**
   * Refuse an over-budget non-manifest batch before partial source reaches the
   * model context. The compact preflight reports actual rendered-size estimates
   * and exposes exact symbols already indexed inside the requested ranges, so
   * the next call can narrow to exact symbols/members or use native Read.
   */
  private renderContextPreflight(
    cg: CodeGraph,
    candidates: ContextSectionCandidate[],
    estimatedOutputChars: number,
    corrections: string[],
    misses: string[],
  ): string {
    const out: string[] = [
      '# Context preflight — source not emitted',
      '',
      '> This request was stopped before rendering source, preventing an over-budget batch or a partial response that omits trailing targets.',
    ];
    if (estimatedOutputChars > MCP_CONTEXT_MAX_OUTPUT_CHARS) {
      out.push(`- Estimated rendered source: about ${estimatedOutputChars} characters, above the ${MCP_CONTEXT_MAX_OUTPUT_CHARS}-character batch budget.`);
    } else {
      out.push(`- Estimated rendered source: about ${estimatedOutputChars} characters.`);
    }

    out.push('', '## Section estimates');
    for (const candidate of candidates) {
      out.push(`- ${candidate.label}: about ${candidate.estimatedChars} characters`);
    }

    const fileCandidates = candidates.filter((candidate) => candidate.file && candidate.ranges?.length);
    if (fileCandidates.length > 0) {
      out.push('', '## Exact symbols inside the requested ranges');
      for (const candidate of fileCandidates) {
        const nodes = cg.getNodesInFile(candidate.file!.path)
          .filter((node) => node.kind !== 'file' && node.kind !== 'import' && node.kind !== 'export')
          .filter((node) => candidate.ranges!.some((range) =>
            node.startLine <= range.end && (node.endLine ?? node.startLine) >= range.start
          ))
          .sort((left, right) => {
            const containerOrder = Number(!CONTAINER_NODE_KINDS.has(left.kind)) - Number(!CONTAINER_NODE_KINDS.has(right.kind));
            if (containerOrder !== 0) return containerOrder;
            const declarationOrder = Number(left.isDeclaration === true) - Number(right.isDeclaration === true);
            if (declarationOrder !== 0) return declarationOrder;
            return left.startLine - right.startLine;
          });
        const seen = new Set<string>();
        const exact = nodes.filter((node) => {
          const key = `${node.qualifiedName}\u0000${node.kind}\u0000${node.startLine}`;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        }).slice(0, 12);
        if (exact.length === 0) {
          out.push(`- \`${candidate.file!.path}\`: no indexed symbols in these ranges; narrow the text anchor or use native Read.`);
          continue;
        }
        out.push(
          `- \`${candidate.file!.path}\`: ` +
          exact.map((node) => `\`${displaySymbol(node)}\` (${node.kind}, :${node.startLine})`).join(', ') +
          (nodes.length > exact.length ? `, +${nodes.length - exact.length} more` : ''),
        );
      }
    }

    if (misses.length > 0) out.push('', '## Unresolved targets', ...misses);
    if (corrections.length > 0) out.push('', `> Automatically corrected before preflight: ${corrections.join('; ')}.`);
    out.push(
      '',
      '## Next call',
      '- Send one `targets` array with exact `symbol` targets or `{ symbol: <container>, members: [...] }` selected from the names above.',
      '- For non-symbol boundaries, use `{ file, text, contextLines }` anchors with a smaller contextLines, or split into smaller batches.',
      '- For raw line ranges, use native Read directly.',
    );
    return this.truncateOutput(out.join('\n'));
  }

  /** Return the nearest C++ access label without dumping the intervening class body. */
  private findCppAccessBoundaryLine(
    cg: CodeGraph,
    container: Node,
    memberStartLine: number,
  ): number | undefined {
    if (container.language !== 'cpp' && container.language !== 'c') return undefined;
    const abs = validatePathWithinRoot(cg.getProjectRoot(), container.filePath);
    if (!abs) return undefined;
    let lines: string[];
    try { lines = readSourceFileSync(abs).split('\n'); } catch { return undefined; }
    const start = Math.max(1, container.startLine);
    const end = Math.min(lines.length, memberStartLine - 1);
    for (let line = end; line >= start; line--) {
      if (/^\s*(?:public|protected|private)\s*:\s*(?:\/\/.*)?$/.test(lines[line - 1] ?? '')) return line;
    }
    return undefined;
  }

  /**
   * Enumerate every exact definition, including overloads, without a capped
   * name search. Misses go back to the caller for scoped raw-source evidence;
   * capitalization correction and approximate names are search-only opt-ins.
   */
  private findSymbolMatches(cg: CodeGraph, symbol: string): Node[] {
    return this.rankExactSymbolNodes(cg.getNodesBySymbolExact(symbol));
  }

  /**
   * Correct capitalization mistakes without turning a symbol lookup into a
   * broad scan. The FTS candidate set is bounded, then filtered back to an
   * exact case-insensitive leaf or qualified name.
   */
  private findCaseInsensitiveSymbolMatches(cg: CodeGraph, symbol: string): Node[] {
    const normalizeQualified = (value: string) => value.replace(/[.]/g, '::').toLowerCase();
    const wantedQualified = normalizeQualified(symbol);
    const parts = symbol.replace(/[.]/g, '::').split('::').filter(Boolean);
    const wantedLeaf = (parts.at(-1) ?? symbol).toLowerCase();
    const qualified = /[.\/]|::/.test(symbol);
    const candidates = cg.searchNodes(parts.at(-1) ?? symbol, { limit: 100 });
    const seen = new Set<string>();
    const matches: Node[] = [];
    for (const { node } of candidates) {
      const exact = qualified
        ? normalizeQualified(node.qualifiedName) === wantedQualified
        : node.name.toLowerCase() === wantedLeaf;
      if (!exact || seen.has(node.id)) continue;
      seen.add(node.id);
      matches.push(node);
    }
    return this.rankExactSymbolNodes(matches);
  }

  /**
   * A C++ class and its constructors share the same bare node name. For an
   * unpinned type lookup, return the container instead of presenting the class
   * and constructors as overload candidates. Explicit line/signature hints
   * retain the full set so callers can still request a constructor precisely.
   */
  private preferContainerMatches(
    matches: Node[],
    lineHint?: number,
    signatureHint?: string,
  ): Node[] {
    if (lineHint !== undefined || signatureHint) return matches;
    const containers = matches.filter((node) => CONTAINER_NODE_KINDS.has(node.kind));
    if (containers.length === 0) return matches;
    const normalizedQn = (value: string): string[] =>
      value.replace(/\./g, '::').split('::').filter(Boolean).map((part) => part.toLowerCase());
    const isConstructorOfContainer = (node: Node): boolean => {
      if (node.language !== 'cpp' || node.kind !== 'method') return false;
      const methodParts = normalizedQn(node.qualifiedName);
      if (methodParts.length < 2 || methodParts.at(-1) !== node.name.toLowerCase()) return false;
      const owner = methodParts.slice(0, -1);
      return containers.some((container) => {
        if (container.language !== 'cpp' || container.name !== node.name) return false;
        const containerParts = normalizedQn(container.qualifiedName);
        const shorter = owner.length <= containerParts.length ? owner : containerParts;
        const longer = owner.length <= containerParts.length ? containerParts : owner;
        return shorter.length > 0 && longer
          .slice(longer.length - shorter.length)
          .every((part, index) => part === shorter[index]);
      });
    };
    const withoutConstructors = matches.filter((node) => !isConstructorOfContainer(node));
    const filtered = withoutConstructors.length > 0 ? withoutConstructors : matches;
    // Drop C/C++ forward declarations (`class Foo;`, `isDeclaration === true`)
    // when a concrete container definition with the same canonical qualified
    // name is already present, so `refs`/`node`/`search` resolve the real type
    // without false ambiguity.
    const concreteContainers = new Set<string>();
    for (const node of filtered) {
      if (
        CONTAINER_NODE_KINDS.has(node.kind) &&
        (node.language === 'cpp' || node.language === 'c') &&
        node.isDeclaration !== true
      ) {
        concreteContainers.add(normalizedQn(node.qualifiedName).join('::'));
      }
    }
    if (concreteContainers.size === 0) return filtered;
    const withoutForwardDecls = filtered.filter((node) => {
      if (
        !CONTAINER_NODE_KINDS.has(node.kind) ||
        (node.language !== 'cpp' && node.language !== 'c') ||
        node.isDeclaration !== true
      ) {
        return true;
      }
      return !concreteContainers.has(normalizedQn(node.qualifiedName).join('::'));
    });
    return withoutForwardDecls.length > 0 ? withoutForwardDecls : filtered;
  }

  /**
   * Resolve one relationship-tool target without ever merging distinct
   * overloads or same-named symbols. A matching declaration and definition
   * are kept together because graph edges may attach to either endpoint.
   */
  private async resolveRelationshipTarget(
    cg: CodeGraph,
    args: Record<string, unknown>,
    tool: RelationshipTool,
  ): Promise<RelationshipTargetResolution> {
    const symbolValue = this.validateString(args.symbol, 'symbol', 512);
    if (typeof symbolValue !== 'string') return { result: symbolValue };
    const symbolText = symbolValue.trim();
    if (!symbolText) return { result: this.errorResult('symbol must not be blank') };

    const parsedSymbol = parseCallableLookup(symbolText);
    const implicitSignature = parsedSymbol.signature;
    const symbol = parsedSymbol.symbol;
    const fileValue = this.validateOptionalPath(args.file, 'file');
    if (fileValue !== undefined && typeof fileValue !== 'string') return { result: fileValue };
    const file = fileValue?.trim() || undefined;
    if (args.file !== undefined && !file) {
      return { result: this.errorResult('file must not be blank') };
    }
    if (args.line !== undefined &&
        (typeof args.line !== 'number' || !Number.isInteger(args.line) || args.line < 1)) {
      return { result: this.errorResult('line must be a positive integer') };
    }
    const line = args.line as number | undefined;
    const signatureValue = args.signature === undefined
      ? implicitSignature
      : this.validateString(args.signature, 'signature', 1024);
    if (signatureValue !== undefined && typeof signatureValue !== 'string') {
      return { result: signatureValue };
    }
    const signature = signatureValue?.trim() || undefined;
    if (args.signature !== undefined && !signature) {
      return { result: this.errorResult('signature must not be blank') };
    }

    const strictExact = tool === 'refs' || tool === 'call_path';
    const lookup = strictExact
      ? { nodes: this.exactReferenceTargets(cg, symbol), note: '' }
      : this.findAllSymbols(cg, symbol);
    if (lookup.nodes.length === 0) {
      const needle = strictExact ? null : this.rawEvidenceNeedle(symbol);
      const evidence = needle
        ? await this.renderRawEvidence(cg, [{ label: symbolText, needle, path: file }])
        : '';
      return {
        result: this.textResult([`Symbol "${symbol}" not found in the codebase`, evidence].filter(Boolean).join('\n\n')),
      };
    }
    const allCandidates = lookup.nodes;
    const narrowed = this.narrowSymbolMatches(allCandidates, file, line);
    if (!narrowed.fileMatched || !narrowed.lineMatched) {
      const needle = strictExact ? null : this.rawEvidenceNeedle(symbol);
      const evidence = needle && file
        ? await this.renderRawEvidence(cg, [{ label: symbolText, needle, path: file }])
        : '';
      return {
        result: this.textResult([
          this.formatSymbolHintWarning(symbol, narrowed),
          '',
          `> No ${tool} traversal was run. Correct the file/line assertion; do not infer one overload's relationships from these candidates.`,
          evidence ? `\n${evidence}` : '',
        ].join('\n')),
      };
    }

    let selected = this.preferContainerMatches(narrowed.matches, line, signature);
    if (signature) {
      // A separately supplied C++ signature may also assert an owner. Apply
      // that assertion before comparing parameter types across overloads.
      let signatureScope = selected;
      if (strictExact && args.signature !== undefined) {
        const parsed = parseCallableLookup(signature);
        if (parsed.signature && parsed.symbol.includes('::') && parsed.symbol !== symbol) {
          const ownerMatches = new Set(this.exactReferenceTargets(cg, parsed.symbol).map(node => node.id));
          signatureScope = selected.filter(node => ownerMatches.has(node.id));
        }
      }
      const signatureMatches = this.matchingNodesBySignature(signatureScope, signature);
      if (signatureMatches.length === 0) {
        return {
          result: this.textResult([
            this.formatRelationshipSignatureMiss(tool, symbol, signature, selected),
            '> Raw-source fallback was skipped: exact structured symbol candidates already exist, so this is a signature assertion mismatch rather than a graph miss.',
          ].filter(Boolean).join('\n\n')),
        };
      }
      selected = signatureMatches;
    }

    const groups = this.relationshipOverloadGroups(cg, selected, allCandidates);
    if (groups.length !== 1) {
      return {
        result: this.textResult(this.formatRelationshipAmbiguity(tool, symbol, groups)),
      };
    }

    const nodes = groups[0]!;
    const primary = this.rankExactSymbolNodes(nodes)[0]!;
    const lookupNote = lookup.note.includes('No exact match') || lookup.note.includes('Case-insensitive')
      ? lookup.note.split('\n\n> **Note:** Found')[0]!
      : '';
    return {
      target: {
        symbol,
        signature: primary.signature?.replace(/\s+/g, ' ').trim() || signature,
        nodes,
        primary,
        lookupNote,
      },
    };
  }

  private exactReferenceTargets(cg: CodeGraph, symbol: string): Node[] {
    const nodes = cg.getNodesBySymbolExact(symbol);
    if (!symbol.includes('::') && !symbol.includes('.')) return nodes;
    // In C++ A::method names a semantic owner. A directory named A is
    // insufficient evidence that another class's method is the requested one.
    const requested = canonicalQualifiedName(symbol);
    return nodes.filter(node => {
      if (node.language !== 'cpp' || node.kind === 'file') return true;
      const actual = canonicalQualifiedName(node.qualifiedName);
      return actual === requested || actual.endsWith(`::${requested}`);
    });
  }

  /** Group selected nodes by logical overload and include their paired endpoint. */
  private relationshipOverloadGroups(
    cg: CodeGraph,
    selected: Node[],
    allCandidates: Node[],
  ): Node[][] {
    const uniqueSelected = [...new Map(selected.map((node) => [node.id, node])).values()];
    if (this.omitRelationshipDetails()) return uniqueSelected.map(node => [node]);
    if (uniqueSelected.length > MCP_RELATIONSHIP_MAX_GROUPING_CANDIDATES) {
      // A high-frequency bare symbol is already ambiguous. Returning stable
      // singleton groups preserves that fact without running synchronous
      // all-pairs work or declaration fallback lookups on the MCP event loop.
      return this.rankExactSymbolNodes(uniqueSelected).map((node) => [node]);
    }

    const legacyFallbackSkipped = this.relationshipFallbackExceedsBudget(
      uniqueSelected.length,
      allCandidates.length,
    );
    // When the legacy all-candidate pass is too broad, keep the cache scoped to
    // the selected nodes. Modern indexes still expand authoritative `defines`
    // edges below; an old edge-less index may omit a compact partner pointer,
    // but it cannot wedge the daemon.
    const cache = this.createRelationshipOverloadCache(
      legacyFallbackSkipped ? uniqueSelected : allCandidates,
    );
    const groups: Node[][] = [];
    for (const node of uniqueSelected) {
      const existing = groups.find((group) =>
        group.some((member) => this.sameRelationshipOverload(cg, member, node, cache))
      );
      if (existing) existing.push(node);
      else groups.push([node]);
    }

    if (!legacyFallbackSkipped) {
      // Compare candidates only with the selected anchors, not with endpoints
      // appended during this pass. This makes the comparison count exactly
      // bounded by selected.length × allCandidates.length.
      const anchors = groups.map((group) => [...group]);
      for (let index = 0; index < groups.length; index++) {
        const group = groups[index]!;
        const groupAnchors = anchors[index]!;
        const memberIds = new Set(group.map((member) => member.id));
        for (const candidate of allCandidates) {
          if (
            !memberIds.has(candidate.id) &&
            groupAnchors.some((member) => this.sameRelationshipOverload(cg, member, candidate, cache))
          ) {
            group.push(candidate);
            memberIds.add(candidate.id);
          }
        }
      }
    }
    return groups.map((group) => this.expandDeclarationDefinitionEndpoints(cg, group, cache));
  }

  private relationshipFallbackExceedsBudget(selectedCount: number, candidateCount: number): boolean {
    return selectedCount > 0 &&
      candidateCount > Math.floor(MCP_RELATIONSHIP_MAX_FALLBACK_COMPARISONS / selectedCount);
  }

  private createRelationshipOverloadCache(candidates: Node[]): RelationshipOverloadCache {
    const candidatesByName = new Map<string, Node[]>();
    for (const candidate of candidates) {
      const bucket = candidatesByName.get(candidate.name);
      if (bucket) bucket.push(candidate);
      else candidatesByName.set(candidate.name, [candidate]);
    }
    for (const [name, bucket] of candidatesByName) {
      const unique = [...new Map(bucket.map((node) => [node.id, node])).values()];
      candidatesByName.set(name, unique);
    }
    return {
      parameterKeys: new Map(),
      definitionsByDeclaration: new Map(),
      candidatesByName,
      remainingFallbackComparisons: MCP_RELATIONSHIP_MAX_FALLBACK_COMPARISONS,
    };
  }

  /** Expand a selected overload through authoritative or canonical decl/def pairing. */
  private expandDeclarationDefinitionEndpoints(
    cg: CodeGraph,
    selected: Node[],
    cache?: RelationshipOverloadCache,
  ): Node[] {
    const endpoints = new Map(selected.map((node) => [node.id, node]));
    const queue = [...selected];
    const add = (candidate: Node | null | undefined, source: Node): void => {
      if (!candidate || endpoints.has(candidate.id)) return;
      if (!this.sameRelationshipOverload(cg, source, candidate, cache)) return;
      endpoints.set(candidate.id, candidate);
      queue.push(candidate);
    };

    for (let index = 0; index < queue.length; index++) {
      const node = queue[index]!;
      if (node.isDeclaration === true) {
        add(this.indexedDefinitionForDeclaration(cg, node, cache), node);
      }
      for (const edge of [...cg.getIncomingEdges(node.id, ['defines']), ...cg.getOutgoingEdges(node.id, ['defines'])]) {
        if (edge.kind !== 'defines') continue;
        const otherId = edge.source === node.id ? edge.target : edge.source;
        add(cg.getNode(otherId), node);
      }
    }
    return this.rankExactSymbolNodes([...endpoints.values()]);
  }

  /**
   * Expand one precise override upward to its base virtual declaration(s)
   * through authoritative virtual-dispatch links so `callers` on a derived
   * implementation includes call sites attached to the base virtual method.
   *
   * Direction matters: synthesized `cpp-override` / `interface-impl` edges
   * point base -> override (follow incoming edges to the base); native
   * `overrides` edges point override -> base (follow outgoing edges to the
   * base). Walking downward from a base virtual method (e.g. `device_t::device_start`
   * with 4,148 overrides) is both semantically wrong and O(N^2).
   */
  private relationshipDispatchFamily(cg: CodeGraph, selected: Node[]): Node[] {
    const family = new Map(selected.map((node) => [node.id, node]));
    const queue = [...selected];
    const isSynthDispatchEdge = (edge: Edge): boolean =>
      edge.kind === 'calls' && edge.provenance === 'heuristic' &&
      (edge.metadata?.synthesizedBy === 'cpp-override' || edge.metadata?.synthesizedBy === 'interface-impl');
    const compatible = (left: Node, right: Node): boolean => {
      if (left.name !== right.name) return false;
      const leftKey = cppOverloadKey(left);
      const rightKey = cppOverloadKey(right);
      if (leftKey !== null && rightKey !== null) return cppParameterKeysMatch(leftKey, rightKey);
      const normalize = (value: string | undefined) => (value ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
      const leftSignature = normalize(left.signature);
      const rightSignature = normalize(right.signature);
      return !leftSignature || !rightSignature || leftSignature === rightSignature;
    };

    const addBaseEndpoint = (node: Node, otherId: string): boolean => {
      if (family.size >= 64) return false;
      if (family.has(otherId)) return true;
      const other = cg.getNode(otherId);
      if (!other || !compatible(node, other)) return true;
      family.set(other.id, other);
      queue.push(other);
      // A base dispatch endpoint may itself be a C++ declaration. Pull its
      // exact definition/declaration partner via O(1) `defines` edges instead
      // of rescanning all same-named nodes across the repository.
      const partners = this.expandDeclarationDefinitionEndpoints(cg, [other]);
      for (const partner of partners) {
        if (family.size >= 64) break;
        if (family.has(partner.id)) continue;
        family.set(partner.id, partner);
        queue.push(partner);
      }
      return family.size < 64;
    };

    for (let index = 0; index < queue.length && family.size < 64; index++) {
      const node = queue[index]!;
      for (const edge of cg.getIncomingEdges(node.id, ['calls'])) {
        if (!isSynthDispatchEdge(edge)) continue;
        if (!addBaseEndpoint(node, edge.source)) break;
      }
      if (family.size >= 64) break;
      for (const edge of cg.getOutgoingEdges(node.id, ['overrides'])) {
        if (edge.kind !== 'overrides') continue;
        if (!addBaseEndpoint(node, edge.target)) break;
      }
    }
    return this.rankExactSymbolNodes([...family.values()]);
  }

  /** True only for two indexed endpoints representing the same callable overload. */
  private sameRelationshipOverload(
    cg: CodeGraph,
    left: Node,
    right: Node,
    cache?: RelationshipOverloadCache,
  ): boolean {
    if (left.id === right.id) return true;
    if (left.name !== right.name) return false;
    // Two concrete definitions are distinct graph roots even when their text
    // signature is identical (same-named methods can live on different types,
    // and duplicate definitions should never be silently merged).
    if (left.isDeclaration !== true && right.isDeclaration !== true) return false;

    const leftKey = this.relationshipParameterKey(left, cache);
    const rightKey = this.relationshipParameterKey(right, cache);
    if (leftKey === null || rightKey === null || !cppParameterKeysMatch(leftKey, rightKey)) return false;

    // A declaration shared by two implementations cannot identify either one.
    // Pair only through a unique definition, including when both sides are declarations.
    const leftDefinition = left.isDeclaration ? this.indexedDefinitionForDeclaration(cg, left, cache) : left;
    if (!leftDefinition) return false;
    const rightDefinition = right.isDeclaration ? this.indexedDefinitionForDeclaration(cg, right, cache) : right;
    return leftDefinition.id === rightDefinition?.id;
  }

  private relationshipParameterKey(node: Node, cache?: RelationshipOverloadCache): string | null {
    if (!cache) return cppOverloadKey(node);
    if (!cache.parameterKeys.has(node.id)) {
      cache.parameterKeys.set(node.id, cppOverloadKey(node));
    }
    return cache.parameterKeys.get(node.id) ?? null;
  }

  private formatRelationshipTarget(target: ResolvedRelationshipTarget): string {
    const signature = target.signature || target.symbol;
    return `${signature} [${target.primary.filePath}:${target.primary.startLine}]`;
  }

  private formatRelationshipAmbiguity(
    tool: RelationshipTool,
    symbol: string,
    groups: Node[][],
  ): string {
    const lines = [
      `## Ambiguous relationship target: ${symbol}`,
      '',
      `Found ${groups.length} distinct overload/symbol candidates. No ${tool} traversal was run; results were not aggregated.`,
      '',
      '### Exact candidates',
    ];
    for (const group of groups.slice(0, 12)) {
      const node = this.rankExactSymbolNodes(group)[0]!;
      const signature = node.signature?.replace(/\s+/g, ' ').trim() || displaySymbol(node);
      lines.push(`- \`${signature}\` — ${node.kind}, ${node.filePath}:${node.startLine}`);
    }
    if (groups.length > 12) lines.push(`- … +${groups.length - 12} more candidates`);
    lines.push(
      '',
      `Retry \`${tool}\` with one candidate's \`file\` plus \`line\`, or copy its \`signature\`.`,
      `Example: { symbol: ${JSON.stringify(symbol)}, file: ${JSON.stringify(groups[0]![0]!.filePath)}, line: ${groups[0]![0]!.startLine} }`,
      'Do not infer any individual overload\'s relationships from an aggregate of these candidates.',
    );
    return lines.join('\n');
  }

  private formatRelationshipSignatureMiss(
    tool: RelationshipTool,
    symbol: string,
    signature: string,
    candidates: Node[],
  ): string {
    const lines = [
      `## Signature hint did not match: ${signature}`,
      '',
      `No ${tool} traversal was run for \`${symbol}\`. Exact candidates in the selected file/line scope:`,
    ];
    for (const node of candidates.slice(0, 12)) {
      const candidateSignature = node.signature?.replace(/\s+/g, ' ').trim() || displaySymbol(node);
      lines.push(`- \`${candidateSignature}\` — ${node.filePath}:${node.startLine}`);
    }
    if (candidates.length > 12) lines.push(`- … +${candidates.length - 12} more candidates`);
    lines.push('', 'Copy one candidate signature exactly or use its file and definition line.');
    return lines.join('\n');
  }

  /** Result of applying optional file/line assertions to same-name symbols. */
  private narrowSymbolMatches(
    matches: Node[],
    fileHint?: string,
    lineHint?: number,
  ): { matches: Node[]; fileMatched: boolean; lineMatched: boolean; hintedCandidates: Node[] } {
    if (!fileHint && lineHint === undefined) {
      return { matches, fileMatched: true, lineMatched: true, hintedCandidates: matches };
    }
    const norm = (p: string) => p.replace(/\\/g, '/').toLowerCase();
    let narrowed = matches;
    let fileMatched = !fileHint;
    if (fileHint) {
      const fh = norm(fileHint);
      const byFile = narrowed.filter((n) => norm(n.filePath).endsWith(fh) || norm(n.filePath).includes(fh));
      fileMatched = byFile.length > 0;
      if (fileMatched) narrowed = byFile;
    }
    const hintedCandidates = narrowed;
    // A line number is meaningful only after an optional file assertion has
    // succeeded. Applying it across every file after a bad file hint could
    // accidentally collapse to an unrelated same-named function whose range
    // happens to contain that number.
    let lineMatched = lineHint === undefined || !fileMatched;
    if (lineHint !== undefined && fileMatched) {
      const containing = narrowed.filter((n) =>
        n.startLine <= lineHint && (n.endLine ?? n.startLine) >= lineHint
      );
      lineMatched = containing.length > 0;
      if (lineMatched) narrowed = containing;
    }
    return {
      matches: narrowed.length > 0 ? narrowed : matches,
      fileMatched,
      lineMatched,
      hintedCandidates,
    };
  }

  /** Make an invalid file/line assertion visible instead of silently guessing. */
  private formatSymbolHintWarning(
    symbol: string,
    result: { fileMatched: boolean; lineMatched: boolean; hintedCandidates: Node[] },
  ): string {
    if (result.fileMatched && result.lineMatched) return '';
    const reason = !result.fileMatched
      ? 'the file hint matched no exact symbol candidate'
      : 'the line hint is outside every matching symbol body';
    const candidates = result.hintedCandidates.slice(0, 8).map((node) => {
      const signature = node.signature?.replace(/\s+/g, ' ').trim() || displaySymbol(node);
      return `- \`${signature}\` — ${formatDefinitionLocation(node)}`;
    });
    const more = result.hintedCandidates.length > 8
      ? [`- … +${result.hintedCandidates.length - 8} more candidates`]
      : [];
    return [
      `> ⚠️ The file/line hint for \`${symbol}\` was not applied: ${reason}. No nearest overload was selected.`,
      '> Exact candidates:',
      ...candidates,
      ...more,
      '> Use the exact definition file and line, or copy the full signature when the request accepts `signature`.',
    ].join('\n');
  }

  /**
   * A precise node result still names sibling overloads compactly. This lets a
   * caller notice a declaration-only or differently-typed overload without a
   * second codegraph_search call, while keeping their bodies out of the answer.
   */
  private formatOtherOverloadSummary(cg: CodeGraph, symbol: string, selected: Node): string {
    if (this.omitRelationshipDetails()) return '';
    if (!selected.signature || !selected.signature.includes('(')) return '';
    const sameCallableFamily = (node: Node): boolean => {
      if (node.id === selected.id || node.name !== selected.name) return false;
      if (node.language === 'cpp' && selected.language === 'cpp') {
        return cppCallableOwnersMatch(node, selected);
      }
      // Do not describe same-named functions in unrelated modules/classes as
      // "overloads" (for example stage_detect::run vs stage_apply::run).
      return node.filePath === selected.filePath &&
        node.qualifiedName === selected.qualifiedName;
    };
    const others = this.findSymbolMatches(cg, symbol).filter(sameCallableFamily);
    if (others.length === 0) return '';
    const selectedKey = cppOverloadKey(selected);
    const relevant = others.filter((node) => {
      const key = cppOverloadKey(node);
      return key === null || selectedKey === null || !cppParameterKeysMatch(key, selectedKey);
    });
    if (relevant.length === 0) return '';
    const shown = relevant.slice(0, 6).map((node) => {
      const signature = node.signature?.replace(/\s+/g, ' ').trim() || displaySymbol(node);
      const role = this.indexedDefinitionRole(cg, node);
      return `- \`${signature}\` — ${role}, ${formatDefinitionLocation(node)}`;
    });
    if (relevant.length > 6) shown.push(`- … +${relevant.length - 6} more overloads`);
    return ['### Other overloads (summary only)', ...shown].join('\n');
  }

  /** Narrow same-name overloads by indexed signature while keeping a bad hint non-destructive. */
  private narrowMatchesBySignature(matches: Node[], signatureHint?: string): Node[] {
    if (matches.length <= 1 || !signatureHint) return matches;
    const narrowed = this.matchingNodesBySignature(matches, signatureHint);
    return narrowed.length > 0 ? narrowed : matches;
  }

  /** Strict signature matcher used when a relationship target must not guess. */
  private matchingNodesBySignature(matches: Node[], signatureHint: string): Node[] {
    const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
    const stripReturnType = (value: string) => {
      const paren = value.indexOf('(');
      if (paren < 0) return value;
      const prefix = value.slice(0, paren).trim();
      const callable = prefix.split(/\s+/).at(-1) ?? prefix;
      return callable + value.slice(paren);
    };
    // C++ identifiers (including user-defined parameter types) are case-sensitive.
    // Other languages retain the existing case-insensitive signature hint contract.
    const fold = (node: Node, value: string) => node.language === 'cpp' ? value : value.toLowerCase();
    const wanted = stripReturnType(normalize(signatureHint));
    const exact = matches.filter((node) => fold(node, normalize(node.signature ?? '')) === fold(node, wanted));
    if (exact.length > 0) return exact;
    const callableExact = matches.filter((node) => fold(node, stripReturnType(normalize(node.signature ?? ''))) === fold(node, wanted));
    if (callableExact.length > 0) return callableExact;
    const canonicalCpp = matches.filter((node) => {
      if (node.language !== 'cpp') return false;
      const wantedKey = cppOverloadKey({ name: node.name, signature: signatureHint });
      const nodeKey = cppOverloadKey(node);
      return wantedKey !== null && nodeKey !== null && cppParameterKeysMatch(wantedKey, nodeKey);
    });
    if (canonicalCpp.length > 0) return canonicalCpp;
    const containing = matches.filter((node) =>
      (node.language !== 'cpp' || cppOverloadKey({ name: node.name, signature: signatureHint }) === null) &&
      fold(node, stripReturnType(normalize(node.signature ?? ''))).includes(fold(node, wanted)));
    return containing;
  }

  /**
   * Resolve whether a callable declaration has an indexed definition for the
   * same overload. Parameter keys prevent a stale cross-overload `defines`
   * edge from making a declaration-only overload look implemented.
   */
  private indexedDefinitionForDeclaration(
    cg: CodeGraph,
    declaration: Node,
    cache?: RelationshipOverloadCache,
  ): Node | null {
    if (!declaration.isDeclaration) return null;
    if (cache?.definitionsByDeclaration.has(declaration.id)) {
      return cache.definitionsByDeclaration.get(declaration.id) ?? null;
    }
    const declarationParameters = this.relationshipParameterKey(declaration, cache);
    if (declarationParameters === null) {
      cache?.definitionsByDeclaration.set(declaration.id, null);
      return null;
    }

    const cFamily = declaration.language === 'c' || declaration.language === 'cpp';
    const sameOverload = (candidate: Node): boolean => {
      if (candidate.isDeclaration || candidate.name !== declaration.name) return false;
      if (candidate.language !== declaration.language &&
          !(cFamily && (candidate.language === 'c' || candidate.language === 'cpp'))) return false;
      if (candidate.qualifiedName !== declaration.qualifiedName &&
          !cppCallableOwnersMatch(candidate, declaration, true)) return false;
      const key = this.relationshipParameterKey(candidate, cache);
      return key !== null && cppParameterKeysMatch(key, declarationParameters);
    };
    const linked = new Map<string, Node>();
    for (const edge of cg.getIncomingEdges(declaration.id, ['defines'])) {
      if (edge.kind !== 'defines' || linked.has(edge.source)) continue;
      const candidate = cg.getNode(edge.source);
      if (candidate && sameOverload(candidate)) linked.set(candidate.id, candidate);
      if (linked.size > 1) break;
    }
    let definition = linked.size === 1 ? linked.values().next().value ?? null : null;
    if (linked.size === 0 && cFamily) {
      // Older indexes may lack the defines edge. Count compatible definitions,
      // failing closed when the shared lookup exhausts its comparison budget.
      const candidates = cache?.candidatesByName.get(declaration.name) ?? cg.getNodesByName(declaration.name);
      for (const candidate of candidates) {
        if (cache && cache.remainingFallbackComparisons <= 0) {
          definition = null;
          break;
        }
        if (cache) cache.remainingFallbackComparisons--;
        if (!sameOverload(candidate)) continue;
        if (definition && definition.id !== candidate.id) {
          definition = null;
          break;
        }
        definition = candidate;
      }
    }
    cache?.definitionsByDeclaration.set(declaration.id, definition);
    return definition;
  }

  /** Compact role text shared by node/context overload summaries. */
  private indexedDefinitionRole(cg: CodeGraph, node: Node): string {
    if (!node.isDeclaration) return 'definition';
    if (this.relationshipsPending()) return 'declaration';
    return this.indexedDefinitionForDeclaration(cg, node)
      ? 'declaration'
      : 'declaration — no indexed definition found for this exact overload';
  }

  /**
   * Render every distinct overload for one context target. A definition's
   * linked C/C++ declaration is collapsed because the definition section
   * already points at it; unpaired declarations remain visible (they may be a
   * genuinely declaration-only overload, as in the OceanBase regression).
   */
  private async renderContextOverloads(
    cg: CodeGraph,
    symbol: string,
    matches: Node[],
    includeRelations: boolean,
  ): Promise<string> {
    const linkedDeclarations = new Set<string>();
    const matchesById = new Map(matches.map((node) => [node.id, node]));
    for (const node of matches) {
      if (node.isDeclaration) continue;
      const definitionParameters = cppOverloadKey(node);
      for (const edge of cg.getOutgoingEdges(node.id, ['defines'])) {
        if (edge.kind !== 'defines' || definitionParameters === null) continue;
        const declaration = matchesById.get(edge.target);
        const declarationParameters = declaration ? cppOverloadKey(declaration) : null;
        if (
          declaration?.isDeclaration &&
          declarationParameters !== null &&
          cppParameterKeysMatch(declarationParameters, definitionParameters)
        ) {
          linkedDeclarations.add(edge.target);
        }
      }
    }
    // Older indexes may have both endpoints but lack the synthesized edge.
    // Apply the same owner + canonical-parameter fallback used by node/search
    // so batch context does not render one overload twice.
    for (const declaration of matches) {
      if (!declaration.isDeclaration || linkedDeclarations.has(declaration.id)) continue;
      const definition = this.indexedDefinitionForDeclaration(cg, declaration);
      if (definition && matchesById.has(definition.id)) {
        linkedDeclarations.add(declaration.id);
      }
    }
    const distinct = matches.filter((node) => !linkedDeclarations.has(node.id));
    const candidates = distinct.length > 0 ? distinct : matches;
    const out: string[] = [
      `## ${symbol} — ${candidates.length} distinct overload candidate${candidates.length === 1 ? '' : 's'}`,
    ];
    if (linkedDeclarations.size > 0) {
      out.push(`_${linkedDeclarations.size} paired declaration${linkedDeclarations.size === 1 ? '' : 's'} collapsed into the definition pointer._`);
    }
    out.push('', '### Candidates');
    for (const node of candidates) {
      const signature = node.signature?.replace(/\s+/g, ' ').trim() || displaySymbol(node);
      const role = this.indexedDefinitionRole(cg, node);
      out.push(`- \`${signature}\` — ${role}, ${formatDefinitionLocation(node)}`);
    }
    out.push('', '### Source');

    const rendered: string[] = [];
    let used = out.join('\n').length;
    const bodyBudget = MCP_CONTEXT_MAX_CHARS_PER_TARGET - 600;
    const omitted: Node[] = [];
    for (const node of candidates) {
      const section = await this.renderNodeSection(cg, node, true, includeRelations);
      if (rendered.length === 0 || used + section.text.length <= bodyBudget) {
        rendered.push(section.text);
        used += section.text.length;
      } else {
        omitted.push(node);
      }
    }
    out.push(rendered.join('\n\n---\n\n'));
    if (omitted.length > 0) {
      out.push('', '### Bodies omitted by the per-target budget');
      for (const node of omitted) {
        out.push(`- \`${node.signature ?? displaySymbol(node)}\` — ${formatDefinitionLocation(node)}`);
      }
      out.push('Use the listed signature as the target `signature` hint only if that body is required.');
    }
    return out.join('\n');
  }

  /** Exact candidates for relationship disambiguation; never substitute a similar name. */
  private findAllSymbols(cg: CodeGraph, symbol: string): { nodes: Node[]; note: string } {
    const nodes = this.findSymbolMatches(cg, symbol);
    if (nodes.length <= 1) return { nodes, note: '' };
    const locations = nodes.map(node => `${node.kind} at ${node.filePath}:${node.startLine}`);
    const note = `\n\n> **Note:** Found ${nodes.length} exact symbols named "${symbol}": ${locations.join(', ')}`;
    return { nodes, note };
  }

  /**
   * Truncate output if it exceeds the maximum length
   */
  private truncateOutput(text: string): string {
    if (text.length <= MAX_OUTPUT_LENGTH) return text;
    const truncated = text.slice(0, MAX_OUTPUT_LENGTH);
    const lastNewline = truncated.lastIndexOf('\n');
    const cutPoint = lastNewline > MAX_OUTPUT_LENGTH * 0.8 ? lastNewline : MAX_OUTPUT_LENGTH;
    return truncated.slice(0, cutPoint) + '\n\n... (output truncated)';
  }

  /** Truncate at a line boundary without applying the global 15K budget. */
  private truncateAtLine(text: string, maxChars: number): string {
    if (text.length <= maxChars) return text;
    const cut = text.slice(0, maxChars);
    const lastNewline = cut.lastIndexOf('\n');
    return cut.slice(0, lastNewline > maxChars * 0.7 ? lastNewline : maxChars);
  }

  // =========================================================================
  // Formatting helpers (compact by default to reduce context usage)
  // =========================================================================

  /**
   * Stable re-order of FTS-returned candidates: generated files (.pb.go,
   * _grpc.pb.go, …) sink; within each group definitions rank before
   * declarations (prototypes) so the agent sees the implementation body
   * before the header signature. Preserves FTS/BM25 order within a group.
   */
  private rankSearchResults(results: SearchResult[], pathHint?: string): SearchResult[] {
    const originalOrder = new Map(results.map((result, index) => [result.node.id, index]));
    return [...results].sort((a, b) => {
      if (pathHint) {
        const relevanceOrder = b.score - a.score;
        if (relevanceOrder !== 0) return relevanceOrder;
        const pathOrder = comparePathSimilarity(a.node.filePath, b.node.filePath, pathHint);
        if (pathOrder !== 0) return pathOrder;
      }
      const aGen = isGeneratedFile(a.node.filePath) ? 1 : 0;
      const bGen = isGeneratedFile(b.node.filePath) ? 1 : 0;
      if (aGen !== bGen) return aGen - bGen;
      const aDecl = a.node.isDeclaration === true ? 1 : 0;
      const bDecl = b.node.isDeclaration === true ? 1 : 0;
      return aDecl - bDecl ||
        (originalOrder.get(a.node.id) ?? 0) - (originalOrder.get(b.node.id) ?? 0);
    });
  }

  /** Search-only path ranking; never changes declaration/definition primary selection. */
  private rankSearchCandidatesByPath(nodes: Node[], pathHint?: string): Node[] {
    const baseline = this.rankExactSymbolNodes(nodes);
    if (!pathHint) return baseline;
    const baselineOrder = new Map(baseline.map((node, index) => [node.id, index]));
    const pathScores = new Map<string, ReturnType<typeof scorePathSimilarity>>();
    const scoreFor = (filePath: string): ReturnType<typeof scorePathSimilarity> => {
      let score = pathScores.get(filePath);
      if (!score) {
        score = scorePathSimilarity(filePath, pathHint);
        pathScores.set(filePath, score);
      }
      return score;
    };
    return [...baseline].sort((left, right) =>
      comparePathSimilarityScores(scoreFor(left.filePath), scoreFor(right.filePath)) ||
      (baselineOrder.get(left.id) ?? 0) - (baselineOrder.get(right.id) ?? 0));
  }

  /** Stable exact-symbol ranking shared by search/node/callers helpers. */
  private rankExactSymbolNodes(nodes: Node[]): Node[] {
    const generatedByPath = new Map<string, boolean>();
    const generated = (filePath: string): boolean => {
      if (!generatedByPath.has(filePath)) {
        generatedByPath.set(filePath, isGeneratedFile(filePath));
      }
      return generatedByPath.get(filePath) ?? false;
    };
    return [...nodes].sort((a, b) => {
      const declarationOrder = Number(a.isDeclaration === true) - Number(b.isDeclaration === true);
      if (declarationOrder !== 0) return declarationOrder;
      const generatedOrder = Number(generated(a.filePath)) - Number(generated(b.filePath));
      if (generatedOrder !== 0) return generatedOrder;
      const qualifiedOrder = a.qualifiedName.localeCompare(b.qualifiedName);
      if (qualifiedOrder !== 0) return qualifiedOrder;
      const kindOrder = a.kind.localeCompare(b.kind);
      if (kindOrder !== 0) return kindOrder;
      const pathOrder = a.filePath.localeCompare(b.filePath);
      if (pathOrder !== 0) return pathOrder;
      return a.startLine - b.startLine;
    });
  }

  private formatSearchResults(cg: CodeGraph, results: SearchResult[], omitted: Node[] = []): string {
    const lines: string[] = [`## Search Results (${results.length} found)`, ''];
    let declarationOnlyCount = 0;
    const relationshipsReady = !this.relationshipsPending();
    const overloadCaches = new Map<string, RelationshipOverloadCache>();
    const overloadCacheFor = (node: Node): RelationshipOverloadCache => {
      let cache = overloadCaches.get(node.name);
      if (!cache) {
        cache = this.createRelationshipOverloadCache(cg.getNodesByName(node.name));
        overloadCaches.set(node.name, cache);
      }
      return cache;
    };
    const isUnpaired = (node: Node, probeCount = 0): boolean => {
      if (!node.isDeclaration || !relationshipsReady) return false;
      const cache = overloadCacheFor(node);
      if (this.relationshipFallbackExceedsBudget(probeCount, cache.candidatesByName.get(node.name)?.length ?? 0)) return false;
      return this.relationshipParameterKey(node, cache) !== null &&
        this.indexedDefinitionForDeclaration(cg, node, cache) === null;
    };

    for (const result of results) {
      const { node } = result;
      const location = node.startLine ? `:${node.startLine}` : '';
      // Compact format: one line per result with key info.
      // Tag prototypes so the agent knows to follow the `defines` edge to
      // the definition for the real body/callees rather than dead-ending.
      const declarationOnly = isUnpaired(node);
      if (declarationOnly) declarationOnlyCount++;
      const declTag = node.isDeclaration === true
        ? declarationOnly
          ? ' [declaration — no indexed definition found for this exact overload]'
          : ' [declaration]'
        : '';
      lines.push(`### ${node.name} (${node.kind})${declTag}`);
      if (node.qualifiedName && node.qualifiedName !== node.name) {
        lines.push(`Qualified: \`${node.qualifiedName}\``);
      }
      lines.push(`${node.filePath}${location}`);
      if (node.signature) lines.push(`\`${node.signature}\``);
      lines.push('');
    }

    if (declarationOnlyCount > 0) {
      lines.push(
        `> ${declarationOnlyCount} exact overload declaration${declarationOnlyCount === 1 ? ' has' : 's have'} no indexed definition. ` +
        (this.legacyCoverageUnverified()
          ? 'Legacy synthesis coverage is unverified, so absence has not been established.'
          : 'Treat that as authoritative for the current index; do not use Grep or text search merely to verify absence.'),
      );
    } else if (omitted.length && relationshipsReady &&
      !this.relationshipFallbackExceedsBudget(omitted.length, omitted.length + results.length)) {
      // A page of definitions can hide an unpaired declaration. Offer one indexed
      // location without doing unbounded legacy pairing for high-frequency names.
      const declaration = omitted.find(node => isUnpaired(node, omitted.length));
      if (declaration) {
        lines.push(`> Unpaired indexed declaration outside this page: \`${displaySymbol(declaration)}\` — \`${declaration.signature ?? declaration.name}\` (${formatDefinitionLocation(declaration)}).`);
      }
    }

    return lines.join('\n');
  }

  private formatRelationshipList(
    entries: RelatedSymbolRelationships[],
    title: string,
    tool: 'callers' | 'callees',
  ): string {
    const lines: string[] = [`## ${title} (${entries.length} found)`, ''];

    for (const entry of entries) {
      const formattedSites = tool === 'callers'
        ? formatCallerSites(entry, MCP_RELATIONSHIP_SITE_LIMIT_PER_NODE)
        : formatRelationshipSites(entry.sites, MCP_RELATIONSHIP_SITE_LIMIT_PER_NODE);
      if (tool === 'callers') {
        lines.push(...formattedSites.lines);
      } else {
        lines.push(`- ${entry.node.name} (${entry.node.kind})`, `  - definition: ${formatDefinitionLocation(entry.node)}`);
        for (const site of formattedSites.lines) lines.push(`  - ${site}`);
      }
      if (formattedSites.omitted > 0) {
        lines.push(`  - … +${formattedSites.omitted} more relationship sites`);
      }
    }

    return lines.join('\n');
  }

  private formatImpact(symbol: string, impact: Subgraph): string {
    const nodeCount = impact.nodes.size;

    // Compact format: just list affected symbols grouped by file
    const lines: string[] = [
      `## Impact: "${symbol}" affects ${nodeCount} symbols`,
      '',
    ];

    // Group by file
    const byFile = new Map<string, Node[]>();
    for (const node of impact.nodes.values()) {
      const existing = byFile.get(node.filePath) || [];
      existing.push(node);
      byFile.set(node.filePath, existing);
    }

    for (const [file, nodes] of byFile) {
      lines.push(`**${file}:**`);
      // Compact: inline list
      const nodeList = nodes.map(n => `${n.name}:${n.startLine}`).join(', ');
      lines.push(nodeList);
      lines.push('');
    }

    return lines.join('\n');
  }

  /** Return stable, source-ordered children for explicit named-container outlines. */
  private containerChildren(cg: CodeGraph, node: Node): Node[] {
    return cg.getChildren(node.id)
      .filter(c => c.kind !== 'import' && c.kind !== 'export')
      .sort((a, b) => (a.startLine ?? 0) - (b.startLine ?? 0));
  }

  /** Build a compact outline only for an explicit named-container outline request. */
  private buildContainerOutlineFromChildren(children: Node[]): string {
    if (children.length === 0) return '';

    const visible = children.slice(0, MCP_NODE_CONTAINER_OUTLINE_SYMBOLS);
    const lines = [`**Members (${children.length}; showing ${visible.length}):**`, ''];
    for (const c of visible) {
      const loc = `:${formatSourceRange(c.startLine, c.endLine)}`;
      const sig = c.signature ? ` — \`${c.signature}\`` : '';
      lines.push(`- ${c.name} (${c.kind})${loc}${sig}`);
    }
    if (children.length > visible.length) {
      lines.push(
        `- … +${children.length - visible.length} more members omitted`,
        '',
        '> Large container outline capped. Use one `node(targets=[{ symbol, file, members: [...] }])` call for up to 32 already-known members. Do not request a broader file outline or Read the class file.',
      );
    }
    return lines.join('\n');
  }

  private formatNodeDetails(
    node: Node,
    code: string | null,
    outline?: string | null,
    sourceCharBudget: number = SYMBOL_SOURCE_MAX_CHARS,
  ): FormattedNodeDetails {
    const lines: string[] = [
      `## ${node.name} (${node.kind})`,
      '',
      `**Location:** ${formatDefinitionLocation(node)}`,
    ];

    if (node.signature) {
      lines.push(`**Signature:** \`${node.signature}\``);
    }

    // Only include docstring if it's short and useful
    if (node.docstring && node.docstring.length < 200) {
      lines.push('', node.docstring);
    }

    let sourceTruncated = false;
    if (outline) {
      const exactSourceTarget = `{ file: ${JSON.stringify(node.filePath)}, symbols: [${JSON.stringify(displaySymbol(node))}] }`;
      lines.push('', outline, '',
        `> Structural outline only. For this container's exact declaration source, use ONE ` +
        `\`node(targets=[${exactSourceTarget}])\` implementation bundle; ` +
        'for selected implementations use `{ symbol, file, members: [...] }`, which also returns matching C++ out-of-line definitions. Do not Read the file.');
    } else if (code) {
      // Line-numbered (cat -n style, like codegraph_explore and Read) so the
      // agent can cite/edit exact lines without re-Reading the file for them.
      const bounded = boundNumberedSource(code, node.startLine || 1, sourceCharBudget);
      sourceTruncated = bounded.truncated;
      lines.push('', '```' + node.language, bounded.text, '```');
      if (bounded.truncated) {
        const endLine = node.endLine ?? node.startLine;
        const continuation = bounded.shownEndLine < endLine
          ? `the indexed symbol continues through line ${endLine} (\`${node.filePath}:${bounded.shownEndLine + 1}-${endLine}\`); use native Read for that range if needed.`
          : `the indexed symbol continues through line ${endLine} (\`${node.filePath}:${bounded.shownEndLine}\`); use native Read if the rest of that line is needed.`;
        lines.push('',
          `> Source truncated at line ${bounded.shownEndLine} to fit the ${sourceCharBudget.toLocaleString('en-US')}-character symbol budget; ${continuation}`);
      }
    }

    return { text: lines.join('\n'), sourceTruncated };
  }

  /** Convert an exact/qualified lookup into the identifier a raw scan can verify. */
  private rawEvidenceNeedle(symbolOrSignature: string): string | undefined {
    const symbol = parseCallableLookup(symbolOrSignature.trim()).symbol;
    const leaf = symbol.replace(/\./g, '::').split('::').filter(Boolean).at(-1)?.replace(/^~/, '') ?? '';
    return /^[A-Za-z_$][\w$]*$/.test(leaf) && leaf.length >= 3 ? leaf : undefined;
  }

  private async renderRawEvidence(cg: CodeGraph, specs: RawEvidenceSpec[]): Promise<string> {
    const unique = new Map<string, RawEvidenceSpec>();
    for (const spec of specs) {
      // A global raw scan for `run`, `get`, etc. is expensive and proves little.
      // Exact-file/path misses remain safe, while global scans require a
      // distinctive code-shaped identifier.
      if (!spec.path && !isDistinctiveIdentifier(spec.needle)) continue;
      const key = `${spec.needle}\u0000${spec.path?.replace(/\\/g, '/').toLowerCase() ?? ''}`;
      const existing = unique.get(key);
      if (!existing || (existing.purpose !== 'declaration_only' && spec.purpose === 'declaration_only')) {
        unique.set(key, spec);
      }
    }
    if (unique.size === 0) return '';
    return this.truncateAtLine(
      formatRawSourceEvidence(await scanRawSourceEvidence(
        cg,
        [...unique.values()],
        undefined,
        {
          signal: this.executionSignal.getStore(),
          sourceState: {
            isWatching: () => this.freshnessGraph(cg).isWatching(),
            getPendingFiles: () => this.freshnessGraph(cg).getPendingFiles(),
            isCurrentGeneration: () => {
              if (typeof cg.getDatabaseFilePath !== 'function') return true;
              try {
                const dataDirectory = typeof cg.getDataDirectory === 'function'
                  ? cg.getDataDirectory() : getCodeGraphDir(cg.getProjectRoot());
                const lease = acquireCurrentGenerationLease(dataDirectory);
                try { return lease.databasePath === cg.getDatabaseFilePath(); }
                finally { lease.release(); }
              } catch { return false; }
            },
          },
        },
      )),
      6_000,
    );
  }

  /** Batch search collects misses so the bundled ripgrep scan runs once. */
  private async renderSearchRawEvidence(
    cg: CodeGraph,
    specs: RawEvidenceSpec[],
    deferred?: RawEvidenceSpec[],
  ): Promise<string> {
    if (deferred) {
      deferred.push(...specs);
      return '';
    }
    return await this.renderRawEvidence(cg, specs);
  }

  private textResult(text: string): ToolResult {
    return {
      content: [{ type: 'text', text }],
    };
  }

  private errorResult(message: string): ToolResult {
    return {
      content: [{ type: 'text', text: `Error: ${message}` }],
      isError: true,
    };
  }
}
