# 进度清单：本地 / Feral 双下载目标

维护人：AI 助手（每写完一份文件即更新本清单）
约定：传输方式 = SFTP 投递 `~/private/rtorrent/watch`；交互 = 候选按钮分裂按钮；Feral 下载统一写入 `downloads` 表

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
- 自测：语法全过；`db:migrate` 幂等；Feral `testConnection` OK（`/media/sdap/jerry/private/rtorrent/watch`）；服务启动 `/health` OK（db ok / qb v5.2.3）、`/discover` 200、`/api/discover/facets` 有数据、非法 target 正确报错
- 打通（规则引擎 → 影片发现标记）：`runner.saveDownload` 复用 `upsertDownload`，随规则自动下发写入 `torrent_id`/`imdb_id`/`movie_title`/`downloader='qb'`。其中 `torrent_id` 由 `extractMteamTorrentId` 从 M-Team RSS 的 `guid` 提取（guid 即 M-Team 种子 id，与搜索接口 `torrentId` 同源；仅在链接域名为 `m-team.cc` 时提取，防跨站串号）；非 M-Team 站点 `torrent_id` 留空。
- 口径修订（已下载粒度=种子）：`discover.searchBySource` 的「已下载」标记**只按 `torrent_id` 精确匹配**（`listDownloadedTorrentIds`），取消 `imdb_id` 兜底——避免某影片下过任意一个种就把它的所有候选都误标。手动判重同样只按 `torrent_id`。规则引擎下发的 M-Team 种子因已写入 `torrent_id`，可精确标记对应候选；非 M-Team 站点的规则下发不含 M-Team 种子 id，故不参与标记。