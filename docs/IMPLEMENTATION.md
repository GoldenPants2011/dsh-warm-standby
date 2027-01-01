# 实现细节

> 本文是暖备应用的功能、协议与实现细节参考。首次使用请先阅读 [README](../README.md)，部署与操作步骤见 [运维指南](OPERATIONS.md)，模块划分见 [架构说明](ARCHITECTURE.md)。

本应用独立于 DSH 插件。当前版本为 **0.2.13 预览版**：已接入单桌面入口与局域网首次配对向导（含历史终端与全新终端的发现与匹配）、本机环境检测、清单与格式校验、本机基线与增量检测、源端到目标暂存快照的加密增量同步（Profile 插件包可安全暂存）、目标端独立回环状态界面、双端角色状态与写栅栏校验、可编辑路径映射（逐工作区勾选纳入/排除）、会话路径与分组对齐、未挂接历史会话默认排除、只读凭据盘点与同步安全策略、激活预检与确认、确认后的工作区文件/目标 DSH 数据写入（带备份与回滚）、受控激活执行器（单一编排、独立 CLI，可选停源与写入安静检查）、两端所有权翻转与回切协议、写栅栏进入与取消、默认关闭的两端开关空闲自动同步（含 DSH 回合/后台任务活动检测）、只告警不拦截的目标 DSH 启动安全闸门、阶段时序锁、强制源端同代次写栅栏的目标端写入门禁、仅写工作区文件后的归档恢复、更完整的操作进度，以及目标端备份占用盘点与确认清理。应用不会自动启动目标 DSH。

## 当前已实现

- 独立 Node 应用，不依赖 DSH 客户端运行时，也不作为 DSH 插件加载。
- 界面与操作进度：
  - 两端每个栏目的主说明自动整理为要点列表（按 `。`/`；` 分段）；Card 渲染时收集栏目内的按钮及其 `title`，在按钮下方生成可见的“按钮说明”。界面样式在 `public/styles.css` 中统一提供 `.card-points`、`.button-guide`、`.result-highlight`、`.kv-highlight` 与 `.operation-progress`。
  - `src/operation-progress.js` 提供进程内操作进度跟踪器（不持久化、不跨重启）：记录 key、标签、状态、阶段、消息、已完成/总量、单位、开始/更新/完成时间与摘要结果；同一 key 再次开始会覆盖旧记录，最多保留 16 条。
  - 源端 `GET /api/progress`；目标端 `GET /api/target/progress`（由目标接收端与目标 UI 共享同一跟踪器）。两端前端每 800ms 在页面可见时轮询，只更新顶部“操作进度”面板（源端发起的跨端推送/同步会在两端分别显示源端上传/编排与目标端接收/写入）。
  - 源端进度覆盖：环境检测（4 步）、清单生成（会话逐项校验与附件对象计数）、基线记录、增量检测（清单 + 比较）、工作区盘点（逐工作区）、暂存/Profile/工作区文件推送（已上传字节/对象/分块）、激活前准备（5 步）、激活执行（运行步骤）、写栅栏/取消/解除写栅栏与所有权翻转。目标端进度覆盖：接收暂存/Profile/工作区文件分块（按需接收字节累计）、会话路径改写预览（按会话计数）、Profile 安装、激活前备份、工作区文件写入计划/写入、目标 DSH 数据写入、目标端旧备份清理（开始/完成/失败与结果摘要）；目标端界面发起的写入与源端激活器发起的写入分别显示。
  - 结果强调：关键操作结果（新增/覆盖/保持不变数量、有效期、检测时间、记录时间、变化摘要、写入数量等）自动加 `result-highlight`/`kv-highlight`/`result-inline-highlight` 样式；样式同时适配浅色与深色主题。
- 空闲自动增量同步（默认关闭）与目标启动安全闸门：
  - `src/auto-sync.js` 是源端自动同步控制器。它约每 3 秒（`pollMs` 默认 3000，可用界面改为 500–60000 毫秒）只读计算活动指纹：`snapshotDshActivity` 汇总 DSH `sessions/attachments/storages` 的文件名/大小/mtime，`scanWorkspaceActivity` 以并发的只读元数据遍历汇总已纳入工作区文件的路径/大小/mtime（与完整盘点相同的纳入/排除规则；工作区文件项也带 `mtimeMs`，不改变清单和哈希格式）；工作区注册由 `readWorkspaceState` 读取。指纹不读取会话或工作区文件内容，也不扫描 Profile 插件。只有源端与目标端开关都开启时才计算活动指纹；任一端关闭时只发送轻量状态心跳，不做工作区扫描。
  - 每次指纹变化会重置安静计时；另外 `src/dsh-session-activity.js` 为每个 DSH 会话日志维护增量读取游标（只从上次完整帧边界读取新字节，不重复解压完整日志），只解析 `{"type":"turn/..."}` 与 `{"type":"job/..."}` 事件：`turn/start` 后到 `turn/end` 前视为回合进行中（思考、等待长命令、编辑期间即使不写盘也保持 busy）；`job/registered` 没有匹配的 `job/settled` 视为未结束的后台任务。只要任一会话存在进行中的回合或未结束作业，或会话活动读取失败，安静计时持续重置且不会同步；回合结束/作业结算后重新从检测到空闲的时刻开始计算安静窗口。每个会话独立记录活动与作业表，会话文件被截断/替换会重置游标；读取到残缺尾帧时停留在帧边界等待下次读取；超过 24 小时仍未结算的 turn/job 视为 DSH 异常退出遗留的陈旧事件并忽略。工作区/DSH 元数据指纹仍叠加生效。只有指纹连续不变达到 `quietMs`（默认 10000，可改为 1000–600000 毫秒）、没有进行中的回合/作业且没有其他同步/激活操作时才进入自动同步。第一次同步会推送会话/附件/workspace.json 暂存与工作区文件暂存；之后只推送指纹发生变化的部分（会话/附件/workspace.json 对应 `stagingSignature`，工作区文件对应 `workspaceSignature`）。同步完成后重新取指纹，若期间又有变化则重新等待安静窗口。失败会记录错误并按 15 秒退避重试；不会更新用户基线（只在有基线时只读比较并显示摘要）。
  - 自动同步需要同时满足：源端开关开启、目标端开关开启（源端通过心跳响应获知）、源端角色为 `active` 且 `owner=source`、已配置对端、活动盘点无问题、没有其他同步/执行操作。源端为写栅栏/已翻转、未配置对端、目标端开关关闭或未知时状态为暂停并显示原因。被接受的自动批次通过链路标记 `automation: "auto-sync"`；目标端关闭自动同步时，接收端在 `stage-begin` 与 `workspace-files-begin` 处直接返回 `target_auto_sync_disabled` 拒绝自动批次，手动批次不带该标记、仍可同步。目标端通过心跳返回 `flowGates` 后，若已进入写入/所有权翻转阶段，自动同步显示暂停并拒绝开启或手动立即同步；关闭开关仍允许。自动同步不包含 Profile 插件投影、目标活动写入、停源或所有权翻转。
  - 配置持久化在各自状态目录的 `auto-sync.json`（`dsh-warm-standby/auto-sync@1`，默认 `{enabled:false,pollMs:3000,quietMs:10000}`）；源端接口 `GET/POST /api/auto-sync` 与 `POST /api/auto-sync/run`（手动忽略安静窗口执行一次，仍要求源端为活动写者且无其他操作），目标端接口 `GET/POST /api/target/auto-sync`。源端界面“自动同步（空闲时增量推送）”卡片提供开关、间隔、安静窗口、立即同步一次、状态/结果与目标闸门提示；目标端界面提供“自动同步两端开关（目标端）”卡片。自动同步循环只在真实源端入口 `src/main.js` 启动（库调用默认不启动），避免测试/嵌入程序产生后台活动。
  - 状态心跳：源端每个轮询周期通过加密链路 `source-status`（`LinkClient.reportSourceStatus`）向目标发送 `activity`（是否 drained、安静时长、文件数、是否 busy、进行中的回合数/未结束后台任务数、已检查日志数）、`autoSync`（源端开关与状态）、`sync`（是否已同步、staging/workspace files 的目标 `updatedAt`、完成时间）与 `sourceRole`。只有当没有进行中的回合/作业且安静窗口达标时 `drained` 才为 true；源端自动同步状态提供 `sessionActivity` 与 `activity.busy/activeTurns/runningJobs` 供界面显示。目标端 `createTargetStartupGuard` 记录心跳（持久化到 `source-auto-sync-status.json`），源端忙碌时其“源端已排空”阻断会明确提示进行中的回合或未结束的后台任务；响应中返回自身 `autoSyncEnabled`、闸门状态与 `flowGates`；源端据此暂停/恢复、显示目标 DSH 状态并保存阶段锁。心跳失败不会改变同步结果，但会清空目标开关/闸门信息并把 `synced` 显示为未确认。
  - `src/target-startup-guard.js` 在目标接收端每约 3 秒调用 `probeTargetSystem` 探测 `DeepSeek Harness` 进程数。未运行时持续给出启动前检查（源端心跳新鲜、已排空、同步完成且本地 staging 与 workspace-files 暂存的 `updatedAt` 与源端报告一致）；检测到 DSH 运行后，连续执行两次完整确认（间隔默认 800 毫秒，第二次重新探测进程与重新读取源端心跳/暂存状态），两次均通过才标记 `dsh_running_ready`。缺心跳/过期、未排空、同步未完成、暂存不一致或探测失败都会列为阻断原因；第二次确认期间 DSH 退出时转为停止状态。结论分 `dsh_stopped`/`dsh_running_ready`/`dsh_running_unsafe`/`unknown`，只高亮告警并写活动日志（`target.dsh_started`、`target.dsh_stopped`、`target.startup_guard`），**不会结束 DSH 进程**。源端角色未进入写栅栏、目标端角色不是活动写者或目标所有权不在目标端都列为阻断原因，不再只是注意事项。该闸门只做启动后的检测、阻断判定与告警，不能阻止桌面外部启动 DSH，也不会终止 DSH 进程。目标端界面“目标 DSH 启动安全闸门”卡片展示进程数、检测时间、心跳、排空/同步/暂存匹配、双重确认记录、阻断与注意事项；目标端 `/api/target/status` 返回 `startupGuard` 与 `autoSync`。
  - 启动闸门的阻断原因会区分实际原因：源端自动同步关闭（`source_auto_sync_disabled`）、源端因非活动写者而暂停（`source_auto_sync_paused`）、目标端开关关闭（`target_auto_sync_disabled`）、正在同步（`source_sync_in_progress`）或真实未覆盖（`source_sync_incomplete`）；自动同步关闭/暂停时排空说明改为“未进行排空检测”，不再笼统报告同步未完成。目标端自动同步关闭时“开启目标端自动同步”按钮以主按钮高亮，源端已开启而目标端关闭时显示等待目标端开启的提示。
  - 流程链（顶部 01–07 阶段）由 `computeFlowStageIndex` 根据目标端持久记录（apply-run、备份、暂存）与两端角色计算，表示**当前流程所处步骤**，不是最近一次操作。例如完成过仅写入后，即使再手动单次同步暂存，源端仍为写栅栏、目标端仍保留 apply 记录，流程仍显示阶段 06；最近一次同步结果显示在栏目结果与顶部“操作进度”中。界面流程链的说明与悬停提示已明确这一点。
  - 空闲判定综合层：DSH 自己的回合与已登记作业由会话日志事件识别；但 DSH 之外的独立进程/手工脚本仍只能靠 DSH 数据与工作区文件元数据变化识别，超过 24 小时未结算的陈旧 turn/job 会被忽略，超过 24 小时仍在运行的真实长任务因此也可能被漏判；Profile 插件与配置不参与自动指纹。启动闸门不能拦截目标 DSH 启动，仍需操作者先停止源端 DSH 并完成正式所有权翻转。
- 阶段时序锁与恢复边界：
  - `src/flow-stage.js` 的 `computeFlowActionLocks` 依据源端/目标端角色与目标端持久 `workspace-files-apply-run.json`/`activation-apply-run.json` 计算逐动作锁。源端 `fenced`、目标端 `activating`/`active`，或任一目标写入记录存在时，`stage06Started=true`；阶段 01–05 的改动动作（源端基线编辑、热备目录、推送、激活准备、自动同步，目标端目录、映射、预览、Profile 安装、激活前备份）均返回 `stage_locked`。目标 DSH 数据已写入后，工作区补写和重复 DSH 写入返回 `stage_locked_after_dsh_apply`。
  - 目标端 `GET /api/target/status` 的 `flow.gates`、加密 ping 的 `flow.gates`、心跳响应的 `flowGates` 与源端 `GET /api/staging/status` 共享同一结构；两端界面显示“阶段锁已启用”横幅并禁用对应按钮。目标端接口（预览、Profile 安装、激活前备份、路径映射保存、热备目录保存、工作区/DSH 写入）、源端接口（基线编辑、目录保存、推送、激活准备、自动同步开启/立即同步）与目标接收端的 `stage-begin`/`profile-begin`/`workspace-files-begin` 都执行相同门禁，不能通过直接调用 API 绕过。只读检查、取消/解除写栅栏、回切、目标启动告警、日志、备份盘点与旧备份清理保持可用。
  - 阶段锁不写入新文件，也不会因重启失效；它完全由角色与未归档的持久记录推导。正式回切会把旧激活备份、工作区/DSH apply 记录归档，使角色恢复后重新解锁。仅写入目标工作区文件、尚未写入目标 DSH 数据且源端仍活动、目标端待命、目标 DSH 已停止时，可通过目标端 `POST /api/target/workspace-files/rewind`（JSON `confirm:true`）归档工作区写入记录并返回准备阶段；不恢复目标文件、不删除备份，阶段锁随记录移除重新计算。其他部分写入状态需要继续当前阶段或按运行记录/正式回切恢复，不能手工删除 apply 记录绕过。
- 单桌面入口与局域网配对向导：
  - `src/launcher.js` 是单桌面入口：状态目录存在有效 `setup.json` 时直接启动本机角色并打开界面（界面已有实例则只打开现有界面）；没有 `setup.json` 且没有 `role-state.json` 时以 `mode=new` 启动全新终端配对；有 `role-state.json` 但没有 `setup.json` 且未加 `--pair-existing` 时拒绝并提示。`--pair-existing` 以 `mode=re-pair` 显式进入历史终端重新配对，本机应用仍在运行时拒绝；`--no-open` 供诊断/自动化；`--state-dir` 指定状态目录。`src/cli.js setup` 映射到该入口。
  - 配对服务（`src/onboarding.js`）提供仅回环的本机向导页面与 API：`GET /api/onboarding/state`、`POST /api/onboarding/{start,stop,reset,request,confirm,cancel,accept,reject}`。源端与目标端都需由用户手动开始广播；候选、请求、验证码与计时器全部在服务端状态中维护，前端只展示。
  - 协议（`src/pairing-protocol.js`）：邀请携带临时 X25519 公钥、会话 ID、设备 ID、显示名称、角色、终端类型（`new`/`historical`）、历史角色状态摘要、目标端口与有效期；不包含任何长期密钥。两端用 X25519 + HKDF-SHA-256 派生会话密钥、一次性验证码（8 位 Base32，`XXXX-XXXX`）与最终 32 字节连接密钥；transcript 绑定双方终端类型、角色状态、会话 ID、设备 ID、显示名称、公钥与端口。请求、确认、提交与完成凭证使用 AES-256-GCM，独立随机 nonce，AAD 绑定用途、transcript 摘要与请求上下文。
  - 发现（`src/pairing-discovery.js`）：UDP 43172，只对 RFC1918、链路本地与 CGNAT 的 IPv4 接口计算定向广播；1 秒心跳，4.5 秒无心跳的候选过期；广播默认且最长 300 秒，请求/接受确认窗口默认 120 秒，到期自动停止或失效，必须重新手动开始。源端发出请求、目标端接受请求后各自主动停止广播。
  - 目标端在网络侧只临时开放 TCP 43173，仅提供配对 `request`/`status`/`commit`/`cancel` 端点；配对完成后 launcher 最多再保留 60 秒用于最终确认，随后关闭配对服务，正常应用继续运行。
  - 角色基线（`src/pairing-role-plan.js`）：全新↔全新写入两端代次 1 基线；历史源端（须 `active/owner=source`）↔全新目标端时，新目标端继承历史源端代次写入 `standby/owner=source`；全新源端↔历史目标端（须 `standby/owner=source`）时，新源端继承历史目标端代次写入 `active/owner=source`；历史↔历史仅当现有角色状态已构成合法角色对时允许，且不重写双方角色状态。不合规、过渡态（如历史源端 fenced、历史目标端 active/activating）或缺失有效角色状态的组合被阻断，提示原因，不自动修复。
  - `src/setup-config.js` 读写 `setup.json`（schema `dsh-warm-standby/setup@1`，记录角色、显示名称、对端摘要、端口、DSH 数据目录/可执行文件，不含密钥）与 `pairing-link-key.txt`（32 字节连接密钥）。源端启动参数在 `dshExecutable` 存在时携带 `--dsh-executable`，使 DSH 已停止且安装在非默认目录时仍能解析版本，避免 `dsh_version_unresolved` 使清单不就绪。覆盖已有配置/密钥前在内存中保存快照，写入失败时恢复原文件并清除本次新建的角色种子；历史终端只更新配置与密钥，不写 `role-state.json`。
  - `src/onboarding-defaults.js` 提供默认显示名、DSH 数据目录/Profile 与本机可执行文件检测（Windows 上从进程、常见安装位置和快捷方式探测；检测不到时可在向导中手工填写）。
  - 前端 `public/onboarding.{html,js,css}`：角色与启动设置（两端都可填写本机 DSH 可执行文件）、广播控制、候选列表（终端类型/角色状态/代次、兼容性阻断原因）、收到的请求、目标端接受/拒绝、源端确认/取消、验证码与倒计时、完成后的跳转和临时服务 60 秒宽限提示。历史终端显示“历史终端配对”、固定角色与替换旧对端/密钥警告。
  - `scripts/install-desktop-entry.ps1` 创建调用本机 `node.exe` 与 `src/launcher.js` 的快捷方式，支持 `-StateDir`、`-NodePath`、`-StartMenu`、`-Force`、`-IncludeRepairShortcut`（额外创建带 `--pair-existing` 的“重新配对”快捷方式）。脚本需保留 UTF-8 BOM。
- 本机只读环境检测：
  - DSH 数据目录、profile 目录、应用目录、可执行文件版本
  - profile 启用的 bundles 与额外依赖
  - `storages/workspace.json` 中的工作区列表
  - `sessions/` 下会话日志文件的数量、大小、更新时间与归档/固定标记（不读取会话正文）
- 本机回环地址上的中文 Web 界面，视觉上复用局域网迁移面板的卡片、标签、按钮与状态提示风格。
- 手工刷新与加载、缺失、解析失败提示。
- 按需生成只读的同步清单（`GET /api/manifest`，界面按钮“生成清单”）：
  - 会话日志：结构扫描 + 每帧解压/校验和验证，首帧必须只含一行 header 且 `header.id` 与目录名一致；记录完整帧数、完整前缀字节数、未完成尾字节数、未完成尾是否存在、整文件 SHA-256 与前缀 SHA-256。清单会解压事件帧以验证格式，但只保留 header 元数据与校验摘要，不展示或落盘事件正文。
  - 附件：`attachments/v1/objects` 的图片规范对象和 `file-objects` 的文件规范对象按 SHA-256 内容校验；`files/` 作为显示名别名索引，不重复计入对象字节；`tmp/` 不进入清单。
  - `storages/workspace.json`：记录原文大小、修改时间与 SHA-256，并保留工作区与会话引用摘要；当前不写入目标端。
  - profile 兼容信息：DSH 版本、启用 bundles、额外依赖，以及会话 header 中使用到的 presets。
  - 明确列出纳入白名单与排除项；自动恢复、定时、IM、CUA 权限、Chromium、cache、运行时、备份、旧迁移状态与临时目录不进入清单。
  - 附件内容哈希按路径、大小与修改时间缓存在本次运行内存中；首次清单需读取全部附件内容，可能耗时十几秒。
- 本机基线与增量检测（应用状态目录，不是 DSH 数据目录）：
  - 基线接口：`GET /api/baseline` 读取状态、`POST /api/baseline` 记录当前清单、`DELETE /api/baseline` 清除；只有清单就绪时才能记录基线。
  - 增量接口：`GET /api/delta` 重新生成当前清单并与基线比较，同时返回当前清单与差异。
  - 会话：只有当前文件在基线完整前缀长度处的 SHA-256 与基线一致时，才判为追加帧并给出新增帧数、增量字节和偏移；已有前缀变化判为整文件替换；只增长未完成尾时显示为非完整帧的尾部变化，不计入可复制增量；另可识别新增与删除会话。
  - 附件：区分新增/移除的规范对象与显示名别名，并保留无效对象/别名阻塞项。
  - workspace.json：比较原文哈希、默认工作区变化，以及工作区新增、删除和字段级变化（标题、路径、会话引用、默认标记）。
  - profile：比较 DSH 版本、启用 bundles、额外依赖及会话使用 presets 的变化。
  - 界面“增量检测”卡片支持记录基线、检测增量、清除基线与展示会话/附件/工作区/Profile 差异。基线只是本机上次记录的源端清单，不是目标端确认；当前只检测，不发送或删除目标数据。
- 推送暂存到目标端（源端 `src/main.js` 发起，目标端 `src/receiver-main.js` 接收）：
  - 目标端运行同一应用的独立接收端，不启动 DSH；在暂存同步阶段只写目标暂存目录，不写活动 DSH 数据。
  - 链路使用预共享 32 字节密钥；按方向通过 HKDF 派生 AES-256-GCM 密钥，每条加密信封使用独立随机 nonce，并把用途和信封 ID 放入 AAD。终端和界面不显示密钥内容。
  - 源端界面“推送暂存到目标端（源端发起）”卡片显示目标状态，可执行首次完整同步和后续增量同步；源端 Web 接口为 `GET /api/staging/status` 和 `POST /api/staging/sync`。
  - 首次同步建立暂存快照；后续按目标暂存清单计算差异。会话只上传完整帧的新增字节，或整文件替换；附件只传新增的规范对象并重建/移除显示名别名；workspace.json 变化时整文件上传并原子替换。
  - 目标端独立校验收到的会话完整帧、逐帧解压/校验和、首帧独立 header 与 ID、完整前缀 SHA-256；附件规范对象按 SHA-256 校验；workspace.json 按 SHA-256 校验；校验通过后才提交暂存状态。
  - 源端删除的会话和显示名别名会从目标暂存移除；源端删除的规范附件对象暂不在目标暂存做垃圾回收，仍保留为孤立对象。
  - 目标端初始为待命角色；激活与角色翻转需显式确认并按后述协议执行。
- 目标端独立回环状态界面（默认 `http://127.0.0.1:43171/`）：
  - 由目标接收端进程提供，只监听本机回环地址，不暴露到局域网；显示待命角色、暂存快照摘要、最近同步/批次、校验状态与当前阶段，并提供下文所述的目标端写入、Profile 安装与备份操作。
  - 另提供 `/mapping` 路径映射配置页，可编辑并保存目标端路径映射；状态接口仍只读。
  - 接口不返回原始暂存状态中的源端绝对数据目录；目标端界面不提供源端暂存同步、写栅栏、完整激活编排、所有权翻转或启动 DSH 的操作。目标端写入与 Profile 安装需要本机显式确认；工作区文件/DSH 数据写入还强制要求源端已进入同代次写栅栏（目标端界面与接口返回 source_not_fenced 等门禁错误），按钮不会自动让源端进入写栅栏。
  - 接收端参数：`--ui-host`（仅回环，默认 127.0.0.1）、`--ui-port`（默认 43171，也可用 `DSH_STANDBY_RECEIVER_UI_PORT` 覆盖）、`--no-ui`（关闭目标端界面）。
- 双端角色状态、写栅栏校验与只读激活预检：
  - 源端与目标端各自在应用状态目录保存 `role-state.json`（模式 `dsh-warm-standby/role-state@1`），记录本机角色、活动写者、所有权代次、状态、激活标识和更新时间。
  - 初始状态：源端 `active`（owner=source，代次 1），目标端 `standby`（owner=source，代次 1）。源端可处于 `active`/`fenced`；目标端可处于 `standby`/`activating`/`active`。角色状态只在本机应用状态目录，不写入 DSH 数据。
  - 目标暂存写入闸门：只有 owner=source、两端代次一致、目标端处于 `standby`，且源端处于 `active` 或 `fenced` 时才接受暂存写入；两端角色状态冲突、缺失或代次不一致时拒绝写入。源端本地处于 `fenced` 时拒绝手动同步接口。
  - 加密链路 ping 返回目标端角色状态；源端 `GET /api/staging/status` 返回双端角色、一致性校验结果与启动核对快照；源端页面头部常驻显示“本机角色/写者/代次、对端角色、双端一致性与启动核对”，目标端界面显示本机角色、活动写者与所有权代次。
  - 启动角色核对：源端应用启动时读取本机持久化角色，并向目标接收端实时 ping 核对。对端在线且角色不一致时允许打开界面查看状态，但显示冲突且写入继续被角色闸门拒绝；对端离线时保留本机角色并显示“无法核对”。不会自动选举、不会改写对端角色、不会把旧预检角色当作当前角色。
  - 角色状态缺失保护：`role-state.json` 缺失时，如果状态目录已有历史操作状态（暂存/备份/apply 记录、路径映射、角色回切归档、非空操作日志等），`RoleStateStore` 拒绝初始化为初始角色（`role_state_missing_with_existing_state`）。源端首次启动且无本机历史状态时，只有在未配置对端，或对端实时返回初始 `standby/owner=source/代次 1` 基线时才允许引导初始化（`initialized=true` 会随启动核对结果返回）；对端不可达或已有非初始所有权基线则拒绝启动。目标接收端启动使用同一缺失状态保护。
  - 源端 `GET /api/activation/preflight` 生成最新清单并调用目标端只读预检，返回角色一致性、目标 DSH 进程、可执行文件与版本、Profile bundle/依赖差异、工作区路径映射解析与 `workspace.json` 重写校验、凭据存在性与 Provider 差异、交互会话、磁盘空间，以及业务工作区文件尚未同步等阻断项。预检不停止 DSH、不写活动 DSH 数据、不切换暂存。
  - 已接入角色状态、写栅栏、激活预检、激活准备、目标写入与所有权翻转；自动停源仅在独立 CLI 显式 `--stop-source` 时可用，应用不会自动启动目标 DSH。
- 目标端路径映射配置文件 `<目标状态目录>/path-mapping.json`（模式 `dsh-warm-standby/path-mapping@1`）：
  - 按工作区 ID 保存 `workspaceId`、标题、源路径、目标路径与是否排除；目标路径必须是绝对路径。目标端已存在同源路径时可留空按同路径处理。
  - 目标端 `/mapping` 页面通过 `GET/PUT /api/target/path-mapping` 读取与保存映射，支持校验、重读与撤销未保存修改；配置以临时文件+原子替换写入，也可直接修改配置文件。PUT 只接受 JSON、仅本机回环可用。
  - 页面明确标注“本机目标路径”；未保存映射时输入框使用 `prefillTargetPath` 预填源端原路径，可只修改盘符或目录前缀。
  - 每个工作区可勾选“纳入热备映射”，默认全选；同名工作区按工作区 ID 分别勾选、可同时纳入，不沿用旧插件的同名互斥，也不会自动合并。取消勾选即排除该工作区：不要求目标路径，其工作区登记、会话与文件不进入目标端；源端与暂存保持原样。保存时通过 `excludedWorkspaceIds` 提交排除列表，`path-mapping.json` 条目带 `excluded` 布尔值，解析结果为 `mode=excluded`。
  - 排除会影响 `workspace.json` 重写预览：从目标工作区注册表移除被排除的工作区及其独占环境，清理 `global.workspaceIds` 与归档/固定会话引用；不能排除默认工作区，也不能排除全部工作区（`workspace_registry_excluded_default_workspace`、`workspace_registry_no_remaining_workspaces`）。
  - 激活预检读取映射并分别报告：`target_workspace_mapping_missing`（未配置映射且同源路径在目标端不存在）与 `target_workspace_target_path_missing`（已映射的目标目录不存在）。
  - 新增 `workspace.json` 映射重写校验：读取目标暂存中的 `storages/workspace.json`，核对大小/SHA-256 与暂存清单一致后，按映射把每个工作区默认环境的单个 `dir` 资源改写为本机目标路径；当前只支持单目录工作区，结构不符会报告阻断项。保存映射/读取映射接口返回 `workspacePreview`，激活预检返回 `workspaceRegistry` 统计；不在活动 DSH 中写入文件。
  - 路径映射用于配置、界面、激活预检，并在写入目标 DSH 数据时生成重写后的 `workspace.json`；业务工作区文件通过目标工作区文件写入步骤写入目标映射目录。
- 凭据盘点与同步安全策略（只读）：
  - 读取源端/目标端 `.credentials.yaml` 与 profile 的 provider 配置，只返回凭据类别、provider 名称、API Key 的环境引用名和是否存在，绝不返回任何密钥值。
  - DeepSeek 登录 grant（`deepseek-account-platform/default`、`deepseek-account-platform/device`、`client-connection/*`、`client-remote-connection/*`）永远不进入同步；浏览器 Cookie/Local Storage 也不同步。
  - 模型 API Key（如 profile 中 `apiKeyEnv` 引用的 `EXAMPLE_PROVIDER_API_KEY`）与 IM 机器人凭据（`im-connector/*`）默认关闭；只有未来满足“可信同账号验证 + 源端用户确认 + 目标端用户确认”时，才允许用户逐项选择。
  - 当前 DeepSeek 账号 token 为 opaque token，没有可信账号身份来源，因此预检返回 `sameAccountVerified=false`、`credentialSyncEnabled=false`，只允许工作区与会话热备；源端到目标端缺少的模型 Provider/Key 会以提示列出，不会复制密钥。模型 Provider 的 profile 配置与 `.credentials.yaml` 的 `refs` 引用需在目标端单独补齐；补齐后预检不再报告 `target_model_provider_unavailable`。
- 会话路径改写与存储分组对齐（规划、改写内核与只读预览任务，未执行实际改写）：
  - 按工作区路径映射以最长源根前缀改写 session header 的 `cwd` 和事件对象中嵌套的 `cwd`/`path` 字符串；只改路径字段，不改自由文本。
  - 识别由工作区路径编码得到的会话存储分组目录；计划会话分组从源编码移动到目标编码；提供 `encodeWorkspaceGroup` 与压缩帧改写内核 `rewriteSessionBuffer`（保持帧结构、复用未变化帧、校验和重新生成）。
  - 激活预检返回 `sessionAlignment`：总会话、已对齐、映射未完成、未挂接工作区会话、缺少 cwd、分组不一致、需改写 cwd/需移动分组数量，以及 `excludedOrphans`（默认排除的未挂接历史会话）、`excludedWorkspaceSessions`（已勾选排除工作区的会话）；并给出 `target_session_mapping_incomplete`、`target_session_cwd_unmapped`、`target_session_group_unexpected` 等阻断项。
  - 未挂接工作区的历史会话默认排除：不改写、不进入预览与目标端活动 DSH、不作为阻断项，也不删除源端或暂存副本；预检给出 `target_session_orphan_excluded` 提示，预览报告/任务单独计数。已勾选排除工作区的会话同样排除并提示 `target_session_workspace_excluded`。若被排除会话仍与纳入热备的会话存在父子关系，则不能静默排除，阻断项为 `target_session_excluded_linked`。
  - 目标端预览任务：`POST /api/target/session-alignment/preview`（需 JSON `Content-Type`；映射未完成/存在阻断项时返回 409 与阻断项，任务运行中返回 409 `session_preview_busy`）。任务从配置解析后的有效暂存根目录（`--staging-dir` 或 `paths.json` 的 `stagingDir`，无覆盖时为 `<目标状态目录>/staging`）读取暂存会话，按已保存映射改写 `cwd`/嵌套 `path` 并规划目标分组目录，把改写后的会话写入有效 `activationPreviewDir`（默认 `<目标状态目录>/activation-preview`）下的 `sessions/<目标分组>/<会话目录>/session.v4.jsonl.zstd`，同时写出该目录下的 `session-alignment-preview.json` 报告；不修改暂存快照、不移动暂存会话目录、不写活动 DSH。完成后清理失败轮次的半成品输出。
  - 预览进度：`GET /api/target/status` 返回 `sessionAlignment` 与 `sessionPreview`（当前任务 `job` 的处理会话数/帧数/字节数/改写与分组移动计数，以及 `lastReport` 上次完成摘要）；顶部操作进度面板同时跟踪 `session-preview`（按已完成会话数/总会话数显示）；目标端总览页“会话路径改写预览”卡片显示阻断项/提示、处理进度和“生成会话改写预览”按钮。
  - 同名工作区：路径映射按工作区 ID 分别保存，不能合并。目标端路径映射页与总览页会对同名工作区显示“同名工作区”标签与警告；源端激活预检给出 `target_workspace_duplicate_titles` 警告。
  - 预览任务只写入 `activation-preview` 目录，不修改暂存；实际激活时由写入目标 DSH 数据步骤按同一对齐计划改写会话并写入活动 DSH。
- Profile 插件安全同步（仅暂存，未安装到目标活动 DSH）：
  - 源端 `POST /api/profile/sync` 通过加密链路把 Profile 插件投影发送到接收端：`package.json` 去掉 `dsh-lan-migration` 的 bundle 与依赖声明后重新序列化，加上 `node_modules` 下的普通文件；不发送 `cordis.yml`/`cordis.patch.yml` 等配置文件。`dsh-lan-migration` 是同系列旧迁移插件，不随独立暖备应用迁移；该名称仅因兼容与清理旧包而保留。
  - 永远不同步：`.credentials.yaml`、登录 grant、浏览器 Cookie/Local Storage、IM 机器人凭据、插件管理状态、Profile 备份、`.bin` 脚本、符号链接/junction；遇到非排除清单中的 `link:`/`file:` 本地依赖会报 `profile_local_dependency_unsupported`。安全上限：20000 个文件、512 MiB、单文件 64 MiB。
  - 接收端写入 `<目标状态目录>/profile-staging`（`uploads/<同步会话>` 分块暂存，逐文件核对大小/SHA-256 后提交为版本化 bundle，并原子更新 `profile-staging-state.json`；保留最近 2 个 bundle）。Profile 写入同样受源端 active/目标端 standby 与所有权栅栏校验。
  - 预检：目标端存在与源端一致的暂存 Profile 时，不再因目标活动 Profile 缺少插件而阻断，改为提示 `target_active_profile_pending_install`（激活切换前需要备份并安装暂存 Profile）；没有暂存 Profile 时仍为 `target_profile_mismatch`；暂存与源端不一致为 `target_profile_staging_mismatch`。源端界面“同步 Profile 插件”按钮触发同步。
  - 目标端 Profile 安装：目标端界面“备份并安装暂存 Profile”按钮 / `POST /api/target/profile/install`（仅回环、JSON）。要求目标 DSH 进程数为 0、存在已提交暂存 Profile；先把目标活动 Profile 完整备份到 `<目标状态目录>/activation-backups/profile-<时间戳>`，再用暂存 bundle 替换 `package.json` 与 `node_modules`（保留目标 `cordis.yml`、`cordis.patch.yml` 等其他文件），随后逐个校验所有暂存文件的大小与 SHA-256，并写入 `profile-installation.json`。旧迁移插件不入库；安装后活动 Profile 与源端兼容性通过、待安装警告消失。脚本不启动目标 DSH。
  - Profile 配置（`cordis.patch.yml` 等）不同步；安装只处理插件投影。
- 两端运行日志：
  - 源端与目标端各自在 `<状态目录>/logs/activity.jsonl` 追加 JSONL 日志，字段含 `time`、`app`、`category`（`user_action` / `panel_state`）、`event`、`message`、`details`；按 5 MiB 轮转，保留最多 3 个历史文件。密钥/令牌/密码/凭据类字段不写入日志，字符串与数组长度受限，不记录文件内容和连接密钥。
  - 源端记录用户操作（记录/清除基线、同步暂存、运行预检、同步 Profile、盘点/同步工作区文件）及面板状态变化（目标在线/角色/暂存变化、预检 ready/阻断/警告及关键计数变化）。
  - 目标端记录用户操作（保存路径映射、启动/阻断会话预览、安装/拒绝 Profile 安装）与面板状态变化（角色、暂存、映射、会话预览任务、Profile 暂存/安装变化）；接收端记录暂存批次、Profile/工作区文件同步的开始/提交与失败。
  - 查看最近日志：源端 `GET /api/logs?limit=200`，目标端 `GET /api/target/logs?limit=200`（仅回环，最多 500 条）。
- 激活前备份（目标端只读复制，不写活动 DSH）：
  - 目标端界面“创建激活前备份”按钮 / `POST /api/target/activation/backup`（仅回环、JSON），要求目标 DSH 进程数为 0。
  - 备份到 `<目标状态目录>/activation-backups/dsh-<时间戳>/`，包含 `sessions/`、`attachments/`、`storages/workspace.json` 与 `profiles/<profile>/`；按名称排除 `.credentials*`、`.env*`、`Cookies`，不复制 `lan-migration`、`cache` 等其他目录。仅备份激活会替换的目标活动数据，不含凭据与 Cookie。
  - 备份记录写入 `activation-backup.json`（时间、备份名、Profile 名、各类别文件数/字节数、总文件数/总字节数、排除类别）；目标端状态接口返回 `activationBackup`，目标面板状态变化与用户操作写入运行日志。
- 热备目录配置（两端可查看、进入热备流程前可配置）：
  - 目录配置文件为 `<状态目录>/paths.json`（模式 `dsh-warm-standby/paths@1`，`paths` 对象按键保存绝对路径；留空/删除键恢复默认）。状态目录本身仍由 `--state-dir` / `DSH_STANDBY_STATE_DIR` / 默认本机应用数据目录决定。
  - 源端键：`logsDir`（默认 `<状态目录>/logs`）。目标端键：`stagingDir`（默认 `--staging-dir` 或 `<状态目录>/staging`）、`stagingBatchesDir`、`logsDir`、`profileStagingDir`、`workspaceFilesStagingDir`、`activationPreviewDir`、`activationBackupsDir`。
  - 校验：目录必须为绝对路径、不能是盘符根、不能相同或互相包含（按大小写不敏感的路径包含判断）；`stagingDir` 的命令行/环境覆盖优先于配置文件。修改后需重启对应端应用生效，已有数据不会自动迁移（日志、暂存、对象库、预览、备份仍留在旧目录），因此建议在进入热备流程前配置。
  - API：源端 `GET/POST /api/storage`，目标端 `GET/POST /api/target/storage`（仅回环；POST 需 JSON `{paths:{key:absolutePath}}`，返回 `restartRequired:true` 与新解析结果）；源端/目标端界面均新增“热备目录配置”卡片列出当前生效目录、来源（默认/配置文件/命令行）与是否存在，并可编辑保存。
- 激活准备与确认（不执行切换）：
  - 源端 `POST /api/activation/prepare`：要求源端 active、清单就绪；依次执行最终暂存同步、Profile 插件同步、工作区文件增量同步（按已保存的 `selectedOptionals`/`excludedWorkspaceIds`），重新生成工作区文件清单指纹并调用目标端只读预检。
  - 目标预检无阻断项时，写入源端状态目录的 `activation-confirmation.json`（模式 `dsh-warm-standby/activation-confirmation@1`），含确认 ID、生成/过期时间（默认 15 分钟、上限 60 分钟）、源/目标角色与代次、工作区文件/暂存/Profile 指纹及准备阶段同步统计；有阻断项时返回 409 `activation_prepare_blocked` 且不生成确认。
  - `GET /api/activation/confirmation` 返回最近确认记录及 `valid` / `expired`；源端界面“执行激活准备（最终同步）”按钮调用准备并显示确认信息。
  - 激活准备**不会停源、不会写目标活动 DSH、不会翻转所有权**；确认仅代表准备时点状态，真正切换由激活执行器按后述流程执行。准备与结果写入源端运行日志（`activation.prepare`）。
- 目标工作区文件写入计划（目标端只读比较，不写目标文件）：
  - 目标端 `POST /api/target/workspace-files/plan`（仅回环、JSON）读取已提交的工作区文件暂存清单、路径映射与对象库，对每个映射目标目录比较清单内文件：不存在→新增；大小不同或同大小哈希不同→覆盖（估算需备份的现有字节）；大小与 SHA-256 相同→保持不变。
  - 检查缺失暂存对象（`workspace_files_object_missing`）、映射不可用（`workspace_files_mapping_unresolved`）、目标根目录缺失（`workspace_files_target_root_missing`）、目标路径为目录等冲突（`workspace_files_target_conflict`）以及路径越界；不扫描、不删除目标目录中不在源端清单里的文件。
  - 返回每工作区与总计的新增/覆盖/不变文件数与字节数；目标端界面“写入目标工作区文件”卡片显示计划与阻断项。此步只读；真正写入与覆盖前备份由下一步“写入目标工作区文件”完成。已由路径映射排除的工作区不参与计划与写入（会单独列出），也不应阻断；写入计划阻断时会附带具体原因。
- 目标工作区文件写入（激活写入阶段，目标端需显式确认）：
  - 目标端 `POST /api/target/workspace-files/apply`（仅回环、JSON 必须含 `confirm:true`）或界面“写入目标工作区文件（先备份覆盖项）”按钮（会再次弹出确认）。要求目标角色为 `standby/owner=source`、源端镜像为同代次 `fenced/owner=source` 且带 activationId（否则 `source_not_fenced`）、目标 DSH 进程数为 0、已有激活前备份（`activation-backup.json`）且写入计划无阻断项。
  - 按计划写入新增文件、覆盖变化文件；覆盖前把目标现有文件复制到 `<activationBackupsDir>/workspace-files/<运行时间>/<workspaceId>/<相对路径>`；每次写入先写临时文件再改名，写后校验大小与 SHA-256。任何写入/校验失败时回滚已应用的新增（删除）与覆盖（从备份恢复），并保留备份与失败信息。
  - 不删除目标目录中不在源端清单里的文件；执行记录写入 `workspace-files-apply-run.json` 并写目标端运行日志。此步只处理工作区文件；会话、附件与 `workspace.json` 由写入目标 DSH 数据步骤处理，所有权翻转由执行器后续步骤完成；目标 DSH 需由用户手动启动。
  - 仅写工作区文件后的返回准备阶段：目标端 `POST /api/target/workspace-files/rewind`（仅回环、JSON `confirm:true`）或界面“归档写入记录并返回准备阶段”按钮；当源端活动、目标端待命且同代次、目标 DSH 已停止且只有工作区文件写入记录时，目标端页面顶部警告横幅也会显示同一入口，避免入口只藏在下方写入卡片中。仅当目标端为 `standby/owner=source`、源端镜像为同代次 `active/owner=source`、目标 DSH 进程数为 0、存在 `workspace-files-apply-run.json` 且不存在 `activation-apply-run.json` 时可用。`src/workspace-files-apply.js` 的 `archiveWorkspaceFilesApplyRecord` 把写入记录原样移动到 `<目标状态目录>/activation-resets/<时间戳>-<随机后缀>/workspace-files-apply-run.json`，并写 `reset.json` 摘要；不删除激活备份、工作区覆盖前备份或目标文件，也不恢复已写入的目标工作区文件。归档成功后阶段锁依据消失，源端推送/激活准备/自动同步重新解锁；自动同步是否实际接管仍取决于两端开关，且只刷新目标暂存，不写目标活动工作区。操作进度 key 为 `target-workspace-files-rewind`，活动日志为 `workspace_files.rewind` / `workspace_files.rewind_failed`。
- 写入目标 DSH 数据（激活写入阶段，目标端需显式确认，不会启动 DSH 或翻转角色）：
  - 目标端 `POST /api/target/activation/apply`（仅回环、JSON 必须含 `confirm:true`）或界面“写入目标 DSH 数据（会话/附件/workspace.json）”按钮（再次弹窗确认）。要求目标角色 `standby/owner=source`、源端镜像为同代次 `fenced/owner=source` 且带 activationId（否则 `source_not_fenced`）、存在 `workspace-files-apply-run.json`（否则 `workspace_files_apply_required`）、目标 DSH 进程数 0、已有激活前备份、暂存清单与映射可用且会话对齐无阻断。
  - 先在接收端状态目录 `activation-apply/<运行>/prepared` 构建完整新数据：按会话对齐计划改写 cwd/嵌套 path 并写入目标存储分组目录（跳过未挂接历史会话与已排除工作区会话）、复制暂存 attachments、按映射与排除重写 workspace.json 并清理 global 引用；全部分支校验后再切换到目标活动 `.dsh`。
  - 切换时把目标现有 `sessions/`、`attachments/`、`storages/workspace.json` 移到 `activation-apply/<运行>/old/` 后放入新数据（支持同卷改名，跨卷时复制）；失败时尝试恢复旧数据。成功写 `activation-apply-run.json` 并记录日志。该步仍不会启动目标 DSH、不会翻转角色、不会启动目标工作区文件的应用（工作区文件需先由目标工作区文件写入步骤处理）。
  - 会话标题投影回填：完成会话/附件/`workspace.json` 切换后，从改写后的会话日志折叠 `session/title`、blank 与 lastPromptAt，并按 DSH 0.4.1 的 `session_projcache` v7 JSON 记录格式写入 `<目标 DSH 数据目录>/storages/session_projcache/sessions/<会话ID>.json`，使冷会话列表和侧栏显示真实标题而不是“未命名”。已有目标投影缓存先备份到 `activation-apply/<运行>/old/session-projcache`；缓存写入为 best-effort，不修改会话日志，失败不阻断已完成的数据切换。分叉会话必须能从日志的 `session/end-seed { inherited: true }` 标记确定继承边界，否则跳过缓存写入。
  - 标题投影维护 CLI：`node src/backfill-projections.js --confirm --dsh-home <目录>` 扫描持久化会话，只对缺失投影缓存的会话折叠标题与列表元数据，已有缓存不覆盖，要求 DSH 进程数为 0。
  - 目标端备份占用与清理（`src/backup-inventory.js`）：`GET /api/target/backups` 只读遍历 `activation-backups`（`dsh-*`、`profile-*`、`workspace-files/*`）与 `activation-apply/*`，返回每项 `kind`/`name`/`label`/`createdAt`/`modifiedAt`/`files`/`bytes`/`references`/`status`（`current`/`archived`/`unreferenced`）与按状态/类别的汇总；不包含 `staging`、`workspace-files-staging`、`activation-preview` 或 `role-failback` 归档记录本身。引用来源为当前记录（`activation-backup.json`、`activation-apply-run.json`、`workspace-files-apply-run.json`、`profile-installation.json`）与 `role-failback/*/` 归档记录。`POST /api/target/backups/cleanup` 需 JSON `confirm:true` 与明确的 `targets:[{kind,name}]`；重新盘点后拒绝当前引用（409 `backup_cleanup_current_reference`）、归档引用未明确确认（409 `backup_cleanup_archived_reference`）及不存在/非法条目；删除前校验条目为真实目录，逐项执行永久删除并记录 `backup.cleanup`/`backup.cleanup_failed` 活动日志。目标端界面“备份占用与清理（目标端）”卡片展示总占用、当前引用/仅历史归档引用/未被引用/已选择统计与逐项大小、时间、文件和引用来源；当前引用项不可勾选，清理前弹出确认并列出条目与归档警告，不会自动清理。
- 所有权翻转（两端角色协议）：
  - 源端 `POST /api/activation/fence`：要求存在未过期的激活确认；将源端角色写为 `fenced`（owner=source，同代次，activationId=确认 ID）；幂等。之后源端 `active` 检查会拒绝同步/预检等写入类操作。**该单步只修改本机源端角色，不向目标端发送请求、不写目标工作区/暂存、不翻转所有权**；目标端写入与所有权翻转由后续“单步：完成所有权翻转”或完整激活器执行。源端界面有“单步：进入写栅栏”按钮与明确提示；进入写栅栏后该按钮立即显示“已在写栅栏”并禁用，不再等到翻转完成后才失效。
  - 源端 `POST /api/activation/cancel-fence`（JSON `{"confirm":true}`）：通用的“取消写栅栏（恢复活动源端）”。要求本机源端为 `fenced/owner=source` 且 activationId 非空；经加密链路 `activation-fence-cancel`（`/api/link/activation/cancel-fence`）由目标端实时核对：源端为写栅栏角色且 activationId/代次匹配、目标端为同代次 `standby/owner=source`、`evaluateRolePair` 通过、`readTargetFlowArtifacts` 显示没有 `workspace-files-apply-run.json` 与 `activation-apply-run.json` 写入记录、目标 DSH 进程数为 0（注入的 `systemProbe` 或 `probeTargetSystem`）。通过后源端清除 `activation-confirmation.json`、把本机写为 `active/owner=source`（代次不变、activationId 清空），并 best-effort 在匹配的激活运行记录上标注 `fenceCancelledAt`/`fenceCancelledReason=manual-cancel`、刷新目标端源角色镜像。任何检查失败源端保持写栅栏且不修改目标端；目标端已有写入记录返回 `activation_fence_cancel_target_applied`，目标 DSH 运行返回 `activation_fence_cancel_target_dsh_running`，目标非待命返回 `activation_fence_cancel_target_not_standby`。源端界面在写栅栏状态下显示“取消写栅栏（恢复活动源端）”，并提供明确确认提示与失败原因；已有目标写入记录（包括“仅写入”完成后）不能取消，应继续完成所有权翻转或走正式回切/恢复。
  - 源端 `POST /api/activation/claim`：要求源端已为该激活确认进入 fenced；先把源端写为 `fenced/owner=target/代次+1`，再通过加密链路调用目标端 `activation-claim`（`/api/link/activation/claim`）：目标端必须为 `standby/owner=source` 且代次等于源端当前代次、激活备份存在、`workspace-files-apply-run.json` 与 `activation-apply-run.json` 均存在且 schema 正确、目标 DSH 进程数为 0；通过后目标端写为 `active/owner=target/代次+1/activationId`。目标声明失败时源端恢复原 fenced/owner=source 状态，目标保持 standby，不产生双写者。源端界面有“完成所有权翻转”按钮（需源端 fenced 且已有确认）。
  - 成功后两端角色对满足 `evaluateRolePair`：源端 fenced/owner=target，目标端 active/owner=target，同代次。目标端仍不会自动启动 DSH；需要在目标交互式桌面启动目标 DSH。源端在此之后不应再运行 DSH 写入。
- 角色回切（故障恢复，独立 CLI）：
  - 源端 `src/failback.js --confirm`（可加 `--state-dir`、`--peer-url`、`--link-key-file`）：要求源端为 `fenced/owner=target`、目标端为 `active/owner=target`、两端 activationId 与代次一致，且目标端 DSH 进程数为 0。
  - 顺序：源端写入回切中间态 `fenced/owner=source/代次+1` → 经加密链路让目标端归档旧激活备份与工作区/DSH apply 记录并降级为 `standby/owner=source/代次+1` → 源端写入 `active/owner=source/代次+1`。目标端降级失败时源端恢复原 fenced/owner=target 状态。
  - 目标端旧记录移动到 `<目标状态目录>/role-failback/<时间戳>/`；之后再次激活需重新创建目标端激活前备份并重新 apply。目标端已写入的工作区/DSH 数据不会自动恢复；回切不会停止或启动任何 DSH。回切后源端重新成为活动写者，可继续本地工作。
- 激活执行器（单一受控流程与独立 CLI）：
  - 源端 `POST /api/activation/execute`（JSON 必须含 `confirm:true`；可选 `writeOnly:true`）与 `GET /api/activation/run`；源端界面 06 阶段“激活执行器与所有权翻转”卡片支持一键完整执行，也保留“仅写入目标数据（不翻转所有权）”、“单步：进入写栅栏”和“单步：完成所有权翻转”。
  - 顺序：校验确认与源端角色 → 确认目标端待命角色与连接 →（启用 `--stop-source` 时停止并确认源端 DSH 进程数为 0；未启用时要求源端已停止）→ 源端写栅栏 → 经加密链路让目标端写入工作区文件 → 目标端写入目标 DSH 数据 → 所有权翻转（目标端 active，代次 +1）。目标端新增链路端点 `/api/link/activation/apply-workspace-files` 与 `/api/link/activation/apply-dsh-data`，要求 `confirm:true`、源端处于 `fenced/owner=source` 且 activationId 与代次一致、目标端处于 `standby/owner=source`、目标端已有激活备份且目标 DSH 进程数为 0。
  - 每步状态与结果写入源端 `<状态目录>/activation-run.json`，并用 `activation-run.lock` 防止并发；失败即停止并记录失败步骤。目标写入失败保留源端 `fenced/owner=source`，目标接管失败恢复源端原 fenced 状态。界面执行器不会自动停源；独立 CLI 仅在显式 `--stop-source` 时停源；执行器都不会启动目标 DSH。
  - 独立 CLI：`node src/activate.js --confirm`（可加 `--state-dir`、`--peer-url`、`--link-key-file`；可选 `--stop-source`），用于源端应用可能随 DSH 停止而退出的场景。默认要求源端 DSH 已停止；启用 `--stop-source` 后，会在目标端待命检查通过之后先检查源端写入是否安静，再调用 PowerShell 关闭/终止本机所有 DeepSeek Harness 进程并等待进程数为 0，然后进入写栅栏。停源前会检测执行器是否位于 DSH 进程树内；若无法确认独立或位于其中，则拒绝启用自动停源。
  - 源端写入安静检查（排空）：启用 `--stop-source` 时默认观察源端 DSH 的 `sessions/attachments/storages` 元数据 5 秒（`--drain-ms`，可用 `--drain-ms 0` 显式跳过；`--drain-timeout-ms` 默认 60000；`--dsh-home` 或 `DSH_STANDBY_DSH_HOME`/`DSH_HOME`/`~/.dsh` 指定 DSH 数据目录）。只统计文件名/大小/mtime，不读取 DSH 内容、不扫描项目工作区；安静窗口内出现变化会重置计时，超时仍不安静则在停源前中止并保持源端 active。该检查是启发式保护，不能替代确认没有正在写入的 Agent/定时任务。
  - 无论是否自动停源，都仍要求激活确认有效，且不会自动启动目标 DSH。执行器已实现并测试；自动停源仅在独立 CLI 显式 `--stop-source` 时可用。
  - 仅写入模式（`writeOnly:true`，独立 CLI 为 `--write-only`）：按序校验确认与目标待命、确认源端 DSH 已停止、进入源端写栅栏、写入目标工作区文件与目标 DSH 数据，然后在所有权翻转前停止；不会调用所有权翻转接口，不会启动目标 DSH。完成后源端保持 `fenced/owner=source`，目标端保持 `standby`，运行记录标记 `mode=write-only`、`ownershipFlipped=false`。确认窗口仍有效时可继续点击“单步：完成所有权翻转”完成拆分后的第二步。
  - 写栅栏失败恢复（`POST /api/activation/release-fence`，JSON `{"confirm":true}`）：仅当源端 `fenced/owner=source`、最近一次激活在目标工作区文件写入计划阶段失败（`workspace_files_apply_plan_blocked`，未写入任何目标文件）、运行记录的 activationId 与本机写栅栏匹配、目标端实时确认为同一代次 `standby/owner=source` 且双端角色校验通过时，允许把源端恢复为 `active/owner=source`（代次不变、activationId 清空），并在失败运行记录写入 `fenceReleasedAt`；不修改目标端数据或所有权。其他失败不适用。界面只在满足条件时显示“解除源端写栅栏（未写入目标文件）”。
  - 目标端独立界面的“写入目标工作区文件”和“写入目标 DSH 数据”按钮只执行各自的写入步骤，不会让源端进入写栅栏、不会写另一个类别，也不会翻转所有权。两者都由阶段锁硬门禁：源端镜像必须为同代次 `fenced/owner=source` 且带 activationId、目标端为 `standby/owner=source`、目标 DSH 进程数为 0；DSH 数据写入还要求存在 `workspace-files-apply-run.json`。源端仍活动、代次不一致或目标非待命时按钮禁用，直接调用接口返回 `source_not_fenced` / `role_state_blocked` / `workspace_files_apply_required`。正常流程推荐由源端激活器的“仅写入目标数据（不翻转所有权）”统一执行两步写入。两端操作按钮都补充了悬停说明或按钮旁用途说明。
- 业务工作区文件盘点、完整镜像热备与暂存同步：
  - 源端 `POST /api/workspace-files/plan`（JSON 对象，可带 `selectedOptionals` / `excludedWorkspaceIds`）只读扫描各工作区的文件元数据，不读取文件内容、不传输文件；源端界面“盘点工作区文件”按钮显示工作量、跳过项和可选 `_work` 目录。
  - 完整镜像策略 `warm-standby-full-mirror-v3`：纳入所有普通文件，包括 `.git` 目录、被 `.gitignore` 忽略的依赖（`node_modules`、`.venv`/`venv`）、构建产物、缓存、临时目录、`.env*` 等凭据/私钥与 `local.properties` 等本地配置。仅跳过符号链接/目录联接与特殊文件，不跟随重解析点。**目标端将保存与源端相同的普通文件（包括明文凭据和私钥）**，两端必须处在同一信任边界内；不承诺恢复被跳过的符号链接/联接。
  - 仅顶层 `_work` 目录标记为可选（`defaultSelected:false`），默认不计入，需在盘点卡片中显式勾选（键为 `工作区ID::目录名`）；其他大目录不再默认跳过。盘点结果显示默认纳入与可选目录的文件数/字节数。安全上限默认 2,000,000 个文件，超出标记 `fileLimitExceeded`。
  - 完整镜像可能包含大量依赖、缓存、构建产物和本地工具链；可在大目录盘点后自行决定是否纳入顶层 `_work`。被排除的工作区、未勾选的 `_work` 及其文件不会进入目标端。
  - 工作区文件暂存同步：源端 `POST /api/workspace-files/sync`（JSON 可带 `selectedOptionals` / `excludedWorkspaceIds`，界面“同步工作区文件到目标暂存”按钮使用当前勾选）通过加密链路把选中文件按内容寻址对象分块传输到目标端 `<目标状态目录>/workspace-files-staging`，逐对象核对大小与 SHA-256 后提交；同时写出 `workspace-files-staging-state.json`（含工作区文件清单与摘要）。重复内容只存一份；后续同步按对象复用未变化文件，只上传新增/变化对象，并清理未被当前清单引用的旧对象。接收端把上传会话清单缓存到内存，避免每个分块重复解析大清单；提交时校验全部对象并清理缓存。接收端再次校验相对路径，接受被 `.gitignore` 忽略的普通路径，但仍拒绝路径穿越、绝对路径、盘符与非法路径段；工作区文件清单上限 200000 条、32 MiB，加密链路单次请求体默认上限 64 MiB。只写接收端状态目录，不写目标活动工作区或活动 DSH。
  - 预检接入：源端把最近一次 `selectedOptionals` / `excludedWorkspaceIds` 保存到 `<源状态目录>/workspace-files-selection.json`；激活预检时按当前勾选与文件内容重新生成工作区文件清单（会读取并哈希选中文件），把不含时间戳的清单指纹传给目标端；目标端比较暂存清单指纹：一致则不再报 `workspace_files_not_synced`，不一致/未同步仍阻断；提示会明确指出源端“推送工作区文件到目标暂存”入口，以及仅写工作区文件状态下先由目标端归档写入记录返回准备阶段的路径。自动同步只刷新目标暂存，不写目标活动工作区。源端界面预检显示“工作区文件 已暂存/未同步或有变化”标签。
  - 目标工作区文件写入（写入映射的目标目录、覆盖前备份、校验与失败回滚）和写入目标 DSH 数据已实现；目标目录中不在源端清单里的文件不会被删除。受控激活执行器已接入单一编排与独立 CLI（可选停源）；应用不会自动启动目标 DSH。

## 界面路线

项目采用**独立应用的本地 Web 界面**：本机 Node 服务提供 API 与静态前端，浏览器打开回环地址使用。同步状态、写栅栏和激活操作都在这一 Web 界面中呈现；目标端也运行同一应用的接收服务并提供自己的本机回环状态界面，但不需要启动 DSH。首次部署与历史终端重新配对提供仅回环的配对向导（`public/onboarding.*`），由单桌面入口打开。当前不提供 Electron 桌面壳、托盘或安装包；桌面入口是一个调用 Node 的快捷方式和配对/启动器，命令行入口见 [README](../README.md) 与 [运维指南](OPERATIONS.md)。

两端界面顶部是**双端时序**：分源端、目标端两条泳道，只显示该端参与的阶段（源端 01/02/03/05/06，目标端 01/03/04/05/06/07），已推进阶段标记为完成；当前阶段只在所属端泳道高亮，并在头部显示当前阶段与归属（源端/目标端/双端）。

两端顶部“当前阶段”使用同一份事实源：目标端统一根据源端/目标端角色、暂存是否存在、激活前备份是否存在、工作区文件/目标 DSH 数据 apply 运行记录计算阶段；源端通过加密 ping 获取该阶段，目标端界面读取目标端状态中的同一计算结果。目标端同时保存最近一次看到的源端角色摘要（仅角色状态，不含 DSH 内容），因此不会因源端看预检/确认、目标端看备份/apply 记录而出现源端 04、目标端 05 的不一致。

页面下方“流程总览（01–07 阶段）”卡片同样按源端/目标端双泳道展示所有阶段、状态与说明，阶段编号与顶部和栏目徽标一致。顶部流程步骤与底部总览阶段都是按钮：点击后平滑滚动到本页对应阶段的栏目（本页没有该阶段栏目时定位到流程总览卡片），并短暂高亮目标栏目；页面右侧固定“↑ 顶部”按钮用于返回页面顶部。所有栏目标题都带所属流程阶段的编号徽标（如 `01` 本机 DSH 环境），页面卡片按 01→07 升序排列。所有栏目卡片默认展开，标题右侧有“收起/展开”按钮，折叠状态在当前页面生命周期内保持（刷新页面恢复默认展开）。

## 运行

需要 Node.js 22.15 或更新版本。

单桌面入口（已有 `setup.json` 时启动对应角色；否则进入配对向导）：

```powershell
node src/launcher.js --state-dir <状态目录>
node src/launcher.js --pair-existing --state-dir <历史终端状态目录>
```

也可以用 `node src/cli.js setup ...` 调用同一入口。`--help` 列出全部选项。

```powershell
node src/main.js
```

默认地址为 `http://127.0.0.1:43160`。可用选项：

```text
--port <端口>          默认 43160，也可用 DSH_STANDBY_PORT
--host <地址>          只允许 127.0.0.1 / localhost / ::1
--dsh-home <目录>      默认 DSH_HOME 或 ~/.dsh
--dsh-executable <文件> DSH 可执行文件（DSH 停止时也能解析版本；默认读取 DSH_NODE_EXECUTABLE/DSH_EXECUTABLE 或运行进程）
--profile <名称>       默认 DSH_PROFILE 或 desktop
--profile-dir <目录>   显式指定 profile 目录
--state-dir <目录>     应用状态与基线目录（默认 DSH_STANDBY_STATE_DIR 或本机应用数据目录）
--peer-url <地址>      目标接收端地址，例如 http://target:43170（默认 DSH_STANDBY_PEER_URL）
--link-key-file <文件> 与目标接收端共享的连接密钥文件（默认 <状态目录>/link-key.txt 或 DSH_STANDBY_LINK_KEY_FILE）
```

应用从环境读取 `DSH_HOME`、`DSH_PROFILE`、`DSH_PROFILE_DIR`、`DSH_NODE_EXECUTABLE`；源端还支持 `--dsh-executable <文件>`，用于在 DSH 停止、无法从运行进程发现可执行文件时读取版本。DSH 版本优先使用 `DSH_VERSION`，否则读取可执行文件版本。源端界面只监听本机回环地址。

在激活确认有效的前提下，可从独立终端运行激活器。默认要求源端 DSH 已停止；也可以显式启用 `--stop-source` 由独立执行器停源（必须从不受源端 DSH 管理的独立终端运行，否则会被拒绝）：

```powershell
node src/activate.js --confirm --state-dir <源端状态目录> --peer-url <目标接收端地址> --link-key-file <密钥文件>
```

需要由执行器停源时，在上述命令中加 `--stop-source`。执行器不会自动启动目标 DSH。

未显式传入的目录、目标地址与密钥沿用 `DSH_STANDBY_STATE_DIR`、`DSH_STANDBY_PEER_URL`、`DSH_STANDBY_LINK_KEY_FILE` 或默认值。

隔离端到端演练（不需要真实 DSH 目录或真实工作区）：

```powershell
npm run test:activation-e2e
```

该演练在系统临时目录中创建源端状态、激活确认、目标端状态、合成 DSH 会话/附件/workspace.json 与目标工作区，启用真实的加密链路和目标写入分支，源端/目标端 DSH 进程探针注入为 0，不读取或写入真实 DSH 数据与真实工作区，也不启动 DSH。它覆盖激活确认、写栅栏、目标端写入工作区文件、写入目标 DSH 数据、所有权翻转与激活运行记录。真实 DSH 的启动与启动后界面验证不在该演练范围内。

生成连接密钥（不会打印密钥内容）：

```powershell
node src/link-keygen.js <密钥文件路径>
```

目标接收端（将密钥文件安全复制到目标机后运行；`--host` 依实际监听网卡设置）：

```powershell
node src/receiver-main.js --host 0.0.0.0 --port 43170 --state-dir <目标状态目录> --staging-dir <目标暂存根> --link-key-file <密钥文件>
```

源端启用目标暂存同步（目标地址和密钥文件需与接收端一致）：

```powershell
node src/main.js --peer-url http://<目标地址>:43170 --link-key-file <密钥文件>
```

接收端默认只监听 `127.0.0.1`，跨机运行必须显式设置 `--host`。目标暂存目录默认是 `<目标状态目录>/staging`，应在活动 DSH 数据目录之外。

接收端同时会启动目标端本机界面，默认地址 `http://127.0.0.1:43171/`，只监听本机回环地址。可用 `--ui-port` 调整端口、用 `--ui-host` 指定回环地址，或用 `--no-ui` 关闭界面；对外加密接收端口由 `--host` 与 `--port` 单独控制，两者互不影响。

目标接收端可额外传入 `--dsh-home <目录>` 与 `--dsh-executable <文件>`（或 `DSH_STANDBY_TARGET_DSH_HOME` / `DSH_STANDBY_TARGET_DSH_EXECUTABLE`），用于激活预检中的 Profile、版本与路径检查；未配置时预检会报告阻断项。接收端除暂存外，还可经加密链路响应预检、Profile 安装、工作区文件与写入目标 DSH 数据、所有权声明与回切；不会自动启动 DSH。

目标端路径映射保存在 `<目标状态目录>/path-mapping.json`。在目标端界面 `http://127.0.0.1:43171/mapping` 查看“本机目标路径”输入框，默认已预填源端原路径，可只修改盘符或目录前缀；保存后重新在源端运行“运行激活预检”。保存映射后页面会显示 `workspace.json` 映射重写预览是否就绪（例如 8/8 个工作区路径可重写）。配置为可修改的 JSON 文件，目标路径留空时若目标端存在相同源路径则按同路径处理。

## 测试

```powershell
node --test
```

测试只使用临时 DSH 夹具或合成帧/附件，不读取真实会话内容，不修改真实 DSH 数据。当前覆盖环境检测、Zstd 帧结构/撕裂尾/首帧 header、附件哈希与别名、完整清单、基线读写、会话追加/替换/尾部增长/删除、附件与工作区/Profile 差异、基线与增量 HTTP API、加密链路、首次暂存、追加帧同步、别名/workspace 更新、目标内容篡改拒绝、源端暂存 API、目标端界面的只读/回环/Host 校验、角色状态与写栅栏校验（含目标角色非待命与源端隔离时拒绝同步）、路径映射配置的保存/手改/校验/解析与预填、映射排除（`excluded` 模式、`excludedWorkspaceIds` 保存/回读、workspace 注册表移除与 global 引用清理、默认工作区/全部排除阻断）、`workspace.json` 映射重写及哈希校验、会话 cwd/嵌套 path 改写与会话分组编码/对齐规划、同名工作区不合并、未挂接历史会话默认排除与父子关系阻断、已排除工作区会话跳过、会话改写预览任务的改写/分组移动/孤儿跳过/并发拒绝/失败清理与 HTTP 门禁、Profile 安全投影与排除（旧插件/配置/凭据/本地元数据）、分块暂存/哈希校验/路径穿越与排除插件拒绝/加密链路级 Profile 同步、已暂存 Profile 预检判定、活动 Profile 备份与安装/旧插件移除/配置保留/安装哈希校验/DSH 运行拒绝、激活前备份内容/凭据排除/DSH 运行拒绝、激活确认记录/有效期/过期判断、工作区文件落盘只读计划（新增/覆盖/不变/缺失对象/映射缺失/目标根缺失/目标冲突）、目标工作区文件写入（确认要求/DSH 停止/备份缺失拒绝/覆盖前备份/新增与覆盖写入/写后哈希校验/重复应用无操作/目标独有文件保留）、写入目标 DSH 数据（会话改写/分组移动/排除孤儿与已排除工作区会话/attachments 复制/workspace.json 重写与 global 清理/旧数据移到 old/失败恢复/确认、DSH 运行、备份缺失与会话阻断拒绝）、所有权翻转（源端写栅栏/幂等、目标声明 active 代次+1、两端角色对有效、目标声明失败恢复源端 fenced、DSH 运行/代次不符/应用步骤缺失拒绝）、激活执行器（确认要求/源端 DSH 停止/目标待命检查/可选停源成功与失败/写入安静检查通过与非安静中止/写栅栏与目标链路写入顺序/目标写入失败保留栅栏/接管失败恢复源端栅栏/断点重试/并发锁保持旧记录）与隔离端到端演练（临时目录、真实加密链路、完整写入与所有权翻转、角色对与运行记录校验）及加密链路目标写入入口（确认、源端写栅栏、代次一致、拒绝时目标文件不变）、停源控制（结果归一化/超时与失败拒绝/进程树检测）、流程阶段统一计算与源端角色镜像、源端安静窗口（稳定/持续变化/跳过）与元数据快照、热备目录默认列表/配置保存/重载/绝对路径与盘符根拒绝/重叠拒绝/命令行优先级/清除恢复默认、日志脱敏与轮转/操作与状态记录、工作区文件完整镜像（含被 `.gitignore` 忽略的依赖/构建/缓存/凭据与 `.git`）、仅跳过重解析点与特殊文件、`_work` 可选与勾选统计、工作区文件内容寻址对象同步/重复内容去重/二次同步复用/变化对象替换与旧对象清理/上传会话清单内存缓存与提交后清理/路径穿越拒绝/对象篡改检测/断点复用对象入库/空对象/加密链路级同步、工作区文件清单指纹稳定性与选择持久化、已暂存工作区文件预检指纹匹配判定、凭据类别/Provider 盘点与默认关闭策略，以及目标端 Profile/工作区映射/会话对齐/业务文件阻断项的激活预检和界面双端时序/流程阶段徽标/顺序/跳转按钮/返回顶部断言。配对与单入口部分使用内存发现总线和 UDP 回环传输，覆盖临时密钥协商/验证码、邀请与消息篡改拒绝、广播过期与手动重启、多候选与角色不匹配、双端接受/拒绝/取消/超时、全新↔全新与历史↔全新/全新的代次继承和阻断规则、重新配对不提前覆盖旧配置、launcher 正常启动与历史终端模式、桌面快捷方式（含可选重新配对入口）生成，以及向导页面的真实浏览器断言。源端 `--dsh-executable` 的回归测试验证了源端配对保存可执行文件、launch spec 传递参数，以及主 CLI 在不依赖运行中 DSH 的情况下解析版本且不产生 `dsh_version_unresolved`。

自动同步与目标启动闸门部分另覆盖 DSH 会话日志回合/后台作业生命周期（含思考/长命令期间不写盘的忙碌、后台作业跨回合、残缺尾帧、损坏日志、24 小时陈旧过滤）、安静窗口与分部位增量、两端开关、目标端拒绝自动批次、源端心跳、目标闸门两次连续确认及不通过告警和双进程端到端演练；目标端备份部分覆盖占用盘点、当前引用保护、归档引用确认、未引用项清理、非法/越界目标拒绝与清理 API。新增服务器/界面测试覆盖自定义暂存目录下的会话路径改写预览与进度、阶段锁逐动作计算、源端和目标端接口门禁、目标接收端入站同步拒绝、自动同步阶段锁暂停与恢复，以及目标端写入/备份进度操作；还覆盖仅写工作区文件记录的归档返回、备份保留、目标文件不回退、目标 DSH 停止/未写 DSH 数据门禁与阶段锁解除；并覆盖目标端直接写工作区/DSH 数据要求同代次源端写栅栏、DSH 写入前必须有工作区写入记录，以及启动闸门把目标非活动写者和源端未写栅栏列为阻断。上述测试不验证 DSH 客户端中的多产物交付区域显示；该显示问题仍未由本应用解决。

## 当前明确未实现

- 自动启动目标 DSH，以及由应用自动验证目标 DSH 启动后的会话与工作区界面；启动目标 DSH 始终由用户在目标交互式桌面手动完成
- DSH 客户端在热备重建/切换会话后的多产物交付区域显示问题（未由本应用解决）：应用只同步与改写会话、附件和工作区数据，不修改 DSH 客户端会话视图，也不修复该显示问题；交付区域显示可能不完整，不能作为迁移完整性依据
- 正面识别 DSH 会话日志之外的独立进程/手工脚本活动，以及超过 24 小时仍未结算的陈旧 turn/job 的准确生命周期（当前按 24 小时阈值忽略）；阻止或强制终止目标 DSH 的桌面外部启动（启动闸门只能检测后判定与告警，不能拦截，也不会终止 DSH）
- 界面执行器自动停源；只有独立 CLI 显式传入 `--stop-source` 时才会停源。设置 `--drain-ms 0` 会跳过写入安静检查
- Profile 配置同步（当前只暂存并安装插件投影，`cordis.yml`/`cordis.patch.yml` 等配置未同步）
- 可信的同账号身份验证、双端凭据同步确认界面，以及模型 API Key / IM 机器人凭据的实际同步（当前默认关闭且不可用；DeepSeek 登录 grant 永不同步）
- 未挂接历史会话或已排除工作区会话的“额外路径映射/显式纳入”入口（当前只有默认排除；源端无自动删除操作）
- 目标暂存中孤立附件规范对象的垃圾回收
- 目标目录中不在源端清单里的文件的自动清理；目标工作区文件写入成功后手工恢复旧数据的自动化入口
- 跨平台运行验证（当前以 Windows 与 PowerShell 为主）、桌面安装包与托盘
- 自动化测试中的真实跨物理设备局域网配对（当前用内存发现总线与 UDP 回环验证发现/协议/启动器路径；实机广播与防火墙需按运维指南手动验证）
- WinRM 安装/调试流程（不属于同步依赖）

后续可改进方向：目标 DSH 启动后的可用性验证、Profile 配置同步、可选的凭据逐项同步、孤立对象清理与更完整的跨平台支持。任何真实激活或停源操作仍需操作者显式确认。

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
