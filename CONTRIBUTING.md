# 贡献指南

感谢你愿意改进 `dsh-warm-standby`。提交变更前，请先阅读 [README](README.md)、[架构说明](docs/ARCHITECTURE.md) 与 [安全策略](SECURITY.md)。

## 报告问题

- 功能缺陷、兼容性问题与文档错误可以通过仓库 Issues 报告；请附最小复现步骤、期望结果、实际结果、Node/DSH 版本与是否涉及 Windows PowerShell。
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
npm run test:activation-e2e
```

测试只使用临时目录与合成数据，不需要也不应该指向真实 DSH 数据目录。若你的环境需要先加载工具链环境，请自行加载后再运行 Node 命令。

## 修改准则

- 遵循现有代码风格：ESM、2 空格缩进、单引号、无分号、`node:test` + `node:assert/strict`。
- 保持**单写者**不变量：任何改变角色、所有权、目标写入或确认逻辑的变更，都必须说明失败时如何避免双写者，并补齐成功、拒绝与回滚测试。
- 写操作必须默认拒绝不安全的缺失状态、角色冲突、代次/activationId 不匹配、目标 DSH 运行、备份缺失和路径越界。不要为了方便绕过门禁。
- 新的目标端写入必须先生成并校验完整新数据，或使用临时文件+原子替换；需要覆盖/移走的旧数据先备份，失败时尽量回滚，并在运行记录中留下可诊断信息。
- 不删除目标目录中不在源端清单里的文件，除非明确设计并在文档、迁移与测试中说明。
- UI 文案使用中文；有写入风险或前置条件的按钮应提供 `title` 说明或可见提示，避免让操作者误以为按钮会自动写栅栏、翻转所有权或停止/启动 DSH。
- 保持兼容性：会话日志、`workspace.json`、`session_projcache` 或 DSH 版本相关变更需说明目标 DSH 版本，并增加夹具验证。不要静默改变已有 schema 或状态文件格式。
- 不新增运行时 npm 依赖，除非能说明必要性、离线可用性、许可证与安全影响，并同步更新 `SECURITY.md` 和 `README.md`。
- 配对相关的安全变更必须保持“长期密钥不进入广播或配对消息”的约束；新增或修改广播/请求字段前评估信息泄露，并补充篡改、重放、过期和错误状态测试，同时更新 `SECURITY.md` 与 `docs/ARCHITECTURE.md`。
- 历史终端配对必须保持显式进入、固定角色、不静默重置角色状态；全新终端才写入角色种子。任何放宽都要同步更新 `src/pairing-role-plan.js`、测试与文档。
- 修改 `scripts/install-desktop-entry.ps1` 时保留 UTF-8 BOM（否则 Windows PowerShell 5.1 会因中文报解析错误），并用 PowerShell 语法解析验证。
- 变更用户可见行为、接口、错误码、限制或部署步骤时，同时更新 `README.md`、相关 `docs/` 与 `CHANGELOG.md`。
- 若引入第三方代码或素材，保留其版权与许可证，并在合适位置记录来源；不要移除或隐藏许可证声明。项目整体采用 MIT，提交即表示你有权按 MIT 提供该贡献。

## 测试与审计

提交前至少运行：

```powershell
node --test
node src/cli.js help
npm pack --dry-run
```

如修改激活、暂存或角色协议，还应运行：

```powershell
npm run test:activation-e2e
```

配对相关测试约定：

- 使用 `tests/onboarding.test.mjs` 的内存发现总线（`createMemoryNetwork`）或 `127.0.0.1` 回环 UDP，不要向真实局域网发送广播，也不要把测试指向真实状态目录。
- 桌面快捷方式安装测试只写临时 `-Desktop` 目录，不要创建真实桌面或开始菜单快捷方式。
- 如修改协议、密钥派生或状态机，运行 `tests/pairing-protocol.test.mjs`、`tests/onboarding.test.mjs`、`tests/launcher.test.mjs` 与全量 `node --test`；不得为通过测试而弱化角色/历史终端门禁。

`npm pack --dry-run` 会生成较小的临时压缩包/列表，用于确认测试、密钥、日志和本机状态文件没有被打进包。不要提交 `*.tgz`、`node_modules/`、日志、密钥文件或测试生成的临时目录。

提交前自查：

- [ ] 新行为有对应测试；失败路径、权限门禁和并发/重试场景已考虑。
- [ ] 代码、测试、夹具、截图和文档中没有真实路径、账号、工作区/Provider 名称、会话标题、内网地址、密钥或令牌。
- [ ] 公开推送前同时审计当前文件、测试夹具、提交说明与未推送历史；发现真实地址、账号或本机路径时先脱敏，再提交或推送。
- [ ] `node --test` 全部通过，端到端演练通过（如适用）。
- [ ] 配对改动未要求真实局域网广播或真实状态目录；桌面快捷方式测试只使用临时目录。
- [ ] 文档与帮助文案与实际行为一致，尤其是目标端激活前备份需要手动创建、执行器不会自动启动目标 DSH 等限制。
- [ ] 变更说明清晰，必要时包含升级/迁移步骤和已知限制。

## 提交与 Pull Request

- 建议一个 PR 聚焦一个主题；标题说明结果，不写含糊的“更新”“修复”。
- 说明变更动机、关键设计、如何验证、潜在风险与回滚方式；若影响安全边界或兼容性，请明确标出。
- 不要 rebase/force-push 别人的分支；不要提交生成物或无关的格式化改动。
- 维护者可能要求把多组改动拆分为独立提交，或补充测试、文档与脱敏检查。

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
