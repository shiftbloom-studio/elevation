"""Publish verified, native-grid regional Mapterhorn elevation rasters in R2."""

import argparse
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
import hashlib
import json
import math
from pathlib import Path
import re
from tempfile import TemporaryDirectory

from botocore.exceptions import BotoCoreError, ClientError
from botocore.session import Session
import rasterio
from rasterio.windows import Window

from ahn5_reference import ahn5_reference
from packed_raster import FIXED_HEADER, TILE_SIZE, download_archive_member, pack_blocks, put_immutable, r2_client, read_remote
from projected_import import archive_rows, sheet_metadata
from r2_release import ReleaseError
from regional_grid import raster_layout, usgs_survey_year, window_envelope
from regional_index import publish_region, verify_region
from regional_sources import load_regional_sources, raster_release, selected_sources, shard_count, source_attribution
from rwanda_reference import rwanda_reference, rwanda_window_mask, validate_rwanda_alignment
from transfer_glo30_archive import BUCKET, TransferError, regional_archive


WINDOW_SIZE = 16_384
MEMBER_STRIDE = 65_536
MAX_PACKED_BYTES = 1_100_000_000
MAX_RECEIPT_BYTES = 64 * 1024 * 1024
REGIONAL_RELEASE = r"mapterhorn-regional-[a-z0-9][a-z0-9-]{0,42}"


def compact_json(value):
    return json.dumps(value, separators=(",", ":"), ensure_ascii=True).encode("ascii")


def publish_json(client, key, value):
    data = compact_json(value)
    if len(data) > MAX_RECEIPT_BYTES:
        raise ReleaseError(f"Regional index or receipt is too large at {key}.")
    put_immutable(client, key, data, len(data), hashlib.md5(data).digest(), "application/json")


def read_json(client, key):
    response = read_remote(client.get_object, key)
    if response is None:
        return None
    with closing(response["Body"]) as body:
        size = response["ContentLength"]
        if not 1 <= size <= MAX_RECEIPT_BYTES:
            raise ReleaseError(f"Invalid source receipt size at {key}.")
        data = body.read(size + 1)
    if len(data) != size or response.get("ETag", "").strip('"') != hashlib.md5(data).hexdigest():
        raise ReleaseError(f"Regional receipt checksum failed at {key}.")
    return json.loads(data)


def add_projections(target, added):
    for key, definition in added.items():
        if target.setdefault(key, definition) != definition:
            raise ReleaseError(f"Conflicting regional projection definition {key}.")


def windows(width, height):
    for y in range(0, height, WINDOW_SIZE):
        for x in range(0, width, WINDOW_SIZE):
            yield Window(x, y, min(WINDOW_SIZE, width - x), min(WINDOW_SIZE, height - y))


def upload_window(client, raster, window, layout, archive, row, member, release, output, sample_mask, *, verify_existing=False):
    code, _, to_wgs84, datum, resolution, scale, offset, alpha_band = layout
    key = f"{release}/rasters/{archive.name}/{member}.g30"
    width, height = int(window.width), int(window.height)
    transform = raster.window_transform(window)
    header_bytes = FIXED_HEADER.size + 4 * (math.ceil(width / TILE_SIZE) * math.ceil(height / TILE_SIZE) + 1)
    metadata = {**sheet_metadata(archive, row), "source-window": f"{int(window.col_off)},{int(window.row_off)},{width},{height}"}
    existing = read_remote(client.head_object, key)
    if existing is not None:
        size = existing["ContentLength"]
        if existing.get("Metadata") != metadata or not header_bytes < size <= MAX_PACKED_BYTES:
            raise ReleaseError(f"Unexpected data in packed regional object {key}.")
    if existing is None or verify_existing:
        pack_blocks(
            raster, window, output, horizontal_epsg=code, sample_scale=scale, sample_offset=offset,
            alpha_band=alpha_band, sample_mask=sample_mask,
        )
        size = output.stat().st_size
        if size == header_bytes:  # Every block is NoData.
            if existing is not None:
                raise ReleaseError(f"Existing packed terrain differs from an empty original at {key}.")
            return None
        if not header_bytes < size <= MAX_PACKED_BYTES:
            raise ReleaseError(f"Unexpected packed regional size at {key}.")
        with output.open("rb") as content:
            digest = hashlib.file_digest(content, "md5").digest()
            content.seek(0)
            put_immutable(client, key, content, size, digest, "application/octet-stream", metadata)
    padding = 0.0002 if code == 27700 else 0.0001  # Bound the envelope error even when PROJ lacks OSTN15.
    bounds = window_envelope(transform, width, height, to_wgs84, padding)
    record = [archive.name, member, *bounds, width, height, datum, 1, 0, transform.b, transform.d, resolution]
    year = usgs_survey_year(archive.name, row[0])
    if year is not None:
        record.append(year)
    return [record, size]


@contextmanager
def regional_sample_mask(raster, source):
    if source == "rw":
        with rwanda_reference() as original:
            alignment = validate_rwanda_alignment(raster, original)
            yield lambda samples, stripe: rwanda_window_mask(samples, original, stripe, alignment)
    elif source == "nlahn5lowresfilled":
        with ahn5_reference(raster) as mask:
            yield mask
    else:
        yield None


def import_tiff(client, archive, entry, ordinal, row):
    name, offset, size = row
    # These audited 1 m sheets lie entirely within equal or finer existing coverage.
    if (
        archive.name == "atsalzburg" and "_rp_1_m" in name.lower()
        or archive.name == "atoberoesterreich" and name == "files/G-T5738-21.tif"
    ):
        return {}, []
    with TemporaryDirectory(prefix=f"elevation-{archive.name}-") as directory:
        source = Path(directory) / "native.tif"
        output = Path(directory) / "window.g30"
        download_archive_member(client, archive, name, offset, size, source)
        with rasterio.open(source) as raster, regional_sample_mask(raster, archive.name) as sample_mask:
            native = raster_layout(raster, entry)
            code, projection, _, _, resolution, _, _, _ = native
            if resolution >= 30:
                # The existing GLO-30 is already at least as fine as this sheet.
                return {}, []
            if resolution <= 0 or math.ceil(raster.width / WINDOW_SIZE) * math.ceil(raster.height / WINDOW_SIZE) > MEMBER_STRIDE:
                raise ReleaseError(f"Unsupported source grid size or resolution for {archive.name}/{name}.")
            packed = []
            for index, window in enumerate(windows(raster.width, raster.height)):
                stored = upload_window(
                    client, raster, window, native, archive, row, ordinal * MEMBER_STRIDE + index,
                    raster_release(entry), output, sample_mask,
                )
                if stored is not None:
                    packed.append(stored)
            return {str(code): projection} if packed else {}, packed


def receipt_key(entry, shard, shards):
    return f"{raster_release(entry)}/shards/{shard}-of-{shards}.json"


def import_shard(client, entry, shard, shards):
    archive = regional_archive(entry)
    expected = len(range(shard, archive.tiff_count, shards))
    key = receipt_key(entry, shard, shards)
    previous = read_json(client, key)
    if previous is not None:
        if previous.get("source") != archive.name or previous.get("tiffCount") != expected:
            raise ReleaseError(f"Regional receipt does not match {archive.name} shard {shard}.")
        print(f"Verified completed {archive.name} shard {shard + 1}/{shards}.")
        return
    rows = archive_rows(client, archive, maximum_tiff_bytes=archive.size)
    job = list(range(shard, len(rows), shards))
    projections = {}
    rasters = []
    with rasterio.Env(GDAL_CACHEMAX=256 * 1024 * 1024), ThreadPoolExecutor(max_workers=4) as executor:
        for index in range(0, len(job), 32):
            group = job[index:index + 32]
            for definitions, windows_for_tiff in executor.map(
                lambda ordinal: import_tiff(client, archive, entry, ordinal, rows[ordinal]), group,
            ):
                add_projections(projections, definitions)
                rasters.extend(windows_for_tiff)
            print(f"{archive.name} shard {shard + 1}/{shards}: {index + len(group)}/{len(job)} TIFFs verified.", flush=True)
    publish_json(client, key, {"source": archive.name, "tiffCount": expected, "projections": projections, "rasters": rasters})


def degree_bins(bounds):
    west, south, east, north = bounds
    intervals = [(west, east)] if west <= east else [(west, 180), (-180, east)]
    for left, right in intervals:
        for y in range(max(-90, math.floor(south)), min(89, math.floor(north)) + 1):
            for x in range(max(-180, math.floor(left)), min(179, math.floor(right)) + 1):
                yield y, x


def index_source(client, entry):
    release = raster_release(entry)
    source = entry["source"]
    descriptor_key = f"{release}/source.json"
    previous = read_json(client, descriptor_key)
    if previous is not None:
        if previous.get("layer", {}).get("id") != source:
            raise ReleaseError(f"Invalid existing source descriptor at {descriptor_key}.")
        print(f"Verified completed regional index for {source}.")
        return
    bins = defaultdict(list)
    resolutions = set()
    projections = {}
    expected = {}
    packed_bytes = 0
    shards = shard_count(entry)
    for shard in range(shards):
        key = receipt_key(entry, shard, shards)
        receipt = read_json(client, key)
        if receipt is None or receipt.get("source") != source or receipt.get("tiffCount") != len(range(shard, entry["tiffCount"], shards)):
            raise ReleaseError(f"Incomplete regional source receipt at {key}.")
        add_projections(projections, receipt["projections"])
        for record, size in receipt["rasters"]:
            member = record[1]
            if record[0] != source or member in expected or not FIXED_HEADER.size < size <= MAX_PACKED_BYTES:
                raise ReleaseError(f"Unexpected packed sheet in {key}.")
            expected[member] = size
            packed_bytes += size
            resolutions.add(record[13])
            for degree in degree_bins(record[2:6]):
                bins[degree].append(record)
    count = len(expected)
    if not count:
        raise ReleaseError(f"{source} has no eligible regional cells.")
    base = f"{release}/rasters/{source}/"
    for page in client.get_paginator("list_objects_v2").paginate(Bucket=BUCKET, Prefix=base):
        for item in page.get("Contents", []):
            match = re.fullmatch(r"(0|[1-9]\d*)\.g30", item["Key"].removeprefix(base))
            if match is None or expected.pop(int(match[1]), None) != item["Size"]:
                raise ReleaseError(f"Unexpected regional raster at {item['Key']}.")
    if expected:
        raise ReleaseError(f"R2 is missing {len(expected):,} packed sheets of {source}.")
    bin_keys = []
    for (south, west), records in sorted(bins.items()):
        key = f"{release}/bins/{south}/{west}.json"
        publish_json(client, key, {"rasters": sorted(records, key=lambda record: record[1])})
        bin_keys.append([south, west, key])
    layer = {
        "id": source, "name": entry["name"], "region": entry["region"], "producer": entry["producer"],
        "attribution": source_attribution(entry),
        "verticalDatum": entry.get("verticalDatum", "source-defined"), "rasterRelease": release,
        "resolution": min(resolutions), "resolutions": sorted(resolutions),
    }
    publish_json(client, descriptor_key, {
        "schema": 1, "layer": layer, "projections": projections, "binKeys": bin_keys,
        "tileCount": count, "packedBytes": packed_bytes,
    })
    print(f"Verified regional source {source}: {count:,} sheets and {packed_bytes:,} packed bytes.")


def native_publication_sources(selected, extra, entries):
    plan = json.loads(Path(__file__).with_name("workers-regional-release.json").read_bytes())
    retained = set(filter(None, plan.get("nativeSources", "").split(","))).intersection(selected)
    additional = set(selected_sources(extra, entries)) if extra else set()
    if not additional.issubset(selected):
        raise ReleaseError("Additional native sources must be in the requested release.")
    return retained | additional


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    import_cmd = commands.add_parser("import")
    import_cmd.add_argument("--source", required=True)
    import_cmd.add_argument("--shard", type=int, required=True)
    import_cmd.add_argument("--shards", type=int, required=True)
    commands.add_parser("index").add_argument("--source", required=True)
    publish_cmd = commands.add_parser("publish")
    publish_cmd.add_argument("--release", required=True)
    publish_cmd.add_argument("--sources", required=True)
    publish_cmd.add_argument("--native-sources", default="", help="Additional sources with verified native R2 indexes")
    commands.add_parser("verify").add_argument("--release", required=True)
    args = parser.parse_args()
    if args.command in ("publish", "verify") and not re.fullmatch(REGIONAL_RELEASE, args.release):
        parser.error("Use a versioned mapterhorn-regional release name.")

    try:
        entries = load_regional_sources()
        client = r2_client(Session())
        if args.command in ("import", "index"):
            (source,) = selected_sources(args.source, entries)
            entry = entries[source]
            if args.command == "import":
                if args.shards != shard_count(entry) or not 0 <= args.shard < args.shards:
                    parser.error("The shard must match the pinned regional plan.")
                import_shard(client, entry, args.shard, args.shards)
            else:
                index_source(client, entry)
        elif args.command == "publish":
            selected = {source: entries[source] for source in selected_sources(args.sources, entries)}
            native = native_publication_sources(selected, args.native_sources, entries)
            publish_region(client, args.release, selected, native_sources=native)
        else:
            verify_region(client, args.release, entries)
    except (ReleaseError, TransferError, ValueError) as error:
        parser.exit(1, f"{error}\n")
    except ClientError as error:
        status = error.response["ResponseMetadata"]["HTTPStatusCode"]
        parser.exit(1, f"{error.operation_name} returned HTTP {status}.\n")
    except (BotoCoreError, OSError) as error:
        parser.exit(1, f"{args.command} failed with {type(error).__name__}.\n")


if __name__ == "__main__":
    main()
