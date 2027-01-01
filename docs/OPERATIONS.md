# 运维指南

本指南面向实际部署和日常使用。开始前请先阅读 [README](../README.md) 的“安全边界”，并确认两台主机、应用状态目录和两端 DSH 数据目录都在你控制的同一信任边界内。

> 所有示例中的盘符、目录、地址、工作区名称与 DSH 可执行文件路径均为占位符。不要将真实地址、密钥、工作区名或凭证提交到仓库或公开问题中。

## 1. 部署前检查

准备两台 Windows 主机：

- **源机**：当前运行 DSH 的工作机；安装本项目与 Node.js 22.15+。
- **待命机**：接收同步的机器；同样安装 Node.js 22.15+ 和兼容版本的 DSH。理想情况下，源机与待命机的 DSH 插件与模型 Provider 配置保持一致。
- 两端处于同一局域网/网段，且 Windows 防火墙允许接收：
  - UDP `43172`：配对邀请发现（两端）；
  - TCP `43173`：目标端临时配对服务（仅向导运行期间）；
  - TCP `43170`：目标端正常接收端（配对完成后）；
  - TCP `43160` / `43171`：本机源端/目标端界面，只在本机回环地址监听。
- 在两端准备独立的应用状态目录。状态、暂存、备份目录不要放在活动 DSH 数据目录内部。
- 在待命机准备独立的 DSH 数据目录（下称“目标 DSH 数据目录”）和 DSH 可执行文件。待命期间目标 DSH 应保持停止。
- 首次配对由向导自动生成连接密钥，不再需要预先手工拷贝密钥文件。若局域网发现被网络环境阻断，仍可使用第 5 节的手动密钥方式。
- 计划磁盘空间：目标暂存会保存 DSH 数据和 Profile 插件投影；工作区文件默认完整镜像，可能远大于源端项目本身（包括依赖、缓存、构建产物与 `.git`）。

本项目不内置系统服务安装器、自动定时同步器或系统防火墙配置。需要常驻或周期执行时，由操作者用现有 Windows 服务/计划任务机制托管命令，并自行处理日志与失败告警；不要用计划任务在无人确认时执行激活或回切。配对向导需要操作者手动开始广播并人工核对验证码，不能被计划任务自动完成。

## 2. 获取、检查与安装命令

```powershell
git clone <仓库地址> dsh-warm-standby
Set-Location dsh-warm-standby
node --version
node src/cli.js version
node src/cli.js help
node --test
```

项目没有运行时 npm 依赖，无需构建。若希望使用短命令：

```powershell
npm link
dsh-warm-standby help
```

`npm link` 会创建全局命令 `dsh-warm-standby`；若本机不便于全局链接，始终可以使用 `node src/cli.js <命令>`。各命令的完整选项以 `<命令> --help` 为准：

```powershell
node src/cli.js source --help
node src/cli.js target --help
node src/cli.js setup --help
node src/cli.js activate --help
node src/cli.js failback --help
node src/cli.js backfill --help
```

在两端安装桌面入口（`node.exe` 不在系统 PATH 时加 `-NodePath "<node.exe 的完整路径>"`）：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install-desktop-entry.ps1
```

常用选项：`-StateDir "<目录>"` 指定状态目录（默认 `%LOCALAPPDATA%\dsh-warm-standby`）；`-IncludeRepairShortcut` 额外创建“DSH 独立暖备（重新配对）”快捷方式；`-StartMenu` 同时创建开始菜单入口；`-Force` 覆盖同名快捷方式。脚本只创建指向本机 `node.exe` 与 `src/launcher.js` 的 `.lnk` 文件，不会启动应用或修改状态。

## 3. 首次配对（单桌面入口）

首次部署推荐全部通过桌面入口完成；不需要手工复制密钥或拼接启动参数。

### 3.1 全新终端配对

1. 在两端分别双击 **DSH 独立暖备**（或执行 `node src/cli.js setup --state-dir "<状态目录>"`）。状态目录没有 `setup.json`、也没有 `role-state.json` 时，入口会打开一个临时配对服务，并在控制台打印仅回环可访问的向导地址（默认自动打开浏览器）。
2. 选择本机角色：正在使用 DSH 的电脑选 **源端**，用来接管的待命机选 **目标端**。填写显示名称、本机 DSH 数据目录和本机 DSH 可执行文件（建议两端都填写完整路径；源端在 DSH 停止时依靠它读取版本，目标端用于激活预检）。自动检测不到时手工填写完整路径。
3. 两端都点击 **开始广播配对邀请**。广播最长 300 秒后自动停止；源端发出配对请求、目标端接受请求后，该端也会主动停止广播。拒绝、取消或超时后需要重新开始广播。期间不要刷新页面或关闭窗口。
4. 源端在候选列表中点击正确目标端的 **选择并请求配对**。候选会显示显示名称、角色、IP、邀请编号，以及“全新终端/历史终端”标记；历史终端还会显示角色状态和代次。
5. 目标端在“收到的配对请求”中核对来源地址与显示名称、终端类型和角色状态，然后与源端屏幕核对一次性验证码（格式 `XXXX-XXXX`）。完全一致后点击 **接受并继续**。
6. 源端看到目标端已接受后，再次核对验证码，点击 **验证码一致，确认配对**。
7. 两端自动写入 `setup.json` 与 `pairing-link-key.txt`（全新终端还会写入初始 `role-state.json`），随后启动对应角色并打开正常界面：源端 `http://127.0.0.1:43160/`、目标端 `http://127.0.0.1:43171/`。目标端临时配对服务最多保留 60 秒用于接收丢失的最终确认，之后自动停止；正常应用继续运行。

配对完成后，再双击桌面入口会直接启动已配对角色并打开对应界面；如果该界面端口上已有实例在运行，则只打开现有界面。

只接受你认识的终端；验证码必须两端肉眼核对一致。广播期间，同一局域网内的其他主机可以看到配对邀请（但不含连接密钥），因此不要在不信任的网络中开始广播。向导生成的验证码和邀请不写入活动日志。

### 3.2 防火墙

按实际对端地址收紧（需管理员权限）。目标端的临时配对端口只在向导期间需要开放：

```powershell
New-NetFirewallRule -DisplayName "dsh-warm-standby pairing discovery" -Direction Inbound `
  -Protocol UDP -LocalPort 43172 -RemoteAddress <对端地址> -Action Allow
New-NetFirewallRule -DisplayName "dsh-warm-standby pairing endpoint" -Direction Inbound `
  -Protocol TCP -LocalPort 43173 -RemoteAddress <对端地址> -Action Allow
New-NetFirewallRule -DisplayName "dsh-warm-standby link" -Direction Inbound `
  -Protocol TCP -LocalPort 43170 -RemoteAddress <对端地址> -Action Allow
```

Wi-Fi 的 AP 隔离、访客网络或 VLAN 也可能阻断广播，此时改用第 5 节的手动密钥方式。

### 3.3 历史终端与全新终端

“历史终端”是指本机状态目录中已有 `role-state.json` 的终端（可能还保留旧的 `setup.json` 或手动启动配置）。普通入口不会自动覆盖它：没有 `setup.json` 但有 `role-state.json` 且未加 `--pair-existing` 时，入口会拒绝并给出提示。历史终端必须显式进入重新配对：

```powershell
# 先关闭本机正在运行的暖备应用窗口，再执行
node src/cli.js setup --pair-existing --state-dir "<历史终端状态目录>"
```

也可在安装时加 `-IncludeRepairShortcut`，使用“DSH 独立暖备（重新配对）”快捷方式（内部即带 `--pair-existing`）。进入历史终端配对时，向导会显示固定的本机角色、历史角色状态/代次和“重新配对会替换旧对端与连接密钥”的警告。本机旧应用仍在运行（旧界面健康检查有响应）时，入口会拒绝进入，要求先关闭旧应用窗口。

支持的组合与阻断规则见 [README 的“历史终端与全新终端”](../README.md#历史终端与全新终端)。要点：

- 历史源端必须是 `active/owner=source`，才能与全新目标端配对；全新目标端按历史源端的代次写入初始待命基线。
- 历史目标端必须是 `standby/owner=source`，才能与全新源端配对；全新源端按历史目标端的代次写入初始活动基线。
- 两端都是历史终端时，现有角色状态必须已经构成合法的单写者角色对；否则阻断。
- 历史终端的 `role-state.json` 在重新配对中保持不变；只有全新终端会写入角色基线种子。不合规的状态不会被自动重置或修复。

### 3.4 从旧的手动配置迁移

如果两端原本使用旧的命令行/脚本手动配对：

1. 先关闭两侧旧的暖备应用窗口，并确认目标 DSH 保持停止。
2. 分别在源端和目标端用 `--pair-existing --state-dir "<各自旧状态目录>"` 进入历史终端配对。
3. 按 3.1 的步骤互相发现、核对验证码并确认。
4. 成功后改用新的桌面入口启动。旧的手动启动命令不会自动更新，不要再使用旧参数启动（否则可能仍使用旧密钥或旧端口）。
5. 两端的 DSH 可执行文件和数据目录与默认值不同时，在历史终端向导中填写正确路径。

历史终端重新配对会替换旧对端关系和连接密钥；执行前请确认旧对端已停止写入或不再使用。配对向导不会停止源端 DSH、启动目标 DSH 或改变所有权。

## 4. 正常启动与再次配对

- 双击桌面入口，或在终端执行 `node src/cli.js setup --state-dir "<状态目录>"`。
- 已有 `setup.json` 时直接启动对应角色；界面端口已有实例时只打开现有界面。
- 需要更换对端、重新生成连接密钥时，使用上面的 `--pair-existing` 流程；不要手工编辑 `setup.json` 或复制角色状态文件。
- `--no-open` 只打印地址、不自动打开浏览器，供诊断或自动化使用；自动化可设置 `DSH_STANDBY_NO_PAUSE=1` 避免退出时暂停等待。

## 5. 手动密钥方式（高级/兜底）

局域网发现不可用或需要脚本自动化时，仍可使用原来的手动方式。它不受配对向导影响，但需要操作者自行管理密钥和启动参数。

### 5.1 连接密钥

在源机生成一次，并在首次部署时安全复制到待命机：

```powershell
New-Item -ItemType Directory -Force -Path D:\dsh-standby | Out-Null
node src/cli.js keygen D:\dsh-standby\link-key.txt
```

- 文件内容为随机 32 字节；`keygen` 只打印文件路径，不打印内容。
- 通过受控介质或加密通道复制；两端使用同一个密钥文件。
- 用 NTFS 权限限制为运行应用/目标接收端的账号可读，不要放入 OneDrive 等网盘同步目录、Git 仓库或工作区镜像。可用 `icacls` 按本机账号收紧权限。
- 丢失或疑似泄露时：停止两端应用，重新生成密钥并按同样方式部署到两端，再重启。不要在运行期间替换密钥文件。
- 界面的 `--link-key-file` 选项与 `DSH_STANDBY_LINK_KEY_FILE` 环境变量必须让两端指向同一份密钥内容。
- 通过新配对向导生成的密钥位于各自状态目录的 `pairing-link-key.txt`（不是 `link-key.txt`）。`activate`/`failback` CLI 不会自动读取 `setup.json`，仍需显式传入 `--peer-url` 与 `--link-key-file`。

### 5.2 启动目标接收端

在待命机执行（路径按实际替换）：

```powershell
node src/cli.js target `
  --host 0.0.0.0 --port 43170 `
  --state-dir D:\dsh-standby\target-state `
  --staging-dir D:\dsh-standby\target-staging `
  --link-key-file D:\dsh-standby\link-key.txt `
  --dsh-home D:\dsh-target-home `
  --dsh-executable "C:\Program Files\DSH\DeepSeek Harness.exe"
```

说明：

- `--host` 是加密链路的监听地址。默认 `127.0.0.1` 只能同机访问；跨机时必须指定实际网卡地址或 `0.0.0.0`。没有 TLS 证书/口令登录替代方案，链路安全依赖预共享密钥；务必仅在受信网络开放 43170。
- `--dsh-home` 是待命机的 DSH 数据目录，`--dsh-executable` 是待命机 DSH 可执行文件。两者用于预检、版本/Profile/路径核对，不会启动 DSH。未配置时预检会阻断。
- 目标端 UI 默认 `127.0.0.1:43171`，只允许回环地址，可用 `--ui-port` 调整、`--ui-host` 指定回环地址、`--no-ui` 关闭。
- 目标角色初始为 `standby/owner=source/代次 1`（在无历史状态的首次启动时初始化；已有历史产物但缺少角色文件时拒绝重建）。
- 目标接收端只应在受控网络运行；暴露到公网或给不可信主机访问密钥都会削弱安全边界。
- 目标端状态目录和暂存目录应位于活动 DSH 数据目录之外；用界面“热备目录配置”或 `paths.json` 修改目录后需重启目标进程才生效。

可选的入站防火墙示意（按实际源机地址收紧，需管理员权限）：

```powershell
New-NetFirewallRule -DisplayName "dsh-warm-standby link" -Direction Inbound `
  -Protocol TCP -LocalPort 43170 -RemoteAddress <源机地址> -Action Allow
```

### 5.3 启动源端应用

在源机执行：

```powershell
node src/cli.js source `
  --dsh-home D:\dsh-source-home `
  --state-dir D:\dsh-standby\source-state `
  --peer-url http://<待命机地址>:43170 `
  --link-key-file D:\dsh-standby\link-key.txt `
  --port 43160
```

- 源端 UI 只监听 `127.0.0.1`/`localhost`/`::1`（默认 43160）。
- `--profile`、`--profile-dir` 可指定 DSH Profile；未指定时按应用默认与环境变量解析。
- 未显式传入的目录、地址与密钥会读取 `DSH_STANDBY_*` 环境变量或应用默认值；激活 CLI 使用 `--state-dir`、`--peer-url`、`--link-key-file`。
- 源端启动时会读取本机 `role-state.json` 并实时 ping 目标端核对。对端不可达时保留本机持久化角色但显示无法核对；角色不一致时允许查看状态，写入继续被拒绝。
- 如果 DSH 安装在非默认目录且已停止，自动探测不到可执行文件；请加 `--dsh-executable "<DSH 可执行文件>"`，或设置 `DSH_NODE_EXECUTABLE` 指向它（也可用 `DSH_VERSION` 直接提供版本）。否则会出现 `dsh_version_unresolved` 警告，使源端清单不就绪并阻止暂存同步。通过配对向导启动时会自动传入 `setup.json` 中保存的路径。
- 若状态目录存在历史操作产物却缺少 `role-state.json`，应用会拒绝启动/写入，见“故障排查”。

首次端到端检查：源端顶部角色条应同时显示本机 `源端 · 活动写者`、对端 `目标端 · 待命` 与一致的代次；目标端界面显示 `standby`。

## 6. 目标端配置

### 6.1 路径映射

打开 `http://127.0.0.1:43171/mapping`（在待命机本机浏览器）：

- 每个源端工作区按工作区 ID 单独配置“本机目标路径”和“纳入热备映射”。同名工作区不会自动合并。
- 目标路径必须是绝对路径。目标端已存在同源路径时可留空按同路径处理；否则输入框会预填源端路径供修改。
- 纳入前先创建目标工作区目录（空目录即可），否则预检/目标工作区文件写入计划会因目标根目录缺失而阻断。勾选排除的工作区不参与写入，不会被当作缺少目标路径。
- 排除某个工作区后，其登记、会话与工作区文件不进入目标端；默认工作区和全部工作区不能被排除。若被排除会话与纳入会话有父子关系，预检会阻断。
- 保存后必须重新运行源端激活预检；未保存的编辑不参与预检/写入。

### 6.2 Provider 与凭据

源端与目标端的 DSH 模型 Provider 配置需要分别维护：

- Profile 插件投影同步不包含 `cordis.yml`/`cordis.patch.yml` 等配置。若源端 `providers` 中有目标端缺少的模型 Provider，需在目标端 Profile 配置中手工补齐同样的 Provider 定义和 `apiKeyEnv` 引用。
- 目标端 `.credentials.yaml` 中的对应引用与真实 Key 也需在本机按安全流程配置。应用不会复制 DeepSeek 登录 grant、模型 API Key、浏览器会话或 IM 机器人凭据；凭据同步当前不可用。
- Provider 名称、`apiKeyEnv` 和 base URL 是配置信息；Key 值不要写入文档、工单、聊天或提交。
- 补齐后重新运行源端预检，直到不再出现 `target_model_provider_unavailable` 或目标凭据相关阻断。

### 6.3 热备目录

两端界面都提供“热备目录配置”卡片，或直接维护 `<状态目录>/paths.json`：

- 源端：`logsDir`。
- 目标端：`stagingDir`、`stagingBatchesDir`、`logsDir`、`profileStagingDir`、`workspaceFilesStagingDir`、`activationPreviewDir`、`activationBackupsDir`。
- 路径必须为绝对路径，不能是盘符根，不能相同或互相包含。命令行/环境指定 `stagingDir` 优先于配置文件。
- 修改后需重启对应应用生效；已有数据不会自动迁移。建议在开始同步前完成规划。

## 7. 日常暖备同步

应用提供可选的源端自动同步，**默认关闭**；必须由源端与目标端在各自界面都开启，且源端为活动写者时才会运行；任一端关闭时源端不会自动推送。约每 3 秒只读检查 DSH `sessions/attachments/storages` 与已纳入工作区文件的元数据，并增量读取 DSH 会话日志中的 `turn/start`、`turn/end`、`job/registered`、`job/settled` 事件：即使思考或长命令执行期间暂不写盘，只要回合尚未 `turn/end` 或后台作业尚未 `job/settled`，就不会开始或继续安静计时。回合结束、后台任务清理且数据连续安静达到安静窗口（默认 10 秒）、没有其他同步或激活操作时，才自动生成清单、与本地基线比较，并把会话/附件/workspace.json 与工作区文件增量推送到目标暂存。自动同步不写目标活动数据、不自动启动 DSH、不同步 Profile 插件、不执行停源或所有权翻转。目标端关闭自动同步时，接收端会拒绝源端的自动推送批次；手动同步与激活流程仍可用。源端的“立即同步一次”可忽略安静窗口手动执行一轮同步。超过 24 小时仍未结算的 turn/job 事件按陈旧遗留处理并忽略；DSH 之外的独立进程或手工脚本仍只能靠文件变化与安静窗口判断。

目标端接收进程约每 3 秒探测本机 DSH 进程。检测到目标 DSH 启动时，会连续两次确认源端心跳新鲜、已排空（DSH 数据达到安静窗口）、最近自动同步完成、目标暂存与工作区文件暂存均与源端同步结果一致、目标端是 `active/owner=target` 且源端已进入写栅栏；任一不通过都会列为阻断并在目标端页面顶部显示红色告警、写入活动日志（`target.startup_guard`、`target.dsh_started` 等）。该闸门只检测告警，不能阻止用户从桌面外部启动 DSH，也不会结束 DSH 进程；启动前必须确认源端 DSH 已完全停止并完成正式写栅栏与所有权翻转。判断依据是数据是否安静，无法正面识别完全不写盘的等待中 Agent/后台任务。

目标 DSH 应在整个待命期间保持停止，且目标工作区和 DSH 数据目录不应被其他写入者使用。

界面顶部的“操作进度”面板实时显示检测、清单/增量、工作区盘点、暂存/Profile/工作区文件推送与激活执行的进度；源端发起的推送在目标端显示接收进度，目标端写入时在目标端显示写入进度，两端各自显示本机执行情况。每个栏目的主说明以要点展示，按钮下方的“按钮说明”给出用途与副作用；操作结果（新增/覆盖数量、有效期、检测时间、变化摘要、写入数量等）会高亮显示。进度仅用于界面提示，接口结果、活动日志与状态文件才是最终依据；页面每 800ms 轮询进度，不需要手动刷新。

在源端界面按 01–07 阶段操作，最小流程：

1. **生成清单**：只读扫描会话、附件和 `workspace.json`；首轮会校验附件内容哈希，可能较慢。
2. **基线与增量**（可选）：记录已验证清单为基线，之后查看会话/附件/工作区/Profile 变化。基线只是本机参考，不替代暂存。
3. **同步到目标暂存**：把 DSH 暂存差异经链路发送并提交到待命机。
4. **同步 Profile 插件**：发送 Profile 插件投影到目标暂存，不安装到活动 Profile。
5. **盘点工作区文件**：只读扫描各工作区，确认纳入工作区与是否勾选顶层 `_work`；点击同步把选中的完整镜像发送到目标暂存。
6. **执行激活预检**：刷新只读清单并检查角色、目标 DSH 进程、Profile、路径映射、`workspace.json`、凭据差异、交互会话、磁盘与工作区文件暂存指纹。处理所有阻断项后再继续。

说明：

- 工作区文件默认完整镜像，包括 `.git`、依赖、构建产物以及 `.env*`、私钥等文件。确认两端处于同一信任边界，并保护目标暂存/备份目录。
- 推送暂存不会写目标活动工作区或活动 DSH；目标端的“写入目标工作区文件”和“写入目标 DSH 数据”按钮属于激活写入步骤，不要在日常同步时使用。目标端写入按钮只在源端已进入同代次写栅栏、目标端待命且目标 DSH 停止时可用；写入 DSH 数据前还必须已有工作区写入记录，按钮不会自动写栅栏或翻转所有权。
- 同步会读取并哈希选中文件；源端持续写入时可能得到某个时点的快照。激活前必须在停止写入后执行最终同步与确认。
- 源端删除的会话/显示名别名会从目标暂存移除；工作区目标目录中不在源端清单里的文件不会被自动删除；目标暂存孤立附件对象不会自动回收。
- 状态目录中的 `logs/activity.jsonl` 可用于追查操作；界面可查看最近日志（最多按接口上限返回）。日志不记录密钥或文件正文。

## 8. 激活检查清单

激活会使待命机成为唯一活动写者。不要跳过以下检查。

### 激活前

- [ ] 源端 DSH 已完全退出，所有 Agent、后台任务、定时任务、IM/CUA 写入都已停止；仅保留独立运行的应用或使用激活 CLI。
- [ ] 待命机目标 DSH 进程数为 0，没有其他进程在写目标 DSH 数据或目标工作区。
- [ ] 目标路径映射已保存并复核；目标工作区目录存在；排除项符合预期。
- [ ] 目标端模型 Provider 与凭据引用已补齐；预检无阻断项。
- [ ] 工作区文件按预期勾选并已同步；`_work` 若需要请显式勾选，否则保持排除。
- [ ] 已在目标端界面手动点击“创建激活前备份”；备份记录有效且目标 DSH 保持停止。源端“执行激活准备”不会自动创建这份备份。
- [ ] 目标端磁盘空间足够容纳备份与写入。
- [ ] 已理解自动化不会启动目标 DSH；目标桌面可以手动启动并验证。
- [ ] 已考虑正在运行的源端激活执行器：界面执行器不会自动停源；只有独立 CLI 的 `--stop-source` 会停源，且必须在独立终端内运行。

### 目标端激活前备份

在待命机本机打开目标端界面，在目标 DSH 完全停止时点击“创建激活前备份”。它会：

1. 把目标活动 `sessions/`、`attachments/`、`storages/workspace.json` 与活动 Profile 复制到 `<目标状态目录>/activation-backups/dsh-<时间戳>/`；
2. 排除 `.credentials*`、`.env*`、`Cookies` 等名称以及不相关的聊天/cache 目录；
3. 写入 `activation-backup.json` 记录备份时间、名称、Profile 与文件/字节统计。

备份不由“执行激活准备”自动创建，必须在目标端界面单独执行。工作区文件的覆盖前备份也独立于这份激活前备份，在目标端“写入目标工作区文件”时生成。备份不包含 `.credentials*`、`.env*`、`Cookies` 等内容，只覆盖激活会替换的目标活动数据，不等于整机备份。目标端状态目录中的备份与归档必须受到与活动数据同等的访问保护。

### 备份占用与清理

目标端界面提供“备份占用与清理（目标端）”卡片：

- 只读盘点 `activation-backups` 下的 DSH 激活前备份（`dsh-*`）、Profile 备份（`profile-*`）、工作区被覆盖文件备份（`workspace-files/*`）以及 `activation-apply/*` 旧数据；列出每一项的名称、时间、大小、文件数和引用状态。`staging`、`workspace-files-staging` 当前镜像、`activation-preview` 缓存与 `role-failback` 归档记录本身不在清理范围。
- 引用来源取自当前记录（`activation-backup.json`、`activation-apply-run.json`、`workspace-files-apply-run.json`、`profile-installation.json`）和 `role-failback/*/` 历史归档记录。**被当前记录引用的备份始终受保护，不可勾选、删除请求也会被拒绝。**
- 未被引用或仅被历史归档引用的旧备份可以勾选；点击“清理选中备份”后会先弹出确认，列出条目、大小及归档引用警告，再提交明确确认。仅被历史归档引用的备份需要额外确认，清理后旧归档记录将失去对应备份。**不会自动删除任何备份。**
- 对应接口：`GET /api/target/backups`（只读盘点）与 `POST /api/target/backups/cleanup`（JSON `{"confirm":true,"targets":[{"kind":"activation-backup","name":"…"}],"acknowledgeArchived":true}`；当前引用项返回 409 `backup_cleanup_current_reference`）。清理操作写入目标端活动日志 `backup.cleanup` / `backup.cleanup_failed`。
- 建议对仍有回退需求的备份保留现场；清理前确认没有手工回滚或审计需要。当前活动数据与当前激活状态依赖的备份不得删除。

### 生成确认

在源端界面点击“执行激活准备（最终同步）”。它会：

1. 最终暂存同步、Profile 插件同步、工作区文件增量同步；
2. 重新生成工作区文件清单指纹（不含时间戳）并请求目标只读预检；
3. 若无阻断项，写出 `activation-confirmation.json`（默认 15 分钟有效，最多 60 分钟）。

确认不写目标活动数据、不翻转角色，也不创建目标端激活前备份。确认过期、源端数据变化或目标配置变化后，需要重新准备；如果目标暂存/Profile/工作区文件指纹或角色发生变化，旧确认会失效或被目标写入门禁拒绝。

### 执行方式

**A. 界面完整激活**：源端 06 阶段点击执行器按钮，确认后运行完整流程。它不会自动停止源端 DSH；如果源端 DSH 仍在运行会拒绝。

**B. 独立 CLI 完整激活**：

```powershell
node src/cli.js activate --confirm `
  --state-dir D:\dsh-standby\source-state `
  --peer-url http://<待命机地址>:43170 `
  --link-key-file D:\dsh-standby\link-key.txt
```

使用配对向导生成的配置时，密钥文件是状态目录下的 `pairing-link-key.txt`；`activate`/`failback` CLI 不会自动读取 `setup.json`，仍需显式传入 `--peer-url` 与 `--link-key-file`（对端地址见 `setup.json` 的 `peer` 字段）。

若要从独立终端停源（必须确认终端不位于 DSH 进程树内）：

```powershell
node src/cli.js activate --confirm --stop-source `
  --state-dir D:\dsh-standby\source-state `
  --peer-url http://<待命机地址>:43170 `
  --link-key-file D:\dsh-standby\link-key.txt
```

`--stop-source` 会先检查源端 DSH 写入安静（默认观察 5 秒），再调用 PowerShell 关闭/终止本机所有 DSH 进程并等待进程数为 0，然后写栅栏。它可能中断未保存工作，必须在操作者可控的维护窗口使用；`--drain-ms 0` 会显式跳过安静窗口，**不推荐**。写入安静检查只观察 DSH 元数据，不扫描工作区，不能证明没有写入任务。

**C. 只写入、不翻转**：

```powershell
node src/cli.js activate --confirm --write-only `
  --state-dir D:\dsh-standby\source-state `
  --peer-url http://<待命机地址>:43170 `
  --link-key-file D:\dsh-standby\link-key.txt
```

或在源端界面点击“仅写入目标数据（不翻转所有权）”。完成后：

- 源端：`fenced/owner=source`，目标端：`standby/owner=source`；
- 目标工作区文件和目标 DSH 数据已写入，所有权未翻转；
- 目标 DSH 必须保持停止，直到完成后续声明。

确认仍有效时，在源端界面点击“单步：完成所有权翻转”。如果确认已过期或目标状态改变，先查清状态，不要通过手工编辑角色文件绕过门禁。

**D. 分步操作**：先“单步：进入写栅栏”（只改源端角色），再由独立流程写入目标，最后“单步：完成所有权翻转”。也可以使用目标端界面的写入按钮，但它们只在源端已进入同代次写栅栏后可用，不会自动写栅栏或翻转所有权；写入 DSH 数据前还必须已有工作区写入记录。写入完成后仍需显式完成所有权翻转，未翻转前不要启动目标 DSH。

“单步：进入写栅栏”只在有有效激活确认时可用；进入后按钮立即变为“已在写栅栏”并禁用。若在目标端尚**没有任何激活写入**前改变决定，可点击“取消写栅栏（恢复活动源端）”。该取消会通过加密链路实时确认：目标端仍为同代次 `standby/owner=source`、双端角色校验通过、目标 DSH 进程数为 0、且没有 `workspace-files-apply-run.json` / `activation-apply-run.json`。通过后源端恢复 `active/owner=source`（代次不变、activationId 清空），当前激活确认被清除（之后需重新执行激活前准备），目标端数据与所有权不变。若目标端已有工作区或 DSH 写入记录，取消会被拒绝；此时应继续完成所有权翻转，或按失败处理/正式回切流程恢复。

### 激活后验证

1. 成功后两端角色应为：源端 `fenced/owner=target`、目标端 `active/owner=target`，代次一致增加 1。
2. 在待命机交互式桌面手动启动目标 DSH；应用不会代为启动。
3. 验证目标 DSH 可用、关键会话存在且有正确标题、工作区路径映射有效、文件存在。会话标题投影回填为 best-effort；必要时用 `backfill` 命令补缺失缓存。
4. **已知未解决的显示问题**：热备重建/切换会话后，多产物交付区域可能显示不完整或缺失；该问题仍未由本应用解决，应用不修改 DSH 客户端会话视图。不要仅凭交付区域显示判断迁移完整性，应核对会话/附件/工作区实际数据及同步/预检记录，并等待 DSH 客户端侧修复后单独验证。
5. 验证完成前不要重启源端 DSH 或恢复任何源端写入任务。源端应持续隔离。
6. 目标 DSH 成功运行后再安排后续备份与监控。目标写入是单向的：源端不会自动获得目标端新产生的工作区或会话数据。

### 失败处理

- 执行器在 `activation-run.json` 记录每一步状态、时间、错误码与 `mode`/`ownershipFlipped`。先读取该文件和两端 `role-state.json`，再决定下一步。
- 源端写栅栏或目标数据写入失败时，不会自动把源端恢复为 `active`。目标是保证不出现双写者；不要通过启动源端 DSH 来“恢复服务”。
- 校验失败、目标 DSH 运行、备份缺失、会话阻断等应在修复原因后重试。已有源端 `fenced/owner=source` 且确认仍有效时，可按运行记录从未完成步骤继续；确认过期则需按当前状态重新准备或走正式回切/恢复流程。
- 若目标声明失败，源端应保持 `fenced/owner=source`、目标保持 `standby`；检查目标备份和 apply 记录后，可在确认有效时重试“完成所有权翻转”。
- 若“仅写入”在目标工作区文件写入计划阶段被阻断（`workspace_files_apply_plan_blocked`，未写入任何目标文件）而激活确认已过期，源端会停在 `fenced/owner=source`。修复阻断原因后，可在源端 06 阶段点击“解除源端写栅栏（未写入目标文件）”（或 `POST /api/activation/release-fence`，JSON `{"confirm":true}`）。该恢复只在最近一次激活于该阶段失败、运行记录的 activationId 与本机写栅栏匹配、目标端实时确认为同一代次 `standby/owner=source` 且双端角色校验通过时允许；它恢复源端 `active/owner=source`（代次不变、activationId 清空），不修改目标端数据或所有权。之后重新执行激活前准备；其他步骤失败仍按运行记录处理或走正式回切流程。
- 通用的取消写栅栏入口是源端 06 阶段的“取消写栅栏（恢复活动源端）”（或 `POST /api/activation/cancel-fence`，JSON `{"confirm":true}`）。它适用于手动单步写栅栏后改变决定，或任何尚未在目标端产生工作区/DSH 写入记录的写栅栏状态；要求目标端同代次待命、目标 DSH 已停止、无任何激活写入记录且角色校验通过。成功后源端恢复活动写者、代次不变、activationId 清空，并**清除当前激活确认**，因此之后必须重新执行激活前准备；目标端角色、数据与所有权不被修改。若目标端 DSH 正在运行或已有写入记录，取消会被拒绝，源端保持写栅栏。
- 不要手工编辑 `role-state.json`、`activation-run.json` 或备份文件来绕过检查；这可能导致双写者或不可恢复的目标数据覆盖。需要恢复角色时，使用正式回切流程或离线调查。

## 9. 回切

目标端运行一段时间后，如需把活动写者迁回源端：

1. 在待命机完全退出目标 DSH，停止目标机上的所有 Agent、任务与写入。回切要求目标 DSH 进程数为 0。
2. 确认源端 DSH 仍停止，源端角色为 `fenced/owner=target`，目标端为 `active/owner=target` 且两端代次、activationId 一致。
3. 在源端执行：

```powershell
node src/cli.js failback --confirm `
  --state-dir D:\dsh-standby\source-state `
  --peer-url http://<待命机地址>:43170 `
  --link-key-file D:\dsh-standby\link-key.txt
```

4. 成功后源端为 `active/owner=source`、目标端为 `standby/owner=source`，代次再 +1。随后在源端桌面手动启动源端 DSH 并验证数据。
5. 目标端旧的激活备份与工作区/DSH apply 记录会移入 `<目标状态目录>/role-failback/<时间戳>/`。若之后再次激活，需要重新创建激活前备份并重新执行目标写入。
6. 回切**不会**把目标端在活动期间产生的数据自动同步回源端，也**不会**停止或启动任何 DSH。需要保留目标端新数据时，应先按变更处理流程评估并手工导出；不要假设回切等于反向同步。

回切过程中目标端降级失败时，源端会恢复原 `fenced/owner=target`；修复目标端问题后再重试。

## 10. 会话标题投影回填

正常写入目标 DSH 数据后会自动尝试回填缺少的标题投影缓存。需要单独维护时，在待命机执行：

```powershell
node src/cli.js backfill --confirm --dsh-home D:\dsh-target-home
```

- 要求目标 DSH 进程数为 0；只扫描会话并写入缺失的 `<dsh-home>/storages/session_projcache/sessions/<会话ID>.json`。
- 已有缓存不覆盖；不会修改会话日志、工作区或角色状态。
- 分叉会话必须能从日志 `session/end-seed { inherited: true }` 标记确定继承边界，否则跳过；空会话可能继续显示“未命名”。
- 如果目标 DSH 运行中，先退出再执行；不要通过关闭进程的方式强行回填。

## 11. 状态、备份与升级

- `role-state.json`、`setup.json`、`activation-confirmation.json`、`activation-run.json`、目标备份/apply 记录都是安全状态，不应跨主机随意复制。
- 保护状态目录、`pairing-link-key.txt`、`link-key.txt`、暂存、备份与日志的文件系统权限；完整镜像可能包含工作区中的敏感文件，即使 DSH 凭据本身没有同步。
- 升级本项目代码前，先停止源端/目标端应用进程（无需为升级而停止正在运行的源端 DSH，但不要在写栅栏/激活期间升级）。重启应用后核对角色与预检。
- 升级后继续使用桌面入口时，正常应用的启动配置来自 `setup.json`；如对端地址或路径变化，请用 `--pair-existing` 重新配对，不要手工编辑 `setup.json`。
- 升级 DSH 前，先在隔离环境或非活动目标端确认会话日志、`workspace.json` 与投影缓存格式仍兼容；DSH 内部格式变化可能影响对齐与标题回填。
- 修改 `paths.json` 后重启对应进程；旧目录数据不会自动迁移。需要扩容/换盘时，先规划并手工迁移，再更新配置并验证读取。
- 项目版本与许可证变更见 [变更记录](../CHANGELOG.md)；许可证见 [LICENSE](../LICENSE)。

## 12. 故障排查

| 现象/错误码 | 常见原因 | 处理 |
| --- | --- | --- |
| 配对向导列出不到对端 | 仅一端开始广播；广播已超时（最长 300 秒）；不在同一网段；防火墙拦截 UDP 43172；Wi-Fi AP 隔离/访客网络/VPN | 两端都点击开始广播；核对两侧候选列表有刷新；检查防火墙与网段；必要时改用手动密钥方式。 |
| 选择目标端后请求超时或失败 | 目标端不在广播；防火墙拦截 TCP 43173；目标端 IP 变化；目标端早已停止监听 | 目标端重新开始广播并确认向导仍打开；放行 43173；同一局域网内重新选择。 |
| 配对提示不能配对/不兼容 | 两端同角色；历史源端不是活动写者；历史目标端不是待命；两端历史角色状态不构成合法角色对 | 核对两端角色与角色状态；先通过正式流程恢复合规状态；不要手工编辑 `role-state.json` 绕过检查。 |
| 验证码不一致 | 请求被篡改或中间人拦截；选错了终端；会话已过期 | 不要点击确认；取消/拒绝本次配对并重新开始广播；只在可信局域网内配对。 |
| 源端显示“DSH 版本 — 版本未解析”、清单不就绪或拒绝暂存同步（`source_manifest_not_ready`） | DSH 安装在非默认目录且已停止，新入口启动的源端不知道 DSH 可执行文件路径，导致 `dsh_version_unresolved` 环境警告；DSH 仍在写入也会让清单不就绪 | 在配对向导中填写“本机 DSH 可执行文件”（必要时关闭应用后用 `--pair-existing` 重新配对），或手动启动时传 `--dsh-executable` / 设置 `DSH_NODE_EXECUTABLE`；确认 DSH 已停止且没有其他写入任务，刷新页面后重试。可在 `/api/manifest` 查看具体 `issues`。 |
| 入口提示已有角色状态但没有配对配置 | 状态目录保留旧手动 `role-state.json`，没有 `setup.json` | 保留原启动方式；如需改用新入口，先关闭旧应用，再用 `--pair-existing --state-dir <旧状态目录>` 重新配对；或指定全新 `--state-dir`。 |
| `--pair-existing` 被拒绝 | 该状态目录没有 `role-state.json` 也没有 `setup.json`；本机旧应用仍在运行 | 确认状态目录路径正确；关闭本机旧应用窗口后重试。 |
| 配对完成后应用未启动或立即退出 | 配置写入失败、端口被占用、Node 路径或权限问题 | 查看控制台输出与 `setup.json`/`pairing-link-key.txt` 是否生成；检查端口 43160/43171/43170 是否被占用；修复后重新双击入口。 |
| 链路 `link_auth_failed`、无法连接目标 | 密钥不一致、目标未启动、`--host` 仍为回环、防火墙拦截 | 核对两端密钥文件与路径；确认目标监听地址/端口和源机能访问的地址；开放受限入站；重启两端。 |
| `role_state_missing_with_existing_state` 或启动被拒绝 | `role-state.json` 丢失，但状态目录有暂存/备份/日志等历史产物 | 不要删除状态目录后重来。恢复该端角色状态备份，或离线调查生成原因；不要手工伪造角色。 |
| 启动角色核对失败/双端角色不一致 | 两端处在不同代次/状态、一侧状态文件被替换或旧状态未清理 | 核对两侧当前角色，先停止所有写入和 DSH；保持单写者，按正式流程恢复到一致角色。 |
| `target_dsh_running` | 待命机 DSH 或相关任务仍在运行 | 退出目标 DSH 与所有写入任务，确认进程数为 0 后重试。 |
| `target_dsh_home_unconfigured` / `target_dsh_executable_unconfigured` / `target_dsh_home_missing` / `target_dsh_executable_missing` | 目标接收端未配置或路径无效 | 用正确参数重启目标接收端，或更新计划任务参数；核对目标 DSH 可执行文件与数据目录。 |
| `target_workspace_mapping_missing`、`target_workspace_target_path_missing` | 未保存路径映射或目标目录不存在 | 在目标 `/mapping` 配置并保存；创建目标根目录；重新预检。 |
| `target_workspace_mapping_excluded`、`target_session_orphan_excluded`、`target_session_workspace_excluded` | 排除工作区、未挂接会话或已排除工作区会话 | 属于预期提示；确认排除范围正确即可。 |
| `target_session_excluded_linked` | 被排除会话与纳入会话有父子关系 | 不应静默排除。纳入相应工作区或先明确处理关联会话，再重新预检。 |
| `target_model_provider_unavailable`、目标凭据相关阻断 | 目标端缺 Provider 配置与 `.credentials.yaml` 引用 | 在目标端手工补齐 Provider 和对应引用/密钥（不要从源端明文复制）；重做预检与准备。 |
| `target_profile_mismatch`、`target_profile_staging_mismatch`、`target_active_profile_pending_install` | 目标活动 Profile 或暂存 Profile 不一致 | 在源端重新同步 Profile 插件；在目标端停止 DSH 后执行“备份并安装暂存 Profile”；重做预检。 |
| `workspace_files_not_synced` | 工作区文件未同步、源端选择变化或源端文件内容已变化 | 在源端重新盘点并点击“推送工作区文件到目标暂存”（选择与预检一致的 `_work`/排除项），再执行激活准备。若源端推送/准备已被阶段锁禁用，且目标端只写了工作区文件、尚未写目标 DSH 数据、源端仍活动、目标端待命、目标 DSH 已停止，先在目标端“写入目标工作区文件”卡片执行“归档写入记录并返回准备阶段”，再在源端推送工作区文件。两端自动同步开关都开启时，归档后自动同步可刷新目标暂存（不写目标活动工作区）；之后仍需重新计算并写入目标工作区文件。 |
| `profile_local_dependency_unsupported` | Profile 含 `link:`/`file:` 本地依赖 | 改用可分发依赖或移除该插件；应用不会同步本地路径依赖。 |
| 激活确认过期或被拒绝 | 超过有效期、清单/暂存/Profile 指纹变化、角色变化 | 重新执行激活准备生成新确认；不要手工修改过期时间。 |
| 写入目标工作区文件时提示“写入计划存在 N 个阻断项” | 写入计划会附带具体原因；常见原因：目标根目录不存在、暂存对象缺失、工作区未配置目标路径或目标路径冲突。已由路径映射勾选排除的工作区不参与写入，也不会再阻断 | 按失败原因修复：创建目标目录、重新推送工作区文件暂存，或在目标端路径映射中为目标工作区配置目标路径（或勾选排除）；然后重新计算写入计划并重试。未写入任何目标文件时可以安全重试。 |
| 写入目标 DSH 数据失败 | 路径阻断、会话/workspace 格式问题、磁盘空间、目标写入/切换失败 | 查看 `activation-apply-run.json`、目标日志与 `activation/apply` 目录；修复后重试。不要启动目标 DSH，也不要启动源端 DSH。 |
| 目标声明失败、激活后仍待命 | 目标备份/apply 记录缺失或 schema 不符、目标 DSH 运行、代次/activationId 不符 | 查看目标角色、备份记录与执行器失败步骤；确认仍有效时重试声明；若源端保持 fenced 且确认已过期，先制定恢复/回切方案。 |
| 回切被拒绝 | 源端不是 `fenced/owner=target`、目标不是 `active/owner=target`、目标 DSH 未停止或记录不一致 | 确认当前角色与目标进程；仅在真正需要回切时按指南停止目标写入后重试。 |
| 目标会话显示“未命名” | 缺少标题投影缓存、空会话、分叉继承边界不明或 DSH 版本差异 | 停止目标 DSH 后运行 `backfill`；空会话本身可能没有标题；不要直接修改会话日志。 |
| 热备重建/切换会话后多产物交付区域显示不完整或缺失 | DSH 客户端会话视图侧的显示问题；本应用只同步与改写数据，不修改客户端渲染 | 该问题仍未由本应用解决。不要仅凭交付区域显示判断迁移完整性；核对会话日志、附件与目标工作区实际数据及同步/预检记录，并等待 DSH 客户端侧修复后单独验证。 |
| 会话路径改写预览提示 ENOENT、找不到暂存会话文件 | 旧版接收端界面的预览任务读取了默认 `<状态目录>/staging`，忽略了 `paths.json` 或 `--staging-dir` 配置 | 0.2.10 起预览与界面暂存读取使用解析后的有效暂存目录；升级并重启目标端后按当前阶段重试。若目标端已有写入记录，预览按钮会因阶段锁而禁用，需继续当前阶段或正式恢复后再预览。 |
| 按钮变灰并显示“阶段锁已启用” | 目标端已进入阶段 06：源端写栅栏、目标端正在激活/已激活，或已有工作区文件/DSH 数据写入记录 | 锁由角色与持久写入记录推导，重启不会解除。继续当前阶段或走正式恢复/回切；仅写了工作区文件、尚未写目标 DSH 数据时，可在目标端“写入目标工作区文件”卡片执行“归档写入记录并返回准备阶段”，之后源端重新同步与准备入口解锁，已写入的目标工作区文件不会自动恢复。不要手工删除或编辑 apply 记录来绕过。只读检查、取消/解除写栅栏、回切和旧归档备份清理仍可用。 |
| 目标端“写入目标工作区文件/写入目标 DSH 数据”按钮禁用，或接口返回 `source_not_fenced` / `workspace_files_apply_required` | 源端未进入同代次写栅栏；或 DSH 数据写入前还没有工作区写入记录 | 先完成激活确认并在源端进入写栅栏，再在目标端写入工作区文件，然后才能写入目标 DSH 数据；不要在源端活动时直接写目标活动数据。 |
| 从目标桌面启动 DSH 时应用没有弹窗/阻拦，只出现提示 | 应用不启动也无法拦截桌面外部启动的系统进程，只能在检测到 DSH 后判定并告警；目标非活动写者、源端未写栅栏、心跳过期或排空/同步未完成都会列为阻断 | 立即停止目标 DSH。只有正确完成源端写栅栏与目标所有权翻转后才能启动；若已提前写入目标 DSH 数据而角色未翻转，请保持目标 DSH 停止并保留现场，使用旧数据副本或正式回切流程恢复，不要继续启动目标 DSH。 |
| 端口被占用 | 已有应用实例或端口冲突 | 仅停止本项目对应实例，或用 `--port`/`--ui-port` 更换端口；不要终止未知进程。 |

排查时优先查看：两端 `role-state.json`、源端 `activation-confirmation.json` 与 `activation-run.json`、目标 `workspace-files-apply-run.json`/`activation-apply-run.json`、两端活动日志，以及源端激活预检的阻断项。公开报告问题前，请将所有本地路径、主机名、地址、工作区名和凭据替换为占位符。

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
