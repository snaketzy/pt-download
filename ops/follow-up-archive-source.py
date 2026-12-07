import concurrent.futures
import hashlib
import json
import os
import stat
import sys
import time
import urllib.parse
import urllib.request


def api(route, body=None, token=None):
    headers = {'Platform': 'open_platform'}
    if token:
        headers['Authorization'] = 'Bearer ' + token
    if body is not None:
        headers['Content-Type'] = 'application/json'
        body = json.dumps(body).encode()
    request = urllib.request.Request('https://open-api.123pan.com' + route, body, headers)
    with urllib.request.urlopen(request, timeout=40) as response:
        value = json.load(response)
    if value.get('code') != 0:
        raise RuntimeError('123pan {} code {}'.format(route.split('?')[0], value.get('code')))
    return value.get('data') or {}


def find(parent, name, token):
    matches = []
    for page in range(1, 101):
        query = urllib.parse.urlencode({'parentFileId': parent, 'limit': 100, 'page': page,
                                        'orderBy': 'filename', 'orderDirection': 'asc'})
        rows = api('/api/v1/file/list?' + query, token=token)['fileList']
        if not isinstance(rows, list):
            raise RuntimeError('Invalid 123pan listing')
        matches.extend(r for r in rows if r.get('filename') == name and not r.get('trashed'))
        if len(matches) > 1:
            raise RuntimeError('Ambiguous 123pan destination')
        if len(rows) < 100:
            return matches[0] if matches else None
    raise RuntimeError('123pan pagination limit exceeded')


def file_id(row):
    value = str(row.get('fileID', row.get('fileId')))
    if not value.isascii() or not value.isdecimal() or not 1 <= len(value) <= 19 or value[0] == '0':
        raise RuntimeError('Invalid 123pan ID')
    return value


def split_path(path):
    parts = path.split('/')
    if any(not p.strip() or p in ('.', '..') or any(c in '\\:*?"<>|' or ord(c) < 32 or ord(c) == 127
                                                   for c in p) for p in parts):
        raise RuntimeError('Unsupported archive path')
    return parts


def identity(s):
    return (s.st_dev, s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns)


def check_source(source, fd, size):
    current = os.fstat(fd)
    if (not stat.S_ISREG(current.st_mode) or current.st_size != size or os.path.realpath(source) != source
            or identity(os.lstat(source)) != identity(current) or os.path.lexists(source + '.part')):
        raise RuntimeError('Unexpected Feral source file')
    return identity(current)


def digest(source, fd, size):
    before = check_source(source, fd, size)
    result = hashlib.md5()
    with os.fdopen(os.dup(fd), 'rb') as f:
        for chunk in iter(lambda: f.read(4 * 1024 * 1024), b''):
            result.update(chunk)
    if check_source(source, fd, size) != before:
        raise RuntimeError('Source changed during hashing')
    return result.hexdigest(), before


def upload_slice(fd, size, chunk, index, session, token):
    offset = (index - 1) * chunk
    block = os.pread(fd, min(chunk, size - offset), offset)
    if len(block) != min(chunk, size - offset):
        raise RuntimeError('Short Feral read')
    for attempt in range(3):
        try:
            url = api('/upload/v1/file/get_upload_url',
                      {'preuploadID': session, 'sliceNo': index}, token)['presignedURL']
            if urllib.parse.urlsplit(url).scheme != 'https':
                raise RuntimeError('Invalid 123pan upload URL')
            with urllib.request.urlopen(urllib.request.Request(url, block, method='PUT'), timeout=150) as r:
                if not 200 <= r.status < 300:
                    raise RuntimeError('123pan slice rejected')
            return len(block)
        except (OSError, RuntimeError):
            if attempt == 2:
                raise
            time.sleep(2 * (attempt + 1))


def put_original(req, source, fd, size, token, parent, name):
    md5, before = digest(source, fd, size)
    if md5 != req['md5']:
        raise RuntimeError('Feral fingerprint changed')
    created = api('/upload/v1/file/create',
                  {'parentFileId': int(parent), 'filename': name, 'etag': md5, 'size': size}, token)
    if created.get('reuse'):
        return
    if size > 10 * 1024**3:
        raise RuntimeError('Non-reusable 123pan file exceeds 10 GiB')
    session = created['preuploadID']
    chunk = int(created['sliceSize'])
    if not 0 < chunk <= 128 * 1024 * 1024:
        raise RuntimeError('Invalid 123pan chunk size')
    count = (size + chunk - 1) // chunk
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        sent = sum(pool.map(lambda i: upload_slice(fd, size, chunk, i, session, token), range(1, count + 1)))
    if sent != size or check_source(source, fd, size) != before:
        raise RuntimeError('Feral source changed before finalization')
    done = api('/upload/v1/file/upload_complete', {'preuploadID': session}, token)
    for _ in range(100):
        if done.get('completed'):
            return
        time.sleep(2)
        done = api('/upload/v1/file/upload_async_result', {'preuploadID': session}, token)
    raise RuntimeError('123pan finalization timed out')


def main(req):
    op = req['operation']
    if op == 'fingerprint':
        source = os.path.join(req['root'], *split_path(req['path']))
        with os.fdopen(os.open(source, os.O_RDONLY | os.O_NOFOLLOW), 'rb') as f:
            return {'size': req['size'], 'md5': digest(source, f.fileno(), req['size'])[0]}
    if op not in ('read', 'put', 'check'):
        raise RuntimeError('Unknown archive operation')
    token = api('/api/v1/access_token', req['pan'])['accessToken']
    if op == 'check':
        find(0, '\u8ffd\u65b0', token)
        return {'ready': True}
    dirs = split_path(req['panPath'])
    if len(dirs) < 3 or dirs[0] != '\u8ffd\u65b0':
        raise RuntimeError('Invalid 123pan archive root')
    parent = 0
    for directory in dirs[:-1]:
        row = find(parent, directory, token)
        if row is None and op == 'put':
            api('/upload/v1/file/mkdir', {'parentID': int(parent), 'name': directory}, token)
            row = find(parent, directory, token)
        if not row or int(row.get('type', -1)) != 1:
            raise RuntimeError('123pan directory unavailable')
        parent = file_id(row)
    name = dirs[-1]
    row = find(parent, name, token)
    if row is None and op == 'put':
        source = os.path.join(req['root'], *dirs[1:])
        with os.fdopen(os.open(source, os.O_RDONLY | os.O_NOFOLLOW), 'rb') as f:
            put_original(req, source, f.fileno(), req['size'], token, parent, name)
        row = find(parent, name, token)
    if not row or int(row.get('type', -1)) != 0:
        raise RuntimeError('123pan original unavailable')
    proof = {'path': req['panPath'], 'fileId': file_id(row), 'size': int(row['size']),
             'md5': str(row.get('etag', row.get('Etag', ''))).lower()}
    if op == 'put' and (proof['md5'] != req['md5'] or proof['size'] != req['size']):
        raise RuntimeError('123pan destination conflicts with the source')
    return proof


try:
    print(json.dumps(main(json.load(sys.stdin))))
except Exception as error:
    print(json.dumps({'error': str(error) if type(error) is RuntimeError else type(error).__name__}))
    sys.exit(1)
