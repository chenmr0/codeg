/**
 * User-provided Chinese tool-routing rules for the instructions files written
 * by the installer (AGENTS.md / CLAUDE.md / GEMINI.md). Examples use the short MCP
 * names returned by tools/list; clients may namespace them for display.
 */

export const CODEGRAPH_SECTION_START = '<!-- CODEGRAPH_START -->';
export const CODEGRAPH_SECTION_END = '<!-- CODEGRAPH_END -->';

/** Full managed block, including the markers used for upgrade and removal. */
export const CODEGRAPH_INSTRUCTIONS_BLOCK = `${CODEGRAPH_SECTION_START}
## codegraph 源码探索协议
优先使用 codegraph 获取完成任务所需的**最小充分上下文**，不要把 \`Read\` 原样替换成整文件或连续文件窗口。本节为仓库专用规则，下面的示例使用默认 MCP 工具的短名。客户端可能加上服务前缀；自定义配置下，只使用本次会话实际列出的工具，并遵循初始化时给出的路由指引。
### 1. 按已知信息直接选择入口
需要理解陌生模块、查看单个核心符号全貌（定义源码 + 关键调用点 + 调用链），或跨符号跟踪功能与调用路径时，优先用 MCP 工具 \`explore\`：
- 单符号全貌：\`explore(query="<符号或 Class::method>")\`（一次返回定义源码与周边关系卡片）。
- 跨符号/跨文件流程：\`explore(query="<符号A> <符号B> <可选文件或关键词>")\`（一次返回按文件分组的源码、调用路径及 2 符号直接调用聚焦行）。
不要执行固定的“目录 → 大纲 → 符号”流水线：
- 已知文件、不知道符号：\`node(file=<文件>, symbolsOnly=true, outlineQuery=<可选名称片段>, outlineLimit<=30)\`。
- 已知名称/复制来的函数签名，但不确定位置或重载：一个目标用 \`search(query=<名称或完整签名>, includeCode="if_unique")\`；2–8 个名称用一次 \`search(queries=[...])\`，禁止循环单查询。
- 已知精确符号和位置：\`node(symbol=<符号>, file=<可选文件>, line=<可选行>, includeCode=true, includeRelations=false)\`。
- 已知精确文件和行号范围，只需原始行内容：直接使用原生 \`Read\`（或读取大符号截断提示给出的剩余行区间）；不要用 \`node\` 读普通文件窗口。
- 已知 1–8 个精确实现目标：优先一次 \`node(targets=[...])\` 原生批量。不要循环单目标 \`node\`。
- 查直接调用方用 \`callers\`，逐条查某个定义的使用位置用 \`refs\`，已知起点和终点查有向调用路径用 \`call_path\`。未知中间路径或需要探索上下文时，可用 \`explore\` 跟踪已知符号。
已知符号、签名或文本锚点时直接从对应入口开始，不需要先查目录或大纲。
### 2. \`search(includeCode="if_unique")\`
\`\`\`text
search(
  query=<符号名或完整 callable signature>,
  path=<可选路径>,
  line=<可选行>,
  includeCode="if_unique"
)
\`\`\`
- 若候选收敛为一个逻辑符号/重载，结果优先返回实现源码和紧凑的声明位置指针；没有配对实现时返回声明。声明和对应定义视为同一个逻辑结果。已返回且足够使用的源码，**不得再调用 \`node\` 重读。**若提示源码被截断或不可用，仅补取任务所需的缺失部分。
- 若仍有多个重载/同名符号，结果只返回候选，不猜测、不内联源码；复制候选 \`signature\`，或使用匹配的 \`path\` + \`line\` 消歧。\`path\` 是软提示：路径不匹配时仍返回精确候选并告警，不代表符号不存在。
- \`search\` 默认严格区分大小写；仅当服务端设置 \`CODEGRAPH_SEARCH_FUZZY=1\` 时才启用大小写纠正、模糊建议和 owner 恢复。owner 恢复仅适用于 owner 本身未被索引的情况；已有 owner 缺少该成员时，不内联其他 owner 的同名实现。返回纠正候选时按候选修正限定名，不用 Grep 重复核对；两种模式均保留精确原文兜底。
- 支持带返回类型及常见 \`const\`、\`override\`、\`final\`、\`noexcept\` 尾限定的 C/C++ 完整签名。
多个独立名称必须合并：
\`\`\`text
search(queries=[
  {query: "ObDtlBasicChannel::attach", includeCode: "if_unique"},
  {query: "ObDtlBasicChannel::flush", includeCode: "if_unique"},
  {query: "ObVirtualChannelInfo::get_info", includeCode: "if_unique"}
])
\`\`\`
批量查询中的真正 graph miss 会合并成一次多模式 raw-source 扫描，而不是每个名称扫描一次仓库。
### 3. \`node.targets\` 精确混合批处理
一次调用可混合 1–8 个结构化 target：
\`\`\`text
node(
  targets=[
    # 精确符号
    {symbol: <符号>, file: <可选文件>, line: <可选行>, signature: <可选签名>},
    # 容器成员聚焦，members 最多 32 个
    {symbol: <类/结构体>, file: <可选文件>, members: [<成员1>, <成员2>]},
    # 同文件多符号与编辑锚点
    {file: <文件>, symbols: [<符号1>, <符号2>], texts: [<字面量1>]},
    # 精确文件中的文本锚点
    {file: <文件>, text: <字面量>, contextLines: <行数>, maxMatches: <数量>},
    # 批量文件大纲；outlineQuery 中 | 表示 OR，也可使用 outlineQueries 数组
    {file: <文件>, symbolsOnly: true, outlineQuery: "attach|flush|send_message", outlineLimit: 30}
  ],
  includeRelations=false
)
\`\`\`
规则：
- 同一问题中已经明确的符号、成员和文本锚点必须尽量合并到一次 \`node(targets=[...])\`；已知原始行号范围直接用原生 \`Read\`。
- C++ \`members\` 会尽量同时返回头文件声明和同一 callable owner 的 \`.cpp\` out-of-line 定义，并附最近的 \`public/protected/private\` 标签、注释和少量相邻行，供直接编辑；不要为确认访问域再读整个头文件。
- 同文件重叠或相邻范围会自动合并、去重；不要重复请求重叠内容。
- 批量 \`targets\` 只接受精确目标，不接受自然语言任务描述；不确定名称时先用 \`search\` 或文件大纲。
- 默认 \`includeRelations=false\`；只有确实需要关系轨迹时才开启。
- 预检按 20K 字符预算决定：非 manifest 请求超过预算时先输出预检摘要，不输出残缺源码。
### 4. \`node\` 模式与自动纠正
\`node\` 只用于结构化源码与符号大纲提取，使用以下模式：
\`\`\`text
# 符号源码（大符号截断时会给出剩余行范围，按需用原生 Read 续读）
node(symbol=..., file=可选, line=可选, includeCode=true, includeRelations=false)
# 文件符号大纲
node(file=..., symbolsOnly=true, outlineQuery=可选, outlineLimit<=30)
# 1–8 个精确目标的原生批量 implementation bundle
node(
  targets=[
    {symbol: <符号>, file: <可选文件>, members: [<可选成员>]},
    {file: <文件>, symbols: [<符号1>, <符号2>], texts: [<字面量1>]}
  ],
  includeRelations=false
)
\`\`\`
禁止：
- 向 \`node\` 传入普通文件窗口参数（\`offset\`/\`limit\`）；已知行范围直接使用原生 \`Read\`；
- 在文件大纲模式传 \`includeCode=true\`；
- 裸调用 \`node(file=<文件>)\`。
工具会自动处理常见参数偏差：
- \`search.query\`、\`node.targets[].symbol\` 和关系工具的 \`symbol\` 可直接接收 callable signature。
- \`search.includeCode\` 多余的首尾引号会自动纠正；\`node(file=..., outlineQuery/outlineLimit=...)\` 会自动推断 \`symbolsOnly=true\`。
- \`node.targets\` 文件大纲支持 \`symbolsOnly\`、\`outlineQuery="a|b"\`、\`outlineQueries=["a", "b"]\` 和逐文件 \`outlineLimit\`，无需拆成多次大纲调用。
多个结构化符号或文本锚点混合时使用一次 \`node.targets\`。
### 5. 关系查询
\`callers\` 按调用方汇总结果，每个调用方最多展示五个位置。
\`call_path\` 通过 \`from\` 和 \`to\` 指定起止函数/方法（同名或重载时在各自对象内传入 \`file\` + \`line\` 或 \`signature\`），在静态索引中做有界双向搜索（内部固定最多 16 次调用，不暴露深度参数）；达到深度或搜索预算返回未完成，不代表运行时没有调用关系。
\`refs\` 用 \`file\` 和 \`line\` 或 \`signature\` 选定重载，按 \`path\` 筛选引用所在的文件或目录。要继续翻页，将返回的 \`nextOffset\` 作为下一次的 \`offset\`，其余条件保持一致。
对可能重载/同名的符号，为 \`callers\` 传入 \`file\` + \`line\` 或 \`signature\`。\`callers\` 会分别处理不同逻辑重载；仍有歧义时只返回精确候选，不执行遍历。
对已经精确消歧的 C++ 虚函数/override，\`callers\` 会沿索引中的 virtual-dispatch family 聚合基类声明和派生实现两端的调用方；若结果提示已扩展 dispatch family，不要再用 Grep 搜基类调用。
结果足以支持当前判断时立即停止，不要打开全部调用链节点，也不要用 \`grep\` 复核。
### 6. 文本定位与原生工具
- 不知道精确文件的宏、注册字符串、表名、日志文本，直接使用原生 Grep 定位。
- 已知精确文件且还需要符号/范围：将 \`{file, text}\` 合并进一次 \`node.targets\`，合并重叠内容。
- 修改 inner-table schema 时，\`ob_inner_table_schema_def.py\` 是事实来源，生成的 \`ob_inner_table_schema.*.cpp\` 是校验目标。一次 \`node.targets\` 同时取得 definition 的精确文本区域和生成函数/尾部锚点；禁止按窗口翻页生成文件。修改 \`.py\` 后应在 \`src/share/inner_table\` 按脚本说明运行 \`python2.6 generate_inner_table_schema.py\`，再编译/测试验证；只有生成器不可用时才允许手改生成产物，并明确说明原因。
- \`CONFIRMED_ABSENT\` 表示本次搜索范围已完整核对且无匹配；\`DECLARATION_ONLY\` 仅表示该精确 overload 没有配对的索引定义；\`RAW_MATCHES\` 已附原文命中。不要用 Grep 重复复核已有证据；若出现 \`INCONCLUSIVE\` 或 \`Scan incomplete\`，且任务仍需缺失证据，应缩窄范围补查，不得据此断言源码不存在。
文本定位可直接使用原生 Grep，无需先尝试符号查询。其他常见原生工具使用场景包括：
1. 文件未被索引；
2. pending-sync/stale 提示明确点名该文件；启动补同步未完成或失败的项目级提示还可能涉及其他最近修改的文件，按需直接读取目标范围，无需等待同步；
3. 核对大小写、完整签名及 \`file\`/\`line\` 消歧后，精确查询和适用的工具内兜底仍无法提供所需证据；
4. 查找字面文本、路径，或内容不在已索引源码中；
5. 配置、文档或 Markdown；
6. 修改后读取尚未同步的当前源码。
按任务选择工具，避免重复读取已经足够的源码。
### 7. 信息充分与停止条件
不存在固定的 codegraph 调用次数、首个 Edit 时点或“每文件一个窗口”限制。开始修改前应拿到任务实际需要的充分信息：待修改源码/结构、相关直接关系、精确编辑位置和必要测试/注册点。
信息充分后停止重复探索。不得为了“更完整”而预防性读取无关文件、全部调用方/被调用方或相邻实现；codegraph 已返回的源码视为已读。
### 8. 正反例
#### 陌生流程 / 跨符号调用链 / 单符号全貌：先用 \`explore\`
正确：
\`\`\`text
# 一次拿齐单符号定义与周边调用点
explore(query="ObDtlBasicChannel::flush")
# 一次拿齐跨符号调用路径、聚焦调用行与相关源码
explore(query="ObDtlBasicChannel::send ObDtlBasicChannel::flush")
\`\`\`
错误：先反复 \`grep\`、逐个 \`search\` 再逐文件 \`Read\` 拼接调用链。
#### 明确起止点的有向调用路径 / 按定义分页查引用：用 \`call_path\` / \`refs\`
\`\`\`text
call_path(
  from={symbol: "ObDtlBasicChannel::send"},
  to={symbol: "ObDtlBasicChannel::flush"}
)
refs(
  symbol="ObDtlBasicChannel::flush",
  file="src/sql/dtl/ob_dtl_basic_channel.cpp",
  line=726,
  path="src/sql/dtl",
  limit=20
)
\`\`\`
#### 唯一符号：合并 \`search → node\`
正确：
\`\`\`text
search(
  query="ObAllVirtualDtlChannel::get_row(ObVirtualChannelInfo &channel, ObNewRow *&row)",
  includeCode="if_unique"
)
\`\`\`
错误：
\`\`\`text
search(query="get_row")
node(symbol="get_row", includeCode=true)
\`\`\`
原因：无论搜索是否已唯一，都固定执行第二次调用。
#### 同一 C++ 类的多个成员：一次 member focus
正确：
\`\`\`text
node(
  targets=[{
    symbol: "ObDtlBasicChannel",
    file: "src/sql/dtl/ob_dtl_basic_channel.h",
    members: ["attach", "flush", "send_message", "push_back_send_list"]
  }],
  includeRelations=false
)
\`\`\`
错误：对四个成员循环四次单目标 \`node\`。
#### 符号、成员与文本锚点：一次混合批量读取
正确：
\`\`\`text
node(
  targets=[
    {symbol: "ObAllVirtualDtlChannel::get_row"},
    {symbol: "ObVirtualChannelInfo", members: ["tenant_id_", "channel_id_"]},
    {file: "src/observer/virtual_table/ob_all_virtual_dtl_channel.cpp", text: "OB_FAIL(get_row", contextLines: 12}
  ],
  includeRelations=false
)
\`\`\`
错误：分别调用多次 \`node\`、多次文本搜索，再用 \`Read\` 复核已返回源码。
#### 只知道陌生测试文件：先获取大纲
\`\`\`text
node(
  file="unittest/sql/dtl/<候选文件>.cpp",
  symbolsOnly=true,
  outlineQuery="TEST",
  outlineLimit=30
)
\`\`\`
从大纲选出测试符号后，使用带独立字段 \`"includeCode": "if_unique"\` 的 \`search\`、\`node(symbol=...)\` 或合并到 \`node.targets\`；不得直接 \`Read\` 整个测试文件。
#### 修改 inner-table schema：事实来源 + 生成结果一次取齐
正确：
\`\`\`text
node(
  targets=[
    {
      file="src/share/inner_table/ob_inner_table_schema_def.py",
      text="table_name    = '__all_virtual_dtl_channel'",
      contextLines=80
    },
    {
      symbol="ObInnerTableSchema::all_virtual_dtl_channel_schema",
      file="src/share/inner_table/ob_inner_table_schema.12101_12150.cpp"
    }
  ],
  includeRelations=false
)
\`\`\`
随后只修改 \`ob_inner_table_schema_def.py\`，运行生成器并检查生成 diff。
错误：对 \`ob_inner_table_schema.*.cpp\` 连续翻页读取文件，找到列尾后再手工同时维护 \`.py\` 和生成 \`.cpp\`。
${CODEGRAPH_SECTION_END}`;
