import { config } from '../config.js';
import {
  followUpDownloadTargets, followUpFeralHashes, isFollowUpActive, listFollowUps, prepareFollowUp, saveFollowUp, withFollowUpLock,
} from '../repositories/followUps.js';
import { downloadCandidate, searchFollowUpCandidates } from './discover.js';
import { inspectMissingFeralTasks } from './feral.js';
import { listVerifiedArchiveIds } from '../repositories/followUpArchiveReceipts.js';

const RETRY_MS = 10 * 60_000;

const clock = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

export function followUpRefreshSlot(date) {
  const time = Object.fromEntries(clock.formatToParts(date).map(({ type, value }) => [type, value]));
  return time.minute === '00' && ['09', '21'].includes(time.hour)
    ? `${time.year}-${time.month}-${time.day}T${time.hour}` : null;
}

export function createFollowUpRunner({
  list = listFollowUps, search = searchFollowUpCandidates, save = saveFollowUp,
  getTargets = followUpDownloadTargets, dispatch = downloadCandidate,
  getFeralHashes = followUpFeralHashes, inspectMissing = inspectMissingFeralTasks,
  getVerifiedArchiveIds = listVerifiedArchiveIds,
  lock = withFollowUpLock, isActive = isFollowUpActive, logger = console, now = Date.now,
} = {}) {
  const retryAfter = new Map();
  let nextInventory = 0;
  return ({ refresh = false, stopping = () => false } = {}) => lock(async () => {
    let works = await list({ includeDownloadTargets: false });
    if (refresh) {
      for (const work of works) {
        if (stopping()) break;
        try {
          const candidates = await search(work);
          for (const rule of work.rules) {
            const matched = candidates.filter(({ title }) => {
              const normalized = title.toLowerCase();
              return rule.keywords.every((keyword) => normalized.includes(keyword));
            });
            const known = new Set(rule.candidates.map((c) => c.torrentId));
            const fresh = matched.filter((c) => !known.has(c.torrentId));
            if (fresh.length) {
              await save(prepareFollowUp({ ...work, filter: rule.keywords.join(','), candidates: fresh }), { reactivate: false });
            }
          }
        } catch (err) {
          logger.warn(`[follow-up] refresh failed (${work.site}/${work.category}): ${err.code || err.name}`);
        }
      }
      if (!stopping()) works = await list({ includeDownloadTargets: false });
    }
    if (stopping()) return { pushed: 0 };

    const pending = new Map();
    for (const work of works) {
      if (work.site !== 'mteam') continue;
      for (const rule of work.rules) {
        for (const candidate of rule.candidates) {
          if (!pending.has(candidate.torrentId)) pending.set(candidate.torrentId, { work, candidate });
        }
      }
    }
    const archived = await getVerifiedArchiveIds([...pending.keys()]);
    for (const id of archived) pending.delete(id);
    const targets = await getTargets([...pending.keys()]);
    for (const id of retryAfter.keys()) {
      if (!pending.has(id) || targets.get(id) === 'other' || retryAfter.get(id) <= now()) retryAfter.delete(id);
    }
    const previous = [...pending.keys()].filter((id) => targets.get(id) === 'feral' && !retryAfter.has(id));
    let missing = new Set();
    if (previous.length && !stopping() && now() >= nextInventory) {
      try {
        missing = await inspectMissing(await getFeralHashes(previous, RETRY_MS / 1000));
      } catch (err) {
        logger.warn(`[follow-up] Feral task inventory failed: ${err.code || err.name}`);
      } finally {
        nextInventory = now() + RETRY_MS;
      }
    }
    let pushed = 0;
    for (const [id, { work, candidate }] of pending) {
      if (stopping()) break;
      if (retryAfter.has(id) || (targets.has(id) && !(targets.get(id) === 'feral' && missing.has(id)))) continue;
      try {
        if (!(await isActive(work.site, id)) || stopping()) continue;
        if ((await getVerifiedArchiveIds([id])).has(id) || stopping()) continue;
        const result = await dispatch({
          ...candidate, target: 'feral', category: work.category, imdbId: work.imdbId, movieTitle: work.title,
        });
        if (!result?.ok || result.downloader !== 'feral') throw new Error('Feral 未确认投递');
        retryAfter.set(id, now() + RETRY_MS);
        pushed += 1;
      } catch (err) {
        retryAfter.set(id, now() + RETRY_MS);
        logger.warn(`[follow-up] Feral dispatch failed (${id}): ${err.code || err.name}`);
      }
    }
    return { pushed };
  });
}

export function startFollowUpScheduler(logger = console) {
  if (!config.followUp.autoPushEnabled) return async () => {};
  const run = createFollowUpRunner({ logger });
  let running, lastSlot, pendingSlot;
  let stopped = false;
  const tick = () => {
    const slot = followUpRefreshSlot(new Date());
    if (slot && slot !== lastSlot) pendingSlot = slot;
    if (stopped || running) return;
    const targetSlot = pendingSlot;
    running = run({ refresh: Boolean(targetSlot), stopping: () => stopped })
      .then((result) => {
        if (result.skipped) return;
        if (targetSlot) lastSlot = targetSlot;
        if (pendingSlot === targetSlot) pendingSlot = null;
        if (result.pushed || targetSlot) logger.info(`[follow-up] cycle finished, pushed=${result.pushed}`);
      })
      .catch((err) => logger.error(`[follow-up] cycle failed: ${err.code || err.name}`))
      .finally(() => { running = null; });
  };
  const timer = setInterval(tick, 30_000);
  tick();
  return async () => {
    stopped = true;
    clearInterval(timer);
    await running;
  };
}
