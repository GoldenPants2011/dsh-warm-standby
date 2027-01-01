# 贡献指南

感谢你愿意改进 `dsh-warm-standby`。提交变更前，请先阅读 [README](README.md)、[架构说明](docs/ARCHITECTURE.md) 与 [安全策略](SECURITY.md)。

## 报告问题

- 功能缺陷、兼容性问题与文档错误可通过仓库 Issues 报告；请附最小复现步骤、期望结果、实际结果、Node/DSH 版本与是否涉及 Windows PowerShell。
- **安全问题不要公开提交**：请按 [SECURITY.md](SECURITY.md) 的私密渠道报告。
- 提交日志、截图或夹具前，移除真实用户名、主机名、内网 IP、工作区名称、Provider 名称、会话标题、密钥、令牌和本机绝对路径。用 `<workspace>`、`example-provider`、`SECRET_..._SENTINEL` 等占位符代替。
- 不要上传真实 DSH 数据、真实工作区、`.credentials.yaml`、`link-key.txt` 或备份目录。

## 开发环境

- Windows 10/11
- Node.js 22.15 或更新版本
- 可用的 DSH 安装（端到端手动验证时）；日常单元测试不需要真实 DSH 数据
- 没有 npm 运行时依赖，也没有构建步骤

```powershell
git clone <你的 fork 地址> dsh-warm-standby
Set-Location dsh-warm-standby
node --version
node --test
```

测试只使用临时目录与合成数据，不需要也不应该指向真实 DSH 数据目录。若环境需要先加载工具链环境，请自行加载后再运行 Node 命令。

## 修改准则

- 遵循现有代码风格：ESM、2 空格缩进、单引号、无分号、`node:test` + `node:assert/strict`。
- 保持**对称主备**模型：固定节点身份 + `activeNodeId/epoch`；只有当前 active 能控制台操作。不要重新引入 `owner/localRole/generation/fenced` 或按按钮散落的阶段锁。
- 任何改变关系、提升、待命端写入或启动检测的变更，必须说明失败时如何避免双写者，并补齐成功、拒绝、对账与回滚测试。
- 写操作必须默认拒绝不安全状态：本机非 active、关系/epoch 不一致、提升意图不匹配、发送方非活动节点、DSH 运行、刷新过期、备份缺失、路径越界。不要为了方便绕过门禁。
- 刷新待命端必须先在待命端 RPC 内校验门禁与备份，再写完整新数据或使用临时文件 + 原子替换；失败保留记录并尽量回滚。不要在控制台直接改对端文件。
- 不删除目标目录中不在活动节点清单里的文件，除非明确设计并在文档、迁移与测试中说明。
- 新 UI 按钮使用中文；有写入风险或前置条件的按钮必须有 `title` 或可见说明，避免让操作者误以为按钮会自动停/启 DSH、拦截启动、刷新待命端或提升。
- 待命节点控制台必须只读；控制接口必须在服务端校验，不能只靠前端隐藏按钮。
- 应用不自动启动、停止或终止 DSH；启动检测只能检测告警，不能宣称能拦截桌面外部启动。
- 不新增运行时 npm 依赖，除非能说明必要性、离线可用性、许可证与安全影响，并同步更新 `SECURITY.md` 和 `README.md`。
- 配对相关变更必须保持“长期密钥不进入广播或配对消息”的约束；已有关系的节点不能直接重新配对，本机目录必须在广播前保存。新增/修改字段要评估泄露并补篡改、重放、过期和错误状态测试。
- 修改 `scripts/install-desktop-entry.ps1` 时保留 UTF-8 BOM（否则 Windows PowerShell 5.1 会因中文报解析错误），并用 PowerShell 语法解析验证。
- 变更用户可见行为、接口、错误码、限制或部署步骤时，同时更新 `README.md`、相关 `docs/` 与 `CHANGELOG.md`。
- 若引入第三方代码或素材，保留版权与许可证，并在合适位置记录来源；不要移除或隐藏许可证声明。项目整体采用 MIT，提交即表示你有权按 MIT 提供该贡献。

## 测试与审计

提交前至少运行：

```powershell
node --test
node src/cli.js help
npm pack --dry-run
```

重点端到端用例：

- `tests/relationship.test.mjs`：关系校验、提升意图、待命端门禁、两阶段提交、旧 active 对账、旧状态迁移。
- `tests/console-server.test.mjs`：控制台页面/API、自动同步配置、方法/路由、待命只读与 `node_not_active`。
- `tests/staging.test.mjs`：DSH 快照全量/增量、篡改拒绝、控制台同步、跨代次/冲突门禁、旧 apply 记录不再锁同步。
- `tests/auto-sync-e2e.test.mjs`：自动同步、安静窗口、待命端 guard 只检测。
- `tests/handover-e2e.test.mjs`：同步 → 待命端映射/刷新 → 最终同步 → 提升 epoch+1 → 控制台跟随 → 反向同步。
- `tests/onboarding.test.mjs`、`tests/launcher.test.mjs`、`tests/setup-config.test.mjs`：配对前目录、对称 setup、已有关系拒绝重新配对、双节点启动。

配对相关测试约定：

- 使用 `tests/onboarding.test.mjs` 的内存发现总线（`createMemoryNetwork`）或 `127.0.0.1` 回环，不要向真实局域网发送广播，也不要把测试指向真实状态目录。
- 桌面快捷方式安装测试只写临时 `-Desktop` 目录，不要创建真实桌面或开始菜单快捷方式。
- 如修改协议、密钥派生或关系状态，运行 `tests/pairing-protocol.test.mjs`、`tests/onboarding.test.mjs`、`tests/launcher.test.mjs` 与全量 `node --test`；不得为通过测试而弱化活动节点/epoch 门禁。

`npm pack --dry-run` 用于确认测试、密钥、日志和本机状态文件不会被打进包。不要提交 `*.tgz`、`node_modules/`、日志、密钥文件或测试生成的临时目录。

提交前自查：

- [ ] 新行为有对应测试；失败路径、权限门禁和并发/重试场景已考虑。
- [ ] 代码、测试、夹具、截图和文档中没有真实路径、账号、工作区/Provider 名称、会话标题、内网地址、密钥或令牌。
- [ ] 公开推送前同时审计当前文件、测试夹具、提交说明与未推送历史；发现真实地址、账号或本机路径时先脱敏，再提交或推送。
- [ ] `node --test` 全部通过，端到端演练通过（如适用）。
- [ ] 配对改动未要求真实局域网广播或真实状态目录；桌面快捷方式测试只使用临时目录。
- [ ] 文档与帮助文案与实际行为一致，尤其是：应用不自动停/启 DSH、不能拦截启动、只做计划内切换、待命节点只读、切换后首次反向同步会重建基线。
- [ ] 变更说明清晰，必要时包含升级/迁移步骤和已知限制。

## 提交与 Pull Request

- 建议一个 PR 聚焦一个主题；标题说明结果，不写含糊的“更新”“修复”。
- 说明变更动机、关键设计、如何验证、潜在风险与回滚方式；若影响安全边界或兼容性，请明确标出。
- 不要 rebase/force-push 别人的分支；不要提交生成物或无关的格式化改动。
- 维护者可能要求把多组改动拆分为独立提交，或补充测试、文档与脱敏检查。

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
