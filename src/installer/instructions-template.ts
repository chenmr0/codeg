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
仅在仓库根目录存在 \`.codegraph-wx/\` 或 \`.codegraph/\` 时启用；无索引仓库直接跳过。
CodeGraph 基于静态语法树与调用图索引，相比反复 \`Grep\` + \`Read\` 扫代码，既可**按关键词/符号一次探索召回相关源码与跨文件调用路径**（\`explore\`），也可**精确配对声明与实现、区分重载并追踪 C++ 虚函数派发与引用关系**，用更少轮次获取完成任务所需的**最小充分上下文**。

### 1. 按阶段直达入口（优先继续用 CodeGraph，非必要不切回 Grep/Read）
- **定位全貌（入口）**：探索陌生模块、单符号全貌（定义源码 + 关键调用点 + 调用链）或跨符号流程，优先 \`explore(query="<符号/文件/关键词>")\`（支持单符号卡片与 2 符号直接调用聚焦行）。
- **继续用 \`node\` / \`search\` / \`callers\` / \`refs\` / \`call_path\`（拿到符号名或文件路径后，不要立即退回反复 \`Read\`/\`Grep\`）**：
  - **读多个已知函数/类成员体**：已知 1–8 个精确符号、类成员或文本锚点时，**继续合并为一次 \`node(targets=[...])\`**（一次跨文件精准返回完整函数体与行号，避免多轮 \`Read\` 猜行号；禁止循环单目标 \`node\`）。
  - **看文件内有哪些符号**：已知文件、未知符号时，**继续用 \`node(file=<文件>, symbolsOnly=true, outlineQuery=<片段>, outlineLimit<=30)\`**（批量大纲可用 \`outlineQueries\`），而非 \`Read\` 翻找大文件。
  - **查名称/重载定义**：已知名称或函数签名、不确定位置/重载时，**继续用 \`search(query=..., includeCode="if_unique")\`**；2–8 个独立名称合并为一次 \`search(queries=[...])\`，禁止循环单查。
  - **查调用方/引用/调用链**：查“谁调用了 X / 哪些地方引用了 X / A 怎么调到 B”时，**继续用 \`callers\`、\`refs\`、\`call_path\`**，不要用 \`Grep\` 搜函数名再人工筛选重载与注释。
- **何时才切回原生 \`Read\` / \`Grep\`**：
  - **仅当**目标是非代码/未索引文件（\`CMakeLists.txt\`、配置、文档、本会话刚修改文件），或已明确知道精确文件和行范围且只需连续原始行（不需要按符号边界定位）时，直接使用原生 \`Read\`。
  - **仅当**检索纯文本字面量、日志文案、宏体/条件编译块或注册字符串（而非符号定义/调用/引用）时，直接使用原生 \`Grep\`。

### 2. 关键约束与停止条件
- \`search\` 默认严格区分大小写。命中唯一逻辑符号时 \`"includeCode": "if_unique"\` 返回实现源码和紧凑的声明位置指针；已足够使用的源码**不得再调用 \`node\` 重读。**多候选时复制 \`signature\` 或补 \`path\` + \`line\` 消歧。
- \`node\` 仅做结构化源码与大纲提取，默认 \`includeRelations=false\`。
- \`callers\` / \`refs\` / \`call_path\` 对重载传入 \`file\` + \`line\` 或 \`signature\`；\`callers\` 会分别处理不同逻辑重载，且对已消歧的 C++ 虚函数自动聚合基类声明和派生实现两端的调用方；\`refs\` 用 \`path\` 过滤并用 \`nextOffset\` 翻页。
- 收到 \`CONFIRMED_ABSENT\` / \`DECLARATION_ONLY\` / \`RAW_MATCHES\` 无需再用 \`Grep\` 复核；出现 \`Scan incomplete\` 且仍缺证据时缩窄范围补查。文件未索引、文档/配置、本会话刚修改，或出现 stale/项目级提示时按需直接用原生 \`Read\` 读取目标范围。
- 信息充分后停止重复探索；已返回的源码视为已读，勿为“更完整”预防性扩展无关调用链。

### 3. 常用调用范例
\`\`\`text
# 探索单符号全貌 / 跨符号调用链与源码
explore(query="Channel::flush")
explore(query="Channel::send Channel::flush")

# 批量查多个符号（唯一命中直接带回实现源码）
search(queries=[
  {query: "Channel::attach", includeCode: "if_unique"},
  {query: "Channel::flush", includeCode: "if_unique"}
])

# 一次混合读取精确符号、类成员、文本锚点与文件大纲
node(
  targets=[
    {symbol: "Channel::send"},
    {symbol: "Channel", file: "src/channel.h", members: ["attach", "flush"]},
    {file: "src/channel.cpp", text: "flush(", contextLines: 10},
    {file: "tests/channel_test.cpp", symbolsOnly: true, outlineQueries: ["TEST", "Flush"], outlineLimit: 30}
  ],
  includeRelations=false
)

# 有向调用路径 & 按定义分页查引用
call_path(from={symbol: "Channel::send"}, to={symbol: "Channel::flush"})
refs(symbol="Channel::flush", file="src/channel.cpp", line=120, path="src/", limit=20)
\`\`\`
${CODEGRAPH_SECTION_END}`;
