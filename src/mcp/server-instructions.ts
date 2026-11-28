import { getListedMcpToolNames } from './tool-visibility';

const TOOL_ROUTES: Record<string, string> = {
  explore: `- Broad discovery / call flow → \`explore(query="<symbols/files/terms>")\`; pass \`includeCode=false\` for lightweight locate mode (~2–4KB, locations/flow/subtypes only).`,
  search: `- Symbol lookup → \`search\`. Batch 2–8 names in ONE call: \`{"queries":[{"query":"A"},{"query":"B"}],"includeCode":"if_unique"}\` (misses share one multi-pattern raw-source scan). Case-sensitive by default; \`"includeCode": "if_unique"\` returns implementation source + compact declaration pointer (oversized source is safely truncated; fetch only the missing portion).`,
  node: `- Exact symbol / outline → \`node(symbol=..., file=..., line=..., includeCode=true)\` or ONE \`node(targets=[...])\` for 1–8 targets (symbol, container with members, text anchor, or file outline; bare \`{file}\` becomes a compact symbol outline; JSON-stringified targets are parsed automatically). \`{ file, symbolsOnly: true }\` returns a filtered outline; rejects bare/full-file and plain line-range reads. Trails are off by default; Preflight is decided by the 20K character budget.`,
  callers: `- Who calls X → \`callers\`. Exact case-sensitive; select with file + line or signature. Distinct overloads are kept separate; a virtual-dispatch family includes base declaration call sites.`,
  call_path: `- Directed path X → Y → \`call_path(from={symbol:X}, to={symbol:Y})\` (bounded to 16 calls; incomplete ≠ disconnected).`,
  refs: `- Reference sites for one definition → \`refs\` (select via file/line/signature; filter via path; paginate with nextOffset).`,
  context: `- Bundle 1–8 exact targets → \`context(targets=[...])\`.`,
  callees: `- Direct calls made by X → \`callees\` (narrow overload via file + line or signature).`,
  impact: `- Change impact of X → \`impact\` (depth 1–10; narrow via file + line or signature).`,
  files: `- Indexed file tree → \`files(path=...)\`.`,
  status: `- Index health/stats → \`status\`.`,
};

/** Compact routing policy for the tools advertised by this MCP server. */
export function getServerInstructions(): string {
  const listed = getListedMcpToolNames();
  const routes = Object.entries(TOOL_ROUTES)
    .filter(([name]) => listed.has(name))
    .map(([, guidance]) => guidance);
  if (routes.length === 0) return 'CodeGraph has no tools listed for this session.';
  const hasRawEvidence = ['search', 'node', 'context', 'callers', 'callees', 'impact']
    .some(name => listed.has(name));
  const evidence = hasRawEvidence
    ? 'Misses may include compact raw-source matches (`CONFIRMED_ABSENT`, `DECLARATION_ONLY`, `RAW_MATCHES`, `INCONCLUSIVE`). Internal backend and cache details are omitted.\n\n'
    : '';

  return `# CodeGraph

Use the listed tool giving the minimum sufficient indexed context.

## Routing

${routes.join('\n')}

## Evidence

${evidence}Use native Grep for literal text, macros, and registration strings.
Use native Read for known line ranges, truncated continuations, unindexed/config/doc files, unsynced edits, or stale results. Stop once evidence is sufficient.`;
}
