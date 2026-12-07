"""Pack one archived Romanian terrain shard on its Workers Builds preview branch."""

import os
import re
import sys

from botocore.exceptions import BotoCoreError, ClientError
from botocore.session import Session

from import_regional import index_source, read_json, receipt_key
from packed_raster import r2_client
from prepare_workers_rollout import import_staged_source
from r2_release import ReleaseError
from regional_sources import load_regional_sources, selected_sources, shard_count
from transfer_glo30_archive import TransferError


SOURCE = 'ro'
SHARDS = 5
PREVIEW_BRANCH = re.compile(r'codex/import-r2-ro-([0-4])')


def stage(client, entry, shard):
    if entry['source'] != SOURCE or shard_count(entry) != SHARDS or not 0 <= shard < SHARDS:
        raise ReleaseError('The preview branch does not match the pinned Romanian import plan.')

    # Keep only two original TIFFs and packed windows on disk at a time.
    import_staged_source(client, entry, shard=shard, workers=2)
    completed = []
    for number in range(SHARDS):
        key = receipt_key(entry, number, SHARDS)
        receipt = read_json(client, key)
        if receipt is None:
            continue
        if receipt.get('source') != SOURCE or receipt.get('tiffCount') != len(range(number, entry['tiffCount'], SHARDS)):
            raise ReleaseError(f'Invalid Romanian terrain shard receipt at {key}.')
        completed.append(number)
    if shard not in completed:
        raise ReleaseError(f'Romanian terrain shard {shard} did not write its verified receipt.')
    print(f'Verified Romanian terrain shard receipts in R2: {completed}.', flush=True)
    if len(completed) == SHARDS:
        index_source(client, entry)
    elif shard == SHARDS - 1:
        raise ReleaseError('The final Romanian terrain staging build requires every canonical shard receipt.')


def main():
    branch = PREVIEW_BRANCH.fullmatch(os.environ.get('WORKERS_CI_BRANCH', ''))
    if os.environ.get('WORKERS_CI') != '1' or branch is None:
        sys.exit('This import requires a matching Romanian terrain Workers Builds preview branch.')
    try:
        entries = load_regional_sources()
        (source,) = selected_sources(SOURCE, entries)
        stage(r2_client(Session()), entries[source], int(branch[1]))
    except (ReleaseError, TransferError) as error:
        sys.exit(str(error))
    except ClientError as error:
        status = error.response['ResponseMetadata']['HTTPStatusCode']
        sys.exit(f'R2 {error.operation_name} returned HTTP {status}.')
    except (BotoCoreError, OSError, ValueError) as error:
        sys.exit(f'Romanian terrain import failed with {type(error).__name__}.')


if __name__ == '__main__':
    main()
