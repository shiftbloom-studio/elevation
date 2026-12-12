"""Stage native TIFF locators from a verified archive and verify a completed source index."""

import json
from pathlib import Path
import sys

from contextlib import nullcontext

from botocore.session import Session

from native_staging_benchmark import CALIBRATED_SOURCES, TRIALS, NativeStagingBenchmark
from packed_raster import r2_client
from r2_release import ReleaseError
from regional_sources import load_regional_sources, selected_sources, shard_count
from stage_native_lerc import NATIVE_GROUP_WIDTH, index_native_source, native_group_count, shard_ordinals, stage_native_shard


def native_intervals(entry, first, stop):
    """Translate a half-open checkpoint range to disjoint canonical shard intervals."""
    shards = shard_count(entry)
    if type(first) is not int or type(stop) is not int or not 0 <= first < stop:
        raise ValueError("Invalid native checkpoint interval.")
    intervals = []
    offset = 0
    for shard in range(shards):
        count = native_group_count(entry, shard, shards)
        start, end = max(first, offset) - offset, min(stop, offset + count) - offset
        if start < end:
            intervals.append((shard, start, end))
        offset += count
    if stop > offset:
        raise ValueError("Native checkpoint interval extends beyond the source.")
    return intervals


def run_job(job):
    entries = load_regional_sources()
    (source,) = selected_sources(job["source"], entries)
    entry = entries[source]
    index = job["action"] == "native-index"
    keys = {"action", "source", "snapshot"} if index else {"action", "source", "snapshot", "first", "stop"}
    trial = not index and source in CALIBRATED_SOURCES and job.get("trial") in TRIALS
    tuned = (not index and source in CALIBRATED_SOURCES and "trial" not in job
             and type(job.get("threads")) is int and job["threads"] in (16, 32, 64))
    if trial:
        keys.add("trial")
    elif tuned:
        keys.add("threads")
        if job.get("pilot") is True and job["threads"] in (16, 32):
            keys.add("pilot")
        elif job.get("sizingSample") is True:
            keys.add("sizingSample")
    if set(job) != keys or job["snapshot"] != entry["md5"]:
        raise ValueError("Native job must identify the exact approved archive snapshot.")
    if not index and job["action"] != "native-stage":
        raise ValueError("Unknown native staging operation.")
    # Validate the task before opening an authenticated connection.
    intervals = [] if index else native_intervals(entry, job["first"], job["stop"])
    connections = TRIALS[job["trial"]][1] if trial else job.get("threads", 8)
    client = r2_client(Session(), connections=connections)
    if index:
        # Re-read all shard receipts and compare every R2 locator name and size.
        # Immutable writes also verify any preexisting bins and source descriptor.
        index_native_source(client, entry, recheck=True)
    else:
        count = 0
        if job.get("sizingSample"):
            for shard, start, end in intervals:
                ordinals = shard_ordinals(entry, shard, shard_count(entry))
                count += len(ordinals[start * NATIVE_GROUP_WIDTH:end * NATIVE_GROUP_WIDTH])
        experiment = NativeStagingBenchmark(client, job, expected_tiffs=count) if trial or tuned else nullcontext(None)
        with experiment as observer:
            for shard, start, end in intervals:
                stage_native_shard(client, entry, shard, shard_count(entry), first=start, stop=end, trial=observer)


if __name__ == "__main__":
    try:
        job_path, = sys.argv[1:]
        run_job(json.loads(Path(job_path).read_bytes()))
    except (OSError, ValueError, ReleaseError) as error:
        raise SystemExit(str(error))
