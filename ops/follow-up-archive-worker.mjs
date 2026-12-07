import { setTimeout as pause } from 'node:timers/promises';
import { config } from '../src/config.js';
import { pool } from '../src/db/pool.js';
import { sharedPool } from '../src/db/shared.js';
import { getFollowUpArchiveDirectoryPolicy, followUpFeralHashes, listFollowUps } from '../src/repositories/followUps.js';
import { listVerifiedArchiveIds } from '../src/repositories/followUpArchiveReceipts.js';
import { createFollowUpArchiveRunner } from '../src/services/followUpArchiveRunner.js';
import { createTransmissionArchiveReader } from '../src/services/transmissionArchive.js';
import { createArchiveCloud } from './follow-up-archive-cloud.mjs';

const idsArg = process.argv.find((arg) => arg.startsWith('--ids='));
const requested = idsArg ? new Set(idsArg.slice(6).split(',')) : null;
const once = process.argv.includes('--once');
const check = process.argv.includes('--check');
const list = async (opts) => {
  const works = await listFollowUps(opts);
  if (!requested) return works;
  return works.map((w) => ({ ...w, rules: w.rules.map((r) => ({
    ...r, candidates: r.candidates.filter((c) => requested.has(c.torrentId)),
  })) }));
};
const controller = new AbortController();
process.once('SIGTERM', () => controller.abort());
process.once('SIGINT', () => controller.abort());
const stopping = () => controller.signal.aborted;

const lockName = 'pt_download.follow_up_archive';
async function locked(run) {
  const conn = await pool.getConnection();
  let acquired = false;
  try {
    const [[row]] = await conn.query('SELECT GET_LOCK(?, 0) AS ok', [lockName]);
    acquired = row.ok === 1;
    if (!acquired) return { skipped: true };
    return await run({ stopping });
  } finally {
    if (acquired) {
      try { await conn.query('SELECT RELEASE_LOCK(?)', [lockName]); }
      catch { conn.destroy(); }
    }
    conn.release();
  }
}

let stage = 'configuration';
try {
  if (requested && ((!once && !check) || [...requested].some((id) => !/^[1-9]\d{0,63}$/.test(id)))) {
    throw new Error('Explicit IDs require --once or --check');
  }
  if (!config.feral.host || !config.feral.user || !config.feral.password
      || (!once && !check && process.env.FOLLOW_UP_ARCHIVE_ENABLED !== 'true')) {
    throw new Error('Feral archive configuration is incomplete or disabled');
  }
  const downloadRoot = process.env.ARCHIVE_FERAL_DOWNLOAD_ROOT;
  const readTasks = createTransmissionArchiveReader({
    rpcUrl: process.env.ARCHIVE_TRANSMISSION_RPC_URL,
    username: process.env.ARCHIVE_TRANSMISSION_USERNAME ?? '',
    password: process.env.ARCHIVE_TRANSMISSION_PASSWORD,
  });
  const cloud = createArchiveCloud({
    feral: config.feral, downloadRoot, openListUrl: process.env.ARCHIVE_OPENLIST_URL,
    openListToken: process.env.ARCHIVE_OPENLIST_TOKEN, wdmUrl: process.env.ARCHIVE_WDM_URL,
  });
  stage = 'database';
  if (await getFollowUpArchiveDirectoryPolicy() !== 'torrent_top_level') throw new Error('Archive policy missing');
  const ids = [...new Set((await list({ includeDownloadTargets: false })).filter((w) => w.site === 'mteam')
    .flatMap((w) => w.rules.flatMap((r) => r.candidates.map((c) => c.torrentId))))];
  if (requested && ids.length !== requested.size) throw new Error('Requested seed is not in active follow-up');
  const archived = await listVerifiedArchiveIds(ids);
  const hashes = await followUpFeralHashes(ids, 0);
  const taskHashes = [...new Set([...hashes.values()].filter((set) => set.size === 1).map(([hash]) => hash))];
  if ((check || once) && requested && taskHashes.length !== requested.size) throw new Error('Requested Feral hash missing or ambiguous');
  stage = 'read-only Transmission RPC';
  let taskCount = 0;
  for (let i = 0; i < taskHashes.length; i += 100) taskCount += (await readTasks(taskHashes.slice(i, i + 100))).length;
  stage = 'cloud preflight';
  await cloud.check();
  console.log(JSON.stringify({ ready: true, candidates: ids.length, archived: archived.size, feralTasks: taskCount }));
  if (!check) {
    const run = createFollowUpArchiveRunner({ readTasks, downloadRoot, list, ...cloud });
    do {
      stage = 'archive cycle';
      try {
        const result = await locked(run);
        console.log(JSON.stringify({ cycle: 'archive', ...result }));
        if (once) {
          const verified = requested && await listVerifiedArchiveIds(ids);
          if (result.failed || result.skipped || (verified && verified.size !== ids.length)) process.exitCode = 1;
        }
      } catch (err) {
        if (once) throw err;
        console.warn(`[follow-up-archive] cycle failed: ${err.code || err.name}`);
      }
      if (!once && !stopping()) await pause(60_000, undefined, { signal: controller.signal }).catch((err) => {
        if (!stopping()) throw err;
      });
    } while (!once && !stopping());
  }
} catch (err) {
  console.error(`[follow-up-archive] failed at ${stage}: ${err.code || err.name}`);
  process.exitCode = 1;
} finally {
  await Promise.allSettled([pool.end(), sharedPool?.end()]);
}
