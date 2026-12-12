import io
import unittest
from contextlib import redirect_stdout
from types import SimpleNamespace
from unittest.mock import Mock, patch

import native_staging_benchmark as benchmark
from r2_release import ReleaseError


class NativeConcurrencyTest(unittest.TestCase):
    def simulate(self, occupancy, throttle=0):
        job = dict(trial="32-vs-64", source="frrgealti1metro", first=0, stop=21, snapshot="test")
        trial = benchmark.NativeStagingBenchmark(Mock(), job)
        clock = SimpleNamespace(wall=0.0, cpu=0.0)
        modes = []

        class FakePool:
            def __init__(self, max_workers):
                self.workers = max_workers

            def __enter__(self):
                return self

            def __exit__(self, *args):
                pass

            def map(self, func, group):
                modes.append(self.workers)
                elapsed = 2 if self.workers == 32 else 1
                clock.wall += elapsed
                clock.cpu += 0.1
                trial.request_seconds += occupancy * self.workers * elapsed
                return map(func, group)

        with (patch.object(benchmark, "ThreadPoolExecutor", FakePool),
              patch.object(benchmark.time, "monotonic", lambda: clock.wall),
              patch.object(benchmark.time, "process_time", lambda: clock.cpu),
              patch.object(trial, "throttled_usec", side_effect=[v for _ in range(20) for v in (0, throttle)]),
              patch.object(benchmark.resource, "getrusage", return_value=SimpleNamespace(ru_maxrss=1024)),
              redirect_stdout(io.StringIO())):
            try:
                with trial:
                    for _ in range(20):
                        list(trial.read_group(FakePool(8), lambda n: ({}, n), range(64)))
            except ReleaseError:
                return False, modes, trial
        return True, modes, trial

    def test_require_four_network_bound_groups_before_first_64(self):
        passed, modes, trial = self.simulate(.7)
        self.assertTrue(passed)
        self.assertEqual(modes, [32]*4 + [32, 64, 64, 32]*4)
        self.assertEqual(len(trial.preflight), 4)
        self.assertEqual(trial.fresh_tiffs, 1280)

    def test_io_headroom_required_without_trying_64(self):
        passed, modes, trial = self.simulate(.4)
        self.assertFalse(passed)
        self.assertEqual(modes, [32]*20)
        self.assertTrue(trial.declined)

    def test_throttle_stops_comparison_and_uses_eight(self):
        passed, modes, trial = self.simulate(.8, throttle=50)
        self.assertFalse(passed)
        self.assertEqual(modes, [32] + [8]*19)
        self.assertTrue(trial.suspended)

    def test_count_each_request_once_and_suspend_on_retry(self):
        trial = benchmark.NativeStagingBenchmark(Mock(), {"trial": "32-vs-64"})
        with patch.object(benchmark.time, "monotonic", side_effect=(1, 1.5, 2, 3)):
            for attempt in (1, 2):
                trial.start_request()
                trial.observe_response(response=(SimpleNamespace(status_code=200), {}), attempts=attempt)
        self.assertEqual(trial.request_seconds, 1.5)
        self.assertTrue(trial.suspended)

    def test_size_success_proves_ninety_percent_of_scheduled_tiffs_were_fresh(self):
        def finish(fresh):
            job = dict(source="frhd2154c", snapshot="test", first=0, stop=18, threads=32, sizingSample=True)
            with redirect_stdout(io.StringIO()), benchmark.NativeStagingBenchmark(Mock(), job, expected_tiffs=1133) as trial:
                trial.fresh_tiffs = fresh
        finish(1020)
        with self.assertRaises(ReleaseError):
            finish(1019)

    def test_preflight_guards_boundaries_and_missing_cgroup(self):
        sample = dict(threads=32, tiffs=64, r2ConcurrencyFraction=.5, cpuCores=1.6,
                      maxRssBytes=2 * 1024**3 - 1, throttledUsec=0,
                      responses=dict(retries=0, throttles=0, serverErrors=0, networkErrors=0))
        self.assertTrue(benchmark.r2_bound(sample))
        for changed in (dict(cpuCores=1.61), dict(maxRssBytes=2*1024**3), dict(throttledUsec=None),
                        dict(r2ConcurrencyFraction=.499), dict(tiffs=63),
                        dict(responses={**sample["responses"], "serverErrors": 1})):
            self.assertFalse(benchmark.r2_bound({**sample, **changed}))
