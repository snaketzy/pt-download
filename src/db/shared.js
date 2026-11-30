import mysql from 'mysql2/promise';
import { config } from '../config.js';

// 跨部署共享的「已下载种子」表连接（放在 Vultr 的 pt_download 库）。
// 本机通过远程连接、Vultr 通过本地连接读写同一张 downloaded_torrents，
// 让两端 /discover 的「已下载」标记保持一致。
// 未配置 SHARED_DB_HOST 时为 null，判重退回各部署本地 downloads 表。
export const sharedPool = config.shared.host
  ? mysql.createPool({
      host: config.shared.host,
      port: config.shared.port,
      user: config.shared.user,
      password: config.shared.password,
      database: config.shared.database,
      waitForConnections: true,
      connectionLimit: 3,
      charset: 'utf8mb4_general_ci',
    })
  : null;

export function sharedEnabled() {
  return Boolean(sharedPool && config.shared.user && config.shared.database);
}
