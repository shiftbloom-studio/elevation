"""Publish and verify a release assembled from immutable Mapterhorn source indexes."""

import base64
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from decimal import Decimal
import hashlib
import json
import math
import re

from packed_raster import put_immutable, read_remote
from r2_release import MANIFEST_MAX_BYTES, ReleaseError
from regional_grid import RESOLUTION_CORRECTIONS, reviewed_projection
from regional_sources import native_raster_release, raster_release
from transfer_glo30_archive import BUCKET, regional_archive, verify_metadata


WORLD_COLUMNS = 360
WORLD_ROWS = 180
SUBDIVISIONS = 10
DIRECT_RECORD_LIMIT = 750
SOURCE_BIN_MAX_BYTES = 48 * 1024 * 1024
REGIONAL_RELEASE = re.compile(r"mapterhorn-regional-[a-z0-9][a-z0-9-]{0,42}")
VERTICAL_DATUM = re.compile(r"(?:source-defined|EPSG:[1-9]\d{0,7})")
INDEX_KEY = re.compile(r"(-?\d+)/(-?\d+)(?:/([0-9])/([0-9]))?\.json")
ARCHIVE_ETAG = re.compile(r'"[a-f0-9]{32}(?:-[1-9][0-9]*)?"')


def read_json(client, key, limit=MANIFEST_MAX_BYTES):
    response = read_remote(client.get_object, key)
    if response is None:
        raise ReleaseError(f"Missing regional index or descriptor at {key}.")
    with closing(response["Body"]) as body:
        size = response["ContentLength"]
        if not 1 <= size <= limit:
            raise ReleaseError(f"Regional index or descriptor is too large at {key}.")
        encoded = body.read(size + 1)
    if len(encoded) != size or response.get("ETag", "").strip('"') != hashlib.md5(encoded).hexdigest():
        raise ReleaseError(f"Regional index or descriptor checksum failed at {key}.")
    value = json.loads(encoded)
    if not isinstance(value, dict):
        raise ReleaseError(f"Invalid regional index or descriptor at {key}.")
    return value


def encode_json(value):
    return (json.dumps(value, separators=(",", ":"), sort_keys=True, ensure_ascii=True, allow_nan=False) + "\n").encode("ascii")


def put_json(client, key, encoded):
    if not 1 <= len(encoded) <= MANIFEST_MAX_BYTES:
        raise ReleaseError(f"Regional Worker index exceeds its byte limit at {key}.")
    put_immutable(client, key, encoded, len(encoded), hashlib.md5(encoded).digest(), "application/json")


def valid_release(release):
    if not REGIONAL_RELEASE.fullmatch(release):
        raise ReleaseError("Choose a regional release ID starting with mapterhorn-regional-.")


def valid_resolution(value):
    return type(value) in (float, int) and math.isfinite(value) and 0 < value < 30


def resolution_key(value):
    if value >= 1e-6:
        return format(Decimal(str(value)).normalize(), "f")
    return re.sub(r"e-0+", "e-", str(value))


def verify_native_archive(client, entry, metadata):
    archive = regional_archive(entry)
    if (
        not isinstance(metadata, dict) or set(metadata) != {"key", "etag", "size"}
        or metadata["key"] != archive.key or type(metadata["size"]) is not int or metadata["size"] != archive.size
        or not isinstance(metadata["etag"], str) or not ARCHIVE_ETAG.fullmatch(metadata["etag"])
    ):
        raise ReleaseError(f"Invalid native archive declaration for {archive.name}.")
    head = read_remote(client.head_object, archive.key)
    if head is None:
        raise ReleaseError(f"Missing verified native archive for {archive.name}.")
    verify_metadata(archive, head, metadata["etag"])


def load_descriptors(client, entries, ground_resolution=True, *, native_sources=()):
    if not 1 <= len(entries) <= 256:
        raise ReleaseError("Select 1–256 completed regional Mapterhorn sources.")
    native_sources = set(native_sources)
    if not native_sources.issubset(entries):
        raise ReleaseError("Native raster sources must be part of the regional source inventory.")

    def read_descriptor(source):
        entry = entries[source]
        if entry.get("hold"):
            raise ReleaseError(f"Regional source {source} is on hold.")
        native = source in native_sources
        prefix = native_raster_release(entry) if native else raster_release(entry)
        descriptor = read_json(client, f"{prefix}/source.json")
        layer = descriptor.get("layer")
        if (
            descriptor.get("schema") != 1 or not isinstance(layer, dict) or layer.get("id") != source
            or layer.get("rasterRelease") != prefix or not valid_resolution(layer.get("resolution"))
            or not all(isinstance(layer.get(field), str) and layer[field] for field in ("producer", "attribution"))
            or not isinstance(layer.get("verticalDatum"), str) or not VERTICAL_DATUM.fullmatch(layer["verticalDatum"])
            or ("nativeArchive" in layer) != native
        ):
            raise ReleaseError(f"Invalid completed regional source descriptor for {source}.")
        if "packedMembers" in layer:
            members = layer["packedMembers"]
            if (not native or not isinstance(members, list) or not 1 <= len(members) <= entry["tiffCount"]
                    or any(type(member) is not int or not 0 <= member < 2**53 for member in members)
                    or members != sorted(set(members))):
                raise ReleaseError(f"Invalid mixed-format packed member inventory for {source}.")
        if native:
            verify_native_archive(client, entry, layer["nativeArchive"])
        return source, prefix, descriptor

    with ThreadPoolExecutor(max_workers=8) as executor:
        descriptors = list(executor.map(read_descriptor, sorted(entries)))

    bins = defaultdict(list)
    layers = []
    projections = {}
    coverage = {}
    tile_count = packed_bytes = 0
    for source, prefix, descriptor in descriptors:
        layer = descriptor["layer"]
        resolutions = layer.get("resolutions", [layer["resolution"]])
        if not isinstance(resolutions, list) or not 1 <= len(resolutions) <= 32 or not all(map(valid_resolution, resolutions)):
            raise ReleaseError(f"Invalid resolution levels in the regional source descriptor for {source}.")
        corrected = RESOLUTION_CORRECTIONS.get(source, {}) if ground_resolution else {}
        published_resolutions = sorted({corrected.get(resolution, resolution) for resolution in resolutions})
        layers.append({**layer, "resolution": min(published_resolutions), "resolutions": published_resolutions} if corrected else layer)

        source_projections = descriptor.get("projections")
        if not isinstance(source_projections, dict) or not source_projections:
            raise ReleaseError(f"Missing regional projections for {source}.")
        for code, projection in source_projections.items():
            if (
                not re.fullmatch(r"[1-9]\d{0,7}", code) or not isinstance(projection, dict)
                or not isinstance(projection.get("definition"), str) or not projection["definition"].strip()
                or len(projection["definition"]) > 4_096 or type(projection.get("geographic")) is not bool
                or ("crs" in projection and (not isinstance(projection["crs"], str) or not projection["crs"]))
            ):
                raise ReleaseError(f"Invalid or conflicting regional projection {code} for {source}.")
            projection = reviewed_projection(source, code, projection)
            if code in projections and projections[code] != projection:
                raise ReleaseError(f"Conflicting regional projection {code} for {source}.")
            projections[code] = projection

        records = descriptor.get("binKeys")
        if not isinstance(records, list) or not records:
            raise ReleaseError(f"Missing regional bin inventory for {source}.")
        seen = set()
        for record in records:
            if not isinstance(record, list) or len(record) != 3:
                raise ReleaseError(f"Invalid regional bin record for {source}.")
            south, west, key = record
            if (
                type(south) is not int or type(west) is not int or not -90 <= south < 90 or not -180 <= west < 180
                or key != f"{prefix}/bins/{south}/{west}.json" or (south, west) in seen
            ):
                raise ReleaseError(f"Invalid or duplicate regional bin for {source}.")
            seen.add((south, west))
            bins[south, west].append((layer, resolutions, key))
            bit = (south + 90) * WORLD_COLUMNS + west + 180
            # A source bin can mix resolutions. The raster tuples apply their exact resolution inside it.
            for resolution in published_resolutions:
                level = resolution_key(resolution)
                if level not in coverage:
                    coverage[level] = bytearray(WORLD_COLUMNS * WORLD_ROWS // 8)
                coverage[level][bit // 8] |= 1 << (bit % 8)

        for field in ("tileCount", "packedBytes"):
            if type(descriptor.get(field)) is not int or descriptor[field] <= 0:
                raise ReleaseError(f"Invalid regional raster inventory for {source}.")
        tile_count += descriptor["tileCount"]
        packed_bytes += descriptor["packedBytes"]

    if len(coverage) > 64 or len(projections) > 256:
        raise ReleaseError("The regional release exceeds the Worker projection or resolution limits.")
    manifest = {
        "schema": 1, "dataset": "mapterhorn-regional", "scope": "regional",
        "sourceIds": [layer["id"] for layer in layers], "layers": layers, "projections": projections,
        "coverage": {resolution: base64.b64encode(bitmap).decode("ascii") for resolution, bitmap in coverage.items()},
        "tileCount": tile_count, "packedBytes": packed_bytes,
    }
    if ground_resolution:
        manifest["resolutionBasis"] = "ground-v1"
    return bins, manifest


def valid_raster(record, layer, resolutions):
    if not isinstance(record, list) or not 8 <= len(record) <= 15:
        return False
    source, member, west, south, east, north, width, height = record[:8]
    if (
        source != layer["id"] or type(member) is not int or not 0 <= member < 2**53
        or not all(type(value) in (float, int) and math.isfinite(value) for value in (west, south, east, north))
        or not -180 <= west <= 180 or not -180 <= east <= 180 or west == east or not -90 <= south < north <= 90
        or type(width) is not int or type(height) is not int or not 1 <= width <= 65535 or not 1 <= height <= 65535
    ):
        return False
    datum, scale, offset, b, d, resolution, year = [*record[8:], *([None] * (15 - len(record)))]
    return (
        (datum is None or isinstance(datum, str) and VERTICAL_DATUM.fullmatch(datum))
        and all(value is None or type(value) in (int, float) and math.isfinite(value) for value in (scale, offset, b, d))
        and (scale is None or scale > 0)
        and (resolution is None or valid_resolution(resolution))
        and (layer["resolution"] if resolution is None else resolution) in resolutions
        and (year is None or type(year) is int and 1900 <= year <= 2100)
    )


def child_bins(records, south, west):
    subdivisions = defaultdict(list)
    for raster in records:
        left, bottom, right, top = raster[2:6]
        first_y = max(0, math.floor(bottom * SUBDIVISIONS) - south * SUBDIVISIONS)
        last_y = min(SUBDIVISIONS - 1, math.floor(top * SUBDIVISIONS) - south * SUBDIVISIONS)
        longitude_ranges = [(left, right)] if left < right else [(left, 180), (-180, right)]
        for lon_min, lon_max in longitude_ranges:
            first_x = max(0, math.floor(lon_min * SUBDIVISIONS) - west * SUBDIVISIONS)
            last_x = min(SUBDIVISIONS - 1, math.floor(lon_max * SUBDIVISIONS) - west * SUBDIVISIONS)
            for y in range(first_y, last_y + 1):
                for x in range(first_x, last_x + 1):
                    subdivisions[y, x].append(raster)
    return subdivisions


def publish_bin(client, release, degree, selected):
    south, west = degree
    prefix = f"{release}/index/{south}/{west}"
    records = []
    for layer, resolutions, source_key in selected:
        source_records = read_json(client, source_key, SOURCE_BIN_MAX_BYTES).get("rasters")
        if not isinstance(source_records, list) or not source_records:
            raise ReleaseError(f"Missing regional raster records at {source_key}.")
        seen = set()
        for record in source_records:
            if not valid_raster(record, layer, resolutions) or record[1] in seen:
                raise ReleaseError(f"Invalid or duplicate regional raster record at {source_key}.")
            seen.add(record[1])
            correction = RESOLUTION_CORRECTIONS.get(layer["id"], {})
            resolution = record[13] if len(record) > 13 and record[13] is not None else layer["resolution"]
            if resolution in correction:
                record = [*record[:13], *([None] * max(0, 13 - len(record))), correction[resolution], *record[14:]]
            records.append(record)
    records.sort(key=lambda record: (record[0], record[1]))

    if len(records) <= DIRECT_RECORD_LIMIT:
        encoded = encode_json({"rasters": records})
        if len(encoded) <= MANIFEST_MAX_BYTES:
            put_json(client, f"{prefix}.json", encoded)
            return 1

    bins = child_bins(records, south, west)
    if not bins:
        raise ReleaseError(f"Regional raster bounds do not intersect their indexed degree at {prefix}.")
    children = bytearray((SUBDIVISIONS**2 + 7) // 8)
    for (y, x), child_records in bins.items():
        put_json(client, f"{prefix}/{y}/{x}.json", encode_json({"rasters": child_records}))
        bit = y * SUBDIVISIONS + x
        children[bit // 8] |= 1 << (bit % 8)
    put_json(client, f"{prefix}.json", encode_json({"children": base64.b64encode(children).decode("ascii")}))
    return 1 + len(bins)


def verify_index_inventory(client, release, bins):
    root = f"{release}/index/"
    missing = set(bins)
    count = 0
    for page in client.get_paginator("list_objects_v2").paginate(Bucket=BUCKET, Prefix=root):
        for entry in page.get("Contents", []):
            key = entry["Key"]
            match = INDEX_KEY.fullmatch(key.removeprefix(root))
            size = entry["Size"]
            if not match or not 1 <= size <= MANIFEST_MAX_BYTES:
                raise ReleaseError(f"Unexpected regional index object at {key}.")
            south, west = int(match[1]), int(match[2])
            if (south, west) not in bins:
                raise ReleaseError(f"Unexpected region degree at {key}.")
            path = f"{root}{south}/{west}"
            if match[3] is None:
                if key != f"{path}.json" or (south, west) not in missing:
                    raise ReleaseError(f"Invalid regional degree key at {key}.")
                missing.remove((south, west))
            elif key != f"{path}/{match[3]}/{match[4]}.json":
                raise ReleaseError(f"Invalid regional degree child key at {key}.")
            count += 1
    if missing:
        raise ReleaseError(f"R2 is missing {len(missing):,} regional degree indexes.")
    return count


def publish_region(client, release, entries, *, native_sources=()):
    valid_release(release)
    bins, manifest = load_descriptors(client, entries, native_sources=native_sources)
    with ThreadPoolExecutor(max_workers=8) as executor:
        index_count = sum(executor.map(lambda degree: publish_bin(client, release, degree, bins[degree]), sorted(bins)))
    if index_count != verify_index_inventory(client, release, bins):
        raise ReleaseError("Unexpected objects remain in the regional release index.")
    manifest.update(release=release, indexCount=index_count)
    put_json(client, f"{release}/manifest.json", encode_json(manifest))
    return manifest


def verify_region(client, release, all_entries, *, native_sources=None):
    valid_release(release)
    manifest = read_json(client, f"{release}/manifest.json")
    sources = manifest.get("sourceIds")
    if (
        not isinstance(sources, list) or not sources or not all(isinstance(source, str) and source in all_entries for source in sources)
        or len(set(sources)) != len(sources)
    ):
        raise ReleaseError("The regional release manifest has an invalid source inventory.")
    layers = manifest.get("layers")
    if (not isinstance(layers, list) or len(layers) != len(sources)
            or any(not isinstance(layer, dict) or layer.get("id") != source for layer, source in zip(layers, sources))):
        raise ReleaseError("The regional release manifest has an invalid layer inventory.")
    manifest_native_sources = {layer["id"] for layer in layers if "nativeArchive" in layer}
    if native_sources is not None and set(native_sources) != manifest_native_sources:
        raise ReleaseError("The immutable R2 release has a different native source inventory.")
    basis = manifest.get("resolutionBasis")
    if basis is not None and basis != "ground-v1":
        raise ReleaseError("The regional release has an unsupported resolution basis.")
    bins, expected = load_descriptors(
        client, {source: all_entries[source] for source in sources}, ground_resolution=basis is not None,
        native_sources=manifest_native_sources,
    )
    expected.update(release=release, indexCount=verify_index_inventory(client, release, bins))
    if manifest != expected:
        raise ReleaseError("The regional release manifest does not match the verified source and index inventories.")
    print(
        f"Verified R2 {release}: {len(sources):,} sources, {manifest['tileCount']:,} rasters, "
        f"{manifest['indexCount']:,} indexes and {manifest['packedBytes']:,} packed bytes."
    )
    return manifest
