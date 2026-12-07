"""Pack one already-archived Tasmania shard from its Workers Builds preview branch."""

import os
import re
import sys

from botocore.exceptions import BotoCoreError, ClientError
from botocore.session import Session

from import_regional import import_shard, index_source, read_json, receipt_key
from packed_raster import r2_client, read_remote
from r2_release import ReleaseError
from regional_sources import load_regional_sources, selected_sources, shard_count
from transfer_glo30_archive import TransferError, regional_archive, verify_index, verify_metadata


def stage(client, entry, shard):
    archive = regional_archive(entry)
    shards = shard_count(entry)
    if archive.name != 'autas' or shards != 4 or not 0 <= shard < shards:
        raise ReleaseError('The preview branch does not match the pinned Tasmania import plan.')

    original = read_remote(client.head_object, archive.key)
    index = read_remote(client.head_object, archive.index_key)
    if original is None or not original.get('ETag') or index is None:
        raise ReleaseError('The verified Tasmania archive or TIFF index is missing from R2.')
    verify_metadata(archive, original, original['ETag'])
    verify_index(client, archive, index, original['ETag'])

    import_shard(client, entry, shard, shards)
    finished = []
    for number in range(shards):
        key = receipt_key(entry, number, shards)
        receipt = read_json(client, key)
        if receipt is None:
            continue
        if receipt.get('source') != archive.name or receipt.get('tiffCount') != len(range(number, archive.tiff_count, shards)):
            raise ReleaseError(f'Invalid Tasmania shard receipt at {key}.')
        finished.append(number)
    if shard not in finished:
        raise ReleaseError(f'Tasmania shard {shard} did not write its verified receipt.')
    print(f'Verified Tasmania canonical shards in R2: {finished}.', flush=True)
    if len(finished) == shards:
        index_source(client, entry)


def main():
    branch = re.fullmatch(r'codex/import-r2-autas-([0-3])', os.environ.get('WORKERS_CI_BRANCH', ''))
    if os.environ.get('WORKERS_CI') != '1' or branch is None:
        sys.exit('This import requires a matching Tasmania Workers Builds preview branch.')
    try:
        entries = load_regional_sources()
        (source,) = selected_sources('autas', entries)
        stage(r2_client(Session()), entries[source], int(branch[1]))
    except (ReleaseError, TransferError) as error:
        sys.exit(str(error))
    except ClientError as error:
        status = error.response['ResponseMetadata']['HTTPStatusCode']
        sys.exit(f'R2 {error.operation_name} returned HTTP {status}.')
    except (BotoCoreError, OSError, ValueError) as error:
        sys.exit(f'Tasmania import failed with {type(error).__name__}.')


if __name__ == '__main__':
    main()
