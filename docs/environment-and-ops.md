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
