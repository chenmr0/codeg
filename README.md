# CodeGraph-CPP

> 面向 C/C++ 千万行级存量代码仓的本地代码知识图谱 —— 让 AI 编程助手不再`grep → read → grep → read`地瞎摸，一次查询就能拿到符号、源码、调用链和影响面。

CodeGraph-CPP 基于开源 [CodeGraph](https://github.com/colbymchenry/codegraph) 演进，重点增强 C/C++ 大型代码仓的静态解析能力。项目针对宏、全局变量、结构体字段、`typedef`、头文件原型、`#include` 关系以及 `compile_commands.json` 编译信息等常见难点进行了专项适配，尽可能减少符号丢失、类型误判和跨文件关系断裂。所有数据 100% 留在本地，一个 `.codegraph-wx/` 目录搞定。

> 新建索引默认使用 `.codegraph-wx/codegraph.db`；旧 `.codegraph/codegraph.db` 默认原地兼容，两库并存时优先新库。设置 `CODEGRAPH_LEGACY_COMPAT=0` 可关闭旧路径自动回退。CLI 和 MCP 名称不变，详见[数据库路径兼容说明](docs/database-path-compatibility.md)。

默认索引 **C/C++、Objective-C/Objective-C++、Python、Lua**。设置 `CODEGRAPH_ALL_LANGUAGES=1` 可恢复全部已有语言和格式支持（包括 JS/TS、Vue/Svelte、Java、Rust 等）；`init`、`index`、`sync` 和文件监听使用同一范围。已有索引切换范围后，下一次索引或同步会执行一次完整重建，此后的 `sync` 继续增量更新。环境变量用法及 MCP 注意事项见[语言范围配置](docs/manual/03-core-commands.md#语言范围配置)。

---

## Windows 一键打包（无需 Rust）

在 Windows x64 上运行 `powershell -File scripts/build-self-contained.ps1`，从已提交源码复用预编译组件，分别生成内置 Node 和全部生产依赖的 Windows EXE / Linux .run 单文件离线安装器，并保留 ZIP/tar.gz 便携包。现有 `npm pack` 流程保持不变。

准备条件、离线缓存、安装和目标平台验收见[Windows 自包含打包说明](docs/windows-self-contained.md)。Linux 包在 Windows 上生成后仍须在目标 Linux 上验证；旧 glibc 方案见下一节。

## 自包含安装包（Linux x64）

新增包含私有 Node 24、全部生产依赖和原生 helper 的离线安装方案，不要求目标机预装 Node/npm。老 glibc 候选采用固定 glibc2.17 构建并做整包 ELF 检查；SLES12 SP5 仍需真实目标机验收。安装、构建及兼容边界见[便携安装说明](docs/portable-install.md)。当前尚未发布下载制品。

## 它能为你做什么？

如果你有过下面任何一种经历，CodeGraph-CPP 就值得装：

- 👉 问 AI“这个函数在哪被调用？改它会影响谁？”，看着它`grep`几十个文件、读十几个头文件，烧掉一堆 Token 才敢回答。
- 👉 接手一个千万行的 C/C++ 老项目，找一条调用链要靠人肉跳转，跨文件跳到第三跳就迷路。
- 👉 改一个全局变量或接口，心里没底——不知道哪个模块在用、哪个测试会挂。
- 👉 想让 AI 生成新代码，但它给的上下文总是缺胳膊少腿，因为它根本没看全相关符号。

CodeGraph-CPP 把整个代码库提前解析成一张**可查询的图**：函数、变量、结构体、字段、宏、typedef、`#include` 都是节点，调用、引用、包含、继承都是边。AI（或你自己）直接查图，毫秒级拿到答案，**不再读文件**。

```mermaid
timeline title 找一个函数的调用方
    无图谱
        : grep "init" → 80 个匹配
        : 读 5 个 .c/.h 文件
        : 人肉分辨同名局部变量
        : 大概率漏掉跨文件调用
    有 CodeGraph-CPP
        : 一次 query 定位定义
        : 用 callers 查看调用方和调用位置
        : 毫秒级返回，0 次读文件
```

---

## 四个核心价值

```mermaid
mindmap
  root((CodeGraph-CPP<br/>四大价值))
    更快
      1～5 次查询闭环
      省下几十次 grep / read
    更省
      Token 用在理解与编写
      不再烧在找代码上
    更稳
      改前先查影响面
      告别盲改踩雷
    更全
      宏 / 字段 / 原型不丢
      C/C++ 大仓上下文完整
```

| 价值 | 说明 |
|---|---|
| **更快** | 一个流程问题，AI 用 1～5 次图谱查询就能闭环，省下几十次 `grep`/`read`。 |
| **更省** | Token 不再烧在“找代码”上，而是用在“理解 + 写代码”上。 |
| **更稳** | 改代码前先查影响面，谁调用、谁依赖、哪个测试受影响一目了然，告别盲改。 |
| **更全** | C/C++ 容易丢的宏、全局变量、结构体字段、头文件原型都能被索引到，AI 拿到的上下文不再残缺。 |

## 从代码到 AI 上下文

```mermaid
flowchart LR
    S["C / C++ 源代码"] --> P["tree-sitter 解析"]
    P --> E["提取符号实体"]
    P --> R["提取调用、引用、包含等关系"]
    E --> DB[("本地图谱数据库\n.codegraph-wx/")]
    R --> DB
    DB --> CLI["CLI 查询"]
    DB --> MCP["MCP 工具"]
    MCP --> AI["AI 编程助手"]
    CLI --> U["开发者"]

    classDef default fill:#ffffff,stroke:#444,color:#111;
    classDef store fill:#f2f2f2,stroke:#111,stroke-width:2px,color:#111;
    class DB store;
```

---

## 使用场景

### 场景一：代码检索 —— “这东西在哪？谁在用？”

> “`g_session_counter` 这个全局变量都在哪些文件里被读写？”

没有图谱时，AI 得 `grep "g_session_counter"`，然后逐个读文件分辨“这是定义还是引用、是不是同名局部变量”。有了 CodeGraph-CPP，用 `search` 定位全局变量，再用 `refs` 逐条查看索引中指向该定义的引用位置。

### 场景二：代码修复 —— “改这个函数会炸到谁？”

> “我要给 `init_device` 加个参数，影响面有多大？”

```mermaid
flowchart LR
    F["init_device<br/>改动点"]:::change --> D1["深度1 · 直接调用方"]:::layer
    D1 --> A["power_on"]:::fn
    D1 --> B["board_setup"]:::fn
    D1 --> C["self_test"]:::fn
    A --> D2["深度2 · 间接调用方"]:::layer
    D2 --> X["run_sequence"]:::fn
    D2 --> Y["boot_check"]:::fn
    C -.无测试覆盖.-> W["⚠️ 盲区"]:::warn
    classDef change fill:#ff6b6b,stroke:#d63031,color:#fff,stroke-width:3px
    classDef layer fill:#dfe6e9,stroke:#b2bec3
    classDef fn fill:#74b9ff,stroke:#0984e3,color:#fff
    classDef warn fill:#ffeaa7,stroke:#fdcb6e
```

一条 `codegraph impact init_device --depth 3`，5 秒内拿到完整影响半径：谁调用了它、谁又调用了那些调用方、哪些测试文件覆盖了这条链。改之前就知道风险，而不是改完上线才发现。

### 场景三：代码生成 —— 给 AI 喂“完整上下文”

> “帮我实现一个新的 `close_device` 函数，风格和现有设备管理一致。”

AI 写新代码最怕上下文不全。用 `codegraph_node` 逐个读取 `init_device`、`deinit_device` 的**完整源码**（外加 caller/callee 调用链），再 `codegraph_node` 看一眼设备结构体和相关宏，AI 看着真实代码照葫芦画瓢，生成的代码命名、错误处理、日志风格都和项目一致，而不是凭空臆造。

### 场景四：代码理解 —— 接手老项目不再迷路

> “一个请求从入口 `process_request` 到最终写盘，经过哪些函数？”

从入口 `process_request` 起步，用 `explore` 查看相关符号、跨文件调用路径与源码。需要定位某一跳的具体实现时用 `node`，要查哪些函数直接调用它时用 `callers`。

### 场景五：CI 增量测试 —— 不再全量重跑

```bash
git diff --name-only HEAD | codegraph affected --stdin --quiet | xargs your-test-runner
```

改了 3 个文件，只跑受影响的 5 个测试，而不是全量跑 2000 个。

---

## 三分钟上手

### 1. 安装

```bash
# 已有 Node.js（推荐，最简单）
npm i -g codegraph-cpp
# 或零安装一次性运行
npx codegraph-cpp

# macOS / Linux 一键脚本
curl -fsSL https://your-host/install.sh | sh

# Windows PowerShell
irm https://your-host/install.ps1 | iex
```

安装脚本自带运行时，没有 Node.js 也能跑，无需编译。

### 2. 配置 AI 助手

```bash
codegraph install
```

自动检测你装了 Claude Code / Cursor / Codex CLI / opencode 等，帮你写好 MCP 配置。也支持 `codegraph install --yes` 一键全配。

### 3. 给项目建索引

```bash
cd your-c-or-cpp-project
codegraph init -i      # 交互式初始化 + 构建索引
codegraph status       # 查看索引：节点数、边数、后端类型
```

索引数据存在项目根目录 `.codegraph-wx/` 下，**不要提交到代码仓**（加进 `.gitignore`）。

```mermaid
sequenceDiagram
    participant U as 你
    participant T as 终端
    participant AI as AI 助手
    U->>T: npm i -g codegraph-cpp
    U->>T: codegraph install
    U->>T: codegraph init -i
    T-->>U: ✅ 图谱建好（.codegraph-wx/）
    U->>AI: 正常提问（无需特殊指令）
    AI->>T: 自动调用 codegraph 工具
    AI-->>U: 带图谱上下文的答案
```

之后你在 AI 助手里正常提问即可，它会自动调用 CodeGraph 工具，无需手动操作。文件改动后索引会在约 2 秒内自动增量更新。

MCP 启动时会在后台补同步，查询默认立即使用当前索引，不等待同步完成；同步期间或失败时会提示结果可能过时。图中未命中的符号继续走原文检索兜底，但调用关系等结果仍以当前索引为准。如需启动时等待同步，可在 MCP 服务环境变量中设置 `CODEGRAPH_MCP_CATCHUP_BUDGET_MS=5000`（单位毫秒，范围 0–60000；默认 0）。同一服务内的请求共享截止时间，批量查询不会按符号数累加等待。

---

## 它和上游 CodeGraph 的区别

CodeGraph-CPP 是 CodeGraph 的 C/C++ 增强版，重点解决 C/C++ 大仓静态解析的“丢符号”和“误抽符号”问题。下面按**符号种类**和**关系种类**两条线与社区版逐项对比（✅ 完整支持 · ⚠️ 部分支持或易丢 · ❌ 不支持/丢失）：

### 一、符号召回（哪些实体能被索引成可搜索的节点）

| 符号种类 | 上游 CodeGraph（社区版） | CodeGraph-CPP |
|---|:---:|:---:|
| 函数定义 | ✅ | ✅ |
| 函数原型（头文件里的声明，无函数体） | ⚠️ 易丢 | ✅ |
| 类成员方法 | ⚠️ 不按方法抽、类归属弱 | ✅ |
| 宏（`#define`） | ❌ 不索引 | ✅ |
| 全局 / 静态 / 常量变量 | ✅ | ✅ |
| `extern` 变量声明 | ⚠️ | ✅ |
| 枚举与枚举成员 | ✅ | ✅ |
| 结构体 | ✅ | ✅ |
| C++ 类 | ⚠️ 不抽为 class 节点 | ✅ |
| 结构体 / 类的字段 | ❌ 不单独提取 | ✅ |
| 类内 `enum`/`struct` 定义及其成员 | ⚠️ | ✅ |
| `typedef`（多别名与 tag 名） | ⚠️ 只留首个 | ✅ |
| 函数指针 `typedef` | ⚠️ 名字带 `*` 或抽错 | ✅ |
| 多声明器（`int x, y, z;`） | ⚠️ | ✅ |

### 二、关系连通（哪些边能被建出来、能否跨文件）

| 关系种类 | 上游 CodeGraph（社区版） | CodeGraph-CPP |
|---|:---:|:---:|
| 函数调用关系（`calls`） | ✅ 跨文件 | ✅ 跨文件 |
| 全局变量引用关系（`references`） | ⚠️ 仅同文件，C++ 不追踪 | ✅ 跨文件，排除同名局部 |
| 头文件包含（`imports` / `#include`） | ✅ | ✅ |
| 声明 ↔ 定义配对（原型与定义识别为同一符号） | ❌ | ✅ |
| `compile_commands.json` 的 `-I` 路径解析 | ❌ | ✅ |
| 继承（`extends`） | ✅ | ✅ |
| 大文件（>1MB）解析 | ❌ 1MB 硬限制 | ✅ |
| 慢盘 / 网络盘全量索引提速 | ✅ | ✅ |
| `codegraph query` 默认精确、区分大小写 | ❌ 模糊回退 | ✅ |

逐项说明：

- ✅ **宏可被搜索与追踪**：`#define MAX 100`、`#define LOG(fmt, ...)` 等宏能像函数一样按名搜索、追踪被谁引用。
- ✅ **跨文件宏不再误判**：在头文件 A 中定义、在文件 B 中通过 `#include` 使用的宏，能被正确识别为宏，而不会被误当成函数定义。
- ✅ **语句级宏不再吞符号**：`FOREACH(...)`、`SWITCH(x){...}` 这类语句级宏原本会破坏函数体、连带吞掉后续数百行声明；现在被破坏的函数和被吞的符号都能正常进图。
- ✅ **不产生假函数**：宏调用不会被误解析成不存在的假函数，搜索结果更干净。
- ✅ **同名宏与函数共存**：函数与 `#define` 同名（常见 debug 包装宏）时，真实的函数定义和声明都会保留，不会被宏吃掉。
- ✅ **多宏修饰的函数名能取对**：`RRE_ATTRIBUTE_VISIBILITY VOS_UINT32 func(VOS_VOID)` 能正确识别出函数名 `func`，而不是把 `(VOS_VOID)` 当成函数名。
- ✅ **头文件原型与定义连通**：`.h` 里的原型和 `.c`/`.cpp` 里的定义会被识别为同一个符号——在原型上查调用方/被调方，就能看到定义里真实的调用链，不再出现“查到原型却看不到函数体调了什么”的死端。
- ✅ **头文件原型完整可见**：`int foo();`、`extern int bar(void);` 等原型都会被索引，公共 API 不会因“只有声明没有函数体”而丢失。
- ✅ **`extern` 变量声明不丢**：`extern const T g_table[];` 这类声明会被保留并可搜索，即使它的定义在未纳入索引的第三方库源码里，也不会从声明所在头文件丢失。
- ✅ **函数/方法都带参数签名**：函数定义和类内成员原型都会回显完整参数签名（保留 `int*`、`vector<T>&` 等修饰），同名重载一眼可辨。
- ✅ **全局/静态/常量变量全支持**：`int g_counter = 0;`、`static int s_x;`、`const int MAX = 100;` 都能识别，`static` 变量标记为不导出。
- ✅ **结构体/类字段逐个提取**：`struct S { int id; char name[32]; };` 的每个字段都能单独检索。
- ✅ **类内类型定义不漏**：`class Foo { enum Color {...}; struct Err {...}; };` 这类写在类里的 `enum`/`struct`/`class` 定义及其成员，都会正常进图。
- ✅ **`typedef` 多别名与 tag 名都可搜**：`typedef struct Tag {...} A, B;` 里除第一个别名 `A` 外，`B` 和结构体 tag 名 `Tag` 现在也都能被检索到。
- ✅ **函数体内宏可检索**：函数体里 `#define` 的局部宏也能被搜索到，且不再产生把宏参数误当外部变量的虚假引用关系。
- ✅ **C++ 引用返回/引用成员不丢**：`APIRegister& get_instance()` 的名字能正确识别（不再残留 `&`、`()`），只有声明的引用返回成员和引用数据成员也都会被索引。
- ✅ **函数指针 typedef 名字正确**：`typedef TYPE (*NAME)(...)` 形式的函数指针 typedef，名字能正确识别（不再带 `*`）；整仓建库时也不会因宏污染连带丢失相关字段和结构体。
- ✅ **多属性宏堆叠的原型能识别**：头文件里被多个属性宏前缀修饰、参数列表后还带尾随宏调用的函数原型，能被正确识别为声明（此前这类原型会整个丢失）。
- ✅ **多声明器拆分**：`int x, y, z;` 会被拆成三个独立变量，都能单独检索。
- ✅ **跨文件调用/引用连通**：`#include` 关系会被解析，配合 `compile_commands.json` 的 `-I` 路径，跨文件的调用和引用能正确连起来。
- ✅ **全局变量引用追踪准确**：函数体内对 `g_` 前缀全局变量的读写会被追踪，并自动排除同名局部变量、参数和函数调用目标，不产生误连。
- ✅ **`codegraph query` 默认精确匹配**：按名搜索默认改为精确、区分大小写，不再连带返回大小写不同或名字相近的近似命中；需要模糊匹配时加 `--fuzzy`。MCP 的 `codegraph_search` 仍保留对 AI 友好的模糊匹配。
- ✅ **宏处理不误伤合法代码**：初始化列表/聚合体里的宏、CRLF 续接的多行 `#define`、以及 `template<class T>` 等模板代码，都不会被宏处理破坏。

> 简单说：上游 CodeGraph 在 C/C++ 上容易“丢字段、丢原型、把宏当函数、声明与定义断开”；CodeGraph-CPP 把这些洞补上了。

---

## 它是怎么工作的

```mermaid
flowchart TB
    subgraph INDEX["索引阶段"]
        S1["扫描源码和头文件"] --> S2["tree-sitter 语法解析"]
        S2 --> S3["提取函数、变量、宏、类型和字段"]
        S2 --> S4["提取调用、引用、包含和继承关系"]
        S3 --> S5["符号归一化与跨文件关联"]
        S4 --> S5
        S5 --> DB[("SQLite / FTS5\n.codegraph-wx/codegraph.db")]
    end

    subgraph QUERY["查询阶段"]
        Q1["CLI 或 MCP 请求"] --> Q2["符号与关系查询"]
        Q2 --> Q3["返回源码、调用链和影响面"]
    end

    DB --> Q2
    W["文件变化"] -.触发增量同步.-> S1

    classDef default fill:#ffffff,stroke:#444,color:#111;
    classDef store fill:#f2f2f2,stroke:#111,stroke-width:2px,color:#111;
    class DB store;
```

整张图就是项目里一个 `.codegraph-wx/codegraph.db` 文件，可以复制、备份、带走——完全便携。

比如这段 C 代码：

```c
int g_count = 0;

int init_device(int id) {
    g_count++;
    return id;
}
```

在 CodeGraph-CPP 里会变成这几个节点和边：

```mermaid
flowchart LR
    P["函数原型\ninit_device(int id)"] -.声明与定义关联.-> F["函数定义\ninit_device(int id)"]
    F -->|"读写引用"| V["全局变量\ng_count"]
    C["其他函数"] -->|"调用"| F

    classDef default fill:#ffffff,stroke:#444,color:#111;
    classDef key fill:#f2f2f2,stroke:#111,stroke-width:2px,color:#111;
    class F,V key;
```

查 `init_device` 的调用方时，连只 `#include "device.h"` 的文件也能被追到——因为原型和定义已连成同一个节点。

---

## 常用命令速查

```bash
codegraph init -i                  # 初始化 + 构建索引
codegraph status                   # 查看索引统计
codegraph query g_counter --kind variable   # 按名称/种类搜索符号
codegraph query TEST_F --path-hint radio/rcm # 同名符号按近似路径优先排序
codegraph callers g_counter        # 谁引用了它
codegraph callees init_device      # 它调用了谁
codegraph impact init_device --depth 3      # 影响面分析
codegraph files --filter src --format tree  # 索引化的文件结构
codegraph sync                     # 增量同步
codegraph index --force            # 强制全量重建
codegraph affected src/foo.c       # 受改动影响的测试文件
```

自动重建的阈值和规则可以通过索引目录内的可选 `.codegraph-wx/.codegraphrc.json`（若使用 `CODEGRAPH_DIR` 或兼容旧 `.codegraph/`，则位于对应索引目录内）或项目根目录下的 `.cac/.codegraphrc.json`（当索引目录内不存在时生效）调整，CLI、MCP 和文件监听统一生效。参见[自动重建策略配置](docs/adaptive-sync.md)。


---

## 配置 AI 助手（MCP）

`codegraph install` 会自动写入配置。手动配置示例：

```json
{
  "mcpServers": {
    "codegraph": {
      "command": "codegraph",
      "args": ["serve", "--mcp"]
    }
  }
}
```

MCP 默认向 AI 助手列出 **6 个工具**。

- `explore` 查看相关符号、调用路径和源码。
- `search` 按名称或签名精确查找符号，支持批量查询。
- `node` 按符号边界读取源码（配对声明与实现）、获取文件符号大纲，或用 `targets` 批量读取精确符号、类成员与文本锚点；已知原始行范围直接使用原生 Read。
- `callers` 查找直接调用方，支持按文件、行号或签名区分重载。
- `call_path` 传入 `from: {symbol: "XXX"}` 和 `to: {symbol: "YYY"}` 查找从 XXX 到 YYY 的有向调用路径。CLI 对应 `codegraph call-path --from XXX --to YYY -p <项目目录>`，不需要启动 MCP 服务，也不提供 `maxDepth` 参数。
  CLI 用 `--from-file`、`--from-line`、`--from-signature` 指定起点，用 `--to-file`、`--to-line`、`--to-signature` 指定终点。
  路径内部固定最多 16 次调用，声明与定义的连接不计入调用次数；节点、边数和时间预算继续生效。CLI 默认文本与 MCP 使用相同的简洁调用链和调用位置展示；MCP 不重复返回结构化副本。CLI 加 `--json` 返回 `status`、端点、`callCount`、有序 `nodes` 和 `calls`（调用文件、1 起始行号、推断标记）。结果区分找到路径、索引内未找到、搜索未完成、端点未确定；达到深度或资源预算不代表没有关系。
- `refs` 逐条列出所选定义的引用位置，支持按文件或目录过滤和分页。

按需启用的工具有 `context`（精确目标批量读取）、`callees`（直接被调方）、`impact`（多层影响范围）、`files`（索引文件列表）和 `status`（索引健康与统计）。MCP 启动会话时，只发送当前工具名单对应的使用指引。

在 MCP 服务的 `env` 中设置 `CODEGRAPH_MCP_TOOLS` 后重启服务。它用逗号分隔的短名**替换**默认列表，并将调用限制在名单内。例如，保留默认六个并增加 `impact` 可设为 `explore,search,node,callers,refs,call_path,impact`。未设置名单时，已有客户端仍可按原名直接调用隐藏工具。单独设置 `CODEGRAPH_ENABLE_EXPLORE=0` 可关闭 MCP 中的 `explore`。使用[共享常驻服务](docs/shared-service.md)时，在后台服务进程设置名单并重启。

C++ 同名重载可用定义行或签名分别查询。普通调用点沿用名称和作用域匹配，同一个调用可能挂到另一个重载，影响 `callers` 和 `refs` 的结果。升级到本版后，旧版调用边会在索引版本迁移时重新生成。

`callers` 按调用方分组，`limit` 限制调用方数量。每个调用方最多显示五处位置，每处占一行，包含调用点、调用方全名和函数范围。下面是 OceanBase 中 `send` 调用 `ObDtlBasicChannel::flush` 时的结果。

```text
- `src/sql/dtl/ob_dtl_basic_channel.cpp:343:34` — calls in `oceanbase::sql::dtl::ObDtlBasicChannel::send`（调用方范围 315–351 行）
```

`refs` 逐条列出索引中直接指向所选定义的使用位置。用 `file` 和 `line` 或 `signature` 选定重载，用 `path` 限定引用所在的文件或目录。下面的查询从实现行选中同一个 `flush`，每页返回一处使用位置。

```json
{"symbol":"ObDtlBasicChannel::flush","file":"src/sql/dtl/ob_dtl_basic_channel.cpp","line":726,"path":"src/sql/dtl","limit":1}
```

有下一页时，把返回的 `nextOffset` 作为下次查询的 `offset`，其余参数保持一致。行、列从 1 起，列指向索引记录的表达式起点，旧索引缺列时只显示行。查找宏、字符串或注释中的字面文本可用原生 Grep。

可将源码中的符号、文件名、路径和简短关键词用空格组合查询。例如 `codegraph explore ObSqlTransControl::end_trans ob_sql_trans_control.cpp` 会同时使用函数名和文件名定位源码。

`search` 默认严格区分大小写并精确匹配，保留精确源码兜底。需要大小写纠正、模糊建议及错误 owner 恢复时，在 MCP 配置的 `env` 中设置 `CODEGRAPH_SEARCH_FUZZY=1` 并重启服务；不增加工具调用参数。CLI 的 `codegraph query` 也默认精确匹配，只有传 `--fuzzy` 才启用模糊搜索。

C/C++ 搜索命中声明时会返回索引位置，并标注未找到配对定义的重载。只有索引未命中的符号才需要原文兜底。要查某个声明在源码中的出现位置，可用原生 Grep 指定名称和源码目录。

Linux 随包 ripgrep 的直接计时、扫描预算设置和完整示例见 [精准查询与原文扫描诊断](docs/search-exact-and-ripgrep-benchmark.md)。

---

## 部署说明

- 优先使用 Node 内置 `node:sqlite`，不可用时回退 `sql.js` WASM；`CODEGRAPH_FORCE_WASM=1` 可强制 WASM。
- CLI 启动时默认过滤 SQLite 的 `ExperimentalWarning` 提示，其他警告和错误照常输出。
- 无 `better-sqlite3` 依赖，降低低版本 glibc / 受限环境部署成本。
- 文件监听不稳定时可用 `codegraph serve --mcp --no-watch`。

## 开发

```bash
npm install
npm run build
npm test
npm run cli -- --help
```

构建自包含 bundle：

```bash
scripts/build-bundle.sh linux-x64
scripts/build-bundle.sh linux-arm64
scripts/build-bundle.sh win32-x64
```

## 许可

CodeGraph-CPP 基于开源 CodeGraph 演进，沿用 MIT License。
