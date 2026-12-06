import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { config } from '../config.js';
import { CATEGORIES, searchBySource, downloadCandidate, listFacets, listPeople } from '../services/discover.js';
import { cancelFollowUps, isFollowUpActive, listFollowUps, prepareFollowUp, saveFollowUp } from '../repositories/followUps.js';

const PAGE = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../public/discover.html');

// 把部署开关注入页面，供前端隐藏或禁用不可用的操作。
const FLAGS = `<script>window.__PT_FLAGS__ = ${JSON.stringify({
  localDownloadEnabled: config.discover.localDownloadEnabled,
  followUpReadOnly: config.followUp.readOnly,
})};</script>`;

export default async function discoverRoutes(app) {
  async function requireFollowUpWrite(_req, reply) {
    if (config.followUp.readOnly) {
      return reply.code(403).send({ ok: false, error: '该站点的追新功能仅供查看' });
    }
  }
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
  // body: { source, limit, offset, perTitle, maxPages, minSeeders, concurrency }
  // 兼容旧调用：缺省 source 时按 { type:'award', award, status } 处理。
  app.post('/api/discover/search', async (req, reply) => {
    const { source, award, status, limit, offset, perTitle, maxPages, minSeeders, concurrency } =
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
      });
    } catch (err) {
      return reply.code(502).send({ ok: false, error: err.message });
    }
  });

  app.get('/api/discover/follow-ups', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    try {
      return { ok: true, works: await listFollowUps({ includeDownloadTargets: req.query?.membership !== '1' }) };
    } catch (err) {
      req.log.error({ err }, '读取追新失败');
      const error = err.code === 'ER_NO_SUCH_TABLE' ? '追新数据库尚未初始化' : '读取追新失败，请稍后重试';
      return reply.code(503).send({ ok: false, error });
    }
  });

  app.post('/api/discover/follow-ups', { preHandler: requireFollowUpWrite }, async (req, reply) => {
    const input = req.body ?? {};
    if (input.site !== 'mteam' || !CATEGORIES.includes(input.category)) {
      return reply.code(400).send({ ok: false, error: '站点或类别无效' });
    }
    let rule;
    try {
      rule = prepareFollowUp(input);
    } catch (err) {
      return reply.code(400).send({ ok: false, error: err.message });
    }
    try {
      return { ok: true, ...(await saveFollowUp(rule)) };
    } catch (err) {
      req.log.error({ err }, '保存追新失败');
      const error = err.code === 'ER_NO_SUCH_TABLE' ? '追新数据库尚未初始化' : '保存追新失败，请稍后重试';
      return reply.code(503).send({ ok: false, error });
    }
  });

  app.post('/api/discover/follow-ups/cancel', { preHandler: requireFollowUpWrite }, async (req, reply) => {
    const { ruleKeys } = req.body ?? {};
    if (!Array.isArray(ruleKeys) || !ruleKeys.length || ruleKeys.length > 100 ||
        !ruleKeys.every((key) => typeof key === 'string' && /^[a-f0-9]{64}$/.test(key))) {
      return reply.code(400).send({ ok: false, error: '追新规则编号无效' });
    }
    try {
      return { ok: true, cancelledCount: await cancelFollowUps([...new Set(ruleKeys)]) };
    } catch (err) {
      req.log.error({ err }, '取消追新失败');
      return reply.code(503).send({ ok: false, error: '取消追新失败，请稍后重试' });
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
    if ((target ?? 'local') === 'local' && /^[1-9]\d{0,63}$/.test(String(torrentId))) {
      try {
        if (await isFollowUpActive('mteam', String(torrentId))) {
          return reply.code(409).send({ ok: false, error: '追新中的种子只能投递到 Feral' });
        }
      } catch (err) {
        req.log.error({ err }, '核对追新下载目标失败');
        return reply.code(503).send({ ok: false, error: '暂时无法核对追新状态，请稍后重试' });
      }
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
