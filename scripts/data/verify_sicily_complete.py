"""Read and reconcile the completed Sicily source without changing R2."""

from collections import defaultdict
import os
import sys

from botocore.exceptions import BotoCoreError, ClientError
from botocore.session import Session

from import_regional import MAX_PACKED_BYTES, MEMBER_STRIDE, degree_bins, read_json
from packed_raster import FIXED_HEADER, r2_client
from prepare_sicily_poland import inspect_source, report_error
from regional_index import load_descriptors, valid_raster
from regional_sources import load_regional_sources, raster_release
from r2_release import ReleaseError
from stage_regional_shard import shard_receipts
from transfer_glo30_archive import BUCKET, TransferError


def verify_complete(client, entry):
    source = entry['source']
    plan, missing = inspect_source(client, entry)
    if missing:
        raise ReleaseError(f'Sicily canonical shards still missing: {missing}.')
    registered_bins, summary = load_descriptors(client, {source: entry})
    layer, = summary['layers']
    levels = layer.get('resolutions', [layer['resolution']])
    if layer['resolution'] != 2 or levels != [2]:
        raise ReleaseError('The Sicily descriptor must expose only the native 2 m grid.')
    sizes, expected_bins = {}, defaultdict(list)
    for shard, receipt in enumerate(shard_receipts(client, entry, plan)):
        for record, size in receipt['rasters']:
            if not valid_raster(record, layer, levels):
                raise ReleaseError(f'Invalid raster in Sicily canonical receipt {shard}.')
            member = record[1]
            ordinal = member // MEMBER_STRIDE
            if (ordinal not in range(shard, plan.tiff_count, plan.shards) or member in sizes
                    or type(size) is not int or not FIXED_HEADER.size < size <= MAX_PACKED_BYTES):
                raise ReleaseError(f'Invalid or repeated member {member} in Sicily canonical receipt {shard}.')
            sizes[member] = size
            for degree in degree_bins(record[2:6]):
                expected_bins[degree].append(record)
    if summary['tileCount'] != len(sizes) or summary['packedBytes'] != sum(sizes.values()) or set(registered_bins) != set(expected_bins):
        raise ReleaseError('The Sicily descriptor differs from the canonical receipt inventory.')
    for degree, records in expected_bins.items():
        (_, _, key), = registered_bins[degree]
        if read_json(client, key) != {'rasters': sorted(records, key=lambda record: record[1])}:
            raise ReleaseError(f'The Sicily degree index differs from canonical receipts: {key}.')
    prefix = f'{raster_release(entry)}/rasters/{source}/'
    expected_objects = {f'{prefix}{member}.g30': size for member, size in sizes.items()}
    for page in client.get_paginator('list_objects_v2').paginate(Bucket=BUCKET, Prefix=prefix):
        for item in page.get('Contents', []):
            if expected_objects.pop(item['Key'], None) != item['Size']:
                raise ReleaseError(f'Unexpected R2 object in the Sicily pack: {item["Key"]}.')
    if expected_objects:
        raise ReleaseError(f'R2 is missing {len(expected_objects)} indexed Sicily rasters.')
    print(f'Verified all {plan.shards} Sicily canonical shards, {len(sizes):,} packed rasters and {len(expected_bins)} degree indexes.', flush=True)


def main():
    if os.environ.get('WORKERS_CI') != '1' or os.environ.get('WORKERS_CI_BRANCH') != 'codex/verify-r2-itsicily':
        sys.exit('Use the dedicated Workers Builds preview for the Sicily R2 check.')
    try:
        verify_complete(r2_client(Session()), load_regional_sources()['itsicily'])
    except (ClientError, ReleaseError, TransferError, ValueError, BotoCoreError, OSError) as error:
        report_error('itsicily', error)
        raise SystemExit(1) from None


if __name__ == '__main__':
    main()
