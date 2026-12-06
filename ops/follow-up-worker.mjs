import { config } from '../src/config.js';
import { pool } from '../src/db/pool.js';
import { mdoPool } from '../src/db/mdo.js';
import { sharedEnabled, sharedPool } from '../src/db/shared.js';
import { followUpDownloadTargets, listFollowUps } from '../src/repositories/followUps.js';
import { isEnabled as feralEnabled, testConnection } from '../src/services/feral.js';
import { startFollowUpScheduler } from '../src/services/followUps.js';

async function closePools() {
  await Promise.allSettled([pool.end(), mdoPool.end(), sharedPool?.end()]);
}

let stage = 'configuration';
try {
  if (!sharedEnabled() || !config.mteam.apiKey || !feralEnabled()) {
    throw new Error('The worker needs the shared database, M-Team API key and Feral configuration');
  }
  if (process.argv.includes('--check')) {
    stage = 'database';
    const works = (await listFollowUps({ includeDownloadTargets: false })).filter((w) => w.site === 'mteam');
    const ids = [...new Set(works.flatMap((w) => w.rules.flatMap((r) => r.candidates.map((c) => c.torrentId))))];
    const targets = await followUpDownloadTargets(ids);
    stage = 'Feral watch directory';
    await testConnection();
    console.log(JSON.stringify({
      ready: true,
      works: works.length,
      candidates: ids.length,
      alreadyFeral: ids.filter((id) => targets.get(id) === 'feral').length,
      pending: ids.filter((id) => !targets.has(id)).length,
    }));
    await closePools();
  } else {
    if (!config.followUp.autoPushEnabled) throw new Error('FOLLOW_UP_AUTO_PUSH_ENABLED is not true');
    const stop = startFollowUpScheduler();
    let stopping = false;
    const shutdown = async () => {
      if (stopping) return;
      stopping = true;
      await stop();
      await closePools();
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    console.log('[follow-up] worker started (Asia/Shanghai 09:00, 21:00)');
  }
} catch (err) {
  console.error(`[follow-up] startup check failed at ${stage}: ${err.code || err.name}`);
  await closePools();
  process.exitCode = 1;
}
