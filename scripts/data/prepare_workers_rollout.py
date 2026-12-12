"""Publish the pinned regional release and exercise the Worker against private R2."""

import argparse
import json
import os
from pathlib import Path
import subprocess
import sys

from botocore.exceptions import BotoCoreError, ClientError
from botocore.session import Session

from import_regional import import_shard, index_source
from packed_raster import r2_client, read_remote
from prepare_ostn15 import UK_SOURCES, verify_grid
from r2_release import ReleaseError, r2_credentials
from regional_index import publish_region, read_json, valid_release, verify_region
from regional_sources import load_regional_sources, selected_sources, shard_count
from transfer_glo30_archive import TransferError, regional_archive, verify_index, verify_metadata


ROOT = Path(__file__).resolve().parents[2]


def import_staged_source(client, entry):
    archive = regional_archive(entry)
    original = read_remote(client.head_object, archive.key)
    index = read_remote(client.head_object, archive.index_key)
    if original is None or not original.get("ETag") or index is None:
        raise ReleaseError(f"Missing verified archive or TIFF index in R2 for {archive.name}.")
    verify_metadata(archive, original, original["ETag"])
    verify_index(client, archive, index, original["ETag"])
    shards = shard_count(entry)
    for shard in range(shards):
        import_shard(client, entry, shard, shards)


def prepare(previous_release):
    plan = json.loads(Path(__file__).with_name("workers-regional-release.json").read_bytes())
    release = plan["release"]
    valid_release(previous_release)
    valid_release(release)
    releases = json.loads((ROOT / "wrangler.jsonc").read_bytes())["vars"]
    if (releases.get("MAPTERHORN_DATASET_RELEASE") != release
            or releases.get("GLOBAL_DATASET_RELEASE") != "glo30-mapterhorn-v1"):
        raise ReleaseError("The deploy must bind the planned regional release and the GLO-30 fallback.")
    entries = load_regional_sources()
    sources = selected_sources(plan["sources"], entries)
    indexes = selected_sources(plan["indexes"], entries) if plan.get("indexes") else ()
    imports = selected_sources(plan["imports"], entries) if plan.get("imports") else ()
    native_selection = plan.get("nativeSources", "")
    if not isinstance(native_selection, str) or native_selection.strip() == "pilot":
        raise ReleaseError("The native source selection must be a comma-separated list of source IDs.")
    native_sources = set(selected_sources(native_selection, entries)) if native_selection else set()
    if not native_sources.issubset(sources):
        raise ReleaseError("Native raster sources must be part of the planned release.")
    if not set(indexes).issubset(sources):
        raise ReleaseError("The indexed sources must be part of the planned release.")
    if not set(imports).issubset(indexes):
        raise ReleaseError("The imported sources must be included in the release indexing step.")
    client = r2_client(Session())
    active = verify_region(client, previous_release, entries)
    if not set(active["sourceIds"]).issubset(sources):
        raise ReleaseError("The rollout would drop an active regional source.")
    global_manifest = read_json(client, "glo30-mapterhorn-v1/manifest.json")
    if global_manifest.get("release") != "glo30-mapterhorn-v1" or global_manifest.get("scope") != "global":
        raise ReleaseError("GLO-30 fallback manifest verification failed.")
    if UK_SOURCES.intersection(sources):
        verify_grid(client)

    if read_remote(client.head_object, f"{release}/manifest.json") is None:
        if plan.get("requireStaged"):
            raise ReleaseError(f"Missing staged regional release {release}. Resume the regional index preview.")
        for source in imports:
            if source not in native_sources:
                import_staged_source(client, entries[source])
        for source in indexes:
            if source not in native_sources:
                index_source(client, entries[source])
        publish_region(client, release, {source: entries[source] for source in sources}, native_sources=native_sources)
    published = verify_region(client, release, entries, native_sources=native_sources)
    if set(published["sourceIds"]) != set(sources):
        raise ReleaseError("The immutable R2 release has a different source inventory.")

    endpoint, access_key, secret_key = r2_credentials()
    environment = {
        "PATH": f"{Path(sys.executable).parent}{os.pathsep}{os.environ['PATH']}",
        "DATASET_SCOPE": "national",
        "ELEVATION_ORIGIN": "https://elevation.shiftbloom.studio",
        "ELEVATION_R2_ENDPOINT": endpoint,
        "ELEVATION_R2_ACCESS_KEY_ID": access_key,
        "ELEVATION_R2_SECRET_ACCESS_KEY": secret_key,
        **releases,
    }
    subprocess.run(["node", "scripts/verify-deploy.mjs", "raster"], cwd=ROOT, env=environment, check=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--previous-release", required=True)
    args = parser.parse_args()
    try:
        prepare(args.previous_release)
    except (ReleaseError, TransferError) as error:
        parser.exit(1, f"{error}\n")
    except ClientError as error:
        status = error.response["ResponseMetadata"]["HTTPStatusCode"]
        parser.exit(1, f"R2 {error.operation_name} returned HTTP {status}.\n")
    except (BotoCoreError, OSError, subprocess.SubprocessError, ValueError) as error:
        parser.exit(1, f"Regional release preparation failed with {type(error).__name__}.\n")


if __name__ == "__main__":
    main()
