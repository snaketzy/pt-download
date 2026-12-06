# Discover 多 Tab 搜索 · 方案设计

> 项目：`pt-download`（搜索/下发端） + `moive-database-op`（片库/元数据端，下称 mdo）
> 状态：**部分实现** —— pt-download 侧（§5~§7、§6.2 接口）已全部落地；mdo 侧（§4 索引表与采集脚本）由 `moive-database-op` 仓库负责，需在 mdo 仓库核对是否就绪
> 关联页面：`GET /discover`
> 修订：v2 —— 数据源由「扩充 `movies`」改为「独立索引表」（`movies` 是已入库影片库，禁止写入未入库影片）
> 修订：v3 —— 逐节标注实现状态（见 §0 总览）
> 修订：v4 —— 新增「父级类目」层（电影 / 电视 / 纪录片 / 动漫 / 体育），现有 5 Tab 归属「电影」，请求携带 `category`（见 §1.4、§5.1、§6.3）
> 修订：v5 —— 补齐按名称、M-Team 全站种子关键词和即时下发反馈的现行规范（见 §5、§6.3、§8）。

---

## 0. 实现状态总览（v3 核对）

| 章节 | 内容 | 负责仓库 | 状态 |
|---|---|---|---|
| §4.2 / §4.4 | 建 `movie_discover_index` / `movie_discover_credit` + 迁移 | mdo | ⏳ 需在 mdo 仓库核对（pt-download 已按此表结构读取） |
| §4.3 | 采集脚本填充索引表 | mdo | ⏳ 需在 mdo 仓库核对 |
| §5 / §7 | 前端 7 Tab + 固定视口 + 自动补全 + 即时下发反馈 | pt-download | ✅ 已实现（[public/discover.html](../public/discover.html)） |
| §6.1 | `listTitlesBySource` / `searchBySource` / `listPeople` 读索引表 | pt-download | ✅ 已实现（[services/discover.js](file:///Users/jerry/Working/芮智联睿/Repositories/pt-download/src/services/discover.js#L164-L275)） |
| §6.2 | `facets` 扩展 + `people` 新增 + `search` 增加 `source` | pt-download | ✅ 已实现（[routes/discover.js](file:///Users/jerry/Working/芮智联睿/Repositories/pt-download/src/routes/discover.js#L19-L83)） |
| §6.3 | `search` 契约（`source` 入参 + 结果 `sourceType`） | pt-download | ✅ 已实现（[services/discover.js](file:///Users/jerry/Working/芮智联睿/Repositories/pt-download/src/services/discover.js#L325-L386)） |
| §1.4 / §5.1 | 父级类目层（`source.category` 贯穿前后端 + 未加列时容错降级） | pt-download | ✅ 已实现（[discover.js](file:///Users/jerry/Working/芮智联睿/Repositories/pt-download/src/services/discover.js#L15-L47)、[discover.html](file:///Users/jerry/Working/芮智联睿/Repositories/pt-download/public/discover.html#L226-L234)） |
| §4.2 / §4.6 | `movie_discover_index` 增 `category` 列并填充类目数据 | mdo | ⏳ 需在 mdo 仓库核对（未加列时非「电影」类目返回空片单） |
| §3 | 数据缺口（依赖 mdo 索引表的数据规模） | mdo | ⏳ 依赖 §4 数据填充 |

---

## 1. 背景与目标

### 1.1 背景
改造前 `/discover` 是单 tab 页：只能「按奖项」从 mdo 片单取一批影片，再逐部到 M-Team 按 IMDb 反查候选种子，人工挑种子下发 qB。
（**现状**：多 Tab 已实现，见 §0。）

### 1.2 目标
把 `/discover` 改成**多 Tab** 结构，新增按「导演 / 演员 / 年份 / 评分」四种方式构造片单：

| # | Tab | 片源过滤 | 状态 |
|---|---|---|---|
| 1 | 按奖项搜索 | `movie_info_reference` 的 `award_list` + `award_status` | 现状保留 |
| 2 | 按导演搜索 | 索引表的导演姓名 | 新增 |
| 3 | 按演员搜索 | 索引表的演员姓名（可选角色名） | 新增 |
| 4 | 按年份搜索 | 索引表的 `release_year` 区间 | 新增 |
| 5 | 按评分搜索 | 索引表的 IMDb / TMDB / Metascore 分值区间 | 新增 |

### 1.3 核心原则
5 个 Tab **共用同一条流水线**：
```
[Tab 过滤条件] → 取出一批影片(含 imdb_id) → M-Team 按 IMDb 反查 → 聚合候选卡片 → 人工点选下发 qB
```
对片单类搜索，差异在「第一步怎么取片单」。直搜绕过片单，直接按关键词查 M-Team；两种路径共用限流、候选展示与下发。

### 1.4 父级类目
父级类目用于区分影片的内容品类；「搜全站种子关键词」始终不限类目：

```
[父级类目：电影 | 电视 | 纪录片 | 动漫 | 体育]
        └── 按奖项 / 按导演 / 按演员 / 按年份 / 按评分 / 按名称
[独立于父级类目] 搜全站种子关键词
```

- 类目枚举由后端 `CATEGORIES = ['电影', '电视', '纪录片', '动漫', '体育']` 定义，「电影」为默认类目。
- 现有 5 个 Tab 的取片逻辑（奖项对照表 + 索引表）目前**仅覆盖「电影」**，故子 Tab 归属「电影」。
- 切换类目不改变 Tab 排列。仅作废并清空受类目影响的 Tab 的在途搜索与结果（代际守卫 `gen`）；全站关键词的查询和结果保留。
- 「电视 → 按名称」直搜 M-Team 电视种子，不依赖影片索引；全站直搜也不受索引类目降级影响。

> **容错降级**：`movie_discover_index` 目前（v4 时点）尚无 `category` 列。后端在启动后首次需要时探测该列是否存在并缓存：
> - 未加列 → 仅「电影」返回真实片单，其余类目返回空片单（前端给出「类目索引数据尚未接入」提示）；
> - 已加列 → 所有类目按 `category` 列正常过滤。
> 该设计使前端与接口可先行上线，不阻塞 mdo 补列补数据。

---

## 2. 现状

### 2.1 pt-download 侧
| 环节 | 文件 |
|---|---|
| 页面 | [public/discover.html](file:///Users/jerry/Working/芮智联睿/Repositories/pt-download/public/discover.html) |
| 路由 | [src/routes/discover.js](file:///Users/jerry/Working/芮智联睿/Repositories/pt-download/src/routes/discover.js) |
| 业务 | [src/services/discover.js](file:///Users/jerry/Working/芮智联睿/Repositories/pt-download/src/services/discover.js) |
| M-Team 客户端 | [src/sites/mteam.js](file:///Users/jerry/Working/芮智联睿/Repositories/pt-download/src/sites/mteam.js) |
| mdo 只读连接 | [src/db/mdo.js](file:///Users/jerry/Working/芮智联睿/Repositories/pt-download/src/db/mdo.js) |

现有能力（v3 现状，✅ 均已实现）：
- `GET /api/discover/facets`：返回 `awards`（`award_list → award_status` 两级选项，含计数）+ `years` + `ratingRange`。
- `GET /api/discover/people`：`?role=director|actor&q=&limit=` → `[{ name, nameEn, count }]`。
- `POST /api/discover/search`：`{ source, limit, offset, perTitle, maxPages, minSeeders, concurrency }` → 逐部 M-Team 反查并聚合（结果含 `sourceType`）。
- `POST /api/discover/download`：单个候选 → M-Team `genDlToken` 签名直链 → qB → 落 `downloads`。
- 已内置：M-Team **进程级共享**自适应限流门（限流按出口 IP 计，基础间隔 1800ms，`code 4` 触发翻倍、成功按 0.85 回收，上限 8000ms）、搜索结果 5 分钟 TTL 缓存、并发闸、分批分页渲染。

### 2.2 mdo 侧数据现状（实测）
| 表 | 行数 | 性质 |
|---|---|---|
| `movie_info_reference`（奖项片单/采集对照表） | 1189 行 / **1105 个 imdb** | 待采集清单（含 downloaded/collected/…/uploaded 流程列 + award_list） |
| `movies`（**已入库影片库**） | **109** | 真实入库影片（含 play_url / HLS / media_scanned_at / 上下架状态） |
| `movie_credits` | 2509（仅关联上面 109 部） | 已入库影片的演职员 |
| `people` | 9033 | 影人档案 |
| `movie_ratings` | 0（空） | 暂未使用 |

> **关键语义**：`movies` 代表「已经入库、可播放」的影片，属于运营库；未入库影片**不得**写入 `movies`。
> 目前只有 109 部已入库影片带有演职员/评分数据。

---

## 3. 数据缺口分析（关键前置）

| Tab | 依赖字段 | 现状数据 | 可用性 |
|---|---|---|---|
| 按奖项 | imdb + 片名 + 年份 | `movie_info_reference` 1105 部 | ✅ 可用 |
| 按导演 | imdb + 导演 | 仅 `movies` 的 109 部 | ⚠️ 规模不足 |
| 按演员 | imdb + 演员 | 仅 `movies` 的 109 部 | ⚠️ 规模不足 |
| 按年份 | imdb + release_year | 仅 `movies` 的 109 部 | ⚠️ 规模不足 |
| 按评分 | imdb + rating_* | 仅 `movies` 107 部 | ⚠️ 规模不足 |

**结论**：导演/演员/年份/评分所需字段只有已入库的 109 部影片具备，规模太小。
**但不允许**通过向 `movies` 灌入未入库影片来补齐（那会破坏「已入库」语义、污染运营库与后台统计）。
→ **正确做法：在 mdo 新建「独立索引表」承载待采集影片的检索数据，与 `movies` 完全隔离；采集数据只写索引表，pt-download 只读索引表。**

---

## 4. 前置任务：mdo 建立独立索引表并填充

### 4.1 目标
在 mdo 新增两张**只读检索用索引表**，由采集脚本从奖项片单出发、经 TMDB/OMDb 补全后写入；**全程不触碰 `movies` / `movie_credits`**。

### 4.2 表结构（新增）
```sql
-- 影片级索引
CREATE TABLE IF NOT EXISTS movie_discover_index (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  imdb_id VARCHAR(16) NOT NULL,
  tmdb_id INT DEFAULT NULL,
  chinese_title VARCHAR(255) DEFAULT NULL,
  english_title VARCHAR(512) DEFAULT NULL,
  original_title VARCHAR(512) DEFAULT NULL,
  release_year SMALLINT UNSIGNED DEFAULT NULL,
  runtime SMALLINT UNSIGNED DEFAULT NULL,
  rating_imdb DECIMAL(3,1) DEFAULT NULL,
  rating_imdb_votes INT UNSIGNED DEFAULT NULL,
  rating_tmdb DECIMAL(3,1) DEFAULT NULL,
  rating_metascore TINYINT DEFAULT NULL,
  poster_url VARCHAR(1024) DEFAULT NULL,
  award_list VARCHAR(64) DEFAULT NULL,
  award_status VARCHAR(16) DEFAULT NULL,
  source VARCHAR(32) NOT NULL DEFAULT 'award',
  category VARCHAR(16) NOT NULL DEFAULT '电影',   -- v4 新增：父级类目（电影/电视/纪录片/动漫/体育）
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_discover_imdb (imdb_id),
  KEY idx_discover_year (release_year),
  KEY idx_discover_rating (rating_imdb),
  KEY idx_discover_category (category)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 演职员索引（供按导演/演员检索）
CREATE TABLE IF NOT EXISTS movie_discover_credit (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  index_id INT UNSIGNED NOT NULL,
  person_name VARCHAR(255) DEFAULT NULL,
  person_name_en VARCHAR(255) DEFAULT NULL,
  department VARCHAR(32) NOT NULL,        -- Directing / Writing / Acting
  job VARCHAR(64) NOT NULL,               -- Director / Writer / Actor
  character VARCHAR(255) DEFAULT NULL,
  sort_order INT NOT NULL DEFAULT 0,
  PRIMARY KEY (id),
  KEY idx_discover_credit_index (index_id),
  KEY idx_discover_credit_dept_name (department, person_name_en)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
```

### 4.3 采集脚本（新增）
mdo 新增 `apps/api/src/scripts/discover-index-enrich.ts`（挂 `db:enrich:discover`）：
```
输入：movie_info_reference 中 imdb_id 非空的去重记录（~1105）
对每条：
  1. findByImdbId(imdb) → tmdb_id（无映射则用「中文名+年份」回退，取 TMDB 回传真实 imdb）
  2. getMovieDetail(tmdb_id)（含 credits）+ getOmdbByImdbId(imdb)
  3. upsert 进 movie_discover_index（影片级）+ movie_discover_credit（导演/编剧/演员）
  4. 中文名以 findReferenceChineseTitle 为准
```
工程要求：
- **幂等**：`movie_discover_index.imdb_id` 唯一键 upsert；credits 先按 `index_id` 清后写，保证不重复。
- **并发/限流/断点续跑**：同前（p-limit 4 + 抖动 + 每 N 条进度）。
- **某条失败记 skipped 继续**。
- 结束 `closePool()`。
- **删除原 `movie-enrich-batch.ts`**（写入 `movies` 的旧脚本，避免误用）。

### 4.4 迁移
- `apps/api/src/db/schema.sql` 增加上述两张表。
- 提供 `db-migrate` 可执行的建表迁移（IF NOT EXISTS）。

### 4.5 交付物与验收
- [ ] `movie_discover_index` ≥ 1000 行；`release_year` 覆盖广泛。
- [ ] `movie_discover_credit` 中 `department='Directing'` 覆盖 ≥ 900 部、`'Acting'` 覆盖 ≥ 800 部。
- [ ] `rating_imdb` 非空 ≥ 800 部。
- [ ] **`movies` 行数仍为 109（未被改动）**。
- [ ] 重复执行脚本不产生重复行。

> 本任务在 mdo worktree 执行，完成后 pt-download 侧才进入第 5~7 节实现。

### 4.6 新增 `category` 列并填充类目（v4 待办）
为支持父级类目（§1.4），`movie_discover_index` 需补一列并区分数据：
```sql
ALTER TABLE movie_discover_index
  ADD COLUMN category VARCHAR(16) NOT NULL DEFAULT '电影' AFTER source,
  ADD KEY idx_discover_category (category);
```
- 现有影片默认为「电影」（`DEFAULT '电影'` 保证存量行无需回填即可用）。
- 采集脚本 `discover-index-enrich.ts` 需按数据来源写入正确类目（如 TMDB `media_type` / 类型码映射到 电影 / 电视 / 纪录片 / 动漫 / 体育）。
- **未加列前**：pt-download 探测不到 `category` 列，仅「电影」返回真实片单，其余类目返回空片单（见 §1.4 容错降级），不阻塞上线。

---

## 5. 功能设计（多 Tab）

### 5.1 Tab 与过滤条件
| Tab | 过滤控件 | 说明 |
|---|---|---|
| 按奖项 | 奖项下拉 + 结果下拉 | 沿用现状（`movie_info_reference`） |
| 按导演 | 导演姓名输入框（自动补全） | 匹配 `movie_discover_credit.department='Directing'` 的中英姓名 |
| 按演员 | 演员姓名输入框（自动补全）+ 可选角色名 | `department='Acting'`，角色名匹配 `character` |
| 按年份 | 起始年 / 结束年 | `release_year BETWEEN from AND to`，默认近 10 年 |
| 按评分 | 来源下拉（IMDb/TMDB/Metascore）+ 最低/最高分 | `rating_x BETWEEN min AND max`，默认 IMDb ≥ 7.0 |
| 按名称 | 中英文片名或剧名 | 电影先匹配影片索引，再查 M-Team；电视直接查 M-Team 电视种子 |
| 搜全站种子关键词 | 种子关键词 + 每页条数 + 最多页数 + 最小做种 | 位于「按名称」右侧；直接查 M-Team，不依赖影片索引、不受当前类目限制 |

> 实现：[页面 Tab 与请求组装](../public/discover.html)、[搜索分流](../src/services/discover.js)。

### 5.2 共用区域（跨 Tab 一致）
- 搜索按钮、进度条与限流间隔展示。
- 统计 chips（已搜 / 命中 / 无候选 / 报错 / 候选合计）。
- 工具栏：仅显示有候选、排序（年份 / 候选数 / 最热做种）、全部展开。
- 结果卡片 + 候选卡片 + 单个「下载」下发。
- 所有 Tab 切换**不重新请求**，各自结果缓存于内存，切回即恢复。

### 5.3 交互规范
- **导演/演员输入**：关键词 + 自动补全（来源 `movie_discover_credit` 去重中英姓名，带出现次数）。
- **标题显示**：英文名在上（大字）、中文名在下（小一号）；无中文名只显英文。
- **固定视口**：整页不滚动；滚动区域限定在「工具栏 ↔ 结果列表」之间。
- 重新搜索后结果区**自动回到顶部**。

### 5.4 全站直搜与下发反馈
- **搜索入口**：片名用「按名称」；站内资源关键词（如「电影频道」）用「搜全站种子关键词」。全站直搜结果默认展开，按候选数统计，不使用「共 N 部」；零候选和站点查询失败分别提示。
- **下发目标**：主按钮走本地 qBittorrent，下拉可选 Feral · Transmission；若部署未启用本地下载，Feral 仍可选择。搜索只预览候选，不会自动下发。
- **下发成功**：按钮短暂显示「已添加·本地」或「已添加·Feral」，种子标题旁立即显示「已下载」。按 M-Team 种子 ID 更新已渲染的同一种子，不重新搜索，不标记同影片的其他版本。
- **下发失败或重试**：失败提示原因，不新增标记；已经存在的标记不清除。按钮恢复后仍可换目标或重投，同一种子不会叠加徽章。
- **状态口径**：「已下载」表示已有下发记录，不表示影片文件已下载完成。重新查询时按种子 ID 从本地和共享下载记录恢复标记，不按 IMDb ID 兜底。片单分组可汇总标记；全站分组只是关键词，不整体标记，也不提供按该分组追新。

---

## 6. 后端接口设计（pt-download）

### 6.1 代码结构改造
在 [services/discover.js](file:///Users/jerry/Working/芮智联睿/Repositories/pt-download/src/services/discover.js) 中把「取片单」抽象成 source（✅ 已实现）：

```js
// 统一片单项形态
// { imdb, chineseTitle, englishTitle, releaseYear, rawFilename, sourceType }

export async function listTitlesBySource(source)        // 按 source 取片单（分发到 5 种 type）
export async function searchBySource({ source, ... })   // 复用限流门/并发/聚合
```

实现落地：`listTitlesBySource`（[L194-L212](file:///Users/jerry/Working/芮智联睿/Repositories/pt-download/src/services/discover.js#L194-L212)）按 `source.type` 分发到
`listAwardTitles`（[L88-L111](file:///Users/jerry/Working/芮智联睿/Repositories/pt-download/src/services/discover.js#L88-L111)）/ `listPersonTitles`（[L215-L237](file:///Users/jerry/Working/芮智联睿/Repositories/pt-download/src/services/discover.js#L215-L237)，导演与演员共用）/ `listYearTitles`（[L240-L255](file:///Users/jerry/Working/芮智联睿/Repositories/pt-download/src/services/discover.js#L240-L255)）/ `listRatingTitles`（[L258-L275](file:///Users/jerry/Working/芮智联睿/Repositories/pt-download/src/services/discover.js#L258-L275)）；
演职员补全 `listPeople` 见 [L166-L191](file:///Users/jerry/Working/芮智联睿/Repositories/pt-download/src/services/discover.js#L166-L191)。

`listTitlesBySource` 的 `source.type` 与 SQL（**仅 award 查 `movie_info_reference`，其余查索引表**）：

```sql
-- award（现状）
SELECT raw_filename, imdb_id, chinese_title, release_year
FROM movie_info_reference
WHERE award_list = ? AND award_status = ? AND imdb_id <> ''

-- director
SELECT i.imdb_id, i.chinese_title, i.english_title, i.release_year
FROM movie_discover_index i JOIN movie_discover_credit c ON c.index_id = i.id
WHERE c.department = 'Directing'
  AND (c.person_name LIKE ? OR c.person_name_en LIKE ?)
GROUP BY i.imdb_id

-- actor（可选叠加 character）
SELECT i.imdb_id, i.chinese_title, i.english_title, i.release_year
FROM movie_discover_index i JOIN movie_discover_credit c ON c.index_id = i.id
WHERE c.department = 'Acting'
  AND (c.person_name LIKE ? OR c.person_name_en LIKE ?)
  [AND c.character LIKE ?]
GROUP BY i.imdb_id

-- year
SELECT imdb_id, chinese_title, english_title, release_year
FROM movie_discover_index WHERE release_year BETWEEN ? AND ?

-- rating（ratingCol ∈ rating_imdb|rating_tmdb|rating_metascore，白名单校验防注入）
SELECT imdb_id, chinese_title, english_title, release_year
FROM movie_discover_index WHERE <ratingCol> BETWEEN ? AND ?
```

### 6.2 接口清单（✅ 均已实现）
| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/discover/facets` | ✅ 已实现：保留 `awards`；新增 `years`、`ratingRange`（[routes/discover.js L20](file:///Users/jerry/Working/芮智联睿/Repositories/pt-download/src/routes/discover.js#L20)） |
| GET | `/api/discover/people` | ✅ 已实现：`?role=director\|actor&q=&limit=` → `[{ name, nameEn, count }]`（读 `movie_discover_credit`）（[routes/discover.js L30](file:///Users/jerry/Working/芮智联睿/Repositories/pt-download/src/routes/discover.js#L30)） |
| POST | `/api/discover/search` | ✅ 已实现：body 增加 `source`（[routes/discover.js L42](file:///Users/jerry/Working/芮智联睿/Repositories/pt-download/src/routes/discover.js#L42)） |
| POST | `/api/discover/download` | ✅ 保持原契约不变（[routes/discover.js L64](file:///Users/jerry/Working/芮智联睿/Repositories/pt-download/src/routes/discover.js#L64)） |

### 6.3 `/api/discover/search` 契约（✅ 已实现）
请求（类目相关搜索的 `source.category` 缺省按「电影」处理；全站关键词请求不带类目）：
```jsonc
{
  "source": { "type": "award",  "category": "电影", "award": "奥斯卡", "status": "获奖" },
  // 或 { "type": "director", "category": "电影", "person": "Christopher Nolan" }
  // 或 { "type": "actor",    "category": "电影", "person": "Tom Hanks", "character": "" }
  // 或 { "type": "year",     "category": "电影", "yearFrom": 2015, "yearTo": 2024 }
  // 或 { "type": "rating",   "category": "电影", "ratingSource": "imdb", "ratingMin": 7, "ratingMax": 10 }
  // 或 { "type": "name", "category": "电影", "name": "阿甘" }
  // 或 { "type": "torrent-keyword", "keyword": "电影频道" }
  "limit": 8, "offset": 0, "perTitle": 8, "maxPages": 1,
  "minSeeders": 0, "concurrency": 1
}
```
响应：`results[]` 包含 `sourceType`；顶层 `category` 回显规范化后的类目，全站直搜为 `null`。直搜命中时以一组候选返回，`matchedVia: "direct-keyword"`。
> `movie_discover_index` 未加 `category` 列时，依赖该索引的非「电影」查询降级为空片单（`total: 0`），不影响电视片名直搜和全站直搜。

---

## 7. 前端设计（✅ 已实现）
实现见 [public/discover.html](../public/discover.html)：`TABS` 定义顺序，`buildSource` 组装请求，`downloadOne` 和 `markTorrentDownloaded` 更新下发反馈。

---

## 8. 验收标准
pt-download 侧已实现；跨仓库项待 mdo 数据到位后回归：

- [x] `/discover` 7 个 Tab 可切换、各自保留状态。
- [x] 「按奖项」与现状一致（回归无退化）。
- [x] 导演/演员/年份/评分四个 Tab 能正确过滤，并真实打通 M-Team 反查与下发。
- [x] `/api/discover/people` 自动补全可用。
- [x] 整页不滚动，切 Tab / 重搜后回到顶部。
- [x] 全站关键词 Tab 位于「按名称」右侧；搜「电影频道」有候选，切换父级类目清空受影响的 Tab，保留全站结果。
- [x] 模拟下发成功后对应种子即时出现一个标记；失败不新增标记，重复成功不叠加，均不重新请求搜索。
- [ ] **mdo `movie_discover_index` 已加 `category` 列并填充类目** —— 依赖 mdo 侧执行，待核对（未加列时非「电影」类目返回空片单）。
- [ ] **mdo `movies` 未被写入**（仍 109 行）—— 依赖 mdo 侧执行，待核对。

---

## 9. 实施阶段与任务拆分
| 阶段 | 仓库 | 任务 | 交付 | 状态 |
|---|---|---|---|---|
| P0′ | mdo | 建 `movie_discover_index` / `movie_discover_credit` + 迁移 | 表就绪 | ⏳ 待 mdo 核对 |
| P0′ | mdo | 新增 `discover-index-enrich.ts`，删除旧 `movie-enrich-batch.ts` | 脚本就绪 | ⏳ 待 mdo 核对 |
| P0′ | mdo | 实跑填充索引表 | 数据达标 | ⏳ 待 mdo 核对 |
| P1′ | pt-download | `listTitlesBySource`/`searchBySource`/`listPeople` 改读索引表 | 后端就绪 | ✅ 已实现 |
| P1′ | pt-download | `routes/discover.js` 扩展 search + people + facets | 接口就绪 | ✅ 已实现 |
| P2′ | pt-download | `public/discover.html` 多 Tab（接口字段对齐即可） | 前端就绪 | ✅ 已实现 |
| P2″ | pt-download | 父级类目层（前后端 `source.category` + 未加列时容错降级） | 类目就绪 | ✅ 已实现 |
| P0″ | mdo | `movie_discover_index` 加 `category` 列 + 采集脚本填充类目（§4.6） | 类目数据 | ⏳ 待 mdo 核对 |
| P3′ | 联调 | 5 Tab 端到端 + 回归 | 通过验收 | ⏳ 待 mdo 数据就绪后联调 |

---

## 10. 风险与待决项
| 项 | 说明 | 处理 |
|---|---|---|
| 索引数据规模 | TMDB 对老片/冷门片可能无 credits | 记 skipped，不影响其余 |
| IMDb Code 笔误 | 对照表部分 imdb 在 TMDB 无映射 | 中文名+年份回退，取真实 imdb |
| 评分口径 | `rating_metascore` 为 0–100，与 IMDb 10 分制不同 | UI 提示量纲 |
| 索引表与 movies 同步 | 索引表影片后续真实入库后如何迁移 | 本轮不做；后续可加「入库后清理索引行」策略 |
| 类目数据缺失 | mdo 索引表暂无 `category` 列，非「电影」类目片单为空 | 前后端已容错降级并提示；待 mdo 补列填充（§4.6） |

---

## 附：字段与文件速查
- mdo 只读连接：`MDO_DB_HOST / MDO_DB_USER / MDO_DB_PASSWORD / MDO_DB_NAME`。
- 演职员枚举：`department ∈ {Directing, Writing, Acting}`；`job ∈ {Director, Writer, Actor}`。
- 索引表评分字段：`rating_imdb` / `rating_tmdb` / `rating_metascore`。
- 父级类目枚举：`category ∈ {电影, 电视, 纪录片, 动漫, 体育}`（默认「电影」，见 §1.4）。
