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
| `node` | Read a symbol (with paired decl/def), file symbol outline, or batch of exact symbols, members, and text anchors (use native Read for plain line ranges) |
| `callers` | Find direct callers of a specific definition or overload |
| `call_path` | Find a bounded directed call path from `from` to `to` (up to 16 calls internally) |
| `refs` | List individual reference locations for a definition, with path filtering and pagination |

`callers` groups results by caller. Its `limit` counts callers. Within each group, it shows up to five sites, one per line, with the site location, the caller’s qualified name and its source line range.

`refs` lists individual sites the index links directly to the selected definition. Use `file` and `line` or `signature` to select the overload. Use `path` to filter the referencing file or directory. This example selects the OceanBase implementation and requests one site per page.

```json
{"symbol":"ObDtlBasicChannel::flush","file":"src/sql/dtl/ob_dtl_basic_channel.cpp","line":726,"path":"src/sql/dtl","limit":1}
```

For the next page, pass the returned `nextOffset` as `offset` and keep the other parameters. Lines and columns are 1-based. The column marks the indexed expression start and is omitted when unavailable. Use native Grep for literal occurrences in comments, strings, or macros.

## Optional tools

The server also supports `context` (batch exact targets), `callees` (direct outgoing calls), `impact` (multi-hop dependencies), `files` (indexed file paths), and `status` (index health). MCP initialization includes guidance only for the tools listed in the session.

To change the list, set `CODEGRAPH_MCP_TOOLS` in the MCP server environment and restart the server. The comma-separated short names replace the default selection. For example, use `explore,search,node,callers,refs,call_path,impact` to add `impact` to the six defaults.

## How agents should use it

CodeGraph *is* the pre-built search index. For "how does X work?", architecture, trace, or where-is-X questions, an agent should answer in a handful of CodeGraph calls and stop — typically with **zero file reads** — rather than re-deriving the answer with `grep` + `Read`. A direct CodeGraph answer is a handful of calls; a grep/read exploration is dozens.

The installer writes this guidance into each agent's instructions file automatically.
