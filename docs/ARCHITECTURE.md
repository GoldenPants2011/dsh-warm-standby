# 架构说明

本文说明 `dsh-warm-standby` 0.4.4 的运行时组成、关系状态、同步/刷新/提升协议与模块边界。操作步骤见 [运维指南](OPERATIONS.md)。

## 设计目标

- **独立于 DSH**：普通 Node 进程，不注入 DSH、不修改 DSH 核心，不需要安装成插件。
- **对称主备**：两个固定节点身份（A=源端机器、B=目标机器）都可以成为 active；控制台跟随 active，待命端只读。
- **单写者**：任一时刻只有一个 active 节点。所有权只通过计划内提升转移：`epoch+1`，提升前要求旧 active 停止 DSH、完成最终同步、待命端已刷新到最新快照并停止 DSH。
- **可恢复**：刷新待命端前备份将被覆盖的数据；失败保留现场；关系冲突会阻断写入。
- **最小泄露**：凭据、登录态默认不复制；链路加密；控制台仅回环。
- **可审计**：关键操作写入脱敏活动日志。

非目标：自动停止/启动 DSH、自动故障接管、双活、拦截外部启动的 DSH、网络侧用户认证、企业级备份系统。

## 运行时拓扑

每个已配对节点运行同一套进程（`src/node-main.js`）：

| 组件 | 监听 | 职责 |
| --- | --- | --- |
| 控制台 HTTP 服务 | `127.0.0.1:43160`（回环） | 精简控制台：active 可操作、待命只读；展示角色/匹配状态、DSH/工作区/Profile 同步状态、进度、路径映射、提升按钮与折叠日志 |
| 加密接收代理 | `0.0.0.0:43170`（可配置） | 接收 active 节点推送的快照；执行待命端映射、预览、备份、刷新、清理；提交提升 |
| 自动同步控制器 | 进程内 | 只在 active 节点运行；按 DSH/工作区安静窗口推送增量到待命端快照 |
| 启动检测 | 进程内 | 探测本机 DSH 进程；待命端运行 DSH 时告警，不能拦截 |

配对前由配对服务（`launcher`/`onboarding`）临时监听；配对后临时服务最多保留 60 秒再关闭。控制台与接收代理共用节点状态目录。

```text
active 节点控制台 ── 本机扫描/清单/快照 ──┐
        │                                  ├─ 加密链路(JSON/分块) ─▶ 待命端接收代理 ─▶ 待命端快照
        └─ 待命端操作(映射/预览/备份/刷新/清理/提升) ─┘
```

## 固定节点身份与关系状态

`relationship.json` 只保留：

```json
{
  "schema": "dsh-warm-standby/relationship@1",
  "nodeId": "source",
  "relationshipId": "…",
  "activeNodeId": "source",
  "epoch": 1,
  "handover": null,
  "updatedAt": "…"
}
```

- `nodeId`：本机固定身份（`source` = 节点 A，`target` = 节点 B）。
- `relationshipId`：一次配对的共享关系标识，由双端设备标识推导；两端必须一致。
- `activeNodeId`：当前唯一 active 节点。
- `epoch`：关系代次，每次成功提升 +1。
- `handover`：仅提升期间由旧 active 持有的意图：
  `{ id, phase: 'promoting', fromNodeId, toNodeId, fromEpoch, toEpoch, startedAt }`，且 `fromNodeId=本机=activeNodeId`、`toNodeId=对端`、`toEpoch=fromEpoch+1`。

待命端不持有提升意图。已移除 `owner/localRole/generation/active/fenced/standby/activating` 及历史角色继承。

### 控制面板跟随 active

两节点运行相同控制台。界面与接口都检查 `activeNodeId === nodeId`：只有 active 能执行同步、映射、提升（以及隐藏的刷新/备份/清理接口）；待命节点页面只读，且所有控制接口返回 `node_not_active`。提升后旧 active 的控制台自动切为只读，新 active 的控制台成为控制面。

精简界面只显示角色/匹配状态、DSH/工作区/Profile 快照状态与“待命端活动数据”行、“立即同步”、进度、可折叠路径映射、“提升待命节点为 active”和可折叠活动日志。绿色“快照已同步”只表示待命端暂存已生成；“待命端活动数据”由“立即同步”和提升的后台刷新写入，界面以“已写入/待写入”及操作进度说明。`/api/status` 同时返回 active 侧读取的对端快照（`peer.status`）和本机待命快照（`localStandby`）；待命控制台使用 `localStandby`，因此两端看到同一份暂存状态。操作进度栏目始终显示，刷新页面后运行中的后台操作仍可见并禁用冲突按钮；进度按步骤并带会话数/文件数/上传大小，无上传不显示 0 B。工作区选择、会话预览、备份/清理、单独刷新等维护入口暂时隐藏，底层接口仍保留。`POST /api/sync/all` 依次推送三类快照并增量刷新待命端活动数据；`POST /api/handover/orchestrate` 由后台顺序完成最终同步、刷新待命端（工作区 + DSH/Profile，跳过已是最新的部分）与提升。配对向导与配对前目录配置默认隐藏，只有 `launcher --pair` 显式进入。

### 关系一致性

`evaluateRelationshipPair(local, peer)` 检查：同关系、两台节点身份不同、代次一致时活动节点一致；`handover` 冲突被拒绝。只有一种合法的代次差：旧 active 仍持有 `toNodeId/toEpoch` 意图，而对端已提交 `activeNodeId=toNodeId, epoch=toEpoch+1, handover=null`。此时旧 active 采用对端结果（`planRelationshipReconciliation`/`adoptPeerPromotion`）；其他代次差或双方在同代次都声称 active（`relationship_split_brain`）都会阻断写入。

节点在每次控制操作前读取本机关系；接收代理在处理请求前对照发送方携带的关系摘要，并在检测到对端已完成提升时先采用该结果。控制台状态轮询也会与对端 ping 对账。

## 同步与基线

### 待命端基线与 active 本地镜像

待命端的暂存状态保存已提交快照：

- DSH 快照：`staging-state.json` + `staging/`（会话、附件对象、workspace.json）；`manifest` 是增量比较基线。
- 工作区文件快照：`workspace-files-staging-state.json` + `workspace-files-staging/`（内容寻址对象）。
- Profile 快照：`profile-staging-state.json` + `profile-staging/bundles/`。

每个已提交状态都带有提交它的发送方关系摘要（`relationshipId`、`nodeId`、`epoch`）。活动节点在把快照推送到对端的同时，通过 `LocalMirrorLinkClient` 把相同的 DSH 暂存、工作区对象、Profile 暂存与状态文件写入本机 `paths.json` 指定的目录，因此 active 本地也有一份镜像基线。这些镜像/接收缓存标记 `roleSwitchReusable`。

活动节点推送时，接收代理先调用 `ensureBaselineForSender`，其中先执行 `alignRoleSwitchCache`：

- 状态关系与发送方一致时直接采用。
- 缓存标记为可跨角色复用、属于同一 `relationshipId`、记录方是本机上一代 active、发送方是固定对端且 `epoch = 记录 epoch + 1` 时，把缓存重新归属到新 active，不归档。
- 只有仍与发送方不一致的缓存才归档到 `baseline-resets/<时间>-<类别>/` 并清除状态，随后走正常全量/增量同步。

计划内提升时，旧 active 在写入提升意图后、发送 `promotion-commit` 前，先用提升前的映射对本地镜像执行 `realignStagingCacheForRoleSwitch`（此时仍保留旧 active 的发送方关系），使缓存先进入新 active 的路径空间。新 active 的接收端在 `promotion-commit` 中、旧 active 在完成自身关系切换后，再执行 `alignRoleSwitchCache` 完成归属转换。`realignStagingCacheForRoleSwitch` 用映射把缓存会话的 `cwd`/`path` 与分组改写为新 active 的路径，移除不会进入新 active 的会话，并用同一注册表改写逻辑更新缓存中的 `workspace.json` 与 manifest；若映射/对齐计划不完整则不改写并回退为普通 diff 上传。该函数是幂等的：缓存已经位于目标路径空间时返回 `already_aligned` 且不推进 `updatedAt`，避免新 active 提交后立即开始的自动同步批次在旧 active 事后再次对齐时遇到 `staging_base_changed`。Profile 在提升提交时记录新 active 当前 Profile 签名，并将首次完整同步绑定到旧 active 镜像的 Profile `bundleId`，签名未变化时跳过重复上传。

`staging-sync` 对可跨角色复用的基线允许 `dsh.home`/`dsh.profile` 不同的比较；会话仍按稳定 ID、完整帧数/字节数与 Zstd 前缀哈希验证，附件与工作区对象仍按内容寻址摘要复用。源端没有用户可管理的独立基线。

`StagingReceiver` 负责 DSH 快照批次校验/提交；`workspace-files-sync` 负责内容寻址工作区对象；`profile-sync` 负责 Profile 投影；`role-switch-cache.js` 负责 active 本地镜像、缓存归属转换、路径改写对齐与提升时的 Profile 基线准备；`staging-sync`/`auto-sync` 在 active 节点发起。

### 自动同步

`auto-sync.js` 默认开启，只在 active 且无提升意图时运行：轮询 DSH 数据与工作区文件的元数据签名，安静窗口达到后推送需要变化的部分（`staging`、`workspaceFiles`）。操作进度为 4 步（清单、DSH、工作区、完成）并带会话/附件对象/工作区/工作区文件数量与上传大小。控制台不再提供开关；待命节点不运行自动同步；接收代理不再有目标端自动同步开关。若活动节点是待命身份或存在提升意图，控制器进入 paused。后台自动同步只写快照；Profile 不在后台自动同步范围内，由“立即同步”或提升准备更新。工作区源端清单按文件大小/mtime 复用已计算的 SHA-256；Profile 源端按路径/大小/mtime 签名跳过未变化的整包上传。

## 待命端刷新

刷新是 active 面板发起的独立操作，只写待命端活动数据，不改变关系：

- 刷新工作区文件：把待命端工作区快照增量写入映射目录；覆盖前备份；要求待命端 DSH 停止。若尚无激活前备份会先创建。目标文件未变化时复用上次记录的 SHA-256 校验（大小/mtime 一致），只对新增/变化文件做哈希与写入。
- 刷新 DSH 数据：若尚无激活前备份则创建；按增量只写入变化的会话、新增或修复的附件与 workspace.json（按待命端映射改写路径），移除目标端多余会话/附件前先备份；如存在 Profile 快照且尚未安装则安装 Profile；要求 DSH 停止。会话的源端清单哈希、目标大小/mtime 与映射指纹都未变时跳过该会话；未变化的附件对象保留原位。
- 每次成功写入记录到 `standby-refresh.json`：`parts` 包含 `workspaceFiles`、`dshData`、`profile`，工作区/DSH 部分还记录写入时的 `mappingUpdatedAt`。提升要求工作区与 DSH 都“新鲜”（记录 `updatedAt` 等于当前暂存状态更新时间，且映射版本一致）；若存在 Profile 快照，Profile 也必须新鲜。后续同步改变快照或修改映射会使对应刷新记录过期。已新鲜的部分在“立即同步”或提升时直接跳过写入。

`activation-backup.js` 负责备份目标现有 DSH 数据与 Profile；备份过滤器中同时排除凭据、Cookie、`.env` 以及符号链接/Windows 目录联接，避免复制联接时因权限不足触发 `EPERM`。`activation-apply.js` 负责增量会话/附件/workspace 写入与回滚（变化和被移除项的旧副本保留在 `activation-apply/<runId>/old`，并记录已应用会话的源哈希/目标大小/mtime 供下次跳过）；`workspace-files-apply.js` 负责映射工作区增量写入、覆盖前备份与校验缓存；`profile-install.js` 负责 Profile 安装；`profile-sync.js` 的暂存清理始终保留当前 `bundleId` 对应包与最新一个额外包，避免删除正在引用的暂存包。这些引擎沿用原实现，但不再要求源端写栅栏或所有权代次。关系文件和刷新记录等状态文件采用“临时文件 + 串行/重试 rename（`atomic-file.js`）”，吸收 Windows 上被杀毒/索引/并发读取短暂占用的 `EPERM`/`EBUSY`。

会话改写会按工作区映射替换所有 `cwd`/`path` 字段（包括数组内嵌字段，如 DSH 交付物事件 `deliverables/presented` 的 `data.files[].path`），并把改写引擎版本写入 `activation-apply-run.json`；版本提升后已对齐会话会强制重写一次，避免旧缓存继续产生源端路径链接。改写仍保留消息正文中的历史文本，不改变会话事件数量和顺序。

## 计划内提升协议

1. 旧 active 的最终同步：要求本机 DSH 进程数为 0；运行 DSH/工作区/Profile 快照同步；在同步前后采集活动签名，若变化则拒绝并把最终同步标记为不稳定；成功写入 `final-sync.json`（含节点、活动节点、epoch、签名、时间）。
   本机 DSH 已停止时，“立即同步”在推送快照后也会写入同样的最终同步记录；提升前若记录仍匹配当前数据签名且待命端刷新全部新鲜，则跳过重复的最终同步与刷新，直接进入提升。
2. 旧 active 发起提升：再次要求 DSH 停止；校验 `final-sync.json` 匹配当前活动节点/epoch，且当前活动签名未变化；把本机关系写入提升意图，然后通过链路发送 `promotion-commit`。
3. 待命端提交：校验请求是当前配对的对端 active、同关系同代次、提升意图完全匹配；要求本机待命、本机 DSH 进程数为 0、刷新记录新鲜；成功后写入 `activeNodeId=本机, epoch+1, handover=null` 并返回关系摘要。
4. 旧 active 完成：用返回结果执行 `completePromotionOnSender`，写入 `activeNodeId=对端, epoch+1, handover=null`。若响应丢失或本地写入中断，后续 ping/状态对账发现对端已提升时会采用对端结果。

最终同步后，活动数据不得再变化；否则提升会被 `final_sync_stale` 拒绝，需要重新最终同步与刷新。提升不接受普通待命端写入请求；`promotion-commit` 使用独立校验路径，允许发送方携带提升意图。

## 模块划分

| 领域 | 模块 | 说明 |
| --- | --- | --- |
| 入口 | `src/launcher.js`、`src/node-main.js` | 配对向导/启动已配对节点；启动控制台 + 接收代理 |
| 配对 | `src/onboarding.js`、`src/pairing-protocol.js`、`src/pairing-discovery.js`、`src/pairing-role-plan.js`、`src/setup-config.js` | 首次配对、本机目录配置、密钥协商、对称 setup 与关系标识推导；拒绝已有关系的重新配对 |
| 关系 | `src/relationship.js` | 关系状态、校验、提升意图、提升提交、旧 active 对账、旧状态迁移 |
| 控制台 | `src/console-server.js` | HTTP 页面/API、状态聚合、active 门禁、同步、最终同步、提升、对端操作转发 |
| 接收代理 | `src/receiver-server.js` | 加密链路、发送方/本机门禁、快照接收、待命端映射/预览/备份/刷新/清理、提升提交 |
| 同步 | `src/link-client.js`、`src/link-crypto.js`、`src/staging-engine.js`、`src/staging-sync.js`、`src/workspace-files-sync.js`、`src/profile-sync.js` | 双向链路客户端、快照批次、工作区对象与 Profile 投影 |
| 自动同步 | `src/auto-sync.js`、`src/dsh-session-activity.js` | active 安静窗口与增量推送、DSH 回合/后台任务活动检测 |
| 写入引擎 | `src/activation-backup.js`、`src/activation-apply.js`、`src/workspace-files-apply.js`、`src/profile-install.js` | 待命端备份、会话/附件/workspace 写入、工作区写入、Profile 安装 |
| 安全与检测 | `src/process-probe.js`、`src/standby-guard.js`、`src/backup-inventory.js`、`src/activity-log.js` | 本机 DSH 进程探测、待命端运行告警、备份盘点/清理、脱敏日志 |
| 清单与对齐 | `src/manifest.js`、`src/incremental.js`、`src/attachments.js`、`src/credentials.js`、`src/workspace-files.js`、`src/workspace-registry.js`、`src/session-alignment.js`、`src/session-alignment-preview.js`、`src/session-projections.js` | 清单、附件哈希、工作区文件盘点、路径/分组改写与只读预览、标题投影 |
| 配置/状态 | `src/setup-config.js`、`src/standby-paths.js`、`src/path-mapping.js`、`src/state.js` | 对称 setup、本机节点路径目录、待命端映射、本机状态目录解析 |
| 前端 | `public/console.js`、`public/index.html`、`public/onboarding.js`、`public/onboarding.html` | 精简单一控制台（active 可操作/待命只读）与默认隐藏的配对向导 |

已移除模块：`role-state`、`role-flip`、`role-failback`、`role-startup`、`flow-stage`、`activation-confirmation`、`activation-run`、`activation-preflight`、`source-process-control`、`target-startup-guard`、`receiver-ui-server`、`receiver-main`、`main`、`server`、`activate`、`failback`。原 `probeTargetSystem` 移到 `process-probe.js`。

## 节点状态目录

状态目录在配对前配置；根目录在配对后固定。

```text
<stateDir>/
├─ setup.json                    # 固定节点身份、对端地址、端口、DSH 路径、relationshipId（不含密钥）
├─ relationship.json             # activeNodeId + epoch + 可选提升意图
├─ pairing-link-key.txt          # 配对生成的连接密钥（32 字节）
├─ local-paths-configured.json   # 配对前本机目录已确认标记
├─ paths.json                    # 本机缓存/暂存/备份目录根配置
├─ peer-state.json               # 最近一次收到的对端关系摘要/心跳（诊断）
├─ auto-sync.json                # active 节点的自动同步设置（仅在 active 生效）
├─ final-sync.json               # 最近一次最终同步的签名记录（提升条件）
├─ standby-refresh.json          # 待命端刷新记录（提升条件）
├─ staging-state.json            # DSH 已提交快照状态（含关系摘要与 manifest 基线）
├─ staging/                      # DSH 快照内容
├─ staging-batches/              # 接收批次临时目录
├─ workspace-files-staging-state.json
├─ workspace-files-staging/      # 工作区内容寻址对象
├─ profile-staging-state.json
├─ profile-staging/              # Profile 暂存投影
├─ activation-preview/           # 会话改写只读预览
├─ activation-backups/           # 备份（DSH/Profile/工作区覆盖项）
├─ activation-apply/             # DSH 写入的 runId/old 目录
├─ workspace-files-apply-run.json
├─ activation-backup.json
├─ profile-installation.json
├─ baseline-resets/              # 关系/代次变化时归档的旧快照
├─ activation-rollbacks/         # 运维恢复时保留的旧数据归档（兼容保护引用）
└─ logs/activity.jsonl
```

`setup.json` 不保存密钥内容；`relationship.json`、暂存、备份与密钥都应受本机文件系统权限保护。不要手工编辑 `relationship.json` 绕过校验；冲突时先核对两端状态。

## 已知边界

- 应用无法控制外部启动的 DSH；待命端启动告警只是检测。因此计划内切换要求操作者确认 DSH 已停止。
- 角色切换后的缓存复用依赖完整的工作区映射与会话对齐计划。映射缺失、目标目录不存在或缓存不属于同一关系时，会自动回退为正常增量/全量同步；刷新仍可能按原有规则被映射阻断。
- 待命端活动 DSH 数据里的会话路径仍按映射改写；缓存副本由 `realignStagingCacheForRoleSwitch` 按同一映射转换到新 active 路径空间后再复用，未对齐或转换失败的部分会由普通 diff 替换。
- DSH 客户端多产物交付区域在重建/切换会话后显示不完整的问题仍未由本应用解决，详见 [实现细节](IMPLEMENTATION.md)。

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
