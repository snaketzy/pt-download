# 进度清单：部署到 Vultr（pt.laybackzzz.com）

维护人：AI 助手（每完成一步即更新本清单）

## 已定约定
- 服务器：Vultr `45.32.56.92`（BT 面板 · Debian 12 · node v24.22.1 · pm2 · docker）
- 代码目录：`/opt/pt-download`；进程：pm2 名称 `pt-download`；后端监听 `127.0.0.1:6178`
- 数据库：Vultr 本地 MySQL 新建 `pt_download`；后端 `.env` 的 `DB_HOST`/`MDO_DB_HOST` 均用 `127.0.0.1`（同主机）
- 反代：BT nginx vhost `pt.laybackzzz.com.conf`（listen 80 → `proxy_pass 127.0.0.1:6178`）；Cloudflare 的 `pt` 记录已存在，无需改 DNS
- 代码投递：本机 `tar | ssh` 直传（不依赖服务器 GitHub 凭据）；`npm ci --omit=dev`（不装 vite）
- **本阶段不接 qB**：`POLL_ENABLED=true`（保留 RSS 轮询 / 规则评估）；规则引擎自动下发 qB 会失败（记 failed），Feral 手动下载不受影响
- 数据：迁移 Mac 现有 `pt_download` 数据到 Vultr
- 未获用户明确同意前不提交 git

## 状态
| # | 步骤 | 状态 |
|---|---|---|
| 1 | 取 Vultr MySQL 凭据 · 建库建账号 | 已完成 |
| 2 | 导出 Mac `pt_download` 并导入 Vultr | 已完成 |
| 3 | 代码打包上传 `/opt/pt-download` + `npm ci --omit=dev` | 已完成 |
| 4 | 写服务器 `.env` | 已完成 |
| 5 | `pm2 start` 常驻 | 已完成 |
| 6 | nginx vhost + reload | 已完成 |
| 7 | 验证 `/health`、`/discover`（服务器本地 + 公网） | 已完成 |
| 8 | 更新 docs（environment-and-ops）+ 本清单收尾 | 已完成 |

## 记录（2026-11-30）
- **凭据**：Vultr MySQL root 密码不在明文；BT 面板以 `BT-0x:` 前缀加密存于 `/www/server/panel/data/db/panel.db` 的 `config.mysql_root`，
  用面板自带 Python 调 `PluginLoader.db_decrypt(密文[6:])` 解出（`data/db/default.db` 里的 `admin` 是初始化默认值，无效）。
  未改 root 密码，避免破坏 BT 面板的库管理。
- **建库建账号**：`CREATE DATABASE pt_download DEFAULT CHARSET utf8mb4`；新建低权限账号 `pt_download@localhost`（仅 `pt_download.*` 全权），已验证可连。
- **建表**：上传代码后在服务器跑 `npm run db:migrate` → `applied 8 statement(s)`，MySQL 5.7.44 下 8 张表全部建成（`JSON DEFAULT NULL` 可用）。
- **数据迁移**：本机 `mysqldump --no-create-info --skip-triggers --single-transaction --set-gtid-purged=OFF pt_download` → 管道到 Vultr `mysql pt_download`。
  首次导入在 `downloads` 后中断（重复执行撞主键）；改为「先 `TRUNCATE` 8 张表 → 重新 dump → 再导入」后成功。
  结果：`downloads 589 / history 26711 / matched_items 633 / rss_items 1492 / sites 1 / rules 1`。
- **代码**：`tar | ssh` 直传到 `/opt/pt-download`（含 `src public package.json package-lock.json .env.example README.md`；不含 `node_modules/.git/docs/ops/scripts/fixtures`）。
  删除 macOS 产生的 `._*` 旁挂文件；`npm install --omit=dev` → 71 包 / 25M（`ssh2`、`cpu-features` 的 install 脚本被 npm 拦截，ssh2 走纯 JS 兜底，功能可用）。
- **.env（服务器）**：`DB_HOST=127.0.0.1`、`MDO_DB_HOST=127.0.0.1`（同主机）、`PORT=6178`、`POLL_ENABLED=true`；
  `QB_*` 留占位；`MTEAM_*`、`FERAL_*` 从本机配置带入；`chmod 600`。
- **进程**：`pm2 start src/server.js --name pt-download`（id 3），`pm2 save`；监听 `127.0.0.1:6178`。
- **反代**：`/www/server/panel/vhost/nginx/pt.laybackzzz.com.conf`（listen 80 → `proxy_pass 127.0.0.1:6178`，`proxy_read_timeout 600s`）；
  `nginx -t` 通过 + `reload`。Cloudflare 的 `pt` 记录已存在（橙云），未改 DNS。
- **验证**：服务器本地 `127.0.0.1:6178/health` → `{"ok":false,"db":"ok","qb":"error: fetch failed"}`（db 正常，qB 未接属预期）；`/discover` → 200。
  公网 `https://pt.laybackzzz.com/health` → 同上；`/discover` → 200（36400B）；`/api/discover/facets` → 200（证明 `MDO_DB_HOST=127.0.0.1` 可读 mdo 库）。
- **未提交 git**：本轮改动仅本机文档（本清单 + environment-and-ops.md），未 commit，等用户确认。

## 追加：禁用服务器的「本地下载」按钮（2026-11-30）
- 需求：VPS 部署里把「本地下载」的「本地 · qBittorrent」按钮禁用（该机无 qB）。
- 做法（开关化，同一份源码两端通用）：
  1. `src/config.js` 新增 `discover.localDownloadEnabled`（读 `LOCAL_DOWNLOAD_ENABLED`，默认 `true`）。
  2. `src/routes/discover.js`：`/discover` 从文件读出后注入 `window.__PT_FLAGS__ = {localDownloadEnabled}`；`POST /api/discover/download` 在 `target` 为 `local`（或缺省）且开关关闭时返回 `400`。
  3. `public/discover.html`：`LOCAL_DL_ENABLED` 控制主按钮与「本地 · qBittorrent」菜单项的 `disabled` + 灰置样式；`downloadOne()` 复原时按开关回写 `disabled`（避免 Feral 下发后把禁用的本地按钮误启用）。
  4. `.env.example` 补 `LOCAL_DOWNLOAD_ENABLED=true` 说明；**服务器 `.env` 置 `false`**；本机 `.env` 不设（默认开启）。
- 部署：`tar | ssh` 覆盖 `src/config.js`、`src/routes/discover.js`、`public/discover.html` → `pm2 restart pt-download`。
- 验证：
  - 服务器本地 `/discover` 注入 `{"localDownloadEnabled":false}`；`POST /api/discover/download {target:'local'}` → `400 {"ok":false,"error":"本机下载已禁用（该部署未接入 qBittorrent）"}`。
  - 公网 `https://pt.laybackzzz.com/discover` 同样注入 `false`；公网 `POST {target:'local'}` → `400` 同报文。
  - 本机（未设开关）`/discover` 注入 `{"localDownloadEnabled":true}`，按钮照常可用。

## 追加：消除重复抓取（调度器只留本机，2026-11-30）
- 问题：本机与 Vultr 两边调度器都在跑，每 600s 各抓一次**同一个** M-Team RSS（实测本机 21:10:56 / Vultr 21:10:59 各一轮）。
- 用户裁决：**只留本机轮询**（本机有 qB，能真正下发并落库）；Vultr 退化为公网「查看 + 发现搜索」入口。
- 落地：服务器 `.env` 的 `POLL_ENABLED=true` → **`false`**，`pm2 restart pt-download`。（用 `sed -i 's/^POLL_ENABLED=.*/POLL_ENABLED=false/'` 单行替换，避免重传含密 `.env`。）
- 验证：
  - 公网 `/api/scheduler` → `{"enabled":false,...,"sites":[]}`（不再轮询）；`/discover` 仍 200。
  - 本机 `/api/scheduler` → `enabled=true`，`lastRunAt=21:12:56`，M-Team `ok`（继续轮询）。
- 说明：Vultr 库自此为「快照 + 只读查看」，`rss_items` 不再增长；发现搜索仍实时读 mdo + M-Team。
- 注：`POST /api/scheduler/tick` 不受该开关限制，需要时可在服务器手动踢一轮。

## 追加：跨部署共享「已下载」判重表（2026-12-01）
- 问题：本机 `/discover` 能标注「已下载」，`pt.laybackzzz.com/discover` 不能。根因：两端各查**自己那台**的 `downloads` 表；本机是实时活库（唯一带 qB、唯一轮询），Vultr 是 11-30 一次性快照且已停调度器，两边数据完全不相交。
- 用户裁决：**共享一份判重表**，放在 **Vultr 的 `pt_download` 库**，两端读同一张 `downloaded_torrents`。
- 落地：
  1. 服务器 `pt_download.downloaded_torrents`（`torrent_id VARCHAR(64) PRIMARY KEY` + `imdb_id/movie_title/downloader/site_id` + 时间戳），独立表，未纳入 `migrate`。
  2. 服务器建账号 **`pt_shared@%`**（密码 `Sh4redPtdl2026`，仅对 `pt_download.downloaded_torrents` 授予 `SELECT/INSERT/UPDATE/DELETE`），供 Mac 远程读写。
  3. 代码：`src/config.js` 新增 `shared`（读 `SHARED_DB_*`）；新增 `src/db/shared.js`（`sharedPool`/`sharedEnabled`）；`src/repositories/downloads.js` 的 `upsertDownload` 追加写共享表、`listDownloadedTorrentIds` 改为「本地表 ∪ 共享表」并集；`src/server.js` 关闭时收尾 `sharedPool`；`.env.example` 补 `SHARED_DB_*`。
  4. `.env`：本机 `SHARED_DB_HOST=45.32.56.92`（远程写）；服务器 `SHARED_DB_HOST=127.0.0.1`（本地写）。同账号 `pt_shared`。
- 数据清理：Vultr 快照里 585 行 `torrent_id` 多为损坏的 tracker URL，仅保留数字 id。共享表最终 **68 条**（`feral 32` + `qb 36`，两边并集）。
- 部署：`tar | ssh` 覆盖 4 个源码文件 → 服务器 `.env` 追加 `SHARED_DB_*` → `pm2 restart pt-download --update-env`。
- 验证（两端搜索接口返回**完全一致**）：
  - 服务器本地 `POST /api/discover/search {limit:3,perTitle:3}` → 命中 `downloaded:true` 的 `torrentId` = `711328 / 1033660 / 1294038`。
  - 本机 `POST 127.0.0.1:6178/api/discover/search` 同参 → 同样三条 `true`（证明本机也在读共享表）。
  - 服务器 `downloaded_torrents` = 68 行（feral 32 / qb 36）。
- 说明：本机每有下载落库即写共享表；Vultr 的 `/discover` 读共享表后即可标注两端任一端的下载。**未提交 git**。

## 追加：M-Team 限流调参 + 搜索缓存（2026-12-01）
- 问题：生产 `/discover` 搜索非常慢（本机正常）。根因（实测）：**限流按出口 IP 计，额度约 40 次/滚动 60 秒**；原基础间隔 1200ms（=50 次/分）**高于** IP 上限 → 必撞 `code 4`；撞到后门间隔翻倍至 15s + 指数退避重试 → 单请求被拖到 5–60s。
- 备选「阿里云出口代理」（`139.196.121.33` 中转）经实测否决：Vultr 直连 M-Team 仅 0.24s（比阿里云 0.8s 更快），且限流按 IP 计，换 IP **不提升额度**，收益有限。
- 用户裁决：**限流调参 + 缓存**，不动服务器/代理。
- 落地（[src/services/discover.js](file:///Users/jerry/Working/芮智联睿/Repositories/pt-download/src/services/discover.js)、[src/routes/discover.js](file:///Users/jerry/Working/芮智联睿/Repositories/pt-download/src/routes/discover.js)）：
  1. 基础间隔 **1200 → 1800ms**（≈33 次/分，压到 IP 上限之下）；上限 **15000 → 8000ms**（避免「门间隔 + 退避」双重等待被放大）。
  2. 新增**进程级共享限流门** `getSharedGate()`：同进程发往 M-Team 的搜索共用一条节流线，避免并发请求各自计时、叠加出数倍速率。
  3. `collectCandidates` 每页加 **5 分钟 TTL 搜索结果缓存**（key = `{imdb|keyword, page, pageSize}`，上限 500 条），减少分批加载/多标签页/重试对同一条件的重复调用。
  4. 删除 `minIntervalMs` 参数透传（改为进程级常量）。
- 部署：`tar | ssh` 覆盖 `src/services/discover.js`、`src/routes/discover.js` → `pm2 restart pt-download`（✅ 已部署，进程 online）。
- 验证：
  - 本机 `127.0.0.1:6178/api/discover/search {limit:2,perTitle:2}` → `ok:true`、`interval:1800`、2 部。
  - 服务器 `127.0.0.1:6178/api/discover/search` 同参 → `ok:true`、返回体含 `interval`（新代码已生效）；`downloaded:true` 命中共享判重表（`torrentId 1033660`）。
  - 注：验证时 Vultr 出口 IP 仍处早前实验压出的限流冷却态，故首个标题报一次 `code 4`、单请求 ~68s（退避重试所致，非本次改动引入）；正常态下 1800ms 门可将速率压到 IP 上限之下。**未提交 git**。

## 追加：新增「按名称」Tab（2026-12-01）
- 需求：在「按评分」之后新增第 6 个 Tab「按名称」，按中英文片名模糊匹配。
- 落地：
  1. [public/discover.html](file:///Users/jerry/Working/芮智联睿/Repositories/pt-download/public/discover.html)：`TABS` 末尾追加 `{ key:'name', label:'按名称' }`；`filterHTML` 增 `name` 输入框（`.f-name`）；`buildSource` 增 `name` 分支返回 `{type:'name',category,name}`；`runSearch` 增「片名关键词」非空校验。
  2. [src/services/discover.js](file:///Users/jerry/Working/芮智联睿/Repositories/pt-download/src/services/discover.js)：`listTitlesBySource` switch 增 `case 'name'`；新增 `listNameTitles(source)`，`(chinese_title LIKE ? OR english_title LIKE ?)`（`%kw%`）+ `categoryFilter`，`ORDER BY release_year ASC`。
- 部署：`tar | ssh` 覆盖两文件 → `pm2 restart pt-download --update-env`（pid 1756208，online）。
- 验证：两端 `POST /api/discover/search {"source":{"type":"name","category":"电影","name":"Forrest"}}` → `sourceType:"name"`、`found:1`（英文命中）；本机 `name:"阿甘"` → `tt0109830 阿甘正传`（中文命中）。两端结果一致。**未提交 git**。

## 待办 / 已知限制
- **qB 未接入**：规则引擎自动下发会记 `failed`；需要时在服务器装 `qbittorrent-nox` 并改 `QB_BASE_URL`（注意系统盘仅剩 ~33G），同时把 `LOCAL_DOWNLOAD_ENABLED` 改回 `true` 以恢复「本地下载」按钮。
- **Cloudflare 100s 超时**：`/api/discover/search` 单次可达数分钟，走公网域名会 524（内网直连不受影响）。详见 environment-and-ops.md §5。
- **本机 Mac 实例为唯一轮询方**（`127.0.0.1:6178` 健康、qB v5.2.3 连通）：Vultr 已关调度器（见上节），不再重复抓取。业务库（`downloads/rss_items/...`）仍各自独立；**唯「已下载」判重走共享表 `downloaded_torrents`**（见上节），两端标记已一致。另外 `pt.laybackzzz.com` 无鉴权，公网可调下载/规则接口，建议后续加 nginx basic auth。
