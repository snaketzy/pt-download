import { pool } from '../db/pool.js';
import { sharedEnabled, sharedPool } from '../db/shared.js';

function num(value) {
  return value == null ? null : Number(value);
}

export function parseDownload(row) {
  if (!row) return null;
  return {
    id: row.id,
    hash: row.hash,
    name: row.name,
    ruleId: row.rule_id,
    siteId: row.site_id,
    savePath: row.save_path,
    category: row.category,
    tags: row.tags,
    sizeBytes: num(row.size_bytes),
    state: row.state,
    ratio: num(row.ratio),
    uploaded: num(row.uploaded),
    downloaded: num(row.downloaded),
    progress: num(row.progress),
    tracker: row.tracker,
    freeType: row.free_type,
    downloader: row.downloader,
    torrentId: row.torrent_id,
    imdbId: row.imdb_id,
    movieTitle: row.movie_title,
    isProtected: !!row.is_protected,
    completedAt: row.completed_at,
    lastSyncedAt: row.last_synced_at,
    seedingTime: num(row.seeding_time),
    addedAt: row.added_at,
    updatedAt: row.updated_at,
  };
}

const COLUMNS = `hash, name, rule_id, site_id, save_path, category, tags, size_bytes, state, ratio,
  uploaded, downloaded, progress, tracker, free_type, downloader, torrent_id, imdb_id, movie_title,
  is_protected, completed_at, last_synced_at, seeding_time, added_at, updated_at`;

export async function listDownloads({ siteId = null, state = null, downloader = null, limit = 500 } = {}) {
  const where = [];
  const params = [];
  if (siteId != null) {
    where.push('site_id = ?');
    params.push(siteId);
  }
  if (state) {
    where.push('state = ?');
    params.push(state);
  }
  if (downloader) {
    where.push('downloader = ?');
    params.push(downloader);
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const [rows] = await pool.query(
    `SELECT ${COLUMNS} FROM downloads ${clause} ORDER BY id DESC LIMIT ?`,
    [...params, Number(limit)],
  );
  return rows.map(parseDownload);
}

export async function getDownloadByHash(hash) {
  const [rows] = await pool.query(`SELECT ${COLUMNS} FROM downloads WHERE hash = ?`, [hash]);
  return parseDownload(rows[0]);
}

// 下发时落库（rule_id / free_type 由本地规则提供，qB 不返回）。
// downloader / torrent_id / imdb_id / movie_title 为本次新增的判重与展示字段。
export async function upsertDownload(d = {}) {
  if (!d.hash) throw new Error('download hash is required');
  await pool.query(
    `INSERT INTO downloads
       (hash, name, rule_id, site_id, save_path, category, tags, size_bytes, state, free_type,
        downloader, torrent_id, imdb_id, movie_title, added_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())
     ON DUPLICATE KEY UPDATE
       state = VALUES(state),
       downloader = VALUES(downloader),
       torrent_id = COALESCE(VALUES(torrent_id), torrent_id),
       imdb_id = COALESCE(VALUES(imdb_id), imdb_id),
       movie_title = COALESCE(VALUES(movie_title), movie_title),
       updated_at = NOW()`,
    [
      d.hash,
      d.name ?? null,
      d.ruleId ?? null,
      d.siteId ?? null,
      d.savePath ?? null,
      d.category ?? null,
      d.tags ?? null,
      d.sizeBytes ?? null,
      d.state ?? null,
      d.freeType ?? 'none',
      d.downloader ?? 'qb',
      d.torrentId ?? null,
      d.imdbId ?? null,
      d.movieTitle ?? null,
    ],
  );

  // 同步写入跨部署共享表（Vultr 的 pt_download.downloaded_torrents），
  // 让另一端的 /discover 也能标注本端刚下载的种子。写失败不影响本地落库。
  if (d.torrentId && sharedEnabled()) {
    try {
      await sharedPool.query(
        `INSERT INTO downloaded_torrents (torrent_id, imdb_id, movie_title, downloader, site_id)
         VALUES (?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           imdb_id = COALESCE(VALUES(imdb_id), imdb_id),
           movie_title = COALESCE(VALUES(movie_title), movie_title),
           downloader = COALESCE(VALUES(downloader), downloader),
           site_id = COALESCE(VALUES(site_id), site_id),
           updated_at = NOW()`,
        [String(d.torrentId), d.imdbId ?? null, d.movieTitle ?? null, d.downloader ?? 'qb', d.siteId ?? null],
      );
    } catch {
      /* 共享表写入失败不影响本地落库 */
    }
  }
}

// 供搜索界面标注「已下载」：取回已下载的 torrent_id 集合。
// 数据来源 = 本部署本地 downloads 表 ∪ 跨部署共享表（若启用），两端读同一张共享表即保持一致。
// 「已下载」的粒度是「种子」而非「影片」，故只按 M-Team 种子 id 精确匹配，不用 imdb_id 兜底。
export async function listDownloadedTorrentIds() {
  const ids = new Set();
  try {
    const [rows] = await pool.query(
      'SELECT DISTINCT torrent_id FROM downloads WHERE torrent_id IS NOT NULL',
    );
    for (const r of rows) ids.add(String(r.torrent_id));
  } catch {
    /* 本地表读取失败不致命 */
  }
  if (sharedEnabled()) {
    try {
      const [rows] = await sharedPool.query(
        'SELECT torrent_id FROM downloaded_torrents WHERE torrent_id IS NOT NULL',
      );
      for (const r of rows) ids.add(String(r.torrent_id));
    } catch {
      /* 共享表不可用时退回本地表结果 */
    }
  }
  return ids;
}

// 状态同步：用 qB 的权威字段覆盖统计列；null 的字段不覆盖已有值。
export async function updateSyncedStats(hash, s = {}) {
  await pool.query(
    `UPDATE downloads SET
       name = COALESCE(?, name),
       state = ?,
       ratio = ?,
       uploaded = ?,
       downloaded = ?,
       progress = ?,
       tracker = ?,
       size_bytes = COALESCE(?, size_bytes),
       save_path = COALESCE(?, save_path),
       category = COALESCE(?, category),
       completed_at = COALESCE(?, completed_at),
       seeding_time = ?,
       last_synced_at = NOW()
     WHERE hash = ?`,
    [
      s.name ?? null,
      s.state ?? null,
      s.ratio ?? null,
      s.uploaded ?? null,
      s.downloaded ?? null,
      s.progress ?? null,
      s.tracker ?? null,
      s.sizeBytes ?? null,
      s.savePath ?? null,
      s.category ?? null,
      s.completedAt ?? null,
      s.seedingTime ?? null,
      hash,
    ],
  );
}

export async function removeDownload(hash) {
  const [res] = await pool.query('DELETE FROM downloads WHERE hash = ?', [hash]);
  return res.affectedRows > 0;
}

export async function markProtected(hash, isProtected) {
  await pool.query('UPDATE downloads SET is_protected = ? WHERE hash = ?', [isProtected ? 1 : 0, hash]);
}

// 按站点聚合，用于分享率守卫（ratio = 累计上传 / 累计下载）。
export async function siteStats() {
  const [rows] = await pool.query(
    `SELECT site_id AS siteId,
            COUNT(*) AS torrents,
            COALESCE(SUM(uploaded), 0) AS uploaded,
            COALESCE(SUM(downloaded), 0) AS downloaded,
            COALESCE(SUM(size_bytes), 0) AS sizeBytes
     FROM downloads
     GROUP BY site_id`,
  );
  return rows.map((r) => {
    const uploaded = Number(r.uploaded);
    const downloaded = Number(r.downloaded);
    return {
      siteId: r.siteId,
      torrents: Number(r.torrents),
      uploaded,
      downloaded,
      sizeBytes: Number(r.sizeBytes),
      ratio: downloaded > 0 ? Number((uploaded / downloaded).toFixed(4)) : null,
    };
  });
}
