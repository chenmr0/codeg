/**
 * Self-contained Chinese tool-routing rules written by the installer into
 * agent instructions files (AGENTS.md / CLAUDE.md / GEMINI.md).
 *
 * Kept aligned with `src/mcp/server-instructions.ts` so both main agents and
 * CodeAgent/Claude subagents (which receive AGENTS.md/CLAUDE.md but not MCP
 * server instructions) have the complete routing protocol.
 */

export const CODEGRAPH_SECTION_START = '<!-- CODEGRAPH_START -->';
export const CODEGRAPH_SECTION_END = '<!-- CODEGRAPH_END -->';

/** Full managed block, including the markers used for upgrade and removal. */
export const CODEGRAPH_INSTRUCTIONS_BLOCK = `${CODEGRAPH_SECTION_START}
## CodeGraph

预建的 AST 与跨文件调用/引用知识图谱。对于已索引源码，**在原生 \`Grep\`、shell \`rg\`/\`grep\` 或 \`Read\` 之前优先使用 CodeGraph**，以最少轮次完成符号定位、调用方/引用/调用链追踪以及实现源码读取。相互独立的只读查询应在同一轮中并行发出。

### 工具路由

- **开局 / 宽范围发现** → 直接调用 \`explore(query="<符号/文件/中文业务词>", includeCode=false)\` 进入轻量定位模式（约 2–4KB：调用流、按相关性排序的文件及 \`symbol :start-end\` 范围、子类、调用方/测试文件）；中文需求未给出具体符号名时直接传空格分隔的中文业务名词与动作词（如 \`explore(query="连接池 超时 重试 熔断", includeCode=false)\`，勿自行脑补英文 \`snake_case\` 符号名，词典会自动展开）；若问题聚焦于单一区域，可省略 \`includeCode\` 直接获取源码。
- **符号查找** → \`search\`。单次支持查询 1–8 个符号名（多个独立符号通过 \`queries\` 批量查询，严格区分大小写；\`"includeCode": "if_unique"\` 会返回实现源码和紧凑的声明位置指针——不要重复拉取同一实现体；超长源码会自动截断）。
- **精确符号 / 过滤大纲** → 调用 \`node(symbol=..., file=..., line=..., includeCode=true)\`，或用单次 \`node(targets=[...])\` 批量读取 1–8 个目标（符号、容器 \`members\`、字面量 \`text\` 锚点，或 \`{ file, symbolsOnly: true, outlineQueries }\`；仅传 \`{ file }\` 时返回紧凑大纲）。调用关系追踪（\`includeRelations\`）默认关闭；拒绝裸文件/整文件读取和纯行号区间读取。
- **谁调用了 X（优于 \`Grep\`/\`rg\`）** → \`callers\`。精确且区分大小写；通过 \`file\` + \`line\` 或 \`signature\` 消歧重载。不同逻辑重载彼此分开；C++ 虚函数派发族会自动包含基类声明处的调用点。
- **全部引用位置（优于 \`Grep\`/\`rg\`）** → \`refs\`。通过 \`file\`/\`line\`/\`signature\` 与 \`path\` 收窄范围；通过 \`nextOffset\` 翻页。
- **有向调用路径 X → Y** → \`call_path(from={symbol:X}, to={symbol:Y})\`（内部搜索上限为 16 次调用；返回未完成不等于两者不可达）。

### 原生工具回退与停止规则

- 未命中结果可能附带紧凑的原始源码证据（\`CONFIRMED_ABSENT\`、\`DECLARATION_ONLY\`、\`RAW_MATCHES\`、\`INCONCLUSIVE\`）；直接采信这些结论，无需再用 \`Grep\`/\`rg\` 复核；若出现 \`Scan incomplete\`，缩窄范围补查。
- 当已经拿到精确的 \`file:line\` 区间、需要续读被截断的源码，或读取未索引文件/配置文件/文档/过期（stale）文件时，直接（并行）使用原生 \`Read\`。
- 查询字符串字面量、宏体或注册字符串时，使用原生 \`Grep\` / \`rg\`。
- 已返回的源码视为已读；证据充分后立即停止探索。
${CODEGRAPH_SECTION_END}`;
