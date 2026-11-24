import { getListedMcpToolNames } from './tool-visibility';

const TOOL_ROUTES: Record<string, string> = {
  explore: `- To explore related code and call paths, pass symbol names, source files, or
  short code terms from the question to \`explore\`. Separate the clues with spaces.`,
  search: `- Symbol lookup → \`search\`. Batch 2–8 independent names in ONE call:
  \`{"queries":[{"query":"SymbolA"},{"query":"SymbolB"}],"includeCode":"if_unique"}\`.
  Each \`query\` contains one name or callable signature. Pass options as separate
  JSON fields. True misses share one multi-pattern raw-source scan. Lookup is
  case-sensitive by default. Set \`"includeCode": "if_unique"\` for implementation
  source plus a compact declaration pointer. Oversized source is safely truncated;
  fetch only the missing portion if needed. A path hint that misses preserves exact
  candidates with a warning. Exact raw-source fallback applies in both strict and
  fuzzy modes. Fuzzy mode recovers a wrong owner only when the owner itself is absent.`,
  node: `- Exact symbol and location → \`node(symbol=..., file=..., line=..., includeCode=true)\`.
  Node/context symbol lookups use exact case-sensitive names. Index misses use
  raw-source evidence without capitalization or similar-name recovery.
  For an exact file and line use \`node(file=..., offset=..., limit<=500)\`.
  Single-target file mode accepts \`{ file, symbolsOnly: true }\` for an outline or
  \`{ file, offset, limit<=500 }\` for nearby source. It rejects bare/full-file reads.
  Do not paginate file windows. Outline filters match leaf symbol names.
- For 1–8 precise targets, make ONE \`node(targets=[...])\` call. A target can be a
  selected container with members, exact text anchors, or exact file windows.
  A bare batch \`{file}\` target becomes a compact symbol outline. Overlapping ranges
  and declaration/definition partners are deduplicated. Caller/callee trails are off
  by default. JSON-stringified targets arrays are parsed automatically. Preflight is
  decided by the 20K character budget. An over-budget plain-window batch emits no
  partial source. For a generated artifact, retrieve the source-of-truth definition
  and the generated edit boundary together, then run the generator after editing.`,
  text_search: `- For literals, macros and registrations, make ONE \`text_search\` call with a
  narrow path and several queries. The repository root is too broad. A zero-match
  identifier can recover an exact symbol. Generated directories are skipped unless
  \`includeGenerated=true\` or the path identifies one exact generated file.`,
  callers: `- To find a directed path X → Y, use callers(symbol=Y, from={symbol:X}) with file/line or signature when ambiguous. Search is internally bounded to 16 calls; no depth parameter is exposed. An incomplete or depth-limited search is not proof of disconnection.\n- To find who calls a symbol, use \`callers\`. Results are grouped by caller.
  Relationship lookups use exact case-sensitive names without similar-name recovery.
  Select with file + line or signature. Distinct overloads are kept separate.
  A virtual-dispatch family includes call sites attached to the base declaration.`,
  refs: `- To list individual source positions that use one definition, use \`refs\`.
  Select the definition with file + line or signature. Filter usage sites with
  path. Positions are 1-based. Pass nextOffset as offset with the same filters
  to continue.`,
  context: `- For a bundle of 1–8 exact symbols, container members, file windows, or text
  anchors, use \`context(targets=[...])\`. Overlapping ranges are merged.`,
  callees: `- To find direct calls made by a symbol, use \`callees\`. Supply file + line
  or signature to select a particular overload.`,
  impact: `- To trace the impact of changing a symbol, use \`impact\` with an optional
  traversal depth (1–10). Narrow an overloaded target with file + line or signature.`,
  files: `- Known directory, unknown file → \`files(path=...)\` for the indexed file tree.`,
  status: `- To inspect index health, statistics and pending changes, use \`status\`.`,
};

/** Compact routing policy for the tools advertised by this MCP server. */
export function getServerInstructions(): string {
  const listed = getListedMcpToolNames();
  const routes = Object.entries(TOOL_ROUTES)
    .filter(([name]) => listed.has(name))
    .map(([, guidance]) => guidance);
  if (routes.length === 0) return 'CodeGraph has no tools listed for this session.';
  const hasRawEvidence = ['search', 'node', 'context', 'callers', 'callees', 'impact', 'text_search']
    .some(name => listed.has(name));
  const evidence = hasRawEvidence
    ? 'Unexpected misses may include compact raw-source matches. `CONFIRMED_ABSENT` means a complete scan found no matches in scope. ' +
      '`DECLARATION_ONLY` means no paired indexed definition. `RAW_MATCHES` supplies raw evidence. ' +
      '`INCONCLUSIVE` or `Scan incomplete` requires a narrower scope if more evidence is needed. ' +
      'Internal backend, coverage, and cache details are omitted.\n\n'
    : '';

  return `# CodeGraph — cost-based code intelligence

Use the listed tool that provides the minimum sufficient context from indexed
source. Choose the entry point using what you already know.

## Routing

${routes.join('\n')}

## Evidence

${evidence}Use native Read/grep/glob for unindexed or uncovered content, config/docs, edits
not yet synced, explicit stale results, or evidence still missing after a listed
tool's applicable fallbacks. State the fallback reason and read only the needed
range. Per-file stale notices name affected files. A project-wide startup refresh
warning can also cover other recently changed files. Queries proceed without
waiting for sync by default. Stop once the returned evidence is sufficient.
Compiler, tests, and linters remain the source of truth for live correctness.`;
}
