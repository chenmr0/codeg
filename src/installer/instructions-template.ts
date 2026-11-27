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

### 1. 最省轮次组合（独立只读查询尽量同轮并行，禁止逐个串行拉取）
- **开局定位（避免巨型文件双重付费）**：
  - **大仓/广度多文件调研**（需核验多个大文件实现、边界与测试入口）：优先同轮并行 1–2 次**轻量定位** \`explore(query="<符号/文件/关键词>", includeCode=false)\`（单次仅 ~2–4KB，直接返回调用链、影响面、关联测试文件与精确 \`symbol :start-end\` 行号，不吐 20K 源码残片），随后直接并行 \`callers\`/\`refs\` + 原生 \`Read\` 精准读完整区间。
  - **单点聚焦问题**（只需看 1–2 个符号或一条短调用链）：直接 \`explore(query="<符号/文件/关键词>")\`（带源码与聚焦行，1 次即可作答）。
- **查调用/引用/调用链（优于 \`Grep\`）**：查“谁调用了 X / 哪里引用了 X / A 怎么调到 B”时，**同轮并行**调用 \`callers\`（直接调用方）、\`refs\`（按定义逐条查引用位置）、\`call_path\`（有向调用链），不要用 \`Grep\` 搜函数名再人工筛重载与注释。
- **按符号读定义（仅在未知精确行号时用 \`node\` / \`search\`，严禁一轮只发一个 \`node\` 串行翻读）**：
  - 已知名称或函数签名、不确定位置/重载：单目标用 \`search(query=..., includeCode="if_unique")\`；2–8 个独立名称合并为一次 \`search(queries=[...])\`，禁止循环单查。
  - 已知 1–8 个精确符号、类成员或文本锚点且**未知行号**：合并为一次 \`node(targets=[...])\`，禁止循环单目标 \`node\`；多组独立目标同轮并行。
  - 已知文件、未知符号：\`node(file=<文件>, symbolsOnly=true, outlineQuery=<片段>, outlineLimit<=30)\`（批量大纲可用 \`outlineQueries\`；尽量带 \`outlineQuery\` 过滤，避免无过滤拉整文件大纲）。
- **已有精确 \`file:line\` 或非代码文件 → 直接同轮并行原生 \`Read\` / \`Grep\`**：
  - 当 \`explore\` / \`callers\` / \`refs\` / 大纲已给出精确文件和行范围，或目标是非代码/未索引文件（\`CMakeLists.txt\`、配置、文档、本会话刚修改文件）时，直接使用原生 \`Read\`（多处范围同轮并行读取），不必再先拉大纲或再发一轮 \`node\`。
  - 检索纯文本字面量、日志文案、宏体或注册字符串（非符号调用/引用）时，直接使用原生 \`Grep\`。

### 2. 关键约束与停止条件
- \`search\` 默认严格区分大小写。命中唯一逻辑符号时 \`"includeCode": "if_unique"\` 返回实现源码和紧凑的声明位置指针；已足够使用的源码**不得再调用 \`node\` 重读。**多候选时复制 \`signature\` 或补 \`path\` + \`line\` 消歧。
- \`node\` 仅做结构化源码与大纲提取，默认 \`includeRelations=false\`。
- \`callers\` / \`refs\` / \`call_path\` 对重载传入 \`file\` + \`line\` 或 \`signature\`；\`callers\` 会分别处理不同逻辑重载，且对已消歧的 C++ 虚函数自动聚合基类声明和派生实现两端的调用方；\`refs\` 用 \`path\` 过滤并用 \`nextOffset\` 翻页。
- 收到 \`CONFIRMED_ABSENT\` / \`DECLARATION_ONLY\` / \`RAW_MATCHES\` 无需再用 \`Grep\` 复核；出现 \`Scan incomplete\` 且仍缺证据时缩窄范围补查。文件未索引、文档/配置、本会话刚修改，或出现 stale/项目级提示时按需直接用原生 \`Read\` 读取目标范围。
- 信息充分后停止重复探索；已返回的源码视为已读，勿为“更完整”预防性扩展无关调用链。

### 3. 常用调用范例
\`\`\`text
# 大仓广度定位（轻量模式 ~2-4KB，返回调用链、影响面、测试文件与精确行号，不吐大段源码）
explore(query="ChannelDispatcher ChannelPool ChannelStats", includeCode=false)

# 单点聚焦探索（带源码与调用链）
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
