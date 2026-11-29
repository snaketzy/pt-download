# 环境与运维规范 · pt-download

> 维护人：AI 助手（环境/端口/启动/本机依赖连通性有变更时同步更新本文件）
> 适用范围：本地开发环境、端口分配、启动流程、本机代理与远程依赖连通性
> 关联：[README.md](file:///Users/jerry/Working/芮智联睿/Repositories/pt-download/README.md)（快速开始）、[docs/download-target-progress.md](file:///Users/jerry/Working/芮智联睿/Repositories/pt-download/docs/download-target-progress.md)（任务进度清单）

---

## 1. 端口约定（前后端拆分，2026-11-30 起）

| 角色 | 端口 | 说明 |
|---|---|---|
| 后端 Fastify | **6178** | `.env` 的 `PORT`；提供 `/api/*` 与自带 `/discover` |
| 前端 Vite dev server | **5178** | 托管 `public/` 静态页，`/api` 反向代理到 6178 |

- 前端页面内 `fetch('/api/...')` 为相对路径，经 Vite 代理转发，**前端源码无需改动**。
- 后端自身仍提供 `/discover`；qB WebUI 入口注入（`ops/qb-webui-entry.mjs`）指向**后端**地址。
- 改动文件：`.env` / `.env.example`（`PORT=6178`）、`src/config.js`（兜底 6178）、`ops/qb-webui-entry.mjs`（兜底 6178）、`README.md`（URL 全量改 6178 + 快速开始补 `dev:web`）。
- 新增文件：`vite.config.js`（`root=public` / `port=5178` / `proxy /api → http://127.0.0.1:6178`）；`package.json` 增脚本 `dev:web` 与 devDependency `vite`。

## 2. 启动流程

```bash
npm run dev        # 后端 Fastify（http://127.0.0.1:6178）
npm run dev:web    # 前端 Vite dev server（http://127.0.0.1:5178），另开一个终端
```

- 两条命令各占一个终端；后端用 `node --watch`，改源码会自动重启。
- 运行态每轮会话终端会被重置，**上一轮的后台进程不会保留**，需重新拉起。
- 端口被占用（`EADDRINUSE`）时，先确认是否有遗留 `node` 进程占用 6178/5178。

健康检查与冒烟：

```bash
curl -s http://127.0.0.1:6178/health                 # {"ok":true,"db":"ok","qb":"v5.2.3"}
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:5178/discover            # 200
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:5178/api/discover/facets # 200（代理到后端）
```

## 3. 本机代理与远程依赖连通性（重要约定）

本机（Mac）运行 **Clash Verge（mihomo 内核）**，采用 **TUN + fake-IP** 模式，系统代理 `127.0.0.1:7897`，去往公网的流量默认按规则走代理节点。

**约定**：凡本机需要访问的**非 HTTP 远程服务**（如远程 MySQL 3306、其它自建 TCP 服务），若走代理节点被「吞端口」（TCP 建连成功但服务端不发首包），一律在 Clash Verge 全局扩展配置加入**直连规则**：

- 配置文件：`~/Library/Application Support/io.github.clash-verge-rev.clash-verge-rev/profiles/Merge.yaml`
- 写法（`prepend-rules` 置于规则表最前，订阅更新不丢）：

```yaml
prepend-rules:
  - IP-CIDR,45.32.56.92/32,DIRECT,no-resolve   # mdo 库主机（Vultr）
```

- 热重载生效（无需重启 Clash）：向 mihomo unix socket 发送
  `PUT /configs?force=true`（`--unix-socket /tmp/verge/verge-mihomo.sock`，`Authorization: Bearer set-your-secret`）。

> 说明：HTTP/HTTPS 服务走代理通常无碍；被吞端口的现象是「TCP 能连上但不返回任何字节」，与远端服务是否存活无关——排查时先用**无代理环境**（如阿里云上海跳板）直连同一地址做对照。

## 4. 故障记录：mdo 远程库 502（2026-11-30）

- **现象**：`/api/discover/facets`、`/people`、`/search` 全部 502，返回 `{"ok":false,"error":"Connection lost: The server closed the connection."}`；本地 `pt_download` 库正常。
- **排查结论**：远端 VPS（Vultr，`45.32.56.92`，MySQL 5.7.44）**健康**，根因在**本机代理**：
  1. 本机直连 `45.32.56.92:3306` 建连后服务端**不发首包**；`mysql` CLI 报 `Lost connection ... at 'reading initial communication packet'`。
  2. 从阿里云上海（无代理）直连同一地址 → **正常拿到 MySQL 握手** `5.7.44-log`；`:22` 亦回 `SSH-2.0-OpenSSH_9.2p1 Debian-2+deb12u10`。→ VPS 无问题。
  3. 本机 `route get 45.32.56.92` → 走 `utun4`（网关 `198.18.0.1`，Clash Verge TUN + fake-IP）。
  4. Clash 规则尾部 `GEOIP,CN,DIRECT` → `MATCH,良心云`，该 IP 落进「良心云」代理组；节点能过 HTTP（152ms）但**吞掉 3306**；mihomo API 测 `DIRECT` → 37ms（直连又快又通）。
- **修复**：按「第 3 节约定」把 `45.32.56.92/32` 加入 `DIRECT` 直连（`Merge.yaml` + 热重载）。
- **验证**：本机直连 3306 拿到 `N\x00\x00\x00\n5.7.44-log`；后端 `/api/discover/facets` 返回真实数据（奥斯卡 287 部 …）；前端 `:5178/api/discover/facets` → 200。
- **池自愈说明**：`mdoPool`（`src/db/mdo.js`，`mysql2.createPool`）在连接报错后由池丢弃死连接，代理改直连生效后新查询自动取到可用连接，**无需重启后端**。

## 5. 生产部署：Vultr（pt.laybackzzz.com，2026-11-30）

> 与本地 Mac 开发环境并存；本节只描述服务器侧。进度与逐步记录见 [docs/deploy-vultr-progress.md](file:///Users/jerry/Working/芮智联睿/Repositories/pt-download/docs/deploy-vultr-progress.md)。

| 项 | 值 |
|---|---|
| 主机 | Vultr `45.32.56.92`（BT 面板 · Debian 12 · node v24.22.1 · pm2 7.1.1） |
| 代码目录 | `/opt/pt-download`（本机 `tar \| ssh` 直传，不在服务器上 git） |
| 进程 | pm2 `pt-download` → `node src/server.js`，监听 `127.0.0.1:6178` |
| 数据库 | 同机 MySQL 5.7.44，库 `pt_download`，低权限账号 `pt_download@localhost` |
| 反向代理 | BT nginx vhost `pt.laybackzzz.com.conf`（listen 80 → `127.0.0.1:6178`） |
| 对外 | Cloudflare 代理（橙云）→ 源站 nginx:80（Flexible SSL），与 `op/wdm/openlist.laybackzzz.com` 同一模式 |

约定与要点：

- 服务器 `.env` 的 `DB_HOST` 与 `MDO_DB_HOST` 均用 **`127.0.0.1`**（与库同主机，勿写公网 IP）。
- 依赖用 `npm ci --omit=dev`：生产只需后端 Fastify，`/discover` 由后端直接提供，**不装 vite**。
- **未接 qB，且不轮询**：服务器 `POLL_ENABLED=false`——Vultr 只当公网「查看 + 发现搜索」入口，**不抓 RSS**，避免与本机实例重复抓取同一 M-Team RSS。
  「轮询 → 规则评估 → 下发」的角色留在**本机 Mac 实例**（它有 qB）。`/discover` 的 **Feral 下载不受影响**（SFTP 投递，与 qB、与调度器均解耦）。
  后端仍可手动踢一轮：`POST /api/scheduler/tick`（该端点不依赖开关）。
- **`LOCAL_DOWNLOAD_ENABLED=false`（服务器已设）**：`/discover` 的「本地下载 / 本地 · qBittorrent」按钮置灰禁用，`POST /api/discover/download {target:'local'}` 返回 `400`；**Feral 分支照常**。
  实现：`src/config.js` 读开关 → `/discover` 路由注入 `window.__PT_FLAGS__` → 前端 `LOCAL_DL_ENABLED` 控制按钮；本机开发环境默认 `true`（不设即开启）。
- Vultr MySQL root 密码由 BT 面板加密存于 `/www/server/panel/data/db/panel.db`（`BT-0x:` 前缀，用面板自带 `PluginLoader.db_decrypt` 解密）；部署时为项目另建低权限账号，不直接用 root。

运维命令：

```bash
pm2 restart pt-download          # 重启后端
pm2 logs pt-download             # 查看日志
# 改 nginx 后：
/www/server/nginx/sbin/nginx -t && /etc/init.d/nginx reload
# 改 .env 后：重传 .env（chmod 600）再 pm2 restart pt-download
```

**已知限制（Cloudflare 100s 超时）**：经 Cloudflare 代理时，源站响应超过 100s 会返回 `524`。
`/api/discover/search` 因 M-Team 限流单次可达数分钟，走公网域名会 524；**服务器本地直连 `127.0.0.1:6178` 不受影响**。
若需公网长请求，可选方案：把该记录改为 DNS only（灰云）并让源站在 443 直接终结 TLS——注意当前 443 已被 `sni-relay.py`（TMDB/TVDB 反代）占用，需先挪。
