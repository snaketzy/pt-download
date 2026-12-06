import { followUpFeralHashes, isFollowUpActive, listFollowUps } from '../repositories/followUps.js';
import { listVerifiedArchiveIds, storeVerifiedArchive } from '../repositories/followUpArchiveReceipts.js';
import { archiveFollowUp } from './followUpArchive.js';
import { completedArchiveManifest } from './transmissionArchive.js';

// First rollout is deliberately archive-only. Source cleanup requires its own integration.
export function createFollowUpArchiveRunner({
  readTasks, fingerprint, downloadRoot, adapters,
  list = listFollowUps, getHashes = (ids) => followUpFeralHashes(ids, 0),
  getVerified = listVerifiedArchiveIds, isActive = isFollowUpActive,
  checkpoint = storeVerifiedArchive, logger = console, now = Date.now,
} = {}) {
  const retryAfter = new Map();
  let running = false;
  return async ({ stopping = () => false } = {}) => {
    if (running) return { skipped: true };
    running = true;
    const result = { archived: 0, failed: 0 };
    try {
      if (stopping()) return result;
      const works = await list({ includeDownloadTargets: false });
      const ids = [...new Set(works.filter((w) => w.site === 'mteam')
        .flatMap((w) => w.rules.flatMap((r) => r.candidates.map((c) => c.torrentId))))];
      const verified = await getVerified(ids);
      const pending = ids.filter((id) => !verified.has(id));
      const pendingSet = new Set(pending);
      for (const [id, until] of retryAfter) if (!pendingSet.has(id) || until <= now()) retryAfter.delete(id);
      const hashes = await getHashes(pending.filter((id) => !retryAfter.has(id)));
      const singles = [...hashes].filter(([, candidates]) => candidates.size === 1);
      for (let i = 0; i < singles.length && !stopping(); i += 100) {
        const batch = singles.slice(i, i + 100);
        const tasks = new Map((await readTasks(batch.map(([, candidates]) => [...candidates][0])))
          .map((task) => [task.hashString, task]));
        for (const [torrentId, candidates] of batch) {
          if (stopping()) break;
          const [infoHash] = candidates;
          try {
            if ((await getVerified([torrentId])).has(torrentId) || !(await isActive('mteam', torrentId))) continue;
            const manifest = await completedArchiveManifest({
              torrentId, infoHash, task: tasks.get(infoHash), downloadRoot, fingerprint,
            });
            if (!manifest || stopping()) continue;
            let saved = false;
            await archiveFollowUp(manifest, {
              ...adapters,
              isActive: () => isActive('mteam', torrentId),
              checkpointVerified: async (plan, receipts) => {
                await checkpoint(plan, receipts);
                saved = true;
              },
              removeVerifiedSource: async () => false,
            });
            if (saved) result.archived += 1;
          } catch (err) {
            result.failed += 1;
            retryAfter.set(torrentId, now() + 10 * 60_000);
            logger.warn(`[follow-up-archive] archive failed (${torrentId}): ${err.code || err.name}`);
          }
        }
      }
      return result;
    } finally {
      running = false;
    }
  };
}
