"""Read small neighboring PL5 TIFFs from its verified private R2 TAR."""

from concurrent.futures import ThreadPoolExecutor
from itertools import islice
import re

from import_regional import import_tiff
from r2_release import ReleaseError
from transfer_glo30_archive import read_existing_part


MAX_RANGE_BYTES = 8 * 1024 * 1024
MAX_GAP_BYTES = 64 * 1024
MAX_RANGE_TIFFS = 64


def plan_ranges(rows, ordinals):
    """Group nearby requested TIFFs, reading at most 25% beyond their useful payload."""
    members = []
    start = end = useful = 0
    previous = -1
    selected = list(ordinals)
    if any(type(ordinal) is not int for ordinal in selected):
        raise ReleaseError("Invalid PL5 TIFF ordinal.")
    for ordinal in sorted(selected):
        if not previous < ordinal < len(rows):
            raise ReleaseError("Invalid or duplicated PL5 TIFF ordinal.")
        previous = ordinal
        _, offset, size = rows[ordinal]
        if type(offset) is not int or type(size) is not int or offset < end or size <= 0:
            raise ReleaseError("Invalid or overlapping PL5 TIFF ranges.")
        next_end = offset + size
        if members and (
            len(members) >= MAX_RANGE_TIFFS or offset - end > MAX_GAP_BYTES
            or next_end - start > MAX_RANGE_BYTES or 4 * (next_end - start) > 5 * (useful + size)
        ):
            yield start, end, members
            members = []
        if not members:
            start, useful = offset, 0
        members.append(ordinal)
        end = next_end
        useful += size
    if members:
        yield start, end, members


def pack_pl5_ranges(client, archive, entry, rows, archive_etag, ordinals, *, workers=4, packed_keys=None):
    """Yield packed results in original TIFF order regardless of the canonical shard."""
    if archive.name != "pl5" or entry.get("source") != "pl5":
        raise ReleaseError("Use the coalesced TAR reader only for the verified PL5 source.")
    if not isinstance(archive_etag, str) or not re.fullmatch(r'"[a-f0-9]{32}(?:-\d+)?"', archive_etag):
        raise ReleaseError("The coalesced PL5 reader requires an exact verified R2 ETag.")
    def pack_range(interval):
        start, end, members = interval
        if end > archive.size:
            raise ReleaseError("A PL5 TIFF range extends beyond the verified archive.")
        if len(members) == 1:
            ordinal = members[0]
            return [(ordinal, *import_tiff(client, archive, entry, ordinal, rows[ordinal], archive_etag=archive_etag, packed_keys=packed_keys))]
        payload, _, _ = read_existing_part(client, archive, archive_etag, start, end - 1)
        view = memoryview(payload)
        results = []
        for ordinal in members:
            row = rows[ordinal]
            offset, size = row[1] - start, row[2]
            results.append((ordinal, *import_tiff(client, archive, entry, ordinal, row, native_bytes=view[offset:offset + size], packed_keys=packed_keys)))
        return results

    intervals = plan_ranges(rows, ordinals)
    with ThreadPoolExecutor(max_workers=workers) as executor:
        while batch := list(islice(intervals, workers)):
            for results in executor.map(pack_range, batch):
                yield from results
