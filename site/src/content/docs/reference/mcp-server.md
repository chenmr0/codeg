---
title: MCP Server
description: The tools CodeGraph exposes to AI agents over MCP.
---

CodeGraph runs as a [Model Context Protocol](https://modelcontextprotocol.io/) server. Start it with:

```bash
codegraph serve --mcp
```

Agents configured by the installer launch this automatically. When a `.codegraph/` index exists, the agent uses the tools below.

## Default tools

| Tool | Purpose |
|---|---|
| `explore` | Read related source and follow a call path among named symbols |
| `search` | Find one or more symbols by name or signature |
| `node` | Read a symbol, file outline, line range, or batch of exact targets |
| `text_search` | Find literal text within a source directory or file |
| `callers` | Find direct callers of a specific definition or overload |

## Optional tools

The server also supports `context` (batch exact targets), `callees` (direct outgoing calls), `impact` (multi-hop dependencies), `files` (indexed file paths), and `status` (index health).

To change the list, set `CODEGRAPH_MCP_TOOLS` in the MCP server environment and restart the server. The comma-separated short names replace the default selection. For example, use `explore,search,node,text_search,callers,impact` to add `impact` to the five defaults.

## How agents should use it

CodeGraph *is* the pre-built search index. For "how does X work?", architecture, trace, or where-is-X questions, an agent should answer in a handful of CodeGraph calls and stop — typically with **zero file reads** — rather than re-deriving the answer with `grep` + `Read`. A direct CodeGraph answer is a handful of calls; a grep/read exploration is dozens.

The installer writes this guidance into each agent's instructions file automatically.
