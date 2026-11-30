import { getListedMcpToolNames } from './tool-visibility';

const KNOWN_MCP_TOOLS = new Set([
  'explore',
  'search',
  'node',
  'callers',
  'refs',
  'call_path',
  'context',
  'callees',
  'impact',
  'files',
  'status',
]);

/**
 * Minimal MCP server instructions.
 *
 * CodeAgent does not inject MCP server instructions into subagents, so the
 * full routing protocol lives in `AGENTS.md` / `CLAUDE.md`
 * (`src/installer/instructions-template.ts`) and per-tool schemas. Keeping
 * this block minimal avoids duplicating the full playbook for main agents.
 */
export function getServerInstructions(): string {
  const listed = [...getListedMcpToolNames()].filter(name => KNOWN_MCP_TOOLS.has(name));
  if (listed.length === 0) return 'CodeGraph has no tools listed for this session.';
  const toolList = listed.map(name => `\`${name}\``).join(', ');
  return `CodeGraph pre-indexed AST/call-graph MCP tools (${toolList}). Prefer CodeGraph over native Grep/rg/Read for indexed code; issue independent read-only calls in parallel and follow each tool's schema.`;
}
