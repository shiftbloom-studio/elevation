"""Measure and guard read/write concurrency on fresh native TIFF locators."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
import json
from pathlib import Path
import resource
import statistics
import sys
import threading
import time

from r2_release import ReleaseError

CALIBRATED_SOURCES = {"frhd2154a", "frhd2154b", "frhd2154c", "frhd2154d", "frrgealti1metro"}
TRIALS = {"8-vs-16": (8, 16), "16-vs-32": (16, 32), "32-vs-64": (32, 64)}
GROUP_WIDTH = 64
GROUPS_PER_TRIAL = 16
PREFLIGHT_GROUPS = 4
MINIMUM_MEDIAN_GAIN = 0.20


def qualified(groups, pair):
    if len(groups) != GROUPS_PER_TRIAL:
        return False
    low, high = pair
    for start in range(0, GROUPS_PER_TRIAL, 4):
        a, b, c, d = groups[start:start + 4]
        if ([r["threads"] for r in (a, b, c, d)] != [low, high, high, low]
                or any(r["tiffs"] != GROUP_WIDTH for r in (a, b, c, d))
                or b["wallSeconds"] + c["wallSeconds"] >= a["wallSeconds"] + d["wallSeconds"]):
            return False
    medians = [statistics.median(r["wallSeconds"] for r in groups if r["threads"] == n) for n in pair]
    return medians[1] <= (1 - MINIMUM_MEDIAN_GAIN) * medians[0]


def r2_bound(group):
    return (
        group["threads"] == 32 and group["tiffs"] == GROUP_WIDTH
        and group["r2ConcurrencyFraction"] >= 0.50 and group["cpuCores"] <= 1.6
        and group["maxRssBytes"] < 2 * 1024 ** 3 and group["throttledUsec"] == 0
        and not any(group["responses"][key] for key in ("retries", "throttles", "serverErrors", "networkErrors"))
    )


class NativeStagingBenchmark:
    def __init__(self, client, job, *, expected_tiffs=0):
        self.client = client
        self.job = job
        self.pair = TRIALS.get(job.get("trial"))
        self.ordinary = self.pair[0] if self.pair else job["threads"]
        self.lock = threading.Lock()
        self.responses = {key: 0 for key in ("attempts", "retries", "throttles", "serverErrors", "networkErrors")}
        self.measured = []
        self.preflight = []
        self.declined = False
        self.request_clock = threading.local()
        self.request_seconds = 0.0
        self.fresh_tiffs = 0
        self.expected_tiffs = expected_tiffs
        self.suspended = False

    def __enter__(self):
        self.stack = ExitStack()
        self.pools = {n: self.stack.enter_context(ThreadPoolExecutor(max_workers=n))
                      for n in self.pair or (self.ordinary,) if n > 8}
        if self.pair == (32, 64):
            self.client.meta.events.register("before-send.s3", self.start_request)
        self.client.meta.events.register("needs-retry.s3", self.observe_response)
        return self

    def start_request(self, **kwargs):
        self.request_clock.start = time.monotonic()

    def observe_response(self, response=None, caught_exception=None, attempts=1, **kwargs):
        status = response[0].status_code if response else 0
        code = response[1].get("Error", {}).get("Code") if response and isinstance(response[1], dict) else None
        start = getattr(self.request_clock, "start", None)
        seconds = time.monotonic() - start if start is not None else 0
        if start is not None:
            del self.request_clock.start
        with self.lock:
            self.request_seconds += seconds
            self.responses["attempts"] += 1
            self.responses["retries"] += int(attempts > 1)
            self.responses["throttles"] += int(status == 429 or code in {"SlowDown", "Throttling", "ThrottlingException"})
            self.responses["serverErrors"] += int(status >= 500)
            self.responses["networkErrors"] += int(caught_exception is not None)
            if any(self.responses[k] for k in ("retries", "throttles", "serverErrors", "networkErrors")):
                self.suspended = True

    @staticmethod
    def throttled_usec():
        try:
            fields = dict(line.split() for line in Path("/sys/fs/cgroup/cpu.stat").read_text().splitlines())
            return int(fields["throttled_usec"])
        except (OSError, KeyError, ValueError):
            return None

    def read_group(self, default_pool, func, group):
        if self.suspended:
            return default_pool.map(func, group)
        full_group = len(group) == GROUP_WIDTH
        preflight = self.pair == (32, 64) and full_group and not self.declined and len(self.preflight) < PREFLIGHT_GROUPS
        trial_group = self.pair and full_group and not preflight and not self.declined and len(self.measured) < GROUPS_PER_TRIAL
        mode = self.ordinary
        if trial_group and len(self.measured) % 4 in (1, 2):
            mode = self.pair[1]
        start, cpu = time.monotonic(), time.process_time()
        throttle, before = self.throttled_usec(), self.responses.copy()
        request_start = self.request_seconds
        values = list(self.pools.get(mode, default_pool).map(func, group))
        self.fresh_tiffs += len(group)
        elapsed, cpu_used = time.monotonic() - start, time.process_time() - cpu
        end = self.throttled_usec()
        throttled = None if throttle is None or end is None else max(0, end - throttle)
        rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss * (1 if sys.platform == "darwin" else 1024)
        if preflight or trial_group:
            sample = {"threads": mode, "tiffs": len(group), "validLocators": sum(item[1] is not None for item in values),
                      "wallSeconds": round(elapsed, 4), "cpuSeconds": round(cpu_used, 4),
                      "throttledUsec": throttled, "maxRssBytes": rss,
                      "responses": {k: v - before[k] for k, v in self.responses.items()}}
            if self.pair == (32, 64):
                request_seconds = self.request_seconds - request_start
                sample.update(r2RequestSeconds=round(request_seconds, 6), cpuCores=cpu_used / elapsed,
                              r2ConcurrencyFraction=request_seconds / (elapsed * mode))
            if preflight:
                self.preflight.append(sample)
                if not r2_bound(sample):
                    self.declined = True
            else:
                self.measured.append(sample)
        if cpu_used >= 3.6 * elapsed or throttled != 0 or rss >= 4 * 1024 ** 3:
            self.suspended = True
        return values

    def __exit__(self, exc_type, exc_value, traceback):
        self.stack.close()
        self.client.meta.events.unregister("needs-retry.s3", self.observe_response)
        if self.pair == (32, 64):
            self.client.meta.events.unregister("before-send.s3", self.start_request)
        pilot = self.job.get("pilot") is True
        enough_fresh = 10 * self.fresh_tiffs >= 9 * self.expected_tiffs
        passed = (exc_type is None and not self.suspended and not self.declined
                  and enough_fresh and (not pilot or self.fresh_tiffs >= 1024)
                  and (not self.pair or qualified(self.measured, self.pair)))
        print(("NATIVE_CONCURRENCY_TRIAL " if self.pair else "NATIVE_CONCURRENCY_GUARD ") + json.dumps({
            **{k: self.job[k] for k in ("source", "snapshot", "first", "stop")},
            "ordinaryThreads": self.ordinary, "freshTiffs": self.fresh_tiffs, "completedNormally": exc_type is None, "qualified": passed,
            "suspended": self.suspended, "responses": self.responses, "groups": self.measured,
            **({"expectedTiffs": self.expected_tiffs} if self.expected_tiffs else {}),
            **({"preflight": self.preflight, "declined": self.declined} if self.pair == (32, 64) else {}),
        }, separators=(",", ":")), flush=True)
        if exc_type is None and not passed:
            # All fresh groups have persisted; replay this interval at the previously qualified rate.
            raise ReleaseError("Native concurrency qualification failed or suspended. Retain the proven lower concurrency.")
