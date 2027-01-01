# 运维指南

本指南对应 0.3.x 对称主备模型：固定节点身份 A/B、active 控制台可操作、待命节点只读、只做计划内切换。

## 1. 配对与配对前配置（当前默认隐藏）

当前版本**默认隐藏配对向导、配对前目录配置与缓存清理界面**。已有配对配置的节点直接执行 `node src/launcher.js --state-dir <状态目录>`（或双击快捷方式）即可启动；控制台在 `http://127.0.0.1:43160/`，链路端口默认 43170。

以后需要手动重新配对时：

1. 停止两端 DSH，备份并保留现有状态目录；
2. 使用**全新的状态目录**并显式加 `--pair`：`node src/launcher.js --pair --state-dir <全新目录>`；
3. 在配对界面中选择固定身份（节点 A 为 `source`，节点 B 为 `target`），填写 DSH 目录/Profile/可执行文件，并保存本机缓存/暂存/备份目录；
4. 两端广播、选择对端、核对验证码并确认。配对后节点 A 初始 active、节点 B 初始 standby。

已有关系的状态目录不能直接重新配对或覆盖；配对前本机目录未保存时开始广播仍会被拒绝（`pairing_local_paths_required`）。不要在有活动 DSH 或未完成提升时删除/覆盖关系状态。

## 2. 日常操作（在 active 节点控制台）

打开 `http://127.0.0.1:43160/`。精简后的控制台包含：

- **节点与匹配状态**：本机角色（active/standby）、活动节点、epoch、双端匹配状态、对端在线与本机 DSH 进程数。
- **同步状态**：分别显示 DSH、工作区、Profile 的快照状态与更新时间。后台自动同步**默认开启**，安静后自动推送 DSH 与工作区增量，界面不提供开关。
- **立即同步**：active 节点上的唯一同步按钮，一次手动推送 DSH + 工作区 + Profile 快照。它与后台自动同步互斥。
- **操作进度**：显示手动同步、后台同步以及提升时的后台步骤。
- **待命端路径映射**：可折叠，由 active 面板经加密链路查看/修改；有未保存修改时会提示。
- **提升待命节点为 active**：计划内切换按钮；后台自动完成最终同步、刷新待命端与提升。
- **活动日志**：可折叠查看。

工作区文件选择、会话改写预览、待命端备份/清理、单独刷新待命端等维护入口暂时隐藏或交给后台；底层接口仍保留。待命节点控制台只读。

## 3. 计划内切换到另一节点

前提：当前 active 节点（例如节点 A）一切正常，待命节点（节点 B）在线且 DSH 已停止。

1. **停止节点 A 的 DSH**：在桌面退出 DSH，等待所有 Agent、后台任务、定时任务、IM/CUA 写入结束。应用不会替你停止 DSH。
2. 确认节点 A 控制台的“本机 DSH”显示 0 个进程，且待命端节点 B 的 DSH 也是 0 个进程。
3. 点击 **提升待命节点为 active**。后台会顺序执行：
   - 最终同步（采集活动签名写入 `final-sync.json`；若数据仍在变化会以 `final_sync_unstable` 拒绝，此时重新确认写入已停止后再点击）；
   - 刷新节点 B 的工作区文件与 DSH 数据（含 Profile 安装，写入前自动备份）；
   - 提交提升，节点 B 校验自己 DSH 已停止、关系/epoch 一致且刷新新鲜后写 `active=节点 B, epoch+1`；
   - 节点 A 采用结果并自动变为 standby，控制台变为只读。
4. 打开**节点 B 的控制台**（`http://127.0.0.1:43160/`），确认显示 active。
5. 在节点 B 桌面**手动启动 DSH**，验证会话、标题与工作区。
6. 此后节点 B 是唯一 writer，同步方向自动变为节点 B → 节点 A。

回切到节点 A：以节点 B 为当前 active，对节点 B 重复以上步骤。

### 提升被拒绝的常见原因

| 提示/错误码 | 原因 | 处理 |
| --- | --- | --- |
| `final_sync_unstable` / `final_sync_stale` | 最终同步期间或之后活动数据仍在变化 | 确认所有写入已停止，再次点击“提升待命节点为 active”让后台重试 |
| `active_dsh_running` | 活动节点 DSH 仍有进程 | 完全退出 DSH 后重试 |
| `promotion_standby_dsh_running` | 待命端 DSH 在运行 | 立即停止待命端 DSH；应用不会终止它 |
| `promotion_standby_not_refreshed` | 后台刷新未成功，或刷新后待命端数据又被改变 | 检查两端日志与磁盘/权限；确认待命端 DSH 停止后再次点击提升，后台会重新刷新 |
| `promotion_intent_mismatch` / `promotion_epoch_mismatch` | 提升请求与记录不一致 | 不要手工改状态；刷新两端状态，必要时按下一节核对 |
| `relationship_split_brain` | 两端同代次记录了不同 active | 立即停止两端 DSH，保留现场，按关系状态修复流程核对后再操作 |

### 提升中断或失败

- 提升前先设置旧 active 的提升意图；待命端只有在完全匹配时才提交。
- 若**待命端未提交**：旧 active 仍保持 active，可点击“取消进行中的提升”后恢复操作（仍需 DSH 停止状态等正常条件）。
- 若**待命端已提交但旧 active 未收到/未写入结果**：下一次状态刷新或对端请求会使旧 active 采用对端的 `epoch+1` 结果并成为待命；不要启动旧 active 的 DSH。
- 若两端状态出现无法对账的冲突：停止两端 DSH，不要手工编辑 `relationship.json`；备份状态目录并核对后按受控恢复/重新配对处理。

## 4. 后台写入、备份与缓存清理

- 提升时的后台刷新要求待命端 DSH 进程数为 0；覆盖前备份在 `activation-backups/`；若尚无激活前备份会先创建。DSH 数据刷新每次都会创建新的激活前备份，再写入会话/附件/workspace.json；旧数据保留在 `activation-apply/<runId>/old`。如存在 Profile 暂存则安装 Profile。
- 刷新记录写入 `standby-refresh.json`；工作区/DSH/Profile 任一部分对应的暂存快照更新后，该部分刷新记录过期，提升会被拒绝，后台会重新刷新后再试。
- **清理缓存目录界面当前隐藏**；底层清理仍只处理待命端 `activation-backups/` 与 `activation-apply/` 中明确选择的旧条目，当前快照、活动数据和被当前/历史归档引用的备份受保护；清理为永久删除，不会自动执行。
- 若旧快照来自不同关系代次，接收端会把旧暂存目录移到 `baseline-resets/`，不会直接删除。

不要手工删除 `standby-refresh.json`、`final-sync.json` 或 `relationship.json` 来绕过门禁；这会造成提升条件与实际数据不一致。

## 5. 自动同步与安静窗口

- 后台自动同步默认开启，只在 active 节点运行；需要 active 是当前活动节点且没有提升意图。
- 它根据 DSH 会话日志中的回合/后台任务事件与 DSH 数据、工作区文件签名判断活动；进行中的回合或未结束的后台任务会重置安静计时。
- 待命节点不运行自动同步；控制台不再提供自动同步开关。
- “立即同步”不要求安静窗口，一次推送 DSH、工作区与 Profile；与后台自动同步互斥。Profile 不在后台自动同步范围内，在“立即同步”或提升准备时更新。

## 6. 启动检测与告警

- 每个节点约每 3 秒探测本机 DSH 进程数。
- 本机是待命节点且检测到 DSH 运行时，状态为 `standby_dsh_running`，控制台顶部显示红色告警并写活动日志；该告警不会结束 DSH。
- 活动节点控制台会显示待命端 DSH 进程数；待命端 DSH 运行时刷新与提升会被拒绝。
- 应用无法在 DSH 启动前拦截，也无法读取 DSH 客户端界面；不要把检测告警当成启动阻断。

## 7. 目录与状态文件

节点默认状态目录为 `%LOCALAPPDATA%\dsh-warm-standby`，可用 `--state-dir` 或 `DSH_STANDBY_STATE_DIR` 覆盖。默认端口：控制台 43160，链路 43170。配对前保存的自定义目录受 `paths.json` 控制。

重要文件：`relationship.json`、`final-sync.json`、`standby-refresh.json`、`staging-state.json`、`workspace-files-staging-state.json`、`activation-backup.json`、`activation-apply-run.json`、`logs/activity.jsonl`。状态目录包含暂存、备份与密钥，必须与 DSH 数据同样受到访问保护。

## 8. 排查清单

- 先确认本机控制台显示 active 还是 standby：只有 active 控制台可操作；待命节点请到 active 节点机器上操作。
- 对端离线：检查两端程序是否运行、链路端口（默认 43170）与防火墙、`setup.json` 中 `peerUrl`/`peer.address` 是否正确。
- 同步失败：检查活动节点清单是否就绪、对端是否同一关系/epoch、待命端暂存是否可写、磁盘空间与目录权限。
- 提升被拒绝：按上表核对 DSH 进程数、最终同步、刷新记录与关系状态；不要通过启动 DSH 或手工改状态绕过。
- 备份清理失败：查看原因是否为 `backup_cleanup_current_reference`/`backup_cleanup_archived_reference`；被当前记录引用的备份不能清理；历史归档引用需要额外确认。
- 多产物交付区域显示不完整：DSH 客户端会话视图问题，本应用未解决；不要用它判断迁移完整性。核对会话日志、附件与目标工作区实际文件。
- 端口占用：只停止本项目对应实例，或换端口/状态目录；不要终止未知进程。

排查时优先查看两端 `relationship.json`、`final-sync.json`、`standby-refresh.json`、暂存状态、备份/写入记录与活动日志。公开报告问题前，将本机路径、主机名、地址、工作区名与凭据替换为占位符。

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
