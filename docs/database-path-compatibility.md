# WX 数据库目录

WX 默认使用项目根目录下的 `.codegraph-wx/`。CLI、MCP、SDK、文件监听和后台服务使用同一套目录选择规则。社区版的 `.codegraph/` 仍会被源码扫描和文件监听忽略。

| 项目状态 | WX 的行为 |
| --- | --- |
| 只有 `.codegraph/`，或另有一个空的 `.codegraph-wx/` | 当前项目没有 WX 索引。运行 `codegraph init` 在新目录建库 |
| 两个目录都有索引 | 使用 `.codegraph-wx/` |
| WX 索引损坏 | 报告 WX 索引错误，保留社区版索引 |
| 设置 `CODEGRAPH_DIR=.codegraph` | 拒绝运行，提示取消或修改配置 |
| 设置其他有效的 `CODEGRAPH_DIR` | 只使用指定目录，如 `.codegraph-wsl` |

`CODEGRAPH_DIR` 只能指定项目根目录下的单个目录名。大小写变体和末尾加点或空格的 `.codegraph` 也会被拒绝。旧变量 `CODEGRAPH_LEGACY_COMPAT` 已失效。

## 从旧项目切换

1. 停止旧版 WX 后台服务。在终端和 MCP 配置中取消 `CODEGRAPH_DIR=.codegraph`。如果使用其他自定义目录，请确保 CLI 和 MCP 的设置一致。
2. 在项目根目录运行 `codegraph status --json`，检查 `indexPath`。如果没有 WX 索引，运行 `codegraph init`。将新索引目录添加到项目的 `.gitignore`。
3. 如需沿用旧目录中的 `glossaries/` 或 `.codegraphrc.json`，请先检查内容，再手动复制所需文件。项目的 `.cac/.codegraphrc.json` 仍作为备用配置。
4. 如已安装 CodeAgent 或 OpenCode 的提醒插件，重新运行 `codegraph install` 更新插件，然后重启客户端。

WX 不会自动迁移、覆盖或删除社区版索引。用户主目录中的安装包和模型缓存与项目索引分别管理。
