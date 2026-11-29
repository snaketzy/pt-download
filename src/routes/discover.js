import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { config } from '../config.js';
import { searchBySource, downloadCandidate, listFacets, listPeople } from '../services/discover.js';

const PAGE = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../public/discover.html');

// 把部署开关注入页面，供前端决定是否禁用「本地下载」按钮。
const FLAGS = `<script>window.__PT_FLAGS__ = ${JSON.stringify({
  localDownloadEnabled: config.discover.localDownloadEnabled,
})};</script>`;

export default async function discoverRoutes(app) {
  // 搜索界面（深色单页，无外部依赖）
  app.get('/discover', async (_req, reply) => {
    try {
      const html = (await readFile(PAGE, 'utf8')).replace('<body>', `<body>\n${FLAGS}`);
      return reply.type('text/html; charset=utf-8').send(html);
    } catch (err) {
      return reply.code(500).send(`读取页面失败: ${err.message}`);
    }
  });

  // 片单维度取值：奖项 / 结果（含计数），供搜索界面下拉使用。
  app.get('/api/discover/facets', async (_req, reply) => {
    try {
      return await listFacets();
    } catch (err) {
      return reply.code(502).send({ ok: false, error: err.message });
    }
  });

  // 演职员自动补全：movie_discover_credit 去重后的中英姓名 + 出现次数。
  // query: { role: 'director'|'actor', q, limit }
  app.get('/api/discover/people', async (req, reply) => {
    const { role, q, limit } = req.query ?? {};
    try {
      return await listPeople({ role, q, limit });
    } catch (err) {
      return reply.code(502).send({ ok: false, error: err.message });
    }
  });

  // 搜索 + 预览：按 source 取片单 → M-Team 按 IMDb 反查 → 聚合返回。只读，不下发。
  // body: { source, limit, offset, perTitle, maxPages, minSeeders, concurrency, minIntervalMs }
  // 兼容旧调用：缺省 source 时按 { type:'award', award, status } 处理。
  app.post('/api/discover/search', async (req, reply) => {
    const { source, award, status, limit, offset, perTitle, maxPages, minSeeders, concurrency, minIntervalMs } =
      req.body ?? {};
    const src = source ?? { type: 'award', award, status };
    try {
      return await searchBySource({
        source: src,
        limit,
        offset,
        perTitle,
        maxPages,
        minSeeders,
        concurrency,
        minIntervalMs,
      });
    } catch (err) {
      return reply.code(502).send({ ok: false, error: err.message });
    }
  });

  // 点击下载：把单个候选种子下发给目标下载器（M-Team 签名直链 → qB 或 Feral → downloads 落库）。
  // body: { target:'local'|'feral', torrentId, title, sizeBytes, freeType, savePath, category, tags, imdbId, movieTitle }
  app.post('/api/discover/download', async (req, reply) => {
    const { target, torrentId, title, sizeBytes, freeType, savePath, category, tags, imdbId, movieTitle } =
      req.body ?? {};
    if ((target ?? 'local') === 'local' && !config.discover.localDownloadEnabled) {
      return reply.code(400).send({ ok: false, error: '本机下载已禁用（该部署未接入 qBittorrent）' });
    }
    try {
      return await downloadCandidate({
        target,
        torrentId,
        title,
        sizeBytes,
        freeType,
        savePath,
        category,
        tags,
        imdbId,
        movieTitle,
      });
    } catch (err) {
      return reply.code(502).send({ ok: false, error: err.message });
    }
  });
}
