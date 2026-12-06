import assert from 'node:assert/strict';
import { test } from 'node:test';
import { archiveFollowUp, makeFollowUpArchivePlan } from '../src/services/followUpArchive.js';

const directoryName = '[\u6b64\u523b\u7684\u751f\u6d3b].Live.in.This.Moment.2026.S01.2160p.WEB-DL.60Fps.MAXPLUS.HDRVivid.H265.10bit.DDP5.1-UBWEB';
const manifest = {
  torrentId: '42',
  infoHash: 'a'.repeat(40),
  title: 'Example',
  files: [
    { path: `${directoryName}/E04.mkv`, size: 500, md5: 'b'.repeat(32) },
    { path: `${directoryName}/Subs/E04.srt`, size: 30, md5: 'c'.repeat(32) },
  ],
};

function fixture() {
  const pan = new Map();
  const cos = new Map();
  const calls = [];
  const adapters = {
    async isActive() { return true; },
    async getDirectoryPolicy() { return 'torrent_top_level'; },
    async putPanFile(plan, file) {
      assert.equal(plan.infoHash, manifest.infoHash);
      assert.equal(plan.directoryName, directoryName);
      pan.set(file.panPath, { ...file, path: file.panPath, fileId: pan.size + 1 });
    },
    async readPanFile(path) { return pan.get(path); },
    async signedPlaybackUrl(id) { return `https://media.example/api/stream/pan123/${id}?sign=${'a'.repeat(64)}`; },
    async putStrm(path, body) { cos.set(path, body); },
    async readStrm(path) { return cos.get(path); },
    async checkpointVerified(plan, receipts) {
      assert.equal(plan.files.length, 2);
      assert.equal(receipts.length, 2);
      calls.push('checkpoint');
    },
    async removeVerifiedSource() {
      calls.push('cleanup');
      return true;
    },
  };
  return { adapters, pan, cos, calls };
}

test('requires verified originals and exact STRM readback before cleanup', async () => {
  const { adapters, pan, cos, calls } = fixture();
  assert.deepEqual(await archiveFollowUp(manifest, adapters), { cleaned: true });
  assert.deepEqual(calls, ['checkpoint', 'cleanup']);
  assert.deepEqual([...pan.keys()], [
    `\u8ffd\u65b0/${directoryName}/E04.mkv`,
    `\u8ffd\u65b0/${directoryName}/Subs/E04.srt`,
  ]);
  assert.deepEqual([...cos.keys()], [`Emby/\u8ffd\u65b0/${directoryName}/E04.strm`]);
});

test('blocks cloud writes and cleanup if the stored naming policy is missing or unsupported', async () => {
  for (const value of [undefined, 'display_title']) {
    const { adapters, pan, cos, calls } = fixture();
    adapters.getDirectoryPolicy = async () => value;
    await assert.rejects(archiveFollowUp(manifest, adapters), /policy is not configured/);
    assert.equal(pan.size, 0);
    assert.equal(cos.size, 0);
    assert.deepEqual(calls, []);
  }
});

test('same-size 123pan object with the wrong digest blocks cleanup', async () => {
  const { adapters, pan, cos, calls } = fixture();
  adapters.readPanFile = async (path) => ({ ...pan.get(path), md5: '0'.repeat(32) });
  await assert.rejects(archiveFollowUp(manifest, adapters), /123pan verification failed/);
  assert.equal(cos.size, 0);
  assert.deepEqual(calls, []);
});

test('partial COS writes and incorrect readback both block cleanup', async () => {
  for (const override of [
    { putStrm: async () => { throw new Error('COS write failed'); } },
    { readStrm: async () => 'wrong content' },
  ]) {
    const { adapters, calls } = fixture();
    await assert.rejects(archiveFollowUp(manifest, { ...adapters, ...override }), /COS/);
    assert.deepEqual(calls, []);
  }
});

test('refuses to clean up if the pre-cleanup checkpoint cannot be stored', async () => {
  const { adapters, calls } = fixture();
  adapters.checkpointVerified = async () => { throw new Error('Checkpoint unavailable'); };
  await assert.rejects(archiveFollowUp(manifest, adapters), /Checkpoint unavailable/);
  assert.deepEqual(calls, []);
});

test('does not report cleanup when the source adapter refuses it', async () => {
  const { adapters, calls } = fixture();
  adapters.removeVerifiedSource = async () => false;
  assert.deepEqual(await archiveFollowUp(manifest, adapters), { cleaned: false });
  assert.deepEqual(calls, ['checkpoint']);
});

test('skips an inactive rule and keeps the source if cancelled during archiving', async () => {
  const inactive = fixture();
  inactive.adapters.isActive = async () => false;
  assert.deepEqual(await archiveFollowUp(manifest, inactive.adapters), { cleaned: false });
  assert.equal(inactive.pan.size, 0);
  assert.equal(inactive.cos.size, 0);
  assert.deepEqual(inactive.calls, []);

  const cancelled = fixture();
  let checks = 0;
  cancelled.adapters.isActive = async () => checks++ === 0;
  assert.deepEqual(await archiveFollowUp(manifest, cancelled.adapters), { cleaned: false });
  assert.deepEqual(cancelled.calls, ['checkpoint']);
});

test('rejects traversal, ambiguous STRM names and non-video-only manifests', () => {
  for (const path of ['../E01.mkv', '/E01.mkv', 'Season 01//E01.mkv', 'Season 01\\E01.mkv']) {
    assert.throws(() => makeFollowUpArchivePlan({
      ...manifest, files: [{ ...manifest.files[0], path }],
    }), /Invalid archive path/);
  }
  assert.throws(() => makeFollowUpArchivePlan({
    ...manifest, files: [...manifest.files, { ...manifest.files[0], path: `${directoryName}/E04.mp4` }],
  }), /Conflicting archive paths/);
  assert.throws(() => makeFollowUpArchivePlan({ ...manifest, files: [manifest.files[1]] }), /no video/);
});

test('does not invent a directory name when the source has no shared top level', () => {
  for (const [path, error] of [
    ['E05.mkv', /no torrent top-level directory/],
    ['Different torrent/E05.mkv', /different torrent top-level directories/],
  ]) {
    assert.throws(() => makeFollowUpArchivePlan({
      ...manifest, files: [...manifest.files, { ...manifest.files[0], path }],
    }), error);
  }
});
