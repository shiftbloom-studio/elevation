"""Verify live G30D values and NoData against digests measured from original GeoTIFFs."""
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory
import json
import math
import struct
import zlib

import numpy as np

from packed_raster import FIXED_HEADER, MAX_BLOCK_BYTES, TILE_BYTES, TILE_SIZE, download_raster
from transfer_glo30_archive import BUCKET


def verify_pixels(path, reference):
    with path.open('rb') as stream:
        magic, width, height, west, north, step, y_step, data_start, epsg = FIXED_HEADER.unpack(stream.read(FIXED_HEADER.size))
        grid = (width, height, west, north, step, y_step, epsg)
        if magic != b'G30D' or grid != tuple(reference[k] for k in ('width', 'height', 'west', 'north', 'step', 'yStep', 'epsg')):
            raise ValueError(f'Native geometry differs for {path.name}.')
        columns = math.ceil(width / TILE_SIZE)
        blocks = columns * math.ceil(height / TILE_SIZE)
        offsets = struct.unpack(f'<{blocks + 1}I', stream.read(4 * (blocks + 1)))
        if data_start != stream.tell() or offsets[0] != data_start or offsets[-1] != path.stat().st_size:
            raise ValueError(f'Invalid raster offsets in {path.name}.')
        masked = 0
        digest = sha256()
        for band, y in enumerate(range(0, height, TILE_SIZE)):
            rows = min(TILE_SIZE, height - y)
            stripe = np.full((rows, width), 0x7fc00000, dtype='<u4')
            for col in range(columns):
                index = band * columns + col
                size = offsets[index + 1] - offsets[index]
                if not 0 <= size <= MAX_BLOCK_BYTES:
                    raise ValueError(f'Invalid block length in {path.name}.')
                if not size:
                    continue
                decoder = zlib.decompressobj(wbits=31)
                data = decoder.decompress(stream.read(size), TILE_BYTES + 1)
                if len(data) != TILE_BYTES or not decoder.eof or decoder.unused_data or decoder.unconsumed_tail:
                    raise ValueError(f'Invalid G30D block in {path.name}.')
                words = np.frombuffer(data, np.uint8).reshape(4, -1).T.copy().view('<u4').reshape(TILE_SIZE, TILE_SIZE)
                x = col * TILE_SIZE
                cols = min(TILE_SIZE, width - x)
                stripe[:, x:x + cols] = words[:rows, :cols]
            values = stripe.view('<f4')
            if np.isinf(values).any():
                raise ValueError(f'Invalid infinite sample in {path.name}.')
            missing = np.isnan(values)
            masked += int(missing.sum())
            stripe[missing] = 0x7fc00000
            digest.update(stripe.tobytes())
    if (digest.hexdigest(), masked, width * height - masked) != (reference['sha256'], reference['masked'], reference['valid']):
        raise ValueError(f'R2 raster differs from original native cells or NoData for {path.name}.')
    print(f'{reference["member"]}: all {width * height:,} original cells matched {digest.hexdigest()}.', flush=True)


def verify_live_pixels(client, root, members):
    references = json.loads(Path(__file__).with_name('us1db-original-pixel-digests.json').read_bytes())
    if sorted(members) != sorted(map(int, references)):
        raise ValueError('US1DB packed member inventory differs from the original surveys.')
    with TemporaryDirectory() as directory:
        for member in sorted(members):
            filename = f'{member}.g30'
            key = root + filename
            head = client.head_object(Bucket=BUCKET, Key=key)
            local = Path(directory) / filename
            download_raster(lambda: client.get_object(Bucket=BUCKET, Key=key, IfMatch=head['ETag']), local, key, head['ContentLength'])
            verify_pixels(local, references[str(member)])
            local.unlink()
