import { posix as path } from 'node:path';

const HASH = /^[a-f0-9]{40}$/;
const MD5 = /^[a-f0-9]{32}$/;
const FIELDS = ['hashString', 'downloadDir', 'percentDone', 'leftUntilDone', 'error', 'files', 'fileStats'];

export function createTransmissionArchiveReader({ rpcUrl, username, password, fetchRpc = fetch }) {
  const endpoint = new URL(rpcUrl);
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.hash || endpoint.search
      || !endpoint.pathname.endsWith('/transmission/rpc') || typeof username !== 'string'
      || username.includes(':') || typeof password !== 'string' || !password) {
    throw new Error('Transmission archive reader requires an authenticated HTTPS RPC endpoint');
  }
  const authorization = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
  let session;
  return async (hashes) => {
    const ids = [...new Set(hashes)];
    if (!ids.length) return [];
    if (ids.some((hash) => !HASH.test(hash))) throw new Error('Invalid Transmission task hash');
    const body = JSON.stringify({ method: 'torrent-get', arguments: { ids, fields: FIELDS } });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await fetchRpc(endpoint, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000), body,
        headers: { authorization, 'content-type': 'application/json', ...(session ? { 'X-Transmission-Session-Id': session } : {}) },
      });
      if (response.status === 409) {
        session = response.headers.get('X-Transmission-Session-Id');
        await response.body?.cancel();
        if (session) continue;
      }
      if (!response.ok) throw new Error(`Transmission RPC HTTP ${response.status}`);
      const parsed = await response.json();
      const tasks = parsed.arguments?.torrents;
      if (parsed.result !== 'success' || !Array.isArray(tasks)
          || tasks.some((task) => !ids.includes(task.hashString))
          || new Set(tasks.map((task) => task.hashString)).size !== tasks.length) {
        throw new Error('Unexpected Transmission task response');
      }
      return tasks;
    }
    throw new Error('Transmission RPC session negotiation failed');
  };
}

export async function completedArchiveManifest({ torrentId, infoHash, task, downloadRoot, fingerprint }) {
  if (!task || task.hashString !== infoHash || !HASH.test(infoHash)
      || task.error !== 0 || task.percentDone !== 1 || task.leftUntilDone !== 0
      || !Array.isArray(task.files) || !task.files.length
      || !Array.isArray(task.fileStats) || task.fileStats.length !== task.files.length) return null;
  if (!path.isAbsolute(downloadRoot) || typeof task.downloadDir !== 'string'
      || !path.isAbsolute(task.downloadDir) || path.resolve(task.downloadDir) !== path.resolve(downloadRoot)) {
    throw new Error('Torrent uses an unexpected download root');
  }
  const seen = new Set();
  let root;
  for (const [i, file] of task.files.entries()) {
    const parts = typeof file?.name === 'string' ? file.name.split('/') : [];
    if (parts.length < 2 || parts.some((p) => !p.trim() || p === '.' || p === '..' || /[\\\x00-\x1f\x7f]/.test(p))
        || /\.part$/i.test(file.name) || seen.has(file.name)) {
      throw new Error('Torrent contains an unsupported archive path');
    }
    root ??= parts[0];
    if (parts[0] !== root) throw new Error('Torrent has multiple top-level directories');
    seen.add(file.name);
    if (!Number.isSafeInteger(file.length) || file.length < 0 || file.bytesCompleted !== file.length
        || task.fileStats[i]?.wanted !== true || task.fileStats[i].bytesCompleted !== file.length) return null;
  }
  const files = [];
  for (const file of task.files) {
    const observed = await fingerprint(downloadRoot, file.name, file.length);
    if (observed?.size !== file.length || typeof observed.md5 !== 'string' || !MD5.test(observed.md5)) {
      throw new Error('Feral source fingerprint does not match the torrent manifest');
    }
    files.push({ path: file.name, size: file.length, md5: observed.md5 });
  }
  return { torrentId, infoHash, files };
}
