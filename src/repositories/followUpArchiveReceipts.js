import { pool } from '../db/pool.js';

export async function listVerifiedArchiveIds(torrentIds) {
  const ids = [...new Set(torrentIds)];
  const verified = new Set();
  for (let i = 0; i < ids.length; i += 500) {
    const [rows] = await pool.query(
      'SELECT torrent_id FROM follow_up_archive_receipts WHERE torrent_id IN (?)',
      [ids.slice(i, i + 500)],
    );
    for (const row of rows) verified.add(String(row.torrent_id));
  }
  return verified;
}

export function storeVerifiedArchive({ torrentId, infoHash, files }, receipts, db = pool) {
  if (!Array.isArray(files) || !files.length || !Array.isArray(receipts) || receipts.length !== files.length) {
    throw new Error('Incomplete archive checkpoint');
  }
  if (!/^[1-9]\d{0,63}$/.test(torrentId) || !/^[a-f0-9]{40}$/.test(infoHash)) {
    throw new Error('Invalid archive checkpoint identity');
  }
  const proof = files.map((file, index) => {
    const row = receipts[index];
    if (!row || ['path', 'panPath', 'strmPath', 'size', 'md5'].some((key) => row[key] !== file[key])
        || !/^[1-9]\d{0,18}$/.test(row.fileId) || (file.strmPath && typeof row.body !== 'string')) {
      throw new Error('Archive checkpoint does not match the file manifest');
    }
    return { ...file, fileId: String(row.fileId) };
  });
  return writeVerified(db, torrentId, infoHash, proof);
}

async function writeVerified(db, torrentId, infoHash, proof) {
  // Duplicate writes do not replace prior evidence, which may already have authorized cleanup.
  await db.execute(
    `INSERT INTO follow_up_archive_receipts (torrent_id, info_hash, verified_files)
     VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE torrent_id = VALUES(torrent_id)`,
    [torrentId, infoHash, JSON.stringify(proof)],
  );
  const [[stored]] = await db.execute(
    'SELECT info_hash, verified_files FROM follow_up_archive_receipts WHERE torrent_id = ?', [torrentId],
  );
  const files = typeof stored?.verified_files === 'string' ? JSON.parse(stored.verified_files) : stored?.verified_files;
  if (stored?.info_hash !== infoHash || !Array.isArray(files) || files.length !== proof.length
      || files.some((file, i) => Object.keys(proof[i]).some((key) => file?.[key] !== proof[i][key]))) {
    throw new Error('Conflicting verified archive checkpoint');
  }
}
