import { Client } from 'ssh2';
import { posix as path } from 'node:path';
import { promisify } from 'node:util';
import { config } from '../config.js';
import { parseTorrent } from '../lib/torrent.js';

// Feral 共享 seedbox：把 .torrent 通过 SFTP 写入 Transmission 的 watch 目录，由 Transmission 自动加载。
// 共享 slot 无 root、无 FUSE，故不走 mount / rclone；只需 SSH 账号即可。

export function isEnabled() {
  const f = config.feral;
  return Boolean(f.host && f.user && f.password);
}

function assertEnabled() {
  if (!isEnabled()) throw new Error('Feral 未配置（FERAL_HOST / FERAL_USER / FERAL_PASSWORD）');
}

// M-Team 签名直链时效很短，点击后立即拉取为 Buffer 再投递。
async function fetchTorrent(url, { timeoutMs = 30000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal, redirect: 'follow' });
    if (!res.ok) throw new Error(`下载种子失败 HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length) throw new Error('下载种子失败（空响应，链接可能已失效）');
    return buf;
  } finally {
    clearTimeout(timer);
  }
}

// 先写 .part 再 rename，避免 Transmission 读到写了一半的种子文件。
function upload(buffer, remoteName) {
  assertEnabled();
  const { host, port, user, password, watchDir } = config.feral;

  return new Promise((resolve, reject) => {
    const conn = new Client();
    let settled = false;
    const done = (fn, arg) => {
      if (settled) return;
      settled = true;
      try {
        conn.end();
      } catch {
        /* 忽略关闭异常 */
      }
      fn(arg);
    };

    conn.on('ready', () => {
      conn.sftp((err, sftp) => {
        if (err) return done(reject, err);
        sftp.realpath('.', (e, home) => {
          const base = e ? '.' : home;
          const dir = `${base}/${watchDir}`;
          const tmp = `${dir}/.${remoteName}.part`;
          const finalPath = `${dir}/${remoteName}`;
          const ws = sftp.createWriteStream(tmp, { flags: 'w', mode: 0o644 });
          ws.on('error', (werr) => done(reject, werr));
          ws.on('close', () => {
            sftp.rename(tmp, finalPath, (rerr) => (rerr ? done(reject, rerr) : done(resolve, finalPath)));
          });
          ws.end(buffer);
        });
      });
    });
    conn.on('error', (cerr) => done(reject, cerr));
    conn.connect({ host, port, username: user, password, readyTimeout: 20000 });
  });
}

// 完整投递：签名直链 → 本地取种子 → 解析 infohash/名字 → SFTP 写入 watch 目录。
// 返回 { infoHash, name, remotePath }，供上层落库。
export async function deliverFromUrl(url, { filename = null } = {}) {
  assertEnabled();
  const buf = await fetchTorrent(url);
  const { infoHash, name } = parseTorrent(buf);
  const remoteName = filename || `${infoHash}.torrent`;
  const remotePath = await upload(buf, remoteName);
  return { infoHash, name, remotePath };
}

// 连通性自检：连接并返回 watch 目录是否存在。
export async function testConnection() {
  assertEnabled();
  const { host, port, user, password, watchDir } = config.feral;
  return new Promise((resolve, reject) => {
    const conn = new Client();
    let settled = false;
    const done = (fn, arg) => {
      if (settled) return;
      settled = true;
      try {
        conn.end();
      } catch {
        /* 忽略 */
      }
      fn(arg);
    };
    conn.on('ready', () => {
      conn.sftp((err, sftp) => {
        if (err) return done(reject, err);
        sftp.realpath('.', (e, home) => {
          const base = e ? '.' : home;
          const dir = `${base}/${watchDir}`;
          sftp.stat(dir, (serr) => (serr ? done(reject, new Error(`watch 目录不可访问: ${dir}`)) : done(resolve, { ok: true, dir })));
        });
      });
    });
    conn.on('error', (cerr) => done(reject, cerr));
    conn.connect({ host, port, username: user, password, readyTimeout: 20000 });
  });
}

export function missingFeralTaskIds(hashesById, { torrents, resume, watch }) {
  const prefixes = new Set();
  for (const [names, extension] of [[torrents, 'torrent'], [resume, 'resume']]) {
    for (const name of names) {
      if (!name.endsWith(`.${extension}`)) continue;
      const hash = name.slice(0, -(extension.length + 1)).split('.').at(-1).toLowerCase();
      if (!/^(?:[a-f0-9]{16}|[a-f0-9]{40})$/.test(hash)) {
        throw new Error('Unrecognized Transmission task filename');
      }
      prefixes.add(hash);
    }
  }
  const queued = new Set();
  for (const name of watch) {
    if (!name.endsWith('.torrent')) continue;
    const id = name.slice(0, -'.torrent'.length);
    if (!/^\d+$/.test(id)) throw new Error('Unidentified torrent waiting for import');
    queued.add(id);
  }
  return new Set([...hashesById].filter(([id, hashes]) =>
    !queued.has(id) && hashes.size > 0 && [...hashes].every((hash) =>
      /^[a-f0-9]{40}$/.test(hash) && !prefixes.has(hash) && !prefixes.has(hash.slice(0, 16)),
    ),
  ).map(([id]) => id));
}

// Feral's managed Transmission instance persists its task state in this directory.
export async function inspectMissingFeralTasks(hashesById) {
  if (!hashesById.size) return new Set();
  assertEnabled();
  const { host, port, user, password, watchDir } = config.feral;
  return new Promise((resolve, reject) => {
    const conn = new Client();
    let settled = false;
    const timer = setTimeout(() => finish(new Error('Feral task inventory timed out')), 20_000);
    function finish(err, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      conn.end();
      if (err) reject(err);
      else resolve(value);
    }
    conn.on('error', finish);
    conn.on('close', () => finish(new Error('Feral task inventory connection closed')));
    conn.on('ready', async () => {
      try {
        const sftp = await promisify(conn.sftp.bind(conn))();
        const home = await promisify(sftp.realpath.bind(sftp))('.');
        const stateDir = path.join(home, '.config/transmission-daemon');
        const watchPath = path.join(home, watchDir);
        const read = promisify(sftp.readFile.bind(sftp));
        const settings = JSON.parse((await read(path.join(stateDir, 'settings.json'))).toString('utf8'));
        if (settings['watch-dir-enabled'] !== true
            || path.resolve(settings['watch-dir']) !== path.resolve(watchPath)) {
          throw new Error('Transmission watch directory does not match the delivery directory');
        }
        const readdir = promisify(sftp.readdir.bind(sftp));
        const names = async (dir) => (await readdir(dir)).map(({ filename }) => filename);
        // Check the queue first; an item imported during inspection appears in at least one listing.
        const watch = await names(watchPath);
        const torrents = await names(path.join(stateDir, 'torrents'));
        const resume = await names(path.join(stateDir, 'resume'));
        finish(null, missingFeralTaskIds(hashesById, { torrents, resume, watch }));
      } catch (err) {
        finish(err);
      }
    });
    conn.connect({ host, port, username: user, password, readyTimeout: 15_000 });
  });
}
