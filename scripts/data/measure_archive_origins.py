"""Compare only two independently pinned origins from this transfer runner."""
from concurrent.futures import ThreadPoolExecutor
import hashlib
import http.client
import sys
import time
import urllib.request

from regional_sources import load_regional_sources
from transfer_glo30_archive import MIB, SOURCE_HEADERS, TransferError, read_timed_range, regional_archive


def measure(archive, origin, start):
    url, etag = origin
    length = 4 * MIB
    end = start + length - 1
    request = urllib.request.Request(url, headers={**SOURCE_HEADERS, 'If-Match': etag, 'Range': f'bytes={start}-{end}'})
    began = time.monotonic()
    try:
        with urllib.request.urlopen(request, timeout=6) as response:
            if (response.status != 206 or response.geturl() != url or response.headers.get('ETag') != etag
                    or response.headers.get('Content-Range') != f'bytes {start}-{end}/{archive.size}'
                    or response.headers.get('Content-Encoding', 'identity').lower() != 'identity'):
                raise TransferError('The origin benchmark received a different snapshot or range.')
            body = bytearray()
            read_timed_range(response, body, length, 8)
    except (OSError, http.client.HTTPException, TransferError) as error:
        print(f'{archive.name} origin sample {start}: {type(error).__name__}', file=sys.stderr, flush=True)
        return None
    return time.monotonic() - began, hashlib.sha256(body).digest()


def choose(archive, start):
    primary, mirror = archive.urls
    # No change of origin for incompatible snapshots, timeouts, differing bytes or ties.
    if archive.etag != archive.mirror_etag:
        return 'primary'
    wins = []
    with ThreadPoolExecutor(2) as pool:
        for offset in (start, min(start + 48 * MIB, archive.size - 4 * MIB)):
            first = pool.submit(measure, archive, primary, offset)
            second = pool.submit(measure, archive, mirror, offset)
            a, b = first.result(), second.result()
            if a is None or b is None or a[1] != b[1]:
                return 'primary'
            print(f'{archive.name} {offset} same 4 MiB: primary={a[0]:.3f}s mirror={b[0]:.3f}s SHA256={a[1].hex()}',
                  file=sys.stderr, flush=True)
            wins.append(b[0] * 1.5 < a[0])
    return 'mirror' if all(wins) else 'primary'


if __name__ == '__main__':
    name, byte_offset = sys.argv[1:]
    archive = regional_archive(load_regional_sources()[name])
    start = int(byte_offset)
    if len(archive.urls) != 2 or not 0 <= start <= archive.size - 4 * MIB:
        raise ValueError('Two pinned origins and a valid archive range are required.')
    print(choose(archive, start))
