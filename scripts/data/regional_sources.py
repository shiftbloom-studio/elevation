"""Read pinned Mapterhorn regional inputs and plan bounded Actions batches."""

import argparse
import json
import math
from pathlib import Path
import re
import sys


SOURCE_PATH = Path(__file__).with_name("regional-sources.json")
PILOT = (
    "aalv", "aatw", "at10", "atburgenland", "au5a", "au5b", "au5d", "au5e", "au5f", "dkfaroe", "es5d", "frrgealti1stpm",
    "frrgealti1mayotte", "ittrentino", "nlcaribischa", "nlcaribischb", "nlcaribischc",
    "ptmadeira",
)


def load_regional_sources():
    entries = {}
    for entry in json.loads(SOURCE_PATH.read_bytes()):
        source = entry["source"]
        if (
            not re.fullmatch(r"[a-z0-9]{2,30}", source) or source in entries
            or type(entry["size"]) is not int or entry["size"] <= 0
            or type(entry["tiffCount"]) is not int or entry["tiffCount"] <= 0
            or not re.fullmatch(r"[a-f0-9]{32}", entry["md5"])
            or ("sha256" in entry and not re.fullmatch(r"[a-f0-9]{64}", entry["sha256"]))
            or not all(
                re.fullmatch(r'"[a-f0-9]{32}(?:-\d+)?"', entry[field])
                for field in ("etag", "mirrorEtag") if field in entry
            )
            or not math.isfinite(entry["resolution"]) or not 0 < entry["resolution"] < 30
        ):
            raise ValueError(f"Invalid pinned regional source {source}.")
        entries[source] = entry
    return entries


def selected_sources(selection, entries):
    sources = tuple(dict.fromkeys(source.strip() for source in selection.split(",")))
    if sources == ("pilot",):
        sources = PILOT
    for source in sources:
        if source not in entries:
            raise ValueError(f"Unknown regional source {source!r}.")
        if entries[source].get("hold"):
            raise ValueError(f"{source}: {entries[source]['hold']}")
    return sources


def shard_count(entry):
    return min(48, max(1, math.ceil(entry["size"] / 8_000_000_000)))


def source_attribution(entry):
    return entry.get("attribution") or f"{entry['producer']}, {entry['license']}, via Mapterhorn. {entry['licenseUrl']}"


def raster_release(entry):
    return f"mh-{entry['source']}-{entry['md5'][:12]}"


def native_raster_release(entry):
    return f"{raster_release(entry)}-native"


def matrix(batch, publication, operation):
    entries = load_regional_sources()
    if operation == "publish-regional":
        included = selected_sources(publication or batch, entries)
        return {"archives": [], "imports": [], "sources": ",".join(included)}
    archives = selected_sources(batch, entries)
    if operation == "archive-regional":
        return {"archives": archives, "imports": [], "sources": ",".join(archives)}
    included = selected_sources(publication, entries) if publication else archives
    if not set(archives).issubset(included):
        raise ValueError("The published sources must include every source in the import batch.")
    imports = [
        {"source": source, "shard": shard, "shards": shard_count(entries[source])}
        for source in archives for shard in range(shard_count(entries[source]))
    ]
    if len(imports) > 256:
        raise ValueError(f"The batch requires {len(imports)} jobs. GitHub Actions supports 256 per matrix.")
    return {"archives": archives, "imports": imports, "sources": ",".join(included)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    plan = commands.add_parser("matrix")
    plan.add_argument("--batch", required=True)
    plan.add_argument("--sources", default="")
    plan.add_argument("--operation", choices=("archive-regional", "import-regional", "prepare-regional", "publish-regional"), required=True)
    args = parser.parse_args()
    try:
        print(json.dumps(matrix(args.batch, args.sources, args.operation), separators=(",", ":")))
    except (OSError, ValueError) as error:
        print(error, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
