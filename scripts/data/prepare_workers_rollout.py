"""Publish the pinned regional release and exercise the Worker against private R2."""

import argparse
import json
import os
from pathlib import Path
import subprocess
import sys

from botocore.exceptions import BotoCoreError, ClientError
from botocore.session import Session

from import_regional import index_source
from packed_raster import r2_client, read_remote
from prepare_ostn15 import UK_SOURCES, verify_grid
from r2_release import ReleaseError, r2_credentials
from regional_index import publish_region, read_json, valid_release, verify_region
from regional_sources import load_regional_sources, selected_sources


ROOT = Path(__file__).resolve().parents[2]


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
    if not set(indexes).issubset(sources):
        raise ReleaseError("The indexed sources must be part of the planned release.")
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
        for source in indexes:
            index_source(client, entries[source])
        publish_region(client, release, {source: entries[source] for source in sources})
    published = verify_region(client, release, entries)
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
    except ReleaseError as error:
        parser.exit(1, f"{error}\n")
    except ClientError as error:
        status = error.response["ResponseMetadata"]["HTTPStatusCode"]
        parser.exit(1, f"R2 {error.operation_name} returned HTTP {status}.\n")
    except (BotoCoreError, OSError, subprocess.SubprocessError, ValueError) as error:
        parser.exit(1, f"Regional release preparation failed with {type(error).__name__}.\n")


if __name__ == "__main__":
    main()
