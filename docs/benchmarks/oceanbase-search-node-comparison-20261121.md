# OceanBase：search / node 优化前、优化后与社区版耗时对照

2026-11-21。本次使用真实 OceanBase 源码和磁盘 SQLite 大库，未使用合成节点。结果确认本轮 node 优化有效；普通 search 命中路径原本已很快，文件大纲仍是主要剩余瓶颈。

## 数据、版本与比较口径

源码目录：`bench-logs/ob-exp-20261120/source`，OceanBase 上游提交 `95108008827a30604d43078ae899e7f15a397ab4`。

| 项目 | 我们版优化前 / 后共用索引 | 社区原生索引 |
| --- | ---: | ---: |
| 数据库字节数 | 3,647,143,936（约 3.65 GB） | 1,944,420,352（约 1.94 GB） |
| 节点 | 890,176 | 411,228 |
| 边 | 5,649,137 | 2,003,211 |
| 文件记录 | 14,310 | 14,241 |
| 建库版本 / extraction | 1.1.3 / 45 | 1.6.2 / 28 |
| Schema | 9 | 16 |

- 优化前：`08f3740c` 工作区本轮优化前的 `src/index.ts`、`src/mcp/tools.ts` 快照。
- 优化后：同一代码基础上已验证的关系类型过滤下推、精确文件主键查询等改动，两文件也已冻结保存。
- 社区：`@colbymchenry/codegraph` 1.6.2，`f6d8f19b29e5f571ffbc557e160aabc5d8d0373a`。本地社区核心源码指纹与该索引对应的归档副本一致。
- 三版使用同一源码快照；我们前后使用完全相同的索引，社区使用自己的原生索引。**这是同请求的原生产品查询行为对照，不是同一张图上完全相同工作量的算法对照。** 两库的覆盖与关系表示不同，更多边不等于更准确；已知错误热点 K、OB_SUCCESS、table_schema 没有混入本次正常请求集。

Windows / Node v24.11.1 / 原生 SQLite 3.50.4。使用真实 CodeGraph、QueryBuilder、ToolHandler.execute，不使用轻量 fake graph。三版分别驻留在独立进程中，用统一 JSONL 驱动发送参数；工具名仅按各版约定映射 search/node 与 codegraph_search/codegraph_node。

主表计时为 **服务端 ToolHandler.execute 耗时**，包括实际查询、read view、新鲜度处理、源码读取和格式化；不含初始化、TS 转译、后台同步、watcher、query worker pool、标准 MCP engine/transport 或网络。另保存了客户端 JSONL 往返时间，不能将它称为完整生产 MCP 网络 RTT。

保持产品只读连接的默认设置：我们版 page cache 为 2,000 KiB、mmap 为 0；社区为 64,000 KiB、mmap 为 256 MiB。没有偷偷统一参数，这也是跨版结果的影响因素。所有连接只读，不执行迁移或同步。

## 固定请求集与验证

测前固定六个共同定义，按 qualified name、文件和起始行对齐，不按不同版本的 node ID 对齐：

| 目标 | 文件与行 | 我们 / 社区入边数 |
| --- | --- | ---: |
| ObVirtualChannelInfo::get_info | src/observer/virtual_table/ob_all_virtual_dtl_channel.cpp:24 | 2 / 1 |
| ObDtlBasicChannel::attach | src/sql/dtl/ob_dtl_basic_channel.cpp:407 | 5 / 5 |
| ObDtlBasicChannel::process1 | src/sql/dtl/ob_dtl_basic_channel.cpp:568 | 1 / 2 |
| ObObj::get_type | deps/oblib/src/common/object/ob_object.h:1764 | 1,093 / 1,205 |
| ObObj::get_int | deps/oblib/src/common/object/ob_object.h:1830 | 726 / 753 |
| ObString::length | deps/oblib/src/lib/string/ob_string.h:282 | 10,648 / 11,579 |

实际 JSON 使用完整限定名，见 requests 文件。入边数是索引记录数，不代表逐边正确性已经验证。get_int 使用 file + line 固定无参数重载。

主表共 26 条请求：6 search、6 node 详情、6 node 带源码、4 个精确文件窗口、4 个文件大纲。三版收到相同参数；全清单预热两遍后，每条每版测量 20 次，共 **1,560 次正式调用**。请求顺序用固定种子打乱，版本执行顺序轮换，同一时刻全局只有一个在途请求。没有清空操作系统缓存；这是热查询比较。每个请求的 P50/P95 使用 nearest-rank，20 次样本只能提供描述性尾延迟，不能视为生产 SLO。

另有 12 条扩展请求每条每版 10 次（240 次）及一条四文件 batch 每版 5 次（10 次），总计 **1,810 次正式调用**，预热 208 次不计入结果。所有调用均成功通过目标存在检查；没有删除异常或慢样本。

正确性与数据检查：

- 优化前后 **39 个场景的完整响应哈希集合及每个哈希的出现次数一致**。
- 1,560 条主测响应的哈希全部与对应 pilot 响应相同。
- 人工核对三版六个 node-code 的完整目标源码范围，以及四个文件窗口各 20 行源码，全部匹配原文件；get_int 没有错选重载。
- 源文件实际 SHA-256 与两库记录一致；每轮实验前后两库完整 SHA-256、文件大小、mtime、WAL 状态及选中文件哈希不变，且与已有双库审计的 SHA-256 相同。
- 内置 valid 检查仅表示目标文件/名称/行号存在、无工具错误及源码过期警告；不等同于 top-1 正确、关系准确或跨版输出等价。人工审查另外覆盖了搜索排名、带源码结果与文件输出，详见 quality-review.json。

## 主结果：同参数默认行为

以下为每类固定请求等权的**平均服务端耗时，单位 ms**。每类请求样本数均衡，等权均值也等于该类全部样本均值。

| 请求类型 | 固定请求数 | 优化前 | 优化后 | 社区版 | 本轮前后变化 |
| --- | ---: | ---: | ---: | ---: | ---: |
| search：限定名命中 | 6 | 3.179 | 2.911 | 805.546 | -8.4% |
| node：符号详情 | 6 | 29.538 | 7.086 | 866.838 | -76.0% |
| node：带源码 | 6 | 34.721 | 10.964 | 872.144 | -68.4% |
| node：精确文件窗口 | 4 | 35.992 | 6.001 | 109.478 | -83.3% |
| node：文件大纲 | 4 | 191.924 | 170.548 | 107.965 | -11.1% |

同一批 26 条请求的预计串行累计时间，按每请求均值求和：

| 版本 | 服务端累计 | 客户端 JSONL 往返累计 |
| --- | ---: | ---: |
| 优化前 | 1,316.293 ms | 1,325.922 ms |
| 优化后 | 831.964 ms | 840.586 ms |
| 社区版 | 16,136.938 ms | 16,147.402 ms |

本轮优化使这批请求的服务端累计耗时下降 **36.8%**。不能把比例直接外推到用户 Excel 的请求分布或 17 GB 库。

跨社区比较须保留以下区别：

1. 我们 search 返回 1–3 条精确声明/定义，社区每条返回 10 条相关结果。六个目标均被召回；我们六个均为第一条，社区四个为第一条、get_type 和 get_int 为第二条。社区前者首条是 ObObjMeta::get_type，后者首条是 get_int32。
2. 社区 node 默认生成 caller/callee trail，我们主表默认不展开这类关系，因此表中 node 不是等量输出比较。另做开启关系的补充对照，见下节。
3. 三版文件窗口实际返回的 20 行源码相同；社区额外计算依赖摘要。文件大纲的默认上限和图谱覆盖不同：我们/社区四份显示条数分别为 13/12、60/72、60/200、60/91。
4. **社区文件大纲比优化后的我们版更快。** 本次没有把它隐藏在总耗时中；其库更小、连接配置不同，不能只根据这行归因于某个算法。

## 扩展请求与热点

社区不支持我们 search 的 `includeCode: if_unique` 和 node 的 targets batch；不能把它忽略额外参数后的响应放进同功能比较。

| 请求类型 | 优化前均值 | 优化后均值 | 样本 |
| --- | ---: | ---: | --- |
| search 带唯一实现源码 | 39.962 ms | 13.267 ms | 六请求，每版各十次 |
| node 显式开启关系 | 73.164 ms | 44.466 ms | 六请求，每版各十次 |
| 四文件 batch outline | 1,187.637 ms | 880.284 ms | 一个请求，每版各五次 |

开启关系的我们版 node 与社区默认 node 更接近相同需求；社区对应主测均值仍为 866.838 ms。但两库关系不同、显示和匹配策略也不同，这仍不是逐字等量输出比较。四文件 batch 确实返回四个 outline，未被范围保护拒绝，前后响应完全一致。

高入度普通方法 ObString::length 的 node 详情：

| 版本 | 平均 | P50 | P95 |
| --- | ---: | ---: | ---: |
| 优化前 | 112.233 ms | 105.564 ms | 142.074 ms |
| 优化后 | 2.602 ms | 2.583 ms | 3.387 ms |
| 社区默认 | 1,095.347 ms | 1,096.999 ms | 1,354.892 ms |

对照也覆盖了普通低度数方法，未只挑最大热点。每条请求的完整统计、返回字节数和检查结果保存在 CSV，包含这些较小收益的场景。

## 独立分段诊断

下面来自另外的插桩运行，不纳入上面的均值或分位数；父子阶段包含关系不能相加。

- ObString::length：优化前两次 incoming 共返回 **21,296 行**，约占该次 node 的 120.9 / 127.5 ms。优化后只查询所需 defines，避免加载这些 calls；同次优化后请求约 2.17 ms。
- ob_object.h 文件窗口：优化前加载 **14,310 条文件记录**，该阶段约 35.7 ms；优化后精确文件定位约 0.09 ms，不再全读文件表。仍需要读取该文件的 1,581 个节点，约 5.4 ms。
- 社区 get_type search：FTS 约 638 / 642 ms；同一目标 node 的定位链约 658 / 671 ms。社区限定名也走全文搜索，因此其较高延迟不只是默认 caller/callee 展开造成的。
- **剩余最大瓶颈是文件大纲依赖查询**。优化后 ob_object.h 的 `getDependentFilePaths` 为 241.62 / 247.07 ms，ob_string.h 为 291.64 / 292.75 ms，约占 98%–99.6%。主测优化后四个 outline 已占整批累计时间约 82%。下一步应单独优化这条跨文件关联查询及摘要更新策略。
- get_type 仍有可优化的同名候选处理：优化后 node 两次读取裸名候选，共 **2,416 行**。精确限定名命中后的补查和重复查询值得进一步收窄，同时保留限定名与重载语义。
- 只读连接的 cache/mmap 差异也是候选优化点，但本次没有做统一参数 A/B，不能声称已验证收益。

## 产物与复测

所有产物位于 `artifacts/oceanbase-search-node-ab-20261121/`：

- `main-common-requests.json`：主表原始固定 JSON 清单；各 run 均有独立 requests 快照。
- `runner.cjs`、`runtime-loader.cjs`：真实只读版本加载与统一 JSONL 驱动；before/after 两文件源码快照同目录保存。
- `run.py`、`prepare.py`、`analyze.py`：串行交替执行、请求准备与统计。
- `main-common-per-request.csv`、`main-extras-per-request.csv`、`main-batch-per-request.csv`：逐请求 mean/P50/P95/max、返回大小、目标检查、响应哈希计数。
- `*-samples.jsonl`、`*-responses/`：全部原始样本和完整响应；`*-manifest.json`：数据库、源码和运行时证据。
- `quality-review.json`：搜索排名、源码逐行检查与 outline 输出范围审查。
- `validation-summary.json`：独立统计及数据稳定性核验。
- `diagnose.py`、`diagnostic-*.jsonl`、`diagnostic-summary.json`：不混入主表的归因数据。

串行复测，勿与其他本任务压测同时执行：

```powershell
python artifacts/oceanbase-search-node-ab-20261121/run.py --label recheck-common --suite common --rounds 20 --warmups 2
python artifacts/oceanbase-search-node-ab-20261121/analyze.py recheck-common
python artifacts/oceanbase-search-node-ab-20261121/run.py --label recheck-extras --suite extras --rounds 10 --warmups 2
python artifacts/oceanbase-search-node-ab-20261121/analyze.py recheck-extras
python artifacts/oceanbase-search-node-ab-20261121/run.py --label recheck-batch --suite batch --rounds 5 --warmups 2
python artifacts/oceanbase-search-node-ab-20261121/analyze.py recheck-batch
```

本次未覆盖未命中后的源码扫描、自然语言查询、并发吞吐、冷缓存、后台同步竞争或用户 Excel 原始请求。没有修改生产查询代码、重建索引或更新源项目。
