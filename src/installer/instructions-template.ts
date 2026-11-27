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
优先用 CodeGraph 获取完成任务所需的**最小充分上下文**，不要把 \`Read\` 替换成整文件或连续窗口读取。以下使用默认 MCP 工具短名（客户端可能加服务前缀）；自定义配置下仅使用本次会话实际列出的工具；无 MCP 环境可用 CLI \`codegraph explore\` / \`query\` / \`call-path\`。

### 1. 按已知信息直达入口
- 探索陌生模块、单符号全貌（定义源码 + 关键调用点 + 调用链）或跨符号流程：优先 \`explore(query="<符号/文件/关键词>")\`（支持单符号卡片与 2 符号直接调用聚焦行）。
- 已知名称或函数签名、不确定位置/重载：单目标用 \`search(query=..., includeCode="if_unique")\`；2–8 个独立名称合并为一次 \`search(queries=[...])\`，禁止循环单查。
- 已知文件、未知符号：\`node(file=<文件>, symbolsOnly=true, outlineQuery=<片段>, outlineLimit<=30)\`（批量大纲可用 \`outlineQueries\`）。
- 已知 1–8 个精确符号、类成员或文本锚点：合并为一次 \`node(targets=[...])\`，禁止循环单目标 \`node\`。
- 查关系：直接调用方用 \`callers\`，按定义逐条查引用位置用 \`refs\`，已知起止点查有向调用链用 \`call_path\`（内部固定最多 16 次调用，无深度参数）。
- 已知精确文件和行范围，只需原始行内容：直接使用原生 \`Read\`；查字面量、宏、日志或注册字符串直接使用原生 \`Grep\`。

### 2. 关键约束与停止条件
- \`search\` 默认严格区分大小写（仅服务端设 \`CODEGRAPH_SEARCH_FUZZY=1\` 时启用模糊恢复）。命中唯一逻辑符号时 \`"includeCode": "if_unique"\` 返回实现源码和紧凑的声明位置指针；已足够使用的源码**不得再调用 \`node\` 重读。**多候选时复制 \`signature\` 或补 \`path\` + \`line\` 消歧。
- \`node\` 仅做结构化源码与大纲提取，默认 \`includeRelations=false\`；禁止传普通窗口参数 \`offset\`/\`limit\`，禁止裸调用 \`node(file=<文件>)\`。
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
