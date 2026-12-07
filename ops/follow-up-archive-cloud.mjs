import { readFileSync } from 'node:fs';
import { posix as path } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { Client } from 'ssh2';

const program = readFileSync(new URL('./follow-up-archive-source.py', import.meta.url));
const remoteCommand = "LC_ALL=C.UTF-8 python3 -c 'import sys,base64; exec(compile(base64.b64decode(sys.stdin.buffer.readline()),\"<archive>\",\"exec\"))'";

function sourceCall(feral, payload) {
  return new Promise((resolve, reject) => {
    const client = new Client();
    const finish = (error, value) => {
      clearTimeout(timer);
      client.end();
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error('Feral archive operation timed out')), 2 * 60 * 60_000);
    client.on('error', (error) => finish(error));
    client.on('ready', () => client.exec(remoteCommand, (err, stream) => {
      if (err) return finish(err);
      let output = '';
      stream.stderr.resume();
      stream.setEncoding('utf8');
      stream.on('data', (part) => {
        output += part;
        if (output.length > 16_384) finish(new Error('Excessive Feral archive response'));
      });
      stream.on('error', (err) => finish(err));
      stream.on('close', (code) => {
        try {
          const result = JSON.parse(output);
          if (code !== 0 || result.error) throw new Error(result.error || 'Feral archive command failed');
          finish(null, result);
        } catch (err) { finish(err); }
      });
      stream.end(`${program.toString('base64')}\n${JSON.stringify(payload)}\n`);
    }));
    client.connect({
      host: feral.host, port: feral.port, username: feral.user, password: feral.password,
      readyTimeout: 12_000, keepaliveInterval: 15_000,
    });
  });
}

function origin(input) {
  const url = new URL(input);
  if (url.protocol !== 'https:' || url.href !== `${url.origin}/`) throw new Error('Expected an HTTPS origin');
  return url.origin;
}

export function createArchiveCloud({ feral, downloadRoot, openListUrl, openListToken, wdmUrl, logger = console }) {
  const ol = origin(openListUrl);
  const wdm = origin(wdmUrl);
  if (!openListToken || !path.isAbsolute(downloadRoot) || path.normalize(downloadRoot) !== downloadRoot) {
    throw new Error('Archive cloud configuration is incomplete');
  }
  async function api(base, route, body) {
    const r = await fetch(new URL(route, base), {
      method: body === undefined ? 'GET' : 'POST', redirect: 'error',
      headers: {
        ...(base === ol && { Authorization: openListToken }),
        ...(body !== undefined && { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status} ${route}`);
    return r.json();
  }
  let pan;
  const cloudCall = (operation, data = {}) => sourceCall(feral, { operation, root: downloadRoot, pan, ...data });
  async function stat(location) {
    const j = await api(ol, '/api/fs/get', { path: location });
    if (j.code === 200 && j.data) return j.data;
    if (/not found|\u4e0d\u5b58\u5728|\u627e\u4e0d\u5230/i.test(String(j.message))) return null;
    throw new Error(`OpenList stat code ${j.code}`);
  }
  async function readStrm(strmPath) {
    const entry = await stat(`/cos/${strmPath}`);
    if (!entry) return null;
    if (!entry.raw_url || entry.is_dir || !(entry.size > 0 && entry.size <= 4096)) throw new Error('Invalid COS STRM metadata');
    const url = new URL(entry.raw_url, ol);
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Invalid COS readback URL');
    const r = await fetch(url, { signal: AbortSignal.timeout(20_000) });
    if (!r.ok) throw new Error(`COS readback HTTP ${r.status}`);
    const body = await r.text();
    if (Buffer.byteLength(body) !== Number(entry.size) || !body.endsWith('\n')) throw new Error('Invalid COS STRM bytes');
    return body;
  }
  async function ensureDirs(location) {
    let current = '/cos';
    for (const part of location.slice('/cos/'.length).split('/')) {
      current += `/${part}`;
      const entry = await stat(current);
      if (entry?.is_dir) continue;
      if (entry) throw new Error('COS directory conflicts with a file');
      const created = await api(ol, '/api/fs/mkdir', { path: current });
      if (created.code !== 200 && !(await stat(current))?.is_dir) throw new Error(`COS mkdir code ${created.code}`);
    }
  }
  async function signedPlaybackUrl(fileId, file) {
    let body = await readStrm(file.strmPath);
    if (body === null) {
      const parent = path.dirname(`/cos/${file.strmPath}`);
      await ensureDirs(parent);
      const task = await api(wdm, '/api/strm/generate', {
        sources: [{ path: `/123pan/${file.panPath}`, isDir: false }], dstDirs: [parent],
      });
      if (task.code !== 200 || !/^[\w-]+$/.test(task.data?.jobId ?? '')) throw new Error('STRM job not accepted');
      for (let i = 0; i < 90; i++) {
        if (i) await pause(2_000);
        const state = (await api(wdm, `/api/strm/job/${task.data.jobId}`)).data;
        if (state?.state === 'running') continue;
        if (state?.state !== 'done' || state.created !== 1 || state.errors?.length) throw new Error('STRM job failed');
        body = await readStrm(file.strmPath);
        break;
      }
      if (body === null) throw new Error('STRM missing after generation');
    }
    const play = new URL(body.trim());
    if (play.origin !== wdm || play.pathname !== `/api/stream/pan123/${fileId}`
        || !/^[a-f0-9]{64}$/.test(play.searchParams.get('sign') ?? '') || body !== `${play.href}\n`) {
      throw new Error('STRM does not reference the verified 123pan file');
    }
    return play.href;
  }
  return {
    async check() {
      const mounts = await api(ol, '/api/admin/storage/list');
      const rows = mounts.data?.content;
      const original = rows?.find((m) => m.mount_path === '/123pan' && m.driver === '123 Open' && !m.disabled);
      if (!original || !rows.some((m) => m.mount_path === '/cos' && !m.disabled)) throw new Error('Archive mounts unavailable');
      const { ClientID: clientID, ClientSecret: clientSecret } = JSON.parse(original.addition);
      if (!clientID || !clientSecret) throw new Error('123pan mount credentials are incomplete');
      pan = { clientID, clientSecret };
      await cloudCall('check');
      if (!(await stat('/cos/Emby'))?.is_dir) throw new Error('COS Emby root unavailable');
      logger.info('[follow-up-archive] cloud mounts checked');
    },
    fingerprint: (root, file, size) => {
      if (root !== downloadRoot) throw new Error('Unexpected Feral root');
      return cloudCall('fingerprint', { path: file, size });
    },
    adapters: {
      putPanFile: (_plan, file) => cloudCall('put', { panPath: file.panPath, size: file.size, md5: file.md5 }),
      readPanFile: (panPath) => cloudCall('read', { panPath }),
      signedPlaybackUrl,
      // WDM signs and writes in one operation; do not overwrite an existing STRM.
      async putStrm(strmPath, body) {
        if (await readStrm(strmPath) !== body) throw new Error('STRM write could not be confirmed');
      },
      readStrm,
    },
  };
}
