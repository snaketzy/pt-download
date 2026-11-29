import { createHash } from 'node:crypto';

// 极简 bencode 解码：只为从 .torrent 计算 v1 infohash 并取 name。
// infohash = sha1(原始字节中 info 字典的完整切片)，因此解析时必须保留每个值的起止偏移。
function parseValue(buf, pos) {
  const start = pos;
  const c = buf[pos];

  if (c === 0x69) {
    // 'i' <int> 'e'
    const e = buf.indexOf(0x65, pos + 1);
    if (e < 0) throw new Error('bencode: 整数未闭合');
    return { value: Number(buf.toString('ascii', pos + 1, e)), start, end: e + 1 };
  }

  if (c === 0x6c) {
    // 'l' <values> 'e'
    let p = pos + 1;
    const arr = [];
    while (buf[p] !== 0x65) {
      const r = parseValue(buf, p);
      arr.push(r.value);
      p = r.end;
    }
    return { value: arr, start, end: p + 1 };
  }

  if (c === 0x64) {
    // 'd' <key><value>... 'e'
    let p = pos + 1;
    const obj = {};
    const entries = [];
    while (buf[p] !== 0x65) {
      const k = parseValue(buf, p);
      p = k.end;
      const v = parseValue(buf, p);
      p = v.end;
      const key = k.value.toString('utf8');
      obj[key] = v.value;
      entries.push({ key, valueStart: v.start, valueEnd: v.end });
    }
    return { value: { obj, entries }, start, end: p + 1 };
  }

  // <len>:<bytes>
  const colon = buf.indexOf(0x3a, pos);
  if (colon < 0) throw new Error('bencode: 字符串长度缺失');
  const len = Number(buf.toString('ascii', pos, colon));
  if (!Number.isFinite(len) || len < 0) throw new Error('bencode: 非法字符串长度');
  const s = colon + 1;
  const e = s + len;
  return { value: buf.subarray(s, e), start, end: e };
}

// 返回 { infoHash, name }。非 torrent 或缺少 info 时抛错。
export function parseTorrent(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const root = parseValue(buf, 0);
  const top = root.value;
  if (!top || !Array.isArray(top.entries)) throw new Error('不是有效的 torrent（顶层不是字典）');

  const infoEntry = top.entries.find((e) => e.key === 'info');
  if (!infoEntry) throw new Error('不是有效的 torrent（缺少 info 字典）');

  const infoHash = createHash('sha1').update(buf.subarray(infoEntry.valueStart, infoEntry.valueEnd)).digest('hex');
  const info = top.obj.info;
  const name = info && info.obj && Buffer.isBuffer(info.obj.name) ? info.obj.name.toString('utf8') : null;

  return { infoHash, name };
}

export function infohash(input) {
  return parseTorrent(input).infoHash;
}