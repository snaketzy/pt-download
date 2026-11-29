# 影片下载生命周期追踪与删除 · 方案设计

> 项目：`pt-download`（下载下发端） + `moive-database-op`（片库/元数据端，下称 mdo） + `hls-pipeline-robot`（处理编排 Hub）
> 状态：**部分实现** —— pt-download 侧已有数据基座（`downloads` 表的身份字段），但上报埋点、事件时间线、删除状态机未落地；mdo / Hub 侧见 §0 总览
> 关联：`docs/discover-multitab-design.md`、`hls-pipeline-robot/docs/PIPELINE.md`
> 修订：v1 —— 追踪数据**统一落 mdo**；删除策略为「自动删除 + 人工兜底」
> 修订：v2 —— 核对实现现状：修正 §2.1 关于 `downloads` 表的事实描述，新增 §0 实现状态总览（口径与 `discover-multitab-design.md` 一致）

---

## 0. 实现状态总览（v2 核对）

> 结论：**部分实现**。pt-download 侧现有 `downloads` 表（[schema.sql L61-L94](file:///Users/jerry/Working/芮智联睿/Repositories/pt-download/src/db/schema.sql#L61-L94)）已具备身份字段（`imdb_id` / `movie_title` / `downloader` / `torrent_id`）与 `is_protected` 保护位，可作为生命周期「身份」与「保护」的起点；但上报埋点、事件时间线、最终去向、删除状态机均**未落地**。mdo 侧的生命周期表与接口、Hub 侧埋点同样未实现。

| 章节 | 内容 | 负责仓库 | 状态 |
|---|---|---|---|
| §4.1 / §4.2 | 建 `download_lifecycle` / `download_lifecycle_event` | mdo | ⏳ 未实现（需在 mdo 仓库核对） |
| §4.3 | `movie_info_reference.deleted` 兼容列 | mdo | ⏳ 未实现（需在 mdo 仓库核对） |
| §5 | `POST/GET /api/lifecycle/*` + `MDO_APP_KEY` 鉴权 | mdo | ⏳ 未实现（需在 mdo 仓库核对） |
| §6.1 | pt-download 上报埋点（`downloadCandidate` / `dispatch`）+ 清理接入 | pt-download | ⚠️ 部分实现（仅 `downloads` 表身份字段就绪；上报与清理未接，见 §2.1） |
| §6.2 | Hub 阶段推进时上报 | hls-pipeline-robot | ⏳ 未实现（Hub 本身尚未实现，见 §12） |
| §6.3 | mdo `library_sync` 上报 + `dest_*` 回填 | mdo | ⏳ 未实现（需在 mdo 仓库核对） |
| §7 / §8 | 删除状态机 + 对账兜底 | pt-download / Hub | ⏳ 未实现（现有 [seed.js](file:///Users/jerry/Working/芮智联睿/Repositories/pt-download/src/services/seed.js) 做种清理是独立逻辑，未接生命周期） |
| §9 | mdo web 生命周期页 | mdo | ⏳ 未实现（可选） |

> 说明：`downloads` 表字段仅覆盖「身份」与「保护」，**事件时间线、最终去向、删除状态机**均需在 mdo 新增表中落地。

---

## 1. 背景与目标

### 1.1 需求
对**每一部由本系统下载的影片**，都要能回答四个问题，且形成闭环：

1. **什么时候下载的** —— 下载入队时间。
2. **下载后被哪些系统调用处理过、什么时候处理的** —— 各环节（分离 / 转码 / 更名 / 上传 / 入库）的处理方与时间线。
3. **最终去向是哪里** —— R2 / COS 前缀、播放地址、Emby 挂载点、入库影片 ID。
4. **最终必须被删除** —— 所有本系统下载的影片，在本系统及相关系统处理完成后，**最终都要被删除**（不残留本机文件与 qB 任务）。

### 1.2 目标
- 在 **mdo 建立唯一真相源**：一张「影片下载生命周期」主表 + 一张「处理事件」流水表，按 `identity_key` 归集。
- 各系统以**事件上报**方式写入 mdo，形成可追溯的时间线。
- 建立**删除状态机**：满足条件自动删除，异常/超期进入人工兜底队列，并用对账保证「应删必删」。

### 1.3 核心原则
- **单一真相源**：追踪数据只落 mdo，其它系统只上报、不各自维护。
- **事件驱动、幂等**：每个环节上报 `(stage, system, status, occurred_at)` 事件；重复上报按唯一键幂等。
- **职责分离**：mdo 记录状态与去向；**文件由「持有该文件的系统」删除**（qB 任务与下载目录由 pt-download；Hub 工作目录由 Hub）。
- **删除有保证**：状态机 + 对账兜底，任何一步异常都不能让文件「无声残留」。

---

## 2. 现状与缺口

### 2.1 各系统现状（实测）

| 系统 | 角色 | 现状追踪能力 | 缺口 |
|---|---|---|---|
| `pt-download` | 下载下发 | [downloads](file:///Users/jerry/Working/芮智联睿/Repositories/pt-download/src/db/schema.sql#L61-L94) 表含 qB 做种统计 + 身份字段（`imdb_id` / `movie_title` / `downloader` / `torrent_id`）与 `is_protected` 保护位 | **有影片身份，但无处理事件时间线、无最终去向、无删除状态机** |
| `moive-database-op` | 片库/元数据 | [movie_info_reference](file:///Users/jerry/Working/芮智联睿/Repositories/moive-database-op/apps/api/src/db/schema.sql#L291-L309) 有 5 个流程列；[storage_index](file:///Users/jerry/Working/芮智联睿/Repositories/moive-database-op/apps/api/src/db/schema.sql#L318-L331) 有去向信息 | 流程列为 `VARCHAR` 且**只记「已发生」、无时间、无处理方、无删除列** |
| `hls-pipeline-robot` | 处理编排 Hub | 设计有 `ingest_jobs` / `job_stage_runs` / `library_registry` | **尚未实现**；且数据自成一套，未与 mdo 打通 |
| 分离/转码工具 | 执行 | 无 DB，内存任务 + 目录命名 | 无跨阶段追踪 |
| 上传/入库 | 执行 | 无 DB / 仅 R2 对象 | 无追踪 |

`movie_info_reference` 现有流程列实测（[schema.sql L295-L299](file:///Users/jerry/Working/芮智联睿/Repositories/moive-database-op/apps/api/src/db/schema.sql#L295-L299)）：

| 列 | 类型 | 语义 | 取值 |
|---|---|---|---|
| `downloaded` | VARCHAR(16) | 已下载 | `Y` |
| `collected` | VARCHAR(16) | 已收录 | `Y` |
| `demuxed` | VARCHAR(16) | 已分离 | `done` |
| `transcoded` | VARCHAR(16) | 已转码 | `done` |
| `uploaded` | VARCHAR(16) | 已上传 | `done` |

> **关键语义**：这些列只表达「做过没有」，**没有时间、没有处理方、没有最终去向、没有删除**，无法满足本需求。故不改用它们承载追踪，而是**新增专门的追踪表**；同时保留写入这些列以兼容现有阅读习惯（见 §4.3）。

### 2.2 目标链路
```
pt-download 下发 ─▶ qB 下载 ─▶ Hub(编排) ─▶ 分离(UHD-Ripper/Extract_Video) ─▶ 转码(convert-video-to-hls)
      ─▶ 更名(imdb) ─▶ 上传(batch-upload-HLS-to-R2 → R2/COS) ─▶ 入库(mdo/Emby) ─▶ 删除
   └────────────────── 全链路事件上报到 mdo（唯一真相源）──────────────────┘
```

### 2.3 删除的现状矛盾（必须解决）
- `pt-download` 走**做种**路线（[seed.js](file:///Users/jerry/Working/芮智联睿/Repositories/pt-download/src/services/seed.js)）：按分享率 / 做种时长（H&R）决定清理候选，人工确认删除。
- `hls-pipeline-robot` 走**不做种**路线（[PIPELINE.md](file:///Users/jerry/Working/芮智联睿/Repositories/hls-pipeline-robot/docs/PIPELINE.md#L95-L99)）：下载完成即把文件移出 qB 并**移除种子**。

两条路线的删除**执行者与时机不同**。本方案不强行统一路线，而是**统一「追踪与删除状态」**：无论走哪条，最终都要在 mdo 落到 `cleanup_state='done'`（见 §8）。

---

## 3. 设计总览

### 3.1 数据流
```
              ┌─────────────────────── mdo（唯一真相源）───────────────────────┐
              │  download_lifecycle（主表：身份 / 下载时间 / 去向 / 删除状态）   │
              │  download_lifecycle_event（流水：stage × system × 时间 × 结果）  │
              └───────────────────────────────────────────────────────────────┘
                    ▲            ▲              ▲            ▲            ▲
                    │            │              │            │            │
               pt-download    Hub 编排     分离/转码      上传/入库      mdo 自身
              （downloaded）（各阶段）  （引擎名上报）（upload_remote）（library_sync / cleanup）
```

### 3.2 阶段与系统词表（对齐 hls-pipeline-robot）
`stage`（阶段，取 [PIPELINE.md](file:///Users/jerry/Working/芮智联睿/Repositories/hls-pipeline-robot/docs/PIPELINE.md#L11-L17) 口径）：

```
downloaded → upload_123 → extract → encode_hls → rename_imdb → upload_remote → library_sync → cleanup
```

`system`（实际处理方）：

| system | 含义 |
|---|---|
| `pt-download` | 下载下发 |
| `hls-pipeline-robot` | 编排 Hub（阶段推进） |
| `UHD-Ripper` / `Extract_Video` | 分离引擎（原盘 / 压制） |
| `convert-video-to-hls` | HLS 转码 |
| `batch-upload-HLS-to-R2` | 上传 R2/COS |
| `moive-database-op` | 入库 / 元数据 / 播放地址 |

> `extract` 阶段用 `system` 区分实际引擎（原盘→`UHD-Ripper`，压制→`Extract_Video`），即「被哪个系统处理过」由事件行的 `system` 精确表达。

---

## 4. 数据模型（mdo 新增，⏳ 未实现，待 mdo 落地）

> 落点：`moive-database-op/apps/api/src/db/schema.sql` + `db-migrate`（`IF NOT EXISTS`）。
> 写入方式：与 [movieReference.ts](file:///Users/jerry/Working/芮智联睿/Repositories/moive-database-op/apps/api/src/db/movieReference.ts) 一致，走 `getPool()` **直连 MySQL**（不入内存快照，避免防抖延迟）。

### 4.1 主表 `download_lifecycle`
```sql
CREATE TABLE IF NOT EXISTS `download_lifecycle` (
  `id`             BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `identity_key`   VARCHAR(128) NOT NULL COMMENT '归集键：imdb_id > infohash > norm(title)+year',
  `imdb_id`        VARCHAR(16)  NOT NULL DEFAULT '' COMMENT 'IMDb Code，缺失为空串',
  `infohash`       CHAR(40)     DEFAULT NULL COMMENT 'qB infohash（PT 来源）',
  `title`          VARCHAR(512) DEFAULT NULL COMMENT '下载时的种子/影片名',
  `release_year`   SMALLINT UNSIGNED DEFAULT NULL,
  `source_system`  VARCHAR(32)  NOT NULL DEFAULT 'pt-download' COMMENT '发起下载的系统',
  `source_type`    VARCHAR(16)  DEFAULT NULL COMMENT 'award/director/actor/year/rating/rss/rule',
  `site_id`        INT UNSIGNED DEFAULT NULL COMMENT 'PT 站点',
  `size_bytes`     BIGINT UNSIGNED DEFAULT NULL,
  `save_path`      VARCHAR(1024) DEFAULT NULL COMMENT 'qB 落地目录',
  `downloaded_at`  DATETIME(3)  NOT NULL COMMENT '下载入队时间（问题①）',
  `stage`          VARCHAR(24)  NOT NULL DEFAULT 'downloaded' COMMENT '当前阶段（= 最新事件 stage）',
  `state`          ENUM('active','completed','failed','awaiting_decision','cancelled')
                   NOT NULL DEFAULT 'active' COMMENT '处理总状态',
  -- 最终去向（问题③）
  `dest_r2_prefix`  VARCHAR(255)  DEFAULT NULL,
  `dest_cos_prefix` VARCHAR(255)  DEFAULT NULL,
  `dest_play_url`   VARCHAR(1024) DEFAULT NULL,
  `dest_emby_path`  VARCHAR(1024) DEFAULT NULL,
  `dest_movie_id`   INT UNSIGNED  DEFAULT NULL COMMENT 'mdo movies.id',
  -- 删除状态（问题④）
  `cleanup_state`  ENUM('pending','eligible','requested','done','failed')
                   NOT NULL DEFAULT 'pending' COMMENT '删除状态机',
  `cleanup_system` VARCHAR(32)  DEFAULT NULL COMMENT '实际执行删除的系统',
  `deleted_at`     DATETIME(3)  DEFAULT NULL,
  `created_at`     DATETIME(3)  NOT NULL,
  `updated_at`     DATETIME(3)  NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_dl_identity` (`identity_key`),
  KEY `idx_dl_imdb` (`imdb_id`),
  KEY `idx_dl_infohash` (`infohash`),
  KEY `idx_dl_cleanup` (`cleanup_state`, `state`),
  KEY `idx_dl_downloaded_at` (`downloaded_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci ROW_FORMAT=DYNAMIC COMMENT='影片下载生命周期';
```

### 4.2 事件流水 `download_lifecycle_event`
```sql
CREATE TABLE IF NOT EXISTS `download_lifecycle_event` (
  `id`           BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `lifecycle_id` BIGINT UNSIGNED NOT NULL,
  `stage`        VARCHAR(24) NOT NULL COMMENT 'downloaded/upload_123/extract/encode_hls/rename_imdb/upload_remote/library_sync/cleanup',
  `system`       VARCHAR(32) NOT NULL COMMENT '实际处理方（问题②）',
  `status`       ENUM('started','succeeded','failed','skipped') NOT NULL,
  `occurred_at`  DATETIME(3) NOT NULL COMMENT '处理时间（问题②）',
  `detail_json`  JSON DEFAULT NULL COMMENT '产物路径/字节数/耗时/错误/引擎参数等',
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_dle_dedup` (`lifecycle_id`, `stage`, `system`, `status`, `occurred_at`),
  KEY `idx_dle_lifecycle` (`lifecycle_id`, `occurred_at`),
  KEY `idx_dle_stage` (`stage`, `status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci ROW_FORMAT=DYNAMIC COMMENT='影片下载处理事件流水';
```

> `uk_dle_dedup` 让**重复上报幂等**（同一阶段/系统/结果/时间戳只记一次）；`occurred_at` 由上报方给出，缺省取服务端时间。

### 4.3 `movie_info_reference` 兼容列（可选、低风险）
为兼容人工阅读习惯，在 upsert 生命周期时**顺带**把既有 5 列置位，并新增一列 `deleted`：

```sql
ALTER TABLE `movie_info_reference`
  ADD COLUMN `deleted` VARCHAR(16) DEFAULT NULL COMMENT '已删除（Y）';
```

- `downloaded/collected/demuxed/transcoded/uploaded/deleted` 仅作**人读投影**，**权威数据以新表为准**；写失败不影响主流程。

---

## 5. 接口设计（mdo 新增，⏳ 未实现，待 mdo 落地）

> 框架：Fastify，注册于 [routes/index.ts](file:///Users/jerry/Working/芮智联睿/Repositories/moive-database-op/apps/api/src/routes/index.ts)，前缀 `/api/lifecycle`。
> 鉴权：新增轻量共享密钥 `x-app-key`（新增 `MDO_APP_KEY` 环境变量），仅保护 `/api/lifecycle/*` 的**写**接口；读接口默认开放（与现有 `/api` 一致）。

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/lifecycle/events` | **上报**：upsert 主表 + 追加事件（幂等）。各系统统一入口 |
| GET | `/api/lifecycle` | 列表：`?state=&cleanupState=&imdb=&since=&limit=&offset=` |
| GET | `/api/lifecycle/:identityKey` | 详情：主表 + 事件时间线 + 去向 |
| POST | `/api/lifecycle/:id/cleanup` | 删除状态流转：`eligible` / `requested` / `done` / `failed`（自动或人工兜底调用） |

### 5.1 `POST /api/lifecycle/events` 契约
请求：
```jsonc
{
  "identity": {
    "imdbId": "tt0114369",          // 可空；空则用 infohash / title+year 归集
    "infohash": "…",                 // 可空
    "title": "Se7en.1995.UHD.BluRay…",
    "releaseYear": 1995,
    "sourceSystem": "pt-download",
    "sourceType": "rating",
    "siteId": 1,
    "sizeBytes": 123456789,
    "savePath": "/Volumes/Media/Downloads/pt-4k",
    "downloadedAt": "2026-11-25T10:00:00+08:00"
  },
  "event": {
    "stage": "downloaded",           // 见 §3.2 词表
    "system": "pt-download",
    "status": "succeeded",
    "occurredAt": "2026-11-25T10:00:00+08:00",
    "detail": { "hash": "…", "category": "pt-4k" }
  }
}
```
响应：`{ ok: true, lifecycleId: 123, identityKey: "imdb:tt0114369", stage: "downloaded", state: "active" }`

服务端行为：
1. 计算 `identity_key`（优先级 `imdb_id` → `infohash` → `norm(title)+year`）。
2. `INSERT ... ON DUPLICATE KEY UPDATE` 主表（首见时写 `downloaded_at` / 身份字段；已存在时仅更新 `stage` / `state` / `updated_at` 及本次携带的去向字段）。
3. 追加事件行（`uk_dle_dedup` 幂等）。
4. **阶段→总状态**映射：`upload_remote succeeded` 或 `library_sync succeeded` → `state='completed'`；`failed` → `state='awaiting_decision'`；`cleanup done` → `cleanup_state='done'`、`deleted_at=now`。
5. 顺带更新 `movie_info_reference` 对应流程列（§4.3）。

### 5.2 `POST /api/lifecycle/:id/cleanup` 契约
```jsonc
{ "to": "eligible|requested|done|failed", "system": "pt-download", "reason": "ratio≥1.0 & seeding≥72h" }
```
- `done` 时写入 `cleanup_system` 与 `deleted_at`，并追加 `cleanup/succeeded` 事件。

---

## 6. 各系统埋点与对接

### 6.1 pt-download（下载 + qB 清理执行者，⚠️ 部分实现）
- **上报「已下载」**：
  - `downloadCandidate`（[discover.js L411](file:///Users/jerry/Working/芮智联睿/Repositories/pt-download/src/services/discover.js#L411)）：携带搜索结果的 `imdb` 上报 `downloaded` 事件。
  - 规则下发 `dispatch`（[runner.js](file:///Users/jerry/Working/芮智联睿/Repositories/pt-download/src/engine/runner.js#L154-L184)）：用 `item.meta.imdb`（RSS 描述 ◎IMDb 解析所得）上报。
- **本地「已下载」标记（已实现）**：粒度是**种子**——「影片发现」候选只按 `torrent_id`（M-Team 种子 id）精确匹配（`listDownloadedTorrentIds`）。M-Team 的规则下发经 `extractMteamTorrentId` 从 RSS `guid`（即 M-Team 种子 id）取到种子 id 并写入 `torrent_id`，同样精确标记对应候选；非 M-Team 站点无 M-Team 种子 id，`torrent_id` 留空。`imdb_id`/`movie_title` 仅作元数据，**不参与标记**。
- **清理执行**：扩展 [seed.js](file:///Users/jerry/Working/芮智联睿/Repositories/pt-download/src/services/seed.js) 的 `computeCandidates/applyCleanup`，在「做种策略达标」**且**「mdo 生命周期 `state='completed'`」时进入自动清理；删除后回调 `cleanup done`。
- **新增配置**：`MDO_API_BASE`、`MDO_APP_KEY`（[config.js](file:///Users/jerry/Working/芮智联睿/Repositories/pt-download/src/config.js)）。

### 6.2 hls-pipeline-robot（Hub，事件汇聚点，⏳ 未实现，随 Hub 落地）
- 阶段推进时（`POST /api/jobs/:id/stage` 处理逻辑内）**同时**向 mdo 上报 `stage` 事件，`system` 填实际引擎（`extract` 阶段按 `media_kind` 填 `UHD-Ripper`/`Extract_Video`）。
- `download_completed` → 上报 `downloaded` 事件。
- `upload_remote` 成功 → 上报去向（`r2/cos_prefix`、`play_url`）。
- `cleanup` 阶段 → 上报 `cleanup done`。
- 分离/转码/上传工具**无需各自直连 mdo**，由 Hub 统一代报（工具名通过 `system` 表达）。

### 6.3 mdo 自身（⏳ 未实现）
- `library_sync`（[storageIndex.ts](file:///Users/jerry/Working/芮智联睿/Repositories/moive-database-op/apps/api/src/services/storageIndex.ts) 刷新 `storage_index` / 入库）成功后上报 `library_sync succeeded`，并写 `dest_*`（含 `dest_movie_id`、`dest_emby_path`）。

### 6.4 上报方式
- 统一 HTTP `POST /api/lifecycle/events`（`x-app-key`），带**本地重试队列**（失败入内存队列、指数退避重投）；上报失败**不得阻塞**下载/处理主流程。

---

## 7. 删除状态机

```
pending ──条件满足──▶ eligible ──发起删除──▶ requested ──删除成功──▶ done
   ▲                     │                      │
   └── 条件未满足 ────────┘                      └── 删除失败/异常 ──▶ failed ──人工兜底──▶ requested
```

| 状态 | 含义 | 进入条件 |
|---|---|---|
| `pending` | 处理未完成或做种未达标 | 默认 |
| `eligible` | 可删（条件满足） | `state='completed'` **且** 做种策略达标（ratio ≥ target 且 seeding ≥ min hours）**且** 未受保护 |
| `requested` | 已发起删除 | 自动清理任务 / 人工确认 |
| `done` | 已删除 | 文件与 qB 任务均已清除，写 `deleted_at` |
| `failed` | 删除失败/异常 | 删除报错，或超期未完成 |

---

## 8. 删除的「保证」机制

### 8.1 两条执行路径
- **Hub 路径（不做种）**：Hub 在各阶段成功后**已自行删除** `raw/`、`extracted/`、`out/<imdb>/`（见 [PIPELINE.md 文件生命周期](file:///Users/jerry/Working/芮智联睿/Repositories/hls-pipeline-robot/docs/PIPELINE.md#L237-L245)），并上报 `cleanup done`。pt-download 只需在策略满足后从 qB 移除任务（若仍有）。
- **pt-download 路径（做种）**：pt-download 按 [seed_policies](file:///Users/jerry/Working/芮智联睿/Repositories/pt-download/src/db/schema.sql#L90-L100) 自动 `deleteFiles=true` 清理，上报 `cleanup done`。

### 8.2 不变式
> **任何由 pt-download 下发的种子，最终必须到达 `cleanup_state='done'`；否则必须处于人工兜底队列并持续告警。**

### 8.3 对账兜底（定时）
- pt-download（或 Hub）**每日**拉取 mdo `GET /api/lifecycle?cleanupState=pending|eligible|requested|failed`：
  - 与 qB 现存任务比对 → 产出「**应删未删**」清单；
  - `state='completed'` 且策略达标但未删 → 自动置 `eligible` → `requested` → 执行删除；
  - `state='awaiting_decision'` 或 `downloaded_at` 超期（默认 30 天）未完成 → 置 `failed` 并告警，进入**人工兜底队列**。
- 人工兜底：在 mdo 提供「待人工清理」列表（§9），人工决策 `abort`（保留/删除）或 `retry`。

### 8.4 删除的可审计性
- 每次删除写 `cleanup/succeeded` 事件，`detail_json` 记录被删路径、字节数、执行系统；`deleted_at` 落主表。删除记录**永不物理删除**（流水表只增不改）。

---

## 9. 可视化（mdo web，可选）
在 mdo 后台新增「下载生命周期」页：
- 列表：身份 / 下载时间 / 当前阶段 / 处理时间线摘要 / 去向 / 删除状态。
- 详情：事件时间线（stage × system × 时间 × 结果）。
- 「待人工清理」视图：`cleanup_state ∈ {failed}` 或超期记录，提供人工处置入口。

---

## 10. 验收标准
> 现状：以下**均未满足**（仅数据基座就绪，全链路未实现，见 §0）。

- [ ] 任一由 pt-download 下发的种子，mdo `download_lifecycle` 中存在一行，且含 `downloaded_at`。
- [ ] 每经过一个处理环节，`download_lifecycle_event` 新增一条（含 `system` 与 `occurred_at`）。
- [ ] `upload_remote` / `library_sync` 成功后，主表 `dest_*` 与 `state='completed'` 正确落库。
- [ ] 满足条件的记录能被**自动删除**，且 `cleanup_state='done'`、`deleted_at` 非空。
- [ ] 构造异常/超期记录，能被对账任务捞入人工兜底队列并告警。
- [ ] 重复上报不产生重复事件（`uk_dle_dedup` 生效）。
- [ ] 上报失败不阻塞 pt-download / Hub 主流程。

---

## 11. 实施阶段与任务拆分
| 阶段 | 仓库 | 任务 | 交付 | 状态 |
|---|---|---|---|---|
| P0 | mdo | 建 `download_lifecycle` / `download_lifecycle_event` + `movie_info_reference.deleted` + 迁移 | 表就绪 | ⏳ 未开始 |
| P0 | mdo | 新增 `routes/lifecycle.ts`（events / list / detail / cleanup）+ `MDO_APP_KEY` 鉴权 | 接口就绪 | ⏳ 未开始 |
| P1 | pt-download | 新增 mdo 上报客户端（重试队列）+ `downloadCandidate` / `dispatch` 埋点 | 上报就绪 | ⏳ 未开始 |
| P1 | pt-download | `seed.js` 清理逻辑接入生命周期（自动删除 + 回调 cleanup） | 删除闭环 | ⏳ 未开始 |
| P2 | hls-pipeline-robot | 阶段推进时同步上报 mdo；`extract` 上报实际引擎 | 事件汇聚 | ⏳ 未开始 |
| P2 | mdo | `library_sync` 上报 + `dest_*` 回填 | 去向就绪 | ⏳ 未开始 |
| P3 | pt-download / Hub | 每日对账任务 + 「应删未删」告警 | 兜底就绪 | ⏳ 未开始 |
| P4 | mdo web | 生命周期页 + 待人工清理视图 | 可视化 | ⏳ 未开始 |
| P5 | 联调 | 端到端：下载 → 处理 → 去向 → 删除 | 通过验收 | ⏳ 未开始 |

---

## 12. 风险与待决项
| 项 | 说明 | 处理 |
|---|---|---|
| 删除路线冲突 | pt-download 做种 vs Hub 不做种 | 本方案统一「状态」不统一「路线」；按来源判定执行者（§8.1） |
| `identity_key` 归集 | 无 imdb 时靠 infohash / 标题归集，可能分裂 | 优先 imdb；Hub `identify` 阶段补全 imdb 后**合并**同 infohash 记录 |
| 上报可靠性 | 各系统偶发上报失败 | 本地重试队列 + 对账兜底 |
| 写 mdo 权限 | 当前 pt-download 对 mdo 为只读连接 | 改用 mdo HTTP API（`x-app-key`），不新增直连写权限 |
| mdo 无鉴权现状 | 现有 `/api` 默认开放 | 仅对 `/api/lifecycle/*` 写接口加 `x-app-key`，不改动其余路由 |
| Hub 尚未实现 | `ingest_jobs` 等仅为设计 | P2 埋点随 Hub 落地同步进行 |

---

## 附：字段与文件速查
- mdo 新增表：`download_lifecycle` / `download_lifecycle_event`（§4）。
- mdo 新接口：`POST /api/lifecycle/events`、`GET /api/lifecycle`、`GET /api/lifecycle/:identityKey`、`POST /api/lifecycle/:id/cleanup`。
- 阶段词表：`downloaded / upload_123 / extract / encode_hls / rename_imdb / upload_remote / library_sync / cleanup`。
- 系统词表：`pt-download / hls-pipeline-robot / UHD-Ripper / Extract_Video / convert-video-to-hls / batch-upload-HLS-to-R2 / moive-database-op`。
- 新增环境变量：mdo `MDO_APP_KEY`；pt-download `MDO_API_BASE`、`MDO_APP_KEY`。
- 关键代码位置：
  - pt-download 上报点：[discover.js L411](file:///Users/jerry/Working/芮智联睿/Repositories/pt-download/src/services/discover.js#L411)、[runner.js](file:///Users/jerry/Working/芮智联睿/Repositories/pt-download/src/engine/runner.js#L154-L184)、[seed.js](file:///Users/jerry/Working/芮智联睿/Repositories/pt-download/src/services/seed.js)。
  - mdo 落点：[schema.sql](file:///Users/jerry/Working/芮智联睿/Repositories/moive-database-op/apps/api/src/db/schema.sql)、[routes/index.ts](file:///Users/jerry/Working/芮智联睿/Repositories/moive-database-op/apps/api/src/routes/index.ts)、[mysql.ts](file:///Users/jerry/Working/芮智联睿/Repositories/moive-database-op/apps/api/src/db/mysql.ts)。
  - Hub 阶段：[PIPELINE.md](file:///Users/jerry/Working/芮智联睿/Repositories/hls-pipeline-robot/docs/PIPELINE.md)、[ARCHITECTURE.md](file:///Users/jerry/Working/芮智联睿/Repositories/hls-pipeline-robot/docs/ARCHITECTURE.md)。
