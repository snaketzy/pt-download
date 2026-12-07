import { getFollowUpArchiveDirectoryPolicy } from '../repositories/followUps.js';

const HASH = /^[a-f0-9]{40}$/;
const MD5 = /^[a-f0-9]{32}$/;
const PAN_ID = /^[1-9]\d{0,18}$/;
const VIDEO = /\.(?:mkv|mp4|avi|mov|wmv|flv|m4v|mpg|mpeg|ts|m2ts|webm|rmvb|iso)$/i;
const PAN_ROOT = '\u8ffd\u65b0';
const COS_ROOT = `Emby/${PAN_ROOT}`;

function segment(value) {
  if (typeof value !== 'string' || !value.trim() || value === '.' || value === '..'
      || /[/\\\x00-\x1f\x7f]/.test(value)) {
    throw new Error('Invalid archive path segment');
  }
  return value;
}

// Manifest paths are relative to the Transmission download directory.
export function makeFollowUpArchivePlan({ torrentId, infoHash, files }) {
  if (typeof torrentId !== 'string' || !/^[1-9]\d*$/.test(torrentId)
      || typeof infoHash !== 'string' || !HASH.test(infoHash)
      || !Array.isArray(files) || !files.length) {
    throw new Error('Invalid completed torrent manifest');
  }
  let directoryName;
  const sourcePaths = new Set();
  const strmPaths = new Set();
  const entries = files.map(({ path, size, md5 }) => {
    if (!Number.isSafeInteger(size) || size < 0 || typeof md5 !== 'string' || !MD5.test(md5)) {
      throw new Error('Invalid completed file fingerprint');
    }
    if (typeof path !== 'string') throw new Error('Invalid archive path');
    const parts = path.split('/').map(segment);
    if (parts.length < 2) throw new Error('Archive file has no torrent top-level directory');
    const topLevel = parts[0];
    directoryName ??= topLevel;
    if (topLevel !== directoryName) throw new Error('Archive files have different torrent top-level directories');
    const sourcePath = parts.join('/');
    const strmPath = VIDEO.test(sourcePath)
      ? `${COS_ROOT}/${sourcePath.replace(VIDEO, '.strm')}`
      : null;
    if (sourcePaths.has(sourcePath) || (strmPath && strmPaths.has(strmPath))) {
      throw new Error('Conflicting archive paths');
    }
    sourcePaths.add(sourcePath);
    if (strmPath) strmPaths.add(strmPath);
    return Object.freeze({ path: sourcePath, size, md5, panPath: `${PAN_ROOT}/${sourcePath}`, strmPath });
  });
  if (!strmPaths.size) throw new Error('Completed torrent has no video files');
  return Object.freeze({ torrentId, infoHash, directoryName, files: Object.freeze(entries) });
}

function checkedPanFile(receipt, file) {
  const id = receipt?.fileId;
  if (receipt?.path !== file.panPath || receipt.size !== file.size
      || receipt.md5 !== file.md5 || (typeof id !== 'string' && !Number.isSafeInteger(id))
      || !PAN_ID.test(String(id))) {
    throw new Error(`123pan verification failed: ${file.panPath}`);
  }
  return String(id);
}

function strmBody(url, fileId) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.hash
      || parsed.pathname !== `/api/stream/pan123/${fileId}`
      || !/^[a-f0-9]{64}$/i.test(parsed.searchParams.get('sign') ?? '')
      || [...parsed.searchParams].length !== 1) {
    throw new Error('Invalid signed 123pan playback URL');
  }
  return `${parsed.href}\n`;
}

// Adapters must reuse matching destinations, reject conflicting contents, and independently
// read back cloud state. Cleanup must recheck the exact Feral manifest and active rule under
// the per-torrent lock, and remove only the manifest entries (never recursively remove a root).
export async function archiveFollowUp(manifest, adapters) {
  const plan = makeFollowUpArchivePlan(manifest);
  const {
    isActive, putPanFile, readPanFile, signedPlaybackUrl, putStrm, readStrm,
    checkpointVerified, removeVerifiedSource, getDirectoryPolicy = getFollowUpArchiveDirectoryPolicy,
  } = adapters;
  if (await isActive(plan) !== true) return { cleaned: false };
  if (await getDirectoryPolicy() !== 'torrent_top_level') {
    throw new Error('Torrent top-level directory policy is not configured');
  }

  for (const file of plan.files) {
    await putPanFile(plan, file);
  }

  const verified = [];
  for (const file of plan.files) {
    const fileId = checkedPanFile(await readPanFile(file.panPath), file);
    const body = file.strmPath ? strmBody(await signedPlaybackUrl(fileId, file), fileId) : null;
    verified.push(Object.freeze({ ...file, fileId, body }));
  }

  for (const { strmPath, body } of verified) {
    if (strmPath) await putStrm(strmPath, body);
  }

  for (const file of verified) {
    if (checkedPanFile(await readPanFile(file.panPath), file) !== file.fileId) {
      throw new Error(`123pan file ID changed: ${file.panPath}`);
    }
    if (file.strmPath && await readStrm(file.strmPath) !== file.body) {
      throw new Error(`COS STRM readback failed: ${file.strmPath}`);
    }
  }

  await checkpointVerified(plan, Object.freeze(verified));
  if (await isActive(plan) !== true) return { cleaned: false };
  return { cleaned: await removeVerifiedSource(plan) === true };
}
