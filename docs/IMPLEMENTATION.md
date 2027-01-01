# 实现细节

当前版本 **0.4.4 预览版**。本文件说明对称主备实现的模块边界、主要校验、测试覆盖与已知限制。完整架构见 [架构说明](ARCHITECTURE.md)，操作步骤见 [运维指南](OPERATIONS.md)。

## 运行时入口

`src/node-main.js` 在每个已配对节点上启动：

- `createNodeConsole()`（`src/console-server.js`）：回环控制台与 API、状态聚合、自动同步、最终同步与提升发起。
- `createReceiverServer()`（`src/receiver-server.js`）：加密链路接收代理、快照、待命端操作与提升提交。
- `createStandbyGuard()`（`src/standby-guard.js`）：本机 DSH 进程探测与待命端运行告警。

启动时读取 `setup.json` 与 `relationship.json`；若关系文件缺失，可对干净的旧 `role-state.json`（源端 active / 目标端 standby，同代次）做一次性迁移，得到相同的 `relationshipId`（由双端设备标识推导）与 `epoch=旧 generation`。其他旧状态不自动迁移。

## 关系与提升

`src/relationship.js` 是关系状态的唯一实现：

- `createInitialRelationship`、`assertValidRelationship`：固定 `nodeId`、共享 `relationshipId`、`activeNodeId`、`epoch`、可选提升意图。
- `evaluateRelationshipPair`：同代次必须同 active；检测 `relationship_split_brain`、关系不匹配、非法提升意图；仅允许一种代次差——旧 active 持有匹配的提升意图而对端已提交 `toEpoch`。
- `createPromotionIntent` / `cancelPromotionIntent`：只有当前 active 可以写入/取消提升意图；意图固定 `fromNodeId=本机`、`toNodeId=对端`、`toEpoch=epoch+1`。
- `planRelationshipReconciliation` / `adoptPeerPromotion`：旧 active 采用对端已提交的提升结果；其他代次差拒绝。
- `acceptPromotion`：接收端提升门禁——本机待命、发送方 active、同关系同代次、意图 ID/目标/代次匹配、本机 DSH 进程数 0、待命端数据刷新新鲜。成功后写 `activeNodeId=本机, epoch+1, handover=null`。
- `completePromotionOnSender`：旧 active 校验对端结果后切换自身关系为待命。
- `evaluateStandbySender`：接收代理对普通写入的发送方门禁——发送方必须是固定对端、active、同关系同代次、且没有提升意图；本机必须待命。
- `migrateLegacyRoleState`：只迁移干净的 active/standby 旧状态；fenced/activating/owner 不一致等一律拒绝。

关系写入均为原子临时文件 + rename。节点每次控制操作前读取本机关系；接收代理在处理请求前对照发送方携带的关系摘要，并在检测到对端已完成提升时先采用该结果。

## 控制台 API（`console-server.js`）

- `GET /api/health`、`/api/status`、`/api/progress`、`/api/logs`、`/api/environment`、`/api/manifest`。
- `POST /api/sync/all`：手动同步 DSH + 工作区 + Profile 快照，并增量刷新待命端工作区、DSH 与 Profile 活动数据；进度共 5 步（快照 3 步 + 活动数据写入 2 步）。要求待命端 DSH 已停止。本机 DSH 已停止时会使用 `finalSyncWithRecord`，在同步前后校验活动签名并写入 `final-sync.json`，供随后提升快速复用。
- `GET/POST /api/auto-sync`、`POST /api/auto-sync/run`。
- `POST /api/staging/sync`、`/api/profile/sync`、`/api/workspace-files/plan`、`/api/workspace-files/sync`。
- `GET/PUT /api/standby/mapping`、`POST /api/standby/preview`、`/api/standby/backup`。
- `POST /api/standby/refresh/workspace-files`、`/api/standby/refresh/dsh-data`。
- `GET /api/standby/backups`、`POST /api/standby/backups/cleanup`。
- `POST /api/handover/orchestrate`：后台顺序执行最终同步、刷新待命端工作区/DSH（含 Profile）与提升；已新鲜的刷新部分直接跳过。若已有匹配当前数据签名的最终同步记录，先跳过最终同步；若待命端刷新也全部新鲜，则连刷新一并跳过，只做关系提升。这是精简控制台“提升待命节点为 active”调用的接口。`/api/handover/final-sync`、`/api/handover/promote`、`/api/handover/cancel` 与刷新/备份/预览接口仍保留用于维护/API 场景，但界面对应入口已隐藏。
- `GET /api/storage`（只读列出本机目录；配对后修改根目录由接口拒绝）。

所有控制接口先经 `requireLocalActive`：只有 `activeNodeId === nodeId` 的节点可执行；待命节点返回 `node_not_active`。`/api/status` 聚合本机关系、对端关系/快照/刷新/待命端 guard、本机 guard、自动同步、选择项、最终同步记录与阻塞项，并返回 `localStandby`（本机读取的、关系/epoch 匹配的 DSH/工作区/Profile 暂存状态及 `standby-refresh.json` 刷新新鲜度）。`canControl` 仅在 active、无提升意图且双端关系校验通过时为 true。

旧 `/api/baseline`、`/api/delta`、`/api/activation/*`、`/api/target/*` 端点已移除。控制台静态入口只提供新页面（`index.html` + `console.js`）。

前端显示约定（0.4.4 精简面板）：只保留角色/匹配状态、DSH/工作区/Profile 快照状态、“待命端活动数据”行、“立即同步”、操作进度、可折叠路径映射、“提升待命节点为 active”与可折叠活动日志。绿色“快照已同步”只表示暂存快照已生成；“待命端活动数据”由“立即同步”和提升的后台刷新写入，界面显示“已写入/待写入”。操作进度栏目始终显示，空闲时给出提示；页面轮询同时等待状态、进度和日志，刷新后仍在运行的后台操作会禁用同步/提升/取消按钮，避免重复请求触发 `handover_busy`。active 控制台显示 `peer.status`，standby 控制台显示自己的 `localStandby`，避免两端不一致。同步进度按步骤带会话数、文件数、上传大小（无上传显示“无变化/无新增上传”，不显示 0 B）；提升时最终同步不覆盖 5 步进度总数。路径映射与活动日志使用可折叠 `<details>` 且折叠状态在轮询刷新间保留；关键 kv 行、成功结果提示与已完成/失败进度项使用旧版同款的品牌色/状态色高亮。轮询重绘在鼠标按下拖选或页面存在非空文本选区时暂停，避免每 2 秒整页替换 DOM 导致选区丢失或跨行误选。映射输入框优先显示已保存目标，其次显示本机 DSH 工作区登记按工作区 ID 自动推导的本地目录（`derivedTargetPath`），不会把只存在于 active 的路径当作待命端目标。

## 加密接收代理（`receiver-server.js`）

路径与用途：

- `ping`、`source-status`：关系对账与状态/心跳交换。
- `staging-state`、`stage-begin/chunk/finish`：DSH 快照增量批次。
- `profile-begin/chunk/finish`：Profile 投影。
- `workspace-files-begin/chunk/finish`：工作区内容寻址对象。
- `standby-status`、`standby-mapping`、`standby-preview`、`standby-backup`、`standby-refresh-workspace-files`、`standby-refresh-dsh-data`、`standby-backups`。
- `promotion-commit`：唯一提升入口。

链路密钥按固定节点身份使用方向相反的派生密钥（`link-crypto.js`）；同一节点既能作为客户端连接对端接收端，也能作为接收端接受对端请求（`LinkClient` 的 `localNode` 决定发送/响应密钥方向）。

发送方门禁：

- 状态/心跳类请求可与对端对账；发现对端已提交的提升结果会先采用。
- 快照写入（begin）要求本机待命、发送方 active、同关系同代次且发送方无提升意图；chunk/finish 要求本机仍为待命。
- 待命端操作（映射/预览/备份/刷新/清理）要求发送方 active 同关系同代次；刷新与备份还要求本机 DSH 停止。
- `promotion-commit` 例外允许发送方携带提升意图：要求本机待命、发送方 active、同关系同代次、意图匹配、本机 DSH 停止、刷新新鲜，由 `acceptPromotion` 最终校验。
- 接收端在普通写入前会调用 `ensureBaselineForSender`：先由 `alignRoleSwitchCache` 尝试把本机上一代 active 的可复用镜像重新归属给固定对端的新 active（同一 `relationshipId` 且 `epoch+1`）；只有无法归属的旧暂存才归档到 `baseline-resets/` 并清空基线状态。
- 新待命端没有 `path-mapping.json` 时，`loadPathMappingView` 会用本机 DSH 工作区登记按工作区 ID 推导 `derivedEntries` 供面板显示与刷新使用，但不自动写入配置，避免在刷新后改变映射版本而使新鲜度误失效；用户保存映射时会把推导出的路径一并持久化。

待命端刷新：

- 工作区刷新：若该部分已新鲜则返回 `skipped:true`；如无激活前备份先创建；调用 `applyWorkspaceFilePlan`（按映射写目录、覆盖前备份、校验）；写入记录包含全部已验证文件的 SHA-256/大小/mtime，下次大小与 mtime 未变时复用该结果；记录 `workspaceFiles` 与 `mappingUpdatedAt`。
- DSH 刷新：若 `dshData` 已新鲜则跳过会话写入；调用增量 `applyActivationDshData`：仅重写清单哈希或目标 stat 变化的会话、只补缺失/大小不符的附件、删除多余会话/附件前备份、workspace.json 内容未变则不写；若尚无激活前备份则创建；`apply` 记录保存映射指纹和每个已应用会话的源哈希/目标大小/mtime。Profile 已新鲜则跳过安装；否则安装并记录 `profile`。全部记录 `dshData` 及映射版本。
- 刷新新鲜度：记录的 `updatedAt` 必须等于当前对应暂存状态更新时间；工作区/DSH 还比较 `mappingUpdatedAt`，映射保存后旧记录失效。后续同步改变快照后旧刷新记录自动失效。
- 原子状态写入：`atomic-file.js` 对 `EPERM`/`EACCES`/`EBUSY` 做退避重试；`RelationshipStore.write` 在进程内串行，避免并发提升提交时在 Windows 上因目标文件被短暂占用而失败。

## 角色切换缓存（`role-switch-cache.js`）

- `LocalMirrorLinkClient` 提供与链路客户端相同的 staging/profile/workspace 调用面，直接写本机 `standbyPaths` 配置目录；活动节点的三类 `perform*Sync` 在上传对端后都会再同步一份到本地镜像（进度消息标注写入本地缓存镜像）。
- `alignRoleSwitchCache` 是缓存归属转换的唯一入口：`trusted` 只用于本机 active 自己（包括配对关系变化后的清理式重标），接收端严格模式要求可复用标记、同关系、记录方为本机、发送方为对端、`epoch+1`。
- `realignStagingCacheForRoleSwitch` 在临时目录生成改写后的会话树与 `workspace.json`，通过临时目录替换/原文件备份回滚更新缓存；失败时返回 `{realigned:false}`，调用方继续走普通增量上传。它复用 `session-alignment.js` 与 `workspace-registry.js` 的路径改写规则，并重建 manifest 的会话路径/哈希/分组与工作区列表。
- `performPromotion` 在发送 `promotion-commit` 前先对旧 active 的本地镜像做预对齐；若缓存会话的 cwd/分组无需变化且 `workspace.json`、manifest 已在目标路径空间，realign 返回 `{realigned:false, reason:'already_aligned'}` 并且不写状态文件。提交后仅在预对齐失败时补做，避免切换瞬间新 active 的自动同步因旧 active 事后推进基线版本而报 `staging_base_changed`。
- `preparePromotedProfileBaseline` 在提升提交时计算新 active 的 Profile 源签名，记录 `awaitingPeerBundle`；新 active 首次完整同步将该签名与旧 active 镜像的 `bundleId` 绑定并跳过重复上传。Profile 内容之后有变化会因签名不同重新上传。

## 自动同步（`auto-sync.js`）

- 配置默认开启；`GET/POST /api/auto-sync` 校验 `enabled`、`pollMs`(500–60000)、`quietMs`(1000–600000) 并持久化到 `auto-sync.json`。精简控制台不再提供开关；首配或旧配置为关闭时需通过接口/配置文件开启。
- 控制器只在 active 且无提升意图时允许同步；待命或提升意图会进入 `paused`（`node_not_active`、`handover_in_progress`）。
- 通过 `sourceActivitySnapshot`（DSH 数据与工作区元数据签名）和 `dsh-session-activity` 判断安静；把变化部分（`staging`、`workspaceFiles`）交给 `performSync`。
- 心跳携带关系摘要与同步/活动状态，发送到对端接收端的 `source-status`。

## 启动检测（`standby-guard.js`）

- 约每 3 秒调用 `probeTargetSystem`（`process-probe.js`）检测本机 DSH 进程数。
- active 节点状态为 `active`；待命节点 DSH 进程数为 0 时为 `standby_dsh_stopped`，大于 0 时为 `standby_dsh_running` 并列出 `standby_dsh_running` 阻断与告警。
- 该模块**只检测**：不启动、不终止、不拦截 DSH。活动节点控制台通过链路读取对端 guard 状态；刷新/提升要求对应节点 DSH 进程数为 0。

## 配对与本机目录（`onboarding.js` / `setup-config.js`）

- `setup.json` 为对称结构：`nodeId/role`（固定身份）、`relationshipId`、`peerUrl`、`linkPort`、`listenHost`、`uiPort=43160`、`linkPort=43170`、本机 DSH 路径与对端摘要；两端都同时具备拨出与监听信息。旧 setup@1 会在读取时转换为对称结构（链路端口默认 43170）。
- 配对邀请只能是 `terminalKind=new` 且不带历史角色状态；已有关系的状态目录拒绝首次配对与 `re-pair`。
- 配对前通过 `/api/onboarding/paths` 保存本机目录（`paths.json` + `local-paths-configured.json`）；未保存时开始广播返回 `pairing_local_paths_required`。
- 配对成功后两端各写 `relationship.json`（同一 `relationshipId`、`activeNodeId=source`、`epoch=1`），不再写角色状态种子。
- `launcher.js` 启动已配对节点统一使用 `src/node-main.js`；配对向导、配对前目录配置与缓存清理界面默认隐藏，只有显式 `--pair` 且状态目录没有已有 `setup.json`/`relationship.json` 时才打开配对界面（可保留本机路径/映射配置）。`--pair-existing` 被拒绝并提示需要全新状态目录/解除旧关系。
- `scripts/install-desktop-entry.ps1` 生成的桌面/开始菜单快捷方式默认带 `--pair`：没有 `setup.json` 时进入首次配对向导，已有配对配置时由启动器直接启动控制台，因此同一个快捷方式同时适配全新配对与历史配对。脚本含中文文本，必须保存为带 BOM 的 UTF-8，以兼容 Windows PowerShell 5.1。

## 测试与验证

`node --test` 当前覆盖（共 168 个用例）：

- 关系状态与提升：校验、双端一致性、提升意图、待命端刷新/Dsh 停止门禁、两阶段提升、旧 active 对账、旧状态迁移。
- 控制台：精简页面/静态资源、关系状态 API、自动同步配置持久化、方法/未知路由、待命只读与 `node_not_active`；轮询重绘的指针/选区保护与映射路径提示。
- 加密链路：DSH 快照全量/增量、篡改拒绝、Profile 快照、工作区对象同步、待命端发送方/同代次门禁、旧 apply 记录不再锁同步。
- 计划内切换端到端：`/api/sync/all` 同步快照并写入待命端活动数据 → 待命端映射变更使刷新失效 → 待命端刷新 → Profile 未变化时跳过 → 最终同步 → `/api/handover/orchestrate` 后台最终同步/刷新（已新鲜部分跳过）/提升 epoch+1 → 控制台跟随 → 反向同步。
- 角色切换缓存端到端：source active → target active → source active 连续两次切换；两端本地缓存重新归属并改写为上一代的 active 路径，新待命端通过本机 DSH 登记自动给出映射，切换后首次自动同步 `staging.unchanged=true`、上传项 0、工作区对象 0，Profile 首次完整同步跳过，手动重复同步仍无上传；并验证重复 realign 返回 `already_aligned` 且不改变缓存文件。
- 提升快速路径：本机 DSH 已停止时“立即同步”写入最终同步记录并刷新活动数据；随后提升检测到记录与刷新均有效，跳过重复最终同步/刷新并成功提升 epoch+1。
- 增量与可靠性：DSH 刷新仅重写变化会话、只复制新附件；工作区校验缓存；映射变更使工作区/DSH 刷新失效；关系文件写入重试与串行化；同步/提升并发保护。
- Profile：未变化跳过必须同时匹配源端元数据签名与目标端当前 `bundleId`；暂存清理保留当前 bundle 与最新一个额外 bundle，覆盖多次连续同步后当前包仍可安装。
- 会话路径改写：验证嵌套数组内的 `path` 字段会标记 frame 变化并重新压缩（包括 `deliverables/presented` 的 `data.files[].path`）；改写引擎版本从 1 提升到 2 时，即使源哈希和目标 stat 未变也会强制重写一次。
- 激活备份：过滤符号链接与 Windows 目录联接，避免 Profile 中本地插件联接在备份时触发 `EPERM`；备份记录写入也使用重试替换。
- 自动同步端到端：安静窗口、DSH 回合/后台任务活动、增量推送、待命端 guard 只检测；启动器隔离端口双节点启动与关系状态。
- 启动入口：帮助文本说明 `--pair` 的双重语义；快捷方式测试断言生成参数包含 `--pair` 与完整状态目录。
- 配对：邀请/验证码/确认/拒绝/取消/过期、无线密钥广播、本机目录前置校验、已有关系拒绝重新配对、对称 setup 与迁移。
- 备份/清理、工作区盘点与路径映射（含不存在于待命端的 active 路径不再被预填）、会话对齐与预览、附件/项目缓存/环境/清单等既有引擎。

## 已知限制

- 不自动启动、停止或终止 DSH；无法拦截桌面外部启动。待命端运行告警只检测。
- 不做自动故障接管。
- 已移除目标端直接写入活动数据入口；active 面板经链路执行待命端操作，待命端本机只读。
- 切换后缓存复用依赖完整映射与会话对齐计划；映射不完整、目标目录不存在或缓存不属于同一关系时会归档/改写失败并回退为正常增量或全量同步。
- 旧状态目录中的 `role-state.json`、旧 UI 文件、旧激活/回切端点不再使用；干净的旧关系可迁移一次。
- DSH 客户端在热备重建/切换会话后多产物交付区域显示不完整/缺失的问题仍未由本应用解决；不要仅凭该区域判断数据完整性，需核对会话日志、附件与工作区实际文件。

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
