# DSH 独立暖备（dsh-warm-standby）

面向 [DeepSeek Harness（DSH）](https://github.com/deepseek-ai/deepseek-harness) 的双机暖备应用：把源机的 DSH 会话、附件、工作区登记和业务工作区文件持续镜像到待命机，并在明确确认后通过单写者协议把所有权交给待命机，需要时再回切。

它不是 DSH 插件：应用以独立 Node 进程运行，不修改 DSH 客户端，也不依赖 DSH 客户端运行时。当前版本为 **0.1.0 预览版**，主要面向 Windows 与 DSH 0.4.1 系列格式；应用不会自动启动目标 DSH。

## 功能

- **只读环境与清单检查**：发现 DSH 数据目录、Profile、工作区登记、会话日志和附件；校验 Zstd 帧、会话 header 与附件内容哈希。
- **基线与增量**：在应用状态目录记录源端基线，比较会话追加/替换、附件、`workspace.json` 与 Profile 变化。
- **加密增量同步**：通过预共享密钥保护的双端链路，把 DSH 暂存快照、Profile 插件包和完整工作区文件镜像同步到目标待命端。
- **完整工作区镜像**：默认纳入普通文件（包括 `.git`、依赖、构建产物和被 `.gitignore` 忽略的文件），只跳过符号链接、目录联接与特殊文件。
- **路径映射与会话对齐**：按工作区配置目标路径和纳入/排除，改写会话中的 `cwd`/路径字段，把会话移动到目标存储分组；未挂接会话默认排除。
- **凭据安全策略**：只读盘点 Provider 与凭据引用，默认不复制 DSH 登录凭据、模型 Key 或 IM 机器人凭据。
- **受控激活**：带过期时间的激活确认、目标激活前备份、工作区文件写入（覆盖前备份与失败回滚）、DSH 数据切换、会话标题投影回填、写栅栏与两端所有权翻转。
- **只写入模式**：完成写栅栏和目标写入后暂停，保留目标待命，确认后再单独翻转所有权。
- **回切与恢复**：源端故障恢复后，把活动写者从目标端迁回源端；旧的目标写入数据不会自动恢复，但会保留备份和归档记录。
- **双端本地 Web 界面**：源端与目标端各自提供中文流程界面，所有监听默认只绑定回环地址；两端角色不一致时拒绝写入并显示冲突。

## 工作原理

```text
 源机（活动写者）                                      待命机
┌──────────────────────────┐   加密增量链路   ┌─────────────────────────────┐
│ DSH 数据（只读扫描）      │ ───────────────▶ │ 目标待命目录                │
│ 业务工作区文件            │                  │  ├─ DSH 暂存快照            │
│ 本机源端应用 + 回环界面   │                  │  ├─ Profile 暂存            │
│ 角色：active / fenced     │                  │  ├─ 工作区文件内容寻址对象  │
└──────────────────────────┘                  │  └─ 目标接收端 + 回环界面   │
                                                │ 角色：standby / active      │
                                                └─────────────────────────────┘
```

1. 两端先建立共享连接密钥，并各自拥有独立的应用状态目录。
2. 源端生成清单并同步到目标暂存；目标端校验通过后才提交暂存状态。
3. 激活前，源端执行预检与最终同步并生成限时确认；目标端需在界面另行创建活动数据备份。
4. 确认源端 DSH 已停止后，源端进入写栅栏，目标端依次应用工作区文件和 DSH 数据，最后翻转所有权。
5. 目标 DSH 由用户在目标桌面手动启动。之后源端保持隔离，不应再运行写入任务。
6. 如需回切，先停止目标 DSH，再由源端执行回切流程恢复活动写者身份。

完整模块划分见 [架构说明](docs/ARCHITECTURE.md)，每一步的安全门禁见 [运维指南](docs/OPERATIONS.md)。

## 环境要求

- **Windows 10/11**。进程探测与可选自动停源调用 `powershell.exe`，路径映射与当前测试以 Windows 为主；其他平台尚未验证。
- **Node.js 22.15 或更新版本**。项目没有 npm 运行时依赖，不需要构建步骤。
- 两端均安装 DSH，并准备各自独立的 DSH 数据目录；建议使用同一 DSH 版本。
- 源端与目标端之间能访问目标接收端的加密链路端口（默认 `43170`），并能在本机打开回环 Web 界面。
- 目标端用于激活预检的 DSH 可执行文件与数据目录路径需要显式配置或通过环境变量提供。

应用运行时调用系统自带的 `powershell.exe`（Windows PowerShell 5.1）。它不随项目分发 PowerShell，也不复制或修改 DSH 二进制。

## 快速开始

以下用 `node src/cli.js` 调用统一入口；若执行过 `npm link`，可直接使用 `dsh-warm-standby` 命令。目录和 URL 均为示例占位，请按实际环境替换。状态、暂存和备份目录应放在活动 DSH 数据目录之外。

### 1. 获取代码并生成连接密钥

```powershell
git clone <仓库地址> dsh-warm-standby
Set-Location dsh-warm-standby

# 生成 32 字节共享密钥；只输出文件路径，不打印密钥内容
node src/cli.js keygen D:\dsh-standby\link-key.txt
```

把密钥文件通过安全方式复制到目标机；不要提交到版本库、放进工作区镜像或通过聊天软件发送。

### 2. 启动目标接收端

在目标机执行，`--host 0.0.0.0` 表示对加密接收端口启用非回环监听；仅为示例，按实际网卡地址收紧监听与防火墙：

```powershell
node src/cli.js target `
  --host 0.0.0.0 --port 43170 `
  --state-dir D:\dsh-standby\target-state `
  --staging-dir D:\dsh-standby\target-staging `
  --link-key-file D:\dsh-standby\link-key.txt `
  --dsh-home D:\dsh-target-home `
  --dsh-executable "<目标端 DSH 可执行文件>"
```

目标端本机界面默认在 `http://127.0.0.1:43171/`。它只允许回环地址；无法在本机打开时，先检查目标机本机回环访问和端口占用。

### 3. 启动源端应用

在源机执行：

```powershell
node src/cli.js source `
  --dsh-home D:\dsh-source-home `
  --state-dir D:\dsh-standby\source-state `
  --peer-url http://<目标机地址>:43170 `
  --link-key-file D:\dsh-standby\link-key.txt
```

源端界面默认在 `http://127.0.0.1:43160/`。

### 4. 配置并同步

1. 在目标端界面 `http://127.0.0.1:43171/mapping` 配置每个工作区的本机目标路径与是否纳入；保存后重新执行源端预检。
2. 目标端缺少的模型 Provider 配置与 `.credentials.yaml` 引用需手工补齐；它们不会自动复制。
3. 确认目标 DSH 已停止，在目标端界面点击“创建激活前备份”。这份备份不会由源端的激活准备自动创建。
4. 回到源端界面依次生成清单、同步到目标暂存、同步 Profile、盘点并同步工作区文件、执行激活预检。
5. 按界面 01–07 阶段操作；每次再次激活前都要重新创建目标端激活备份。执行激活前请先阅读 [运维指南](docs/OPERATIONS.md) 的激活检查清单。

首次使用、空状态目录会在源端与目标端分别初始化 `active/source/代次 1` 和 `standby/source/代次 1`。如果状态目录已有历史操作产物但缺少 `role-state.json`，应用会拒绝静默重建角色，避免误把旧数据当成新的待命对。

## 界面与流程

- **源端界面**：环境、清单、基线/增量、暂存同步、工作区文件、激活预检、准备与执行器。
- **目标端界面**：待命状态、路径映射、会话改写预览、工作区文件落盘计划、激活前备份、Profile 安装与目标数据应用。
- 顶部常驻角色条显示本机角色、活动写者、代次、对端角色与双端一致性。
- 所有栏目按 01–07 阶段编号；顶部流程链和流程总览可以跳转到对应栏目。
- 操作按钮提供悬停说明；目标端“应用工作区文件”和“应用目标 DSH 数据”只执行各自的写入步骤，不会让源端进入写栅栏，也不会翻转所有权。推荐由源端的“仅写入目标数据（不翻转所有权）”统一编排。

## 激活、只写入与回切

### 完整激活

源端应用界面“激活执行器与所有权翻转”卡片或独立 CLI：

```powershell
node src/cli.js activate --confirm `
  --state-dir D:\dsh-standby\source-state `
  --peer-url http://<目标机地址>:43170 `
  --link-key-file D:\dsh-standby\link-key.txt
```

执行顺序：校验确认与源端角色 → 确认目标端待命 → 确认源端 DSH 已停止 → 源端写栅栏 → 目标端应用工作区文件 → 目标端应用 DSH 数据 → 所有权翻转（目标端 `active`，代次 +1）。执行器**不会停止**源端 DSH，也**不会启动**目标 DSH；需要执行器停源时，在独立终端显式加 `--stop-source`（默认先做写入安静检查）。

执行前必须已有目标端激活前备份（在目标端界面手动创建）；源端“执行激活准备”只做最终同步、预检并生成限时确认，不会代替创建备份。

### 仅写入、不翻转

界面按钮“仅写入目标数据（不翻转所有权）”，或：

```powershell
node src/cli.js activate --confirm --write-only `
  --state-dir D:\dsh-standby\source-state `
  --peer-url http://<目标机地址>:43170 `
  --link-key-file D:\dsh-standby\link-key.txt
```

该模式在写完目标工作区文件与 DSH 数据后停止：源端保持 `fenced/owner=source`，目标端保持 `standby`，不会调用所有权翻转接口。确认窗口仍有效时，可再点击“单步：完成所有权翻转”完成第二部分。

### 回切

当源端是 `fenced/owner=target`、目标端是 `active/owner=target` 且目标 DSH 已停止时，在源端执行：

```powershell
node src/cli.js failback --confirm `
  --state-dir D:\dsh-standby\source-state `
  --peer-url http://<目标机地址>:43170 `
  --link-key-file D:\dsh-standby\link-key.txt
```

回切只恢复角色与所有权，不启动或停止 DSH，不自动还原目标端已写入的数据。旧激活备份与 apply 记录会归档到目标状态目录的 `role-failback/`，之后若再次激活，需要重新备份并写入目标数据。

## 安全边界

- **连接加密**：链路使用 32 字节预共享密钥，按方向通过 HKDF 派生 AES-256-GCM 密钥；每条信封使用随机 nonce，并绑定用途与信封 ID。不要把密钥文件提交到 Git。
- **界面只在本机**：源端界面与目标端界面只允许回环地址，没有用户登录层。不要将回环 Web 端口反向代理或暴露到网络。
- **工作区是完整镜像**：包括 `.env*`、私钥、`.git`、依赖、缓存、构建产物与本地配置等所有普通文件；只有符号链接、目录联接和特殊文件被跳过。两端必须处于同一信任边界，并使用受保护的磁盘与账号。
- **DSH 凭据默认不复制**：DeepSeek 登录 grant、浏览器会话、模型 API Key 和 IM 机器人凭据不会随同步配置进入目标端；Profile 配置中的 Provider 需手工补齐。`_work` 顶层目录默认不纳入，需在盘点时显式勾选。
- **单写者约束**：源端写栅栏、目标待命检查、代次与 activationId 校验、目标 DSH 进程为 0、激活备份存在等门禁同时生效。角色冲突、缺失或状态不一致时拒绝写入，不能靠 UI 绕过。
- **不删除目标独有文件**：工作区文件应用只新增/覆盖清单内文件；目标目录中不在清单里的文件不会删除。
- **日志脱敏**：活动日志对密钥、令牌、密码、凭据类字段进行排除或截断，不记录文件内容或连接密钥。

更完整的威胁模型与部署建议见 [SECURITY.md](SECURITY.md)。

## 命令行与打包

项目提供零依赖的统一入口 `src/cli.js`，并映射为包可执行文件 `dsh-warm-standby`：

```powershell
node src/cli.js help
node src/cli.js version
node src/cli.js source --help
node src/cli.js target --help
node src/cli.js activate --help
node src/cli.js failback --help
node src/cli.js backfill --help
```

| 命令 | 作用 |
| --- | --- |
| `source` | 启动本机源端应用与回环界面 |
| `target` | 启动目标接收端与目标端回环界面 |
| `activate` | 执行受控激活；`--write-only` 仅写目标数据；`--stop-source` 显式停源 |
| `failback` | 把活动写者从目标端回切到源端 |
| `backfill` | 只补缺失的会话标题投影缓存，要求目标 DSH 已停止 |
| `keygen` | 生成 32 字节共享连接密钥，不打印密钥内容 |

可选地执行 `npm link` 安装命令别名；`npm pack` 可用于检查发布包内容。项目元数据保留 `"private": true`，避免被误发布到 npm；从未知来源安装时仍应审查源码。

## 测试

```powershell
node --test
npm run test:activation-e2e
```

测试只使用临时目录、合成 DSH 夹具和合成密钥，不读取真实会话，不修改真实 DSH 数据或真实工作区。覆盖环境与清单、Zstd 帧、增量、加密链路与篡改检测、暂存、Profile 安全投影、路径映射、会话对齐与标题回填、角色协议、激活执行器（含只写入模式）、回切与界面断言。`test:activation-e2e` 是隔离的端到端激活演练，但不会启动目标 DSH。

## 已知限制

- **不自动启动目标 DSH**，也不自动验证启动后的界面；这需要目标桌面用户手动完成。
- **Profile 配置不自动同步**：只同步并安装插件投影，`cordis.yml`/`cordis.patch.yml` 等需手工维护。
- **凭据同步未启用**：只盘点类别和引用，不复制真实登录凭据、模型 Key 或 IM 机器人凭据；Provider 配置需手补。
- **以 Windows 为主**：自动停源与进程检查依赖 PowerShell；其他平台尚未验证。
- **依赖 DSH 内部格式**：会话日志、`workspace.json` 与投影缓存按 DSH 0.4.1 系列实现；DSH 升级后需要复核兼容性。
- **完整镜像不等于备份治理**：目标端保留源端普通文件（可能含敏感文件），不清理目标独有文件，不自动恢复整个工作区。
- **未挂接历史会话默认排除**；目前没有逐会话额外映射入口，暂存中孤立附件对象也暂无自动垃圾回收。

完整的功能级细节见 [实现细节](docs/IMPLEMENTATION.md)。

## 文档

- [架构说明](docs/ARCHITECTURE.md)：模块职责、数据流、角色状态机与协议步骤。
- [运维指南](docs/OPERATIONS.md)：安装、配置、同步、激活、回切、故障排查。
- [安全策略](SECURITY.md)：威胁模型、凭据边界、完整镜像风险与漏洞报告。
- [实现细节](docs/IMPLEMENTATION.md)：逐项功能、接口与测试覆盖。
- [贡献指南](CONTRIBUTING.md)：开发环境、测试、提交与脱敏要求。
- [变更记录](CHANGELOG.md)：版本说明。

## 许可证

本项目采用 [MIT License](LICENSE)。运行环境中的 Node.js、PowerShell 与 DSH 各自遵循其自身许可证；本项目不分发它们的二进制。

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
