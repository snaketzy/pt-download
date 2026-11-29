import { Client } from 'ssh2';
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