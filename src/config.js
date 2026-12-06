import 'dotenv/config';

function toInt(value, fallback) {
  const n = Number.parseInt(value ?? '', 10);
  return Number.isFinite(n) ? n : fallback;
}

export const config = {
  server: {
    port: toInt(process.env.PORT, 6178),
    logLevel: process.env.LOG_LEVEL || 'info',
  },
  db: {
    host: process.env.DB_HOST || '127.0.0.1',
    port: toInt(process.env.DB_PORT, 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'pt_download',
    connectionLimit: toInt(process.env.DB_CONNECTION_LIMIT, 5),
  },
  qb: {
    baseUrl: (process.env.QB_BASE_URL || 'http://127.0.0.1:8081').replace(/\/+$/, ''),
    apiKey: process.env.QB_API_KEY || '',
    username: process.env.QB_USERNAME || '',
    password: process.env.QB_PASSWORD || '',
  },
  poll: {
    enabled: (process.env.POLL_ENABLED ?? 'true') !== 'false',
    tickSec: Math.max(10, toInt(process.env.POLL_TICK_SEC, 60)),
  },
  // 影片发现的「本地下载」开关：未接入 qBittorrent 的部署（如 VPS）置 false，
  // 前端禁用「本地下载 / 本地 · qBittorrent」，后端拒绝 target=local。
  discover: {
    localDownloadEnabled: (process.env.LOCAL_DOWNLOAD_ENABLED ?? 'true') !== 'false',
  },
  followUp: {
    autoPushEnabled: process.env.FOLLOW_UP_AUTO_PUSH_ENABLED === 'true',
    readOnly: process.env.FOLLOW_UP_READ_ONLY === 'true',
  },
  mteam: {
    apiKey: process.env.MTEAM_API_KEY || '',
    apiBase: (process.env.MTEAM_API_BASE || 'https://api.m-team.cc/api').replace(/\/+$/, ''),
  },
  mdo: {
    host: process.env.MDO_DB_HOST || '',
    port: toInt(process.env.MDO_DB_PORT, 3306),
    user: process.env.MDO_DB_USER || '',
    password: process.env.MDO_DB_PASSWORD || '',
    database: process.env.MDO_DB_NAME || '',
  },
  // 跨部署共享的「已下载种子」表：放在 Vultr 的 pt_download 库，两端读同一张 downloaded_torrents，
  // 使 /discover 的「已下载」标记保持一致。未配 SHARED_DB_HOST 则退回本部署本地 downloads 表。
  shared: {
    host: process.env.SHARED_DB_HOST || '',
    port: toInt(process.env.SHARED_DB_PORT, 3306),
    user: process.env.SHARED_DB_USER || '',
    password: process.env.SHARED_DB_PASSWORD || '',
    database: process.env.SHARED_DB_NAME || 'pt_download',
  },
  // Feral 共享 seedbox：通过 SFTP 把 .torrent 投递到 Transmission 的 watch 目录自动加载。
  // 兼容 .env 里已有的 domain/Username/Password 写法（与 FERAL_* 二选一即可）。
  feral: {
    host: process.env.FERAL_HOST || process.env.domain || '',
    port: toInt(process.env.FERAL_PORT, 22),
    user: process.env.FERAL_USER || process.env.Username || '',
    password: process.env.FERAL_PASSWORD || process.env.Password || '',
    watchDir: (process.env.FERAL_WATCH_DIR || 'private/transmission/watch').replace(/\/+$/, ''),
  },
};
