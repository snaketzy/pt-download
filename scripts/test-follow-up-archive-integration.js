import assert from 'node:assert/strict';
import { test } from 'node:test';
import { storeVerifiedArchive } from '../src/repositories/followUpArchiveReceipts.js';
import { createFollowUpArchiveRunner } from '../src/services/followUpArchiveRunner.js';
import { completedArchiveManifest, createTransmissionArchiveReader } from '../src/services/transmissionArchive.js';

const infoHash = 'a'.repeat(40);
const md5 = 'b'.repeat(32);
const downloadRoot = '/downloads/data';
const task = {
  hashString: infoHash, downloadDir: `${downloadRoot}/`, percentDone: 1, leftUntilDone: 0, error: 0,
  files: [{ name: 'Season/E01.mkv', length: 42, bytesCompleted: 42 }],
  fileStats: [{ wanted: true, bytesCompleted: 42 }],
};
const fingerprint = async (root, name, size) => {
  assert.equal(root, downloadRoot);
  assert.equal(name, 'Season/E01.mkv');
  assert.equal(size, 42);
  return { size, md5 };
};

test('read-only Transmission RPC negotiates its session with exact hash filtering', async () => {
  let requests = 0;
  const read = createTransmissionArchiveReader({
    rpcUrl: 'https://example.com/user/transmission/rpc', username: 'user', password: 'example',
    fetchRpc: async (_, req) => {
      requests += 1;
      const body = JSON.parse(req.body);
      assert.equal(body.method, 'torrent-get');
      assert.deepEqual(body.arguments.ids, [infoHash]);
      assert.equal(req.redirect, 'error');
      if (requests === 1) return new Response(null, { status: 409, headers: { 'X-Transmission-Session-Id': 'test' } });
      assert.equal(req.headers['X-Transmission-Session-Id'], 'test');
      return Response.json({ result: 'success', arguments: { torrents: [task] } });
    },
  });
  assert.deepEqual(await read([infoHash, infoHash]), [task]);
  assert.equal(requests, 2);
});

test('Transmission WebUI supports Basic Auth with an empty username', async () => {
  const read = createTransmissionArchiveReader({
    rpcUrl: 'https://example.com/transmission/rpc', username: '', password: 'example',
    fetchRpc: async (_, req) => {
      assert.equal(req.headers.authorization, `Basic ${Buffer.from(':example').toString('base64')}`);
      return Response.json({ result: 'success', arguments: { torrents: [task] } });
    },
  });
  assert.deepEqual(await read([infoHash]), [task]);
});

test('incomplete or unwanted files never reach fingerprinting', async () => {
  const input = { torrentId: '1', infoHash, downloadRoot, fingerprint: () => assert.fail('unexpected fingerprint') };
  assert.equal(await completedArchiveManifest({ ...input, task: { ...task, percentDone: 0.99 } }), null);
  assert.equal(await completedArchiveManifest({
    ...input, task: { ...task, fileStats: [{ wanted: false, bytesCompleted: 42 }] },
  }), null);
  await assert.rejects(completedArchiveManifest({
    ...input, task: { ...task, files: [{ ...task.files[0], name: 'Season/../E01.mkv' }] },
  }), /unsupported archive path/);
  await assert.rejects(completedArchiveManifest({
    ...input, task: { ...task, files: [{ ...task.files[0], name: 'Season/E01.mkv.part' }] },
  }), /unsupported archive path/);
});

test('a verified archive is checkpointed once and this rollout never deletes Feral files', async () => {
  const archived = new Set();
  const pan = new Map();
  const cos = new Map();
  const runner = createFollowUpArchiveRunner({
    downloadRoot, fingerprint, readTasks: async () => [task],
    list: async () => [{ site: 'mteam', rules: [{ candidates: [{ torrentId: '1' }] }] }],
    getHashes: async (ids) => new Map(ids.map((id) => [id, new Set([infoHash])])),
    getVerified: async (ids) => new Set(ids.filter((id) => archived.has(id))),
    isActive: async () => true,
    checkpoint: async (plan, receipts) => {
      assert.equal(receipts.length, 1);
      archived.add(plan.torrentId);
    },
    adapters: {
      getDirectoryPolicy: async () => 'torrent_top_level',
      async putPanFile(_, file) { pan.set(file.panPath, { path: file.panPath, size: file.size, md5: file.md5, fileId: '7' }); },
      readPanFile: async (path) => pan.get(path),
      signedPlaybackUrl: async () => `https://example.com/api/stream/pan123/7?sign=${'a'.repeat(64)}`,
      async putStrm(path, body) { cos.set(path, body); },
      readStrm: async (path) => cos.get(path),
      removeVerifiedSource: () => assert.fail('archive-only rollout must not clean up'),
    },
  });
  assert.deepEqual(await runner(), { archived: 1, failed: 0 });
  assert.deepEqual(await runner(), { archived: 0, failed: 0 });
});

test('checkpoint is idempotent and rejects a conflicting prior file ID', async () => {
  const files = [{ path: 'Season/E01.mkv', panPath: 'pan', strmPath: 'cos', size: 42, md5 }];
  let first;
  const db = {
    async execute(sql, values) {
      if (sql.startsWith('INSERT')) {
        first ??= { info_hash: values[1], verified_files: values[2] };
        return [];
      }
      return [[first]];
    },
  };
  const plan = { torrentId: '1', infoHash, files };
  const receipts = [{ ...files[0], fileId: '7', body: 'playback' }];
  await storeVerifiedArchive(plan, receipts, db);
  await storeVerifiedArchive(plan, receipts, db);
  await assert.rejects(storeVerifiedArchive(plan, [{ ...receipts[0], fileId: '8' }], db), /Conflicting/);
});
