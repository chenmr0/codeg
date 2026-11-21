# node / search 查询优化与前后验证

2026-11-21，基线提交 `08f3740c3b2db51e58e909fa3b5d47375ff89992`。本次修改当前工作区源码，未更改数据库 schema。

## 改动

1. `CodeGraph.getIncomingEdges/getOutgoingEdges` 增加可选 `kinds` 参数，沿 read-view 转发到底层已有查询能力。node、search `includeCode: "if_unique"`、context 的五处声明/定义处理直接请求 `defines`，不再把所有 calls 等关系返回给 JavaScript 再筛选。保留重载判断和防御过滤。
2. 声明摘要对 outgoing defines 按旧 identity 顺序排序，避免更换查询计划后前六个端点的显示顺序和子集发生变化。新增逆序插入多端点的完整响应对照。
3. node/context 文件定位共用 helper，规范精确路径优先调用现有 `getFile` 主键查询，未命中再执行原大小写、后缀、子串匹配。context 同步复用刚解析的文件，避免同一 outline 再次定位。
4. 未引入跨请求或跨 await 的结果缓存。generation lease 固定数据库文件，不固定 SQLite 事务快照，同 generation 的后续提交仍须可见。

明确的行为修正：索引同时含 `Foo.ts` 和 `foo.ts` 时，完整精确路径选择大小写完全匹配的文件；原实现可能按文件列表顺序选择另一个大小写变体。非精确输入保留原回退规则。

## 测量方法与边界

- Windows，Node v24.11.1，原生 SQLite 内存数据库。实际 SQLite 版本保存在原始 JSON metadata。
- 使用真实 QueryBuilder、ToolHandler.execute、GraphTraverser、ContextBuilder，经轻量 facade 连接。包含方法与 SQL 分段计时包装；不含 MCP 传输、daemon、watcher、启动和完整 CodeGraph generation 层。
- 对修改前 `src/index.ts` 和 `src/mcp/tools.ts` 保存快照；前后使用相同 profiling 脚本、相同 schema、合成数据、参数和源码路径。两侧 facade 均提供 `getFile`，避免测试遗漏新路径。
- 停止本任务的其他测试后，串行运行修改前和修改后。每场景预热两次、测量五次，表内为中位数。没有控制其他系统负载；不以小幅波动证明回归或改善。
- 全部 **28 个场景**的前后五次响应 SHA-256 一致（每场景十份响应）。合成热点场景主要含 calls；真实 defines、重载、多个端点和更新可见性由另外的回归测试覆盖。
- 本次是我们版修改前后对照，**不是社区版 A/B，也不是用户 2.46 / 7.7 / 17.04 GB 现场数据库的测量**。

## 主要结果

单位：毫秒。SQL 返回行数为所有实际 SQL 调用返回的记录数之和，不是数据库内部扫描行数。

| 场景 | 修改前中位数 | 修改后中位数 | SQL 返回行数：前 → 后 |
| --- | ---: | ---: | ---: |
| 目标 5 万入边，默认 node | 307.208 | 8.086 | 100,002 → 2 |
| 同一目标，search `includeCode: if_unique` | 343.964 | 14.119 | 100,002 → 2 |
| 同一目标，node `includeRelations: true` | 936.638 | 698.312 | 199,002 → 99,002 |
| 5 万文件，精确文件窗口 | 116.806 | 2.568 | 50,001 → 2 |
| 5 万文件，精确文件 outline | 115.353 | 0.415 | 50,001 → 2 |
| 5 万文件，8 文件 batch outline | 1,843.523 | 0.619 | 800,001 → 9 |

同一热点的 search `includeCode: never` 为 0.068 → 0.077 ms，SQL 前后均仅返回一行；本轮没有改变这个本来就很轻的精确定位路径。全部场景（包括小场景中的波动）保存在 comparison JSON，没有只保留改善样本。

**查询计划限制：** 合成热点中全部 calls 指向同一个 target，运行 ANALYZE 后，SQLite 对新旧 incoming 查询都选择 `SCAN edges`。因此本次证明的是过滤下推后显著减少结果返回、对象创建和转换，不能宣称新查询零扫描或耗时已完全不随边数增长。修改后 5 万入边默认 node 的两次 filtered incoming SQL 仍合计约 7.64 ms。没有为这个偏斜合成数据强制 `INDEXED BY`；应根据现场实际分布、执行计划与阶段耗时决定是否进一步调整。

显式请求完整 caller/callee 时仍会读取大量关系，本轮没有改变其完整性、排序、计数或截断语义。这条路径仍有后续优化空间。

## 验证

七个相关测试文件共 **151 项通过**：

| 测试 | 通过数 |
| --- | ---: |
| node-edge-query-performance | 6 |
| mcp-file-lookup-performance | 7 |
| node-file-view | 23 |
| mcp-batch-context | 74 |
| integration/mcp-search-semantics | 22 |
| same-generation-reader-cache | 6 |
| mcp-files-path-normalization | 13 |

新增测试验证真实声明/定义输出与旧 wrapper 完整相等、3,000 calls 背景下不返回无关关系、逆序多端点摘要、精确文件路径不加载全文件清单、大小写碰撞、歧义、未索引文件保护、跨请求及 batch await 间真实 WAL 提交可见。

node-file-view 和 mcp-files-path-normalization 原清理未关闭 handler 持有的独立 reader，Windows 删除临时库时 EPERM。本次补上关闭和等待空闲，保留全部业务断言；修后上述 23 + 13 项通过。

`git diff --check` 与已跟踪 src 文件的 TypeScript noEmit 检查通过。完整 `npm run build` 仍被工作区已有未跟踪的中文注释相关模块阻断：它们导入当前 types 未导出的 `ChineseComment` / `CHINESE_COMMENT_PREFIX`，共九处诊断；本次没有修改这些模块。仅检查已跟踪源码不等同于完整构建成功。

更宽回归仍有旧测试夹具/环境失败：直接访问 portable facade 不存在的 `.db.db`、调用不存在的内部 `queries.insertNode`、Windows symlink/清理 EPERM，以及 adaptive rebuild 的旧断言。使用 Vite pre-load 插件加载修改前源码，六个代表失败均复现（见 baseline 日志）；没有将这些失败当作通过，也没有为跑绿而修改产品内部布局。

## 产物与复测

产物目录：`artifacts/node-query-optimization-20261121/`。

- `profile.cjs`：测量脚本；`before-mcp-tools.ts`、`before-src-index.ts`：修改前快照。
- `paired-before-results.json`、`paired-after-results.json`：单目标各场景原始采样、SQL、计划及阶段记录。
- `paired-before-batch-results.json`、`paired-after-batch-results.json`：批量文件原始采样。
- `comparison-paired-before-paired-after.json`：28 场景响应一致性及性能汇总。
- `regression-tests.log`：根执行的六文件扩展回归原始输出，含通过与失败。
- `vitest.baseline.config.ts`、`baseline-failure-reproduction.log`：修改前失败复现。
- `tsconfig.tracked.json`、`typecheck-tracked.log`：已跟踪源码类型检查。
- 其他测试日志：`artifacts/node-edge-query-tests.json`、`artifacts/node-file-lookup-validation-20261121/`。

在仓库根目录用 PowerShell 串行运行：

```powershell
$env:CODEGRAPH_PERF_SOURCE='before'
$env:CODEGRAPH_PERF_LABEL='recheck-before'
node artifacts/node-query-optimization-20261121/profile.cjs
node artifacts/node-query-optimization-20261121/profile.cjs --batch-only
$env:CODEGRAPH_PERF_SOURCE='current'
$env:CODEGRAPH_PERF_LABEL='recheck-after'
node artifacts/node-query-optimization-20261121/profile.cjs
node artifacts/node-query-optimization-20261121/profile.cjs --batch-only
python artifacts/node-query-optimization-20261121/compare.py recheck-before recheck-after
```

现场验收应回放原始请求，按 node 符号/文件模式、search 精确命中/源码扫描、源码与关系参数分别统计 RTT、P50/P95、SQL 返回行数和执行计划。不能把上述内存微基准直接套用到用户表格，也不能据此量化社区版差距。
