# 进度清单：本地 / Feral 双下载目标

维护人：AI 助手（每写完一份文件即更新本清单）
约定：传输方式 = SFTP 投递 `~/private/transmission/watch`；交互 = 候选按钮分裂按钮；Feral 下载统一写入 `downloads` 表

## 数据模型约定
- `downloads` 新增列：`downloader`(qb|feral)、`torrent_id`(M-Team id)、`imdb_id`、`movie_title`
- 「是否下载过」判重键：`torrent_id`（唯一，精确到具体种子）；`imdb_id` 仅作元数据，不参与标记
- 「下载时间」= `added_at`
- `syncFromQb()` 只同步/清理 `downloader='qb'` 的行，Feral 行不受影响

## 状态
| 项 | 文件 | 状态 |
|---|---|---|
| schema | src/db/schema.sql | 已完成 |
| migrate | src/db/migrate.js | 已完成 |
| config | src/config.js | 已完成 |
| env | .env / .env.example | 已完成 |
| infohash | src/lib/torrent.js | 已完成 |
| feral | src/services/feral.js | 已完成 |
| repo | src/repositories/downloads.js | 已完成 |
| service | src/services/discover.js | 已完成 |
| route | src/routes/discover.js | 已完成 |
| seed | src/services/seed.js | 已完成 |
| ui | public/discover.html | 已完成 |
| doc | README.md | 已完成 |
| verify | 迁移/语法/自测 | 已完成 |
| 打通 | src/engine/runner.js + src/services/discover.js | 已完成 |

## 记录
- deps：`ssh2` 已安装
- 迁移：`downloads` 补 4 列 + 2 索引（migrate.js 新增 ensureIndexes，幂等）
- Feral 端口：**22222**（22/2222 被中间设备吞掉）→ 已写入 `.env` / `.env.example`
- 自测：语法全过；`db:migrate` 幂等；Feral `testConnection` OK（`/media/sdap/jerry/private/transmission/watch`）；服务启动 `/health` OK（db ok / qb v5.2.3）、`/discover` 200、`/api/discover/facets` 有数据、非法 target 正确报错
- 打通（规则引擎 → 影片发现标记）：`runner.saveDownload` 复用 `upsertDownload`，随规则自动下发写入 `torrent_id`/`imdb_id`/`movie_title`/`downloader='qb'`。其中 `torrent_id` 由 `extractMteamTorrentId` 从 M-Team RSS 的 `guid` 提取（guid 即 M-Team 种子 id，与搜索接口 `torrentId` 同源；仅在链接域名为 `m-team.cc` 时提取，防跨站串号）；非 M-Team 站点 `torrent_id` 留空。
- 口径修订（已下载粒度=种子）：`discover.searchBySource` 的「已下载」标记**只按 `torrent_id` 精确匹配**（`listDownloadedTorrentIds`），取消 `imdb_id` 兜底——避免某影片下过任意一个种就把它的所有候选都误标。手动判重同样只按 `torrent_id`。规则引擎下发的 M-Team 种子因已写入 `torrent_id`，可精确标记对应候选；非 M-Team 站点的规则下发不含 M-Team 种子 id，故不参与标记。
- 客户端切换（2026-11-30，rTorrent → Transmission）：诊断确认 M-Team **未屏蔽 seedbox / 未封 Feral IP 或账号**——同机同 IP（185.21.217.44）同账号下 Transmission 正常（16/18 peers），rTorrent（rakshasa 0.10.0）恒 0 peer。故把 Feral 投递目标改为 Transmission：`FERAL_WATCH_DIR` 由 `private/rtorrent/watch` 改为 `private/transmission/watch`（Transmission `settings.json` 的 `watch-dir-enabled` 本已为 `true`，无需改 Feral 配置）；同步更新 `.env` / `.env.example` / `config.js` 默认值 / `README.md` / `feral.js` 注释。rTorrent 进程已停用（其 8 个 0-peer 任务随之停摆）。
- 完成后搬运动作（2026-11-30，Feral / Transmission 2.93）：按用户选择「B｜不保种」（VIP 无 H&R 考核），目标配置 `settings.json`：`ratio-limit=0` + `ratio-limit-enabled=true`（下完即停做种）、`script-torrent-done-enabled=true` + `script-torrent-done-filename=/media/sdap/jerry/private/transmission/on-done.sh`（完成后把 `$TR_TORRENT_DIR/$TR_TORRENT_NAME` `mv` 到 `private/transmission/downloaded/`）。RPC 强制鉴权、无明文密码，未走 RPC。钩子脚本已用假目录实测通过（日志 `private/transmission/on-done.log`）。注：本次改动实际被 Transmission 退出回写冲掉（见下条更正）。
- 钩子真正启用 + 认知更正（2026-11-30）：先前 `script-torrent-done-enabled` 实为 `false`（Transmission 退出时把内存配置回写 settings.json，改动被冲掉）。本轮落地方式：**先 SIGKILL daemon（SIGKILL 不触发回写）→ 立即改 settings.json → 由 Feral 看门狗自动拉起**。结果：`script-torrent-done-enabled=true`、`script-torrent-done-filename=/media/sdap/jerry/private/transmission/on-done.sh` 已生效。备份：`settings.json.bak.1795973189`。
  - **看门狗更正**：Feral **有**自动重启机制（非「无 supervisor」）。由 Feral 面板侧 root 组件负责（`feral-cmd-slot.service` / `/root/feral/netns-user.sh`），周期性检查「software not running 就拉起」，间隔约数分钟（本次 SIGKILL 后约 4 分钟自动恢复），**非秒级**。`~/action.log` 记录每次检查到的 not running。
  - **netns 拓扑更正**：jerry 的 transmission/nginx/php-fpm 跑在**独立 netns `user.2298`（net:[4026534349]）**；先前「9091 被其他 uid 抢占导致 502」判断作废（抢占者在宿主 netns，与 jerry 无关）。502 真因是 daemon 间歇性重启循环。Transmission RPC 正确端口即 9091。
  - 验证：新 daemon（pid 3342320）于 17:30:07 启动并回写 settings.json（值保持 `true`，证明已加载新配置）；netns 内 9091 LISTEN；公网 `…/jerry/transmission/web/` 与 `/jerry/transmission/rpc` 均 HTTP 401（服务在线，无 502）。
  - 该搬运规则已于 2026-12-06 停用，旧端到端实测不再适用。
- 取消全局判重、允许强制重推（2026-11-30）：问题——已下载过的候选点「Feral · Transmission」主按钮显示「已存在」、无法再推。根因——`discover.downloadCandidate()` 内 `getDownloadByTorrentId(torrentId)` 命中即 `return { duplicate: true }`，该 SQL **只按 `torrent_id` 过滤、不带 downloader**，故同一 M-Team 种子全站只认一次（推过本地就不能再推 Feral，反之亦然）。按用户裁决「**允许强制重推**」落地三处改动：①`src/services/discover.js` 删除判重 block（13 行）+ 去 import `getDownloadByTorrentId` + 函数头补「不判重」注释；②`src/repositories/downloads.js` 删除失效函数 `getDownloadByTorrentId`；③`public/discover.html` 去掉 `data.duplicate ? '已存在' : …` 分支，恒显示 `已添加·<目标>`。「已下载」徽章保留（仍按 `listDownloadedTorrentIds` 精确匹配 `torrent_id`，能看出推过）。
  - 验证：`/discover` 页面 `data.duplicate` / `已存在` 计数均为 0；`src/` 内已无 `getDownloadByTorrentId` 引用。
  - 语义风险（需知悉）：对**同一目标**强制重推时，`feral.deliverFromUrl()` 用同名 `${torrentId}.torrent` 覆盖写入 watch 目录，而 Transmission 按 infohash 去重 → 可能不产生新任务（仅 `upsertDownload` 更新行）。UI 不再显示「已存在」，但同目标重推的实际效果可能是 no-op，换目标（本地↔Feral）则正常投递。另 `upsertDownload` 以 hash 唯一 + `ON DUPLICATE KEY UPDATE`，Feral 与 qB 若同 infohash 会命中同一行、`downloader` 被覆盖为最后一次的目标。
  - 运行时坑：`node --watch` 改动源码触发重启时，`Waiting for graceful termination...` 会等在途请求结束；`/api/discover/search` 因 M-Team 限流单次可达 280–315 秒 → 期间 3000 端口完全不监听（curl 返回 `000`）。非崩溃，等请求结束即自动恢复。

- 停用完成搬运（2026-12-06）：按用户要求，在 Feral 正常停止 Transmission 后，将 `script-torrent-done-enabled` 设为 `false`、脚本路径清空并删除 `on-done.sh`。配置备份为 `~/.config/transmission-daemon/settings.before-disable-done.4_p3sdqn`；保留历史日志。将 `downloaded/` 的 3,576 个文件按原相对路径无覆盖搬回 `data/`（`.part` 原样保留），确认 `downloaded/` 为空。今后下载完成不会由此钩子自动搬运。

## 环境 / 运维 / 端口（已迁出）
- 端口拆分（后端 6178 / 前端 5178）、启动流程、本机 Clash 代理与远程依赖连通性约定、mdo 502 故障记录：
  见 [docs/environment-and-ops.md](file:///Users/jerry/Working/芮智联睿/Repositories/pt-download/docs/environment-and-ops.md)。

| 项 | 文件 | 状态 |
|---|---|---|
| 环境/运维规范（端口·启动·代理直连约定·mdo 502） | docs/environment-and-ops.md | 已完成 |
