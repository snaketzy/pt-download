import assert from 'node:assert/strict';
import { test } from 'node:test';
import { missingFeralTaskIds } from '../src/services/feral.js';
import { createFollowUpRunner } from '../src/services/followUps.js';

const hash = (char) => char.repeat(40);
const first = hash('a');
const second = hash('b');

test('only reports missing tasks with known hashes and no queue entry', () => {
  const hashes = new Map([
    ['1', new Set([first])], ['2', new Set([second])],
    ['3', new Set([hash('c')])], ['4', new Set([hash('d')])],
    ['5', new Set([hash('e'), second])], ['6', new Set()], ['7', new Set(['unknown'])],
  ]);
  assert.deepEqual(missingFeralTaskIds(hashes, {
    torrents: [`Title.With.Dots.${first.slice(0, 16)}.torrent`],
    resume: [`${second}.resume`],
    watch: ['3.torrent', '4.torrent.added'],
  }), new Set(['4']));
});

test('an unrecognized task or unidentifiable pending import fails closed', () => {
  assert.throws(() => missingFeralTaskIds(new Map(), {
    torrents: ['unrecognized.torrent'], resume: [], watch: [],
  }), /Unrecognized/);
  assert.throws(() => missingFeralTaskIds(new Map(), {
    torrents: [], resume: [], watch: ['unidentified.torrent'],
  }), /Unidentified/);
});

function fixture(overrides = {}) {
  const candidates = ['1', '2', '3', '4'].map((torrentId) => ({ torrentId }));
  const work = { site: 'mteam', rules: [{ candidates }, { candidates }] };
  const targets = new Map([['1', 'feral'], ['2', 'feral'], ['3', 'other']]);
  const attempts = [];
  let time = 0;
  const run = createFollowUpRunner({
    list: async () => [work],
    lock: (run) => run(),
    isActive: async () => true,
    getTargets: async () => targets,
    getVerifiedArchiveIds: async () => new Set(),
    getFeralHashes: async (ids, cooldown) => {
      assert.equal(cooldown, 600);
      assert.ok(ids.every((id) => targets.get(id) === 'feral'));
      return new Map(ids.map((id) => [id, new Set([first])]));
    },
    inspectMissing: async () => new Set(['1']),
    dispatch: async ({ torrentId }) => {
      attempts.push(torrentId);
      return { ok: true, downloader: 'feral' };
    },
    now: () => time,
    logger: { warn() {} },
    ...overrides,
  });
  return { run, attempts, targets, advance: (ms) => { time += ms; } };
}

test('allows repeated automatic dispatch but not duplicate or rapid delivery', async () => {
  const { run, attempts, targets, advance } = fixture();
  assert.deepEqual(await run(), { pushed: 2 });
  assert.deepEqual(attempts, ['1', '4']);
  targets.set('4', 'feral');
  advance(599_999);
  assert.deepEqual(await run(), { pushed: 0 });
  advance(1);
  assert.deepEqual(await run(), { pushed: 1 });
  assert.deepEqual(attempts, ['1', '4', '1']);
});

test('an inventory failure does not redeliver history or block new candidates', async () => {
  const { run, attempts } = fixture({
    inspectMissing: async () => { throw new Error('Feral unavailable'); },
  });
  assert.deepEqual(await run(), { pushed: 1 });
  assert.deepEqual(attempts, ['4']);
});

test('rule cancellation is rechecked before redelivery', async () => {
  const { run, attempts } = fixture({ isActive: async (_, id) => id !== '1' });
  assert.deepEqual(await run(), { pushed: 1 });
  assert.deepEqual(attempts, ['4']);
});

test('verified archives and archives completed during inventory never dispatch again', async () => {
  const { run, attempts } = fixture({
    getVerifiedArchiveIds: async (ids) => new Set(ids.filter((id) => id === '1' || (ids.length === 1 && id === '4'))),
    inspectMissing: async () => new Set(['2']),
  });
  assert.deepEqual(await run(), { pushed: 1 });
  assert.deepEqual(attempts, ['2']);
});
