import { mdoPool, mdoEnabled } from '../db/mdo.js';
import { search as mteamSearch, normalizeTorrent, genDownloadUrl } from '../sites/mteam.js';
import { upsertDownload, listDownloadedTorrentIds } from '../repositories/downloads.js';
import * as qb from './qbittorrent.js';
import * as feral from './feral.js';

// 「搜索 + 预览」：从 mdo 库取片单逐条反查，或按关键词直接查询 M-Team。
// 搜索只读不下发；点到具体候选时，走 downloadCandidate 单条下发（需用户显式点击）。

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 评分来源 → 索引表评分列白名单（严禁拼接用户输入，只允许这三列）。
const RATING_COLS = { imdb: 'rating_imdb', tmdb: 'rating_tmdb', metascore: 'rating_metascore' };

// 父级类目：当前 mdo 索引表（movie_discover_index）与奖项对照表（movie_info_reference）
// 都只有影片维度数据，故「电影」以外的类目做容错降级（见 categoryFilter）。
export const CATEGORIES = ['电影', '电视', '纪录片', '动漫', '体育'];
const DEFAULT_CATEGORY = '电影';
// M-Team /torrent/categoryList 的 tvshow 分组：SD、HD、DVDiSo、BluRay。
const MTEAM_TV_CATEGORIES = ['403', '402', '435', '438'];

// 是否已给 movie_discover_index 加 category 列（探测结果缓存，避免每次查询都读元数据）。
let indexHasCategoryCol = null;
function hasIndexCategoryCol() {
  if (indexHasCategoryCol == null) {
    indexHasCategoryCol = mdoPool
      .query(
        'SELECT COUNT(*) AS c FROM INFORMATION_SCHEMA.COLUMNS ' +
          'WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?',
        ['movie_discover_index', 'category'],
      )
      .then(([rows]) => Number(rows[0]?.c) > 0)
      .catch(() => false);
  }
  return indexHasCategoryCol;
}

function normalizeCategory(category) {
  return String(category ?? '').trim() || DEFAULT_CATEGORY;
}

// 为索引表查询生成类目过滤片段：已加 category 列则按列过滤；
// 否则仅「电影」有数据（不加过滤），其余类目 empty=true，调用方直接返回空片单。
async function categoryFilter(col, category) {
  const cat = normalizeCategory(category);
  const hasCol = await hasIndexCategoryCol();
  if (!hasCol) return { sql: '', params: [], empty: cat !== DEFAULT_CATEGORY };
  return { sql: ` AND ${col} = ?`, params: [cat], empty: false };
}

// 统一片单项形态：{ imdb, chineseTitle, englishTitle, releaseYear, rawFilename }
function toTitleItem(r) {
  return {
    imdb: r.imdb_id,
    chineseTitle: r.chinese_title ?? null,
    englishTitle: r.english_title ?? null,
    releaseYear: r.release_year ?? null,
    rawFilename: r.raw_filename ?? null,
  };
}

// M-Team 搜索接口风控很严（code 4「請求過於頻繁」，恢复窗口可达数十秒）。
// 固定间隔治不了：撞限流时把间隔翻倍，成功时缓慢回收，自适应逼近可持续速率。
// 限流按出口 IP 计（实测 ~40 次/滚动 60 秒），故基础间隔须压在该上限之下：
// 取 1800ms ≈ 33 次/分；上限下调到 8s，避免撞限流后「门间隔 + 退避」双重等待被放大。
const MTEAM_MIN_INTERVAL_MS = 1800;
const MTEAM_MAX_INTERVAL_MS = 8000;

function createGate(initialMs, maxMs) {
  let interval = initialMs;
  let nextAt = 0;
  return {
    async wait() {
      const now = Date.now();
      const gap = Math.max(0, nextAt - now);
      nextAt = Math.max(now, nextAt) + interval;
      if (gap > 0) await sleep(gap);
    },
    penalize() {
      interval = Math.min(interval * 2, maxMs);
    },
    relax() {
      interval = Math.max(initialMs, interval * 0.85);
    },
    get interval() {
      return Math.round(interval);
    },
  };
}

// 进程级共享限流门：M-Team 按出口 IP 计限流，同一进程发往 M-Team 的搜索必须共用一条节流线，
// 否则并发的多个搜索请求会各自计时、叠加出数倍速率而必撞 code 4。
let sharedGate = null;
function getSharedGate() {
  if (!sharedGate) sharedGate = createGate(MTEAM_MIN_INTERVAL_MS, MTEAM_MAX_INTERVAL_MS);
  return sharedGate;
}

// 搜索结果短期缓存：同一 {imdb|keyword, categories, page, pageSize} 在 TTL 内复用，
// 减少前端分批加载 / 多标签页 / 重试对同一条件的重复 M-Team 调用。
const SEARCH_CACHE_TTL_MS = 5 * 60 * 1000;
const SEARCH_CACHE_MAX = 500;
const searchCache = new Map();

function searchCacheKey({ imdb, keyword, categories, pageNumber, pageSize }) {
  return JSON.stringify([imdb ? `imdb:${imdb}` : `kw:${keyword}`, categories ?? [], pageNumber, pageSize]);
}

function searchCacheGet(key) {
  const hit = searchCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > SEARCH_CACHE_TTL_MS) {
    searchCache.delete(key);
    return null;
  }
  return hit.value;
}

function searchCacheSet(key, value) {
  if (searchCache.size >= SEARCH_CACHE_MAX) searchCache.delete(searchCache.keys().next().value);
  searchCache.set(key, { at: Date.now(), value });
}

// 每次尝试都先过闸；命中限流则加倍全局间隔并退避重试。
async function gatedRetry(gate, fn, { attempts = 5, baseDelayMs = 2500 } = {}) {
  let lastErr;
  for (let i = 0; i < attempts; i += 1) {
    await gate.wait();
    try {
      const out = await fn();
      gate.relax();
      return out;
    } catch (err) {
      lastErr = err;
      if (!err.rateLimited) throw err;
      gate.penalize();
      if (i === attempts - 1) break;
      await sleep(Math.min(baseDelayMs * 2 ** i, 20000) + Math.floor(Math.random() * 800));
    }
  }
  throw lastErr;
}

// 简单并发闸。
async function mapLimit(items, concurrency, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const size = Math.max(1, Math.min(concurrency, items.length || 1));
  async function run() {
    while (cursor < items.length) {
      const i = cursor;
      cursor += 1;
      results[i] = await worker(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: size }, run));
  return results;
}

// 读取片单：movie_info_reference 中某奖项/结果下的全部影片（按年份）。
// 同一 IMDb 可能有多行（如新补的「【奥斯卡最佳影片】」行 + 既有行），按 IMDb 去重。
export async function listAwardTitles({ award = '奥斯卡', status = '获奖', category } = {}) {
  if (!mdoEnabled()) throw new Error('MDO_DB_HOST / MDO_DB_USER / MDO_DB_NAME 未配置');
  // 奖项对照表只有影片维度数据；非「电影」类目降级为空。
  if (normalizeCategory(category) !== DEFAULT_CATEGORY) return [];

  const [rows] = await mdoPool.query(
    'SELECT raw_filename, imdb_id, chinese_title, release_year FROM movie_info_reference ' +
      "WHERE award_list = ? AND award_status = ? AND imdb_id IS NOT NULL AND imdb_id <> '' " +
      'ORDER BY release_year ASC',
    [award, status],
  );

  const byImdb = new Map();
  for (const r of rows) {
    const cur = byImdb.get(r.imdb_id);
    const item = {
      rawFilename: r.raw_filename,
      imdb: r.imdb_id,
      chineseTitle: r.chinese_title ?? null,
      releaseYear: r.release_year ?? null,
    };
    // 去重时优先保留带中文名的一条
    if (!cur || (!cur.chineseTitle && item.chineseTitle)) byImdb.set(r.imdb_id, item);
  }
  return [...byImdb.values()];
}

// 片单维度取值（奖项 award_list / 结果 award_status），按出现次数排序，供前端下拉使用。
// 结果按奖项分组：选中奖项后只展示该奖项实际存在的结果，避免出现空组合。
export async function listFacets() {
  if (!mdoEnabled()) throw new Error('MDO_DB_HOST / MDO_DB_USER / MDO_DB_NAME 未配置');

  const [rows] = await mdoPool.query(
    'SELECT award_list, award_status, COUNT(*) AS c FROM movie_info_reference ' +
      "WHERE award_list IS NOT NULL AND award_list <> '' AND award_status IS NOT NULL AND award_status <> '' " +
      'GROUP BY award_list, award_status ORDER BY c DESC',
  );

  const byAward = new Map();
  for (const r of rows) {
    if (!byAward.has(r.award_list)) byAward.set(r.award_list, { value: r.award_list, count: 0, statuses: [] });
    const award = byAward.get(r.award_list);
    award.count += Number(r.c);
    award.statuses.push({ value: r.award_status, count: Number(r.c) });
  }

  // 年份 → 计数（供「按年份」Tab 选择默认区间），取自索引表。
  const [yearRows] = await mdoPool.query(
    'SELECT release_year AS y, COUNT(*) AS c FROM movie_discover_index ' +
      'WHERE release_year IS NOT NULL GROUP BY release_year ORDER BY release_year DESC',
  );
  const years = yearRows.map((r) => ({ year: Number(r.y), count: Number(r.c) }));

  // 各评分来源的 min/max（供「按评分」Tab 参考），取自索引表。
  const [rangeRows] = await mdoPool.query(
    'SELECT MIN(rating_imdb) AS imn, MAX(rating_imdb) AS imx, ' +
      'MIN(rating_tmdb) AS tmn, MAX(rating_tmdb) AS tmx, ' +
      'MIN(rating_metascore) AS mmn, MAX(rating_metascore) AS mmx FROM movie_discover_index',
  );
  const row = rangeRows[0] ?? {};
  const toRange = (min, max) => ({
    min: min == null ? null : Number(min),
    max: max == null ? null : Number(max),
  });
  const ratingRange = {
    imdb: toRange(row.imn, row.imx),
    tmdb: toRange(row.tmn, row.tmx),
    metascore: toRange(row.mmn, row.mmx),
  };

  return {
    ok: true,
    awards: [...byAward.values()].sort((a, b) => b.count - a.count),
    years,
    ratingRange,
  };
}

// 演职员自动补全：从 movie_discover_credit 去重取中英姓名 + 出现次数。
// 去重键 COALESCE(person_name_en, person_name)；q 为空返回出现最多的 Top N。
export async function listPeople({ role = 'director', q = '', limit = 20 } = {}) {
  if (!mdoEnabled()) throw new Error('MDO_DB_HOST / MDO_DB_USER / MDO_DB_NAME 未配置');

  const department = role === 'actor' ? 'Acting' : 'Directing';
  const lim = Math.max(1, Math.min(Number.parseInt(limit, 10) || 20, 100));
  const kw = String(q ?? '').trim();

  let where = 'WHERE department = ?';
  const params = [department];
  if (kw) {
    where += ' AND (person_name LIKE ? OR person_name_en LIKE ?)';
    params.push(`%${kw}%`, `%${kw}%`);
  }

  const [rows] = await mdoPool.query(
    'SELECT COALESCE(person_name_en, person_name) AS k, MAX(person_name) AS name, ' +
      `MAX(person_name_en) AS name_en, COUNT(*) AS c FROM movie_discover_credit ${where} ` +
      'GROUP BY k ORDER BY c DESC LIMIT ?',
    [...params, lim],
  );

  return {
    ok: true,
    people: rows.map((r) => ({ name: r.name ?? null, nameEn: r.name_en ?? null, count: Number(r.c) })),
  };
}

// 按 source 取片单（统一形态），5 个 Tab 复用同一条下游流水线（M-Team 反查 → 聚合 → 下发）。
export async function listTitlesBySource(source = {}) {
  if (!mdoEnabled()) throw new Error('MDO_DB_HOST / MDO_DB_USER / MDO_DB_NAME 未配置');

  const type = source.type ?? 'award';
  switch (type) {
    case 'award':
      return listAwardTitles({ award: source.award, status: source.status, category: source.category });
    case 'director':
      return listPersonTitles('Directing', source);
    case 'actor':
      return listPersonTitles('Acting', source);
    case 'year':
      return listYearTitles(source);
    case 'rating':
      return listRatingTitles(source);
    case 'name':
      return listNameTitles(source);
    default:
      throw new Error(`未知的 source.type: ${type}`);
  }
}

// 导演 / 演员：movie_discover_index 关联 movie_discover_credit，按 department 过滤并匹配中英姓名。
async function listPersonTitles(department, source) {
  const person = String(source.person ?? '').trim();
  if (!person) throw new Error(department === 'Directing' ? '请输入导演姓名' : '请输入演员姓名');

  const cf = await categoryFilter('i.category', source.category);
  if (cf.empty) return [];

  const like = `%${person}%`;
  const params = [department, like, like];
  let sql =
    'SELECT i.imdb_id, i.chinese_title, i.english_title, i.release_year ' +
    'FROM movie_discover_index i JOIN movie_discover_credit c ON c.index_id = i.id ' +
    'WHERE c.department = ? AND (c.person_name LIKE ? OR c.person_name_en LIKE ?) ';

  const character = String(source.character ?? '').trim();
  if (department === 'Acting' && character) {
    sql += 'AND c.character LIKE ? ';
    params.push(`%${character}%`);
  }

  if (cf.sql) {
    sql += cf.sql + ' ';
    params.push(...cf.params);
  }

  sql +=
    "AND i.imdb_id IS NOT NULL AND i.imdb_id <> '' GROUP BY i.imdb_id ORDER BY i.release_year ASC";

  const [rows] = await mdoPool.query(sql, params);
  return rows.map(toTitleItem);
}

// 年份：release_year BETWEEN from AND to（端点含），自动纠正顺序。取自索引表。
async function listYearTitles(source) {
  let from = Number.parseInt(source.yearFrom, 10);
  let to = Number.parseInt(source.yearTo, 10);
  if (!Number.isFinite(from) && !Number.isFinite(to)) throw new Error('请输入年份区间');
  if (!Number.isFinite(from)) from = to;
  if (!Number.isFinite(to)) to = from;
  if (from > to) [from, to] = [to, from];

  const cf = await categoryFilter('category', source.category);
  if (cf.empty) return [];

  let sql =
    'SELECT imdb_id, chinese_title, english_title, release_year FROM movie_discover_index ' +
    "WHERE release_year BETWEEN ? AND ? AND imdb_id IS NOT NULL AND imdb_id <> ''";
  const params = [from, to];
  if (cf.sql) {
    sql += cf.sql;
    params.push(...cf.params);
  }
  sql += ' ORDER BY release_year ASC';

  const [rows] = await mdoPool.query(sql, params);
  return rows.map(toTitleItem);
}

// 评分：来源经白名单映射到列名（严禁拼接用户输入），分值区间过滤。取自索引表。
async function listRatingTitles(source) {
  const col = RATING_COLS[source.ratingSource ?? 'imdb'];
  if (!col) throw new Error(`不支持的评分来源: ${source.ratingSource}`);

  let min = Number.parseFloat(source.ratingMin);
  let max = Number.parseFloat(source.ratingMax);
  if (!Number.isFinite(min)) min = 0;
  if (!Number.isFinite(max)) max = 100;
  if (min > max) [min, max] = [max, min];

  const cf = await categoryFilter('category', source.category);
  if (cf.empty) return [];

  let sql =
    'SELECT imdb_id, chinese_title, english_title, release_year FROM movie_discover_index ' +
    `WHERE ${col} BETWEEN ? AND ? AND imdb_id IS NOT NULL AND imdb_id <> ''`;
  const params = [min, max];
  if (cf.sql) {
    sql += cf.sql;
    params.push(...cf.params);
  }
  sql += ' ORDER BY release_year ASC';

  const [rows] = await mdoPool.query(sql, params);
  return rows.map(toTitleItem);
}

// 名称：中文名或英文名模糊匹配（%kw%），中英文任一命中即可。取自索引表。
async function listNameTitles(source) {
  const name = String(source.name ?? '').trim();
  if (!name) throw new Error('请输入片名关键词');

  const cf = await categoryFilter('category', source.category);
  if (cf.empty) return [];

  const like = `%${name}%`;
  let sql =
    'SELECT imdb_id, chinese_title, english_title, release_year FROM movie_discover_index ' +
    'WHERE (chinese_title LIKE ? OR english_title LIKE ?) AND imdb_id IS NOT NULL AND imdb_id <> \'\'';
  const params = [like, like];
  if (cf.sql) {
    sql += cf.sql;
    params.push(...cf.params);
  }
  sql += ' ORDER BY release_year ASC';

  const [rows] = await mdoPool.query(sql, params);
  return rows.map(toTitleItem);
}

// 从片单条目推导「片名关键词」，用于 IMDb 反查无命中时的兜底搜索。
// 优先英文名（M-Team 种子名多为英文），其次中文名。raw_filename 形如：
//   【奥斯卡最佳影片】The Godfather (1972) / 【待收录】Inception (2010)
function deriveKeywords({ rawFilename, chineseTitle } = {}) {
  const out = [];
  const en = String(rawFilename || '')
    .replace(/^【[^】]*】/, '')
    .replace(/\s*\((?:18|19|20)\d{2}\)\s*$/, '')
    .trim();
  if (en) out.push(en);
  const zh = String(chineseTitle || '').trim();
  if (zh && zh !== en) out.push(zh);
  return out;
}

// 按同一条件翻页取候选，返回过滤后的候选与「未过滤的原始命中数」。
// rawCount 用于判定是否触发片名兜底：仅当 IMDb 一条都没搜到才兜底。
async function collectCandidates(gate, query, { perTitle, maxPages, minSeeders }) {
  const candidates = [];
  let rawCount = 0;
  const pages = Math.max(1, Number(maxPages) || 1);
  for (let page = 1; page <= pages; page += 1) {
    const req = { ...query, pageNumber: page, pageSize: perTitle };
    const key = searchCacheKey(req);
    let pageRes = searchCacheGet(key);
    if (!pageRes) {
      pageRes = await gatedRetry(gate, () => mteamSearch(req));
      searchCacheSet(key, pageRes);
    }
    rawCount += pageRes.items.length;
    for (const item of pageRes.items) {
      const norm = normalizeTorrent(item);
      if (query.categories?.length && !query.categories.includes(norm.category)) continue;
      if (norm.seeders >= minSeeders) candidates.push(norm);
    }
    if (pageRes.items.length === 0 || page >= pageRes.totalPages) break;
  }
  return { candidates, rawCount };
}

// 单部影片取候选：先按 IMDb 反查；一条都没命中时，用片名关键词兜底重搜。
async function searchOneTitle(gate, t, opts) {
  const imdbHit = await collectCandidates(gate, { imdb: t.imdb }, opts);
  if (imdbHit.rawCount > 0) return { candidates: imdbHit.candidates, matchedVia: 'imdb' };

  for (const keyword of deriveKeywords(t)) {
    const kw = await collectCandidates(gate, { keyword }, opts);
    if (kw.rawCount > 0) return { candidates: kw.candidates, matchedVia: 'keyword' };
  }
  return { candidates: [], matchedVia: 'imdb' };
}

async function searchTorrentKeyword(gate, query, opts) {
  const { candidates } = await collectCandidates(gate, query, opts);
  return { candidates, matchedVia: 'direct-keyword' };
}

export async function searchFollowUpCandidates(work) {
  if (work.site !== 'mteam' || !CATEGORIES.includes(work.category)) throw new Error('不支持的追新站点或类别');
  const gate = getSharedGate();
  const opts = { perTitle: 100, maxPages: 3, minSeeders: 0 };
  let result;
  if (work.category === '电视' && !work.imdbId) {
    result = await searchTorrentKeyword(gate, { keyword: work.title, categories: MTEAM_TV_CATEGORIES }, opts);
  } else if (work.imdbId) {
    const query = { imdb: work.imdbId };
    if (work.category === '电视') query.categories = MTEAM_TV_CATEGORIES;
    result = await collectCandidates(gate, query, opts);
  } else {
    throw new Error('非电视直搜的追新规则需要 IMDb 编号');
  }
  return result.candidates
    .filter((c) => c.torrentId && /^\d{1,64}$/.test(c.torrentId) && c.title?.trim() && c.title.length <= 1024)
    .map((c) => ({ ...c, sizeBytes: Number.isSafeInteger(c.sizeBytes) && c.sizeBytes >= 0 ? c.sizeBytes : 0 }));
}

// 逐条搜索并聚合。支持 limit/offset 分批，便于前端渐进渲染。
export async function searchBySource({
  source = { type: 'award' },
  limit = null,
  offset = 0,
  perTitle = 50,
  maxPages = 1,
  minSeeders = 0,
  concurrency = 1,
} = {}) {
  const sourceType = source.type ?? 'award';
  const sitewideSearch = sourceType === 'torrent-keyword';
  const category = sitewideSearch ? null : normalizeCategory(source.category);
  const tvNameSearch = sourceType === 'name' && category === '电视';
  const directSearch = sitewideSearch || tvNameSearch;
  const keyword = String((sitewideSearch ? source.keyword : source.name) ?? '').trim();
  if (sitewideSearch && !keyword) throw new Error('请输入种子关键词');
  if (tvNameSearch && !keyword) throw new Error('请输入片名关键词');

  const all = directSearch
    ? [{ imdb: null, chineseTitle: keyword, englishTitle: null, releaseYear: null, rawFilename: null }]
    : await listTitlesBySource(source);
  const batch = all.slice(offset, limit == null ? all.length : offset + Number(limit));

  const gate = getSharedGate();
  const groups = await mapLimit(batch, concurrency, async (t) => {
    const base = {
      imdb: t.imdb,
      chineseTitle: t.chineseTitle,
      englishTitle: t.englishTitle,
      releaseYear: t.releaseYear,
      rawFilename: t.rawFilename,
      sourceType,
    };

    try {
      const opts = { perTitle, maxPages, minSeeders };
      const { candidates, matchedVia } = directSearch
        ? await searchTorrentKeyword(gate, tvNameSearch ? { keyword, categories: MTEAM_TV_CATEGORIES } : { keyword }, opts)
        : await searchOneTitle(gate, t, opts);
      return { ...base, found: candidates.length > 0, candidateCount: candidates.length, candidates, matchedVia };
    } catch (err) {
      return { ...base, found: false, candidateCount: 0, candidates: [], error: err.message };
    }
  });
  const results = directSearch ? groups.filter((r) => r.found || r.error) : groups;

  // 标注「已下载」：只按 torrent_id（M-Team 种子 id）精确匹配，粒度是「种子」而非「影片」——
  // 不用 imdb_id 兜底，避免某影片下过任意一个种就把它的所有候选都误标「已下载」（本地/Feral 都算）。
  if (results.some((r) => r.found)) {
    try {
      const torrentIds = await listDownloadedTorrentIds();
      for (const r of results) {
        for (const c of r.candidates) {
          c.downloaded = c.torrentId ? torrentIds.has(String(c.torrentId)) : false;
        }
      }
    } catch {
      /* 判重失败不影响搜索结果展示 */
    }
  }

  return {
    ok: true,
    provider: 'mteam',
    sourceType,
    category,
    award: sourceType === 'award' ? source.award ?? '奥斯卡' : null,
    status: sourceType === 'award' ? source.status ?? '获奖' : null,
    total: directSearch && batch.length > 0 ? results.length : all.length,
    offset,
    count: results.length,
    interval: gate.interval,
    found: results.filter((r) => r.found).length,
    missing: results.filter((r) => !r.found && !r.error).length,
    errored: results.filter((r) => r.error).length,
    totalCandidates: results.reduce((sum, r) => sum + r.candidateCount, 0),
    results,
  };
}

// 兼容旧调用：奖项 Tab 的薄封装。
export async function searchAwardWinners({ award = '奥斯卡', status = '获奖', ...rest } = {}) {
  return searchBySource({ ...rest, source: { type: 'award', award, status } });
}

// qB 对「URL 抓取失败」也会返回 "Ok."，且会按种子内部名重命名任务，无法靠添加返回值确认。
// 记录添加前的 hash 集合，添加后轮询找出「新出现的任务」；若已存在该资源则不出现新任务，按名字兜底。
async function waitForTorrentAdded(before, title, { tries = 12, delayMs = 700 } = {}) {
  for (let i = 0; i < tries; i += 1) {
    await sleep(delayMs);
    const list = await qb.listTorrents({ filter: 'all' });
    const fresh = list.find((t) => !before.has(t.hash));
    if (fresh) return fresh;
  }
  if (!title) return null;
  const list = await qb.listTorrents({ filter: 'all' });
  return list.find((t) => t.name === title) ?? null;
}

// 手动下发单个候选：M-Team 生成带签名的下载直链 → 交给目标下载器 → 写入 downloads 表。
// target: 'local'(默认, qBittorrent) | 'feral'(SFTP 投递到 Transmission watch 目录)。
// 不判重：同一候选允许反复下发（换目标 / 重投），重复投递由下载器自身按 infohash 去重。
// 与规则引擎的 dispatch 不同：条目来自主动搜索而非 RSS，没有 rss_item_id，
// 因此只落 downloads，不写 matched_items（后者唯一键依赖 rule_id + rss_item_id）。
export async function downloadCandidate({
  target = 'local',
  torrentId,
  title = null,
  sizeBytes = null,
  freeType = 'none',
  savePath = null,
  category = null,
  tags = null,
  imdbId = null,
  movieTitle = null,
} = {}) {
  if (!torrentId) throw new Error('缺少 torrentId');
  if (target !== 'local' && target !== 'feral') throw new Error(`未知下载目标: ${target}`);

  const url = await genDownloadUrl(torrentId);
  const tagStr = Array.isArray(tags) ? tags.join(',') : tags;
  const imdb = imdbId || null;
  const movie = movieTitle || title || null;

  if (target === 'feral') {
    if (!feral.isEnabled()) throw new Error('Feral 未配置（FERAL_HOST / FERAL_USER / FERAL_PASSWORD）');
    const delivered = await feral.deliverFromUrl(url, { filename: `${torrentId}.torrent` });
    const name = title || delivered.name || `torrent-${torrentId}`;
    await upsertDownload({
      hash: delivered.infoHash,
      name,
      ruleId: null,
      siteId: null,
      savePath: null,
      category,
      tags: tagStr,
      sizeBytes,
      state: 'downloading',
      freeType,
      downloader: 'feral',
      torrentId: String(torrentId),
      imdbId: imdb,
      movieTitle: movie,
    });
    return { ok: true, hash: delivered.infoHash, name, downloader: 'feral' };
  }

  const before = new Set((await qb.listTorrents({ filter: 'all' })).map((t) => t.hash));
  await qb.addTorrent({ urls: url, savePath, category, tags, paused: false });

  const added = await waitForTorrentAdded(before, title);
  if (!added) throw new Error('qB 未确认添加（下载链接可能已失效或种子无效）');

  await upsertDownload({
    hash: added.hash,
    name: added.name || title,
    ruleId: null,
    siteId: null,
    savePath: savePath ?? added.save_path ?? null,
    category: category ?? added.category ?? null,
    tags: tagStr,
    sizeBytes: sizeBytes ?? added.size ?? null,
    state: 'downloading',
    freeType,
    downloader: 'qb',
    torrentId: String(torrentId),
    imdbId: imdb,
    movieTitle: movie,
  });

  return { ok: true, hash: added.hash, name: added.name || title, downloader: 'qb' };
}
