# 架构说明

本文说明 `dsh-warm-standby` 的运行时组成、数据流、角色状态机和关键安全协议。逐项功能细节见 [实现细节](IMPLEMENTATION.md)，操作步骤见 [运维指南](OPERATIONS.md)。

## 设计目标

- **独立于 DSH**：作为独立 Node 应用运行，不注入 DSH 客户端、不修改 DSH 核心，也不要求安装成插件。
- **不修改 DSH 客户端会话视图**：热备重建会话后的多产物交付区域显示问题仍未由本应用解决；应用只同步与改写会话、附件和工作区数据，不修改 DSH 客户端会话渲染。
- **单写者**：任一时刻只允许一个活动写者。所有权变化必须经过显式确认、写栅栏、目标端待命检查、代次与激活标识校验。
- **可恢复**：目标端写入前备份将被覆盖或移走的旧数据；失败时停止并保留运行记录。目标端独有文件不自动删除。
- **最小泄露**：DSH 登录凭据、模型 Key 和 IM 机器人凭据默认不复制；链路加密；界面仅本机回环。
- **可审计**：关键操作有活动日志，激活有确认文件和运行记录，目标端有备份与 apply 目录。

非目标：自动启动目标 DSH、自动决定切换时机、执行双活、自动修复角色状态、提供网络侧用户认证，或替代企业级备份系统。

## 运行时拓扑

正常运行时包含两个独立进程；首次配对或历史终端重新配对时，单桌面入口（launcher）还会在本机托管一个临时配对服务。

| 进程 | 入口 | 网络监听 | 主要职责 |
| --- | --- | --- | --- |
| 源端应用 | `src/main.js` | 仅回环 Web 端口（默认 43160） | 环境与清单、基线/增量、发起加密同步、激活准备/执行器、源端角色 |
| 目标接收端 | `src/receiver-main.js` | 加密接收端口（默认 43170，可配置监听地址）；目标 UI 仅回环（默认 43171） | 接收并校验暂存/同步、目标状态界面、路径映射、备份、目标写入、目标角色 |
| 桌面入口与配对服务 | `src/launcher.js`、`src/onboarding.js` | 配对 UI 仅回环（临时端口）；UDP 43172 局域网发现；目标端临时 TCP 43173 | 首次配对、历史终端重新配对、双端确认、密钥协商、写入启动配置和角色基线、启动正常应用 |

它们都是普通 Node 进程，不需要启动 DSH 才能运行。DSH 数据目录对应用是外部事实源：源端只读扫描，目标端只在激活步骤写入且以备份和显式确认为前提。应用不会自动停止或启动目标 DSH；只有独立 CLI 的 `--stop-source` 会在显式启用时停止源端 DSH。配对服务不读取 DSH 会话内容，只读取本机角色状态摘要，并在配对完成后启动正常应用。

配对向导打开时，源端与目标端都先在本机回环页面上手动开始广播。源端只监听/广播 UDP 并主动向目标端的临时配对端口发起 HTTP 请求；目标端额外监听 TCP 43173。配对完成后临时配对服务最多保留 60 秒用于接收最终确认，随后停止监听，正常应用继续运行。

```text
源端应用                      目标接收端
─────────                      ──────────
环境/清单/增量                加密链路接收
激活预检/确认                 暂存校验与提交
加密链路客户端  ── HTTPS(JSON) ─▶ 目标暂存、Profile 暂存、工作区对象暂存
激活执行器                    目标 UI/API
源端角色文件                  目标角色文件
```

## 模块划分

| 领域 | 模块 | 说明 |
| --- | --- | --- |
| 入口 | `src/cli.js` | 统一命令入口；转发到 `setup`、`source`、`target`、`activate`、`failback`、`backfill`、`keygen` |
| 入口 | `src/launcher.js` | 单桌面入口：读取 `setup.json`；未配对时启动配对服务；`--pair-existing` 进入历史终端重新配对；配对完成后启动正常应用 |
| 配对 | `src/pairing-protocol.js`、`src/pairing-discovery.js`、`src/pairing-role-plan.js` | 临时 X25519/HKDF-SHA-256/AES-256-GCM、UDP 发现、邀请验证与终端兼容性/角色基线规划 |
| 配对 | `src/onboarding.js`、`src/setup-config.js`、`src/onboarding-defaults.js` | 配对状态机、回环配对界面 API、目标临时配对服务、启动配置与 DSH 路径检测 |
| 入口 | `src/main.js`、`src/server.js` | 源端进程、回环 Web 服务、源端 HTTP API |
| 入口 | `src/receiver-main.js`、`src/receiver-server.js`、`src/receiver-ui-server.js` | 目标进程、加密链路服务、目标 UI API |
| 入口 | `src/activate.js`、`src/failback.js`、`src/backfill-projections.js`、`src/link-keygen.js` | 激活、回切、标题投影回填、密钥生成 CLI |
| 配置 | `src/environment.js`、`src/standby-paths.js`、`src/state.js`、`src/path-mapping.js` | DSH 环境检测、热备目录、应用状态、路径映射 |
| 清单 | `src/manifest.js`、`src/zstd-frames.js`、`src/attachments.js`、`src/incremental.js`、`src/credentials.js` | 清单、Zstd 帧校验、附件哈希、增量、只读凭据盘点 |
| 同步 | `src/link-crypto.js`、`src/link-client.js`、`src/staging-engine.js`、`src/staging-sync.js`、`src/profile-sync.js` | 密钥/加密信封、源端链路客户端、目标暂存状态机、暂存/Profile 同步 |
| 自动同步 | `src/auto-sync.js` | 源端活动元数据指纹（DSH 数据 + 工作区文件）、安静窗口、默认关闭的双端开关、自动增量同步控制器与源端状态心跳 |
| 活动检测 | `src/dsh-session-activity.js` | 增量读取 DSH 会话日志的 turn/job 事件，识别进行中的回合与未结束后台任务，避免思考/长命令期间误判安静 |
| 目标启动闸门 | `src/target-startup-guard.js` | 目标 DSH 进程探测、源端心跳校验、DSH 启动时两次连续确认、角色/写栅栏阻断判定与告警记录（只检测，不拦截外部启动） |
| 备份治理 | `src/backup-inventory.js` | 目标端旧备份/旧 apply 数据的只读占用盘点、引用分析与明确确认后的清理 |
| 工作区文件 | `src/workspace-files.js`、`src/workspace-files-sync.js`、`src/workspace-registry.js` | 完整镜像盘点、内容寻址对象同步、`workspace.json` 重写 |
| 会话对齐 | `src/session-alignment.js`、`src/session-alignment-preview.js`、`src/session-projections.js` | 路径/分组规划与改写、目标预览任务、标题投影缓存回填 |
| 目标写入 | `src/activation-backup.js`、`src/activation-apply.js`、`src/workspace-files-apply.js`、`src/profile-install.js` | 激活前备份、会话/附件/workspace 写入、目标工作区文件写入、Profile 安装 |
| 角色与流程 | `src/role-state.js`、`src/role-startup.js`、`src/role-flip.js`、`src/role-failback.js`、`src/flow-stage.js` | 角色状态与校验、启动保护、写栅栏/声明/回切、统一流程阶段 |
| 激活编排 | `src/activation-preflight.js`、`src/activation-confirmation.js`、`src/activation-run.js`、`src/source-idle.js`、`src/source-process-control.js` | 只读预检、限时确认、受控执行器、源端写入安静检查和停源 |
| 运行记录 | `src/activity-log.js`、`src/app-info.js` | 脱敏活动日志、应用元信息 |
| 前端 | `public/onboarding.js`、`public/app.js`、`public/target-app.js`、`public/target-mapping.js` | 配对向导、源端、目标端、路径映射页面；纯静态资源，无前端构建步骤 |
| 进度与界面辅助 | `src/operation-progress.js`、`public/styles.css` | 进程内操作进度跟踪器；栏目要点排版、按钮说明、结果高亮与进度面板样式 |

## 应用状态布局

源端状态目录（默认 Windows 为 `%LOCALAPPDATA%\dsh-warm-standby`，可用 `--state-dir`/`DSH_STANDBY_STATE_DIR` 覆盖）：

```text
<source-state>/
├─ role-state.json                 # 源端角色、owner、代次、activationId
├─ setup.json                      # 单桌面入口的启动配置（角色、对端、端口、DSH 路径；不含密钥内容）
├─ pairing-link-key.txt            # 配对向导生成的 32 字节连接密钥
├─ baseline.json                   # 最近记录的源端清单基线
├─ activation-confirmation.json    # 限时激活确认
├─ activation-run.json             # 最近执行器运行记录
├─ activation-run.lock             # 执行器并发锁（运行期间）
├─ workspace-files-selection.json  # 最近工作区盘点/同步选择
├─ paths.json                      # 热备目录配置
├─ link-key.txt                    # 手动密钥模式/未显式指定密钥文件时的默认位置
└─ logs/activity.jsonl             # 脱敏活动日志（可轮转）
```

目标状态目录：

```text
<target-state>/
├─ role-state.json                 # 目标端角色
├─ setup.json                      # 单桌面入口的启动配置（角色、对端摘要、端口、DSH 路径；不含密钥内容）
├─ pairing-link-key.txt            # 配对向导生成的 32 字节连接密钥
├─ source-role-mirror.json         # 最近看到的源端角色摘要
├─ path-mapping.json               # 工作区目标路径、纳入/排除
├─ paths.json                      # 热备目录配置
├─ link-key.txt                    # 手动密钥模式的默认位置
├─ staging/                        # 已提交的 DSH 暂存快照
├─ staging-batches/                # 上传批次临时数据
├─ profile-staging/                # 已提交的 Profile 插件投影
├─ workspace-files-staging/        # 内容寻址的工作区文件对象与清单状态
├─ activation-preview/             # 会话改写只读预览
├─ activation-backups/             # 活动 Profile、DSH 数据与工作区覆盖项的备份
├─ activation-apply/               # 目标 DSH 数据写入的 prepared/old 目录
├─ activation-resets/              # 仅写工作区文件后归档的写入记录（返回准备阶段）
├─ activation-backup.json          # 最近一次激活前备份摘要
├─ workspace-files-apply-run.json  # 最近一次工作区文件应用记录
├─ activation-apply-run.json       # 最近一次目标 DSH 数据写入记录
├─ role-failback/                  # 回切时归档的旧备份/apply 记录
└─ logs/activity.jsonl
```

状态目录包含暂存副本、备份、默认密钥和 `pairing-link-key.txt`，应当与 DSH 数据一样受到文件系统权限保护；不要把它提交到版本库或放入对其他用户可见的共享目录。`setup.json` 不含密钥内容；旧的手动配置可以继续使用 `link-key.txt`。配对向导覆盖已有 `setup.json` / `pairing-link-key.txt` 前会在内存中保存快照，写入失败时恢复原文件；重配对成功后会替换旧对端配置。

## 配对发现与协议

### 入口与终端类型

单桌面入口 `src/launcher.js` 根据状态目录决定行为：

- 存在有效的 `setup.json`：直接启动本机角色并打开对应正常界面；如果界面端口上已经有应用实例，则打开现有界面。
- 没有 `setup.json` 且没有 `role-state.json`：启动全新终端配对（`mode=new`）。
- `--pair-existing`：读取已有 `role-state.json`（以及可能存在的旧 `setup.json`），显式进入历史终端重新配对（`mode=re-pair`）。本机角色由历史角色状态固定；如果普通应用仍在运行，入口会拒绝进入，要求先关闭旧应用窗口。
- 没有 `setup.json` 但有 `role-state.json` 且未指定 `--pair-existing`：入口拒绝自动覆盖，并提示使用历史终端重新配对或新的状态目录。

配对向导会为源端和目标端都提供“本机 DSH 可执行文件”字段，并保存到 `setup.json` 的 `dshExecutable`。launcher 启动源端时把它作为 `--dsh-executable` 传给 `src/main.js`；源端即使处于 DSH 停止状态、且 DSH 安装在非默认目录，也能从该文件读取版本。否则 `dsh_version_unresolved` 环境警告会让清单 `ready=false`，暂存同步返回 `source_manifest_not_ready`。目标端仍用它做激活预检中的版本与路径核对。

配对邀请包含 `terminalKind`（`new` 或 `historical`）以及历史终端的角色状态摘要 `{state, owner, generation}`；全新终端的该字段为空。历史终端的摘要来自本机角色文件，不会在配对阶段修改；全新终端的最终基线由 `planPairingRoles` 决定。

### 发现与限时

- 发现使用 IPv4 UDP 43172 广播。只对 RFC1918、链路本地（169.254/16）和 CGNAT（100.64/10）网段计算每个接口的定向广播地址；不向公网单播地址发送邀请。每个邀请包含会话 ID、设备 ID、显示名称、角色、终端类型、角色状态摘要（仅历史终端）、临时 X25519 公钥、目标端的配对/链路端口、有效期与应用版本。
- 用户必须在本机手动点击开始后才会广播；默认每 1 秒一次心跳。对端停止发送后，候选在约 4.5 秒内从列表消失。广播时长上限为 300 秒；到达上限自动停止，必须再次手动开始。源端在成功发出配对请求后主动停止广播；目标端在接受请求后主动停止广播，进一步缩短暴露窗口。
- 目标端在开始广播时监听临时 HTTP 配对端口 43173；它只接受 `request`、`status`、`commit`、`cancel`，不暴露正常应用数据。配对完成并返回完成凭证后，launcher 最多再保留 60 秒用于接收丢失的最终确认，然后关闭临时配对服务；正常应用继续独立运行。
- 配对请求在创建后默认有 120 秒确认窗口；目标端接受时重新给予 120 秒窗口。任一时间窗口结束，目标端返回 `expired`，源端清除本地待确认状态；需要重新开始广播。
- 本机配对界面只绑定回环临时端口，并校验 Host/对端回环。候选、请求和状态 API 不返回私钥、会话密钥或长期连接密钥。

### 密钥派生、消息认证与验证码

1. 每次配对开始时两端各生成一个临时 X25519 密钥对。邀请只公开临时公钥；长随机 `sessionId` 与心跳用于区分并发邀请。
2. 两端的邀请组成有序 transcript（终端类型、角色状态摘要、会话 ID、设备 ID、显示名称、临时公钥、目标端口），取其 SHA-256 摘要。`X25519 ECDH` 共享秘密以该摘要为 salt，经 HKDF-SHA-256 派生三份材料：AES-256-GCM 会话密钥、最终 32 字节连接密钥、5 字节短认证材料。短认证材料编码为 8 个 Base32 字符（40 位）并分组显示成一次性验证码。
3. 配对消息使用 AES-256-GCM 加密；随机 96 位 nonce，128 位认证标签。AAD 绑定协议标识、用途、transcript 摘要和用途上下文（例如请求 ID）。用途包括请求、请求确认、状态、提交、完成和取消。
4. 发起方在配对请求中附带一个用会话密钥加密的证明，接收方验证后才展示待确认请求。两端用户核对同一个一次性验证码并分别确认后，发起方发送加密提交，接收方发送完成凭证。长期连接密钥由两端各自派生，不经过网络。
5. 任何邀请字段、终端类型、角色状态摘要或临时公钥被修改都会改变派生材料和验证码；AES-GCM 认证失败会直接拒绝消息。主动中间人可以截断/重放邀请，但无法在不被两次屏幕验证码比对发现的情况下建立一致会话。不得仅凭设备名称或 IP 接受配对。

### 双端状态机

- **源端发起**：源端从候选列表选择目标端并发送请求。请求发出后源端停止广播，等待目标端接受；收到 `accepted` 后由用户再次确认，发送提交并等待完成凭证。源端在目标端接受之前可以取消请求。
- **目标端接收**：目标端显示收到的请求及验证码。接受后停止广播、拒绝同一时刻的其他待确认请求并进入等待源端最终确认；拒绝或取消则让源端状态变为 `rejected`。对已经接受的请求，目标端只能在源端尚未提交前取消。
- **完成写入**：目标端验证提交后写入自己的 `setup.json`、`pairing-link-key.txt` 和（仅全新终端）角色基线种子，然后回复完成凭证；源端验证凭证后写入自己的配置和种子。目标端对同一已提交请求的重复提交再次返回表达同一完成状态的凭证（重新生成随机 nonce），允许源端在响应丢失时安全重试。写入配置/种子失败时，向导会恢复覆盖前的配置/密钥快照，并让配对保持未完成，便于重试。
- **过期与竞态**：广播状态、请求等待、确认和写入由带 `expiresAt` 的状态与串行操作队列保护；结束、重置和关闭时清理计时器、临时网络套接字与等待中的确认。已建立的配对配置不会被自动改写，重新配对必须通过 `--pair-existing` 显式进入。

### 历史终端与全新终端的角色基线

`src/pairing-role-plan.js` 是两端共同使用的兼容性判断；候选列表、源端请求和目标端请求都会调用它，不只是在界面上禁用按钮。

| 组合 | 结果 |
| --- | --- |
| 全新源端 + 全新目标端 | 写入源端 `active/source/代次 1`、目标端 `standby/source/代次 1` 基线。 |
| 历史源端（`active/owner=source`，代次 N）+ 全新目标端 | 历史源端角色不变；全新目标端写入 `standby/owner=source/代次 N`。 |
| 全新源端 + 历史目标端（`standby/owner=source`，代次 N） | 全新源端写入 `active/owner=source/代次 N`；历史目标端角色不变。 |
| 历史源端 + 历史目标端 | 仅在现有两个角色状态已通过 `evaluateRolePair`（角色相反、代次/owner 一致、状态合规）且目标端不在 `activating` 时允许；两端角色都不改写。 |
| 历史源端不是活动写者（例如 `fenced`）且对端是全新目标端 | 阻断，提示先恢复历史源端的活动写者状态。 |
| 历史目标端不是待命（例如 `active`/`activating`）且对端是全新源端 | 阻断。 |
| 任何不合规的历史组合/缺失有效角色状态 | 阻断，不自动修复或重置状态。 |

配对成功后，只有 `terminalKind=new` 的一侧会写入角色状态种子；如果该侧意外已经存在 `role-state.json`，种子写入会拒绝覆盖。历史终端的 `role-state.json` 在重新配对过程中保持不变；覆盖旧 `setup.json`/密钥前有内存快照，失败时恢复。全新终端的种子写入发生在完成凭证/Ack 的同一提交路径内，随后 launcher 才启动正常应用，因此正常启动看到的是已对齐的代次，而不是默认代次 1。

## 角色状态机

`role-state.json` 使用模式 `dsh-warm-standby/role-state@1`，记录 `localRole`、`state`、`owner`、`generation`、可选 `activationId` 与时间戳。

源端允许：

| state | owner | 含义 |
| --- | --- | --- |
| `active` | `source` | 本机是活动写者，可继续写入 DSH；预检/同步等操作可用 |
| `fenced` | `source` | 已进入写栅栏，但所有权仍在本机；目标写入过程中保持此状态 |
| `fenced` | `target` | 所有权已交给目标端，本机继续隔离 |

目标端允许：

| state | owner | 含义 |
| --- | --- | --- |
| `standby` | `source` | 待命，只接受暂存与写入前的准备操作 |
| `activating` | `source` | 声明过渡态（状态模型保留；当前流程由 `standby` 直接声明 `active`） |
| `active` | `target` | 目标端是活动写者；只有所有权翻转成功后才出现 |

关键不变量：

1. 只有源端 `active/source` 才能从源端界面发起写目标暂存的同步；源端本地 `fenced` 后拒绝手动同步。
2. 目标暂存写入仅在 owner=source、两端代次一致、目标 `standby`、源端处于 `active` 或 `fenced` 时接受。角色缺失、冲突或代次不一致都拒绝。
3. 激活确认必须由源端 `active` 生成且未过期，并绑定同一 activationId、角色代次与源端准备指纹。
4. 目标端写入工作区文件、写入目标 DSH 数据和 Profile 安装都要求目标 DSH 进程数为 0；需要激活前备份的步骤还要求备份记录存在。目标端路径映射中已勾选排除的工作区不参与工作区文件写入；写入计划会列出这些工作区，而不是把它们当作缺少目标路径的阻断项。
5. 所有权翻转要求：源端 `fenced/owner=source`；目标端 `standby/owner=source`；两端 activationId 与代次一致；目标端有有效备份、两份 apply 记录且目标 DSH 进程数为 0。声明失败时源端恢复 `fenced/owner=source`，目标端保持待命。
6. 成功的角色对为：源端 `fenced/owner=target`、目标端 `active/owner=target`，两端同代次、同 activationId。
7. 回切要求：源端 `fenced/owner=target`、目标端 `active/owner=target`、两端 activationId 与代次一致、目标 DSH 进程数为 0。

角色文件缺失时不会无条件重建：如果状态目录已有历史操作产物，`RoleStateStore` 拒绝初始化并给出 `role_state_missing_with_existing_state`。源端首次启动无历史状态时，只有在未配置对端、或对端实时返回初始 `standby/owner=source/代次 1` 基线时才允许引导初始化；对端不可达或已有非初始基线时拒绝启动。目标端使用同一缺失状态保护。

## 流程阶段

两端界面共用同一事实源计算流程（`src/flow-stage.js`），目标端持久化的证据与两端角色状态是输入，避免一端因本地预检/确认而显示不同阶段。UI 展示 01–07：

1. 环境与热备目录
2. 清单、基线与增量
3. 加密暂存同步
4. 路径映射与内容对齐
5. 激活准备与备份
6. 激活写入与所有权翻转
7. 启动目标 DSH 与验证

阶段索引由角色和 durable 产物推导：目标 `active` → 07；源端 `fenced`、目标 `activating` 或已有 apply 记录 → 06；已有激活前备份 → 05；已有暂存 → 04；存在角色状态 → 03；初始 → 01。阶段 02 的清单与基线由源端界面展示，不单独推进共享阶段索引。阶段 07 是操作者手动启动目标 DSH 并进行验证的阶段，应用不会自动完成。

阶段锁（`computeFlowActionLocks`）使用同一份角色与持久写入记录：源端 `fenced`、目标端 `activating`/`active`，或目标端存在工作区文件/DSH 数据 apply 记录时视为阶段 06 已开始。此后阶段 01–05 的改动接口和界面按钮锁定并返回 `stage_locked`；目标 DSH 数据已写入后，工作区补写和重复 DSH 写入返回 `stage_locked_after_dsh_apply`。只读检查、取消/解除写栅栏、回切与旧归档备份清理保留。仅写入目标工作区文件、尚未写入目标 DSH 数据且源端仍活动、目标端待命、目标 DSH 已停止时，目标端可归档 `workspace-files-apply-run.json` 到 `activation-resets/` 返回准备阶段；不恢复目标文件、不删除备份，阶段锁随记录移除重新计算，自动同步可在两端开关开启后恢复刷新目标暂存。锁随目标端状态、加密 ping 和心跳响应下发；不持久化为独立文件，重启不会解除，正式回切归档旧记录后按剩余事实重新计算。自动同步在心跳获知阶段锁后暂停。

## 同步流水线

### 1. 清单与增量

源端扫描 DSH 会话日志，逐帧解压并校验 Zstd 帧，检查首帧 header id 与目录名一致、记录完整前缀与未完成尾；附件规范对象按 SHA-256 内容校验，`files/` 仅作为显示名别名；`workspace.json` 记录哈希、大小与工作区摘要。清单不含事件正文。

基线保存在应用状态目录；增量比较用完整前缀哈希判定会话追加/替换，不把未完成尾当作可复制增量。DSH 登录 grant、Cookie 与本地存储永不进入同步。

### 2. 暂存同步

源端把清单和差异经加密链路发送到目标暂存。首次建立快照，后续只传完整帧新增字节、整文件替换、新增附件对象和别名/workspace 变化。目标端逐项校验后原子提交暂存状态。源端删除的会话与别名从目标暂存移除；规范附件对象的孤立对象暂不自动回收。

### 3. Profile 插件投影

只同步 Profile 的 `package.json` 投影和 `node_modules` 普通文件，去掉旧 `dsh-lan-migration` bundle/依赖声明；不发送 `cordis.yml`、`cordis.patch.yml` 等配置，不同步凭据、Cookie、Profile 备份、`.bin` 脚本和重解析点。目标端先暂存，安装时要求目标 DSH 停止，并备份现有活动 Profile。

### 4. 工作区文件

`warm-standby-full-mirror-v3` 策略纳入工作区所有普通文件（包括 `.git`、依赖、缓存、构建产物与 `.env*` 等本地敏感文件），仅跳过符号链接/目录联接与特殊文件。顶层 `_work` 是唯一默认不选的目录，盘点和同步时显式选择。文件按内容寻址为对象去重传输；目标暂存对象一次校验后提交。目标端只写状态目录，不在此阶段写活动工作区。

### 5. 路径映射与会话对齐

路径映射按工作区 ID 保存目标路径和排除标志；同名工作区分别处理，不自动合并。`workspace.json` 重写与工作区文件目标目录都以映射为准，被排除的工作区从目标注册表与 global 引用移除。会话 header 的 `cwd` 与事件中嵌套的路径字段按最长源根前缀改写，会话存储分组从源路径编码移到目标路径编码。未挂接工作区的历史会话与已排除工作区会话默认跳过；若它们与纳入会话有父子关系，则阻断而不是静默丢弃。

### 6. 标题投影缓存

目标 DSH 数据切换后，应用从改写后的会话日志折叠 `session/title`、blank 和 `lastPromptAt`，按 DSH 0.4.1 的 `session_projcache` v7 写入派生缓存，让冷会话列表显示真实标题。已有缓存先备份；写入为 best-effort，不修改会话日志。分叉会话若无法从 `session/end-seed` 的继承标记确定边界则跳过。独立命令 `backfill` 只补缺失缓存，要求 DSH 已停止。

## 受控激活

### 确认与备份

`POST /api/activation/prepare`（源端界面“执行激活准备（最终同步）”）要求源端 `active`、清单就绪，依次执行最终暂存同步、Profile 插件同步、工作区文件增量同步与目标只读预检。目标预检无阻断项时写入限时确认（默认 15 分钟，最多 60 分钟），包含 activationId、生成/过期时间、角色与代次、工作区/暂存/Profile 指纹和准备统计。任何阻断项都会拒绝生成确认。

目标端激活前备份不由 `prepare` 创建：操作者必须在目标端界面手动点击“创建激活前备份”（`POST /api/target/activation/backup`），且目标 DSH 进程数为 0。备份 `sessions/`、`attachments/`、`storages/workspace.json` 与活动 Profile，并排除 `.credentials*`、`.env*`、`Cookies` 与不相关的聊天/cache 目录。目标端工作区文件和 DSH 数据应用及所有权声明都要求存在有效的激活前备份；回切后再次激活前需要重新创建。工作区文件覆盖前还会把将被覆盖的旧文件单独备份。

### 写栅栏与目标写入

激活执行器的完整顺序：

1. 校验确认与源端角色；
2. 确认目标端待命和连接可用；
3. 若启用自动停源：等待源端写入安静并停止源端 DSH；未启用时要求用户已停止；
4. 确认源端 DSH 进程数为 0；
5. 源端进入 `fenced/owner=source`（写栅栏）；
6. 目标端写入工作区文件：新增/覆盖、覆盖前备份、逐文件校验、失败回滚已写入项；已排除的工作区不参与；
7. 目标端写入目标 DSH 数据：构建 `activation-apply/<run>/prepared`，校验全部会话、附件与重写后的 `workspace.json`，再把旧数据和缓存移到 `old/` 并切换到目标活动 DSH；失败尝试恢复旧数据；
8. `ownership`：源端先写 `fenced/owner=target/代次+1`，再调用目标端声明 `active/owner=target/代次+1`；目标声明失败时源端恢复 `fenced/owner=source`。

界面执行器不会停源；独立 CLI 只有在独立终端显式 `--stop-source` 时才会停源。停源前先检查执行器是否位于 DSH 进程树内，无法确认独立则拒绝。`--drain-ms 0` 可显式跳过写入安静窗口；默认窗口 5 秒，超时默认 60 秒。写入安静检查只观察源端 `sessions/attachments/storages` 元数据，是启发式保护，不替代确认没有 Agent 或定时任务在写入。

### 只写入与单步

- **仅写入（`writeOnly:true` / `--write-only`）**：执行到步骤 7 后停止，跳过步骤 8；源端保持 `fenced/owner=source`，目标端保持 `standby`，运行记录 `mode=write-only`、`ownershipFlipped=false`。确认仍有效时可再执行“单步：完成所有权翻转”。
- **单步：进入写栅栏**只改本机源端角色为 `fenced/owner=source`；不向目标端写入，不翻转所有权。
- **单步：完成所有权翻转**要求已有确认和源端 fenced，执行上述第 8 步；不重复写目标工作区/DSH 数据。
- 目标端界面的“写入目标工作区文件”和“写入目标 DSH 数据”按钮必须同时满足：源端已进入同代次写栅栏（镜像角色为 `fenced/owner=source` 且带 activationId）、目标端为 `standby/owner=source`、目标 DSH 进程数为 0；写入目标 DSH 数据前还必须有 `workspace-files-apply-run.json`。按钮不会自动写栅栏或翻转所有权；源端仍活动时按钮禁用，接口返回 `source_not_fenced`。正常流程推荐由源端“仅写入目标数据（不翻转所有权）”统一两步写入。界面文案以“源端发起/只读预检”和“目标端写入”区分执行方；接口错误与运行记录中的步骤名称也使用“写入”。

完成后，源端保持隔离，目标端为活动写者。应用不会自动启动目标 DSH；用户需在目标桌面手动启动 DSH，并验证会话、标题与工作区。验证通过前，源端不应重新启动写入。

### 失败与重试

执行器按步骤记录 `pending/running/done/failed` 与错误码，写入 `activation-run.json`，并用 `activation-run.lock` 防止并发运行。任一步失败即停止；已完成的源端写栅栏和目标写入不会自动回滚。失败后需根据记录决定继续、修复后重试，或通过回切恢复角色。已有源端 fenced 时，同一个有效确认可以从断点继续。

## 回切

`src/failback.js`（界面不提供回切按钮）在源端执行，条件如角色状态机所述。顺序：

1. 源端进入 `fenced/owner=source/代次+1` 中间态；
2. 经加密链路让目标端归档旧激活备份与工作区/DSH apply 记录，并降级为 `standby/owner=source/代次+1`；
3. 源端写为 `active/owner=source/代次+1`。

目标端降级失败时源端恢复原 `fenced/owner=target`。回切不停止或启动任何 DSH，不自动还原目标端已写入的工作区文件或 DSH 数据；只恢复所有权。目标端旧记录移入 `role-failback/<时间戳>/`，再次激活需重新备份并重新写入目标数据。

## 链路与加密

- 预共享 32 字节密钥；按方向通过 HKDF 派生 AES-256-GCM 密钥。
- 每条加密信封使用独立随机 nonce，用途和信封 ID 进入 AAD；终端与界面不显示密钥内容。
- 源端链路客户端通过 HTTPS 请求目标接收端；目标端对暂存、Profile、工作区对象采用 begin/chunk/finish 分块提交，并校验大小与 SHA-256。
- 目标 UI 与源端 UI 的核心 HTTP 接口仅绑定回环地址。发送方通过加密链路发起的目标写入仍须满足角色、确认、目标 DSH 停止、备份等门禁。
- 链路只保护传输；两端主机和数据目录都在同一信任边界内。它不提供网络侧用户认证、主机入侵检测或对已控制源端的防护。

## 主要接口

源端回环 API：

| 作用 | 接口 |
| --- | --- |
| 环境与清单 | `GET /api/environment`、`GET /api/manifest` |
| 基线与增量 | `GET/POST/DELETE /api/baseline`、`GET /api/delta` |
| 目标状态与暂存同步 | `GET /api/staging/status`、`POST /api/staging/sync` |
| Profile 与工作区文件 | `POST /api/profile/sync`、`POST /api/workspace-files/plan`、`POST /api/workspace-files/sync` |
| 激活准备与执行 | `GET /api/activation/preflight`、`POST /api/activation/prepare`、`GET /api/activation/confirmation`、`POST /api/activation/execute`、`GET /api/activation/run` |
| 单步与回切辅助 | `POST /api/activation/fence`、`POST /api/activation/claim` |
| 写栅栏失败恢复 | `POST /api/activation/release-fence`（仅失败于写入计划阶段、未写入任何目标文件且目标端为同代次待命时允许，需 `confirm:true`） |
| 配置、日志与健康 | `GET/POST /api/storage`、`GET /api/logs`、`GET /api/health` |
| 操作进度 | `GET /api/progress`（当前进程内最近的操作状态） |
| 自动同步 | `GET/POST /api/auto-sync`（读取或保存源端开关/间隔/安静窗口）、`POST /api/auto-sync/run`（立即同步一次） |

目标端回环 API：

| 作用 | 接口 |
| --- | --- |
| 状态 | `GET /api/target/status` |
| 操作进度 | `GET /api/target/progress`（与接收端共享的进程内操作状态） |
| 自动同步开关 | `GET/POST /api/target/auto-sync`（目标端自动同步开关；`GET /api/target/status` 同时返回开关、启动闸门与源端心跳摘要） |
| 备份占用与清理 | `GET /api/target/backups`（盘点大小/时间/引用状态）、`POST /api/target/backups/cleanup`（需明确确认；当前引用项受保护） |
| 路径映射 | `GET/PUT /api/target/path-mapping` |
| 预览与写入计划 | `POST /api/target/session-alignment/preview`、`POST /api/target/workspace-files/plan` |
| 写入与备份 | `POST /api/target/workspace-files/apply`、`POST /api/target/activation/backup`、`POST /api/target/activation/apply`、`POST /api/target/profile/install` |
| 配置与日志 | `GET/POST /api/target/storage`、`GET /api/target/logs` |

写接口要求 JSON，关键写入要求显式 `confirm:true`；具体字段与错误码以源码和 [实现细节](IMPLEMENTATION.md) 为准。

配对向导回环 API（仅配对服务运行期间存在）：

| 作用 | 接口 |
| --- | --- |
| 状态与表单默认值 | `GET /api/onboarding/state` |
| 广播控制 | `POST /api/onboarding/start`、`POST /api/onboarding/stop`、`POST /api/onboarding/reset` |
| 源端操作 | `POST /api/onboarding/request`、`POST /api/onboarding/confirm`、`POST /api/onboarding/cancel` |
| 目标端操作 | `POST /api/onboarding/accept`、`POST /api/onboarding/reject` |

这些接口只绑定回环地址，没有网络侧用户认证；页面本身也只是本机受信输入。目标端的 `http://<目标端地址>:43173/api/pair/*` 是临时网络配对端点（`request`、`status`、`commit`、`cancel`），不是正常应用 API，也不读取或写入 DSH 数据；只有配对开始后该端口才监听。

加密链路端点由目标接收端在 `/api/link/*` 提供，包括 `ping`、`staging-state`、`stage/begin|chunk|finish`、`profile/begin|chunk|finish`、`workspace-files/begin|chunk|finish`、`activation-preflight`、`activation/apply-workspace-files`、`activation/apply-dsh-data`、`activation/claim`、`activation/failback`。这些端点要求对应角色、代次、确认和目标状态，不应直接暴露给不可信网络。

## 原子性与并发

- 状态文件通常以临时文件加原子 rename 更新；存在 schema/版本检查，读取失败不会当作空状态继续。
- 配对完成时写入 `setup.json` 与 `pairing-link-key.txt`，全新终端还会写入角色基线种子。写入前先在内存中保存已有配对文件快照；失败时恢复旧配置/密钥并清除本次新建的种子，配对保持未完成以便重试。历史终端的角色状态文件在配对过程中不写入，只会因已存在而阻止全新终端的种子覆盖。
- 广播有效期（默认 300 秒）、候选有效期（4.5 秒）、请求确认窗口（默认 120 秒）和心跳（1 秒）完全由服务端计时器决定并与状态一起返回；前端倒计时只用于显示。已提交的配对请求再次收到同一提交时返回表达同一完成状态的凭证，可重试；不同的并发提交被控制器状态机拒绝。
- 激活执行器使用独立锁文件拒绝并发；暂存会话、Profile 与工作区对象写入在提交前校验，失败清理半成品（可恢复上传除外）。
- 目标写入前先备份并构建完整 prepared 数据，校验通过后才切换；失败时按类别尝试恢复旧数据。
- 授权校验与目标写入之间存在正常的检查—执行窗口。操作者必须保持两端角色稳定、目标 DSH 停止，并确认没有其他进程同时修改状态或目标数据。
- 回切与激活不自动回滚已完成的业务数据；备份和归档用于手工恢复。
- 操作进度只保存在内存中，用于界面提示，不是持久化作业记录、也不作为同步或激活是否成功的依据；操作是否成功以各接口响应、活动日志和状态文件为准。源端与目标端是独立进程，各自只显示本机侧进度；两端同时显示同一次跨端推送，是因为源端记录上传进度、目标端记录接收分块进度，而非共享同一个跟踪器。

## 兼容性与维护

- 应用针对 DSH 0.4.1 系列的会话日志、`workspace.json` 和 `session_projcache` v7 结构实现；DSH 升级后需重新核对格式与 session header/种子边界。
- 当前验证环境为 Windows 与 Node.js 22.15+；PowerShell 进程探针与停源逻辑是 Windows 专用的。
- 该项目没有 npm 运行时依赖；新增依赖必须评估许可、供应链与离线可用性，并同步更新 `SECURITY.md` 与 `LICENSE` 说明。
- 单桌面入口与配对向导目前只面向 Windows（PowerShell 快捷方式脚本与进程探测）。快捷方式安装脚本要求 UTF-8 BOM，修改后需用 PowerShell 语法解析验证；配对协议本身只依赖 Node 内置模块（`node:crypto`、`node:dgram`、`node:http`）。
- 配对测试使用内存发现总线（`tests/onboarding.test.mjs` 中的 `createMemoryNetwork`）和 UDP 回环传输，不会向真实局域网发送广播或修改真实状态目录。不要为测试在实机上运行真实广播；如需手工验证，务必使用隔离的状态目录并先确认当前没有正式环境在配对。
- 所有测试夹具使用合成路径、合成密钥和哨兵字符串；不要提交真实会话、账号、Provider 配置或本地工作区数据。

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
