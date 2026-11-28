/**
 * Compact Chinese tool-routing rules written by the installer into agent
 * instructions files (AGENTS.md / CLAUDE.md / GEMINI.md). Keeps context cost
 * bounded (~1K tokens) while remaining self-sufficient for subagents and
 * non-MCP harnesses that do not receive the MCP initialize instructions.
 */

export const CODEGRAPH_SECTION_START = '<!-- CODEGRAPH_START -->';
export const CODEGRAPH_SECTION_END = '<!-- CODEGRAPH_END -->';

/** Full managed block, including the markers used for upgrade and removal. */
export const CODEGRAPH_INSTRUCTIONS_BLOCK = `${CODEGRAPH_SECTION_START}
## codegraph 源码探索协议
仅在仓库存在 \`.codegraph-wx/\` 或 \`.codegraph/\` 时启用；目标是用最少轮次获取**最小充分上下文**（独立只读查询尽量同轮并行，禁止逐个串行）。

### 1. 工具路由
- **开局定位**：大仓/多文件调研优先同轮并行 1–2 次 \`explore(query="<符号/文件/关键词>", includeCode=false)\`（~2–4KB，返回调用链、子类、测试文件与 \`symbol :start-end\`），再并行 \`callers\` + 原生 \`Read\`；单点问题直接 \`explore(query=...)\`。
- **调用/引用/调用链（优于 \`Grep\`）**：同轮并行 \`callers\` / \`refs\` / \`call_path\`，重载传入 \`file\` + \`line\` 或 \`signature\`。\`callers\` 会分别处理不同逻辑重载，且对 C++ 虚函数自动聚合基类声明和派生实现两端的调用方；\`refs\` 用 \`path\` 过滤并用 \`nextOffset\` 翻页。
- **符号查定义/大纲（仅未知精确行号时用）**：
  - 查名称/签名：\`search(queries=[...])\` 合并 2–8 个独立名，默认严格区分大小写；\`"includeCode": "if_unique"\` 返回实现源码和紧凑的声明位置指针，已足够时**不得再调用 \`node\` 重读。**
  - 读 1–8 个精确符号/成员/文本锚点：合并为一次 \`node(targets=[...])\`（默认 \`includeRelations=false\`）；已知文件未知符号用 \`node(file=..., symbolsOnly=true, outlineQueries=[...], outlineLimit<=30)\`。
- **已知 \`file:line\` 或非代码文件**：直接使用原生 \`Read\` 同轮并行读区间（勿再经 \`node\` 绕弯）；查字面量、宏体或注册字符串用原生 \`Grep\`。

### 2. 停止条件
- 收到 \`CONFIRMED_ABSENT\` / \`DECLARATION_ONLY\` / \`RAW_MATCHES\` 无需再用 \`Grep\` 复核；\`Scan incomplete\` 时缩窄范围补查；未索引文件、文档/配置或出现 stale/项目级提示时按需原生 \`Read\`。
- 信息充分后停止重复探索；已返回源码视为已读。

\`\`\`text
explore(query="ClassA ClassB file_stem", includeCode=false)
node(targets=[{symbol:"ClassA::run"}, {file:"src/a.cpp", symbolsOnly:true, outlineQueries:["init","run"], outlineLimit:30}])
callers(symbol="ClassA::run", file="src/a.cpp", line=42)
\`\`\`
${CODEGRAPH_SECTION_END}`;
