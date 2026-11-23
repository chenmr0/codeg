const DEFAULT_MCP_TOOLS = ['explore', 'search', 'node', 'text_search', 'callers', 'refs'];

function configuredToolNames(): Set<string> | undefined {
  const entries = process.env.CODEGRAPH_MCP_TOOLS?.split(',').map(name => name.trim()).filter(Boolean);
  return entries?.length ? new Set(entries) : undefined;
}

function isExploreEnabled(): boolean {
  const setting = process.env.CODEGRAPH_ENABLE_EXPLORE;
  return setting === undefined || setting === '1' || setting === 'true';
}

/** The explicit short-name allowlist replaces the default discovery list. */
export function getListedMcpToolNames(): ReadonlySet<string> {
  const names = configuredToolNames() ?? new Set(DEFAULT_MCP_TOOLS);
  if (!isExploreEnabled()) names.delete('explore');
  return names;
}

/** Existing clients can still call an unlisted tool unless an explicit setting disables it. */
export function isMcpToolAllowed(name: string): boolean {
  if (name === 'explore' && !isExploreEnabled()) return false;
  return configuredToolNames()?.has(name) ?? true;
}
