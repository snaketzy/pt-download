import { createHash } from 'node:crypto';
import { pool } from '../db/pool.js';
import { sharedEnabled, sharedPool } from '../db/shared.js';

export function prepareFollowUp({ site, category, title, imdbId, filter, candidates }) {
  const name = typeof title === 'string' ? title.trim() : '';
  const imdb = typeof imdbId === 'string' ? imdbId.trim().toLowerCase() : '';
  if (!name || name.length > 255) throw new Error('片名必须为 1–255 个字符');
  if (imdb && !/^tt\d{1,18}$/.test(imdb)) throw new Error('IMDb 编号格式无效');
  if (typeof filter !== 'string' || filter.length > 512) throw new Error('筛选条件最多 512 个字符');
  if (!Array.isArray(candidates) || candidates.length > 2000) throw new Error('候选列表格式无效或超过 2000 条');

  const keywords = [...new Set(filter.split(/[,，]/)
    .map((part) => part.trim().toLowerCase()).filter(Boolean))].sort();
  const matched = new Map();
  for (const candidate of candidates) {
    const { torrentId, title: seedTitle, sizeBytes, freeType } = candidate ?? {};
    if (typeof torrentId !== 'string' || !/^\d{1,64}$/.test(torrentId) ||
        typeof seedTitle !== 'string' || !seedTitle.trim() || seedTitle.length > 1024 ||
        !Number.isSafeInteger(sizeBytes) || sizeBytes < 0) {
      throw new Error('候选种子数据无效');
    }
    const normalizedTitle = seedTitle.toLowerCase();
    if (keywords.every((word) => normalizedTitle.includes(word))) {
      matched.set(torrentId, {
        torrentId, title: seedTitle, sizeBytes,
        freeType: ['none', 'free', '2x', 'free2x'].includes(freeType) ? freeType : 'none',
      });
    }
  }
  if (!matched.size) throw new Error('当前没有符合筛选条件的种子');

  const identity = imdb ? `imdb:${imdb}` : `title:${name.toLowerCase()}`;
  const ruleKey = createHash('sha256').update(JSON.stringify([site, category, identity, keywords])).digest('hex');
  return { ruleKey, site, category, title: name, imdbId: imdb || null, keywords, candidates: [...matched.values()] };
}

export async function saveFollowUp(rule, { reactivate = true } = {}) {
  const db = sharedEnabled() ? sharedPool : pool;
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    if (reactivate) {
      await conn.execute(
        `INSERT INTO follow_up_rules (rule_key, site, category, title, imdb_id, keywords)
         VALUES (?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE cancelled_at = NULL`,
        [rule.ruleKey, rule.site, rule.category, rule.title, rule.imdbId, JSON.stringify(rule.keywords)],
      );
    } else {
      const [[active]] = await conn.execute(
        'SELECT rule_key FROM follow_up_rules WHERE rule_key = ? AND cancelled_at IS NULL FOR UPDATE',
        [rule.ruleKey],
      );
      if (!active) {
        await conn.commit();
        return { ruleKey: rule.ruleKey, matchedCount: 0 };
      }
    }
    for (let offset = 0; offset < rule.candidates.length; offset += 100) {
      const batch = rule.candidates.slice(offset, offset + 100);
      await conn.execute(
        `INSERT INTO follow_up_candidates (rule_key, torrent_id, title, size_bytes, free_type)
         VALUES ${batch.map(() => '(?, ?, ?, ?, ?)').join(', ')}
         ON DUPLICATE KEY UPDATE torrent_id = follow_up_candidates.torrent_id`,
        batch.flatMap((c) => [rule.ruleKey, c.torrentId, c.title, c.sizeBytes, c.freeType]),
      );
    }
    await conn.commit();
    return { ruleKey: rule.ruleKey, matchedCount: rule.candidates.length };
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

export async function cancelFollowUps(ruleKeys) {
  const db = sharedEnabled() ? sharedPool : pool;
  const [result] = await db.query(
    'UPDATE follow_up_rules SET cancelled_at = NOW() WHERE cancelled_at IS NULL AND rule_key IN (?)',
    [ruleKeys],
  );
  return result.affectedRows;
}

export async function isFollowUpActive(site, torrentId) {
  const db = sharedEnabled() ? sharedPool : pool;
  const [[row]] = await db.execute(
    `SELECT 1 FROM follow_up_candidates c JOIN follow_up_rules r USING (rule_key)
     WHERE c.torrent_id = ? AND r.site = ? AND r.cancelled_at IS NULL LIMIT 1`,
    [torrentId, site],
  );
  return Boolean(row);
}

export async function followUpDownloadTargets(torrentIds) {
  const ids = [...new Set(torrentIds)];
  const targets = new Map();
  for (let offset = 0; offset < ids.length; offset += 500) {
    const batch = ids.slice(offset, offset + 500);
    const [local] = await pool.query(
      'SELECT torrent_id, downloader FROM downloads WHERE torrent_id IN (?)', [batch],
    );
    const [shared] = sharedEnabled() ? await sharedPool.query(
      'SELECT torrent_id, downloader FROM downloaded_torrents WHERE torrent_id IN (?)', [batch],
    ) : [[]];
    for (const row of [...local, ...shared]) {
      const id = String(row.torrent_id);
      if (!targets.has(id) || row.downloader === 'feral') {
        targets.set(id, row.downloader === 'feral' ? 'feral' : 'other');
      }
    }
  }
  return targets;
}

export async function getFollowUpArchiveDirectoryPolicy() {
  const [[row]] = await pool.execute(
    'SELECT policy_value FROM follow_up_archive_policy WHERE policy_key = ?',
    ['directory_naming'],
  );
  return row?.policy_value;
}

export async function followUpFeralHashes(torrentIds, cooldownSeconds = 600) {
  const ids = [...new Set(torrentIds)];
  const known = new Map();
  const recent = new Set();
  for (let offset = 0; offset < ids.length; offset += 500) {
    const [rows] = await pool.query(
      `SELECT torrent_id, hash, TIMESTAMPDIFF(SECOND, updated_at, NOW()) >= ? AS cooled
       FROM downloads WHERE downloader = 'feral' AND torrent_id IN (?)`,
      [cooldownSeconds, ids.slice(offset, offset + 500)],
    );
    for (const row of rows) {
      const id = String(row.torrent_id);
      const hash = String(row.hash).toLowerCase();
      if (Number(row.cooled) !== 1 || !/^[a-f0-9]{40}$/.test(hash)) recent.add(id);
      if (!known.has(id)) known.set(id, new Set());
      known.get(id).add(hash);
    }
  }
  for (const id of recent) known.delete(id);
  return known;
}

export async function withFollowUpLock(run) {
  const db = sharedEnabled() ? sharedPool : pool;
  const conn = await db.getConnection();
  const name = 'pt-download:follow-up';
  let locked = false;
  try {
    const [[row]] = await conn.execute('SELECT GET_LOCK(?, 0) AS acquired', [name]);
    if (row.acquired == null) throw new Error('无法取得追新任务锁');
    locked = Number(row.acquired) === 1;
    if (!locked) return { skipped: true };
    return await run();
  } finally {
    try {
      if (locked) await conn.execute('SELECT RELEASE_LOCK(?)', [name]);
      conn.release();
    } catch {
      conn.destroy();
    }
  }
}

export async function listFollowUps({ includeDownloadTargets = true } = {}) {
  const db = sharedEnabled() ? sharedPool : pool;
  const [rows] = await db.query(
    `SELECT r.rule_key, r.site, r.category, r.title, r.imdb_id, r.keywords,
            c.torrent_id, c.title AS candidate_title, c.size_bytes, c.free_type
     FROM follow_up_rules r
     LEFT JOIN follow_up_candidates c ON c.rule_key = r.rule_key
     WHERE r.cancelled_at IS NULL
     ORDER BY r.created_at DESC, r.rule_key, c.created_at DESC, c.torrent_id`,
  );
  const works = new Map();
  const rules = new Map();
  for (const row of rows) {
    const { rule_key: ruleKey, site, category, title, imdb_id: imdbId } = row;
    const identity = imdbId ? `imdb:${imdbId}` : `title:${title.toLowerCase()}`;
    const workKey = JSON.stringify([site, category, identity]);
    if (!works.has(workKey)) works.set(workKey, { site, category, title, imdbId, rules: [] });
    if (!rules.has(ruleKey)) {
      const keywords = typeof row.keywords === 'string' ? JSON.parse(row.keywords) : row.keywords;
      const rule = { ruleKey, keywords, candidates: [] };
      rules.set(ruleKey, rule);
      works.get(workKey).rules.push(rule);
    }
    if (row.torrent_id !== null) {
      rules.get(ruleKey).candidates.push({
        torrentId: row.torrent_id, title: row.candidate_title,
        sizeBytes: row.size_bytes, freeType: row.free_type,
      });
    }
  }
  const result = [...works.values()];
  if (includeDownloadTargets) {
    const candidates = result.flatMap((work) => work.rules.flatMap((rule) => rule.candidates));
    const targets = await followUpDownloadTargets(candidates.map((c) => c.torrentId));
    for (const candidate of candidates) candidate.downloadTarget = targets.get(candidate.torrentId) ?? null;
  }
  return result;
}
