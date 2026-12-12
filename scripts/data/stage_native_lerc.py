"""Index native LERC blocks in verified private R2 archives."""

from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from functools import lru_cache
import hashlib
import math
import re
import struct
import time

from rasterio.enums import MaskFlags
from rasterio.io import MemoryFile

from import_regional import MAX_PACKED_BYTES, MEMBER_STRIDE, add_projections, degree_bins, publish_json, read_json
from native_packed_members import packed_members_for, pack_reviewed_member
from packed_raster import put_immutable
from r2_release import ReleaseError
from regional_grid import raster_layout, usgs_survey_year, window_envelope
from regional_sources import native_raster_release, shard_count, source_attribution
from transfer_glo30_archive import BUCKET, read_existing_part, regional_archive, verify_index, verify_metadata


NATIVE_HEADER = struct.Struct("<4sHH4dIIQQd")
NATIVE_LOCATOR = struct.Struct("<QI")
NATIVE_TILE_SIZE = 512
MAX_NATIVE_HEADER_BYTES = 300_000
MAX_NATIVE_BLOCK_BYTES = 1_200_000
NATIVE_GROUP_WIDTH = 64
TIFF_PREFIX_BYTES = 8_192
TIFF_MAX_ENTRIES = 128
TIFF_HEADER = struct.Struct("<2sHHHQ")
TIFF_ENTRY = struct.Struct("<HHQQ")
TIFF_TYPE_BYTES = {
    1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8,
    11: 4, 12: 8, 13: 4, 16: 8, 17: 8, 18: 8,
}
UNSIGNED_TIFF_TYPES = {3: "H", 4: "I", 16: "Q"}
ARCHIVE_NAME = re.compile(r"files/[^/]+\.tiff?", re.IGNORECASE)
ARCHIVE_ETAG = re.compile(r'"[a-f0-9]{32}(?:-\d+)?"')
RASTER_NAME = re.compile(r"(0|[1-9]\d*)\.(g30l|g30)")


def verified_native_archive(client, entry):
    archive = regional_archive(entry)
    if archive.name in {"rw", "nlahn5lowresfilled"}:
        raise ReleaseError(f"Native LERC indexing cannot apply the sample mask required by {archive.name}.")
    head = client.head_object(Bucket=BUCKET, Key=archive.key)
    etag = head.get("ETag")
    if not isinstance(etag, str) or not ARCHIVE_ETAG.fullmatch(etag):
        raise ReleaseError(f"Missing R2 archive ETag for {archive.name}.")
    verify_metadata(archive, head, etag)
    return archive, {"key": archive.key, "etag": etag, "size": archive.size}


@lru_cache(maxsize=1)
def verified_native_rows(client, archive, etag):
    # A bounded build can process several shards of the same immutable snapshot.
    index_head = client.head_object(Bucket=BUCKET, Key=archive.index_key)
    rows = verify_index(client, archive, index_head, etag)
    if any(not ARCHIVE_NAME.fullmatch(row[0]) for row in rows):
        raise ReleaseError(f"Unexpected TIFF member name for {archive.name}.")
    return rows


def unsigned_tag(data, fields, code, default=None):
    if code not in fields:
        return default
    kind, count, position = fields[code]
    if kind not in UNSIGNED_TIFF_TYPES:
        raise ValueError(f"TIFF tag {code} must contain unsigned integers.")
    return struct.unpack_from(f"<{count}{UNSIGNED_TIFF_TYPES[kind]}", data, position)


def native_tiff_metadata(client, archive, etag, row):
    """Return the bounded TIFF metadata bytes and row-major archive block locators."""
    _, member_offset, member_size = row
    data = bytearray()

    def ensure_prefix(size):
        if not TIFF_HEADER.size <= size <= min(member_size, MAX_NATIVE_HEADER_BYTES):
            raise ValueError("TIFF metadata extends beyond the bounded member prefix.")
        if size > len(data):
            first = member_offset + len(data)
            last = member_offset + size - 1
            body, _, _ = read_existing_part(client, archive, etag, first, last)
            data.extend(body)

    ensure_prefix(min(member_size, TIFF_PREFIX_BYTES))
    endian, version, offset_bytes, reserved, directory = TIFF_HEADER.unpack_from(data)
    if (endian, version, offset_bytes, reserved) != (b"II", 43, 8, 0) or directory < TIFF_HEADER.size:
        raise ValueError("Expected little-endian BigTIFF.")
    ensure_prefix(directory + 8)
    count, = struct.unpack_from("<Q", data, directory)
    if not 1 <= count <= TIFF_MAX_ENTRIES:
        raise ValueError("Unexpected BigTIFF directory size.")
    entries_start = directory + 8
    entries_end = entries_start + count * TIFF_ENTRY.size
    metadata_end = entries_end + 8
    ensure_prefix(metadata_end)
    next_ifd, = struct.unpack_from("<Q", data, entries_end)
    if next_ifd != 0:
        raise ValueError("Expected a single BigTIFF image directory.")

    fields = {}
    for position in range(entries_start, entries_end, TIFF_ENTRY.size):
        code, kind, items, pointer = TIFF_ENTRY.unpack_from(data, position)
        if code in fields or kind not in TIFF_TYPE_BYTES or items < 1:
            raise ValueError(f"Invalid TIFF tag {code}.")
        size = TIFF_TYPE_BYTES[kind] * items
        if size <= 8:
            pointer = position + 12
        elif pointer < entries_end + 8:
            raise ValueError(f"TIFF tag {code} overlaps the image directory.")
        metadata_end = max(metadata_end, pointer + size)
        fields[code] = (kind, items, pointer)
    ensure_prefix(metadata_end)

    def tag(code, default=None):
        return unsigned_tag(data, fields, code, default)

    required = {
        254: (0,), 258: (32,), 259: (34887,), 262: (1,), 266: (1,), 277: (1,), 284: (1,),
        317: (1,), 322: (NATIVE_TILE_SIZE,), 323: (NATIVE_TILE_SIZE,), 339: (3,), 50674: (4, 0),
    }
    optional_defaults = {254: (0,), 266: (1,), 277: (1,), 284: (1,), 317: (1,)}
    if (
        any(tag(code, optional_defaults.get(code)) != expected for code, expected in required.items())
        or any(code in fields for code in (273, 278, 279, 330, 338))
    ):
        raise ValueError("Expected tiled single-band Float32 LERC without TIFF-level masks, strips or predictors.")
    widths, heights = tag(256), tag(257)
    if not widths or not heights or len(widths) != 1 or len(heights) != 1:
        raise ValueError("Invalid TIFF dimensions.")
    width, height = widths[0], heights[0]
    if not 1 <= width <= 65_535 or not 1 <= height <= 65_535:
        raise ValueError("Unsupported TIFF dimensions.")
    blocks = math.ceil(width / NATIVE_TILE_SIZE) * math.ceil(height / NATIVE_TILE_SIZE)
    offsets, lengths = tag(324), tag(325)
    if (
        offsets is None or lengths is None or len(offsets) != blocks or len(lengths) != blocks
        or NATIVE_HEADER.size + blocks * NATIVE_LOCATOR.size > MAX_NATIVE_HEADER_BYTES
    ):
        raise ValueError("Invalid native LERC tile index length.")
    locators = tuple(zip(offsets, lengths, strict=True))
    previous_end = metadata_end
    for offset, length in locators:
        if offset == length == 0:
            continue
        if (
            offset < previous_end or not 1 <= length <= MAX_NATIVE_BLOCK_BYTES
            or offset + length > member_size
        ):
            raise ValueError("Invalid or overlapping native LERC tile interval.")
        previous_end = offset + length
    return bytes(data), (width, height), locators


def native_header(client, archive, archive_info, entry, ordinal, row):
    reviewed = packed_members_for(archive.name, archive_info).get(ordinal)
    if reviewed is not None:
        return pack_reviewed_member(client, archive, archive_info, entry, ordinal, row, reviewed)
    name, member_offset, member_size = row
    try:
        data, dimensions, locators = native_tiff_metadata(client, archive, archive_info["etag"], row)
        with MemoryFile(data) as file, file.open() as raster:
            code, projection, to_wgs84, datum, resolution, scale, offset, alpha = raster_layout(raster, entry)
            if (
                (raster.width, raster.height) != dimensions or raster.block_shapes != [(NATIVE_TILE_SIZE,) * 2]
                or set(raster.mask_flag_enums[0]) - {MaskFlags.all_valid, MaskFlags.nodata}
                or alpha is not None or not math.isfinite(scale) or scale <= 0 or not math.isfinite(offset)
                or not 0 < resolution < 30 or not 1 <= code <= 0xFFFFFFFF
            ):
                raise ValueError("Unexpected native TIFF geometry, height units or sample mask.")
            transform = raster.transform
            nodata = raster.nodata
            if nodata is None or math.isnan(nodata):
                nodata = math.nan
            else:
                nodata, = struct.unpack("<f", struct.pack("<f", nodata))
                if not math.isfinite(nodata):
                    raise ValueError("Native TIFF NoData is outside the Float32 range.")
            padding = 0.0002 if code == 27700 else 0.0001
            bounds = window_envelope(transform, *dimensions, to_wgs84, padding)
    except (OSError, OverflowError, ValueError, struct.error) as error:
        raise ReleaseError(f"Unsupported native LERC TIFF {archive.name}/{name}: {error}") from error
    if not any(length for _, length in locators):
        return {}, None

    header_bytes = NATIVE_HEADER.size + len(locators) * NATIVE_LOCATOR.size
    member = ordinal * MEMBER_STRIDE
    release = native_raster_release(entry)
    key = f"{release}/rasters/{archive.name}/{member}.g30l"
    encoded = bytearray(header_bytes)
    NATIVE_HEADER.pack_into(
        encoded, 0, b"G30L", *dimensions, transform.c, transform.f, transform.a, -transform.e,
        header_bytes, code, member_offset, member_size, nodata,
    )
    for index, (tile_offset, length) in enumerate(locators):
        NATIVE_LOCATOR.pack_into(encoded, NATIVE_HEADER.size + index * NATIVE_LOCATOR.size, tile_offset, length)
    data = bytes(encoded)
    put_immutable(client, key, data, header_bytes, hashlib.md5(data).digest(), "application/octet-stream", {
        "format": "g30l", "source-archive": archive.md5,
        "source-offset": str(member_offset), "source-size": str(member_size),
    })
    record = [archive.name, member, *bounds, *dimensions, datum, scale, offset, transform.b, transform.d, resolution]
    year = usgs_survey_year(archive.name, name)
    if year is not None:
        record.append(year)
    return {str(code): projection}, [record, header_bytes]


def shard_ordinals(entry, shard, shards):
    if type(shard) is not int or type(shards) is not int or shards != shard_count(entry) or not 0 <= shard < shards:
        raise ReleaseError(f"Invalid native shard for {entry['source']}.")
    return range(shard, entry["tiffCount"], shards)


def native_group_count(entry, shard, shards):
    return math.ceil(len(shard_ordinals(entry, shard, shards)) / NATIVE_GROUP_WIDTH)


def receipt_records(client, key, source, archive_info, ordinals):
    receipt = read_json(client, key)
    if receipt is None:
        return None
    if (
        not isinstance(receipt, dict) or receipt.get("source") != source or receipt.get("nativeArchive") != archive_info
        or receipt.get("tiffCount") != len(ordinals) or not isinstance(receipt.get("projections"), dict)
        or not isinstance(receipt.get("rasters"), list)
    ):
        raise ReleaseError(f"Invalid native TIFF receipt at {key}.")
    seen = set()
    reviewed = packed_members_for(source, archive_info)
    for item in receipt["rasters"]:
        if not isinstance(item, list) or len(item) not in (2, 3) or not isinstance(item[0], list) or len(item[0]) not in (14, 15):
            raise ReleaseError(f"Invalid native raster record at {key}.")
        record, size = item[:2]
        member = record[1]
        packed = len(item) == 3
        if (
            record[0] != source or type(member) is not int or member % MEMBER_STRIDE != 0
            or member // MEMBER_STRIDE not in ordinals or member in seen or type(size) is not int
            or packed != (member // MEMBER_STRIDE in reviewed)
            or (packed and (item[2] != "g30" or record[6:8] != [10012, 10012] or record[9:11] != [1, 0]
                            or record[13:15] != [1, 2021]))
            or not NATIVE_HEADER.size < size <= (MAX_PACKED_BYTES if packed else MAX_NATIVE_HEADER_BYTES)
        ):
            raise ReleaseError(f"Invalid native raster receipt at {key}.")
        seen.add(member)
    if any(ordinal in ordinals and ordinal * MEMBER_STRIDE not in seen for ordinal in reviewed):
        raise ReleaseError(f"Missing reviewed packed raster in receipt at {key}.")
    return receipt


def stage_native_shard(client, entry, shard, shards, *, first=0, stop=None, trial=None):
    """Stage the deterministic [first, stop) subset of a canonical native shard."""
    ordinals = shard_ordinals(entry, shard, shards)
    group_count = native_group_count(entry, shard, shards)
    if stop is None:
        stop = group_count
    if (
        type(first) is not int or type(stop) is not int or not 0 <= first <= stop <= group_count
        or first == stop and group_count != 0
    ):
        raise ReleaseError(f"Invalid native checkpoint interval for {entry['source']} shard {shard}.")
    archive, archive_info = verified_native_archive(client, entry)
    source = archive.name
    shard_name = f"{shard}-of-{shards}"
    release = native_raster_release(entry)
    root = f"{release}/shards/native-v1/{shard_name}/"
    key = f"{release}/shards/{shard_name}.json"
    if receipt_records(client, key, source, archive_info, ordinals) is not None:
        print(f"Verified completed native shard {key}.", flush=True)
        return

    def group_ordinals(index):
        return ordinals[index * NATIVE_GROUP_WIDTH:(index + 1) * NATIVE_GROUP_WIDTH]

    rows = None
    with ThreadPoolExecutor(max_workers=8) as executor:
        for index in range(first, stop):
            group = group_ordinals(index)
            checkpoint_key = f"{root}{index}.json"
            if receipt_records(client, checkpoint_key, source, archive_info, group) is None:
                if rows is None:
                    rows = verified_native_rows(client, archive, archive_info["etag"])
                projections, rasters = {}, []
                def read_header(ordinal):
                    return native_header(client, archive, archive_info, entry, ordinal, rows[ordinal])

                result = executor.map(read_header, group) if trial is None else trial.read_group(executor, read_header, group)
                for definitions, record in result:
                    add_projections(projections, definitions)
                    if record is not None:
                        rasters.append(record)
                publish_json(client, checkpoint_key, {
                    "source": source, "nativeArchive": archive_info, "tiffCount": len(group),
                    "projections": projections, "rasters": rasters,
                })
            print(f"Verified {source} native shard {shard + 1}/{shards}, group {index + 1}/{group_count}.", flush=True)

    checkpoints = [f"{root}{index}.json" for index in range(group_count)]
    present = {
        item["Key"]
        for page in client.get_paginator("list_objects_v2").paginate(Bucket=BUCKET, Prefix=root)
        for item in page.get("Contents", [])
    }
    if not set(checkpoints).issubset(present):
        return
    def read_checkpoint(index):
        checkpoint_key = checkpoints[index]
        receipt = receipt_records(client, checkpoint_key, source, archive_info, group_ordinals(index))
        if receipt is None:
            raise ReleaseError(f"Missing native TIFF checkpoint at {checkpoint_key}.")
        return receipt

    started = time.monotonic()
    projections, rasters = {}, []
    with ThreadPoolExecutor(max_workers=8) as executor:
        # Keep the canonical ordinal and projection order, regardless of R2 response order.
        for receipt in executor.map(read_checkpoint, range(group_count)):
            add_projections(projections, receipt["projections"])
            rasters.extend(receipt["rasters"])
    print(f"Verified {group_count} checkpoint receipts for {source} native shard {shard + 1}/{shards} "
          f"in {time.monotonic() - started:.3f}s.", flush=True)
    publish_json(client, key, {
        "source": source, "nativeArchive": archive_info, "tiffCount": len(ordinals),
        "projections": projections, "rasters": rasters,
    })
    receipt_records(client, key, source, archive_info, ordinals)
    print(f"Verified completed native shard {key}.", flush=True)


def index_native_source(client, entry, *, recheck=False):
    """Publish the native source descriptor and degree bins from complete shard receipts."""
    archive, archive_info = verified_native_archive(client, entry)
    source = archive.name
    release = native_raster_release(entry)
    descriptor_key = f"{release}/source.json"
    previous = read_json(client, descriptor_key)
    if previous is not None:
        layer = previous.get("layer", {})
        if layer.get("id") != source or layer.get("rasterRelease") != release or layer.get("nativeArchive") != archive_info:
            raise ReleaseError(f"Invalid existing native source descriptor at {descriptor_key}.")
        if not recheck:
            print(f"Verified completed native source index for {source}.", flush=True)
            return

    bins = defaultdict(list)
    resolutions = set()
    projections, expected = {}, {}
    shards = shard_count(entry)
    for shard in range(shards):
        key = f"{release}/shards/{shard}-of-{shards}.json"
        receipt = receipt_records(client, key, source, archive_info, shard_ordinals(entry, shard, shards))
        if receipt is None:
            raise ReleaseError(f"Incomplete native raster receipt at {key}.")
        add_projections(projections, receipt["projections"])
        for item in receipt["rasters"]:
            record, size = item[:2]
            expected[record[1]] = (size, "g30" if len(item) == 3 else "g30l")
            resolutions.add(record[13])
            for degree in degree_bins(record[2:6]):
                bins[degree].append(record)
    packed_members = sorted(member for member, (_, suffix) in expected.items() if suffix == "g30")
    count, stored_bytes = len(expected), sum(size for size, _ in expected.values())
    if not count:
        raise ReleaseError(f"{source} has no eligible native LERC cells.")
    print(f"Verified {shards} canonical native receipts for {source}; checking {count:,} R2 locators.", flush=True)
    root = f"{release}/rasters/{source}/"
    for page in client.get_paginator("list_objects_v2").paginate(Bucket=BUCKET, Prefix=root):
        for obj in page.get("Contents", []):
            match = RASTER_NAME.fullmatch(obj["Key"].removeprefix(root))
            if match is None or expected.pop(int(match[1]), None) != (obj["Size"], match[2]):
                raise ReleaseError(f"Unexpected native TIFF header at {obj['Key']}.")
    if expected:
        raise ReleaseError(f"R2 is missing {len(expected):,} native TIFF headers for {source}.")
    print(f"Verified {count:,} R2 locators for {source}; publishing {len(bins):,} native degree bins.", flush=True)

    def publish_bin(item):
        (south, west), records = item
        key = f"{release}/bins/{south}/{west}.json"
        publish_json(client, key, {"rasters": sorted(records, key=lambda record: record[1])})
        return [south, west, key]

    with ThreadPoolExecutor(max_workers=8) as executor:
        # map preserves degree order. A failed immutable write prevents descriptor publication.
        bin_keys = list(executor.map(publish_bin, sorted(bins.items())))
    layer = {
        "id": source, "name": entry["name"], "region": entry["region"], "producer": entry["producer"],
        "attribution": source_attribution(entry),
        "verticalDatum": entry.get("verticalDatum", "source-defined"), "rasterRelease": release,
        "resolution": min(resolutions), "resolutions": sorted(resolutions), "nativeArchive": archive_info,
    }
    if packed_members:
        layer["packedMembers"] = packed_members
    publish_json(client, descriptor_key, {
        "schema": 1, "layer": layer, "projections": projections, "binKeys": bin_keys,
        "tileCount": count, "packedBytes": stored_bytes,
    })
    print(f"Verified native source {source}: {count:,} sheets and {stored_bytes:,} stored bytes.", flush=True)
